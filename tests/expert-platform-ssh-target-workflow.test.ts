import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  buildSshVerificationEvidence,
  resolveEffectiveSshVerificationSteps,
  resolveWorkerTargetCommand,
  validateSshSharedReviewerCapability,
  verifySshEvidenceBinding,
} from "../src/expert-platform/ssh-verification-adapter.js";
import {
  assertReadOnlyUnchanged,
  captureReadOnlySnapshot,
} from "../src/expert-platform/ssh-read-only-guard.js";
import {
  computeSshTargetConfigRevision,
  type SshTargetConfig,
  type WorkspaceExecutionBinding,
} from "../src/expert-platform/ssh-target-config.js";
import { SshTargetExecutor } from "../src/expert-platform/ssh-target-executor.js";
import {
  LocalGitCommandRunner,
  RemoteGitCommandRunner,
} from "../src/expert-platform/git-command-runner.js";
import type {
  RemoteCommandTransport,
  TransportExecRequest,
  TransportExecResult,
} from "../src/expert-platform/remote-command-transport.js";

class LocalMockTransport implements RemoteCommandTransport {
  async exec(req: TransportExecRequest): Promise<TransportExecResult> {
    const start = Date.now();
    return await new Promise<TransportExecResult>((resolve) => {
      const child = spawn(req.argv[0]!, req.argv.slice(1), {
        cwd: req.cwd,
        env: { ...process.env, ...(req.env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      child.on("close", (code) =>
        resolve({ exitCode: code, stdout, stderr, durationMs: Date.now() - start, timedOut: false, cancelled: false }),
      );
      if (req.stdin) child.stdin.write(req.stdin);
      child.stdin.end();
    });
  }
  async writeSecretFile() {}
  async removeFile() {}
}

function makeTarget(workspacePath: string, stateDir: string): SshTargetConfig {
  return {
    targetRef: "a2000-dev",
    host: "127.0.0.1",
    port: 22,
    user: "builder",
    privateKeyPath: "/etc/worker/id_ed25519",
    knownHostsPath: "/etc/worker/known_hosts",
    workspacePath,
    repositoryPath: ".",
    stateDir,
    tmpDir: path.join(stateDir, "tmp"),
    commands: [
      { key: "build", id: "build", evidenceType: "build", timeoutMs: 600_000, argv: ["bash", "./build.sh"] },
      {
        key: "unitTest",
        id: "unit-test",
        evidenceType: "unit_test",
        timeoutMs: 900_000,
        argv: ["bash", "./test.sh", "unit"],
        method: { framework: "ctest" },
      },
    ],
    allowRoot: false,
  };
}

test("Phase 1.2: explicit verification policy takes priority over target commands", () => {
  const target = makeTarget("/ws", "/state");
  const explicit = [
    { id: "custom-build", type: "command", evidenceType: "build", timeoutMs: 120_000, argv: ["make", "all"] },
  ];
  const resolved = resolveEffectiveSshVerificationSteps({
    explicitPolicyRequired: explicit,
    targetStages: target.commands.map((c) => ({
      id: c.id,
      evidenceType: c.evidenceType,
      timeoutMs: c.timeoutMs,
      ...(c.method ? { method: c.method } : {}),
    })),
  });
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0]?.id, "custom-build");
  assert.deepEqual(resolved[0]?.argv, ["make", "all"]);
});

test("Phase 1.2: internal target_command resolves on worker and checks CTest method", () => {
  const target = makeTarget("/ws", "/state");
  const steps = resolveEffectiveSshVerificationSteps({
    targetStages: target.commands.map((c) => ({
      id: c.id,
      evidenceType: c.evidenceType,
      timeoutMs: c.timeoutMs,
      ...(c.method ? { method: c.method } : {}),
    })),
    requiredEvidenceTypes: ["build", "unit_test"],
    requiredMethods: { unit_test: { framework: "ctest" } },
  });
  assert.equal(steps.length, 2);
  assert.deepEqual(steps[0]?.argv, []);
  assert.equal(steps[0]?.type, "target_command");

  const resolvedBuild = resolveWorkerTargetCommand(target, steps[0]!);
  assert.deepEqual(resolvedBuild.argv, ["bash", "./build.sh"]);
  assert.equal(resolvedBuild.cwd, "/ws");

  const resolvedUnit = resolveWorkerTargetCommand(target, steps[1]!);
  assert.deepEqual(resolvedUnit.method, { framework: "ctest" });

  // Requesting missing method fails with VERIFICATION_METHOD_NOT_CONFIGURED
  assert.throws(
    () =>
      resolveEffectiveSshVerificationSteps({
        targetStages: target.commands.map((c) => ({
          id: c.id,
          evidenceType: c.evidenceType,
          timeoutMs: c.timeoutMs,
          ...(c.method ? { method: c.method } : {}),
        })),
        requiredEvidenceTypes: ["unit_test"],
        requiredMethods: { unit_test: { framework: "pytest" } },
      }),
    /VERIFICATION_METHOD_NOT_CONFIGURED/,
  );
});

test("Phase 1.2: SSH verification evidence binds to ssh-target identity without Docker fields", () => {
  const target = makeTarget("/ws", "/state");
  const binding: WorkspaceExecutionBinding & { kind: "ssh-target" } = {
    workspaceKey: "ws-1",
    ownerWorkerId: "worker-1",
    kind: "ssh-target",
    targetRef: target.targetRef,
    targetConfigRevision: computeSshTargetConfigRevision(target),
  };
  const step = { id: "build", type: "target_command", evidenceType: "build", timeoutMs: 600_000, argv: [] };
  const ev = buildSshVerificationEvidence({
    step,
    status: "passed",
    exitCode: 0,
    durationMs: 1200,
    errorCode: null,
    binding,
    subjectRevision: "a".repeat(40),
    verifierIdentity: "worker:worker-1",
  });
  assert.equal(ev.environmentIdentity, "ssh-target:a2000-dev");
  assert.equal(ev.environmentImageRef, undefined);
  assert.equal(verifySshEvidenceBinding(ev, { targetRef: "a2000-dev", subjectRevision: "a".repeat(40), stepId: "build" }), true);
  assert.equal(verifySshEvidenceBinding(ev, { targetRef: "other-target", subjectRevision: "a".repeat(40), stepId: "build" }), false);
  assert.equal(
    verifySshEvidenceBinding(
      { ...ev, environmentImageRef: "docker.io/foo:bar" },
      { targetRef: "a2000-dev", subjectRevision: "a".repeat(40), stepId: "build" },
    ),
    false,
  );
});

test("Phase 1.3: shared Reviewer capability check validates backend, profiles, and target CLI", () => {
  const ok = validateSshSharedReviewerCapability({
    workerBackend: "claude",
    supportedRuntimeProfiles: ["dev-rw", "review-ro"],
    developerProfile: "dev-rw",
    reviewerProfile: "review-ro",
    targetClis: ["claude"],
  });
  assert.equal(ok.ok, true);

  const missing = validateSshSharedReviewerCapability({
    workerBackend: "codex",
    supportedRuntimeProfiles: ["dev-rw"],
    developerProfile: "dev-rw",
    reviewerProfile: "review-ro",
    targetClis: [],
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.ok(missing.reason.includes("backend:claude"));
    assert.ok(missing.reason.includes("runtimeProfile:review-ro"));
    assert.ok(missing.reason.includes("targetCli:claude"));
  }
});

test("Phase 1.3: read-only snapshot allows pre-existing dirty files when unchanged, rejects same-filename content edit", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-ro-guard-"));
  const repo = path.join(root, "repo");
  const state = path.join(root, "state");
  try {
    execFileSync("mkdir", ["-p", repo, state]);
    execFileSync("git", ["init", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    writeFileSync(path.join(repo, "app.txt"), "initial\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
    // Pre-existing dirty modification
    writeFileSync(path.join(repo, "app.txt"), "dirty-v1\n");

    const target = makeTarget(repo, state);
    const transport = new LocalMockTransport();
    const executor = new SshTargetExecutor({ target, transport });
    const binding: WorkspaceExecutionBinding = {
      workspaceKey: "ws-1",
      ownerWorkerId: "worker-1",
      kind: "ssh-target",
      targetRef: target.targetRef,
      targetConfigRevision: computeSshTargetConfigRevision(target),
    };

    const snap1 = await captureReadOnlySnapshot(executor, transport, binding, repo);
    const snap2 = await captureReadOnlySnapshot(executor, transport, binding, repo);
    assert.doesNotThrow(() => assertReadOnlyUnchanged(snap1, snap2));

    // Same filename, same M status, different content -> MUST reject
    writeFileSync(path.join(repo, "app.txt"), "dirty-v2\n");
    const snap3 = await captureReadOnlySnapshot(executor, transport, binding, repo);
    assert.throws(() => assertReadOnlyUnchanged(snap1, snap3), /READ_ONLY_WORKSPACE_MODIFIED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Phase 1.4: LocalGitCommandRunner and RemoteGitCommandRunner return identical git rev-parse output", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "git-runner-"));
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: root });
    writeFileSync(path.join(root, "f.txt"), "ok\n");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-m", "init"], { cwd: root });

    const local = new LocalGitCommandRunner();
    const remote = new RemoteGitCommandRunner(new LocalMockTransport());
    const r1 = await local.run({ cwd: root, args: ["rev-parse", "HEAD"] });
    const r2 = await remote.run({ cwd: root, args: ["rev-parse", "HEAD"] });
    assert.equal(r1.exitCode, 0);
    assert.equal(r2.exitCode, 0);
    assert.equal(r1.stdout.trim(), r2.stdout.trim());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
