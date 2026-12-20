import assert from "node:assert/strict";
import { test } from "node:test";
import { projectWorkRuntimeAnalytics } from "../src/expert-platform/work-runtime-analytics.js";

test("analytics use measured duration, retries and authoritative evidence validity, not guessed usage", () => {
  const result = projectWorkRuntimeAnalytics(
    {
      work: { createdAt: 100, completedAt: 900, status: "completed" },
      executions: [
        {
          nodeExecutionId: "exec-a1",
          nodeId: "a",
          generation: 1,
          state: "failed",
          createdAt: 110,
          startedAt: 150,
          finishedAt: 250,
        },
        {
          nodeExecutionId: "exec-a2",
          nodeId: "a",
          generation: 2,
          state: "succeeded",
          createdAt: 260,
          startedAt: 300,
          finishedAt: 500,
        },
        {
          nodeExecutionId: "exec-b1",
          nodeId: "b",
          generation: 1,
          state: "succeeded",
          createdAt: 500,
          startedAt: 550,
          finishedAt: 800,
        },
        {
          nodeExecutionId: "exec-c1",
          nodeId: "c",
          generation: 1,
          state: "pending",
          createdAt: 800,
          startedAt: null,
          finishedAt: null,
        },
      ],
      proposals: [
        { status: "accepted", parentRevision: 0 },
        { status: "accepted", parentRevision: 1 },
        { status: "stale", parentRevision: 1 },
      ],
      context: {
        subject: "s",
        facts: {},
        factRecords: [{ key: "review.accepted", value: true, subject: "s", stale: false }],
        evidence: [
          { type: "unit_test", subject: "s", passed: true, stale: false },
          { type: "build", subject: "old", passed: true, stale: true },
          { type: "ctest", subject: "s", passed: false, stale: false },
        ],
        artifacts: [{ type: "report", subject: "s", stale: false }],
        blockers: [],
        cancelled: false,
      },
      reviewDecisions: [{ decision: "rework" }, { decision: "accepted" }],
      approvalDecisions: [{ decision: "approved" }],
    },
    1000,
  );
  assert.equal(result.durationMs, 800);
  assert.equal(result.timeToFirstExecutionMs, 50);
  assert.equal(result.totalQueueMs, 130);
  assert.equal(result.totalExecutionMs, 550);
  assert.equal(result.retries, 1);
  assert.equal(result.replans.accepted, 1);
  assert.equal(result.replans.stale, 1);
  assert.deepEqual(result.evidence, { currentPassed: 1, currentFailed: 1, stale: 1, unknown: 0 });
  assert.equal(result.reviewReworkCount, 1);
  assert.equal(result.explicitDecisionCount, 3);
  assert.equal(result.cost, null);
  assert.equal(result.semantics, "observed_only");
  assert.equal(result.tokens, null);
  assert.equal(
    result.limitations.actorAttribution,
    "explicit_at_write_paths; legacy_or_uninstrumented_interventions_remain_unknown",
  );
  assert.equal(result.impact.artifacts.current, 1);
});
test("unobserved or invalid timestamps do not invent duration or progress", () => {
  const result = projectWorkRuntimeAnalytics(
    {
      work: { createdAt: 100, completedAt: null, status: "running" },
      executions: [
        {
          nodeExecutionId: "exec-a1",
          nodeId: "a",
          generation: 1,
          state: "running",
          createdAt: 125,
          startedAt: 90,
          finishedAt: null,
        },
      ],
      proposals: [],
      context: { subject: null, facts: {}, evidence: [], artifacts: [], blockers: [], cancelled: false },
      reviewDecisions: [],
      approvalDecisions: [],
    },
    200,
  );
  assert.equal(result.timeToFirstExecutionMs, null);
  assert.equal(result.totalQueueMs, 0);
  assert.equal(result.totalExecutionMs, 0);
  assert.equal(result.durationMs, 100);
  assert.equal(result.impact.facts.unknown, 0);
});

test("evidence impact details preserve source identity, distinguish unknown freshness, and never expose values or artifact refs", () => {
  const facts = Array.from({ length: 105 }, (_, index) => ({
    key: `fact-${String(index).padStart(3, "0")}`,
    factId: `fact-id-${index}`,
    value: `private-value-${index}`,
    subject: "subject",
    sourceExecutionId: index === 0 ? "exec-1" : undefined,
    stale: index === 0 ? false : index === 1 ? true : undefined,
  }));
  const result = projectWorkRuntimeAnalytics(
    {
      work: { createdAt: 1, completedAt: 10, status: "completed" },
      executions: [
        {
          nodeExecutionId: "exec-1",
          nodeId: "verify",
          generation: 1,
          state: "succeeded",
          createdAt: 2,
          startedAt: 3,
          finishedAt: 4,
        },
      ],
      proposals: [],
      context: {
        subject: "subject",
        facts: {},
        factRecords: facts,
        evidence: [
          {
            evidenceId: "evidence-1",
            type: "unit_test",
            subject: "subject",
            passed: true,
            stale: false,
            sourceExecutionId: "exec-1",
          },
        ],
        artifacts: [
          {
            artifactId: "artifact-1",
            type: "report",
            subject: "subject",
            stale: undefined,
            sourceExecutionId: "exec-1",
          },
        ],
        blockers: [],
        cancelled: false,
      },
      reviewDecisions: [],
      approvalDecisions: [],
    },
    20,
  );
  assert.equal(result.impact.facts.total, 105);
  assert.equal(result.impact.facts.details.length, 100);
  assert.equal(result.impact.facts.truncated, 5);
  assert.equal(result.impact.facts.details[0]?.sourceNodeId, "verify");
  assert.equal(result.impact.facts.details[0]?.status, "current");
  assert.equal(result.impact.facts.details.find((item) => item.key === "fact-001")?.status, "stale");
  assert.equal(result.impact.facts.details.find((item) => item.key === "fact-002")?.status, "unknown");
  assert.equal(result.impact.evidence.details[0]?.recordId, "evidence-1");
  assert.equal(result.impact.evidence.details[0]?.sourceNodeId, "verify");
  assert.equal(result.impact.artifacts.details[0]?.recordId, "artifact-1");
  assert.equal(result.impact.artifacts.details[0]?.status, "unknown");
  assert.equal(JSON.stringify(result).includes("private-value"), false);
  assert.equal(JSON.stringify(result).includes("artifact-1"), true);
  assert.equal(JSON.stringify(result).includes("artifact-ref"), false);
});

test("intervention analytics distinguish human-assisted, autonomous, unknown and incomplete work", () => {
  const result = projectWorkRuntimeAnalytics({
    work: { createdAt: 1, completedAt: 10, status: "completed" },
    executions: [],
    proposals: [],
    context: { subject: null, facts: {}, evidence: [], artifacts: [], blockers: [], cancelled: false },
    reviewDecisions: [],
    approvalDecisions: [],
    events: [
      {
        eventId: 1,
        workItemId: "work",
        workAttemptId: null,
        eventType: "review.decided",
        details: null,
        actorKind: "human",
        actorId: "alice",
        actorSource: "mcp",
        interventionKind: "review_decision",
        interventionRef: "review-1",
        createdAt: 5,
      },
      {
        eventId: 2,
        workItemId: "work",
        workAttemptId: null,
        eventType: "dag.replan_requested",
        details: { private: "do-not-expose" },
        actorKind: "agent",
        actorId: "agent:planner",
        actorSource: "planner",
        interventionKind: "manual_replan",
        interventionRef: "replan-1",
        createdAt: 6,
      },
      {
        eventId: 3,
        workItemId: "work",
        workAttemptId: null,
        eventType: "review.decided",
        details: null,
        actorKind: "unknown",
        actorId: null,
        actorSource: "legacy_backfill",
        interventionKind: "review_decision",
        interventionRef: null,
        createdAt: 7,
      },
    ],
  });
  assert.deepEqual(result.autonomousCompletion, {
    status: "human_assisted",
    completed: true,
    eligible: true,
    humanInterventionCount: 1,
    unknownInterventionCount: 1,
  });
  assert.equal(result.interventions.total, 3);
  assert.deepEqual(result.interventions.byActorKind, { human: 1, agent: 1, system: 0, external: 0, unknown: 1 });
  assert.equal(result.interventions.byKind.review_decision, 2);
  assert.equal(result.interventions.details[0]?.actorId, "alice");
  assert.equal(JSON.stringify(result.interventions).includes("do-not-expose"), false);

  const unknown = projectWorkRuntimeAnalytics({
    work: { createdAt: 1, completedAt: 10, status: "completed" },
    executions: [],
    proposals: [],
    context: { subject: null, facts: {}, evidence: [], artifacts: [], blockers: [], cancelled: false },
    reviewDecisions: [],
    approvalDecisions: [],
    events: [
      {
        eventId: 3,
        workItemId: "legacy-work",
        workAttemptId: null,
        eventType: "review.decided",
        details: null,
        actorKind: "unknown",
        actorId: null,
        actorSource: "legacy_backfill",
        interventionKind: "review_decision",
        interventionRef: null,
        createdAt: 5,
      },
    ],
  });
  assert.equal(unknown.autonomousCompletion.status, "unknown");
  assert.equal(unknown.autonomousCompletion.eligible, false);

  const autonomous = projectWorkRuntimeAnalytics({
    work: { createdAt: 1, completedAt: 10, status: "completed" },
    executions: [],
    proposals: [],
    context: { subject: null, facts: {}, evidence: [], artifacts: [], blockers: [], cancelled: false },
    reviewDecisions: [],
    approvalDecisions: [],
    events: [
      {
        eventId: 4,
        workItemId: "agent-reviewed-work",
        workAttemptId: null,
        eventType: "review.decided",
        details: null,
        actorKind: "agent",
        actorId: "agent:reviewer",
        actorSource: "expert_review",
        interventionKind: "review_decision",
        interventionRef: "review-2",
        createdAt: 5,
      },
    ],
  });
  assert.equal(autonomous.autonomousCompletion.status, "autonomous");

  const running = projectWorkRuntimeAnalytics({
    work: { createdAt: 1, completedAt: null, status: "running" },
    executions: [],
    proposals: [],
    context: { subject: null, facts: {}, evidence: [], artifacts: [], blockers: [], cancelled: false },
    reviewDecisions: [],
    approvalDecisions: [],
    events: [],
  });
  assert.equal(running.autonomousCompletion.status, "not_completed");
});
