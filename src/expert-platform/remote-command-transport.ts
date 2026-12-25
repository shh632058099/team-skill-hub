import { spawn } from "node:child_process";
import type { SshTargetConfig } from "./ssh-target-config.js";

export interface TransportExecRequest {
  cwd?: string;
  argv: string[];
  env?: Record<string, string>;
  envSetupCommand?: string;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface TransportExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
}

export interface RemoteCommandTransport {
  exec(req: TransportExecRequest): Promise<TransportExecResult>;
  writeSecretFile(remotePath: string, content: string): Promise<void>;
  removeFile(remotePath: string): Promise<void>;
}

/**
 * Safely single-quote a string for POSIX sh/bash.
 * Never allows command substitution, expansion, or quote breakout.
 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Build OpenSSH arguments enforcing strict host key checking,
 * batch mode, dedicated known_hosts and keepalives.
 */
export function buildSshArgs(target: Pick<SshTargetConfig, "host" | "port" | "user" | "privateKeyPath" | "knownHostsPath">, remoteCommand: string): string[] {
  return [
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", `UserKnownHostsFile=${target.knownHostsPath}`,
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "IdentitiesOnly=yes",
    "-i", target.privateKeyPath,
    "-p", String(target.port),
    `${target.user}@${target.host}`,
    remoteCommand,
  ];
}

/**
 * Build a fixed remote wrapper script that sets cwd, optional env vars,
 * optional trusted envSetupCommand, and execs argv cleanly without
 * interpolating task text into the shell.
 */
export function buildRemoteShellCommand(req: {
  cwd?: string;
  argv: readonly string[];
  env?: Record<string, string>;
  envSetupCommand?: string;
}): string {
  const parts: string[] = ["set -e"];
  if (req.cwd) {
    parts.push(`cd ${shellQuote(req.cwd)}`);
  }
  if (req.env) {
    for (const [k, v] of Object.entries(req.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
        throw new Error(`INVALID_REMOTE_ENV_NAME: ${k}`);
      }
      parts.push(`export ${k}=${shellQuote(v)}`);
    }
  }
  if (req.envSetupCommand) {
    parts.push(req.envSetupCommand);
  }
  if (req.argv.length > 0) {
    parts.push(`exec ${req.argv.map(shellQuote).join(" ")}`);
  }
  const script = parts.join("; ");
  return `bash -c ${shellQuote(script)}`;
}

export class SshCommandTransport implements RemoteCommandTransport {
  constructor(private readonly target: SshTargetConfig) {}

  async exec(req: TransportExecRequest): Promise<TransportExecResult> {
    const start = Date.now();
    const remoteCmd = buildRemoteShellCommand({
      cwd: req.cwd,
      argv: req.argv,
      env: req.env,
      envSetupCommand: req.envSetupCommand,
    });
    const args = buildSshArgs(this.target, remoteCmd);
    return await new Promise<TransportExecResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let cancelled = false;
      let settled = false;

      const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });

      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (req.signal && onAbort) req.signal.removeEventListener("abort", onAbort);
        resolve({
          exitCode,
          stdout,
          stderr,
          durationMs: Date.now() - start,
          timedOut,
          cancelled,
        });
      };

      const onAbort = req.signal
        ? () => {
            cancelled = true;
            child.kill("SIGTERM");
            setTimeout(() => {
              if (!settled) child.kill("SIGKILL");
            }, 3_000).unref();
          }
        : undefined;

      if (req.signal && onAbort) {
        if (req.signal.aborted) {
          onAbort();
        } else {
          req.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      const timer =
        req.timeoutMs && req.timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              child.kill("SIGTERM");
              setTimeout(() => {
                if (!settled) child.kill("SIGKILL");
              }, 3_000).unref();
            }, req.timeoutMs)
          : undefined;
      timer?.unref();

      child.stdout.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stdout += text;
        req.onStdout?.(text);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stderr += text;
        req.onStderr?.(text);
      });
      child.on("error", (err) => {
        stderr += err.message;
        finish(null);
      });
      child.on("close", (code) => {
        finish(code);
      });

      if (req.stdin !== undefined) {
        child.stdin.write(req.stdin, "utf8");
      }
      child.stdin.end();
    });
  }

  async writeSecretFile(remotePath: string, content: string): Promise<void> {
    const quoted = shellQuote(remotePath);
    const parent = shellQuote(remotePath.replace(/\/[^/]+$/, "") || "/");
    const script = `umask 077 && mkdir -p ${parent} && chmod 700 ${parent} && cat > ${quoted} && chmod 600 ${quoted}`;
    const args = buildSshArgs(this.target, `bash -c ${shellQuote(script)}`);
    const result = await new Promise<{ exitCode: number | null; stderr: string }>((resolve) => {
      let stderr = "";
      const child = spawn("ssh", args, { stdio: ["pipe", "ignore", "pipe"] });
      child.stderr.on("data", (c: Buffer) => {
        stderr += c.toString("utf8");
      });
      child.on("error", (err) => resolve({ exitCode: null, stderr: err.message }));
      child.on("close", (code) => resolve({ exitCode: code, stderr }));
      child.stdin.write(content, "utf8");
      child.stdin.end();
    });
    if (result.exitCode !== 0) {
      throw new Error(`SSH_WRITE_SECRET_FAILED: exit=${result.exitCode} ${result.stderr.trim()}`);
    }
  }

  async removeFile(remotePath: string): Promise<void> {
    const result = await this.exec({ argv: ["rm", "-f", "--", remotePath] });
    if (result.exitCode !== 0) {
      throw new Error(`SSH_REMOVE_FILE_FAILED: exit=${result.exitCode} ${result.stderr.trim()}`);
    }
  }
}
