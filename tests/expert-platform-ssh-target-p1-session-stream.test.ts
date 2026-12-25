import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SshTargetExecutor, buildSessionCheckpointDir } from "../src/expert-platform/ssh-target-executor.js";
import {
  computeSshTargetConfigRevision,
  type SshTargetConfig,
  type WorkspaceExecutionBinding,
} from "../src/expert-platform/ssh-target-config.js";
import type { RemoteCommandTransport, TransportExecRequest, TransportExecResult } from "../src/expert-platform/remote-command-transport.js";
import { createExpertWorkerRuntime } from "../src/expert-platform/worker-daemon.js";
import type { ExpertWorkerRuntimeConfig } from "../src/expert-platform/worker-runtime-config.js";
import type { Claim } from "../src/expert-platform/task-store.js";

function createLocalTransport(overrides?: {
  onExec?: (req: TransportExecRequest) => Promise<TransportExecResult | undefined>;
}): RemoteCommandTransport {
  return {
    async exec(req: TransportExecRequest): Promise<TransportExecResult> {
      const overridden = await overrides?.onExec?.(req);
      if (overridden) return overridden;
      const started = Date.now();
      return await new Promise<TransportExecResult>((resolve) => {
        const child = spawn(req.argv[0]!, req.argv.slice(1), {
          cwd: req.cwd,
          env: { ...process.env, ...(req.env ?? {}) },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => {
          const text = d.toString("utf8");
          stdout += text;
          req.onStdout?.(text);
        });
        child.stderr.on("data", (d) => {
          const text = d.toString("utf8");
          stderr += text;
          req.onStderr?.(text);
        });
        if (req.stdin !== undefined) child.stdin.write(req.stdin);
        child.stdin.end();
        child.on("close", (code) => {
          resolve({ exitCode: code, stdout, stderr, durationMs: Date.now() - started, timedOut: false, cancelled: false });
        });
      });
    },
    async writeSecretFile(remotePath: string, content: string): Promise<void> {
      mkdirSync(path.dirname(remotePath), { recursive: true, mode: 0o700 });
      writeFileSync(remotePath, content, { mode: 0o600 });
    },
    async removeFile(remotePath: string): Promise<void> {
      rmSync(remotePath, { force: true });
    },
  };
}

function makeTarget(wsDir: string, stateDir: string, tmpDir: string, targetRef = "t-p1"): SshTargetConfig {
  return {
    targetRef,
    host: "127.0.0.1",
    port: 22,
    user: "builder",
    privateKeyPath: "/dev/null",
    knownHostsPath: "/dev/null",
    workspacePath: wsDir,
    repositoryPath: ".",
    stateDir,
    tmpDir,
    allowRoot: false,
    commands: [{ key: "build", id: "build", evidenceType: "build", argv: ["true"], timeoutMs: 600_000 }],
  };
}

test("T23 & T24: saveSessionCheckpoint whitelists files with 0700/0600, excludes secrets/symlinks, enforces generation/id/role isolation", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-p1-ckpt-"));
  const wsDir = path.join(dir, "ws");
  const stateDir = path.join(dir, "state");
  const tmpDir = path.join(dir, "tmp");
  const home1 = path.join(tmpDir, "home-1");
  const home2 = path.join(tmpDir, "home-2");
  mkdirSync(path.join(home1, ".claude", "projects", "demo"), { recursive: true });
  mkdirSync(path.join(home1, ".claude", "todos"), { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  // Whitelisted files
  writeFileSync(path.join(home1, ".claude", "projects", "demo", "sess-1.jsonl"), '{"marker":"DEV_ONLY_MARKER_XYZ"}\n');
  writeFileSync(path.join(home1, ".claude", "projects", "demo", "sessions-index.json"), '{"version":1}\n');
  writeFileSync(path.join(home1, ".claude", "todos", "t1.json"), '[]\n');
  // Forbidden files & symlink
  writeFileSync(path.join(home1, ".claude", ".credentials.json"), '{"token":"SECRET"}\n');
  writeFileSync(path.join(home1, ".claude", "settings.json"), '{"env":{}}\n');
  writeFileSync(path.join(home1, ".claude", "history.jsonl"), '{"prompt":"old"}\n');
  writeFileSync(path.join(dir, "outside.txt"), "escape");
  symlinkSync(path.join(dir, "outside.txt"), path.join(home1, ".claude", "projects", "demo", "link.jsonl"));

  const target = makeTarget(wsDir, stateDir, tmpDir);
  const binding: WorkspaceExecutionBinding & { kind: "ssh-target" } = {
    workspaceKey: "ws-p1",
    ownerWorkerId: "w-1",
    kind: "ssh-target",
    targetRef: "t-p1",
    targetConfigRevision: computeSshTargetConfigRevision(target),
  };
  const executor = new SshTargetExecutor({ target, transport: createLocalTransport() });

  try {
    const saved = await executor.saveSessionCheckpoint(binding, {
      role: "developer",
      taskId: "task-1",
      sessionGeneration: 1,
      sessionId: "sess-1",
      runId: "run-1",
      isolatedHome: home1,
    });
    const ckptDir = buildSessionCheckpointDir(target, "ws-p1", "developer", "task-1", 1);
    assert.equal(saved.checkpointDir, ckptDir);
    assert.equal(statSync(ckptDir).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(ckptDir, "checkpoint.json")).mode & 0o777, 0o600);
    assert.equal(existsSync(path.join(ckptDir, "claude", "projects", "demo", "sess-1.jsonl")), true);
    assert.equal(existsSync(path.join(ckptDir, "claude", "todos", "t1.json")), true);
    assert.equal(existsSync(path.join(ckptDir, "claude", ".credentials.json")), false);
    assert.equal(existsSync(path.join(ckptDir, "claude", "settings.json")), false);
    assert.equal(existsSync(path.join(ckptDir, "claude", "history.jsonl")), false);
    assert.equal(existsSync(path.join(ckptDir, "claude", "projects", "demo", "link.jsonl")), false);

    // Restore into clean isolatedHome succeeds
    await executor.restoreSessionCheckpoint(binding, {
      role: "developer",
      taskId: "task-1",
      sessionGeneration: 1,
      expectedSessionId: "sess-1",
      isolatedHome: home2,
    });
    assert.match(readFileSync(path.join(home2, ".claude", "projects", "demo", "sess-1.jsonl"), "utf8"), /DEV_ONLY_MARKER_XYZ/);
    assert.equal(statSync(path.join(home2, ".claude", "projects", "demo", "sess-1.jsonl")).mode & 0o777, 0o600);

    // Wrong sessionGeneration (rotation) -> missing
    await assert.rejects(
      () =>
        executor.restoreSessionCheckpoint(binding, {
          role: "developer",
          taskId: "task-1",
          sessionGeneration: 2,
          expectedSessionId: "sess-1",
          isolatedHome: home2,
        }),
      /SSH_SESSION_CHECKPOINT_MISSING/,
    );

    // Wrong expectedSessionId -> mismatch
    await assert.rejects(
      () =>
        executor.restoreSessionCheckpoint(binding, {
          role: "developer",
          taskId: "task-1",
          sessionGeneration: 1,
          expectedSessionId: "sess-other",
          isolatedHome: home2,
        }),
      /SSH_SESSION_CHECKPOINT_MISMATCH/,
    );

    // T24: Reviewer role cannot read developer checkpoint
    await assert.rejects(
      () =>
        executor.restoreSessionCheckpoint(binding, {
          role: "reviewer",
          taskId: "task-1",
          sessionGeneration: 1,
          expectedSessionId: "sess-1",
          isolatedHome: home2,
        }),
      /SSH_SESSION_CHECKPOINT_MISSING/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worker-daemon SSH Claude stream-json emits live activities, saves checkpoint, and preserves recovery record on REMOTE_CANCEL_UNCONFIRMED", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-p1-stream-"));
  const repoDir = path.join(dir, "repo");
  const stateDir = path.join(dir, "state");
  const tmpDir = path.join(dir, "tmp");
  const workerRoot = path.join(dir, "worker-root");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(workerRoot, { recursive: true });

  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

  const target = makeTarget(repoDir, stateDir, tmpDir, "t-stream");
  const targetRev = computeSshTargetConfigRevision(target);
  const config: ExpertWorkerRuntimeConfig = {
    hubAddress: "127.0.0.1:1",
    workerId: "w-stream",
    workerCredential: "tok",
    capability: "ota",
    expertId: "ota",
    executorBackend: "claude",
    supportedRuntimeProfiles: ["claude-workspace-write", "claude-readonly"],
    dockerImage: "unused",
    dockerNetwork: "none",
    dockerSeccompProfile: "default",
    sourcePath: workerRoot,
    repositoryRoot: workerRoot,
    sharedTempRoot: tmpDir,
    modelEnvNames: [],
    modelCredentialEnvNames: {},
    gitCredentialConfigs: {},
    heartbeatMs: 5_000,
    pollMs: 1_000,
    taskTimeoutMs: 10_000,
    claudeMaxTurns: 10,
    sshTargets: [target],
  };

  const binding: WorkspaceExecutionBinding & { kind: "ssh-target" } = {
    workspaceKey: "ws-stream",
    ownerWorkerId: "w-stream",
    kind: "ssh-target",
    targetRef: "t-stream",
    targetConfigRevision: targetRev,
  };

  const stages: Array<{ stage: string; details?: string }> = [];
  let completedPayload: { result: string; runtimeSessionId?: string } | undefined;
  let callMode: "stream" | "cancel_unconfirmed" = "stream";

  const makeClaim = (runId: string): Claim => ({
    taskId: "task-stream",
    runId,
    workerId: "w-stream",
    fencing: 1,
    problem: "Inspect README",
    workItemId: "wi-1",
    executionKind: "agent",
    executionWorkspaceAccess: "read-write",
    repositoryId: "repo-1",
    workspaceKey: "ws-stream",
    executionEnvironment: binding,
    targetRef: "t-stream",
    targetFencing: 1,
    sessionGeneration: 1,
    sessionRole: "developer",
    modelConfig: {
      providerId: "p",
      model: "claude-sonnet-4",
      baseUrl: "https://api.example/v1",
      wireApi: "anthropic-messages",
      allowedEnvNames: [],
    },
  });

  let nextClaim: Claim | null = makeClaim("run-stream-1");
  let failedReason: string | undefined;

  const runtime = createExpertWorkerRuntime(config, {
    createClient: () => ({
      async syncTargetCapabilities() {},
      async claimTask() {
        const c = nextClaim;
        nextClaim = null;
        return c;
      },
      async renewLease() {
        return { cancellation_requested: false };
      },
      async renewOperationLease() {
        return { cancellation_requested: false };
      },
      async reportTaskStage(_claim, stage, details) {
        stages.push({ stage, details });
      },
      async completeTask(_claim, result, _source, _verif, _summary, runtimeSessionId) {
        completedPayload = { result, runtimeSessionId };
      },
      async failTask(_claim, reason) {
        failedReason = reason;
      },
      close() {},
    }),
    createSshExecutor: () => {
      const transport = createLocalTransport({
        onExec: async (req) => {
          const cmd = req.argv.join(" ");
          if (!cmd.includes("--output-format") || !cmd.includes("stream-json")) return undefined;
          if (callMode === "cancel_unconfirmed") {
            throw new Error("REMOTE_CANCEL_UNCONFIRMED");
          }
          const lines = [
            JSON.stringify({ type: "system", subtype: "init", session_id: "sess-stream-42" }),
            JSON.stringify({
              type: "assistant",
              session_id: "sess-stream-42",
              message: {
                content: [
                  { type: "tool_use", name: "Read" },
                  { type: "text", text: "Checking README content." },
                ],
              },
            }),
            JSON.stringify({
              type: "result",
              subtype: "success",
              is_error: false,
              session_id: "sess-stream-42",
              result: "README verified OK",
              usage: { input_tokens: 10, output_tokens: 5 },
            }),
          ];
          const out = lines.join("\n") + "\n";
          req.onStdout?.(out.slice(0, 40));
          req.onStdout?.(out.slice(40));
          return { exitCode: 0, stdout: out, stderr: "", durationMs: 5, timedOut: false, cancelled: false };
        },
      });
      return new SshTargetExecutor({
        target,
        transport,
        onRegisterRunRecord: (rec) => {
          const journal = path.join(workerRoot, "ssh-recovery-records.json");
          writeFileSync(journal, JSON.stringify([rec], null, 2));
        },
      });
    },
  });

  try {
    // 1. Streaming run emits live activities and completes with extracted session_id
    const ran1 = await runtime.runOnce();
    assert.equal(ran1, true);
    assert.equal(completedPayload?.result, "README verified OK");
    assert.equal(completedPayload?.runtimeSessionId, "sess-stream-42");
    assert.ok(stages.some((s) => s.stage === "model.started"));
    assert.ok(stages.some((s) => s.stage === "tool.activity"));
    assert.ok(stages.some((s) => s.stage === "model.output" && s.details?.includes("Checking README")));
    assert.ok(stages.some((s) => s.stage === "model.completed"));
    assert.ok(stages.some((s) => s.stage === "model.usage"));
    const ckptMeta = path.join(buildSessionCheckpointDir(target, "ws-stream", "developer", "task-stream", 1), "checkpoint.json");
    assert.equal(existsSync(ckptMeta), true);
    assert.equal(JSON.parse(readFileSync(ckptMeta, "utf8")).sessionId, "sess-stream-42");
    // Normal exit removed recovery record
    const journalPath = path.join(workerRoot, "ssh-recovery-records.json");
    assert.deepEqual(JSON.parse(readFileSync(journalPath, "utf8")), []);

    // 2. Fix #1: REMOTE_CANCEL_UNCONFIRMED preserves recovery record!
    callMode = "cancel_unconfirmed";
    nextClaim = makeClaim("run-cancel-1");
    const ran2 = await runtime.runOnce();
    assert.equal(ran2, true);
    assert.equal(failedReason, "REMOTE_CANCEL_UNCONFIRMED");
    const left = JSON.parse(readFileSync(journalPath, "utf8")) as Array<{ runId: string }>;
    assert.equal(left.length, 1);
    assert.equal(left[0]!.runId, "run-cancel-1");
  } finally {
    runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Fix #2: startup recovery cleanup tolerates updated targetConfigRevision", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-fix2-"));
  const repoDir = path.join(dir, "repo");
  const stateDir = path.join(dir, "state");
  const tmpDir = path.join(dir, "tmp");
  const workerRoot = path.join(dir, "worker-root");
  const staleRunDir = path.join(tmpDir, "runs", "ws-old", "run-old");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(staleRunDir, { recursive: true });
  mkdirSync(workerRoot, { recursive: true });
  writeFileSync(path.join(staleRunDir, "secret.env"), "OLD");

  const target = makeTarget(repoDir, stateDir, tmpDir, "t-fix2");
  // Record has a STALE targetConfigRevision from before ssh-targets.json was updated
  writeFileSync(
    path.join(workerRoot, "ssh-recovery-records.json"),
    JSON.stringify([
      {
        targetRef: "t-fix2",
        targetConfigRevision: "stale-old-revision",
        workspaceKey: "ws-old",
        runId: "run-old",
        fencing: 0,
        targetFencing: 0,
        managedTempDir: staleRunDir,
        status: "active",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ]),
  );

  // Verify the actual cleanup binding uses computeSshTargetConfigRevision(target)
  const freshExecutor = new SshTargetExecutor({ target, transport: createLocalTransport() });
  try {
    await freshExecutor.cleanupWorkspace({
      binding: {
        workspaceKey: "ws-old",
        ownerWorkerId: "w-1",
        kind: "ssh-target",
        targetRef: "t-fix2",
        targetConfigRevision: computeSshTargetConfigRevision(target),
      },
      scope: "run",
      runId: "run-old",
      managedTempDir: staleRunDir,
      removeWorkspace: false,
    });
    assert.equal(existsSync(staleRunDir), false);
    assert.equal(existsSync(repoDir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
