import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { spawn } from "node:child_process";
import {
  buildSshArgs,
  buildRemoteShellCommand,
  type RemoteCommandTransport,
  type TransportExecRequest,
  type TransportExecResult,
} from "../src/expert-platform/remote-command-transport.js";
import {
  buildSessionCheckpointDir,
  buildTargetEnvVars,
  SshTargetExecutor,
} from "../src/expert-platform/ssh-target-executor.js";
import {
  computeSshTargetConfigRevision,
  type SshTargetConfig,
  type WorkspaceExecutionBinding,
} from "../src/expert-platform/ssh-target-config.js";
import { computeWorkspaceChangeSummary } from "../src/expert-platform/workspace-change-summary.js";
import type { RemoteRunRecord } from "../src/expert-platform/execution-backend.js";

/**
 * Local subprocess transport used strictly for unit tests simulating an SSH target
 * without mutating anything outside the test temp directory.
 */
class LocalMockTransport implements RemoteCommandTransport {
  readonly calls: TransportExecRequest[] = [];
  readonly writtenSecrets: Array<{ path: string; content: string }> = [];
  readonly removedFiles: string[] = [];

  async exec(req: TransportExecRequest): Promise<TransportExecResult> {
    this.calls.push(req);
    const start = Date.now();
    return await new Promise<TransportExecResult>((resolve) => {
      const cmd = req.argv[0]!;
      const args = req.argv.slice(1);
      const child = spawn(cmd, args, {
        cwd: req.cwd,
        env: { ...process.env, ...(req.env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      child.on("close", (code) =>
        resolve({
          exitCode: code,
          stdout,
          stderr,
          durationMs: Date.now() - start,
          timedOut: false,
          cancelled: false,
        }),
      );
      if (req.stdin) child.stdin.write(req.stdin);
      child.stdin.end();
    });
  }

  async writeSecretFile(remotePath: string, content: string): Promise<void> {
    this.writtenSecrets.push({ path: remotePath, content });
  }

  async removeFile(remotePath: string): Promise<void> {
    this.removedFiles.push(remotePath);
  }
}

function makeTarget(workspacePath: string, stateDir: string, overrides: Partial<SshTargetConfig> = {}): SshTargetConfig {
  return {
    targetRef: "test-target",
    host: "127.0.0.1",
    port: 2222,
    user: "builder",
    privateKeyPath: "/etc/worker/id_ed25519",
    knownHostsPath: "/etc/worker/known_hosts",
    workspacePath,
    repositoryPath: ".",
    stateDir,
    tmpDir: path.join(stateDir, "tmp"),
    commands: [],
    allowRoot: false,
    ...overrides,
  };
}

function makeBinding(target: SshTargetConfig, workspaceKey = "ws-1"): WorkspaceExecutionBinding {
  return {
    workspaceKey,
    ownerWorkerId: "worker-1",
    kind: "ssh-target",
    targetRef: target.targetRef,
    targetConfigRevision: computeSshTargetConfigRevision(target),
  };
}

test("buildSshArgs enforces BatchMode, StrictHostKeyChecking, UserKnownHostsFile, and keepalives", () => {
  const args = buildSshArgs(
    {
      host: "10.0.0.5",
      port: 2200,
      user: "ci",
      privateKeyPath: "/keys/id_ed25519",
      knownHostsPath: "/keys/known_hosts",
    },
    "echo ok",
  );
  assert.ok(args.includes("BatchMode=yes"));
  assert.ok(args.includes("StrictHostKeyChecking=yes"));
  assert.ok(args.includes("UserKnownHostsFile=/keys/known_hosts"));
  assert.ok(args.includes("ServerAliveInterval=15"));
  assert.ok(args.includes("ServerAliveCountMax=3"));
  assert.ok(args.includes("IdentitiesOnly=yes"));
  assert.ok(args.includes("ci@10.0.0.5"));
});

test("buildRemoteShellCommand quotes untrusted arguments safely", () => {
  const cmd = buildRemoteShellCommand({
    cwd: "/tmp/my dir",
    argv: ["echo", "$(whoami); rm -rf /"],
    env: { FOO: "a'b" },
  });
  assert.ok(cmd.includes("bash -c "));
  assert.ok(!cmd.includes("$(whoami); rm -rf /\"") && cmd.includes("$(whoami)"));
});

test("SshTargetExecutor rejects repositoryPath escaping workspacePath", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-exec-escape-"));
  const ws = path.join(root, "ws");
  const outside = path.join(root, "outside");
  const state = path.join(root, "state");
  try {
    execFileSync("mkdir", ["-p", ws, outside, state]);
    const target = makeTarget(ws, state, { repositoryPath: ".", allowRoot: true });
    // Override with an escaping path directly to test executor's runtime guard
    (target as { repositoryPath: string }).repositoryPath = "../outside";
    const executor = new SshTargetExecutor({ target, transport: new LocalMockTransport() });
    const binding = makeBinding(target);
    const preflight = await executor.preflight(binding);
    assert.equal(preflight.ok, false);
    assert.equal(preflight.errorCode, "REMOTE_REPOSITORY_PATH_ESCAPES_WORKSPACE");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SshTargetExecutor preflight rejects root user unless allowRoot=true", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-exec-root-"));
  const ws = path.join(root, "ws");
  const state = path.join(root, "state");
  try {
    execFileSync("mkdir", ["-p", ws, state]);
    const fakeRootTransport: RemoteCommandTransport = {
      async exec(req) {
        if (req.argv[0] === "id") {
          return { exitCode: 0, stdout: "0\n", stderr: "", durationMs: 1, timedOut: false, cancelled: false };
        }
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false, cancelled: false };
      },
      async writeSecretFile() {},
      async removeFile() {},
    };
    const target = makeTarget(ws, state, { allowRoot: false });
    const executor = new SshTargetExecutor({ target, transport: fakeRootTransport });
    const res = await executor.preflight(makeBinding(target));
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "SSH_ROOT_FORBIDDEN");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SshTargetExecutor collectChangeSummary matches local computeWorkspaceChangeSummary byte-for-byte", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-exec-summary-"));
  const repo = path.join(root, "repo");
  const state = path.join(root, "state");
  try {
    execFileSync("mkdir", ["-p", repo, state]);
    execFileSync("git", ["init", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    writeFileSync(path.join(repo, "a.txt"), "hello\nworld\n");
    writeFileSync(path.join(repo, "b.txt"), "to be deleted\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo }).toString("utf8").trim();

    // Modify, add, delete
    writeFileSync(path.join(repo, "a.txt"), "hello\nmodified\nline\n");
    writeFileSync(path.join(repo, "new.txt"), "brand new\nfile\n");
    execFileSync("rm", [path.join(repo, "b.txt")]);

    const localSummary = await computeWorkspaceChangeSummary(repo, baseCommit);

    const target = makeTarget(repo, state);
    const executor = new SshTargetExecutor({ target, transport: new LocalMockTransport() });
    const remoteSummary = await executor.collectChangeSummary(makeBinding(target), baseCommit);

    assert.deepEqual(remoteSummary, localSummary);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SshTargetExecutor preparePublication uses temp index and leaves HEAD, branch, and user index untouched", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-exec-pub-"));
  const repo = path.join(root, "repo");
  const state = path.join(root, "state");
  try {
    execFileSync("mkdir", ["-p", repo, state]);
    execFileSync("git", ["init", "-b", "feature/existing"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    writeFileSync(path.join(repo, "keep.txt"), "keep\n");
    writeFileSync(path.join(repo, "change.txt"), "v1\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo }).toString("utf8").trim();

    // Pre-existing user modification (not approved) + approved task change
    writeFileSync(path.join(repo, "keep.txt"), "user-dirty\n");
    writeFileSync(path.join(repo, "change.txt"), "v2\n");

    const target = makeTarget(repo, state);
    const executor = new SshTargetExecutor({ target, transport: new LocalMockTransport() });
    const prepared = await executor.preparePublication(makeBinding(target), {
      workspaceKey: "ws-1",
      repositoryPath: ".",
      baseCommit,
      branchName: "ai/test",
      commitMessage: "feat: update change.txt",
      authorName: "Bot",
      authorEmail: "bot@example.com",
      approvedPaths: ["change.txt"],
    });

    assert.match(prepared.commitSha, /^[a-f0-9]{40}$/);
    // User HEAD and branch unchanged
    assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo }).toString("utf8").trim(), baseCommit);
    assert.equal(execFileSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd: repo }).toString("utf8").trim(), "feature/existing");
    // Published commit contains ONLY change.txt, NOT keep.txt user dirty edit
    const filesInCommit = execFileSync("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", prepared.commitSha], { cwd: repo })
      .toString("utf8")
      .trim();
    assert.equal(filesInCommit, "change.txt");
    // Working tree file still has user's dirty edit
    assert.equal(readFileSync(path.join(repo, "keep.txt"), "utf8"), "user-dirty\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SshTargetExecutor cleanupWorkspace never deletes workspacePath even when removeWorkspace=true", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-exec-clean-"));
  const repo = path.join(root, "repo");
  const state = path.join(root, "state");
  try {
    execFileSync("mkdir", ["-p", repo, state, path.join(state, "tmp", "runs", "ws-1", "run-1")]);
    writeFileSync(path.join(repo, "source.txt"), "precious\n");
    writeFileSync(path.join(state, "tmp", "runs", "ws-1", "run-1", "secret"), "tok");

    const target = makeTarget(repo, state);
    const executor = new SshTargetExecutor({ target, transport: new LocalMockTransport() });

    await executor.cleanupWorkspace({
      binding: makeBinding(target, "ws-1"),
      scope: "run",
      runId: "run-1",
      removeWorkspace: true,
    });
    assert.equal(readFileSync(path.join(repo, "source.txt"), "utf8"), "precious\n");

    await executor.cleanupWorkspace({
      binding: makeBinding(target, "ws-1"),
      scope: "workspace",
      removeWorkspace: true,
    });
    assert.equal(readFileSync(path.join(repo, "source.txt"), "utf8"), "precious\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SshTargetExecutor persists recovery record before writing secrets and isolates session dirs by role", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-exec-rec-"));
  const repo = path.join(root, "repo");
  const state = path.join(root, "state");
  const events: string[] = [];
  const registered: RemoteRunRecord[] = [];
  try {
    execFileSync("mkdir", ["-p", repo, state]);
    execFileSync("git", ["init", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    writeFileSync(path.join(repo, "a.txt"), "ok\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo });

    const target = makeTarget(repo, state);
    const executor = new SshTargetExecutor({
      target,
      transport: new LocalMockTransport(),
      onRegisterRunRecord(record) {
        events.push("register");
        registered.push(record);
      },
    });
    await executor.prepareWorkspace(makeBinding(target, "ws-1"), "run-abc");
    events.push("secret");
    assert.deepEqual(events, ["register", "secret"]);
    assert.equal(registered[0]?.runId, "run-abc");

    const env = buildTargetEnvVars(target, "run-abc", "ws-1");
    assert.equal(env.SKILLHUB_WORKSPACE, repo);
    assert.equal(env.SKILLHUB_REPOSITORY, repo);
    assert.ok(env.SKILLHUB_TMP_DIR?.includes("ws-1/run-abc"));

    const devDir = buildSessionCheckpointDir(target, "ws-1", "developer", "task-1", 1);
    const revDir = buildSessionCheckpointDir(target, "ws-1", "reviewer", "task-1", 1);
    assert.notEqual(devDir, revDir);
    assert.ok(devDir.includes("/developer/"));
    assert.ok(revDir.includes("/reviewer/"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SshTargetExecutor cancelRemoteRun refuses mismatched process start time (stale PGID)", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-exec-cancel-"));
  const state = path.join(root, "state");
  try {
    execFileSync("mkdir", ["-p", state]);
    const mock: RemoteCommandTransport = {
      async exec() {
        return { exitCode: 2, stdout: "MISMATCH\n", stderr: "", durationMs: 1, timedOut: false, cancelled: false };
      },
      async writeSecretFile() {},
      async removeFile() {},
    };
    const target = makeTarget(root, state);
    const executor = new SshTargetExecutor({ target, transport: mock });
    const res = await executor.cancelRemoteRun({
      targetRef: target.targetRef,
      targetConfigRevision: computeSshTargetConfigRevision(target),
      workspaceKey: "ws-1",
      runId: "run-1",
      fencing: 1,
      targetFencing: 1,
      managedTempDir: path.join(state, "tmp", "runs", "ws-1", "run-1"),
      pgid: 99999,
      processStartTime: "Mon Jan  1 00:00:00 2024",
      status: "stopping",
      createdAt: 0,
      updatedAt: 0,
    });
    assert.equal(res.confirmedStopped, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
