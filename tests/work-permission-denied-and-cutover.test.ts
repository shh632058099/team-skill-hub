import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkPublicationStore } from "../src/expert-platform/work-publication-store.js";
import { WorkChangeRequestStore } from "../src/expert-platform/work-change-request-store.js";
import { WorkDagScheduler } from "../src/expert-platform/work-dag-engine.js";
import { createExpertTaskDagAdapters } from "../src/expert-platform/work-dag-expert-adapters.js";
import { classifyPermissionDeniedFailure } from "../src/expert-platform/docker-agent-executor.js";
import { runWorkflowFreeCutoverCleanup } from "../src/expert-platform/work-cutover-cleanup.js";

test("classifyPermissionDeniedFailure distinguishes read-only write violations from generic failures", () => {
  assert.equal(
    classifyPermissionDeniedFailure("EROFS: read-only file system, open '/workspace/foo.c'")?.code,
    "WORKSPACE_WRITE_PERMISSION_DENIED",
  );
  assert.equal(
    classifyPermissionDeniedFailure("AGENT_BLOCKED:PERMISSION_DENIED\ncannot write to /workspace")?.code,
    "PERMISSION_DENIED",
  );
  assert.equal(
    classifyPermissionDeniedFailure("WORKSPACE_MUTATION_NOT_AUTHORIZED")?.code,
    "WORKSPACE_MUTATION_NOT_AUTHORIZED",
  );
  assert.equal(classifyPermissionDeniedFailure("NETWORK_TIMEOUT"), null);
});

test("read-only DAG node write violation is recorded as distinct permission_denied outcome rather than generic failure", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "perm-denied-dag-"));
  const db = path.join(dir, "runtime.sqlite");
  const experts = new ExpertStore(db);
  const tasks = new ExpertTaskStore(db);
  const work = new WorkOrchestrationStore(db);
  try {
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDeployment({
      id: "ota-ro",
      expertId: "ota",
      repositoryIds: ["ota-repo"],
      repositories: [{ id: "ota-repo", url: "http://gitlab.example.test/firmware/ota.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
    });
    const dispatch = new ExpertDispatchService(experts, tasks);
    const created = work.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "perm-denied-1",
      sourceType: "mcp",
      title: "Read-only analysis",
      description: "Inspect repository without writing",
      expertId: "ota",
      deploymentId: "ota-ro",
      repositoryId: "ota-repo",
      workspaceMutationAuthorization: "forbidden",
    });
    work.ensureRequirementSnapshot(created.workItemId);
    const input = work.getDagPlannerInput(created.workItemId);
    const proposal = work.submitDagProposal({
      workItemId: created.workItemId,
      principalId: "alice",
      scope: "team-a",
      expectedDagRevision: 0,
      expectedWorkRevision: input.frozen.workRevision,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "test",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "initial",
      graph: {
        nodes: [
          {
            id: "analyze",
            kind: "agent",
            capability: "inspect",
            resource: "workspace",
            subject: null,
            mutates: false,
            requirements: [],
          },
        ],
        edges: [],
      },
    });
    assert.equal(proposal.status, "accepted");

    const scheduler = new WorkDagScheduler(work, createExpertTaskDagAdapters(work, tasks, dispatch));
    assert.equal(await scheduler.runOne(created.workItemId, "alice", "team-a", "sched"), true);

    const exec = work.listDagExecutions(created.workItemId)[0]!;
    assert.equal(exec.state, "running");
    const claimed = tasks.claim("worker-1", Date.now(), 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    });
    assert.ok(claimed);
    const taskRecord = tasks.get(claimed.taskId, "alice", "team-a");
    assert.equal("expert-task-key:" + taskRecord.idempotencyKey, exec.externalRef);
    assert.equal(claimed.executionWorkspaceAccess, "read-only");

    // Simulate runtime rejecting an attempted forbidden write inside read-only container
    tasks.fail(claimed, "EROFS: read-only file system, open '/workspace/main.c'");

    assert.equal(await scheduler.reconcileOne(created.workItemId, "alice", "team-a", "sched"), true);
    const updated = work.listDagExecutions(created.workItemId)[0]!;
    assert.equal(updated.state, "failed");
    assert.equal(updated.result?.outcomeCategory, "permission_denied");
    assert.equal(updated.result?.outcomeCode, "WORKSPACE_WRITE_PERMISSION_DENIED");
  } finally {
    work.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Workflow-free cutover cleanup pauses dispatch, cancels active WorkItems, deletes exclusively WorkItem-owned rows, preserves shared records, and is idempotent", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cutover-cleanup-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const experts = new ExpertStore(dbPath);
  const tasks = new ExpertTaskStore(dbPath);
  const work = new WorkOrchestrationStore(dbPath);
  const publications = new WorkPublicationStore(dbPath);
  const changeRequests = new WorkChangeRequestStore(dbPath);
  try {
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDeployment({
      id: "ota-default",
      expertId: "ota",
      repositoryIds: ["ota-repo"],
      repositories: [{ id: "ota-repo", url: "http://gitlab.example.test/firmware/ota.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
    });

    // Shared unrelated ExpertTask (must be preserved)
    const unrelatedTask = tasks.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "standalone-expert-task-1",
      problem: "Standalone expert question",
      expertId: "ota",
      deploymentId: "ota-default",
    });

    // Ambiguous task without work_item_id but work-like key (must NOT be deleted, must be reported)
    const ambiguousTask = tasks.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "work:orphan-1",
      problem: "Orphan task without work_item_id",
      expertId: "ota",
      deploymentId: "ota-default",
    });

    // Disposable test WorkItem + attempt + linked task + collaboration child task
    const testWork = work.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "legacy-test-work-1",
      sourceType: "mcp",
      title: "Disposable test task",
      description: "Test task before cutover",
      expertId: "ota",
      deploymentId: "ota-default",
    });
    const attempt = work.createWorkAttempt(testWork.workItemId, "alice", "team-a", testWork.stateRevision, {
      reason: "initial",
      expertId: "ota",
      deploymentId: "ota-default",
      deploymentConfigVersion: 1,
    });
    const ownedTask = tasks.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: `work:${testWork.workItemId}:attempt:1`,
      sourceClient: "work_orchestrator",
      problem: "Work attempt execution",
      expertId: "ota",
      deploymentId: "ota-default",
      workItemId: testWork.workItemId,
      workAttemptId: attempt.workAttemptId,
    });
    work.linkAttemptTask(attempt.workAttemptId, ownedTask.taskId);
    const collabTask = tasks.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "collaboration:test-digest-1",
      sourceClient: "work_dag_collaboration",
      problem: "Read-only advisory",
      expertId: "ota",
      deploymentId: "ota-default",
      executionWorkspaceAccess: "read-only",
    });

    let dispatchPaused = false;
    const report = await runWorkflowFreeCutoverCleanup({
      dbPath,
      workStore: work,
      taskStore: tasks,
      pauseDispatch: () => {
        dispatchPaused = true;
      },
    });

    assert.equal(dispatchPaused, true);
    assert.equal(report.verifiedClean, true);
    assert.deepEqual(report.cancelledWorkItemIds, [testWork.workItemId]);
    assert.ok(report.cancelledTaskIds.includes(ownedTask.taskId));
    assert.ok(report.cancelledTaskIds.includes(collabTask.taskId));
    assert.equal(report.deletedWorkItemCount, 1);
    assert.equal(report.deletedTaskCount, 2);
    assert.deepEqual(report.ambiguousRecords, [
      { table: "expert_tasks", id: ambiguousTask.taskId, reason: "WORK_LIKE_KEY_WITHOUT_WORK_ITEM_ID" },
    ]);

    // Verify shared records and unrelated tasks survived intact
    assert.equal(experts.getDefinition("ota").displayName, "OTA");
    assert.equal(experts.getDeployment("ota-default").expertId, "ota");
    assert.equal(tasks.get(unrelatedTask.taskId, "alice", "team-a").taskId, unrelatedTask.taskId);
    assert.equal(tasks.get(ambiguousTask.taskId, "alice", "team-a").taskId, ambiguousTask.taskId);
    assert.throws(() => tasks.get(ownedTask.taskId, "alice", "team-a"), /TASK_NOT_FOUND/);
    assert.throws(() => tasks.get(collabTask.taskId, "alice", "team-a"), /TASK_NOT_FOUND/);

    // Verify WorkItem tables are empty and no workflow tables exist
    const raw = new DatabaseSync(dbPath);
    try {
      const workCount = (raw.prepare("SELECT COUNT(*) AS n FROM work_items").get() as { n: number }).n;
      assert.equal(workCount, 0);
    } finally {
      raw.close();
    }

    // Idempotent second run
    const second = await runWorkflowFreeCutoverCleanup({
      dbPath,
      workStore: work,
      taskStore: tasks,
      pauseDispatch: () => {},
    });
    assert.equal(second.verifiedClean, true);
    assert.equal(second.deletedWorkItemCount, 0);
    assert.equal(second.deletedTaskCount, 0);
  } finally {
    changeRequests.close();
    publications.close();
    work.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
