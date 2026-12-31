import { createHash, randomUUID } from "node:crypto";
import type { ExpertDispatchService, ResolvedDispatch } from "./expert-dispatch-service.js";
import type { ExpertTaskFeedbackInput, ExpertTaskStore, TaskRecord, TaskRunTurnRecord } from "./task-store.js";
import {
  type CompletionGateResult,
  type ReviewDecision,
  type ReviewDecisionRecord,
  type WorkApprovalRecord,
  type WorkAttemptReason,
  type WorkAttemptRecord,
  type WorkActorKind,
  type WorkEventActor,
  type WorkEvidenceRecord,
  type WorkItemRecord,
  type WorkOrchestrationClaim,
  type WorkOrchestrationFence,
  type WorkReworkRequest,
  type WorkSourceObservationRecord,
  type WorkSubmission,
  type WorkspaceRecord,
  WorkOrchestrationStore,
} from "./work-orchestration-store.js";
import { WorkPublicationStore, type WorkPublicationRecord } from "./work-publication-store.js";
import { WorkChangeRequestStore, type WorkChangeRequestRecord } from "./work-change-request-store.js";
import { buildPublicationCommitMetadata, buildWorkBranchName } from "./publication-policy.js";
import { normalizeVerificationPolicy, type VerificationPolicyStep } from "./verification-policy.js";
import type { WorkDagDeliveryTarget } from "./work-dag-delivery-adapters.js";
import { subjectForResource } from "./work-dag.js";
import { buildProviderExecutionDiagnostics } from "./work-dag-output-contracts.js";
import { deterministicWorkspaceFailureCode } from "./executor-failure.js";
import { parseAgentReviewResult } from "./work-review.js";
import {
  evaluateFrozenDeliveryBatch,
  type BoundDeliveryBatchEvidence,
  type DeliveryBatchFacts,
} from "./workspace-delivery-batch.js";
import type {
  DeliveryIssueSyncRecord,
  DeliveryMemberDescriptionSyncRecord,
  FrozenDeliveryBatch,
  WorkspaceDeliveryBatchStore,
} from "./workspace-delivery-batch-store.js";
import {
  buildDeliveryBatchEvidenceSummary,
  isEligibleParentDeliveryContinuation,
} from "./workspace-delivery-coordinator.js";
import { renderManagedDeliveryDescription } from "./workspace-delivery-description.js";
import {
  detectPreviousTaskConflicts,
  type PreviousTaskModification,
  type PreviousTaskPathConflict,
} from "./workspace-previous-task-conflict.js";
import {
  evaluateCrossAttemptRedelivery,
  type RedeliveryCheckInput,
  type RedeliveryPlan,
} from "./workspace-redelivery-guard.js";

export interface SubmitWorkInput extends WorkSubmission {
  sourceSessionId?: string;
  sourceClient?: string;
  sourceRequestId?: string;
}

export interface WorkDeliveryBatchView {
  batchId: string;
  workAttemptId: string;
  subjectRevision: string;
  members: Array<{
    repositoryId: string;
    publicationState: WorkPublicationRecord["state"] | null;
    publicationError: string | null;
    changeRequestId: string | null;
    changeRequestState: WorkChangeRequestRecord["state"] | null;
    changeRequestUrl: string | null;
    changeRequestError: string | null;
    descriptionStatus: DeliveryMemberDescriptionSyncRecord["status"] | null;
    descriptionError: string | null;
  }>;
  issueStatus: DeliveryIssueSyncRecord["status"] | null;
  issueError: string | null;
  issueReadyUrls: string[] | null;
}

export interface WorkDetail {
  work: WorkItemRecord;
  attempts: WorkAttemptRecord[];
  deliveryBatch?: WorkDeliveryBatchView | null;
  evidence: WorkEvidenceRecord[];
  sourceObservations: WorkSourceObservationRecord[];
  currentTask: TaskRecord | null;
  reviewTask: TaskRecord | null;
  turns: TaskRunTurnRecord[];
  workspace: WorkspaceRecord | null;
  verification: {
    requiredEvidence: string[];
    requiredSteps: TaskRecord["validationSnapshot"];
    results: TaskRecord["verificationResults"];
    passed: number;
    failed: number;
  };
  gate: CompletionGateResult;
  runtime: {
    requiredProfile: string | null;
    effectiveProfile: string | null;
  };
  workspaceChangeSummary: TaskRecord["workspaceChangeSummary"];
  reviews: ReviewDecisionRecord[];
  approvals: WorkApprovalRecord[];
  dag: {
    currentRevision: number;
    requirementRevision: number;
    revision: ReturnType<WorkOrchestrationStore["getDagRevision"]> | null;
    revisions: ReturnType<WorkOrchestrationStore["listDagRevisions"]>;
    requirementSnapshot: ReturnType<WorkOrchestrationStore["getRequirementSnapshot"]> | null;
    replanRequests: ReturnType<WorkOrchestrationStore["listDagReplanRequests"]>;
    proposals: ReturnType<WorkOrchestrationStore["listDagProposals"]>;
    executions: ReturnType<WorkOrchestrationStore["listDagExecutions"]>;
    facts: ReturnType<WorkOrchestrationStore["listDagFacts"]>;
    evidence: ReturnType<WorkOrchestrationStore["listDagEvidence"]>;
    evidenceView: Array<
      ReturnType<WorkOrchestrationStore["listDagEvidence"]>[number] & {
        stale: boolean;
      }
    >;
    artifacts: ReturnType<WorkOrchestrationStore["listDagArtifacts"]>;
    waits: ReturnType<WorkOrchestrationStore["listDagWaits"]>;
    lateResults: ReturnType<WorkOrchestrationStore["listDagLateResults"]>;
    decisions: ReturnType<WorkOrchestrationStore["listDagDecisions"]>;
    completion: ReturnType<WorkOrchestrationStore["evaluateDagCompletion"]>;
  } | null;
  publication: {
    publicationId: string;
    state: WorkPublicationRecord["state"];
    sourceSubjectRevision: string;
    repositoryId: string;
    publicationPolicyRevision: number;
    branchName: string;
    commitSha: string | null;
    treeSha: string | null;
    artifactRef: string | null;
    approvalState: "pending" | "approved" | "rejected";
    retryCount: number;
    nextAttemptAt: number | null;
    lastErrorCode: string | null;
    lastErrorContext: string | null;
    preparedAt: number | null;
    approvedAt: number | null;
    pushedAt: number | null;
  } | null;
  publications?: Array<{
    publicationId: string;
    state: WorkPublicationRecord["state"];
    sourceSubjectRevision: string;
    repositoryId: string;
    publicationPolicyRevision: number;
    branchName: string;
    commitSha: string | null;
    treeSha: string | null;
    artifactRef: string | null;
    approvalState: "pending" | "approved" | "rejected";
    retryCount: number;
    nextAttemptAt: number | null;
    lastErrorCode: string | null;
    lastErrorContext: string | null;
    preparedAt: number | null;
    approvedAt: number | null;
    pushedAt: number | null;
  }>;
  changeRequest: {
    changeRequestId: string;
    publicationId: string;
    repositoryId?: string | null;
    repositoryIdentity?: string;
    repositoryUrl?: string;
    state: WorkChangeRequestRecord["state"];
    provider: string | null;
    externalId: string | null;
    url: string | null;
    headBranch: string;
    headCommit: string;
    baseBranch: string;
    retryCount: number;
    nextAttemptAt: number | null;
    lastErrorCode: string | null;
  } | null;
  changeRequests?: Array<{
    changeRequestId: string;
    publicationId: string;
    repositoryId?: string | null;
    repositoryIdentity?: string;
    repositoryUrl?: string;
    state: WorkChangeRequestRecord["state"];
    provider: string | null;
    externalId: string | null;
    url: string | null;
    headBranch: string;
    headCommit: string;
    baseBranch: string;
    retryCount: number;
    nextAttemptAt: number | null;
    lastErrorCode: string | null;
  }>;
}

export interface WorkReviewInput {
  expectedRevision: number;
  subjectRevision: string;
  decision: ReviewDecision;
  reason?: string;
  actorPrincipalId?: string;
  actorId?: string;
  actorKind?: WorkActorKind;
  actorSource?: string;
}

export interface WorkApprovalInput {
  expectedRevision: number;
  subjectRevision: string;
  approvalScope: "work_completion" | "publish_work_branch";
  decision: "approved" | "rejected";
}

export interface WorkApprovalActor {
  actor: string;
  role: "admin" | "developer";
  actorKind?: WorkActorKind;
  actorSource?: string;
}

const TERMINAL_WORK = new Set(["completed", "failed", "cancelled"]);

function isBlocker(reason: string): string | null {
  const normalized = reason.trim().toUpperCase();
  if (deterministicWorkspaceFailureCode(normalized)) return "policy_blocked";
  if (normalized.includes("MISSING_PERMISSION") || normalized.includes("PERMISSION_DENIED"))
    return "missing_permission";
  if (normalized.includes("MISSING_SECRET") || normalized.includes("SECRET_REQUIRED")) return "missing_secret";
  if (normalized.includes("MISSING_TOOL") || normalized.includes("TOOL_REQUIRED")) return "missing_tool";
  if (normalized.includes("APPROVAL_REQUIRED")) return "approval_required";
  if (
    normalized.includes("REPOSITORY_FORBIDDEN") ||
    normalized.includes("REPOSITORY_ACCESS") ||
    normalized.includes("REPOSITORY_UNAVAILABLE")
  ) {
    return "repository_access";
  }
  if (normalized.includes("OPERATOR_INPUT")) return "operator_input";
  if (normalized.includes("SOURCE_REPOSITORY_UNAVAILABLE")) return "repository_access";
  if (normalized.includes("DEPLOYMENT_REQUIRED") || normalized.includes("REPOSITORY_REQUIRED")) return "operator_input";
  if (normalized.includes("EXPERT_NOT_FOUND") || normalized.includes("EXPERT_UNAVAILABLE"))
    return "resource_unavailable";
  if (
    normalized.includes("DEPLOYMENT_FORBIDDEN") ||
    normalized.includes("RUNTIME_PROFILE_MISMATCH") ||
    normalized.includes("RUNTIME_PROFILE_UNAVAILABLE") ||
    normalized.includes("RUNTIME_PROFILE_UNSUPPORTED") ||
    normalized.includes("RUNTIME_PROFILE_REQUIRED") ||
    normalized.includes("WORKSPACE_WRITE_NOT_ALLOWED") ||
    normalized.includes("EXPERT_FORBIDDEN") ||
    normalized.includes("MCP_PROFILE_TOOL_NOT_ALLOWED") ||
    normalized.includes("VERIFICATION_POLICY_") ||
    normalized.includes("STALE_DEPLOYMENT_CONFIG") ||
    normalized.includes("INVALID_PINNED_DISPATCH_BINDING")
  ) {
    return "policy_blocked";
  }
  return null;
}

function blockerMetadata(
  blocker: string,
  work: WorkItemRecord,
): {
  resumeCondition: string;
  blockedByType: string;
  blockedByRef?: string;
} {
  const blockedByType =
    blocker === "missing_permission"
      ? "permission"
      : blocker === "missing_secret"
        ? "secret"
        : blocker === "missing_tool"
          ? "tool"
          : blocker === "approval_required"
            ? "approval"
            : blocker === "repository_access"
              ? "repository"
              : blocker === "operator_input"
                ? "operator"
                : blocker === "resource_unavailable"
                  ? "resource"
                  : blocker === "policy_blocked"
                    ? "policy"
                    : "condition";
  const blockedByRef =
    blockedByType === "repository"
      ? (work.repositoryId ?? undefined)
      : blockedByType === "policy" || blockedByType === "resource"
        ? (work.requestedDeploymentId ?? work.requestedExpertId ?? undefined)
        : undefined;
  return { resumeCondition: "manual", blockedByType, ...(blockedByRef ? { blockedByRef } : {}) };
}

function isRetryable(reason: string): boolean {
  const normalized = reason.trim().toUpperCase();
  return ["TEMPORARY", "NETWORK", "TIMEOUT", "UNAVAILABLE", "EXECUTION_FAILED", "WORKER_LOST", "LEASE_EXPIRED"].some(
    (token) => normalized.includes(token),
  );
}

function requiredWorkspaceAccessForWork(
  work: Pick<WorkItemRecord, "workspaceMutationAuthorization">,
): "read-only" | "read-write" {
  return work.workspaceMutationAuthorization === "allowed" ? "read-write" : "read-only";
}

function preferredBackendForWork(work: WorkItemRecord): "claude" | "codex" | undefined {
  const source = (work.sourceScope ?? "").split("/", 1)[0]!.toLowerCase();
  if (source.includes("claude")) return "claude";
  if (source.includes("codex")) return "codex";
  return undefined;
}

function effectiveVerificationSteps(work: WorkItemRecord, resolved: ResolvedDispatch): VerificationPolicyStep[] {
  const baseSteps = work.policyContextSeed.verificationSteps ?? [];
  const repositorySteps =
    work.workspaceMutationAuthorization === "allowed"
      ? (resolved.deploymentSnapshot?.repository?.verificationPolicy?.required ?? [])
      : [];
  let steps: VerificationPolicyStep[];
  try {
    steps = normalizeVerificationPolicy([...baseSteps, ...repositorySteps], { allowInternalTargetCommand: true });
  } catch {
    throw new Error("VERIFICATION_POLICY_INVALID");
  }
  const requiredVerificationTypes = [
    ...new Set(
      work.pinnedPolicyObligations
        .filter(
          (obligation) =>
            obligation.satisfaction.kind === "evidence" &&
            ["build", "unit_test"].includes(obligation.satisfaction.type),
        )
        .map((obligation) => (obligation.satisfaction.kind === "evidence" ? obligation.satisfaction.type : "")),
    ),
  ];
  if (requiredVerificationTypes.length > 0) {
    const evidenceTypes = new Set(steps.map((step) => step.evidenceType));
    const missing = requiredVerificationTypes.filter((type) => !evidenceTypes.has(type));
    if (missing.length > 0) throw new Error("VERIFICATION_POLICY_MISSING:" + missing.join(","));
  }
  return steps;
}

function resultSubject(task: TaskRecord): string {
  if (task.workspaceChangeSummary) {
    return `workspace:${task.workspaceChangeSummary.contentRevision}`;
  }
  if (task.commitSha) return task.commitSha;
  return (
    "task-result:" +
    createHash("sha256")
      .update(task.result ?? task.taskId)
      .digest("hex")
  );
}

function workAttemptExecutionProblem(work: WorkItemRecord, attempt: WorkAttemptRecord): string {
  return [
    "You are the execution agent for an existing Team Skill Hub WorkAttempt.",
    `WorkItem: ${work.workItemId}`,
    `WorkAttempt: ${attempt.workAttemptId}`,
    "The durable Work and ExpertTask have already been created by the platform.",
    "Do NOT call submit_work, submit_expert_task, submit_expert_task_auto, or any equivalent tool that creates/delegates another Work or ExpertTask.",
    "Do NOT stop or ask the caller to resubmit merely because the original request mentions Team Skill Hub submission; that orchestration step has already happened.",
    "Work directly in the provided repository/workspace. Use allowed Skill/Knowledge MCP tools only for execution context when useful.",
    "Implement or analyze the requested work. The platform will separately enforce verification, review, rework, branch publication, and completion gates.",
    "",
    "Original work:",
    work.description,
  ].join("\n");
}

function asResolvedDispatch(binding: Record<string, unknown>): ResolvedDispatch {
  const expertId = typeof binding.expertId === "string" ? binding.expertId : "";
  const deploymentId = typeof binding.deploymentId === "string" ? binding.deploymentId : "";
  const selectionMode = binding.selectionMode === "auto" ? "auto" : "explicit";
  const deploymentConfigVersion = Number(binding.deploymentConfigVersion);
  const runtimeProfile = typeof binding.runtimeProfile === "string" ? binding.runtimeProfile : undefined;
  if (!expertId || !deploymentId || !Number.isSafeInteger(deploymentConfigVersion) || deploymentConfigVersion < 1) {
    throw new Error("INVALID_PINNED_DISPATCH_BINDING");
  }
  return {
    expertId,
    selectionMode,
    ...(typeof binding.repositoryId === "string" && binding.repositoryId ? { repositoryId: binding.repositoryId } : {}),
    deploymentId,
    deploymentConfigVersion,
    ...(runtimeProfile ? { runtimeProfile } : {}),
    ...(binding.deploymentSnapshot && typeof binding.deploymentSnapshot === "object"
      ? { deploymentSnapshot: binding.deploymentSnapshot as ResolvedDispatch["deploymentSnapshot"] }
      : {}),
    ...(binding.workspaceAuthorization && typeof binding.workspaceAuthorization === "object"
      ? { workspaceAuthorization: binding.workspaceAuthorization as ResolvedDispatch["workspaceAuthorization"] }
      : {}),
  };
}

function parseReworkRequest(context: string | null): WorkReworkRequest {
  if (!context) throw new Error("INVALID_REWORK_CONTEXT");
  let value: unknown;
  try {
    value = JSON.parse(context);
  } catch {
    throw new Error("INVALID_REWORK_CONTEXT");
  }
  if (!value || typeof value !== "object") throw new Error("INVALID_REWORK_CONTEXT");
  const input = value as Record<string, unknown>;
  if (
    !["human_rework", "review_rework", "policy_replan"].includes(String(input.reason ?? "")) ||
    typeof input.originWorkAttemptId !== "string" ||
    typeof input.createdBy !== "string"
  ) {
    throw new Error("INVALID_REWORK_CONTEXT");
  }
  return {
    reason: input.reason as WorkReworkRequest["reason"],
    originWorkAttemptId: input.originWorkAttemptId,
    ...(typeof input.reviewContext === "string" ? { reviewContext: input.reviewContext } : {}),
    ...(typeof input.whatShouldChange === "string" ? { whatShouldChange: input.whatShouldChange } : {}),
    createdBy: input.createdBy,
  };
}

export class WorkOrchestrator {
  private readonly orchestrationOwnerId = randomUUID();
  private readonly orchestrationLeaseMs = 30_000;
  constructor(
    private readonly workStore: WorkOrchestrationStore,
    private readonly tasks: ExpertTaskStore,
    private readonly dispatch: ExpertDispatchService,
    private readonly workerAvailable: (workerId: string, now: number) => boolean = () => true,
    private readonly publications?: WorkPublicationStore,
    private readonly changeRequests?: WorkChangeRequestStore,
    private readonly deliveryBatches?: WorkspaceDeliveryBatchStore,
    private readonly restoreRecords?: { get: (workAttemptId: string) => { status: string } | null },
  ) {}

  freezeDeliveryBatch(batch: Omit<FrozenDeliveryBatch, "batchId">): FrozenDeliveryBatch {
    if (!this.deliveryBatches) throw new Error("DELIVERY_BATCH_STORE_UNAVAILABLE");
    return this.deliveryBatches.freeze(batch);
  }

  evaluateMultiRepoDeliveryBatch(input: {
    workAttemptId: string;
    members: readonly BoundDeliveryBatchEvidence[];
    issueRequired: boolean;
    issueEvidence?: { batchId: string; workAttemptId: string; subjectRevision: string; verified: boolean };
  }): DeliveryBatchFacts {
    if (!this.deliveryBatches) throw new Error("DELIVERY_BATCH_STORE_UNAVAILABLE");
    const batch = this.deliveryBatches.get(input.workAttemptId);
    if (!batch) throw new Error("DELIVERY_BATCH_NOT_FOUND");
    return evaluateFrozenDeliveryBatch({
      batch,
      members: input.members,
      issueRequired: input.issueRequired,
      ...(input.issueEvidence ? { issueEvidence: input.issueEvidence } : {}),
    });
  }

  checkPreviousTaskConflicts(input: {
    requestedPaths: ReadonlyArray<{ repositoryId: string; relativePath: string }>;
    previousModifications: readonly PreviousTaskModification[];
  }): PreviousTaskPathConflict[] {
    return detectPreviousTaskConflicts(input);
  }

  checkCrossAttemptRedelivery(input: RedeliveryCheckInput): RedeliveryPlan {
    return evaluateCrossAttemptRedelivery(input);
  }

  stageWork(input: SubmitWorkInput, now = Date.now()): WorkDetail {
    const work = this.workStore.createOrReuseWork(input, now);
    this.workStore.ensureRequirementSnapshot(work.workItemId, now);
    // Spec §5.1 / P2-2: Detect potential overlap with prior retained multi-repo WorkItems on the same repository/scope.
    if (!work.reusedExistingWork && this.deliveryBatches && this.changeRequests) {
      try {
        const recentWorks = this.workStore
          .listRecentWorks(input.principalId, input.scope, 20)
          .filter((item) => item.workItemId !== work.workItemId && item.repositoryId === work.repositoryId);
        const previousModifications: PreviousTaskModification[] = [];
        for (const prev of recentWorks) {
          const prevAttempts = this.workStore.listAttempts(prev.workItemId);
          const prevBatch = prevAttempts.map((a) => this.deliveryBatches!.get(a.workAttemptId)).find((b) => b !== null);
          if (!prevBatch) continue;
          const prevCrs = this.changeRequests.listForWork(prev.workItemId);
          for (const member of prevBatch.members) {
            const mrUrls = prevCrs
              .filter((c) => c.repositoryIdentity.startsWith(member.repositoryId) && c.url)
              .map((c) => c.url!);
            const files = [
              ...member.changeSummary.changedFiles,
              ...member.changeSummary.addedFiles,
              ...member.changeSummary.deletedFiles,
            ];
            for (const relativePath of files) {
              previousModifications.push({
                workItemId: prev.workItemId,
                workAttemptId: prevBatch.workAttemptId,
                repositoryId: member.repositoryId,
                relativePath,
                mrUrls,
                restorable: true,
              });
            }
          }
        }
        if (previousModifications.length > 0) {
          const conflicts = this.checkPreviousTaskConflicts({
            requestedPaths: previousModifications.map((m) => ({
              repositoryId: m.repositoryId,
              relativePath: m.relativePath,
            })),
            previousModifications,
          });
          if (conflicts.length > 0) {
            this.workStore.recordAdvisoryEvent(
              work.workItemId,
              null,
              "workspace.previous_task_conflict_advisory",
              { conflictCount: conflicts.length, conflicts: conflicts.slice(0, 20) },
              now,
            );
          }
        }
      } catch {
        /* non-fatal advisory detection */
      }
    }
    const detail = this.detail(work.workItemId, input.principalId, input.scope);
    if (work.reusedExistingWork !== undefined) detail.work.reusedExistingWork = work.reusedExistingWork;
    if (work.deduplicationReason !== undefined) detail.work.deduplicationReason = work.deduplicationReason;
    return detail;
  }

  submitWork(input: SubmitWorkInput, now = Date.now()): WorkDetail {
    const staged = this.stageWork(input, now);
    if (staged.work.orchestrationEngine === "dynamic-dag") return staged;
    return this.reconcileWork(staged.work.workItemId, input.principalId, input.scope, now);
  }

  getWork(workItemId: string, principalId: string, scope: string): WorkDetail {
    return this.detail(workItemId, principalId, scope);
  }

  reconcileSourceObservation(observationId: string, principalId: string, scope: string, now = Date.now()): WorkDetail {
    const observation = this.workStore.getSourceObservation(observationId);
    const initialWork = this.workStore.getWork(observation.workItemId, principalId, scope);
    if (observation.reconciledAt !== null) return this.detail(initialWork.workItemId, principalId, scope);
    if (TERMINAL_WORK.has(initialWork.status)) {
      this.workStore.markSourceObservationReconciled(observationId, "noop", now);
      return this.detail(initialWork.workItemId, principalId, scope);
    }
    let claim: WorkOrchestrationClaim;
    try {
      claim = this.workStore.claimWorkForOrchestration(
        initialWork.workItemId,
        this.orchestrationOwnerId,
        now,
        this.orchestrationLeaseMs,
      );
    } catch (error) {
      // The Work may become terminal after the initial read but before the claim.
      // Preserve terminal immutability while closing the pending source observation.
      const current = this.workStore.getWork(initialWork.workItemId, principalId, scope);
      if (!TERMINAL_WORK.has(current.status)) throw error;
      this.workStore.markSourceObservationReconciled(observationId, "noop", now);
      return this.detail(initialWork.workItemId, principalId, scope);
    }
    try {
      const fence = this.orchestrationFence(claim.epoch, now);
      this.workStore.assertWorkOrchestrationClaim(initialWork.workItemId, this.orchestrationOwnerId, claim.epoch, now);
      return this.reconcileSourceObservationClaimed(observationId, principalId, scope, now, fence);
    } finally {
      this.workStore.releaseWorkOrchestrationClaim(initialWork.workItemId, this.orchestrationOwnerId, claim.epoch, now);
    }
  }

  private reconcileSourceObservationClaimed(
    observationId: string,
    principalId: string,
    scope: string,
    now: number,
    _fence: WorkOrchestrationFence,
  ): WorkDetail {
    const currentObservation = this.workStore.getSourceObservation(observationId);
    const work = this.workStore.getWork(currentObservation.workItemId, principalId, scope);
    if (currentObservation.reconciledAt !== null) return this.detail(work.workItemId, principalId, scope);
    if (currentObservation.state === "active") {
      this.workStore.markSourceObservationReconciled(observationId, "noop", now);
      return this.detail(work.workItemId, principalId, scope);
    }
    if (TERMINAL_WORK.has(work.status)) {
      this.workStore.markSourceObservationReconciled(observationId, "noop", now);
      return this.detail(work.workItemId, principalId, scope);
    }
    const policy = work.lifecyclePolicy.sourceTerminal;
    if (work.status === "waiting_review" && policy.waitingReview === "retain_review") {
      this.workStore.markSourceObservationReconciled(observationId, "retain_review", now);
      return this.detail(work.workItemId, principalId, scope);
    }
    this.cancelWork(work.workItemId, principalId, scope, now);
    this.workStore.markSourceObservationReconciled(observationId, "cancel", now);
    return this.detail(work.workItemId, principalId, scope);
  }

  private reconcilePendingSourceForClaimedWork(
    workItemId: string,
    principalId: string,
    scope: string,
    now: number,
    fence: WorkOrchestrationFence,
  ): WorkItemRecord {
    for (const observationId of this.workStore.listPendingSourceObservationIdsForWork(workItemId, 100)) {
      this.reconcileSourceObservationClaimed(observationId, principalId, scope, now, fence);
      const current = this.workStore.getWork(workItemId, principalId, scope);
      if (TERMINAL_WORK.has(current.status)) return current;
    }
    return this.workStore.getWork(workItemId, principalId, scope);
  }

  requestContinuation(
    workItemId: string,
    principalId: string,
    scope: string,
    reason: string,
    now = Date.now(),
    fence?: WorkOrchestrationFence,
  ): WorkDetail {
    const normalizedReason = reason.trim();
    if (!normalizedReason || normalizedReason.length > 500) throw new Error("INVALID_CONTINUATION_REASON");
    const work = this.workStore.getWork(workItemId, principalId, scope);
    if (TERMINAL_WORK.has(work.status)) throw new Error("WORK_ALREADY_TERMINAL");
    const attempt = this.workStore.getActiveAttempt(workItemId);
    if (!attempt?.taskId) throw new Error("ACTIVE_WORK_ATTEMPT_REQUIRED");
    const task = this.tasks.get(attempt.taskId, principalId, scope);
    if (task.status !== "succeeded" || !task.runId) throw new Error("TASK_CONTINUATION_NOT_ALLOWED");
    if (!attempt.workspaceId) {
      this.workStore.blockWork(
        work.workItemId,
        work.principalId,
        work.scope,
        work.stateRevision,
        "workspace_unavailable",
        "WORKSPACE_NOT_ALLOCATED",
        now,
        { resumeCondition: "manual", blockedByType: "workspace", blockedByRef: attempt.workAttemptId },
        fence,
      );
      return this.detail(workItemId, principalId, scope);
    }
    const workspace = this.workStore.getWorkspace(attempt.workspaceId);
    if (!workspace.ownerWorkerId || !workspace.path || ["removed", "failed"].includes(workspace.state)) {
      this.workStore.blockWork(
        work.workItemId,
        work.principalId,
        work.scope,
        work.stateRevision,
        "workspace_unavailable",
        "WORKSPACE_OWNER_UNAVAILABLE",
        now,
        {
          resumeCondition: "manual",
          blockedByType: "workspace",
          blockedByRef: workspace.ownerWorkerId ?? workspace.workspaceId,
        },
        fence,
      );
      return this.detail(workItemId, principalId, scope);
    }
    if (!this.workerAvailable(workspace.ownerWorkerId, now)) {
      this.workStore.blockWork(
        work.workItemId,
        work.principalId,
        work.scope,
        work.stateRevision,
        "workspace_unavailable",
        "WORKSPACE_OWNER_OFFLINE",
        now,
        { resumeCondition: "manual", blockedByType: "workspace", blockedByRef: workspace.ownerWorkerId },
        fence,
      );
      return this.detail(workItemId, principalId, scope);
    }
    const consumedTurns = Math.max(
      task.continuationCount + 1,
      this.tasks.listRunTurns(task.taskId, principalId, scope).length,
    );
    if (consumedTurns >= work.lifecyclePolicy.continuation.maxTurnsPerRun) {
      this.workStore.blockWork(
        work.workItemId,
        work.principalId,
        work.scope,
        work.stateRevision,
        "continuation_limit",
        "WORK_CONTINUATION_LIMIT_REACHED",
        now,
        {
          resumeCondition: "manual",
          blockedByType: "continuation",
          blockedByRef: attempt.workAttemptId,
        },
        fence,
      );
      return this.detail(workItemId, principalId, scope);
    }
    if (work.nextActionType !== null) {
      if (work.nextActionType === "continuation" && work.nextActionContext === normalizedReason)
        return this.detail(workItemId, principalId, scope);
      throw new Error("WORK_NEXT_ACTION_PENDING");
    }
    this.workStore.scheduleNextAction(
      workItemId,
      work.stateRevision,
      "continuation",
      now,
      now,
      normalizedReason,
      fence,
    );
    return this.detail(workItemId, principalId, scope);
  }

  resumeWork(
    workItemId: string,
    principalId: string,
    scope: string,
    expectedRevision: number,
    now = Date.now(),
    actor?: WorkEventActor,
  ): WorkDetail {
    const current = this.workStore.getWork(workItemId, principalId, scope);
    if (current.stateRevision !== expectedRevision) throw new Error("STALE_WORK_REVISION");
    if (current.status !== "blocked") throw new Error("WORK_NOT_BLOCKED");
    const claim = this.workStore.claimWorkForOrchestration(
      workItemId,
      this.orchestrationOwnerId,
      now,
      this.orchestrationLeaseMs,
    );
    try {
      const fence = this.orchestrationFence(claim.epoch, now);
      this.workStore.assertWorkOrchestrationClaim(workItemId, this.orchestrationOwnerId, claim.epoch, now);
      const sourceFenced = this.reconcilePendingSourceForClaimedWork(workItemId, principalId, scope, now, fence);
      if (TERMINAL_WORK.has(sourceFenced.status)) return this.detail(workItemId, principalId, scope);
      const claimedCurrent = this.workStore.getWork(workItemId, principalId, scope);
      const attempt = this.workStore.getActiveAttempt(workItemId);
      let continuationRequired = false;
      const pendingRework =
        !attempt && claimedCurrent.nextActionType === "rework" && claimedCurrent.nextActionContext !== null;
      if (claimedCurrent.blockedByType === "workspace") {
        if (!attempt?.workspaceId) throw new Error("WORKSPACE_NOT_ALLOCATED");
        const workspace = this.workStore.getWorkspace(attempt.workspaceId);
        if (!workspace.ownerWorkerId || !workspace.path || ["removed", "failed"].includes(workspace.state)) {
          throw new Error("WORKSPACE_OWNER_UNAVAILABLE");
        }
        if (!this.workerAvailable(workspace.ownerWorkerId, now)) throw new Error("WORKSPACE_OWNER_OFFLINE");
        if (attempt.taskId) {
          const task = this.tasks.get(attempt.taskId, principalId, scope);
          continuationRequired = task.status === "succeeded";
        }
      }
      let resumed = this.workStore.resumeBlockedWork(
        workItemId,
        principalId,
        scope,
        claimedCurrent.stateRevision,
        attempt ? "running" : pendingRework ? "rework" : "queued",
        now,
        fence,
        actor ? { actor } : {},
      );
      if (pendingRework) {
        resumed = this.workStore.scheduleNextAction(
          workItemId,
          resumed.stateRevision,
          "rework",
          now,
          now,
          claimedCurrent.nextActionContext,
          fence,
        );
        return this.reconcileWorkClaimed(workItemId, principalId, scope, now, claim.epoch);
      }
      if (continuationRequired) {
        this.workStore.assertWorkOrchestrationClaim(workItemId, this.orchestrationOwnerId, claim.epoch, now);
        resumed = this.workStore.scheduleNextAction(
          workItemId,
          resumed.stateRevision,
          "continuation",
          now,
          now,
          "resumed_after_block",
          fence,
        );
        return this.detail(workItemId, principalId, scope);
      }
      return this.reconcileWorkClaimed(workItemId, principalId, scope, now, claim.epoch);
    } finally {
      this.workStore.releaseWorkOrchestrationClaim(workItemId, this.orchestrationOwnerId, claim.epoch, now);
    }
  }

  getEvents(workItemId: string, principalId: string, scope: string, afterEventId = 0, limit = 100) {
    this.workStore.getWork(workItemId, principalId, scope);
    return this.workStore.listEvents(workItemId, afterEventId, limit);
  }

  reconcileWork(workItemId: string, principalId: string, scope: string, now = Date.now()): WorkDetail {
    const current = this.workStore.getWork(workItemId, principalId, scope);
    if (TERMINAL_WORK.has(current.status)) return this.detail(workItemId, principalId, scope);
    const claim = this.workStore.claimWorkForOrchestration(
      workItemId,
      this.orchestrationOwnerId,
      now,
      this.orchestrationLeaseMs,
    );
    try {
      return this.reconcileWorkClaimed(workItemId, principalId, scope, now, claim.epoch);
    } finally {
      this.workStore.releaseWorkOrchestrationClaim(workItemId, this.orchestrationOwnerId, claim.epoch, now);
    }
  }

  private reconcileWorkClaimed(
    workItemId: string,
    principalId: string,
    scope: string,
    now: number,
    orchestrationEpoch: number,
  ): WorkDetail {
    const fence = this.orchestrationFence(orchestrationEpoch, now);
    this.workStore.assertWorkOrchestrationClaim(workItemId, this.orchestrationOwnerId, orchestrationEpoch, now);
    let work = this.workStore.getWork(workItemId, principalId, scope);
    if (TERMINAL_WORK.has(work.status)) return this.detail(workItemId, principalId, scope);
    this.workStore.assertWorkOrchestrationClaim(workItemId, this.orchestrationOwnerId, orchestrationEpoch, now);
    work = this.reconcilePendingSourceForClaimedWork(workItemId, principalId, scope, now, fence);
    if (TERMINAL_WORK.has(work.status)) return this.detail(workItemId, principalId, scope);
    if (work.orchestrationEngine === "dynamic-dag") {
      return this.detail(workItemId, principalId, scope);
    }
    this.workStore.assertWorkOrchestrationClaim(workItemId, this.orchestrationOwnerId, orchestrationEpoch, now);
    work = this.reconcilePublicationLifecycle(work, now, fence);
    if (TERMINAL_WORK.has(work.status) || work.status === "blocked") {
      return this.detail(workItemId, principalId, scope);
    }

    let attempt = this.workStore.getActiveAttempt(workItemId);
    if (!attempt && work.status === "rework") {
      if (work.nextActionType !== "rework") throw new Error("REWORK_ACTION_MISSING");
      const request = parseReworkRequest(work.nextActionContext);
      try {
        attempt = this.startAttempt(
          work,
          request.reason,
          request.originWorkAttemptId,
          now,
          {
            ...(request.reviewContext ? { reviewContext: request.reviewContext } : {}),
            ...(request.whatShouldChange ? { whatShouldChange: request.whatShouldChange } : {}),
            createdBy: request.createdBy,
          },
          fence,
        );
        work = this.workStore.getWork(workItemId, principalId, scope);
      } catch (error) {
        const blocked = this.handleDispatchFailure(workItemId, principalId, scope, error, now, fence, true);
        if (blocked) return blocked;
        throw error;
      }
    }
    if (attempt && work.nextActionType === "rework") {
      work = this.workStore.getWork(workItemId, principalId, scope);
      work = this.workStore.scheduleNextAction(workItemId, work.stateRevision, null, null, now, null, fence);
    }
    if (!attempt) {
      if (work.status === "queued") {
        try {
          this.workStore.assertWorkOrchestrationClaim(workItemId, this.orchestrationOwnerId, orchestrationEpoch, now);
          attempt = this.startAttempt(work, "initial", null, now, {}, fence);
          work = this.workStore.getWork(workItemId, principalId, scope);
        } catch (error) {
          const blocked = this.handleDispatchFailure(workItemId, principalId, scope, error, now, fence);
          if (blocked) return blocked;
          throw error;
        }
      } else {
        return this.detail(workItemId, principalId, scope);
      }
    }

    if (!attempt.taskId) {
      try {
        this.workStore.assertWorkOrchestrationClaim(workItemId, this.orchestrationOwnerId, orchestrationEpoch, now);
        attempt = this.dispatchAttempt(work, attempt);
      } catch (error) {
        const blocked = this.handleDispatchFailure(workItemId, principalId, scope, error, now, fence);
        if (blocked) return blocked;
        throw error;
      }
    }

    let task = this.tasks.get(attempt.taskId!, principalId, scope);
    if (work.nextActionType === "continuation" && work.nextActionAt !== null && work.nextActionAt <= now) {
      const continuationReason = work.nextActionContext ?? "continuation";
      if (task.status === "succeeded") {
        if (!task.runId) throw new Error("TASK_RUN_REQUIRED");
        if (!attempt.workspaceId) throw new Error("WORKSPACE_NOT_FOUND");
        const workspace = this.workStore.getWorkspace(attempt.workspaceId);
        if (!workspace.ownerWorkerId || !workspace.path || ["removed", "failed"].includes(workspace.state)) {
          this.workStore.blockWork(
            work.workItemId,
            work.principalId,
            work.scope,
            work.stateRevision,
            "workspace_unavailable",
            "WORKSPACE_OWNER_UNAVAILABLE",
            now,
            { resumeCondition: "manual", blockedByType: "workspace", blockedByRef: workspace.workspaceId },
            fence,
          );
          return this.detail(workItemId, principalId, scope);
        }
        if (!this.workerAvailable(workspace.ownerWorkerId, now)) {
          this.workStore.blockWork(
            work.workItemId,
            work.principalId,
            work.scope,
            work.stateRevision,
            "workspace_unavailable",
            "WORKSPACE_OWNER_OFFLINE",
            now,
            { resumeCondition: "manual", blockedByType: "workspace", blockedByRef: workspace.ownerWorkerId },
            fence,
          );
          return this.detail(workItemId, principalId, scope);
        }
        this.workStore.assertWorkOrchestrationClaim(workItemId, this.orchestrationOwnerId, orchestrationEpoch, now);
        this.tasks.scheduleContinuation(task.taskId, task.runId, continuationReason, now, workspace.ownerWorkerId);
        this.workStore.recordRunContinued(
          workItemId,
          attempt.workAttemptId,
          task.taskId,
          task.runId,
          continuationReason,
          now,
        );
      } else if (
        (task.status !== "queued" && task.status !== "running") ||
        task.continuationReason !== continuationReason
      ) {
        throw new Error("TASK_CONTINUATION_STATE_MISMATCH");
      }
      work = this.workStore.getWork(workItemId, principalId, scope);
      this.workStore.scheduleNextAction(workItemId, work.stateRevision, null, null, now, null, fence);
      work = this.workStore.getWork(workItemId, principalId, scope);
    }
    task = this.tasks.get(attempt.taskId!, principalId, scope);
    if (attempt.reviewTaskId) {
      const reviewTask = this.tasks.get(attempt.reviewTaskId, principalId, scope);
      return this.reconcileAgentReview(work, attempt, reviewTask, now, fence);
    }
    if (task.status === "queued" || task.status === "running") {
      return this.detail(workItemId, principalId, scope);
    }

    if (task.status === "succeeded") {
      this.workStore.assertWorkOrchestrationClaim(workItemId, this.orchestrationOwnerId, orchestrationEpoch, now);
      return this.reconcileSucceeded(work, attempt, task, now, fence);
    }

    if (task.status === "failed") {
      this.workStore.assertWorkOrchestrationClaim(workItemId, this.orchestrationOwnerId, orchestrationEpoch, now);
      return this.reconcileFailed(work, attempt, task, now, fence);
    }

    if (task.status === "cancelled") {
      work = this.workStore.getWork(workItemId, principalId, scope);
      if (work.activeWorkAttemptId === attempt.workAttemptId) {
        this.workStore.assertWorkOrchestrationClaim(workItemId, this.orchestrationOwnerId, orchestrationEpoch, now);
        this.workStore.finishWorkAttempt(
          workItemId,
          attempt.workAttemptId,
          principalId,
          scope,
          work.stateRevision,
          "cancelled",
          "cancelled",
          now,
          fence,
        );
      }
      this.workStore.requestTerminalWorkspaceCleanup(workItemId, now);
    }
    return this.detail(workItemId, principalId, scope);
  }

  reconcileDue(now = Date.now(), limit = 100): string[] {
    const processed: string[] = [];
    for (const workItemId of this.workStore.listDueWorkIds(now, limit)) {
      const work = this.workStore.getWorkInternal(workItemId);
      this.reconcileWork(workItemId, work.principalId, work.scope, now);
      processed.push(workItemId);
    }
    return processed;
  }

  reconcilePendingSourceObservations(now = Date.now(), limit = 100): string[] {
    const processed: string[] = [];
    for (const observationId of this.workStore.listPendingSourceObservationIds(limit)) {
      const observation = this.workStore.getSourceObservation(observationId);
      const work = this.workStore.getWorkInternal(observation.workItemId);
      try {
        this.reconcileSourceObservation(observationId, work.principalId, work.scope, now);
        processed.push(work.workItemId);
      } catch (error) {
        console.warn(
          JSON.stringify({
            ts: new Date(now).toISOString(),
            event: "work.source_reconcile_item_failed",
            workItemId: work.workItemId,
            observationId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
    return processed;
  }

  reconcileActive(now = Date.now(), limit = 100): string[] {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const processed = new Set<string>();
    for (const workItemId of this.reconcilePendingSourceObservations(now, boundedLimit)) processed.add(workItemId);
    const remaining = Math.max(0, boundedLimit - processed.size);
    if (remaining > 0) {
      for (const workItemId of this.workStore.listReconciliationWorkIds(now, remaining, "legacy-single-node")) {
        const work = this.workStore.getWorkInternal(workItemId);
        try {
          this.reconcileWork(workItemId, work.principalId, work.scope, now);
          processed.add(workItemId);
        } catch (error) {
          console.warn(
            JSON.stringify({
              ts: new Date(now).toISOString(),
              event: "work.reconcile_item_failed",
              workItemId,
              orchestrationEngine: work.orchestrationEngine,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      }
    }
    return [...processed];
  }

  reconcileStartup(now = Date.now(), limit = 100): string[] {
    return this.reconcileActive(now, limit);
  }

  handleTaskFeedback(
    taskId: string,
    principalId: string,
    scope: string,
    feedback: ExpertTaskFeedbackInput,
    now = Date.now(),
  ): WorkDetail | null {
    const originAttempt = this.workStore.getAttemptByTask(taskId);
    if (!originAttempt) return null;
    let work = this.workStore.getWork(originAttempt.workItemId, principalId, scope);
    if (!feedback.needsRework || TERMINAL_WORK.has(work.status)) {
      return this.detail(work.workItemId, principalId, scope);
    }

    const attempts = this.workStore.listAttempts(work.workItemId);
    const latest = attempts.at(-1);
    if (!latest || latest.sequence > originAttempt.sequence) {
      return this.detail(work.workItemId, principalId, scope);
    }
    if (work.status !== "waiting_review") {
      return this.detail(work.workItemId, principalId, scope);
    }

    const reworkCount = attempts.filter(
      (item) => item.reason === "human_rework" || item.reason === "review_rework",
    ).length;
    if (reworkCount >= work.lifecyclePolicy.attempt.maxReworks) {
      this.workStore.transitionWork(work.workItemId, principalId, scope, work.stateRevision, "failed", now);
      return this.detail(work.workItemId, principalId, scope);
    }

    if (work.orchestrationEngine === "dynamic-dag") {
      if (!work.currentSubjectRevision) throw new Error("WORK_SUBJECT_REQUIRED");
      this.workStore.submitReviewDecision(
        work.workItemId,
        principalId,
        scope,
        {
          expectedRevision: work.stateRevision,
          subjectRevision: work.currentSubjectRevision,
          decision: "rework",
          reason: feedback.reason?.trim() || "Expert task feedback requested rework",
          actorPrincipalId: principalId,
          actorKind: "unknown",
          actorSource: "mcp_explicit_feedback",
        },
        now,
      );
      return this.detail(work.workItemId, principalId, scope);
    }

    work = this.workStore.requestRework(
      work.workItemId,
      principalId,
      scope,
      work.stateRevision,
      {
        reason: "human_rework",
        originWorkAttemptId: originAttempt.workAttemptId,
        reviewContext: JSON.stringify({
          disposition: feedback.disposition,
          needsRework: feedback.needsRework === true,
        }),
        whatShouldChange: feedback.reason,
        createdBy: principalId,
        actor: { kind: "unknown", id: principalId, source: "mcp_explicit_feedback" },
      },
      now,
    );
    return this.reconcileWork(work.workItemId, principalId, scope, now);
  }

  submitReview(
    workItemId: string,
    principalId: string,
    scope: string,
    input: WorkReviewInput,
    now = Date.now(),
  ): WorkDetail {
    this.workStore.submitReviewDecision(workItemId, principalId, scope, input, now);
    let work = this.workStore.getWork(workItemId, principalId, scope);
    if (work.orchestrationEngine === "dynamic-dag") {
      return this.detail(workItemId, principalId, scope);
    }

    const agentReviewDecision = input.actorPrincipalId?.startsWith("agent:") ?? false;
    if (input.decision === "accepted") {
      const gate = this.workStore.evaluateCompletionGate(workItemId, principalId, scope);
      if (gate.ready && !TERMINAL_WORK.has(work.status)) {
        work = this.workStore.transitionWork(workItemId, principalId, scope, work.stateRevision, "completed", now);
      }
      const publicationRequired = this.workStore
        .getEffectiveDagObligations(work.workItemId)
        .some(
          (obligation) =>
            obligation.satisfaction.kind === "fact" &&
            obligation.satisfaction.key === "publication.succeeded" &&
            obligation.satisfaction.equals === true,
        );
      if (publicationRequired && !TERMINAL_WORK.has(work.status) && !agentReviewDecision) {
        return this.reconcileWork(workItemId, principalId, scope, now);
      }
    } else if (input.decision === "rework" && work.status === "waiting_review") {
      const attempts = this.workStore.listAttempts(workItemId);
      const latest = attempts.at(-1);
      if (!latest) throw new Error("WORK_ATTEMPT_NOT_FOUND");
      work = this.workStore.requestRework(
        workItemId,
        principalId,
        scope,
        work.stateRevision,
        {
          reason: "review_rework",
          originWorkAttemptId: latest.workAttemptId,
          reviewContext: JSON.stringify({
            decision: input.decision,
            subjectRevision: input.subjectRevision,
            reason: input.reason ?? null,
          }),
          whatShouldChange: input.reason,
          createdBy: principalId,
        },
        now,
      );
      return agentReviewDecision
        ? this.detail(workItemId, principalId, scope)
        : this.reconcileWork(workItemId, principalId, scope, now);
    } else if (input.decision === "rejected" && !TERMINAL_WORK.has(work.status)) {
      this.workStore.transitionWork(workItemId, principalId, scope, work.stateRevision, "failed", now);
    }

    const terminalReviewWork = this.workStore.getWork(workItemId, principalId, scope);
    if (TERMINAL_WORK.has(terminalReviewWork.status)) {
      this.workStore.requestTerminalWorkspaceCleanup(workItemId, now);
    }
    return this.detail(workItemId, principalId, scope);
  }

  submitApproval(
    workItemId: string,
    principalId: string,
    scope: string,
    input: WorkApprovalInput,
    actor: WorkApprovalActor,
    now = Date.now(),
  ): WorkDetail {
    if (actor.actor !== principalId || (actor.role !== "admin" && actor.role !== "developer")) {
      throw new Error("INVALID_WORK_APPROVAL");
    }

    if (input.approvalScope === "work_completion") {
      if (!/^workspace:[a-f0-9]{64}$/i.test(input.subjectRevision)) throw new Error("INVALID_WORK_APPROVAL");
      this.workStore.recordApproval(
        workItemId,
        principalId,
        scope,
        {
          expectedRevision: input.expectedRevision,
          actor: actor.actor,
          role: actor.role,
          approvalScope: "work_completion",
          subjectType: "workspace_revision",
          subjectRevision: input.subjectRevision,
          decision: input.decision,
          actorKind: actor.actorKind ?? "unknown",
          actorSource: actor.actorSource,
        },
        now,
      );
      let work = this.workStore.getWork(workItemId, principalId, scope);
      if (work.orchestrationEngine === "dynamic-dag") {
        return this.detail(workItemId, principalId, scope);
      }
      if (input.decision === "approved") {
        const gate = this.workStore.evaluateCompletionGate(workItemId, principalId, scope);
        if (gate.ready && !TERMINAL_WORK.has(work.status)) {
          work = this.workStore.transitionWork(workItemId, principalId, scope, work.stateRevision, "completed", now);
        }
      }
      if (TERMINAL_WORK.has(work.status)) this.workStore.requestTerminalWorkspaceCleanup(workItemId, now);
      return this.detail(workItemId, principalId, scope);
    }

    if (!this.publications) throw new Error("PUBLICATION_STORE_UNAVAILABLE");
    const match = /^publication:([0-9a-f-]{36}):([a-f0-9]{40,64})$/i.exec(input.subjectRevision);
    if (!match) throw new Error("INVALID_WORK_APPROVAL");
    const publicationId = match[1]!;
    const commitSha = match[2]!.toLowerCase();
    const publication = this.publications.getPublication(publicationId);
    const work = this.workStore.getWork(workItemId, principalId, scope);
    const artifact = this.publications.getPublicationArtifact(publicationId);
    if (
      publication.workItemId !== workItemId ||
      publication.state !== "prepared" ||
      !artifact ||
      publication.commitSha?.toLowerCase() !== commitSha ||
      artifact.commitSha.toLowerCase() !== commitSha ||
      publication.sourceSubjectRevision !== work.currentSubjectRevision
    ) {
      throw new Error("PUBLICATION_APPROVAL_STALE");
    }
    this.workStore.recordApproval(
      workItemId,
      principalId,
      scope,
      {
        expectedRevision: input.expectedRevision,
        actor: actor.actor,
        role: actor.role,
        approvalScope: "publish_work_branch",
        subjectType: "publication_artifact",
        subjectRevision: input.subjectRevision,
        decision: input.decision,
        actorKind: actor.actorKind ?? "unknown",
        actorSource: actor.actorSource,
      },
      now,
    );
    if (input.decision === "approved") {
      this.publications.transitionPublication(publicationId, "approved", {}, now);
    } else {
      this.publications.transitionPublication(
        publicationId,
        "blocked",
        { lastErrorCode: "PUBLICATION_APPROVAL_REJECTED", lastErrorContext: input.subjectRevision },
        now,
      );
    }
    return this.detail(workItemId, principalId, scope);
  }

  recordEvidence(
    workItemId: string,
    principalId: string,
    scope: string,
    input: Parameters<WorkOrchestrationStore["recordEvidence"]>[3],
    now = Date.now(),
  ): WorkDetail {
    this.workStore.recordEvidence(workItemId, principalId, scope, input, now);
    return this.detail(workItemId, principalId, scope);
  }

  ensurePublication(
    workItemId: string,
    principalId: string,
    scope: string,
    now = Date.now(),
    target?: WorkDagDeliveryTarget,
  ): WorkPublicationRecord {
    if (!this.publications) throw new Error("PUBLICATION_STORE_UNAVAILABLE");
    const work = this.workStore.getWork(workItemId, principalId, scope);
    if (target) {
      const subjectRevision = target.subjectRevision?.trim() || "";
      if (!subjectRevision || !/^workspace:[a-f0-9]{64}$/i.test(subjectRevision)) {
        throw new Error("PUBLICATION_SOURCE_STALE");
      }
      const attempts = this.workStore.listAttempts(workItemId);
      const attempt =
        [...attempts].reverse().find((candidate) => {
          const binding = candidate.dispatchBinding ? asResolvedDispatch(candidate.dispatchBinding) : null;
          return Boolean(
            candidate.workspaceId &&
            binding?.workspaceAuthorization &&
            (!target.repositoryId ||
              binding.workspaceAuthorization.repositories.some((entry) => entry.repository.id === target.repositoryId)),
          );
        }) ??
        [...attempts]
          .reverse()
          .find((candidate) =>
            Boolean(this.workStore.getWorkspaceForResource(candidate.workAttemptId, target.resourceKey)),
          );
      if (!attempt) throw new Error("PUBLICATION_WORK_ATTEMPT_NOT_READY");
      const attemptResolved = attempt.dispatchBinding ? asResolvedDispatch(attempt.dispatchBinding) : null;
      const multiRepoAuth = attemptResolved?.workspaceAuthorization;
      const multiRepoEntry =
        multiRepoAuth && target.repositoryId
          ? (multiRepoAuth.repositories.find((entry) => entry.repository.id === target.repositoryId) ?? null)
          : null;
      // Multi-repository publication requires a frozen delivery batch bound to
      // this exact attempt, composite subject revision, and expected repository member.
      if (multiRepoAuth) {
        const reviewedTaskForBatch = this.tasks
          .listByWorkAttempt(attempt.workAttemptId, principalId, scope)
          .filter(
            (candidate) =>
              candidate.executionKind === "agent" &&
              candidate.status === "succeeded" &&
              candidate.workspaceChangeSummary !== null &&
              (candidate.workspaceChangeSummary.compositeSubjectRevision ??
                "workspace:" + candidate.workspaceChangeSummary.contentRevision) === subjectRevision,
          )
          .at(-1);
        const nonRootRepoPrefixes = multiRepoAuth.repositories
          .map((r) => r.repositoryPath)
          .filter((p) => p !== ".")
          .map((p) => `${p.replace(/\/+$/, "")}/`);
        const repoOwnsChangedPath = (repoPath: string, changedPath: string): boolean => {
          if (repoPath === ".") {
            return !nonRootRepoPrefixes.some((prefix) => changedPath.startsWith(prefix));
          }
          const prefix = `${repoPath.replace(/\/+$/, "")}/`;
          if (!changedPath.startsWith(prefix)) return false;
          // Exclude deeper nested authorized repositories if any
          return !nonRootRepoPrefixes.some(
            (other) => other !== prefix && other.startsWith(prefix) && changedPath.startsWith(other),
          );
        };
        const allReviewedChangedPaths = reviewedTaskForBatch?.workspaceChangeSummary
          ? [
              ...reviewedTaskForBatch.workspaceChangeSummary.changedFiles,
              ...reviewedTaskForBatch.workspaceChangeSummary.addedFiles,
              ...reviewedTaskForBatch.workspaceChangeSummary.deletedFiles,
            ]
          : [];
        const reviewedChangedRepoIds = multiRepoAuth.repositories
          .filter((entry) => allReviewedChangedPaths.some((p) => repoOwnsChangedPath(entry.repositoryPath, p)))
          .map((entry) => entry.repository.id);

        if (attempt.sequence > 1 && this.deliveryBatches && target.repositoryId) {
          const priorAttempt = attempts
            .filter((candidate) => candidate.sequence < attempt.sequence)
            .sort((a, b) => b.sequence - a.sequence)[0];
          const priorBatch = priorAttempt ? this.deliveryBatches.get(priorAttempt.workAttemptId) : null;
          if (priorBatch && priorAttempt) {
            const priorPubs = this.publications
              .listPublications(workItemId)
              .filter((p) => p.workAttemptId === priorAttempt.workAttemptId);
            const priorCrs =
              this.changeRequests
                ?.listForWork(workItemId)
                .filter((c) => c.workAttemptId === priorAttempt.workAttemptId) ?? [];
            const priorDeliveredRepos = priorBatch.members
              .filter((m) => {
                const pub = priorPubs.find((p) => p.repositoryId === m.repositoryId && p.state === "pushed");
                const cr = pub
                  ? priorCrs.find((c) => c.publicationId === pub.publicationId && c.state === "created")
                  : undefined;
                return Boolean(pub && cr);
              })
              .map((m) => m.repositoryId);
            const priorRestoreRecord = this.restoreRecords?.get(priorAttempt.workAttemptId) ?? null;
            const previousAttemptRestoreState =
              priorRestoreRecord === null
                ? "recovery_missing"
                : priorRestoreRecord.status === "restored"
                  ? "restored"
                  : priorRestoreRecord.status === "manual_review_required"
                    ? "external_drift"
                    : "pending";
            const redeliveryPlan = this.checkCrossAttemptRedelivery({
              previousBatch: priorBatch,
              deliveredRepositoryIds: priorDeliveredRepos,
              previousAttemptRestoreState,
              newAttemptDeltaRepositoryIds:
                reviewedChangedRepoIds.length > 0 ? reviewedChangedRepoIds : [target.repositoryId],
            });
            if (!redeliveryPlan.canStartNewBaseline) {
              throw new Error("REDELIVERY_RESTORE_CONFIRMATION_REQUIRED");
            }
            if (redeliveryPlan.unaccountedRepositoryIds.length > 0) {
              throw new Error(
                `REDELIVERY_UNDELIVERED_REPO_UNACCOUNTED:${redeliveryPlan.unaccountedRepositoryIds.join(",")}`,
              );
            }
          }
        }
        let frozenBatch = this.deliveryBatches?.get(attempt.workAttemptId) ?? null;
        if (!frozenBatch && this.deliveryBatches && target.repositoryId) {
          const dagContext = work.orchestrationEngine === "dynamic-dag" ? this.workStore.getDagContext(workItemId) : null;
          const nonStaleReviewFacts = (dagContext?.factRecords ?? []).filter(
            (fact) =>
              !fact.stale &&
              fact.key === "review.accepted" &&
              fact.value === true &&
              (fact.subject === null || fact.subject === subjectRevision),
          );
          const reviewedResources = new Set(
            nonStaleReviewFacts.map((fact) => fact.resource ?? dagContext?.primaryResource ?? "workspace"),
          );
          const primaryRes = dagContext?.primaryResource ?? "workspace";
          const changedRepoIds = multiRepoAuth.repositories
            .filter((entry) => allReviewedChangedPaths.some((p) => repoOwnsChangedPath(entry.repositoryPath, p)))
            .map((entry) => entry.repository.id);
          const reviewedDag =
            work.orchestrationEngine === "dynamic-dag" &&
            (dagContext?.facts["review.accepted"] === true ||
              (changedRepoIds.length > 0 &&
                changedRepoIds.every(
                  (repoId) =>
                    reviewedResources.has(`repo:${repoId}`) ||
                    (repoId === multiRepoAuth.repositories[0]?.repository.id && reviewedResources.has(primaryRes)),
                )));
          const reviewedLegacy = this.workStore
            .listReviewDecisions(workItemId)
            .some((r) => r.decision === "accepted" && r.subjectRevision === subjectRevision);
          const reviewedTask = reviewedTaskForBatch;
          if ((reviewedDag || reviewedLegacy) && reviewedTask?.workspaceChangeSummary) {
            const freeze = attempt.workspaceId
              ? this.workStore.getWorkspaceBaseFreeze(this.workStore.getWorkspace(attempt.workspaceId).workspaceKey)
              : null;
            // Spec §4.2.1: Derive frozen delivery batch members strictly from reviewed non-empty per-repo net delta,
            // never trusting DAG publication nodes alone (if DAG omitted a changed repo B, B must still be required).
            const changedMembers = multiRepoAuth.repositories
              .filter((entry) => allReviewedChangedPaths.some((p) => repoOwnsChangedPath(entry.repositoryPath, p)))
              .map((entry) => {
                const frozenRepo = freeze?.repositories?.find(
                  (r) => r.repositoryId === entry.repository.id || r.baseline?.repositoryPath === entry.repositoryPath,
                );
                const repoChanged = reviewedTask.workspaceChangeSummary!.changedFiles.filter((p) =>
                  repoOwnsChangedPath(entry.repositoryPath, p),
                );
                const repoAdded = reviewedTask.workspaceChangeSummary!.addedFiles.filter((p) =>
                  repoOwnsChangedPath(entry.repositoryPath, p),
                );
                const repoDeleted = reviewedTask.workspaceChangeSummary!.deletedFiles.filter((p) =>
                  repoOwnsChangedPath(entry.repositoryPath, p),
                );
                return {
                  repositoryId: entry.repository.id,
                  targetProject: entry.repository.url,
                  targetBranch: entry.repository.branch ?? "main",
                  policyRevision: entry.repository.publicationPolicy?.version ?? 1,
                  approvalRequired: false,
                  changeSummary: reviewedTask.workspaceChangeSummary!.repositorySummaries?.[entry.repository.id] ?? {
                    ...reviewedTask.workspaceChangeSummary!,
                    baseCommit: frozenRepo?.baseline?.baseCommit ?? reviewedTask.workspaceChangeSummary!.baseCommit,
                    changedFiles: repoChanged,
                    addedFiles: repoAdded,
                    deletedFiles: repoDeleted,
                    diffStat: {
                      ...reviewedTask.workspaceChangeSummary!.diffStat,
                      filesChanged: repoChanged.length + repoAdded.length + repoDeleted.length,
                    },
                  },
                };
              });
            if (changedMembers.length > 0) {
              frozenBatch = this.deliveryBatches.freeze({
                workItemId,
                workAttemptId: attempt.workAttemptId,
                subjectRevision,
                members: changedMembers,
              });
            }
          }
        }
        const expectedMember =
          frozenBatch && frozenBatch.subjectRevision === subjectRevision && target.repositoryId
            ? (frozenBatch.members.find((member) => member.repositoryId === target.repositoryId) ?? null)
            : null;
        if (!frozenBatch || !expectedMember) {
          throw new Error("PUBLICATION_SOURCE_STALE");
        }
      }
      const workspace =
        (multiRepoEntry && attempt.workspaceId ? this.workStore.getWorkspace(attempt.workspaceId) : null) ??
        this.workStore.getWorkspaceForResource(attempt.workAttemptId, target.resourceKey) ??
        (attempt.workspaceId ? this.workStore.getWorkspace(attempt.workspaceId) : null);
      if (
        !workspace ||
        !workspace.ownerWorkerId ||
        !workspace.path ||
        !workspace.baseCommit ||
        workspace.state === "removed" ||
        workspace.state === "failed"
      ) {
        throw new Error("PUBLICATION_WORKSPACE_UNAVAILABLE");
      }
      if (!this.workerAvailable(workspace.ownerWorkerId, now)) {
        throw new Error("PUBLICATION_WORKSPACE_UNAVAILABLE");
      }
      const task = this.tasks
        .listByWorkAttempt(attempt.workAttemptId, principalId, scope)
        .filter(
          (candidate) =>
            candidate.executionKind === "agent" &&
            candidate.status === "succeeded" &&
            candidate.workspaceKey === workspace.workspaceKey &&
            (multiRepoEntry
              ? candidate.schemaVersion === 3 ||
                candidate.repositoryId === (target.repositoryId ?? workspace.repositoryId)
              : candidate.repositoryId === (target.repositoryId ?? workspace.repositoryId)) &&
            candidate.workspaceChangeSummary !== null &&
            (candidate.workspaceChangeSummary.compositeSubjectRevision
              ? candidate.workspaceChangeSummary.compositeSubjectRevision === subjectRevision
              : multiRepoEntry || "workspace:" + candidate.workspaceChangeSummary.contentRevision === subjectRevision),
        )
        .at(-1);
      if (!task?.workspaceChangeSummary) throw new Error("PUBLICATION_SOURCE_STALE");
      const summary = task.workspaceChangeSummary;
      if (!multiRepoEntry && summary.baseCommit !== workspace.baseCommit) throw new Error("PUBLICATION_SOURCE_STALE");
      const repository = multiRepoEntry?.repository ?? task.deploymentSnapshot?.repository;
      const policy = repository?.publicationPolicy;
      if (!repository || !policy) throw new Error("PUBLICATION_POLICY_MISSING");
      if (!policy.permissions.includes("prepare-commit") || !policy.permissions.includes("push-work-branch")) {
        throw new Error("PUBLICATION_NOT_ALLOWED");
      }
      if (!multiRepoEntry && target.repositoryId && repository.id !== target.repositoryId) {
        throw new Error("PUBLICATION_REPOSITORY_MISMATCH");
      }
      const resolvedBaseCommit = (() => {
        if (!multiRepoEntry) return workspace.baseCommit;
        const freeze = this.workStore.getWorkspaceBaseFreeze(workspace.workspaceKey);
        if (Array.isArray(freeze?.repositories)) {
          const match = freeze.repositories.find(
            (r) => r.repositoryId === repository.id || r.baseline?.repositoryPath === multiRepoEntry.repositoryPath,
          );
          if (match?.baseline?.baseCommit) return match.baseline.baseCommit;
        }
        if (freeze?.repositoriesJson) {
          try {
            const repos = JSON.parse(freeze.repositoriesJson) as Array<{
              repositoryPath?: string;
              baseCommit?: string;
            }>;
            const match = repos.find((r) => r.repositoryPath === multiRepoEntry.repositoryPath);
            if (match?.baseCommit) return match.baseCommit;
          } catch {
            /* fallback to workspace.baseCommit */
          }
        }
        return workspace.baseCommit;
      })();

      const executionBinding = this.workStore.getWorkspaceExecutionBinding(workspace.workspaceKey);
      const selectedSummary = summary.repositorySummaries?.[repository.id] ?? summary;
      const dockerBaseline =
        multiRepoEntry && executionBinding?.kind !== "ssh-target"
          ? this.workStore
              .getWorkspaceBaseFreeze(workspace.workspaceKey)
              ?.repositories?.find(
                (repo) => repo.repositoryId === repository.id && repo.baseline?.baseCommit === resolvedBaseCommit,
              )?.baseline
          : undefined;

      const existingPublication = this.publications
        .listPublications(workItemId)
        .find(
          (publication) =>
            publication.workAttemptId === attempt.workAttemptId && publication.repositoryId === repository.id,
        );
      if (existingPublication) {
        if (existingPublication.sourceSubjectRevision !== subjectRevision) {
          throw new Error("PUBLICATION_SOURCE_REVISION_CONFLICT");
        }
        return existingPublication;
      }

      const branchName = buildWorkBranchName(policy.branchPrefix, workItemId, attempt.sequence);
      const commitMetadata = buildPublicationCommitMetadata({
        title: work.title,
        workItemId,
        workAttemptId: attempt.workAttemptId,
        sourceSubjectRevision: subjectRevision,
        timestamp: now,
      });
      return this.publications.createOrReusePublication(
        {
          workItemId,
          workAttemptId: attempt.workAttemptId,
          workspaceId: workspace.workspaceId,
          sourceSubjectRevision: subjectRevision,
          baseCommit: resolvedBaseCommit,
          repositoryId: repository.id,
          repositoryIdentityRevision: task.deploymentConfigVersion ?? attempt.deploymentConfigVersion,
          publicationPolicyRevision: policy.version,
          branchName,
          pushRemoteName: policy.allowedPushRemote || "auto",
          ownerWorkerId: workspace.ownerWorkerId,
          commitTimestamp: commitMetadata.timestamp,
          commitAuthorName: commitMetadata.authorName,
          commitAuthorEmail: commitMetadata.authorEmail,
          commitMessage: commitMetadata.message,
          executionSnapshot: {
            workspacePath: workspace.path,
            ...(multiRepoEntry ? { repositoryPath: multiRepoEntry.repositoryPath } : {}),
            workspacePermissionModel: workspace.permissionModel,
            workspaceOwnerUid: workspace.ownerUid,
            workspaceOwnerGid: workspace.ownerGid,
            ...(() => {
              const binding = executionBinding;
              if (binding?.kind !== "ssh-target") {
                return {
                  ...(binding ? { executionEnvironment: binding } : {}),
                  ...(dockerBaseline?.initialDirtyDigests
                    ? { initialDirtyDigests: dockerBaseline.initialDirtyDigests }
                    : {}),
                };
              }
              const freeze = this.workStore.getWorkspaceBaseFreeze(workspace.workspaceKey);
              let initialDirtyDigests: Record<string, string> | undefined;
              if (freeze?.initialSummaryJson) {
                try {
                  const parsed = JSON.parse(freeze.initialSummaryJson) as {
                    initialDirtyDigests?: Record<string, string>;
                  };
                  if (parsed.initialDirtyDigests && Object.keys(parsed.initialDirtyDigests).length > 0) {
                    initialDirtyDigests = parsed.initialDirtyDigests;
                  }
                } catch {
                  /* ignore malformed initial summary */
                }
              }
              return {
                executionEnvironment: binding,
                ...(initialDirtyDigests ? { initialDirtyDigests } : {}),
              };
            })(),
            repositoryUrl: repository.url,
            defaultBranch: repository.branch,
            branchPrefix: policy.branchPrefix,
            protectedBranches: [...policy.protectedBranches],
            allowedPushRemote: policy.allowedPushRemote || "auto",
            ...((policy.credentialRef ?? repository.credentialRef)
              ? { credentialRef: policy.credentialRef ?? repository.credentialRef }
              : {}),
            expectedContentRevision: selectedSummary.contentRevision,
            ...(summary.compositeSubjectRevision ? { expectedSubjectRevision: summary.compositeSubjectRevision } : {}),
            approvedChangeSummary: selectedSummary,
          },
        },
        now,
      );
    }
    if (!work.currentSubjectRevision || !/^workspace:[a-f0-9]{64}$/i.test(work.currentSubjectRevision)) {
      throw new Error("PUBLICATION_SOURCE_STALE");
    }
    const attempts = this.workStore.listAttempts(workItemId);
    const attempt = attempts.at(-1);
    if (!attempt || attempt.status !== "succeeded" || !attempt.taskId || !attempt.workspaceId) {
      throw new Error("PUBLICATION_WORK_ATTEMPT_NOT_READY");
    }
    const acceptedReview = this.workStore
      .listReviewDecisions(workItemId)
      .some((review) => review.subjectRevision === work.currentSubjectRevision && review.decision === "accepted");
    if (!acceptedReview) throw new Error("PUBLICATION_REVIEW_REQUIRED");

    const workspace = this.workStore.getWorkspace(attempt.workspaceId);
    if (
      !workspace.ownerWorkerId ||
      !workspace.path ||
      !workspace.baseCommit ||
      workspace.state === "removed" ||
      workspace.state === "failed"
    ) {
      throw new Error("PUBLICATION_WORKSPACE_UNAVAILABLE");
    }
    if (!this.workerAvailable(workspace.ownerWorkerId, now)) {
      throw new Error("PUBLICATION_WORKSPACE_UNAVAILABLE");
    }

    const task = this.tasks.get(attempt.taskId, principalId, scope);
    const summary = task.workspaceChangeSummary;
    if (
      !summary ||
      "workspace:" + summary.contentRevision !== work.currentSubjectRevision ||
      summary.baseCommit !== workspace.baseCommit
    ) {
      throw new Error("PUBLICATION_SOURCE_STALE");
    }

    if (!attempt.dispatchBinding) throw new Error("PUBLICATION_POLICY_MISSING");
    const resolved = asResolvedDispatch(attempt.dispatchBinding);
    const repository = resolved.deploymentSnapshot?.repository;
    const policy = repository?.publicationPolicy;
    if (!repository || !policy) throw new Error("PUBLICATION_POLICY_MISSING");
    if (!policy.permissions.includes("prepare-commit") || !policy.permissions.includes("push-work-branch")) {
      throw new Error("PUBLICATION_NOT_ALLOWED");
    }
    if (repository.id !== task.repositoryId) throw new Error("PUBLICATION_REPOSITORY_MISMATCH");

    const existingPublication = this.publications
      .listPublications(workItemId)
      .find(
        (publication) =>
          publication.workAttemptId === attempt.workAttemptId && publication.repositoryId === repository.id,
      );
    if (existingPublication) {
      if (existingPublication.sourceSubjectRevision !== work.currentSubjectRevision) {
        throw new Error("PUBLICATION_SOURCE_REVISION_CONFLICT");
      }
      return existingPublication;
    }

    const branchName = buildWorkBranchName(policy.branchPrefix, workItemId, attempt.sequence);
    const commitMetadata = buildPublicationCommitMetadata({
      title: work.title,
      workItemId,
      workAttemptId: attempt.workAttemptId,
      sourceSubjectRevision: work.currentSubjectRevision,
      timestamp: now,
    });
    return this.publications.createOrReusePublication(
      {
        workItemId,
        workAttemptId: attempt.workAttemptId,
        workspaceId: workspace.workspaceId,
        sourceSubjectRevision: work.currentSubjectRevision,
        baseCommit: workspace.baseCommit,
        repositoryId: repository.id,
        repositoryIdentityRevision: resolved.deploymentConfigVersion,
        publicationPolicyRevision: policy.version,
        branchName,
        pushRemoteName: policy.allowedPushRemote || "auto",
        ownerWorkerId: workspace.ownerWorkerId,
        commitTimestamp: commitMetadata.timestamp,
        commitAuthorName: commitMetadata.authorName,
        commitAuthorEmail: commitMetadata.authorEmail,
        commitMessage: commitMetadata.message,
        executionSnapshot: {
          workspacePath: workspace.path,
          workspacePermissionModel: workspace.permissionModel,
          workspaceOwnerUid: workspace.ownerUid,
          workspaceOwnerGid: workspace.ownerGid,
          ...(() => {
            const binding = this.workStore.getWorkspaceExecutionBinding(workspace.workspaceKey);
            if (!binding) return {};
            const freeze =
              binding.kind === "ssh-target" ? this.workStore.getWorkspaceBaseFreeze(workspace.workspaceKey) : null;
            let initialDirtyDigests: Record<string, string> | undefined;
            if (freeze?.initialSummaryJson) {
              try {
                const parsed = JSON.parse(freeze.initialSummaryJson) as {
                  initialDirtyDigests?: Record<string, string>;
                };
                if (parsed.initialDirtyDigests && Object.keys(parsed.initialDirtyDigests).length > 0) {
                  initialDirtyDigests = parsed.initialDirtyDigests;
                }
              } catch {
                /* ignore malformed initial summary */
              }
            }
            return {
              executionEnvironment: binding,
              ...(initialDirtyDigests ? { initialDirtyDigests } : {}),
            };
          })(),
          repositoryUrl: repository.url,
          defaultBranch: repository.branch,
          branchPrefix: policy.branchPrefix,
          protectedBranches: [...policy.protectedBranches],
          allowedPushRemote: policy.allowedPushRemote || "auto",
          // The repository credential is the safe default for template-based publication.
          // An explicit publication credential can still override it.
          ...((policy.credentialRef ?? repository.credentialRef)
            ? { credentialRef: policy.credentialRef ?? repository.credentialRef }
            : {}),
          expectedContentRevision: summary.contentRevision,
          approvedChangeSummary: summary,
        },
      },
      now,
    );
  }

  ensureChangeRequest(
    workItemId: string,
    principalId: string,
    scope: string,
    now = Date.now(),
    target?: WorkDagDeliveryTarget,
  ): WorkChangeRequestRecord {
    if (!this.publications || !this.changeRequests) throw new Error("CHANGE_REQUEST_STORE_UNAVAILABLE");
    const work = this.workStore.getWork(workItemId, principalId, scope);
    const publication = this.publications
      .listPublications(workItemId)
      .filter((item) =>
        target
          ? item.sourceSubjectRevision === target.subjectRevision &&
            (target.repositoryId === null || item.repositoryId === target.repositoryId)
          : item.sourceSubjectRevision === work.currentSubjectRevision,
      )
      .at(-1);
    if (!publication || publication.state !== "pushed" || !publication.commitSha) {
      throw new Error("CHANGE_REQUEST_PUBLICATION_NOT_READY");
    }
    const existing = this.changeRequests.getByPublication(publication.publicationId);
    if (existing) return existing;
    const attempt = this.workStore
      .listAttempts(workItemId)
      .find((item) => item.workAttemptId === publication.workAttemptId);
    const attemptResolved = attempt?.dispatchBinding ? asResolvedDispatch(attempt.dispatchBinding) : null;
    const multiRepoEntry = attemptResolved?.workspaceAuthorization?.repositories.find(
      (entry) => entry.repository.id === publication.repositoryId,
    );
    let repository = multiRepoEntry?.repository ?? attemptResolved?.deploymentSnapshot?.repository ?? null;
    if (target && attempt && !multiRepoEntry) {
      const workspace = this.workStore.getWorkspace(publication.workspaceId);
      const task = this.tasks
        .listByWorkAttempt(attempt.workAttemptId, principalId, scope)
        .filter(
          (candidate) =>
            candidate.executionKind === "agent" &&
            candidate.status === "succeeded" &&
            candidate.workspaceKey === workspace.workspaceKey &&
            candidate.repositoryId === publication.repositoryId,
        )
        .at(-1);
      repository = task?.deploymentSnapshot?.repository ?? null;
    }
    const policy = repository?.publicationPolicy;
    if (!repository || !policy?.permissions.includes("create-change-request")) {
      throw new Error("CHANGE_REQUEST_NOT_ALLOWED");
    }
    const snapshot = publication.executionSnapshot;
    const credentialGrantRef = snapshot?.credentialRef;
    if (!snapshot || !credentialGrantRef) throw new Error("CHANGE_REQUEST_CREDENTIAL_UNAVAILABLE");
    const baseBody =
      "Created by Team Skill Hub Work Orchestration.\n\n" +
      "Work Item: " +
      workItemId +
      "\nPublication: " +
      publication.publicationId +
      "\nCommit: " +
      publication.commitSha;
    let body = baseBody;
    const batch = this.deliveryBatches?.get(publication.workAttemptId) ?? null;
    const batchMember =
      batch && batch.workItemId === workItemId && batch.subjectRevision === publication.sourceSubjectRevision
        ? (batch.members.find((member) => member.repositoryId === publication.repositoryId) ?? null)
        : null;
    if (batch && batchMember) {
      const evidenceSummary = buildDeliveryBatchEvidenceSummary(this.workStore, workItemId, batch);
      const rendered = renderManagedDeliveryDescription({
        deliveryBatchId: batch.batchId,
        workItemId: batch.workItemId,
        repositoryId: batchMember.repositoryId,
        repositorySummary: `Target branch: ${batchMember.targetBranch} (${batchMember.changeSummary.diffStat.filesChanged} file(s) changed, +${batchMember.changeSummary.diffStat.insertions}/-${batchMember.changeSummary.diffStat.deletions})`,
        subjectRevision: batch.subjectRevision,
        ...evidenceSummary,
        relatedMrUrls: [],
      });
      body = `${baseBody}\n\n${rendered.managedBlock}`;
    }
    return this.changeRequests.createOrReuse(
      {
        workItemId,
        workAttemptId: publication.workAttemptId,
        publicationId: publication.publicationId,
        ownerWorkerId: publication.ownerWorkerId,
        repositoryIdentity:
          publication.repositoryId +
          "@" +
          (publication.repositoryIdentityRevision ?? publication.publicationPolicyRevision),
        repositoryUrl: snapshot.repositoryUrl,
        ...(repository.provider ? { targetProvider: repository.provider } : {}),
        headBranch: publication.branchName,
        headCommit: publication.commitSha,
        baseBranch: snapshot.defaultBranch,
        title: work.title,
        body,
        idempotencyKey: "publication:" + publication.publicationId,
        credentialGrantRef,
      },
      now,
    );
  }

  recordPreparedPublicationArtifact(
    workItemId: string,
    principalId: string,
    scope: string,
    publicationId: string,
    now = Date.now(),
    target?: WorkDagDeliveryTarget,
  ): WorkDetail {
    if (!this.publications) throw new Error("PUBLICATION_STORE_UNAVAILABLE");
    const work = this.workStore.getWork(workItemId, principalId, scope);
    const publication = this.publications.getPublication(publicationId);
    if (publication.workItemId !== workItemId) throw new Error("PUBLICATION_WORK_MISMATCH");
    const expectedSubject = target
      ? (subjectForResource(this.workStore.getDagContext(workItemId), target.resourceKey) ??
        work.currentSubjectRevision)
      : work.currentSubjectRevision;
    if (
      (target?.repositoryId && publication.repositoryId !== target.repositoryId) ||
      expectedSubject !== publication.sourceSubjectRevision
    ) {
      if (["preparing", "prepared", "approved", "pushing"].includes(publication.state)) {
        this.publications.transitionPublication(
          publicationId,
          "blocked",
          {
            lastErrorCode: "PUBLICATION_SOURCE_STALE",
            lastErrorContext: expectedSubject ?? "missing_current_subject",
          },
          now,
        );
      }
      throw new Error("PUBLICATION_SOURCE_STALE");
    }
    const artifact = this.publications.getPublicationArtifact(publicationId);
    if (!artifact) throw new Error("PUBLICATION_ARTIFACT_NOT_PREPARED");
    if (target) {
      return this.detail(workItemId, principalId, scope);
    }
    this.workStore.recordEvidence(
      workItemId,
      principalId,
      scope,
      {
        workAttemptId: publication.workAttemptId,
        type: "artifact",
        status: "passed",
        source: "worker_verified",
        summary: "git_commit:" + artifact.commitSha,
        artifactRef: artifact.artifactId,
        subjectRevision: publication.sourceSubjectRevision,
        environmentIdentity: "publication-policy@" + publication.publicationPolicyRevision,
        verifierIdentity: "team-skill-hub-publication",
      },
      now,
    );
    return this.detail(workItemId, principalId, scope);
  }

  cancelWork(
    workItemId: string,
    principalId: string,
    scope: string,
    now = Date.now(),
    actor?: WorkEventActor,
  ): WorkDetail {
    const detail = this.detail(workItemId, principalId, scope);
    if (TERMINAL_WORK.has(detail.work.status)) return detail;
    if (detail.currentTask && (detail.currentTask.status === "queued" || detail.currentTask.status === "running")) {
      this.tasks.cancel(detail.currentTask.taskId, principalId, scope);
    }
    if (detail.reviewTask && (detail.reviewTask.status === "queued" || detail.reviewTask.status === "running")) {
      this.tasks.cancel(detail.reviewTask.taskId, principalId, scope);
    }
    if (detail.work.orchestrationEngine === "dynamic-dag") {
      const publicationCancellation = this.publications?.cancelForWork(workItemId, now) ?? {
        cancelledPublicationIds: [],
        outcomeUnknownPublicationIds: [],
      };
      const changeRequestCancellation = this.changeRequests?.cancelForWork(workItemId, now) ?? {
        cancelledChangeRequestIds: [],
        outcomeUnknownChangeRequestIds: [],
      };
      if (
        publicationCancellation.outcomeUnknownPublicationIds.length > 0 ||
        changeRequestCancellation.outcomeUnknownChangeRequestIds.length > 0
      ) {
        const dagRevision =
          detail.work.currentDagRevision > 0
            ? this.workStore.getDagRevision(workItemId, detail.work.currentDagRevision)
            : null;
        const nodes = new Map(dagRevision?.graph.nodes.map((node) => [node.id, node]) ?? []);
        const executions = this.workStore.listDagExecutions(workItemId);
        const latest = new Map<string, (typeof executions)[number]>();
        for (const execution of executions) {
          const previous = latest.get(execution.nodeId);
          if (!previous || previous.generation < execution.generation) {
            latest.set(execution.nodeId, execution);
          }
        }
        const markUnknown = (
          kind: "publication" | "change_request",
          capability: string,
          subject: string | null,
          externalRef: string,
          reason: string,
        ) => {
          const candidate = [...latest.values()].find((execution) => {
            if (execution.state !== "running" && execution.state !== "claimed") return false;
            const node = nodes.get(execution.nodeId);
            return (
              node?.kind === kind && node.capability === capability && (subject === null || node.subject === subject)
            );
          });
          if (candidate) {
            this.workStore.markDagExecutionOutcomeUnknown(candidate.nodeExecutionId, externalRef, reason, now);
          }
        };

        for (const publicationId of publicationCancellation.outcomeUnknownPublicationIds) {
          const publication = this.publications!.getPublication(publicationId);
          markUnknown(
            "publication",
            "push",
            publication.sourceSubjectRevision,
            "publication:" + publicationId,
            "Work was cancelled while publication push was in flight; reconcile the remote branch outcome.",
          );
        }
        for (const changeRequestId of changeRequestCancellation.outcomeUnknownChangeRequestIds) {
          const request = this.changeRequests!.get(changeRequestId);
          const publication = this.publications?.getPublication(request.publicationId);
          markUnknown(
            "change_request",
            "create",
            publication?.sourceSubjectRevision ?? null,
            "change-request:" + changeRequestId,
            "Work was cancelled while change-request creation was in flight; reconcile the remote provider outcome.",
          );
        }
      }
    }
    if (detail.work.orchestrationEngine === "dynamic-dag") {
      for (const execution of this.workStore.listDagExecutions(workItemId)) {
        if (!["pending", "claimed", "running"].includes(execution.state)) continue;
        const ref = execution.externalRef;
        if (!ref) continue;
        let task: TaskRecord | null = null;
        if (ref.startsWith("expert-task:")) {
          try {
            task = this.tasks.get(ref.slice("expert-task:".length), principalId, scope);
          } catch {
            task = null;
          }
        } else if (ref.startsWith("expert-task-key:")) {
          task = this.tasks.getByIdempotency(principalId, scope, ref.slice("expert-task-key:".length));
        }
        if (task && (task.status === "queued" || task.status === "running")) {
          this.tasks.cancel(task.taskId, principalId, scope);
        }
      }
    }
    const current = this.workStore.getWork(workItemId, principalId, scope);
    if (current.activeWorkAttemptId) {
      this.workStore.finishWorkAttempt(
        workItemId,
        current.activeWorkAttemptId,
        principalId,
        scope,
        current.stateRevision,
        "cancelled",
        "cancelled",
        now,
        undefined,
        actor,
      );
    } else {
      this.workStore.transitionWork(
        workItemId,
        principalId,
        scope,
        current.stateRevision,
        "cancelled",
        now,
        undefined,
        actor,
      );
    }
    this.workStore.requestTerminalWorkspaceCleanup(workItemId, now);
    if (detail.work.orchestrationEngine === "dynamic-dag") {
      this.workStore.cancelDagExecutions(workItemId, now);
      this.workStore.cancelDagWaits(workItemId, now);
    }
    return this.detail(workItemId, principalId, scope);
  }

  private startAttempt(
    work: WorkItemRecord,
    reason: WorkAttemptReason,
    parentWorkAttemptId: string | null,
    now: number,
    audit: { reviewContext?: string; whatShouldChange?: string; createdBy?: string } = {},
    fence?: WorkOrchestrationFence,
  ): WorkAttemptRecord {
    const resolved = this.dispatch.resolve({
      principalId: work.principalId,
      scope: work.scope,
      problem: work.description,
      expertId: work.requestedExpertId ?? undefined,
      selectionMode: work.requestedExpertId ? "explicit" : "auto",
      repositoryId: work.repositoryId ?? undefined,
      deploymentId: work.requestedDeploymentId ?? undefined,
      requiredWorkspaceAccess: requiredWorkspaceAccessForWork(work),
      preferredBackend: preferredBackendForWork(work),
    });
    const attempt = this.workStore.createWorkAttempt(
      work.workItemId,
      work.principalId,
      work.scope,
      work.stateRevision,
      {
        reason,
        expertId: resolved.expertId,
        deploymentId: resolved.deploymentId,
        deploymentConfigVersion: resolved.deploymentConfigVersion,
        ...(parentWorkAttemptId ? { parentWorkAttemptId } : {}),
        ...(audit.reviewContext ? { reviewContext: audit.reviewContext } : {}),
        ...(audit.whatShouldChange ? { whatShouldChange: audit.whatShouldChange } : {}),
        ...(audit.createdBy ? { createdBy: audit.createdBy } : {}),
        dispatchBinding: resolved as unknown as Record<string, unknown>,
      },
      now,
      fence,
    );
    this.ensureWorkspace(work.workItemId, attempt, resolved, now);
    return this.dispatchAttempt(this.workStore.getWork(work.workItemId, work.principalId, work.scope), attempt);
  }

  private ensureWorkspace(
    workItemId: string,
    attempt: WorkAttemptRecord,
    resolved: ResolvedDispatch,
    now: number,
  ): WorkspaceRecord {
    const work = this.workStore.getWorkInternal(workItemId);
    return this.workStore.ensureWorkspace(
      workItemId,
      attempt.workAttemptId,
      {
        ...(resolved.deploymentSnapshot?.repository?.url
          ? { repositoryUrl: resolved.deploymentSnapshot.repository.url }
          : {}),
        ...(resolved.deploymentSnapshot?.repository?.branch
          ? { branch: resolved.deploymentSnapshot.repository.branch }
          : {}),
        cleanupPolicy: work.lifecyclePolicy.workspace.cleanup,
      },
      now,
    );
  }

  private dispatchAttempt(work: WorkItemRecord, attempt: WorkAttemptRecord): WorkAttemptRecord {
    let resolved: ResolvedDispatch;
    if (attempt.dispatchBinding) {
      resolved = asResolvedDispatch(attempt.dispatchBinding);
    } else {
      const fresh = this.dispatch.resolve({
        principalId: work.principalId,
        scope: work.scope,
        problem: work.description,
        expertId: attempt.expertId,
        selectionMode: "explicit",
        repositoryId: work.repositoryId ?? undefined,
        deploymentId: attempt.deploymentId,
        requiredWorkspaceAccess: requiredWorkspaceAccessForWork(work),
        preferredBackend: preferredBackendForWork(work),
      });
      if (fresh.deploymentConfigVersion !== attempt.deploymentConfigVersion) {
        throw new Error("STALE_DEPLOYMENT_CONFIG");
      }
      resolved = fresh;
      attempt = this.workStore.bindAttemptDispatch(
        attempt.workAttemptId,
        fresh as unknown as Record<string, unknown>,
        attempt.deploymentConfigVersion,
      );
    }

    const validationSnapshot = effectiveVerificationSteps(work, resolved);
    const workspace = this.ensureWorkspace(work.workItemId, attempt, resolved, Date.now());
    attempt = this.workStore.getWorkAttempt(attempt.workAttemptId);

    const task = this.dispatch.submitResolved(
      {
        principalId: work.principalId,
        scope: work.scope,
        idempotencyKey: `work:${work.workItemId}:attempt:${attempt.sequence}`,
        sourceClient: "work_orchestrator",
        problem: workAttemptExecutionProblem(work, attempt),
        expertId: resolved.expertId,
        selectionMode: "explicit",
        repositoryId: resolved.repositoryId,
        deploymentId: resolved.deploymentId,
        workItemId: work.workItemId,
        workAttemptId: attempt.workAttemptId,
        workspaceKey: workspace.workspaceKey,
        ...(workspace.ownerWorkerId
          ? {
              workspacePermissionModel: workspace.permissionModel,
              ...(workspace.permissionModel === "single-uid-v2"
                ? { workspaceOwnerUid: workspace.ownerUid!, workspaceOwnerGid: workspace.ownerGid! }
                : {}),
            }
          : {}),
        validationSnapshot,
        executionWorkspaceAccess: requiredWorkspaceAccessForWork(work),
      },
      resolved,
    );
    return this.workStore.linkAttemptTask(attempt.workAttemptId, task.taskId);
  }

  private dispatchReviewTask(
    work: WorkItemRecord,
    attempt: WorkAttemptRecord,
    reviewerDeploymentId: string | undefined,
    now: number,
  ): WorkAttemptRecord {
    if (!attempt.workspaceId) throw new Error("WORKSPACE_NOT_FOUND");
    const workspace = this.workStore.getWorkspace(attempt.workspaceId);
    if (!workspace.ownerWorkerId || !workspace.path || ["removed", "failed"].includes(workspace.state)) {
      throw new Error("WORKSPACE_OWNER_UNAVAILABLE");
    }
    const currentSubjectRevision = work.currentSubjectRevision;
    if (!currentSubjectRevision) throw new Error("WORK_SUBJECT_REQUIRED");
    const expectedReviewKey = `work:${work.workItemId}:attempt:${attempt.sequence}:review:${currentSubjectRevision}`;
    if (attempt.reviewTaskId) {
      try {
        const existingReview = this.tasks.get(attempt.reviewTaskId, work.principalId, work.scope);
        if (
          (existingReview.sourceClient === "work_orchestrator_review" ||
            existingReview.sourceClient === "work_orchestrator_shared_review") &&
          existingReview.idempotencyKey === expectedReviewKey
        ) {
          return attempt;
        }
        throw new Error("STALE_REVIEW_SUBJECT");
      } catch (error) {
        if (error instanceof Error && error.message === "STALE_REVIEW_SUBJECT") throw error;
        // Missing legacy pointer is recoverable through the idempotent task submission below.
      }
    }
    const existingByIdempotency = this.tasks.getByIdempotency(work.principalId, work.scope, expectedReviewKey);
    if (existingByIdempotency) {
      if (
        (existingByIdempotency.sourceClient === "work_orchestrator_review" ||
          existingByIdempotency.sourceClient === "work_orchestrator_shared_review") &&
        existingByIdempotency.workspaceKey === workspace.workspaceKey &&
        existingByIdempotency.workAttemptId === attempt.workAttemptId
      ) {
        return this.workStore.linkAttemptReviewTask(attempt.workAttemptId, existingByIdempotency.taskId);
      }
      throw new Error("WORK_ATTEMPT_REVIEW_TASK_CONFLICT");
    }
    const dispatchInput = {
      principalId: work.principalId,
      scope: work.scope,
      problem: work.description,
      repositoryId: work.repositoryId ?? undefined,
    };
    if (!reviewerDeploymentId) throw new Error("SHARED_REVIEWER_NOT_CONFIGURED");
    const workRepository =
      this.dispatch.resolve({
        principalId: work.principalId,
        scope: work.scope,
        problem: work.description,
        expertId: attempt.expertId,
        deploymentId: attempt.deploymentId,
        selectionMode: "explicit",
        repositoryId: work.repositoryId ?? undefined,
      }).deploymentSnapshot?.repository ??
      (workspace.repositoryId && workspace.repositoryUrl && workspace.branch
        ? {
            id: workspace.repositoryId,
            url: workspace.repositoryUrl,
            branch: workspace.branch,
          }
        : undefined);
    const resolved = this.dispatch.resolveForSharedReviewer(
      { ...dispatchInput, repositoryId: workRepository?.id ?? dispatchInput.repositoryId },
      reviewerDeploymentId,
      workRepository,
    );
    const wsBinding = this.workStore.getWorkspaceExecutionBinding(workspace.workspaceKey);
    if (wsBinding?.kind === "ssh-target" && resolved.deploymentSnapshot) {
      if (resolved.deploymentSnapshot.executor.backend !== "claude") {
        throw new Error("SSH_SHARED_REVIEWER_BACKEND_MISMATCH");
      }
      resolved.deploymentSnapshot.executor.environment = {
        kind: "ssh-target",
        targetRef: wsBinding.targetRef,
      };
    }
    const subjectRevision = work.currentSubjectRevision;
    if (!subjectRevision) throw new Error("WORK_SUBJECT_REQUIRED");
    const requirementSnapshot =
      work.currentRequirementRevision > 0
        ? this.workStore.getRequirementSnapshot(work.workItemId, work.currentRequirementRevision)
        : null;
    const evidence = this.workStore
      .listEvidence(work.workItemId)
      .filter((item) => !item.stale && item.subjectRevision === subjectRevision)
      .map((item) => ({ type: item.type, status: item.status, source: item.source, summary: item.summary }));
    const executionSummary = this.workStore.listAttempts(work.workItemId).map((item) => ({
      sequence: item.sequence,
      reason: item.reason,
      status: item.status,
      expertId: item.expertId,
      deploymentId: item.deploymentId,
      startedAt: item.startedAt,
      finishedAt: item.finishedAt,
    }));
    const reviewPrompt = [
      "You are the independent final Reviewer for a completed Team Skill Hub WorkItem.",
      "Do not modify files, create commits, push branches, or create/modify merge requests.",
      "Review the exact current subject revision below. Treat missing or stale verification evidence as a blocker; do not infer a test passed from the implementation agent's summary.",
      "Check original requirements, correctness, regression risk, tests/evidence, security/reliability, maintainability, and delivery completeness where applicable.",
      'Return ONLY JSON matching: {"decision":"accepted"|"rework","summary":string,"findings":[{"severity":"critical"|"high"|"medium"|"low"|"info","category":"requirement"|"correctness"|"regression"|"test"|"security"|"architecture"|"performance"|"delivery"|"other","file":string,"line":number,"description":string,"evidence":string,"suggestion":string}],"requirementCoverage":[{"requirement":string,"status":"passed"|"missing"|"partial"|"unknown","evidence":string}]}.',
      "Use decision=accepted only when no blocking finding remains and all mandatory requirements/evidence are satisfied. Use decision=rework for actionable blockers.",
      "Base commit: " + (workspace.baseCommit ?? "unknown"),
      "Subject revision: " + subjectRevision,
      "When the subject revision is a Git commit, inspect the exact change with git diff --find-renames <base commit>..<subject revision>; do not review uncommitted or later changes.",
      "Original user request:\n" + work.description,
      "Execution summary:\n" + JSON.stringify(executionSummary),
      "Requirement snapshot:\n" +
        JSON.stringify(
          requirementSnapshot
            ? {
                originalRequest: requirementSnapshot.originalRequest,
                requirements: requirementSnapshot.requirements,
                unresolved: requirementSnapshot.unresolved,
              }
            : null,
        ),
      "Current revision verification evidence:\n" + JSON.stringify(evidence),
    ].join("\n\n");
    const task = this.dispatch.submitResolved(
      {
        principalId: work.principalId,
        scope: work.scope,
        idempotencyKey: expectedReviewKey,
        sourceClient: reviewerDeploymentId ? "work_orchestrator_shared_review" : "work_orchestrator_review",
        problem: reviewPrompt,
        expertId: resolved.expertId,
        selectionMode: "explicit",
        repositoryId: resolved.repositoryId,
        deploymentId: resolved.deploymentId,
        workItemId: work.workItemId,
        workAttemptId: attempt.workAttemptId,
        workspaceKey: workspace.workspaceKey,
        ...(workspace.environmentRevision > 0 &&
        workspace.environmentImage &&
        workspace.environmentImageDigest &&
        workspace.environmentIdentity
          ? {
              environmentRevision: workspace.environmentRevision,
              environmentImage: workspace.environmentImage,
              environmentImageDigest: workspace.environmentImageDigest,
              environmentIdentity: workspace.environmentIdentity,
            }
          : {}),
        ...(workspace.ownerWorkerId
          ? {
              workspacePermissionModel: workspace.permissionModel,
              ...(workspace.permissionModel === "single-uid-v2"
                ? { workspaceOwnerUid: workspace.ownerUid!, workspaceOwnerGid: workspace.ownerGid! }
                : {}),
            }
          : {}),
        validationSnapshot: [],
        executionWorkspaceAccess: "read-only",
      },
      resolved,
    );
    this.tasks.requireWorker(task.taskId, workspace.ownerWorkerId);
    return this.workStore.linkAttemptReviewTask(attempt.workAttemptId, task.taskId);
  }

  private blockAgentReviewForHuman(
    work: WorkItemRecord,
    attempt: WorkAttemptRecord,
    reviewTask: TaskRecord,
    reasonCode: "review_unavailable" | "review_invalid" | "review_stale",
    reason: string,
    now: number,
    fence?: WorkOrchestrationFence,
  ): WorkDetail {
    let current = this.workStore.getWork(work.workItemId, work.principalId, work.scope);
    if (current.activeWorkAttemptId === attempt.workAttemptId) {
      this.workStore.finishWorkAttempt(
        current.workItemId,
        attempt.workAttemptId,
        current.principalId,
        current.scope,
        current.stateRevision,
        "succeeded",
        "waiting_review",
        now,
        fence,
      );
      current = this.workStore.getWork(current.workItemId, current.principalId, current.scope);
    }
    if (current.status !== "blocked") {
      this.workStore.blockWork(
        current.workItemId,
        current.principalId,
        current.scope,
        current.stateRevision,
        reasonCode,
        reason,
        now,
        { resumeCondition: "manual", blockedByType: "review", blockedByRef: reviewTask.taskId },
        fence,
      );
    }
    return this.detail(current.workItemId, current.principalId, current.scope);
  }

  private reconcileAgentReview(
    work: WorkItemRecord,
    attempt: WorkAttemptRecord,
    reviewTask: TaskRecord,
    now: number,
    fence?: WorkOrchestrationFence,
  ): WorkDetail {
    if (reviewTask.status === "queued" || reviewTask.status === "running")
      return this.detail(work.workItemId, work.principalId, work.scope);
    if (reviewTask.status === "failed" || reviewTask.status === "cancelled") {
      return this.blockAgentReviewForHuman(
        work,
        attempt,
        reviewTask,
        "review_unavailable",
        reviewTask.result ?? "AGENT_REVIEW_FAILED",
        now,
        fence,
      );
    }
    let review: { decision: "accepted" | "rework"; reason?: string };
    try {
      review = parseAgentReviewResult(reviewTask.result, {
        requireRequirementCoverage: reviewTask.sourceClient === "work_orchestrator_shared_review",
      });
    } catch (error) {
      return this.blockAgentReviewForHuman(
        work,
        attempt,
        reviewTask,
        "review_invalid",
        error instanceof Error ? error.message : "AGENT_REVIEW_RESULT_INVALID",
        now,
        fence,
      );
    }
    let current = this.workStore.getWork(work.workItemId, work.principalId, work.scope);
    if (!current.currentSubjectRevision) throw new Error("WORK_SUBJECT_REQUIRED");
    if (!reviewTask.idempotencyKey.endsWith(`:review:${current.currentSubjectRevision}`)) {
      return this.blockAgentReviewForHuman(
        work,
        attempt,
        reviewTask,
        "review_stale",
        "STALE_REVIEW_SUBJECT",
        now,
        fence,
      );
    }
    let sharedReworkLimitReached = false;
    if (review.decision === "rework") {
      const sharedReviewer = this.workStore.getSharedReviewerConfig();
      if (sharedReviewer.enabled && reviewTask.deploymentId === sharedReviewer.deploymentId) {
        const reworkCount = this.workStore
          .listAttempts(current.workItemId)
          .filter((item) => item.reason === "review_rework").length;
        sharedReworkLimitReached = reworkCount >= sharedReviewer.maxReworkAttempts;
      }
    }
    if (current.activeWorkAttemptId === attempt.workAttemptId) {
      this.workStore.finishWorkAttempt(
        current.workItemId,
        attempt.workAttemptId,
        current.principalId,
        current.scope,
        current.stateRevision,
        "succeeded",
        "waiting_review",
        now,
        fence,
      );
    }
    current = this.workStore.getWork(current.workItemId, current.principalId, current.scope);
    if (sharedReworkLimitReached) {
      this.workStore.blockWork(
        current.workItemId,
        current.principalId,
        current.scope,
        current.stateRevision,
        "review_rework_limit_reached",
        `SHARED_REVIEWER_MAX_REWORK_ATTEMPTS:${this.workStore.getSharedReviewerConfig().maxReworkAttempts}`,
        now,
        { resumeCondition: "manual", blockedByType: "review", blockedByRef: reviewTask.taskId },
        fence,
      );
      return this.detail(current.workItemId, current.principalId, current.scope);
    }
    return this.submitReview(
      current.workItemId,
      current.principalId,
      current.scope,
      {
        expectedRevision: current.stateRevision,
        subjectRevision: current.currentSubjectRevision!,
        decision: review.decision,
        ...(review.reason ? { reason: review.reason } : {}),
        actorPrincipalId: `agent:${reviewTask.expertId}`,
        actorKind: "agent",
        actorSource: "expert_review",
      },
      now,
    );
  }

  private handleDispatchFailure(
    workItemId: string,
    principalId: string,
    scope: string,
    error: unknown,
    now: number,
    fence?: WorkOrchestrationFence,
    preservePendingAction = false,
  ): WorkDetail | null {
    const reason = error instanceof Error ? error.message : String(error);
    const blocker = isBlocker(reason);
    if (!blocker) return null;
    const current = this.workStore.getWork(workItemId, principalId, scope);
    if (current.status !== "blocked") {
      this.workStore.blockWork(
        current.workItemId,
        current.principalId,
        current.scope,
        current.stateRevision,
        blocker,
        reason,
        now,
        { ...blockerMetadata(blocker, current), preserveNextAction: preservePendingAction },
        fence,
      );
    }
    return this.detail(workItemId, principalId, scope);
  }

  private reconcilePublicationLifecycle(
    work: WorkItemRecord,
    now: number,
    fence?: WorkOrchestrationFence,
  ): WorkItemRecord {
    const obligations = this.workStore.getEffectiveDagObligations(work.workItemId);
    const publicationRequired = obligations.some(
      (obligation) =>
        obligation.satisfaction.kind === "fact" &&
        obligation.satisfaction.key === "publication.succeeded" &&
        obligation.satisfaction.equals === true,
    );
    if (!publicationRequired) return work;
    const publicationApprovalRequired = obligations.some(
      (obligation) =>
        obligation.satisfaction.kind === "fact" &&
        obligation.satisfaction.key === "approval.publish_work_branch.publication_artifact.approved" &&
        obligation.satisfaction.equals === true,
    );
    const changeRequestRequired = obligations.some(
      (obligation) =>
        obligation.satisfaction.kind === "fact" &&
        obligation.satisfaction.key === "change_request.created" &&
        obligation.satisfaction.equals === true,
    );
    if (!this.publications) throw new Error("PUBLICATION_STORE_UNAVAILABLE");
    if (!work.currentSubjectRevision || !/^workspace:[a-f0-9]{64}$/i.test(work.currentSubjectRevision)) return work;

    const acceptedReview = this.workStore
      .listReviewDecisions(work.workItemId)
      .some((review) => review.subjectRevision === work.currentSubjectRevision && review.decision === "accepted");
    if (!acceptedReview) return work;

    let publication = this.publications
      .listPublications(work.workItemId)
      .filter((item) => item.sourceSubjectRevision === work.currentSubjectRevision)
      .at(-1);

    if (!publication) {
      try {
        publication = this.ensurePublication(work.workItemId, work.principalId, work.scope, now);
      } catch (error) {
        const code = error instanceof Error ? error.message : "PUBLICATION_PREPARATION_FAILED";
        if (
          code === "PUBLICATION_WORKSPACE_UNAVAILABLE" ||
          code === "PUBLICATION_POLICY_MISSING" ||
          code === "PUBLICATION_NOT_ALLOWED" ||
          code === "PUBLICATION_REPOSITORY_MISMATCH"
        ) {
          return this.workStore.blockWork(
            work.workItemId,
            work.principalId,
            work.scope,
            work.stateRevision,
            "publication_blocked",
            code,
            now,
            { resumeCondition: "manual", blockedByType: "publication", blockedByRef: work.workItemId },
            fence,
          );
        }
        throw error;
      }
    }

    if (publication.state === "blocked" || publication.state === "failed") {
      if (work.status !== "blocked") {
        return this.workStore.blockWork(
          work.workItemId,
          work.principalId,
          work.scope,
          work.stateRevision,
          "publication_blocked",
          publication.lastErrorCode ?? "PUBLICATION_FAILED",
          now,
          { resumeCondition: "manual", blockedByType: "publication", blockedByRef: publication.publicationId },
          fence,
        );
      }
      return work;
    }

    if (["prepared", "approved", "pushing", "pushed"].includes(publication.state)) {
      const artifact = this.publications.getPublicationArtifact(publication.publicationId);
      if (artifact) {
        const hasArtifactEvidence = this.workStore
          .listEvidence(work.workItemId)
          .some(
            (evidence) =>
              !evidence.stale &&
              evidence.type === "artifact" &&
              evidence.artifactRef === artifact.artifactId &&
              evidence.subjectRevision === publication!.sourceSubjectRevision,
          );
        if (!hasArtifactEvidence) {
          this.recordPreparedPublicationArtifact(
            work.workItemId,
            work.principalId,
            work.scope,
            publication.publicationId,
            now,
          );
        }
      }
    }

    publication = this.publications.getPublication(publication.publicationId);
    if (publication.state === "prepared" && !publicationApprovalRequired) {
      publication = this.publications.transitionPublication(publication.publicationId, "approved", {}, now);
    }

    publication = this.publications.getPublication(publication.publicationId);
    if (publication.state !== "pushed" || !publication.commitSha || !publication.artifactRef) {
      return this.workStore.getWork(work.workItemId, work.principalId, work.scope);
    }

    const publicationSubject = "publication:" + publication.publicationId + ":" + publication.commitSha;
    const hasPublicationEvidence = this.workStore
      .listEvidence(work.workItemId)
      .some(
        (evidence) =>
          !evidence.stale &&
          evidence.type === "publication" &&
          evidence.status === "passed" &&
          evidence.subjectRevision === publicationSubject &&
          evidence.artifactRef === publication!.artifactRef,
      );
    if (!hasPublicationEvidence) {
      this.workStore.recordEvidence(
        work.workItemId,
        work.principalId,
        work.scope,
        {
          workAttemptId: publication.workAttemptId,
          type: "publication",
          status: "passed",
          source: "worker_verified",
          summary: "work_branch:" + publication.branchName + "@" + publication.commitSha,
          artifactRef: publication.artifactRef,
          subjectRevision: publicationSubject,
          environmentIdentity: "publication-policy@" + publication.publicationPolicyRevision,
          verifierIdentity: "team-skill-hub-publication",
        },
        now,
      );
    }

    if (changeRequestRequired && this.changeRequests) {
      let changeRequest = this.changeRequests.getByPublication(publication.publicationId);
      if (!changeRequest) {
        const attempt = this.workStore
          .listAttempts(work.workItemId)
          .find((item) => item.workAttemptId === publication!.workAttemptId);
        const resolved = attempt?.dispatchBinding ? asResolvedDispatch(attempt.dispatchBinding) : null;
        const repository = resolved?.deploymentSnapshot?.repository;
        const policy = repository?.publicationPolicy;
        if (policy?.permissions.includes("create-change-request")) {
          const snapshot = publication.executionSnapshot;
          const credentialGrantRef = snapshot?.credentialRef;
          if (!snapshot || !credentialGrantRef) {
            const current = this.workStore.getWork(work.workItemId, work.principalId, work.scope);
            if (current.status !== "blocked") {
              return this.workStore.blockWork(
                current.workItemId,
                current.principalId,
                current.scope,
                current.stateRevision,
                "publication_blocked",
                "CHANGE_REQUEST_CREDENTIAL_UNAVAILABLE",
                now,
                {
                  resumeCondition: "manual",
                  blockedByType: "change_request",
                  blockedByRef: publication.publicationId,
                },
                fence,
              );
            }
            return current;
          }
          changeRequest = this.changeRequests.createOrReuse(
            {
              workItemId: work.workItemId,
              workAttemptId: publication.workAttemptId,
              publicationId: publication.publicationId,
              ownerWorkerId: publication.ownerWorkerId,
              repositoryIdentity:
                publication.repositoryId +
                "@" +
                (publication.repositoryIdentityRevision ?? publication.publicationPolicyRevision),
              repositoryUrl: snapshot.repositoryUrl,
              ...(repository?.provider ? { targetProvider: repository.provider } : {}),
              headBranch: publication.branchName,
              headCommit: publication.commitSha,
              baseBranch: snapshot.defaultBranch,
              title: work.title,
              body:
                "Created by Team Skill Hub Work Orchestration.\n\n" +
                "Work Item: " +
                work.workItemId +
                "\nPublication: " +
                publication.publicationId +
                "\nCommit: " +
                publication.commitSha,
              idempotencyKey: "publication:" + publication.publicationId,
              credentialGrantRef,
            },
            now,
          );
        }
      }

      if (changeRequest?.state === "blocked") {
        const current = this.workStore.getWork(work.workItemId, work.principalId, work.scope);
        if (current.status !== "blocked") {
          return this.workStore.blockWork(
            current.workItemId,
            current.principalId,
            current.scope,
            current.stateRevision,
            "publication_blocked",
            changeRequest.lastErrorCode ?? "CHANGE_REQUEST_CREATE_FAILED",
            now,
            {
              resumeCondition: "manual",
              blockedByType: "change_request",
              blockedByRef: changeRequest.changeRequestId,
            },
            fence,
          );
        }
        return current;
      }

      if (
        changeRequest?.state === "created" &&
        changeRequest.provider &&
        changeRequest.externalId &&
        changeRequest.url
      ) {
        const artifactRef = "change-request:" + changeRequest.provider + ":" + changeRequest.externalId;
        const hasChangeRequestEvidence = this.workStore
          .listEvidence(work.workItemId)
          .some(
            (evidence) =>
              !evidence.stale &&
              evidence.type === "pull_request" &&
              evidence.status === "passed" &&
              evidence.subjectRevision === publicationSubject &&
              evidence.artifactRef === artifactRef,
          );
        if (!hasChangeRequestEvidence) {
          this.workStore.recordEvidence(
            work.workItemId,
            work.principalId,
            work.scope,
            {
              workAttemptId: publication.workAttemptId,
              type: "pull_request",
              status: "passed",
              source: "external_verified",
              summary: changeRequest.url,
              artifactRef,
              subjectRevision: publicationSubject,
              environmentIdentity: changeRequest.provider,
              verifierIdentity: "team-skill-hub-change-request",
            },
            now,
          );
        }
      }
    }

    let current = this.workStore.getWork(work.workItemId, work.principalId, work.scope);
    const gate = this.workStore.evaluateCompletionGate(current.workItemId, current.principalId, current.scope);
    if (gate.ready && !TERMINAL_WORK.has(current.status)) {
      current = this.workStore.transitionWork(
        current.workItemId,
        current.principalId,
        current.scope,
        current.stateRevision,
        "completed",
        now,
        fence,
      );
      this.workStore.requestTerminalWorkspaceCleanup(current.workItemId, now);
    }
    return current;
  }

  private reconcileSucceeded(
    work: WorkItemRecord,
    attempt: WorkAttemptRecord,
    task: TaskRecord,
    now: number,
    fence?: WorkOrchestrationFence,
  ): WorkDetail {
    let current = this.workStore.getWork(work.workItemId, work.principalId, work.scope);
    const subjectRevision = resultSubject(task);
    if (current.currentSubjectRevision !== subjectRevision) {
      current = this.workStore.setCurrentSubjectRevision(
        current.workItemId,
        current.principalId,
        current.scope,
        current.stateRevision,
        subjectRevision,
        now,
        fence,
      );
    }

    this.workStore.recordEvidence(
      current.workItemId,
      current.principalId,
      current.scope,
      {
        workAttemptId: attempt.workAttemptId,
        taskId: task.taskId,
        type: "expert_result",
        status: "passed",
        source: "worker_verified",
        subjectRevision,
        environmentIdentity: task.deploymentId
          ? `${task.deploymentId}@${task.deploymentConfigVersion ?? "legacy"}`
          : "legacy-expert-runtime",
        verifierIdentity: "team-skill-hub",
        ...(task.result ? { summary: task.result } : {}),
      },
      now,
    );

    for (const verification of task.verificationResults) {
      this.workStore.recordEvidence(
        current.workItemId,
        current.principalId,
        current.scope,
        {
          workAttemptId: attempt.workAttemptId,
          taskId: task.taskId,
          ...(task.runId ? { runId: task.runId } : {}),
          type: verification.evidenceType,
          status: verification.status,
          source: "worker_verified",
          subjectRevision: verification.subjectRevision,
          environmentIdentity: verification.environmentIdentity,
          verifierIdentity: verification.verifierIdentity,
          summary: verification.errorCode ? `${verification.stepId}:${verification.errorCode}` : verification.stepId,
        },
        now,
      );
    }

    const verificationByStep = new Map(task.verificationResults.map((item) => [item.stepId, item]));
    const requiredVerificationFailed = task.validationSnapshot.some((step) => {
      const verification = verificationByStep.get(step.id);
      return !verification || verification.status !== "passed";
    });
    if (requiredVerificationFailed) {
      const environmentFailure = task.validationSnapshot
        .map((step) => verificationByStep.get(step.id))
        .find(
          (verification) =>
            verification?.status === "failed" &&
            (verification.exitCode === 127 || verification.errorCode === "VERIFICATION_PROCESS_FAILED"),
        );
      if (environmentFailure) {
        const context =
          environmentFailure.exitCode === 127
            ? `${environmentFailure.stepId}:VERIFICATION_EXIT_127`
            : `${environmentFailure.stepId}:${environmentFailure.errorCode}`;
        this.workStore.blockWork(
          current.workItemId,
          current.principalId,
          current.scope,
          current.stateRevision,
          "verification_environment",
          context,
          now,
          {
            resumeCondition: "manual",
            blockedByType: "verification",
            blockedByRef: environmentFailure.stepId,
          },
          fence,
        );
        return this.detail(current.workItemId, current.principalId, current.scope);
      }
      return this.requestContinuation(
        current.workItemId,
        current.principalId,
        current.scope,
        "verification_failed",
        now,
        fence,
      );
    }
    current = this.workStore.getWork(current.workItemId, current.principalId, current.scope);
    const evidenceGate = this.workStore.evaluateCompletionGate(current.workItemId, current.principalId, current.scope);
    const missingRequiredEvidence = evidenceGate.missing.filter((item) => item.startsWith("required_evidence:"));
    if (missingRequiredEvidence.length > 0) {
      this.workStore.blockWork(
        current.workItemId,
        current.principalId,
        current.scope,
        current.stateRevision,
        "verification_required",
        missingRequiredEvidence.join(","),
        now,
        {
          resumeCondition: "verification_evidence",
          blockedByType: "verification",
          blockedByRef: attempt.workAttemptId,
        },
        fence,
      );
      return this.detail(current.workItemId, current.principalId, current.scope);
    }
    current = this.workStore.getWork(current.workItemId, current.principalId, current.scope);
    const reviewRequired = this.workStore
      .getEffectiveDagObligations(current.workItemId)
      .some(
        (obligation) =>
          obligation.satisfaction.kind === "fact" &&
          obligation.satisfaction.key === "review.accepted" &&
          obligation.satisfaction.equals === true,
      );
    const sharedReviewer = this.workStore.getSharedReviewerConfig();
    const reviewerDeploymentId = sharedReviewer.enabled ? (sharedReviewer.deploymentId ?? undefined) : undefined;
    if (reviewRequired && reviewerDeploymentId) {
      try {
        this.dispatchReviewTask(current, attempt, reviewerDeploymentId, now);
        return this.detail(current.workItemId, current.principalId, current.scope);
      } catch (error) {
        const blocked = this.handleDispatchFailure(
          current.workItemId,
          current.principalId,
          current.scope,
          error,
          now,
          fence,
        );
        if (blocked) return blocked;
        throw error;
      }
    }
    if (current.activeWorkAttemptId === attempt.workAttemptId) {
      current = this.workStore.finishWorkAttempt(
        current.workItemId,
        attempt.workAttemptId,
        current.principalId,
        current.scope,
        current.stateRevision,
        "succeeded",
        reviewRequired ? "waiting_review" : "running",
        now,
        fence,
      );
    }
    if (!reviewRequired) {
      const gate = this.workStore.evaluateCompletionGate(current.workItemId, current.principalId, current.scope);
      if (gate.ready && !TERMINAL_WORK.has(current.status)) {
        current = this.workStore.transitionWork(
          current.workItemId,
          current.principalId,
          current.scope,
          current.stateRevision,
          "completed",
          now,
          fence,
        );
        this.workStore.requestTerminalWorkspaceCleanup(current.workItemId, now);
      }
    }
    return this.detail(current.workItemId, current.principalId, current.scope);
  }
  private reconcileFailed(
    work: WorkItemRecord,
    attempt: WorkAttemptRecord,
    task: TaskRecord,
    now: number,
    fence?: WorkOrchestrationFence,
  ): WorkDetail {
    let current = this.workStore.getWork(work.workItemId, work.principalId, work.scope);
    const reason = task.result ?? "EXECUTION_FAILED";
    const blocker = isBlocker(reason);
    if (blocker) {
      if (current.status !== "blocked") {
        this.workStore.blockWork(
          current.workItemId,
          current.principalId,
          current.scope,
          current.stateRevision,
          blocker,
          reason,
          now,
          blockerMetadata(blocker, current),
          fence,
        );
      }
      return this.detail(current.workItemId, current.principalId, current.scope);
    }

    const failureRetry = current.lifecyclePolicy.retry.failure;
    const runCount = this.tasks.runCount(task.taskId);
    if (failureRetry.enabled && isRetryable(reason) && runCount < failureRetry.maxRunsPerWorkAttempt) {
      if (current.nextActionType === "failure_retry" && current.nextActionAt !== null) {
        if (current.nextActionAt <= now) {
          this.tasks.requeueForRetry(task.taskId, attempt.workAttemptId, reason, now);
          current = this.workStore.getWork(current.workItemId, current.principalId, current.scope);
          this.workStore.scheduleNextAction(current.workItemId, current.stateRevision, null, null, now, null, fence);
        }
        return this.detail(current.workItemId, current.principalId, current.scope);
      }
      const retryIndex = Math.max(0, runCount - 1);
      const backoff = Math.min(failureRetry.initialBackoffMs * 2 ** retryIndex, failureRetry.maxBackoffMs);
      this.workStore.scheduleNextAction(
        current.workItemId,
        current.stateRevision,
        "failure_retry",
        now + backoff,
        now,
        null,
        fence,
      );
      return this.detail(current.workItemId, current.principalId, current.scope);
    }

    if (current.activeWorkAttemptId === attempt.workAttemptId) {
      this.workStore.finishWorkAttempt(
        current.workItemId,
        attempt.workAttemptId,
        current.principalId,
        current.scope,
        current.stateRevision,
        "failed",
        "failed",
        now,
        fence,
      );
      this.workStore.requestTerminalWorkspaceCleanup(current.workItemId, now);
    }
    return this.detail(current.workItemId, current.principalId, current.scope);
  }

  private orchestrationFence(epoch: number, now: number): WorkOrchestrationFence {
    return { ownerId: this.orchestrationOwnerId, epoch, now };
  }

  private projectDeliveryBatch(
    work: WorkItemRecord,
    attempts: readonly WorkAttemptRecord[],
    publications: readonly WorkPublicationRecord[],
    requests: readonly WorkChangeRequestRecord[],
    workspaceSubject: string | null,
  ): WorkDeliveryBatchView | null | undefined {
    if (!this.deliveryBatches) return undefined;
    const current = attempts.find((attempt) => attempt.workAttemptId === work.activeWorkAttemptId) ?? attempts.at(-1);
    if (!current) return undefined;
    let batch = this.deliveryBatches.get(current.workAttemptId);
    // Follow only an explicitly linked, unchanged continuation; never fall back for rework.
    if (
      !batch &&
      isEligibleParentDeliveryContinuation({
        workStatus: work.status,
        attemptReason: current.reason,
        parentWorkAttemptId: current.parentWorkAttemptId,
      })
    ) {
      batch = this.deliveryBatches.get(current.parentWorkAttemptId!);
    }
    if (
      work.status === "rework" ||
      !batch ||
      batch.workItemId !== work.workItemId ||
      batch.subjectRevision !== workspaceSubject
    ) {
      return batch ||
        attempts.some((attempt) => attempt.dispatchBinding?.workspaceAuthorization) ||
        this.deliveryBatches.getLatestForWork(work.workItemId)
        ? null
        : undefined;
    }
    const descriptions = new Map(
      this.deliveryBatches.listDescriptionSyncs(batch.batchId).map((entry) => [entry.repositoryId, entry]),
    );
    const issue = this.deliveryBatches.getIssueSync(batch.batchId);
    const verifiedUrls: string[] = [];
    const members = batch.members.map(({ repositoryId }) => {
      const publication = publications.find(
        (entry) =>
          entry.workAttemptId === batch.workAttemptId &&
          entry.repositoryId === repositoryId &&
          entry.sourceSubjectRevision === batch.subjectRevision,
      );
      const request =
        publication &&
        requests.find(
          (entry) => entry.publicationId === publication.publicationId && entry.workAttemptId === batch.workAttemptId,
        );
      const desc = descriptions.get(repositoryId);
      const url = request?.state === "created" ? request.url : null;
      const verified =
        publication?.state === "pushed" &&
        url &&
        desc?.status === "synced" &&
        desc.changeRequestId === request?.changeRequestId &&
        desc.changeRequestUrl === url &&
        Boolean(desc.appliedDigest) &&
        desc.appliedDigest === desc.desiredDigest;
      if (verified) verifiedUrls.push(url);
      return {
        repositoryId,
        publicationState: publication?.state ?? null,
        publicationError: publication?.lastErrorCode ?? null,
        changeRequestId: request?.changeRequestId ?? null,
        changeRequestState: request?.state ?? null,
        changeRequestUrl: url,
        changeRequestError: request?.lastErrorCode ?? null,
        descriptionStatus: desc?.status === "synced" && !verified ? ("pending" as const) : (desc?.status ?? null),
        descriptionError: desc?.lastError ?? null,
      };
    });
    return {
      batchId: batch.batchId,
      workAttemptId: batch.workAttemptId,
      subjectRevision: batch.subjectRevision,
      members,
      issueStatus: issue?.status ?? (work.sourceType === "gitlab_issue" ? null : "exempt"),
      issueError: issue?.lastError ?? null,
      issueReadyUrls: members.length > 0 && new Set(verifiedUrls).size === members.length ? verifiedUrls : null,
    };
  }

  private detail(workItemId: string, principalId: string, scope: string): WorkDetail {
    const work = this.workStore.getWork(workItemId, principalId, scope);
    const attempts = this.workStore.listAttempts(workItemId);
    const latest = attempts.at(-1);
    const currentTask = latest?.taskId ? this.tasks.get(latest.taskId, principalId, scope) : null;
    const reviewTask = latest?.reviewTaskId ? this.tasks.get(latest.reviewTaskId, principalId, scope) : null;
    const turns = currentTask ? this.tasks.listRunTurns(currentTask.taskId, principalId, scope) : [];
    const workspace = latest?.workspaceId ? this.workStore.getWorkspace(latest.workspaceId) : null;
    const verificationResults = currentTask?.verificationResults ?? [];
    const approvals = this.workStore.listApprovals(workItemId);
    const publicationRecords = this.publications?.listPublications(workItemId) ?? [];
    const publicationById = new Map(publicationRecords.map((item) => [item.publicationId, item]));
    const mapPublication = (record: WorkPublicationRecord) => {
      const subject = record.commitSha ? "publication:" + record.publicationId + ":" + record.commitSha : null;
      const approval = subject
        ? approvals
            .filter(
              (item) =>
                !item.stale &&
                item.approvalScope === "publish_work_branch" &&
                item.subjectType === "publication_artifact" &&
                item.subjectRevision === subject,
            )
            .at(-1)
        : undefined;
      return {
        publicationId: record.publicationId,
        state: record.state,
        sourceSubjectRevision: record.sourceSubjectRevision,
        repositoryId: record.repositoryId,
        publicationPolicyRevision: record.publicationPolicyRevision,
        branchName: record.branchName,
        commitSha: record.commitSha,
        treeSha: record.treeSha,
        artifactRef: record.artifactRef,
        approvalState: (approval?.decision ?? "pending") as "pending" | "approved" | "rejected",
        retryCount: record.retryCount,
        nextAttemptAt: record.nextAttemptAt,
        lastErrorCode: record.lastErrorCode,
        lastErrorContext: record.lastErrorContext,
        preparedAt: record.preparedAt,
        approvedAt: record.approvedAt,
        pushedAt: record.pushedAt,
      };
    };
    const publications = publicationRecords.map(mapPublication);
    const publication = publications.at(-1) ?? null;
    const changeRequestRecords = this.changeRequests?.listForWork(workItemId) ?? [];
    const mapChangeRequest = (record: WorkChangeRequestRecord) => ({
      changeRequestId: record.changeRequestId,
      publicationId: record.publicationId,
      repositoryId: publicationById.get(record.publicationId)?.repositoryId ?? null,
      repositoryIdentity: record.repositoryIdentity,
      repositoryUrl: record.repositoryUrl,
      state: record.state,
      provider: record.provider,
      externalId: record.externalId,
      url: record.url,
      headBranch: record.headBranch,
      headCommit: record.headCommit,
      baseBranch: record.baseBranch,
      retryCount: record.retryCount,
      nextAttemptAt: record.nextAttemptAt,
      lastErrorCode: record.lastErrorCode,
    });
    const changeRequests = changeRequestRecords.map(mapChangeRequest);
    const latestPublicationRecord = publicationRecords.at(-1) ?? null;
    const latestChangeRequestRecord = latestPublicationRecord
      ? (this.changeRequests?.getByPublication(latestPublicationRecord.publicationId) ?? null)
      : null;
    const changeRequest = latestChangeRequestRecord ? mapChangeRequest(latestChangeRequestRecord) : null;
    const dagEvidence = work.orchestrationEngine === "dynamic-dag" ? this.workStore.listDagEvidence(workItemId) : [];
    const dagContext = work.orchestrationEngine === "dynamic-dag" ? this.workStore.getDagContext(workItemId) : null;
    const deliveryBatch = this.projectDeliveryBatch(
      work,
      attempts,
      publicationRecords,
      changeRequestRecords,
      dagContext ? subjectForResource(dagContext, "workspace") : work.currentSubjectRevision,
    );
    const dagEvidenceView = dagEvidence.map((evidence) => ({
      ...evidence,
      stale:
        dagContext?.evidence.find(
          (item) =>
            item.type === evidence.type &&
            item.subject === evidence.subjectRevision &&
            (item.resource ?? null) === evidence.resourceIdentity &&
            item.passed === evidence.passed &&
            item.createdAt === evidence.createdAt,
        )?.stale ?? true,
    }));
    const dag =
      work.orchestrationEngine === "dynamic-dag"
        ? {
            currentRevision: work.currentDagRevision,
            requirementRevision: work.currentRequirementRevision,
            revision:
              work.currentDagRevision > 0 ? this.workStore.getDagRevision(workItemId, work.currentDagRevision) : null,
            providerExecutionView: buildProviderExecutionDiagnostics({
              graph:
                work.currentDagRevision > 0
                  ? this.workStore.getDagRevision(workItemId, work.currentDagRevision).graph
                  : { nodes: [], edges: [] },
              requirements:
                work.currentRequirementRevision > 0
                  ? this.workStore.getRequirementSnapshot(workItemId, work.currentRequirementRevision).requirements
                  : [],
              policyObligations:
                work.currentRequirementRevision > 0
                  ? this.workStore.getRequirementSnapshot(workItemId, work.currentRequirementRevision).policyObligations
                  : [],
              snapshot:
                work.currentDagRevision > 0
                  ? this.workStore.getDagRevision(workItemId, work.currentDagRevision).outputContractSnapshot
                  : null,
              evidence: dagEvidenceView,
            }),
            revisions: this.workStore.listDagRevisions(workItemId),
            requirementSnapshot:
              work.currentRequirementRevision > 0
                ? this.workStore.getRequirementSnapshot(workItemId, work.currentRequirementRevision)
                : null,
            replanRequests: this.workStore.listDagReplanRequests(workItemId),
            proposals: this.workStore.listDagProposals(workItemId),
            executions: this.workStore.listDagExecutions(workItemId),
            facts: this.workStore.listDagFacts(workItemId),
            evidence: dagEvidence,
            evidenceView: dagEvidenceView,
            artifacts: this.workStore.listDagArtifacts(workItemId),
            waits: this.workStore.listDagWaits(workItemId),
            lateResults: this.workStore.listDagLateResults(workItemId),
            decisions: this.workStore.listDagDecisions(workItemId),
            completion: this.workStore.evaluateDagCompletion(workItemId, dagContext ?? undefined),
          }
        : null;
    const gate: CompletionGateResult = dag
      ? {
          ready: dag.completion.ready,
          missing: [...dag.completion.missing],
          subjectRevision: work.currentSubjectRevision,
        }
      : this.workStore.evaluateCompletionGate(workItemId, principalId, scope);

    return {
      work,
      attempts,
      evidence: this.workStore.listEvidence(workItemId),
      sourceObservations: this.workStore.listSourceObservations(workItemId),
      currentTask,
      reviewTask,
      turns,
      workspace,
      verification: {
        requiredEvidence: this.workStore.getEffectiveRequiredEvidence(workItemId, dagContext ?? undefined),
        requiredSteps: currentTask?.validationSnapshot ?? work.policyContextSeed.verificationSteps ?? [],
        results: verificationResults,
        passed: verificationResults.filter((item) => item.status === "passed").length,
        failed: verificationResults.filter((item) => item.status === "failed").length,
      },
      gate,
      runtime: {
        requiredProfile: null,
        effectiveProfile:
          (latest?.dispatchBinding && typeof latest.dispatchBinding.runtimeProfile === "string"
            ? latest.dispatchBinding.runtimeProfile
            : currentTask?.deploymentSnapshot?.runtimeProfile) ?? null,
      },
      workspaceChangeSummary: currentTask?.workspaceChangeSummary ?? null,
      reviews: this.workStore.listReviewDecisions(workItemId),
      approvals,
      dag,
      publication,
      publications,
      changeRequest,
      changeRequests,
      ...(deliveryBatch !== undefined ? { deliveryBatch } : {}),
    };
  }
}
