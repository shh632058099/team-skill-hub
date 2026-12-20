import assert from "node:assert/strict";
import { test } from "node:test";
import { projectWorkActivityPage } from "../src/expert-platform/work-activity-projection.js";

const work = (eventId: number, createdAt: number, details: Record<string, unknown> = {}) => ({
  workItemId: "work",
  workAttemptId: "attempt",
  eventId,
  eventType: "dag.node_result",
  createdAt,
  details,
});
const expert = (eventId: number, timestampMs: number, details = "secret-token") => ({
  eventId,
  timestampMs,
  taskId: "task",
  runId: "old-run",
  type: "tool.activity",
  details,
  tool: "Write secret-token",
  count: 1,
});

test("merges event IDs independently, dedupes within source, and advances only delivered cursor components", () => {
  const workEvents = [work(1, 10), work(1, 10), work(3, 30)];
  const expertEvents = [expert(1, 10), expert(2, 20)];
  const first = projectWorkActivityPage("work", { workEventId: 0, expertEventId: 0 }, workEvents, expertEvents, 2);
  assert.deepEqual(
    first.events.map((e) => [e.sourceKind, e.sourceEventId]),
    [
      ["work", 1],
      ["expert", 1],
    ],
  );
  assert.deepEqual(first.nextCursor, { workEventId: 1, expertEventId: 1 });
  assert.equal(first.hasMore, true);
  const second = projectWorkActivityPage("work", first.nextCursor, workEvents, expertEvents, 2);
  assert.deepEqual(
    second.events.map((e) => [e.sourceKind, e.sourceEventId]),
    [
      ["expert", 2],
      ["work", 3],
    ],
  );
  assert.deepEqual(second.nextCursor, { workEventId: 3, expertEventId: 2 });
  assert.equal(second.hasMore, false);
});

test("late or backdated events remain visible and cannot regress either source cursor", () => {
  const page = projectWorkActivityPage(
    "work",
    { workEventId: 4, expertEventId: 5 },
    [work(3, 99), work(5, 10), work(6, 2)],
    [expert(6, 1)],
    3,
  );
  assert.deepEqual(
    page.events.map((e) => [e.sourceKind, e.sourceEventId]),
    [
      ["expert", 6],
      ["work", 5],
      ["work", 6],
    ],
  );
  assert.deepEqual(page.nextCursor, { workEventId: 6, expertEventId: 6 });
});

test("safe projection correlates by exact execution reference without leaking model or tool details", () => {
  const events = [expert(1, 1), { ...expert(2, 2), type: "model.output", details: "chain of thought secret-token" }];
  const page = projectWorkActivityPage(
    "work",
    { workEventId: 0, expertEventId: 0 },
    [work(1, 3, { nodeExecutionId: "node-exec", secret: "secret-token", status: "succeeded" })],
    events,
    5,
    {
      tasks: [
        {
          taskId: "task",
          workItemId: "work",
          workAttemptId: "attempt",
          executionRef: "ref",
          executionReservationRef: null,
          runId: "new-run",
          runtimeSessionId: "new-session",
        },
      ],
      executions: [
        {
          nodeExecutionId: "node-exec",
          workItemId: "work",
          idempotencyKey: "ref",
          createdDagRevision: 2,
          startEnvironment: { workerId: "worker" },
        },
      ],
      reviewTaskIds: new Set(["task"]),
    },
  );
  assert.deepEqual(
    page.events.map((e) => [e.nodeExecutionId, e.dagRevision]),
    [
      ["node-exec", 2],
      ["node-exec", 2],
      ["node-exec", 2],
    ],
  );
  assert.equal(page.events[0]?.actorKind, "agent");
  assert.equal(
    page.events[2]?.actorKind,
    "unknown",
    "WorkItem events without durable actor metadata must not be labeled as system actions",
  );
  assert.equal(page.events[0]?.role, "review");
  assert.equal(page.events[0]?.workerId, "worker");
  assert.equal(page.events[0]?.runtimeSessionId, null);
  assert.equal(page.events[0]?.tool, "other");
  assert.equal(JSON.stringify(page).includes("secret-token"), false);
  assert.equal(JSON.stringify(page).includes("chain of thought"), false);
  assert.equal(JSON.stringify(page).includes("new-session"), false);
});

test("typed wait lifecycle events are visible without exposing raw details", () => {
  const page = projectWorkActivityPage(
    "work",
    { workEventId: 0, expertEventId: 0 },
    [
      {
        workItemId: "work",
        workAttemptId: "attempt",
        eventId: 1,
        eventType: "wait.escalated",
        createdAt: 100,
        details: {
          nodeExecutionId: "node-exec-1",
          reasonCode: "WAIT_EXPIRED",
          action: "review_or_replan",
          secret: "do-not-expose",
        },
      },
      {
        workItemId: "work",
        workAttemptId: "attempt",
        eventId: 2,
        eventType: "wait.condition_satisfied",
        createdAt: 101,
        details: {
          nodeExecutionId: "node-exec-2",
          conditionKind: "node_succeeded",
          actorKind: "human",
          secret: "do-not-expose",
        },
      },
    ],
    [],
    10,
    {
      executions: [
        {
          nodeExecutionId: "node-exec-1",
          workItemId: "work",
          idempotencyKey: "wait-1",
          createdDagRevision: 2,
          startEnvironment: null,
        },
        {
          nodeExecutionId: "node-exec-2",
          workItemId: "work",
          idempotencyKey: "wait-2",
          createdDagRevision: 2,
          startEnvironment: null,
        },
      ],
    },
  );
  assert.deepEqual(
    page.events.map((event) => event.summary),
    ["Wait expired; review required", "Wait condition satisfied"],
  );
  assert.equal(page.events[0]?.nodeExecutionId, "node-exec-1");
  assert.equal(page.events[1]?.nodeExecutionId, "node-exec-2");
  assert.equal(page.events[0]?.actorKind, "unknown");
  assert.equal(page.events[1]?.actorKind, "human");
  assert.equal(JSON.stringify(page.events).includes("do-not-expose"), false);
});

test("work activity projects durable actor and intervention metadata without inferring from details", () => {
  const page = projectWorkActivityPage(
    "work",
    { workEventId: 0, expertEventId: 0 },
    [
      {
        ...work(1, 10),
        actorKind: "human" as const,
        actorId: "alice",
        actorSource: "mcp",
        interventionKind: "review_decision" as const,
      },
    ],
    [],
    10,
  );
  assert.equal(page.events[0]?.actorKind, "human");
  assert.equal(page.events[0]?.actorId, "alice");
  assert.equal(page.events[0]?.actorSource, "mcp");
  assert.equal(page.events[0]?.interventionKind, "review_decision");
});
