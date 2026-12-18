import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkflowDefinition } from "../src/expert-platform/work-orchestration-store.js";
import { resolveWorkIntentDeterministically } from "../src/expert-platform/work-requirement-resolver.js";
import { effectiveObligations } from "../src/expert-platform/work-dag-requirements.js";
import {
  normalizeVerificationPolicy,
  selectVerificationPolicySteps,
} from "../src/expert-platform/verification-policy.js";
import {
  workflowOnlyDagPolicyContext,
  workDagPolicyContextDigest,
} from "../src/expert-platform/work-dag-policy-context.js";
import { validateDagProposal } from "../src/expert-platform/work-dag-policy.js";
import {
  createWorkDagOutputContractSnapshot,
  getEvidenceContract,
  validateNodeOutputs,
} from "../src/expert-platform/work-dag-output-contracts.js";
import { type DagGraph } from "../src/expert-platform/work-dag.js";
import { stableDigest } from "../src/expert-platform/work-dag.js";

function workflow(): WorkflowDefinition {
  return {
    lifecycle: {
      attempt: { maxWorkAttempts: 3, maxReworks: 2 },
      continuation: { maxTurnsPerRun: 10 },
      retry: { failure: { enabled: true, maxRunsPerWorkAttempt: 2, initialBackoffMs: 1, maxBackoffMs: 10 } },
      blocked: { timeoutPolicy: "manual" },
    },
    execution: { workspace: { strategy: "isolated", reuseOnContinuation: true, cleanup: "on_terminal" } },
    validation: { requiredEvidence: ["unit_test"], required: [] },
    review: { required: false },
    change: { mode: "readonly" },
    completion: { require: ["latest_work_attempt_succeeded", "required_evidence_passed", "no_unresolved_blocker"] },
    graph: { mode: "dynamic-dag" },
  };
}

const policySteps = normalizeVerificationPolicy([
  {
    id: "unit-ctest",
    type: "command",
    argv: ["ctest", "--test-dir", "build"],
    timeoutMs: 30_000,
    evidenceType: "unit_test",
  },
  {
    id: "unit-pytest",
    type: "command",
    argv: ["pytest", "-q"],
    timeoutMs: 30_000,
    evidenceType: "unit_test",
    method: { framework: "pytest" },
  },
]);

function policyContext(wf: WorkflowDefinition) {
  const base = workflowOnlyDagPolicyContext("work", 1, wf);
  const context = {
    ...base,
    repository: {
      repositoryId: "repo-a",
      policyDigest: "repo-policy",
      verificationCapabilities: ["unit_test"],
      verificationMethods: policySteps
        .filter((step) => step.method?.framework)
        .map((step) => ({ stepId: step.id, evidenceType: step.evidenceType, framework: step.method!.framework })),
      verificationStepContracts: policySteps.map((step) => ({
        stepId: step.id,
        evidenceType: step.evidenceType,
        timeoutMs: step.timeoutMs,
        inputDigest: stableDigest(step),
        ...(step.method ? { method: { framework: step.method.framework } } : {}),
      })),
      requiredEvidence: ["unit_test"],
      publicationPermissions: [],
    },
    executorCapabilities: { ...base.executorCapabilities, verification: ["unit_test"] },
  };
  context.digest = workDagPolicyContextDigest(context);
  return context;
}

const graph: DagGraph = {
  nodes: [
    {
      id: "verify",
      kind: "verification",
      capability: "unit_test",
      subject: "subject:rev-a",
      resource: "workspace",
      mutates: false,
      requirements: [],
    },
  ],
  edges: [],
};

const environment = {
  environmentRevision: 1,
  environmentImageRef: "team-skill-hub-test:1",
  environmentImageDigest: "sha256:" + "b".repeat(64),
  environmentIdentity: "workspace:test|rev:1|image:sha256:" + "b".repeat(64),
};

test("Issue #10 regression: explicit CTest stays a unit_test outcome and pins only the CTest execution provider", () => {
  const wf = workflow();
  const resolved = resolveWorkIntentDeterministically("Must run CTest and ensure the unit tests pass.");
  const requirement = resolved.requirements.find((item) => item.satisfaction.kind === "evidence");
  assert.ok(requirement);
  assert.equal(requirement.satisfaction.kind === "evidence" ? requirement.satisfaction.type : null, "unit_test");
  assert.deepEqual(requirement.executionConstraints, [
    {
      id: "method.framework",
      strength: "required",
      dimension: "method.framework",
      operator: "equals",
      value: "ctest",
    },
  ]);

  const obligations = effectiveObligations(wf, resolved.requirements);
  const context = policyContext(wf);
  const validation = validateDagProposal(graph, wf, obligations, {
    policyContext: context,
    requirements: resolved.requirements,
  });
  assert.equal(validation.accepted, true, JSON.stringify(validation));

  const snapshot = createWorkDagOutputContractSnapshot({
    graph,
    policyContext: context,
    obligations,
    workflowRequiredEvidence: wf.validation.requiredEvidence,
    requirements: resolved.requirements,
  });
  const ctestContract = snapshot.executionContracts?.["verify:unit-ctest"];
  assert.ok(ctestContract);
  assert.equal(ctestContract.capabilityId, "verification.test");
  assert.equal(ctestContract.providerId, "builtin.verification.ctest.test");
  assert.deepEqual(ctestContract.method, { framework: "ctest" });
  assert.equal(snapshot.executionContracts?.["verify:unit-pytest"], undefined);
  assert.deepEqual(
    selectVerificationPolicySteps(policySteps, "unit_test", { framework: "ctest" }).map((step) => step.id),
    ["unit-ctest"],
  );

  const evidenceContract = getEvidenceContract("unit_test", snapshot)!;
  const passedEvidence = {
    type: "unit_test",
    passed: true,
    subjectRevision: "subject:rev-a",
    resourceIdentity: "repo:repo-a",
    verifierIdentity: "team-skill-hub-worker@1|policy:0123456789abcdef",
    verificationStepId: "unit-ctest",
    executionContractId: "verify:unit-ctest",
    executionContractDigest: ctestContract.digest,
    providerId: ctestContract.providerId,
    providerVersion: ctestContract.providerVersion,
    ...environment,
  };
  assert.deepEqual(
    validateNodeOutputs(graph.nodes[0]!, { status: "succeeded", evidence: [passedEvidence] }, snapshot),
    [],
  );
  assert.deepEqual(
    validateNodeOutputs(
      graph.nodes[0]!,
      {
        status: "succeeded",
        evidence: [{ ...passedEvidence, providerId: "builtin.verification.pytest.test" }],
      },
      snapshot,
    ),
    ["DAG_OUTPUT_EVIDENCE_PRODUCER_FORBIDDEN"],
  );
  assert.ok(evidenceContract.producers.some((producer) => producer.providerId === ctestContract.providerId));

  const failedCtestEvidence = { ...passedEvidence, passed: false };
  assert.deepEqual(
    validateNodeOutputs(graph.nodes[0]!, { status: "failed", evidence: [failedCtestEvidence] }, snapshot),
    [],
    "a failed CTest run is valid negative Evidence, never passing Evidence",
  );
  const agentNode = {
    id: "agent-claim",
    kind: "agent" as const,
    capability: "analysis",
    subject: "subject:rev-a",
    resource: "workspace",
    mutates: false,
    requirements: [],
  };
  assert.deepEqual(
    validateNodeOutputs(agentNode, { status: "succeeded", evidence: [passedEvidence] }, snapshot),
    ["DAG_OUTPUT_EVIDENCE_PRODUCER_FORBIDDEN"],
    "an Agent cannot impersonate the pinned CTest provider",
  );
});

test("generic unit-test requirement remains framework-neutral and can pin all configured providers", () => {
  const wf = workflow();
  const resolved = resolveWorkIntentDeterministically("Must run unit tests and ensure they pass.");
  const requirement = resolved.requirements.find((item) => item.satisfaction.kind === "evidence");
  assert.ok(requirement);
  assert.equal(requirement.executionConstraints, undefined);
  const snapshot = createWorkDagOutputContractSnapshot({
    graph,
    policyContext: policyContext(wf),
    obligations: effectiveObligations(wf, resolved.requirements),
    workflowRequiredEvidence: wf.validation.requiredEvidence,
    requirements: resolved.requirements,
  });
  assert.ok(snapshot.executionContracts?.["verify:unit-ctest"]);
  assert.ok(snapshot.executionContracts?.["verify:unit-pytest"]);
  assert.deepEqual(
    selectVerificationPolicySteps(policySteps, "unit_test").map((step) => step.id),
    ["unit-ctest", "unit-pytest"],
  );
});

test("generic required unit-test outcome is rejected when no trusted execution provider is configured", () => {
  const wf = workflow();
  const resolved = resolveWorkIntentDeterministically("Must run unit tests and ensure they pass.");
  const requirement = resolved.requirements.find((item) => item.satisfaction.kind === "evidence");
  assert.ok(requirement);
  const context = policyContext(wf);
  context.repository = {
    ...context.repository!,
    verificationMethods: [],
    verificationStepContracts: [],
  };
  context.verificationStepContracts = [];
  // Capability permission alone is not an executable provider contract.
  context.executorCapabilities.verification = ["unit_test"];
  context.digest = workDagPolicyContextDigest(context);
  const validation = validateDagProposal(graph, wf, effectiveObligations(wf, resolved.requirements), {
    policyContext: context,
    requirements: resolved.requirements,
  });
  assert.equal(validation.accepted, false);
  assert.ok(validation.codes.includes("PLAN_VERIFICATION_PROVIDER_UNAVAILABLE"));
});
