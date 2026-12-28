import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import { buildMultiRepoDockerMounts, type MultiRepoDockerMountInput } from "./workspace-role-isolation.js";
import {
  sanitizeVerificationOutputTail,
  type VerificationPolicyStep,
  type VerificationRunResult,
} from "./verification-policy.js";

const MAX_VERIFICATION_TAIL_BYTES = 8_192;

export interface VerificationDockerResult {
  exitCode: number | null;
  timedOut: boolean;
  processError?: boolean;
  outputTail?: string;
}

export type VerificationDockerRunner = (
  args: readonly string[],
  timeoutMs: number,
  signal: AbortSignal,
) => Promise<VerificationDockerResult>;

export interface VerificationContainerOptions {
  image: string;
  containerNamePrefix: string;
  supplementalGroupId?: number;
  primaryGroupId?: number;
  runAsUid?: number;
  runAsGid?: number;
  tmpfsSizeMb?: number;
  runDocker?: VerificationDockerRunner;
  multiRepoIsolation?: MultiRepoDockerMountInput;
}

function removeContainer(name: string): void {
  try {
    const cleanup = spawn("docker", ["rm", "-f", name], { stdio: "ignore" });
    cleanup.unref();
  } catch {
    /* Best effort; the container also uses --rm. */
  }
}

function defaultRunDocker(
  args: readonly string[],
  timeoutMs: number,
  signal: AbortSignal,
): Promise<VerificationDockerResult> {
  if (signal.aborted) return Promise.reject(new Error("VERIFICATION_CANCELLED"));
  return new Promise((resolve, reject) => {
    const nameIndex = args.indexOf("--name");
    const containerName = nameIndex >= 0 ? args[nameIndex + 1] : undefined;
    const child = spawn("docker", [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let tailBuffer: Buffer = Buffer.alloc(0);
    const appendChunk = (chunk: Buffer | string) => {
      try {
        const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        if (incoming.length === 0) return;
        const combined = tailBuffer.length > 0 ? Buffer.concat([tailBuffer, incoming]) : incoming;
        tailBuffer =
          combined.length > MAX_VERIFICATION_TAIL_BYTES
            ? combined.subarray(combined.length - MAX_VERIFICATION_TAIL_BYTES)
            : combined;
      } catch {
        /* Best-effort diagnostic tail capture; never fail the runner. */
      }
    };
    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);
    let settled = false;
    let timedOut = false;
    const capturedTail = () => {
      try {
        return tailBuffer.length > 0 ? sanitizeVerificationOutputTail(tailBuffer.toString("utf8")) : undefined;
      } catch {
        return undefined;
      }
    };
    const finish = (result: VerificationDockerResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      const outputTail = result.outputTail ?? capturedTail();
      resolve(outputTail ? { ...result, outputTail } : result);
    };
    const stop = () => {
      if (containerName) removeContainer(containerName);
      child.kill("SIGKILL");
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop();
      reject(new Error("VERIFICATION_CANCELLED"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      stop();
    }, timeoutMs);
    child.once("error", () => finish({ exitCode: null, timedOut: false, processError: true }));
    child.once("close", (code) => finish({ exitCode: typeof code === "number" ? code : null, timedOut }));
  });
}

export function buildVerificationDockerArgs(
  workspacePath: string,
  step: VerificationPolicyStep,
  options: VerificationContainerOptions,
): string[] {
  if (!path.isAbsolute(workspacePath) || workspacePath === path.parse(workspacePath).root) {
    throw new Error("INVALID_VERIFICATION_WORKSPACE");
  }
  if (!options.image || options.image.startsWith("-") || /[\r\n\0]/.test(options.image)) {
    throw new Error("INVALID_VERIFICATION_IMAGE");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(options.containerNamePrefix)) {
    throw new Error("INVALID_VERIFICATION_CONTAINER");
  }
  if (
    options.supplementalGroupId !== undefined &&
    (!Number.isSafeInteger(options.supplementalGroupId) || options.supplementalGroupId < 1)
  ) {
    throw new Error("INVALID_VERIFICATION_GROUP");
  }
  if (
    options.primaryGroupId !== undefined &&
    (!Number.isSafeInteger(options.primaryGroupId) || options.primaryGroupId < 1)
  ) {
    throw new Error("INVALID_VERIFICATION_GROUP");
  }
  const hasRunAsIdentity = options.runAsUid !== undefined || options.runAsGid !== undefined;
  if (
    hasRunAsIdentity &&
    (!Number.isSafeInteger(options.runAsUid) ||
      !Number.isSafeInteger(options.runAsGid) ||
      Number(options.runAsUid) <= 0 ||
      Number(options.runAsGid) <= 0)
  ) {
    throw new Error("INVALID_VERIFICATION_IDENTITY");
  }
  const runUid = hasRunAsIdentity ? Number(options.runAsUid) : 10001;
  const runGid = hasRunAsIdentity ? Number(options.runAsGid) : (options.primaryGroupId ?? 10001);
  const tmpfsSizeMb = options.tmpfsSizeMb ?? 1024;
  if (!Number.isSafeInteger(tmpfsSizeMb) || tmpfsSizeMb < 64 || tmpfsSizeMb > 4096) {
    throw new Error("INVALID_VERIFICATION_TMPFS_SIZE");
  }
  if (!step.argv[0] || step.argv.some((arg) => !arg || arg.includes("\0"))) {
    throw new Error("INVALID_VERIFICATION_COMMAND");
  }
  const suffix = createHash("sha256").update(`${options.containerNamePrefix}:${step.id}`).digest("hex").slice(0, 20);
  const containerName = `verify-${suffix}`;
  return [
    "run",
    "--rm",
    "--name",
    containerName,
    "--init",
    "--network",
    "none",
    ...(hasRunAsIdentity
      ? ["--user", `${runUid}:${runGid}`]
      : options.primaryGroupId !== undefined
        ? ["--user", `10001:${options.primaryGroupId}`]
        : []),
    ...(!hasRunAsIdentity &&
    options.supplementalGroupId !== undefined &&
    options.supplementalGroupId !== options.primaryGroupId
      ? ["--group-add", String(options.supplementalGroupId)]
      : []),
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "128",
    "--memory",
    "512m",
    "--cpus",
    "2",
    ...(options.multiRepoIsolation
      ? buildMultiRepoDockerMounts({
          ...options.multiRepoIsolation,
          role: options.multiRepoIsolation.role === "developer" ? "build" : options.multiRepoIsolation.role,
        })
      : ["--mount", `type=bind,src=${workspacePath},dst=/workspace,readonly`]),
    "--tmpfs",
    `/tmp:rw,exec,uid=${runUid},gid=${runGid},size=${tmpfsSizeMb}m`,
    "--tmpfs",
    `/home/expert:rw,uid=${runUid},gid=${runGid},size=64m`,
    "--env",
    "HOME=/home/expert",
    "--env",
    "GIT_CONFIG_COUNT=1",
    "--env",
    "GIT_CONFIG_KEY_0=safe.directory",
    "--env",
    "GIT_CONFIG_VALUE_0=/workspace",
    "--workdir",
    "/workspace",
    "--entrypoint",
    step.argv[0],
    options.image,
    ...step.argv.slice(1),
  ];
}

async function runStep(
  workspacePath: string,
  step: VerificationPolicyStep,
  signal: AbortSignal,
  options: VerificationContainerOptions,
): Promise<VerificationRunResult> {
  if (signal.aborted) throw new Error("VERIFICATION_CANCELLED");
  const startedAt = Date.now();
  const runDocker = options.runDocker ?? defaultRunDocker;
  const dockerArgs = buildVerificationDockerArgs(workspacePath, step, options);
  let execution: VerificationDockerResult;
  try {
    execution = await runDocker(dockerArgs, step.timeoutMs, signal);
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.message === "VERIFICATION_CANCELLED")) throw error;
    execution = { exitCode: null, timedOut: false, processError: true };
  }
  const outputTail = sanitizeVerificationOutputTail(execution.outputTail);
  return {
    stepId: step.id,
    type: step.type,
    evidenceType: step.evidenceType,
    status: execution.exitCode === 0 && !execution.timedOut && !execution.processError ? "passed" : "failed",
    exitCode: execution.exitCode,
    durationMs: Math.max(0, Date.now() - startedAt),
    errorCode: execution.timedOut
      ? "VERIFICATION_TIMEOUT"
      : execution.processError
        ? "VERIFICATION_PROCESS_FAILED"
        : execution.exitCode === 0
          ? null
          : "VERIFICATION_EXIT_NONZERO",
    ...(outputTail ? { outputTail } : {}),
  };
}

export async function runVerificationPolicy(
  workspacePath: string,
  policy: readonly VerificationPolicyStep[],
  signal: AbortSignal,
  options: VerificationContainerOptions,
): Promise<VerificationRunResult[]> {
  if (signal.aborted) throw new Error("VERIFICATION_CANCELLED");
  const results: VerificationRunResult[] = [];
  for (const step of policy) results.push(await runStep(workspacePath, step, signal, options));
  return results;
}
