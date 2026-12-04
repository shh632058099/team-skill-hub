import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type DagNode,
  type DagExecution,
  type DagContext,
  type DagGraph,
  validateGraph,
  readyNodes,
  evaluatePredicate,
  executionKey,
  completion,
  expandResourceEvidenceObligations,
} from "../src/expert-platform/work-dag.js";
import {
  createWorkDagOutputContractSnapshot,
  workDagOutputContractCompatibilityDigest,
} from "../src/expert-platform/work-dag-output-contracts.js";

const node = (id: string, kind: DagNode["kind"] = "agent"): DagNode => ({
  id,
  kind,
  capability: kind,
  subject: "abc",
  resource: "workspace",
  mutates: false,
  requirements: [],
});
const execution = (id: string, state: DagExecution["state"]): DagExecution => ({
  nodeId: id,
  generation: 1,
  state,
  fence: 1,
  key: id,
});
const context: DagContext = { subject: "abc", facts: {}, evidence: [], artifacts: [], blockers: [], cancelled: false };

test("graph validation rejects cycles, unknown endpoints and duplicate logical IDs", () => {
  const a = node("a"),
    b = node("b");
  assert.throws(
    () =>
      validateGraph({
        nodes: [a, b],
        edges: [
          { from: "a", to: "b" },
          { from: "b", to: "a" },
        ],
      }),
    /CYCLE/,
  );
  assert.throws(() => validateGraph({ nodes: [a], edges: [{ from: "a", to: "missing" }] }), /ENDPOINT/);
  assert.throws(() => validateGraph({ nodes: [a, a], edges: [] }), /DUPLICATE/);
});

test("all-join readiness requires reconciled success, true predicates and current subject", () => {
  const graph = {
    nodes: [node("a"), node("b"), node("c")],
    edges: [
      { from: "a", to: "c" },
      { from: "b", to: "c", predicate: { kind: "fact" as const, key: "ok", equals: true } },
    ],
  };
  assert.deepEqual(readyNodes(graph, [execution("a", "succeeded"), execution("b", "failed")], context), []);
  assert.deepEqual(readyNodes(graph, [execution("a", "succeeded"), execution("b", "succeeded")], context), []);
  assert.deepEqual(
    readyNodes(graph, [execution("a", "succeeded"), execution("b", "succeeded")], {
      ...context,
      facts: { ok: true },
    }).map((n) => n.id),
    ["c"],
  );
  assert.deepEqual(readyNodes(graph, [], { ...context, subject: "def" }), []);
  assert.deepEqual(readyNodes(graph, [], { ...context, cancelled: true }), []);
});

test("failure-conditioned edge becomes ready from a failed predecessor without weakening normal success edges", () => {
  const graph = {
    nodes: [node("source"), node("repair"), node("normal")],
    edges: [
      {
        from: "source",
        to: "repair",
        predicate: { kind: "node_result" as const, nodeId: "source", state: "failed" as const },
      },
      { from: "source", to: "normal" },
    ],
  };
  assert.deepEqual(
    readyNodes(graph, [execution("source", "failed")], context)
      .map((item) => item.id)
      .sort(),
    ["repair"],
  );
  assert.deepEqual(
    readyNodes(graph, [execution("source", "succeeded")], context)
      .map((item) => item.id)
      .sort(),
    ["normal"],
  );
});

test("workspace evidence alias matches primary repository evidence", () => {
  const primaryContext: DagContext = {
    subject: "resources:composite",
    primaryResource: "repo:repo",
    resourceSubjects: { "repo:repo": "workspace:primary" },
    facts: {},
    evidence: [
      {
        type: "integration_test",
        subject: "workspace:primary",
        resource: "repo:repo",
        passed: true,
        stale: false,
      },
    ],
    artifacts: [],
    blockers: [],
    cancelled: false,
  };
  assert.equal(
    evaluatePredicate({ kind: "evidence", type: "integration_test" }, primaryContext, [], "workspace"),
    true,
  );
});

test("a git artifact cannot satisfy a content evidence predicate", () => {
  const artifactOnly: DagContext = {
    ...context,
    subject: "s1",
    primaryResource: "repo:repo-a",
    resourceSubjects: { "repo:repo-a": "s1" },
    artifacts: [{ type: "git_commit", subject: "s1", resource: "repo:repo-a" }],
  };
  assert.equal(evaluatePredicate({ kind: "artifact", type: "git_commit" }, artifactOnly, [], "repo:repo-a"), true);
  assert.equal(evaluatePredicate({ kind: "evidence", type: "build" }, artifactOnly, [], "repo:repo-a"), "unknown");
});

test("predicate visibility is filtered by contract consumer and canonical scope", () => {
  const outputContracts = createWorkDagOutputContractSnapshot({
    graph: {
      nodes: [
        { ...node("repo-a-agent"), resource: "repo:repo-a", subject: null, mutates: true },
        { ...node("repo-a-cr"), kind: "change_request", resource: "repo:repo-a", subject: "subject:a" },
      ],
      edges: [],
    },
    workflowRequiredEvidence: ["build"],
  });
  const scopedContext = {
    ...context,
    subject: null,
    primaryResource: "repo:repo-a",
    resourceSubjects: { "repo:repo-a": "subject:a", "repo:repo-b": "subject:b" },
    facts: { "workspace.changed": true, "attempt.latest_succeeded": true },
    factRecords: [
      {
        key: "workspace.changed",
        value: true,
        subject: null,
        resource: "repo:repo-a",
        stale: false,
      },
      {
        key: "attempt.latest_succeeded",
        value: true,
        subject: null,
        resource: null,
        sourceExecutionId: "platform-attempt:current",
        contractVersion: outputContracts.version,
        contractDigest: outputContracts.facts["attempt.latest_succeeded"]!.digest,
        sourceKind: "platform_compatibility",
        stale: false,
      },
    ],
    evidence: [
      { type: "build", subject: null, resource: "repo:repo-a", passed: true, stale: false },
      {
        type: "build",
        subject: "subject:a",
        resource: "repo:repo-a",
        passed: true,
        stale: false,
        sourceExecutionId: "execution:build",
        contractVersion: outputContracts.version,
        contractDigest: outputContracts.evidence["build"]!.digest,
      },
    ],
    artifacts: [
      { type: "change_request", subject: null, resource: "repo:repo-a" },
      {
        type: "change_request",
        subject: "subject:a",
        resource: "repo:repo-a",
        sourceExecutionId: "execution:change-request",
        contractVersion: outputContracts.version,
        contractDigest: outputContracts.artifacts["change_request"]!.digest,
      },
    ],
    outputContracts,
  } as DagContext & { outputContracts: typeof outputContracts };

  assert.equal(
    evaluatePredicate(
      { kind: "fact", key: "workspace.changed", equals: true },
      scopedContext,
      [],
      null,
      "requirement_satisfaction",
    ),
    "unknown",
  );
  assert.equal(
    evaluatePredicate(
      { kind: "fact", key: "workspace.changed", equals: true },
      scopedContext,
      [],
      "workspace",
      "requirement_satisfaction",
    ),
    "unknown",
  );
  const subjectBoundContext: DagContext = {
    ...scopedContext,
    factRecords: [
      {
        key: "workspace.changed",
        value: true,
        subject: "subject:a",
        resource: "repo:repo-a",
        sourceExecutionId: "execution:agent",
        contractVersion: outputContracts.version,
        contractDigest: outputContracts.facts["workspace.changed"]!.digest,
        sourceKind: "dag_execution",
        stale: false,
      },
    ],
  };
  assert.equal(
    evaluatePredicate(
      { kind: "fact", key: "workspace.changed", equals: true },
      subjectBoundContext,
      [],
      "workspace",
      "requirement_satisfaction",
    ),
    true,
  );
  assert.equal(
    evaluatePredicate({ kind: "evidence", type: "build" }, scopedContext, [], null, "requirement_satisfaction"),
    "unknown",
  );
  assert.equal(
    evaluatePredicate({ kind: "evidence", type: "build" }, scopedContext, [], "workspace", "requirement_satisfaction"),
    true,
  );
  assert.equal(
    evaluatePredicate(
      { kind: "artifact", type: "change_request" },
      scopedContext,
      [],
      null,
      "requirement_satisfaction",
    ),
    "unknown",
  );
  assert.equal(
    evaluatePredicate(
      { kind: "artifact", type: "change_request" },
      scopedContext,
      [],
      "workspace",
      "requirement_satisfaction",
    ),
    true,
  );

  const attemptContract = outputContracts.facts["attempt.latest_succeeded"]!;
  assert.equal(
    evaluatePredicate(
      { kind: "fact", key: "attempt.latest_succeeded", equals: true },
      scopedContext,
      [],
      "repo:repo-a",
      "requirement_satisfaction",
    ),
    "unknown",
  );
  const globalContext = {
    ...scopedContext,
    outputContracts: {
      ...outputContracts,
      facts: {
        ...outputContracts.facts,
        "attempt.latest_succeeded": {
          ...attemptContract,
          scope: "global",
        },
      },
    },
  } as DagContext & { outputContracts: typeof outputContracts };
  assert.equal(
    evaluatePredicate(
      { kind: "fact", key: "attempt.latest_succeeded", equals: true },
      globalContext,
      [],
      "repo:repo-a",
      "requirement_satisfaction",
    ),
    true,
  );
});

test("execution-scoped evidence may retain subject provenance without becoming subject-bound", () => {
  const outputContracts = createWorkDagOutputContractSnapshot({
    graph: { nodes: [node("agent")], edges: [] },
    workflowRequiredEvidence: ["expert_result"],
  });
  const contract = outputContracts.evidence.expert_result!;
  const executionContext: DagContext = {
    ...context,
    outputContracts,
    evidence: [
      {
        type: "expert_result",
        subject: "abc",
        resource: "workspace",
        passed: true,
        stale: false,
        sourceExecutionId: "execution:agent",
        contractVersion: outputContracts.version,
        contractDigest: contract.digest,
      },
    ],
  };

  assert.equal(
    evaluatePredicate(
      { kind: "evidence", type: "expert_result" },
      executionContext,
      [],
      null,
      "requirement_satisfaction",
    ),
    true,
  );
});

test("a prior accepted review remains current when a later DAG no longer declares a review producer", () => {
  const obligation = {
    id: "review",
    condition: { kind: "always" as const },
    satisfaction: { kind: "fact" as const, key: "review.accepted", equals: true },
    resource: "repo:repo-a",
  };
  const sourceContracts = createWorkDagOutputContractSnapshot({
    graph: { nodes: [{ ...node("review"), kind: "review", capability: "review", resource: "repo:repo-a" }], edges: [] },
    obligations: [obligation],
  });
  const currentContracts = createWorkDagOutputContractSnapshot({
    graph: { nodes: [{ ...node("agent"), kind: "agent", capability: "analysis", resource: "repo:repo-a" }], edges: [] },
    obligations: [obligation],
  });
  const sourceContract = sourceContracts.facts["review.accepted"]!;
  const currentContract = currentContracts.facts["review.accepted"]!;
  assert.notEqual(sourceContract.digest, currentContract.digest);
  assert.equal(
    workDagOutputContractCompatibilityDigest(sourceContract),
    workDagOutputContractCompatibilityDigest(currentContract),
  );

  const reviewContext: DagContext = {
    ...context,
    subject: "subject:a",
    primaryResource: "repo:repo-a",
    resourceSubjects: { "repo:repo-a": "subject:a" },
    outputContracts: currentContracts,
    factRecords: [
      {
        key: "review.accepted",
        value: true,
        subject: "subject:a",
        resource: "repo:repo-a",
        sourceExecutionId: "execution:review",
        contractVersion: sourceContracts.version,
        contractDigest: sourceContract.digest,
        requirementSemanticsDigest: "pinned-requirement-semantics",
        relevantPolicyDigest: "pinned-policy",
        sourceKind: "dag_execution",
        stale: false,
      },
    ],
  };

  assert.equal(
    evaluatePredicate(
      { kind: "fact", key: "review.accepted", equals: true },
      reviewContext,
      [],
      "workspace",
      "requirement_satisfaction",
    ),
    true,
  );
});

test("evidence and artifact predicates reject stale or version-mismatched records", () => {
  const outputContracts = createWorkDagOutputContractSnapshot({
    graph: {
      nodes: [
        { ...node("build"), kind: "verification", capability: "build", resource: "repo:repo-a", subject: "subject:a" },
        { ...node("cr"), kind: "change_request", capability: "create", resource: "repo:repo-a", subject: "subject:a" },
      ],
      edges: [],
    },
    workflowRequiredEvidence: ["build"],
  });
  const evidenceContract = outputContracts.evidence.build!;
  const artifactContract = outputContracts.artifacts.change_request!;
  const staleContext = {
    ...context,
    subject: "subject:a",
    primaryResource: "repo:repo-a",
    resourceSubjects: { "repo:repo-a": "subject:a" },
    evidence: [
      {
        type: "build",
        subject: "subject:a",
        resource: "repo:repo-a",
        passed: true,
        stale: false,
        sourceExecutionId: "execution:build",
        contractVersion: "older-contract-version",
        contractDigest: evidenceContract.digest,
      },
    ],
    artifacts: [
      {
        type: "change_request",
        subject: "subject:a",
        resource: "repo:repo-a",
        stale: true,
        sourceExecutionId: "execution:change-request",
        contractVersion: outputContracts.version,
        contractDigest: "older-contract-digest",
      },
    ],
    outputContracts,
  } as DagContext & { outputContracts: typeof outputContracts };

  assert.equal(
    evaluatePredicate({ kind: "evidence", type: "build" }, staleContext, [], undefined, "requirement_satisfaction"),
    "unknown",
  );
  assert.equal(
    evaluatePredicate(
      { kind: "artifact", type: "change_request" },
      staleContext,
      [],
      undefined,
      "requirement_satisfaction",
    ),
    "unknown",
  );

  const currentContext = {
    ...staleContext,
    evidence: [{ ...staleContext.evidence[0]!, contractVersion: outputContracts.version }],
    artifacts: [{ ...staleContext.artifacts[0]!, stale: false, contractDigest: artifactContract.digest }],
  };
  assert.equal(
    evaluatePredicate({ kind: "evidence", type: "build" }, currentContext, [], undefined, "requirement_satisfaction"),
    true,
  );
  assert.equal(
    evaluatePredicate(
      { kind: "artifact", type: "change_request" },
      currentContext,
      [],
      undefined,
      "requirement_satisfaction",
    ),
    true,
  );
});

test("edge predicates read the source resource rather than the destination resource", () => {
  const outputContracts = createWorkDagOutputContractSnapshot({
    graph: {
      nodes: [
        { ...node("source"), resource: "repo:repo-a", subject: null, mutates: true },
        { ...node("destination"), resource: "repo:repo-b", subject: null },
      ],
      edges: [{ from: "source", to: "destination" }],
    },
  });
  const graph = {
    nodes: [
      { ...node("source"), resource: "repo:repo-a", subject: null, mutates: true },
      { ...node("destination"), resource: "repo:repo-b", subject: null },
    ],
    edges: [
      {
        from: "source",
        to: "destination",
        predicate: { kind: "fact" as const, key: "workspace.changed", equals: true },
      },
    ],
  };
  const scopedContext = {
    ...context,
    subject: "resources:composite",
    primaryResource: "repo:repo-a",
    resourceSubjects: { "repo:repo-a": "subject:a", "repo:repo-b": "subject:b" },
    facts: { "workspace.changed": true },
    factRecords: [
      {
        key: "workspace.changed",
        value: true,
        subject: "subject:a",
        resource: "repo:repo-a",
        sourceExecutionId: "execution:agent",
        contractVersion: outputContracts.version,
        contractDigest: outputContracts.facts["workspace.changed"]!.digest,
        sourceKind: "dag_execution",
        stale: false,
      },
    ],
    outputContracts,
  } as DagContext & { outputContracts: typeof outputContracts };
  assert.deepEqual(
    readyNodes(graph, [execution("source", "succeeded")], scopedContext).map((item) => item.id),
    ["destination"],
  );
});

test("resource evidence expansion uses pinned authorized resources, never planner graph resources", () => {
  const obligation = {
    id: "required-build",
    condition: { kind: "always" as const },
    satisfaction: { kind: "evidence" as const, type: "build" },
  };
  const untrustedGraph: DagGraph = {
    nodes: [
      { ...node("repo-a"), resource: "repo:repo-a", mutates: true },
      { ...node("repo-b"), resource: "repo:repo-b", mutates: true },
    ],
    edges: [],
  };

  assert.deepEqual(expandResourceEvidenceObligations([obligation], untrustedGraph, []), [obligation]);
  const authorized = expandResourceEvidenceObligations([obligation], untrustedGraph, ["repo:repo-b", "repo:repo-a"]);
  assert.deepEqual(
    authorized.map((item) => item.resource),
    ["repo:repo-a", "repo:repo-b"],
  );
});

test("obligationState distinguishes inactive, satisfied, unresolved condition and missing satisfaction", async () => {
  const { obligationState } = await import("../src/expert-platform/work-dag.js");
  assert.equal(typeof obligationState, "function");

  const obligation = {
    id: "conditional-review",
    condition: { kind: "fact" as const, key: "workspace.changed", equals: true },
    satisfaction: { kind: "fact" as const, key: "review.accepted", equals: true },
  };
  const satisfactionAlreadyTrue: DagContext = {
    ...context,
    facts: { "review.accepted": true },
  };
  assert.equal(obligationState(obligation, satisfactionAlreadyTrue), "unresolved_condition");
  assert.equal(completion([obligation], [], satisfactionAlreadyTrue).ready, false);

  const conditionFalse: DagContext = {
    ...context,
    facts: { "workspace.changed": false, "review.accepted": false },
  };
  assert.equal(obligationState(obligation, conditionFalse), "inactive");
  assert.equal(completion([obligation], [], conditionFalse).ready, true);

  const conditionTrueButUnsatisfied: DagContext = {
    ...context,
    facts: { "workspace.changed": true, "review.accepted": false },
  };
  assert.equal(obligationState(obligation, conditionTrueButUnsatisfied), "missing_satisfaction");
  assert.equal(completion([obligation], [], conditionTrueButUnsatisfied).ready, false);

  const bothTrue: DagContext = {
    ...context,
    facts: { "workspace.changed": true, "review.accepted": true },
  };
  assert.equal(obligationState(obligation, bothTrue), "satisfied");
  assert.equal(completion([obligation], [], bothTrue).ready, true);
});

test("evidence predicates fail closed on stale or wrong-subject results", () => {
  const predicate = { kind: "evidence" as const, type: "build" };
  assert.equal(evaluatePredicate(predicate, context), "unknown");
  assert.equal(
    evaluatePredicate(predicate, {
      ...context,
      evidence: [{ type: "build", subject: "abc", passed: true, stale: true }],
    }),
    "unknown",
  );
  assert.equal(
    evaluatePredicate(predicate, {
      ...context,
      evidence: [{ type: "build", subject: "def", passed: true, stale: false }],
    }),
    "unknown",
  );
  assert.equal(
    evaluatePredicate(predicate, {
      ...context,
      evidence: [{ type: "build", subject: "abc", passed: true, stale: false }],
    }),
    true,
  );
  assert.equal(
    evaluatePredicate(predicate, {
      ...context,
      evidence: [
        { type: "build", subject: "abc", passed: false, stale: false },
        { type: "build", subject: "abc", passed: true, stale: false },
      ],
    }),
    true,
  );
  assert.equal(
    evaluatePredicate(predicate, {
      ...context,
      evidence: [
        { type: "build", subject: "abc", passed: true, stale: false },
        { type: "build", subject: "abc", passed: false, stale: false },
      ],
    }),
    false,
  );
});

test("unknown external outcome blocks only current dependent or same-resource mutation branches", () => {
  const scoped = (id: string, resource: string, mutates: boolean): DagNode => ({
    ...node(id),
    subject: null,
    resource,
    mutates,
  });
  const graph = {
    nodes: [
      scoped("unknown-a", "repo:a", true),
      scoped("safe-read-b", "repo:b", false),
      scoped("safe-write-b", "repo:b", true),
      scoped("same-write-a", "repo:a", true),
      scoped("dependent-b", "repo:b", false),
    ],
    edges: [{ from: "unknown-a", to: "dependent-b" }],
  };
  const executions = [
    execution("unknown-a", "external_outcome_unknown"),
    execution("historical-removed", "external_outcome_unknown"),
  ];
  assert.deepEqual(
    readyNodes(graph, executions, context)
      .map((item) => item.id)
      .sort(),
    ["safe-read-b", "safe-write-b"],
  );
});

test("execution identity does not depend on plan revision, but changes with generation and resource", () => {
  const a = node("a");
  assert.equal(executionKey("work", a, 1), executionKey("work", { ...a }, 1));
  assert.notEqual(executionKey("work", a, 1), executionKey("work", a, 2));
  assert.notEqual(executionKey("work", a, 1), executionKey("work", { ...a, resource: "other" }, 1));
});

test("completion cannot infer success from an empty DAG or unknown external outcome", () => {
  const obligations = [
    { id: "build", condition: { kind: "always" as const }, satisfaction: { kind: "evidence" as const, type: "build" } },
  ];
  assert.equal(completion(obligations, [], context).ready, false);
  const satisfied = { ...context, evidence: [{ type: "build", subject: "abc", passed: true, stale: false }] };
  assert.equal(completion(obligations, [execution("a", "external_outcome_unknown")], satisfied).ready, false);
  assert.equal(completion(obligations, [execution("a", "failed")], satisfied).ready, false);
  assert.equal(completion(obligations, [], satisfied).ready, true);
});

test("multi-repository delivery obligations remain resource-bound across replans", () => {
  const graph = {
    nodes: [
      { ...node("a"), resource: "repo:a", mutates: true, subject: null },
      { ...node("b"), resource: "repo:b", mutates: true, subject: null },
    ],
    edges: [],
  };
  const obligations = expandResourceEvidenceObligations(
    [
      {
        id: "publish",
        condition: { kind: "always" as const },
        satisfaction: { kind: "fact" as const, key: "publication.succeeded", equals: true },
      },
      {
        id: "cr",
        condition: { kind: "always" as const },
        satisfaction: { kind: "fact" as const, key: "change_request.created", equals: true },
      },
    ],
    graph,
    ["repo:a", "repo:b"],
  );
  assert.deepEqual(
    obligations.map((item) => [item.id, item.resource, item.satisfaction.kind, (item.satisfaction as any).type]),
    [
      ["publish@repo:a", "repo:a", "evidence", "publication"],
      ["publish@repo:b", "repo:b", "evidence", "publication"],
      ["cr@repo:a", "repo:a", "artifact", "change_request"],
      ["cr@repo:b", "repo:b", "artifact", "change_request"],
    ],
  );

  const resourceContext: DagContext = {
    ...context,
    subject: "resources:composite",
    resourceSubjects: { "repo:a": "workspace:a", "repo:b": "workspace:b" },
    evidence: [
      {
        type: "publication",
        subject: "workspace:a",
        resource: "repo:a",
        passed: true,
        stale: false,
      },
    ],
    artifacts: [
      {
        type: "change_request",
        subject: "workspace:a",
        resource: "repo:a",
      },
    ],
  };
  const partial = completion(obligations, [], resourceContext);
  assert.equal(partial.ready, false);
  assert.deepEqual(partial.missing.sort(), ["cr@repo:b", "publish@repo:b"]);

  const complete = completion(obligations, [], {
    ...resourceContext,
    evidence: [
      ...resourceContext.evidence,
      {
        type: "publication",
        subject: "workspace:b",
        resource: "repo:b",
        passed: true,
        stale: false,
      },
    ],
    artifacts: [
      ...resourceContext.artifacts,
      {
        type: "change_request",
        subject: "workspace:b",
        resource: "repo:b",
      },
    ],
  });
  assert.equal(complete.ready, true);
});
