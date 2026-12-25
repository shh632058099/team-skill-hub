import { spawn } from "node:child_process";
import type { RemoteCommandTransport } from "./remote-command-transport.js";

export interface GitCommandRequest {
  cwd: string;
  args: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface GitCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface GitCommandRunner {
  run(req: GitCommandRequest): Promise<GitCommandResult>;
}

export class LocalGitCommandRunner implements GitCommandRunner {
  async run(req: GitCommandRequest): Promise<GitCommandResult> {
    return await new Promise<GitCommandResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;
      const child = spawn("git", req.args, {
        cwd: req.cwd,
        env: { ...process.env, ...(req.env ?? {}) },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({ exitCode, stdout, stderr, timedOut });
      };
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
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      child.on("error", (err) => {
        stderr += err.message;
        finish(null);
      });
      child.on("close", (code) => finish(code));
    });
  }
}

export class RemoteGitCommandRunner implements GitCommandRunner {
  constructor(private readonly transport: RemoteCommandTransport) {}

  async run(req: GitCommandRequest): Promise<GitCommandResult> {
    const res = await this.transport.exec({
      cwd: req.cwd,
      argv: ["git", ...req.args],
      env: req.env,
      timeoutMs: req.timeoutMs,
    });
    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      timedOut: res.timedOut,
    };
  }
}
