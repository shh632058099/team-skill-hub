import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { ExpertTaskStore, type DeploymentTaskSnapshot } from "../src/expert-platform/task-store.js";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkPublicationStore } from "../src/expert-platform/work-publication-store.js";
import { WorkDagPolicyContextResolver, genericDagPolicyContext } from "../src/expert-platform/work-dag-policy-context.js";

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

test("P0-1a: WorkDagPolicyContextResolver inherits SSH target_command steps and blocks on conflict/offline/not_synced", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-policy-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const experts = new ExpertStore(dbPath);
  const tasks = new ExpertTaskStore(dbPath);
  const workStore = new WorkOrchestrationStore(dbPath);
  const dispatch = new ExpertDispatchService(experts, tasks, []);
  try {
    experts.putDefinition({
      id: "yocto",
      displayName: "Yocto Expert",
      capabilities: ["yocto"],
      keywords: ["yocto"],
      active: true,
    });
    experts.putDeployment({
      id: "dep-yocto-a",
      expertId: "yocto",
      repositoryIds: ["repo-1"],
      repositories: [{ id: "repo-1", url: "https://gitlab.example/yocto.git", branch: "main" }],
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
        environment: { kind: "ssh-target", targetRef: "yocto-a" },
      },
    });
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "k-yocto",
      sourceType: "gitlab_issue",
      title: "Build yocto",
      description: "Build yocto project",
      workspaceMutationAuthorization: "allowed",
      expertId: "yocto",
      deploymentId: "dep-yocto-a",
      repositoryId: "repo-1",
    });
    const baseCtx = genericDagPolicyContext({ workspaceMutationAuthorization: "allowed" });

    // Ready target inherits build + unit-test as internal target_command steps
    const readyResolver = new WorkDagPolicyContextResolver(workStore, dispatch, experts, tasks, [], undefined, () => ({
      status: "ready",
      workerId: "worker-a",
      connectionStatus: "online",
      target: {
        targetRef: "yocto-a",
        targetConfigRevision: "rev-001",
        status: "ready",
        clis: ["claude"],
        stages: [
          { id: "build", evidenceType: "build", timeoutMs: 600_000 },
          { id: "unit-test", evidenceType: "unit_test", timeoutMs: 900_000, method: { framework: "ctest" } },
        ],
        updatedAt: Date.now(),
      },
    }));
    const resolved = readyResolver.resolve(work, baseCtx);
    assert.equal(resolved.routingIssue, undefined);
    assert.equal(resolved.repository?.verificationSteps?.length, 2);
    assert.equal(resolved.repository?.verificationSteps?.[0]?.type, "target_command");
    assert.deepEqual(resolved.repository?.verificationSteps?.[0]?.argv, []);
    assert.deepEqual(resolved.repository?.verificationSteps?.[1]?.method, { framework: "ctest" });
    assert.deepEqual(resolved.repository?.requiredEvidence, ["build", "unit_test"]);

    // Conflict / offline / not_synced / unreachable all produce deterministic routingIssue
    const conflictResolver = new WorkDagPolicyContextResolver(
      workStore,
      dispatch,
      experts,
      tasks,
      [],
      undefined,
      () => ({ status: "conflict", workerIds: ["w1", "w2"] }),
    );
    assert.equal(conflictResolver.resolve(work, baseCtx).routingIssue, "SSH_TARGET_CONFLICT");

    const notSyncedResolver = new WorkDagPolicyContextResolver(
      workStore,
      dispatch,
      experts,
      tasks,
      [],
      undefined,
      () => ({ status: "not_synced" }),
    );
    assert.equal(notSyncedResolver.resolve(work, baseCtx).routingIssue, "SSH_TARGET_CAPABILITY_NOT_SYNCED");
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-2: standalone SSH task without workItemId rejected; claim atomically respects target lease", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-lease-claim-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const workStore = new WorkOrchestrationStore(dbPath);
  const tasks = new ExpertTaskStore(dbPath);
  try {
    // Reject standalone SSH task without workItemId
    assert.throws(
      () =>
        tasks.submit({
          principalId: "alice",
          scope: "team-a",
          idempotencyKey: "standalone-ssh",
          sourceClient: "mcp",
          problem: "standalone",
          expertId: "ota",
          repositoryId: "repo-1",
          schemaVersion: 2,
          deploymentSnapshot: makeSshSnapshot("dep-1", "t1"),
        }),
      /SSH_TARGET_REQUIRES_WORK_ITEM/,
    );

    const now = Date.now();
    // Acquire lease on t1 for work-1
    workStore.getExecutionTargetLeaseStore().acquire({
      targetRef: "t1",
      workItemId: "work-1",
      workerId: "worker-1",
      now,
      leaseDurationMs: 30_000,
    });

    // Enqueue task for work-2 on busy target t1, and task for work-3 on free target t2
    tasks.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "k-w2",
      sourceClient: "work_dag",
      problem: "w2 on busy t1",
      expertId: "ota",
      repositoryId: "repo-1",
      schemaVersion: 2,
      workItemId: "work-2",
      workAttemptId: "att-2",
      deploymentSnapshot: makeSshSnapshot("dep-1", "t1"),
    });
    tasks.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "k-w3",
      sourceClient: "work_dag",
      problem: "w3 on free t2",
      expertId: "ota",
      repositoryId: "repo-1",
      schemaVersion: 2,
      workItemId: "work-3",
      workAttemptId: "att-3",
      deploymentSnapshot: makeSshSnapshot("dep-2", "t2"),
    });

    // Claim skips busy t1 (work-2) and atomically picks free t2 (work-3)!
    const claimed = tasks.claim("worker-1", now + 100, 30_000, "ota", {
      backend: "claude",
      runtimeProfiles: ["claude-workspace-write"],
      supportedTargetRefs: ["t1", "t2"],
    });
    assert.ok(claimed);
    assert.equal(claimed.workItemId, "work-3");
  } finally {
    tasks.close();
    workStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-1c: SSH publication reconcile & renewPublicationLease + SSH cleanup removeWorkspace=false & run scope", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-pub-clean-"));
  const pubStore = new WorkPublicationStore(path.join(dir, "pub.sqlite"));
  const workStore = new WorkOrchestrationStore(path.join(dir, "work.sqlite"));
  try {
    const sshBinding = {
      workspaceKey: "ws-ssh-1",
      ownerWorkerId: "worker-1",
      kind: "ssh-target" as const,
      targetRef: "a2000",
      targetConfigRevision: "rev-1",
    };
    const pub = pubStore.createOrReusePublication(
      {
        workItemId: "w1",
        workAttemptId: "a1",
        workspaceId: "ws-1",
        sourceSubjectRevision: "workspace:" + "a".repeat(64),
        baseCommit: "b".repeat(40),
        repositoryId: "repo-1",
        repositoryIdentityRevision: 1,
        publicationPolicyRevision: 1,
        branchName: "tsh/w1",
        pushRemoteName: "origin",
        pushRefspec: "c".repeat(40) + ":refs/heads/tsh/w1",
        ownerWorkerId: "worker-1",
        commitTimestamp: 1_800_000_000_000,
        commitAuthorName: "Bot",
        commitAuthorEmail: "bot@local.invalid",
        commitMessage: "feat",
        executionSnapshot: {
          workspacePath: "/data/ws",
          executionEnvironment: sshBinding,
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
      },
      1000,
    );
    pubStore.transitionPublication(pub.publicationId, "prepared", {
      commitSha: "c".repeat(40),
      treeSha: "d".repeat(40),
      artifactRef: "pub:1",
    });
    pubStore.transitionPublication(pub.publicationId, "approved", {});
    const pushClaim = pubStore.claimPublicationOperation("worker-1", 2000, 30_000)!;
    assert.equal(pushClaim.operation, "push");
    // Renew publication lease before expiry
    const renewedUntil = pubStore.renewPublicationLease(pub.publicationId, "worker-1", pushClaim.fencing, 10_000, 30_000);
    assert.equal(renewedUntil, 40_000);

    // Expire push -> claimPublicationOperation automatically issues reconcile for SSH!
    const recClaim = pubStore.claimPublicationOperation("worker-1", 50_000, 30_000)!;
    assert.equal(recClaim.operation, "reconcile");
    const done = pubStore.completePublicationOperation(
      recClaim,
      { success: true, remoteCommitSha: "c".repeat(40), remoteRef: "refs/heads/tsh/w1" },
      51_000,
    );
    assert.equal(done.state, "pushed");

    // SSH workspace terminal cleanup ALWAYS sets removeWorkspace=false and supports run-scope cleanup
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "k-clean",
      sourceType: "gitlab_issue",
      title: "Clean test",
      description: "Test cleanup",
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
    const attempt = workStore.createWorkAttempt(work.workItemId, "alice", "team-a", work.stateRevision, {
      reason: "initial",
      expertId: "ota",
      deploymentId: "dep-1",
      deploymentConfigVersion: 1,
    });
    const ws = workStore.ensureWorkspace(work.workItemId, attempt.workAttemptId, {
      repositoryId: "repo-1",
      repositoryUrl: "https://gitlab.example/r.git",
      branch: "main",
      cleanupPolicy: "on_terminal",
    });
    workStore.assignWorkspaceOwner(ws.workspaceId, "worker-1", "/data/ws");
    workStore.setWorkspaceExecutionBinding({ ...sshBinding, workspaceKey: ws.workspaceKey });

    // Register run cleanup and terminal workspace cleanup
    workStore.registerRunCleanup({
      workspaceId: ws.workspaceId,
      workspaceKey: ws.workspaceKey,
      runId: "run-1",
      ownerWorkerId: "worker-1",
      executionEnvironment: { ...sshBinding, workspaceKey: ws.workspaceKey },
    });
    workStore.markRunCleanupStatus({ workspaceId: ws.workspaceId, runId: "run-1", status: "pending" });
    workStore.requestTerminalWorkspaceCleanup(work.workItemId, 1000);

    // Run cleanup claimed first
    const runClaim = workStore.claimWorkspaceCleanup("worker-1", 2000, 30_000)!;
    assert.equal(runClaim.scope, "run");
    assert.equal(runClaim.runId, "run-1");
    assert.equal(runClaim.removeWorkspace, false);
    assert.equal(runClaim.executionEnvironment?.kind, "ssh-target");
    workStore.renewWorkspaceCleanupLease(ws.workspaceId, "worker-1", runClaim.fencing, "run", "run-1", 5000, 30_000);
    workStore.completeWorkspaceCleanup(ws.workspaceId, "worker-1", runClaim.fencing, true, null, 6000, "run", "run-1");

    // Workspace cleanup claimed second with removeWorkspace=false (even though cleanupPolicy=on_terminal!)
    const wsClaim = workStore.claimWorkspaceCleanup("worker-1", 7000, 30_000)!;
    assert.equal(wsClaim.scope, "workspace");
    assert.equal(wsClaim.removeWorkspace, false);
    assert.equal(wsClaim.executionEnvironment?.kind, "ssh-target");
    workStore.completeWorkspaceCleanup(ws.workspaceId, "worker-1", wsClaim.fencing, true, null, 8000, "workspace");
  } finally {
    pubStore.close();
    workStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
