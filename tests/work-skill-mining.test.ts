import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { stableDigest } from "../src/expert-platform/work-dag.js";
import { WORK_DAG_OUTPUT_CONTRACT_VERSION } from "../src/expert-platform/work-dag-output-contracts.js";
import { outputRequirementSemanticsDigest } from "../src/expert-platform/work-dag-requirements.js";
import {
  buildWorkSkillCandidate,
  isWorkSkillCandidateApplicable,
  mineWorkSkillCandidate,
  workSkillBundleSubmissionKey,
} from "../src/expert-platform/work-skill-mining.js";

function fixture() {
  const contract = {
    digest: "evidence-contract-v1",
    scope: "work",
    validity: {
      subject: "work_subject",
      requirementSemantics: "required",
      policyContext: "required",
      environment: "required",
    },
  };
  const payload = {
    version: WORK_DAG_OUTPUT_CONTRACT_VERSION,
    primaryResource: null,
    requirementIds: [],
    facts: {},
    evidence: { unit_test: contract },
    artifacts: {},
    executionContracts: {},
  };
  const outputContractSnapshot = { ...payload, digest: stableDigest(payload) };
  const work = {
    workItemId: "work-12345678",
    title: "CRC verification workflow",
    status: "completed",
    completedAt: 200,
    orchestrationEngine: "dynamic-dag",
    currentDagRevision: 2,
    currentRequirementRevision: 3,
    currentSubjectRevision: "commit:abc",
    repositoryId: null,
  } as any;
  const revision = {
    revision: 2,
    policyRevision: 5,
    graph: {
      nodes: [
        {
          id: "verify",
          kind: "verification",
          capability: "unit_test",
          subject: null,
          resource: null,
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    },
    outputContractSnapshot,
  } as any;
  const requirementSnapshot = { policyContext: { digest: "policy-digest" } } as any;
  const obligations: any[] = [];
  const execution = {
    nodeExecutionId: "exec-1",
    workItemId: work.workItemId,
    nodeId: "verify",
    generation: 1,
    createdDagRevision: 2,
    state: "succeeded",
    startedAt: 100,
    createdAt: 90,
    updatedAt: 150,
  } as any;
  const good = {
    evidenceId: "evidence-1",
    workItemId: work.workItemId,
    type: "unit_test",
    passed: true,
    subjectRevision: "commit:abc",
    resourceIdentity: null,
    verifierIdentity: "verifier:1",
    artifactRef: null,
    sourceExecutionId: "exec-1",
    requirementSemanticsDigest: "",
    contractVersion: WORK_DAG_OUTPUT_CONTRACT_VERSION,
    contractDigest: "evidence-contract-v1",
    relevantPolicyDigest: "policy-digest",
    environmentRevision: 1,
    environmentImageRef: "image",
    environmentImageDigest: "sha256:abc",
    environmentIdentity: "env:1",
    verificationStepId: "ctest",
    executionContractId: "verify:ctest",
    executionContractDigest: "execution-contract-v1",
    providerId: "builtin.verification.cmake.test",
    providerVersion: "1.0.0",
    createdAt: 100,
  } as any;
  good.requirementSemanticsDigest = outputRequirementSemanticsDigest(
    obligations,
    "evidence",
    "unit_test",
    null,
    "policy-digest",
    "evidence-contract-v1",
  );
  const projected = {
    type: "unit_test",
    subject: "commit:abc",
    resource: null,
    passed: true,
    stale: false,
    createdAt: 100,
    sourceExecutionId: "exec-1",
    contractVersion: WORK_DAG_OUTPUT_CONTRACT_VERSION,
    contractDigest: "evidence-contract-v1",
    requirementSemanticsDigest: good.requirementSemanticsDigest,
    relevantPolicyDigest: "policy-digest",
    environmentRevision: 1,
    environmentImageRef: "image",
    environmentImageDigest: "sha256:abc",
    environmentIdentity: "env:1",
  };
  const context = {
    evidence: [projected],
    resourceEnvironments: {
      workspace: { revision: 1, imageRef: "image", imageDigest: "sha256:abc", identity: "env:1" },
    },
  } as any;
  return {
    input: {
      work,
      revision,
      executions: [execution],
      evidenceRecords: [good],
      context,
      requirementSnapshot,
      obligations,
      scope: "work" as const,
    },
    good,
    projected,
    execution,
  };
}

test("candidate contains only unique current passing evidence and exact immutable provenance", () => {
  const base = fixture();
  const stale = { ...base.good, evidenceId: "stale", sourceExecutionId: "exec-stale" };
  const failed = { ...base.good, evidenceId: "failed", sourceExecutionId: "exec-failed", passed: false };
  const ambiguousA = { ...base.good, evidenceId: "ambiguous-a", sourceExecutionId: "exec-ambiguous" };
  const ambiguousB = { ...ambiguousA, evidenceId: "ambiguous-b" };
  const context = {
    ...base.input.context,
    evidence: [
      base.projected,
      { ...base.projected, sourceExecutionId: "exec-stale", stale: true },
      { ...base.projected, sourceExecutionId: "exec-failed", passed: false },
      { ...base.projected, sourceExecutionId: "exec-ambiguous" },
    ],
  };
  const candidate = buildWorkSkillCandidate({
    ...base.input,
    context,
    evidenceRecords: [base.good, stale, failed, ambiguousA, ambiguousB],
    executions: [
      base.execution,
      { ...base.execution, nodeExecutionId: "exec-stale" },
      { ...base.execution, nodeExecutionId: "exec-failed" },
      { ...base.execution, nodeExecutionId: "exec-ambiguous" },
    ],
  });
  assert.deepEqual(candidate.evidenceIds, ["evidence-1"]);
  assert.equal(candidate.scope, "work");
  assert.equal(candidate.subjectRevision, "commit:abc");
  assert.equal(candidate.policyContextRequired, true);
  assert.ok(Object.isFrozen(candidate));
  assert.ok(Object.isFrozen(candidate.files));
  const provenance = JSON.parse(candidate.files.find((file) => file.path === "provenance.json")!.content);
  assert.equal(provenance.evidence[0].evidenceId, "evidence-1");
  assert.equal(provenance.evidence[0].sourceExecutionId, "exec-1");
  assert.equal(provenance.source.subjectRevision, "commit:abc");
  assert.doesNotMatch(candidate.files[0]!.content, /PROMPT_SECRET|STDOUT_SECRET|artifact\.example/i);
  const repeated = buildWorkSkillCandidate({ ...base.input });
  assert.equal(candidate.submissionKey, repeated.submissionKey);
  assert.equal(candidate.files[1]!.content, repeated.files[1]!.content);
});

test("Bundle submission idempotency keys are stable per destination", () => {
  const candidate = buildWorkSkillCandidate({ ...fixture().input });
  const first = workSkillBundleSubmissionKey(candidate.submissionKey, "repo-a", "team");
  assert.equal(first, workSkillBundleSubmissionKey(candidate.submissionKey, " repo-a ", " team "));
  assert.notEqual(first, workSkillBundleSubmissionKey(candidate.submissionKey, "repo-b", "team"));
  assert.notEqual(first, workSkillBundleSubmissionKey(candidate.submissionKey, "repo-a", "other-team"));
});

test("policy-free candidates apply only when the target also has no policy context", () => {
  const candidate = buildWorkSkillCandidate({ ...fixture().input });
  const policyFreeCandidate = {
    ...candidate,
    policyContextRequired: false,
    relevantPolicyDigests: [],
  };
  const target = {
    scope: "work" as const,
    workItemId: candidate.workItemId,
    subjectRevision: candidate.subjectRevision,
    requirementSemanticsDigest: candidate.requirementSemanticsDigests[0]!,
    relevantPolicyDigest: "",
    executionContractDigest: candidate.executionContractDigests[0]!,
    environmentIdentity: candidate.environmentIdentities[0]!,
  };
  assert.equal(isWorkSkillCandidateApplicable(policyFreeCandidate, target), true);
  assert.equal(
    isWorkSkillCandidateApplicable(policyFreeCandidate, { ...target, relevantPolicyDigest: "other-policy" }),
    false,
  );
});

test("failed-only evidence is rejected instead of mined", () => {
  const base = fixture();
  const failed = { ...base.good, evidenceId: "failed-only", passed: false };
  assert.throws(
    () =>
      buildWorkSkillCandidate({
        ...base.input,
        evidenceRecords: [failed],
        context: { ...base.input.context, evidence: [{ ...base.projected, passed: false }] },
      }),
    /NO_TRUSTED_CURRENT_EVIDENCE/,
  );
});

test("required policy context cannot be satisfied by an empty digest", () => {
  const base = fixture();
  const requirementSemanticsDigest = outputRequirementSemanticsDigest(
    base.input.obligations,
    "evidence",
    "unit_test",
    null,
    "",
    "evidence-contract-v1",
  );
  const evidence = {
    ...base.good,
    relevantPolicyDigest: "",
    requirementSemanticsDigest,
  };
  const projected = {
    ...base.projected,
    relevantPolicyDigest: "",
    requirementSemanticsDigest,
  };
  assert.throws(
    () =>
      buildWorkSkillCandidate({
        ...base.input,
        requirementSnapshot: { policyContext: null } as any,
        evidenceRecords: [evidence],
        context: { ...base.input.context, evidence: [projected] },
      }),
    /NO_TRUSTED_CURRENT_EVIDENCE/,
  );
});

test("candidate fails closed for stale subject, changed environment, or missing evidence", () => {
  const base = fixture();
  assert.throws(
    () =>
      buildWorkSkillCandidate({
        ...base.input,
        context: { ...base.input.context, evidence: [{ ...base.projected, subject: "old-commit" }] },
      }),
    /NO_TRUSTED_CURRENT_EVIDENCE/,
  );
  assert.throws(
    () =>
      buildWorkSkillCandidate({
        ...base.input,
        context: {
          ...base.input.context,
          resourceEnvironments: {
            workspace: { ...base.input.context.resourceEnvironments.workspace, identity: "env:changed" },
          },
        },
      }),
    /NO_TRUSTED_CURRENT_EVIDENCE/,
  );
  assert.throws(
    () =>
      buildWorkSkillCandidate({
        ...base.input,
        context: { ...base.input.context, evidence: [] },
      }),
    /NO_TRUSTED_CURRENT_EVIDENCE/,
  );
});

test("repository scope requires the exact authorized repository and cannot promote work scope", () => {
  const base = fixture();
  const repositoryWork = { ...base.input.work, repositoryId: "repo-1" };
  assert.throws(
    () =>
      buildWorkSkillCandidate({
        ...base.input,
        work: repositoryWork,
        scope: "repository",
        repositoryId: "repo-other",
      }),
    /SKILL_CANDIDATE_REPOSITORY_NOT_AUTHORIZED/,
  );
  const candidate = buildWorkSkillCandidate({ ...base.input });
  const common = {
    subjectRevision: candidate.subjectRevision,
    requirementSemanticsDigest: candidate.requirementSemanticsDigests[0]!,
    relevantPolicyDigest: candidate.relevantPolicyDigests[0]!,
    executionContractDigest: candidate.executionContractDigests[0]!,
    environmentIdentity: candidate.environmentIdentities[0]!,
  };
  assert.equal(
    isWorkSkillCandidateApplicable(candidate, { ...common, scope: "work", workItemId: candidate.workItemId }),
    true,
  );
  assert.equal(
    isWorkSkillCandidateApplicable(candidate, { ...common, scope: "work", workItemId: "other-work" }),
    false,
  );
  assert.equal(isWorkSkillCandidateApplicable(candidate, { ...common, scope: "team" }), false);
});

test("mining is owner-scoped and rejects active or non-Dynamic-DAG WorkItems", () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-mining-owner-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  try {
    const work = store.createOrReuseWork(
      {
        principalId: "owner",
        scope: "team",
        idempotencyKey: "active-work",
        sourceType: "mcp",
        title: "Active task",
        description: "not complete",
        workflowId: "investigation",
      },
      100,
    );
    store.ensureRequirementSnapshot(work.workItemId, 100);
    assert.throws(
      () =>
        mineWorkSkillCandidate(store, {
          workItemId: work.workItemId,
          principalId: "other",
          scope: "team",
          candidateScope: "work",
        }),
      /WORK_NOT_FOUND_OR_FORBIDDEN/,
    );
    assert.throws(
      () =>
        mineWorkSkillCandidate(store, {
          workItemId: work.workItemId,
          principalId: "owner",
          scope: "team",
          candidateScope: "work",
        }),
      /WORK_NOT_COMPLETED/,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
