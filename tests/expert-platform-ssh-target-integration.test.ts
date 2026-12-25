import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { SshTargetExecutor, buildTargetEnvVars } from "../src/expert-platform/ssh-target-executor.js";
import { SshCommandTransport } from "../src/expert-platform/remote-command-transport.js";
import { assertReadOnlyUnchanged, captureReadOnlySnapshot } from "../src/expert-platform/ssh-read-only-guard.js";
import {
  computeSshTargetConfigRevision,
  type SshTargetConfig,
  type WorkspaceExecutionBinding,
} from "../src/expert-platform/ssh-target-config.js";

const host = process.env.EXPERT_TEST_SSH_HOST?.trim();
const port = Number(process.env.EXPERT_TEST_SSH_PORT || "22");
const user = process.env.EXPERT_TEST_SSH_USER?.trim();
const privateKeyPath = process.env.EXPERT_TEST_SSH_KEY_PATH?.trim();
const knownHostsPath = process.env.EXPERT_TEST_SSH_KNOWN_HOSTS_PATH?.trim();
const workspacePath = process.env.EXPERT_TEST_SSH_WORKSPACE_PATH?.trim();
const stateDir = process.env.EXPERT_TEST_SSH_STATE_DIR?.trim() || "/var/tmp/team-skill-hub-ssh-test";

const hasSshdBinary = existsSync("/usr/sbin/sshd") || existsSync("/sbin/sshd");
const hasRealTargetEnv = Boolean(host && user && privateKeyPath && knownHostsPath && workspacePath);

test(
  "real SSH target integration: preflight, workspace baseline, change summary, and safe cleanup",
  {
    skip: !hasRealTargetEnv
      ? hasSshdBinary
        ? "Missing EXPERT_TEST_SSH_* target environment variables (not executed, not counted as passed)"
        : "Missing /usr/sbin/sshd and EXPERT_TEST_SSH_* target environment variables (not executed, not counted as passed)"
      : false,
  },
  async () => {
    const target: SshTargetConfig = {
      targetRef: "integration-target",
      host: host!,
      port,
      user: user!,
      privateKeyPath: privateKeyPath!,
      knownHostsPath: knownHostsPath!,
      workspacePath: workspacePath!,
      repositoryPath: process.env.EXPERT_TEST_SSH_REPO_PATH?.trim() || ".",
      stateDir,
      tmpDir: `${stateDir}/tmp`,
      commands: [],
      allowRoot: false,
    };
    const binding: WorkspaceExecutionBinding = {
      workspaceKey: "ws-integration-test",
      ownerWorkerId: "worker-integration-test",
      kind: "ssh-target",
      targetRef: target.targetRef,
      targetConfigRevision: computeSshTargetConfigRevision(target),
    };
    const executor = new SshTargetExecutor({ target });

    const preflight = await executor.preflight(binding);
    assert.equal(preflight.ok, true, `preflight failed: ${preflight.errorCode} ${preflight.message ?? ""}`);
    assert.ok(preflight.uid > 0, "expected non-root test account");

    const base = await executor.prepareWorkspace(binding, "run-integration-1");
    assert.match(base.baseCommit, /^[a-f0-9]{40,64}$/i);

    const summary = await executor.collectChangeSummary(binding, base.baseCommit);
    assert.equal(summary.baseCommit.toLowerCase(), base.baseCommit.toLowerCase());

    await executor.cleanupWorkspace({
      binding,
      scope: "run",
      runId: "run-integration-1",
      removeWorkspace: true,
    });
  },
);

test(
  "real SSH target E2E lifecycle: build, unit-test, read-only review guard, temp-index commit, push, and reconcile",
  {
    skip: !hasRealTargetEnv
      ? "Missing EXPERT_TEST_SSH_* target environment variables (not executed)"
      : false,
  },
  async () => {
    const target: SshTargetConfig = {
      targetRef: "integration-target",
      host: host!,
      port,
      user: user!,
      privateKeyPath: privateKeyPath!,
      knownHostsPath: knownHostsPath!,
      workspacePath: workspacePath!,
      repositoryPath: process.env.EXPERT_TEST_SSH_REPO_PATH?.trim() || ".",
      stateDir,
      tmpDir: `${stateDir}/tmp`,
      commands: [
        { key: "build", id: "build", evidenceType: "build", timeoutMs: 60_000, argv: ["bash", "./build.sh"] },
        { key: "unitTest", id: "unit-test", evidenceType: "unit_test", timeoutMs: 60_000, argv: ["bash", "./test.sh"] },
      ],
      allowRoot: false,
    };
    const binding: WorkspaceExecutionBinding = {
      workspaceKey: "ws-e2e-ssh",
      ownerWorkerId: "worker-e2e-ssh",
      kind: "ssh-target",
      targetRef: target.targetRef,
      targetConfigRevision: computeSshTargetConfigRevision(target),
    };
    const transport = new SshCommandTransport(target);
    const executor = new SshTargetExecutor({ target, transport });

    // 1. Prepare existing workspace
    const base = await executor.prepareWorkspace(binding, "run-e2e-1");
    const envVars = buildTargetEnvVars(target, "run-e2e-1", binding.workspaceKey);

    // 2. Ensure a local bare remote inside the container for real push & reconcile verification
    const remoteRepo = `${stateDir}/origin.git`;
    await transport.exec({
      argv: [
        "bash",
        "-c",
        `rm -rf ${remoteRepo} && git init --bare ${remoteRepo} && git -C ${base.repositoryPath} remote remove origin 2>/dev/null || true && git -C ${base.repositoryPath} remote add origin ${remoteRepo}`,
      ],
    });

    // 3. Simulate developer edit + pre-existing unrelated dirty file
    await transport.exec({
      cwd: base.repositoryPath,
      argv: [
        "bash",
        "-c",
        `echo "feature change" >> README.md && echo "user dirty" > user-notes.txt`,
      ],
    });

    // 4. Remote build & unit-test via flock + setsid
    const buildRes = await executor.exec(binding, {
      cwd: base.workspacePath,
      argv: ["bash", "./build.sh"],
      env: envVars,
      timeoutMs: 60_000,
    });
    assert.equal(buildRes.exitCode, 0, buildRes.stderr);
    assert.ok(buildRes.stdout.includes("BUILD_OK"));

    const testRes = await executor.exec(binding, {
      cwd: base.workspacePath,
      argv: ["bash", "./test.sh"],
      env: envVars,
      timeoutMs: 60_000,
    });
    assert.equal(testRes.exitCode, 0, testRes.stderr);
    assert.ok(testRes.stdout.includes("TEST_OK"));

    // 5. Read-only shared Reviewer snapshot guard passes when unchanged
    const beforeReview = await captureReadOnlySnapshot(executor, transport, binding, base.repositoryPath);
    const afterReview = await captureReadOnlySnapshot(executor, transport, binding, base.repositoryPath);
    assert.doesNotThrow(() => assertReadOnlyUnchanged(beforeReview, afterReview));

    // 6. Temp-index publication commit ONLY README.md (excludes user-notes.txt!)
    const prepared = await executor.preparePublication(binding, {
      workspaceKey: binding.workspaceKey,
      repositoryPath: ".",
      baseCommit: base.baseCommit,
      branchName: "skillhub/work/e2e-ssh",
      commitMessage: "feat: ssh target e2e change",
      authorName: "SkillHub Bot",
      authorEmail: "bot@local.invalid",
      approvedPaths: ["README.md"],
    });
    assert.match(prepared.commitSha, /^[a-f0-9]{40}$/i);

    // 7. Push to origin and reconcile remote ref
    const ref = "refs/heads/skillhub/work/e2e-ssh";
    const pushRes = await executor.pushPublication(binding, {
      workspaceKey: binding.workspaceKey,
      repositoryPath: ".",
      remoteUrl: remoteRepo,
      commitSha: prepared.commitSha,
      pushRefspec: `${prepared.commitSha}:${ref}`,
    });
    assert.equal(pushRes.remoteCommitSha.toLowerCase(), prepared.commitSha.toLowerCase());

    const reconcile = await executor.reconcilePublication(binding, {
      workspaceKey: binding.workspaceKey,
      repositoryPath: ".",
      remoteUrl: remoteRepo,
      targetRef: ref,
      expectedCommitSha: prepared.commitSha,
    });
    assert.equal(reconcile.state, "matched");

    // 8. Verify user HEAD, branch, and user-notes.txt are completely intact after cleanup(removeWorkspace=true)
    await executor.cleanupWorkspace({
      binding,
      scope: "workspace",
      removeWorkspace: true,
    });
    const checkIntact = await transport.exec({
      cwd: base.repositoryPath,
      argv: [
        "bash",
        "-c",
        `echo "HEAD=$(git rev-parse HEAD)"; echo "BRANCH=$(git symbolic-ref --short HEAD)"; test -f user-notes.txt && echo "USER_NOTES=OK"; git checkout -- README.md && rm -f user-notes.txt`,
      ],
    });
    assert.ok(checkIntact.stdout.includes(`HEAD=${base.baseCommit}`));
    assert.ok(checkIntact.stdout.includes("BRANCH=main"));
    assert.ok(checkIntact.stdout.includes("USER_NOTES=OK"));
  },
);
