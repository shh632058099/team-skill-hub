import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { ExpertTaskStore, type DeploymentTaskSnapshot } from "../src/expert-platform/task-store.js";
import { PersistentWorkerRegistry } from "../src/expert-platform/persistent-worker-registry.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkPublicationStore } from "../src/expert-platform/work-publication-store.js";
import { WorkDagPolicyContextResolver, genericDagPolicyContext } from "../src/expert-platform/work-dag-policy-context.js";
import { ExpertWorkerClient, startExpertWorkerGrpcServer } from "../src/expert-platform/grpc-transport.js";
import { SshTargetExecutor } from "../src/expert-platform/ssh-target-executor.js";
import {
  computeSshTargetConfigRevision,
  type SshTargetConfig,
  type WorkspaceExecutionBinding,
} from "../src/expert-platform/ssh-target-config.js";
import { LocalGitCommandRunner } from "../src/expert-platform/git-command-runner.js";
import type { RemoteCommandTransport, TransportExecRequest, TransportExecResult } from "../src/expert-platform/remote-command-transport.js";
import { computeWorkspaceChangeSummary } from "../src/expert-platform/workspace-change-summary.js";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";

function createLocalTransport(): RemoteCommandTransport {
  return {
    async exec(req: TransportExecRequest): Promise<TransportExecResult> {
      const started = Date.now();
      return await new Promise<TransportExecResult>((resolve) => {
        const child = spawn(req.argv[0]!, req.argv.slice(1), {
          cwd: req.cwd,
          env: { ...process.env, ...(req.env ?? {}) },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let cancelled = false;
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (code: number | null) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (req.signal) req.signal.removeEventListener("abort", onAbort);
          resolve({ exitCode: code, stdout, stderr, durationMs: Date.now() - started, timedOut, cancelled });
        };
        const stopChild = () => {
          child.kill("SIGKILL");
          child.stdout.destroy();
          child.stderr.destroy();
        };
        const onAbort = () => {
          cancelled = true;
          stopChild();
        };
        if (req.timeoutMs && req.timeoutMs > 0) {
          timer = setTimeout(() => {
            timedOut = true;
            stopChild();
          }, req.timeoutMs);
        }
        if (req.signal) {
          if (req.signal.aborted) onAbort();
          else req.signal.addEventListener("abort", onAbort, { once: true });
        }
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
        if (req.stdin !== undefined) {
          child.stdin.write(req.stdin);
        }
        child.stdin.end();
        child.on("exit", (code) => {
          if (timedOut || cancelled) finish(code);
        });
        child.on("close", (code) => {
          finish(code);
        });
      });
    },
    async writeSecretFile(remotePath: string, content: string): Promise<void> {
      writeFileSync(remotePath, content, { mode: 0o600 });
    },
    async removeFile(remotePath: string): Promise<void> {
      rmSync(remotePath, { force: true });
    },
  };
}

function makeSshSnapshot(deploymentId: string, targetRef: string): DeploymentTaskSnapshot {
  return {
    deploymentId,
    configVersion: 1,
    runtimeProfile: "claude-workspace-write",
    repository: { id: "repo-1", url: "https://gitlab.example/r.git", branch: "main" },
    executor: {
      backend: "claude",
      modelConfig: {
        providerId: "test",
        model: "claude-sonnet-4",
        baseUrl: "https://api.example/v1",
        wireApi: "anthropic-messages",
        allowedEnvNames: ["ANTHROPIC_API_KEY"],
      },
      environment: { kind: "ssh-target", targetRef },
    },
  };
}

test("P0-A: completeTask/failTask enforce dual-layer target lease; quarantine on REMOTE_CANCEL_UNCONFIRMED", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-p0a-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const regPath = path.join(dir, "workers.sqlite");
  const tasks = new ExpertTaskStore(dbPath);
  const workStore = new WorkOrchestrationStore(dbPath);
  const publications = new WorkPublicationStore(dbPath);
  const workers = new PersistentWorkerRegistry(regPath);
  workers.enroll("w-ssh", ["ota"]);
  workers.approve("w-ssh");
  const token = workers.issueCredential("w-ssh");
  workers.syncTargetCapabilities("w-ssh", [
    {
      targetRef: "t-p0a",
      targetConfigRevision: "rev-1",
      status: "ready",
      clis: ["claude"],
      stages: [{ id: "build", evidenceType: "build", timeoutMs: 600_000 }],
      updatedAt: Date.now(),
    },
  ]);

  const server = await startExpertWorkerGrpcServer(tasks, workers, "127.0.0.1:0", {
    workStore,
    publicationStore: publications,
  });
  const client = new ExpertWorkerClient(server.address, { workerId: "w-ssh", credential: token }, {
    supportedBackend: "claude",
    supportedRuntimeProfiles: ["claude-workspace-write", "claude-readonly"],
    supportedTargetRefs: ["t-p0a"],
  });

  try {
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "s",
      idempotencyKey: "k-p0a-1",
      sourceType: "gitlab_issue",
      title: "T1",
      description: "D1",
      workspaceMutationAuthorization: "allowed",
      expertId: "ota",
      deploymentId: "dep-1",
      repositoryId: "repo-1",
    });
    const attempt = workStore.createWorkAttempt(
      work.workItemId,
      "alice",
      "s",
      work.stateRevision,
      {
        expertId: "ota",
        deploymentId: "dep-1",
        deploymentConfigVersion: 1,
        reason: "initial",
      },
    );
    const ws = workStore.ensureWorkspace(work.workItemId, attempt.workAttemptId, {
      repositoryId: "repo-1",
      repositoryUrl: "https://gitlab.example/r.git",
      branch: "main",
    });
    tasks.submit({
      principalId: "alice",
      scope: "s",
      idempotencyKey: "t-p0a-1",
      sourceClient: "work_dag",
      problem: "do it",
      expertId: "ota",
      selectionMode: "explicit",
      repositoryId: "repo-1",
      deploymentId: "dep-1",
      schemaVersion: 2,
      workItemId: work.workItemId,
      workAttemptId: attempt.workAttemptId,
      workspaceKey: ws.workspaceKey,
      deploymentSnapshot: makeSshSnapshot("dep-1", "t-p0a"),
    });

    const claim = await client.claimTask("w-ssh", "ota", "ota");
    assert.ok(claim);
    assert.equal(claim.targetRef, "t-p0a");
    assert.ok(claim.targetFencing && claim.targetFencing > 0);

    // P0-C check: run cleanup registered automatically on ClaimTask
    const runRows = workStore.listPendingRunCleanups("w-ssh");
    assert.equal(runRows.length, 0); // still 'active'

    // Reject wrong target fencing BEFORE completing task
    await assert.rejects(
      () => client.completeTask({ ...claim, targetFencing: claim.targetFencing! + 99 }, "ok"),
      /TARGET_LEASE_FENCING_MISMATCH/,
    );

    // Fail with REMOTE_CANCEL_UNCONFIRMED -> quarantines target & marks run cleanup pending
    await client.failTask(claim, "REMOTE_CANCEL_UNCONFIRMED");
    const status = workStore.getExecutionTargetLeaseStore().getStatus("t-p0a");
    assert.equal(status?.quarantined, true);

    // Publication and cleanup must skip quarantined target
    const pendingRuns = workStore.listPendingRunCleanups("w-ssh");
    assert.equal(pendingRuns.length, 1);
    assert.equal(pendingRuns[0]!.runId, claim.runId);
    assert.equal(workStore.claimWorkspaceCleanup("w-ssh"), null);

    const pub = publications.createOrReusePublication({
      workItemId: work.workItemId,
      workAttemptId: attempt.workAttemptId,
      workspaceId: ws.workspaceId,
      sourceSubjectRevision: "workspace:" + "a".repeat(64),
      baseCommit: "b".repeat(40),
      repositoryId: "repo-1",
      repositoryIdentityRevision: 1,
      publicationPolicyRevision: 1,
      branchName: "tsh/p0a",
      pushRemoteName: "origin",
      ownerWorkerId: "w-ssh",
      commitTimestamp: Date.now(),
      commitAuthorName: "Bot",
      commitAuthorEmail: "bot@example.com",
      commitMessage: "msg",
      executionSnapshot: {
        workspacePath: "/tmp/ws",
        executionEnvironment: {
          workspaceKey: ws.workspaceKey,
          ownerWorkerId: "w-ssh",
          kind: "ssh-target",
          targetRef: "t-p0a",
          targetConfigRevision: "rev-1",
        },
        repositoryUrl: "https://gitlab.example/r.git",
        defaultBranch: "main",
        branchPrefix: "tsh/",
        protectedBranches: ["main"],
        allowedPushRemote: "origin",
        expectedContentRevision: "a".repeat(64),
        approvedChangeSummary: {
          baseCommit: "b".repeat(40),
          changedFiles: ["a.txt"],
          addedFiles: [],
          deletedFiles: [],
          diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
          contentRevision: "a".repeat(64),
        },
      },
    });
    assert.ok(pub);
    assert.equal(publications.claimPublicationOperation("w-ssh"), null);

    // Clear quarantine -> run cleanup is prioritized; workspace cleanup waits until run cleanup succeeds
    workStore.getExecutionTargetLeaseStore().clearQuarantine("t-p0a");
    workStore.requestTerminalWorkspaceCleanup(work.workItemId);
    const runCleanupClaim = workStore.claimWorkspaceCleanup("w-ssh");
    assert.equal(runCleanupClaim?.scope, "run");
    assert.equal(runCleanupClaim?.runId, claim.runId);
    assert.equal(workStore.claimWorkspaceCleanup("w-ssh"), null); // workspace cleanup blocked while run is running

    workStore.completeWorkspaceCleanup(ws.workspaceId, "w-ssh", runCleanupClaim!.fencing, true, null, Date.now(), "run", claim.runId);
    // Workspace cleanup MUST remain blocked while publication is still in 'preparing' state
    assert.equal(workStore.claimWorkspaceCleanup("w-ssh"), null);
    // Cancel the preparing publication -> workspace cleanup can now be claimed with removeWorkspace=false
    publications.cancelForWork(work.workItemId);
    const wsCleanupClaim = workStore.claimWorkspaceCleanup("w-ssh");
    assert.equal(wsCleanupClaim?.scope, "workspace");
    assert.equal(wsCleanupClaim?.removeWorkspace, false);
  } finally {
    client.close();
    await server.close();
    workers.close();
    workStore.close();
    publications.close();
    tasks.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-B: SshTargetExecutor.exec captures PGID+lstart and cancels remote process group on timeout", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-p0b-"));
  const wsDir = path.join(dir, "ws");
  const stateDir = path.join(dir, "state");
  const tmpDir = path.join(dir, "tmp");
  execFileSync("mkdir", ["-p", wsDir, stateDir, tmpDir]);
  const target: SshTargetConfig = {
    targetRef: "t-p0b",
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
  const binding: WorkspaceExecutionBinding & { kind: "ssh-target" } = {
    workspaceKey: "ws-p0b",
    ownerWorkerId: "w-1",
    kind: "ssh-target",
    targetRef: "t-p0b",
    targetConfigRevision: computeSshTargetConfigRevision(target),
  };
  const records: Array<{ pgid?: number; processStartTime?: string; status: string }> = [];
  const executor = new SshTargetExecutor({
    target,
    transport: createLocalTransport(),
    onUpdateRunRecord: (rec) => {
      records.push({ pgid: rec.pgid, processStartTime: rec.processStartTime, status: rec.status });
    },
  });

  try {
    const res = await executor.exec(binding, {
      cwd: wsDir,
      argv: ["bash", "-c", "sleep 30"],
      runId: "run-timeout-1",
      timeoutMs: 300,
    });
    assert.equal(res.timedOut, true);
    const meta = readFileSync(path.join(tmpDir, "runs", "ws-p0b", "run-timeout-1", "run.meta"), "utf8").trim().split("\n");
    assert.ok(Number(meta[0]) > 1);
    assert.ok(meta[1] && meta[1].length > 5);
    assert.ok(records.some((r) => r.status === "stopped" && r.pgid === Number(meta[0])));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-D (T28): preparePublication excludes untouched pre-existing dirty files and blocks conflict edits", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-p0d-"));
  const repoDir = path.join(dir, "repo");
  const stateDir = path.join(dir, "state");
  const tmpDir = path.join(dir, "tmp");
  execFileSync("mkdir", ["-p", repoDir, stateDir, tmpDir]);
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  writeFileSync(path.join(repoDir, "README.md"), "base readme\n");
  writeFileSync(path.join(repoDir, "app.c"), "int base(void) { return 0; }\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

  // Pre-existing user WIP edit before task starts
  writeFileSync(path.join(repoDir, "README.md"), "base readme\nuser local WIP\n");

  const target: SshTargetConfig = {
    targetRef: "t-p0d",
    host: "127.0.0.1",
    port: 22,
    user: "builder",
    privateKeyPath: "/dev/null",
    knownHostsPath: "/dev/null",
    workspacePath: repoDir,
    repositoryPath: ".",
    stateDir,
    tmpDir,
    allowRoot: false,
    commands: [{ key: "build", id: "build", evidenceType: "build", argv: ["true"], timeoutMs: 600_000 }],
  };
  const binding: WorkspaceExecutionBinding & { kind: "ssh-target" } = {
    workspaceKey: "ws-p0d",
    ownerWorkerId: "w-1",
    kind: "ssh-target",
    targetRef: "t-p0d",
    targetConfigRevision: computeSshTargetConfigRevision(target),
  };
  const executor = new SshTargetExecutor({ target, transport: createLocalTransport() });

  try {
    const base = await executor.prepareWorkspace(binding, "run-1");
    assert.ok(base.initialDirtyDigests?.["README.md"]);

    // Task edits app.c, leaves README.md untouched
    writeFileSync(path.join(repoDir, "app.c"), "int base(void) { return 42; }\n");
    const summary = await executor.collectChangeSummary(binding, baseCommit);

    const prepared = await executor.preparePublication(binding, {
      workspaceKey: "ws-p0d",
      repositoryPath: ".",
      baseCommit,
      branchName: "tsh/p0d",
      commitMessage: "task change",
      authorName: "Bot",
      authorEmail: "bot@example.com",
      approvedPaths: [...summary.changedFiles, ...summary.addedFiles, ...summary.deletedFiles],
      expectedSummary: summary,
      initialDirtyDigests: base.initialDirtyDigests,
    });
    assert.deepEqual(prepared.changedPaths, ["app.c"]);
    const committedFiles = execFileSync("git", ["show", "--name-only", "--pretty=format:", prepared.commitSha], {
      cwd: repoDir,
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .filter(Boolean);
    assert.deepEqual(committedFiles, ["app.c"]);
    assert.match(readFileSync(path.join(repoDir, "README.md"), "utf8"), /user local WIP/);

    // Task modifies the pre-existing dirty README.md -> must conflict!
    writeFileSync(path.join(repoDir, "README.md"), "base readme\nuser local WIP\ntask overwrite\n");
    const summaryConflict = await executor.collectChangeSummary(binding, baseCommit);
    await assert.rejects(
      () =>
        executor.preparePublication(binding, {
          workspaceKey: "ws-p0d",
          repositoryPath: ".",
          baseCommit,
          branchName: "tsh/p0d-2",
          commitMessage: "conflict",
          authorName: "Bot",
          authorEmail: "bot@example.com",
          approvedPaths: [...summaryConflict.changedFiles],
          expectedSummary: summaryConflict,
          initialDirtyDigests: base.initialDirtyDigests,
        }),
      /PUBLICATION_PREEXISTING_DIRTY_CONFLICT/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-E (T13): planning blocks when shared Reviewer backend mismatches, target lacks claude CLI, or worker lacks readonly profile", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-p0e-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const experts = new ExpertStore(dbPath);
  const tasks = new ExpertTaskStore(dbPath);
  const workStore = new WorkOrchestrationStore(dbPath);
  const dispatch = new ExpertDispatchService(experts, tasks, []);
  try {
    experts.putDefinition({
      id: "ota",
      displayName: "OTA",
      capabilities: ["ota"],
      keywords: ["ota"],
      active: true,
    });
    experts.putDeployment({
      id: "dep-dev",
      expertId: "ota",
      repositoryIds: ["repo-1"],
      repositories: [{ id: "repo-1", url: "https://gitlab.example/r.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "claude-workspace-write",
      active: true,
      executor: {
        backend: "claude",
        modelConfig: {
          providerId: "test",
          model: "claude-sonnet-4",
          baseUrl: "https://api.example/v1",
          wireApi: "anthropic-messages",
          allowedEnvNames: ["ANTHROPIC_API_KEY"],
        },
        environment: { kind: "ssh-target", targetRef: "t-p0e" },
      },
    });
    experts.putDeployment({
      id: "dep-rev-claude",
      expertId: "ota",
      repositoryIds: ["repo-1"],
      repositories: [{ id: "repo-1", url: "https://gitlab.example/r.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "claude-readonly",
      active: true,
      executor: {
        backend: "claude",
        modelConfig: {
          providerId: "test",
          model: "claude-sonnet-4",
          baseUrl: "https://api.example/v1",
          wireApi: "anthropic-messages",
          allowedEnvNames: ["ANTHROPIC_API_KEY"],
        },
      },
    });
    experts.putDeployment({
      id: "dep-rev-codex",
      expertId: "ota",
      repositoryIds: ["repo-1"],
      repositories: [{ id: "repo-1", url: "https://gitlab.example/r.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "test",
          model: "gpt-5",
          baseUrl: "https://api.example/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });

    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "s",
      idempotencyKey: "k-p0e",
      sourceType: "gitlab_issue",
      title: "T",
      description: "D",
      workspaceMutationAuthorization: "allowed",
      expertId: "ota",
      deploymentId: "dep-dev",
      repositoryId: "repo-1",
    });
    const baseCtx = genericDagPolicyContext({ workspaceMutationAuthorization: "allowed" });

    // 1. Codex shared reviewer -> backend mismatch
    workStore.putSharedReviewerConfig({ enabled: true, deploymentId: "dep-rev-codex", maxReworkAttempts: 2 });
    const r1 = new WorkDagPolicyContextResolver(workStore, dispatch, experts, tasks, [], undefined, () => ({
      status: "ready",
      workerId: "w-1",
      connectionStatus: "online",
      workerBackend: "claude",
      supportedRuntimeProfiles: ["claude-workspace-write", "claude-readonly"],
      target: {
        targetRef: "t-p0e",
        targetConfigRevision: "rev-1",
        status: "ready",
        clis: ["claude"],
        stages: [{ id: "build", evidenceType: "build", timeoutMs: 600_000 }],
        updatedAt: Date.now(),
      },
    }));
    assert.equal(r1.resolve(work, baseCtx).routingIssue, "SSH_SHARED_REVIEWER_BACKEND_MISMATCH");

    // 2. Claude shared reviewer, target missing claude CLI
    workStore.putSharedReviewerConfig({ enabled: true, deploymentId: "dep-rev-claude", maxReworkAttempts: 2 });
    const r2 = new WorkDagPolicyContextResolver(workStore, dispatch, experts, tasks, [], undefined, () => ({
      status: "ready",
      workerId: "w-1",
      connectionStatus: "online",
      workerBackend: "claude",
      supportedRuntimeProfiles: ["claude-workspace-write", "claude-readonly"],
      target: {
        targetRef: "t-p0e",
        targetConfigRevision: "rev-1",
        status: "ready",
        clis: ["codex"],
        stages: [{ id: "build", evidenceType: "build", timeoutMs: 600_000 }],
        updatedAt: Date.now(),
      },
    }));
    assert.equal(r2.resolve(work, baseCtx).routingIssue, "SSH_SHARED_REVIEWER_CAPABILITY_MISSING");

    // 3. Claude shared reviewer, worker missing claude-readonly profile
    const r3 = new WorkDagPolicyContextResolver(workStore, dispatch, experts, tasks, [], undefined, () => ({
      status: "ready",
      workerId: "w-1",
      connectionStatus: "online",
      workerBackend: "claude",
      supportedRuntimeProfiles: ["claude-workspace-write"],
      target: {
        targetRef: "t-p0e",
        targetConfigRevision: "rev-1",
        status: "ready",
        clis: ["claude"],
        stages: [{ id: "build", evidenceType: "build", timeoutMs: 600_000 }],
        updatedAt: Date.now(),
      },
    }));
    assert.equal(r3.resolve(work, baseCtx).routingIssue, "SSH_SHARED_REVIEWER_CAPABILITY_MISSING");

    // 4. All matching -> succeeds
    const r4 = new WorkDagPolicyContextResolver(workStore, dispatch, experts, tasks, [], undefined, () => ({
      status: "ready",
      workerId: "w-1",
      connectionStatus: "online",
      workerBackend: "claude",
      supportedRuntimeProfiles: ["claude-workspace-write", "claude-readonly"],
      target: {
        targetRef: "t-p0e",
        targetConfigRevision: "rev-1",
        status: "ready",
        clis: ["claude"],
        stages: [{ id: "build", evidenceType: "build", timeoutMs: 600_000 }],
        updatedAt: Date.now(),
      },
    }));
    assert.equal(r4.resolve(work, baseCtx).routingIssue, undefined);
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
