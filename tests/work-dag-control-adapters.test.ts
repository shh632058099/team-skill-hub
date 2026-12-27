import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkDagScheduler } from "../src/expert-platform/work-dag-engine.js";
import { createControlDagAdapters } from "../src/expert-platform/work-dag-control-adapters.js";
import type { DagGraph } from "../src/expert-platform/work-dag.js";

function fixture(kind: "approval" | "wait", waitCapability = "external_ready", timeoutMs?: number) {
  const dir = mkdtempSync(join(tmpdir(), "dag-control-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  const work = store.createOrReuseWork({
    principalId: "a",
    scope: "s",
    idempotencyKey: kind,
    sourceType: "mcp",
    sourceScope: "provider",
    sourceRef: "work-1",
    title: "t",
    description: "d",
    policy: { requiredEvidence: [], ...(kind === "approval" ? { requiredApprovals: [{ scope: "work_completion" as const, subjectType: "workspace_revision" as const }] } : {}) },
  });
  store.ensureRequirementSnapshot(work.workItemId);
  let current = store.getWorkInternal(work.workItemId);
  store.setCurrentSubjectRevision(work.workItemId, "a", "s", current.stateRevision, "subject-1", 10);
  if (kind === "approval" || waitCapability === "approval_recorded:work_completion") {
    current = store.getWorkInternal(work.workItemId);
    const attempt = store.createWorkAttempt(
      work.workItemId,
      "a",
      "s",
      current.stateRevision,
      {
        reason: "initial",
        expertId: "test",
        deploymentId: "dep",
        deploymentConfigVersion: 1,
      },
      11,
    );
    current = store.getWorkInternal(work.workItemId);
    store.finishWorkAttempt(
      work.workItemId,
      attempt.workAttemptId,
      "a",
      "s",
      current.stateRevision,
      "succeeded",
      "running",
      12,
    );
  }
  const graph: DagGraph = {
    nodes: [
      {
        id: kind,
        kind,
        capability: kind === "approval" ? "work_completion" : waitCapability,
        ...(timeoutMs ? { timeoutMs } : {}),
        subject: "subject-1",
        resource: null,
        mutates: false,
        requirements: [],
      },
    ],
    edges: [],
  };
  if (waitCapability === "node_succeeded:target") {
    graph.nodes.push({
      id: "target",
      kind: "agent",
      capability: "run",
      subject: "subject-1",
      resource: null,
      mutates: false,
      requirements: [],
    });
  }
  const input = store.getDagPlannerInput(work.workItemId);
  const proposal = store.submitDagProposal(
    {
      workItemId: work.workItemId,
      principalId: "a",
      scope: "s",
      expectedWorkRevision: input.frozen.workRevision,
      expectedDagRevision: 0,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "p",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "initial",
      graph,
    },
    20,
  );
  assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));
  return { dir, store, workId: work.workItemId };
}

test("work completion approval node waits for matching current-subject approval", async () => {
  const f = fixture("approval");
  try {
    const scheduler = new WorkDagScheduler(f.store, createControlDagAdapters(f.store));
    assert.equal(await scheduler.runOne(f.workId, "a", "s", "hub", 30), true);
    assert.equal(await scheduler.reconcileOne(f.workId, "a", "s", "hub", 31), false);
    const work = f.store.getWorkInternal(f.workId);
    f.store.recordApproval(
      f.workId,
      "a",
      "s",
      {
        expectedRevision: work.stateRevision,
        actor: "a",
        role: "developer",
        approvalScope: "work_completion",
        subjectType: "workspace_revision",
        subjectRevision: "subject-1",
        decision: "approved",
      },
      32,
    );
    assert.equal(await scheduler.reconcileOne(f.workId, "a", "s", "hub", 33), true);
    assert.equal(f.store.listDagExecutions(f.workId)[0]?.state, "succeeded");
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("publish approval binds the prepared publication artifact, not the workspace subject", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-publish-approval-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  try {
    const work = store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "publish-approval",
      sourceType: "mcp",
      title: "t",
      description: "d",
      policy: { requiredEvidence: [], requiredApprovals: [{ scope: "publish_work_branch", subjectType: "publication_artifact" }] },
    });
    store.ensureRequirementSnapshot(work.workItemId);
    let current = store.getWorkInternal(work.workItemId);
    store.setCurrentSubjectRevision(work.workItemId, "a", "s", current.stateRevision, "workspace:abc", 10);
    const graph: DagGraph = {
      nodes: [
        { id: "prepare", kind: "publication", capability: "prepare", subject: "workspace:abc", resource: null, mutates: false, requirements: [] },
        {
          id: "approval",
          kind: "approval",
          capability: "publish_work_branch",
          subject: "workspace:abc",
          resource: null,
          mutates: false,
          requirements: [],
        },
      ],
      edges: [{ from: "prepare", to: "approval" }],
    };
    const input = store.getDagPlannerInput(work.workItemId);
    const proposal = store.submitDagProposal(
      {
        workItemId: work.workItemId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph,
      },
      20,
    );
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));
    current = store.getWorkInternal(work.workItemId);
    let prepared = store.claimDagNode(work.workItemId, "a", "s", "prepare", "history", current.stateRevision, 1, 21, 1000);
    prepared = store.startDagNodeExecution(prepared.nodeExecutionId, "history", prepared.fence, 22);
    store.reconcileDagNodeResult(prepared.nodeExecutionId, "history", prepared.fence, { status: "succeeded" }, 23);
    const publications: any = {
      listPublications: () => [
        {
          publicationId: "pub1",
          workItemId: work.workItemId,
          workAttemptId: "a1",
          state: "prepared",
          sourceSubjectRevision: "workspace:abc",
          commitSha: "c".repeat(40),
        },
      ],
    };
    const scheduler = new WorkDagScheduler(store, createControlDagAdapters(store, publications));
    assert.equal(await scheduler.runOne(work.workItemId, "a", "s", "hub", 30), true);
    assert.equal(await scheduler.reconcileOne(work.workItemId, "a", "s", "hub", 31), false);
    current = store.getWorkInternal(work.workItemId);
    store.recordApproval(
      work.workItemId,
      "a",
      "s",
      {
        expectedRevision: current.stateRevision,
        actor: "a",
        role: "developer",
        approvalScope: "publish_work_branch",
        subjectType: "publication_artifact",
        subjectRevision: "publication:pub1:" + "c".repeat(40),
        decision: "approved",
      },
      32,
    );
    assert.equal(await scheduler.reconcileOne(work.workItemId, "a", "s", "hub", 33), true);
    assert.equal(store.listDagExecutions(work.workItemId)[0]?.state, "succeeded");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("running wait can be explicitly superseded and late events remain quarantined", async () => {
  const f = fixture("wait");
  try {
    const scheduler = new WorkDagScheduler(f.store, createControlDagAdapters(f.store), 100);
    assert.equal(await scheduler.runOne(f.workId, "a", "s", "hub", 30), true);
    const execution = f.store.listDagExecutions(f.workId)[0]!;
    const wait = f.store.getDagWaitByExecution(execution.nodeExecutionId)!;
    assert.equal(execution.state, "running");
    assert.equal(wait.state, "waiting");

    const input = f.store.getDagPlannerInput(f.workId);
    const proposal = f.store.submitDagProposal(
      {
        workItemId: f.workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: input.frozen.dagRevision,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "new_information",
        graph: {
          nodes: [
            {
              id: "replacement",
              kind: "agent",
              capability: "analysis",
              subject: "subject-1",
              resource: null,
              mutates: false,
              requirements: [],
            },
          ],
          edges: [],
        },
      },
      40,
    );
    assert.equal(proposal.status, "accepted");
    assert.equal(f.store.listDagExecutions(f.workId)[0]?.state, "superseded");
    assert.equal(f.store.getDagWaitByExecution(execution.nodeExecutionId)?.state, "cancelled");
    const late = f.store.signalDagWait(wait.correlationKey, { late: true }, "late-after-supersede", 41);
    assert.equal(late.state, "cancelled");
    assert.notEqual(f.store.getWorkInternal(f.workId).status, "running");
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("deadline fences late signal and emits one durable escalation", async () => {
  const f = fixture("wait", "external_callback", 60_000);
  try {
    const scheduler = new WorkDagScheduler(f.store, createControlDagAdapters(f.store));
    await scheduler.runOne(f.workId, "a", "s", "hub", 30);
    const wait = f.store.listDagWaits(f.workId)[0]!;
    assert.ok(wait.expiresAt);
    const result = f.store.signalDagWait(wait.correlationKey, { ready: true }, "late-at-deadline", wait.expiresAt!);
    assert.equal(result.state, "expired");
    assert.equal(result.signalDigest, null);
    f.store.expireDagWait(wait.waitId, wait.expiresAt! + 1);
    f.store.signalDagWait(wait.correlationKey, { ready: true }, "late-at-deadline", wait.expiresAt! + 2);
    const escalation = f.store.listEvents(f.workId).events.filter((e) => e.eventType === "wait.escalated");
    assert.equal(escalation.length, 1);
    assert.equal(escalation[0]?.details?.reason, "WAIT_EXPIRED");
    assert.equal(escalation[0]?.details?.action, "review_or_replan");
    assert.equal(f.store.listDagExecutions(f.workId)[0]?.state, "running");
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("source-state wait ignores forged signals and resolves from matching durable state", async () => {
  const f = fixture("wait", "source_active");
  try {
    const scheduler = new WorkDagScheduler(f.store, createControlDagAdapters(f.store));
    await scheduler.runOne(f.workId, "a", "s", "hub", 30);
    const wait = f.store.listDagWaits(f.workId)[0]!;
    assert.throws(
      () => f.store.signalDagWait(wait.correlationKey, { state: "active" }, "fake"),
      /DAG_WAIT_CONDITION_NOT_MET/,
    );
    const observation = { workItemId: f.workId, sourceType: "mcp", sourceScope: "provider", sourceRef: "work-1" };
    f.store.recordSourceObservation(
      { ...observation, state: "terminal", fingerprint: "terminal-1", observedAt: 31 },
      31,
    );
    assert.equal(await scheduler.reconcileOne(f.workId, "a", "s", "hub", 32), false);
    const active = f.store.recordSourceObservation(
      { ...observation, state: "active", fingerprint: "active-1", observedAt: 33 },
      33,
    );
    assert.equal(await scheduler.reconcileOne(f.workId, "a", "s", "hub", 34), true);
    const result = f.store.getDagWaitByExecution(wait.nodeExecutionId)!;
    assert.equal(result.state, "signaled");
    assert.deepEqual(result.signalPayload, {
      kind: "source_state",
      observationId: active.observationId,
      state: "active",
    });
    assert.equal(f.store.listDagExecutions(f.workId)[0]?.state, "succeeded");
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("recorded approval wait observes decision but never grants approval", async () => {
  const f = fixture("wait", "approval_recorded:work_completion");
  try {
    const scheduler = new WorkDagScheduler(f.store, createControlDagAdapters(f.store));
    await scheduler.runOne(f.workId, "a", "s", "hub", 30);
    const wait = f.store.listDagWaits(f.workId)[0]!;
    assert.throws(
      () => f.store.signalDagWait(wait.correlationKey, { decision: "approved" }, "fake"),
      /DAG_WAIT_CONDITION_NOT_MET/,
    );
    assert.equal(await scheduler.reconcileOne(f.workId, "a", "s", "hub", 31), false);
    const work = f.store.getWorkInternal(f.workId);
    const rejected = f.store.recordApproval(
      f.workId,
      "a",
      "s",
      {
        expectedRevision: work.stateRevision,
        actor: "a",
        role: "developer",
        approvalScope: "work_completion",
        subjectType: "workspace_revision",
        subjectRevision: "subject-1",
        decision: "rejected",
      },
      32,
    );
    assert.equal(await scheduler.reconcileOne(f.workId, "a", "s", "hub", 33), true);
    assert.deepEqual(f.store.getDagWaitByExecution(wait.nodeExecutionId)?.signalPayload, {
      kind: "approval_recorded",
      approvalId: rejected.approvalId,
      decision: "rejected",
    });
    assert.equal(f.store.getDagContext(f.workId).facts["approval.work_completion"], undefined);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("node success wait observes a current DAG execution rather than arbitrary callback", async () => {
  const f = fixture("wait", "node_succeeded:target");
  try {
    const scheduler = new WorkDagScheduler(f.store, [
      ...createControlDagAdapters(f.store),
      {
        kind: "agent",
        async execute() {
          return { status: "succeeded", summary: "target done" };
        },
      },
    ]);
    await scheduler.runOne(f.workId, "a", "s", "hub", 30);
    await scheduler.runOne(f.workId, "a", "s", "hub", 31);
    const target = f.store.listDagExecutions(f.workId).find((e) => e.nodeId === "target")!;
    assert.equal(target.state, "succeeded");
    const wait = f.store.listDagWaits(f.workId)[0]!;
    assert.throws(
      () => f.store.signalDagWait(wait.correlationKey, { state: "succeeded" }, "fake"),
      /DAG_WAIT_CONDITION_NOT_MET/,
    );
    assert.equal(await scheduler.reconcileOne(f.workId, "a", "s", "hub", 32), true);
    assert.deepEqual(f.store.getDagWaitByExecution(wait.nodeExecutionId)?.signalPayload, {
      kind: "node_succeeded",
      nodeExecutionId: target.nodeExecutionId,
      nodeId: "target",
    });
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("wait node persists correlation, deduplicates signals and ignores late signal after cancellation", async () => {
  const f = fixture("wait");
  try {
    const scheduler = new WorkDagScheduler(f.store, createControlDagAdapters(f.store), 100);
    assert.equal(await scheduler.runOne(f.workId, "a", "s", "hub", 30), true);
    const execution = f.store.listDagExecutions(f.workId)[0]!;
    const wait = f.store.getDagWaitByExecution(execution.nodeExecutionId)!;
    assert.equal(wait.state, "waiting");
    const first = f.store.signalDagWait(wait.correlationKey, { ready: true }, "evt-1", 40);
    const replay = f.store.signalDagWait(wait.correlationKey, { ready: true }, "evt-1", 41);
    assert.equal(first.signalDigest, replay.signalDigest);
    assert.equal(await scheduler.reconcileOne(f.workId, "a", "s", "hub", 42), true);
    assert.equal(f.store.listDagExecutions(f.workId)[0]?.state, "succeeded");

    const second = fixture("wait");
    try {
      const secondScheduler = new WorkDagScheduler(second.store, createControlDagAdapters(second.store), 100);
      await secondScheduler.runOne(second.workId, "a", "s", "hub", 50);
      let work = second.store.getWorkInternal(second.workId);
      second.store.transitionWork(second.workId, "a", "s", work.stateRevision, "cancelled", 51);
      second.store.cancelDagExecutions(second.workId, 52);
      second.store.cancelDagWaits(second.workId, 52);
      const secondExecution = second.store.listDagExecutions(second.workId)[0]!;
      const secondWait = second.store.getDagWaitByExecution(secondExecution.nodeExecutionId)!;
      const late = second.store.signalDagWait(secondWait.correlationKey, { late: true }, "evt-late", 53);
      assert.equal(late.state, "cancelled");
      assert.equal(second.store.getWorkInternal(second.workId).status, "cancelled");
    } finally {
      second.store.close();
      rmSync(second.dir, { recursive: true, force: true });
    }
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
