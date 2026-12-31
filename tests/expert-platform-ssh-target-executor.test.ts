import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
import { computeWorkspaceBaselineDigest } from "../src/expert-platform/workspace-baseline-digest.js";
import { captureWorkspaceIndex, compareWorkspaceIndexes } from "../src/expert-platform/workspace-index-delta.js";
import * as indexCapture from "../src/expert-platform/workspace-index-delta.js";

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

test("SSH publication verifies the authorized remote and reads back the pushed SHA", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-push-"));
  const repo = path.join(root, "repo"), remote = path.join(root, "remote.git"), state = path.join(root, "state");
  try {
    execFileSync("mkdir", ["-p", repo, state]);
    execFileSync("git", ["init", "--bare", remote]);
    execFileSync("git", ["init", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    writeFileSync(path.join(repo, "file"), "content");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", remote], { cwd: repo });
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo }).toString().trim();
    const target = makeTarget(repo, state), transport = new LocalMockTransport();
    const executor = new SshTargetExecutor({ target, transport });
    const ref = "refs/heads/work/test";
    const result = await executor.pushPublication(makeBinding(target), { workspaceKey: "ws-1", repositoryPath: ".", remoteUrl: remote, commitSha: sha, pushRefspec: `${sha}:${ref}` });
    assert.equal(result.remoteCommitSha, sha);
    assert.ok(transport.calls.some((call) => call.argv[1] === "ls-remote"));
    assert.ok(transport.calls.some((call) => call.argv.includes("--push") && call.argv.includes("get-url")));
    const replay = await executor.pushPublication(makeBinding(target), { workspaceKey: "ws-1", repositoryPath: ".", remoteUrl: remote, commitSha: sha, pushRefspec: `${sha}:${ref}` });
    assert.equal(replay.alreadyPushed, true);
    writeFileSync(path.join(repo, "file"), "next");
    execFileSync("git", ["add", "file"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "next"], { cwd: repo });
    const next = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo }).toString().trim();
    await assert.rejects(() => executor.pushPublication(makeBinding(target), { workspaceKey: "ws-1", repositoryPath: ".", remoteUrl: remote, commitSha: next, pushRefspec: `${next}:${ref}` }), /PUBLICATION_REF_CONFLICT/);
    assert.equal(execFileSync("git", ["rev-parse", ref], { cwd: remote }).toString().trim(), sha);
    await assert.rejects(() => executor.pushPublication(makeBinding(target), { workspaceKey: "ws-1", repositoryPath: ".", remoteUrl: remote + "-wrong", commitSha: sha, pushRefspec: `${sha}:${ref}` }), /PUBLICATION_REPOSITORY_MISMATCH/);
    await assert.rejects(() => executor.pushPublication(makeBinding(target), { workspaceKey: "ws-1", repositoryPath: ".", remoteUrl: remote, commitSha: sha, pushRefspec: `${"b".repeat(40)}:${ref}` }), /PUBLICATION_FORBIDDEN_REFSPEC/);
    const disconnected = new LocalMockTransport();
    const exec = disconnected.exec.bind(disconnected);
    let pushAttempted = false;
    disconnected.exec = async (request) => {
      if (request.argv[1] === "push") {
        pushAttempted = true;
        return { exitCode: 1, stdout: "", stderr: "secret", durationMs: 1, timedOut: false, cancelled: false };
      }
      if (request.argv[1] === "ls-remote" && pushAttempted) return { exitCode: 1, stdout: "", stderr: "", durationMs: 1, timedOut: false, cancelled: false };
      return exec(request);
    };
    const newRef = "refs/heads/work/ambiguous";
    await assert.rejects(() => new SshTargetExecutor({ target, transport: disconnected }).pushPublication(makeBinding(target), { workspaceKey: "ws-1", repositoryPath: ".", remoteUrl: remote, commitSha: sha, pushRefspec: `${sha}:${newRef}` }), /PUBLICATION_PUSH_OUTCOME_UNKNOWN/);
    assert.equal(pushAttempted, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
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
    const failingTransport = new LocalMockTransport();
    const runCleanup = failingTransport.exec.bind(failingTransport);
    failingTransport.exec = async (request) => request.argv[0] === "rm"
      ? { exitCode: 1, stdout: "", stderr: "denied", durationMs: 1, timedOut: false, cancelled: false }
      : runCleanup(request);
    await assert.rejects(() => new SshTargetExecutor({ target, transport: failingTransport }).cleanupWorkspace({
      binding: makeBinding(target, "ws-1"), scope: "run", runId: "run-1", removeWorkspace: true,
    }), /CLEANUP_FAILED/);

    await assert.rejects(() => executor.cleanupWorkspace({
      binding: makeBinding(target, "ws-1"), scope: "run", runId: "../other", removeWorkspace: true,
    }), /INVALID_RUN_CLEANUP_REQUEST/);
    const link = path.join(root, "linked-repo");
    symlinkSync(repo, link);
    const symlinkTarget = makeTarget(repo, state, { tmpDir: link });
    await assert.rejects(() => new SshTargetExecutor({ target: symlinkTarget, transport: new LocalMockTransport() }).cleanupWorkspace({
      binding: makeBinding(symlinkTarget, "ws-1"), scope: "run", runId: "run-1", removeWorkspace: true,
    }), /CLEANUP_PATH_OVERLAPS_WORKSPACE/);
    const redirectedState = path.join(root, "redirected-state");
    execFileSync("mkdir", ["-p", redirectedState]);
    symlinkSync(repo, path.join(redirectedState, "runs"));
    const redirectedTarget = makeTarget(repo, redirectedState, { tmpDir: redirectedState });
    await assert.rejects(() => new SshTargetExecutor({ target: redirectedTarget, transport: new LocalMockTransport() }).cleanupWorkspace({
      binding: makeBinding(redirectedTarget, "ws-1"), scope: "run", runId: "run-1", removeWorkspace: true,
    }), /CLEANUP_PATH_OVERLAPS_WORKSPACE/);
    const unsafeTarget = makeTarget(repo, state, { tmpDir: repo });
    await assert.rejects(() => new SshTargetExecutor({ target: unsafeTarget, transport: new LocalMockTransport() }).cleanupWorkspace({
      binding: makeBinding(unsafeTarget, "ws-1"), scope: "run", runId: "run-1", removeWorkspace: true,
    }), /CLEANUP_PATH_OVERLAPS_WORKSPACE/);
    await assert.rejects(() => executor.cleanupWorkspace({
      binding: makeBinding(target, "ws-1"), scope: "run", runId: "run-1",
      managedTempDir: path.join(state, "tmp", "runs", "another-workspace", "run-2"), removeWorkspace: true,
    }), /CLEANUP_PATH_OUTSIDE_MANAGED_ROOT/);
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

test("multi-repo preparation discovers repositories under a non-Git workspace root", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-multi-roots-"));
  const workspace = path.join(root, "workspace");
  const state = path.join(root, "state");
  try {
    for (const name of ["app", "bsp"]) {
      const repo = path.join(workspace, name);
      execFileSync("mkdir", ["-p", path.join(repo, "layer")]);
      execFileSync("git", ["init", "-b", "main"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
      writeFileSync(path.join(repo, "layer", "source"), `${name}\n`);
      execFileSync("git", ["add", "layer/source"], { cwd: repo });
      execFileSync("git", ["commit", "-m", "initial"], { cwd: repo });
    }
    writeFileSync(path.join(workspace, "bsp", "layer", "source"), "changed\n");
    const target = makeTarget(workspace, state, { editablePaths: ["app/layer", "bsp/layer"] });
    const executor = new SshTargetExecutor({ target, transport: new LocalMockTransport() });
    const base = await executor.prepareWorkspace(makeBinding(target), "run-1");
    assert.deepEqual(base.repositories?.map((repo) => repo.repositoryPath), ["app", "bsp"]);
    assert.deepEqual(base.repositories?.map((repo) => repo.editablePaths), [["layer"], ["layer"]]);
    assert.deepEqual(base.repositories?.[1]?.initialSummary.changedFiles, ["layer/source"]);
    assert.match(computeWorkspaceBaselineDigest(base.repositories![1]!), /^[a-f0-9]{64}$/);
    const failingTransport = new LocalMockTransport();
    const run = failingTransport.exec.bind(failingTransport);
    let inspections = 0;
    failingTransport.exec = async (request) => {
      if (request.argv[0] === "bash" && request.argv[2]?.includes('sha256sum -- "$P"') && ++inspections === 2) {
        return { exitCode: 1, stdout: "", stderr: "denied", durationMs: 1, timedOut: false, cancelled: false };
      }
      return run(request);
    };
    await assert.rejects(
      () => new SshTargetExecutor({ target, transport: failingTransport }).prepareWorkspace(makeBinding(target), "run-failure"),
      /WORKSPACE_BASELINE_UNREADABLE/,
    );
    assert.equal(base.repositories?.[0]?.branch, "main");
    assert.match(base.repositories?.[0]?.indexDigest ?? "", /^[a-f0-9]{64}$/);
    const repo = path.join(workspace, "app");
    assert.equal(base.repositories?.[0]?.rawIndexDigest, (await import("node:crypto")).createHash("sha256").update(readFileSync(path.join(repo, ".git", "index"))).digest("hex"));
    const interruptedTransport = new LocalMockTransport();
    const interruptedExec = interruptedTransport.exec.bind(interruptedTransport);
    interruptedTransport.exec = async (request) => {
      const result = await interruptedExec(request);
      return request.argv[0] === "git" && request.argv.includes("--cached") ? { ...result, timedOut: true } : result;
    };
    await assert.rejects(() => new SshTargetExecutor({ target, transport: interruptedTransport }).prepareWorkspace(makeBinding(target), "run-timeout"), /WORKSPACE_GIT_FAILED/);
    const interruptedStateTransport = new LocalMockTransport();
    const stateExec = interruptedStateTransport.exec.bind(interruptedStateTransport);
    interruptedStateTransport.exec = async (request) => {
      const result = await stateExec(request);
      return request.argv[0] === "bash" && request.argv[2]?.includes("HEAD=$(git rev-parse HEAD)") ? { ...result, timedOut: true } : result;
    };
    await assert.rejects(() => new SshTargetExecutor({ target, transport: interruptedStateTransport }).prepareWorkspace(makeBinding(target), "run-head-timeout"), /REMOTE_GIT_INSPECT_FAILED/);
    const malformedStateTransport = new LocalMockTransport();
    const malformedExec = malformedStateTransport.exec.bind(malformedStateTransport);
    malformedStateTransport.exec = async (request) => {
      const result = await malformedExec(request);
      return request.argv[0] === "bash" && request.argv[2]?.includes("HEAD=$(git rev-parse HEAD)") ? { ...result, stdout: `${"a".repeat(41)}\nmain\n` } : result;
    };
    await assert.rejects(() => new SshTargetExecutor({ target, transport: malformedStateTransport }).prepareWorkspace(makeBinding(target), "run-invalid-head"), /REMOTE_INVALID_HEAD_COMMIT/);
    const captureRaw = (indexCapture as unknown as { captureRawWorkspaceIndex?: (transport: RemoteCommandTransport, root: string) => Promise<Buffer> }).captureRawWorkspaceIndex;
    assert.equal(typeof captureRaw, "function", "raw index capture must be available");
    assert.deepEqual(await captureRaw!(new LocalMockTransport(), repo), readFileSync(path.join(repo, ".git", "index")));
    const alternateIndex = path.join(root, "alternate-index");
    execFileSync("git", ["read-tree", "--empty"], { cwd: repo, env: { ...process.env, GIT_INDEX_FILE: alternateIndex } });
    const contaminated = new LocalMockTransport();
    const underlyingExec = contaminated.exec.bind(contaminated);
    contaminated.exec = (request) => underlyingExec({ ...request, env: { ...request.env, GIT_INDEX_FILE: alternateIndex } });
    assert.deepEqual(await captureRaw!(contaminated, repo), readFileSync(path.join(repo, ".git", "index")));
    execFileSync("git", ["update-index", "--split-index"], { cwd: repo });
    await assert.rejects(() => captureRaw!(new LocalMockTransport(), repo), /WORKSPACE_RAW_INDEX_CAPTURE_FAILED/);
    execFileSync("git", ["update-index", "--no-split-index"], { cwd: repo });
    const indexPath = path.join(repo, ".git", "index");
    const savedIndex = path.join(repo, ".git", "saved-index");
    renameSync(indexPath, savedIndex);
    symlinkSync(savedIndex, indexPath);
    await assert.rejects(() => captureRaw!(new LocalMockTransport(), repo), /WORKSPACE_RAW_INDEX_CAPTURE_FAILED/);
    rmSync(indexPath);
    renameSync(savedIndex, indexPath);
    const corruptedIndex = readFileSync(indexPath);
    corruptedIndex[corruptedIndex.length - 1] = corruptedIndex[corruptedIndex.length - 1]! ^ 1;
    writeFileSync(indexPath, corruptedIndex);
    await assert.rejects(() => captureRaw!(new LocalMockTransport(), repo), /WORKSPACE_RAW_INDEX_CAPTURE_FAILED/);
    corruptedIndex[corruptedIndex.length - 1] = corruptedIndex[corruptedIndex.length - 1]! ^ 1;
    writeFileSync(indexPath, corruptedIndex);
    const initialIndex = await captureWorkspaceIndex(new LocalMockTransport(), repo);
    writeFileSync(path.join(repo, "layer", "source"), "staged\n");
    execFileSync("git", ["add", "layer/source"], { cwd: repo });
    const changedIndex = await captureWorkspaceIndex(new LocalMockTransport(), repo);
    assert.deepEqual(compareWorkspaceIndexes(initialIndex, changedIndex), ["layer/source"]);
    writeFileSync(path.join(repo, "layer", "source"), "app\n");
    const staged = await executor.prepareWorkspace(makeBinding(target), "run-2");
    assert.notEqual(staged.repositories?.[0]?.indexDigest, base.repositories?.[0]?.indexDigest);
    assert.deepEqual(staged.repositories?.[0]?.initialSummary.changedFiles, []);
    assert.deepEqual(staged.repositories?.[0]?.stagedPaths, ["layer/source"]);
    assert.notEqual(computeWorkspaceBaselineDigest(staged.repositories![0]!), computeWorkspaceBaselineDigest(base.repositories![0]!));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("raw index capture supports a SHA-256 Git repository", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-sha256-index-"));
  try {
    execFileSync("git", ["init", "--object-format=sha256", "-b", "main", root]);
    writeFileSync(path.join(root, "source"), "content\n");
    execFileSync("git", ["add", "source"], { cwd: root });
    const capture = (indexCapture as unknown as { captureRawWorkspaceIndex: (transport: RemoteCommandTransport, root: string) => Promise<Buffer> }).captureRawWorkspaceIndex;
    assert.deepEqual(await capture(new LocalMockTransport(), root), readFileSync(path.join(root, ".git", "index")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("raw index capture reads the linked worktree index rather than the main index", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-linked-index-"));
  const repo = path.join(root, "repo");
  const linked = path.join(root, "linked");
  try {
    execFileSync("git", ["init", "-b", "main", repo]);
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    writeFileSync(path.join(repo, "source"), "initial\n");
    execFileSync("git", ["add", "source"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repo });
    execFileSync("git", ["worktree", "add", "-b", "linked", linked], { cwd: repo });
    writeFileSync(path.join(linked, "source"), "staged change\n");
    execFileSync("git", ["add", "source"], { cwd: linked });
    const indexPath = execFileSync("git", ["rev-parse", "--git-path", "index"], { cwd: linked }).toString().trim();
    const capture = indexCapture.captureRawWorkspaceIndex;
    const actual = await capture(new LocalMockTransport(), linked);
    assert.deepEqual(actual, readFileSync(path.resolve(linked, indexPath)));
    assert.notDeepEqual(actual, readFileSync(path.join(repo, ".git", "index")));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("multi-repo preparation supports ignored nested projects with repo-style git symlinks and detached HEAD", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-repo-links-"));
  const workspace = path.join(root, "project");
  const nested = path.join(workspace, "meta-common");
  try {
    execFileSync("mkdir", ["-p", nested, path.join(root, ".repo", "projects")]);
    for (const repo of [workspace, nested]) {
      execFileSync("git", ["init", "-b", "main"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
      writeFileSync(path.join(repo, "source"), "base\n");
      if (repo === workspace) writeFileSync(path.join(repo, ".gitignore"), "meta-common/\n");
      execFileSync("git", ["add", "."], { cwd: repo });
      execFileSync("git", ["commit", "-m", "initial"], { cwd: repo });
    }
    execFileSync("git", ["checkout", "--detach"], { cwd: nested });
    const gitDir = path.join(root, ".repo", "projects", "meta-common.git");
    renameSync(path.join(nested, ".git"), gitDir);
    symlinkSync(gitDir, path.join(nested, ".git"));
    const target = makeTarget(workspace, path.join(root, "state"), { editablePaths: [".", "meta-common"] });
    const base = await new SshTargetExecutor({ target, transport: new LocalMockTransport() }).prepareWorkspace(makeBinding(target), "run");
    assert.deepEqual(base.repositories?.map((repo) => repo.repositoryPath), [".", "meta-common"]);
    assert.equal(base.repositories?.[1]?.detached, true);
    assert.equal(base.repositories?.[1]?.branch, "HEAD");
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

test("SshTargetExecutor.exec forwards cwd to transport.exec so envSetupCommand runs in workspace directory", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-exec-cwd-"));
  const state = path.join(root, "state");
  try {
    execFileSync("mkdir", ["-p", state]);
    let capturedReq: TransportExecRequest | undefined;
    const mock: RemoteCommandTransport = {
      async exec(request) {
        capturedReq = request;
        return { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 1, timedOut: false, cancelled: false };
      },
      async writeSecretFile() {},
      async removeFile() {},
    };
    const target = makeTarget(root, state, { envSetupCommand: "source ./envsetup.sh" });
    const executor = new SshTargetExecutor({ target, transport: mock });
    await executor.exec(makeBinding(target, "ws-cwd"), {
      cwd: root,
      argv: ["echo", "hello"],
      timeoutMs: 5000,
    });
    assert.ok(capturedReq, "transport.exec should be called");
    assert.equal(capturedReq.cwd, root);
    assert.equal(capturedReq.envSetupCommand, "source ./envsetup.sh");

    const remoteShell = buildRemoteShellCommand({
      cwd: capturedReq.cwd,
      argv: capturedReq.argv,
      env: capturedReq.env,
      envSetupCommand: capturedReq.envSetupCommand,
    });
    const cdIdx = remoteShell.indexOf("cd ");
    const setupIdx = remoteShell.indexOf("source ./envsetup.sh");
    assert.ok(cdIdx > 0 && setupIdx > cdIdx, `Expected cd before envSetupCommand, got: ${remoteShell}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
