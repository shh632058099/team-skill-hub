import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyWorkNodeProgress,
  projectTaskProgress,
  type WorkNodeProgressInput,
} from "../src/expert-platform/work-progress-diagnostics.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkDagRuntime } from "../src/expert-platform/work-dag-runtime-service.js";
import { WorkDagPlannerCoordinator, WorkDagScheduler } from "../src/expert-platform/work-dag-engine.js";
import { WorkDagSeedPlanner } from "../src/expert-platform/work-dag-planners.js";

const policy = { progressWindowMs: 100 };
const base: WorkNodeProgressInput = {
  nodeId: "node",
  nodeExecutionId: "exec",
  kind: "agent",
  state: "running",
  workStatus: "running",
  createdAt: 0,
  startedAt: 10,
  claimLeaseUntil: 500,
  deferred: true,
  waitState: null,
  durableProgressAt: null,
  taskId: "task",
  task: {
    status: "running",
    runId: "run",
    leaseUntil: 500,
    cancellationRequested: false,
    lastProgressAt: 20,
    operation: "none",
  },
};
function classify(overrides: Partial<WorkNodeProgressInput> = {}, now = 150) {
  return classifyWorkNodeProgress({ ...base, ...overrides }, policy, now);
}

test("lease renewal does not refresh meaningful progress; threshold diagnoses, never retries", () => {
  assert.equal(classify({}, 119).classification, "active");
  const stalled = classify({ task: { ...base.task!, leaseUntil: 10_000 } }, 120);
  assert.equal(stalled.classification, "stalled");
  assert.equal(stalled.lastProgressAt, 20);
  assert.equal(stalled.quietDurationMs, 100);
  assert.equal(stalled.recommendedAction, "escalate");
  assert.equal(classify({ durableProgressAt: 100 }, 150).classification, "active");
});

test("intentional waits, quiet operations and missing telemetry never become stalls", () => {
  assert.equal(classify({ kind: "wait", waitState: "waiting", task: null }).classification, "waiting");
  assert.equal(classify({ kind: "wait", waitState: "signaled", task: null }).classification, "active");
  assert.equal(classify({ kind: "wait", waitState: "signaled", task: null }).recommendedAction, "reconcile");
  assert.equal(
    classify({ kind: "wait", waitState: "signaled", workStatus: "blocked", task: null }).classification,
    "waiting",
  );
  assert.equal(classify({ kind: "agent", workStatus: "waiting_review", task: null }).classification, "waiting");
  assert.equal(classify({ workStatus: "blocked" }).classification, "waiting");
  assert.equal(classify({ task: { ...base.task!, operation: "in_flight" } }).classification, "operation_in_flight");
  assert.equal(classify({ task: { ...base.task!, operation: "unknown" } }).classification, "unknown");
  assert.equal(classify({ task: null }).classification, "unknown");
  assert.equal(classify({ task: { ...base.task!, lastProgressAt: null } }).classification, "unknown");
});

test("lost lease and unknown side effects require reconciliation, not retries", () => {
  for (const input of [
    { state: "external_outcome_unknown" as const },
    { task: { ...base.task!, leaseUntil: 149 } },
    { waitState: "expired" as const },
    { task: { ...base.task!, status: "succeeded" as const } },
  ]) {
    assert.equal(classify(input).recommendedAction, "reconcile");
  }
  assert.equal(classify({ task: { ...base.task!, status: "queued" } }).classification, "queued");
  assert.equal(classify({ task: { ...base.task!, leaseUntil: null } }).classification, "unknown");
  assert.throws(() => classifyWorkNodeProgress(base, { progressWindowMs: 0 }, 150), /INVALID_WORK_PROGRESS_POLICY/);
});

test("coarse tool activity is conservatively unknown until later durable model progress", () => {
  const task = { status: "running" as const, runId: "r", leaseUntil: 1000, cancellationRequested: false };
  assert.deepEqual(
    projectTaskProgress(task, [
      { type: "model.started", timestampMs: 10 },
      { type: "tool.activity", timestampMs: 20 },
      { type: "heartbeat", timestampMs: 900 },
    ]),
    { ...task, lastProgressAt: 20, operation: "unknown" },
  );
  assert.equal(projectTaskProgress(task, [{ type: "repository.started", timestampMs: 10 }]).operation, "in_flight");
  assert.equal(
    projectTaskProgress(task, [
      { type: "repository.started", timestampMs: 10 },
      { type: "repository.completed", timestampMs: 20 },
      { type: "model.started", timestampMs: 30 },
      { type: "tool.activity", timestampMs: 40 },
      { type: "model.output", timestampMs: 40 },
    ]).operation,
    "unknown",
  );
  assert.equal(
    projectTaskProgress(task, [
      { type: "model.started", timestampMs: 10 },
      { type: "tool.activity", timestampMs: 20 },
      { type: "model.output", timestampMs: 21 },
    ]).operation,
    "none",
  );
});

test("current-run lease observations exclude expired predecessor runs and never contain model text", () => {
  const dir = mkdtempSync(join(tmpdir(), "task-progress-"));
  const tasks = new ExpertTaskStore(join(dir, "tasks.db"));
  try {
    const task = tasks.submit({ principalId: "a", scope: "s", idempotencyKey: "progress", problem: "inspect" });
    const claim = tasks.claim("worker", 100, 50)!;
    tasks.recordActivity(claim, "model.started", 1, "", 0, 101);
    tasks.recordActivity(claim, "model.output", 2, "", 0, 102, "private content");
    // renew returns whether cancellation was requested, not whether renewal succeeded.
    assert.equal(tasks.renew(claim, 120, 50), false);
    const observed = tasks.getProgressObservation(task.taskId, "a", "s");
    assert.equal(observed.leaseUntil, 170);
    assert.ok(!JSON.stringify(observed).includes("private content"));
    const summary = projectTaskProgress(observed, observed.events);
    assert.equal(summary.lastProgressAt, 102);
    assert.equal(summary.operation, "none");
    const successor = tasks.claim("other", 171, 100)!;
    assert.notEqual(successor.runId, claim.runId);
    const next = tasks.getProgressObservation(task.taskId, "a", "s");
    assert.equal(next.runId, successor.runId);
    assert.ok(next.events.every((event) => event.timestampMs >= 171));
    assert.throws(() => tasks.getProgressObservation(task.taskId, "not-owner", "s"));
  } finally {
    tasks.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime progress inspection is owner scoped and leaves current execution untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "work-progress-"));
  const store = new WorkOrchestrationStore(join(dir, "work.db"));
  const tasks = new ExpertTaskStore(join(dir, "tasks.db"));
  try {
    const work = store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "work-progress",
      sourceType: "mcp",
      title: "Inspect",
      description: "Inspect repository",
      workflowId: "investigation",
    });
    store.ensureRequirementSnapshot(work.workItemId, 1);
    const runtime = new WorkDagRuntime(
      store,
      new WorkDagPlannerCoordinator(store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(store, [
        {
          kind: "agent",
          execute: async (context) => {
            const task = tasks.submit({
              principalId: "a",
              scope: "s",
              idempotencyKey: "dag:" + context.execution.idempotencyKey,
              problem: "inspect",
              workItemId: work.workItemId,
              workAttemptId: attempt.workAttemptId,
              workflowId: work.workflowId,
              workflowVersion: work.workflowVersion,
            });
            const claim = tasks.claim("worker", 103, 1000)!;
            tasks.recordActivity(claim, "model.started", 1, "", 0, 104);
            return { kind: "deferred", externalRef: "expert-task:" + task.taskId };
          },
          reconcile: async () => null,
        },
      ]),
      tasks,
    );
    await runtime.reconcileWork(work.workItemId, "a", "s", 100);
    const plannedWork = store.getWorkInternal(work.workItemId);
    const attempt = store.createWorkAttempt(
      work.workItemId,
      "a",
      "s",
      plannedWork.stateRevision,
      {
        reason: "initial",
        expertId: "test",
        deploymentId: "dep",
        deploymentConfigVersion: 1,
      },
      102,
    );
    await runtime.reconcileWork(work.workItemId, "a", "s", 103);
    const before = store.getWorkInternal(work.workItemId);
    const executionsBefore = store.listDagExecutions(work.workItemId);
    const report = runtime.inspectProgress(work.workItemId, "a", "s", policy, 204);
    assert.equal(report.nodes.find((node) => node.kind === "agent")?.classification, "stalled");
    assert.deepEqual(store.getWorkInternal(work.workItemId), before);
    assert.deepEqual(store.listDagExecutions(work.workItemId), executionsBefore);
    assert.throws(() => runtime.inspectProgress(work.workItemId, "not-owner", "s"));
  } finally {
    tasks.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
