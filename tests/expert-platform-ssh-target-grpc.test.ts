import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { PersistentWorkerRegistry } from "../src/expert-platform/persistent-worker-registry.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkPublicationStore } from "../src/expert-platform/work-publication-store.js";
import {
  ExpertWorkerClient,
  startExpertWorkerGrpcServer,
} from "../src/expert-platform/grpc-transport.js";
import type { SshTargetCapabilitySummary } from "../src/expert-platform/ssh-target-config.js";

test("legacy freeze RPC refuses a v3 task even without repository-set payload", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "v3-freeze-downgrade-"));
  const file = path.join(dir, "runtime.db");
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  const workers = new PersistentWorkerRegistry(file);
  workers.enroll("worker", ["dev"]); workers.approve("worker");
  const credential = workers.issueCredential("worker");
  const server = await startExpertWorkerGrpcServer(tasks, workers, "127.0.0.1:0", { workStore });
  const client = new ExpertWorkerClient(server.address, { workerId: "worker", credential });
  try {
    const work = workStore.createOrReuseWork({ principalId: "alice", scope: "team", idempotencyKey: "work", sourceType: "mcp", title: "t", description: "d" });
    const attempt = workStore.createWorkAttempt(work.workItemId, "alice", "team", work.stateRevision, { reason: "initial", expertId: "dev", deploymentId: "dep", deploymentConfigVersion: 1 });
    const workspace = workStore.ensureWorkspace(work.workItemId, attempt.workAttemptId, {});
    workStore.assignWorkspaceOwner(workspace.workspaceId, "worker", "/workspace");
    const task = tasks.submit({ principalId: "alice", scope: "team", idempotencyKey: "task", problem: "test", expertId: "dev", workspaceKey: workspace.workspaceKey, schemaVersion: 3,
      deploymentSnapshot: { deploymentId: "dep", configVersion: 1, runtimeProfile: "dev-rw", repository: null,
        executor: { backend: "claude", modelConfig: { providerId: "router", model: "test", baseUrl: "https://example.test/v1", wireApi: "anthropic-messages", allowedEnvNames: [] } },
        workspaceAuthorization: { version: 1, deploymentId: "dep", configVersion: 1, repositories: [{ repository: { id: "a", url: "https://example.test/a", branch: "main" }, repositoryPath: ".", editablePaths: ["src"] }], verificationSteps: [] } } });
    const claim = tasks.claim("worker", Date.now(), 30000, "dev", { backend: "claude", runtimeProfiles: ["dev-rw"], supportedTaskSchemaVersions: [1, 2, 3] });
    assert.equal(claim?.taskId, task.taskId);
    assert.throws(() => workStore.freezeWorkspaceBase({ ownerWorkerId: "worker", workspaceKey: workspace.workspaceKey, runId: claim!.runId,
      repositoryIdentity: "/workspace", baseCommit: "a".repeat(40), branch: "main", detached: false, initialSummaryJson: "{}" }), /MULTI_REPO_EXECUTION_NOT_SUPPORTED/);
    const originalLookup = tasks.hasMultiRepositoryTaskForWorkspace.bind(tasks);
    tasks.hasMultiRepositoryTaskForWorkspace = () => false;
    try {
      await assert.rejects(() => client.freezeWorkspaceBase({ workerId: "worker", workspaceKey: workspace.workspaceKey, runId: claim!.runId, fencing: claim!.fencing,
        repositoryIdentity: "/workspace", baseCommit: "a".repeat(40), branch: "main", detached: false, initialSummaryJson: "{}" }), (error: unknown) => {
          assert.equal((error as { code: number }).code, 9);
          assert.match(String(error), /MULTI_REPO_EXECUTION_NOT_SUPPORTED/);
          return true;
        });
    } finally { tasks.hasMultiRepositoryTaskForWorkspace = originalLookup; }
    assert.equal(workStore.getWorkspaceBaseFreeze(workspace.workspaceKey), null);
  } finally { client.close(); await server.close(); workers.close(); workStore.close(); tasks.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("gRPC SyncTargetCapabilities, FreezeWorkspaceBase, and RenewOperationLease enforce auth and dual-layer fencing", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-grpc-"));
  const tasks = new ExpertTaskStore(path.join(dir, "tasks.db"));
  const workers = new PersistentWorkerRegistry(path.join(dir, "workers.db"));
  const workStore = new WorkOrchestrationStore(path.join(dir, "work.db"));

  workers.enroll("worker-a", ["dev"]);
  workers.approve("worker-a");
  const credA = workers.issueCredential("worker-a");

  workers.enroll("worker-b", ["dev"]);
  workers.approve("worker-b");
  const credB = workers.issueCredential("worker-b");

  const server = await startExpertWorkerGrpcServer(tasks, workers, "127.0.0.1:0", {
    workStore,
  });

  const clientA = new ExpertWorkerClient(server.address, { workerId: "worker-a", credential: credA }, {
    supportedBackend: "claude",
    supportedRuntimeProfiles: ["dev-rw", "review-ro"],
    supportedTargetRefs: ["a2000-dev"],
  });
  const clientB = new ExpertWorkerClient(server.address, { workerId: "worker-b", credential: credB }, {
    supportedBackend: "claude",
    supportedRuntimeProfiles: ["dev-rw"],
  });

  try {
    // 1. Sync target capabilities
    const summary: SshTargetCapabilitySummary = {
      targetRef: "a2000-dev",
      targetConfigRevision: "rev-001",
      status: "ready",
      clis: ["claude"],
      stages: [{ id: "build", evidenceType: "build", timeoutMs: 600_000 }],
      updatedAt: Date.now(),
    };
    await clientA.syncTargetCapabilities("worker-a", [summary]);
    const owner = workers.findTargetOwner("a2000-dev");
    assert.equal(owner.status, "ready");
    if (owner.status === "ready") {
      assert.equal(owner.workerId, "worker-a");
    }

    // Mismatched worker identity rejected
    await assert.rejects(() => clientB.syncTargetCapabilities("worker-a", [summary]), /WORKER_IDENTITY_MISMATCH/);

    // Duplicate targetRef across workers triggers conflict
    await clientB.syncTargetCapabilities("worker-b", [summary]);
    const conflict = workers.findTargetOwner("a2000-dev");
    assert.equal(conflict.status, "conflict");

    // Clean up worker-b target
    await clientB.syncTargetCapabilities("worker-b", []);
    assert.equal(workers.findTargetOwner("a2000-dev").status, "ready");

    // 2. Create a WorkItem, attempt, and workspace for FreezeWorkspaceBase + RenewOperationLease
    const work = workStore.createOrReuseWork({
      principalId: "user-1",
      scope: "repo:ota",
      idempotencyKey: "k-1",
      sourceType: "gitlab_issue",
      title: "Test SSH target",
      description: "Verify gRPC base freeze and dual-layer renew",
      workspaceMutationAuthorization: "allowed",
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
    const attempt = workStore.createWorkAttempt(work.workItemId, "user-1", "repo:ota", work.stateRevision, {
      reason: "initial",
      expertId: "dev",
      deploymentId: "dep-1",
      deploymentConfigVersion: 1,
    });
    const ws = workStore.ensureWorkspace(work.workItemId, attempt.workAttemptId, {
      repositoryId: "ota",
      repositoryUrl: "https://gitlab.example/ota.git",
      branch: "main",
      cleanupPolicy: "retain",
    });
    workStore.assignWorkspaceOwner(ws.workspaceId, "worker-a", "/data/workspace/ota");

    // Acquire target lease
    const lease = workStore.getExecutionTargetLeaseStore().acquire({
      targetRef: "a2000-dev",
      workItemId: work.workItemId,
      workerId: "worker-a",
      leaseDurationMs: 30_000,
    });

    const baseCommit = "a".repeat(40);
    const otherCommit = "b".repeat(40);

    const repositoriesJson = JSON.stringify([{ repositoryPath: ".", baseCommit, editablePaths: ["layer"] }]);
    // Multi-repository freeze is rejected until task and target leases are transactionally fenced.
    await assert.rejects(() => clientA.freezeWorkspaceBase({
      workerId: "worker-a", workspaceKey: ws.workspaceKey, runId: "run-1", fencing: 1,
      targetRef: "a2000-dev", targetFencing: lease.fencing,
      repositoryIdentity: "https://gitlab.example/ota.git", baseCommit, branch: "feature/work",
      detached: false, initialSummaryJson: "{}", repositoriesJson,
    }), /MULTI_REPO_EXECUTION_NOT_SUPPORTED/);
    assert.equal(workStore.getWorkspaceBaseFreeze(ws.workspaceKey), null);
    assert.throws(() => workStore.freezeWorkspaceBase({
      workspaceKey: ws.workspaceKey, ownerWorkerId: "worker-a", runId: "run-1",
      repositoryIdentity: "https://gitlab.example/ota.git", baseCommit, branch: "feature/work",
      detached: false, initialSummaryJson: "{}", repositoriesJson,
    }), /MULTI_REPO_EXECUTION_NOT_SUPPORTED/);
    assert.equal(workStore.getWorkspaceBaseFreeze(ws.workspaceKey), null);
    // Legacy single-repository freeze remains available.
    const f1 = await clientA.freezeWorkspaceBase({
      workerId: "worker-a",
      workspaceKey: ws.workspaceKey,
      runId: "run-1",
      fencing: 1,
      targetRef: "a2000-dev",
      targetFencing: lease.fencing,
      repositoryIdentity: "https://gitlab.example/ota.git",
      baseCommit,
      branch: "feature/work",
      detached: false,
      initialSummaryJson: "{}",
    });
    assert.equal(f1.already_frozen, false);
    assert.equal(f1.base_commit, baseCommit);

    // Duplicate identical freeze is idempotent
    const f2 = await clientA.freezeWorkspaceBase({
      workerId: "worker-a",
      workspaceKey: ws.workspaceKey,
      runId: "run-1",
      fencing: 1,
      targetRef: "a2000-dev",
      targetFencing: lease.fencing,
      repositoryIdentity: "https://gitlab.example/ota.git",
      baseCommit,
      branch: "feature/work",
      detached: false,
      initialSummaryJson: "{}",
    });
    assert.equal(f2.already_frozen, true);

    // Conflicting baseCommit fails with WORKSPACE_BASE_CONFLICT
    await assert.rejects(
      () =>
        clientA.freezeWorkspaceBase({
          workerId: "worker-a",
          workspaceKey: ws.workspaceKey,
          runId: "run-1",
          fencing: 1,
          targetRef: "a2000-dev",
          targetFencing: lease.fencing,
          repositoryIdentity: "https://gitlab.example/ota.git",
          baseCommit: otherCommit,
          branch: "feature/work",
          detached: false,
          initialSummaryJson: "{}",
        }),
      /WORKSPACE_BASE_CONFLICT/,
    );

    // RenewOperationLease succeeds with valid target fencing
    const renewed = await clientA.renewOperationLease({
      workerId: "worker-a",
      operationKind: "publication",
      operationId: "pub-1",
      operationFencing: 1,
      targetRef: "a2000-dev",
      targetFencing: lease.fencing,
    });
    assert.ok(Number(renewed.target_lease_until) > Date.now());

    // RenewOperationLease rejects stale target fencing
    await assert.rejects(
      () =>
        clientA.renewOperationLease({
          workerId: "worker-a",
          operationKind: "publication",
          operationId: "pub-1",
          operationFencing: 1,
          targetRef: "a2000-dev",
          targetFencing: 999,
        }),
      /TARGET_LEASE_FENCING_MISMATCH/,
    );
  } finally {
    clientA.close();
    clientB.close();
    await server.close();
    workStore.close();
    workers.close();
    tasks.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkPublicationStore.cancelForWork preserves unknown push outcome and is idempotent on repeat cancel", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pub-cancel-idem-"));
  const dbPath = path.join(dir, "pub.db");
  const pubStore = new WorkPublicationStore(dbPath);
  const readFencing = (id: string): number => {
    const db = new DatabaseSync(dbPath);
    try {
      const row = db
        .prepare("SELECT operation_fencing FROM work_publications WHERE publication_id=?")
        .get(id) as { operation_fencing: number };
      return Number(row.operation_fencing);
    } finally {
      db.close();
    }
  };
  try {
    const pub = pubStore.createOrReusePublication(
      {
        workItemId: "work-1",
        workAttemptId: "attempt-1",
        workspaceId: "workspace-1",
        sourceSubjectRevision: "workspace:" + "a".repeat(64),
        baseCommit: "b".repeat(40),
        repositoryId: "repo-1",
        repositoryIdentityRevision: 4,
        publicationPolicyRevision: 7,
        branchName: "skillhub/work/work1-a1",
        pushRemoteName: "origin" as const,
        pushRefspec: "c".repeat(40) + ":refs/heads/skillhub/work/work1-a1",
        ownerWorkerId: "worker-1",
        commitTimestamp: 1_800_000_000_000,
        commitAuthorName: "Team Skill Hub",
        commitAuthorEmail: "team-skill-hub@local.invalid",
        commitMessage: "Fix OTA\n\nWork-Item: work-1\n",
      },
      1000,
    );
    pubStore.transitionPublication(pub.publicationId, "prepared", {
      commitSha: "c".repeat(40),
      treeSha: "d".repeat(40),
      artifactRef: "artifact-1",
    });
    pubStore.transitionPublication(pub.publicationId, "approved", {});
    pubStore.transitionPublication(pub.publicationId, "pushing", {});
    pubStore.transitionPublication(pub.publicationId, "blocked", {
      lastErrorCode: "PUBLICATION_PUSH_OUTCOME_UNKNOWN",
      lastErrorContext: "timeout",
    });

    // First cancel transitions PUBLICATION_PUSH_OUTCOME_UNKNOWN -> WORK_CANCELLED_OUTCOME_UNKNOWN
    const c1 = pubStore.cancelForWork("work-1", 2000);
    assert.deepEqual(c1.outcomeUnknownPublicationIds, [pub.publicationId]);
    assert.deepEqual(c1.cancelledPublicationIds, []);
    const afterFirst = pubStore.getPublication(pub.publicationId);
    assert.equal(afterFirst.state, "blocked");
    assert.equal(afterFirst.lastErrorCode, "WORK_CANCELLED_OUTCOME_UNKNOWN");
    const fencingAfterFirst = readFencing(pub.publicationId);

    // Repeat cancel is idempotent and does NOT bump fencing
    const c2 = pubStore.cancelForWork("work-1", 3000);
    assert.deepEqual(c2.outcomeUnknownPublicationIds, [pub.publicationId]);
    const afterSecond = pubStore.getPublication(pub.publicationId);
    assert.equal(afterSecond.lastErrorCode, "WORK_CANCELLED_OUTCOME_UNKNOWN");
    assert.equal(readFencing(pub.publicationId), fencingAfterFirst);
  } finally {
    pubStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
