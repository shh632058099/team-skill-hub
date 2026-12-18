import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { resolveWorkIntentDeterministically } from "../src/expert-platform/work-requirement-resolver.js";
import { getEvidenceContract } from "../src/expert-platform/work-dag-output-contracts.js";
import { canonicalResourceIdentity } from "../src/expert-platform/work-dag.js";
import {
  policyContextObligations,
  workDagPolicyContextDigest,
  workDagRelevantPolicyDigest,
  workflowOnlyDagPolicyContext,
} from "../src/expert-platform/work-dag-policy-context.js";
import {
  classifyRequirementUpdateImpact,
  downstreamReviewRequirementTexts,
  effectiveObligations,
  effectiveRequirementDigest,
  normalizeWorkRequirements,
  outputRequirementSemanticsDigest,
  policyObligations,
} from "../src/expert-platform/work-dag-requirements.js";

const TRUSTED_VERIFIER_IDENTITY = "team-skill-hub-worker@1|policy:0123456789abcdef";
const TEST_SUBJECT_REVISION = "a".repeat(40);
function bindInitialSubject(store: WorkOrchestrationStore, workItemId: string): void {
  const current = store.getWorkInternal(workItemId);
  store.setCurrentSubjectRevision(workItemId, "a", "s", current.stateRevision, TEST_SUBJECT_REVISION, 2);
}

type TestEnvironmentBinding = {
  revision: number;
  imageRef: string;
  imageDigest: string;
  identity: string;
  workerId: string;
};

function verificationEvidenceProvenance(
  store: WorkOrchestrationStore,
  workItemId: string,
  nodeId: string,
  stepId: string,
): {
  verificationStepId: string;
  executionContractId: string;
  executionContractDigest: string;
  providerId: string;
  providerVersion: string;
} {
  const revision = store.getWorkInternal(workItemId).currentDagRevision;
  const executionContractId = `${nodeId}:${stepId}`;
  const contract = store.getDagRevision(workItemId, revision).outputContractSnapshot?.executionContracts?.[
    executionContractId
  ];
  assert.ok(contract, `missing pinned verification contract ${executionContractId}`);
  return {
    verificationStepId: stepId,
    executionContractId,
    executionContractDigest: contract.digest,
    providerId: contract.providerId,
    providerVersion: contract.providerVersion,
  };
}

function bindInitialPolicyContext(store: WorkOrchestrationStore, workItemId: string): void {
  const current = store.getWorkInternal(workItemId);
  const workflow = store.getWorkflow(current.workflowId, current.workflowVersion);
  const snapshot = store.getRequirementSnapshot(workItemId, current.currentRequirementRevision);
  const basePolicy = workflowOnlyDagPolicyContext(workflow.workflowId, workflow.version, workflow.definition);
  const policyContext = {
    ...basePolicy,
    deployment: {
      deploymentId: "test-deployment",
      configVersion: 1,
      expertId: "test-expert",
      runtimeProfile: "codex-readonly",
      digest: "test-deployment",
    },
    repository: current.repositoryId
      ? {
          repositoryId: current.repositoryId,
          policyDigest: "test-repository:" + current.repositoryId,
          verificationCapabilities: ["ctest", "integration_test", "unit_test"],
          publicationPermissions: [],
        }
      : basePolicy.repository,
    executorCapabilities: {
      ...basePolicy.executorCapabilities,
      verification: ["ctest", "integration_test", "unit_test"],
    },
    verificationStepContracts: ["ctest", "integration_test", "unit_test"].map((evidenceType) => ({
      stepId: evidenceType === "unit_test" ? "unit" : evidenceType,
      evidenceType,
      timeoutMs: 1000,
      inputDigest: "a".repeat(64),
      ...(evidenceType === "ctest" ? { method: { framework: "ctest" } } : {}),
    })),
    digest: "",
  };
  policyContext.digest = workDagPolicyContextDigest(policyContext as any);
  store.bindRequirementPolicyContext(
    workItemId,
    "a",
    "s",
    current.stateRevision,
    snapshot.revision,
    policyContext as any,
    2,
  );
}

function bindInitialEnvironment(store: WorkOrchestrationStore, workItemId: string): TestEnvironmentBinding {
  const current = store.getWorkInternal(workItemId);
  const attempt = store.createWorkAttempt(
    workItemId,
    "a",
    "s",
    current.stateRevision,
    {
      reason: "initial",
      expertId: "test-expert",
      deploymentId: "test-deployment",
      deploymentConfigVersion: 1,
      createdBy: "a",
    },
    3,
  );
  const workspaceResource = current.repositoryId ? "repo:" + current.repositoryId : "workspace";
  const workspace = store.ensureWorkspace(workItemId, attempt.workAttemptId, {
    resourceKey: workspaceResource,
    ...(current.repositoryId
      ? {
          repositoryId: current.repositoryId,
          repositoryUrl: "https://example.test/" + current.repositoryId + ".git",
          branch: "main",
        }
      : {}),
  } as any);
  store.assignWorkspaceOwner(workspace.workspaceId, "worker", "/srv/work/" + workspace.workspaceKey, 4);
  const environment = store.bindWorkspaceExecutionEnvironmentBase(
    workspace.workspaceId,
    "worker",
    "team-skill-hub-test:1",
    "sha256:" + "1".repeat(64),
    5,
  );
  return {
    revision: environment.revision,
    imageRef: environment.baseImageRef!,
    imageDigest: environment.baseImageDigest!,
    identity: "workspace:" + workspace.workspaceKey + "|rev:0|image:" + environment.baseImageDigest,
    workerId: "worker",
  };
}

function evidenceEnvironmentFields(binding: TestEnvironmentBinding) {
  return {
    environmentRevision: binding.revision,
    environmentImageRef: binding.imageRef,
    environmentImageDigest: binding.imageDigest,
    environmentIdentity: binding.identity,
  };
}

function expectedEvidenceSemanticsDigest(
  store: WorkOrchestrationStore,
  workItemId: string,
  snapshot: ReturnType<WorkOrchestrationStore["getRequirementSnapshot"]>,
  evidenceType: string,
): string {
  const work = store.getWorkInternal(workItemId);
  const workflow = store.getWorkflow(work.workflowId, work.workflowVersion).definition;
  const dagRevision = store.getDagRevision(workItemId, work.currentDagRevision);
  const outputSnapshot = dagRevision.outputContractSnapshot!;
  const contract = getEvidenceContract(evidenceType, outputSnapshot)!;
  const resource =
    contract.scope === "resource" ? canonicalResourceIdentity("workspace", outputSnapshot.primaryResource) : null;
  const relevantPolicyDigest =
    contract.validity.policyContext === "required" ? workDagRelevantPolicyDigest(snapshot.policyContext, resource) : "";
  return outputRequirementSemanticsDigest(
    effectiveObligations(workflow, snapshot.requirements, snapshot.unresolved, snapshot.policyObligations),
    "evidence",
    evidenceType,
    resource,
    relevantPolicyDigest,
    contract.digest,
  );
}

test("RequirementSnapshot pins legacy workflow policy obligations once and runtime effective obligations ignore later workflow shape", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-pinned-policy-obligations-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "db.sqlite"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "pin-policy",
      sourceType: "test",
      title: "pin",
      description: "fix code",
      workflowId: "bug-fix",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId);
    assert.ok(snapshot.policyObligations.length > 0);
    assert.ok(snapshot.policyObligations.some((item) => item.id === "policy:review_accepted"));

    const changedWorkflow: any = structuredClone(store.getWorkflow("bug-fix").definition);
    changedWorkflow.validation.requiredEvidence = ["integration_test"];
    changedWorkflow.completion.require = [];
    const effective = effectiveObligations(changedWorkflow, [], [], snapshot.policyObligations);
    assert.ok(effective.some((item) => item.id === "policy:review_accepted"));
    assert.equal(
      effective.some((item) => item.satisfaction.kind === "evidence" && item.satisfaction.type === "integration_test"),
      false,
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("conditional code-change policy activates build/publication obligations only after a workspace change", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-conditional-policy-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "db.sqlite"));
    const base = store.getWorkflow("bug-fix").definition;
    const definition: any = {
      ...structuredClone(base),
      change: { mode: "conditional_code_change", delivery: "merge_request" },
      validation: { requiredEvidence: ["build", "unit_test"], required: [] },
      review: { required: true, reviewerExpertId: "ota" },
      publication: { required: true, mode: "work_branch", approvalRequired: false },
      completion: {
        require: [
          "latest_work_attempt_succeeded",
          "required_evidence_passed",
          "no_unresolved_blocker",
          "review_accepted",
          "publication_succeeded",
          "change_request_created",
        ],
      },
      graph: { mode: "dynamic-dag" },
    };
    const saved = store.putWorkflow("conditional-fix", 1, definition);
    assert.equal(saved.definition.change?.mode, "conditional_code_change");
    const obligations = policyObligations(saved.definition);
    const build = obligations.find(
      (item) => item.satisfaction.kind === "evidence" && item.satisfaction.type === "build",
    )!;
    const publish = obligations.find(
      (item) => item.satisfaction.kind === "fact" && item.satisfaction.key === "publication.succeeded",
    )!;
    const review = obligations.find(
      (item) => item.satisfaction.kind === "fact" && item.satisfaction.key === "review.accepted",
    )!;
    assert.deepEqual(build.condition, { kind: "fact", key: "workspace.changed", equals: true });
    assert.deepEqual(publish.condition, { kind: "fact", key: "workspace.changed", equals: true });
    assert.deepEqual(review.condition, { kind: "always" });
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("feature-change delivery is inactive when the workspace has no changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-feature-no-change-delivery-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const workflow = store.getWorkflow("feature-change").definition;
    const obligations = policyObligations(workflow);
    const build = obligations.find(
      (item) => item.satisfaction.kind === "evidence" && item.satisfaction.type === "build",
    )!;
    const unit = obligations.find(
      (item) => item.satisfaction.kind === "evidence" && item.satisfaction.type === "unit_test",
    )!;
    const review = obligations.find(
      (item) => item.satisfaction.kind === "fact" && item.satisfaction.key === "review.accepted",
    )!;
    const publish = obligations.find(
      (item) => item.satisfaction.kind === "fact" && item.satisfaction.key === "publication.succeeded",
    )!;
    const changeRequest = obligations.find(
      (item) => item.satisfaction.kind === "fact" && item.satisfaction.key === "change_request.created",
    )!;

    assert.deepEqual(build.condition, { kind: "always" });
    assert.deepEqual(unit.condition, { kind: "always" });
    assert.deepEqual(review.condition, { kind: "always" });
    assert.deepEqual(publish.condition, { kind: "fact", key: "workspace.changed", equals: true });
    assert.deepEqual(changeRequest.condition, { kind: "fact", key: "workspace.changed", equals: true });
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("127f7e47: conditional code-change may omit delivery while preserving unconditional build, unit-test and review gates", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-conditional-no-delivery-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "db.sqlite"));
    const base = store.getWorkflow("bug-fix").definition;
    const saved = store.putWorkflow("conditional-no-delivery", 1, {
      ...structuredClone(base),
      change: { mode: "conditional_code_change" },
      validation: { requiredEvidence: ["build", "unit_test"], required: [] },
      review: { required: true, reviewerExpertId: "ota" },
      publication: { required: false, mode: "work_branch", approvalRequired: false },
      completion: {
        require: [
          "latest_work_attempt_succeeded",
          "required_evidence_passed",
          "no_unresolved_blocker",
          "review_accepted",
        ],
      },
      graph: { mode: "dynamic-dag" },
    } as any);
    assert.deepEqual(saved.definition.change, { mode: "conditional_code_change" });
    const obligations = policyObligations(saved.definition);
    assert.ok(obligations.some((item) => item.satisfaction.kind === "evidence" && item.satisfaction.type === "build"));
    assert.ok(
      obligations.some((item) => item.satisfaction.kind === "evidence" && item.satisfaction.type === "unit_test"),
    );
    assert.ok(
      obligations.some((item) => item.satisfaction.kind === "fact" && item.satisfaction.key === "review.accepted"),
    );
    assert.equal(
      obligations.some(
        (item) =>
          item.satisfaction.kind === "fact" &&
          (item.satisfaction.key === "publication.succeeded" || item.satisfaction.key === "change_request.created"),
      ),
      false,
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repository verification policy activates from an effective mutation requirement without workflow change mode", () => {
  const obligations = policyContextObligations(
    [
      {
        id: "user:workspace-change",
        condition: { kind: "always" },
        satisfaction: { kind: "fact", key: "workspace.changed", equals: true },
      },
    ],
    {
      workflowRef: "readonly@1",
      workflowDigest: "wf",
      executionConstraints: { workspaceMutation: "forbidden" },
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
        repositoryId: "repo",
        policyDigest: "repo-policy",
        verificationCapabilities: ["ctest", "integration_test"],
        requiredEvidence: ["integration_test"],
        publicationPermissions: [],
      },
      deployment: null,
      executorCapabilities: {
        agent: ["*"],
        verification: ["ctest", "integration_test"],
        review: ["review"],
        approval: ["work_completion", "publish_work_branch"],
        publication: [],
        change_request: [],
        wait: ["*"],
        external_action: [],
      },
      resourcePolicies: {},
      limits: { maxReplans: 12, maxReworks: 2, maxTurnsPerRun: 20 },
      usage: { replansUsed: 0, reworksUsed: 0, continuationTurns: 0 },
      digest: "context",
    },
  );
  assert.ok(
    obligations.some((item) => item.satisfaction.kind === "evidence" && item.satisfaction.type === "integration_test"),
  );
});

test("policy context binding revisions requirements before execution and rejects active-attempt drift", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-policy-binding-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "policy-binding",
      sourceType: "mcp",
      title: "Inspect",
      description: "Inspect",
      workflowId: "investigation",
    });
    const first = store.ensureRequirementSnapshot(work.workItemId, 100) as any;
    const strict = {
      workflowRef: "investigation@1",
      workflowDigest: first.policyDigest,
      organization: {
        ref: "organization:default@1",
        digest: "org",
        allowedNodeKinds: ["agent", "verification", "review", "approval", "publication", "change_request", "wait"],
      },
      repository: {
        repositoryId: "repo",
        policyDigest: "repo",
        verificationCapabilities: [],
        publicationPermissions: [],
      },
      deployment: {
        deploymentId: "dep",
        configVersion: 1,
        expertId: "expert",
        runtimeProfile: "claude-readonly",
        digest: "dep",
      },
      executorCapabilities: {
        agent: ["*"],
        verification: [],
        review: ["review"],
        approval: ["work_completion", "publish_work_branch"],
        publication: [],
        change_request: [],
        wait: ["*"],
      },
      resourcePolicies: {},
      limits: { maxReplans: 12, maxReworks: 2, maxTurnsPerRun: 20 },
      usage: { replansUsed: 0, reworksUsed: 0, continuationTurns: 0 },
      digest: "",
    };
    strict.digest = workDagPolicyContextDigest(strict as any);
    const current = store.getWorkInternal(work.workItemId);
    const bound = store.bindRequirementPolicyContext(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      first.revision,
      strict as any,
      110,
    );
    assert.equal(bound.snapshot.revision, first.revision + 1);
    assert.equal(bound.snapshot.policyContextDigest, strict.digest);

    store.createWorkAttempt(
      work.workItemId,
      "alice",
      "team",
      bound.work.stateRevision,
      {
        reason: "initial",
        expertId: "expert",
        deploymentId: "dep",
        deploymentConfigVersion: 1,
      },
      120,
    );
    const afterAttempt = store.getWorkInternal(work.workItemId);
    const driftedStrict = {
      ...strict,
      deployment: { ...strict.deployment!, digest: "dep-v2" },
      digest: "",
    };
    driftedStrict.digest = workDagPolicyContextDigest(driftedStrict as any);
    assert.throws(
      () =>
        store.bindRequirementPolicyContext(
          work.workItemId,
          "alice",
          "team",
          afterAttempt.stateRevision,
          afterAttempt.currentRequirementRevision,
          driftedStrict as any,
          130,
        ),
      /REQUIREMENT_POLICY_CONTEXT_DRIFT/,
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy empty PolicyContext cannot bypass active Attempt deployment binding", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-policy-context-migration-"));
  const file = join(dir, "runtime.db");
  try {
    let store = new WorkOrchestrationStore(file);
    const base = store.getWorkflow("investigation").definition;
    store.putWorkflow("policy-migration", 1, {
      ...structuredClone(base),
      validation: { requiredEvidence: [], required: [] },
      review: { required: false },
      publication: { required: false, mode: "work_branch", approvalRequired: false },
      completion: { require: ["no_unresolved_blocker"] },
      graph: { mode: "dynamic-dag" },
    } as typeof base);
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "policy-context-migration",
      sourceType: "mcp",
      title: "migrate",
      description: "migrate",
      workflowId: "policy-migration",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId, 100);
    let current = store.getWorkInternal(work.workItemId);
    store.createWorkAttempt(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      {
        reason: "initial",
        expertId: "expert-a",
        deploymentId: "deployment-a",
        deploymentConfigVersion: 1,
      },
      110,
    );
    store.close();

    const legacy = new DatabaseSync(file);
    legacy
      .prepare(
        "UPDATE work_requirement_snapshots SET policy_context_ref='',policy_context_digest='' WHERE work_item_id=? AND revision=?",
      )
      .run(work.workItemId, snapshot.revision);
    legacy.close();

    store = new WorkOrchestrationStore(file);
    current = store.getWorkInternal(work.workItemId);
    const workflow = store.getWorkflow(current.workflowId, current.workflowVersion);
    const basePolicy = workflowOnlyDagPolicyContext(workflow.workflowId, workflow.version, workflow.definition);
    const driftedPolicy = {
      ...basePolicy,
      deployment: {
        deploymentId: "deployment-b",
        configVersion: 1,
        expertId: "expert-b",
        runtimeProfile: "codex-readonly",
        digest: "deployment-b",
      },
      digest: "",
    };
    driftedPolicy.digest = workDagPolicyContextDigest(driftedPolicy as any);
    const input = store.getDagPlannerInput(work.workItemId);
    const proposal = store.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team",
      expectedWorkRevision: input.frozen.workRevision,
      expectedDagRevision: 0,
      expectedRequirementRevision: input.frozen.requirementRevision,
      attemptId: current.activeWorkAttemptId,
      plannerIdentity: "planner",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "initial",
      graph: {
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
      },
      policyContext: driftedPolicy,
    });
    assert.equal(proposal.status, "rejected");
    assert.ok(proposal.decisionCodes.includes("PLAN_POLICY_CONTEXT_DRIFT"));

    const pinnedPolicy = {
      ...basePolicy,
      deployment: {
        deploymentId: "deployment-a",
        configVersion: 1,
        expertId: "expert-a",
        runtimeProfile: "codex-readonly",
        digest: "deployment-a",
      },
      digest: "",
    };
    pinnedPolicy.digest = workDagPolicyContextDigest(pinnedPolicy as any);
    const bound = store.bindRequirementPolicyContext(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      current.currentRequirementRevision,
      pinnedPolicy,
      120,
    );
    assert.equal(bound.snapshot.policyContextDigest, pinnedPolicy.digest);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RequirementSnapshot is immutable, versioned, CAS fenced and preserves stronger policy", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-req-"));
  const file = join(dir, "runtime.db");
  try {
    const store = new WorkOrchestrationStore(file);
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "req",
      sourceType: "mcp",
      title: "t",
      description: "d",
      workflowId: "bug-fix",
    });

    const first = store.ensureRequirementSnapshot(work.workItemId, 100);
    assert.equal(first.revision, 1);
    assert.equal(first.policyRef, work.workflowId + "@" + work.workflowVersion);
    assert.ok(first.effectiveDigest);
    const initialEffective = store.getEffectiveDagObligations(work.workItemId);
    for (const type of ["expert_result", "build", "unit_test"]) {
      assert.ok(
        initialEffective.some((o) => o.satisfaction.kind === "evidence" && o.satisfaction.type === type),
        type,
      );
    }

    const current = store.getWorkInternal(work.workItemId);
    const updated = store.updateRequirementSnapshot(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      current.currentRequirementRevision,
      [
        {
          id: "user:ctest",
          source: "user",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "evidence", type: "ctest" },
        },
      ],
      "resolver-v2",
      110,
    );
    assert.equal(updated.snapshot.revision, 2);
    assert.equal(updated.work.stateRevision, current.stateRevision + 1);
    assert.deepEqual(store.getRequirementSnapshot(work.workItemId, 1), first);
    assert.equal(store.listRequirementSnapshots(work.workItemId).length, 2);
    const effective = store.getEffectiveDagObligations(work.workItemId);
    assert.ok(effective.some((o) => o.id === "user:ctest"));
    assert.ok(effective.some((o) => o.satisfaction.kind === "evidence" && o.satisfaction.type === "build"));

    assert.throws(
      () =>
        store.updateRequirementSnapshot(work.workItemId, "alice", "team", updated.work.stateRevision, 1, [], "x", 120),
      /STALE_REQUIREMENT_REVISION/,
    );
    assert.throws(
      () =>
        store.updateRequirementSnapshot(
          work.workItemId,
          "alice",
          "team",
          updated.work.stateRevision,
          2,
          [
            {
              id: "bad",
              source: "workflow" as "user",
              strength: "required",
              condition: { kind: "always" },
              satisfaction: { kind: "evidence", type: "x" },
            },
          ],
          "x",
          120,
        ),
      /INVALID_WORK_REQUIREMENT/,
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requirement updates classify compatible, semantic, and execution-contract impact durably", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-requirement-impact-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const base = store.getWorkflow("investigation").definition;
    store.putWorkflow("requirement-impact", 1, {
      ...structuredClone(base),
      validation: { requiredEvidence: ["build"], required: [] },
      completion: { require: ["required_evidence_passed", "no_unresolved_blocker"] },
      graph: { mode: "dynamic-dag" },
    });
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "requirement-impact",
      sourceType: "mcp",
      title: "impact",
      description: "impact",
      workflowId: "requirement-impact",
    });
    store.ensureRequirementSnapshot(work.workItemId, 10);

    let current = store.getWorkInternal(work.workItemId);
    const compatible = store.updateRequirementSnapshot(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      current.currentRequirementRevision,
      [
        {
          id: "user:build-alias",
          source: "user",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "evidence", type: "build" },
        },
      ],
      "typed-v1",
      20,
    );
    assert.deepEqual(compatible.impact.kinds, ["compatible_stricter"]);

    current = compatible.work;
    const executionChanged = store.updateRequirementSnapshot(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      current.currentRequirementRevision,
      [
        {
          id: "user:build-alias",
          source: "user",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "evidence", type: "ctest" },
        },
      ],
      "typed-v1",
      30,
    );
    assert.ok(executionChanged.impact.kinds.includes("semantics_changed"));
    assert.ok(executionChanged.impact.kinds.includes("execution_contract_changed"));
    assert.deepEqual(executionChanged.impact.changedRequirementIds, ["user:build-alias"]);

    const event = store
      .listEvents(work.workItemId, 0, 100)
      .events.filter((item) => item.eventType === "requirement.updated")
      .at(-1)!;
    assert.deepEqual(event.details?.impactKinds, ["semantics_changed", "execution_contract_changed"]);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("evidence becomes stale when the requirement semantics for its type changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-req-evidence-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "db.sqlite"));
    const base = store.getWorkflow("investigation").definition;
    store.putWorkflow("dynamic-req", 1, {
      ...structuredClone(base),
      validation: { requiredEvidence: [], required: [] },
      completion: { require: ["no_unresolved_blocker"] },
      graph: { mode: "dynamic-dag" },
    });
    const work = store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "semantics",
      sourceType: "mcp",
      title: "t",
      description: "d",
      workflowId: "dynamic-req",
    });
    store.ensureRequirementSnapshot(work.workItemId);
    bindInitialSubject(store, work.workItemId);

    let current = store.getWorkInternal(work.workItemId);
    store.updateRequirementSnapshot(
      work.workItemId,
      "a",
      "s",
      current.stateRevision,
      current.currentRequirementRevision,
      [
        {
          id: "user:ctest",
          source: "user",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "evidence", type: "ctest" },
        },
      ],
      "typed-v1",
      10,
    );

    bindInitialPolicyContext(store, work.workItemId);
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
        graph: {
          nodes: [
            {
              id: "verify",
              kind: "verification",
              capability: "ctest",
              subject: TEST_SUBJECT_REVISION,
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
          ],
          edges: [],
        },
      },
      20,
    );
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));
    const environmentBinding = bindInitialEnvironment(store, work.workItemId);
    current = store.getWorkInternal(work.workItemId);
    let claim = store.claimDagNode(work.workItemId, "a", "s", "verify", "worker", current.stateRevision, 1, 21, 1000);
    claim = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 22);
    store.reconcileDagNodeResult(
      claim.nodeExecutionId,
      "worker",
      claim.fence,
      {
        status: "succeeded",
        executionEnvironment: environmentBinding,
        evidence: [
          {
            type: "ctest",
            passed: true,
            subjectRevision: TEST_SUBJECT_REVISION,
            verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
            ...verificationEvidenceProvenance(store, work.workItemId, "verify", "ctest"),
            ...evidenceEnvironmentFields(environmentBinding),
          },
        ],
      },
      23,
    );
    assert.equal(store.getDagContext(work.workItemId).evidence.find((item) => item.type === "ctest")?.stale, false);
    assert.ok(store.listDagEvidence(work.workItemId)[0]?.requirementSemanticsDigest);

    current = store.getWorkInternal(work.workItemId);
    store.updateRequirementSnapshot(
      work.workItemId,
      "a",
      "s",
      current.stateRevision,
      current.currentRequirementRevision,
      [
        {
          id: "user:ctest",
          source: "user",
          strength: "required",
          condition: { kind: "fact", key: "mode.full", equals: true },
          satisfaction: { kind: "evidence", type: "ctest" },
        },
      ],
      "typed-v1",
      30,
    );
    assert.equal(store.getDagContext(work.workItemId).evidence.find((item) => item.type === "ctest")?.stale, true);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("evidence becomes stale when the pinned PolicyContext identity changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-policy-context-evidence-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "db.sqlite"));
    const base = store.getWorkflow("investigation").definition;
    store.putWorkflow("dynamic-policy-evidence", 1, {
      ...structuredClone(base),
      validation: { requiredEvidence: [], required: [] },
      review: { required: false },
      publication: { required: false, mode: "work_branch", approvalRequired: false },
      completion: { require: ["no_unresolved_blocker"] },
      graph: { mode: "dynamic-dag" },
    });
    const work = store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "policy-context-evidence",
      sourceType: "mcp",
      title: "t",
      description: "verify",
      workflowId: "dynamic-policy-evidence",
    });
    const initial = store.ensureRequirementSnapshot(work.workItemId, 1);
    bindInitialSubject(store, work.workItemId);

    let current = store.getWorkInternal(work.workItemId);
    store.updateRequirementSnapshot(
      work.workItemId,
      "a",
      "s",
      current.stateRevision,
      initial.revision,
      [
        {
          id: "user:ctest",
          source: "user",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "evidence", type: "ctest" },
        },
      ],
      "typed-v1",
      2,
    );

    bindInitialPolicyContext(store, work.workItemId);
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
        graph: {
          nodes: [
            {
              id: "verify",
              kind: "verification",
              capability: "ctest",
              subject: TEST_SUBJECT_REVISION,
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
          ],
          edges: [],
        },
      },
      3,
    );
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));
    const environmentBinding = bindInitialEnvironment(store, work.workItemId);
    current = store.getWorkInternal(work.workItemId);
    let claim = store.claimDagNode(
      work.workItemId,
      "a",
      "s",
      "verify",
      "worker",
      current.stateRevision,
      current.currentDagRevision,
      4,
      1000,
    );
    claim = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 5);
    store.reconcileDagNodeResult(
      claim.nodeExecutionId,
      "worker",
      claim.fence,
      {
        status: "succeeded",
        executionEnvironment: environmentBinding,
        evidence: [
          {
            type: "ctest",
            passed: true,
            subjectRevision: TEST_SUBJECT_REVISION,
            verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
            ...verificationEvidenceProvenance(store, work.workItemId, "verify", "ctest"),
            ...evidenceEnvironmentFields(environmentBinding),
          },
        ],
      },
      6,
    );
    assert.equal(store.getDagContext(work.workItemId).evidence.find((item) => item.type === "ctest")?.stale, false);

    current = store.getWorkInternal(work.workItemId);
    const activeAttempt = store.listAttempts(work.workItemId).at(-1)!;
    store.finishWorkAttempt(
      work.workItemId,
      activeAttempt.workAttemptId,
      "a",
      "s",
      current.stateRevision,
      "succeeded",
      "running",
      7,
    );
    current = store.getWorkInternal(work.workItemId);
    const workflow = store.getWorkflow(current.workflowId, current.workflowVersion);
    const currentSnapshot = store.getRequirementSnapshot(work.workItemId, current.currentRequirementRevision);
    const basePolicy = workflowOnlyDagPolicyContext(workflow.workflowId, workflow.version, workflow.definition);
    const changedPolicy = {
      ...basePolicy,
      organization: {
        ...basePolicy.organization,
        ref: "organization:test@2",
        digest: "organization-policy-v2",
      },
      digest: "",
    };
    changedPolicy.digest = workDagPolicyContextDigest(changedPolicy as any);
    const rebound = store.bindRequirementPolicyContext(
      work.workItemId,
      "a",
      "s",
      current.stateRevision,
      current.currentRequirementRevision,
      changedPolicy,
      7,
    );
    assert.deepEqual(rebound.snapshot.requirements, currentSnapshot.requirements);
    assert.equal(rebound.snapshot.policyContextDigest, changedPolicy.digest);
    assert.equal(store.getDagContext(work.workItemId).evidence.find((item) => item.type === "ctest")?.stale, true);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("in-flight evidence keeps the requirement semantics of its accepted DAG revision", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-req-inflight-evidence-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "db.sqlite"));
    const base = store.getWorkflow("investigation").definition;
    store.putWorkflow("dynamic-inflight-evidence", 1, {
      ...structuredClone(base),
      validation: { requiredEvidence: [], required: [] },
      review: { required: false },
      publication: { required: false, mode: "work_branch", approvalRequired: false },
      completion: { require: ["no_unresolved_blocker"] },
      graph: { mode: "dynamic-dag" },
    });
    const work = store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "inflight-semantics",
      sourceType: "mcp",
      title: "t",
      description: "verify",
      workflowId: "dynamic-inflight-evidence",
      repositoryId: "repo",
    });
    const initial = store.ensureRequirementSnapshot(work.workItemId, 1);
    bindInitialSubject(store, work.workItemId);

    let current = store.getWorkInternal(work.workItemId);
    const rev1 = store.updateRequirementSnapshot(
      work.workItemId,
      "a",
      "s",
      current.stateRevision,
      initial.revision,
      [
        {
          id: "user:unit",
          source: "user",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "evidence", type: "unit_test" },
        },
      ],
      "typed-v1",
      2,
    ).snapshot;

    bindInitialPolicyContext(store, work.workItemId);
    const acceptedRev1 = store.getRequirementSnapshot(
      work.workItemId,
      store.getWorkInternal(work.workItemId).currentRequirementRevision,
    );

    current = store.getWorkInternal(work.workItemId);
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
        graph: {
          nodes: [
            {
              id: "verify",
              kind: "verification",
              capability: "unit_test",
              subject: TEST_SUBJECT_REVISION,
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
          ],
          edges: [],
        },
      },
      3,
    );
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));
    const environmentBinding = bindInitialEnvironment(store, work.workItemId);

    current = store.getWorkInternal(work.workItemId);
    let claim = store.claimDagNode(
      work.workItemId,
      "a",
      "s",
      "verify",
      "worker",
      current.stateRevision,
      current.currentDagRevision,
      4,
      10_000,
    );
    claim = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 5);

    current = store.getWorkInternal(work.workItemId);
    const rev2 = store.updateRequirementSnapshot(
      work.workItemId,
      "a",
      "s",
      current.stateRevision,
      current.currentRequirementRevision,
      [
        {
          id: "user:unit",
          source: "user",
          strength: "required",
          condition: { kind: "fact", key: "mode.v2", equals: true },
          satisfaction: { kind: "evidence", type: "unit_test" },
        },
      ],
      "typed-v1",
      6,
    ).snapshot;

    store.reconcileDagNodeResult(
      claim.nodeExecutionId,
      "worker",
      claim.fence,
      {
        status: "succeeded",
        executionEnvironment: environmentBinding,
        evidence: [
          {
            type: "unit_test",
            passed: true,
            subjectRevision: TEST_SUBJECT_REVISION,
            verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
            ...verificationEvidenceProvenance(store, work.workItemId, "verify", "unit"),
            ...evidenceEnvironmentFields(environmentBinding),
          },
        ],
      },
      7,
    );

    const expectedRev1 = expectedEvidenceSemanticsDigest(store, work.workItemId, acceptedRev1, "unit_test");
    const expectedRev2 = expectedEvidenceSemanticsDigest(store, work.workItemId, rev2, "unit_test");
    const evidence = store.listDagEvidence(work.workItemId).at(-1)!;
    assert.equal(evidence.requirementSemanticsDigest, expectedRev1);
    assert.notEqual(evidence.requirementSemanticsDigest, expectedRev2);
    assert.equal(store.getDagContext(work.workItemId).evidence.find((item) => item.type === "unit_test")?.stale, true);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pending execution claimed after a noop requirement update binds evidence to the new requirement revision", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-req-noop-claim-evidence-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "db.sqlite"));
    const base = store.getWorkflow("investigation").definition;
    store.putWorkflow("dynamic-noop-claim-evidence", 1, {
      ...structuredClone(base),
      validation: { requiredEvidence: [], required: [] },
      review: { required: false },
      publication: { required: false, mode: "work_branch", approvalRequired: false },
      completion: { require: ["no_unresolved_blocker"] },
      graph: { mode: "dynamic-dag" },
    });
    const work = store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "noop-claim-semantics",
      sourceType: "mcp",
      title: "t",
      description: "verify",
      workflowId: "dynamic-noop-claim-evidence",
      repositoryId: "repo",
    });
    const initial = store.ensureRequirementSnapshot(work.workItemId, 1);
    bindInitialSubject(store, work.workItemId);

    let current = store.getWorkInternal(work.workItemId);
    const rev1 = store.updateRequirementSnapshot(
      work.workItemId,
      "a",
      "s",
      current.stateRevision,
      initial.revision,
      [
        {
          id: "user:unit",
          source: "user",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "evidence", type: "unit_test" },
        },
      ],
      "typed-v1",
      2,
    ).snapshot;

    const acceptedRev1 = store.getRequirementSnapshot(
      work.workItemId,
      store.getWorkInternal(work.workItemId).currentRequirementRevision,
    );
    bindInitialPolicyContext(store, work.workItemId);
    const graph = {
      nodes: [
        {
          id: "discover",
          kind: "agent" as const,
          capability: "analysis",
          subject: TEST_SUBJECT_REVISION,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
        {
          id: "verify",
          kind: "verification" as const,
          capability: "unit_test",
          subject: TEST_SUBJECT_REVISION,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    current = store.getWorkInternal(work.workItemId);
    let input = store.getDagPlannerInput(work.workItemId);
    assert.equal(
      store.submitDagProposal({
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
      }).status,
      "accepted",
    );

    current = store.getWorkInternal(work.workItemId);
    const rev2 = store.updateRequirementSnapshot(
      work.workItemId,
      "a",
      "s",
      current.stateRevision,
      current.currentRequirementRevision,
      [
        {
          id: "user:unit",
          source: "user",
          strength: "required",
          condition: { kind: "fact", key: "workspace.changed", equals: true },
          satisfaction: { kind: "evidence", type: "unit_test" },
        },
      ],
      "typed-v1",
      3,
    ).snapshot;

    current = store.getWorkInternal(work.workItemId);
    input = store.getDagPlannerInput(work.workItemId);
    const noop = store.submitDagProposal(
      {
        workItemId: work.workItemId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: input.frozen.dagRevision,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "user_update",
        graph,
      },
      4,
    );
    assert.equal(noop.status, "noop");
    assert.equal(store.getWorkInternal(work.workItemId).currentDagRevision, 1);
    const environmentBinding = bindInitialEnvironment(store, work.workItemId);

    current = store.getWorkInternal(work.workItemId);
    let claim = store.claimDagNode(
      work.workItemId,
      "a",
      "s",
      "verify",
      "worker",
      current.stateRevision,
      current.currentDagRevision,
      5,
      10_000,
    );
    claim = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 6);
    store.reconcileDagNodeResult(
      claim.nodeExecutionId,
      "worker",
      claim.fence,
      {
        status: "succeeded",
        executionEnvironment: environmentBinding,
        evidence: [
          {
            type: "unit_test",
            passed: true,
            subjectRevision: TEST_SUBJECT_REVISION,
            verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
            ...verificationEvidenceProvenance(store, work.workItemId, "verify", "unit"),
            ...evidenceEnvironmentFields(environmentBinding),
          },
        ],
      },
      7,
    );

    const expectedRev1 = expectedEvidenceSemanticsDigest(store, work.workItemId, acceptedRev1, "unit_test");
    const expectedRev2 = expectedEvidenceSemanticsDigest(store, work.workItemId, rev2, "unit_test");
    const evidence = store.listDagEvidence(work.workItemId).at(-1)!;
    assert.equal(evidence.requirementSemanticsDigest, expectedRev2);
    assert.notEqual(evidence.requirementSemanticsDigest, expectedRev1);
    assert.equal(store.getDagContext(work.workItemId).evidence.find((item) => item.type === "unit_test")?.stale, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("terminal Work rejects requirement snapshot mutation", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-req-terminal-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "db.sqlite"));
    const base = store.getWorkflow("investigation").definition;
    store.putWorkflow("dynamic-terminal", 1, {
      ...structuredClone(base),
      validation: { requiredEvidence: [], required: [] },
      completion: { require: ["no_unresolved_blocker"] },
      graph: { mode: "dynamic-dag" },
    });
    const work = store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "terminal",
      sourceType: "mcp",
      title: "t",
      description: "d",
      workflowId: "dynamic-terminal",
    });
    store.ensureRequirementSnapshot(work.workItemId);
    let current = store.getWorkInternal(work.workItemId);
    current = store.transitionWork(work.workItemId, "a", "s", current.stateRevision, "cancelled", 10);
    assert.throws(
      () =>
        store.updateRequirementSnapshot(
          work.workItemId,
          "a",
          "s",
          current.stateRevision,
          1,
          [
            {
              id: "user:x",
              source: "user",
              strength: "required",
              condition: { kind: "always" },
              satisfaction: { kind: "evidence", type: "x" },
            },
          ],
          "typed-v1",
          11,
        ),
      /WORK_ALREADY_TERMINAL/,
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requirement semantics changes produce a different effective identity", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-req-digest-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "db.sqlite"));
    const work = store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "k",
      sourceType: "mcp",
      title: "t",
      description: "d",
      workflowId: "investigation",
    });
    const first = store.ensureRequirementSnapshot(work.workItemId);
    const before = store.getWorkInternal(work.workItemId);
    const second = store.updateRequirementSnapshot(work.workItemId, "a", "s", before.stateRevision, first.revision, [
      {
        id: "user:verify",
        source: "user",
        strength: "required",
        condition: { kind: "always" },
        satisfaction: { kind: "evidence", type: "ctest" },
      },
    ]).snapshot;
    assert.notEqual(first.effectiveDigest, second.effectiveDigest);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CTest intent is a required execution-method constraint on semantic unit-test outcome", () => {
  const ctest = resolveWorkIntentDeterministically("You must run ctest before completion.");
  const requirement = ctest.requirements.find((item) => item.satisfaction.kind === "evidence");
  assert.equal(requirement?.satisfaction.kind, "evidence");
  assert.equal(requirement?.satisfaction.kind === "evidence" ? requirement.satisfaction.type : null, "unit_test");
  assert.deepEqual(requirement?.executionConstraints, [
    {
      id: "method.framework",
      strength: "required",
      dimension: "method.framework",
      operator: "equals",
      value: "ctest",
    },
  ]);

  const generic = resolveWorkIntentDeterministically("You must run unit tests before completion.");
  const genericRequirement = generic.requirements.find((item) => item.satisfaction.kind === "evidence");
  assert.equal(
    genericRequirement?.satisfaction.kind === "evidence" ? genericRequirement.satisfaction.type : null,
    "unit_test",
  );
  assert.equal(genericRequirement?.executionConstraints, undefined);
});

test("invalid execution method constraints are rejected during requirement normalization", () => {
  const valid = resolveWorkIntentDeterministically("You must run ctest before completion.").requirements[0]!;
  assert.throws(
    () =>
      normalizeWorkRequirements([
        {
          ...valid,
          executionConstraints: [{ ...valid.executionConstraints![0]!, operator: "contains" as never }],
        },
      ]),
    /INVALID_WORK_REQUIREMENT_EXECUTION_CONSTRAINT/,
  );
  assert.throws(
    () =>
      normalizeWorkRequirements([
        {
          ...valid,
          executionConstraints: [valid.executionConstraints![0]!, valid.executionConstraints![0]!],
        },
      ]),
    /INVALID_WORK_REQUIREMENT_EXECUTION_CONSTRAINT/,
  );
});

test("execution method constraints participate in RequirementSnapshot effective digest", () => {
  const generic = resolveWorkIntentDeterministically("You must run unit tests before completion.").requirements;
  const ctest = resolveWorkIntentDeterministically("You must run ctest before completion.").requirements;
  const genericStore = normalizeWorkRequirements(generic);
  const ctestStore = normalizeWorkRequirements(ctest);
  assert.notDeepEqual(genericStore, ctestStore);
  const workflow = { validation: { requiredEvidence: [] }, completion: { require: [] } } as any;
  assert.notEqual(
    effectiveRequirementDigest("test", 1, workflow, genericStore),
    effectiveRequirementDigest("test", 1, workflow, ctestStore),
  );
  const impact = classifyRequirementUpdateImpact(workflow, genericStore, ctestStore);
  assert.deepEqual(impact.kinds, ["execution_contract_changed"]);
});

test("initial RequirementSnapshot durably resolves explicit hard verification intent", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-intent-resolve-"));
  const file = join(dir, "runtime.db");
  try {
    let store = new WorkOrchestrationStore(file);
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "intent-ctest",
      sourceType: "mcp",
      title: "Review and verify",
      description: "Review it. Even if no code changes, run ctest before completion.",
      workflowId: "code-review",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId, 100) as any;
    assert.equal(snapshot.originalRequest, "Review it. Even if no code changes, run ctest before completion.");
    assert.equal(snapshot.resolverIdentity, "builtin-intent-resolver");
    assert.ok(
      snapshot.requirements.some(
        (item: any) =>
          item.source === "user" &&
          item.strength === "required" &&
          item.condition.kind === "always" &&
          item.satisfaction.kind === "evidence" &&
          item.satisfaction.type === "unit_test" &&
          item.executionConstraints?.some(
            (constraint: any) =>
              constraint.dimension === "method.framework" &&
              constraint.value === "ctest" &&
              constraint.strength === "required",
          ),
      ),
    );
    const revision = snapshot.revision;
    store.close();

    store = new WorkOrchestrationStore(file);
    const reopened = store.getRequirementSnapshot(work.workItemId, revision) as any;
    assert.equal(reopened.originalRequest, snapshot.originalRequest);
    assert.deepEqual(reopened.requirements, snapshot.requirements);
    assert.equal(reopened.effectiveDigest, snapshot.effectiveDigest);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delivery intent normalizes equivalent MR/PR phrasing to the same conditional obligations", () => {
  const variants = [
    "If any code changes were made, create a working branch and MR/PR.",
    "Create a merge request with the changes.",
    "Open a PR for the fix.",
    "Submit the resulting changes as an MR.",
    "After fixing issues, raise a pull request.",
    "有修改则创建工作分支并提交 MR。",
    "修复后提 PR。",
    "完成后准备并提交 Merge Request（MR），不要合并。",
  ];
  const normalized = variants.map((description, index) => {
    const dir = mkdtempSync(join(tmpdir(), "work-delivery-intent-" + index + "-"));
    try {
      const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
      const work = store.createOrReuseWork({
        principalId: "alice",
        scope: "team",
        idempotencyKey: "delivery-intent-" + index,
        sourceType: "mcp",
        title: "Delivery",
        description,
        workflowId: "bug-fix",
      });
      const snapshot = store.ensureRequirementSnapshot(work.workItemId);
      assert.equal(snapshot.unresolved.length, 0, description);
      const facts = snapshot.requirements
        .filter((item) => item.satisfaction.kind === "fact")
        .map((item) => ({
          key: item.satisfaction.kind === "fact" ? item.satisfaction.key : "",
          condition: item.condition,
        }))
        .filter((item) => item.key === "publication.succeeded" || item.key === "change_request.created")
        .sort((a, b) => a.key.localeCompare(b.key));
      store.close();
      return facts;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  for (const item of normalized) assert.deepEqual(item, normalized[0]);
  assert.deepEqual(normalized[0], [
    {
      key: "change_request.created",
      condition: { kind: "fact", key: "workspace.changed", equals: true },
    },
    {
      key: "publication.succeeded",
      condition: { kind: "fact", key: "workspace.changed", equals: true },
    },
  ]);
});

test("latest review request keeps MR delivery conditional on actual workspace changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-delivery-latest-request-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "delivery-latest-request",
      sourceType: "mcp",
      title: "Review and fix",
      description:
        "Use the Team Skill Hub expert and its remote repository workspace to review the pthread repository, focusing on example programs, multithreading correctness/safety, and C++ compatibility. Fix confirmed issues, run the relevant unit tests (and report exact commands/results), and create a merge request with the changes. If no actionable defects are found, still report review and tests, and explain whether an MR is warranted.",
      workflowId: "review-fix-verify",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId);
    const delivery = snapshot.requirements
      .filter(
        (item) =>
          item.satisfaction.kind === "fact" &&
          (item.satisfaction.key === "publication.succeeded" || item.satisfaction.key === "change_request.created"),
      )
      .sort((a, b) =>
        (a.satisfaction.kind === "fact" ? a.satisfaction.key : "").localeCompare(
          b.satisfaction.kind === "fact" ? b.satisfaction.key : "",
        ),
      );
    assert.equal(snapshot.unresolved.length, 0);
    assert.equal(delivery.length, 2);
    assert.ok(
      delivery.every(
        (item) =>
          item.condition.kind === "fact" &&
          item.condition.key === "workspace.changed" &&
          item.condition.equals === true,
      ),
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mentioning whether an MR is warranted does not create a delivery requirement", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-delivery-discussion-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "delivery-discussion",
      sourceType: "mcp",
      title: "Review only",
      description: "If no actionable defects are found, explain whether an MR is warranted.",
      workflowId: "review-fix-verify",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId);
    assert.equal(
      snapshot.requirements.some(
        (item) =>
          item.satisfaction.kind === "fact" &&
          (item.satisfaction.key === "publication.succeeded" || item.satisfaction.key === "change_request.created"),
      ),
      false,
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unconditional delivery language stays unconditional", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-delivery-always-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "delivery-always",
      sourceType: "mcp",
      title: "Delivery",
      description: "Always create a branch and PR even if there are no code changes.",
      workflowId: "bug-fix",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId);
    const delivery = snapshot.requirements.filter(
      (item) =>
        item.satisfaction.kind === "fact" &&
        (item.satisfaction.key === "publication.succeeded" || item.satisfaction.key === "change_request.created"),
    );
    assert.equal(delivery.length, 2);
    assert.ok(delivery.every((item) => item.condition.kind === "always"));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("conditional branch and MR requirement resolves into typed publication obligations", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-intent-publication-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "intent-publication",
      sourceType: "mcp",
      title: "Publish changes",
      description: "If any code changes were made and validation passes, create a working branch and MR/PR.",
      workflowId: "bug-fix",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId);
    assert.equal(snapshot.unresolved.length, 0);
    const publication = snapshot.requirements.find(
      (item) => item.satisfaction.kind === "fact" && item.satisfaction.key === "publication.succeeded",
    );
    const changeRequest = snapshot.requirements.find(
      (item) => item.satisfaction.kind === "fact" && item.satisfaction.key === "change_request.created",
    );
    assert.deepEqual(publication?.condition, { kind: "fact", key: "workspace.changed", equals: true });
    assert.deepEqual(changeRequest?.condition, { kind: "fact", key: "workspace.changed", equals: true });
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("negated hard execution intent is preserved unresolved instead of inverted into a positive evidence obligation", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-intent-negated-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "intent-negated-ctest",
      sourceType: "mcp",
      title: "Do not run ctest",
      description: "You must not run ctest before completion.",
      workflowId: "investigation",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId, 100);
    assert.equal(
      snapshot.requirements.some((item) => item.satisfaction.kind === "evidence" && item.satisfaction.type === "ctest"),
      false,
    );
    assert.equal(snapshot.unresolved.length, 1);
    assert.equal(snapshot.unresolved[0]?.reason, "UNSUPPORTED_NEGATED_REQUIREMENT");
    assert.match(snapshot.unresolved[0]?.text ?? "", /must not run ctest/i);
    assert.ok(store.evaluateDagCompletion(work.workItemId).missing.includes(snapshot.unresolved[0]!.id));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unresolved requirement add and removal participate in update impact classification", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-unresolved-impact-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const workflow = store.getWorkflow("investigation").definition;
    const unresolved = [
      {
        id: "user:unresolved:custom",
        source: "user" as const,
        strength: "required" as const,
        text: "must satisfy custom gate",
        reason: "UNSUPPORTED_TYPED_REQUIREMENT",
      },
    ];

    const added = classifyRequirementUpdateImpact(workflow, [], [], [], unresolved);
    assert.deepEqual(added.changedRequirementIds, ["user:unresolved:custom"]);
    assert.deepEqual(added.addedRequiredObligationIds, ["user:unresolved:custom"]);
    assert.ok(added.kinds.includes("execution_contract_changed"));

    const removed = classifyRequirementUpdateImpact(workflow, [], [], unresolved, []);
    assert.deepEqual(removed.changedRequirementIds, ["user:unresolved:custom"]);
    assert.deepEqual(removed.removedRequiredObligationIds, ["user:unresolved:custom"]);
    assert.ok(removed.kinds.includes("semantics_changed"));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unnormalizable hard execution obligation is durable and prevents silent completion", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-intent-unresolved-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "intent-unresolved",
      sourceType: "mcp",
      title: "Custom validation",
      description: "You must run frobnicate validation before completion.",
      workflowId: "investigation",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId, 100) as any;
    assert.equal(snapshot.unresolved.length, 1);
    assert.match(snapshot.unresolved[0].text, /frobnicate validation/i);
    const obligations = store.getEffectiveDagObligations(work.workItemId);
    assert.ok(obligations.some((item) => item.id === snapshot.unresolved[0].id));
    const completion = store.evaluateDagCompletion(work.workItemId);
    assert.ok(completion.missing.includes(snapshot.unresolved[0].id));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("not-required hard execution language also fails closed instead of creating positive evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-intent-not-required-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "intent-not-required-ctest",
      sourceType: "mcp",
      title: "ctest optional",
      description: "ctest is not required before completion.",
      workflowId: "investigation",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId, 100);
    assert.equal(
      snapshot.requirements.some((item) => item.satisfaction.kind === "evidence" && item.satisfaction.type === "ctest"),
      false,
    );
    assert.equal(snapshot.unresolved.length, 1);
    assert.equal(snapshot.unresolved[0]?.reason, "UNSUPPORTED_NEGATED_REQUIREMENT");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit required file change resolves to workspace.changed instead of unresolved", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-intent-required-change-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "intent-required-change",
      sourceType: "mcp",
      title: "Make a tiny documentation change",
      description: "必须实际产生一个小的文件改动，但不改变运行行为，不做大范围格式化。",
      workflowId: "refactor",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId, 100);
    assert.ok(
      snapshot.requirements.some(
        (item) =>
          item.satisfaction.kind === "fact" &&
          item.satisfaction.key === "workspace.changed" &&
          item.satisfaction.equals === true &&
          item.condition.kind === "always",
      ),
    );
    assert.deepEqual(snapshot.unresolved, []);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("orchestration ownership directives do not become unresolved requirements", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-intent-orchestration-directive-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "intent-orchestration-directive",
      sourceType: "mcp",
      title: "DAG-owned mutation",
      description: "修改必须由 Team Skill Hub DAG 执行。不要在本地仓库修改。",
      workflowId: "refactor",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId, 100);
    assert.deepEqual(snapshot.unresolved, []);
    assert.equal(
      snapshot.requirements.some(
        (item) =>
          item.satisfaction.kind === "fact" &&
          item.satisfaction.key === "workspace.changed" &&
          item.satisfaction.equals === true,
      ),
      false,
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("conditional code-change evidence intent is gated by workspace.changed", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-intent-conditional-evidence-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "intent-conditional-evidence",
      sourceType: "mcp",
      title: "Review and verify only if changed",
      description: "只有确定存在问题时才修改代码。若修改，必须完成编译和单元测试验证。",
      workflowId: "review-fix-verify",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId, 100);
    const evidenceRequirements = snapshot.requirements.filter(
      (item) =>
        item.satisfaction.kind === "evidence" &&
        (item.satisfaction.type === "build" || item.satisfaction.type === "unit_test"),
    );
    assert.equal(evidenceRequirements.length, 2);
    assert.ok(
      evidenceRequirements.every(
        (item) =>
          item.condition.kind === "fact" &&
          item.condition.key === "workspace.changed" &&
          item.condition.equals === true,
      ),
    );
    assert.deepEqual(snapshot.unresolved, []);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-code-change condition words do not negate an explicit ctest requirement", () => {
  for (const [index, description] of [
    "Even if no code changes, run ctest before completion.",
    "You must run ctest without changing code.",
  ].entries()) {
    const dir = mkdtempSync(join(tmpdir(), "work-intent-conditional-ctest-"));
    try {
      const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
      const work = store.createOrReuseWork({
        principalId: "alice",
        scope: "team",
        idempotencyKey: "intent-conditional-ctest-" + index,
        sourceType: "mcp",
        title: "ctest required",
        description,
        workflowId: "investigation",
      });
      const snapshot = store.ensureRequirementSnapshot(work.workItemId, 100);
      assert.ok(
        snapshot.requirements.some(
          (item) =>
            item.satisfaction.kind === "evidence" &&
            item.satisfaction.type === "unit_test" &&
            item.executionConstraints?.some(
              (constraint) => constraint.dimension === "method.framework" && constraint.value === "ctest",
            ),
        ),
      );
      assert.deepEqual(snapshot.unresolved, []);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("no-form hard execution negation fails closed instead of becoming a positive evidence obligation", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-intent-no-form-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "intent-no-form-ctest",
      sourceType: "mcp",
      title: "No ctest",
      description: "You must run no ctest before completion.",
      workflowId: "investigation",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId, 100);
    assert.equal(
      snapshot.requirements.some((item) => item.satisfaction.kind === "evidence" && item.satisfaction.type === "ctest"),
      false,
    );
    assert.equal(snapshot.unresolved.length, 1);
    assert.equal(snapshot.unresolved[0]?.reason, "UNSUPPORTED_NEGATED_REQUIREMENT");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repeated identical unresolved hard clauses are deduplicated durably", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-intent-unresolved-dedup-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "intent-unresolved-dedup",
      sourceType: "mcp",
      title: "Repeated custom validation",
      description:
        "You must run frobnicate validation before completion. You must run frobnicate validation before completion.",
      workflowId: "investigation",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId, 100);
    assert.equal(snapshot.unresolved.length, 1);
    assert.match(snapshot.unresolved[0]!.text, /frobnicate validation/i);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("durable requirement update can explicitly resolve an unresolved hard requirement with a typed replacement", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-unresolved-resolution-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "resolve-unresolved-requirement",
      sourceType: "mcp",
      title: "custom gate",
      description: "You must satisfy the custom release gate.",
      workflowId: "investigation",
    });
    const initial = store.ensureRequirementSnapshot(work.workItemId, 100);
    assert.equal(initial.unresolved.length, 1);
    const current = store.getWorkInternal(work.workItemId);
    const typedReplacement = [
      {
        id: "user:custom-release-gate",
        source: "user" as const,
        strength: "required" as const,
        condition: { kind: "always" as const },
        satisfaction: { kind: "evidence" as const, type: "custom_release_gate" },
      },
    ];
    const updated = store.updateRequirementSnapshot(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      initial.revision,
      typedReplacement,
      "typed-v3",
      110,
      [],
    );
    assert.deepEqual(updated.snapshot.unresolved, []);
    assert.deepEqual(updated.snapshot.requirements, typedReplacement);
    assert.ok(updated.impact.removedRequiredObligationIds.includes(initial.unresolved[0]!.id));
    assert.ok(updated.impact.addedRequiredObligationIds.includes("user:custom-release-gate"));
    assert.ok(store.getEffectiveDagObligations(work.workItemId).some((item) => item.id === "user:custom-release-gate"));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every explicit hard intent is durable even when it is not an execution command", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-intent-hard-unresolved-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "intent-hard-unresolved",
      sourceType: "mcp",
      title: "Do not publish",
      description: "You must not publish the result before a human approves it.",
      workflowId: "investigation",
    });
    const snapshot = store.ensureRequirementSnapshot(work.workItemId, 100);
    assert.equal(snapshot.unresolved.length, 1);
    assert.match(snapshot.unresolved[0]!.text, /must not publish/i);
    assert.ok(store.evaluateDagCompletion(work.workItemId).missing.includes(snapshot.unresolved[0]!.id));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("output requirement semantics digest isolates resource obligations and includes relevant policy and contract", () => {
  const obligations = [
    {
      id: "review:repo-a",
      condition: { kind: "fact" as const, key: "workspace.changed", equals: true },
      satisfaction: { kind: "fact" as const, key: "review.accepted", equals: true },
      resource: "repo:repo-a",
    },
    {
      id: "review:repo-b",
      condition: { kind: "fact" as const, key: "workspace.changed", equals: true },
      satisfaction: { kind: "fact" as const, key: "review.accepted", equals: true },
      resource: "repo:repo-b",
    },
    {
      id: "review:work",
      condition: { kind: "always" as const },
      satisfaction: { kind: "fact" as const, key: "review.accepted", equals: true },
      resource: null,
    },
  ];
  const digest = outputRequirementSemanticsDigest(
    obligations,
    "fact",
    "review.accepted",
    "repo:repo-a",
    "shared+repo-a",
    "contract-v1",
  );
  const repoBChanged = obligations.map((item) =>
    item.id === "review:repo-b" ? { ...item, condition: { kind: "always" as const } } : item,
  );
  assert.equal(
    outputRequirementSemanticsDigest(
      repoBChanged,
      "fact",
      "review.accepted",
      "repo:repo-a",
      "shared+repo-a",
      "contract-v1",
    ),
    digest,
  );
  assert.notEqual(
    outputRequirementSemanticsDigest(
      obligations,
      "fact",
      "review.accepted",
      "repo:repo-a",
      "shared-v2+repo-a",
      "contract-v1",
    ),
    digest,
  );
  assert.notEqual(
    outputRequirementSemanticsDigest(
      obligations,
      "fact",
      "review.accepted",
      "repo:repo-a",
      "shared+repo-a",
      "contract-v2",
    ),
    digest,
  );
  assert.notEqual(
    outputRequirementSemanticsDigest(obligations, "fact", "review.accepted", null, "work-policy", "contract-v1"),
    digest,
  );
});

test("resource-scoped requirements retain their canonical resource in effective obligations", () => {
  const requirements = normalizeWorkRequirements([
    {
      id: "user:repo-a-unit",
      source: "user",
      strength: "required",
      condition: { kind: "always" },
      satisfaction: { kind: "evidence", type: "unit_test" },
      resource: "repo:repo-a",
    } as any,
  ]);
  const obligations = effectiveObligations({} as any, requirements);
  assert.equal(obligations[0]?.resource, "repo:repo-a");
});

test("resource policy digest ignores unrelated repositories but includes shared and matching policy", () => {
  const workflowStore = new WorkOrchestrationStore(":memory:");
  const workflow = workflowStore.getWorkflow("investigation").definition;
  const base = workflowOnlyDagPolicyContext("investigation", 1, workflow);
  const resourcePolicy = (repositoryId: string, policyDigest: string, deploymentDigest: string) => ({
    repository: {
      repositoryId,
      policyDigest,
      verificationCapabilities: ["build"],
      requiredEvidence: ["build"],
      publicationPermissions: [],
    },
    deployment: {
      deploymentId: "deployment-" + repositoryId,
      configVersion: 1,
      expertId: "expert",
      runtimeProfile: "default",
      digest: deploymentDigest,
    },
    executorCapabilities: base.executorCapabilities,
  });
  const context = (repoBPolicy: string, sharedDigest: string, repoAPolicy = "repo-a-policy") =>
    ({
      ...base,
      organization: { ...base.organization, digest: sharedDigest },
      resourcePolicies: {
        "repo:repo-a": resourcePolicy("repo-a", repoAPolicy, "deployment-a"),
        "repo:repo-b": resourcePolicy("repo-b", repoBPolicy, "deployment-b"),
      },
      digest: "work:" + repoBPolicy + ":" + sharedDigest + ":" + repoAPolicy,
    }) as any;
  const original = context("repo-b-policy", "shared-policy");
  const originalDigest = workDagRelevantPolicyDigest(original, "repo:repo-a");
  assert.equal(
    workDagRelevantPolicyDigest(context("repo-b-policy-v2", "shared-policy"), "repo:repo-a"),
    originalDigest,
  );
  assert.notEqual(
    workDagRelevantPolicyDigest(context("repo-b-policy", "shared-policy", "repo-a-policy-v2"), "repo:repo-a"),
    originalDigest,
  );
  assert.notEqual(
    workDagRelevantPolicyDigest(context("repo-b-policy", "shared-policy-v2"), "repo:repo-a"),
    originalDigest,
  );
  assert.notEqual(
    workDagRelevantPolicyDigest(original, null),
    workDagRelevantPolicyDigest(context("repo-b-policy-v2", "shared-policy"), null),
  );
  workflowStore.close();
});

test("RequirementSnapshot persists verifiable policy projection and pins only authorized legacy resources", () => {
  const dir = mkdtempSync(join(tmpdir(), "work-policy-projection-"));
  const databasePath = join(dir, "runtime.db");
  let store = new WorkOrchestrationStore(databasePath);
  try {
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "policy-projection",
      sourceType: "mcp",
      title: "Build repo A",
      description: "Run unit tests for the repository.",
      workflowId: "investigation",
      repositoryId: "repo-a",
    });
    const initial = store.ensureRequirementSnapshot(work.workItemId, 1);
    const initialWork = store.getWorkInternal(work.workItemId);
    const updated = store.updateRequirementSnapshot(
      work.workItemId,
      "alice",
      "team",
      initialWork.stateRevision,
      initial.revision,
      [
        {
          id: "user:repo-a-unit",
          source: "user",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "evidence", type: "unit_test" },
        },
      ],
      "typed-v1",
      2,
    );
    const workflow = store.getWorkflow(work.workflowId, work.workflowVersion).definition;
    const base = workflowOnlyDagPolicyContext(work.workflowId, work.workflowVersion, workflow);
    const repository = {
      repositoryId: "repo-a",
      policyDigest: "repo-a-policy-v1",
      verificationCapabilities: ["unit_test"],
      requiredEvidence: ["unit_test"],
      publicationPermissions: [],
    };
    const deployment = {
      deploymentId: "deployment-a",
      configVersion: 1,
      expertId: "expert-a",
      runtimeProfile: "default",
      digest: "deployment-policy-a",
    };
    const candidate = {
      ...base,
      repository,
      deployment,
      resourcePolicies: {
        "repo:repo-a": { repository, deployment, executorCapabilities: base.executorCapabilities },
      },
      digest: "",
    };
    candidate.digest = workDagPolicyContextDigest(candidate as any);
    const bound = store.bindRequirementPolicyContext(
      work.workItemId,
      "alice",
      "team",
      updated.work.stateRevision,
      updated.snapshot.revision,
      candidate as any,
      3,
    );
    assert.equal(bound.snapshot.requirements[0]?.resource, "repo:repo-a");
    assert.equal(bound.snapshot.policyContextDigest, candidate.digest);
    assert.equal(bound.snapshot.policyContext?.digest, candidate.digest);
    const relevantDigest = workDagRelevantPolicyDigest(bound.snapshot.policyContext, "repo:repo-a");
    assert.ok(relevantDigest);

    store.close();
    store = new WorkOrchestrationStore(databasePath);
    const restored = store.getRequirementSnapshot(work.workItemId, bound.snapshot.revision);
    assert.equal(restored.policyContext?.digest, candidate.digest);
    assert.equal(restored.requirements[0]?.resource, "repo:repo-a");
    assert.equal(workDagRelevantPolicyDigest(restored.policyContext, "repo:repo-a"), relevantDigest);

    const current = store.getWorkInternal(work.workItemId);
    assert.throws(
      () =>
        store.updateRequirementSnapshot(
          work.workItemId,
          "alice",
          "team",
          current.stateRevision,
          current.currentRequirementRevision,
          [
            {
              id: "user:repo-b-unit",
              source: "user",
              strength: "required",
              condition: { kind: "always" },
              satisfaction: { kind: "evidence", type: "unit_test" },
              resource: "repo:repo-b",
            },
          ],
          "typed-v1",
          4,
        ),
      /WORK_REQUIREMENT_RESOURCE_NOT_AUTHORIZED/,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("functional API behavior requirements stay in agent scope instead of becoming unresolved workflow gates", () => {
  const resolved = resolveWorkIntentDeterministically(
    "The update must accept arbitrary chunks, including zero-length chunks, and support multiple consecutive calls.",
  );
  assert.deepEqual(resolved.requirements, []);
  assert.deepEqual(resolved.unresolved, []);

  const unsupportedGate = resolveWorkIntentDeterministically(
    "You must provide the custom release evidence before completion.",
  );
  assert.equal(unsupportedGate.unresolved.length, 1);
  assert.equal(unsupportedGate.unresolved[0]?.reason, "UNSUPPORTED_TYPED_REQUIREMENT");

  const mixedBehaviorAndGate = resolveWorkIntentDeterministically(
    "The API must support arbitrary chunks and require human approval before release.",
  );
  assert.equal(mixedBehaviorAndGate.unresolved.length, 1);
  assert.match(mixedBehaviorAndGate.unresolved[0]!.text, /human approval/i);

  const chineseBehavior =
    resolveWorkIntentDeterministically("接口必须支持任意长度分块，包括零长度分块和连续多次调用。");
  assert.deepEqual(chineseBehavior.unresolved, []);
});

test("only delivery requirements handled by downstream DAG nodes are excluded from review coverage", () => {
  const requirements = {
    originalRequest: "Create a merge request for the change.\nPreserve the CRC32 API compatibility.",
    unresolved: [
      {
        id: "user:unresolved:code",
        source: "user",
        strength: "required",
        text: "Preserve the CRC32 API compatibility.",
        reason: "UNSUPPORTED_TYPED_REQUIREMENT",
      },
    ],
  } as any;
  const graph = {
    nodes: [
      { id: "review", kind: "review" },
      { id: "publish", kind: "publication" },
      { id: "create-mr", kind: "change_request" },
    ],
    edges: [
      { from: "review", to: "publish" },
      { from: "publish", to: "create-mr" },
    ],
  } as any;

  assert.deepEqual(downstreamReviewRequirementTexts(requirements, graph, "review"), [
    "Create a merge request for the change.",
  ]);
  assert.deepEqual(downstreamReviewRequirementTexts(requirements, graph, "create-mr"), []);
  assert.deepEqual(
    downstreamReviewRequirementTexts(
      { originalRequest: "Do not create a merge request for this change.", unresolved: [] },
      graph,
      "review",
    ),
    [],
  );
});
