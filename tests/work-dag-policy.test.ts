import assert from "node:assert/strict";
import { test } from "node:test";
import { genericDagPolicyContext, workDagPolicyContextDigest } from "../src/expert-platform/work-dag-policy-context.js";
import { resolveWorkPolicySnapshot, type WorkPolicyInput } from "../src/expert-platform/work-dag-runtime-policy.js";
import { type DagGraph, type DagNode } from "../src/expert-platform/work-dag.js";
import { createWorkDagOutputContractSnapshot } from "../src/expert-platform/work-dag-output-contracts.js";
import {
  validateDagProposal,
  plannerInputDigest,
  classifyReplanBoundary,
  detectPlanDeadlock,
} from "../src/expert-platform/work-dag-policy.js";

function policyFixture(
  mode: "readonly" | "code_change",
  options: { requiredEvidence?: string[]; policy?: WorkPolicyInput } = {},
) {
  const workspaceMutationAuthorization = mode === "code_change" ? ("allowed" as const) : ("forbidden" as const);
  const policy: WorkPolicyInput =
    mode === "code_change"
      ? {
          requiredEvidence: options.requiredEvidence ?? [],
          reviewRequired: true,
          publication: { required: true, approvalRequired: false },
          changeRequestRequired: true,
          ...options.policy,
        }
      : {
          requiredEvidence: options.requiredEvidence ?? [],
          reviewRequired: false,
          ...options.policy,
        };
  const snapshot = resolveWorkPolicySnapshot({
    workspaceMutationAuthorization,
    policy,
  });
  const policyContext = genericDagPolicyContext({
    workspaceMutationAuthorization,
    dagRuntimePolicy: snapshot.dagRuntimePolicy,
    lifecyclePolicy: snapshot.lifecyclePolicy,
  });
  return {
    snapshot,
    obligations: snapshot.pinnedPolicyObligations,
    policyContext,
  };
}
const node = (id: string, kind: DagNode["kind"], mutates = false): DagNode => ({
  id,
  kind,
  capability: kind,
  subject: "s",
  resource: "workspace",
  mutates,
  requirements: [],
});

test("dynamic validator uses explicit PolicyContext mutation constraint instead of inferring deny from missing obligations", () => {
  const mutating: DagGraph = {
    nodes: [{ ...node("change", "agent", true), capability: "repair", resource: "workspace" }],
    edges: [],
  };
  const baseContext = genericDagPolicyContext({ workspaceMutationAuthorization: "forbidden" });
  assert.equal(
    validateDagProposal(mutating, [], {
      outstandingOnly: true,
      policyContext: {
        ...baseContext,
        executionConstraints: { workspaceMutation: "unspecified" },
      },
      reasonCode: "initial",
    }).codes.includes("PLAN_WORKSPACE_WRITE_NOT_ALLOWED"),
    false,
  );
  assert.equal(
    validateDagProposal(mutating, [], {
      outstandingOnly: true,
      policyContext: {
        ...baseContext,
        executionConstraints: { workspaceMutation: "forbidden" },
      },
      reasonCode: "initial",
    }).codes.includes("PLAN_WORKSPACE_WRITE_NOT_ALLOWED"),
    true,
  );
});

test("explicit user authorization forbids mutating DAG nodes in addition to organization policy", () => {
  const mutating: DagGraph = {
    nodes: [{ ...node("change", "agent", true), capability: "repair", resource: "workspace" }],
    edges: [],
  };
  const baseContext = genericDagPolicyContext({ workspaceMutationAuthorization: "allowed" });
  const policyContext = {
    ...baseContext,
    executionConstraints: {
      ...baseContext.executionConstraints!,
      userWorkspaceMutationAuthorization: "forbidden" as const,
    },
  };
  assert.ok(
    validateDagProposal(mutating, [], {
      outstandingOnly: true,
      policyContext,
      reasonCode: "initial",
    }).codes.includes("PLAN_WORKSPACE_WRITE_NOT_ALLOWED"),
  );
});

test("validator preserves the concrete routing issue alongside the generic executor capability gate", () => {
  const baseContext = genericDagPolicyContext({ workspaceMutationAuthorization: "forbidden" });
  const withRoutingIssue = { ...baseContext, routingIssue: "EXPERT_NOT_FOUND" };
  const policyContext = {
    ...withRoutingIssue,
    digest: workDagPolicyContextDigest(withRoutingIssue),
  };
  const graph: DagGraph = {
    nodes: [node("agent", "agent")],
    edges: [],
  };

  const result = validateDagProposal(graph, [], { policyContext });

  assert.equal(result.accepted, false);
  assert.ok(result.codes.includes("PLAN_EXECUTOR_CAPABILITY_UNAVAILABLE"));
  assert.equal(result.routingIssue, "EXPERT_NOT_FOUND");

  const invalidGraph: DagGraph = {
    nodes: [node("agent", "agent")],
    edges: [{ from: "agent", to: "missing-node" }],
  };
  const invalidResult = validateDagProposal(invalidGraph, [], { policyContext });

  assert.equal(invalidResult.accepted, false);
  assert.ok(invalidResult.codes.includes("PLAN_INVALID_GRAPH"));
  assert.equal(invalidResult.routingIssue, "EXPERT_NOT_FOUND");
});

test("validator requires reachable contract-authorized producers for node and edge predicates", () => {
  const policyContext = genericDagPolicyContext({ workspaceMutationAuthorization: "allowed" });
  const producer = {
    ...node("producer", "agent", true),
    capability: "code_change",
    resource: "repo:repo",
    subject: null,
  };
  const consumer = {
    ...node("consumer", "verification"),
    capability: "unit_test",
    resource: "repo:repo",
    requirements: [{ kind: "fact" as const, key: "workspace.changed", equals: true }],
  };
  const contractGraph: DagGraph = { nodes: [producer], edges: [] };
  const outputContracts = createWorkDagOutputContractSnapshot({ graph: contractGraph });
  const contract = outputContracts.facts["workspace.changed"]!;
  const validFactRecord = {
    factId: "fact:workspace-changed",
    key: "workspace.changed",
    value: true,
    subject: "subject:repo",
    resource: "repo:repo",
    sourceExecutionId: "execution:producer",
    contractVersion: outputContracts.version,
    contractDigest: contract.digest,
    stale: false,
  };
  const validate = (
    graph: DagGraph,
    options: { factRecords?: (typeof validFactRecord)[]; facts?: Record<string, boolean> } = {},
  ) =>
    validateDagProposal(graph, [], {
      outstandingOnly: true,
      policyContext,
      outputContracts,
      runtime: {
        subject: "subject:repo",
        primaryResource: "repo:repo",
        resourceSubjects: { "repo:repo": "subject:repo" },
        facts: options.facts ?? {},
        factRecords: options.factRecords ?? [],
        evidence: [],
        artifacts: [],
        blockers: [],
        cancelled: false,
        outputContracts,
      },
      executions: [],
    });

  assert.equal(
    validate({ nodes: [{ ...producer, requirements: [consumer.requirements[0]!] }], edges: [] }).accepted,
    false,
    "a node cannot depend on its own output",
  );
  assert.equal(
    validate({ nodes: [consumer, producer], edges: [{ from: "consumer", to: "producer" }] }).accepted,
    false,
    "a downstream producer cannot satisfy an upstream node requirement",
  );
  assert.equal(
    validate({ nodes: [producer, consumer], edges: [{ from: "producer", to: "consumer" }] }).accepted,
    true,
    "a reachable upstream producer with the right resource and contract is valid",
  );
  assert.equal(
    validate({ nodes: [consumer], edges: [] }, { factRecords: [validFactRecord] }).accepted,
    true,
    "a current persisted fact can satisfy the predicate without a new producer",
  );
  assert.equal(
    validate({
      nodes: [{ ...consumer, requirements: [{ kind: "fact", key: "unregistered.fact", equals: true }] }],
      edges: [],
    }).accepted,
    false,
    "unregistered predicate keys are not accepted",
  );
  assert.equal(
    validate({
      nodes: [{ ...producer, resource: "repo:other" }, consumer],
      edges: [{ from: "producer", to: "consumer" }],
    }).accepted,
    false,
    "a producer from another repository cannot satisfy this resource predicate",
  );
  assert.equal(
    validate({
      nodes: [producer, { ...consumer, requirements: [] }],
      edges: [
        { from: "producer", to: "consumer", predicate: { kind: "fact", key: "workspace.changed", equals: true } },
      ],
    }).accepted,
    true,
    "an edge may consume an authorized output from its predecessor",
  );
  assert.equal(
    validate({
      nodes: [consumer, producer],
      edges: [
        { from: "consumer", to: "producer", predicate: { kind: "fact", key: "workspace.changed", equals: true } },
      ],
    }).accepted,
    false,
    "an edge cannot depend on a downstream producer",
  );
});

test("validator requires satisfaction path for unresolved conditions unless an agent replan boundary defers it", () => {
  const graph: DagGraph = {
    nodes: [
      {
        ...node("condition-agent", "agent", true),
        capability: "code_change",
        subject: null,
        resource: "workspace",
      },
    ],
    edges: [],
  };
  const obligations = [
    {
      id: "conditional-build",
      condition: { kind: "fact" as const, key: "workspace.changed", equals: true },
      satisfaction: { kind: "evidence" as const, type: "build" },
    },
  ];
  const noReplanPolicy = genericDagPolicyContext({
    workspaceMutationAuthorization: "allowed",
    dagRuntimePolicy: { schemaVersion: 1, maxReplans: 5, replanPolicy: ["on_failure"] },
  });
  noReplanPolicy.verificationStepContracts = [
    { stepId: "build", evidenceType: "build", timeoutMs: 30_000, inputDigest: "a".repeat(64) },
  ];
  noReplanPolicy.digest = workDagPolicyContextDigest(noReplanPolicy);
  const noReplanContracts = createWorkDagOutputContractSnapshot({
    graph,
    policyContext: noReplanPolicy,
    obligations,
    policyRequiredEvidence: ["build"],
  });
  const runtime = {
    subject: "subject",
    primaryResource: null,
    facts: {},
    factRecords: [],
    evidence: [],
    artifacts: [],
    blockers: [],
    cancelled: false,
    outputContracts: noReplanContracts,
  };
  const noReplan = validateDagProposal(graph, obligations, {
    outstandingOnly: true,
    policyContext: noReplanPolicy,
    outputContracts: noReplanContracts,
    runtime,
  });
  assert.ok(noReplan.codes.includes("PLAN_MISSING_REQUIRED_EVIDENCE_PATH"));

  const replanPolicy = genericDagPolicyContext({
    workspaceMutationAuthorization: "allowed",
    dagRuntimePolicy: { schemaVersion: 1, maxReplans: 5, replanPolicy: ["always_after_agent_turn"] },
  });
  replanPolicy.verificationStepContracts = [
    { stepId: "build", evidenceType: "build", timeoutMs: 30_000, inputDigest: "a".repeat(64) },
  ];
  replanPolicy.digest = workDagPolicyContextDigest(replanPolicy);
  const replanContracts = createWorkDagOutputContractSnapshot({
    graph,
    policyContext: replanPolicy,
    obligations,
    policyRequiredEvidence: ["build"],
  });
  const replan = validateDagProposal(graph, obligations, {
    outstandingOnly: true,
    policyContext: replanPolicy,
    outputContracts: replanContracts,
    runtime: { ...runtime, outputContracts: replanContracts },
  });
  assert.equal(replan.accepted, true, replan.codes.join(", "));
});

test("validator preserves review-before-publication for unresolved conditional review obligations", () => {
  const graph: DagGraph = {
    nodes: [
      { ...node("condition-agent", "agent", true), capability: "code_change", subject: null, resource: "workspace" },
      { ...node("review", "review"), capability: "review", subject: null, resource: "workspace" },
      { ...node("prepare", "publication"), capability: "prepare", subject: null, resource: "workspace" },
      { ...node("push", "publication"), capability: "push", subject: null, resource: "workspace" },
    ],
    edges: [{ from: "prepare", to: "push" }],
  };
  const obligations = [
    {
      id: "review-if-changed",
      condition: { kind: "fact" as const, key: "workspace.changed", equals: true },
      satisfaction: { kind: "fact" as const, key: "review.accepted", equals: true },
    },
  ];
  const policyContext = genericDagPolicyContext({
    workspaceMutationAuthorization: "allowed",
    dagRuntimePolicy: { schemaVersion: 1, maxReplans: 5, replanPolicy: ["on_failure"] },
  });
  const outputContracts = createWorkDagOutputContractSnapshot({ graph, policyContext, obligations });
  const runtime = {
    subject: "subject",
    primaryResource: null,
    facts: {},
    factRecords: [],
    evidence: [],
    artifacts: [],
    blockers: [],
    cancelled: false,
    outputContracts,
  };
  const result = validateDagProposal(graph, obligations, {
    outstandingOnly: true,
    policyContext,
    outputContracts,
    runtime,
  });
  assert.ok(result.codes.includes("PLAN_PUBLICATION_WITHOUT_REVIEW"));
});

test("validator requires a producer path for an unknown condition even when satisfaction is already true", () => {
  const policyContext = genericDagPolicyContext({ workspaceMutationAuthorization: "allowed" });
  const producer = {
    ...node("condition-producer", "agent", true),
    capability: "code_change",
    resource: "workspace",
    subject: null,
  };
  const outputContracts = createWorkDagOutputContractSnapshot({ graph: { nodes: [producer], edges: [] } });
  const obligations = [
    {
      id: "conditional-review",
      condition: { kind: "fact" as const, key: "workspace.changed", equals: true },
      satisfaction: { kind: "always" as const },
    },
  ];
  const graph: DagGraph = { nodes: [], edges: [] };
  const result = validateDagProposal(graph, obligations, {
    outstandingOnly: true,
    policyContext,
    outputContracts,
    runtime: {
      subject: "subject",
      primaryResource: null,
      facts: {},
      factRecords: [],
      evidence: [],
      artifacts: [],
      blockers: [],
      cancelled: false,
      outputContracts,
    },
    executions: [],
  });
  assert.equal(result.accepted, false);
  assert.ok(result.codes.includes("PLAN_MISSING_REQUIRED_OBLIGATION_PATH"));
});

test("policy validator rejects writable plans under readonly policy", () => {
  const policyContext = genericDagPolicyContext({ workspaceMutationAuthorization: "forbidden" });
  const graph: DagGraph = { nodes: [node("modify", "agent", true)], edges: [] };
  assert.deepEqual(validateDagProposal(graph, [], { policyContext }).codes, ["PLAN_WORKSPACE_WRITE_NOT_ALLOWED"]);
});

test("mutating agents cannot bypass readonly policy by naming a fake resource", () => {
  const readonlyPolicyContext = genericDagPolicyContext({ workspaceMutationAuthorization: "forbidden" });
  const fakeResource: DagGraph = {
    nodes: [{ ...node("agent", "agent", true), resource: "planner-fake-workspace" }],
    edges: [],
  };
  assert.ok(
    validateDagProposal(fakeResource, [], { policyContext: readonlyPolicyContext }).codes.includes(
      "PLAN_WORKSPACE_WRITE_NOT_ALLOWED",
    ),
  );

  const readonlyAgent: DagGraph = {
    nodes: [{ ...node("agent", "agent", false), resource: "workspace" }],
    edges: [],
  };
  assert.equal(
    validateDagProposal(readonlyAgent, [], { policyContext: readonlyPolicyContext }).codes.includes(
      "PLAN_WORKSPACE_WRITE_NOT_ALLOWED",
    ),
    false,
  );
});

test("policy validator proves mandatory evidence and review/publication path exists", () => {
  const { obligations, policyContext } = policyFixture("code_change", {
    requiredEvidence: ["build", "unit_test"],
    policy: { dagRuntimePolicy: { maxReplans: 5, replanPolicy: ["manual"] } },
  });
  const graph: DagGraph = {
    nodes: [
      { ...node("agent", "agent", true), resource: "workspace" },
      { ...node("build", "verification"), capability: "build" },
      { ...node("unit", "verification"), capability: "unit_test" },
      node("review", "review"),
      { ...node("prepare", "publication"), capability: "prepare" },
      { ...node("push", "publication"), capability: "push" },
      { ...node("cr", "change_request"), capability: "create" },
    ],
    edges: [
      { from: "agent", to: "build" },
      { from: "build", to: "unit" },
      { from: "unit", to: "review" },
      { from: "review", to: "prepare" },
      { from: "prepare", to: "push" },
      { from: "push", to: "cr" },
    ],
  };
  assert.deepEqual(validateDagProposal(graph, obligations, { policyContext }).codes, []);
  assert.ok(
    validateDagProposal(
      {
        nodes: graph.nodes.filter((n) => n.id !== "unit"),
        edges: graph.edges.filter((e) => e.from !== "unit" && e.to !== "unit"),
      },
      obligations,
      { policyContext },
    ).codes.includes("PLAN_MISSING_REQUIRED_EVIDENCE_PATH"),
  );
  assert.ok(
    validateDagProposal(
      {
        nodes: graph.nodes.filter((n) => n.id !== "review"),
        edges: graph.edges.filter((e) => e.from !== "review" && e.to !== "review"),
      },
      obligations,
      { policyContext },
    ).codes.includes("PLAN_PUBLICATION_WITHOUT_REVIEW"),
  );

  const wrongCr: DagGraph = {
    nodes: [
      node("review", "review"),
      { ...node("prepare", "publication"), capability: "prepare" },
      { ...node("cr", "change_request"), capability: "create" },
    ],
    edges: [
      { from: "review", to: "prepare" },
      { from: "prepare", to: "cr" },
    ],
  };
  assert.ok(
    validateDagProposal(wrongCr, obligations, { policyContext }).codes.includes(
      "PLAN_CHANGE_REQUEST_WITHOUT_PUBLICATION",
    ),
  );
});
test("publication approval policy requires prepare -> approval -> push ordering", () => {
  const { obligations, policyContext } = policyFixture("code_change", {
    requiredEvidence: [],
    policy: {
      publication: { required: true, approvalRequired: true },
      requiredApprovals: [{ scope: "publish_work_branch", subjectType: "publication_artifact" }],
      dagRuntimePolicy: { maxReplans: 5, replanPolicy: ["manual"] },
    },
  });
  const good: DagGraph = {
    nodes: [
      node("review", "review"),
      { ...node("prepare", "publication"), capability: "prepare" },
      { ...node("approval", "approval"), capability: "publish_work_branch" },
      { ...node("push", "publication"), capability: "push" },
      { ...node("cr", "change_request"), capability: "create" },
    ],
    edges: [
      { from: "review", to: "prepare" },
      { from: "prepare", to: "approval" },
      { from: "approval", to: "push" },
      { from: "push", to: "cr" },
    ],
  };
  assert.deepEqual(validateDagProposal(good, obligations, { policyContext }).codes, []);
  const noApproval = {
    nodes: good.nodes.filter((n) => n.id !== "approval"),
    edges: [
      { from: "review", to: "prepare" },
      { from: "prepare", to: "push" },
      { from: "push", to: "cr" },
    ],
  };
  assert.ok(
    validateDagProposal(noApproval, obligations, { policyContext }).codes.includes("PLAN_PUBLICATION_WITHOUT_APPROVAL"),
  );
  const approvalBeforePrepare = {
    nodes: good.nodes,
    edges: [
      { from: "review", to: "approval" },
      { from: "approval", to: "prepare" },
      { from: "prepare", to: "push" },
      { from: "push", to: "cr" },
    ],
  };
  assert.ok(
    validateDagProposal(approvalBeforePrepare, obligations, { policyContext }).codes.includes(
      "PLAN_APPROVAL_WITHOUT_PREPARED_PUBLICATION",
    ),
  );
});

test("unrequested approval nodes are rejected while declared satisfied approvals remain valid across replan", () => {
  const withoutApproval = policyFixture("code_change", {
    requiredEvidence: [],
    policy: {
      publication: { required: true, approvalRequired: false },
      dagRuntimePolicy: { maxReplans: 5, replanPolicy: ["manual"] },
    },
  });
  const unrequestedGraph = {
    nodes: [
      node("agent", "agent", true),
      node("review", "review"),
      { ...node("approve", "approval"), capability: "work_completion" },
      { ...node("prepare", "publication"), capability: "prepare" },
      { ...node("push", "publication"), capability: "push" },
      { ...node("cr", "change_request"), capability: "create" },
    ],
    edges: [
      { from: "agent", to: "review" },
      { from: "review", to: "approve" },
      { from: "approve", to: "prepare" },
      { from: "prepare", to: "push" },
      { from: "push", to: "cr" },
    ],
  };
  assert.ok(
    validateDagProposal(unrequestedGraph, withoutApproval.obligations, {
      policyContext: withoutApproval.policyContext,
    }).codes.includes("PLAN_UNREQUESTED_APPROVAL"),
  );

  const withDeclaredApproval = policyFixture("code_change", {
    requiredEvidence: [],
    policy: {
      publication: { required: true, approvalRequired: false },
      requiredApprovals: [{ scope: "work_completion", subjectType: "workspace_revision" }],
      dagRuntimePolicy: { maxReplans: 5, replanPolicy: ["manual"] },
    },
  });
  const satisfiedResult = validateDagProposal(unrequestedGraph, withDeclaredApproval.obligations, {
    outstandingOnly: true,
    policyContext: withDeclaredApproval.policyContext,
    runtime: {
      subject: "s1",
      facts: { "approval.work_completion.workspace_revision.approved": true },
      factRecords: [
        {
          key: "approval.work_completion.workspace_revision.approved",
          value: true,
          subject: "s1",
          stale: false,
        },
      ],
      evidence: [],
      artifacts: [],
      blockers: [],
      cancelled: false,
    },
  });
  assert.ok(!satisfiedResult.codes.includes("PLAN_UNREQUESTED_APPROVAL"));
});

test("verification node capability must match declared evidenceType rather than step id alias", () => {
  const { obligations, policyContext } = policyFixture("code_change", {
    requiredEvidence: ["unit_test"],
    policy: {
      publication: { required: false, approvalRequired: false },
      dagRuntimePolicy: { maxReplans: 5, replanPolicy: ["manual"] },
      verificationSteps: [
        {
          id: "unit-test",
          type: "command",
          argv: ["sh", "-lc", "echo ok"],
          timeoutMs: 60_000,
          evidenceType: "unit_test",
        },
      ],
    },
  });
  const baseContext = {
    ...policyContext,
    verificationSteps: [
      {
        id: "unit-test",
        type: "command" as const,
        argv: ["sh", "-lc", "echo ok"],
        timeoutMs: 60_000,
        evidenceType: "unit_test",
      },
    ],
  };
  const badGraph = {
    nodes: [node("agent", "agent", true), { ...node("verify", "verification"), capability: "unit-test" }],
    edges: [{ from: "agent", to: "verify" }],
  };
  const badResult = validateDagProposal(badGraph, obligations, { policyContext: baseContext });
  assert.ok(badResult.codes.includes("PLAN_EXECUTOR_CAPABILITY_UNAVAILABLE"));
  assert.ok(badResult.codes.includes("PLAN_REPOSITORY_CAPABILITY_UNAVAILABLE"));

  const goodGraph = {
    nodes: [node("agent", "agent", true), { ...node("verify", "verification"), capability: "unit_test" }],
    edges: [{ from: "agent", to: "verify" }],
  };
  const goodResult = validateDagProposal(goodGraph, obligations, { policyContext: baseContext });
  assert.ok(!goodResult.codes.includes("PLAN_EXECUTOR_CAPABILITY_UNAVAILABLE"));
  assert.ok(!goodResult.codes.includes("PLAN_REPOSITORY_CAPABILITY_UNAVAILABLE"));
});

test("parallel mutation of the same writable resource is rejected unless ordered", () => {
  const policyContext = genericDagPolicyContext({ workspaceMutationAuthorization: "allowed" });
  const left = { ...node("left", "agent", true), resource: "workspace" };
  const right = { ...node("right", "agent", true), resource: "workspace" };
  const parallel: DagGraph = { nodes: [left, right], edges: [] };
  assert.ok(validateDagProposal(parallel, [], { policyContext }).codes.includes("PLAN_PARALLEL_WRITE_CONFLICT"));
  const serial: DagGraph = { nodes: [left, right], edges: [{ from: "left", to: "right" }] };
  assert.equal(
    validateDagProposal(serial, [], { policyContext }).codes.includes("PLAN_PARALLEL_WRITE_CONFLICT"),
    false,
  );
});

test("outstanding-only validation does not require already satisfied policy paths", () => {
  const policyContext = genericDagPolicyContext({ workspaceMutationAuthorization: "allowed" });
  assert.deepEqual(
    validateDagProposal({ nodes: [], edges: [] }, [], { outstandingOnly: true, policyContext }).codes,
    [],
  );
  const outstanding = [
    {
      id: "policy:publication_succeeded",
      condition: { kind: "always" as const },
      satisfaction: { kind: "fact" as const, key: "publication.succeeded", equals: true },
    },
  ];
  assert.ok(
    validateDagProposal({ nodes: [], edges: [] }, outstanding, { outstandingOnly: true, policyContext }).codes.includes(
      "PLAN_PUBLICATION_PATH_MISSING",
    ),
  );
});

test("user obligations can only strengthen a plan and must have a production path", () => {
  const policyContext = genericDagPolicyContext({ workspaceMutationAuthorization: "forbidden" });
  const graph: DagGraph = { nodes: [{ ...node("ctest", "verification"), capability: "ctest" }], edges: [] };
  const obligations = [
    {
      id: "user:ctest",
      condition: { kind: "always" as const },
      satisfaction: { kind: "evidence" as const, type: "ctest" },
    },
  ];
  assert.deepEqual(validateDagProposal(graph, obligations, { policyContext }).codes, []);
  assert.ok(
    validateDagProposal({ nodes: [], edges: [] }, obligations, { policyContext }).codes.includes(
      "PLAN_MISSING_REQUIRED_EVIDENCE_PATH",
    ),
  );
});

test("validator fails closed when an outstanding required fact or artifact has no known producer", () => {
  const policyContext = genericDagPolicyContext({ workspaceMutationAuthorization: "forbidden" });
  const agentGraph: DagGraph = {
    nodes: [{ ...node("agent", "agent"), capability: "analysis", subject: null }],
    edges: [],
  };
  const unknownFact = [
    {
      id: "user:custom-fact",
      condition: { kind: "always" as const },
      satisfaction: { kind: "fact" as const, key: "custom.ready", equals: true },
    },
  ];
  assert.ok(
    validateDagProposal(agentGraph, unknownFact, { outstandingOnly: true, policyContext }).codes.includes(
      "PLAN_MISSING_REQUIRED_OBLIGATION_PATH",
    ),
  );

  const unknownArtifact = [
    {
      id: "user:custom-artifact",
      condition: { kind: "always" as const },
      satisfaction: { kind: "artifact" as const, type: "custom_bundle" },
    },
  ];
  assert.ok(
    validateDagProposal(agentGraph, unknownArtifact, { outstandingOnly: true, policyContext }).codes.includes(
      "PLAN_MISSING_REQUIRED_OBLIGATION_PATH",
    ),
  );
});

test("validator recognizes deterministic producers for platform facts and artifacts", () => {
  const policyContext = genericDagPolicyContext({ workspaceMutationAuthorization: "forbidden" });
  const graph: DagGraph = {
    nodes: [
      { ...node("agent", "agent"), capability: "analysis", subject: null },
      node("review", "review"),
      { ...node("prepare", "publication"), capability: "prepare" },
      { ...node("push", "publication"), capability: "push" },
      { ...node("cr", "change_request"), capability: "create" },
    ],
    edges: [
      { from: "agent", to: "review" },
      { from: "review", to: "prepare" },
      { from: "prepare", to: "push" },
      { from: "push", to: "cr" },
    ],
  };
  const obligations = [
    {
      id: "agent",
      condition: { kind: "always" as const },
      satisfaction: { kind: "fact" as const, key: "agent.completed", equals: true },
    },
    {
      id: "commit",
      condition: { kind: "always" as const },
      satisfaction: { kind: "artifact" as const, type: "git_commit" },
    },
    {
      id: "cr-artifact",
      condition: { kind: "always" as const },
      satisfaction: { kind: "artifact" as const, type: "change_request" },
    },
  ];
  assert.equal(
    validateDagProposal(graph, obligations, { outstandingOnly: true, policyContext }).codes.includes(
      "PLAN_MISSING_REQUIRED_OBLIGATION_PATH",
    ),
    false,
  );
});

test("agent-only partial revision is legal only with mandatory after-agent replanning", () => {
  const graph: DagGraph = { nodes: [{ ...node("agent", "agent"), capability: "analysis", subject: null }], edges: [] };
  const obligations = [
    {
      id: "unit",
      condition: { kind: "always" as const },
      satisfaction: { kind: "evidence" as const, type: "unit_test" },
    },
  ];
  const strictPolicy = genericDagPolicyContext({
    workspaceMutationAuthorization: "forbidden",
    dagRuntimePolicy: { schemaVersion: 1, maxReplans: 5, replanPolicy: ["manual"] },
  });
  assert.ok(
    validateDagProposal(graph, obligations, { policyContext: strictPolicy }).codes.includes(
      "PLAN_MISSING_REQUIRED_EVIDENCE_PATH",
    ),
  );
  const dynamicPolicy = genericDagPolicyContext({
    workspaceMutationAuthorization: "forbidden",
    dagRuntimePolicy: { schemaVersion: 1, maxReplans: 5, replanPolicy: ["always_after_agent_turn"] },
  });
  assert.deepEqual(validateDagProposal(graph, obligations, { policyContext: dynamicPolicy }).codes, []);
});

test("initial conditional review may stage unconditional obligations for the guaranteed deadlock replan", () => {
  const policyContext = genericDagPolicyContext({
    workspaceMutationAuthorization: "allowed",
    dagRuntimePolicy: { schemaVersion: 1, maxReplans: 5, replanPolicy: ["on_failure", "on_review_rework"] },
  });
  const graph: DagGraph = {
    nodes: [{ ...node("review", "review"), capability: "review", subject: null, resource: "workspace" }],
    edges: [],
  };
  const obligations = [
    {
      id: "review",
      condition: { kind: "always" as const },
      satisfaction: { kind: "fact" as const, key: "review.accepted", equals: true },
    },
    {
      id: "ctest-even-without-changes",
      condition: { kind: "always" as const },
      satisfaction: { kind: "evidence" as const, type: "ctest" },
    },
    {
      id: "build-if-changed",
      condition: { kind: "fact" as const, key: "workspace.changed", equals: true },
      satisfaction: { kind: "evidence" as const, type: "build" },
    },
  ];

  assert.deepEqual(
    validateDagProposal(graph, obligations, { outstandingOnly: true, policyContext, reasonCode: "initial" }).codes,
    [],
  );
});

test("evidence consumers never count as producers for required evidence", () => {
  const { obligations, policyContext } = policyFixture("readonly", {
    requiredEvidence: ["ctest"],
    policy: { dagRuntimePolicy: { maxReplans: 5, replanPolicy: ["manual"] } },
  });
  const graph: DagGraph = {
    nodes: [
      {
        ...node("wait-for-ctest", "wait"),
        capability: "after_ctest",
        requirements: [{ kind: "evidence", type: "ctest" }],
      },
    ],
    edges: [],
  };
  const result = validateDagProposal(graph, obligations, { policyContext });
  assert.equal(result.accepted, false);
  assert.ok(result.codes.includes("PLAN_MISSING_REQUIRED_EVIDENCE_PATH"));
});

test("policy validator rejects executor and repository capabilities unavailable in pinned policy context", () => {
  const policyContext = {
    organization: {
      ref: "organization:default@1",
      digest: "org-digest",
      allowedNodeKinds: ["agent", "verification", "review", "approval", "publication", "change_request", "wait"],
    },
    repository: {
      repositoryId: "repo",
      policyDigest: "repo-digest",
      verificationCapabilities: ["build"],
      publicationPermissions: ["prepare-commit"],
    },
    deployment: {
      deploymentId: "dep",
      configVersion: 1,
      expertId: "expert",
      runtimeProfile: "claude-workspace-write",
      digest: "dep-digest",
    },
    executorCapabilities: {
      agent: ["analysis", "repair"],
      verification: ["build"],
      review: ["review"],
      approval: ["work_completion", "publish_work_branch"],
      publication: ["prepare"],
      change_request: [],
      wait: ["*"],
    },
    limits: { maxReplans: 5, maxReworks: 2, maxTurnsPerRun: 10 },
    usage: { replansUsed: 0, reworksUsed: 0, continuationTurns: 0 },
    digest: "context-digest",
  };
  const unavailableVerification: DagGraph = {
    nodes: [{ ...node("ctest", "verification"), capability: "ctest" }],
    edges: [],
  };
  assert.ok(
    validateDagProposal(unavailableVerification, [], { policyContext } as any).codes.includes(
      "PLAN_EXECUTOR_CAPABILITY_UNAVAILABLE" as any,
    ),
  );

  const forbiddenPush: DagGraph = {
    nodes: [
      node("review", "review"),
      { ...node("prepare", "publication"), capability: "prepare" },
      { ...node("push", "publication"), capability: "push" },
    ],
    edges: [
      { from: "review", to: "prepare" },
      { from: "prepare", to: "push" },
    ],
  };
  assert.ok(
    validateDagProposal(forbiddenPush, [], { policyContext } as any).codes.includes(
      "PLAN_REPOSITORY_CAPABILITY_UNAVAILABLE" as any,
    ),
  );
});

test("policy validator applies repository capabilities per repo resource instead of borrowing the primary repository", () => {
  const context: any = {
    organization: {
      ref: "organization:default@1",
      digest: "org",
      allowedNodeKinds: [
        "agent",
        "verification",
        "review",
        "approval",
        "publication",
        "change_request",
        "wait",
        "external_action",
      ],
    },
    repository: {
      repositoryId: "repo-a",
      policyDigest: "repo-a",
      verificationCapabilities: ["build"],
      publicationPermissions: [],
    },
    deployment: {
      deploymentId: "dep",
      configVersion: 1,
      expertId: "expert",
      runtimeProfile: "codex-workspace-write",
      digest: "dep",
    },
    executorCapabilities: {
      agent: ["*"],
      verification: ["build"],
      review: ["review"],
      approval: ["*"],
      publication: [],
      change_request: [],
      wait: ["*"],
      external_action: [],
    },
    resourcePolicies: {
      "repo:repo-a": {
        repository: {
          repositoryId: "repo-a",
          policyDigest: "repo-a",
          verificationCapabilities: ["build"],
          publicationPermissions: [],
        },
        deployment: {
          deploymentId: "dep",
          configVersion: 1,
          expertId: "expert",
          runtimeProfile: "codex-workspace-write",
          digest: "dep-a",
        },
        executorCapabilities: {
          agent: ["*"],
          verification: ["build"],
          review: ["review"],
          approval: ["*"],
          publication: [],
          change_request: [],
          wait: ["*"],
          external_action: [],
        },
      },
      "repo:repo-b": {
        repository: {
          repositoryId: "repo-b",
          policyDigest: "repo-b",
          verificationCapabilities: [],
          publicationPermissions: [],
        },
        deployment: {
          deploymentId: "dep",
          configVersion: 1,
          expertId: "expert",
          runtimeProfile: "codex-workspace-write",
          digest: "dep-b",
        },
        executorCapabilities: {
          agent: ["*"],
          verification: [],
          review: ["review"],
          approval: ["*"],
          publication: [],
          change_request: [],
          wait: ["*"],
          external_action: [],
        },
      },
    },
    limits: { maxReplans: 5, maxReworks: 2, maxTurnsPerRun: 10 },
    usage: { replansUsed: 0, reworksUsed: 0, continuationTurns: 0 },
    digest: "context",
  };
  const graph: DagGraph = {
    nodes: [
      { ...node("build-a", "verification"), capability: "build", resource: "repo:repo-a" },
      { ...node("build-b", "verification"), capability: "build", resource: "repo:repo-b" },
    ],
    edges: [],
  };
  const result = validateDagProposal(graph, [], { policyContext: context });
  assert.equal(result.accepted, false);
  assert.ok(result.codes.includes("PLAN_EXECUTOR_CAPABILITY_UNAVAILABLE" as any));
  assert.ok(result.codes.includes("PLAN_REPOSITORY_CAPABILITY_UNAVAILABLE" as any));
});

test("policy validator enforces pinned planning rework and continuation budgets", () => {
  const baseContext = {
    organization: {
      ref: "organization:default@1",
      digest: "org",
      allowedNodeKinds: ["agent", "verification", "review", "approval", "publication", "change_request", "wait"],
    },
    repository: null,
    deployment: null,
    executorCapabilities: {
      agent: ["*"],
      verification: ["*"],
      review: ["review"],
      approval: ["*"],
      publication: ["*"],
      change_request: ["*"],
      wait: ["*"],
    },
    limits: { maxReplans: 3, maxReworks: 2, maxTurnsPerRun: 4 },
    usage: { replansUsed: 3, reworksUsed: 2, continuationTurns: 4 },
    digest: "limits",
  };
  const graph: DagGraph = {
    nodes: [{ ...node("agent", "agent", true), capability: "repair", resource: "workspace", subject: null }],
    edges: [],
  };
  const replanCodes = validateDagProposal(graph, [], {
    policyContext: baseContext,
    reasonCode: "manual",
  } as any).codes;
  assert.ok(replanCodes.includes("PLAN_REPLAN_LIMIT_REACHED" as any));

  const reworkCodes = validateDagProposal(graph, [], {
    policyContext: { ...baseContext, usage: { ...baseContext.usage, replansUsed: 0 } },
    reasonCode: "review_rework",
  } as any).codes;
  assert.ok(reworkCodes.includes("PLAN_REWORK_LIMIT_REACHED" as any));

  const continuationCodes = validateDagProposal(graph, [], {
    policyContext: {
      ...baseContext,
      usage: { ...baseContext.usage, replansUsed: 0, reworksUsed: 0 },
    },
    reasonCode: "verification_failure",
  } as any).codes;
  assert.ok(continuationCodes.includes("PLAN_CONTINUATION_LIMIT_REACHED" as any));
});

test("multi-repository delivery requires a producer for every mutated repository resource", () => {
  const obligations = [
    {
      id: "publish@repo:a",
      resource: "repo:a",
      condition: { kind: "always" as const },
      satisfaction: { kind: "evidence" as const, type: "publication" },
    },
    {
      id: "publish@repo:b",
      resource: "repo:b",
      condition: { kind: "always" as const },
      satisfaction: { kind: "evidence" as const, type: "publication" },
    },
    {
      id: "cr@repo:a",
      resource: "repo:a",
      condition: { kind: "always" as const },
      satisfaction: { kind: "artifact" as const, type: "change_request" },
    },
    {
      id: "cr@repo:b",
      resource: "repo:b",
      condition: { kind: "always" as const },
      satisfaction: { kind: "artifact" as const, type: "change_request" },
    },
  ];
  const onlyA: DagGraph = {
    nodes: [
      { ...node("prepare-a", "publication"), capability: "prepare", resource: "repo:a" },
      { ...node("push-a", "publication"), capability: "push", resource: "repo:a" },
      { ...node("cr-a", "change_request"), capability: "create", resource: "repo:a" },
    ],
    edges: [
      { from: "prepare-a", to: "push-a" },
      { from: "push-a", to: "cr-a" },
    ],
  };
  const rejected = validateDagProposal(onlyA, obligations, { outstandingOnly: true });
  assert.equal(rejected.accepted, false);
  assert.ok(rejected.codes.includes("PLAN_MISSING_REQUIRED_EVIDENCE_PATH"));
  assert.ok(rejected.codes.includes("PLAN_MISSING_REQUIRED_OBLIGATION_PATH"));

  const both: DagGraph = {
    nodes: [
      ...onlyA.nodes,
      { ...node("prepare-b", "publication"), capability: "prepare", resource: "repo:b" },
      { ...node("push-b", "publication"), capability: "push", resource: "repo:b" },
      { ...node("cr-b", "change_request"), capability: "create", resource: "repo:b" },
    ],
    edges: [...onlyA.edges, { from: "prepare-b", to: "push-b" }, { from: "push-b", to: "cr-b" }],
  };
  const accepted = validateDagProposal(both, obligations, { outstandingOnly: true });
  assert.equal(accepted.codes.includes("PLAN_MISSING_REQUIRED_EVIDENCE_PATH"), false);
  assert.equal(accepted.codes.includes("PLAN_MISSING_REQUIRED_OBLIGATION_PATH"), false);
});

test("planner frozen input digest covers every CAS identity", () => {
  const base = {
    workRevision: 2,
    dagRevision: 1,
    requirementRevision: 3,
    policyIdentity: "wf@1:abc",
    deploymentIdentity: "dep@2",
    subjectRevision: "s",
    factsDigest: "f",
    evidenceDigest: "e",
    executionDigest: "x",
    environmentDigest: "env",
  };
  const digest = plannerInputDigest(base);
  for (const [key, value] of Object.entries(base)) {
    const changed = { ...base, [key]: typeof value === "number" ? value + 1 : value + "x" };
    assert.notEqual(plannerInputDigest(changed), digest, key);
  }
});

test("re-plan and WorkAttempt boundary stays explicit", () => {
  assert.equal(classifyReplanBoundary("verification_failure"), "same_attempt");
  assert.equal(classifyReplanBoundary("new_information"), "same_attempt");
  assert.equal(classifyReplanBoundary("review_rework"), "new_attempt");
  assert.equal(classifyReplanBoundary("policy_incompatible"), "new_attempt");
});

test("outstanding obligations with no runnable execution are deadlocked", () => {
  assert.equal(detectPlanDeadlock({ outstandingObligations: ["build"], ready: [], running: [], waiting: [] }), true);
  assert.equal(
    detectPlanDeadlock({ outstandingObligations: ["build"], ready: ["n"], running: [], waiting: [] }),
    false,
  );
  assert.equal(detectPlanDeadlock({ outstandingObligations: [], ready: [], running: [], waiting: [] }), false);
});

test("validator rejects required CTest method when only a different test framework is configured", () => {
  const base = genericDagPolicyContext({ workspaceMutationAuthorization: "forbidden" });
  const policyContext = {
    ...base,
    repository: {
      repositoryId: "repo-a",
      policyDigest: "repo-policy",
      verificationCapabilities: ["unit_test"],
      verificationMethods: [{ stepId: "pytest", evidenceType: "unit_test", framework: "pytest" }],
      requiredEvidence: [],
      publicationPermissions: [],
    },
    executorCapabilities: { ...base.executorCapabilities, verification: ["unit_test"] },
    verificationStepContracts: [
      {
        stepId: "pytest",
        evidenceType: "unit_test",
        timeoutMs: 30_000,
        inputDigest: "a".repeat(64),
        method: { framework: "pytest" },
      },
    ],
  };
  policyContext.digest = workDagPolicyContextDigest(policyContext);
  const graph: DagGraph = {
    nodes: [
      {
        id: "test",
        kind: "verification",
        capability: "unit_test",
        subject: null,
        resource: "workspace",
        mutates: false,
        requirements: [],
      },
    ],
    edges: [],
  };
  const requirement = {
    id: "user:intent:unit_test",
    source: "user" as const,
    strength: "required" as const,
    condition: { kind: "always" as const },
    satisfaction: { kind: "evidence" as const, type: "unit_test" },
    executionConstraints: [
      {
        id: "method.framework",
        strength: "required" as const,
        dimension: "method.framework",
        operator: "equals" as const,
        value: "ctest",
      },
    ],
  };
  const result = validateDagProposal(graph, [requirement], { policyContext, requirements: [requirement] });
  assert.ok(result.codes.includes("PLAN_VERIFICATION_METHOD_UNAVAILABLE"), JSON.stringify(result));

  policyContext.repository.verificationMethods = [{ stepId: "ctest", evidenceType: "unit_test", framework: "ctest" }];
  policyContext.verificationStepContracts = [
    {
      stepId: "ctest",
      evidenceType: "unit_test",
      timeoutMs: 30_000,
      inputDigest: "b".repeat(64),
      method: { framework: "ctest" },
    },
  ];
  policyContext.digest = workDagPolicyContextDigest(policyContext);
  const accepted = validateDagProposal(graph, [requirement], { policyContext, requirements: [requirement] });
  assert.equal(accepted.codes.includes("PLAN_VERIFICATION_METHOD_UNAVAILABLE"), false, JSON.stringify(accepted));
});

test("validator rejects contradictory required framework constraints before execution", () => {
  const base = genericDagPolicyContext({ workspaceMutationAuthorization: "forbidden" });
  const policyContext = {
    ...base,
    repository: {
      repositoryId: "repo-a",
      policyDigest: "repo-policy",
      verificationCapabilities: ["unit_test"],
      verificationMethods: [
        { stepId: "ctest", evidenceType: "unit_test", framework: "ctest" },
        { stepId: "pytest", evidenceType: "unit_test", framework: "pytest" },
      ],
      requiredEvidence: [],
      publicationPermissions: [],
    },
    executorCapabilities: { ...base.executorCapabilities, verification: ["unit_test"] },
    verificationStepContracts: [
      {
        stepId: "ctest",
        evidenceType: "unit_test",
        timeoutMs: 30_000,
        inputDigest: "a".repeat(64),
        method: { framework: "ctest" },
      },
      {
        stepId: "pytest",
        evidenceType: "unit_test",
        timeoutMs: 30_000,
        inputDigest: "b".repeat(64),
        method: { framework: "pytest" },
      },
    ],
  };
  policyContext.digest = workDagPolicyContextDigest(policyContext);
  const graph: DagGraph = {
    nodes: [
      {
        id: "test",
        kind: "verification",
        capability: "unit_test",
        subject: null,
        resource: "workspace",
        mutates: false,
        requirements: [],
      },
    ],
    edges: [],
  };
  const requirement = {
    id: "user:intent:unit_test",
    source: "user" as const,
    strength: "required" as const,
    condition: { kind: "always" as const },
    satisfaction: { kind: "evidence" as const, type: "unit_test" },
    executionConstraints: ["ctest", "pytest"].map((framework) => ({
      id: "method." + framework,
      strength: "required" as const,
      dimension: "method.framework",
      operator: "equals" as const,
      value: framework,
    })),
  };
  const result = validateDagProposal(graph, [requirement], { policyContext, requirements: [requirement] });
  assert.ok(result.codes.includes("PLAN_VERIFICATION_METHOD_CONFLICT"), JSON.stringify(result));
});
