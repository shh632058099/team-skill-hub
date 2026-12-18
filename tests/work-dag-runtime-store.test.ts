import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { evaluatePredicate, type DagGraph } from "../src/expert-platform/work-dag.js";
import { WORK_DAG_POLICY_VALIDATOR_VERSION } from "../src/expert-platform/work-dag-policy.js";
import {
  workDagPolicyContextDigest,
  workflowOnlyDagPolicyContext,
} from "../src/expert-platform/work-dag-policy-context.js";

function setup(withWorkCompletionApproval = false) {
  const dir = mkdtempSync(join(tmpdir(), "work-dag-runtime-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  const base = store.getWorkflow("investigation").definition;
  store.putWorkflow("dynamic-test", 1, {
    ...structuredClone(base),
    validation: { requiredEvidence: [], required: [] },
    completion: {
      require: withWorkCompletionApproval
        ? ["required_approvals_approved", "no_unresolved_blocker"]
        : ["no_unresolved_blocker"],
      ...(withWorkCompletionApproval
        ? { requiredApprovals: [{ scope: "work_completion" as const, subjectType: "workspace_revision" as const }] }
        : {}),
    },
    graph: { mode: "dynamic-dag" },
  });
  const work = store.createOrReuseWork({
    principalId: "a",
    scope: "s",
    idempotencyKey: "k",
    sourceType: "mcp",
    title: "t",
    description: "d",
    workflowId: "dynamic-test",
  });
  store.ensureRequirementSnapshot(work.workItemId);
  return { dir, store, workId: work.workItemId };
}
const TRUSTED_VERIFIER_IDENTITY = "team-skill-hub-worker@1|policy:0123456789abcdef";

const graph = (ids: string[]): DagGraph => ({
  nodes: ids.map((id) => ({
    id,
    kind: "agent",
    capability: "agent",
    subject: null,
    resource: "workspace",
    mutates: false,
    requirements: [],
  })),
  edges: ids.slice(1).map((id, index) => ({ from: ids[index]!, to: id })),
});

test("accepted proposal installs immutable revision and creates executions once", () => {
  const { dir, store, workId } = setup();
  try {
    const input = store.getDagPlannerInput(workId);
    const first = store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "planner",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph: graph(["a", "b"]),
      },
      100,
    );
    assert.equal(first.status, "accepted");
    assert.equal(first.acceptedRevision, 1);
    assert.equal(first.validatorVersion, WORK_DAG_POLICY_VALIDATOR_VERSION);
    assert.equal(store.getDagRevision(workId, 1).validatorVersion, WORK_DAG_POLICY_VALIDATOR_VERSION);
    const pinnedOutputContracts = store.getDagRevision(workId, 1).outputContractSnapshot;
    assert.ok(pinnedOutputContracts);
    assert.equal(pinnedOutputContracts.digest.length, 64);
    const reopened = new WorkOrchestrationStore(join(dir, "runtime.db"));
    assert.equal(reopened.getDagRevision(workId, 1).outputContractSnapshot?.digest, pinnedOutputContracts.digest);
    reopened.close();
    assert.equal(store.listDagRevisions(workId).length, 1);
    assert.deepEqual(
      store.listDagExecutions(workId).map((e) => [e.nodeId, e.generation, e.state]),
      [
        ["a", 1, "pending"],
        ["b", 1, "pending"],
      ],
    );

    const workBeforeExecution = store.getWorkInternal(workId);
    const claim = store.claimDagNode(workId, "a", "s", "a", "worker", workBeforeExecution.stateRevision, 1, 105, 1000);
    const running = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 106);
    const completed = store.reconcileDagNodeResult(
      claim.nodeExecutionId,
      "worker",
      running.fence,
      { status: "succeeded", facts: [{ key: "agent.completed", value: true }] },
      107,
    );
    assert.equal(completed.state, "succeeded");
    const firstRevisionContractDigest = store.getDagRevision(workId, 1).outputContractSnapshot?.digest;

    const nextInput = store.getDagPlannerInput(workId);
    const second = store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: nextInput.frozen.workRevision,
        expectedDagRevision: 1,
        expectedRequirementRevision: nextInput.frozen.requirementRevision,
        plannerIdentity: "planner",
        plannerVersion: "1",
        plannerInputDigest: nextInput.digest,
        reasonCode: "new_information",
        graph: graph(["a", "b", "c"]),
      },
      110,
    );
    assert.equal(second.status, "accepted");
    assert.equal(second.acceptedRevision, 2);
    assert.deepEqual(
      store.listDagExecutions(workId).map((e) => [e.nodeId, e.generation, e.state]),
      [
        ["a", 1, "succeeded"],
        ["b", 1, "pending"],
        ["c", 1, "pending"],
      ],
    );
    assert.equal(store.getDagRevision(workId, 1).graph.nodes.length, 2);
    assert.equal(store.getDagRevision(workId, 1).outputContractSnapshot?.digest, firstRevisionContractDigest);
    assert.equal(store.getDagRevision(workId, 2).outputContractSnapshot?.digest.length, 64);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stale planner inputs and policy-invalid proposals never advance current DAG", () => {
  const { dir, store, workId } = setup();
  try {
    const input = store.getDagPlannerInput(workId);
    const stale = store.submitDagProposal({
      workItemId: workId,
      principalId: "a",
      scope: "s",
      expectedWorkRevision: input.frozen.workRevision + 1,
      expectedDagRevision: 0,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "planner",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "initial",
      graph: graph(["a"]),
    });
    assert.equal(stale.status, "stale");
    assert.equal(store.getWorkInternal(workId).currentDagRevision, 0);

    const current = store.getDagPlannerInput(workId);
    const invalidGraph: DagGraph = {
      nodes: [
        {
          id: "write",
          kind: "agent",
          capability: "agent",
          subject: null,
          resource: "workspace",
          mutates: true,
          requirements: [],
        },
      ],
      edges: [],
    };
    const rejected = store.submitDagProposal({
      workItemId: workId,
      principalId: "a",
      scope: "s",
      expectedWorkRevision: current.frozen.workRevision,
      expectedDagRevision: 0,
      expectedRequirementRevision: current.frozen.requirementRevision,
      plannerIdentity: "planner",
      plannerVersion: "1",
      plannerInputDigest: current.digest,
      reasonCode: "initial",
      graph: invalidGraph,
    });
    assert.equal(rejected.status, "rejected");
    assert.ok(rejected.decisionCodes.includes("PLAN_WORKSPACE_WRITE_NOT_ALLOWED"));
    assert.equal(store.getWorkInternal(workId).currentDagRevision, 0);
    assert.equal(store.listDagProposals(workId).length, 2);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("proposal subject-bound nodes must match the current Work subject", () => {
  const { dir, store, workId } = setup();
  try {
    let work = store.getWorkInternal(workId);
    store.setCurrentSubjectRevision(workId, "a", "s", work.stateRevision, "subject-current", 10);
    const input = store.getDagPlannerInput(workId);
    const bad: DagGraph = {
      nodes: [
        {
          id: "verify",
          kind: "verification",
          capability: "unit_test",
          subject: "subject-old",
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    const rejected = store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "manual",
        graph: bad,
      },
      20,
    );
    assert.equal(rejected.status, "rejected");
    assert.ok(rejected.decisionCodes.includes("PLAN_INVALID_SUBJECT_BINDING"));
    assert.equal(store.getWorkInternal(workId).currentDagRevision, 0);

    const fresh = store.getDagPlannerInput(workId);
    const agent: DagGraph = {
      nodes: [
        {
          id: "agent",
          kind: "agent",
          capability: "analysis",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    const accepted = store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: fresh.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: fresh.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: fresh.digest,
        reasonCode: "manual",
        graph: agent,
      },
      21,
    );
    assert.equal(accepted.status, "accepted");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claim rejects a RequirementSnapshot revision that the accepted DAG has not revalidated", () => {
  const { dir, store, workId } = setup();
  try {
    const initial = store.getDagPlannerInput(workId);
    store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: initial.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: initial.frozen.requirementRevision,
        plannerIdentity: "planner",
        plannerVersion: "1",
        plannerInputDigest: initial.digest,
        reasonCode: "initial",
        graph: graph(["a"]),
      },
      100,
    );

    let work = store.getWorkInternal(workId);
    const snapshot = store.getRequirementSnapshot(workId, work.currentRequirementRevision);
    store.updateRequirementSnapshot(
      workId,
      "a",
      "s",
      work.stateRevision,
      snapshot.revision,
      [
        ...snapshot.requirements,
        {
          id: "user:new-preference",
          source: "user",
          strength: "preferred",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "preference.noted", equals: true },
        },
      ],
      "test",
      101,
    );

    work = store.getWorkInternal(workId);
    assert.throws(
      () => store.claimDagNode(workId, "a", "s", "a", "worker", work.stateRevision, 1, 102, 1000),
      /STALE_DAG_CLAIM/,
    );

    const revalidated = store.getDagPlannerInput(workId);
    const noop = store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: revalidated.frozen.workRevision,
        expectedDagRevision: 1,
        expectedRequirementRevision: revalidated.frozen.requirementRevision,
        plannerIdentity: "planner",
        plannerVersion: "1",
        plannerInputDigest: revalidated.digest,
        reasonCode: "user_update",
        graph: graph(["a"]),
      },
      103,
    );
    assert.equal(noop.status, "noop");

    work = store.getWorkInternal(workId);
    const claimed = store.claimDagNode(workId, "a", "s", "a", "worker", work.stateRevision, 1, 104, 1000);
    assert.equal(claimed.boundRequirementRevision, work.currentRequirementRevision);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claim is fenced and result reconciliation is exactly-once with durable outputs", () => {
  const { dir, store: initialStore, workId } = setup();
  let store = initialStore;
  try {
    let input = store.getDagPlannerInput(workId);
    store.submitDagProposal({
      workItemId: workId,
      principalId: "a",
      scope: "s",
      expectedWorkRevision: input.frozen.workRevision,
      expectedDagRevision: 0,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "p",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "initial",
      graph: graph(["a", "b"]),
    });
    let work = store.getWorkInternal(workId);
    const claim = store.claimDagNode(workId, "a", "s", "a", "worker", work.stateRevision, 1, 100, 1000);
    assert.equal(claim.state, "claimed");
    assert.ok(claim.idempotencyKey);
    assert.throws(
      () => store.claimDagNode(workId, "a", "s", "a", "other", work.stateRevision, 1, 101, 1000),
      /DAG_NODE_NOT_PENDING/,
    );
    const running = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 110);
    assert.equal(running.state, "running");
    const result = {
      status: "succeeded" as const,
      facts: [{ key: "agent.completed", value: true }],
      artifacts: [{ artifactId: "report-1", type: "report", ref: "artifact://report", subjectRevision: null }],
    };
    const completed = store.reconcileDagNodeResult(claim.nodeExecutionId, "worker", running.fence, result, 120);
    assert.equal(completed.state, "succeeded");
    const facts = store.listDagFacts(workId);
    assert.deepEqual(
      facts.map((f) => [f.key, f.value]),
      [["agent.completed", true]],
    );
    assert.ok(facts[0]?.contractVersion);
    assert.ok(facts[0]?.contractDigest);
    assert.equal(facts[0]?.sourceExecutionId, claim.nodeExecutionId);
    const artifacts = store.listDagArtifacts(workId);
    assert.equal(artifacts[0]?.artifactId, "report-1");
    assert.ok(artifacts[0]?.contractVersion);
    assert.ok(artifacts[0]?.contractDigest);
    assert.equal(artifacts[0]?.sourceExecutionId, claim.nodeExecutionId);
    assert.deepEqual(
      store.reconcileDagNodeResult(claim.nodeExecutionId, "worker", running.fence, result, 130),
      completed,
    );
    assert.throws(
      () => store.reconcileDagNodeResult(claim.nodeExecutionId, "worker", running.fence, { status: "failed" }, 130),
      /DAG_RESULT_CONFLICT/,
    );
    work = store.getWorkInternal(workId);
    const b = store.claimDagNode(workId, "a", "s", "b", "worker", work.stateRevision, 1, 140, 1000);
    assert.equal(b.state, "claimed");
    store.close();
    store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    assert.deepEqual(store.listDagFacts(workId), facts);
    assert.deepEqual(store.listDagArtifacts(workId), artifacts);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resource output provenance and requirement bindings survive store restart", () => {
  const { dir, store: initialStore, workId } = setup();
  let store = initialStore;
  try {
    const current = store.getWorkInternal(workId);
    const updated = store.updateRequirementSnapshot(
      workId,
      "a",
      "s",
      current.stateRevision,
      current.currentRequirementRevision,
      [
        {
          id: "user:unit-test",
          source: "user",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "evidence", type: "unit_test" },
        },
      ],
      "typed-v1",
      10,
    );
    store.setCurrentSubjectRevision(workId, "a", "s", updated.work.stateRevision, "workspace:base", 11);
    const workflow = store.getWorkflow("dynamic-test").definition;
    const policyContext = workflowOnlyDagPolicyContext("dynamic-test", 1, workflow);
    policyContext.verificationStepContracts = [
      { stepId: "unit", evidenceType: "unit_test", timeoutMs: 30_000, inputDigest: "a".repeat(64) },
    ];
    policyContext.digest = workDagPolicyContextDigest(policyContext);
    const policyWork = store.getWorkInternal(workId);
    store.bindRequirementPolicyContext(
      workId,
      "a",
      "s",
      policyWork.stateRevision,
      policyWork.currentRequirementRevision,
      policyContext,
      12,
    );
    const input = store.getDagPlannerInput(workId);
    store.submitDagProposal({
      workItemId: workId,
      principalId: "a",
      scope: "s",
      expectedWorkRevision: input.frozen.workRevision,
      expectedDagRevision: 0,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "p",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "initial",
      graph: {
        nodes: [
          {
            id: "verify",
            kind: "verification",
            capability: "unit_test",
            subject: "workspace:base",
            resource: "workspace",
            mutates: false,
            requirements: [],
          },
        ],
        edges: [],
      },
    });
    const currentWork = store.getWorkInternal(workId);
    const attempt = store.createWorkAttempt(
      workId,
      "a",
      "s",
      currentWork.stateRevision,
      {
        reason: "initial",
        expertId: "test-expert",
        deploymentId: "test-deployment",
        deploymentConfigVersion: 1,
        createdBy: "a",
      },
      12,
    );
    const workspace = store.ensureWorkspace(workId, attempt.workAttemptId, { resourceKey: "workspace" });
    store.assignWorkspaceOwner(workspace.workspaceId, "worker", "/srv/work/" + workspace.workspaceKey, 13);
    const environment = store.bindWorkspaceExecutionEnvironmentBase(
      workspace.workspaceId,
      "worker",
      "team-skill-hub-test:1",
      "sha256:" + "1".repeat(64),
      14,
    );
    const imageRef = environment.imageRef ?? environment.baseImageRef;
    const imageDigest = environment.imageDigest ?? environment.baseImageDigest;
    assert.ok(imageRef && imageDigest);
    const environmentBinding = {
      revision: environment.revision,
      imageRef,
      imageDigest,
      identity: environment.identity ?? `workspace:${workspace.workspaceKey}|rev:0|image:${imageDigest}`,
      workerId: "worker",
    };
    const work = store.getWorkInternal(workId);
    const claim = store.claimDagNode(workId, "a", "s", "verify", "worker", work.stateRevision, 1, 20, 1000);
    const running = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 21);
    store.reconcileDagNodeResult(
      running.nodeExecutionId,
      "worker",
      running.fence,
      {
        status: "succeeded",
        executionEnvironment: environmentBinding,
        evidence: [
          {
            type: "unit_test",
            passed: true,
            subjectRevision: "workspace:base",
            verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
            verificationStepId: "unit",
            executionContractId: "verify:unit",
            executionContractDigest: store.getDagRevision(workId, 1).outputContractSnapshot!.executionContracts![
              "verify:unit"
            ]!.digest,
            providerId: store.getDagRevision(workId, 1).outputContractSnapshot!.executionContracts!["verify:unit"]!
              .providerId,
            providerVersion: store.getDagRevision(workId, 1).outputContractSnapshot!.executionContracts!["verify:unit"]!
              .providerVersion,
            environmentRevision: environmentBinding.revision,
            environmentImageRef: environmentBinding.imageRef,
            environmentImageDigest: environmentBinding.imageDigest,
            environmentIdentity: environmentBinding.identity,
          },
        ],
      },
      22,
    );
    const before = store.listDagEvidence(workId)[0]!;
    assert.ok(before.contractVersion);
    assert.ok(before.contractDigest);
    assert.ok(before.requirementSemanticsDigest);
    assert.ok(before.relevantPolicyDigest);
    assert.equal(before.sourceExecutionId, running.nodeExecutionId);
    assert.equal(store.getDagContext(workId).evidence.find((item) => item.type === "unit_test")?.stale, false);

    store.close();
    store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const after = store.listDagEvidence(workId)[0]!;
    assert.deepEqual(after, before);
    assert.equal(store.getDagContext(workId).evidence.find((item) => item.type === "unit_test")?.stale, false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("node output contracts reject untrusted, unknown, mistyped and wrong-producer outputs atomically", () => {
  const { dir, store, workId } = setup();
  try {
    const input = store.getDagPlannerInput(workId);
    store.submitDagProposal({
      workItemId: workId,
      principalId: "a",
      scope: "s",
      expectedWorkRevision: input.frozen.workRevision,
      expectedDagRevision: 0,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "p",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "initial",
      graph: graph(["agent"]),
    });
    let work = store.getWorkInternal(workId);
    const claim = store.claimDagNode(workId, "a", "s", "agent", "worker", work.stateRevision, 1, 100, 1000);
    const running = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 101);

    assert.throws(
      () =>
        store.reconcileDagNodeResult(
          running.nodeExecutionId,
          "worker",
          running.fence,
          {
            status: "succeeded",
            facts: [
              { key: "agent.completed", value: true },
              { key: "review.accepted", value: true },
            ],
          },
          102,
        ),
      /DAG_OUTPUT_FACT_PRODUCER_FORBIDDEN/,
    );
    assert.equal(store.listDagFacts(workId).length, 0);
    assert.equal(store.listDagEvidence(workId).length, 0);
    assert.equal(store.listDagArtifacts(workId).length, 0);
    assert.equal(store.listDagExecutions(workId)[0]?.state, "running");

    assert.throws(
      () =>
        store.reconcileDagNodeResult(
          running.nodeExecutionId,
          "worker",
          running.fence,
          { status: "succeeded", facts: [{ key: "unknown.agent.fact", value: true }] },
          103,
        ),
      /DAG_OUTPUT_FACT_CONTRACT_UNKNOWN/,
    );
    assert.throws(
      () =>
        store.reconcileDagNodeResult(
          running.nodeExecutionId,
          "worker",
          running.fence,
          { status: "succeeded", facts: [{ key: "agent.completed", value: "true" as any }] },
          104,
        ),
      /DAG_OUTPUT_FACT_VALUE_INVALID/,
    );
    assert.throws(
      () =>
        store.reconcileDagNodeResult(
          running.nodeExecutionId,
          "worker",
          running.fence,
          { status: "succeeded", facts: [{ key: "verification.completed", value: true }] },
          105,
        ),
      /DAG_OUTPUT_FACT_PRODUCER_FORBIDDEN/,
    );
    assert.throws(
      () =>
        store.reconcileDagNodeResult(
          running.nodeExecutionId,
          "worker",
          running.fence,
          {
            status: "succeeded",
            facts: [{ key: "agent.completed", value: true }],
            artifacts: [
              { artifactId: "report-1", type: "unregistered_report", ref: "artifact://report", subjectRevision: null },
            ],
          },
          106,
        ),
      /DAG_OUTPUT_ARTIFACT_CONTRACT_UNKNOWN/,
    );
    assert.equal(store.listDagFacts(workId).length, 0);
    assert.equal(store.listDagArtifacts(workId).length, 0);
    assert.equal(store.listDagExecutions(workId)[0]?.state, "running");

    const completed = store.reconcileDagNodeResult(
      running.nodeExecutionId,
      "worker",
      running.fence,
      {
        status: "succeeded",
        facts: [{ key: "agent.completed", value: true }],
        evidence: [
          {
            type: "expert_result",
            passed: true,
            subjectRevision: null,
            verifierIdentity: "team-skill-hub",
          },
        ],
      },
      107,
    );
    assert.equal(completed.state, "succeeded");
    assert.deepEqual(
      store.listDagFacts(workId).map((fact) => [fact.key, fact.value]),
      [["agent.completed", true]],
    );
    assert.deepEqual(
      store.listDagEvidence(workId).map((item) => [item.type, item.verifierIdentity]),
      [["expert_result", "team-skill-hub"]],
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subject-bound DAG facts become stale after subject changes while control facts remain global", () => {
  const { dir, store, workId } = setup();
  try {
    let work = store.getWorkInternal(workId);
    store.setCurrentSubjectRevision(workId, "a", "s", work.stateRevision, "subject-v1", 90);
    const input = store.getDagPlannerInput(workId);
    store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph: {
          nodes: [
            {
              id: "verify",
              kind: "verification",
              capability: "build",
              subject: "subject-v1",
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
          ],
          edges: [],
        },
      },
      100,
    );
    work = store.getWorkInternal(workId);
    const claimed = store.claimDagNode(workId, "a", "s", "verify", "worker", work.stateRevision, 1, 110, 1000);
    const running = store.startDagNodeExecution(claimed.nodeExecutionId, "worker", claimed.fence, 111);
    store.reconcileDagNodeResult(
      running.nodeExecutionId,
      "worker",
      running.fence,
      { status: "succeeded", facts: [{ key: "verification.stale", value: true }] },
      112,
    );
    let context = store.getDagContext(workId);
    assert.equal(evaluatePredicate({ kind: "fact", key: "verification.stale", equals: true }, context), true);

    work = store.getWorkInternal(workId);
    store.setCurrentSubjectRevision(workId, "a", "s", work.stateRevision, "subject-v2", 120);
    context = store.getDagContext(workId);
    assert.equal(evaluatePredicate({ kind: "fact", key: "verification.stale", equals: true }, context), "unknown");
    assert.equal(Object.hasOwn(context.facts, "verification.stale"), false);

    store.recordDagPlannerFailure(workId, "planner", "1", "manual", "digest", "PLANNER_OUTPUT_INVALID", 121, {
      stage: "graph_shape",
      outputDigest: "a".repeat(64),
      outputPreview: '{"nodes":[],"edges":[],"token":"[REDACTED]"}',
    });
    const failureDetail = store.listDagFacts(workId).find((fact) => fact.key === "planner.failure_detail");
    assert.deepEqual(failureDetail?.value, {
      stage: "graph_shape",
      outputDigest: "a".repeat(64),
      outputPreview: '{"nodes":[],"edges":[],"token":"[REDACTED]"}',
    });
    const failureEvent = store
      .listEvents(workId, 0, 100)
      .events.find((event) => event.eventType === "dag.planner_failed");
    assert.equal((failureEvent?.details as any)?.diagnostics?.stage, "graph_shape");
    work = store.getWorkInternal(workId);
    store.setCurrentSubjectRevision(workId, "a", "s", work.stateRevision, "subject-v3", 122);
    context = store.getDagContext(workId);
    assert.equal(Object.hasOwn(context.facts, "planner.failure"), true);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stale work-completion approval cannot keep its old DAG Fact current after a new Attempt", () => {
  const { dir, store, workId } = setup(true);
  try {
    let work = store.getWorkInternal(workId);
    work = store.setCurrentSubjectRevision(workId, "a", "s", work.stateRevision, "subject-v1", 10);
    const firstAttempt = store.createWorkAttempt(
      workId,
      "a",
      "s",
      work.stateRevision,
      {
        reason: "initial",
        expertId: "test",
        deploymentId: "test-deployment",
        deploymentConfigVersion: 1,
      },
      11,
    );
    work = store.getWorkInternal(workId);
    work = store.finishWorkAttempt(
      workId,
      firstAttempt.workAttemptId,
      "a",
      "s",
      work.stateRevision,
      "succeeded",
      "waiting_review",
      12,
    );
    store.recordApproval(
      workId,
      "a",
      "s",
      {
        expectedRevision: work.stateRevision,
        actor: "owner",
        role: "maintainer",
        approvalScope: "work_completion",
        subjectType: "workspace_revision",
        subjectRevision: "subject-v1",
        decision: "approved",
      },
      13,
    );

    const input = store.getDagPlannerInput(workId);
    const proposal = store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: input.frozen.dagRevision,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "planner",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "approval",
        graph: {
          nodes: [
            {
              id: "approval",
              kind: "approval",
              capability: "work_completion",
              subject: "subject-v1",
              resource: null,
              mutates: false,
              requirements: [],
            },
          ],
          edges: [],
        },
      },
      14,
    );
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));

    work = store.getWorkInternal(workId);
    const claimed = store.claimDagNode(
      workId,
      "a",
      "s",
      "approval",
      "worker",
      work.stateRevision,
      work.currentDagRevision,
      15,
      1000,
    );
    const running = store.startDagNodeExecution(claimed.nodeExecutionId, "worker", claimed.fence, 16);
    store.reconcileDagNodeResult(
      running.nodeExecutionId,
      "worker",
      running.fence,
      { status: "succeeded", facts: [{ key: "approval.work_completion", value: true }] },
      17,
    );
    const approvedContext = store.getDagContext(workId);
    assert.equal(
      evaluatePredicate({ kind: "fact", key: "approval.work_completion", equals: true }, approvedContext),
      true,
    );
    assert.equal(
      evaluatePredicate(
        { kind: "fact", key: "approval.work_completion", equals: true },
        approvedContext,
        [],
        undefined,
        "requirement_satisfaction",
      ),
      "unknown",
    );
    const scopedApprovalKey = "approval.work_completion.workspace_revision.approved";
    assert.equal(
      evaluatePredicate(
        { kind: "fact", key: scopedApprovalKey, equals: true },
        approvedContext,
        [],
        undefined,
        "requirement_satisfaction",
      ),
      true,
    );
    const scopedApprovalFact = approvedContext.factRecords?.find((item) => item.key === scopedApprovalKey);
    assert.ok(scopedApprovalFact?.requirementSemanticsDigest);
    assert.ok(scopedApprovalFact?.relevantPolicyDigest);
    const approvalFact = store.listDagFacts(workId).find((item) => item.key === "approval.work_completion")!;
    const originalResourceIdentity = approvalFact.resourceIdentity;
    const tamperedResourceIdentity = originalResourceIdentity === "repo:repo-a" ? "repo:repo-b" : "repo:tampered";
    const rawDb = new DatabaseSync(join(dir, "runtime.db"));
    try {
      rawDb
        .prepare("UPDATE work_dag_facts SET resource_identity=? WHERE fact_id=?")
        .run(tamperedResourceIdentity, approvalFact.factId);
      const tampered = store.getDagContext(workId);
      assert.equal(tampered.factRecords?.find((item) => item.factId === approvalFact.factId)?.stale, true);
    } finally {
      rawDb
        .prepare("UPDATE work_dag_facts SET resource_identity=? WHERE fact_id=?")
        .run(originalResourceIdentity, approvalFact.factId);
      rawDb.close();
    }

    work = store.getWorkInternal(workId);
    store.recordApproval(
      workId,
      "a",
      "s",
      {
        expectedRevision: work.stateRevision,
        actor: "owner",
        role: "maintainer",
        approvalScope: "work_completion",
        subjectType: "workspace_revision",
        subjectRevision: "subject-v1",
        decision: "rejected",
      },
      18,
    );
    assert.equal(store.listApprovals(workId).at(-1)?.decision, "rejected");
    assert.equal(store.listApprovals(workId).at(-1)?.stale, false);
    const rejectedContext = store.getDagContext(workId);
    assert.equal(
      evaluatePredicate({ kind: "fact", key: "approval.work_completion", equals: true }, rejectedContext),
      "unknown",
    );
    assert.equal(
      evaluatePredicate(
        { kind: "fact", key: "approval.work_completion.workspace_revision.approved", equals: true },
        rejectedContext,
        [],
        undefined,
        "requirement_satisfaction",
      ),
      "unknown",
    );

    work = store.getWorkInternal(workId);
    store.createWorkAttempt(
      workId,
      "a",
      "s",
      work.stateRevision,
      {
        reason: "initial",
        expertId: "test",
        deploymentId: "test-deployment",
        deploymentConfigVersion: 1,
      },
      19,
    );
    assert.equal(store.listApprovals(workId).at(-1)?.stale, true);
    assert.equal(
      evaluatePredicate({ kind: "fact", key: "approval.work_completion", equals: true }, store.getDagContext(workId)),
      "unknown",
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persisted DAG outputs must match their immutable source execution result", () => {
  const { dir, store, workId } = setup();
  try {
    const input = store.getDagPlannerInput(workId);
    const proposal = store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: input.frozen.dagRevision,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "planner",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "source-output-binding",
        graph: graph(["agent"]),
      },
      10,
    );
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));

    const current = store.getWorkInternal(workId);
    const claimed = store.claimDagNode(
      workId,
      "a",
      "s",
      "agent",
      "worker",
      current.stateRevision,
      current.currentDagRevision,
      11,
    );
    const running = store.startDagNodeExecution(claimed.nodeExecutionId, "worker", claimed.fence, 12);
    store.reconcileDagNodeResult(
      running.nodeExecutionId,
      "worker",
      running.fence,
      {
        status: "succeeded",
        facts: [{ key: "agent.completed", value: true }],
        evidence: [
          {
            type: "expert_result",
            passed: true,
            subjectRevision: null,
            resourceIdentity: null,
            verifierIdentity: "team-skill-hub",
          },
        ],
        artifacts: [
          {
            artifactId: "report-1",
            type: "report",
            ref: "artifact://report",
            subjectRevision: null,
            resourceIdentity: null,
          },
        ],
      },
      13,
    );

    const fact = store.listDagFacts(workId).find((item) => item.key === "agent.completed")!;
    const evidence = store.listDagEvidence(workId).find((item) => item.type === "expert_result")!;
    const artifact = store.listDagArtifacts(workId).find((item) => item.artifactId === "report-1")!;
    const assertOutputsCurrent = () => {
      const context = store.getDagContext(workId);
      assert.equal(context.factRecords?.find((item) => item.factId === fact.factId)?.stale, false);
      assert.equal(context.evidence.find((item) => item.type === "expert_result")?.stale, false);
      assert.equal(context.artifacts.find((item) => item.artifactId === artifact.artifactId)?.stale, false);
    };
    assertOutputsCurrent();

    const rawDb = new DatabaseSync(join(dir, "runtime.db"));
    try {
      rawDb.prepare("UPDATE work_dag_facts SET value_json=? WHERE fact_id=?").run("false", fact.factId);
      assert.equal(store.getDagContext(workId).factRecords?.find((item) => item.factId === fact.factId)?.stale, true);
      rawDb.prepare("UPDATE work_dag_facts SET value_json=? WHERE fact_id=?").run("true", fact.factId);

      rawDb.prepare("UPDATE work_dag_evidence SET passed=0 WHERE evidence_id=?").run(evidence.evidenceId);
      assert.equal(store.getDagContext(workId).evidence.find((item) => item.type === "expert_result")?.stale, true);
      rawDb.prepare("UPDATE work_dag_evidence SET passed=1 WHERE evidence_id=?").run(evidence.evidenceId);

      rawDb
        .prepare("UPDATE work_dag_artifacts SET artifact_ref=? WHERE artifact_id=?")
        .run("artifact://tampered", artifact.artifactId);
      assert.equal(
        store.getDagContext(workId).artifacts.find((item) => item.artifactId === artifact.artifactId)?.stale,
        true,
      );
    } finally {
      rawDb.prepare("UPDATE work_dag_facts SET value_json=? WHERE fact_id=?").run("true", fact.factId);
      rawDb.prepare("UPDATE work_dag_evidence SET passed=1 WHERE evidence_id=?").run(evidence.evidenceId);
      rawDb
        .prepare("UPDATE work_dag_artifacts SET artifact_ref=? WHERE artifact_id=?")
        .run("artifact://report", artifact.artifactId);
      rawDb.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy review, approval and publication rows do not become Dynamic DAG Facts without output bindings", () => {
  const { dir, store, workId } = setup();
  try {
    let work = store.getWorkInternal(workId);
    work = store.setCurrentSubjectRevision(workId, "a", "s", work.stateRevision, "subject-v1", 10);
    const attempt = store.createWorkAttempt(
      workId,
      "a",
      "s",
      work.stateRevision,
      {
        reason: "initial",
        expertId: "test",
        deploymentId: "test-deployment",
        deploymentConfigVersion: 1,
      },
      11,
    );
    work = store.getWorkInternal(workId);
    work = store.finishWorkAttempt(
      workId,
      attempt.workAttemptId,
      "a",
      "s",
      work.stateRevision,
      "succeeded",
      "waiting_review",
      12,
    );
    work = store.getWorkInternal(workId);
    store.submitReviewDecision(
      workId,
      "a",
      "s",
      {
        expectedRevision: work.stateRevision,
        subjectRevision: "subject-v1",
        decision: "accepted",
        actorPrincipalId: "legacy-reviewer",
      },
      13,
    );
    work = store.getWorkInternal(workId);
    store.recordApproval(
      workId,
      "a",
      "s",
      {
        expectedRevision: work.stateRevision,
        actor: "legacy-owner",
        role: "maintainer",
        approvalScope: "work_completion",
        subjectType: "workspace_revision",
        subjectRevision: "subject-v1",
        decision: "approved",
      },
      14,
    );
    store.recordEvidence(
      workId,
      "a",
      "s",
      {
        workAttemptId: attempt.workAttemptId,
        type: "publication",
        status: "passed",
        source: "worker_verified",
        subjectRevision: "subject-v1",
        artifactRef: "legacy-publication",
      },
      15,
    );
    store.recordEvidence(
      workId,
      "a",
      "s",
      {
        workAttemptId: attempt.workAttemptId,
        type: "pull_request",
        status: "passed",
        source: "worker_verified",
        subjectRevision: "subject-v1",
        artifactRef: "legacy-change-request",
      },
      16,
    );

    const context = store.getDagContext(workId);
    for (const [key, equals] of [
      ["review.accepted", true],
      ["approval.work_completion", true],
      ["publication.succeeded", true],
      ["change_request.created", true],
    ] as const) {
      assert.equal(evaluatePredicate({ kind: "fact", key, equals }, context), "unknown", key);
      assert.equal(Object.hasOwn(context.facts, key), false, key);
    }
    assert.equal(context.evidence.find((item) => item.type === "publication")?.stale, true);
    assert.equal(context.evidence.find((item) => item.type === "pull_request")?.stale, true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a newer non-matching resource Fact does not shadow the matching scoped projection", () => {
  const context = {
    subject: "work-composite",
    primaryResource: "repo:repo-a",
    resourceSubjects: {
      "repo:repo-a": "subject-a",
      "repo:repo-b": "subject-b",
    },
    facts: {},
    factRecords: [
      {
        key: "review.accepted",
        value: true,
        subject: "subject-a",
        resource: "repo:repo-a",
        stale: false,
        createdAt: 10,
      },
      {
        key: "review.accepted",
        value: false,
        subject: "subject-b",
        resource: "repo:repo-b",
        stale: false,
        createdAt: 20,
      },
    ],
    evidence: [],
    artifacts: [],
    blockers: [],
    cancelled: false,
  } as any;
  assert.equal(
    evaluatePredicate({ kind: "fact", key: "review.accepted", equals: true }, context, [], "repo:repo-a"),
    true,
  );
  assert.equal(
    evaluatePredicate({ kind: "fact", key: "review.accepted", equals: true }, context, [], "repo:repo-b"),
    false,
  );
});

test("an old unbound Fact row is retained for audit but cannot shadow a current bound output", () => {
  const { dir, store, workId } = setup();
  try {
    const input = store.getDagPlannerInput(workId);
    const proposal = store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: input.frozen.dagRevision,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "planner",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph: graph(["agent"]),
      },
      100,
    );
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));
    const work = store.getWorkInternal(workId);
    const claimed = store.claimDagNode(
      workId,
      "a",
      "s",
      "agent",
      "worker",
      work.stateRevision,
      work.currentDagRevision,
      101,
      1000,
    );
    const running = store.startDagNodeExecution(claimed.nodeExecutionId, "worker", claimed.fence, 102);
    store.reconcileDagNodeResult(
      running.nodeExecutionId,
      "worker",
      running.fence,
      { status: "succeeded", facts: [{ key: "agent.completed", value: true }] },
      103,
    );

    const legacyDb = new DatabaseSync(join(dir, "runtime.db"));
    legacyDb
      .prepare(
        "INSERT INTO work_dag_facts(fact_id,work_item_id,fact_key,value_json,subject_revision,resource_identity,source_execution_id,created_at) VALUES(?,?,?,?,?,?,?,?)",
      )
      .run("legacy-unbound-fact", workId, "agent.completed", JSON.stringify(false), null, null, "legacy-source", 999);
    legacyDb.close();

    const context = store.getDagContext(workId);
    const legacy = context.factRecords?.find((item) => item.factId === "legacy-unbound-fact");
    assert.ok(legacy);
    assert.equal(legacy.stale, true);
    assert.equal(
      store.listDagFacts(workId).some((item) => item.factId === "legacy-unbound-fact"),
      true,
    );
    assert.equal(evaluatePredicate({ kind: "fact", key: "agent.completed", equals: true }, context), true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("planner proposal frozen before a node claim becomes stale even when Work revision is unchanged", () => {
  const { dir, store, workId } = setup();
  try {
    let input = store.getDagPlannerInput(workId);
    store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph: graph(["a"]),
      },
      100,
    );
    const frozen = store.getDagPlannerInput(workId);
    const before = store.getWorkInternal(workId);
    store.claimDagNode(workId, "a", "s", "a", "worker", before.stateRevision, 1, 110, 1000);
    assert.equal(store.getWorkInternal(workId).stateRevision, before.stateRevision);
    const stale = store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: frozen.frozen.workRevision,
        expectedDagRevision: 1,
        expectedRequirementRevision: frozen.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: frozen.digest,
        reasonCode: "concurrent",
        graph: graph(["a"]),
      },
      120,
    );
    assert.equal(stale.status, "stale");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("platform cancellation can fence a running external side effect as outcome unknown", () => {
  const { dir, store, workId } = setup();
  try {
    const input = store.getDagPlannerInput(workId);
    store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph: graph(["a"]),
      },
      100,
    );
    let work = store.getWorkInternal(workId);
    let claim = store.claimDagNode(workId, "a", "s", "a", "owner", work.stateRevision, 1, 110, 1000);
    claim = store.startDagNodeExecution(claim.nodeExecutionId, "owner", claim.fence, 111);
    const unknown = store.markDagExecutionOutcomeUnknown(
      claim.nodeExecutionId,
      "publication:pub-1",
      "Work cancelled while remote push was in flight",
      112,
    );
    assert.equal(unknown.state, "external_outcome_unknown");
    assert.equal(unknown.result?.externalRef, "publication:pub-1");
    assert.ok(unknown.fence > claim.fence);
    assert.equal(unknown.claimOwner, null);
    assert.throws(
      () => store.reconcileDagNodeResult(claim.nodeExecutionId, "owner", claim.fence, { status: "succeeded" }, 113),
      /DAG_RESULT_CONFLICT|STALE_DAG_EXECUTION_CLAIM/,
    );
    const late = store.listDagLateResults(workId);
    assert.equal(late.length, 1);
    assert.equal(late[0]?.nodeExecutionId, claim.nodeExecutionId);
    assert.equal(late[0]?.ownerId, "owner");
    assert.equal(late[0]?.fence, claim.fence);
    assert.equal(late[0]?.disposition, "rejected_terminal_conflict");
    assert.match(late[0]?.resultDigest ?? "", /^[a-f0-9]{64}$/);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("external outcome unknown blocks dependent claims and running nodes cannot be superseded", () => {
  const { dir, store, workId } = setup();
  try {
    let input = store.getDagPlannerInput(workId);
    store.submitDagProposal({
      workItemId: workId,
      principalId: "a",
      scope: "s",
      expectedWorkRevision: input.frozen.workRevision,
      expectedDagRevision: 0,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "p",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "initial",
      graph: graph(["a", "b"]),
    });
    let work = store.getWorkInternal(workId);
    const claim = store.claimDagNode(workId, "a", "s", "a", "worker", work.stateRevision, 1, 100, 1000);
    const running = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 101);
    store.reconcileDagNodeResult(
      claim.nodeExecutionId,
      "worker",
      running.fence,
      { status: "external_outcome_unknown", externalRef: "x" },
      102,
    );
    work = store.getWorkInternal(workId);
    assert.throws(
      () => store.claimDagNode(workId, "a", "s", "b", "worker", work.stateRevision, 1, 103, 1000),
      /DAG_NODE_NOT_READY/,
    );

    store.resolveUnknownDagExecution(claim.nodeExecutionId, "failed", "operator evidence", 104);
    input = store.getDagPlannerInput(workId);
    const proposal = store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 1,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "failure",
        graph: graph(["recovery"]),
      },
      105,
    );
    assert.equal(proposal.status, "accepted");
    assert.equal(store.listDagExecutions(workId).find((e) => e.nodeId === "b")?.state, "superseded");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
