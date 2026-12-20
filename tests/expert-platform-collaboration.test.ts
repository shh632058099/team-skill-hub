import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";

test("DAG Agent claims receive scoped collaboration tokens with bounded usage", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-collaboration-token-"));
  try {
    const store = new ExpertTaskStore(path.join(dir, "runtime.sqlite"));
    const parent = store.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "dag:node-execution-1",
      sourceClient: "work_dag",
      workItemId: "work-1",
      workAttemptId: "attempt-1",
      workflowId: "workflow-1",
      workflowVersion: 1,
      problem: "implement",
      executionKind: "agent",
    });
    const child = store.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "collaboration:child-1",
      sourceClient: "work_dag_collaboration",
      problem: "second opinion",
      executionKind: "agent",
      executionWorkspaceAccess: "read-only",
      excludedWorkerId: "worker-a",
    });

    const parentClaim = store.claim("worker-a", 100, 10)!;
    assert.equal(parentClaim.taskId, parent.taskId);
    assert.match(parentClaim.collaborationToken ?? "", /^shc_[A-Za-z0-9_-]{43}$/);

    const resolved = store.getCollaborationContext(parentClaim.collaborationToken!, "team-a", 101);
    assert.equal(resolved.task.taskId, parent.taskId);
    assert.equal(resolved.principalId, "alice");
    assert.equal(resolved.scope, "team-a");
    assert.equal(resolved.workerId, "worker-a");
    assert.equal(resolved.runId, parentClaim.runId);
    assert.equal(resolved.fencing, parentClaim.fencing);
    assert.equal(resolved.callCount, 0);

    assert.throws(
      () => store.getCollaborationContext(parentClaim.collaborationToken!, "team-b", 101),
      /COLLABORATION_CONTEXT_INVALID/,
    );
    assert.throws(() => store.getCollaborationContext("shc_invalid", "team-a", 101), /COLLABORATION_CONTEXT_INVALID/);

    const reserved = store.reserveCollaborationContext(parentClaim.collaborationToken!, "team-a", 1, 101);
    assert.equal(reserved.callCount, 1);
    assert.throws(
      () => store.reserveCollaborationContext(parentClaim.collaborationToken!, "team-a", 1, 102),
      /COLLABORATION_BUDGET_EXCEEDED/,
    );

    assert.equal(store.claim("worker-a", 102, 10), null, "excluded source worker must not claim the child");
    const childClaim = store.claim("worker-b", 102, 10)!;
    assert.equal(childClaim.taskId, child.taskId);
    assert.equal(childClaim.collaborationToken, undefined, "side-executions cannot recursively collaborate");

    store.complete(parentClaim, "done", 103);
    assert.throws(
      () => store.getCollaborationContext(parentClaim.collaborationToken!, "team-a", 104),
      /COLLABORATION_CONTEXT_INVALID/,
    );
    store.complete(childClaim, "advice", 105);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collaboration links are bound to the running parent and isolated read-only child", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-collaboration-link-"));
  try {
    const store = new ExpertTaskStore(path.join(dir, "runtime.sqlite"));
    const parent = store.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "dag:node-execution-2",
      sourceClient: "work_dag",
      workItemId: "work-2",
      workAttemptId: "attempt-2",
      workflowId: "workflow-2",
      workflowVersion: 1,
      problem: "review",
    });
    const child = store.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "collaboration:child-2",
      sourceClient: "work_dag_collaboration",
      problem: "consult",
      executionKind: "agent",
      executionWorkspaceAccess: "read-only",
      excludedWorkerId: "worker-a",
    });
    const claim = store.claim("worker-a", 200, 100)!;
    store.recordCollaborationLink({
      parentTaskId: parent.taskId,
      parentRunId: claim.runId,
      parentNodeExecutionId: "node-execution-2",
      workItemId: "work-2",
      workAttemptId: "attempt-2",
      childTaskId: child.taskId,
      mode: "consultation",
      expertId: "architecture",
      requestDigest: "a".repeat(64),
      now: 201,
    });
    assert.deepEqual(store.getCollaborationLinkForChild(child.taskId), {
      parentTaskId: parent.taskId,
      parentRunId: claim.runId,
      parentNodeExecutionId: "node-execution-2",
      workItemId: "work-2",
      workAttemptId: "attempt-2",
      childTaskId: child.taskId,
      mode: "consultation",
      expertId: "architecture",
    });
    assert.equal(store.listCollaborationsForWorkItem("work-2")[0]?.childTaskId, child.taskId);
    assert.throws(
      () =>
        store.recordCollaborationLink({
          parentTaskId: parent.taskId,
          parentRunId: claim.runId,
          parentNodeExecutionId: "node-execution-2",
          workItemId: "work-2",
          workAttemptId: "attempt-2",
          childTaskId: child.taskId,
          mode: "recall",
          expertId: "architecture",
          requestDigest: "a".repeat(64),
          now: 202,
        }),
      /COLLABORATION_IDEMPOTENCY_CONFLICT/,
    );
    store.complete(claim, "parent done", 203);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fast child completion is attached to the parent even if it finishes before link persistence", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-collaboration-fast-child-"));
  try {
    const store = new ExpertTaskStore(path.join(dir, "runtime.sqlite"));
    const parent = store.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "dag:fast-node-execution",
      sourceClient: "work_dag",
      workItemId: "work-fast",
      workAttemptId: "attempt-fast",
      workflowId: "workflow-fast",
      workflowVersion: 1,
      problem: "parent",
    });
    const child = store.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "collaboration:fast-child",
      sourceClient: "work_dag_collaboration",
      problem: "advice",
      executionKind: "agent",
      executionWorkspaceAccess: "read-only",
      excludedWorkerId: "worker-parent",
    });
    const parentClaim = store.claim("worker-parent", 300, 100)!;
    const childClaim = store.claim("worker-other", 301, 100)!;
    assert.equal(childClaim.taskId, child.taskId);
    store.complete(childClaim, "Fast independent finding.", 302);

    store.recordCollaborationLink({
      parentTaskId: parent.taskId,
      parentRunId: parentClaim.runId,
      parentNodeExecutionId: "node-execution-fast",
      workItemId: "work-fast",
      workAttemptId: "attempt-fast",
      childTaskId: child.taskId,
      mode: "recall",
      expertId: "review-expert",
      requestDigest: "d".repeat(64),
      now: 303,
    });
    const events = store.ownerEvents(parent.taskId, "alice", "team-a", 0, 20).events;
    const completion = events.find((event) => event.type === "collaboration.completed");
    assert.ok(completion);
    const details = JSON.parse(completion.details ?? "{}") as { status?: string; summary?: string };
    assert.equal(details.status, "succeeded");
    assert.match(details.summary ?? "", /Fast independent finding/);
    store.complete(parentClaim, "parent done", 304);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
