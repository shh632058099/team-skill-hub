import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { normalizeEditablePaths } from "./workspace-editable-paths.js";
import type { VerificationPolicyStep } from "./verification-policy.js";

export const SSH_TARGET_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export type ExpertExecutionEnvironmentConfig =
  | { kind: "ephemeral-docker" }
  | { kind: "ssh-target"; targetRef: string };

export type WorkspaceExecutionBinding = {
  workspaceKey: string;
  ownerWorkerId: string;
} & (
  | { kind: "ephemeral-docker" }
  | { kind: "ssh-target"; targetRef: string; targetConfigRevision: string }
);

export type SshTargetCommandKey = "build" | "unitTest" | "integrationTest";

export const DEFAULT_SSH_TARGET_COMMAND_TIMEOUTS_MS: Readonly<Record<SshTargetCommandKey, number>> = {
  build: 600_000,
  unitTest: 900_000,
  integrationTest: 1_800_000,
};

const SSH_TARGET_COMMAND_META: Readonly<
  Record<SshTargetCommandKey, { id: string; evidenceType: "build" | "unit_test" | "integration_test"; defaultTimeoutMs: number }>
> = {
  build: { id: "build", evidenceType: "build", defaultTimeoutMs: DEFAULT_SSH_TARGET_COMMAND_TIMEOUTS_MS.build },
  unitTest: {
    id: "unit-test",
    evidenceType: "unit_test",
    defaultTimeoutMs: DEFAULT_SSH_TARGET_COMMAND_TIMEOUTS_MS.unitTest,
  },
  integrationTest: {
    id: "integration-test",
    evidenceType: "integration_test",
    defaultTimeoutMs: DEFAULT_SSH_TARGET_COMMAND_TIMEOUTS_MS.integrationTest,
  },
};

const COMMAND_ORDER: readonly SshTargetCommandKey[] = ["build", "unitTest", "integrationTest"];

export interface NormalizedSshTargetCommand {
  key: SshTargetCommandKey;
  id: string;
  evidenceType: "build" | "unit_test" | "integration_test";
  timeoutMs: number;
  argv: string[];
  method?: { framework: string };
}

export interface SshTargetConfig {
  targetRef: string;
  host: string;
  port: number;
  user: string;
  roleUsers?: Partial<Record<"developer" | "build" | "test" | "reviewer" | "publisher", string>>;
  sandboxMode?: "auto" | "unshare" | "os-account";
  privateKeyPath: string;
  knownHostsPath: string;
  workspacePath: string;
  repositoryPath: string;
  editablePaths?: string[];
  buildDir?: string;
  tmpDir?: string;
  sharedCacheDir?: string;
  stateDir: string;
  envSetupCommand?: string;
  toolchainVersion?: string;
  sdkVersion?: string;
  cliPaths?: Record<string, string>;
  commands: NormalizedSshTargetCommand[];
  allowRoot: boolean;
}

export interface SshTargetVerificationStageSummary {
  id: string;
  evidenceType: "build" | "unit_test" | "integration_test";
  timeoutMs: number;
  method?: { framework: string };
}

export interface SshTargetCapabilitySummary {
  targetRef: string;
  targetConfigRevision: string;
  status: "ready" | "unreachable" | "misconfigured" | "conflict";
  clis: string[];
  stages: SshTargetVerificationStageSummary[];
  updatedAt: number;
  errorCode?: string;
  blockedReason?: string;
}

export function isValidSshTargetRef(value: unknown): value is string {
  return typeof value === "string" && SSH_TARGET_REF_PATTERN.test(value);
}

export function normalizeExpertExecutionEnvironment(value: unknown): ExpertExecutionEnvironmentConfig {
  if (value === undefined || value === null) return { kind: "ephemeral-docker" };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("INVALID_EXECUTION_ENVIRONMENT");
  }
  const record = value as Record<string, unknown>;
  if (record.kind === "ephemeral-docker") {
    return { kind: "ephemeral-docker" };
  }
  if (record.kind === "ssh-target") {
    if (!isValidSshTargetRef(record.targetRef)) {
      throw new Error("INVALID_SSH_TARGET_REF");
    }
    return { kind: "ssh-target", targetRef: record.targetRef };
  }
  throw new Error("UNSUPPORTED_EXECUTION_ENVIRONMENT");
}

function detectMethodFromArgv(argv: readonly string[]): { framework: string } | undefined {
  const first = argv[0];
  if (!first) return undefined;
  const executable = first.split(/[\\/]/).pop()?.toLowerCase();
  if (executable === "ctest" || executable === "ctest.exe") {
    return { framework: "ctest" };
  }
  return undefined;
}

export function normalizeSshTargetCommands(raw: unknown): NormalizedSshTargetCommand[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("INVALID_SSH_TARGET_CONFIG: commands must be an object");
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(key in SSH_TARGET_COMMAND_META)) {
      throw new Error(`INVALID_SSH_TARGET_CONFIG: unknown stage commands.${key}`);
    }
  }
  const result: NormalizedSshTargetCommand[] = [];
  for (const key of COMMAND_ORDER) {
    const rawStage = record[key];
    if (rawStage === undefined || rawStage === null) continue;
    if (typeof rawStage !== "object" || Array.isArray(rawStage)) {
      throw new Error(`INVALID_SSH_TARGET_CONFIG: commands.${key} must be an object`);
    }
    const stage = rawStage as Record<string, unknown>;
    const argv = stage.argv;
    if (
      !Array.isArray(argv) ||
      argv.length < 1 ||
      argv.length > 64 ||
      argv.some((part) => typeof part !== "string" || part.trim().length === 0 || part.length > 2_000)
    ) {
      throw new Error(`INVALID_SSH_TARGET_CONFIG: commands.${key}.argv must be 1-64 non-empty strings`);
    }
    const meta = SSH_TARGET_COMMAND_META[key];
    let timeoutMs = meta.defaultTimeoutMs;
    if (stage.timeoutMs !== undefined) {
      if (
        typeof stage.timeoutMs !== "number" ||
        !Number.isSafeInteger(stage.timeoutMs) ||
        stage.timeoutMs < 100 ||
        stage.timeoutMs > 3_600_000
      ) {
        throw new Error(`INVALID_SSH_TARGET_CONFIG: commands.${key}.timeoutMs must be an integer in [100, 3600000]`);
      }
      timeoutMs = stage.timeoutMs;
    }
    let method: { framework: string } | undefined;
    if (stage.method !== undefined) {
      if (!stage.method || typeof stage.method !== "object" || Array.isArray(stage.method)) {
        throw new Error(`INVALID_SSH_TARGET_CONFIG: commands.${key}.method must be an object`);
      }
      const methodRecord = stage.method as Record<string, unknown>;
      const framework = methodRecord.framework;
      if (
        Object.keys(methodRecord).length !== 1 ||
        typeof framework !== "string" ||
        !/^[a-z][a-z0-9._-]{0,63}$/.test(framework)
      ) {
        throw new Error(`INVALID_SSH_TARGET_CONFIG: commands.${key}.method.framework is invalid`);
      }
      method = { framework };
    } else {
      method = detectMethodFromArgv(argv as string[]);
    }
    result.push({
      key,
      id: meta.id,
      evidenceType: meta.evidenceType,
      timeoutMs,
      argv: (argv as string[]).map((part) => String(part)),
      ...(method ? { method } : {}),
    });
  }
  return result;
}

function normalizeRelativeRepoPath(raw: unknown, targetRef: string): string {
  if (raw === undefined || raw === null || raw === "") return ".";
  if (typeof raw !== "string") {
    throw new Error(`INVALID_SSH_TARGET_CONFIG: targets[${targetRef}].repositoryPath must be a string`);
  }
  if (path.isAbsolute(raw)) {
    throw new Error(`INVALID_SSH_TARGET_CONFIG: targets[${targetRef}].repositoryPath must be relative`);
  }
  const normalized = path.posix.normalize(raw.replaceAll("\\", "/"));
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`INVALID_SSH_TARGET_CONFIG: targets[${targetRef}].repositoryPath escapes workspacePath`);
  }
  return normalized;
}

function requireAbsolutePath(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || !path.isAbsolute(value) || value === "/") {
    throw new Error(`INVALID_SSH_TARGET_CONFIG: ${label} must be an absolute path`);
  }
  return value.trim();
}

function optionalAbsolutePath(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return requireAbsolutePath(value, label);
}

export function parseSshTargetsJson(rawJson: string): SshTargetConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("INVALID_SSH_TARGET_CONFIG: malformed JSON");
  }
  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).targets)
      ? ((parsed as Record<string, unknown>).targets as unknown[])
      : null;
  if (!rawList) {
    throw new Error("INVALID_SSH_TARGET_CONFIG: expected targets array");
  }
  const seen = new Set<string>();
  const targets: SshTargetConfig[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`INVALID_SSH_TARGET_CONFIG: targets[${i}] must be an object`);
    }
    const r = item as Record<string, unknown>;
    if (!isValidSshTargetRef(r.targetRef)) {
      throw new Error(`INVALID_SSH_TARGET_CONFIG: targets[${i}].targetRef is invalid`);
    }
    if (seen.has(r.targetRef)) {
      throw new Error(`INVALID_SSH_TARGET_CONFIG: duplicate targetRef ${r.targetRef}`);
    }
    seen.add(r.targetRef);

    const host = typeof r.host === "string" ? r.host.trim() : "";
    if (!host || /\s/.test(host) || host.startsWith("-")) {
      throw new Error(`INVALID_SSH_TARGET_CONFIG: targets[${r.targetRef}].host is invalid`);
    }
    const port = r.port === undefined ? 22 : Number(r.port);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new Error(`INVALID_SSH_TARGET_CONFIG: targets[${r.targetRef}].port is invalid`);
    }
    const user = typeof r.user === "string" ? r.user.trim() : "";
    if (!user || /\s/.test(user) || user.startsWith("-")) {
      throw new Error(`INVALID_SSH_TARGET_CONFIG: targets[${r.targetRef}].user is invalid`);
    }
    const privateKeyPath = requireAbsolutePath(r.privateKeyPath, `targets[${r.targetRef}].privateKeyPath`);
    const knownHostsPath = requireAbsolutePath(r.knownHostsPath, `targets[${r.targetRef}].knownHostsPath`);
    const workspacePath = requireAbsolutePath(r.workspacePath, `targets[${r.targetRef}].workspacePath`);
    if (r.editablePaths !== undefined && r.repositoryPath !== undefined) {
      throw new Error(`INVALID_SSH_TARGET_CONFIG: targets[${r.targetRef}].repositoryPath and editablePaths are mutually exclusive`);
    }
    const repositoryPath = r.editablePaths === undefined ? normalizeRelativeRepoPath(r.repositoryPath, r.targetRef) : ".";
    let editablePaths: string[] | undefined;
    if (r.editablePaths !== undefined) {
      try {
        editablePaths = normalizeEditablePaths(r.editablePaths);
      } catch {
        throw new Error(`INVALID_SSH_TARGET_CONFIG: targets[${r.targetRef}].editablePaths must be a non-empty list of relative paths`);
      }
    }
    const buildDir = optionalAbsolutePath(r.buildDir, `targets[${r.targetRef}].buildDir`);
    const tmpDir = optionalAbsolutePath(r.tmpDir, `targets[${r.targetRef}].tmpDir`);
    const sharedCacheDir = optionalAbsolutePath(r.sharedCacheDir, `targets[${r.targetRef}].sharedCacheDir`);
    const stateDir =
      optionalAbsolutePath(r.stateDir, `targets[${r.targetRef}].stateDir`) ??
      tmpDir ??
      "/var/tmp/team-skill-hub-remote";
    const envSetupCommand =
      typeof r.envSetupCommand === "string" && r.envSetupCommand.trim() ? r.envSetupCommand.trim() : undefined;
    const toolchainVersion =
      typeof r.toolchainVersion === "string" && r.toolchainVersion.trim() ? r.toolchainVersion.trim() : undefined;
    const sdkVersion = typeof r.sdkVersion === "string" && r.sdkVersion.trim() ? r.sdkVersion.trim() : undefined;
    let cliPaths: Record<string, string> | undefined;
    if (r.cliPaths !== undefined && r.cliPaths !== null) {
      if (typeof r.cliPaths !== "object" || Array.isArray(r.cliPaths)) {
        throw new Error(`INVALID_SSH_TARGET_CONFIG: targets[${r.targetRef}].cliPaths must be an object`);
      }
      cliPaths = {};
      for (const [cliName, cliPath] of Object.entries(r.cliPaths as Record<string, unknown>)) {
        cliPaths[cliName] = requireAbsolutePath(cliPath, `targets[${r.targetRef}].cliPaths.${cliName}`);
      }
    }
    const commands = normalizeSshTargetCommands(r.commands);
    const allowRoot = r.allowRoot === true;
    const rawSandboxMode = typeof r.sandboxMode === "string" ? r.sandboxMode.trim() : undefined;
    if (rawSandboxMode !== undefined && rawSandboxMode !== "auto" && rawSandboxMode !== "unshare" && rawSandboxMode !== "os-account") {
      throw new Error(`INVALID_SSH_TARGET_CONFIG: targets[${r.targetRef}].sandboxMode must be auto, unshare, or os-account`);
    }
    const sandboxMode = rawSandboxMode as "auto" | "unshare" | "os-account" | undefined;

    targets.push({
      targetRef: r.targetRef,
      host,
      port,
      user,
      ...(sandboxMode ? { sandboxMode } : {}),
      privateKeyPath,
      knownHostsPath,
      workspacePath,
      repositoryPath,
      ...(editablePaths ? { editablePaths } : {}),
      ...(buildDir ? { buildDir } : {}),
      ...(tmpDir ? { tmpDir } : {}),
      ...(sharedCacheDir ? { sharedCacheDir } : {}),
      stateDir,
      ...(envSetupCommand ? { envSetupCommand } : {}),
      ...(toolchainVersion ? { toolchainVersion } : {}),
      ...(sdkVersion ? { sdkVersion } : {}),
      ...(cliPaths ? { cliPaths } : {}),
      commands,
      allowRoot,
    });
  }
  return targets;
}

export function parseSshTargetsFile(filePath: string): SshTargetConfig[] {
  const absolute = requireAbsolutePath(filePath, "EXPERT_SSH_TARGETS_FILE");
  const raw = readFileSync(absolute, "utf8");
  return parseSshTargetsJson(raw);
}

export function computeSshTargetConfigRevision(target: SshTargetConfig): string {
  const canonical = {
    targetRef: target.targetRef,
    host: target.host,
    port: target.port,
    user: target.user,
    workspacePath: target.workspacePath,
    repositoryPath: target.repositoryPath,
    ...(target.editablePaths ? { editablePaths: normalizeEditablePaths(target.editablePaths) } : {}),
    buildDir: target.buildDir ?? null,
    tmpDir: target.tmpDir ?? null,
    sharedCacheDir: target.sharedCacheDir ?? null,
    stateDir: target.stateDir,
    envSetupCommand: target.envSetupCommand ?? null,
    toolchainVersion: target.toolchainVersion ?? null,
    sdkVersion: target.sdkVersion ?? null,
    cliPaths: target.cliPaths
      ? Object.fromEntries(Object.entries(target.cliPaths).sort(([a], [b]) => a.localeCompare(b)))
      : null,
    allowRoot: target.allowRoot,
    commands: target.commands.map((cmd) => ({
      key: cmd.key,
      id: cmd.id,
      evidenceType: cmd.evidenceType,
      timeoutMs: cmd.timeoutMs,
      argv: cmd.argv,
      ...(cmd.method ? { method: cmd.method } : {}),
    })),
  };
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex").slice(0, 16);
}

export function sshTargetCapabilitySummary(
  target: SshTargetConfig,
  probe: {
    clis: string[];
    status?: SshTargetCapabilitySummary["status"];
    updatedAt?: number;
    errorCode?: string;
    blockedReason?: string;
  },
): SshTargetCapabilitySummary {
  return {
    targetRef: target.targetRef,
    targetConfigRevision: computeSshTargetConfigRevision(target),
    status: probe.status ?? "ready",
    clis: [...new Set(probe.clis)].sort(),
    stages: target.commands.map((cmd) => ({
      id: cmd.id,
      evidenceType: cmd.evidenceType,
      timeoutMs: cmd.timeoutMs,
      ...(cmd.method ? { method: cmd.method } : {}),
    })),
    updatedAt: probe.updatedAt ?? Date.now(),
    ...(probe.errorCode ? { errorCode: probe.errorCode } : {}),
    ...(probe.blockedReason ? { blockedReason: probe.blockedReason } : {}),
  };
}

export function sshTargetStagesToInternalSteps(
  stages: readonly SshTargetVerificationStageSummary[],
): VerificationPolicyStep[] {
  return stages.map((stage) => ({
    id: stage.id,
    type: "target_command",
    evidenceType: stage.evidenceType,
    timeoutMs: stage.timeoutMs,
    argv: [],
    ...(stage.method ? { method: structuredClone(stage.method) } : {}),
  }));
}

export function evidenceTypeToCommandKey(evidenceType: string): SshTargetCommandKey | undefined {
  if (evidenceType === "build") return "build";
  if (evidenceType === "unit_test" || evidenceType === "unit-test") return "unitTest";
  if (evidenceType === "integration_test" || evidenceType === "integration-test") return "integrationTest";
  return undefined;
}

export function selectSshTargetVerificationSteps(
  stages: readonly (NormalizedSshTargetCommand | SshTargetVerificationStageSummary)[],
  evidenceType: string,
  requiredMethod?: Readonly<Record<string, string>>,
): (NormalizedSshTargetCommand | SshTargetVerificationStageSummary)[] {
  const byType = stages.filter((s) => s.id === evidenceType || s.evidenceType === evidenceType);
  if (byType.length === 0) {
    const key = evidenceTypeToCommandKey(evidenceType);
    const keyHint = key ? ` (configure commands.${key})` : "";
    throw new Error(`VERIFICATION_CAPABILITY_NOT_CONFIGURED: missing ${evidenceType}${keyHint}`);
  }
  if (requiredMethod) {
    const matching = byType.filter((s) =>
      Object.entries(requiredMethod).every(([k, v]) => s.method?.[k as "framework"] === v),
    );
    if (matching.length === 0) {
      throw new Error(
        `VERIFICATION_METHOD_NOT_CONFIGURED: missing ${evidenceType} with method ${JSON.stringify(requiredMethod)}`,
      );
    }
    return matching;
  }
  return byType;
}
