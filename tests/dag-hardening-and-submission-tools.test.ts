import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { extractJsonObject } from "../src/expert-platform/json-output-extractor.js";
import { parseAgentExecutionResult } from "../src/expert-platform/agent-execution-outcome.js";
import { parseAgentReviewObject } from "../src/expert-platform/work-review.js";
import { reviewRequirementCatalog } from "../src/expert-platform/work-dag-requirements.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkDagPlannerCoordinator, WorkDagScheduler } from "../src/expert-platform/work-dag-engine.js";
import { WorkDagJsonPlanner, WorkDagSeedPlanner } from "../src/expert-platform/work-dag-planners.js";
import { WorkDagRuntime } from "../src/expert-platform/work-dag-runtime-service.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { createExpertTaskDagAdapters } from "../src/expert-platform/work-dag-expert-adapters.js";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";

test("extractJsonObject parses direct, fenced json, later fence, and brace window", () => {
  assert.deepEqual(extractJsonObject('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJsonObject('prose\n```ts\nconst x = {};\n```\n```json\n{"ok":true}\n```'), { ok: true });
  assert.deepEqual(extractJsonObject('prefix {"x":2} suffix'), { x: 2 });
  assert.throws(() => extractJsonObject("no json here"));
});

test("parseAgentExecutionResult emits AGENT_OUTCOME_PROTOCOL_MISSING warning so Hub enforces fail-closed", () => {
  const missing = parseAgentExecutionResult("Completed without outcome tag.");
  assert.equal(missing.executionOutcome.protocolWarning, "AGENT_OUTCOME_PROTOCOL_MISSING");
  const ok = parseAgentExecutionResult(
    'Done.\n<TEAM_SKILL_HUB_OUTCOME>{"status":"succeeded"}</TEAM_SKILL_HUB_OUTCOME>',
  );
  assert.equal(ok.executionOutcome.status, "succeeded");
  assert.equal(ok.executionOutcome.protocolWarning, undefined);
});

test("reviewRequirementCatalog and parseAgentReviewObject enforce requirementId scopes", () => {
  const catalog = reviewRequirementCatalog(
    {
      originalRequest: "Requirements:\n- Add CRC32 test\n- Create a merge request for the change",
      unresolved: [],
    },
    {
      nodes: [
        { id: "r", kind: "review", capability: "review", subject: "s1", resource: "workspace", mutates: false, requirements: [] },
        { id: "p", kind: "publication", capability: "prepare", subject: "s1", resource: "workspace", mutates: true, requirements: [] },
        { id: "c", kind: "change_request", capability: "create", subject: "s1", resource: "workspace", mutates: true, requirements: [] },
      ],
      edges: [
        { from: "r", to: "p" },
        { from: "p", to: "c" },
      ],
    },
    "r",
  );
  const inScope = catalog.find((e) => e.scope === "in_scope")!;
  const downstream = catalog.find((e) => e.scope === "downstream")!;
  assert.ok(inScope && downstream);
  assert.equal(catalog.some((e) => /^requirements:?$/i.test(e.text)), false);

  // Paraphrased downstream item with matching requirementId stays deferred and accepted.
  const accepted = parseAgentReviewObject(
    {
      decision: "accepted",
      summary: "All good.",
      findings: [],
      requirementCoverage: [
        { requirementId: inScope.id, requirement: "CRC32 test added", status: "passed" },
        { requirementId: downstream.id, requirement: "Anything paraphrased", status: "deferred" },
      ],
    },
    { requireRequirementCoverage: true, requirementCatalog: catalog, strictFeedback: true },
  );
  assert.equal(accepted.decision, "accepted");
  assert.equal(accepted.requirementCoverage[1]?.status, "deferred");

  // Unknown requirementId throws actionable feedback listing legal IDs.
  assert.throws(
    () =>
      parseAgentReviewObject(
        {
          decision: "accepted",
          summary: "All good.",
          findings: [],
          requirementCoverage: [{ requirementId: "req:999", requirement: "Nope", status: "passed" }],
        },
        { requireRequirementCoverage: true, requirementCatalog: catalog, strictFeedback: true },
      ),
    /req:1\(in_scope\)/,
  );

  // Marking in_scope as deferred throws actionable feedback in strictFeedback mode.
  assert.throws(
    () =>
      parseAgentReviewObject(
        {
          decision: "accepted",
          summary: "All good.",
          findings: [],
          requirementCoverage: [{ requirementId: inScope.id, requirement: "CRC32 test", status: "deferred" }],
        },
        { requireRequirementCoverage: true, requirementCatalog: catalog, strictFeedback: true },
      ),
    /cannot be marked "deferred"/,
  );
});

test("WorkDagJsonPlanner hides approval kind when obligations omit approval and passes repairFeedback.details", async () => {
  let seenSystem = "";
  let seenPayload: Record<string, unknown> = {};
  const planner = new WorkDagJsonPlanner(
    {
      async complete(input) {
        seenSystem = input.system;
        seenPayload = input.payload;
        return '```json\n{"nodes":[],"edges":[]}\n```';
      },
    },
    "model",
    "1",
  );
  const ctx = {
    work: {
      workItemId: "w1",
      title: "T",
      description: "D",
      status: "running" as const,
      currentSubjectRevision: "s1",
      repositoryId: "repo-a",
      activeWorkAttemptId: "a1",
      sourceEventResource: null,
      workspaceMutationAuthorization: "allowed" as const,
    },
    requirementSnapshot: { revision: 1, originalRequest: "D", requirements: [], unresolved: [] },
    policyContext: {
      organization: { allowedNodeKinds: ["agent", "review", "approval", "publication", "change_request"] },
      executorCapabilities: { agent: ["code_change"], review: ["review"], approval: ["work_completion"] },
    },
    frozen: { requirementRevision: 1, dagRevision: 1, policyRef: "p", policyDigest: "d" },
    currentGraph: { nodes: [], edges: [] },
    obligations: [
      {
        id: "ob:review",
        condition: { kind: "always" as const },
        satisfaction: { kind: "fact" as const, key: "review.accepted", equals: true },
      },
    ],
    runtime: { subject: "s1", facts: {}, evidence: [], artifacts: [], blockers: [], cancelled: false },
    executions: [],
    facts: [],
    evidence: [],
    artifacts: [],
  } as unknown as Parameters<WorkDagJsonPlanner["proposeWithGuidance"]>[0];

  await planner.repairWithGuidance!(ctx, "agent_result", {
    stage: "policy_validation",
    failureCodes: ["PLAN_DISALLOWED_NODE"],
    details: ['approval node "ap1" capability "work_completion" is not required by WorkItem obligations'],
  });
  assert.equal(/Allowed node kinds:[^\n]*approval/.test(seenSystem), false);
  const contract = seenPayload.planningContract as { executorCapabilities: Record<string, string[]> };
  assert.equal("approval" in contract.executorCapabilities, false);
  const feedback = seenPayload.repairFeedback as { details?: string[] };
  assert.deepEqual(feedback.details, [
    'approval node "ap1" capability "work_completion" is not required by WorkItem obligations',
  ]);
});

test("applyDagReviewDecisionAtomically is idempotent by nodeExecutionId", () => {
  const dir = mkdtempSync(join(tmpdir(), "atomic-review-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  try {
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "atomic-1",
      sourceType: "test",
      title: "Atomic review test",
      description: "Test atomic idempotency",
    });
    const attempt = store.createWorkAttempt(
      work.workItemId,
      "alice",
      "team",
      store.getWorkInternal(work.workItemId).stateRevision,
      {
        expertId: "exp-1",
        deploymentId: "dep-1",
        deploymentConfigVersion: 1,
        reason: "initial",
      },
    );
    store.transitionWork(work.workItemId, "alice", "team", store.getWorkInternal(work.workItemId).stateRevision, "running");

    const first = store.applyDagReviewDecisionAtomically(work.workItemId, "alice", "team", {
      nodeExecutionId: "node-exec-1",
      subjectRevision: "sha-1",
      decision: "rework",
      reason: "Needs fix",
      actorPrincipalId: "agent:rev-1",
      actorKind: "agent",
      actorSource: "expert_review",
      reworkContext: JSON.stringify({ decision: "rework", reason: "Needs fix" }),
      whatShouldChange: "Needs fix",
    });
    assert.equal(first.alreadyRecorded, false);
    const revAfterFirst = store.getWorkInternal(work.workItemId).stateRevision;

    // Replay with the same nodeExecutionId must not insert another row or bump state_revision.
    const second = store.applyDagReviewDecisionAtomically(work.workItemId, "alice", "team", {
      nodeExecutionId: "node-exec-1",
      subjectRevision: "sha-1",
      decision: "rework",
      reason: "DIFFERENT TEXT SHOULD STILL DEDUP",
      actorPrincipalId: "agent:rev-1",
      actorKind: "agent",
      actorSource: "expert_review",
    });
    assert.equal(second.alreadyRecorded, true);
    assert.equal(second.record.reviewDecisionId, first.record.reviewDecisionId);
    assert.equal(store.getWorkInternal(work.workItemId).stateRevision, revAfterFirst);
    assert.equal(store.listReviewDecisions(work.workItemId).length, 1);
    assert.ok(attempt.workAttemptId);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkDagRuntime.reconcileActive trips immediately on deterministic errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "det-breaker-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  try {
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "det-breaker",
      sourceType: "test",
      title: "Deterministic breaker",
      description: "Trip on first deterministic error",
    });
    const runtime = new WorkDagRuntime(
      store,
      new WorkDagPlannerCoordinator(store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(store, []),
    );
    let calls = 0;
    runtime.reconcileWork = async () => {
      calls += 1;
      throw new Error("INVALID_WORK_REQUEST");
    };
    await runtime.reconcileActive(1_000_000);
    assert.equal(calls, 1);
    const blocked = store.getWork(work.workItemId, "alice", "team");
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.blockedReason, "DAG_RECONCILE_DETERMINISTIC_FAILURE");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("task-store issues execution token for review tasks and isolates collaboration context", () => {
  const dir = mkdtempSync(join(tmpdir(), "task-sub-"));
  const tasks = new ExpertTaskStore(join(dir, "tasks.db"));
  try {
    const submitted = tasks.submit({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "dag:work1:1:review1:1",
      sourceClient: "work_dag_shared_review",
      workItemId: "work1",
      workAttemptId: "att1",
      expertId: "reviewer-1",
      executionKind: "agent",
      problem: "Review changes",
    });
    tasks.requireWorker(submitted.taskId, "worker-1");
    const claim = tasks.claim("worker-1", Date.now(), 60_000, "thread_pool", {
      runtimeProfiles: ["codex-readonly"],
    });
    assert.ok(claim);
    assert.equal(claim!.taskId, submitted.taskId);
    assert.ok(claim!.collaborationToken);

    // Review token must NOT be accepted for general collaboration tools.
    assert.throws(() => tasks.getCollaborationContext(claim!.collaborationToken!, "team"), /COLLABORATION_CONTEXT_INVALID/);

    // Review token IS accepted for structured submission (even when Worker tenant differs from task scope).
    const execCtx = tasks.getExecutionSubmissionContext(claim!.collaborationToken!);
    const rec = tasks.recordStructuredSubmission(execCtx, {
      kind: "review_result",
      payload: { decision: "accepted", summary: "OK" },
    });
    assert.equal(rec.kind, "review_result");
    const reloaded = tasks.get(submitted.taskId, "alice", "team");
    assert.equal(reloaded.structuredSubmission?.kind, "review_result");
    assert.equal(reloaded.structuredSubmission?.runId, claim!.runId);
  } finally {
    tasks.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentDagAdapter.reconcile fails closed on missing outcome protocol unless structuredSubmission exists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-outcome-hub-"));
  const works = new WorkOrchestrationStore(join(dir, "works.db"));
  const tasks = new ExpertTaskStore(join(dir, "tasks.db"));
  const experts = new ExpertStore(join(dir, "experts.db"));
  try {
    const dispatch = new ExpertDispatchService(experts, tasks);
    const adapters = createExpertTaskDagAdapters(works, tasks, dispatch);
    const agentAdapter = adapters.find((a) => a.kind === "agent")!;

    const runScenario = async (withStructured: boolean) => {
      const work = works.createOrReuseWork({
        principalId: "alice",
        scope: "team-e2e",
        idempotencyKey: withStructured ? "with-tool" : "without-tool",
        sourceType: "test",
        title: "Outcome check",
        description: "Test outcome check",
      });
      const attempt = works.createWorkAttempt(
        work.workItemId,
        "alice",
        "team-e2e",
        works.getWorkInternal(work.workItemId).stateRevision,
        {
          expertId: "exp-1",
          deploymentId: "dep-1",
          deploymentConfigVersion: 1,
          reason: "initial",
        },
      );
      const node = {
        id: "agent-1",
        kind: "agent" as const,
        capability: "analysis",
        subject: null,
        resource: "workspace",
        mutates: false,
        requirements: [],
      };
      const baseExec = {
        nodeExecutionId: "ne-" + (withStructured ? "1" : "2"),
        workItemId: work.workItemId,
        nodeId: "agent-1",
        createdDagRevision: 1,
        boundRequirementRevision: 1,
        generation: 1,
        state: "running" as const,
        fence: 1,
        idempotencyKey: `dag:${work.workItemId}:1:agent-1:1`,
        subjectRevision: null,
        resourceIdentity: null,
        claimOwner: "hub",
        claimLeaseUntil: Date.now() + 60_000,
        startedAt: Date.now(),
        finishedAt: null,
        result: null,
        startEnvironment: null,
        externalRef: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const execContext = {
        work: works.getWorkInternal(work.workItemId),
        dagRevision: 1,
        node,
        execution: baseExec,
        signal: new AbortController().signal,
      };
      const corrRef = agentAdapter.correlationRef!(execContext)!;
      const idempKey = corrRef.replace(/^expert-task-key:/, "");
      const task = tasks.submit({
        principalId: "alice",
        scope: "team-e2e",
        idempotencyKey: idempKey,
        sourceClient: "work_dag",
        workItemId: work.workItemId,
        workAttemptId: attempt.workAttemptId,
        expertId: "exp-1",
        executionKind: "agent",
        problem: "Do work",
      });
      tasks.requireWorker(task.taskId, "worker-1");
      const claim = tasks.claim("worker-1", Date.now(), 60_000, "exp-1", { runtimeProfiles: [] })!;
      tasks.recordStage(claim, "agent.protocol_warning", "AGENT_OUTCOME_PROTOCOL_MISSING");
      if (withStructured) {
        const execCtx = tasks.getExecutionSubmissionContext(claim.collaborationToken!);
        tasks.recordStructuredSubmission(execCtx, {
          kind: "agent_outcome",
          payload: { status: "succeeded", summary: "Submitted cleanly via MCP tool" },
        });
      }
      tasks.complete(claim, "Finished text without outcome tag");
      return await agentAdapter.reconcile!({
        ...execContext,
        execution: { ...baseExec, externalRef: corrRef },
      });
    };

    const withoutTool = await runScenario(false);
    assert.equal(withoutTool?.status, "failed");
    assert.equal(withoutTool?.summary, "AGENT_OUTCOME_PROTOCOL_MISSING");

    const withTool = await runScenario(true);
    assert.equal(withTool?.status, "succeeded");
    assert.equal(withTool?.summary, "Submitted cleanly via MCP tool");
  } finally {
    works.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
