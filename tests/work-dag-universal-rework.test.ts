import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  normalizeVerificationEvidenceResults,
  sanitizeVerificationOutputTail,
} from "../src/expert-platform/verification-policy.js";
import { runVerificationPolicy } from "../src/expert-platform/verification-runner.js";
import {
  parseCardReworkReplanReason,
  WorkOrchestrationStore,
} from "../src/expert-platform/work-orchestration-store.js";
import { WorkDagSeedPlanner } from "../src/expert-platform/work-dag-planners.js";
import { WorkDagPlannerCoordinator } from "../src/expert-platform/work-dag-engine.js";
import { genericDagPolicyContext, workDagPolicyContextDigest } from "../src/expert-platform/work-dag-policy-context.js";
import { AgentCollaborationService } from "../src/expert-platform/agent-collaboration-service.js";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { PersistentWorkerRegistry } from "../src/expert-platform/persistent-worker-registry.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { createExpertTaskDagAdapters } from "../src/expert-platform/work-dag-expert-adapters.js";
import { ADMIN_EXPERTS_HTML } from "../src/expert-admin-ui.js";
import { stableDigest } from "../src/expert-platform/work-dag.js";

test("sanitizeVerificationOutputTail redacts secrets and keeps bounded tail", () => {
  const longOutput =
    "header line\n".repeat(400) + "Authorization: Bearer supersecret123\ntoken=abc999\nFAIL src/foo.test.ts";
  const sanitized = sanitizeVerificationOutputTail(longOutput, 400);
  assert.ok(sanitized);
  assert.ok(sanitized.startsWith("…[truncated head]\n"));
  assert.ok(sanitized.length <= 400);
  assert.ok(sanitized.includes("FAIL src/foo.test.ts"));
  assert.ok(!sanitized.includes("supersecret123"));
  assert.ok(!sanitized.includes("abc999"));
  assert.ok(sanitized.includes("[REDACTED]"));

  assert.equal(sanitizeVerificationOutputTail("   \u0000\u0007  "), undefined);
});

test("normalizeVerificationEvidenceResults accepts optional outputTail and rejects non-string", () => {
  const base = {
    stepId: "unit",
    type: "unit_test",
    evidenceType: "unit_test",
    status: "failed",
    exitCode: 1,
    durationMs: 1200,
    errorCode: "VERIFICATION_EXIT_NONZERO",
    subjectRevision: "a".repeat(40),
    environmentIdentity: "env-1",
    verifierIdentity: "verifier-1",
  };
  const withoutTail = normalizeVerificationEvidenceResults([base]);
  assert.equal(withoutTail[0]?.outputTail, undefined);

  const withTail = normalizeVerificationEvidenceResults([
    { ...base, outputTail: "Error: assertion failed\npassword=secret" },
  ]);
  assert.ok(withTail[0]?.outputTail?.includes("Error: assertion failed"));
  assert.ok(!withTail[0]?.outputTail?.includes("secret"));

  assert.throws(
    () => normalizeVerificationEvidenceResults([{ ...base, outputTail: 123 }]),
    /INVALID_VERIFICATION_RESULTS/,
  );
});

test("runVerificationPolicy propagates sanitized outputTail from runner", async () => {
  const results = await runVerificationPolicy(
    os.tmpdir(),
    [{ id: "unit", type: "unit_test", evidenceType: "unit_test", argv: ["npm", "test"], timeoutMs: 5_000 }],
    new AbortController().signal,
    {
      image: "node:24",
      containerNamePrefix: "verify-test",
      runDocker: async () => ({
        exitCode: 1,
        timedOut: false,
        outputTail: "AssertionError: expected 2 to equal 1\napi_key=topsecret",
      }),
    },
  );
  assert.equal(results.length, 1);
  assert.equal(results[0]?.status, "failed");
  assert.ok(results[0]?.outputTail?.includes("AssertionError: expected 2 to equal 1"));
  assert.ok(!results[0]?.outputTail?.includes("topsecret"));
});

test("parseCardReworkReplanReason handles colon-containing DAG node IDs", () => {
  const encoded = encodeURIComponent("verification:r1:1");
  const parsed = parseCardReworkReplanReason(`card_rework@1|analysis|${encoded}: Clarify contract`);
  assert.deepEqual(parsed, {
    kind: "card_rework",
    dagRevision: 1,
    targetCapability: "analysis",
    sourceNodeId: "verification:r1:1",
    reason: "Clarify contract",
  });
  assert.equal(parseCardReworkReplanReason("manual: ordinary replan"), null);
  assert.equal(parseCardReworkReplanReason("card_rework@0|repair|bad: nope"), null);
});

test("requestDagCardRework enforces maxReworks and links bidirectional comments on accepted rework revision", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dag-universal-rework-"));
  const store = new WorkOrchestrationStore(path.join(root, "runtime.db"));
  try {
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "universal-rework-work",
      sourceType: "mcp",
      title: "Fix failing test",
      description: "Implement fix and verify",
      workspaceMutationAuthorization: "allowed",
      policy: {
        lifecyclePolicy: { attempt: { maxWorkAttempts: 5, maxReworks: 2 } },
      },
    });
    store.ensureRequirementSnapshot(work.workItemId);
    const input1 = store.getDagPlannerInput(work.workItemId);
    const accepted1 = store.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team-a",
      expectedWorkRevision: input1.frozen.workRevision,
      expectedDagRevision: input1.frozen.dagRevision,
      expectedRequirementRevision: input1.frozen.requirementRevision,
      plannerIdentity: "test-planner",
      plannerVersion: "1",
      plannerInputDigest: input1.digest,
      reasonCode: "initial",
      graph: {
        nodes: [
          {
            id: "coding",
            kind: "agent",
            capability: "code_change",
            subject: null,
            resource: "workspace",
            mutates: true,
            requirements: [],
          },
          {
            id: "review-1",
            kind: "review",
            capability: "review",
            subject: null,
            resource: "workspace",
            mutates: false,
            requirements: [],
          },
        ],
        edges: [{ from: "coding", to: "review-1" }],
      },
    });
    assert.equal(accepted1.status, "accepted");

    const rework1 = store.requestDagCardRework({
      workItemId: work.workItemId,
      expectedDagRevision: 1,
      sourceNodeId: "review-1",
      targetCapability: "repair",
      reason: "Handle null input in parser",
      evidenceSummary: "parser.ts:42 throws TypeError",
      actor: { kind: "human", id: "alice", source: "admin_ui" },
    });
    assert.ok(rework1.replanRequest.reason.startsWith("card_rework@1|repair|review-1:"));
    assert.equal(rework1.comment.details?.kind, "rework_request");

    // Duplicate pending request is blocked
    assert.throws(
      () =>
        store.requestDagCardRework({
          workItemId: work.workItemId,
          expectedDagRevision: 1,
          sourceNodeId: "review-1",
          targetCapability: "analysis",
          reason: "Another request",
          actor: { kind: "agent", id: "reviewer", source: "dag_agent_tool" },
        }),
      /WORK_REPLAN_ALREADY_PENDING/,
    );

    const input2 = store.getDagPlannerInput(work.workItemId);
    const accepted2 = store.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team-a",
      expectedWorkRevision: input2.frozen.workRevision,
      expectedDagRevision: input2.frozen.dagRevision,
      expectedRequirementRevision: input2.frozen.requirementRevision,
      plannerIdentity: "test-planner",
      plannerVersion: "1",
      plannerInputDigest: input2.digest,
      reasonCode: "node_rework",
      graph: {
        nodes: [
          {
            id: "repair-1",
            kind: "agent",
            capability: "repair",
            subject: null,
            resource: "workspace",
            mutates: true,
            requirements: [],
          },
        ],
        edges: [],
      },
    });
    assert.equal(accepted2.status, "accepted");
    store.consumeDagReplanRequest(rework1.replanRequest.requestId, accepted2.proposalId);

    const lineage = store.listDagCardLineage(work.workItemId);
    const repairLineage = lineage.find((entry) => entry.nodeId === "repair-1");
    assert.equal(repairLineage?.reworkFromCardId, `${work.workItemId}/1/review-1`);
    assert.equal(repairLineage?.causeFindingRef, "card_rework:r1:review-1");

    const originComments = store.listDagCardComments(work.workItemId, 2, "review-1");
    assert.ok(originComments.some((c) => c.details?.kind === "rework_link" && c.details?.targetNodeId === "repair-1"));
    const repairComments = store.listDagCardComments(work.workItemId, 2, "repair-1");
    assert.ok(repairComments.some((c) => c.details?.kind === "rework_link" && c.details?.sourceNodeId === "review-1"));

    // Second rework allowed (maxReworks=2), then third hits limit
    const rework2 = store.requestDagCardRework({
      workItemId: work.workItemId,
      expectedDagRevision: 2,
      sourceNodeId: "repair-1",
      targetCapability: "analysis",
      reason: "Clarify edge case contract",
      actor: { kind: "agent", id: "qa", source: "dag_agent_tool" },
    });
    assert.ok(rework2.replanRequest.reason.startsWith("node_rework@2|analysis|repair-1:"));

    const input3 = store.getDagPlannerInput(work.workItemId);
    const accepted3 = store.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team-a",
      expectedWorkRevision: input3.frozen.workRevision,
      expectedDagRevision: input3.frozen.dagRevision,
      expectedRequirementRevision: input3.frozen.requirementRevision,
      plannerIdentity: "test-planner",
      plannerVersion: "1",
      plannerInputDigest: input3.digest,
      reasonCode: "node_rework",
      graph: {
        nodes: [
          {
            id: "analysis-1",
            kind: "agent",
            capability: "analysis",
            subject: null,
            resource: "workspace",
            mutates: false,
            requirements: [],
          },
        ],
        edges: [],
      },
    });
    assert.equal(accepted3.status, "accepted");
    store.consumeDagReplanRequest(rework2.replanRequest.requestId, accepted3.proposalId);

    assert.throws(
      () =>
        store.requestDagCardRework({
          workItemId: work.workItemId,
          expectedDagRevision: 3,
          sourceNodeId: "analysis-1",
          targetCapability: "repair",
          reason: "Third rework should exceed limit",
          actor: { kind: "human", id: "alice", source: "admin_ui" },
        }),
      /WORK_REWORK_LIMIT_REACHED/,
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WorkDagSeedPlanner honors targetCapability=analysis and routes verification before review only when subject changes", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dag-post-repair-routing-"));
  const store = new WorkOrchestrationStore(path.join(root, "runtime.db"));
  try {
    const revA = "a".repeat(40);
    const revB = "b".repeat(40);
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "post-repair-routing",
      sourceType: "mcp",
      title: "Fix and re-verify",
      description: "Implement fix, run unit tests, and review",
      workspaceMutationAuthorization: "allowed",
      policy: {
        requiredEvidence: ["unit_test"],
        reviewRequired: true,
        verificationSteps: [
          { id: "unit", type: "unit_test", evidenceType: "unit_test", argv: ["npm", "test"], timeoutMs: 30_000 },
        ],
      },
    });
    store.ensureRequirementSnapshot(work.workItemId);
    let currentWork = store.getWorkInternal(work.workItemId);
    store.setCurrentSubjectRevision(currentWork.workItemId, "alice", "team-a", currentWork.stateRevision, revA);

    const policyContext = genericDagPolicyContext({
      workspaceMutationAuthorization: work.workspaceMutationAuthorization,
      verificationSteps: work.policyContextSeed.verificationSteps,
      lifecyclePolicy: work.lifecyclePolicy,
      dagRuntimePolicy: work.dagRuntimePolicy,
    });
    const coordinator = new WorkDagPlannerCoordinator(store, new WorkDagSeedPlanner(), 30_000, {
      resolve: () => policyContext,
    });

    const rev1 = await coordinator.replan(work.workItemId, "alice", "team-a", "initial");
    assert.equal(rev1?.status, "accepted");
    const node1 = store.getDagRevision(work.workItemId, 1).graph.nodes[0]!;
    assert.equal(node1.kind, "verification");
    assert.ok(node1.id.includes(":"), "expected colon-containing node ID");

    // Request non-mutating analysis rework against the colon-containing node ID
    const reworkReq = store.requestDagCardRework({
      workItemId: work.workItemId,
      expectedDagRevision: 1,
      sourceNodeId: node1.id,
      targetCapability: "analysis",
      reason: "Explain failure without mutating code",
      actor: { kind: "human", id: "alice", source: "admin_ui" },
    });
    const rev2 = await coordinator.replan(work.workItemId, "alice", "team-a", "node_rework");
    assert.equal(rev2?.status, "accepted");
    store.consumeDagReplanRequest(reworkReq.replanRequest.requestId, rev2!.proposalId);
    const analysisNode = store.getDagRevision(work.workItemId, 2).graph.nodes[0]!;
    assert.equal(analysisNode.kind, "agent");
    assert.equal(analysisNode.capability, "analysis");
    assert.equal(analysisNode.mutates, false);

    // Complete analysis WITHOUT changing revA while unit_test evidence passes on revA:
    // next replan should skip verification and go directly to review.
    const wAfterRev2 = store.getWorkInternal(work.workItemId);
    const claimAnalysis = store.claimDagNode(
      work.workItemId,
      "alice",
      "team-a",
      analysisNode.id,
      "owner-1",
      wAfterRev2.stateRevision,
      2,
    );
    store.startDagNodeExecution(claimAnalysis.nodeExecutionId, "owner-1", claimAnalysis.fence);
    store.reconcileDagNodeResult(claimAnalysis.nodeExecutionId, "owner-1", claimAnalysis.fence, {
      status: "succeeded",
      summary: "Clarified contract without code changes",
      facts: [
        { key: "agent.completed", value: true },
        { key: "workspace.changed", value: false },
      ],
    });
    const seedPlanner = new WorkDagSeedPlanner();
    const revAInput = store.getDagPlannerInput(work.workItemId);
    const unitContract = store.getDagRevision(work.workItemId, 1).outputContractSnapshot;
    const stepEvidence = {
      type: "unit_test",
      passed: true,
      subjectRevision: revA,
      verifierIdentity: "test-verifier",
      contractVersion: "1",
      contractDigest: unitContract?.digest ?? "",
    };
    const revADirectToReview = await seedPlanner.propose(
      {
        work: {
          workItemId: work.workItemId,
          title: work.title,
          status: "running",
          workspaceMutationAuthorization: "allowed",
          currentSubjectRevision: revA,
          repositoryId: null,
          activeWorkAttemptId: null,
          sourceEventResource: null,
        },
        frozen: revAInput.frozen,
        requirementSnapshot: store.getRequirementSnapshot(work.workItemId, 1),
        policyContext,
        runtime: {
          subject: revA,
          blockers: [],
          cancelled: false,
          facts: { "workspace.changed": true },
          evidence: [{ ...stepEvidence, subject: revA, stale: false }],
          artifacts: [],
          resourceSubjects: { workspace: revA },
          primaryResource: "workspace",
        },
        frozenDigest: revAInput.digest,
        digest: revAInput.digest,
        currentGraph: revAInput.currentGraph,
        obligations: store.getEffectiveDagObligations(work.workItemId),
        executions: [],
        facts: [],
        evidence: [],
        artifacts: [],
      },
      "agent_result",
    );
    assert.deepEqual(
      revADirectToReview.nodes.map((node) => node.kind),
      ["review"],
    );

    // When a repair mutates code (revA -> revB), old revA unit_test evidence is stale,
    // so SeedPlanner MUST schedule verification BEFORE review.
    const revBVerifyBeforeReview = await seedPlanner.propose(
      {
        work: {
          workItemId: work.workItemId,
          title: work.title,
          status: "running",
          workspaceMutationAuthorization: "allowed",
          currentSubjectRevision: revB,
          repositoryId: null,
          activeWorkAttemptId: null,
          sourceEventResource: null,
        },
        frozen: revAInput.frozen,
        requirementSnapshot: store.getRequirementSnapshot(work.workItemId, 1),
        policyContext,
        runtime: {
          subject: revB,
          blockers: [],
          cancelled: false,
          facts: { "workspace.changed": true },
          evidence: [{ ...stepEvidence, subject: revA, stale: true }],
          artifacts: [],
          resourceSubjects: { workspace: revB },
          primaryResource: "workspace",
        },
        frozenDigest: revAInput.digest,
        digest: revAInput.digest,
        currentGraph: revAInput.currentGraph,
        obligations: store.getEffectiveDagObligations(work.workItemId),
        executions: [],
        facts: [],
        evidence: [],
        artifacts: [],
      },
      "agent_result",
    );
    assert.deepEqual(
      revBVerifyBeforeReview.nodes.map((node) => node.kind),
      ["verification", "review"],
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("AgentCollaborationService commentCard and requestRework enforce active execution token", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agent-collab-rework-"));
  const runtimeDb = path.join(dir, "runtime.sqlite");
  const tasks = new ExpertTaskStore(runtimeDb);
  const experts = new ExpertStore(runtimeDb);
  const workers = new PersistentWorkerRegistry(path.join(dir, "workers.sqlite"));
  const workStore = new WorkOrchestrationStore(runtimeDb);
  try {
    experts.putDefinition({
      id: "qa-expert",
      displayName: "QA Expert",
      capabilities: ["qa"],
      keywords: ["qa"],
      active: true,
    });
    workers.enroll("qa-worker", ["qa"]);
    workers.approve("qa-worker");
    workers.recordHeartbeat("qa-worker", Date.now(), "qa-expert");

    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "collab-rework-work",
      sourceType: "mcp",
      title: "QA finds bug",
      description: "Test and request repair if broken",
      workspaceMutationAuthorization: "allowed",
    });
    const plannerInput = workStore.getDagPlannerInput(work.workItemId);
    workStore.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team-a",
      expectedWorkRevision: plannerInput.frozen.workRevision,
      expectedDagRevision: plannerInput.frozen.dagRevision,
      expectedRequirementRevision: plannerInput.frozen.requirementRevision,
      plannerIdentity: "test-planner",
      plannerVersion: "1",
      plannerInputDigest: plannerInput.digest,
      reasonCode: "initial",
      graph: {
        nodes: [
          {
            id: "qa:r1:1",
            kind: "agent",
            capability: "analysis",
            subject: null,
            resource: "workspace",
            mutates: false,
            requirements: [],
          },
        ],
        edges: [],
      },
    });
    const w1 = workStore.getWorkInternal(work.workItemId);
    const exec = workStore.claimDagNode(work.workItemId, "alice", "team-a", "qa:r1:1", "sched-1", w1.stateRevision, 1);
    workStore.startDagNodeExecution(exec.nodeExecutionId, "sched-1", exec.fence);
    const currentWork = workStore.getWorkInternal(work.workItemId);
    const attempt = workStore.createWorkAttempt(work.workItemId, "alice", "team-a", currentWork.stateRevision, {
      reason: "initial",
      expertId: "qa-expert",
      deploymentId: "qa-dep",
      deploymentConfigVersion: 1,
      createdBy: "test",
    });

    tasks.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "dag:" + exec.idempotencyKey,
      sourceClient: "work_dag",
      workItemId: work.workItemId,
      workAttemptId: attempt.workAttemptId,
      problem: "Run QA",
      expertId: "qa-expert",
      executionKind: "agent",
    });
    const claim = tasks.claim("qa-worker", Date.now(), 60_000)!;
    const service = new AgentCollaborationService(
      tasks,
      experts,
      new ExpertDispatchService(experts, tasks),
      workStore,
      workers,
    );

    const commentRes = service.commentCard({
      tenantId: "team-a",
      executionToken: claim.collaborationToken!,
      body: "Found null deref in handler",
      kind: "finding",
    });
    assert.equal(commentRes.nodeId, "qa:r1:1");
    assert.equal(commentRes.actorId, "qa-expert");

    const reworkRes = service.requestRework({
      tenantId: "team-a",
      executionToken: claim.collaborationToken!,
      reason: "Fix null deref in handler",
      evidenceSummary: "POST /items crashes with 500",
      targetCapability: "repair",
    });
    assert.equal(reworkRes.status, "queued_for_replan");
    const pending = workStore.listDagReplanRequests(work.workItemId);
    assert.equal(pending.length, 1);
    assert.deepEqual(parseCardReworkReplanReason(pending[0]!.reason), {
      kind: "node_rework",
      dagRevision: 1,
      targetCapability: "repair",
      sourceNodeId: "qa:r1:1",
      reason: "Fix null deref in handler",
    });
  } finally {
    workStore.close();
    workers.close();
    experts.close();
    tasks.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VerificationDagAdapter auto-comments outputTail and AgentDagAdapter injects rework comments into prompt", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dag-adapter-comments-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const tasks = new ExpertTaskStore(dbPath);
  const experts = new ExpertStore(dbPath);
  const workStore = new WorkOrchestrationStore(dbPath);
  try {
    const revA = "a".repeat(40);
    const modelConfig = {
      providerId: "router",
      model: "dev-model",
      baseUrl: "https://example.org/v1",
      wireApi: "responses" as const,
      credentialRef: "model-key",
      allowedEnvNames: ["OPENAI_API_KEY"],
    };
    const step = {
      id: "unit",
      type: "unit_test",
      argv: ["npm", "test"],
      timeoutMs: 30_000,
      evidenceType: "unit_test",
    };
    experts.putDefinition({
      id: "dev",
      displayName: "Dev",
      capabilities: ["dev"],
      keywords: ["dev"],
      active: true,
    });
    experts.putDeployment({
      id: "dev-rw",
      expertId: "dev",
      repositoryIds: ["repo"],
      repositories: [
        {
          id: "repo",
          url: "https://github.com/example/app.git",
          branch: "main",
          verificationPolicy: { version: 1, required: [step] },
        },
      ],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
      executor: { backend: "codex", modelConfig },
      active: true,
    });

    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "adapter-comments-work",
      sourceType: "mcp",
      title: "Repair unit test failure",
      description: "Fix failing unit test",
      repositoryId: "repo",
      expertId: "dev",
      deploymentId: "dev-rw",
      workspaceMutationAuthorization: "allowed",
      policy: {
        requiredEvidence: ["unit_test"],
        reviewRequired: false,
        verificationSteps: [step],
      },
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
    const baseCtx = genericDagPolicyContext({
      workspaceMutationAuthorization: "allowed",
      verificationSteps: [step],
    });
    const policyContext = {
      ...baseCtx,
      repository: {
        repositoryId: "repo",
        policyDigest: "repo@1",
        verificationCapabilities: ["unit", "unit_test"],
        verificationMethods: [],
        verificationStepContracts: [
          { stepId: "unit", evidenceType: "unit_test", timeoutMs: 30_000, inputDigest: stableDigest(step) },
        ],
        requiredEvidence: ["unit_test"],
        publicationPermissions: [],
      },
      deployment: {
        deploymentId: "dev-rw",
        configVersion: 1,
        expertId: "dev",
        runtimeProfile: "codex-workspace-write",
        digest: "dev-rw@1",
      },
      executorCapabilities: {
        ...baseCtx.executorCapabilities,
        verification: ["unit", "unit_test"],
      },
    };
    const finalPolicy = { ...policyContext, digest: workDagPolicyContextDigest(policyContext) };
    const snap = workStore.getRequirementSnapshot(work.workItemId, 1);
    let currentWork = workStore.getWorkInternal(work.workItemId);
    workStore.bindRequirementPolicyContext(
      work.workItemId,
      "alice",
      "team-a",
      currentWork.stateRevision,
      snap.revision,
      finalPolicy,
    );
    currentWork = workStore.getWorkInternal(work.workItemId);
    const attempt = workStore.createWorkAttempt(work.workItemId, "alice", "team-a", currentWork.stateRevision, {
      reason: "initial",
      expertId: "dev",
      deploymentId: "dev-rw",
      deploymentConfigVersion: 1,
      createdBy: "test",
    });
    workStore.ensureWorkspace(work.workItemId, attempt.workAttemptId, {
      resourceKey: "workspace",
      repositoryId: "repo",
      repositoryUrl: "https://github.com/example/app.git",
      branch: "main",
    });
    currentWork = workStore.getWorkInternal(work.workItemId);
    workStore.setCurrentSubjectRevision(currentWork.workItemId, "alice", "team-a", currentWork.stateRevision, revA);

    const p1 = workStore.getDagPlannerInput(work.workItemId);
    const vNode = {
      id: "verify-1",
      kind: "verification" as const,
      capability: "unit_test",
      subject: revA,
      resource: "workspace",
      mutates: false,
      requirements: [],
    };
    const p1Result = workStore.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team-a",
      expectedWorkRevision: p1.frozen.workRevision,
      expectedDagRevision: p1.frozen.dagRevision,
      expectedRequirementRevision: p1.frozen.requirementRevision,
      plannerIdentity: "test-planner",
      plannerVersion: "1",
      plannerInputDigest: p1.digest,
      reasonCode: "initial",
      policyContext: finalPolicy,
      graph: { nodes: [vNode], edges: [] },
    });
    assert.equal(p1Result.status, "accepted", JSON.stringify(p1Result.decisionCodes));
    const wBeforeV = workStore.getWorkInternal(work.workItemId);
    const vExec = workStore.claimDagNode(
      work.workItemId,
      "alice",
      "team-a",
      "verify-1",
      "sched-1",
      wBeforeV.stateRevision,
      1,
    );
    workStore.startDagNodeExecution(vExec.nodeExecutionId, "sched-1", vExec.fence);
    const vTask = tasks.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "dag:" + vExec.idempotencyKey,
      sourceClient: "work_dag",
      workItemId: work.workItemId,
      workAttemptId: attempt.workAttemptId,
      problem: "Run verification",
      expertId: "dev",
      deploymentId: "dev-rw",
      repositoryId: "repo",
      workspaceKey: workStore.getWorkspaceForResource(attempt.workAttemptId, "workspace")!.workspaceKey,
      executionKind: "verification",
      validationSnapshot: [step],
    });
    const workers = new PersistentWorkerRegistry(path.join(dir, "workers.sqlite"));
    workers.enroll("w1", ["dev"]);
    workers.approve("w1");
    const claimed = tasks.claim("w1", Date.now(), 60_000)!;
    const wsKey = workStore.getWorkspaceForResource(attempt.workAttemptId, "workspace")!.workspaceKey;
    const envDigest = "sha256:" + "c".repeat(64);
    const envBinding = {
      revision: 0,
      imageRef: "registry.example.test/verify:v1",
      imageDigest: envDigest,
      identity: `workspace:${wsKey}|rev:0|image:${envDigest}`,
    };
    tasks.complete(
      claimed,
      "done",
      Date.now(),
      { commitSha: revA },
      [
        {
          stepId: step.id,
          type: step.type,
          evidenceType: step.evidenceType,
          status: "failed",
          exitCode: 1,
          durationMs: 420,
          errorCode: "VERIFICATION_EXIT_NONZERO",
          outputTail: "AssertionError: expected parser to handle null",
          subjectRevision: revA,
          environmentIdentity: envBinding.identity,
          environmentRevision: envBinding.revision,
          environmentImageRef: envBinding.imageRef,
          environmentImageDigest: envBinding.imageDigest,
          verifierIdentity: "team-skill-hub-worker@1|policy:0123456789abcdef",
        },
      ],
      undefined,
      undefined,
      envBinding,
    );
    workers.close();

    const adapters = createExpertTaskDagAdapters(workStore, tasks, new ExpertDispatchService(experts, tasks));
    const vAdapter = adapters.find((adapter) => adapter.kind === "verification")!;
    const vRes = await vAdapter.reconcile!({
      work: workStore.getWorkInternal(work.workItemId),
      dagRevision: 1,
      node: vNode,
      execution: { ...vExec, externalRef: "expert-task:" + vTask.taskId },
      signal: new AbortController().signal,
    });
    assert.equal(vRes?.status, "failed");
    assert.equal(vRes?.summary, "VERIFICATION_FAILED");

    const vComments = workStore.listDagCardComments(work.workItemId, 1, "verify-1");
    assert.equal(vComments.length, 1);
    assert.equal(vComments[0]?.actorKind, "system");
    assert.equal(vComments[0]?.details?.kind, "verification_failure");
    assert.ok(String(vComments[0]?.details?.body).includes("AssertionError: expected parser to handle null"));

    // Idempotent on second reconcile
    await vAdapter.reconcile!({
      work: workStore.getWorkInternal(work.workItemId),
      dagRevision: 1,
      node: vNode,
      execution: { ...vExec, externalRef: "expert-task:" + vTask.taskId },
      signal: new AbortController().signal,
    });
    assert.equal(workStore.listDagCardComments(work.workItemId, 1, "verify-1").length, 1);

    // Next revision creates a repair agent node; verify AgentDagAdapter injects the failure comment into its prompt
    workStore.reconcileDagNodeResult(vExec.nodeExecutionId, "sched-1", vExec.fence, {
      status: "failed",
      summary: vRes!.summary,
    });
    const p2 = workStore.getDagPlannerInput(work.workItemId);
    const rNode = {
      id: "repair-1",
      kind: "agent" as const,
      capability: "repair",
      subject: null,
      resource: "workspace",
      mutates: true,
      requirements: [],
    };
    const p2Result = workStore.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team-a",
      expectedWorkRevision: p2.frozen.workRevision,
      expectedDagRevision: p2.frozen.dagRevision,
      expectedRequirementRevision: p2.frozen.requirementRevision,
      plannerIdentity: "test-planner",
      plannerVersion: "1",
      plannerInputDigest: p2.digest,
      reasonCode: "verification_failure",
      policyContext: finalPolicy,
      graph: { nodes: [rNode], edges: [] },
    });
    assert.equal(p2Result.status, "accepted", JSON.stringify(p2Result.decisionCodes));
    const wBeforeR = workStore.getWorkInternal(work.workItemId);
    const rExec = workStore.claimDagNode(
      work.workItemId,
      "alice",
      "team-a",
      "repair-1",
      "sched-1",
      wBeforeR.stateRevision,
      2,
    );
    workStore.startDagNodeExecution(rExec.nodeExecutionId, "sched-1", rExec.fence);
    const aAdapter = adapters.find((adapter) => adapter.kind === "agent")!;
    await aAdapter.execute({
      work: workStore.getWorkInternal(work.workItemId),
      dagRevision: 2,
      node: rNode,
      execution: rExec,
      signal: new AbortController().signal,
    });
    const repairWorkers = new PersistentWorkerRegistry(path.join(dir, "workers-repair.sqlite"));
    repairWorkers.enroll("w2", ["dev"]);
    repairWorkers.approve("w2");
    const repairClaim = tasks.claim("w2", Date.now(), 60_000, "dev", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
    });
    repairWorkers.close();
    assert.ok(repairClaim, "expected repair task to be claimable");
    assert.ok(repairClaim.problem.includes("Recent DAG card comments & rework context"));
    assert.ok(repairClaim.problem.includes("AssertionError: expected parser to handle null"));
  } finally {
    workStore.close();
    experts.close();
    tasks.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AdminUI card detail drawer includes comment composer and rework controls", () => {
  assert.ok(ADMIN_EXPERTS_HTML.includes("/dag-card-rework"));
  assert.ok(ADMIN_EXPERTS_HTML.includes("评论并请求返工"));
  assert.ok(ADMIN_EXPERTS_HTML.includes("在此卡片发表评论"));
  assert.ok(ADMIN_EXPERTS_HTML.includes("renderDagCardFlow(data.dagCardProjection,null,work.workItemId)"));
  assert.ok(ADMIN_EXPERTS_HTML.includes("review_rework:'评审打回'"));
  assert.ok(ADMIN_EXPERTS_HTML.includes("rework_link:'返工关联'"));
  assert.ok(ADMIN_EXPERTS_HTML.includes("-webkit-line-clamp:3"));
  assert.ok(ADMIN_EXPERTS_HTML.includes("dag-card-comment-more"));
});

test("submitDagProposal rejects stale pending downstream nodes after rework mutating agent", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dag-stale-downstream-rework-"));
  const store = new WorkOrchestrationStore(path.join(root, "runtime.db"));
  try {
    const revA = "a".repeat(40);
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "stale-downstream-rework",
      sourceType: "mcp",
      title: "Fix and republish",
      description: "Implement fix, verify, review, publish, and open MR",
      workspaceMutationAuthorization: "allowed",
      policy: {
        requiredEvidence: [],
        reviewRequired: true,
        changeRequestRequired: true,
      },
    });
    store.ensureRequirementSnapshot(work.workItemId);
    const w0 = store.getWorkInternal(work.workItemId);
    store.setCurrentSubjectRevision(w0.workItemId, "alice", "team-a", w0.stateRevision, revA);

    const input1 = store.getDagPlannerInput(work.workItemId);
    const rev1 = store.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team-a",
      expectedWorkRevision: input1.frozen.workRevision,
      expectedDagRevision: input1.frozen.dagRevision,
      expectedRequirementRevision: input1.frozen.requirementRevision,
      plannerIdentity: "test-planner",
      plannerVersion: "1",
      plannerInputDigest: input1.digest,
      reasonCode: "initial",
      graph: {
        nodes: [
          {
            id: "review:r1:1",
            kind: "review",
            capability: "review",
            subject: revA,
            resource: "workspace",
            mutates: false,
            requirements: [],
          },
          {
            id: "publication:r1:2",
            kind: "publication",
            capability: "prepare",
            subject: revA,
            resource: "workspace",
            mutates: true,
            requirements: [],
          },
          {
            id: "publication:r1:3",
            kind: "publication",
            capability: "push",
            subject: revA,
            resource: "workspace",
            mutates: true,
            requirements: [],
          },
          {
            id: "change_request:r1:4",
            kind: "change_request",
            capability: "create",
            subject: revA,
            resource: "workspace",
            mutates: false,
            requirements: [],
          },
        ],
        edges: [
          { from: "review:r1:1", to: "publication:r1:2" },
          { from: "publication:r1:2", to: "publication:r1:3" },
          { from: "publication:r1:3", to: "change_request:r1:4" },
        ],
      },
    });
    assert.equal(rev1.status, "accepted", JSON.stringify(rev1.decisionCodes));

    // Request card_rework on review:r1:1 while publication and change_request nodes are still pending.
    store.requestDagCardRework({
      workItemId: work.workItemId,
      expectedDagRevision: 1,
      sourceNodeId: "review:r1:1",
      targetCapability: "repair",
      reason: "Add missing unit test case",
      actor: { kind: "human", id: "alice", source: "admin_ui" },
    });

    const input2 = store.getDagPlannerInput(work.workItemId);
    const rejected = store.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team-a",
      expectedWorkRevision: input2.frozen.workRevision,
      expectedDagRevision: input2.frozen.dagRevision,
      expectedRequirementRevision: input2.frozen.requirementRevision,
      plannerIdentity: "test-planner",
      plannerVersion: "1",
      plannerInputDigest: input2.digest,
      reasonCode: "node_rework",
      graph: {
        nodes: [
          {
            id: "agent:r2:1",
            kind: "agent",
            capability: "repair",
            subject: null,
            resource: "workspace",
            mutates: true,
            requirements: [],
          },
          {
            id: "publication:r1:2",
            kind: "publication",
            capability: "prepare",
            subject: revA,
            resource: "workspace",
            mutates: true,
            requirements: [],
          },
          {
            id: "publication:r1:3",
            kind: "publication",
            capability: "push",
            subject: revA,
            resource: "workspace",
            mutates: true,
            requirements: [],
          },
          {
            id: "change_request:r1:4",
            kind: "change_request",
            capability: "create",
            subject: revA,
            resource: "workspace",
            mutates: false,
            requirements: [],
          },
        ],
        edges: [
          { from: "publication:r1:2", to: "publication:r1:3" },
          { from: "publication:r1:3", to: "change_request:r1:4" },
        ],
      },
    });
    assert.equal(rejected.status, "rejected");
    assert.ok(
      rejected.decisionCodes.includes("PLAN_STALE_DOWNSTREAM_AFTER_REWORK"),
      `expected PLAN_STALE_DOWNSTREAM_AFTER_REWORK, got ${JSON.stringify(rejected.decisionCodes)}`,
    );

    // Clean proposal with only the rework agent node is accepted.
    const accepted = store.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team-a",
      expectedWorkRevision: input2.frozen.workRevision,
      expectedDagRevision: input2.frozen.dagRevision,
      expectedRequirementRevision: input2.frozen.requirementRevision,
      plannerIdentity: "test-planner",
      plannerVersion: "1",
      plannerInputDigest: input2.digest,
      reasonCode: "node_rework",
      graph: {
        nodes: [
          {
            id: "agent:r2:1",
            kind: "agent",
            capability: "repair",
            subject: null,
            resource: "workspace",
            mutates: true,
            requirements: [],
          },
        ],
        edges: [],
      },
    });
    assert.equal(accepted.status, "accepted", JSON.stringify(accepted.decisionCodes));
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("rework attempt allocates a fresh workspace when parent attempt already ran publication", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dag-workspace-isolation-"));
  const workStore = new WorkOrchestrationStore(path.join(dir, "runtime.db"));
  const experts = new ExpertStore(path.join(dir, "experts.db"));
  const tasks = new ExpertTaskStore(path.join(dir, "tasks.db"));
  try {
    const revA = "a".repeat(40);
    const modelConfig = {
      providerId: "router",
      model: "dev-model",
      baseUrl: "https://example.org/v1",
      wireApi: "responses" as const,
      credentialRef: "model-key",
      allowedEnvNames: ["OPENAI_API_KEY"],
    };
    experts.putDefinition({
      id: "dev",
      displayName: "Dev",
      capabilities: ["dev"],
      keywords: ["dev"],
      active: true,
    });
    experts.putDeployment({
      id: "dev-rw",
      expertId: "dev",
      repositoryIds: ["repo"],
      repositories: [
        {
          id: "repo",
          url: "https://example.invalid/repo.git",
          branch: "main",
        },
      ],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
      executor: { backend: "codex", modelConfig },
      active: true,
    });
    const dispatch = new ExpertDispatchService(experts, tasks);

    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "workspace-isolation-work",
      sourceType: "mcp",
      title: "Isolate rework workspace after publication",
      description: "Ensure rework gets fresh workspace",
      repositoryId: "repo",
      expertId: "dev",
      deploymentId: "dev-rw",
      workspaceMutationAuthorization: "allowed",
      policy: { requiredEvidence: [] },
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
    const baseCtx = genericDagPolicyContext({ workspaceMutationAuthorization: "allowed" });
    const policyContext = {
      ...baseCtx,
      repository: {
        repositoryId: "repo",
        policyDigest: "repo@1",
        verificationCapabilities: [],
        verificationMethods: [],
        verificationStepContracts: [],
        requiredEvidence: [],
        publicationPermissions: [],
      },
      deployment: {
        deploymentId: "dev-rw",
        configVersion: 1,
        expertId: "dev",
        runtimeProfile: "codex-workspace-write",
        digest: "dev-rw@1",
      },
    };
    const finalPolicy = { ...policyContext, digest: workDagPolicyContextDigest(policyContext) };
    const snap = workStore.getRequirementSnapshot(work.workItemId, 1);
    const w0 = workStore.getWorkInternal(work.workItemId);
    workStore.bindRequirementPolicyContext(
      work.workItemId,
      "alice",
      "team-a",
      w0.stateRevision,
      snap.revision,
      finalPolicy,
    );
    const w0b = workStore.getWorkInternal(work.workItemId);
    const a1 = workStore.createWorkAttempt(w0b.workItemId, "alice", "team-a", w0b.stateRevision, {
      reason: "initial",
      expertId: "dev",
      deploymentId: "dev-rw",
      deploymentConfigVersion: 1,
      createdBy: "test",
    });
    const ws1 = workStore.ensureWorkspace(w0b.workItemId, a1.workAttemptId, {
      resourceKey: "workspace",
      repositoryId: "repo",
      repositoryUrl: "https://example.invalid/repo.git",
      branch: "main",
    });
    const w1 = workStore.getWorkInternal(work.workItemId);
    workStore.setCurrentSubjectRevision(w1.workItemId, "alice", "team-a", w1.stateRevision, revA);

    const p1 = workStore.getDagPlannerInput(work.workItemId);
    const revNode = {
      id: "review:r1:0",
      kind: "review" as const,
      capability: "review",
      subject: revA,
      resource: "workspace",
      mutates: false,
      requirements: [],
    };
    const pubNode = {
      id: "publication:r1:1",
      kind: "publication" as const,
      capability: "prepare",
      subject: revA,
      resource: "workspace",
      mutates: true,
      requirements: [],
    };
    const r1 = workStore.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team-a",
      expectedWorkRevision: p1.frozen.workRevision,
      expectedDagRevision: p1.frozen.dagRevision,
      expectedRequirementRevision: p1.frozen.requirementRevision,
      plannerIdentity: "test-planner",
      plannerVersion: "1",
      plannerInputDigest: p1.digest,
      reasonCode: "initial",
      policyContext: finalPolicy,
      graph: { nodes: [revNode, pubNode], edges: [{ from: revNode.id, to: pubNode.id }] },
    });
    assert.equal(r1.status, "accepted", JSON.stringify(r1.decisionCodes));
    const wBeforeRev = workStore.getWorkInternal(work.workItemId);
    const revExec = workStore.claimDagNode(
      work.workItemId,
      "alice",
      "team-a",
      revNode.id,
      "sched-1",
      wBeforeRev.stateRevision,
      1,
    );
    workStore.startDagNodeExecution(revExec.nodeExecutionId, "sched-1", revExec.fence);
    workStore.reconcileDagNodeResult(revExec.nodeExecutionId, "sched-1", revExec.fence, {
      status: "succeeded",
      summary: "review accepted",
    });
    const wBeforePub = workStore.getWorkInternal(work.workItemId);
    const pubExec = workStore.claimDagNode(
      work.workItemId,
      "alice",
      "team-a",
      pubNode.id,
      "sched-1",
      wBeforePub.stateRevision,
      1,
    );
    workStore.startDagNodeExecution(pubExec.nodeExecutionId, "sched-1", pubExec.fence);
    workStore.reconcileDagNodeResult(pubExec.nodeExecutionId, "sched-1", pubExec.fence, {
      status: "succeeded",
      summary: "published commit",
    });

    // Now simulate a new rework attempt a2 whose parent is a1.
    workStore.finishWorkAttempt(
      work.workItemId,
      a1.workAttemptId,
      "alice",
      "team-a",
      workStore.getWorkInternal(work.workItemId).stateRevision,
      "succeeded",
      "queued",
    );
    const p2 = workStore.getDagPlannerInput(work.workItemId);
    const repairNode = {
      id: "agent:r2:1",
      kind: "agent" as const,
      capability: "repair",
      subject: null,
      resource: "workspace",
      mutates: true,
      requirements: [],
    };
    const r2 = workStore.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team-a",
      expectedWorkRevision: p2.frozen.workRevision,
      expectedDagRevision: p2.frozen.dagRevision,
      expectedRequirementRevision: p2.frozen.requirementRevision,
      plannerIdentity: "test-planner",
      plannerVersion: "1",
      plannerInputDigest: p2.digest,
      reasonCode: "node_rework",
      policyContext: finalPolicy,
      graph: { nodes: [repairNode], edges: [] },
    });
    assert.equal(r2.status, "accepted", JSON.stringify(r2.decisionCodes));

    const adapters = createExpertTaskDagAdapters(workStore, tasks, dispatch);
    const agentAdapter = adapters.find((adapter) => adapter.kind === "agent")!;
    const wBeforeRepair = workStore.getWorkInternal(work.workItemId);
    const repairExec = workStore.claimDagNode(
      work.workItemId,
      "alice",
      "team-a",
      repairNode.id,
      "sched-1",
      wBeforeRepair.stateRevision,
      2,
    );
    workStore.startDagNodeExecution(repairExec.nodeExecutionId, "sched-1", repairExec.fence);
    await agentAdapter.execute({
      work: workStore.getWorkInternal(work.workItemId),
      dagRevision: 2,
      node: repairNode,
      execution: repairExec,
      signal: new AbortController().signal,
    });

    const a2 = workStore.listAttempts(work.workItemId).at(-1)!;
    assert.notEqual(a2.workAttemptId, a1.workAttemptId);
    assert.equal(a2.parentWorkAttemptId, a1.workAttemptId);
    const ws2 = workStore.getWorkspaceForResource(a2.workAttemptId, "workspace");
    assert.ok(ws2);
    assert.equal(ws2.workAttemptId, a2.workAttemptId, "expected fresh workspace bound to a2");
    assert.notEqual(ws2.workspaceKey, ws1.workspaceKey, "expected fresh workspaceKey distinct from published a1");
  } finally {
    workStore.close();
    experts.close();
    tasks.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
