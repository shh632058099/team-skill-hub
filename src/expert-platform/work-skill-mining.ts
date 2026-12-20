import { createHash } from "node:crypto";
import { canonicalResourceIdentity, type DagContext } from "./work-dag.js";
import { getEvidenceContract, verifyWorkDagOutputContractSnapshot } from "./work-dag-output-contracts.js";
import { outputRequirementSemanticsDigest } from "./work-dag-requirements.js";
import { workDagRelevantPolicyDigest } from "./work-dag-policy-context.js";
import type { WorkDagEvidenceRecord, WorkDagNodeExecutionRecord, WorkDagRevisionRecord } from "./work-dag-runtime.js";
import { WorkOrchestrationStore, type WorkItemRecord } from "./work-orchestration-store.js";

export type WorkSkillScope = "work" | "repository";

export function workSkillBundleSubmissionKey(
  candidateSubmissionKey: string,
  repository: string,
  namespace: string,
): string {
  const payload = JSON.stringify({
    candidateSubmissionKey,
    repository: repository.trim(),
    namespace: namespace.trim(),
  });
  return "work-skill-mining:" + createHash("sha256").update(payload).digest("hex");
}

export interface WorkSkillCandidateFile {
  readonly path: string;
  readonly content: string;
}

export interface WorkSkillCandidate {
  readonly candidateId: string;
  readonly skillPath: string;
  readonly scope: WorkSkillScope;
  readonly workItemId: string;
  readonly repositoryId: string | null;
  readonly subjectRevision: string;
  readonly dagRevision: number;
  readonly requirementRevision: number;
  readonly policyRevision: string;
  readonly policyContextRequired: boolean;
  readonly requirementSemanticsDigests: readonly string[];
  readonly relevantPolicyDigests: readonly string[];
  readonly executionContractDigests: readonly string[];
  readonly environmentIdentities: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly submissionKey: string;
  readonly files: readonly WorkSkillCandidateFile[];
}

export interface WorkSkillCandidateApplicability {
  scope: "work" | "repository" | "expert" | "team";
  workItemId?: string;
  repositoryId?: string;
  subjectRevision: string;
  requirementSemanticsDigest: string;
  relevantPolicyDigest: string;
  executionContractDigest: string;
  environmentIdentity: string;
}

export interface BuildWorkSkillCandidateInput {
  work: WorkItemRecord;
  revision: WorkDagRevisionRecord;
  executions: readonly WorkDagNodeExecutionRecord[];
  evidenceRecords: readonly WorkDagEvidenceRecord[];
  context: DagContext;
  requirementSnapshot: ReturnType<WorkOrchestrationStore["getRequirementSnapshot"]>;
  obligations: ReturnType<WorkOrchestrationStore["getEffectiveDagObligations"]>;
  scope: WorkSkillScope;
  repositoryId?: string;
  skillPath?: string;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values.filter(Boolean))].sort();
}

function safeTitle(value: string): string {
  return (
    value
      .replace(/[\\`*_{}\[\]()#+.!|>~-]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160) || "Verified workflow"
  );
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "verified-workflow"
  );
}

function requireSkillPath(value: string): string {
  const path = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(path)) throw new Error("INVALID_SKILL_PATH");
  return path;
}

export function isWorkSkillCandidateApplicable(
  candidate: WorkSkillCandidate,
  target: WorkSkillCandidateApplicability,
): boolean {
  if (candidate.scope === "work") {
    if (target.scope !== "work" || target.workItemId !== candidate.workItemId) return false;
  } else if (candidate.scope === "repository") {
    if (target.scope !== "repository" || target.repositoryId !== candidate.repositoryId) return false;
  } else {
    return false;
  }
  const policyCompatible = candidate.policyContextRequired
    ? candidate.relevantPolicyDigests.includes(target.relevantPolicyDigest)
    : target.relevantPolicyDigest === "";
  return (
    target.subjectRevision === candidate.subjectRevision &&
    candidate.requirementSemanticsDigests.includes(target.requirementSemanticsDigest) &&
    policyCompatible &&
    candidate.executionContractDigests.includes(target.executionContractDigest) &&
    candidate.environmentIdentities.includes(target.environmentIdentity)
  );
}

/** Deterministic, fail-closed candidate builder. It never writes to a Skill repository. */
export function buildWorkSkillCandidate(input: BuildWorkSkillCandidateInput): WorkSkillCandidate {
  const { work, revision, context, requirementSnapshot } = input;
  if (work.status !== "completed" || work.completedAt === null) throw new Error("WORK_NOT_COMPLETED");
  if (
    work.orchestrationEngine !== "dynamic-dag" ||
    work.currentDagRevision < 1 ||
    revision.revision !== work.currentDagRevision
  ) {
    throw new Error("WORK_DAG_REVISION_NOT_CURRENT");
  }
  if (!work.currentSubjectRevision) throw new Error("WORK_SUBJECT_REVISION_REQUIRED");
  const outputSnapshot = revision.outputContractSnapshot;
  if (!outputSnapshot || !verifyWorkDagOutputContractSnapshot(outputSnapshot))
    throw new Error("OUTPUT_CONTRACT_SNAPSHOT_INVALID");
  if (input.scope === "repository") {
    if (!work.repositoryId || input.repositoryId !== work.repositoryId)
      throw new Error("SKILL_CANDIDATE_REPOSITORY_NOT_AUTHORIZED");
    if (outputSnapshot.primaryResource !== "repo:" + work.repositoryId)
      throw new Error("SKILL_CANDIDATE_REPOSITORY_SCOPE_MISMATCH");
  }

  const trusted: WorkDagEvidenceRecord[] = [];
  const policyContextRequirements = new Set<boolean>();
  const seenEvidenceIds = new Set<string>();
  for (const projected of context.evidence) {
    if (
      projected.stale !== false ||
      projected.passed !== true ||
      !projected.sourceExecutionId ||
      projected.subject !== work.currentSubjectRevision
    )
      continue;
    const matches = input.evidenceRecords.filter(
      (record) =>
        record.workItemId === work.workItemId &&
        record.type === projected.type &&
        record.subjectRevision === projected.subject &&
        record.resourceIdentity === (projected.resource ?? null) &&
        record.sourceExecutionId === projected.sourceExecutionId &&
        record.createdAt === projected.createdAt &&
        record.passed === projected.passed,
    );
    if (matches.length !== 1) continue;
    const evidence = matches[0]!;
    if (seenEvidenceIds.has(evidence.evidenceId)) continue;
    const executionMatches = input.executions.filter(
      (execution) =>
        execution.nodeExecutionId === evidence.sourceExecutionId &&
        execution.createdDagRevision === revision.revision &&
        execution.state === "succeeded",
    );
    if (executionMatches.length !== 1) continue;
    const execution = executionMatches[0]!;
    const sourceNode = revision.graph.nodes.find((node) => node.id === execution.nodeId);
    if (
      !sourceNode ||
      !evidence.verifierIdentity ||
      !evidence.verificationStepId ||
      !evidence.executionContractId ||
      !evidence.executionContractDigest ||
      !evidence.providerId ||
      !evidence.providerVersion ||
      !evidence.environmentIdentity ||
      evidence.environmentRevision === null ||
      !evidence.environmentImageDigest
    )
      continue;
    const contract = getEvidenceContract(evidence.type, outputSnapshot);
    if (!contract || evidence.contractVersion !== outputSnapshot.version || evidence.contractDigest !== contract.digest)
      continue;
    const resource = canonicalResourceIdentity(evidence.resourceIdentity, outputSnapshot.primaryResource);
    if (contract.scope === "resource" && !resource) continue;
    if (input.scope === "repository" && resource !== "repo:" + work.repositoryId) continue;
    if (contract.validity.policyContext === "required" && !requirementSnapshot.policyContext) continue;
    const expectedPolicyDigest =
      contract.validity.policyContext === "required"
        ? workDagRelevantPolicyDigest(
            requirementSnapshot.policyContext,
            resource,
            sourceNode.kind === "external_action" ? sourceNode.capability : undefined,
          )
        : "";
    if (contract.validity.policyContext === "required" && !expectedPolicyDigest) continue;
    if (evidence.relevantPolicyDigest !== expectedPolicyDigest) continue;
    const expectedRequirementDigest =
      contract.validity.requirementSemantics === "required"
        ? outputRequirementSemanticsDigest(
            input.obligations,
            "evidence",
            evidence.type,
            resource,
            expectedPolicyDigest,
            contract.digest,
          )
        : "";
    if (evidence.requirementSemanticsDigest !== expectedRequirementDigest) continue;
    const environment = context.resourceEnvironments?.[resource ?? "workspace"];
    if (
      !environment ||
      environment.identity !== evidence.environmentIdentity ||
      environment.revision !== evidence.environmentRevision ||
      environment.imageDigest !== evidence.environmentImageDigest
    )
      continue;
    trusted.push(evidence);
    policyContextRequirements.add(contract.validity.policyContext === "required");
    seenEvidenceIds.add(evidence.evidenceId);
  }
  if (!trusted.length) throw new Error("NO_TRUSTED_CURRENT_EVIDENCE");
  if (policyContextRequirements.size !== 1) throw new Error("SKILL_CANDIDATE_POLICY_SCOPE_INCOMPATIBLE");
  const policyContextRequired = policyContextRequirements.has(true);
  trusted.sort((a, b) => a.type.localeCompare(b.type) || a.evidenceId.localeCompare(b.evidenceId));

  const environmentIdentities = sortedUnique(trusted.map((item) => item.environmentIdentity ?? ""));
  const requirementSemanticsDigests = sortedUnique(trusted.map((item) => item.requirementSemanticsDigest));
  const relevantPolicyDigests = sortedUnique(trusted.map((item) => item.relevantPolicyDigest));
  const executionContractDigests = sortedUnique(trusted.map((item) => item.executionContractDigest ?? ""));
  if (
    input.scope === "repository" &&
    (environmentIdentities.length !== 1 ||
      requirementSemanticsDigests.length !== 1 ||
      (policyContextRequired ? relevantPolicyDigests.length !== 1 : relevantPolicyDigests.length !== 0) ||
      executionContractDigests.length !== 1 ||
      sortedUnique(trusted.map((item) => item.subjectRevision ?? "")).length !== 1)
  ) {
    throw new Error("SKILL_CANDIDATE_SCOPE_INCOMPATIBLE");
  }

  const skillPath = requireSkillPath(input.skillPath ?? slugify(work.title) + "-" + work.workItemId.slice(0, 8));
  const title = safeTitle(work.title);
  const provenance = {
    schemaVersion: 1,
    scope: {
      type: input.scope,
      workItemId: work.workItemId,
      repositoryId: input.scope === "repository" ? work.repositoryId : null,
    },
    source: {
      subjectRevision: work.currentSubjectRevision,
      dagRevision: revision.revision,
      requirementRevision: work.currentRequirementRevision,
      policyRevision: revision.policyRevision,
      policyContextRequired,
    },
    compatibility: {
      requirementSemanticsDigests,
      relevantPolicyDigests,
      executionContractDigests,
      environmentIdentities,
    },
    evidence: trusted.map((item) => ({
      evidenceId: item.evidenceId,
      type: item.type,
      sourceExecutionId: item.sourceExecutionId,
      subjectRevision: item.subjectRevision,
      resourceIdentity: item.resourceIdentity,
      verifierIdentity: item.verifierIdentity,
      verificationStepId: item.verificationStepId,
      providerId: item.providerId,
      providerVersion: item.providerVersion,
      contractVersion: item.contractVersion,
      contractDigest: item.contractDigest,
      requirementSemanticsDigest: item.requirementSemanticsDigest,
      relevantPolicyDigest: item.relevantPolicyDigest,
      executionContractId: item.executionContractId,
      executionContractDigest: item.executionContractDigest,
      environmentIdentity: item.environmentIdentity,
      environmentRevision: item.environmentRevision,
      environmentImageDigest: item.environmentImageDigest,
      createdAt: item.createdAt,
    })),
    exclusions: [
      "raw prompts",
      "model summaries",
      "stdout/stderr",
      "artifact URLs and contents",
      "stale or ambiguous evidence",
    ],
  };
  const skillContent = [
    "---",
    "name: " + skillPath,
    "description: " +
      JSON.stringify(
        "Evidence-derived workflow guidance for " +
          title +
          ". Pending human review; applicability is restricted by provenance.",
      ),
    "---",
    "",
    "# Verified workflow: " + title,
    "",
    "This is a deterministic candidate derived from a completed Dynamic DAG WorkItem. It is not automatically installed or promoted.",
    "",
    "## Applicability",
    "",
    "- Scope: " + input.scope,
    "- WorkItem: `" + work.workItemId + "`",
    ...(input.scope === "repository" ? ["- Repository: `" + work.repositoryId + "`"] : []),
    "- Subject revision: `" + work.currentSubjectRevision + "`",
    "- DAG revision: " + revision.revision,
    "",
    "## Conservative workflow guidance",
    "",
    "1. Bind every action to the exact subject revision and resource identity before execution.",
    "2. Reuse only verification steps and execution contracts represented by the current passing evidence.",
    "3. Treat completion as proven only by current, non-stale evidence from a successful source execution.",
    "4. Revalidate requirement semantics, relevant policy, execution contract, and environment before reuse.",
    "5. If any binding is missing, stale, ambiguous, or incompatible, stop and request review rather than inferring success.",
    "",
    "## Verified evidence",
    "",
    ...trusted.map(
      (item) =>
        "- `" +
        item.type +
        "` — verification step `" +
        item.verificationStepId +
        "`, provider `" +
        item.providerId +
        "@" +
        item.providerVersion +
        "`.",
    ),
    "",
    "## Provenance",
    "",
    "See the adjacent `provenance.json` for exact evidence IDs, source execution IDs, subject revision, and compatibility digests.",
    "This candidate intentionally excludes raw prompts, model-generated summaries, stdout/stderr, and artifact URLs or contents.",
    "",
  ].join("\n");
  const provenanceContent = JSON.stringify(provenance, null, 2) + "\n";
  const files: WorkSkillCandidateFile[] = [
    { path: "SKILL.md", content: skillContent },
    { path: "provenance.json", content: provenanceContent },
  ];
  const submissionPayload = JSON.stringify({
    workItemId: work.workItemId,
    scope: input.scope,
    repositoryId: input.scope === "repository" ? work.repositoryId : null,
    skillPath,
    files,
  });
  const digest = createHash("sha256").update(submissionPayload).digest("hex");
  return Object.freeze({
    candidateId: "work-skill-" + digest.slice(0, 16),
    skillPath,
    scope: input.scope,
    workItemId: work.workItemId,
    repositoryId: input.scope === "repository" ? work.repositoryId : null,
    subjectRevision: work.currentSubjectRevision,
    dagRevision: revision.revision,
    requirementRevision: work.currentRequirementRevision,
    policyRevision: revision.policyRevision,
    policyContextRequired,
    requirementSemanticsDigests: Object.freeze(requirementSemanticsDigests),
    relevantPolicyDigests: Object.freeze(relevantPolicyDigests),
    executionContractDigests: Object.freeze(executionContractDigests),
    environmentIdentities: Object.freeze(environmentIdentities),
    evidenceIds: Object.freeze(trusted.map((item) => item.evidenceId)),
    submissionKey: "work-skill-mining:" + digest,
    files: Object.freeze(files.map((file) => Object.freeze(file))),
  });
}

export function mineWorkSkillCandidate(
  store: WorkOrchestrationStore,
  input: {
    workItemId: string;
    principalId: string;
    scope: string;
    candidateScope: WorkSkillScope;
    repositoryId?: string;
    skillPath?: string;
  },
): WorkSkillCandidate {
  const work = store.getWork(input.workItemId, input.principalId, input.scope);
  if (work.status !== "completed" || work.completedAt === null) throw new Error("WORK_NOT_COMPLETED");
  if (work.orchestrationEngine !== "dynamic-dag" || work.currentDagRevision < 1)
    throw new Error("WORK_DAG_REVISION_NOT_CURRENT");
  const revision = store.getDagRevision(work.workItemId, work.currentDagRevision);
  const context = store.getDagContext(work.workItemId);
  const requirementSnapshot = store.getRequirementSnapshot(work.workItemId, work.currentRequirementRevision);
  return buildWorkSkillCandidate({
    work,
    revision,
    context,
    requirementSnapshot,
    executions: store.listDagExecutions(work.workItemId),
    evidenceRecords: store.listDagEvidence(work.workItemId),
    obligations: store.getEffectiveDagObligations(work.workItemId),
    scope: input.candidateScope,
    repositoryId: input.repositoryId,
    skillPath: input.skillPath,
  });
}
