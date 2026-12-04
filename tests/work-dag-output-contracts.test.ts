import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createWorkDagOutputContractSnapshot,
  getArtifactContract,
  getEvidenceContract,
  getFactContract,
  workDagOutputContractCompatibilityDigest,
  validateNodeOutputs,
} from "../src/expert-platform/work-dag-output-contracts.js";
import {
  workflowOnlyDagPolicyContext,
  withExternalActionCapabilities,
} from "../src/expert-platform/work-dag-policy-context.js";
import { workDagRelevantPolicyDigest } from "../src/expert-platform/work-dag-policy-context.js";
import type { DagGraph } from "../src/expert-platform/work-dag.js";
import type { DagNodeResult } from "../src/expert-platform/work-dag-runtime.js";

const TEST_ENVIRONMENT_IMAGE_DIGEST = "sha256:" + "1".repeat(64);
const TEST_EXECUTION_ENVIRONMENT = {
  revision: 0,
  imageRef: "team-skill-hub-test:1",
  imageDigest: TEST_ENVIRONMENT_IMAGE_DIGEST,
  identity: "workspace:test|rev:0|image:" + TEST_ENVIRONMENT_IMAGE_DIGEST,
  workerId: "worker",
};
const TEST_EVIDENCE_ENVIRONMENT = {
  environmentRevision: TEST_EXECUTION_ENVIRONMENT.revision,
  environmentImageRef: TEST_EXECUTION_ENVIRONMENT.imageRef,
  environmentImageDigest: TEST_EXECUTION_ENVIRONMENT.imageDigest,
  environmentIdentity: TEST_EXECUTION_ENVIRONMENT.identity,
};

const workflow = {
  lifecycle: {
    attempt: { maxReworks: 3 },
    continuation: { maxTurnsPerRun: 10 },
  },
  planning: { maxReplans: 12 },
  change: { mode: "readonly" },
  validation: { requiredEvidence: [], required: [] },
} as any;

function graph(): DagGraph {
  return {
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
      {
        id: "verify",
        kind: "verification",
        capability: "ctest",
        subject: "s1",
        resource: "repo:repo-a",
        mutates: false,
        requirements: [],
      },
      {
        id: "review",
        kind: "review",
        capability: "review",
        subject: "s1",
        resource: "repo:repo-a",
        mutates: false,
        requirements: [],
      },
      {
        id: "prepare",
        kind: "publication",
        capability: "prepare",
        subject: "s1",
        resource: "repo:repo-a",
        mutates: true,
        requirements: [],
      },
      {
        id: "push",
        kind: "publication",
        capability: "push",
        subject: "s1",
        resource: "repo:repo-a",
        mutates: true,
        requirements: [],
      },
      {
        id: "cr",
        kind: "change_request",
        capability: "create",
        subject: "s1",
        resource: "repo:repo-a",
        mutates: true,
        requirements: [],
      },
      {
        id: "wait",
        kind: "wait",
        capability: "source_event",
        subject: null,
        resource: "source-event:issue-1",
        mutates: false,
        requirements: [],
      },
      {
        id: "approval",
        kind: "approval",
        capability: "publish_work_branch",
        subject: "s1",
        resource: null,
        mutates: false,
        requirements: [],
      },
      {
        id: "ticket",
        kind: "external_action",
        capability: "ticket.create",
        subject: null,
        resource: "external:tickets",
        mutates: true,
        requirements: [],
      },
    ],
    edges: [],
  };
}

function snapshot() {
  const base = workflowOnlyDagPolicyContext("dynamic", 1, workflow);
  const policy = withExternalActionCapabilities(base, [
    {
      capability: "ticket.create",
      mutates: true,
      resourcePrefix: "external:tickets",
      outputs: { facts: { "ticket.created": "boolean" }, artifacts: ["external_ticket"] },
    },
  ]);
  return createWorkDagOutputContractSnapshot({
    graph: graph(),
    policyContext: policy,
    obligations: [
      {
        id: "approval",
        condition: { kind: "always" },
        satisfaction: { kind: "fact", key: "approval.publish_work_branch.publication_artifact.approved", equals: true },
      },
    ],
    requirementIds: ["user:intent:known"],
    workflowRequiredEvidence: ["expert_result", "ctest"],
  });
}

test("historical output remains compatible when only the current producer set changes", () => {
  const reviewSnapshot = createWorkDagOutputContractSnapshot({
    graph: {
      nodes: [
        {
          id: "review",
          kind: "review",
          capability: "review",
          subject: "a".repeat(40),
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    },
  });
  const agentOnlySnapshot = createWorkDagOutputContractSnapshot({
    graph: {
      nodes: [
        {
          id: "agent",
          kind: "agent",
          capability: "agent",
          subject: "a".repeat(40),
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    },
  });
  const source = getFactContract("review.accepted", reviewSnapshot)!;
  const current = getFactContract("review.accepted", agentOnlySnapshot)!;

  assert.notEqual(source.digest, current.digest);
  assert.equal(workDagOutputContractCompatibilityDigest(source), workDagOutputContractCompatibilityDigest(current));
  assert.notEqual(
    workDagOutputContractCompatibilityDigest(source),
    workDagOutputContractCompatibilityDigest({
      ...current,
      validity: { ...current.validity, policyContext: "none" },
    }),
  );
});

test("approval requirement facts are registered as platform outputs", () => {
  const key = "approval.work_completion.workspace_revision.approved";
  const snapshot = createWorkDagOutputContractSnapshot({
    graph: { nodes: [], edges: [] },
    obligations: [
      {
        id: "policy:approval:work_completion:workspace_revision",
        condition: { kind: "always" },
        satisfaction: { kind: "fact", key, equals: true },
      },
    ],
  });
  const contract = getFactContract(key, snapshot);

  assert.ok(contract);
  assert.deepEqual(
    contract.producers.map((producer) => producer.kind),
    ["platform"],
  );
  assert.equal(contract.scope, "work");
  assert.equal(contract.validity.policyContext, "required");
  assert.equal(contract.maySatisfyRequirement, true);
});

test("external action policy digest is capability and resource scoped", () => {
  const base = workflowOnlyDagPolicyContext("dynamic", 1, workflow);
  const ticketPolicy = {
    capability: "ticket.create",
    mutates: true,
    resourcePrefix: "external:tickets",
    outputs: { facts: { "ticket.created": "boolean" as const }, artifacts: ["external_ticket"] },
  };
  const deployPolicy = {
    capability: "deploy.start",
    mutates: true,
    resourcePrefix: "external:prod",
    outputs: { facts: { "deploy.started": "boolean" as const }, artifacts: ["deployment"] },
  };
  const original = withExternalActionCapabilities(base, [ticketPolicy, deployPolicy]);
  const unrelatedChange = withExternalActionCapabilities(base, [
    ticketPolicy,
    { ...deployPolicy, outputs: { facts: { "deploy.started": "string" as const }, artifacts: ["deployment"] } },
  ]);
  const matchingChange = withExternalActionCapabilities(base, [
    { ...ticketPolicy, outputs: { facts: { "ticket.created": "string" as const }, artifacts: ["external_ticket"] } },
    deployPolicy,
  ]);

  const originalDigest = workDagRelevantPolicyDigest(original, "external:tickets:project-a", "ticket.create");
  assert.ok(originalDigest);
  assert.equal(
    workDagRelevantPolicyDigest(unrelatedChange, "external:tickets:project-a", "ticket.create"),
    originalDigest,
  );
  assert.notEqual(
    workDagRelevantPolicyDigest(matchingChange, "external:tickets:project-a", "ticket.create"),
    originalDigest,
  );
  assert.equal(workDagRelevantPolicyDigest(original, "external:prod:project-a", "ticket.create"), "");
  assert.equal(workDagRelevantPolicyDigest(original, "external:tickets:project-a"), "");
});

test("output contract snapshot pins built-in and explicitly registered dynamic producers", () => {
  const contracts = snapshot();
  assert.equal(getFactContract("review.accepted", contracts)?.producers[0]?.kind, "review");
  assert.equal(getFactContract("wait.source_event", contracts)?.producers[0]?.kind, "wait");
  assert.equal(getFactContract("approval.publish_work_branch", contracts)?.producers[0]?.kind, "approval");
  assert.equal(
    getFactContract("approval.publish_work_branch.publication_artifact.approved", contracts)?.producers[0]?.kind,
    "platform",
  );
  assert.equal(getFactContract("requirement.resolved.user:intent:known", contracts)?.producers[0]?.kind, "platform");
  assert.equal(getFactContract("requirement.resolved.user:intent:unknown", contracts), null);
  assert.equal(getFactContract("ticket.created", contracts)?.producers[0]?.capability, "ticket.create");
  assert.equal(getEvidenceContract("ctest", contracts)?.producers[0]?.capability, "ctest");
  assert.equal(getEvidenceContract("not_registered", contracts), null);
  assert.equal(getArtifactContract("external_ticket", contracts)?.producers[0]?.capability, "ticket.create");
  assert.equal(getArtifactContract("unregistered_report", contracts), null);
  assert.equal(contracts.digest.length, 64);
});

test("conflicting Fact schemas from two registered producers are rejected", () => {
  const base = workflowOnlyDagPolicyContext("dynamic", 1, workflow);
  const policy = withExternalActionCapabilities(base, [
    { capability: "fact.boolean", mutates: false, outputs: { facts: { "shared.result": "boolean" } } },
    { capability: "fact.string", mutates: false, outputs: { facts: { "shared.result": "string" } } },
  ]);
  const nodes = [
    ...graph().nodes,
    {
      id: "fact-bool",
      kind: "external_action" as const,
      capability: "fact.boolean",
      subject: null,
      resource: "external:fact",
      mutates: false,
      requirements: [],
    },
    {
      id: "fact-string",
      kind: "external_action" as const,
      capability: "fact.string",
      subject: null,
      resource: "external:fact",
      mutates: false,
      requirements: [],
    },
  ];
  assert.throws(
    () =>
      createWorkDagOutputContractSnapshot({
        graph: { nodes, edges: [] },
        policyContext: policy,
      }),
    /DAG_OUTPUT_CONTRACT_CONFLICT/,
  );
});

test("output validation enforces producer, value type and verifier identity contracts", () => {
  const contracts = snapshot();
  const agent = graph().nodes[0]!;
  const validAgent: DagNodeResult = {
    status: "succeeded",
    facts: [
      { key: "agent.completed", value: true },
      { key: "workspace.changed", value: true },
    ],
    evidence: [{ type: "expert_result", passed: true, subjectRevision: null, verifierIdentity: "team-skill-hub" }],
  };
  assert.deepEqual(validateNodeOutputs(agent, validAgent, contracts), []);
  assert.deepEqual(
    validateNodeOutputs(agent, { status: "succeeded", facts: [{ key: "review.accepted", value: true }] }, contracts),
    ["DAG_OUTPUT_FACT_PRODUCER_FORBIDDEN"],
  );
  assert.deepEqual(
    validateNodeOutputs(agent, { status: "succeeded", facts: [{ key: "unknown.fact", value: true }] }, contracts),
    ["DAG_OUTPUT_FACT_CONTRACT_UNKNOWN"],
  );
  assert.deepEqual(
    validateNodeOutputs(
      agent,
      { status: "succeeded", facts: [{ key: "agent.completed", value: "true" as any }] },
      contracts,
    ),
    ["DAG_OUTPUT_FACT_VALUE_INVALID"],
  );
  assert.deepEqual(
    validateNodeOutputs(
      agent,
      {
        status: "succeeded",
        evidence: [{ type: "expert_result", passed: true, subjectRevision: null, verifierIdentity: "fake" }],
      },
      contracts,
    ),
    ["DAG_OUTPUT_EVIDENCE_VERIFIER_UNTRUSTED"],
  );
  assert.deepEqual(
    validateNodeOutputs(
      agent,
      {
        status: "succeeded",
        artifacts: [{ artifactId: "a", type: "unregistered_report", ref: "artifact://a", subjectRevision: null }],
      },
      contracts,
    ),
    ["DAG_OUTPUT_ARTIFACT_CONTRACT_UNKNOWN"],
  );
});

test("repository-authorized custom verification evidence is bound to its verification capability", () => {
  const contracts = snapshot();
  const verification = graph().nodes.find((node) => node.kind === "verification")!;
  assert.deepEqual(
    validateNodeOutputs(
      verification,
      {
        status: "succeeded",
        executionEnvironment: TEST_EXECUTION_ENVIRONMENT,
        evidence: [
          {
            type: "ctest",
            passed: true,
            subjectRevision: "s1",
            resourceIdentity: "repo:repo-a",
            verifierIdentity: "team-skill-hub-worker@1|policy:0123456789abcdef",
            ...TEST_EVIDENCE_ENVIRONMENT,
          },
        ],
      },
      contracts,
    ),
    [],
  );
  assert.deepEqual(
    validateNodeOutputs(
      verification,
      {
        status: "succeeded",
        executionEnvironment: TEST_EXECUTION_ENVIRONMENT,
        evidence: [
          {
            type: "ctest",
            passed: true,
            subjectRevision: "s1",
            resourceIdentity: "repo:repo-a",
            verifierIdentity: "untrusted-worker",
            ...TEST_EVIDENCE_ENVIRONMENT,
          },
        ],
      },
      contracts,
    ),
    ["DAG_OUTPUT_EVIDENCE_VERIFIER_UNTRUSTED"],
  );
  assert.deepEqual(
    validateNodeOutputs(
      verification,
      {
        status: "succeeded",
        executionEnvironment: TEST_EXECUTION_ENVIRONMENT,
        evidence: [
          {
            type: "ctest",
            passed: true,
            subjectRevision: null,
            resourceIdentity: "repo:repo-a",
            verifierIdentity: "team-skill-hub-worker@1|policy:0123456789abcdef",
            ...TEST_EVIDENCE_ENVIRONMENT,
          },
        ],
      },
      contracts,
    ),
    ["DAG_OUTPUT_EVIDENCE_BINDING_REQUIRED"],
  );
  const prepare = graph().nodes.find((node) => node.id === "prepare")!;
  assert.deepEqual(
    validateNodeOutputs(
      prepare,
      {
        status: "succeeded",
        artifacts: [{ artifactId: "commit-1", type: "git_commit", ref: "abc123", subjectRevision: null }],
      },
      contracts,
    ),
    ["DAG_OUTPUT_ARTIFACT_BINDING_REQUIRED"],
  );
});
