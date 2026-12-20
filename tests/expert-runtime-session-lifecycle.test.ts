import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { mapExecutionActivity } from "../src/expert-platform/execution-activity.js";
import { sessionBackendCapabilities, evaluateSessionPressure } from "../src/expert-platform/session-lifecycle.js";

test("session generation persists and is linked to runs across normal continuation", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "session-generation-"));
  const db = path.join(dir, "runtime.sqlite");
  let store = new ExpertTaskStore(db);
  try {
    const task = store.submit({
      principalId: "alice",
      scope: "tenant",
      idempotencyKey: "generation",
      problem: "inspect",
    });
    const first = store.claim("worker-a", 100, 1000)!;
    store.complete(first, "result", 200, undefined, undefined, undefined, "session-a");
    store.scheduleContinuation(task.taskId, first.runId, "continue", 300);
    const second = store.claim("worker-a", 400, 1000)!;
    assert.equal(second.runtimeSessionId, "session-a");
    store.complete(second, "second result", 500, undefined, undefined, undefined, "session-a");
    store.close();
    store = new ExpertTaskStore(db);
    const generations = store.listRuntimeSessionGenerations(task.taskId, "alice", "tenant");
    assert.equal(generations.length, 1);
    const firstGeneration = generations[0]!;
    assert.equal(firstGeneration.sessionId, "session-a");
    assert.equal(firstGeneration.generation, 1);
    assert.deepEqual(firstGeneration.runIds, [first.runId, second.runId]);
    assert.throws(() => store.listRuntimeSessionGenerations(task.taskId, "mallory", "tenant"), /TASK_NOT_FOUND/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rotation is atomic, bounded, and only occurs with measured pressure at authorized continuation", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "session-rotation-"));
  const store = new ExpertTaskStore(path.join(dir, "runtime.sqlite"), { rotationThreshold: 0.9, maxRotations: 1 });
  try {
    const task = store.submit({
      principalId: "alice",
      scope: "tenant",
      idempotencyKey: "rotation",
      problem: "inspect",
      workItemId: "work",
      workAttemptId: "attempt",
      workflowId: "workflow",
      workflowVersion: 1,
    });
    const first = store.claim("worker-a", 100, 1000)!;
    store.recordSessionContextObservation(first, { usedTokens: 950, contextWindowTokens: 1000 }, 150);
    store.complete(first, "result", 200, undefined, undefined, undefined, "session-a");
    store.scheduleContinuation(
      task.taskId,
      first.runId,
      "verification_failed",
      300,
      "worker-a",
      "Durable current requirements, evidence and handoff",
    );
    assert.throws(
      () => store.scheduleContinuation(task.taskId, first.runId, "duplicate", 301),
      /TASK_CONTINUATION_NOT_ALLOWED/,
    );
    const second = store.claim("worker-a", 400, 1000)!;
    assert.equal(second.runtimeSessionId, null);
    assert.match(second.problem, /Durable current requirements/);
    assert.equal(second.fencing, first.fencing + 1);
    assert.throws(
      () => store.complete(first, "stale", 450, undefined, undefined, undefined, "session-a"),
      /STALE_ATTEMPT/,
    );
    assert.throws(
      () => store.complete(second, "stale session", 450, undefined, undefined, undefined, "session-a"),
      /RUNTIME_SESSION_MISMATCH/,
    );
    store.recordSessionContextObservation(second, { usedTokens: 990, contextWindowTokens: 1000 }, 450);
    store.complete(second, "result", 500, undefined, undefined, undefined, "session-b");
    store.scheduleContinuation(task.taskId, second.runId, "continue", 600, "worker-a", "Durable current facts");
    const third = store.claim("worker-a", 700, 1000)!;
    assert.equal(third.runtimeSessionId, "session-b");
    const generations = store.listRuntimeSessionGenerations(task.taskId, "alice", "tenant");
    assert.deepEqual(
      generations.map((g) => [g.generation, g.sessionId, g.status]),
      [
        [1, "session-a", "retired"],
        [2, "session-b", "active"],
      ],
    );
    assert.deepEqual(generations[1]!.runIds, [second.runId, third.runId]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("usage totals do not imply occupancy; backend auto-compaction differs from Hub control", () => {
  assert.equal(evaluateSessionPressure(null, { rotationThreshold: 0.9, maxRotations: 1 }), "unknown");
  assert.equal(sessionBackendCapabilities("codex").backendManagedAutoCompaction, true);
  assert.equal(sessionBackendCapabilities("codex").hubCompactionControl, false);
  assert.equal(sessionBackendCapabilities("claude").contextOccupancy, false);
  const activity = mapExecutionActivity("codex", {
    type: "turn.completed",
    usage: { input_tokens: 123, cached_input_tokens: 20, output_tokens: 12 },
  });
  assert.equal(activity[0]?.kind, "model.completed");
  const usage = activity.find((event) => event.kind === "model.usage");
  assert.deepEqual(JSON.parse(usage!.details!), { inputTokens: 123, outputTokens: 12, cachedInputTokens: 20 });
  assert.equal(
    mapExecutionActivity("codex", { type: "turn.completed", usage: { input_tokens: -1, output_tokens: 12 } }).length,
    1,
  );
});

test("legacy runtime_session_id and historical runs backfill into one durable generation idempotently", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "session-generation-backfill-"));
  const db = path.join(dir, "runtime.sqlite");
  let store = new ExpertTaskStore(db);
  try {
    const task = store.submit({
      principalId: "alice",
      scope: "tenant",
      idempotencyKey: "legacy-session-backfill",
      problem: "legacy task",
    });
    const first = store.claim("worker-a", 100, 1000)!;
    store.complete(first, "first", 200, undefined, undefined, undefined, "legacy-session");
    store.scheduleContinuation(task.taskId, first.runId, "continue", 300);
    const second = store.claim("worker-a", 400, 1000)!;
    store.complete(second, "second", 500, undefined, undefined, undefined, "legacy-session");
    store.close();

    const legacy = new DatabaseSync(db);
    legacy.exec(
      "DROP TABLE expert_runtime_session_generations; ALTER TABLE expert_runs DROP COLUMN session_generation;",
    );
    legacy.close();

    store = new ExpertTaskStore(db);
    const generations = store.listRuntimeSessionGenerations(task.taskId, "alice", "tenant");
    assert.equal(generations.length, 1);
    assert.equal(generations[0]?.generation, 1);
    assert.equal(generations[0]?.sessionId, "legacy-session");
    assert.deepEqual(generations[0]?.runIds, [first.runId, second.runId]);
    store.close();

    store = new ExpertTaskStore(db);
    const reopened = store.listRuntimeSessionGenerations(task.taskId, "alice", "tenant");
    assert.equal(reopened.length, 1);
    assert.equal(reopened[0]?.sessionId, "legacy-session");
    assert.deepEqual(reopened[0]?.runIds, [first.runId, second.runId]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
