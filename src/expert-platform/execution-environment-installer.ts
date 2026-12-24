import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import os from "node:os";
import path from "node:path";

const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]{0,127}(?::[a-z0-9][a-z0-9-]{0,31})?$/;
const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const WORKSPACE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const ENVIRONMENT_IMAGE_REF = /^team-skill-hub-env:[A-Za-z0-9_.-]{1,128}$/;
const DOCKER_NETWORK_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const ENVIRONMENT_BUILDER_CAPABILITIES = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID", "SETFCAP"] as const;
export const EXECUTION_ENVIRONMENT_INSTALL_TIMEOUT_MS = 15 * 60_000;
const APT_UPDATE_ATTEMPTS = 2;
const APT_UPDATE_TIMEOUT_SECONDS = 60;
const APT_INSTALL_TIMEOUT_SECONDS = 300;
const APT_NETWORK_OPTIONS = [
  "-o",
  "Acquire::Check-Valid-Until=false",
  "-o",
  "Acquire::Retries=2",
  "-o",
  "Acquire::http::Timeout=20",
  "-o",
  "Acquire::https::Timeout=20",
] as const;

export type DockerCommandResult = { code: number; stdout: string; stderr: string };

export interface EnvironmentSnapshotRequest {
  expectedRevision: number;
  revision: number;
  workspaceKey: string;
  baseImageRef: string;
  baseImageDigest: string;
  imageRef: string;
  imageDigest: string;
  identity: string;
  packages: string[];
}

export interface ExecutionEnvironmentInstallerBroker {
  socketPath: string;
  socketDirPath: string;
  helperPath: string;
  current(): { revision: number; imageRef: string | null; imageDigest: string | null; identity: string | null };
  close(): Promise<void>;
}

export function validateExecutionEnvironmentPackages(packages: readonly string[]): string[] {
  if (!Array.isArray(packages) || packages.length === 0 || packages.length > 128) {
    throw new Error("INVALID_EXECUTION_ENVIRONMENT_PACKAGE");
  }
  const normalized = packages.map((value) => value.trim());
  if (
    normalized.some(
      (value) =>
        value.length === 0 || value !== packages[normalized.indexOf(value)]?.trim() || !PACKAGE_NAME.test(value),
    )
  ) {
    throw new Error("INVALID_EXECUTION_ENVIRONMENT_PACKAGE");
  }
  if (normalized.some((value) => /[=\/\s$;|&<>(){}\[\]'"\`]/.test(value))) {
    throw new Error("INVALID_EXECUTION_ENVIRONMENT_PACKAGE");
  }
  return [...new Set(normalized)];
}

function validateInstallInput(input: {
  containerName: string;
  workspaceKey: string;
  baseImageRef: string;
  baseImageDigest: string;
  expectedRevision: number;
  sourceImageRef?: string;
  sourceImageDigest?: string;
  builderNetwork?: string;
  workItemId?: string;
  ownerWorkerId?: string;
  createdAt?: number;
}): void {
  if (
    !CONTAINER_NAME.test(input.containerName) ||
    !WORKSPACE_KEY.test(input.workspaceKey) ||
    !input.baseImageRef ||
    input.baseImageRef.startsWith("-") ||
    /[\r\n\0]/.test(input.baseImageRef) ||
    !SHA256.test(input.baseImageDigest) ||
    (input.sourceImageRef !== undefined &&
      (!input.sourceImageRef.trim() ||
        input.sourceImageRef.startsWith("-") ||
        /[\r\n\0]/.test(input.sourceImageRef))) ||
    (input.sourceImageDigest !== undefined && !SHA256.test(input.sourceImageDigest)) ||
    (input.builderNetwork !== undefined && !DOCKER_NETWORK_NAME.test(input.builderNetwork)) ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    (input.workItemId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(input.workItemId)) ||
    (input.ownerWorkerId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(input.ownerWorkerId)) ||
    (input.createdAt !== undefined && (!Number.isSafeInteger(input.createdAt) || input.createdAt < 0))
  ) {
    throw new Error("INVALID_EXECUTION_ENVIRONMENT");
  }
}

export async function cleanupOrphanedExecutionEnvironmentImages(
  input: {
    repositoryRoot: string;
    ownerWorkerId: string;
    now?: number;
    ttlMs?: number;
    workspaceExists?: (workspacePath: string) => boolean;
  },
  dockerCommand: (args: string[]) => Promise<DockerCommandResult> = defaultDockerCommand,
): Promise<string[]> {
  const repositoryRoot = path.resolve(input.repositoryRoot);
  const ownerWorkerId = input.ownerWorkerId.trim();
  const now = input.now ?? Date.now();
  const ttlMs = input.ttlMs ?? 24 * 60 * 60 * 1000;
  if (
    !path.isAbsolute(repositoryRoot) ||
    repositoryRoot === path.parse(repositoryRoot).root ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(ownerWorkerId) ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs <= 0
  ) {
    throw new Error("INVALID_EXECUTION_ENVIRONMENT_GC");
  }
  const listed = await dockerCommand([
    "image",
    "ls",
    "--filter",
    "label=team-skill-hub.execution-environment=1",
    "--filter",
    `label=team-skill-hub.owner-worker-id=${ownerWorkerId}`,
    "--format",
    '{{.Repository}}:{{.Tag}}\t{{.Label "team-skill-hub.workspace-key"}}\t{{.Label "team-skill-hub.created-at"}}',
  ]);
  if (listed.code !== 0) throw new Error("EXECUTION_ENVIRONMENT_GC_FAILED");
  const workspaceExists = input.workspaceExists ?? existsSync;
  const removed: string[] = [];
  for (const line of listed.stdout
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter(Boolean)) {
    const [ref, workspaceKey, createdAtText, ...extra] = line.split("\t");
    const createdAt = Number(createdAtText);
    if (
      extra.length > 0 ||
      !ref ||
      !ENVIRONMENT_IMAGE_REF.test(ref) ||
      !workspaceKey ||
      !WORKSPACE_KEY.test(workspaceKey) ||
      !Number.isSafeInteger(createdAt) ||
      createdAt < 0
    ) {
      continue;
    }
    if (createdAt + ttlMs > now) continue;
    const workspacePath = path.resolve(repositoryRoot, workspaceKey);
    if (
      workspacePath === repositoryRoot ||
      !workspacePath.startsWith(repositoryRoot + path.sep) ||
      workspaceExists(workspacePath)
    ) {
      continue;
    }
    const result = await dockerCommand(["image", "rm", "-f", ref]);
    if (result.code !== 0) throw new Error("EXECUTION_ENVIRONMENT_GC_FAILED");
    removed.push(ref);
  }
  return removed;
}

function environmentImageRef(workspaceKey: string, revision: number): string {
  const key = createHash("sha256").update(workspaceKey).digest("hex").slice(0, 24);
  return `team-skill-hub-env:${key}-r${revision}`;
}

function baseImageImportChanges(raw: string): string[] {
  let config: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw.trim()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("invalid");
    }
    config = parsed as Record<string, unknown>;
  } catch {
    throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_INVALID");
  }

  if (config.Healthcheck != null) throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_UNSUPPORTED");
  if (Array.isArray(config.Shell) && config.Shell.length > 0) {
    throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_UNSUPPORTED");
  }

  const changes: string[] = [];
  const safeText = (value: unknown, code: string): string => {
    if (typeof value !== "string" || /[\r\n\0]/.test(value)) throw new Error(code);
    return value;
  };

  if (config.Env != null) {
    if (!Array.isArray(config.Env) || config.Env.some((value) => typeof value !== "string")) {
      throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_INVALID");
    }
    for (const value of config.Env as string[]) {
      if (!value || /[\r\n\0]/.test(value) || !/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) {
        throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_INVALID");
      }
      changes.push("ENV " + value);
    }
  }

  const jsonArrayChange = (name: "ENTRYPOINT" | "CMD", value: unknown) => {
    if (value == null) return;
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || /[\0]/.test(item))) {
      throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_INVALID");
    }
    changes.push(name + " " + JSON.stringify(value));
  };
  jsonArrayChange("ENTRYPOINT", config.Entrypoint);
  jsonArrayChange("CMD", config.Cmd);

  if (typeof config.WorkingDir === "string" && config.WorkingDir) {
    changes.push("WORKDIR " + safeText(config.WorkingDir, "EXECUTION_ENVIRONMENT_BASE_CONFIG_INVALID"));
  }
  if (typeof config.User === "string" && config.User) {
    changes.push("USER " + safeText(config.User, "EXECUTION_ENVIRONMENT_BASE_CONFIG_INVALID"));
  }

  if (config.Labels != null) {
    if (!config.Labels || typeof config.Labels !== "object" || Array.isArray(config.Labels)) {
      throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_INVALID");
    }
    for (const [key, value] of Object.entries(config.Labels as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(key) || typeof value !== "string" || /[\r\n\0]/.test(value)) {
        throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_INVALID");
      }
      changes.push(`LABEL ${key}=${JSON.stringify(value)}`);
    }
  }

  if (config.ExposedPorts != null) {
    if (!config.ExposedPorts || typeof config.ExposedPorts !== "object" || Array.isArray(config.ExposedPorts)) {
      throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_INVALID");
    }
    for (const port of Object.keys(config.ExposedPorts as Record<string, unknown>).sort()) {
      if (!/^\d{1,5}(\/(tcp|udp|sctp))?$/.test(port)) {
        throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_INVALID");
      }
      changes.push("EXPOSE " + port);
    }
  }

  if (config.Volumes != null) {
    if (!config.Volumes || typeof config.Volumes !== "object" || Array.isArray(config.Volumes)) {
      throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_INVALID");
    }
    const volumes = Object.keys(config.Volumes as Record<string, unknown>).sort();
    if (volumes.some((value) => !path.isAbsolute(value) || /[\r\n\0]/.test(value))) {
      throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_INVALID");
    }
    if (volumes.length > 0) changes.push("VOLUME " + JSON.stringify(volumes));
  }

  if (typeof config.StopSignal === "string" && config.StopSignal) {
    if (!/^[A-Z0-9+-]{1,32}$/.test(config.StopSignal)) {
      throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_INVALID");
    }
    changes.push("STOPSIGNAL " + config.StopSignal);
  }
  if (config.OnBuild != null) {
    if (
      !Array.isArray(config.OnBuild) ||
      config.OnBuild.some((value) => typeof value !== "string" || /[\r\n\0]/.test(value))
    ) {
      throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_INVALID");
    }
    for (const instruction of config.OnBuild as string[]) changes.push("ONBUILD " + instruction);
  }
  return changes;
}

async function defaultDockerCommand(args: string[]): Promise<DockerCommandResult> {
  return new Promise((resolve) => {
    execFile("docker", args, { encoding: "utf8", maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const code =
          typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
            ? Number((error as NodeJS.ErrnoException & { code?: unknown }).code)
            : 1;
        resolve({ code, stdout: stdout ?? "", stderr: stderr ?? "" });
        return;
      }
      resolve({ code: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}

export async function cleanupExecutionEnvironmentImages(
  workspaceKey: string,
  dockerCommand: (args: string[]) => Promise<DockerCommandResult> = defaultDockerCommand,
): Promise<void> {
  if (!WORKSPACE_KEY.test(workspaceKey)) throw new Error("INVALID_EXECUTION_ENVIRONMENT");
  const listed = await dockerCommand([
    "image",
    "ls",
    "--filter",
    "label=team-skill-hub.execution-environment=1",
    "--filter",
    `label=team-skill-hub.workspace-key=${workspaceKey}`,
    "--format",
    "{{.Repository}}:{{.Tag}}",
  ]);
  if (listed.code !== 0) throw new Error("EXECUTION_ENVIRONMENT_CLEANUP_FAILED");
  const refs = [
    ...new Set(
      listed.stdout
        .split(/\r?\n/)
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
  for (const ref of refs) {
    if (!ENVIRONMENT_IMAGE_REF.test(ref)) throw new Error("EXECUTION_ENVIRONMENT_CLEANUP_INVALID_IMAGE");
    const removed = await dockerCommand(["image", "rm", "-f", ref]);
    if (removed.code !== 0) throw new Error("EXECUTION_ENVIRONMENT_CLEANUP_FAILED");
  }
}

function aptExecArgs(containerName: string, timeoutSeconds: number, command: readonly string[]): string[] {
  return [
    "exec",
    "--user",
    "0",
    containerName,
    "timeout",
    "--signal=TERM",
    "--kill-after=5s",
    `${timeoutSeconds}s`,
    "apt-get",
    ...APT_NETWORK_OPTIONS,
    ...command,
  ];
}

async function runAptUpdate(
  dockerCommand: (args: string[]) => Promise<DockerCommandResult>,
  containerName: string,
  errorCode: string,
): Promise<void> {
  for (let attempt = 0; attempt < APT_UPDATE_ATTEMPTS; attempt++) {
    const result = await dockerCommand(aptExecArgs(containerName, APT_UPDATE_TIMEOUT_SECONDS, ["update", "-qq"]));
    if (result.code === 0) return;
  }
  throw new Error(errorCode);
}

async function runAptInstall(
  dockerCommand: (args: string[]) => Promise<DockerCommandResult>,
  containerName: string,
  packages: readonly string[],
  errorCode: string,
): Promise<void> {
  const result = await dockerCommand(
    aptExecArgs(containerName, APT_INSTALL_TIMEOUT_SECONDS, ["install", "-y", "--no-install-recommends", ...packages]),
  );
  if (result.code !== 0) throw new Error(errorCode);
}

export async function installPackagesAndSnapshot(
  input: {
    containerName: string;
    workspaceKey: string;
    baseImageRef: string;
    baseImageDigest: string;
    expectedRevision: number;
    sourceImageRef?: string;
    sourceImageDigest?: string;
    builderNetwork?: string;
    workItemId?: string;
    ownerWorkerId?: string;
    createdAt?: number;
    packages: readonly string[];
  },
  deps: {
    dockerCommand: (args: string[]) => Promise<DockerCommandResult>;
    onSnapshot: (snapshot: EnvironmentSnapshotRequest) => Promise<void>;
  },
): Promise<EnvironmentSnapshotRequest> {
  validateInstallInput(input);
  const packages = validateExecutionEnvironmentPackages(input.packages);

  await runAptUpdate(deps.dockerCommand, input.containerName, "EXECUTION_ENVIRONMENT_APT_UPDATE_FAILED");
  await runAptInstall(deps.dockerCommand, input.containerName, packages, "EXECUTION_ENVIRONMENT_INSTALL_FAILED");

  const revision = input.expectedRevision + 1;
  const imageRef = environmentImageRef(input.workspaceKey, revision);
  const sourceImageRef = input.sourceImageRef?.trim() || input.baseImageRef;
  const sourceImageDigest = input.sourceImageDigest ?? input.baseImageDigest;
  const builderNetwork = input.builderNetwork ?? "bridge";
  const builderName =
    "skillhub-env-builder-" +
    createHash("sha256").update(`${input.workspaceKey}:${revision}:${input.containerName}`).digest("hex").slice(0, 24);

  const inspected = await deps.dockerCommand(["image", "inspect", "--format", "{{json .Config}}", sourceImageDigest]);
  if (inspected.code !== 0) throw new Error("EXECUTION_ENVIRONMENT_BASE_CONFIG_UNAVAILABLE");
  const importChanges = baseImageImportChanges(inspected.stdout);
  const createdAt = input.createdAt ?? Date.now();
  importChanges.push(
    "LABEL team-skill-hub.execution-environment=1",
    `LABEL team-skill-hub.workspace-key=${JSON.stringify(input.workspaceKey)}`,
    `LABEL team-skill-hub.environment-revision=${revision}`,
    `LABEL team-skill-hub.created-at=${createdAt}`,
    ...(input.workItemId ? [`LABEL team-skill-hub.work-item-id=${JSON.stringify(input.workItemId)}`] : []),
    ...(input.ownerWorkerId ? [`LABEL team-skill-hub.owner-worker-id=${JSON.stringify(input.ownerWorkerId)}`] : []),
  );

  const snapshotDir = mkdtempSync(path.join(os.tmpdir(), "team-skill-hub-env-snapshot-"));
  const tarPath = path.join(snapshotDir, "rootfs.tar");
  let builderRunning = false;
  let builderPaused = false;
  let imageDigest = "";
  try {
    await deps.dockerCommand(["rm", "-f", builderName]);

    const builderArgs = [
      "run",
      "-d",
      "--name",
      builderName,
      "--network",
      builderNetwork,
      "--user",
      "0:0",
      "--cap-drop",
      "ALL",
    ];
    for (const capability of ENVIRONMENT_BUILDER_CAPABILITIES) {
      builderArgs.push("--cap-add", capability);
    }
    builderArgs.push(
      "--pids-limit",
      "128",
      "--memory",
      "512m",
      "--cpus",
      "2",
      "--entrypoint",
      "/bin/sh",
      sourceImageDigest,
      "-lc",
      "sleep 300",
    );
    const builderStarted = await deps.dockerCommand(builderArgs);
    if (builderStarted.code !== 0) throw new Error("EXECUTION_ENVIRONMENT_BUILDER_START_FAILED");
    builderRunning = true;

    await runAptUpdate(deps.dockerCommand, builderName, "EXECUTION_ENVIRONMENT_BUILDER_APT_UPDATE_FAILED");
    await runAptInstall(deps.dockerCommand, builderName, packages, "EXECUTION_ENVIRONMENT_BUILDER_INSTALL_FAILED");

    const pausedResult = await deps.dockerCommand(["pause", builderName]);
    if (pausedResult.code !== 0) throw new Error("EXECUTION_ENVIRONMENT_SNAPSHOT_PAUSE_FAILED");
    builderPaused = true;
    const exported = await deps.dockerCommand(["export", "--output", tarPath, builderName]);
    if (exported.code !== 0) throw new Error("EXECUTION_ENVIRONMENT_SNAPSHOT_EXPORT_FAILED");
    const unpaused = await deps.dockerCommand(["unpause", builderName]);
    if (unpaused.code !== 0) throw new Error("EXECUTION_ENVIRONMENT_SNAPSHOT_UNPAUSE_FAILED");
    builderPaused = false;

    const importArgs = ["import"];
    for (const change of importChanges) importArgs.push("--change", change);
    importArgs.push(tarPath, imageRef);
    const imported = await deps.dockerCommand(importArgs);
    if (imported.code !== 0) throw new Error("EXECUTION_ENVIRONMENT_SNAPSHOT_FAILED");
    imageDigest = imported.stdout.trim();
    if (!SHA256.test(imageDigest)) throw new Error("EXECUTION_ENVIRONMENT_SNAPSHOT_INVALID");
  } finally {
    if (builderPaused) {
      try {
        await deps.dockerCommand(["unpause", builderName]);
      } catch {
        // best effort; the builder is disposable and removed below
      }
    }
    if (builderRunning) {
      try {
        await deps.dockerCommand(["rm", "-f", builderName]);
      } catch {
        // best effort; the next same-revision attempt removes this deterministic builder name
      }
    }
    rmSync(snapshotDir, { recursive: true, force: true });
  }

  const identity = `workspace:${input.workspaceKey}|rev:${revision}|image:${imageDigest}`;
  const snapshot: EnvironmentSnapshotRequest = {
    expectedRevision: input.expectedRevision,
    revision,
    workspaceKey: input.workspaceKey,
    baseImageRef: input.baseImageRef,
    baseImageDigest: input.baseImageDigest,
    imageRef,
    imageDigest,
    identity,
    packages,
  };

  try {
    await deps.onSnapshot(snapshot);
  } catch (error) {
    try {
      await deps.dockerCommand(["image", "rm", "-f", imageRef]);
    } catch {
      // best effort: the durable Hub state did not advance, so the image is orphaned and GC-safe
    }
    throw error;
  }
  return snapshot;
}

const INSTALLER_HELPER = `#!/usr/bin/env node
const net = require("node:net");
const socketPath = "/run/team-skill-hub-installer/install.sock";
const packages = process.argv.slice(2);
if (packages.length === 0) {
  console.error("usage: skillhub-install-package <package> [...]");
  process.exit(2);
}
const client = net.createConnection(socketPath);
let data = "";
client.setTimeout(900000, () => client.destroy(new Error("INSTALLER_TIMEOUT")));
client.on("connect", () => client.end(JSON.stringify({ packages }) + "\\n"));
client.on("data", (chunk) => {
  data += chunk.toString("utf8");
  if (data.length > 65536) client.destroy(new Error("INSTALLER_RESPONSE_TOO_LARGE"));
});
client.on("end", () => {
  try {
    const response = JSON.parse(data.trim());
    if (!response || response.ok !== true || !response.result) {
      console.error(response && response.error ? response.error : "INSTALLER_FAILED");
      process.exitCode = 1;
      return;
    }
    console.log("installed environment revision " + response.result.revision + ": " + packages.join(" "));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "INSTALLER_RESPONSE_INVALID");
    process.exitCode = 1;
  }
});
client.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
`;

export function requestExecutionEnvironmentInstall(
  socketPath: string,
  packages: readonly string[],
): Promise<EnvironmentSnapshotRequest> {
  const normalized = validateExecutionEnvironmentPackages(packages);
  if (!path.isAbsolute(socketPath)) return Promise.reject(new Error("INVALID_EXECUTION_ENVIRONMENT_SOCKET"));
  return new Promise((resolve, reject) => {
    const client = createConnection(socketPath);
    let data = "";
    const timer = setTimeout(
      () => client.destroy(new Error("EXECUTION_ENVIRONMENT_INSTALL_TIMEOUT")),
      EXECUTION_ENVIRONMENT_INSTALL_TIMEOUT_MS,
    );
    client.once("connect", () => client.end(JSON.stringify({ packages: normalized }) + "\n"));
    client.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8");
      if (data.length > 64 * 1024) client.destroy(new Error("EXECUTION_ENVIRONMENT_RESPONSE_TOO_LARGE"));
    });
    client.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    client.once("end", () => {
      clearTimeout(timer);
      try {
        const response = JSON.parse(data.trim()) as { ok?: unknown; result?: unknown; error?: unknown };
        if (response.ok !== true || !response.result || typeof response.result !== "object") {
          reject(
            new Error(typeof response.error === "string" ? response.error : "EXECUTION_ENVIRONMENT_INSTALL_FAILED"),
          );
          return;
        }
        resolve(response.result as EnvironmentSnapshotRequest);
      } catch {
        reject(new Error("EXECUTION_ENVIRONMENT_RESPONSE_INVALID"));
      }
    });
  });
}

export async function startExecutionEnvironmentInstallerBroker(input: {
  containerName: string;
  workspaceKey: string;
  baseImageRef: string;
  baseImageDigest: string;
  initialRevision: number;
  initialImageRef?: string | null;
  initialImageDigest?: string | null;
  initialIdentity?: string | null;
  workItemId?: string;
  ownerWorkerId?: string;
  builderNetwork?: string;
  leaseRefreshMs?: number;
  onInstallRequested?: (request: {
    workspaceKey: string;
    expectedRevision: number;
    packages: string[];
  }) => Promise<void>;
  onInstallFailed?: (request: {
    workspaceKey: string;
    expectedRevision: number;
    packages: string[];
    errorCode: string;
  }) => Promise<void>;
  dockerCommand: (args: string[]) => Promise<DockerCommandResult>;
  onSnapshot: (snapshot: EnvironmentSnapshotRequest) => Promise<void>;
}): Promise<ExecutionEnvironmentInstallerBroker> {
  validateInstallInput({
    containerName: input.containerName,
    workspaceKey: input.workspaceKey,
    baseImageRef: input.baseImageRef,
    baseImageDigest: input.baseImageDigest,
    expectedRevision: input.initialRevision,
    workItemId: input.workItemId,
    ownerWorkerId: input.ownerWorkerId,
    builderNetwork: input.builderNetwork,
  });
  const leaseRefreshMs = input.leaseRefreshMs ?? 30_000;
  if (!Number.isSafeInteger(leaseRefreshMs) || leaseRefreshMs <= 0) {
    throw new Error("INVALID_EXECUTION_ENVIRONMENT_LEASE_REFRESH");
  }
  if (
    input.initialRevision > 0 &&
    (!input.initialImageRef ||
      !input.initialImageDigest ||
      !input.initialIdentity ||
      !SHA256.test(input.initialImageDigest))
  ) {
    throw new Error("INVALID_EXECUTION_ENVIRONMENT");
  }

  const socketDirPath = mkdtempSync(path.join(os.tmpdir(), "team-skill-hub-installer-"));
  chmodSync(socketDirPath, 0o755);
  const socketPath = path.join(socketDirPath, "install.sock");
  const helperPath = path.join(socketDirPath, "skillhub-install-package");
  writeFileSync(helperPath, INSTALLER_HELPER, { mode: 0o755, flag: "wx" });

  let current = {
    revision: input.initialRevision,
    imageRef: input.initialImageRef ?? null,
    imageDigest: input.initialImageDigest ?? null,
    identity: input.initialIdentity ?? null,
  };
  let queue = Promise.resolve();

  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let data = "";
    let handled = false;
    const finish = (payload: unknown) => {
      if (!socket.destroyed) socket.end(JSON.stringify(payload) + "\n");
    };
    socket.on("data", (chunk: Buffer) => {
      if (handled) return;
      data += chunk.toString("utf8");
      if (data.length > 16 * 1024) {
        handled = true;
        finish({ ok: false, error: "EXECUTION_ENVIRONMENT_REQUEST_TOO_LARGE" });
      }
    });
    socket.on("end", () => {
      if (handled) return;
      handled = true;
      queue = queue
        .then(async () => {
          try {
            const parsed = JSON.parse(data.trim()) as { packages?: unknown };
            if (
              !parsed ||
              typeof parsed !== "object" ||
              !Array.isArray(parsed.packages) ||
              Object.keys(parsed).some((key) => key !== "packages")
            ) {
              throw new Error("INVALID_EXECUTION_ENVIRONMENT_REQUEST");
            }
            const packages = parsed.packages.map((item) => {
              if (typeof item !== "string") throw new Error("INVALID_EXECUTION_ENVIRONMENT_PACKAGE");
              return item;
            });
            const request = {
              workspaceKey: input.workspaceKey,
              expectedRevision: current.revision,
              packages: validateExecutionEnvironmentPackages(packages),
            };
            let leaseAcquired = false;
            try {
              await input.onInstallRequested?.(request);
              leaseAcquired = true;
              let refreshInFlight = Promise.resolve();
              const refreshTimer = input.onInstallRequested
                ? setInterval(() => {
                    refreshInFlight = refreshInFlight
                      .then(() => input.onInstallRequested?.(request))
                      .then(() => undefined)
                      .catch(() => undefined);
                  }, leaseRefreshMs)
                : null;
              try {
                const snapshot = await installPackagesAndSnapshot(
                  {
                    containerName: input.containerName,
                    workspaceKey: input.workspaceKey,
                    baseImageRef: input.baseImageRef,
                    baseImageDigest: input.baseImageDigest,
                    sourceImageRef: current.imageRef ?? input.baseImageRef,
                    sourceImageDigest: current.imageDigest ?? input.baseImageDigest,
                    builderNetwork: input.builderNetwork,
                    expectedRevision: current.revision,
                    workItemId: input.workItemId,
                    ownerWorkerId: input.ownerWorkerId,
                    packages: request.packages,
                  },
                  { dockerCommand: input.dockerCommand, onSnapshot: input.onSnapshot },
                );
                if (refreshTimer) clearInterval(refreshTimer);
                await refreshInFlight;
                // Keep older immutable revisions until terminal cleanup/GC. A Task may already
                // have been dispatched with an older environment image and still need to start from it.
                current = {
                  revision: snapshot.revision,
                  imageRef: snapshot.imageRef,
                  imageDigest: snapshot.imageDigest,
                  identity: snapshot.identity,
                };
                finish({ ok: true, result: snapshot });
              } finally {
                if (refreshTimer) clearInterval(refreshTimer);
                await refreshInFlight;
              }
            } catch (error) {
              const errorCode = error instanceof Error ? error.message : "EXECUTION_ENVIRONMENT_INSTALL_FAILED";
              if (leaseAcquired) {
                try {
                  await input.onInstallFailed?.({ ...request, errorCode });
                } catch {
                  // best effort; Hub-side lease expires and can be reclaimed
                }
              }
              finish({ ok: false, error: errorCode });
            }
          } catch (error) {
            finish({
              ok: false,
              error: error instanceof Error ? error.message : "EXECUTION_ENVIRONMENT_INSTALL_FAILED",
            });
          }
        })
        .catch(() => {
          finish({ ok: false, error: "EXECUTION_ENVIRONMENT_INSTALL_FAILED" });
        });
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    chmodSync(socketPath, 0o666);
  } catch (error) {
    server.close();
    rmSync(socketDirPath, { recursive: true, force: true });
    throw error;
  }

  return {
    socketPath,
    socketDirPath,
    helperPath,
    current: () => ({ ...current }),
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      rmSync(socketDirPath, { recursive: true, force: true });
    },
  };
}
