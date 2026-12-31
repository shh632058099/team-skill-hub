import { spawn } from "node:child_process";
import { parseCodexJsonlResult } from "./codex-runtime.js";
import { JsonlReader } from "./jsonl-reader.js";
import {
  classifyModelFailureEvent,
  mapExecutionActivity,
  StreamResultCollector,
  sanitizeModelOutputPreview,
  type ExecutionActivity,
} from "./execution-activity.js";
import { ExecutorFailureError, modelFailureDiagnostic, type ExecutorFailureDiagnostic } from "./executor-diagnostic.js";

function sanitizedStderrHint(stderr: string): string {
  if (/install: cannot open .* for reading: Permission denied/i.test(stderr))
    return "agent startup cannot read a mounted file";
  if (/bwrap/i.test(stderr)) return "executor sandbox initialization failed";
  if (/mount source path|mounting.*permission denied|permission denied.*mount/i.test(stderr))
    return "Docker bind mount permission failure";
  if (/Error loading config file: open .*\.docker\/config\.json: permission denied/i.test(stderr))
    return "Docker CLI cannot read its host config";
  if (/permission denied while trying to connect to the Docker daemon socket/i.test(stderr))
    return "Docker daemon socket permission denied";
  if (/EROFS: read-only file system/i.test(stderr)) return "container filesystem is read-only at a required path";
  if (/\bEACCES\b.*permission denied/i.test(stderr)) return "container path access denied";
  if (/Could not resolve proxy|proxy.*(?:refused|unreachable|timed out)/i.test(stderr))
    return "proxy connection failed";
  if (/unauthorized|authentication required|invalid api key/i.test(stderr)) return "authentication rejected";
  if (/permission denied/i.test(stderr)) return "permission denied";
  if (/network is unreachable|could not resolve host|connection refused/i.test(stderr))
    return "network connection failed";
  return stderr.trim() ? "process wrote stderr; details omitted" : "";
}

function accessTarget(stderr: string): string | undefined {
  if (!/\bEACCES\b|permission denied/i.test(stderr)) return undefined;
  if (/\/run\/expert-mcp\.json/i.test(stderr)) return "MCP_CONFIG";
  if (/\/workspace(?:\/|\b)/i.test(stderr)) return "WORKSPACE";
  if (/\/home\/expert(?:\/|\b)/i.test(stderr)) return "CONTAINER_HOME";
  if (/\/tmp(?:\/|\b)/i.test(stderr)) return "CONTAINER_TMP";
  if (/\.docker\/config\.json/i.test(stderr)) return "DOCKER_CONFIG";
  if (/\/var\/lib\/team-skill-hub-worker/i.test(stderr)) return "WORKER_RUNTIME";
  return "OTHER";
}

function classifyProcessFailure(stderr: string): string {
  if (/bwrap/i.test(stderr) || /No permissions to create a new namespace/i.test(stderr)) return "SANDBOX_INIT_FAILED";
  if (/Could not resolve proxy|proxy.*(?:refused|unreachable|timed out)|ECONNREFUSED.*proxy/i.test(stderr))
    return "PROXY_CONNECTION_FAILED";
  if (/pull access denied|manifest unknown|image not found/i.test(stderr)) return "DOCKER_IMAGE_UNAVAILABLE";
  if (/unauthorized|authentication required|invalid api key/i.test(stderr)) return "AUTHENTICATION_FAILED";
  if (/no space left on device/i.test(stderr)) return "DISK_FULL";
  if (/mount source path|mounting.*permission denied|permission denied.*mount/i.test(stderr))
    return "DOCKER_MOUNT_PERMISSION";
  if (/Error loading config file: open .*\.docker\/config\.json: permission denied/i.test(stderr))
    return "DOCKER_CONFIG_PERMISSION";
  if (/permission denied while trying to connect to the Docker daemon socket/i.test(stderr))
    return "DOCKER_SOCKET_PERMISSION";
  if (/EROFS: read-only file system/i.test(stderr)) return "READ_ONLY_FILESYSTEM";
  if (/\bEACCES\b.*permission denied/i.test(stderr)) return "FILE_ACCESS_DENIED";
  if (/permission denied/i.test(stderr)) return "PERMISSION_DENIED";
  if (/\b429\b|rate[ ._-]?limit/i.test(stderr)) return "MODEL_RATE_LIMITED";
  if (/\b5(?:00|02|03|04)\b|upstream.*(?:overload|unavailable|failed)|provider.*(?:overload|unavailable)/i.test(stderr))
    return "MODEL_REQUEST_FAILED";
  if (/ETIMEDOUT|ECONNRESET|request.*timed? out|model.*timeout/i.test(stderr)) return "MODEL_NETWORK_FAILED";
  if (
    /network is unreachable|could not resolve host|connection refused|temporary failure in name resolution/i.test(
      stderr,
    )
  )
    return "NETWORK_CONNECTION_FAILED";
  return "PROCESS_EXIT_NONZERO";
}

const FINALIZATION_FAILURE_MESSAGES: Record<string, string> = {
  CLAUDE_RESULT_MISSING: "Claude CLI exited without a valid final result event",
  CLAUDE_RESULT_ERROR: "Claude CLI returned a final result event marked as error or invalid",
  CLAUDE_INVALID_RESULT: "Claude CLI returned an invalid or duplicate final result event",
  CODEX_TURN_FAILED: "Codex CLI reported that the agent turn failed",
  CODEX_RESULT_MISSING: "Codex CLI exited without a completed agent result",
};

function finalizationFailure(error: unknown, backend: "claude" | "codex", exitCode = 0): ExecutorFailureError | null {
  if (!(error instanceof Error)) return null;
  const message = FINALIZATION_FAILURE_MESSAGES[error.message];
  if (!message) return null;
  return new ExecutorFailureError(error.message, {
    errorCode: error.message,
    backend,
    exitCode,
    message,
  });
}

function modelStderrDiagnostic(
  stderr: string,
  backend: "claude" | "codex",
  errorCode: string,
  exitCode?: number,
): ExecutorFailureDiagnostic {
  const safe = sanitizeModelOutputPreview(stderr, 500);
  const statusMatch = /(?:HTTP\s*)?(4\d\d|5\d\d)/i.exec(stderr);
  const httpStatus = statusMatch ? Number(statusMatch[1]) : undefined;
  return {
    errorCode,
    backend,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(httpStatus && httpStatus >= 100 && httpStatus <= 599 ? { httpStatus } : {}),
    ...(safe ? { message: safe } : {}),
  };
}
/** Classify only structured model errors; never log raw stdout or provider messages. */
function inspectJsonlFailure(
  output: string,
  backend: "claude" | "codex",
  exitCode?: number,
): { errorCode: string; diagnostic: ExecutorFailureDiagnostic } | undefined {
  for (const line of output.split("\n")) {
    if (line.length > 16384 || !line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line);
      const errorCode = classifyModelFailureEvent(event);
      if (errorCode) return { errorCode, diagnostic: modelFailureDiagnostic(event, backend, errorCode, exitCode) };
    } catch {
      continue;
    }
  }
  return undefined;
}

export interface AgentProcessOptions {
  executable: string;
  args: readonly string[];
  timeoutMs: number;
  idleTimeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  onAbort?: () => Promise<void>;
  parseResult?: (output: string) => string;
  env?: NodeJS.ProcessEnv;
  /** Opt-in: consume JSONL incrementally without retaining the complete stdout. */
  streamingBackend?: "claude" | "codex";
  onActivity?: (activity: ExecutionActivity) => void;
  onRuntimeSessionId?: (sessionId: string) => void;
}
/** Low-level subprocess transport; caller must enforce container isolation. */
export async function runAgentProcess(options: AgentProcessOptions): Promise<string> {
  const limit = options.maxOutputBytes ?? (options.streamingBackend ? 64 * 1024 * 1024 : 4 * 1024 * 1024);
  if (
    !options.executable ||
    !Number.isFinite(options.timeoutMs) ||
    options.timeoutMs <= 0 ||
    (options.idleTimeoutMs !== undefined && (!Number.isFinite(options.idleTimeoutMs) || options.idleTimeoutMs <= 0)) ||
    limit <= 0
  ) {
    throw new Error("INVALID_REQUEST");
  }
  if (options.signal?.aborted) throw new Error("EXECUTOR_CANCELLED");
  return new Promise<string>((resolve, reject) => {
    const child = spawn(options.executable, [...options.args], {
      stdio: ["ignore", "pipe", "pipe"],
      ...(options.env ? { env: options.env } : {}),
      detached: process.platform !== "win32",
    });
    let settled = false;
    let terminating = false;
    let output = "";
    let structuredErrorCode: string | undefined;
    let structuredDiagnostic: ExecutorFailureDiagnostic | undefined;
    const collector = options.streamingBackend ? new StreamResultCollector(options.streamingBackend) : undefined;
    const reader = collector
      ? new JsonlReader(
          (event) => {
            collector.accept(event);
            if (!structuredErrorCode) {
              structuredErrorCode = classifyModelFailureEvent(event) ?? undefined;
              if (structuredErrorCode) {
                structuredDiagnostic = modelFailureDiagnostic(event, options.streamingBackend!, structuredErrorCode);
              }
            }
            for (const activity of mapExecutionActivity(options.streamingBackend!, event)) {
              try {
                options.onActivity?.(activity);
              } catch {
                /* Observability cannot disrupt execution. */
              }
            }
          },
          undefined,
          undefined,
          { ignoreInvalidLines: true },
        )
      : undefined;
    let bytes = 0;
    let stderrOutput = "";
    const kill = () => {
      if (child.pid && process.platform !== "win32") {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      } else child.kill("SIGKILL");
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (idleTimer) clearTimeout(idleTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else {
        try {
          if (reader) reader.finish();
          const sessionId = collector?.sessionId();
          if (sessionId) options.onRuntimeSessionId?.(sessionId);
          resolve(collector ? collector.result() : (options.parseResult ?? parseCodexJsonlResult)(output));
        } catch (parseError) {
          const finalized = options.streamingBackend
            ? finalizationFailure(parseError, options.streamingBackend, 0)
            : null;
          reject(finalized ?? parseError);
        }
      }
    };
    const terminate = (reason: "EXECUTOR_CANCELLED" | "EXECUTOR_TIMEOUT" | "EXECUTOR_IDLE_TIMEOUT") => {
      if (settled || terminating) return;
      terminating = true;
      void (async () => {
        if (options.onAbort) {
          let timeout: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              options.onAbort(),
              new Promise<void>((resolve) => {
                timeout = setTimeout(resolve, 5_000);
              }),
            ]);
          } catch {
            /* process-group termination below remains the fallback */
          } finally {
            if (timeout) clearTimeout(timeout);
          }
        }
        kill();
        finish(
          new ExecutorFailureError(reason, {
            errorCode: reason,
            backend: options.streamingBackend ?? "generic",
          }),
        );
      })();
    };
    const onAbort = () => terminate("EXECUTOR_CANCELLED");
    const hardTimer = setTimeout(() => terminate("EXECUTOR_TIMEOUT"), options.timeoutMs);
    let idleTimer: NodeJS.Timeout | undefined;
    const resetIdleTimer = () => {
      if (options.idleTimeoutMs === undefined || settled || terminating) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => terminate("EXECUTOR_IDLE_TIMEOUT"), options.idleTimeoutMs);
    };
    resetIdleTimer();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const onChunk = (chunk: Buffer, record: boolean) => {
      resetIdleTimer();
      bytes += chunk.length;
      if (bytes > limit) {
        kill();
        finish(new Error("EXECUTOR_OUTPUT_LIMIT"));
        return;
      }
      if (record) {
        if (reader) {
          try {
            reader.push(chunk);
          } catch {
            kill();
            finish(new Error("EXPERT_STREAM_INVALID"));
          }
        } else output += chunk.toString("utf8");
      } else if (stderrOutput.length < 4096)
        stderrOutput += chunk.toString("utf8").slice(0, 4096 - stderrOutput.length);
    };
    child.stdout.on("data", (chunk: Buffer) => onChunk(chunk, true));
    child.stderr.on("data", (chunk: Buffer) => onChunk(chunk, false));
    child.once("error", () => finish(new Error("EXECUTOR_PROCESS_FAILED")));
    child.once("close", (code) => {
      if (terminating) return;
      const inspected = !options.streamingBackend
        ? undefined
        : structuredErrorCode
          ? {
              errorCode: structuredErrorCode,
              diagnostic: {
                ...(structuredDiagnostic ?? {
                  errorCode: structuredErrorCode,
                  backend: options.streamingBackend,
                }),
                ...(code === null ? {} : { exitCode: code }),
              },
            }
          : code === 0
            ? undefined
            : inspectJsonlFailure(output, options.streamingBackend, code ?? undefined);
      const modelFailure = inspected?.errorCode ?? null;
      const classifiedFailure = code === 0 ? modelFailure : (modelFailure ?? classifyProcessFailure(stderrOutput));
      if (code !== 0) {
        console.error(
          JSON.stringify({
            event: "expert_worker.executor_process_failed",
            backend: options.streamingBackend ?? "generic",
            exitCode: code,
            errorCode: classifiedFailure,
            stderrHint: sanitizedStderrHint(stderrOutput),
            ...(inspected?.diagnostic.httpStatus ? { httpStatus: inspected.diagnostic.httpStatus } : {}),
            ...(inspected?.diagnostic.requestId ? { requestId: inspected.diagnostic.requestId } : {}),
            ...(inspected?.diagnostic.endpointHost ? { endpointHost: inspected.diagnostic.endpointHost } : {}),
            ...(accessTarget(stderrOutput) ? { accessTarget: accessTarget(stderrOutput) } : {}),
          }),
        );
      }
      const fallbackModelFailure =
        code !== 0 &&
        options.streamingBackend &&
        typeof classifiedFailure === "string" &&
        classifiedFailure.startsWith("MODEL_") &&
        !inspected
          ? new ExecutorFailureError(
              classifiedFailure,
              modelStderrDiagnostic(stderrOutput, options.streamingBackend, classifiedFailure, code ?? undefined),
            )
          : null;
      const processExitFailure =
        code !== 0 && options.streamingBackend && !inspected && !fallbackModelFailure
          ? new ExecutorFailureError(options.streamingBackend.toUpperCase() + "_PROCESS_EXIT_NONZERO", {
              errorCode: options.streamingBackend.toUpperCase() + "_PROCESS_EXIT_NONZERO",
              backend: options.streamingBackend,
              ...(code === null ? {} : { exitCode: code }),
              ...(sanitizeModelOutputPreview(stderrOutput, 500)
                ? { message: sanitizeModelOutputPreview(stderrOutput, 500) }
                : { message: options.streamingBackend + " CLI exited with a non-zero status" }),
            })
          : null;
      finish(
        modelFailure && inspected
          ? new ExecutorFailureError(modelFailure, inspected.diagnostic)
          : (fallbackModelFailure ??
              processExitFailure ??
              (code === 0 ? undefined : new Error("EXECUTOR_PROCESS_FAILED"))),
      );
    });
  });
}
