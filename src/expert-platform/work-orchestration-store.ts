export interface ParsedCardReworkReplanReason {
  kind: "node_rework" | "card_rework";
  dagRevision: number;
  targetCapability: "repair" | "analysis" | "code_change";
  sourceNodeId: string;
  reason: string;
}

export function parseCardReworkReplanReason(reason: string): ParsedCardReworkReplanReason | null {
  const match = /^(node_rework|card_rework)@(\d+)\|(repair|analysis|code_change)\|([^:\s]+):\s*([\s\S]*)$/.exec(reason);
  if (!match) return null;
  let sourceNodeId: string;
  try {
    sourceNodeId = decodeURIComponent(match[4]!);
  } catch {
    return null;
  }
  const dagRevision = Number(match[2]);
  if (!sourceNodeId || !Number.isSafeInteger(dagRevision) || dagRevision < 1) return null;
  return {
    kind: match[1] as "node_rework" | "card_rework",
    dagRevision,
    targetCapability: match[3] as "repair" | "analysis" | "code_change",
    sourceNodeId,
    reason: match[5] ?? "",
  };
}

import { createHash, randomUUID } from "node:crypto";
import { validatePlannerGuidanceSelection, type PlannerGuidanceMetadata } from "./work-dag-playbooks.js";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { ExecutionTargetLeaseStore } from "./execution-target-lease.js";
import type { WorkspaceRepositoryBaseInfo } from "./execution-backend.js";
import type { WorkspaceAuthorizationSnapshot } from "./workspace-authorization-snapshot.js";
import {
  buildWorkspaceBaselineFreezeRecord,
  type WorkspaceBaselineFreezeRecord,
} from "./workspace-baseline-freeze-store.js";
import { resolveWorkspaceFreezeClaim } from "./workspace-freeze-claim.js";
import { isEligibleParentDeliveryContinuation } from "./workspace-delivery-coordinator.js";
import type { WorkspaceFreezeFence } from "./workspace-freeze-fence.js";
import type {
  WorkspaceRecoveryArtifactRef,
  WorkspaceRecoveryArtifactStore,
} from "./workspace-recovery-artifact-store.js";
import type { WorkspaceExecutionBinding } from "./ssh-target-config.js";
import {
  normalizeExecutionEnvironmentBinding,
  normalizeVerificationPolicy,
  type VerificationPolicyStep,
} from "./verification-policy.js";
import { DatabaseSync } from "node:sqlite";
import { resolveWorkIntentDeterministically } from "./work-requirement-resolver.js";
import {
  DEFAULT_WORK_DAG_RUNTIME_POLICY,
  DEFAULT_WORK_LIFECYCLE_POLICY,
  normalizeWorkDagRuntimePolicySnapshot,
  normalizeWorkLifecyclePolicySnapshot,
  resolveWorkPolicySnapshot,
  type WorkDagRuntimePolicySnapshot,
  type WorkLifecyclePolicySnapshot,
  type WorkPolicyInput,
} from "./work-dag-runtime-policy.js";
import {
  genericDagPolicyContext,
  policyContextObligations,
  workDagPolicyContextRef,
  workDagRelevantPolicyDigest,
  verifyWorkDagPolicyContextSnapshot,
  workDagPolicyContextDigest,
  type WorkDagPolicyContext,
} from "./work-dag-policy-context.js";
import {
  createWorkDagOutputContractSnapshot,
  getArtifactContract,
  getEvidenceContract,
  getFactContract,
  workDagOutputContractCompatibilityDigest,
  validateNodeOutputs,
  type WorkDagOutputContract,
  type WorkDagOutputContractSnapshot,
} from "./work-dag-output-contracts.js";
import {
  executionKey,
  canonicalResourceIdentity,
  completion,
  obligationState,
  expandResourceEvidenceObligations,
  readyNodes,
  subjectForResource,
  stableDigest,
  isDagWaitCondition,
  type DagContext,
  type DagExecution,
  type DagGraph,
  type DagNode,
  type DagWaitCondition,
  type DagObligation,
} from "./work-dag.js";
import {
  plannerInputDigest,
  WORK_DAG_POLICY_VALIDATOR_VERSION,
  validateDagProposal,
  detectPlanDeadlock,
  type PlannerFrozenInput,
} from "./work-dag-policy.js";
import {
  graphSemanticDigest,
  resultDigest,
  type DagNodeResult,
  type WorkDagArtifactRecord,
  type WorkDagDecisionRecord,
  type WorkDagFactRecord,
  type WorkDagLateResultRecord,
  type WorkDagEvidenceRecord,
  type WorkDagNodeExecutionRecord,
  type WorkDagPlannerInput,
  type WorkDagProposalRecord,
  type WorkDagReplanRequestRecord,
  type WorkDagWaitRecord,
  type WorkDagRevisionRecord,
} from "./work-dag-runtime.js";
import {
  effectiveObligations,
  classifyRequirementUpdateImpact,
  legacyEvidenceRequirementSemanticsDigest,
  outputRequirementSemanticsDigest,
  pinLegacyRequirementResourceScopes,
  effectiveRequirementDigest,
  normalizeWorkRequirements,
  normalizePinnedPolicyObligations,
  normalizeUnresolvedWorkRequirements,
  policyIdentity,
  parseApprovalRequirementFactKey,
  type RequirementSnapshot,
  type RequirementUpdateImpact,
  type UnresolvedWorkRequirement,
  type WorkRequirement,
} from "./work-dag-requirements.js";

const MAX_EXECUTION_ENVIRONMENT_PACKAGES = 128;
const MAX_EXECUTION_ENVIRONMENT_REVISIONS = 32;
const MAX_WORK_DESIGN_DRAFTS_PER_WORK = 100;
const MAX_WORK_REQUIREMENT_ASSISTANT_PROPOSALS_PER_WORK = 200;
const MAX_WORK_DESIGN_DRAFT_BYTES = 64 * 1024;

export type WorkStatus =
  "queued" | "running" | "blocked" | "waiting_review" | "rework" | "completed" | "failed" | "cancelled";

export type WorkAttemptReason = "initial" | "human_rework" | "review_rework" | "policy_replan";
export type WorkAttemptStatus = "active" | "succeeded" | "failed" | "cancelled";

export type WorkEvidenceStatus = "pending" | "passed" | "failed" | "unknown";
export type WorkEvidenceSource =
  "agent_reported" | "worker_verified" | "ci_verified" | "human_verified" | "external_verified";
export type ReviewDecision = "accepted" | "rework" | "rejected";
export type ApprovalDecision = "approved" | "rejected";

export interface WorkDesignDraftRecord {
  draftId: string;
  workItemId: string;
  principalId: string;
  scope: string;
  title: string;
  currentVersion: number;
  createdAt: number;
  updatedAt: number;
  content: string;
  contentDigest: string;
}

export interface WorkDesignDraftRevisionRecord {
  draftId: string;
  version: number;
  content: string;
  contentDigest: string;
  createdAt: number;
}

export interface WorkRequirementAssistantProposalRecord {
  proposalId: string;
  workItemId: string;
  draftId: string;
  draftVersion: number;
  expectedWorkRevision: number;
  expectedRequirementRevision: number;
  requirements: WorkRequirement[];
  unresolved: UnresolvedWorkRequirement[];
  clarificationQuestions: string[];
  status: "proposed" | "applied" | "stale";
  createdAt: number;
}

export interface WorkSubmission {
  principalId: string;
  scope: string;
  idempotencyKey: string;
  sourceType: string;
  sourceScope?: string;
  sourceRef?: string;
  sourceUrl?: string;
  sourceRequestId?: string;
  sourceRequestSlot?: string;
  title: string;
  description: string;
  /** Explicit user authorization for repository/workspace mutation. Omission means read-only. */
  workspaceMutationAuthorization?: "allowed" | "forbidden";
  /** Typed requirements provided at submission; persisted before the first DAG snapshot is created. */
  requirements?: WorkRequirement[];
  /** Optional generic workbench/policy overrides snapshotted on the WorkItem (never a named workflow). */
  policy?: WorkPolicyInput;
  priority?: number;
  expertId?: string;
  deploymentId?: string;
  repositoryId?: string;
  requirementsDigest?: string;
}

export type WorkOrchestrationEngine = "legacy-single-node" | "dynamic-dag";

export interface WorkItemRecord {
  workItemId: string;
  principalId: string;
  scope: string;
  idempotencyKey: string;
  sourceType: string;
  sourceScope: string | null;
  sourceRef: string | null;
  sourceUrl: string | null;
  sourceRequestId: string | null;
  sourceRequestSlot: string | null;
  title: string;
  description: string;
  status: WorkStatus;
  stateRevision: number;
  orchestrationEngine: WorkOrchestrationEngine;
  currentRequirementRevision: number;
  currentDagRevision: number;
  activeWorkAttemptId: string | null;
  orchestrationEpoch: number;
  orchestrationOwnerId: string | null;
  orchestrationLeaseUntil: number | null;
  orchestrationClaimedAt: number | null;
  priority: number | null;
  nextActionType: string | null;
  nextActionAt: number | null;
  nextActionContext: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
  currentSubjectRevision: string | null;
  requestedExpertId: string | null;
  requestedDeploymentId: string | null;
  repositoryId: string | null;
  workspaceMutationAuthorization: "allowed" | "forbidden";
  workspaceMutationAuthorizationSnapshot: {
    explicit: boolean;
    requested: "allowed" | "forbidden" | null;
    effective: "allowed" | "forbidden";
    deploymentId: string | null;
    deploymentConfigVersion: number | null;
  };
  dagRuntimePolicy: WorkDagRuntimePolicySnapshot;
  lifecyclePolicy: WorkLifecyclePolicySnapshot;
  userRequirements: WorkRequirement[];
  pinnedPolicyObligations: DagObligation[];
  policyContextSeed: WorkDagPolicyContext;
  blockedReason: string | null;
  blockedContext: string | null;
  blockedAt: number | null;
  resumeCondition: string | null;
  blockedByType: string | null;
  blockedByRef: string | null;
  reusedExistingWork?: boolean;
  deduplicationReason?: "idempotency_key" | "same_source_request" | "source_identity";
}

export interface WorkOrchestrationClaim {
  workItemId: string;
  ownerId: string;
  epoch: number;
  leaseUntil: number;
  claimedAt: number;
}

export interface WorkOrchestrationFence {
  ownerId: string;
  epoch: number;
  now: number;
}

export interface WorkReworkRequest {
  reason: Exclude<WorkAttemptReason, "initial">;
  originWorkAttemptId: string;
  reviewContext?: string;
  whatShouldChange?: string;
  createdBy: string;
  actor?: WorkEventActor;
}

export interface CreateWorkAttemptInput {
  reason: WorkAttemptReason;
  expertId: string;
  deploymentId: string;
  deploymentConfigVersion: number;
  parentWorkAttemptId?: string;
  reviewContext?: string;
  whatShouldChange?: string;
  createdBy?: string;
  dispatchBinding?: Record<string, unknown>;
}

export interface WorkAttemptRecord {
  workAttemptId: string;
  workItemId: string;
  sequence: number;
  reason: WorkAttemptReason;
  status: WorkAttemptStatus;
  expertId: string;
  deploymentId: string;
  deploymentConfigVersion: number;
  workspaceId: string | null;
  taskId: string | null;
  reviewTaskId: string | null;
  runCount: number;
  parentWorkAttemptId: string | null;
  originWorkAttemptId: string | null;
  reviewContext: string | null;
  whatShouldChange: string | null;
  createdBy: string | null;
  startedAt: number;
  finishedAt: number | null;
  dispatchBinding: Record<string, unknown> | null;
}

export type WorkspacePermissionModel = "shared-gid-v1" | "single-uid-v2";

export interface WorkspaceExecutionEnvironmentRecord {
  workspaceId: string;
  workspaceKey: string;
  workItemId: string;
  resourceKey: string;
  ownerWorkerId: string | null;
  revision: number;
  baseImageRef: string | null;
  baseImageDigest: string | null;
  imageRef: string | null;
  imageDigest: string | null;
  identity: string | null;
  packages: string[];
  updatedAt: number | null;
  mutationFailure: { revision: number; errorCode: string; at: number } | null;
}

export interface WorkspaceRecord {
  workspaceId: string;
  workspaceKey: string;
  workItemId: string;
  workAttemptId: string;
  resourceKey: string;
  repositoryId: string | null;
  ownerWorkerId: string | null;
  permissionModel: WorkspacePermissionModel;
  ownerUid: number | null;
  ownerGid: number | null;
  path: string | null;
  repositoryUrl: string | null;
  branch: string | null;
  baseCommit: string | null;
  environmentRevision: number;
  environmentBaseImageRef: string | null;
  environmentBaseImageDigest: string | null;
  environmentImage: string | null;
  environmentImageDigest: string | null;
  environmentIdentity: string | null;
  environmentPackages: string[];
  environmentUpdatedAt: number | null;
  environmentFailureRevision: number | null;
  environmentFailureCode: string | null;
  environmentFailureAt: number | null;
  state: "allocating" | "ready" | "in_use" | "retained" | "cleaning" | "removed" | "failed";
  cleanupPolicy: "on_terminal" | "retain";
  ownership?: "platform-managed" | "external";
  createdAt: number;
  lastUsedAt: number;
}

export interface WorkspaceCleanupClaim {
  workspaceId: string;
  workspaceKey: string;
  ownerWorkerId: string;
  permissionModel: WorkspacePermissionModel;
  ownerUid: number | null;
  ownerGid: number | null;
  fencing: number;
  removeWorkspace: boolean;
  executionEnvironment?: WorkspaceExecutionBinding | null;
  scope?: "workspace" | "run";
  runId?: string | null;
  operationId?: string | null;
  managedTempDir?: string | null;
  targetRef?: string | null;
  targetFencing?: number | null;
  targetLeaseUntil?: number | null;
  leaseUntil?: number | null;
}

export interface WorkEvidenceRecord {
  evidenceId: string;
  workItemId: string;
  workAttemptId: string;
  resourceKey: string;
  repositoryId: string | null;
  taskId: string | null;
  runId: string | null;
  type: string;
  status: WorkEvidenceStatus;
  source: WorkEvidenceSource;
  summary: string | null;
  artifactRef: string | null;
  subjectRevision: string;
  environmentIdentity: string | null;
  verifierIdentity: string | null;
  stale: boolean;
  createdAt: number;
}

export type WorkActorKind = "human" | "agent" | "system" | "external" | "unknown";

export interface WorkEventActor {
  kind: WorkActorKind;
  id: string | null;
  source: string | null;
}

export type WorkInterventionKind =
  | "review_decision"
  | "approval_decision"
  | "manual_replan"
  | "resume"
  | "cancel"
  | "rework"
  | "user_update"
  | "evidence_submission"
  | "manual_resolution"
  | "external_signal";

export interface ReviewDecisionRecord {
  reviewDecisionId: string;
  workItemId: string;
  subjectRevision: string;
  decision: ReviewDecision;
  reason: string | null;
  actorPrincipalId: string;
  nodeExecutionId: string | null;
  createdAt: number;
}

export interface SharedReviewerConfig {
  enabled: boolean;
  deploymentId: string | null;
  maxReworkAttempts: number;
  fallback: "human";
}

export interface WorkApprovalRecord {
  approvalId: string;
  workItemId: string;
  workAttemptId: string | null;
  actor: string;
  role: string;
  approvalScope: string;
  subjectType: string;
  subjectRevision: string;
  decision: ApprovalDecision;
  stale: boolean;
  createdAt: number;
}

export interface WorkSourceObservationInput {
  workItemId: string;
  sourceType: string;
  sourceScope: string;
  sourceRef: string;
  state: "active" | "terminal";
  detail?: string;
  fingerprint: string;
  observedAt: number;
}

export interface WorkSourceObservationRecord extends Omit<WorkSourceObservationInput, "detail"> {
  observationId: string;
  detail: string | null;
  reconciliationAction: "cancel" | "retain_review" | "noop" | null;
  reconciledAt: number | null;
  createdAt: number;
}

export interface CompletionGateResult {
  ready: boolean;
  missing: string[];
  subjectRevision: string | null;
}

export interface WorkEventRecord {
  eventId: number;
  workItemId: string;
  workAttemptId: string | null;
  eventType: string;
  details: Record<string, unknown> | null;
  actorKind: WorkActorKind;
  actorId: string | null;
  actorSource: string | null;
  interventionKind: WorkInterventionKind | null;
  interventionRef: string | null;
  createdAt: number;
}

export interface WorkDagCardLineageRecord {
  cardId: string;
  workItemId: string;
  nodeId: string;
  originDagRevision: number;
  latestDagRevision: number;
  status: "active" | "retained" | "superseded";
  supersededAtRevision: number | null;
  reworkFromCardId: string | null;
  causeFindingRef: string | null;
  createdAt: number;
  updatedAt: number;
}

export type WorkDagCardMessageStatus = "queued" | "running" | "answered" | "failed" | "waiting_for_execution";

export interface WorkDagCardMessageRecord {
  messageId: string;
  workItemId: string;
  dagRevision: number;
  sourceNodeId: string;
  sourceCardId: string;
  sourceNodeExecutionId: string | null;
  targetNodeId: string;
  targetCardId: string;
  targetExpertId: string | null;
  mode: "consultation" | "recall" | "card_message";
  initiatorKind: "agent" | "human";
  senderId: string;
  question: string;
  contextExcerpt: string | null;
  requestVersion: number;
  requestDigest: string;
  status: WorkDagCardMessageStatus;
  childTaskId: string | null;
  childRunId: string | null;
  replyText: string | null;
  replyResultRef: string | null;
  consumableByNodeExecutionId: string | null;
  createdAt: number;
  updatedAt: number;
  repliedAt: number | null;
}

export interface WorkInterventionDetail {
  eventId: number;
  kind: WorkInterventionKind;
  eventType: string;
  actorKind: WorkActorKind;
  actorId: string | null;
  actorSource: string | null;
  reference: string | null;
  createdAt: number;
}

export interface WorkInterventionSummary {
  total: number;
  byActorKind: { human: number; agent: number; system: number; external: number; unknown: number };
  byKind: Record<string, number>;
  truncated: number;
  details: WorkInterventionDetail[];
}

type Row = Record<string, unknown>;

const WORK_STATUSES = new Set<WorkStatus>([
  "queued",
  "running",
  "blocked",
  "waiting_review",
  "rework",
  "completed",
  "failed",
  "cancelled",
]);
const TERMINAL_WORK_STATUSES = new Set<WorkStatus>(["completed", "failed", "cancelled"]);

function requiredText(value: string | undefined, max: number): string | null {
  const normalized = value?.trim() ?? "";
  return normalized.length > 0 && normalized.length <= max ? normalized : null;
}

function optionalText(value: string | undefined, max: number): string | null {
  if (value === undefined) return null;
  const normalized = value.trim();
  if (!normalized) return null;
  if (normalized.length > max) throw new Error("INVALID_WORK_REQUEST");
  return normalized;
}

function legacySourceRequestSlotCandidates(sourceRequestSlot: string): string[] {
  try {
    const slot = JSON.parse(sourceRequestSlot) as unknown;
    if (!Array.isArray(slot) || slot.at(-1) !== false) return [];
    const value = slot.at(-2);
    if (value !== "inherit" && value !== "forbidden") return [];
    const legacy = slot.slice(0, -2);
    legacy.push("forbidden");
    return [JSON.stringify(legacy)];
  } catch {
    return [];
  }
}

function requestDigest(input: WorkSubmission, includeAuthorizationExplicitness = true): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        sourceType: input.sourceType.trim(),
        sourceScope: input.sourceScope?.trim() || null,
        sourceRef: input.sourceRef?.trim() || null,
        sourceUrl: input.sourceUrl?.trim() || null,
        title: input.title.trim(),
        description: input.description.trim(),
        workspaceMutationAuthorization: input.workspaceMutationAuthorization ?? "forbidden",
        priority: input.priority ?? null,
        expertId: input.expertId?.trim() || null,
        deploymentId: input.deploymentId?.trim() || null,
        ...(includeAuthorizationExplicitness
          ? { workspaceMutationAuthorizationExplicit: input.workspaceMutationAuthorization !== undefined }
          : {}),
        repositoryId: input.repositoryId?.trim() || null,
        requirementsDigest: input.requirementsDigest?.trim() || null,
        requirements: normalizeWorkRequirements(input.requirements ?? []),
        ...(input.policy
          ? {
              policy: resolveWorkPolicySnapshot({
                workspaceMutationAuthorization: input.workspaceMutationAuthorization,
                policy: input.policy,
              }),
            }
          : {}),
      }),
    )
    .digest("hex");
}

function parsePersistedWorkDagRuntimePolicy(value: unknown): WorkDagRuntimePolicySnapshot {
  try {
    if (typeof value !== "string" || !value.trim()) throw new Error("EMPTY_POLICY_SNAPSHOT");
    return normalizeWorkDagRuntimePolicySnapshot(JSON.parse(value));
  } catch {
    throw new Error("INVALID_PERSISTED_WORK_DAG_RUNTIME_POLICY");
  }
}

function parsePersistedWorkLifecyclePolicy(value: unknown): WorkLifecyclePolicySnapshot {
  try {
    if (typeof value !== "string" || !value.trim()) throw new Error("EMPTY_LIFECYCLE_POLICY");
    return normalizeWorkLifecyclePolicySnapshot(JSON.parse(value));
  } catch {
    throw new Error("INVALID_PERSISTED_WORK_LIFECYCLE_POLICY");
  }
}

function parsePersistedWorkPolicyObligations(value: unknown): DagObligation[] {
  try {
    if (typeof value !== "string" || !value.trim()) throw new Error("EMPTY_POLICY_OBLIGATIONS");
    return normalizePinnedPolicyObligations(JSON.parse(value) as DagObligation[]);
  } catch {
    throw new Error("INVALID_PERSISTED_WORK_POLICY_OBLIGATIONS");
  }
}

function parsePersistedWorkPolicyContextSeed(value: unknown): WorkDagPolicyContext {
  try {
    if (typeof value !== "string" || !value.trim()) throw new Error("EMPTY_POLICY_CONTEXT");
    const context = JSON.parse(value) as WorkDagPolicyContext;
    if (!verifyWorkDagPolicyContextSnapshot(context)) throw new Error("INVALID_POLICY_CONTEXT_DIGEST");
    return context;
  } catch {
    throw new Error("INVALID_PERSISTED_WORK_POLICY_CONTEXT");
  }
}

function dagPrimaryResourceIdentity(
  work: Pick<WorkItemRecord, "repositoryId">,
  requirementSnapshot?: Pick<RequirementSnapshot, "policyContext"> | null,
): string | null {
  const explicitRepositoryId = work.repositoryId?.trim() || "";
  const routedRepositoryId = requirementSnapshot?.policyContext?.repository?.repositoryId?.trim() || "";
  const explicitResource = explicitRepositoryId ? "repo:" + explicitRepositoryId : null;
  const routedResource = routedRepositoryId ? "repo:" + routedRepositoryId : null;
  if (explicitResource && routedResource && explicitResource !== routedResource) {
    throw new Error("DAG_PRIMARY_RESOURCE_MISMATCH");
  }
  return explicitResource ?? routedResource;
}

export class WorkOrchestrationStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(
      [
        "PRAGMA journal_mode=WAL;",
        "PRAGMA foreign_keys=ON;",
        "CREATE TABLE IF NOT EXISTS work_shared_reviewer_config (",
        "  singleton_id INTEGER PRIMARY KEY CHECK(singleton_id=1),",
        "  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),",
        "  deployment_id TEXT,",
        "  max_rework_attempts INTEGER NOT NULL CHECK(max_rework_attempts BETWEEN 1 AND 10),",
        "  updated_at INTEGER NOT NULL",
        ");",
        "CREATE TABLE IF NOT EXISTS work_items (",
        "  work_item_id TEXT PRIMARY KEY,",
        "  principal_id TEXT NOT NULL,",
        "  scope TEXT NOT NULL,",
        "  idempotency_key TEXT NOT NULL,",
        "  request_digest TEXT NOT NULL,",
        "  source_type TEXT NOT NULL,",
        "  source_scope TEXT,",
        "  source_ref TEXT,",
        "  source_url TEXT,",
        "  source_request_id TEXT,",
        "  source_request_slot TEXT,",
        "  title TEXT NOT NULL,",
        "  description TEXT NOT NULL,",
        "  status TEXT NOT NULL CHECK(status IN ('queued','running','blocked','waiting_review','rework','completed','failed','cancelled')),",
        "  state_revision INTEGER NOT NULL DEFAULT 1,",
        "  orchestration_engine TEXT NOT NULL DEFAULT 'dynamic-dag' CHECK(orchestration_engine IN ('legacy-single-node','dynamic-dag')),",
        "  current_requirement_revision INTEGER NOT NULL DEFAULT 0,",
        "  current_dag_revision INTEGER NOT NULL DEFAULT 0,",
        "  active_work_attempt_id TEXT,",
        "  orchestration_epoch INTEGER NOT NULL DEFAULT 1,",
        "  orchestration_owner_id TEXT,",
        "  orchestration_lease_until INTEGER,",
        "  orchestration_claimed_at INTEGER,",
        "  priority INTEGER,",
        "  next_action_type TEXT,",
        "  next_action_at INTEGER,",
        "  next_action_context TEXT,",
        "  created_at INTEGER NOT NULL,",
        "  updated_at INTEGER NOT NULL,",
        "  completed_at INTEGER,",
        "  current_subject_revision TEXT,",
        "  requested_expert_id TEXT,",
        "  requested_deployment_id TEXT,",
        "  repository_id TEXT,",
        "  workspace_mutation_authorization TEXT NOT NULL DEFAULT 'forbidden' CHECK(workspace_mutation_authorization IN ('allowed','forbidden')),",
        '  workspace_mutation_authorization_snapshot_json TEXT NOT NULL DEFAULT \'{"explicit":false,"requested":null,"effective":"forbidden","deploymentId":null,"deploymentConfigVersion":null}\',',
        "  blocked_reason TEXT,",
        "  dag_runtime_policy_json TEXT,",
        "  lifecycle_policy_json TEXT,",
        "  user_requirements_json TEXT NOT NULL DEFAULT '[]',",
        "  pinned_policy_obligations_json TEXT NOT NULL DEFAULT '[]',",
        "  policy_context_seed_json TEXT NOT NULL DEFAULT '',",
        "  blocked_context TEXT,",
        "  blocked_at INTEGER,",
        "  resume_condition TEXT,",
        "  blocked_by_type TEXT,",
        "  blocked_by_ref TEXT,",
        "  UNIQUE(principal_id,scope,idempotency_key)",
        ");",
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_work_source_identity",
        "  ON work_items(principal_id,scope,source_type,source_scope,source_ref)",
        "  WHERE source_scope IS NOT NULL AND source_ref IS NOT NULL;",
        "CREATE INDEX IF NOT EXISTS idx_work_status_due ON work_items(status,next_action_at);",

        "CREATE TABLE IF NOT EXISTS work_attempts (",
        "  work_attempt_id TEXT PRIMARY KEY,",
        "  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  sequence INTEGER NOT NULL,",
        "  reason TEXT NOT NULL CHECK(reason IN ('initial','human_rework','review_rework','policy_replan')),",
        "  status TEXT NOT NULL CHECK(status IN ('active','succeeded','failed','cancelled')),",
        "  expert_id TEXT NOT NULL,",
        "  deployment_id TEXT NOT NULL,",
        "  deployment_config_version INTEGER NOT NULL,",
        "  workspace_id TEXT,",
        "  task_id TEXT,",
        "  review_task_id TEXT,",
        "  run_count INTEGER NOT NULL DEFAULT 0,",
        "  parent_work_attempt_id TEXT,",
        "  review_context TEXT,",
        "  what_should_change TEXT,",
        "  created_by TEXT,",
        "  started_at INTEGER NOT NULL,",
        "  finished_at INTEGER,",
        "  dispatch_binding_json TEXT,",
        "  UNIQUE(work_item_id,sequence)",
        ");",
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_work_active_attempt",
        "  ON work_attempts(work_item_id) WHERE status='active';",
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_work_attempt_task",
        "  ON work_attempts(task_id) WHERE task_id IS NOT NULL;",
        "CREATE TABLE IF NOT EXISTS work_events (",
        "  event_id INTEGER PRIMARY KEY AUTOINCREMENT,",
        "  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  work_attempt_id TEXT,",
        "  event_type TEXT NOT NULL,",
        "  details TEXT,",
        "  actor_kind TEXT NOT NULL DEFAULT 'unknown' CHECK(actor_kind IN ('human','agent','system','external','unknown')),",
        "  actor_id TEXT,",
        "  actor_source TEXT,",
        "  intervention_kind TEXT,",
        "  intervention_ref TEXT,",
        "  created_at INTEGER NOT NULL",
        ");",

        "CREATE TABLE IF NOT EXISTS work_workspaces (",
        "  workspace_id TEXT PRIMARY KEY,",
        "  workspace_key TEXT NOT NULL UNIQUE,",
        "  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  work_attempt_id TEXT NOT NULL REFERENCES work_attempts(work_attempt_id) ON DELETE CASCADE,",
        "  resource_key TEXT NOT NULL DEFAULT 'workspace',",
        "  repository_id TEXT,",
        "  owner_worker_id TEXT,",
        "  permission_model TEXT NOT NULL DEFAULT 'shared-gid-v1' CHECK(permission_model IN ('shared-gid-v1','single-uid-v2')),",
        "  owner_uid INTEGER,",
        "  owner_gid INTEGER,",
        "  path TEXT,",
        "  repository_url TEXT,",
        "  branch TEXT,",
        "  base_commit TEXT,",
        "  environment_revision INTEGER NOT NULL DEFAULT 0,",
        "  environment_base_image TEXT,",
        "  environment_base_digest TEXT,",
        "  environment_image TEXT,",
        "  environment_image_digest TEXT,",
        "  environment_identity TEXT,",
        "  environment_packages_json TEXT NOT NULL DEFAULT '[]',",
        "  environment_updated_at INTEGER,",
        "  environment_failure_revision INTEGER,",
        "  environment_failure_code TEXT,",
        "  environment_failure_at INTEGER,",
        "  environment_lease_worker_id TEXT,",
        "  environment_lease_run_id TEXT,",
        "  environment_lease_task_fencing INTEGER,",
        "  environment_lease_until INTEGER,",
        "  state TEXT NOT NULL CHECK(state IN ('allocating','ready','in_use','retained','cleaning','removed','failed')),",
        "  cleanup_policy TEXT NOT NULL CHECK(cleanup_policy IN ('on_terminal','retain')),",
        "  created_at INTEGER NOT NULL,",
        "  last_used_at INTEGER NOT NULL,",
        "  UNIQUE(work_attempt_id,resource_key)",
        ");",
        "CREATE TABLE IF NOT EXISTS work_workspace_environment_revisions (",
        "  workspace_id TEXT NOT NULL REFERENCES work_workspaces(workspace_id) ON DELETE CASCADE,",
        "  revision INTEGER NOT NULL, image_ref TEXT NOT NULL, image_digest TEXT NOT NULL, identity TEXT NOT NULL, created_at INTEGER NOT NULL,",
        "  PRIMARY KEY(workspace_id,revision)",
        ");",
        "CREATE TABLE IF NOT EXISTS work_evidence (",
        "  evidence_id TEXT PRIMARY KEY,",
        "  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  work_attempt_id TEXT NOT NULL REFERENCES work_attempts(work_attempt_id) ON DELETE CASCADE,",
        "  task_id TEXT,",
        "  run_id TEXT,",
        "  type TEXT NOT NULL,",
        "  status TEXT NOT NULL CHECK(status IN ('pending','passed','failed','unknown')),",
        "  source TEXT NOT NULL CHECK(source IN ('agent_reported','worker_verified','ci_verified','human_verified','external_verified')),",
        "  summary TEXT,",
        "  artifact_ref TEXT,",
        "  subject_revision TEXT NOT NULL,",
        "  environment_identity TEXT,",
        "  verifier_identity TEXT,",
        "  stale INTEGER NOT NULL DEFAULT 0 CHECK(stale IN (0,1)),",
        "  created_at INTEGER NOT NULL",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_evidence_item ON work_evidence(work_item_id,type,stale);",
        "CREATE TABLE IF NOT EXISTS work_review_decisions (",
        "  review_decision_id TEXT PRIMARY KEY,",
        "  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  subject_revision TEXT NOT NULL,",
        "  decision TEXT NOT NULL CHECK(decision IN ('accepted','rework','rejected')),",
        "  reason TEXT,",
        "  actor_principal_id TEXT NOT NULL,",
        "  node_execution_id TEXT,",
        "  created_at INTEGER NOT NULL",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_review_item ON work_review_decisions(work_item_id,created_at);",
        "CREATE TABLE IF NOT EXISTS work_source_observations (",
        "  observation_id TEXT PRIMARY KEY,",
        "  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  source_type TEXT NOT NULL, source_scope TEXT NOT NULL, source_ref TEXT NOT NULL,",
        "  state TEXT NOT NULL CHECK(state IN ('active','terminal')), detail TEXT, fingerprint TEXT NOT NULL,",
        "  reconciliation_action TEXT CHECK(reconciliation_action IN ('cancel','retain_review','noop')), reconciled_at INTEGER,",
        "  observed_at INTEGER NOT NULL, created_at INTEGER NOT NULL,",
        "  UNIQUE(work_item_id,fingerprint)",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_source_observation_item ON work_source_observations(work_item_id,observed_at);",
        "CREATE TABLE IF NOT EXISTS work_source_controls (",
        "  work_item_id TEXT PRIMARY KEY REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  token_hash TEXT NOT NULL,",
        "  rotated_at INTEGER NOT NULL",
        ");",
        "CREATE TABLE IF NOT EXISTS work_source_control_tokens (",
        "  token_hash TEXT PRIMARY KEY,",
        "  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_source_control_tokens_item ON work_source_control_tokens(work_item_id,created_at DESC);",
        "CREATE TABLE IF NOT EXISTS work_approvals (",
        "  approval_id TEXT PRIMARY KEY,",
        "  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  work_attempt_id TEXT,",
        "  actor TEXT NOT NULL,",
        "  role TEXT NOT NULL,",
        "  approval_scope TEXT NOT NULL,",
        "  subject_type TEXT NOT NULL,",
        "  subject_revision TEXT NOT NULL,",
        "  decision TEXT NOT NULL CHECK(decision IN ('approved','rejected')),",
        "  stale INTEGER NOT NULL DEFAULT 0 CHECK(stale IN (0,1)),",
        "  created_at INTEGER NOT NULL",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_approval_item ON work_approvals(work_item_id,stale);",
        "CREATE INDEX IF NOT EXISTS idx_work_event_item ON work_events(work_item_id,event_id);",
        "CREATE TABLE IF NOT EXISTS work_requirement_snapshots (",
        "  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  revision INTEGER NOT NULL,",
        "  resolver_identity TEXT NOT NULL DEFAULT 'legacy-snapshot',",
        "  resolver_version TEXT NOT NULL,",
        "  original_request TEXT NOT NULL DEFAULT '',",
        "  original_request_digest TEXT NOT NULL DEFAULT '',",
        "  requirements_json TEXT NOT NULL,",
        "  unresolved_json TEXT NOT NULL DEFAULT '[]',",
        "  policy_obligations_json TEXT NOT NULL DEFAULT '[]',",
        "  policy_context_ref TEXT NOT NULL DEFAULT '',",
        "  policy_context_digest TEXT NOT NULL DEFAULT '',",
        "  policy_context_json TEXT NOT NULL DEFAULT '',",
        "  policy_ref TEXT NOT NULL,",
        "  policy_digest TEXT NOT NULL,",
        "  effective_digest TEXT NOT NULL,",
        "  created_at INTEGER NOT NULL,",
        "  PRIMARY KEY(work_item_id,revision)",
        ");",
        "CREATE TABLE IF NOT EXISTS work_design_drafts (",
        "  draft_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  principal_id TEXT NOT NULL, scope TEXT NOT NULL, title TEXT NOT NULL, current_version INTEGER NOT NULL,",
        "  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_design_drafts_item ON work_design_drafts(work_item_id,updated_at DESC,draft_id);",
        "CREATE TABLE IF NOT EXISTS work_design_draft_revisions (",
        "  draft_id TEXT NOT NULL REFERENCES work_design_drafts(draft_id) ON DELETE CASCADE, version INTEGER NOT NULL,",
        "  content TEXT NOT NULL, content_digest TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(draft_id,version)",
        ");",
        "CREATE TABLE IF NOT EXISTS work_requirement_assistant_proposals (",
        "  proposal_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  draft_id TEXT NOT NULL, draft_version INTEGER NOT NULL, expected_work_revision INTEGER NOT NULL,",
        "  expected_requirement_revision INTEGER NOT NULL, requirements_json TEXT NOT NULL, unresolved_json TEXT NOT NULL,",
        "  questions_json TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('proposed','applied','stale')), created_at INTEGER NOT NULL,",
        "  FOREIGN KEY(draft_id,draft_version) REFERENCES work_design_draft_revisions(draft_id,version) ON DELETE CASCADE",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_requirement_assistant_proposal_item ON work_requirement_assistant_proposals(work_item_id,created_at DESC);",
        "CREATE TABLE IF NOT EXISTS work_dag_revisions (",
        "  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  revision INTEGER NOT NULL, parent_revision INTEGER, attempt_id TEXT,",
        "  planner_identity TEXT NOT NULL, planner_version TEXT NOT NULL, validator_version TEXT NOT NULL DEFAULT 'work-dag-policy@1', policy_revision TEXT NOT NULL,",
        "  requirement_revision INTEGER NOT NULL, reason_code TEXT NOT NULL, planner_input_digest TEXT NOT NULL,",
        "  graph_json TEXT NOT NULL, semantic_digest TEXT NOT NULL, output_contract_snapshot_json TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,",
        "  PRIMARY KEY(work_item_id,revision)",
        ");",
        "CREATE TABLE IF NOT EXISTS work_dag_proposals (",
        "  proposal_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  parent_revision INTEGER NOT NULL, expected_work_revision INTEGER NOT NULL, expected_requirement_revision INTEGER NOT NULL,",
        "  attempt_id TEXT, planner_identity TEXT NOT NULL, planner_version TEXT NOT NULL, validator_version TEXT NOT NULL DEFAULT 'work-dag-policy@1', planner_input_digest TEXT NOT NULL,",
        "  reason_code TEXT NOT NULL, graph_json TEXT NOT NULL,",
        "  status TEXT NOT NULL CHECK(status IN ('proposed','accepted','rejected','stale','noop')),",
        "  decision_codes_json TEXT NOT NULL, accepted_revision INTEGER, created_at INTEGER NOT NULL, decided_at INTEGER",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_dag_proposal_item ON work_dag_proposals(work_item_id,created_at);",
        "CREATE TABLE IF NOT EXISTS work_dag_replan_requests (",
        "  request_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  requested_by TEXT NOT NULL, reason TEXT NOT NULL, deployment_id TEXT, state TEXT NOT NULL CHECK(state IN ('pending','consumed')),",
        "  proposal_id TEXT, created_at INTEGER NOT NULL, consumed_at INTEGER",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_dag_replan_request_item ON work_dag_replan_requests(work_item_id,state,created_at);",
        "CREATE TABLE IF NOT EXISTS work_dag_executions (",
        "  node_execution_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  node_id TEXT NOT NULL, created_dag_revision INTEGER NOT NULL, bound_requirement_revision INTEGER, generation INTEGER NOT NULL,",
        "  state TEXT NOT NULL CHECK(state IN ('pending','claimed','running','succeeded','failed','cancelled','superseded','external_outcome_unknown')),",
        "  fence INTEGER NOT NULL DEFAULT 0, idempotency_key TEXT NOT NULL UNIQUE, subject_revision TEXT, resource_identity TEXT,",
        "  claim_owner TEXT, claim_lease_until INTEGER, started_at INTEGER, finished_at INTEGER, result_json TEXT, result_digest TEXT, external_ref TEXT,",
        "  start_environment_revision INTEGER, start_environment_image_ref TEXT, start_environment_image_digest TEXT, start_environment_identity TEXT, start_environment_worker_id TEXT,",
        "  superseded_by_node_id TEXT, superseded_dag_revision INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,",
        "  UNIQUE(work_item_id,node_id,generation)",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_dag_execution_item ON work_dag_executions(work_item_id,node_id,generation);",
        "CREATE TABLE IF NOT EXISTS work_dag_late_results (",
        "  late_result_id INTEGER PRIMARY KEY AUTOINCREMENT, work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  node_execution_id TEXT NOT NULL, node_id TEXT NOT NULL, owner_id TEXT NOT NULL, fence INTEGER NOT NULL,",
        "  current_state TEXT NOT NULL, current_fence INTEGER NOT NULL, disposition TEXT NOT NULL,",
        "  result_json TEXT NOT NULL, result_digest TEXT NOT NULL, created_at INTEGER NOT NULL",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_dag_late_result_item ON work_dag_late_results(work_item_id,late_result_id);",
        "CREATE TABLE IF NOT EXISTS work_dag_facts (",
        "  fact_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  fact_key TEXT NOT NULL, value_json TEXT NOT NULL, subject_revision TEXT, resource_identity TEXT, source_execution_id TEXT NOT NULL,",
        "  contract_version TEXT NOT NULL DEFAULT '', contract_digest TEXT NOT NULL DEFAULT '', requirement_semantics_digest TEXT NOT NULL DEFAULT '', relevant_policy_digest TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_dag_fact_item ON work_dag_facts(work_item_id,fact_key,created_at);",
        "CREATE TABLE IF NOT EXISTS work_dag_evidence (",
        "  evidence_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  evidence_type TEXT NOT NULL, passed INTEGER NOT NULL CHECK(passed IN (0,1)), subject_revision TEXT, resource_identity TEXT,",
        "  verifier_identity TEXT NOT NULL, artifact_ref TEXT, source_execution_id TEXT NOT NULL, requirement_semantics_digest TEXT NOT NULL DEFAULT '',",
        "  contract_version TEXT NOT NULL DEFAULT '', contract_digest TEXT NOT NULL DEFAULT '', relevant_policy_digest TEXT NOT NULL DEFAULT '',",
        "  environment_revision INTEGER, environment_image_ref TEXT, environment_image_digest TEXT, environment_identity TEXT,",
        "  verification_step_id TEXT, execution_contract_id TEXT, execution_contract_digest TEXT, provider_id TEXT, provider_version TEXT, created_at INTEGER NOT NULL",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_dag_evidence_item ON work_dag_evidence(work_item_id,evidence_type,created_at);",
        "CREATE TABLE IF NOT EXISTS work_dag_artifacts (",
        "  artifact_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  artifact_type TEXT NOT NULL, artifact_ref TEXT NOT NULL, subject_revision TEXT, resource_identity TEXT, source_execution_id TEXT NOT NULL,",
        "  contract_version TEXT NOT NULL DEFAULT '', contract_digest TEXT NOT NULL DEFAULT '', requirement_semantics_digest TEXT NOT NULL DEFAULT '', relevant_policy_digest TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_dag_artifact_item ON work_dag_artifacts(work_item_id,artifact_type,created_at);",
        "CREATE TABLE IF NOT EXISTS work_dag_resource_subjects (",
        "  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE, resource_identity TEXT NOT NULL,",
        "  subject_revision TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(work_item_id,resource_identity)",
        ");",
        "CREATE TABLE IF NOT EXISTS work_dag_decisions (",
        "  decision_id INTEGER PRIMARY KEY AUTOINCREMENT, work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  work_state_revision INTEGER NOT NULL, dag_revision INTEGER NOT NULL, requirement_revision INTEGER NOT NULL,",
        "  subject_revision TEXT, action TEXT NOT NULL, node_id TEXT, reason_code TEXT NOT NULL, requirement_ids_json TEXT NOT NULL,",
        "  policy_ref TEXT NOT NULL, idempotency_ref TEXT, result_ref TEXT, created_at INTEGER NOT NULL",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_dag_decision_item ON work_dag_decisions(work_item_id,decision_id);",
        "CREATE TABLE IF NOT EXISTS work_dag_supersessions (",
        "  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  node_id TEXT NOT NULL, dag_revision INTEGER NOT NULL, superseded_by_node_id TEXT, reason_code TEXT NOT NULL, created_at INTEGER NOT NULL,",
        "  PRIMARY KEY(work_item_id,node_id,dag_revision)",
        ");",
        "CREATE TABLE IF NOT EXISTS work_dag_waits (",
        "  wait_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  node_execution_id TEXT NOT NULL UNIQUE, correlation_key TEXT NOT NULL UNIQUE, capability TEXT NOT NULL,",
        "  state TEXT NOT NULL CHECK(state IN ('waiting','signaled','expired','cancelled')), condition_json TEXT, expires_at INTEGER,",
        "  signal_event_id TEXT, signal_digest TEXT, signal_payload_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_dag_wait_item ON work_dag_waits(work_item_id,state);",
        "CREATE TABLE IF NOT EXISTS work_dag_wait_events (",
        "  event_id TEXT PRIMARY KEY, correlation_key TEXT NOT NULL, payload_digest TEXT NOT NULL, payload_json TEXT NOT NULL,",
        "  disposition TEXT NOT NULL, created_at INTEGER NOT NULL",
        ");",
        "CREATE TABLE IF NOT EXISTS work_dag_card_lineage (",
        "  card_id TEXT PRIMARY KEY,",
        "  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  node_id TEXT NOT NULL,",
        "  origin_dag_revision INTEGER NOT NULL,",
        "  latest_dag_revision INTEGER NOT NULL,",
        "  status TEXT NOT NULL CHECK(status IN ('active','retained','superseded')),",
        "  superseded_at_revision INTEGER,",
        "  rework_from_card_id TEXT,",
        "  cause_finding_ref TEXT,",
        "  created_at INTEGER NOT NULL,",
        "  updated_at INTEGER NOT NULL",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_dag_card_lineage_item ON work_dag_card_lineage(work_item_id,node_id,origin_dag_revision);",
        "CREATE TABLE IF NOT EXISTS work_dag_card_messages (",
        "  message_id TEXT PRIMARY KEY,",
        "  work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
        "  dag_revision INTEGER NOT NULL,",
        "  source_node_id TEXT NOT NULL,",
        "  source_card_id TEXT NOT NULL,",
        "  source_node_execution_id TEXT,",
        "  target_node_id TEXT NOT NULL,",
        "  target_card_id TEXT NOT NULL,",
        "  target_expert_id TEXT,",
        "  mode TEXT NOT NULL CHECK(mode IN ('consultation','recall','card_message')),",
        "  initiator_kind TEXT NOT NULL CHECK(initiator_kind IN ('agent','human')),",
        "  sender_id TEXT NOT NULL,",
        "  question TEXT NOT NULL,",
        "  context_excerpt TEXT,",
        "  request_version INTEGER NOT NULL DEFAULT 1,",
        "  request_digest TEXT NOT NULL,",
        "  status TEXT NOT NULL CHECK(status IN ('queued','running','answered','failed','waiting_for_execution')),",
        "  child_task_id TEXT,",
        "  child_run_id TEXT,",
        "  reply_text TEXT,",
        "  reply_result_ref TEXT,",
        "  consumable_by_node_execution_id TEXT,",
        "  created_at INTEGER NOT NULL,",
        "  updated_at INTEGER NOT NULL,",
        "  replied_at INTEGER,",
        "  UNIQUE(work_item_id,source_card_id,target_card_id,request_digest,request_version)",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_work_dag_card_messages_item ON work_dag_card_messages(work_item_id,created_at);",
      ].join("\n"),
    );
    const workEventColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_events)").all() as Array<{ name: string }>).map((column) => column.name),
    );
    for (const [name, definition] of [
      [
        "actor_kind",
        "TEXT NOT NULL DEFAULT 'unknown' CHECK(actor_kind IN ('human','agent','system','external','unknown'))",
      ],
      ["actor_id", "TEXT"],
      ["actor_source", "TEXT"],
      ["intervention_kind", "TEXT"],
      ["intervention_ref", "TEXT"],
    ] as const) {
      if (!workEventColumns.has(name)) this.db.exec(`ALTER TABLE work_events ADD COLUMN ${name} ${definition}`);
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_work_event_intervention_item ON work_events(work_item_id,intervention_kind,actor_kind)",
    );
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_work_event_intervention_ref ON work_events(intervention_ref) WHERE intervention_ref IS NOT NULL",
    );
    this.db.exec(
      "UPDATE work_events SET intervention_kind=CASE event_type " +
        "WHEN 'review.decided' THEN 'review_decision' " +
        "WHEN 'dag.replan_requested' THEN 'manual_replan' " +
        "WHEN 'work.resumed' THEN 'resume' " +
        "WHEN 'work.cancelled' THEN 'cancel' " +
        "WHEN 'work_attempt.cancelled' THEN 'cancel' " +
        "WHEN 'requirement.updated' THEN 'user_update' END " +
        "WHERE intervention_kind IS NULL AND event_type IN ('review.decided','dag.replan_requested','work.resumed','work.cancelled','work_attempt.cancelled','requirement.updated')",
    );
    this.db.exec(
      "UPDATE work_events SET intervention_kind='rework' " +
        "WHERE event_type='work.rework' AND intervention_kind IS NULL " +
        "AND NOT EXISTS (SELECT 1 FROM work_events review WHERE review.work_item_id=work_events.work_item_id " +
        "AND review.event_type='review.decided' AND review.created_at=work_events.created_at)",
    );
    this.db.exec(
      "UPDATE work_events SET intervention_kind='evidence_submission' " +
        "WHERE event_type='evidence.recorded' AND intervention_kind IS NULL " +
        "AND EXISTS (SELECT 1 FROM work_evidence evidence WHERE evidence.evidence_id=json_extract(work_events.details,'$.evidenceId') " +
        "AND evidence.source IN ('human_verified','external_verified'))",
    );
    const replanRequestColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_dag_replan_requests)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!replanRequestColumns.has("deployment_id")) {
      this.db.exec("ALTER TABLE work_dag_replan_requests ADD COLUMN deployment_id TEXT");
    }
    const dagWaitColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_dag_waits)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!dagWaitColumns.has("condition_json"))
      this.db.exec("ALTER TABLE work_dag_waits ADD COLUMN condition_json TEXT");
    const reviewDecisionColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_review_decisions)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!reviewDecisionColumns.has("node_execution_id")) {
      this.db.exec("ALTER TABLE work_review_decisions ADD COLUMN node_execution_id TEXT");
    }
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_work_review_node_exec ON work_review_decisions(work_item_id,node_execution_id) WHERE node_execution_id IS NOT NULL;",
    );
    this.db.exec("DROP TABLE IF EXISTS work_repository_workflow_defaults;");
    this.db.exec("DROP TABLE IF EXISTS work_workflows;");
    this.db.exec(
      "INSERT OR IGNORE INTO work_source_control_tokens(token_hash,work_item_id,created_at,expires_at) " +
        "SELECT token_hash,work_item_id,rotated_at,rotated_at+2592000000 FROM work_source_controls",
    );
    const workColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_items)").all() as Array<{ name: string }>).map((column) => column.name),
    );
    if (!workColumns.has("workspace_mutation_authorization")) {
      this.db.exec(
        "ALTER TABLE work_items ADD COLUMN workspace_mutation_authorization TEXT NOT NULL DEFAULT 'forbidden' CHECK(workspace_mutation_authorization IN ('allowed','forbidden'))",
      );
    }
    if (!workColumns.has("workspace_mutation_authorization_snapshot_json")) {
      this.db.exec(
        'ALTER TABLE work_items ADD COLUMN workspace_mutation_authorization_snapshot_json TEXT NOT NULL DEFAULT \'{"explicit":false,"requested":null,"effective":"forbidden","deploymentId":null,"deploymentConfigVersion":null}\'',
      );
      this.db.exec(
        "UPDATE work_items SET workspace_mutation_authorization_snapshot_json=json_object('explicit',1,'requested',workspace_mutation_authorization,'effective',workspace_mutation_authorization,'deploymentId',NULL,'deploymentConfigVersion',NULL)",
      );
    }
    if (!workColumns.has("current_requirement_revision")) {
      this.db.exec("ALTER TABLE work_items ADD COLUMN current_requirement_revision INTEGER NOT NULL DEFAULT 0");
    }
    if (!workColumns.has("current_dag_revision")) {
      this.db.exec("ALTER TABLE work_items ADD COLUMN current_dag_revision INTEGER NOT NULL DEFAULT 0");
    }
    if (!workColumns.has("orchestration_engine")) {
      this.db.exec(
        "ALTER TABLE work_items ADD COLUMN orchestration_engine TEXT NOT NULL DEFAULT 'dynamic-dag' CHECK(orchestration_engine IN ('legacy-single-node','dynamic-dag'))",
      );
    }
    if (workColumns.has("workflow_id")) {
      this.db.exec("ALTER TABLE work_items DROP COLUMN workflow_id");
    }
    if (workColumns.has("workflow_version")) {
      this.db.exec("ALTER TABLE work_items DROP COLUMN workflow_version");
    }
    const attemptWorkflowColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_attempts)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (attemptWorkflowColumns.has("workflow_id")) {
      this.db.exec("ALTER TABLE work_attempts DROP COLUMN workflow_id");
    }
    if (attemptWorkflowColumns.has("workflow_version")) {
      this.db.exec("ALTER TABLE work_attempts DROP COLUMN workflow_version");
    }
    const migratedWorkColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_items)").all() as Array<{ name: string }>).map((column) => column.name),
    );
    if (!migratedWorkColumns.has("dag_runtime_policy_json")) {
      this.db.exec("ALTER TABLE work_items ADD COLUMN dag_runtime_policy_json TEXT");
    }
    if (!migratedWorkColumns.has("lifecycle_policy_json")) {
      this.db.exec("ALTER TABLE work_items ADD COLUMN lifecycle_policy_json TEXT");
    }
    const policySeedColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_items)").all() as Array<{ name: string }>).map((column) => column.name),
    );
    const backfillPolicyObligations = !policySeedColumns.has("pinned_policy_obligations_json");
    const backfillPolicyContextSeed = !policySeedColumns.has("policy_context_seed_json");
    if (!policySeedColumns.has("user_requirements_json")) {
      this.db.exec("ALTER TABLE work_items ADD COLUMN user_requirements_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!policySeedColumns.has("pinned_policy_obligations_json")) {
      this.db.exec("ALTER TABLE work_items ADD COLUMN pinned_policy_obligations_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!policySeedColumns.has("policy_context_seed_json")) {
      this.db.exec("ALTER TABLE work_items ADD COLUMN policy_context_seed_json TEXT NOT NULL DEFAULT ''");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const workRows = this.db.prepare("SELECT * FROM work_items ORDER BY work_item_id").all() as Row[];
      const updatePolicy = this.db.prepare(
        "UPDATE work_items SET dag_runtime_policy_json=?,lifecycle_policy_json=?,pinned_policy_obligations_json=?,policy_context_seed_json=? WHERE work_item_id=?",
      );
      for (const row of workRows) {
        const workItemId = String(row.work_item_id);
        const authorization = row.workspace_mutation_authorization === "allowed" ? "allowed" : "forbidden";
        const defaultResolved = resolveWorkPolicySnapshot({ workspaceMutationAuthorization: authorization });
        let snapshot: WorkDagRuntimePolicySnapshot;
        if (typeof row.dag_runtime_policy_json === "string" && row.dag_runtime_policy_json.trim()) {
          try {
            snapshot = normalizeWorkDagRuntimePolicySnapshot(JSON.parse(row.dag_runtime_policy_json));
          } catch {
            throw new Error("INVALID_PERSISTED_WORK_DAG_RUNTIME_POLICY:" + workItemId);
          }
        } else {
          snapshot = defaultResolved.dagRuntimePolicy;
        }
        let lifecyclePolicy: WorkLifecyclePolicySnapshot;
        if (typeof row.lifecycle_policy_json === "string" && row.lifecycle_policy_json.trim()) {
          try {
            lifecyclePolicy = normalizeWorkLifecyclePolicySnapshot(JSON.parse(row.lifecycle_policy_json));
          } catch {
            throw new Error("INVALID_PERSISTED_WORK_LIFECYCLE_POLICY:" + workItemId);
          }
        } else {
          lifecyclePolicy = defaultResolved.lifecyclePolicy;
        }
        let pinnedObligations: DagObligation[];
        if (
          !backfillPolicyObligations &&
          typeof row.pinned_policy_obligations_json === "string" &&
          row.pinned_policy_obligations_json.trim()
        ) {
          try {
            pinnedObligations = normalizePinnedPolicyObligations(JSON.parse(row.pinned_policy_obligations_json));
          } catch {
            throw new Error("INVALID_PERSISTED_WORK_POLICY_OBLIGATIONS:" + workItemId);
          }
        } else {
          pinnedObligations = defaultResolved.pinnedPolicyObligations;
        }
        let policyContextSeed: WorkDagPolicyContext;
        if (
          !backfillPolicyContextSeed &&
          typeof row.policy_context_seed_json === "string" &&
          row.policy_context_seed_json.trim()
        ) {
          try {
            policyContextSeed = parsePersistedWorkPolicyContextSeed(row.policy_context_seed_json);
          } catch {
            throw new Error("INVALID_PERSISTED_WORK_POLICY_CONTEXT:" + workItemId);
          }
        } else {
          policyContextSeed = genericDagPolicyContext({
            workspaceMutationAuthorization: authorization,
            lifecyclePolicy,
            dagRuntimePolicy: snapshot,
          });
        }
        const canonicalRuntimePolicy = JSON.stringify(snapshot);
        const canonicalLifecyclePolicy = JSON.stringify(lifecyclePolicy);
        const canonicalObligations = JSON.stringify(pinnedObligations);
        const canonicalPolicyContextSeed = JSON.stringify(policyContextSeed);
        if (
          row.dag_runtime_policy_json !== canonicalRuntimePolicy ||
          row.lifecycle_policy_json !== canonicalLifecyclePolicy ||
          row.pinned_policy_obligations_json !== canonicalObligations ||
          row.policy_context_seed_json !== canonicalPolicyContextSeed
        ) {
          updatePolicy.run(
            canonicalRuntimePolicy,
            canonicalLifecyclePolicy,
            canonicalObligations,
            canonicalPolicyContextSeed,
            workItemId,
          );
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const workspaceEnvironmentColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_workspaces)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    for (const [name, type] of [
      ["environment_revision", "INTEGER NOT NULL DEFAULT 0"],
      ["environment_base_image", "TEXT"],
      ["environment_base_digest", "TEXT"],
      ["environment_image", "TEXT"],
      ["environment_image_digest", "TEXT"],
      ["environment_identity", "TEXT"],
      ["environment_packages_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["environment_updated_at", "INTEGER"],
      ["environment_failure_revision", "INTEGER"],
      ["environment_failure_code", "TEXT"],
      ["environment_failure_at", "INTEGER"],
      ["environment_lease_worker_id", "TEXT"],
      ["environment_lease_run_id", "TEXT"],
      ["environment_lease_task_fencing", "INTEGER"],
      ["environment_lease_until", "INTEGER"],
      ["execution_environment_json", "TEXT"],
      ["base_commit_frozen_json", "TEXT"],
    ] as const) {
      if (!workspaceEnvironmentColumns.has(name)) {
        this.db.exec("ALTER TABLE work_workspaces ADD COLUMN " + name + " " + type);
      }
    }
    this.db.exec(
      "INSERT OR IGNORE INTO work_workspace_environment_revisions(workspace_id,revision,image_ref,image_digest,identity,created_at) " +
        "SELECT workspace_id,0,environment_base_image,environment_base_digest,'workspace:'||workspace_key||'|rev:0|image:'||environment_base_digest,COALESCE(environment_updated_at,created_at) " +
        "FROM work_workspaces WHERE environment_base_image IS NOT NULL AND environment_base_digest IS NOT NULL",
    );
    this.db.exec(
      "INSERT OR IGNORE INTO work_workspace_environment_revisions(workspace_id,revision,image_ref,image_digest,identity,created_at) " +
        "SELECT workspace_id,environment_revision,environment_image,environment_image_digest,environment_identity,COALESCE(environment_updated_at,created_at) " +
        "FROM work_workspaces WHERE environment_revision>0 AND environment_image IS NOT NULL AND environment_image_digest IS NOT NULL AND environment_identity IS NOT NULL",
    );
    const requirementSnapshotColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_requirement_snapshots)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!requirementSnapshotColumns.has("resolver_identity")) {
      this.db.exec(
        "ALTER TABLE work_requirement_snapshots ADD COLUMN resolver_identity TEXT NOT NULL DEFAULT 'legacy-snapshot'",
      );
    }
    if (!requirementSnapshotColumns.has("original_request")) {
      this.db.exec("ALTER TABLE work_requirement_snapshots ADD COLUMN original_request TEXT NOT NULL DEFAULT ''");
    }
    if (!requirementSnapshotColumns.has("original_request_digest")) {
      this.db.exec(
        "ALTER TABLE work_requirement_snapshots ADD COLUMN original_request_digest TEXT NOT NULL DEFAULT ''",
      );
    }
    if (!requirementSnapshotColumns.has("unresolved_json")) {
      this.db.exec("ALTER TABLE work_requirement_snapshots ADD COLUMN unresolved_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!requirementSnapshotColumns.has("policy_obligations_json")) {
      this.db.exec(
        "ALTER TABLE work_requirement_snapshots ADD COLUMN policy_obligations_json TEXT NOT NULL DEFAULT '[]'",
      );
    }
    if (!requirementSnapshotColumns.has("policy_context_ref")) {
      this.db.exec("ALTER TABLE work_requirement_snapshots ADD COLUMN policy_context_ref TEXT NOT NULL DEFAULT ''");
    }
    if (!requirementSnapshotColumns.has("policy_context_digest")) {
      this.db.exec("ALTER TABLE work_requirement_snapshots ADD COLUMN policy_context_digest TEXT NOT NULL DEFAULT ''");
    }
    if (!requirementSnapshotColumns.has("policy_context_json")) {
      this.db.exec("ALTER TABLE work_requirement_snapshots ADD COLUMN policy_context_json TEXT NOT NULL DEFAULT ''");
    }
    const legacyRequirementRows = this.db
      .prepare(
        "SELECT s.work_item_id,s.revision,s.original_request,s.original_request_digest,w.description FROM work_requirement_snapshots s JOIN work_items w ON w.work_item_id=s.work_item_id",
      )
      .all() as Array<{
      work_item_id: string;
      revision: number;
      original_request: string;
      original_request_digest: string;
      description: string;
    }>;
    for (const row of legacyRequirementRows) {
      if (row.original_request && row.original_request_digest) continue;
      const originalRequest = row.original_request || row.description || "";
      this.db
        .prepare(
          "UPDATE work_requirement_snapshots SET original_request=?,original_request_digest=? WHERE work_item_id=? AND revision=?",
        )
        .run(originalRequest, stableDigest(originalRequest), row.work_item_id, row.revision);
    }

    const dagExecutionColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_dag_executions)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!dagExecutionColumns.has("external_ref")) {
      this.db.exec("ALTER TABLE work_dag_executions ADD COLUMN external_ref TEXT");
    }
    if (!dagExecutionColumns.has("bound_requirement_revision")) {
      this.db.exec("ALTER TABLE work_dag_executions ADD COLUMN bound_requirement_revision INTEGER");
    }
    for (const [name, type] of [
      ["start_environment_revision", "INTEGER"],
      ["start_environment_image_ref", "TEXT"],
      ["start_environment_image_digest", "TEXT"],
      ["start_environment_identity", "TEXT"],
      ["start_environment_worker_id", "TEXT"],
    ] as const) {
      if (!dagExecutionColumns.has(name)) {
        this.db.exec("ALTER TABLE work_dag_executions ADD COLUMN " + name + " " + type);
      }
    }
    const dagEvidenceColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_dag_evidence)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    for (const [name, type] of [
      ["environment_revision", "INTEGER"],
      ["environment_image_ref", "TEXT"],
      ["environment_image_digest", "TEXT"],
      ["environment_identity", "TEXT"],
      ["verification_step_id", "TEXT"],
      ["execution_contract_id", "TEXT"],
      ["execution_contract_digest", "TEXT"],
      ["provider_id", "TEXT"],
      ["provider_version", "TEXT"],
    ] as const) {
      if (!dagEvidenceColumns.has(name)) {
        this.db.exec("ALTER TABLE work_dag_evidence ADD COLUMN " + name + " " + type);
      }
    }
    const dagRevisionColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_dag_revisions)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!dagRevisionColumns.has("validator_version")) {
      this.db.exec(
        "ALTER TABLE work_dag_revisions ADD COLUMN validator_version TEXT NOT NULL DEFAULT 'work-dag-policy@1'",
      );
    }
    if (!dagRevisionColumns.has("output_contract_snapshot_json")) {
      this.db.exec("ALTER TABLE work_dag_revisions ADD COLUMN output_contract_snapshot_json TEXT NOT NULL DEFAULT ''");
    }
    const dagProposalColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_dag_proposals)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!dagProposalColumns.has("validator_version")) {
      this.db.exec(
        "ALTER TABLE work_dag_proposals ADD COLUMN validator_version TEXT NOT NULL DEFAULT 'work-dag-policy@1'",
      );
    }
    if (!dagRevisionColumns.has("guidance_json"))
      this.db.exec("ALTER TABLE work_dag_revisions ADD COLUMN guidance_json TEXT");
    if (!dagProposalColumns.has("guidance_json"))
      this.db.exec("ALTER TABLE work_dag_proposals ADD COLUMN guidance_json TEXT");
    const dagFactColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_dag_facts)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!dagFactColumns.has("resource_identity")) {
      this.db.exec("ALTER TABLE work_dag_facts ADD COLUMN resource_identity TEXT");
    }
    for (const [column, definition] of [
      ["contract_version", "TEXT NOT NULL DEFAULT ''"],
      ["contract_digest", "TEXT NOT NULL DEFAULT ''"],
      ["requirement_semantics_digest", "TEXT NOT NULL DEFAULT ''"],
      ["relevant_policy_digest", "TEXT NOT NULL DEFAULT ''"],
    ] as const) {
      if (!dagFactColumns.has(column))
        this.db.exec("ALTER TABLE work_dag_facts ADD COLUMN " + column + " " + definition);
    }
    if (!dagEvidenceColumns.has("requirement_semantics_digest")) {
      this.db.exec("ALTER TABLE work_dag_evidence ADD COLUMN requirement_semantics_digest TEXT NOT NULL DEFAULT ''");
    }
    if (!dagEvidenceColumns.has("resource_identity")) {
      this.db.exec("ALTER TABLE work_dag_evidence ADD COLUMN resource_identity TEXT");
    }
    for (const [column, definition] of [
      ["contract_version", "TEXT NOT NULL DEFAULT ''"],
      ["contract_digest", "TEXT NOT NULL DEFAULT ''"],
      ["relevant_policy_digest", "TEXT NOT NULL DEFAULT ''"],
    ] as const) {
      if (!dagEvidenceColumns.has(column))
        this.db.exec("ALTER TABLE work_dag_evidence ADD COLUMN " + column + " " + definition);
    }
    const dagArtifactColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_dag_artifacts)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!dagArtifactColumns.has("resource_identity")) {
      this.db.exec("ALTER TABLE work_dag_artifacts ADD COLUMN resource_identity TEXT");
    }
    for (const [column, definition] of [
      ["contract_version", "TEXT NOT NULL DEFAULT ''"],
      ["contract_digest", "TEXT NOT NULL DEFAULT ''"],
      ["requirement_semantics_digest", "TEXT NOT NULL DEFAULT ''"],
      ["relevant_policy_digest", "TEXT NOT NULL DEFAULT ''"],
    ] as const) {
      if (!dagArtifactColumns.has(column))
        this.db.exec("ALTER TABLE work_dag_artifacts ADD COLUMN " + column + " " + definition);
    }
    if (!workColumns.has("next_action_context")) {
      this.db.exec("ALTER TABLE work_items ADD COLUMN next_action_context TEXT");
    }
    if (!workColumns.has("orchestration_owner_id")) {
      this.db.exec("ALTER TABLE work_items ADD COLUMN orchestration_owner_id TEXT");
    }
    if (!workColumns.has("orchestration_lease_until")) {
      this.db.exec("ALTER TABLE work_items ADD COLUMN orchestration_lease_until INTEGER");
    }
    if (!workColumns.has("orchestration_claimed_at")) {
      this.db.exec("ALTER TABLE work_items ADD COLUMN orchestration_claimed_at INTEGER");
    }
    if (!workColumns.has("blocked_at")) this.db.exec("ALTER TABLE work_items ADD COLUMN blocked_at INTEGER");
    if (!workColumns.has("resume_condition")) this.db.exec("ALTER TABLE work_items ADD COLUMN resume_condition TEXT");
    if (!workColumns.has("blocked_by_type")) this.db.exec("ALTER TABLE work_items ADD COLUMN blocked_by_type TEXT");
    if (!workColumns.has("blocked_by_ref")) this.db.exec("ALTER TABLE work_items ADD COLUMN blocked_by_ref TEXT");
    if (!workColumns.has("source_request_id")) this.db.exec("ALTER TABLE work_items ADD COLUMN source_request_id TEXT");
    if (!workColumns.has("source_request_slot"))
      this.db.exec("ALTER TABLE work_items ADD COLUMN source_request_slot TEXT");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_work_source_request ON work_items(principal_id,scope,source_type,source_scope,source_request_id,source_request_slot,status)",
    );
    const attemptColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_attempts)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!attemptColumns.has("review_context")) this.db.exec("ALTER TABLE work_attempts ADD COLUMN review_context TEXT");
    if (!attemptColumns.has("what_should_change"))
      this.db.exec("ALTER TABLE work_attempts ADD COLUMN what_should_change TEXT");
    if (!attemptColumns.has("created_by")) this.db.exec("ALTER TABLE work_attempts ADD COLUMN created_by TEXT");
    if (!attemptColumns.has("review_task_id")) this.db.exec("ALTER TABLE work_attempts ADD COLUMN review_task_id TEXT");
    const approvalColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_approvals)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!approvalColumns.has("work_attempt_id"))
      this.db.exec("ALTER TABLE work_approvals ADD COLUMN work_attempt_id TEXT");
    this.db.exec(
      "INSERT OR IGNORE INTO work_events(work_item_id,work_attempt_id,event_type,details,actor_kind,actor_id,actor_source,intervention_kind,intervention_ref,created_at) " +
        "SELECT approval.work_item_id,approval.work_attempt_id,'approval.decided', " +
        "json_object('approvalId',approval.approval_id,'decision',approval.decision,'approvalScope',approval.approval_scope), " +
        "'unknown',approval.actor,'legacy_backfill','approval_decision',approval.approval_id,approval.created_at " +
        "FROM work_approvals approval",
    );
    this.migrateWorkspaceSchema();
    this.ensureWorkspaceCleanupSchema();
  }

  private migrateWorkspaceSchema(): void {
    const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='work_workspaces'").get() as
      { sql?: string } | undefined;
    const sql = row?.sql ?? "";
    const current =
      sql.includes("'allocating'") &&
      sql.includes("'cleaning'") &&
      sql.includes("'retain'") &&
      sql.includes("resource_key") &&
      sql.includes("UNIQUE(work_attempt_id,resource_key)");
    if (current) {
      const columns = new Set(
        (this.db.prepare("PRAGMA table_info(work_workspaces)").all() as Array<{ name: string }>).map(
          (column) => column.name,
        ),
      );
      if (!columns.has("permission_model"))
        this.db.exec(
          "ALTER TABLE work_workspaces ADD COLUMN permission_model TEXT NOT NULL DEFAULT 'shared-gid-v1' CHECK(permission_model IN ('shared-gid-v1','single-uid-v2'))",
        );
      if (!columns.has("owner_uid")) this.db.exec("ALTER TABLE work_workspaces ADD COLUMN owner_uid INTEGER");
      if (!columns.has("owner_gid")) this.db.exec("ALTER TABLE work_workspaces ADD COLUMN owner_gid INTEGER");
      if (!columns.has("environment_revision"))
        this.db.exec("ALTER TABLE work_workspaces ADD COLUMN environment_revision INTEGER NOT NULL DEFAULT 0");
      if (!columns.has("environment_base_image"))
        this.db.exec("ALTER TABLE work_workspaces ADD COLUMN environment_base_image TEXT");
      if (!columns.has("environment_base_digest"))
        this.db.exec("ALTER TABLE work_workspaces ADD COLUMN environment_base_digest TEXT");
      if (!columns.has("environment_image"))
        this.db.exec("ALTER TABLE work_workspaces ADD COLUMN environment_image TEXT");
      if (!columns.has("environment_image_digest"))
        this.db.exec("ALTER TABLE work_workspaces ADD COLUMN environment_image_digest TEXT");
      if (!columns.has("environment_identity"))
        this.db.exec("ALTER TABLE work_workspaces ADD COLUMN environment_identity TEXT");
      if (!columns.has("environment_packages_json"))
        this.db.exec("ALTER TABLE work_workspaces ADD COLUMN environment_packages_json TEXT NOT NULL DEFAULT '[]'");
      if (!columns.has("environment_updated_at"))
        this.db.exec("ALTER TABLE work_workspaces ADD COLUMN environment_updated_at INTEGER");
      if (!columns.has("environment_lease_worker_id"))
        this.db.exec("ALTER TABLE work_workspaces ADD COLUMN environment_lease_worker_id TEXT");
      if (!columns.has("environment_lease_run_id"))
        this.db.exec("ALTER TABLE work_workspaces ADD COLUMN environment_lease_run_id TEXT");
      if (!columns.has("environment_lease_task_fencing"))
        this.db.exec("ALTER TABLE work_workspaces ADD COLUMN environment_lease_task_fencing INTEGER");
      if (!columns.has("environment_lease_until"))
        this.db.exec("ALTER TABLE work_workspaces ADD COLUMN environment_lease_until INTEGER");
      if (!columns.has("ownership"))
        this.db.exec(
          "ALTER TABLE work_workspaces ADD COLUMN ownership TEXT NOT NULL DEFAULT 'platform-managed' CHECK(ownership IN ('platform-managed','external'))",
        );
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_work_workspace_attempt_resource ON work_workspaces(work_attempt_id,resource_key)",
      );
      return;
    }
    this.db.exec("PRAGMA foreign_keys=OFF");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const columns = new Set(
        (this.db.prepare("PRAGMA table_info(work_workspaces)").all() as Array<{ name: string }>).map(
          (column) => column.name,
        ),
      );
      const resourceExpr = columns.has("resource_key") ? "resource_key" : "'workspace'";
      const repositoryExpr = columns.has("repository_id")
        ? "repository_id"
        : "(SELECT repository_id FROM work_items WHERE work_items.work_item_id=work_workspaces.work_item_id)";
      const permissionModelExpr = columns.has("permission_model") ? "permission_model" : "'shared-gid-v1'";
      const ownerUidExpr = columns.has("owner_uid") ? "owner_uid" : "NULL";
      const ownerGidExpr = columns.has("owner_gid") ? "owner_gid" : "NULL";
      const ownershipExpr = columns.has("ownership") ? "ownership" : "'platform-managed'";
      this.db.exec(
        [
          "CREATE TABLE work_workspaces_v3 (",
          " workspace_id TEXT PRIMARY KEY,",
          " workspace_key TEXT NOT NULL UNIQUE,",
          " work_item_id TEXT NOT NULL REFERENCES work_items(work_item_id) ON DELETE CASCADE,",
          " work_attempt_id TEXT NOT NULL REFERENCES work_attempts(work_attempt_id) ON DELETE CASCADE,",
          " resource_key TEXT NOT NULL DEFAULT 'workspace', repository_id TEXT,",
          " owner_worker_id TEXT, permission_model TEXT NOT NULL DEFAULT 'shared-gid-v1' CHECK(permission_model IN ('shared-gid-v1','single-uid-v2')), owner_uid INTEGER, owner_gid INTEGER,",
          " path TEXT, repository_url TEXT, branch TEXT, base_commit TEXT,",
          " environment_revision INTEGER NOT NULL DEFAULT 0, environment_base_image TEXT, environment_base_digest TEXT,",
          " environment_image TEXT, environment_image_digest TEXT, environment_identity TEXT,",
          " environment_packages_json TEXT NOT NULL DEFAULT '[]', environment_updated_at INTEGER,",
          " environment_lease_worker_id TEXT, environment_lease_run_id TEXT, environment_lease_task_fencing INTEGER, environment_lease_until INTEGER,",
          " environment_failure_revision INTEGER, environment_failure_code TEXT, environment_failure_at INTEGER, execution_environment_json TEXT, base_commit_frozen_json TEXT,",
          " state TEXT NOT NULL CHECK(state IN ('allocating','ready','in_use','retained','cleaning','removed','failed')),",
          " cleanup_policy TEXT NOT NULL CHECK(cleanup_policy IN ('on_terminal','retain')),",
          " ownership TEXT NOT NULL DEFAULT 'platform-managed' CHECK(ownership IN ('platform-managed','external')),",
          " created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL,",
          " UNIQUE(work_attempt_id,resource_key)",
          ");",
          "INSERT INTO work_workspaces_v3(workspace_id,workspace_key,work_item_id,work_attempt_id,resource_key,repository_id,owner_worker_id,permission_model,owner_uid,owner_gid,path,repository_url,branch,base_commit,environment_revision,environment_base_image,environment_base_digest,environment_image,environment_image_digest,environment_identity,environment_packages_json,environment_updated_at,environment_lease_worker_id,environment_lease_run_id,environment_lease_task_fencing,environment_lease_until,environment_failure_revision,environment_failure_code,environment_failure_at,execution_environment_json,base_commit_frozen_json,state,cleanup_policy,ownership,created_at,last_used_at) " +
            "SELECT workspace_id,workspace_key,work_item_id,work_attempt_id," +
            resourceExpr +
            "," +
            repositoryExpr +
            ",owner_worker_id," +
            permissionModelExpr +
            "," +
            ownerUidExpr +
            "," +
            ownerGidExpr +
            ",path,repository_url,branch,base_commit,environment_revision,environment_base_image,environment_base_digest,environment_image,environment_image_digest,environment_identity,environment_packages_json,environment_updated_at,environment_lease_worker_id,environment_lease_run_id,environment_lease_task_fencing,environment_lease_until,environment_failure_revision,environment_failure_code,environment_failure_at,execution_environment_json,base_commit_frozen_json,state,cleanup_policy," +
            ownershipExpr +
            ",created_at,last_used_at FROM work_workspaces;",
          "DROP TABLE work_workspaces;",
          "ALTER TABLE work_workspaces_v3 RENAME TO work_workspaces;",
          "CREATE INDEX IF NOT EXISTS idx_work_workspace_attempt_resource ON work_workspaces(work_attempt_id,resource_key);",
        ].join("\n"),
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.db.exec("PRAGMA foreign_keys=ON");
    }
  }
  private ensureWorkspaceCleanupSchema(): void {
    this.db.exec(
      [
        "CREATE TABLE IF NOT EXISTS work_workspace_cleanup_requests (",
        " workspace_id TEXT PRIMARY KEY REFERENCES work_workspaces(workspace_id) ON DELETE CASCADE,",
        " workspace_key TEXT NOT NULL,",
        " owner_worker_id TEXT NOT NULL,",
        " status TEXT NOT NULL CHECK(status IN ('pending','running','succeeded','failed')),",
        " lease_until INTEGER,",
        " fencing INTEGER NOT NULL DEFAULT 0,",
        " error_code TEXT,",
        " remove_workspace INTEGER NOT NULL DEFAULT 1,",
        " created_at INTEGER NOT NULL,",
        " updated_at INTEGER NOT NULL",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_workspace_cleanup_claim ON work_workspace_cleanup_requests(owner_worker_id,status,lease_until);",
      ].join("\n"),
    );
    const cleanupColumns = new Set(
      (this.db.prepare("PRAGMA table_info(work_workspace_cleanup_requests)").all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    );
    if (!cleanupColumns.has("remove_workspace")) {
      this.db.exec(
        "ALTER TABLE work_workspace_cleanup_requests ADD COLUMN remove_workspace INTEGER NOT NULL DEFAULT 1",
      );
    }
    this.db.exec(
      [
        "CREATE TABLE IF NOT EXISTS work_run_cleanup_requests (",
        " workspace_id TEXT NOT NULL REFERENCES work_workspaces(workspace_id) ON DELETE CASCADE,",
        " run_id TEXT NOT NULL,",
        " workspace_key TEXT NOT NULL,",
        " owner_worker_id TEXT NOT NULL,",
        " operation_kind TEXT NOT NULL DEFAULT 'task',",
        " operation_id TEXT,",
        " managed_temp_dir TEXT,",
        " execution_environment_json TEXT,",
        " status TEXT NOT NULL CHECK(status IN ('active','pending','running','succeeded','failed')),",
        " lease_until INTEGER,",
        " fencing INTEGER NOT NULL DEFAULT 0,",
        " error_code TEXT,",
        " created_at INTEGER NOT NULL,",
        " updated_at INTEGER NOT NULL,",
        " PRIMARY KEY(workspace_id, run_id)",
        ");",
        "CREATE INDEX IF NOT EXISTS idx_run_cleanup_claim ON work_run_cleanup_requests(owner_worker_id,status,lease_until);",
      ].join("\n"),
    );
    new ExecutionTargetLeaseStore(this.db);
  }

  getExecutionTargetLeaseStore(): ExecutionTargetLeaseStore {
    return new ExecutionTargetLeaseStore(this.db);
  }

  getWorkspaceExecutionBinding(workspaceKey: string): WorkspaceExecutionBinding | null {
    const row = this.db
      .prepare(
        "SELECT workspace_key, owner_worker_id, execution_environment_json FROM work_workspaces WHERE workspace_key = ?",
      )
      .get(workspaceKey) as
      { workspace_key: string; owner_worker_id: string | null; execution_environment_json: string | null } | undefined;
    if (!row || !row.execution_environment_json) return null;
    try {
      const parsed = JSON.parse(row.execution_environment_json) as WorkspaceExecutionBinding;
      if (parsed.workspaceKey !== row.workspace_key) return null;
      return parsed;
    } catch {
      throw new Error("WORKSPACE_EXECUTION_BINDING_INVALID");
    }
  }

  setWorkspaceExecutionBinding(binding: WorkspaceExecutionBinding): void {
    const existing = this.db
      .prepare("SELECT execution_environment_json FROM work_workspaces WHERE workspace_key = ?")
      .get(binding.workspaceKey) as { execution_environment_json: string | null } | undefined;
    if (!existing) throw new Error("WORKSPACE_NOT_FOUND");
    if (existing.execution_environment_json) {
      const current = JSON.parse(existing.execution_environment_json) as WorkspaceExecutionBinding;
      if (JSON.stringify(current) !== JSON.stringify(binding)) {
        throw new Error("WORKSPACE_EXECUTION_BINDING_CONFLICT");
      }
      return;
    }
    this.db
      .prepare(
        "UPDATE work_workspaces SET execution_environment_json = ?, owner_worker_id = COALESCE(owner_worker_id, ?) WHERE workspace_key = ?",
      )
      .run(JSON.stringify(binding), binding.ownerWorkerId, binding.workspaceKey);
  }

  freezeWorkspaceBase(input: {
    workspaceKey: string;
    ownerWorkerId: string;
    runId: string;
    repositoryIdentity: string;
    baseCommit: string;
    branch: string;
    detached: boolean;
    initialSummaryJson: string;
    repositoriesJson?: string;
    now?: number;
  }): {
    alreadyFrozen: boolean;
    baseCommit: string;
    branch: string;
    detached: boolean;
    initialSummaryJson: string;
    repositoriesJson?: string;
  } {
    // This legacy store method cannot atomically validate task and target leases.
    // Reject repository sets here as well as at the RPC boundary until a fenced
    // multi-repository freeze is implemented.
    if (input.repositoriesJson !== undefined) throw new Error("MULTI_REPO_EXECUTION_NOT_SUPPORTED");
    const now = input.now ?? Date.now();
    if (!/^[a-f0-9]{40,64}$/i.test(input.baseCommit)) {
      throw new Error("INVALID_BASE_COMMIT");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const taskTable = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='expert_tasks'").get();
      if (
        taskTable &&
        this.db
          .prepare(
            "SELECT 1 FROM expert_tasks WHERE workspace_key=? AND schema_version=3 AND status IN ('queued','running') LIMIT 1",
          )
          .get(input.workspaceKey)
      )
        throw new Error("MULTI_REPO_EXECUTION_NOT_SUPPORTED");
      const result = this.freezeWorkspaceBaseInTransaction(input, now);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private freezeWorkspaceBaseInTransaction(
    input: {
      workspaceKey: string;
      ownerWorkerId: string;
      runId: string;
      repositoryIdentity: string;
      baseCommit: string;
      branch: string;
      detached: boolean;
      initialSummaryJson: string;
      repositoriesJson?: string;
    },
    now: number,
  ): {
    alreadyFrozen: boolean;
    baseCommit: string;
    branch: string;
    detached: boolean;
    initialSummaryJson: string;
    repositoriesJson?: string;
  } {
    const row = this.db
      .prepare(
        "SELECT owner_worker_id, base_commit, base_commit_frozen_json FROM work_workspaces WHERE workspace_key = ?",
      )
      .get(input.workspaceKey) as
      | { owner_worker_id: string | null; base_commit: string | null; base_commit_frozen_json: string | null }
      | undefined;
    if (!row) throw new Error("WORKSPACE_NOT_FOUND");
    if (row.owner_worker_id && row.owner_worker_id !== input.ownerWorkerId) {
      throw new Error("WORKSPACE_OWNER_MISMATCH");
    }
    if (row.base_commit_frozen_json) {
      const frozen = JSON.parse(row.base_commit_frozen_json) as {
        baseCommit: string;
        branch: string;
        detached: boolean;
        repositoryIdentity: string;
        initialSummaryJson: string;
        repositoriesJson?: string;
        runId: string;
      };
      if (
        frozen.baseCommit.toLowerCase() !== input.baseCommit.toLowerCase() ||
        frozen.repositoryIdentity !== input.repositoryIdentity ||
        Boolean(frozen.repositoriesJson) !== Boolean(input.repositoriesJson)
      ) {
        throw new Error("WORKSPACE_BASE_CONFLICT");
      }
      return {
        alreadyFrozen: true,
        baseCommit: frozen.baseCommit,
        branch: frozen.branch,
        detached: frozen.detached,
        initialSummaryJson: frozen.initialSummaryJson,
        ...(frozen.repositoriesJson ? { repositoriesJson: frozen.repositoriesJson } : {}),
      };
    }
    const record = {
      repositoryIdentity: input.repositoryIdentity,
      baseCommit: input.baseCommit,
      branch: input.branch,
      detached: input.detached,
      initialSummaryJson: input.initialSummaryJson,
      ...(input.repositoriesJson ? { repositoriesJson: input.repositoriesJson } : {}),
      runId: input.runId,
      frozenAt: now,
    };
    const result = this.db
      .prepare(
        `UPDATE work_workspaces
         SET base_commit = COALESCE(base_commit, ?),
             branch = COALESCE(branch, ?),
             base_commit_frozen_json = ?,
             last_used_at = ?
         WHERE workspace_key = ? AND base_commit_frozen_json IS NULL`,
      )
      .run(input.baseCommit, input.branch, JSON.stringify(record), now, input.workspaceKey);
    if (result.changes === 0) {
      throw new Error("WORKSPACE_BASE_CONFLICT");
    }
    return {
      alreadyFrozen: false,
      baseCommit: input.baseCommit,
      branch: input.branch,
      detached: input.detached,
      initialSummaryJson: input.initialSummaryJson,
      ...(input.repositoriesJson ? { repositoriesJson: input.repositoriesJson } : {}),
    };
  }

  freezeAuthorizedWorkspaceBaseline(input: {
    workerId: string;
    workspaceKey: string;
    runId: string;
    taskFencing: number;
    targetRef: string;
    targetFencing: number;
    targetConfigRevision: string;
    baselines: readonly WorkspaceRepositoryBaseInfo[];
    recoveryArtifactStore: WorkspaceRecoveryArtifactStore;
    recoveryArtifact: WorkspaceRecoveryArtifactRef;
    restoreRecordStore?: Pick<import("./workspace-restore-record-store.js").WorkspaceRestoreRecordStore, "get">;
    now?: number;
  }): { alreadyFrozen: boolean; record: WorkspaceBaselineFreezeRecord } {
    if (this.db.isTransaction) throw new Error("WORKSPACE_FREEZE_TRANSACTION_ACTIVE");
    const now = input.now ?? Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const claim = resolveWorkspaceFreezeClaim(this.db, {
        runId: input.runId,
        workerId: input.workerId,
        taskFencing: input.taskFencing,
        workspaceKey: input.workspaceKey,
        now,
      });
      let pinnedSnapshot: unknown;
      try {
        pinnedSnapshot = JSON.parse(claim.snapshotJson);
      } catch {
        throw new Error("WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH");
      }
      const pinned = pinnedSnapshot as {
        deploymentId?: unknown;
        configVersion?: unknown;
        workspaceAuthorization?: unknown;
        executor?: { environment?: { kind?: unknown; targetRef?: unknown } };
      } | null;
      const pinnedEnvKind = pinned?.executor?.environment?.kind;
      const envKind: "ssh-target" | "docker" | null =
        pinnedEnvKind === "ssh-target"
          ? "ssh-target"
          : pinnedEnvKind === undefined || pinnedEnvKind === "ephemeral-docker" || pinnedEnvKind === "docker"
            ? "docker"
            : null;
      if (
        !pinned ||
        typeof pinned !== "object" ||
        pinned.deploymentId !== claim.deploymentId ||
        Number(pinned.configVersion) !== claim.deploymentConfigVersion ||
        !envKind ||
        (envKind === "ssh-target" && pinned.executor?.environment?.targetRef !== input.targetRef) ||
        !pinned.workspaceAuthorization ||
        typeof pinned.workspaceAuthorization !== "object"
      ) {
        throw new Error("WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH");
      }
      const workspaceRow = this.db
        .prepare("SELECT path FROM work_workspaces WHERE workspace_key=? AND work_item_id=?")
        .get(input.workspaceKey, claim.workItemId) as { path: string | null } | undefined;
      const workspaceRoot = workspaceRow?.path ?? "";
      if (
        !workspaceRoot ||
        !path.posix.isAbsolute(workspaceRoot) ||
        path.posix.normalize(workspaceRoot) !== workspaceRoot
      ) {
        throw new Error("WORKSPACE_FREEZE_FENCE_REJECTED");
      }
      const fence: WorkspaceFreezeFence = {
        taskId: claim.taskId,
        runId: input.runId,
        workerId: input.workerId,
        taskFencing: input.taskFencing,
        workItemId: claim.workItemId,
        workAttemptId: claim.workAttemptId,
        workspaceKey: input.workspaceKey,
        environmentKind: envKind,
        targetRef: envKind === "ssh-target" ? input.targetRef : input.targetRef || "docker-local",
        targetConfigRevision: envKind === "ssh-target" ? input.targetConfigRevision : "",
        deploymentId: claim.deploymentId,
        deploymentConfigVersion: claim.deploymentConfigVersion,
        targetFencing: envKind === "ssh-target" ? input.targetFencing : 0,
        now,
      };
      if (envKind === "docker") {
        const previous = this.findPreviousFrozenWorkspace(claim.workItemId, claim.workAttemptId);
        if (previous) {
          const baseline = this.getAuthorizedWorkspaceBaseline(previous.workspace_key);
          const restored = input.restoreRecordStore?.get(previous.work_attempt_id);
          if (
            !baseline ||
            baseline.workAttemptId !== previous.work_attempt_id ||
            !restored ||
            restored.status !== "restored" ||
            restored.workItemId !== claim.workItemId ||
            restored.workspaceKey !== previous.workspace_key ||
            restored.physicalWorkspaceId !== workspaceRoot ||
            previous.path !== workspaceRoot ||
            previous.owner_worker_id !== input.workerId ||
            restored.artifactId !== baseline.recoveryArtifact.artifactId ||
            restored.manifestDigest !== baseline.recoveryArtifact.manifestDigest
          ) {
            throw new Error("WORKSPACE_PRIOR_RESTORE_REQUIRED");
          }
          const before = input.recoveryArtifactStore.inspect(restored.artifactId, restored.manifestDigest);
          const observed = input.recoveryArtifactStore.inspect(
            input.recoveryArtifact.artifactId,
            input.recoveryArtifact.manifestDigest,
          );
          const workspaceFingerprint = (repositories: typeof before.repositories) =>
            stableDigest(
              repositories
                .map((repo) => ({
                  ...repo,
                  entries: [...repo.entries].sort((a, b) => Buffer.compare(a.pathBytes, b.pathBytes)),
                }))
                .sort((a, b) => a.repositoryId.localeCompare(b.repositoryId)),
            );
          if (workspaceFingerprint(before.repositories) !== workspaceFingerprint(observed.repositories)) {
            throw new Error("WORKSPACE_RESTORED_BASELINE_DRIFT");
          }
        }
      }
      const result = buildWorkspaceBaselineFreezeRecord(this.db, {
        fence,
        snapshot: pinned.workspaceAuthorization as WorkspaceAuthorizationSnapshot,
        baselines: input.baselines,
        workspaceRoot,
        recoveryArtifact: {
          store: input.recoveryArtifactStore,
          reference: input.recoveryArtifact,
        },
      });
      if (envKind === "docker") {
        this.setWorkspaceExecutionBinding({
          workspaceKey: input.workspaceKey,
          ownerWorkerId: input.workerId,
          kind: "ephemeral-docker",
        });
      }
      this.db
        .prepare(
          "UPDATE work_workspaces SET ownership='external',cleanup_policy='retain' WHERE workspace_key=? AND work_item_id=?",
        )
        .run(input.workspaceKey, claim.workItemId);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getAuthorizedWorkspaceBaseline(workspaceKey: string): WorkspaceBaselineFreezeRecord | null {
    const row = this.db
      .prepare("SELECT base_commit_frozen_json FROM work_workspaces WHERE workspace_key=?")
      .get(workspaceKey) as { base_commit_frozen_json: string | null } | undefined;
    if (!row?.base_commit_frozen_json) return null;
    const record = JSON.parse(row.base_commit_frozen_json) as Partial<WorkspaceBaselineFreezeRecord>;
    if (
      record.version !== 1 ||
      !record.freezeId ||
      record.workspaceKey !== workspaceKey ||
      !record.repositories?.length
    ) {
      throw new Error("WORKSPACE_BASELINE_RECORD_INVALID");
    }
    return record as WorkspaceBaselineFreezeRecord;
  }

  getWorkspaceBaseFreeze(workspaceKey: string): {
    repositoryIdentity: string;
    baseCommit: string;
    branch: string;
    detached: boolean;
    initialSummaryJson: string;
    repositoriesJson?: string;
    repositories?: Array<{
      repositoryId?: string;
      baseline?: {
        repositoryPath?: string;
        baseCommit?: string;
        initialDirtyDigests?: Record<string, string>;
      };
    }>;
    runId: string;
    frozenAt: number;
  } | null {
    const row = this.db
      .prepare("SELECT base_commit_frozen_json FROM work_workspaces WHERE workspace_key = ?")
      .get(workspaceKey) as { base_commit_frozen_json: string | null } | undefined;
    if (!row?.base_commit_frozen_json) return null;
    try {
      return JSON.parse(row.base_commit_frozen_json) as {
        repositoryIdentity: string;
        baseCommit: string;
        branch: string;
        detached: boolean;
        initialSummaryJson: string;
        repositoriesJson?: string;
        repositories?: Array<{
          repositoryId?: string;
          baseline?: {
            repositoryPath?: string;
            baseCommit?: string;
            initialDirtyDigests?: Record<string, string>;
          };
        }>;
        runId: string;
        frozenAt: number;
      };
    } catch {
      return null;
    }
  }

  registerRunCleanup(input: {
    workspaceId: string;
    workspaceKey: string;
    runId: string;
    ownerWorkerId: string;
    operationKind?: string;
    operationId?: string;
    managedTempDir?: string;
    executionEnvironment?: WorkspaceExecutionBinding;
    now?: number;
  }): void {
    const now = input.now ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO work_run_cleanup_requests
           (workspace_id, run_id, workspace_key, owner_worker_id, operation_kind, operation_id, managed_temp_dir, execution_environment_json, status, fencing, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?)
         ON CONFLICT(workspace_id, run_id) DO NOTHING`,
      )
      .run(
        input.workspaceId,
        input.runId,
        input.workspaceKey,
        input.ownerWorkerId,
        input.operationKind ?? "task",
        input.operationId ?? null,
        input.managedTempDir ?? null,
        input.executionEnvironment ? JSON.stringify(input.executionEnvironment) : null,
        now,
        now,
      );
  }

  markRunCleanupStatus(input: {
    workspaceId: string;
    runId: string;
    status: "pending" | "succeeded" | "failed";
    errorCode?: string;
    now?: number;
  }): void {
    const now = input.now ?? Date.now();
    this.db
      .prepare(
        `UPDATE work_run_cleanup_requests
         SET status = ?, error_code = ?, lease_until = NULL, updated_at = ?
         WHERE workspace_id = ? AND run_id = ?`,
      )
      .run(input.status, input.errorCode ?? null, now, input.workspaceId, input.runId);
  }

  listPendingRunCleanups(
    ownerWorkerId: string,
    now = Date.now(),
  ): Array<{
    workspaceId: string;
    runId: string;
    workspaceKey: string;
    ownerWorkerId: string;
    operationKind: string;
    operationId: string | null;
    managedTempDir: string | null;
    executionEnvironmentJson: string | null;
    status: string;
    fencing: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT workspace_id, run_id, workspace_key, owner_worker_id, operation_kind, operation_id, managed_temp_dir, execution_environment_json, status, fencing
         FROM work_run_cleanup_requests
         WHERE owner_worker_id = ? AND (status = 'pending' OR (status = 'running' AND lease_until <= ?))
         ORDER BY updated_at ASC`,
      )
      .all(ownerWorkerId, now) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      workspaceId: String(r.workspace_id),
      runId: String(r.run_id),
      workspaceKey: String(r.workspace_key),
      ownerWorkerId: String(r.owner_worker_id),
      operationKind: String(r.operation_kind),
      operationId: r.operation_id == null ? null : String(r.operation_id),
      managedTempDir: r.managed_temp_dir == null ? null : String(r.managed_temp_dir),
      executionEnvironmentJson: r.execution_environment_json == null ? null : String(r.execution_environment_json),
      status: String(r.status),
      fencing: Number(r.fencing),
    }));
  }

  getSharedReviewerConfig(): SharedReviewerConfig {
    const row = this.db
      .prepare("SELECT enabled,deployment_id,max_rework_attempts FROM work_shared_reviewer_config WHERE singleton_id=1")
      .get() as { enabled: number; deployment_id: string | null; max_rework_attempts: number } | undefined;
    if (!row) return { enabled: false, deploymentId: null, maxReworkAttempts: 3, fallback: "human" };
    return {
      enabled: row.enabled === 1,
      deploymentId: row.deployment_id,
      maxReworkAttempts: Number(row.max_rework_attempts),
      fallback: "human",
    };
  }

  putSharedReviewerConfig(
    input: { enabled: boolean; deploymentId: string | null; maxReworkAttempts: number },
    now = Date.now(),
  ): SharedReviewerConfig {
    const deploymentId = input.deploymentId === null ? null : requiredText(input.deploymentId, 200);
    if (
      typeof input.enabled !== "boolean" ||
      (input.deploymentId !== null && (!deploymentId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(deploymentId))) ||
      (input.enabled && !deploymentId) ||
      !Number.isSafeInteger(input.maxReworkAttempts) ||
      input.maxReworkAttempts < 1 ||
      input.maxReworkAttempts > 10 ||
      !Number.isFinite(now)
    )
      throw new Error("INVALID_SHARED_REVIEWER_CONFIG");
    this.db
      .prepare(
        "INSERT INTO work_shared_reviewer_config(singleton_id,enabled,deployment_id,max_rework_attempts,updated_at) VALUES(1,?,?,?,?) " +
          "ON CONFLICT(singleton_id) DO UPDATE SET enabled=excluded.enabled,deployment_id=excluded.deployment_id,max_rework_attempts=excluded.max_rework_attempts,updated_at=excluded.updated_at",
      )
      .run(input.enabled ? 1 : 0, deploymentId, input.maxReworkAttempts, now);
    return this.getSharedReviewerConfig();
  }

  issueSourceControlTokenHash(
    workItemId: string,
    tokenHash: string,
    now = Date.now(),
    ttlMs = 30 * 24 * 60 * 60 * 1000,
    maxActive = 4,
  ): void {
    const id = requiredText(workItemId, 100);
    const hash = requiredText(tokenHash, 64);
    if (
      !id ||
      !hash ||
      !/^[a-f0-9]{64}$/.test(hash) ||
      !Number.isFinite(now) ||
      !Number.isSafeInteger(ttlMs) ||
      ttlMs <= 0 ||
      !Number.isSafeInteger(maxActive) ||
      maxActive < 1
    )
      throw new Error("INVALID_SOURCE_CONTROL_TOKEN");
    const work = this.getWorkInternal(id);
    const expiresAt = now + ttlMs;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM work_source_control_tokens WHERE work_item_id=? AND expires_at<=?").run(id, now);
      this.db
        .prepare(
          "INSERT OR REPLACE INTO work_source_control_tokens(token_hash,work_item_id,created_at,expires_at) VALUES(?,?,?,?)",
        )
        .run(hash, id, now, expiresAt);
      const stale = this.db
        .prepare(
          "SELECT token_hash FROM work_source_control_tokens WHERE work_item_id=? ORDER BY created_at DESC, token_hash DESC LIMIT -1 OFFSET ?",
        )
        .all(id, maxActive) as Array<{ token_hash: string }>;
      const remove = this.db.prepare("DELETE FROM work_source_control_tokens WHERE token_hash=?");
      for (const row of stale) remove.run(row.token_hash);
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
    this.event(
      id,
      work.activeWorkAttemptId,
      "source.control_issued",
      JSON.stringify({ workItemId: id, expiresAt }),
      now,
    );
  }

  hasSourceControlTokenHash(workItemId: string, tokenHash: string, now = Date.now()): boolean {
    const id = requiredText(workItemId, 100);
    const hash = requiredText(tokenHash, 64);
    if (!id || !hash || !/^[a-f0-9]{64}$/.test(hash) || !Number.isFinite(now)) return false;
    this.db.prepare("DELETE FROM work_source_control_tokens WHERE work_item_id=? AND expires_at<=?").run(id, now);
    const row = this.db
      .prepare("SELECT 1 AS ok FROM work_source_control_tokens WHERE work_item_id=? AND token_hash=? AND expires_at>?")
      .get(id, hash, now) as Row | undefined;
    return row !== undefined;
  }

  recordSourceObservation(input: WorkSourceObservationInput, now = Date.now()): WorkSourceObservationRecord {
    const workItemId = requiredText(input.workItemId, 100);
    const sourceType = requiredText(input.sourceType, 100);
    const sourceScope = requiredText(input.sourceScope, 500);
    const sourceRef = requiredText(input.sourceRef, 500);
    const fingerprint = requiredText(input.fingerprint, 128);
    const detail = optionalText(input.detail, 4000);
    if (
      !workItemId ||
      !sourceType ||
      !sourceScope ||
      !sourceRef ||
      !fingerprint ||
      !["active", "terminal"].includes(input.state) ||
      !Number.isFinite(input.observedAt)
    )
      throw new Error("INVALID_SOURCE_OBSERVATION");
    const work = this.getWorkInternal(workItemId);
    if (work.sourceType !== sourceType || work.sourceScope !== sourceScope || work.sourceRef !== sourceRef)
      throw new Error("SOURCE_OBSERVATION_WORK_MISMATCH");
    const existing = this.db
      .prepare("SELECT * FROM work_source_observations WHERE work_item_id=? AND fingerprint=?")
      .get(workItemId, fingerprint) as Row | undefined;
    if (existing) return this.fromSourceObservationRow(existing);
    const observationId = randomUUID();
    this.db
      .prepare(
        "INSERT INTO work_source_observations(observation_id,work_item_id,source_type,source_scope,source_ref,state,detail,fingerprint,reconciliation_action,reconciled_at,observed_at,created_at) VALUES(?,?,?,?,?,?,?,?,NULL,NULL,?,?)",
      )
      .run(
        observationId,
        workItemId,
        sourceType,
        sourceScope,
        sourceRef,
        input.state,
        detail,
        fingerprint,
        input.observedAt,
        now,
      );
    this.event(
      workItemId,
      work.activeWorkAttemptId,
      "source.observed",
      JSON.stringify({ observationId, sourceType, sourceScope, sourceRef, state: input.state }),
      now,
    );
    return this.getSourceObservation(observationId);
  }

  getSourceObservation(observationId: string): WorkSourceObservationRecord {
    const id = requiredText(observationId, 100);
    if (!id) throw new Error("INVALID_SOURCE_OBSERVATION");
    const row = this.db.prepare("SELECT * FROM work_source_observations WHERE observation_id=?").get(id) as
      Row | undefined;
    if (!row) throw new Error("SOURCE_OBSERVATION_NOT_FOUND");
    return this.fromSourceObservationRow(row);
  }

  listSourceObservations(workItemId: string): WorkSourceObservationRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM work_source_observations WHERE work_item_id=? ORDER BY observed_at,created_at")
        .all(workItemId) as Row[]
    ).map((row) => this.fromSourceObservationRow(row));
  }

  markSourceObservationReconciled(
    observationId: string,
    action: "cancel" | "retain_review" | "noop",
    now = Date.now(),
  ): WorkSourceObservationRecord {
    const current = this.getSourceObservation(observationId);
    if (current.reconciledAt !== null) return current;
    this.db
      .prepare(
        "UPDATE work_source_observations SET reconciliation_action=?,reconciled_at=? WHERE observation_id=? AND reconciled_at IS NULL",
      )
      .run(action, now, observationId);
    const updated = this.getSourceObservation(observationId);
    this.event(
      updated.workItemId,
      null,
      "source.reconciled",
      JSON.stringify({ observationId, state: updated.state, action }),
      now,
    );
    return updated;
  }

  freezeWorkspaceMutationAuthorization(
    workItemId: string,
    dispatch: {
      deploymentId: string;
      deploymentConfigVersion: number;
      workspaceMutationAuthorization?: "allowed" | "forbidden";
    },
    now = Date.now(),
  ): WorkItemRecord {
    if (!Number.isSafeInteger(dispatch.deploymentConfigVersion) || dispatch.deploymentConfigVersion < 1)
      throw new Error("INVALID_DISPATCH_BINDING");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getWorkInternal(workItemId);
      const existing = current.workspaceMutationAuthorizationSnapshot;
      if (existing.deploymentId !== null) {
        if (
          existing.deploymentId !== dispatch.deploymentId ||
          existing.deploymentConfigVersion !== dispatch.deploymentConfigVersion
        )
          throw new Error("STALE_DEPLOYMENT_CONFIG");
        this.db.exec("COMMIT");
        return current;
      }
      if (existing.explicit && existing.requested === current.workspaceMutationAuthorization) {
        this.db.exec("COMMIT");
        return current;
      }
      const effective = existing.explicit
        ? existing.requested!
        : (dispatch.workspaceMutationAuthorization ?? "forbidden");
      const pinDeployment = !existing.explicit;
      const snapshot = {
        explicit: existing.explicit,
        requested: existing.requested,
        effective,
        deploymentId: pinDeployment ? dispatch.deploymentId : null,
        deploymentConfigVersion: pinDeployment ? dispatch.deploymentConfigVersion : null,
      };
      const policyContextSeed = {
        ...current.policyContextSeed,
        executionConstraints: {
          ...current.policyContextSeed.executionConstraints,
          workspaceMutation: effective,
          userWorkspaceMutationAuthorization: effective,
        },
      };
      policyContextSeed.digest = workDagPolicyContextDigest(policyContextSeed);
      const changed = this.db
        .prepare(
          "UPDATE work_items SET workspace_mutation_authorization=?,workspace_mutation_authorization_snapshot_json=?,policy_context_seed_json=?,updated_at=? WHERE work_item_id=? AND state_revision=? AND current_dag_revision=0 AND active_work_attempt_id IS NULL",
        )
        .run(
          effective,
          JSON.stringify(snapshot),
          JSON.stringify(policyContextSeed),
          now,
          workItemId,
          current.stateRevision,
        );
      if (changed.changes !== 1) throw new Error("WORK_AUTHORIZATION_ALREADY_CONSUMED");
      this.db.exec("COMMIT");
      return this.getWorkInternal(workItemId);
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  createOrReuseWork(input: WorkSubmission, now = Date.now()): WorkItemRecord {
    const principalId = requiredText(input.principalId, 200);
    const scope = requiredText(input.scope, 200);
    const idempotencyKey = requiredText(input.idempotencyKey, 300);
    const sourceType = requiredText(input.sourceType, 100);
    const title = requiredText(input.title, 500);
    const description = requiredText(input.description, 20_000);
    const sourceScope = optionalText(input.sourceScope, 500);
    const sourceRef = optionalText(input.sourceRef, 500);
    const sourceUrl = optionalText(input.sourceUrl, 2_000);
    const sourceRequestId = optionalText(input.sourceRequestId, 100);
    const sourceRequestSlot = optionalText(input.sourceRequestSlot, 1_000);
    if (!principalId || !scope || !idempotencyKey || !sourceType || !title || !description || !Number.isFinite(now)) {
      throw new Error("INVALID_WORK_REQUEST");
    }
    if ((sourceScope === null) !== (sourceRef === null)) throw new Error("INVALID_WORK_SOURCE_IDENTITY");
    if ((sourceRequestId === null) !== (sourceRequestSlot === null)) throw new Error("INVALID_WORK_SOURCE_REQUEST");
    if (sourceRequestId !== null && !/^srq_[a-f0-9]{64}$/.test(sourceRequestId))
      throw new Error("INVALID_WORK_SOURCE_REQUEST");
    if (input.priority !== undefined && !Number.isSafeInteger(input.priority)) throw new Error("INVALID_WORK_REQUEST");
    const authorization = input.workspaceMutationAuthorization ?? "forbidden";
    const resolvedPolicy = resolveWorkPolicySnapshot({
      workspaceMutationAuthorization: authorization,
      policy: input.policy,
    });
    const dagRuntimePolicy = resolvedPolicy.dagRuntimePolicy;
    const lifecyclePolicy = resolvedPolicy.lifecyclePolicy;
    const pinnedPolicyObligations = resolvedPolicy.pinnedPolicyObligations;
    const policyContextSeed = genericDagPolicyContext({
      workspaceMutationAuthorization: authorization,
      verificationSteps: resolvedPolicy.verificationSteps,
      lifecyclePolicy,
      dagRuntimePolicy,
    });
    const digest = requestDigest(input);
    const sourceSlotFallbacks =
      input.workspaceMutationAuthorization === undefined && sourceRequestSlot
        ? legacySourceRequestSlotCandidates(sourceRequestSlot)
        : [];

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT * FROM work_items WHERE principal_id=? AND scope=? AND idempotency_key=?")
        .get(principalId, scope, idempotencyKey) as Row | undefined;
      if (existing) {
        const storedDigest = String(existing.request_digest);
        const legacyOmittedAuthorizationDigest =
          input.workspaceMutationAuthorization === undefined && requestDigest(input, false) === storedDigest;
        if (storedDigest !== digest && !legacyOmittedAuthorizationDigest) throw new Error("WORK_IDEMPOTENCY_CONFLICT");
        this.db.exec("COMMIT");
        return {
          ...this.fromWorkRow(existing),
          reusedExistingWork: true,
          deduplicationReason: "idempotency_key",
        };
      }

      if (sourceScope && sourceRequestId && sourceRequestSlot) {
        const slotPlaceholders = sourceSlotFallbacks.map(() => "?").join(",");
        const slotPredicate = sourceSlotFallbacks.length
          ? `source_request_slot=? OR source_request_slot IN (${slotPlaceholders})`
          : "source_request_slot=?";
        const requestExisting = this.db
          .prepare(
            `SELECT * FROM work_items
             WHERE principal_id=? AND scope=? AND source_type=? AND source_scope=?
               AND source_request_id=? AND (${slotPredicate})
               AND status NOT IN ('completed','failed','cancelled')
             ORDER BY created_at ASC, rowid ASC LIMIT 1`,
          )
          .get(
            principalId,
            scope,
            sourceType,
            sourceScope,
            sourceRequestId,
            sourceRequestSlot,
            ...sourceSlotFallbacks,
          ) as Row | undefined;
        if (requestExisting) {
          this.db.exec("COMMIT");
          return {
            ...this.fromWorkRow(requestExisting),
            reusedExistingWork: true,
            deduplicationReason: "same_source_request",
          };
        }
      }

      if (sourceScope && sourceRef) {
        const sourceExisting = this.db
          .prepare(
            "SELECT * FROM work_items WHERE principal_id=? AND scope=? AND source_type=? AND source_scope=? AND source_ref=?",
          )
          .get(principalId, scope, sourceType, sourceScope, sourceRef) as Row | undefined;
        if (sourceExisting) {
          this.db.exec("COMMIT");
          return {
            ...this.fromWorkRow(sourceExisting),
            reusedExistingWork: true,
            deduplicationReason: "source_identity",
          };
        }
      }

      const workItemId = randomUUID();
      this.db
        .prepare(
          [
            "INSERT INTO work_items(",
            "work_item_id,principal_id,scope,idempotency_key,request_digest,source_type,source_scope,source_ref,source_url,source_request_id,source_request_slot," +
              "title,description,status,state_revision,orchestration_engine,orchestration_epoch,priority,requested_expert_id,requested_deployment_id,repository_id,workspace_mutation_authorization,workspace_mutation_authorization_snapshot_json,dag_runtime_policy_json,lifecycle_policy_json,user_requirements_json,pinned_policy_obligations_json,policy_context_seed_json,created_at,updated_at",
            ") VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',1,'dynamic-dag',1,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          ].join(" "),
        )
        .run(
          workItemId,
          principalId,
          scope,
          idempotencyKey,
          digest,
          sourceType,
          sourceScope,
          sourceRef,
          sourceUrl,
          sourceRequestId,
          sourceRequestSlot,
          title,
          description,
          input.priority ?? null,
          input.expertId?.trim() || null,
          input.deploymentId?.trim() || null,
          input.repositoryId?.trim() || null,
          authorization,
          JSON.stringify({
            explicit: input.workspaceMutationAuthorization !== undefined,
            requested: input.workspaceMutationAuthorization ?? null,
            effective: authorization,
            deploymentId: null,
            deploymentConfigVersion: null,
          }),
          JSON.stringify(dagRuntimePolicy),
          JSON.stringify(lifecyclePolicy),
          JSON.stringify(normalizeWorkRequirements(input.requirements ?? [])),
          JSON.stringify(pinnedPolicyObligations),
          JSON.stringify(policyContextSeed),
          now,
          now,
        );
      this.event(workItemId, null, "work.created", JSON.stringify({ sourceType }), now);
      const row = this.db.prepare("SELECT * FROM work_items WHERE work_item_id=?").get(workItemId) as Row;
      this.db.exec("COMMIT");
      return { ...this.fromWorkRow(row), reusedExistingWork: false };
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Preserve the original failure when a record hydration error occurs
        // after the INSERT transaction has already committed.
      }
      throw error;
    }
  }

  listRecentWorks(principalId: string, scope: string, limit = 20): WorkItemRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM work_items WHERE principal_id=? AND scope=? ORDER BY created_at DESC LIMIT ?")
      .all(principalId, scope, Math.max(1, Math.min(100, limit))) as Row[];
    return rows.map((row) => this.fromWorkRow(row));
  }

  recordAdvisoryEvent(
    workItemId: string,
    workAttemptId: string | null,
    eventType: string,
    details: Record<string, unknown>,
    now = Date.now(),
  ): void {
    this.event(workItemId, workAttemptId, eventType, JSON.stringify(details), now);
  }

  listWorkBySourceType(sourceType: string, limit = 100): WorkItemRecord[] {
    const normalizedType = requiredText(sourceType, 100);
    const boundedLimit = Math.max(1, Math.min(Math.trunc(limit), 500));
    if (!normalizedType) throw new Error("INVALID_WORK_SOURCE_IDENTITY");
    return (
      this.db
        .prepare("SELECT * FROM work_items WHERE source_type=? ORDER BY updated_at DESC,rowid DESC LIMIT ?")
        .all(normalizedType, boundedLimit) as Row[]
    ).map((row) => this.fromWorkRow(row));
  }

  findWorkBySourceIdentity(
    identity: { sourceType: string; sourceScope: string; sourceRef: string },
    actor: { principalId: string; scope: string },
  ): WorkItemRecord | null {
    const sourceType = requiredText(identity.sourceType, 100);
    const sourceScope = requiredText(identity.sourceScope, 500);
    const sourceRef = requiredText(identity.sourceRef, 500);
    const principalId = requiredText(actor.principalId, 200);
    const scope = requiredText(actor.scope, 200);
    if (!sourceType || !sourceScope || !sourceRef || !principalId || !scope) {
      throw new Error("INVALID_WORK_SOURCE_IDENTITY");
    }
    const row = this.db
      .prepare(
        "SELECT * FROM work_items WHERE principal_id=? AND scope=? AND source_type=? AND source_scope=? AND source_ref=?",
      )
      .get(principalId, scope, sourceType, sourceScope, sourceRef) as Row | undefined;
    return row ? this.fromWorkRow(row) : null;
  }

  getWork(workItemId: string, principalId: string, scope: string): WorkItemRecord {
    const row = this.db
      .prepare("SELECT * FROM work_items WHERE work_item_id=? AND principal_id=? AND scope=?")
      .get(workItemId, principalId, scope) as Row | undefined;
    if (!row) throw new Error("WORK_NOT_FOUND_OR_FORBIDDEN");
    return this.fromWorkRow(row);
  }

  getWorkInternal(workItemId: string): WorkItemRecord {
    const row = this.db.prepare("SELECT * FROM work_items WHERE work_item_id=?").get(workItemId) as Row | undefined;
    if (!row) throw new Error("WORK_NOT_FOUND");
    return this.fromWorkRow(row);
  }

  claimWorkForOrchestration(
    workItemId: string,
    ownerId: string,
    now = Date.now(),
    leaseMs = 30_000,
  ): WorkOrchestrationClaim {
    const owner = requiredText(ownerId, 200);
    if (!owner || !Number.isFinite(now) || !Number.isFinite(leaseMs) || leaseMs <= 0) {
      throw new Error("INVALID_ORCHESTRATION_CLAIM");
    }
    const leaseUntil = now + leaseMs;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM work_items WHERE work_item_id=?").get(workItemId) as Row | undefined;
      if (!row) throw new Error("WORK_NOT_FOUND");
      const work = this.fromWorkRow(row);
      if (TERMINAL_WORK_STATUSES.has(work.status)) throw new Error("WORK_ALREADY_TERMINAL");
      if (
        work.orchestrationOwnerId &&
        work.orchestrationOwnerId !== owner &&
        work.orchestrationLeaseUntil !== null &&
        work.orchestrationLeaseUntil > now
      ) {
        throw new Error("WORK_ORCHESTRATION_CLAIMED");
      }
      if (
        work.orchestrationOwnerId === owner &&
        work.orchestrationLeaseUntil !== null &&
        work.orchestrationLeaseUntil > now
      ) {
        this.db
          .prepare(
            "UPDATE work_items SET orchestration_lease_until=?,orchestration_claimed_at=? WHERE work_item_id=? AND orchestration_owner_id=? AND orchestration_epoch=?",
          )
          .run(leaseUntil, now, workItemId, owner, work.orchestrationEpoch);
        this.db.exec("COMMIT");
        return {
          workItemId,
          ownerId: owner,
          epoch: work.orchestrationEpoch,
          leaseUntil,
          claimedAt: now,
        };
      }
      const nextEpoch = work.orchestrationEpoch + 1;
      const changed = this.db
        .prepare(
          "UPDATE work_items SET orchestration_owner_id=?,orchestration_lease_until=?,orchestration_claimed_at=?,orchestration_epoch=?,state_revision=state_revision+CASE WHEN orchestration_owner_id IS NULL THEN 0 ELSE 1 END WHERE work_item_id=? AND orchestration_epoch=? AND (orchestration_owner_id IS NULL OR orchestration_lease_until IS NULL OR orchestration_lease_until<=? OR orchestration_owner_id=?)",
        )
        .run(owner, leaseUntil, now, nextEpoch, workItemId, work.orchestrationEpoch, now, owner);
      if (changed.changes !== 1) throw new Error("WORK_ORCHESTRATION_CLAIMED");
      this.db.exec("COMMIT");
      return { workItemId, ownerId: owner, epoch: nextEpoch, leaseUntil, claimedAt: now };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  assertWorkOrchestrationClaim(workItemId: string, ownerId: string, epoch: number, now = Date.now()): void {
    const owner = requiredText(ownerId, 200);
    if (!owner || !Number.isSafeInteger(epoch) || epoch < 1 || !Number.isFinite(now)) {
      throw new Error("INVALID_ORCHESTRATION_CLAIM");
    }
    const row = this.db
      .prepare(
        "SELECT orchestration_owner_id,orchestration_epoch,orchestration_lease_until FROM work_items WHERE work_item_id=?",
      )
      .get(workItemId) as Row | undefined;
    if (!row) throw new Error("WORK_NOT_FOUND");
    if (
      row.orchestration_owner_id !== owner ||
      Number(row.orchestration_epoch) !== epoch ||
      row.orchestration_lease_until == null ||
      Number(row.orchestration_lease_until) <= now
    ) {
      throw new Error("STALE_ORCHESTRATION_CLAIM");
    }
  }

  releaseWorkOrchestrationClaim(workItemId: string, ownerId: string, epoch: number, now = Date.now()): void {
    this.assertWorkOrchestrationClaim(workItemId, ownerId, epoch, now);
    const changed = this.db
      .prepare(
        "UPDATE work_items SET orchestration_owner_id=NULL,orchestration_lease_until=NULL,orchestration_claimed_at=NULL WHERE work_item_id=? AND orchestration_owner_id=? AND orchestration_epoch=?",
      )
      .run(workItemId, ownerId, epoch);
    if (changed.changes !== 1) throw new Error("STALE_ORCHESTRATION_CLAIM");
  }

  transitionWork(
    workItemId: string,
    principalId: string,
    scope: string,
    expectedRevision: number,
    status: WorkStatus,
    now = Date.now(),
    fence?: WorkOrchestrationFence,
    actor?: WorkEventActor,
  ): WorkItemRecord {
    if (!WORK_STATUSES.has(status) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      throw new Error("INVALID_WORK_TRANSITION");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getWork(workItemId, principalId, scope);
      if (current.stateRevision !== expectedRevision) throw new Error("STALE_WORK_REVISION");
      this.assertWorkOrchestrationFence(current, fence);
      if (TERMINAL_WORK_STATUSES.has(current.status) && current.status !== status) {
        throw new Error("WORK_ALREADY_TERMINAL");
      }
      const changed = this.db
        .prepare(
          "UPDATE work_items SET status=?,state_revision=state_revision+1,updated_at=?,completed_at=? WHERE work_item_id=? AND state_revision=?",
        )
        .run(status, now, TERMINAL_WORK_STATUSES.has(status) ? now : null, workItemId, expectedRevision);
      if (changed.changes !== 1) throw new Error("STALE_WORK_REVISION");
      this.event(
        workItemId,
        current.activeWorkAttemptId,
        "work." + status,
        null,
        now,
        actor,
        status === "cancelled" && actor ? { kind: "cancel" } : undefined,
      );
      const row = this.db.prepare("SELECT * FROM work_items WHERE work_item_id=?").get(workItemId) as Row;
      this.db.exec("COMMIT");
      return this.fromWorkRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  requestRework(
    workItemId: string,
    principalId: string,
    scope: string,
    expectedRevision: number,
    input: WorkReworkRequest,
    now = Date.now(),
  ): WorkItemRecord {
    const originWorkAttemptId = requiredText(input.originWorkAttemptId, 200);
    const createdBy = requiredText(input.createdBy, 200);
    if (
      !originWorkAttemptId ||
      !createdBy ||
      !["human_rework", "review_rework", "policy_replan"].includes(input.reason)
    ) {
      throw new Error("INVALID_REWORK_REQUEST");
    }
    const payload = JSON.stringify({
      reason: input.reason,
      originWorkAttemptId,
      reviewContext: optionalText(input.reviewContext, 4000),
      whatShouldChange: optionalText(input.whatShouldChange, 4000),
      createdBy,
    });
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workItemId, principalId, scope);
      if (work.stateRevision !== expectedRevision) throw new Error("STALE_WORK_REVISION");
      if (work.status !== "waiting_review") throw new Error("WORK_REWORK_NOT_ALLOWED");
      const origin = this.getWorkAttempt(originWorkAttemptId);
      if (origin.workItemId !== workItemId) throw new Error("INVALID_REWORK_REQUEST");
      const changed = this.db
        .prepare(
          "UPDATE work_items SET status='rework',next_action_type='rework',next_action_at=?,next_action_context=?,state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND principal_id=? AND scope=? AND state_revision=? AND status='waiting_review'",
        )
        .run(now, payload, now, workItemId, principalId, scope, expectedRevision);
      if (changed.changes !== 1) throw new Error("STALE_WORK_REVISION");
      this.event(
        workItemId,
        null,
        "work.rework",
        JSON.stringify({ reason: input.reason, originWorkAttemptId, createdBy }),
        now,
        input.actor,
        input.actor ? { kind: "rework" } : undefined,
      );
      const row = this.db.prepare("SELECT * FROM work_items WHERE work_item_id=?").get(workItemId) as Row;
      this.db.exec("COMMIT");
      return this.fromWorkRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createWorkAttempt(
    workItemId: string,
    principalId: string,
    scope: string,
    expectedRevision: number,
    input: CreateWorkAttemptInput,
    now = Date.now(),
    fence?: WorkOrchestrationFence,
  ): WorkAttemptRecord {
    const expertId = requiredText(input.expertId, 200);
    const deploymentId = requiredText(input.deploymentId, 200);
    if (
      !expertId ||
      !deploymentId ||
      !Number.isSafeInteger(input.deploymentConfigVersion) ||
      input.deploymentConfigVersion < 1 ||
      !["initial", "human_rework", "review_rework", "policy_replan"].includes(input.reason)
    ) {
      throw new Error("INVALID_WORK_ATTEMPT");
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workItemId, principalId, scope);
      if (work.stateRevision !== expectedRevision) throw new Error("STALE_WORK_REVISION");
      this.assertWorkOrchestrationFence(work, fence);
      if (TERMINAL_WORK_STATUSES.has(work.status)) throw new Error("WORK_ALREADY_TERMINAL");
      const active = this.db
        .prepare("SELECT work_attempt_id FROM work_attempts WHERE work_item_id=? AND status='active'")
        .get(workItemId) as Row | undefined;
      if (active) throw new Error("ACTIVE_WORK_ATTEMPT_EXISTS");
      const sequenceRow = this.db
        .prepare("SELECT COALESCE(MAX(sequence),0)+1 AS n FROM work_attempts WHERE work_item_id=?")
        .get(workItemId) as { n: number };
      const sequence = Number(sequenceRow.n);
      if (sequence > (work.policyContextSeed.limits.maxWorkAttempts ?? 5)) {
        throw new Error("WORK_ATTEMPT_LIMIT_REACHED");
      }
      if (input.reason === "human_rework" || input.reason === "review_rework") {
        const reworkRow = this.db
          .prepare(
            "SELECT COUNT(*) AS n FROM work_attempts WHERE work_item_id=? AND reason IN ('human_rework','review_rework')",
          )
          .get(workItemId) as { n: number };
        if (Number(reworkRow.n) >= work.policyContextSeed.limits.maxReworks) {
          throw new Error("WORK_REWORK_LIMIT_REACHED");
        }
      }

      const staleEvidence = this.db
        .prepare("UPDATE work_evidence SET stale=1 WHERE work_item_id=? AND stale=0")
        .run(workItemId);
      const staleApprovals = this.db
        .prepare(
          "UPDATE work_approvals SET stale=1 WHERE work_item_id=? AND approval_scope='work_completion' AND stale=0",
        )
        .run(workItemId);
      if (staleEvidence.changes > 0) {
        this.event(
          workItemId,
          null,
          "evidence.staled",
          JSON.stringify({ count: staleEvidence.changes, reason: "new_work_attempt" }),
          now,
        );
      }
      if (staleApprovals.changes > 0) {
        this.event(
          workItemId,
          null,
          "approval.invalidated",
          JSON.stringify({ count: staleApprovals.changes, reason: "new_work_attempt" }),
          now,
        );
      }

      let inheritedWorkspaceId: string | null = null;
      if ((input.reason === "human_rework" || input.reason === "review_rework") && input.parentWorkAttemptId?.trim()) {
        const parent = this.getWorkAttempt(input.parentWorkAttemptId.trim());
        if (parent.workItemId !== workItemId) throw new Error("INVALID_REWORK_REQUEST");
        const parentWorkspace = this.getWorkspaceForResource(parent.workAttemptId, "workspace");
        const dispatch = input.dispatchBinding as
          | {
              workspaceAuthorization?: unknown;
              deploymentSnapshot?: { executor?: { environment?: { kind?: string } } };
            }
          | undefined;
        const dockerMultiRepo =
          dispatch?.workspaceAuthorization && dispatch.deploymentSnapshot?.executor?.environment?.kind !== "ssh-target";
        inheritedWorkspaceId = dockerMultiRepo ? null : (parentWorkspace?.workspaceId ?? null);
      }

      const workAttemptId = randomUUID();
      this.db
        .prepare(
          [
            "INSERT INTO work_attempts(",
            "work_attempt_id,work_item_id,sequence,reason,status,expert_id,deployment_id,deployment_config_version,",
            "parent_work_attempt_id,review_context,what_should_change,created_by,started_at,dispatch_binding_json",
            ") VALUES(?,?,?,?,'active',?,?,?,?,?,?,?,?,?)",
          ].join(" "),
        )
        .run(
          workAttemptId,
          workItemId,
          sequence,
          input.reason,
          expertId,
          deploymentId,
          input.deploymentConfigVersion,
          input.parentWorkAttemptId?.trim() || null,
          optionalText(input.reviewContext, 4000),
          optionalText(input.whatShouldChange, 4000),
          optionalText(input.createdBy, 200),
          now,
          input.dispatchBinding ? JSON.stringify(input.dispatchBinding) : null,
        );
      if (inheritedWorkspaceId) {
        this.db
          .prepare("UPDATE work_attempts SET workspace_id=? WHERE work_attempt_id=? AND work_item_id=?")
          .run(inheritedWorkspaceId, workAttemptId, workItemId);
      }
      const changed = this.db
        .prepare(
          "UPDATE work_items SET active_work_attempt_id=?,status='running',state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND state_revision=?",
        )
        .run(workAttemptId, now, workItemId, expectedRevision);
      if (changed.changes !== 1) throw new Error("STALE_WORK_REVISION");
      this.event(
        workItemId,
        workAttemptId,
        "work_attempt.created",
        JSON.stringify({
          sequence,
          reason: input.reason,
          originWorkAttemptId: input.parentWorkAttemptId?.trim() || null,
          createdBy: optionalText(input.createdBy, 200),
        }),
        now,
      );
      if (input.reason === "human_rework" || input.reason === "review_rework") {
        this.event(
          workItemId,
          workAttemptId,
          "rework.started",
          JSON.stringify({
            reason: input.reason,
            originWorkAttemptId: input.parentWorkAttemptId?.trim() || null,
            createdBy: optionalText(input.createdBy, 200),
          }),
          now,
        );
      }
      const row = this.db.prepare("SELECT * FROM work_attempts WHERE work_attempt_id=?").get(workAttemptId) as Row;
      this.db.exec("COMMIT");
      return this.fromAttemptRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getWorkAttempt(workAttemptId: string): WorkAttemptRecord {
    const row = this.db.prepare("SELECT * FROM work_attempts WHERE work_attempt_id=?").get(workAttemptId) as
      Row | undefined;
    if (!row) throw new Error("WORK_ATTEMPT_NOT_FOUND");
    return this.fromAttemptRow(row);
  }

  bindAttemptDispatch(
    workAttemptId: string,
    binding: Record<string, unknown>,
    expectedConfigVersion: number,
  ): WorkAttemptRecord {
    const current = this.getWorkAttempt(workAttemptId);
    if (current.deploymentConfigVersion !== expectedConfigVersion) throw new Error("STALE_DEPLOYMENT_CONFIG");
    if (current.dispatchBinding) return current;
    this.db
      .prepare(
        "UPDATE work_attempts SET dispatch_binding_json=? WHERE work_attempt_id=? AND dispatch_binding_json IS NULL",
      )
      .run(JSON.stringify(binding), workAttemptId);
    return this.getWorkAttempt(workAttemptId);
  }

  getAttemptByTask(taskId: string): WorkAttemptRecord | null {
    const direct = this.db
      .prepare("SELECT * FROM work_attempts WHERE task_id=? OR review_task_id=?")
      .get(taskId, taskId) as Row | undefined;
    if (direct) return this.fromAttemptRow(direct);
    const hasExpertTasks = this.db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='expert_tasks'")
      .get() as Row | undefined;
    if (!hasExpertTasks) return null;
    const linked = this.db
      .prepare(
        "SELECT a.* FROM work_attempts AS a JOIN expert_tasks AS t ON t.work_attempt_id=a.work_attempt_id WHERE t.task_id=? LIMIT 1",
      )
      .get(taskId) as Row | undefined;
    return linked ? this.fromAttemptRow(linked) : null;
  }
  getActiveAttempt(workItemId: string): WorkAttemptRecord | null {
    const row = this.db
      .prepare("SELECT * FROM work_attempts WHERE work_item_id=? AND status='active'")
      .get(workItemId) as Row | undefined;
    return row ? this.fromAttemptRow(row) : null;
  }

  listAttempts(workItemId: string): WorkAttemptRecord[] {
    return (
      this.db.prepare("SELECT * FROM work_attempts WHERE work_item_id=? ORDER BY sequence").all(workItemId) as Row[]
    ).map((row) => this.fromAttemptRow(row));
  }

  linkAttemptTask(workAttemptId: string, taskId: string): WorkAttemptRecord {
    const normalizedTaskId = requiredText(taskId, 200);
    if (!normalizedTaskId) throw new Error("INVALID_TASK_LINK");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getWorkAttempt(workAttemptId);
      if (current.taskId && current.taskId !== normalizedTaskId) throw new Error("WORK_ATTEMPT_TASK_CONFLICT");
      this.db
        .prepare("UPDATE work_attempts SET task_id=COALESCE(task_id,?) WHERE work_attempt_id=?")
        .run(normalizedTaskId, workAttemptId);
      const row = this.db.prepare("SELECT * FROM work_attempts WHERE work_attempt_id=?").get(workAttemptId) as Row;
      this.db.exec("COMMIT");
      return this.fromAttemptRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  linkAttemptReviewTask(workAttemptId: string, taskId: string): WorkAttemptRecord {
    const normalizedTaskId = requiredText(taskId, 200);
    if (!normalizedTaskId) throw new Error("INVALID_TASK_LINK");
    const current = this.getWorkAttempt(workAttemptId);
    if (current.reviewTaskId && current.reviewTaskId !== normalizedTaskId)
      throw new Error("WORK_ATTEMPT_REVIEW_TASK_CONFLICT");
    this.db
      .prepare("UPDATE work_attempts SET review_task_id=COALESCE(review_task_id,?) WHERE work_attempt_id=?")
      .run(normalizedTaskId, workAttemptId);
    return this.getWorkAttempt(workAttemptId);
  }

  private findPreviousFrozenWorkspace(workItemId: string, workAttemptId: string) {
    return this.db
      .prepare(
        `SELECT w.workspace_key, w.work_attempt_id, w.path, w.owner_worker_id,
      w.permission_model, w.owner_uid, w.owner_gid
      FROM work_workspaces w JOIN work_attempts a ON a.work_attempt_id=w.work_attempt_id
      WHERE w.work_item_id=? AND w.base_commit_frozen_json IS NOT NULL
      AND a.sequence < (SELECT sequence FROM work_attempts WHERE work_attempt_id=?)
      ORDER BY a.sequence DESC LIMIT 1`,
      )
      .get(workItemId, workAttemptId) as
      | {
          workspace_key: string;
          work_attempt_id: string;
          path: string | null;
          owner_worker_id: string | null;
          permission_model: WorkspacePermissionModel;
          owner_uid: number | null;
          owner_gid: number | null;
        }
      | undefined;
  }

  ensureWorkspace(
    workItemId: string,
    workAttemptId: string,
    input: {
      resourceKey?: string;
      repositoryId?: string;
      repositoryUrl?: string;
      branch?: string;
      baseCommit?: string;
      cleanupPolicy?: "on_terminal" | "retain";
      ownership?: "platform-managed" | "external";
    },
    now = Date.now(),
  ): WorkspaceRecord {
    const attempt = this.getWorkAttempt(workAttemptId);
    const binding = attempt.dispatchBinding as
      | {
          workspaceExecution?: { kind?: string };
          workspaceAuthorization?: unknown;
          deploymentSnapshot?: { executor?: { environment?: { kind?: string } } };
        }
      | null
      | undefined;
    const ownership: "platform-managed" | "external" =
      input.ownership ??
      (binding?.workspaceExecution?.kind === "ssh-target" || binding?.workspaceAuthorization !== undefined
        ? "external"
        : "platform-managed");
    const cleanupPolicy = input.cleanupPolicy ?? (ownership === "external" ? "retain" : "on_terminal");
    const resourceKey = requiredText(input.resourceKey ?? "workspace", 200);
    if (!resourceKey) throw new Error("INVALID_WORKSPACE_RESOURCE");
    const work = this.getWorkInternal(workItemId);
    const repositoryId =
      optionalText(input.repositoryId, 200) ??
      (resourceKey.startsWith("repo:")
        ? requiredText(resourceKey.slice("repo:".length), 200)
        : resourceKey === "workspace"
          ? work.repositoryId
          : null);
    if (attempt.workItemId !== workItemId) throw new Error("WORKSPACE_ATTEMPT_MISMATCH");
    const existing = this.db
      .prepare("SELECT * FROM work_workspaces WHERE work_attempt_id=? AND resource_key=?")
      .get(workAttemptId, resourceKey) as Row | undefined;
    if (existing) {
      const existingCleanupPolicy = String(existing.cleanup_policy);
      const cleanupPolicyMatches =
        existingCleanupPolicy === cleanupPolicy ||
        (existingCleanupPolicy === "retain" && String(existing.ownership ?? "platform-managed") === "external");
      if (
        (existing.repository_id ?? null) !== repositoryId ||
        (existing.repository_url ?? null) !== (input.repositoryUrl?.trim() || null) ||
        (existing.branch ?? null) !== (input.branch?.trim() || null) ||
        (input.baseCommit !== undefined && (existing.base_commit ?? null) !== (input.baseCommit.trim() || null)) ||
        !cleanupPolicyMatches
      ) {
        throw new Error("WORKSPACE_IDENTITY_CONFLICT");
      }
      return this.fromWorkspaceRow(existing);
    }

    const workspaceId = randomUUID();
    const workspaceKey =
      resourceKey === "workspace"
        ? "work-" + workItemId.toLowerCase() + "-a" + String(attempt.sequence)
        : "work-" +
          workItemId.toLowerCase() +
          "-a" +
          String(attempt.sequence) +
          "-r" +
          stableDigest(resourceKey).slice(0, 12);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT INTO work_workspaces(workspace_id,workspace_key,work_item_id,work_attempt_id,resource_key,repository_id,repository_url,branch,base_commit,state,cleanup_policy,ownership,created_at,last_used_at) VALUES(?,?,?,?,?,?,?,?,?,'allocating',?,?,?,?)",
        )
        .run(
          workspaceId,
          workspaceKey,
          workItemId,
          workAttemptId,
          resourceKey,
          repositoryId,
          input.repositoryUrl?.trim() || null,
          input.branch?.trim() || null,
          input.baseCommit?.trim() || null,
          cleanupPolicy,
          ownership,
          now,
          now,
        );
      const isDockerAttempt =
        binding?.workspaceAuthorization &&
        (binding.workspaceExecution?.kind ?? binding.deploymentSnapshot?.executor?.environment?.kind) !== "ssh-target";
      const previous = isDockerAttempt ? this.findPreviousFrozenWorkspace(workItemId, workAttemptId) : undefined;
      if (previous?.owner_worker_id) {
        this.db
          .prepare(
            "UPDATE work_workspaces SET owner_worker_id=?,permission_model=?,owner_uid=?,owner_gid=? WHERE workspace_id=?",
          )
          .run(
            previous.owner_worker_id,
            previous.permission_model,
            previous.owner_uid,
            previous.owner_gid,
            workspaceId,
          );
      }
      if (resourceKey === "workspace") {
        this.db
          .prepare(
            "UPDATE work_attempts SET workspace_id=CASE WHEN ? THEN ? ELSE COALESCE(workspace_id,?) END WHERE work_attempt_id=? AND work_item_id=?",
          )
          .run(isDockerAttempt ? 1 : 0, workspaceId, workspaceId, workAttemptId, workItemId);
      }
      const row = this.db.prepare("SELECT * FROM work_workspaces WHERE workspace_id=?").get(workspaceId) as Row;
      this.db.exec("COMMIT");
      return this.fromWorkspaceRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getWorkspaceForTask(taskId: string): WorkspaceRecord | null {
    const task = this.db
      .prepare("SELECT work_item_id,work_attempt_id,workspace_key FROM expert_tasks WHERE task_id=?")
      .get(taskId) as Row | undefined;
    if (!task) return null;
    const workItemId = String(task.work_item_id ?? "");
    const workspaceKey = String(task.workspace_key ?? "");
    let attemptId = String(task.work_attempt_id ?? "");
    if (!workItemId || !workspaceKey || !attemptId) return null;
    const visited = new Set<string>();
    while (attemptId && !visited.has(attemptId)) {
      visited.add(attemptId);
      const workspace = this.db
        .prepare(
          "SELECT workspace_id FROM work_workspaces WHERE work_item_id=? AND work_attempt_id=? AND workspace_key=?",
        )
        .get(workItemId, attemptId, workspaceKey) as Row | undefined;
      if (workspace) return this.getWorkspace(String(workspace.workspace_id));
      const attempt = this.db
        .prepare("SELECT parent_work_attempt_id FROM work_attempts WHERE work_item_id=? AND work_attempt_id=?")
        .get(workItemId, attemptId) as Row | undefined;
      attemptId = String(attempt?.parent_work_attempt_id ?? "");
    }
    return null;
  }

  getWorkspaceForResource(
    workAttemptId: string,
    resourceKey = "workspace",
    snapshotHint?: { workItemId: string; revision: number; snapshot: RequirementSnapshot },
  ): WorkspaceRecord | null {
    const resource = requiredText(resourceKey, 200);
    if (!resource) throw new Error("INVALID_WORKSPACE_RESOURCE");
    let currentAttemptId = requiredText(workAttemptId, 200);
    if (!currentAttemptId) throw new Error("INVALID_WORK_ATTEMPT");
    const visited = new Set<string>();
    let expectedWorkItemId: string | null = null;
    let resourceAliases: string[] | null = null;
    while (currentAttemptId) {
      if (visited.has(currentAttemptId)) throw new Error("WORK_ATTEMPT_PARENT_CYCLE");
      visited.add(currentAttemptId);
      const attempt = this.db
        .prepare("SELECT work_item_id,parent_work_attempt_id FROM work_attempts WHERE work_attempt_id=?")
        .get(currentAttemptId) as Row | undefined;
      if (!attempt) throw new Error("WORK_ATTEMPT_NOT_FOUND");
      const workItemId = String(attempt.work_item_id);
      if (expectedWorkItemId === null) {
        expectedWorkItemId = workItemId;
        const work = this.getWorkInternal(workItemId);
        const requirementSnapshot =
          work.currentRequirementRevision > 0
            ? snapshotHint?.workItemId === workItemId && snapshotHint.revision === work.currentRequirementRevision
              ? snapshotHint.snapshot
              : this.getRequirementSnapshot(workItemId, work.currentRequirementRevision)
            : null;
        const primaryResource = dagPrimaryResourceIdentity(work, requirementSnapshot);
        resourceAliases =
          primaryResource && resource === "workspace"
            ? [resource, primaryResource]
            : primaryResource && resource === primaryResource
              ? [resource, "workspace"]
              : [resource];
      } else if (expectedWorkItemId !== workItemId) {
        throw new Error("WORK_ATTEMPT_PARENT_MISMATCH");
      }
      for (const candidate of resourceAliases ?? [resource]) {
        const row = this.db
          .prepare("SELECT * FROM work_workspaces WHERE work_attempt_id=? AND resource_key=?")
          .get(currentAttemptId, candidate) as Row | undefined;
        if (row) return this.fromWorkspaceRow(row);
      }
      currentAttemptId = attempt.parent_work_attempt_id == null ? "" : String(attempt.parent_work_attempt_id);
    }
    return null;
  }

  getWorkspaceByKey(workspaceKey: string): WorkspaceRecord {
    const key = requiredText(workspaceKey, 200);
    if (!key) throw new Error("INVALID_WORKSPACE_KEY");
    const row = this.db.prepare("SELECT * FROM work_workspaces WHERE workspace_key=?").get(key) as Row | undefined;
    if (!row) throw new Error("WORKSPACE_NOT_FOUND");
    return this.fromWorkspaceRow(row);
  }
  private recordWorkspaceExecutionEnvironmentRevision(
    workspaceId: string,
    revision: number,
    imageRef: string,
    imageDigest: string,
    identity: string,
    now: number,
  ): boolean {
    const existing = this.db
      .prepare(
        "SELECT image_ref,image_digest,identity FROM work_workspace_environment_revisions WHERE workspace_id=? AND revision=?",
      )
      .get(workspaceId, revision) as Row | undefined;
    if (existing) {
      if (
        String(existing.image_ref) !== imageRef ||
        String(existing.image_digest) !== imageDigest ||
        String(existing.identity) !== identity
      ) {
        throw new Error("EXECUTION_ENVIRONMENT_REVISION_CONFLICT");
      }
      return false;
    }
    this.db
      .prepare(
        "INSERT INTO work_workspace_environment_revisions(workspace_id,revision,image_ref,image_digest,identity,created_at) VALUES(?,?,?,?,?,?)",
      )
      .run(workspaceId, revision, imageRef, imageDigest, identity, now);
    return true;
  }

  bindWorkspaceExecutionEnvironmentBase(
    workspaceId: string,
    workerId: string,
    imageRefInput: string,
    imageDigestInput: string,
    now = Date.now(),
  ): WorkspaceExecutionEnvironmentRecord {
    const normalizedWorker = requiredText(workerId, 200);
    const imageRef = requiredText(imageRefInput, 500);
    const imageDigest = imageDigestInput.trim().toLowerCase();
    if (!normalizedWorker || !imageRef || !/^sha256:[a-f0-9]{64}$/.test(imageDigest)) {
      throw new Error("INVALID_EXECUTION_ENVIRONMENT_BASE");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM work_workspaces WHERE workspace_id=?").get(workspaceId) as
        Row | undefined;
      if (!row) throw new Error("WORKSPACE_NOT_FOUND");
      if (String(row.owner_worker_id ?? "") !== normalizedWorker) {
        throw new Error("EXECUTION_ENVIRONMENT_OWNER_MISMATCH");
      }
      if (
        (row.environment_base_image != null && String(row.environment_base_image) !== imageRef) ||
        (row.environment_base_digest != null && String(row.environment_base_digest).toLowerCase() !== imageDigest)
      ) {
        throw new Error("EXECUTION_ENVIRONMENT_BASE_MISMATCH");
      }
      const workspaceKey = String(row.workspace_key);
      const identity = "workspace:" + workspaceKey + "|rev:0|image:" + imageDigest;
      this.db
        .prepare(
          "UPDATE work_workspaces SET environment_base_image=COALESCE(environment_base_image,?),environment_base_digest=COALESCE(environment_base_digest,?),last_used_at=? WHERE workspace_id=? AND owner_worker_id=?",
        )
        .run(imageRef, imageDigest, now, workspaceId, normalizedWorker);
      const inserted = this.recordWorkspaceExecutionEnvironmentRevision(
        workspaceId,
        0,
        imageRef,
        imageDigest,
        identity,
        now,
      );
      if (inserted) {
        this.event(
          String(row.work_item_id),
          String(row.work_attempt_id),
          "environment.base.verified",
          JSON.stringify({ workspaceId, imageRef, imageDigest, identity }),
          now,
        );
      }
      this.db.exec("COMMIT");
      return this.getWorkspaceExecutionEnvironment(workspaceId);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getWorkspaceExecutionEnvironment(workspaceId: string): WorkspaceExecutionEnvironmentRecord {
    const workspace = this.getWorkspace(workspaceId);
    return {
      workspaceId: workspace.workspaceId,
      workspaceKey: workspace.workspaceKey,
      workItemId: workspace.workItemId,
      resourceKey: workspace.resourceKey,
      ownerWorkerId: workspace.ownerWorkerId,
      revision: workspace.environmentRevision,
      baseImageRef: workspace.environmentBaseImageRef,
      baseImageDigest: workspace.environmentBaseImageDigest,
      imageRef: workspace.environmentImage,
      imageDigest: workspace.environmentImageDigest,
      identity: workspace.environmentIdentity,
      packages: [...workspace.environmentPackages],
      updatedAt: workspace.environmentUpdatedAt,
      mutationFailure:
        workspace.environmentFailureRevision === null ||
        !workspace.environmentFailureCode ||
        workspace.environmentFailureAt === null
          ? null
          : {
              revision: workspace.environmentFailureRevision,
              errorCode: workspace.environmentFailureCode,
              at: workspace.environmentFailureAt,
            },
    };
  }

  acquireWorkspaceExecutionEnvironmentMutation(
    workspaceId: string,
    workerId: string,
    runId: string,
    taskFencing: number,
    expectedRevision: number,
    now = Date.now(),
    leaseMs = 120_000,
  ): WorkspaceExecutionEnvironmentRecord {
    const normalizedWorker = requiredText(workerId, 200);
    const normalizedRun = requiredText(runId, 200);
    if (
      !normalizedWorker ||
      !normalizedRun ||
      !Number.isSafeInteger(taskFencing) ||
      taskFencing < 1 ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0 ||
      !Number.isFinite(leaseMs) ||
      leaseMs <= 0
    ) {
      throw new Error("INVALID_EXECUTION_ENVIRONMENT_LEASE");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM work_workspaces WHERE workspace_id=?").get(workspaceId) as
        Row | undefined;
      if (!row) throw new Error("WORKSPACE_NOT_FOUND");
      if (String(row.owner_worker_id ?? "") !== normalizedWorker) {
        throw new Error("EXECUTION_ENVIRONMENT_OWNER_MISMATCH");
      }
      const currentRevision = Number(row.environment_revision ?? 0);
      if (currentRevision !== expectedRevision) throw new Error("STALE_EXECUTION_ENVIRONMENT");
      const leaseUntil = row.environment_lease_until == null ? 0 : Number(row.environment_lease_until);
      const sameLease =
        String(row.environment_lease_worker_id ?? "") === normalizedWorker &&
        String(row.environment_lease_run_id ?? "") === normalizedRun &&
        Number(row.environment_lease_task_fencing ?? 0) === taskFencing;
      if (leaseUntil >= now && !sameLease) throw new Error("EXECUTION_ENVIRONMENT_BUSY");
      const changed = this.db
        .prepare(
          "UPDATE work_workspaces SET environment_lease_worker_id=?,environment_lease_run_id=?,environment_lease_task_fencing=?,environment_lease_until=?,last_used_at=? WHERE workspace_id=? AND owner_worker_id=? AND environment_revision=?",
        )
        .run(
          normalizedWorker,
          normalizedRun,
          taskFencing,
          now + Math.floor(leaseMs),
          now,
          workspaceId,
          normalizedWorker,
          expectedRevision,
        );
      if (changed.changes !== 1) throw new Error("STALE_EXECUTION_ENVIRONMENT");
      if (!sameLease) {
        this.event(
          String(row.work_item_id),
          String(row.work_attempt_id),
          "environment.install.started",
          JSON.stringify({ workspaceId, expectedRevision, runId: normalizedRun }),
          now,
        );
      }
      this.db.exec("COMMIT");
      return this.getWorkspaceExecutionEnvironment(workspaceId);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  releaseWorkspaceExecutionEnvironmentMutation(
    workspaceId: string,
    workerId: string,
    runId: string,
    taskFencing: number,
    expectedRevision: number,
    now = Date.now(),
    errorCodeInput = "EXECUTION_ENVIRONMENT_INSTALL_FAILED",
  ): void {
    const normalizedWorker = requiredText(workerId, 200);
    const normalizedRun = requiredText(runId, 200);
    const normalizedErrorCode = /^[A-Z0-9_]{1,100}$/.test(errorCodeInput)
      ? errorCodeInput
      : "EXECUTION_ENVIRONMENT_INSTALL_FAILED";
    if (
      !normalizedWorker ||
      !normalizedRun ||
      !Number.isSafeInteger(taskFencing) ||
      taskFencing < 1 ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0
    ) {
      throw new Error("INVALID_EXECUTION_ENVIRONMENT_LEASE");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM work_workspaces WHERE workspace_id=?").get(workspaceId) as
        Row | undefined;
      if (!row) throw new Error("WORKSPACE_NOT_FOUND");
      if (
        String(row.environment_lease_worker_id ?? "") !== normalizedWorker ||
        String(row.environment_lease_run_id ?? "") !== normalizedRun ||
        Number(row.environment_lease_task_fencing ?? 0) !== taskFencing ||
        Number(row.environment_revision ?? 0) !== expectedRevision
      ) {
        throw new Error("STALE_EXECUTION_ENVIRONMENT_LEASE");
      }
      this.db
        .prepare(
          "UPDATE work_workspaces SET environment_failure_revision=?,environment_failure_code=?,environment_failure_at=?,environment_lease_worker_id=NULL,environment_lease_run_id=NULL,environment_lease_task_fencing=NULL,environment_lease_until=NULL,last_used_at=? WHERE workspace_id=?",
        )
        .run(expectedRevision, normalizedErrorCode, now, now, workspaceId);
      this.event(
        String(row.work_item_id),
        String(row.work_attempt_id),
        "environment.install.failed",
        JSON.stringify({ workspaceId, expectedRevision, runId: normalizedRun }),
        now,
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  advanceWorkspaceExecutionEnvironment(
    workspaceId: string,
    workerId: string,
    expectedRevision: number,
    input: {
      baseImageRef: string;
      baseImageDigest: string;
      imageRef: string;
      imageDigest: string;
      packages: readonly string[];
    },
    now = Date.now(),
    lease?: { runId: string; taskFencing: number },
  ): WorkspaceExecutionEnvironmentRecord {
    const normalizedWorker = requiredText(workerId, 200);
    const baseImageRef = requiredText(input.baseImageRef, 500);
    const imageRef = requiredText(input.imageRef, 500);
    const baseImageDigest = input.baseImageDigest.trim();
    const imageDigest = input.imageDigest.trim();
    if (
      !normalizedWorker ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0 ||
      !baseImageRef ||
      !imageRef ||
      !/^sha256:[a-f0-9]{64}$/.test(baseImageDigest) ||
      !/^sha256:[a-f0-9]{64}$/.test(imageDigest) ||
      input.packages.length > MAX_EXECUTION_ENVIRONMENT_PACKAGES
    ) {
      throw new Error("INVALID_EXECUTION_ENVIRONMENT");
    }
    const requestedPackages = input.packages.map((item) => item.trim());
    if (requestedPackages.some((item) => !/^[a-z0-9][a-z0-9+.-]{0,127}(?::[a-z0-9][a-z0-9-]{0,31})?$/.test(item))) {
      throw new Error("INVALID_EXECUTION_ENVIRONMENT");
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM work_workspaces WHERE workspace_id=?").get(workspaceId) as
        Row | undefined;
      if (!row) throw new Error("WORKSPACE_NOT_FOUND");
      const ownerWorkerId = row.owner_worker_id == null ? null : String(row.owner_worker_id);
      if (!ownerWorkerId || ownerWorkerId !== normalizedWorker) {
        throw new Error("EXECUTION_ENVIRONMENT_OWNER_MISMATCH");
      }
      const currentRevision = Number(row.environment_revision ?? 0);
      const workspaceKey = String(row.workspace_key);
      const replayIdentity = `workspace:${workspaceKey}|rev:${expectedRevision + 1}|image:${imageDigest}`;
      if (
        currentRevision === expectedRevision + 1 &&
        String(row.environment_image ?? "") === imageRef &&
        String(row.environment_image_digest ?? "") === imageDigest &&
        String(row.environment_identity ?? "") === replayIdentity &&
        String(row.environment_base_image ?? "") === baseImageRef
      ) {
        const baseIdentity = "workspace:" + String(row.workspace_key) + "|rev:0|image:" + baseImageDigest;
        this.recordWorkspaceExecutionEnvironmentRevision(
          workspaceId,
          0,
          baseImageRef,
          baseImageDigest,
          baseIdentity,
          now,
        );
        this.recordWorkspaceExecutionEnvironmentRevision(
          workspaceId,
          currentRevision,
          imageRef,
          imageDigest,
          replayIdentity,
          now,
        );
        this.db.exec("COMMIT");
        return this.getWorkspaceExecutionEnvironment(workspaceId);
      }
      if (currentRevision !== expectedRevision) throw new Error("STALE_EXECUTION_ENVIRONMENT");
      const workItemEnvironmentRows = this.db
        .prepare(
          "SELECT workspace_id,environment_revision,environment_packages_json FROM work_workspaces WHERE work_item_id=?",
        )
        .all(String(row.work_item_id)) as Array<{
        workspace_id: string;
        environment_revision: number;
        environment_packages_json: string;
      }>;
      const workItemRevisionCount = workItemEnvironmentRows.reduce(
        (total, environmentRow) => total + Number(environmentRow.environment_revision ?? 0),
        0,
      );
      if (workItemRevisionCount >= MAX_EXECUTION_ENVIRONMENT_REVISIONS) {
        throw new Error("EXECUTION_ENVIRONMENT_QUOTA_EXCEEDED");
      }
      const workItemPackages = new Set<string>();
      for (const environmentRow of workItemEnvironmentRows) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(environmentRow.environment_packages_json ?? "[]"));
        } catch {
          throw new Error("EXECUTION_ENVIRONMENT_STATE_INVALID");
        }
        if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
          throw new Error("EXECUTION_ENVIRONMENT_STATE_INVALID");
        }
        for (const item of parsed) workItemPackages.add(item);
      }
      for (const item of requestedPackages) workItemPackages.add(item);
      if (workItemPackages.size > MAX_EXECUTION_ENVIRONMENT_PACKAGES) {
        throw new Error("EXECUTION_ENVIRONMENT_QUOTA_EXCEEDED");
      }
      if (lease) {
        if (
          String(row.environment_lease_worker_id ?? "") !== normalizedWorker ||
          String(row.environment_lease_run_id ?? "") !== lease.runId ||
          Number(row.environment_lease_task_fencing ?? 0) !== lease.taskFencing ||
          Number(row.environment_lease_until ?? 0) < now
        ) {
          throw new Error("STALE_EXECUTION_ENVIRONMENT_LEASE");
        }
      }
      const currentBaseImage = row.environment_base_image == null ? null : String(row.environment_base_image);
      const currentBaseDigest = row.environment_base_digest == null ? null : String(row.environment_base_digest);
      if (currentBaseImage !== null && currentBaseImage !== baseImageRef) {
        throw new Error("EXECUTION_ENVIRONMENT_BASE_MISMATCH");
      }
      // The base digest is immutable once the WorkItem/resource environment lineage is created.
      // A mutable local tag may be rebuilt while an older WorkItem still owns rN; later mutations
      // therefore keep the persisted lineage digest instead of adopting the tag's new digest.
      const lineageBaseImageRef = currentBaseImage ?? baseImageRef;
      const lineageBaseImageDigest = currentBaseDigest ?? baseImageDigest;
      let previousPackages: string[] = [];
      try {
        const parsed = JSON.parse(String(row.environment_packages_json ?? "[]"));
        if (Array.isArray(parsed)) previousPackages = parsed.filter((item): item is string => typeof item === "string");
      } catch {
        throw new Error("EXECUTION_ENVIRONMENT_STATE_INVALID");
      }
      const packages = [...new Set([...previousPackages, ...requestedPackages])];
      const revision = currentRevision + 1;
      const identity = `workspace:${workspaceKey}|rev:${revision}|image:${imageDigest}`;
      const changed = this.db
        .prepare(
          "UPDATE work_workspaces SET environment_revision=?,environment_base_image=COALESCE(environment_base_image,?),environment_base_digest=COALESCE(environment_base_digest,?),environment_image=?,environment_image_digest=?,environment_identity=?,environment_packages_json=?,environment_updated_at=?,environment_failure_revision=NULL,environment_failure_code=NULL,environment_failure_at=NULL,last_used_at=?,environment_lease_worker_id=CASE WHEN ? THEN NULL ELSE environment_lease_worker_id END,environment_lease_run_id=CASE WHEN ? THEN NULL ELSE environment_lease_run_id END,environment_lease_task_fencing=CASE WHEN ? THEN NULL ELSE environment_lease_task_fencing END,environment_lease_until=CASE WHEN ? THEN NULL ELSE environment_lease_until END WHERE workspace_id=? AND owner_worker_id=? AND environment_revision=?",
        )
        .run(
          revision,
          lineageBaseImageRef,
          lineageBaseImageDigest,
          imageRef,
          imageDigest,
          identity,
          JSON.stringify(packages),
          now,
          now,
          lease ? 1 : 0,
          lease ? 1 : 0,
          lease ? 1 : 0,
          lease ? 1 : 0,
          workspaceId,
          normalizedWorker,
          expectedRevision,
        );
      if (changed.changes !== 1) throw new Error("STALE_EXECUTION_ENVIRONMENT");
      const baseIdentity = `workspace:${workspaceKey}|rev:0|image:${lineageBaseImageDigest}`;
      this.recordWorkspaceExecutionEnvironmentRevision(
        workspaceId,
        0,
        lineageBaseImageRef,
        lineageBaseImageDigest,
        baseIdentity,
        now,
      );
      this.recordWorkspaceExecutionEnvironmentRevision(workspaceId, revision, imageRef, imageDigest, identity, now);
      const prefix = `workspace:${workspaceKey}|rev:`;
      const stale = this.db
        .prepare(
          "UPDATE work_evidence SET stale=1 WHERE work_item_id=? AND stale=0 AND source<>'agent_reported' AND environment_identity<>? AND substr(environment_identity,1,?)=?",
        )
        .run(String(row.work_item_id), identity, prefix.length, prefix);
      if (stale.changes > 0) {
        this.event(
          String(row.work_item_id),
          String(row.work_attempt_id),
          "evidence.staled",
          JSON.stringify({
            count: stale.changes,
            reason: "environment_revision_changed",
            environmentIdentity: identity,
          }),
          now,
        );
      }
      this.event(
        String(row.work_item_id),
        String(row.work_attempt_id),
        "environment.snapshot.created",
        JSON.stringify({
          workspaceId,
          revision,
          imageDigest,
          packages: requestedPackages,
          runId: lease?.runId ?? null,
        }),
        now,
      );
      const updated = this.db.prepare("SELECT * FROM work_workspaces WHERE workspace_id=?").get(workspaceId) as Row;
      this.db.exec("COMMIT");
      const workspace = this.fromWorkspaceRow(updated);
      return {
        workspaceId: workspace.workspaceId,
        workspaceKey: workspace.workspaceKey,
        workItemId: workspace.workItemId,
        resourceKey: workspace.resourceKey,
        ownerWorkerId: workspace.ownerWorkerId,
        revision: workspace.environmentRevision,
        baseImageRef: workspace.environmentBaseImageRef,
        baseImageDigest: workspace.environmentBaseImageDigest,
        imageRef: workspace.environmentImage,
        imageDigest: workspace.environmentImageDigest,
        identity: workspace.environmentIdentity,
        packages: [...workspace.environmentPackages],
        updatedAt: workspace.environmentUpdatedAt,
        mutationFailure: null,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  requestTerminalWorkspaceCleanup(workItemId: string, now = Date.now()): WorkspaceRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM work_workspaces WHERE work_item_id=? ORDER BY created_at")
      .all(workItemId) as Row[];
    const result: WorkspaceRecord[] = [];
    for (const row of rows) {
      const workspace = this.fromWorkspaceRow(row);
      if (workspace.state === "removed") {
        result.push(workspace);
        continue;
      }
      const wsBinding = this.getWorkspaceExecutionBinding(workspace.workspaceKey);
      const isExternalWorkspace =
        wsBinding?.kind === "ssh-target" || Boolean(this.getWorkspaceBaseFreeze(workspace.workspaceKey));
      if (isExternalWorkspace) {
        if (workspace.ownerWorkerId) {
          this.db.exec("BEGIN IMMEDIATE");
          try {
            // SSH target workspaces NEVER delete user project directories (remove_workspace = 0 always)
            this.db
              .prepare(
                "INSERT INTO work_workspace_cleanup_requests(workspace_id,workspace_key,owner_worker_id,status,remove_workspace,created_at,updated_at) VALUES(?,?,?,'pending',0,?,?) ON CONFLICT(workspace_id) DO UPDATE SET owner_worker_id=excluded.owner_worker_id,remove_workspace=0,status=CASE WHEN work_workspace_cleanup_requests.status='succeeded' THEN 'succeeded' ELSE 'pending' END,lease_until=NULL,error_code=NULL,updated_at=excluded.updated_at",
              )
              .run(workspace.workspaceId, workspace.workspaceKey, workspace.ownerWorkerId, now, now);
            this.db
              .prepare("UPDATE work_workspaces SET state='retained',last_used_at=? WHERE workspace_id=?")
              .run(now, workspace.workspaceId);
            this.db.exec("COMMIT");
          } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
          }
        } else {
          this.db
            .prepare("UPDATE work_workspaces SET state='retained',last_used_at=? WHERE workspace_id=?")
            .run(now, workspace.workspaceId);
        }
      } else if (workspace.cleanupPolicy === "retain") {
        if (workspace.environmentRevision > 0 && workspace.ownerWorkerId && workspace.path) {
          this.db.exec("BEGIN IMMEDIATE");
          try {
            this.db
              .prepare(
                "INSERT INTO work_workspace_cleanup_requests(workspace_id,workspace_key,owner_worker_id,status,remove_workspace,created_at,updated_at) VALUES(?,?,?,'pending',0,?,?) ON CONFLICT(workspace_id) DO UPDATE SET owner_worker_id=excluded.owner_worker_id,remove_workspace=0,status=CASE WHEN work_workspace_cleanup_requests.status='succeeded' THEN 'succeeded' ELSE 'pending' END,lease_until=NULL,error_code=NULL,updated_at=excluded.updated_at",
              )
              .run(workspace.workspaceId, workspace.workspaceKey, workspace.ownerWorkerId, now, now);
            this.db
              .prepare("UPDATE work_workspaces SET state='retained',last_used_at=? WHERE workspace_id=?")
              .run(now, workspace.workspaceId);
            this.db.exec("COMMIT");
          } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
          }
        } else {
          this.db
            .prepare("UPDATE work_workspaces SET state='retained',last_used_at=? WHERE workspace_id=?")
            .run(now, workspace.workspaceId);
        }
      } else if (workspace.ownerWorkerId && workspace.path) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          this.db
            .prepare(
              "INSERT INTO work_workspace_cleanup_requests(workspace_id,workspace_key,owner_worker_id,status,remove_workspace,created_at,updated_at) VALUES(?,?,?,'pending',1,?,?) ON CONFLICT(workspace_id) DO UPDATE SET owner_worker_id=excluded.owner_worker_id,remove_workspace=1,status=CASE WHEN work_workspace_cleanup_requests.status='succeeded' THEN 'succeeded' ELSE 'pending' END,lease_until=NULL,error_code=NULL,updated_at=excluded.updated_at",
            )
            .run(workspace.workspaceId, workspace.workspaceKey, workspace.ownerWorkerId, now, now);
          this.db
            .prepare(
              "UPDATE work_workspaces SET state=CASE WHEN state='removed' THEN 'removed' ELSE 'cleaning' END,last_used_at=? WHERE workspace_id=?",
            )
            .run(now, workspace.workspaceId);
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      } else {
        this.db
          .prepare("UPDATE work_workspaces SET state='failed',last_used_at=? WHERE workspace_id=?")
          .run(now, workspace.workspaceId);
      }
      result.push(this.getWorkspace(workspace.workspaceId));
    }
    return result;
  }

  claimWorkspaceCleanup(workerId: string, now = Date.now(), leaseMs = 30_000): WorkspaceCleanupClaim | null {
    const normalizedWorker = requiredText(workerId, 200);
    if (!normalizedWorker || !Number.isFinite(leaseMs) || leaseMs <= 0) throw new Error("INVALID_WORKSPACE_CLEANUP");
    const hasLeaseTable = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_target_leases'").get(),
    );
    const hasPublicationsTable = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_publications'").get(),
    );
    const runLeaseFilterSql = hasLeaseTable
      ? " AND NOT EXISTS (" +
        "SELECT 1 FROM execution_target_leases AS etl " +
        "WHERE etl.target_ref = json_extract(COALESCE(r.execution_environment_json, w.execution_environment_json),'$.targetRef') " +
        "AND json_extract(COALESCE(r.execution_environment_json, w.execution_environment_json),'$.kind') = 'ssh-target' " +
        "AND (" +
        "etl.quarantined = 1 OR (" +
        "etl.work_item_id IS NOT NULL AND etl.lease_until IS NOT NULL " +
        "AND NOT (etl.work_item_id = w.work_item_id AND etl.worker_id = ? AND etl.lease_until > ?)" +
        ")" +
        ")" +
        ")"
      : "";
    const wsLeaseFilterSql = hasLeaseTable
      ? " AND NOT EXISTS (" +
        "SELECT 1 FROM execution_target_leases AS etl " +
        "WHERE etl.target_ref = json_extract(w.execution_environment_json,'$.targetRef') " +
        "AND json_extract(w.execution_environment_json,'$.kind') = 'ssh-target' " +
        "AND (" +
        "etl.quarantined = 1 OR (" +
        "etl.work_item_id IS NOT NULL AND etl.lease_until IS NOT NULL " +
        "AND NOT (etl.work_item_id = w.work_item_id AND etl.worker_id = ? AND etl.lease_until > ?)" +
        ")" +
        ")" +
        ")"
      : "";
    const wsNoPendingRunsSql =
      " AND NOT EXISTS (SELECT 1 FROM work_run_cleanup_requests rc WHERE rc.workspace_id = r.workspace_id AND rc.status IN ('active','pending','running'))";
    const wsNoActivePubSql = hasPublicationsTable
      ? " AND NOT EXISTS (SELECT 1 FROM work_publications p WHERE p.workspace_id = r.workspace_id AND (p.state IN ('preparing','pushing') OR (p.state='blocked' AND p.last_error_code IN ('PUBLICATION_PUSH_OUTCOME_UNKNOWN','WORK_CANCELLED_OUTCOME_UNKNOWN'))))"
      : "";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Prioritize run-level cleanups first so per-run secrets are always reclaimed promptly
      const runParams = hasLeaseTable ? [normalizedWorker, now, normalizedWorker, now] : [normalizedWorker, now];
      const runRow = this.db
        .prepare(
          "SELECT r.*,w.permission_model,w.owner_uid,w.owner_gid,w.execution_environment_json AS ws_env_json FROM work_run_cleanup_requests r JOIN work_workspaces w ON w.workspace_id=r.workspace_id WHERE r.owner_worker_id=? AND (r.status='pending' OR (r.status='running' AND r.lease_until<?))" +
            runLeaseFilterSql +
            " ORDER BY r.created_at LIMIT 1",
        )
        .get(...runParams) as Row | undefined;
      if (runRow) {
        const fencing = Number(runRow.fencing) + 1;
        const leaseUntil = now + leaseMs;
        const changed = this.db
          .prepare(
            "UPDATE work_run_cleanup_requests SET status='running',lease_until=?,fencing=?,updated_at=? WHERE workspace_id=? AND run_id=? AND owner_worker_id=? AND fencing=?",
          )
          .run(
            leaseUntil,
            fencing,
            now,
            String(runRow.workspace_id),
            String(runRow.run_id),
            normalizedWorker,
            Number(runRow.fencing),
          );
        if (changed.changes !== 1) throw new Error("STALE_WORKSPACE_CLEANUP");
        const rawEnv = runRow.execution_environment_json ?? runRow.ws_env_json;
        const executionEnvironment = rawEnv ? (JSON.parse(String(rawEnv)) as WorkspaceExecutionBinding) : null;
        this.db.exec("COMMIT");
        return {
          workspaceId: String(runRow.workspace_id),
          workspaceKey: String(runRow.workspace_key),
          ownerWorkerId: normalizedWorker,
          permissionModel: String(runRow.permission_model ?? "shared-gid-v1") as WorkspacePermissionModel,
          ownerUid: runRow.owner_uid == null ? null : Number(runRow.owner_uid),
          ownerGid: runRow.owner_gid == null ? null : Number(runRow.owner_gid),
          fencing,
          removeWorkspace: false,
          executionEnvironment,
          scope: "run",
          runId: String(runRow.run_id),
          operationId: runRow.operation_id == null ? null : String(runRow.operation_id),
          managedTempDir: runRow.managed_temp_dir == null ? null : String(runRow.managed_temp_dir),
          leaseUntil,
        };
      }

      const wsParams = hasLeaseTable ? [normalizedWorker, now, normalizedWorker, now] : [normalizedWorker, now];
      const row = this.db
        .prepare(
          "SELECT r.*,w.permission_model,w.owner_uid,w.owner_gid,w.ownership,w.execution_environment_json FROM work_workspace_cleanup_requests r JOIN work_workspaces w ON w.workspace_id=r.workspace_id WHERE r.owner_worker_id=? AND (r.status='pending' OR (r.status='running' AND r.lease_until<?))" +
            wsNoPendingRunsSql +
            wsNoActivePubSql +
            wsLeaseFilterSql +
            " ORDER BY r.created_at LIMIT 1",
        )
        .get(...wsParams) as Row | undefined;
      if (!row) {
        this.db.exec("COMMIT");
        return null;
      }
      const fencing = Number(row.fencing) + 1;
      const leaseUntil = now + leaseMs;
      const changed = this.db
        .prepare(
          "UPDATE work_workspace_cleanup_requests SET status='running',lease_until=?,fencing=?,updated_at=? WHERE workspace_id=? AND owner_worker_id=? AND fencing=?",
        )
        .run(leaseUntil, fencing, now, String(row.workspace_id), normalizedWorker, Number(row.fencing));
      if (changed.changes !== 1) throw new Error("STALE_WORKSPACE_CLEANUP");
      const executionEnvironment = row.execution_environment_json
        ? (JSON.parse(String(row.execution_environment_json)) as WorkspaceExecutionBinding)
        : null;
      this.db.exec("COMMIT");
      return {
        workspaceId: String(row.workspace_id),
        workspaceKey: String(row.workspace_key),
        ownerWorkerId: normalizedWorker,
        permissionModel: String(row.permission_model ?? "shared-gid-v1") as WorkspacePermissionModel,
        ownerUid: row.owner_uid == null ? null : Number(row.owner_uid),
        ownerGid: row.owner_gid == null ? null : Number(row.owner_gid),
        fencing,
        removeWorkspace:
          String(row.ownership ?? "platform-managed") === "external" ||
          executionEnvironment?.kind === "ssh-target" ||
          Boolean(this.getWorkspaceBaseFreeze(String(row.workspace_key)))
            ? false
            : Number(row.remove_workspace ?? 1) !== 0,
        executionEnvironment,
        scope: "workspace",
        runId: null,
        leaseUntil,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  renewWorkspaceCleanupLease(
    workspaceId: string,
    workerId: string,
    fencing: number,
    scope: "workspace" | "run" = "workspace",
    runId?: string,
    now = Date.now(),
    leaseMs = 30_000,
  ): number {
    const normalizedWorker = requiredText(workerId, 200);
    if (
      !normalizedWorker ||
      !Number.isSafeInteger(fencing) ||
      fencing < 1 ||
      !Number.isFinite(leaseMs) ||
      leaseMs <= 0
    ) {
      throw new Error("INVALID_WORKSPACE_CLEANUP");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const nextLeaseUntil = now + leaseMs;
      if (scope === "run") {
        if (!runId?.trim()) throw new Error("INVALID_WORKSPACE_CLEANUP");
        const changed = this.db
          .prepare(
            "UPDATE work_run_cleanup_requests SET lease_until=?,updated_at=? WHERE workspace_id=? AND run_id=? AND owner_worker_id=? AND fencing=? AND status='running' AND lease_until>?",
          )
          .run(nextLeaseUntil, now, workspaceId, runId, normalizedWorker, fencing, now);
        if (changed.changes !== 1) throw new Error("STALE_WORKSPACE_CLEANUP");
      } else {
        const changed = this.db
          .prepare(
            "UPDATE work_workspace_cleanup_requests SET lease_until=?,updated_at=? WHERE workspace_id=? AND owner_worker_id=? AND fencing=? AND status='running' AND lease_until>?",
          )
          .run(nextLeaseUntil, now, workspaceId, normalizedWorker, fencing, now);
        if (changed.changes !== 1) throw new Error("STALE_WORKSPACE_CLEANUP");
      }
      this.db.exec("COMMIT");
      return nextLeaseUntil;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  completeWorkspaceCleanup(
    workspaceId: string,
    workerId: string,
    fencing: number,
    success: boolean,
    errorCode: string | null,
    now = Date.now(),
    scope: "workspace" | "run" = "workspace",
    runId?: string,
  ): WorkspaceRecord {
    const normalizedWorker = requiredText(workerId, 200);
    const normalizedError = errorCode?.trim() || null;
    if (!normalizedWorker || !Number.isSafeInteger(fencing) || fencing < 1)
      throw new Error("INVALID_WORKSPACE_CLEANUP");
    if (normalizedError && !/^[A-Z][A-Z0-9_]{0,79}$/.test(normalizedError))
      throw new Error("INVALID_WORKSPACE_CLEANUP");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (scope === "run") {
        if (!runId?.trim()) throw new Error("INVALID_WORKSPACE_CLEANUP");
        const changed = this.db
          .prepare(
            "UPDATE work_run_cleanup_requests SET status=?,lease_until=NULL,error_code=?,updated_at=? WHERE workspace_id=? AND run_id=? AND owner_worker_id=? AND fencing=? AND status='running' AND (lease_until IS NULL OR lease_until>=?)",
          )
          .run(
            success ? "succeeded" : "failed",
            success ? null : (normalizedError ?? "WORKSPACE_CLEANUP_FAILED"),
            now,
            workspaceId,
            runId,
            normalizedWorker,
            fencing,
            now,
          );
        if (changed.changes !== 1) throw new Error("STALE_WORKSPACE_CLEANUP");
        this.db.exec("COMMIT");
        return this.getWorkspace(workspaceId);
      }
      const changed = this.db
        .prepare(
          "UPDATE work_workspace_cleanup_requests SET status=?,lease_until=NULL,error_code=?,updated_at=? WHERE workspace_id=? AND owner_worker_id=? AND fencing=? AND status='running' AND (lease_until IS NULL OR lease_until>=?)",
        )
        .run(
          success ? "succeeded" : "failed",
          success ? null : (normalizedError ?? "WORKSPACE_CLEANUP_FAILED"),
          now,
          workspaceId,
          normalizedWorker,
          fencing,
          now,
        );
      if (changed.changes !== 1) throw new Error("STALE_WORKSPACE_CLEANUP");
      const request = this.db
        .prepare("SELECT remove_workspace FROM work_workspace_cleanup_requests WHERE workspace_id=?")
        .get(workspaceId) as { remove_workspace?: number } | undefined;
      const removeWorkspace = Number(request?.remove_workspace ?? 1) !== 0;
      this.db
        .prepare("UPDATE work_workspaces SET state=?,last_used_at=? WHERE workspace_id=?")
        .run(
          success ? (removeWorkspace ? "removed" : "retained") : removeWorkspace ? "failed" : "retained",
          now,
          workspaceId,
        );
      const row = this.db.prepare("SELECT * FROM work_workspaces WHERE workspace_id=?").get(workspaceId) as Row;
      this.db.exec("COMMIT");
      return this.fromWorkspaceRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  assignWorkspaceOwner(
    workspaceId: string,
    workerId: string,
    workspacePath: string,
    now = Date.now(),
    baseCommit?: string,
    identity?: { permissionModel: WorkspacePermissionModel; ownerUid: number | null; ownerGid: number | null },
  ): WorkspaceRecord {
    const normalizedWorker = requiredText(workerId, 200);
    if (!normalizedWorker || !path.isAbsolute(workspacePath) || workspacePath === path.parse(workspacePath).root) {
      throw new Error("INVALID_WORKSPACE_OWNER");
    }
    const normalizedCommit = baseCommit?.trim() || null;
    if (normalizedCommit && !/^[a-f0-9]{40,64}$/i.test(normalizedCommit)) throw new Error("INVALID_WORKSPACE_COMMIT");
    const permissionModel = identity?.permissionModel ?? "shared-gid-v1";
    const ownerUid = identity?.ownerUid ?? null;
    const ownerGid = identity?.ownerGid ?? null;
    if (
      permissionModel === "single-uid-v2" &&
      (!Number.isSafeInteger(ownerUid) ||
        !Number.isSafeInteger(ownerGid) ||
        Number(ownerUid) <= 0 ||
        Number(ownerGid) <= 0)
    ) {
      throw new Error("INVALID_WORKSPACE_OWNER_IDENTITY");
    }
    if (permissionModel === "shared-gid-v1" && (ownerUid !== null || ownerGid !== null)) {
      throw new Error("INVALID_WORKSPACE_OWNER_IDENTITY");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare("SELECT * FROM work_workspaces WHERE workspace_id=?").get(workspaceId) as
        Row | undefined;
      if (!current) throw new Error("WORKSPACE_NOT_FOUND");
      if (current.owner_worker_id && String(current.owner_worker_id) !== normalizedWorker) {
        throw new Error("WORKSPACE_OWNER_CONFLICT");
      }
      const currentState = String(current.state);
      const currentPermissionModel = String(current.permission_model ?? "shared-gid-v1") as WorkspacePermissionModel;
      const currentOwnerUid = current.owner_uid == null ? null : Number(current.owner_uid);
      const currentOwnerGid = current.owner_gid == null ? null : Number(current.owner_gid);
      if (
        currentState !== "allocating" &&
        (currentPermissionModel !== permissionModel || currentOwnerUid !== ownerUid || currentOwnerGid !== ownerGid)
      ) {
        throw new Error("WORKSPACE_IDENTITY_CONFLICT");
      }
      this.db
        .prepare(
          "UPDATE work_workspaces SET owner_worker_id=?,permission_model=?,owner_uid=?,owner_gid=?,path=?,base_commit=COALESCE(?,base_commit),state='ready',last_used_at=? WHERE workspace_id=?",
        )
        .run(normalizedWorker, permissionModel, ownerUid, ownerGid, workspacePath, normalizedCommit, now, workspaceId);
      const row = this.db.prepare("SELECT * FROM work_workspaces WHERE workspace_id=?").get(workspaceId) as Row;
      this.db.exec("COMMIT");
      return this.fromWorkspaceRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getWorkspace(workspaceId: string): WorkspaceRecord {
    const row = this.db.prepare("SELECT * FROM work_workspaces WHERE workspace_id=?").get(workspaceId) as
      Row | undefined;
    if (!row) throw new Error("WORKSPACE_NOT_FOUND");
    return this.fromWorkspaceRow(row);
  }

  listDagResourceSubjects(workItemId: string): Record<string, string> {
    const rows = this.db
      .prepare(
        "SELECT resource_identity,subject_revision FROM work_dag_resource_subjects WHERE work_item_id=? ORDER BY resource_identity",
      )
      .all(workItemId) as Array<{ resource_identity: string; subject_revision: string }>;
    return Object.fromEntries(rows.map((row) => [row.resource_identity, row.subject_revision]));
  }

  setDagResourceSubject(
    workItemId: string,
    resourceIdentity: string,
    subjectRevision: string,
    now = Date.now(),
  ): WorkItemRecord {
    const resource = requiredText(resourceIdentity, 500);
    const subject = requiredText(subjectRevision, 500);
    if (!resource || !subject) throw new Error("INVALID_DAG_RESOURCE_SUBJECT");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWorkInternal(workItemId);
      const requirementSnapshot =
        work.currentRequirementRevision > 0
          ? this.getRequirementSnapshot(workItemId, work.currentRequirementRevision)
          : null;
      const primaryResource = dagPrimaryResourceIdentity(work, requirementSnapshot);
      if (primaryResource && resource !== primaryResource && work.currentSubjectRevision) {
        const primary = this.db
          .prepare(
            "SELECT subject_revision FROM work_dag_resource_subjects WHERE work_item_id=? AND resource_identity=?",
          )
          .get(workItemId, primaryResource) as { subject_revision?: string } | undefined;
        // When a single-repository Work first becomes multi-resource, pin its
        // existing Work subject to the primary repository before replacing the
        // Work subject with a composite digest. A prior composite cannot be
        // safely reverse-engineered, so leave that historical case unbound.
        if (!primary && !work.currentSubjectRevision.startsWith("resources:")) {
          this.db
            .prepare(
              "INSERT INTO work_dag_resource_subjects(work_item_id,resource_identity,subject_revision,updated_at) VALUES(?,?,?,?) ON CONFLICT(work_item_id,resource_identity) DO NOTHING",
            )
            .run(workItemId, primaryResource, work.currentSubjectRevision, now);
        }
      }
      const existing = this.db
        .prepare("SELECT subject_revision FROM work_dag_resource_subjects WHERE work_item_id=? AND resource_identity=?")
        .get(workItemId, resource) as { subject_revision?: string } | undefined;
      if (existing?.subject_revision === subject) {
        this.db.exec("COMMIT");
        return work;
      }
      this.db
        .prepare(
          "INSERT INTO work_dag_resource_subjects(work_item_id,resource_identity,subject_revision,updated_at) VALUES(?,?,?,?) ON CONFLICT(work_item_id,resource_identity) DO UPDATE SET subject_revision=excluded.subject_revision,updated_at=excluded.updated_at",
        )
        .run(workItemId, resource, subject, now);
      const resourceSubjects = this.listDagResourceSubjects(workItemId);
      const composite = "resources:" + stableDigest(resourceSubjects);
      const changed = this.db
        .prepare(
          "UPDATE work_items SET current_subject_revision=?,state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND state_revision=?",
        )
        .run(composite, now, workItemId, work.stateRevision);
      if (changed.changes !== 1) throw new Error("STALE_WORK_REVISION");
      this.db
        .prepare("UPDATE work_evidence SET stale=1 WHERE work_item_id=? AND subject_revision<>? AND stale=0")
        .run(workItemId, composite);
      this.db
        .prepare("UPDATE work_approvals SET stale=1 WHERE work_item_id=? AND subject_revision<>? AND stale=0")
        .run(workItemId, composite);
      this.event(
        workItemId,
        work.activeWorkAttemptId,
        "work.resource_subject_changed",
        JSON.stringify({ resourceIdentity: resource, subjectRevision: subject, compositeSubjectRevision: composite }),
        now,
      );
      const row = this.db.prepare("SELECT * FROM work_items WHERE work_item_id=?").get(workItemId) as Row;
      this.db.exec("COMMIT");
      return this.fromWorkRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  setCurrentSubjectRevision(
    workItemId: string,
    principalId: string,
    scope: string,
    expectedRevision: number,
    subjectRevision: string,
    now = Date.now(),
    fence?: WorkOrchestrationFence,
  ): WorkItemRecord {
    const revision = requiredText(subjectRevision, 500);
    if (!revision) throw new Error("INVALID_WORK_SUBJECT");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workItemId, principalId, scope);
      if (work.stateRevision !== expectedRevision) throw new Error("STALE_WORK_REVISION");
      this.assertWorkOrchestrationFence(work, fence);
      if (work.currentSubjectRevision === revision) {
        this.db.exec("COMMIT");
        return work;
      }
      const changed = this.db
        .prepare(
          "UPDATE work_items SET current_subject_revision=?,state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND state_revision=?",
        )
        .run(revision, now, workItemId, expectedRevision);
      if (changed.changes !== 1) throw new Error("STALE_WORK_REVISION");
      const staleEvidence = this.db
        .prepare("UPDATE work_evidence SET stale=1 WHERE work_item_id=? AND subject_revision<>? AND stale=0")
        .run(workItemId, revision);
      const staleApprovals = this.db
        .prepare("UPDATE work_approvals SET stale=1 WHERE work_item_id=? AND subject_revision<>? AND stale=0")
        .run(workItemId, revision);
      if (staleEvidence.changes > 0) {
        this.event(
          workItemId,
          work.activeWorkAttemptId,
          "evidence.staled",
          JSON.stringify({ count: staleEvidence.changes, subjectRevision: revision }),
          now,
        );
      }
      if (staleApprovals.changes > 0) {
        this.event(
          workItemId,
          work.activeWorkAttemptId,
          "approval.invalidated",
          JSON.stringify({ count: staleApprovals.changes, subjectRevision: revision }),
          now,
        );
      }
      this.event(
        workItemId,
        work.activeWorkAttemptId,
        "work.subject_changed",
        JSON.stringify({ subjectRevision: revision }),
        now,
      );
      const row = this.db.prepare("SELECT * FROM work_items WHERE work_item_id=?").get(workItemId) as Row;
      this.db.exec("COMMIT");
      return this.fromWorkRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  recordEvidence(
    workItemId: string,
    principalId: string,
    scope: string,
    input: {
      workAttemptId: string;
      taskId?: string;
      runId?: string;
      type: string;
      status: WorkEvidenceStatus;
      source: WorkEvidenceSource;
      summary?: string;
      artifactRef?: string;
      subjectRevision: string;
      environmentIdentity?: string;
      verifierIdentity?: string;
      actor?: WorkEventActor;
    },
    now = Date.now(),
  ): WorkEvidenceRecord {
    const type = requiredText(input.type, 200);
    const subjectRevision = requiredText(input.subjectRevision, 500);
    if (
      !type ||
      !subjectRevision ||
      !["pending", "passed", "failed", "unknown"].includes(input.status) ||
      !["agent_reported", "worker_verified", "ci_verified", "human_verified", "external_verified"].includes(
        input.source,
      )
    ) {
      throw new Error("INVALID_WORK_EVIDENCE");
    }

    const taskId = input.taskId?.trim() || null;
    const runId = input.runId?.trim() || null;
    const summary = input.summary?.trim() || null;
    const artifactRef = input.artifactRef?.trim() || null;
    const environmentIdentity = input.environmentIdentity?.trim() || null;
    const verifierIdentity = input.verifierIdentity?.trim() || null;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workItemId, principalId, scope);
      const attempt = this.getWorkAttempt(input.workAttemptId);
      if (attempt.workItemId !== workItemId) throw new Error("EVIDENCE_ATTEMPT_MISMATCH");

      if (!work.currentSubjectRevision || work.currentSubjectRevision !== subjectRevision) {
        const publicationBound = type === "publication" || type === "pull_request";
        const publicationMatch = publicationBound
          ? /^publication:([0-9a-f-]{36}):([a-f0-9]{40,64})$/i.exec(subjectRevision)
          : null;
        const publication = publicationMatch
          ? (this.db
              .prepare(
                "SELECT publication_id,commit_sha,state,source_subject_revision,artifact_ref FROM work_publications WHERE publication_id=? AND work_item_id=?",
              )
              .get(publicationMatch[1]!, workItemId) as Row | undefined)
          : undefined;
        const artifactBindingValid =
          type === "publication"
            ? String(publication?.artifact_ref ?? "") === artifactRef
            : type === "pull_request"
              ? Boolean(artifactRef)
              : false;
        if (
          !publication ||
          publication.state !== "pushed" ||
          String(publication.commit_sha ?? "").toLowerCase() !== publicationMatch![2]!.toLowerCase() ||
          String(publication.source_subject_revision ?? "") !== work.currentSubjectRevision ||
          !artifactBindingValid
        ) {
          throw new Error("STALE_WORK_SUBJECT");
        }
      }
      const existing = this.db
        .prepare(
          "SELECT * FROM work_evidence WHERE work_item_id=? AND work_attempt_id=? AND type=? AND source=? AND subject_revision=? AND task_id IS ? AND run_id IS ? ORDER BY created_at DESC LIMIT 1",
        )
        .get(workItemId, input.workAttemptId, type, input.source, subjectRevision, taskId, runId) as Row | undefined;
      if (existing) {
        this.db.exec("COMMIT");
        return this.fromEvidenceRow(existing);
      }

      let staleCount = 0;
      if (input.source !== "agent_reported") {
        const stale = this.db
          .prepare(
            "UPDATE work_evidence SET stale=1 WHERE work_item_id=? AND work_attempt_id=? AND type=? AND subject_revision=? AND source<>'agent_reported' AND stale=0",
          )
          .run(workItemId, input.workAttemptId, type, subjectRevision);
        staleCount = Number(stale.changes);
      }

      const evidenceId = randomUUID();
      this.db
        .prepare(
          "INSERT INTO work_evidence(evidence_id,work_item_id,work_attempt_id,task_id,run_id,type,status,source,summary,artifact_ref,subject_revision,environment_identity,verifier_identity,stale,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)",
        )
        .run(
          evidenceId,
          workItemId,
          input.workAttemptId,
          taskId,
          runId,
          type,
          input.status,
          input.source,
          summary,
          artifactRef,
          subjectRevision,
          environmentIdentity,
          verifierIdentity,
          now,
        );
      if (staleCount > 0) {
        this.event(
          workItemId,
          input.workAttemptId,
          "evidence.staled",
          JSON.stringify({
            count: staleCount,
            reason: "verification_binding_superseded",
            type,
            subjectRevision,
          }),
          now,
        );
      }
      this.event(
        workItemId,
        input.workAttemptId,
        "evidence.recorded",
        JSON.stringify({ evidenceId, type }),
        now,
        input.actor,
        input.actor ? { kind: "evidence_submission", ref: evidenceId } : undefined,
      );
      const row = this.db.prepare("SELECT * FROM work_evidence WHERE evidence_id=?").get(evidenceId) as Row;
      this.db.exec("COMMIT");
      return this.fromEvidenceRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  listEvidence(workItemId: string): WorkEvidenceRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM work_evidence WHERE work_item_id=? ORDER BY created_at,evidence_id")
        .all(workItemId) as Row[]
    ).map((row) => this.fromEvidenceRow(row));
  }

  submitReviewDecision(
    workItemId: string,
    principalId: string,
    scope: string,
    input: {
      expectedRevision: number;
      subjectRevision: string;
      decision: ReviewDecision;
      reason?: string;
      actorPrincipalId?: string;
      actorId?: string;
      actorKind?: WorkActorKind;
      actorSource?: string;
    },
    now = Date.now(),
  ): ReviewDecisionRecord {
    const subjectRevision = requiredText(input.subjectRevision, 500);
    if (!subjectRevision || !["accepted", "rework", "rejected"].includes(input.decision)) {
      throw new Error("INVALID_REVIEW_DECISION");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workItemId, principalId, scope);
      if (work.stateRevision !== input.expectedRevision) throw new Error("STALE_WORK_REVISION");
      if (work.currentSubjectRevision !== subjectRevision) throw new Error("STALE_WORK_SUBJECT");
      const reviewDecisionId = randomUUID();
      this.db
        .prepare(
          "INSERT INTO work_review_decisions(review_decision_id,work_item_id,subject_revision,decision,reason,actor_principal_id,created_at) VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          reviewDecisionId,
          workItemId,
          subjectRevision,
          input.decision,
          input.reason?.trim() || null,
          requiredText(input.actorPrincipalId, 200) || principalId,
          now,
        );
      const changed = this.db
        .prepare(
          "UPDATE work_items SET state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND state_revision=?",
        )
        .run(now, workItemId, input.expectedRevision);
      if (changed.changes !== 1) throw new Error("STALE_WORK_REVISION");
      this.event(
        workItemId,
        work.activeWorkAttemptId,
        "review.decided",
        JSON.stringify({ reviewDecisionId, decision: input.decision }),
        now,
        {
          kind: input.actorKind ?? "unknown",
          id: requiredText(input.actorId, 200) || requiredText(input.actorPrincipalId, 200) || principalId,
          source: optionalText(input.actorSource, 100),
        },
        { kind: "review_decision", ref: reviewDecisionId },
      );
      const row = this.db
        .prepare("SELECT * FROM work_review_decisions WHERE review_decision_id=?")
        .get(reviewDecisionId) as Row;
      this.db.exec("COMMIT");
      return this.fromReviewRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Atomically record a DAG review decision (idempotent by `(work_item_id, node_execution_id)`)
   * and apply its lifecycle transition in a single SQLite transaction.
   */
  applyDagReviewDecisionAtomically(
    workItemId: string,
    principalId: string,
    scope: string,
    input: {
      nodeExecutionId: string;
      subjectRevision: string;
      decision: ReviewDecision;
      reason?: string | null;
      actorPrincipalId: string;
      actorKind?: WorkActorKind;
      actorSource?: string;
      reworkContext?: string;
      whatShouldChange?: string;
      reworkLimit?: number | null;
    },
    now = Date.now(),
  ): { record: ReviewDecisionRecord; alreadyRecorded: boolean; blockedForReworkLimit: boolean } {
    const nodeExecutionId = requiredText(input.nodeExecutionId, 200);
    const subjectRevision = requiredText(input.subjectRevision, 500);
    const actorPrincipalId = requiredText(input.actorPrincipalId, 200) || principalId;
    if (!nodeExecutionId || !subjectRevision || !["accepted", "rework", "rejected"].includes(input.decision)) {
      throw new Error("INVALID_REVIEW_DECISION");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existingRow = this.db
        .prepare("SELECT * FROM work_review_decisions WHERE work_item_id=? AND node_execution_id=?")
        .get(workItemId, nodeExecutionId) as Row | undefined;
      if (existingRow) {
        this.db.exec("COMMIT");
        return {
          record: this.fromReviewRow(existingRow),
          alreadyRecorded: true,
          blockedForReworkLimit: false,
        };
      }

      let workRow = this.db
        .prepare("SELECT * FROM work_items WHERE work_item_id=? AND principal_id=? AND scope=?")
        .get(workItemId, principalId, scope) as Row | undefined;
      if (!workRow) throw new Error("WORK_NOT_FOUND");
      let status = String(workRow.status) as WorkStatus;
      let revision = Number(workRow.state_revision);
      const activeAttemptRow = this.db
        .prepare("SELECT * FROM work_attempts WHERE work_item_id=? AND status='active' ORDER BY sequence DESC LIMIT 1")
        .get(workItemId) as Row | undefined;

      if (activeAttemptRow) {
        const attemptId = String(activeAttemptRow.work_attempt_id);
        this.db
          .prepare("UPDATE work_attempts SET status='succeeded',finished_at=? WHERE work_attempt_id=?")
          .run(now, attemptId);
        this.db
          .prepare(
            "UPDATE work_items SET status='waiting_review',active_work_attempt_id=NULL,state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND state_revision=?",
          )
          .run(now, workItemId, revision);
        revision += 1;
        status = "waiting_review";
      } else if (status !== "waiting_review" && status !== "rework") {
        this.db
          .prepare(
            "UPDATE work_items SET status='waiting_review',state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND state_revision=?",
          )
          .run(now, workItemId, revision);
        revision += 1;
        status = "waiting_review";
      }

      const trimmedReason = input.reason?.trim() || null;
      const reviewDecisionId = randomUUID();
      this.db
        .prepare(
          "INSERT INTO work_review_decisions(review_decision_id,work_item_id,subject_revision,decision,reason,actor_principal_id,node_execution_id,created_at) VALUES(?,?,?,?,?,?,?,?)",
        )
        .run(
          reviewDecisionId,
          workItemId,
          subjectRevision,
          input.decision,
          trimmedReason,
          actorPrincipalId,
          nodeExecutionId,
          now,
        );
      this.db
        .prepare("UPDATE work_items SET state_revision=state_revision+1,updated_at=? WHERE work_item_id=?")
        .run(now, workItemId);
      revision += 1;
      this.event(
        workItemId,
        activeAttemptRow ? String(activeAttemptRow.work_attempt_id) : null,
        "review.decided",
        JSON.stringify({ reviewDecisionId, decision: input.decision, nodeExecutionId }),
        now,
        {
          kind: input.actorKind ?? "unknown",
          id: actorPrincipalId,
          source: optionalText(input.actorSource, 100),
        },
        { kind: "review_decision", ref: reviewDecisionId },
      );

      let blockedForReworkLimit = false;
      if (input.decision === "accepted") {
        if (status === "waiting_review") {
          this.db
            .prepare(
              "UPDATE work_items SET status='running',state_revision=state_revision+1,updated_at=? WHERE work_item_id=?",
            )
            .run(now, workItemId);
        }
      } else if (input.decision === "rework") {
        if (typeof input.reworkLimit === "number" && Number.isSafeInteger(input.reworkLimit) && input.reworkLimit > 0) {
          const reworkCount = Number(
            (
              this.db
                .prepare("SELECT COUNT(*) AS count FROM work_attempts WHERE work_item_id=? AND reason='review_rework'")
                .get(workItemId) as Row
            ).count,
          );
          if (reworkCount >= input.reworkLimit) {
            blockedForReworkLimit = true;
            const blockContext = `SHARED_REVIEWER_MAX_REWORK_ATTEMPTS:${input.reworkLimit}`;
            this.db
              .prepare(
                "UPDATE work_items SET status='blocked',blocked_reason='review_rework_limit_reached',blocked_context=?,blocked_at=?,blocked_resume_condition='manual',blocked_by_type='review',blocked_by_ref=?,state_revision=state_revision+1,updated_at=? WHERE work_item_id=?",
              )
              .run(blockContext, now, nodeExecutionId, now, workItemId);
          }
        }
        if (!blockedForReworkLimit && status === "waiting_review") {
          const originRow = this.db
            .prepare("SELECT work_attempt_id FROM work_attempts WHERE work_item_id=? ORDER BY sequence DESC LIMIT 1")
            .get(workItemId) as Row | undefined;
          if (!originRow) throw new Error("WORK_ATTEMPT_NOT_FOUND");
          const originWorkAttemptId = String(originRow.work_attempt_id);
          const payload = JSON.stringify({
            reason: "review_rework",
            originWorkAttemptId,
            reviewContext: optionalText(input.reworkContext, 4000),
            whatShouldChange: optionalText(input.whatShouldChange, 4000),
            createdBy: actorPrincipalId,
          });
          this.db
            .prepare(
              "UPDATE work_items SET status='rework',next_action_type='rework',next_action_at=?,next_action_context=?,state_revision=state_revision+1,updated_at=? WHERE work_item_id=?",
            )
            .run(now, payload, now, workItemId);
          this.event(
            workItemId,
            null,
            "work.rework",
            JSON.stringify({ reason: "review_rework", originWorkAttemptId, createdBy: actorPrincipalId }),
            now,
          );
        }
      } else if (input.decision === "rejected") {
        this.db
          .prepare(
            "UPDATE work_items SET status='failed',state_revision=state_revision+1,updated_at=? WHERE work_item_id=?",
          )
          .run(now, workItemId);
      }

      const row = this.db
        .prepare("SELECT * FROM work_review_decisions WHERE review_decision_id=?")
        .get(reviewDecisionId) as Row;
      this.db.exec("COMMIT");
      return {
        record: this.fromReviewRow(row),
        alreadyRecorded: false,
        blockedForReworkLimit,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  recordApproval(
    workItemId: string,
    principalId: string,
    scope: string,
    input: {
      expectedRevision: number;
      actor: string;
      role: string;
      approvalScope: string;
      subjectType: string;
      subjectRevision: string;
      decision: ApprovalDecision;
      actorKind?: WorkActorKind;
      actorSource?: string;
    },
    now = Date.now(),
  ): WorkApprovalRecord {
    const actor = requiredText(input.actor, 200);
    const role = requiredText(input.role, 200);
    const approvalScope = requiredText(input.approvalScope, 200);
    const subjectType = requiredText(input.subjectType, 200);
    const subjectRevision = requiredText(input.subjectRevision, 500);
    const validPair =
      (approvalScope === "work_completion" && subjectType === "workspace_revision") ||
      (approvalScope === "publish_work_branch" && subjectType === "publication_artifact");
    if (
      !actor ||
      !role ||
      !approvalScope ||
      !subjectType ||
      !subjectRevision ||
      !validPair ||
      !["approved", "rejected"].includes(input.decision)
    ) {
      throw new Error("INVALID_WORK_APPROVAL");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workItemId, principalId, scope);
      if (work.stateRevision !== input.expectedRevision) throw new Error("STALE_WORK_REVISION");
      if (approvalScope === "work_completion" && work.currentSubjectRevision !== subjectRevision)
        throw new Error("STALE_WORK_SUBJECT");
      const latestSucceededAttempt =
        approvalScope === "work_completion"
          ? (this.db
              .prepare(
                "SELECT work_attempt_id FROM work_attempts WHERE work_item_id=? AND status='succeeded' ORDER BY sequence DESC LIMIT 1",
              )
              .get(workItemId) as Row | undefined)
          : undefined;
      if (approvalScope === "work_completion" && !latestSucceededAttempt)
        throw new Error("WORK_APPROVAL_ATTEMPT_REQUIRED");
      const approvalId = randomUUID();
      this.db
        .prepare(
          "INSERT INTO work_approvals(approval_id,work_item_id,work_attempt_id,actor,role,approval_scope,subject_type,subject_revision,decision,stale,created_at) VALUES(?,?,?,?,?,?,?,?,?,0,?)",
        )
        .run(
          approvalId,
          workItemId,
          latestSucceededAttempt?.work_attempt_id == null ? null : String(latestSucceededAttempt.work_attempt_id),
          actor,
          role,
          approvalScope,
          subjectType,
          subjectRevision,
          input.decision,
          now,
        );
      const changed = this.db
        .prepare(
          "UPDATE work_items SET state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND state_revision=?",
        )
        .run(now, workItemId, input.expectedRevision);
      if (changed.changes !== 1) throw new Error("STALE_WORK_REVISION");
      this.event(
        workItemId,
        latestSucceededAttempt?.work_attempt_id == null ? null : String(latestSucceededAttempt.work_attempt_id),
        "approval.decided",
        JSON.stringify({ approvalId, decision: input.decision, approvalScope }),
        now,
        { kind: input.actorKind ?? "unknown", id: actor, source: optionalText(input.actorSource, 100) },
        { kind: "approval_decision", ref: approvalId },
      );
      const row = this.db.prepare("SELECT * FROM work_approvals WHERE approval_id=?").get(approvalId) as Row;
      this.db.exec("COMMIT");
      return this.fromApprovalRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  finishWorkAttempt(
    workItemId: string,
    workAttemptId: string,
    principalId: string,
    scope: string,
    expectedRevision: number,
    attemptStatus: Exclude<WorkAttemptStatus, "active">,
    nextWorkStatus: WorkStatus,
    now = Date.now(),
    fence?: WorkOrchestrationFence,
    actor?: WorkEventActor,
  ): WorkItemRecord {
    if (!["succeeded", "failed", "cancelled"].includes(attemptStatus) || !WORK_STATUSES.has(nextWorkStatus)) {
      throw new Error("INVALID_WORK_ATTEMPT_FINISH");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workItemId, principalId, scope);
      if (work.stateRevision !== expectedRevision) throw new Error("STALE_WORK_REVISION");
      if (work.activeWorkAttemptId !== workAttemptId) throw new Error("STALE_WORK_ATTEMPT");
      this.assertWorkOrchestrationFence(work, fence);
      const changedAttempt = this.db
        .prepare(
          "UPDATE work_attempts SET status=?,finished_at=? WHERE work_attempt_id=? AND work_item_id=? AND status='active'",
        )
        .run(attemptStatus, now, workAttemptId, workItemId);
      if (changedAttempt.changes !== 1) throw new Error("STALE_WORK_ATTEMPT");
      const changedWork = this.db
        .prepare(
          "UPDATE work_items SET status=?,active_work_attempt_id=NULL,state_revision=state_revision+1,updated_at=?,completed_at=? WHERE work_item_id=? AND state_revision=?",
        )
        .run(
          nextWorkStatus,
          now,
          TERMINAL_WORK_STATUSES.has(nextWorkStatus) ? now : null,
          workItemId,
          expectedRevision,
        );
      if (changedWork.changes !== 1) throw new Error("STALE_WORK_REVISION");
      this.event(
        workItemId,
        workAttemptId,
        "work_attempt." + attemptStatus,
        null,
        now,
        actor,
        attemptStatus === "cancelled" && actor ? { kind: "cancel" } : undefined,
      );
      if (nextWorkStatus === "waiting_review") {
        this.event(
          workItemId,
          workAttemptId,
          "review.requested",
          JSON.stringify({ subjectRevision: work.currentSubjectRevision }),
          now,
        );
      }
      const row = this.db.prepare("SELECT * FROM work_items WHERE work_item_id=?").get(workItemId) as Row;
      this.db.exec("COMMIT");
      return this.fromWorkRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getEffectiveRequiredEvidence(workItemId: string, dagContext?: DagContext): string[] {
    const work = this.getWorkInternal(workItemId);
    const obligations = this.getEffectiveDagObligations(workItemId);
    const activeObligations =
      work.orchestrationEngine === "dynamic-dag" && work.currentDagRevision > 0
        ? (() => {
            const context = dagContext ?? this.getDagContext(workItemId);
            const executions: DagExecution[] = this.listDagExecutions(workItemId).map((execution) => ({
              nodeId: execution.nodeId,
              generation: execution.generation,
              state: execution.state,
              fence: execution.fence,
              key: execution.idempotencyKey,
            }));
            return obligations.filter((obligation) => obligationState(obligation, context, executions) !== "inactive");
          })()
        : obligations;
    const required = new Set(
      activeObligations
        .filter((obligation) => obligation.satisfaction.kind === "evidence")
        .map((obligation) => (obligation.satisfaction.kind === "evidence" ? obligation.satisfaction.type : "")),
    );
    const latestAttempt = this.db
      .prepare("SELECT task_id FROM work_attempts WHERE work_item_id=? ORDER BY sequence DESC LIMIT 1")
      .get(workItemId) as { task_id?: string | null } | undefined;
    if (latestAttempt?.task_id) {
      const taskTable = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='expert_tasks'")
        .get() as { name?: string } | undefined;
      if (taskTable) {
        const task = this.db
          .prepare("SELECT validation_snapshot_json FROM expert_tasks WHERE task_id=?")
          .get(latestAttempt.task_id) as { validation_snapshot_json?: string | null } | undefined;
        const steps = normalizeVerificationPolicy(
          task?.validation_snapshot_json ? JSON.parse(task.validation_snapshot_json) : [],
          { allowInternalTargetCommand: true },
        );
        for (const step of steps) required.add(step.evidenceType);
      }
    }
    required.delete("");
    return [...required];
  }

  private completionRuntimeFacts(
    workItemId: string,
    work: WorkItemRecord,
    obligations: readonly DagObligation[],
  ): Record<string, WorkDagFactRecord["value"]> {
    const facts: Record<string, WorkDagFactRecord["value"]> = {};
    const latestAttempt = this.db
      .prepare("SELECT * FROM work_attempts WHERE work_item_id=? ORDER BY sequence DESC LIMIT 1")
      .get(workItemId) as Row | undefined;
    facts["attempt.latest_succeeded"] = latestAttempt?.status === "succeeded";
    // Legacy WorkItems do not have a persisted DAG workspace.changed Fact.
    // A subject revision recorded against the current attempt is the durable
    // signal that this attempt changed the workspace.
    facts["workspace.changed"] = Boolean(
      latestAttempt?.work_attempt_id &&
      this.db
        .prepare(
          "SELECT 1 FROM work_events WHERE work_item_id=? AND work_attempt_id=? AND event_type='work.subject_changed' LIMIT 1",
        )
        .get(workItemId, String(latestAttempt.work_attempt_id)),
    );

    const review = work.currentSubjectRevision
      ? (this.db
          .prepare(
            "SELECT decision FROM work_review_decisions WHERE work_item_id=? AND subject_revision=? ORDER BY created_at DESC,rowid DESC LIMIT 1",
          )
          .get(workItemId, work.currentSubjectRevision) as Row | undefined)
      : undefined;
    facts["review.accepted"] = review?.decision === "accepted";

    const needsPublicationState = obligations.some((obligation) => {
      if (obligation.satisfaction.kind !== "fact") return false;
      if (
        obligation.satisfaction.key === "publication.succeeded" ||
        obligation.satisfaction.key === "change_request.created"
      ) {
        return true;
      }
      const approval = parseApprovalRequirementFactKey(obligation.satisfaction.key);
      return approval?.scope === "publish_work_branch";
    });
    const hasPublicationTable = needsPublicationState
      ? Boolean(this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='work_publications'").get())
      : false;
    const publication =
      hasPublicationTable && work.currentSubjectRevision
        ? (this.db
            .prepare(
              "SELECT publication_id,commit_sha,artifact_ref,state FROM work_publications WHERE work_item_id=? AND source_subject_revision=? AND commit_sha IS NOT NULL ORDER BY created_at DESC,rowid DESC LIMIT 1",
            )
            .get(workItemId, work.currentSubjectRevision) as Row | undefined)
        : undefined;
    const publicationSubject =
      publication?.publication_id && publication.commit_sha
        ? "publication:" + String(publication.publication_id) + ":" + String(publication.commit_sha)
        : null;
    const publicationEvidence = publicationSubject
      ? (this.db
          .prepare(
            "SELECT evidence_id FROM work_evidence WHERE work_item_id=? AND type='publication' AND status='passed' AND source='worker_verified' AND stale=0 AND subject_revision=? AND artifact_ref=? ORDER BY created_at DESC,rowid DESC LIMIT 1",
          )
          .get(workItemId, publicationSubject, String(publication?.artifact_ref ?? "")) as Row | undefined)
      : undefined;
    const frozenBatchState = this.evaluateFrozenDeliveryBatchStages(
      workItemId,
      work,
      latestAttempt ? String(latestAttempt.work_attempt_id) : null,
    );
    const hasFrozenDeliveryBatch = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_delivery_batches'").get() &&
      this.db.prepare("SELECT 1 FROM workspace_delivery_batches WHERE work_item_id=? LIMIT 1").get(workItemId),
    );
    if (frozenBatchState) {
      facts["publication.succeeded"] = frozenBatchState.publicationSucceeded;
      facts["change_request.created"] = frozenBatchState.changeRequestCreated;
      facts["delivery.description_synced"] = frozenBatchState.descriptionSynced;
      facts["delivery.issue_synced"] = frozenBatchState.issueSynced;
    } else if (hasFrozenDeliveryBatch) {
      facts["publication.succeeded"] = false;
      facts["change_request.created"] = false;
      facts["delivery.description_synced"] = false;
      facts["delivery.issue_synced"] = false;
    } else if (hasPublicationTable) {
      facts["publication.succeeded"] = publication?.state === "pushed" && Boolean(publicationEvidence);
    }

    const changeRequestEvidence = publicationSubject
      ? (this.db
          .prepare(
            "SELECT evidence_id FROM work_evidence WHERE work_item_id=? AND type='pull_request' AND status='passed' AND stale=0 AND subject_revision=? AND source<>'agent_reported' ORDER BY created_at DESC,rowid DESC LIMIT 1",
          )
          .get(workItemId, publicationSubject) as Row | undefined)
      : undefined;
    if (hasPublicationTable && !frozenBatchState) {
      facts["change_request.created"] = Boolean(changeRequestEvidence);
    }

    const approvalRequirements = obligations
      .filter((obligation) => obligation.satisfaction.kind === "fact" && obligation.satisfaction.equals === true)
      .map((obligation) =>
        obligation.satisfaction.kind === "fact"
          ? {
              key: obligation.satisfaction.key,
              parsed: parseApprovalRequirementFactKey(obligation.satisfaction.key),
            }
          : null,
      )
      .filter(
        (
          item,
        ): item is {
          key: string;
          parsed: NonNullable<ReturnType<typeof parseApprovalRequirementFactKey>>;
        } => item !== null && item.parsed !== null,
      );

    const approvalSatisfied = (
      scope: "work_completion" | "publish_work_branch",
      subjectType: "workspace_revision" | "publication_artifact",
    ) => {
      const requiredSubject =
        scope === "publish_work_branch" && subjectType === "publication_artifact"
          ? publicationSubject
          : work.currentSubjectRevision;
      if (!requiredSubject) return false;
      const approval =
        scope === "work_completion"
          ? (this.db
              .prepare(
                "SELECT decision FROM work_approvals WHERE work_item_id=? AND work_attempt_id=? AND approval_scope=? AND subject_type=? AND subject_revision=? AND stale=0 ORDER BY created_at DESC,rowid DESC LIMIT 1",
              )
              .get(workItemId, String(latestAttempt?.work_attempt_id ?? ""), scope, subjectType, requiredSubject) as
              Row | undefined)
          : (this.db
              .prepare(
                "SELECT decision FROM work_approvals WHERE work_item_id=? AND approval_scope=? AND subject_type=? AND subject_revision=? AND stale=0 ORDER BY created_at DESC,rowid DESC LIMIT 1",
              )
              .get(workItemId, scope, subjectType, requiredSubject) as Row | undefined);
      return approval?.decision === "approved";
    };

    for (const requirement of approvalRequirements) {
      facts[requirement.key] = approvalSatisfied(requirement.parsed.scope, requirement.parsed.subjectType);
    }
    return facts;
  }

  evaluateCompletionGate(workItemId: string, principalId: string, scope: string): CompletionGateResult {
    let work = this.getWork(workItemId, principalId, scope);
    if (work.currentRequirementRevision === 0) {
      this.ensureRequirementSnapshot(workItemId);
      work = this.getWork(workItemId, principalId, scope);
    }
    const obligations = this.getEffectiveDagObligations(workItemId);
    const requiredEvidence = this.getEffectiveRequiredEvidence(workItemId);
    const obligationEvidence = new Set(
      obligations
        .filter((obligation) => obligation.satisfaction.kind === "evidence")
        .map((obligation) => (obligation.satisfaction.kind === "evidence" ? obligation.satisfaction.type : "")),
    );
    for (const evidenceType of requiredEvidence) {
      if (!obligationEvidence.has(evidenceType)) {
        obligations.push({
          id: "compat:required_evidence:" + evidenceType,
          condition: { kind: "always" },
          satisfaction: { kind: "evidence", type: evidenceType },
        });
      }
    }
    const context = this.getDagContext(workItemId);
    const executions: DagExecution[] = this.listDagExecutions(workItemId).map((execution) => ({
      nodeId: execution.nodeId,
      generation: execution.generation,
      state: execution.state,
      fence: execution.fence,
      key: execution.idempotencyKey,
    }));
    const missing: string[] = [];
    const addMissing = (value: string) => {
      if (!missing.includes(value)) missing.push(value);
    };
    for (const obligation of obligations) {
      const state = obligationState(obligation, context, executions);
      if (state === "inactive" || state === "satisfied") continue;
      if (state === "unresolved_condition") {
        addMissing(obligation.id);
        continue;
      }
      switch (obligation.satisfaction.kind) {
        case "evidence":
          addMissing("required_evidence:" + obligation.satisfaction.type);
          break;
        case "no_blocker":
          addMissing("no_unresolved_blocker");
          break;
        case "fact": {
          const key = obligation.satisfaction.key;
          if (key === "attempt.latest_succeeded") addMissing("latest_work_attempt_succeeded");
          else if (key === "review.accepted") addMissing("review_accepted");
          else if (key === "publication.succeeded") addMissing("publication_succeeded");
          else if (key === "change_request.created") addMissing("change_request_created");
          else {
            const approval = parseApprovalRequirementFactKey(key);
            if (approval) addMissing("required_approval:" + approval.scope);
            else addMissing(obligation.id);
          }
          break;
        }
        default:
          addMissing(obligation.id);
          break;
      }
    }
    return {
      ready: missing.length === 0,
      missing,
      subjectRevision: work.currentSubjectRevision,
    };
  }

  blockWork(
    workItemId: string,
    principalId: string,
    scope: string,
    expectedRevision: number,
    reason: string,
    context: string | null,
    now = Date.now(),
    metadata: {
      resumeCondition?: string;
      blockedByType?: string;
      blockedByRef?: string;
      preserveNextAction?: boolean;
    } = {},
    fence?: WorkOrchestrationFence,
  ): WorkItemRecord {
    const blockedReason = requiredText(reason, 200);
    const resumeCondition = requiredText(metadata.resumeCondition ?? "manual", 500);
    const blockedByType = optionalText(metadata.blockedByType, 200);
    const blockedByRef = optionalText(metadata.blockedByRef, 500);
    if (!blockedReason || !resumeCondition) throw new Error("INVALID_BLOCK_REASON");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getWork(workItemId, principalId, scope);
      if (current.stateRevision !== expectedRevision) throw new Error("STALE_WORK_REVISION");
      this.assertWorkOrchestrationFence(current, fence);
      const finishDynamicAttempt = current.orchestrationEngine === "dynamic-dag" && current.activeWorkAttemptId;
      if (finishDynamicAttempt) {
        const changedAttempt = this.db
          .prepare(
            "UPDATE work_attempts SET status='failed',finished_at=? WHERE work_attempt_id=? AND work_item_id=? AND status='active'",
          )
          .run(now, finishDynamicAttempt, workItemId);
        if (changedAttempt.changes !== 1) throw new Error("STALE_WORK_ATTEMPT");
        this.event(workItemId, finishDynamicAttempt, "work_attempt.failed", null, now);
      }
      const changed = this.db
        .prepare(
          "UPDATE work_items SET status='blocked',active_work_attempt_id=CASE WHEN ?=1 THEN NULL ELSE active_work_attempt_id END,blocked_reason=?,blocked_context=?,blocked_at=?,resume_condition=?,blocked_by_type=?,blocked_by_ref=?,next_action_type=CASE WHEN ?=1 THEN next_action_type ELSE NULL END,next_action_at=NULL,next_action_context=CASE WHEN ?=1 THEN next_action_context ELSE NULL END,state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND principal_id=? AND scope=? AND state_revision=?",
        )
        .run(
          finishDynamicAttempt ? 1 : 0,
          blockedReason,
          context,
          now,
          resumeCondition,
          blockedByType,
          blockedByRef,
          metadata.preserveNextAction === true ? 1 : 0,
          metadata.preserveNextAction === true ? 1 : 0,
          now,
          workItemId,
          principalId,
          scope,
          expectedRevision,
        );
      if (changed.changes !== 1) throw new Error("STALE_WORK_REVISION");
      this.event(
        workItemId,
        current.activeWorkAttemptId,
        "work.blocked",
        JSON.stringify({
          reason: blockedReason,
          resumeCondition,
          blockedByType,
          blockedByRef,
          preservedNextAction: metadata.preserveNextAction === true,
        }),
        now,
      );
      const row = this.db.prepare("SELECT * FROM work_items WHERE work_item_id=?").get(workItemId) as Row;
      this.db.exec("COMMIT");
      return this.fromWorkRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  resumeBlockedWork(
    workItemId: string,
    principalId: string,
    scope: string,
    expectedRevision: number,
    nextStatus: "queued" | "running" | "rework",
    now = Date.now(),
    fence?: WorkOrchestrationFence,
    options: {
      recordBlockerResolved?: boolean;
      consumeReplanRequest?: { requestId: string; proposalId: string | null };
      actor?: WorkEventActor;
    } = {},
  ): WorkItemRecord {
    if (
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 1 ||
      !["queued", "running", "rework"].includes(nextStatus)
    ) {
      throw new Error("INVALID_WORK_RESUME");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getWork(workItemId, principalId, scope);
      if (current.stateRevision !== expectedRevision) throw new Error("STALE_WORK_REVISION");
      if (current.status !== "blocked") throw new Error("WORK_NOT_BLOCKED");
      this.assertWorkOrchestrationFence(current, fence);
      const changed = this.db
        .prepare(
          "UPDATE work_items SET status=?,blocked_reason=NULL,blocked_context=NULL,blocked_at=NULL,resume_condition=NULL,blocked_by_type=NULL,blocked_by_ref=NULL,state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND principal_id=? AND scope=? AND state_revision=? AND status='blocked'",
        )
        .run(nextStatus, now, workItemId, principalId, scope, expectedRevision);
      if (changed.changes !== 1) throw new Error("STALE_WORK_REVISION");
      if (options.consumeReplanRequest) {
        const consumed = this.db
          .prepare(
            "UPDATE work_dag_replan_requests SET state='consumed',proposal_id=?,consumed_at=? " +
              "WHERE request_id=? AND work_item_id=? AND state='pending'",
          )
          .run(options.consumeReplanRequest.proposalId, now, options.consumeReplanRequest.requestId, workItemId);
        if (consumed.changes !== 1) throw new Error("DAG_REPLAN_REQUEST_NOT_PENDING");
      }
      this.event(
        workItemId,
        current.activeWorkAttemptId,
        "work.resumed",
        JSON.stringify({
          previousReason: current.blockedReason,
          previousBlockedByType: current.blockedByType,
          previousBlockedByRef: current.blockedByRef,
        }),
        now,
        options.actor,
        options.actor ? { kind: "resume" } : undefined,
      );
      if (current.orchestrationEngine === "dynamic-dag" && options.recordBlockerResolved !== false) {
        this.db
          .prepare(
            "INSERT INTO work_dag_facts(fact_id,work_item_id,fact_key,value_json,subject_revision,resource_identity,source_execution_id,created_at) VALUES(?,?,?,?,?,?,?,?)",
          )
          .run(
            randomUUID(),
            workItemId,
            "blocker.resolved",
            JSON.stringify(true),
            null,
            null,
            "control:resume:" + (current.stateRevision + 1),
            now,
          );
      }
      const row = this.db.prepare("SELECT * FROM work_items WHERE work_item_id=?").get(workItemId) as Row;
      this.db.exec("COMMIT");
      return this.fromWorkRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  scheduleNextAction(
    workItemId: string,
    expectedRevision: number,
    actionType: string | null,
    dueAt: number | null,
    now = Date.now(),
    context: string | null = null,
    fence?: WorkOrchestrationFence,
  ): WorkItemRecord {
    if (actionType !== null && !requiredText(actionType, 100)) throw new Error("INVALID_NEXT_ACTION");
    const contextLimit = actionType === "rework" ? 10_000 : 500;
    const normalizedContext = context === null ? null : requiredText(context, contextLimit);
    if (context !== null && !normalizedContext) throw new Error("INVALID_NEXT_ACTION");
    if (dueAt !== null && !Number.isFinite(dueAt)) throw new Error("INVALID_NEXT_ACTION");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getWorkInternal(workItemId);
      if (current.stateRevision !== expectedRevision) throw new Error("STALE_WORK_REVISION");
      this.assertWorkOrchestrationFence(current, fence);
      const changed = this.db
        .prepare(
          "UPDATE work_items SET next_action_type=?,next_action_at=?,next_action_context=?,state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND state_revision=?",
        )
        .run(actionType, dueAt, actionType === null ? null : normalizedContext, now, workItemId, expectedRevision);
      if (changed.changes !== 1) throw new Error("STALE_WORK_REVISION");
      const updatedRow = this.db.prepare("SELECT * FROM work_items WHERE work_item_id=?").get(workItemId) as Row;
      const updated = this.fromWorkRow(updatedRow);
      if (actionType === "failure_retry") {
        this.event(
          workItemId,
          updated.activeWorkAttemptId,
          "run.retry_scheduled",
          JSON.stringify({ dueAt, reason: normalizedContext }),
          now,
        );
      }
      this.db.exec("COMMIT");
      return updated;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  recordRunContinued(
    workItemId: string,
    workAttemptId: string,
    taskId: string,
    previousRunId: string,
    reason: string,
    now = Date.now(),
  ): void {
    const attempt = this.getWorkAttempt(workAttemptId);
    if (attempt.workItemId !== workItemId || attempt.taskId !== taskId) throw new Error("WORK_ATTEMPT_TASK_MISMATCH");
    const boundedReason = requiredText(reason, 500);
    const boundedRunId = requiredText(previousRunId, 200);
    if (!boundedReason || !boundedRunId) throw new Error("INVALID_RUN_CONTINUATION_EVENT");
    this.event(
      workItemId,
      workAttemptId,
      "run.continued",
      JSON.stringify({ taskId, previousRunId: boundedRunId, reason: boundedReason }),
      now,
    );
  }

  listDueWorkIds(now = Date.now(), limit = 100): string[] {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    return (
      this.db
        .prepare(
          "SELECT work_item_id FROM work_items WHERE status NOT IN ('completed','failed','cancelled') AND next_action_at IS NOT NULL AND next_action_at<=? ORDER BY next_action_at LIMIT ?",
        )
        .all(now, boundedLimit) as Row[]
    ).map((row) => String(row.work_item_id));
  }

  listReconciliationWorkIds(now = Date.now(), limit = 100, orchestrationEngine?: WorkOrchestrationEngine): string[] {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const hasPublicationTable = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_publications'").get(),
    );
    const hasPendingReplanRequest =
      "EXISTS (SELECT 1 FROM work_dag_replan_requests r WHERE r.work_item_id=work_items.work_item_id AND r.state='pending')";
    const waitingReviewProgress = [
      hasPendingReplanRequest,
      "work_items.active_work_attempt_id IS NOT NULL",
      "(work_items.orchestration_engine='dynamic-dag' AND EXISTS (" +
        "SELECT 1 FROM work_review_decisions review " +
        "WHERE review.work_item_id=work_items.work_item_id " +
        "AND review.subject_revision=work_items.current_subject_revision" +
        "))",
      ...(hasPublicationTable
        ? [
            "EXISTS (" +
              "SELECT 1 FROM work_publications publication " +
              "WHERE publication.work_item_id=work_items.work_item_id " +
              "AND publication.source_subject_revision=work_items.current_subject_revision " +
              "AND publication.state IN ('preparing','prepared','approved','pushing','pushed','blocked','failed')" +
              ")",
          ]
        : []),
    ];
    const engineClause = orchestrationEngine ? "AND work_items.orchestration_engine=?" : "";
    const params: Array<string | number> = [];
    if (orchestrationEngine) params.push(orchestrationEngine);
    params.push(now, now, boundedLimit);
    return (
      this.db
        .prepare(
          [
            "SELECT work_item_id FROM work_items",
            "WHERE status NOT IN ('completed','failed','cancelled')",
            engineClause,
            "AND (",
            "status IN ('queued','rework')",
            "OR (status='running' AND (next_action_at IS NULL OR next_action_at<=?))",
            "OR (status='blocked' AND ((next_action_at IS NOT NULL AND next_action_at<=?) OR " +
              hasPendingReplanRequest +
              "))",
            "OR (status='waiting_review' AND (" + waitingReviewProgress.join(" OR ") + "))",
            ")",
            "ORDER BY CASE WHEN next_action_at IS NULL THEN 0 ELSE 1 END, COALESCE(next_action_at,updated_at), updated_at",
            "LIMIT ?",
          ]
            .filter(Boolean)
            .join(" "),
        )
        .all(...params) as Row[]
    ).map((row) => String(row.work_item_id));
  }
  listPendingSourceObservationIdsForWork(workItemId: string, limit = 100): string[] {
    const id = requiredText(workItemId, 100);
    if (!id) throw new Error("INVALID_WORK_ITEM_ID");
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    return (
      this.db
        .prepare(
          "SELECT observation_id FROM work_source_observations WHERE work_item_id=? AND reconciled_at IS NULL ORDER BY observed_at,created_at,observation_id LIMIT ?",
        )
        .all(id, boundedLimit) as Row[]
    ).map((row) => String(row.observation_id));
  }

  listPendingSourceObservationIds(limit = 100): string[] {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    return (
      this.db
        .prepare(
          "SELECT observation_id FROM work_source_observations WHERE reconciled_at IS NULL ORDER BY observed_at,created_at,observation_id LIMIT ?",
        )
        .all(boundedLimit) as Row[]
    ).map((row) => String(row.observation_id));
  }

  listEvents(workItemId: string, afterEventId = 0, limit = 100): { events: WorkEventRecord[]; nextEventId: number } {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .prepare(
        "SELECT event_id,work_item_id,work_attempt_id,event_type,details,actor_kind,actor_id,actor_source,intervention_kind,intervention_ref,created_at FROM work_events WHERE work_item_id=? AND event_id>? ORDER BY event_id LIMIT ?",
      )
      .all(workItemId, Math.max(0, Math.floor(afterEventId)), boundedLimit) as Row[];
    const events = rows.map((row) => ({
      eventId: Number(row.event_id),
      workItemId: String(row.work_item_id),
      workAttemptId: row.work_attempt_id == null ? null : String(row.work_attempt_id),
      eventType: String(row.event_type),
      details: row.details ? (JSON.parse(String(row.details)) as Record<string, unknown>) : null,
      actorKind: String(row.actor_kind ?? "unknown") as WorkActorKind,
      actorId: row.actor_id == null ? null : String(row.actor_id),
      actorSource: row.actor_source == null ? null : String(row.actor_source),
      interventionKind: row.intervention_kind == null ? null : (String(row.intervention_kind) as WorkInterventionKind),
      interventionRef: row.intervention_ref == null ? null : String(row.intervention_ref),
      createdAt: Number(row.created_at),
    }));
    return {
      events,
      nextEventId: events.at(-1)?.eventId ?? Math.max(0, Math.floor(afterEventId)),
    };
  }

  getWorkInterventionSummary(workItemId: string, detailLimit = 100): WorkInterventionSummary {
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(detailLimit)));
    const aggregate = this.db
      .prepare(
        "SELECT COUNT(*) AS total, " +
          "SUM(CASE WHEN actor_kind='human' THEN 1 ELSE 0 END) AS human, " +
          "SUM(CASE WHEN actor_kind='agent' THEN 1 ELSE 0 END) AS agent, " +
          "SUM(CASE WHEN actor_kind='system' THEN 1 ELSE 0 END) AS system, " +
          "SUM(CASE WHEN actor_kind='external' THEN 1 ELSE 0 END) AS external, " +
          "SUM(CASE WHEN actor_kind='unknown' THEN 1 ELSE 0 END) AS unknown " +
          "FROM work_events WHERE work_item_id=? AND intervention_kind IS NOT NULL",
      )
      .get(workItemId) as Row;
    const kindRows = this.db
      .prepare(
        "SELECT intervention_kind,COUNT(*) AS count FROM work_events WHERE work_item_id=? AND intervention_kind IS NOT NULL GROUP BY intervention_kind",
      )
      .all(workItemId) as Row[];
    const rows = this.db
      .prepare(
        "SELECT event_id,event_type,actor_kind,actor_id,actor_source,intervention_kind,intervention_ref,created_at " +
          "FROM work_events WHERE work_item_id=? AND intervention_kind IS NOT NULL ORDER BY event_id LIMIT ?",
      )
      .all(workItemId, boundedLimit) as Row[];
    const total = Number(aggregate.total ?? 0);
    return {
      total,
      byActorKind: {
        human: Number(aggregate.human ?? 0),
        agent: Number(aggregate.agent ?? 0),
        system: Number(aggregate.system ?? 0),
        external: Number(aggregate.external ?? 0),
        unknown: Number(aggregate.unknown ?? 0),
      },
      byKind: Object.fromEntries(
        kindRows
          .map((row): [string, number] => [String(row.intervention_kind), Number(row.count)])
          .sort(([left], [right]) => left.localeCompare(right)),
      ),
      truncated: Math.max(0, total - rows.length),
      details: rows.map((row) => ({
        eventId: Number(row.event_id),
        kind: String(row.intervention_kind) as WorkInterventionKind,
        eventType: String(row.event_type),
        actorKind: String(row.actor_kind ?? "unknown") as WorkActorKind,
        actorId: row.actor_id == null ? null : String(row.actor_id),
        actorSource: row.actor_source == null ? null : String(row.actor_source),
        reference: row.intervention_ref == null ? null : String(row.intervention_ref),
        createdAt: Number(row.created_at),
      })),
    };
  }

  getWorkInterventionAnalyticsSummary() {
    const completion = this.db
      .prepare(
        "SELECT COUNT(*) AS completed_work_items, " +
          "SUM(CASE WHEN COALESCE(interventions.human_count,0)=0 AND COALESCE(interventions.unknown_count,0)=0 THEN 1 ELSE 0 END) AS autonomous_completed, " +
          "SUM(CASE WHEN COALESCE(interventions.human_count,0)>0 THEN 1 ELSE 0 END) AS human_assisted_completed, " +
          "SUM(CASE WHEN COALESCE(interventions.human_count,0)=0 AND COALESCE(interventions.unknown_count,0)>0 THEN 1 ELSE 0 END) AS unknown_completed, " +
          "SUM(CASE WHEN COALESCE(interventions.human_count,0)>0 AND COALESCE(interventions.unknown_count,0)>0 THEN 1 ELSE 0 END) AS partially_attributed_human_assisted, " +
          "SUM(CASE WHEN COALESCE(interventions.unknown_count,0)=0 THEN 1 ELSE 0 END) AS fully_attributed " +
          "FROM work_items work LEFT JOIN (" +
          "SELECT work_item_id, " +
          "SUM(CASE WHEN actor_kind='human' THEN 1 ELSE 0 END) AS human_count, " +
          "SUM(CASE WHEN actor_kind='unknown' THEN 1 ELSE 0 END) AS unknown_count " +
          "FROM work_events WHERE intervention_kind IS NOT NULL GROUP BY work_item_id" +
          ") interventions ON interventions.work_item_id=work.work_item_id " +
          "WHERE work.status='completed'",
      )
      .get() as Row;
    const actorRows = this.db
      .prepare(
        "SELECT actor_kind,COUNT(*) AS count FROM work_events WHERE intervention_kind IS NOT NULL GROUP BY actor_kind",
      )
      .all() as Row[];
    const kindRows = this.db
      .prepare(
        "SELECT intervention_kind,COUNT(*) AS count FROM work_events WHERE intervention_kind IS NOT NULL GROUP BY intervention_kind",
      )
      .all() as Row[];
    const byActorKind = { human: 0, agent: 0, system: 0, external: 0, unknown: 0 };
    for (const row of actorRows) {
      const kind = String(row.actor_kind) as keyof typeof byActorKind;
      if (Object.hasOwn(byActorKind, kind)) byActorKind[kind] = Number(row.count);
    }
    const byKind = Object.fromEntries(
      kindRows
        .map((row): [string, number] => [String(row.intervention_kind), Number(row.count)])
        .sort(([left], [right]) => left.localeCompare(right)),
    );
    const statusCounts = this.db
      .prepare("SELECT status,COUNT(*) AS count FROM work_items GROUP BY status")
      .all() as Row[];
    const workItemsByStatus: Record<WorkStatus, number> = {
      queued: 0,
      running: 0,
      blocked: 0,
      waiting_review: 0,
      rework: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };
    for (const row of statusCounts) {
      const status = String(row.status) as WorkStatus;
      if (Object.hasOwn(workItemsByStatus, status)) workItemsByStatus[status] = Number(row.count);
    }
    const reviewReworkDecisionCount = Number(
      (this.db.prepare("SELECT COUNT(*) AS count FROM work_review_decisions WHERE decision='rework'").get() as Row)
        .count ?? 0,
    );
    const completedWorkItems = Number(completion.completed_work_items ?? 0);
    const autonomousCompletedWorkItems = Number(completion.autonomous_completed ?? 0);
    const humanAssistedCompletedWorkItems = Number(completion.human_assisted_completed ?? 0);
    const unknownAttributionCompletedWorkItems = Number(completion.unknown_completed ?? 0);
    const partiallyAttributedHumanAssistedCompletedWorkItems = Number(
      completion.partially_attributed_human_assisted ?? 0,
    );
    const fullyAttributedCompletedWorkItems = Number(completion.fully_attributed ?? 0);
    const classifiedCompletedWorkItems = autonomousCompletedWorkItems + humanAssistedCompletedWorkItems;
    const totalInterventions = Object.values(byActorKind).reduce((total, count) => total + count, 0);
    return {
      semantics: "observed_only" as const,
      completion: {
        completedWorkItems,
        autonomousCompletedWorkItems,
        humanAssistedCompletedWorkItems,
        unknownAttributionCompletedWorkItems,
        partiallyAttributedHumanAssistedCompletedWorkItems,
        fullyAttributedCompletedWorkItems,
        classifiedCompletedWorkItems,
        autonomousCompletionRate:
          classifiedCompletedWorkItems > 0 ? autonomousCompletedWorkItems / classifiedCompletedWorkItems : null,
        humanAssistedCompletionRate:
          classifiedCompletedWorkItems > 0 ? humanAssistedCompletedWorkItems / classifiedCompletedWorkItems : null,
        attributionCoverageRate: completedWorkItems > 0 ? fullyAttributedCompletedWorkItems / completedWorkItems : null,
        classificationCoverageRate: completedWorkItems > 0 ? classifiedCompletedWorkItems / completedWorkItems : null,
      },
      interventions: { total: totalInterventions, byActorKind, byKind },
      operations: {
        workItemsByStatus,
        reviewReworkDecisionCount,
        stallDiagnostics: {
          available: false as const,
          reason: "aggregate_stall_count_requires_current_per-WorkItem_DAG_progress_diagnostics",
        },
      },
    };
  }

  adminListDagArtifacts(input: { limit?: number; offset?: number; q?: string } = {}) {
    const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 50)));
    const offset = Math.max(0, Math.floor(input.offset ?? 0));
    const query = input.q?.trim();
    const where = query
      ? " WHERE a.artifact_id LIKE ? OR a.artifact_type LIKE ? OR a.artifact_ref LIKE ? OR a.work_item_id LIKE ? OR w.title LIKE ?"
      : "";
    const params = query ? (Array(5).fill("%" + query + "%") as string[]) : [];
    const totalRow = this.db
      .prepare(
        "SELECT COUNT(*) AS total FROM work_dag_artifacts a JOIN work_items w ON w.work_item_id=a.work_item_id" + where,
      )
      .get(...params) as Row;
    const rows = this.db
      .prepare(
        "SELECT a.*,w.title AS work_title,w.status AS work_status FROM work_dag_artifacts a JOIN work_items w ON w.work_item_id=a.work_item_id" +
          where +
          " ORDER BY a.created_at DESC,a.artifact_id DESC LIMIT ? OFFSET ?",
      )
      .all(...params, limit, offset) as Row[];
    const items = rows.map((row) => ({
      artifactId: String(row.artifact_id),
      workItemId: String(row.work_item_id),
      workTitle: String(row.work_title),
      workStatus: String(row.work_status),
      type: String(row.artifact_type),
      ref: String(row.artifact_ref),
      subjectRevision: row.subject_revision == null ? null : String(row.subject_revision),
      resourceIdentity: row.resource_identity == null ? null : String(row.resource_identity),
      sourceExecutionId: String(row.source_execution_id),
      contractVersion: String(row.contract_version ?? ""),
      contractDigest: String(row.contract_digest ?? ""),
      requirementSemanticsDigest: String(row.requirement_semantics_digest ?? ""),
      relevantPolicyDigest: String(row.relevant_policy_digest ?? ""),
      createdAt: Number(row.created_at),
    }));
    return { items, total: Number(totalRow.total ?? 0), limit, offset };
  }

  adminListWorkItems(
    input: { limit?: number; offset?: number; status?: WorkStatus; statuses?: readonly WorkStatus[]; q?: string } = {},
  ): {
    items: WorkItemRecord[];
    total: number;
    limit: number;
    offset: number;
  } {
    const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 20)));
    const offset = Math.max(0, Math.floor(input.offset ?? 0));
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (input.status && input.statuses) throw new Error("INVALID_WORK_STATUS_FILTER");
    if (input.status) {
      if (!WORK_STATUSES.has(input.status)) throw new Error("INVALID_WORK_STATUS");
      where.push("status=?");
      params.push(input.status);
    } else if (input.statuses) {
      if (!input.statuses.length || input.statuses.some((status) => !WORK_STATUSES.has(status))) {
        throw new Error("INVALID_WORK_STATUS");
      }
      where.push("status IN (" + input.statuses.map(() => "?").join(",") + ")");
      params.push(...input.statuses);
    }
    const q = input.q?.trim();
    if (q) {
      where.push(
        "(work_item_id LIKE ? OR title LIKE ? OR source_ref LIKE ? OR requested_expert_id LIKE ? OR requested_deployment_id LIKE ?)",
      );
      const like = `%${q}%`;
      params.push(like, like, like, like, like);
    }
    const clause = where.length ? " WHERE " + where.join(" AND ") : "";
    const totalRow = this.db.prepare("SELECT COUNT(*) AS total FROM work_items" + clause).get(...params) as {
      total: number;
    };
    const rows = this.db
      .prepare("SELECT * FROM work_items" + clause + " ORDER BY created_at DESC, work_item_id LIMIT ? OFFSET ?")
      .all(...params, limit, offset) as Row[];
    return {
      items: rows.map((row) => this.fromWorkRow(row)),
      total: Number(totalRow.total),
      limit,
      offset,
    };
  }

  listWorkspaces(workItemId: string): WorkspaceRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM work_workspaces WHERE work_item_id=? ORDER BY created_at,workspace_id")
        .all(workItemId) as Row[]
    ).map((row) => this.fromWorkspaceRow(row));
  }

  listReviewDecisions(workItemId: string): ReviewDecisionRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM work_review_decisions WHERE work_item_id=? ORDER BY created_at,review_decision_id")
        .all(workItemId) as Row[]
    ).map((row) => this.fromReviewRow(row));
  }

  listApprovals(workItemId: string): WorkApprovalRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM work_approvals WHERE work_item_id=? ORDER BY created_at,approval_id")
        .all(workItemId) as Row[]
    ).map((row) => this.fromApprovalRow(row));
  }

  createWorkDesignDraft(
    workItemId: string,
    principalId: string,
    scope: string,
    expectedWorkRevision: number,
    title: string,
    content: string,
    now = Date.now(),
  ): WorkDesignDraftRecord {
    const normalizedTitle = title.trim();
    if (
      !normalizedTitle ||
      normalizedTitle.length > 200 ||
      Buffer.byteLength(content, "utf8") > MAX_WORK_DESIGN_DRAFT_BYTES
    ) {
      throw new Error("INVALID_WORK_DESIGN_DRAFT");
    }
    if (!Number.isSafeInteger(expectedWorkRevision) || expectedWorkRevision < 0) {
      throw new Error("INVALID_WORK_DESIGN_DRAFT_REVISION");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workItemId, principalId, scope);
      if (work.stateRevision !== expectedWorkRevision) throw new Error("STALE_WORK_REVISION");
      const count = this.db
        .prepare("SELECT COUNT(*) AS count FROM work_design_drafts WHERE work_item_id=?")
        .get(workItemId) as Row;
      if (Number(count.count) >= MAX_WORK_DESIGN_DRAFTS_PER_WORK) throw new Error("WORK_DESIGN_DRAFT_LIMIT_REACHED");
      const draftId = randomUUID();
      const contentDigest = stableDigest(content);
      this.db
        .prepare(
          "INSERT INTO work_design_drafts(draft_id,work_item_id,principal_id,scope,title,current_version,created_at,updated_at) VALUES(?,?,?,?,?,1,?,?)",
        )
        .run(draftId, workItemId, principalId, scope, normalizedTitle, now, now);
      this.db
        .prepare(
          "INSERT INTO work_design_draft_revisions(draft_id,version,content,content_digest,created_at) VALUES(?,1,?,?,?)",
        )
        .run(draftId, content, contentDigest, now);
      this.db.exec("COMMIT");
      return {
        draftId,
        workItemId,
        principalId,
        scope,
        title: normalizedTitle,
        currentVersion: 1,
        createdAt: now,
        updatedAt: now,
        content,
        contentDigest,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listWorkDesignDrafts(workItemId: string, principalId: string, scope: string): WorkDesignDraftRecord[] {
    this.getWork(workItemId, principalId, scope);
    const rows = this.db
      .prepare(
        "SELECT d.*,r.content,r.content_digest FROM work_design_drafts d JOIN work_design_draft_revisions r ON r.draft_id=d.draft_id AND r.version=d.current_version WHERE d.work_item_id=? AND d.principal_id=? AND d.scope=? ORDER BY d.updated_at DESC,d.draft_id",
      )
      .all(workItemId, principalId, scope) as Row[];
    return rows.map((row) => this.fromWorkDesignDraftRow(row));
  }

  getWorkDesignDraft(
    workItemId: string,
    draftId: string,
    principalId: string,
    scope: string,
    version?: number,
  ): WorkDesignDraftRecord {
    this.getWork(workItemId, principalId, scope);
    const row = this.db
      .prepare(
        "SELECT d.*,r.content,r.content_digest FROM work_design_drafts d JOIN work_design_draft_revisions r ON r.draft_id=d.draft_id AND r.version=COALESCE(?,d.current_version) WHERE d.work_item_id=? AND d.draft_id=? AND d.principal_id=? AND d.scope=?",
      )
      .get(version ?? null, workItemId, draftId, principalId, scope) as Row | undefined;
    if (!row) throw new Error("WORK_DESIGN_DRAFT_NOT_FOUND");
    return this.fromWorkDesignDraftRow(row);
  }

  listWorkDesignDraftRevisions(
    workItemId: string,
    draftId: string,
    principalId: string,
    scope: string,
  ): WorkDesignDraftRevisionRecord[] {
    this.getWorkDesignDraft(workItemId, draftId, principalId, scope);
    return (
      this.db
        .prepare(
          "SELECT r.draft_id,r.version,r.content,r.content_digest,r.created_at FROM work_design_draft_revisions r JOIN work_design_drafts d ON d.draft_id=r.draft_id WHERE d.work_item_id=? AND d.draft_id=? AND d.principal_id=? AND d.scope=? ORDER BY r.version",
        )
        .all(workItemId, draftId, principalId, scope) as Row[]
    ).map((row) => ({
      draftId: String(row.draft_id),
      version: Number(row.version),
      content: String(row.content),
      contentDigest: String(row.content_digest),
      createdAt: Number(row.created_at),
    }));
  }

  updateWorkDesignDraft(
    workItemId: string,
    draftId: string,
    principalId: string,
    scope: string,
    expectedWorkRevision: number,
    expectedDraftVersion: number,
    title: string,
    content: string,
    now = Date.now(),
  ): WorkDesignDraftRecord {
    const normalizedTitle = title.trim();
    if (
      !normalizedTitle ||
      normalizedTitle.length > 200 ||
      Buffer.byteLength(content, "utf8") > MAX_WORK_DESIGN_DRAFT_BYTES
    ) {
      throw new Error("INVALID_WORK_DESIGN_DRAFT");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workItemId, principalId, scope);
      if (work.stateRevision !== expectedWorkRevision) throw new Error("STALE_WORK_REVISION");
      const current = this.getWorkDesignDraft(workItemId, draftId, principalId, scope);
      if (current.currentVersion !== expectedDraftVersion) throw new Error("STALE_WORK_DESIGN_DRAFT_VERSION");
      const nextVersion = expectedDraftVersion + 1;
      this.db
        .prepare(
          "INSERT INTO work_design_draft_revisions(draft_id,version,content,content_digest,created_at) VALUES(?,?,?,?,?)",
        )
        .run(draftId, nextVersion, content, stableDigest(content), now);
      const changed = this.db
        .prepare(
          "UPDATE work_design_drafts SET title=?,current_version=?,updated_at=? WHERE draft_id=? AND current_version=?",
        )
        .run(normalizedTitle, nextVersion, now, draftId, expectedDraftVersion);
      if (changed.changes !== 1) throw new Error("STALE_WORK_DESIGN_DRAFT_VERSION");
      this.db.exec("COMMIT");
      return this.getWorkDesignDraft(workItemId, draftId, principalId, scope);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createWorkRequirementAssistantProposal(
    proposal: Omit<WorkRequirementAssistantProposalRecord, "status" | "createdAt">,
    now = Date.now(),
  ): WorkRequirementAssistantProposalRecord {
    const requirements = normalizeWorkRequirements(proposal.requirements);
    const unresolved = normalizeUnresolvedWorkRequirements(proposal.unresolved);
    if (
      requirements.some((requirement) => requirement.source !== "user") ||
      unresolved.some((requirement) => requirement.source !== "user") ||
      proposal.clarificationQuestions.length > 200 ||
      proposal.clarificationQuestions.some((question) => typeof question !== "string" || question.length > 2000)
    ) {
      throw new Error("INVALID_WORK_REQUIREMENT_ASSISTANT_PROPOSAL");
    }
    const work = this.getWorkInternal(proposal.workItemId);
    if (
      work.stateRevision !== proposal.expectedWorkRevision ||
      work.currentRequirementRevision !== proposal.expectedRequirementRevision
    ) {
      throw new Error("STALE_REQUIREMENT_ASSISTANT_PROPOSAL");
    }
    const draft = this.db
      .prepare("SELECT current_version FROM work_design_drafts WHERE draft_id=? AND work_item_id=?")
      .get(proposal.draftId, proposal.workItemId) as Row | undefined;
    if (!draft || Number(draft.current_version) < proposal.draftVersion) throw new Error("WORK_DESIGN_DRAFT_NOT_FOUND");
    const count = this.db
      .prepare("SELECT COUNT(*) AS count FROM work_requirement_assistant_proposals WHERE work_item_id=?")
      .get(proposal.workItemId) as Row;
    if (Number(count.count) >= MAX_WORK_REQUIREMENT_ASSISTANT_PROPOSALS_PER_WORK) {
      throw new Error("WORK_REQUIREMENT_ASSISTANT_PROPOSAL_LIMIT_REACHED");
    }
    this.db
      .prepare(
        "INSERT INTO work_requirement_assistant_proposals(proposal_id,work_item_id,draft_id,draft_version,expected_work_revision,expected_requirement_revision,requirements_json,unresolved_json,questions_json,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,'proposed',?)",
      )
      .run(
        proposal.proposalId,
        proposal.workItemId,
        proposal.draftId,
        proposal.draftVersion,
        proposal.expectedWorkRevision,
        proposal.expectedRequirementRevision,
        JSON.stringify(requirements),
        JSON.stringify(unresolved),
        JSON.stringify(proposal.clarificationQuestions),
        now,
      );
    return { ...proposal, requirements, unresolved, status: "proposed", createdAt: now };
  }

  getWorkRequirementAssistantProposal(
    workItemId: string,
    proposalId: string,
    principalId: string,
    scope: string,
  ): WorkRequirementAssistantProposalRecord {
    this.getWork(workItemId, principalId, scope);
    const row = this.db
      .prepare("SELECT * FROM work_requirement_assistant_proposals WHERE work_item_id=? AND proposal_id=?")
      .get(workItemId, proposalId) as Row | undefined;
    if (!row) throw new Error("WORK_REQUIREMENT_ASSISTANT_PROPOSAL_NOT_FOUND");
    return {
      proposalId: String(row.proposal_id),
      workItemId: String(row.work_item_id),
      draftId: String(row.draft_id),
      draftVersion: Number(row.draft_version),
      expectedWorkRevision: Number(row.expected_work_revision),
      expectedRequirementRevision: Number(row.expected_requirement_revision),
      requirements: JSON.parse(String(row.requirements_json)) as WorkRequirement[],
      unresolved: JSON.parse(String(row.unresolved_json)) as UnresolvedWorkRequirement[],
      clarificationQuestions: JSON.parse(String(row.questions_json)) as string[],
      status: String(row.status) as WorkRequirementAssistantProposalRecord["status"],
      createdAt: Number(row.created_at),
    };
  }

  updateWorkRequirementAssistantProposal(
    workItemId: string,
    proposalId: string,
    principalId: string,
    scope: string,
    requirements: readonly WorkRequirement[],
    unresolved: readonly UnresolvedWorkRequirement[],
  ): WorkRequirementAssistantProposalRecord {
    const current = this.getWorkRequirementAssistantProposal(workItemId, proposalId, principalId, scope);
    if (current.status !== "proposed") throw new Error("WORK_REQUIREMENT_ASSISTANT_PROPOSAL_NOT_PENDING");
    const normalizedRequirements = normalizeWorkRequirements(requirements);
    const normalizedUnresolved = normalizeUnresolvedWorkRequirements(unresolved);
    if (
      normalizedRequirements.some((requirement) => requirement.source !== "user") ||
      normalizedUnresolved.some((requirement) => requirement.source !== "user")
    ) {
      throw new Error("INVALID_WORK_REQUIREMENT_ASSISTANT_PROPOSAL");
    }
    const changed = this.db
      .prepare(
        "UPDATE work_requirement_assistant_proposals SET requirements_json=?,unresolved_json=? WHERE proposal_id=? AND status='proposed'",
      )
      .run(JSON.stringify(normalizedRequirements), JSON.stringify(normalizedUnresolved), proposalId);
    if (changed.changes !== 1) throw new Error("WORK_REQUIREMENT_ASSISTANT_PROPOSAL_NOT_PENDING");
    return this.getWorkRequirementAssistantProposal(workItemId, proposalId, principalId, scope);
  }

  markWorkRequirementAssistantProposal(
    workItemId: string,
    proposalId: string,
    principalId: string,
    scope: string,
    status: "applied" | "stale",
  ): void {
    this.getWork(workItemId, principalId, scope);
    const result = this.db
      .prepare(
        "UPDATE work_requirement_assistant_proposals SET status=? WHERE work_item_id=? AND proposal_id=? AND status='proposed'",
      )
      .run(status, workItemId, proposalId);
    if (result.changes !== 1) throw new Error("WORK_REQUIREMENT_ASSISTANT_PROPOSAL_NOT_PENDING");
  }

  getRequirementSnapshot(workItemId: string, revision?: number): RequirementSnapshot {
    const row =
      revision === undefined
        ? (this.db
            .prepare("SELECT * FROM work_requirement_snapshots WHERE work_item_id=? ORDER BY revision DESC LIMIT 1")
            .get(workItemId) as Row | undefined)
        : (this.db
            .prepare("SELECT * FROM work_requirement_snapshots WHERE work_item_id=? AND revision=?")
            .get(workItemId, revision) as Row | undefined);
    if (!row) throw new Error("REQUIREMENT_SNAPSHOT_NOT_FOUND");
    return this.fromRequirementSnapshotRow(row);
  }

  listRequirementSnapshots(workItemId: string): RequirementSnapshot[] {
    return (
      this.db
        .prepare("SELECT * FROM work_requirement_snapshots WHERE work_item_id=? ORDER BY revision")
        .all(workItemId) as Row[]
    ).map((row) => this.fromRequirementSnapshotRow(row));
  }

  ensureRequirementSnapshot(workItemId: string, now = Date.now(), resolverVersion?: string): RequirementSnapshot {
    const existingWork = this.getWorkInternal(workItemId);
    if (existingWork.currentRequirementRevision > 0) {
      return this.getRequirementSnapshot(workItemId, existingWork.currentRequirementRevision);
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWorkInternal(workItemId);
      if (work.currentRequirementRevision > 0) {
        const existing = this.getRequirementSnapshot(workItemId, work.currentRequirementRevision);
        this.db.exec("COMMIT");
        return existing;
      }
      const resolved = resolveWorkIntentDeterministically(work.description);
      const requirements = normalizeWorkRequirements([...resolved.requirements, ...work.userRequirements]);
      const unresolved = normalizeUnresolvedWorkRequirements(resolved.unresolved);
      const policyContext = work.policyContextSeed;
      const pinnedPolicyObligations = work.pinnedPolicyObligations;
      const policy = policyIdentity(pinnedPolicyObligations, policyContext.digest);
      const snapshot: RequirementSnapshot = {
        workItemId,
        revision: 1,
        resolverIdentity: resolved.resolverIdentity,
        resolverVersion: resolverVersion ?? resolved.resolverVersion,
        originalRequest: resolved.originalRequest,
        originalRequestDigest: resolved.originalRequestDigest,
        requirements,
        unresolved,
        policyObligations: pinnedPolicyObligations,
        policyContextRef: workDagPolicyContextRef(policyContext),
        policyContextDigest: policyContext.digest,
        policyContext,
        policyRef: policy.policyRef,
        policyDigest: policy.policyDigest,
        effectiveDigest: effectiveRequirementDigest(
          policy.policyRef,
          policy.policyDigest,
          requirements,
          unresolved,
          resolved.originalRequestDigest,
          policyContext.digest,
          pinnedPolicyObligations,
        ),
        createdAt: now,
      };
      this.db
        .prepare(
          "INSERT INTO work_requirement_snapshots(work_item_id,revision,resolver_identity,resolver_version,original_request,original_request_digest,requirements_json,unresolved_json,policy_obligations_json,policy_context_ref,policy_context_digest,policy_context_json,policy_ref,policy_digest,effective_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          workItemId,
          snapshot.revision,
          snapshot.resolverIdentity,
          snapshot.resolverVersion,
          snapshot.originalRequest,
          snapshot.originalRequestDigest,
          JSON.stringify(snapshot.requirements),
          JSON.stringify(snapshot.unresolved),
          JSON.stringify(snapshot.policyObligations),
          snapshot.policyContextRef,
          snapshot.policyContextDigest,
          JSON.stringify(snapshot.policyContext),
          snapshot.policyRef,
          snapshot.policyDigest,
          snapshot.effectiveDigest,
          now,
        );
      const changed = this.db
        .prepare(
          "UPDATE work_items SET current_requirement_revision=1 WHERE work_item_id=? AND current_requirement_revision=0",
        )
        .run(workItemId);
      if (changed.changes !== 1) throw new Error("STALE_REQUIREMENT_REVISION");
      this.event(
        workItemId,
        work.activeWorkAttemptId,
        "requirement.snapshot_created",
        JSON.stringify({
          revision: 1,
          resolverIdentity: snapshot.resolverIdentity,
          unresolved: snapshot.unresolved.map((item) => item.id),
          effectiveDigest: snapshot.effectiveDigest,
        }),
        now,
      );
      this.db.exec("COMMIT");
      return snapshot;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  updateRequirementSnapshot(
    workItemId: string,
    principalId: string,
    scope: string,
    expectedWorkRevision: number,
    expectedRequirementRevision: number,
    requirements: readonly WorkRequirement[],
    resolverVersion = "typed-v1",
    now = Date.now(),
    unresolvedRequirements?: readonly UnresolvedWorkRequirement[],
    actor?: WorkEventActor,
  ): { work: WorkItemRecord; snapshot: RequirementSnapshot; impact: RequirementUpdateImpact } {
    const normalized = normalizeWorkRequirements(requirements);
    if (this.getWorkInternal(workItemId).currentRequirementRevision === 0) {
      this.ensureRequirementSnapshot(workItemId, now, resolverVersion);
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getWork(workItemId, principalId, scope);
      if (TERMINAL_WORK_STATUSES.has(current.status)) {
        throw new Error("WORK_ALREADY_TERMINAL");
      }
      if (current.stateRevision !== expectedWorkRevision) throw new Error("STALE_WORK_REVISION");
      if (current.currentRequirementRevision !== expectedRequirementRevision) {
        throw new Error("STALE_REQUIREMENT_REVISION");
      }
      const previous = this.getRequirementSnapshot(workItemId, expectedRequirementRevision);
      const scopedRequirements = pinLegacyRequirementResourceScopes(normalized, previous.policyContext);
      const unresolved =
        unresolvedRequirements === undefined
          ? previous.unresolved
          : normalizeUnresolvedWorkRequirements(unresolvedRequirements);
      const impact = classifyRequirementUpdateImpact(
        previous.requirements,
        scopedRequirements,
        previous.unresolved,
        unresolved,
        previous.policyObligations,
      );
      effectiveObligations(scopedRequirements, unresolved, previous.policyObligations);
      const policy = policyIdentity(previous.policyObligations, previous.policyContextDigest);
      const nextRevision = expectedRequirementRevision + 1;
      const snapshot: RequirementSnapshot = {
        workItemId,
        revision: nextRevision,
        resolverIdentity: previous.resolverIdentity,
        resolverVersion,
        originalRequest: previous.originalRequest,
        originalRequestDigest: previous.originalRequestDigest,
        requirements: scopedRequirements,
        unresolved,
        policyObligations: previous.policyObligations,
        policyContextRef: previous.policyContextRef,
        policyContextDigest: previous.policyContextDigest,
        policyContext: previous.policyContext ?? null,
        policyRef: policy.policyRef,
        policyDigest: policy.policyDigest,
        effectiveDigest: effectiveRequirementDigest(
          policy.policyRef,
          policy.policyDigest,
          scopedRequirements,
          unresolved,
          previous.originalRequestDigest,
          previous.policyContextDigest,
          previous.policyObligations,
        ),
        createdAt: now,
      };
      this.db
        .prepare(
          "INSERT INTO work_requirement_snapshots(work_item_id,revision,resolver_identity,resolver_version,original_request,original_request_digest,requirements_json,unresolved_json,policy_obligations_json,policy_context_ref,policy_context_digest,policy_context_json,policy_ref,policy_digest,effective_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          workItemId,
          nextRevision,
          snapshot.resolverIdentity,
          resolverVersion,
          snapshot.originalRequest,
          snapshot.originalRequestDigest,
          JSON.stringify(scopedRequirements),
          JSON.stringify(snapshot.unresolved),
          JSON.stringify(snapshot.policyObligations),
          snapshot.policyContextRef,
          snapshot.policyContextDigest,
          snapshot.policyContext ? JSON.stringify(snapshot.policyContext) : "",
          snapshot.policyRef,
          snapshot.policyDigest,
          snapshot.effectiveDigest,
          now,
        );
      const changed = this.db
        .prepare(
          "UPDATE work_items SET current_requirement_revision=?,state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND principal_id=? AND scope=? AND state_revision=? AND current_requirement_revision=?",
        )
        .run(nextRevision, now, workItemId, principalId, scope, expectedWorkRevision, expectedRequirementRevision);
      if (changed.changes !== 1) throw new Error("STALE_REQUIREMENT_REVISION");
      this.event(
        workItemId,
        current.activeWorkAttemptId,
        "requirement.updated",
        JSON.stringify({
          previousRevision: expectedRequirementRevision,
          revision: nextRevision,
          effectiveDigest: snapshot.effectiveDigest,
          impactKinds: impact.kinds,
          changedRequirementIds: impact.changedRequirementIds,
          addedRequiredObligationIds: impact.addedRequiredObligationIds,
          removedRequiredObligationIds: impact.removedRequiredObligationIds,
        }),
        now,
        actor,
        actor ? { kind: "user_update" } : undefined,
      );
      const row = this.db.prepare("SELECT * FROM work_items WHERE work_item_id=?").get(workItemId) as Row;
      this.db.exec("COMMIT");
      return { work: this.fromWorkRow(row), snapshot, impact };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  bindRequirementPolicyContext(
    workItemId: string,
    principalId: string,
    scope: string,
    expectedWorkRevision: number,
    expectedRequirementRevision: number,
    policyContext: WorkDagPolicyContext,
    now = Date.now(),
  ): { work: WorkItemRecord; snapshot: RequirementSnapshot } {
    if (!verifyWorkDagPolicyContextSnapshot(policyContext)) throw new Error("INVALID_DAG_POLICY_CONTEXT_SNAPSHOT");
    const current = this.getWork(workItemId, principalId, scope);
    if (current.stateRevision !== expectedWorkRevision) throw new Error("STALE_WORK_REVISION");
    if (current.currentRequirementRevision !== expectedRequirementRevision) {
      throw new Error("STALE_REQUIREMENT_REVISION");
    }
    dagPrimaryResourceIdentity(current, { policyContext });
    const previous = this.getRequirementSnapshot(workItemId, expectedRequirementRevision);
    if (previous.policyContextDigest === policyContext.digest && previous.policyContext)
      return { work: current, snapshot: previous };
    if (current.activeWorkAttemptId) {
      if (previous.policyContextDigest) throw new Error("REQUIREMENT_POLICY_CONTEXT_DRIFT");
      const activeAttempt = this.getWorkAttempt(current.activeWorkAttemptId);
      const deployment = policyContext.deployment;
      if (
        !deployment ||
        deployment.deploymentId !== activeAttempt.deploymentId ||
        deployment.configVersion !== activeAttempt.deploymentConfigVersion ||
        deployment.expertId !== activeAttempt.expertId
      ) {
        throw new Error("REQUIREMENT_POLICY_CONTEXT_DRIFT");
      }
    }
    const nextRevision = previous.revision + 1;
    const policyContextRef = workDagPolicyContextRef(policyContext);
    const pinnedRequirements = pinLegacyRequirementResourceScopes(previous.requirements, policyContext);
    const baseEffectiveObligations = effectiveObligations(
      pinnedRequirements,
      previous.unresolved,
      previous.policyObligations,
    );
    const pinnedPolicyObligations = normalizePinnedPolicyObligations([
      ...previous.policyObligations,
      ...policyContextObligations(baseEffectiveObligations, policyContext),
    ]);
    const policy = policyIdentity(pinnedPolicyObligations, policyContext.digest);
    const effectiveDigest = effectiveRequirementDigest(
      policy.policyRef,
      policy.policyDigest,
      pinnedRequirements,
      previous.unresolved,
      previous.originalRequestDigest,
      policyContext.digest,
      pinnedPolicyObligations,
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const changed = this.db
        .prepare(
          "UPDATE work_items SET current_requirement_revision=?,state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND principal_id=? AND scope=? AND state_revision=? AND current_requirement_revision=?",
        )
        .run(nextRevision, now, workItemId, principalId, scope, expectedWorkRevision, expectedRequirementRevision);
      if (changed.changes !== 1) throw new Error("STALE_REQUIREMENT_REVISION");
      this.db
        .prepare(
          "INSERT INTO work_requirement_snapshots(work_item_id,revision,resolver_identity,resolver_version,original_request,original_request_digest,requirements_json,unresolved_json,policy_obligations_json,policy_context_ref,policy_context_digest,policy_context_json,policy_ref,policy_digest,effective_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          workItemId,
          nextRevision,
          previous.resolverIdentity,
          previous.resolverVersion,
          previous.originalRequest,
          previous.originalRequestDigest,
          JSON.stringify(pinnedRequirements),
          JSON.stringify(previous.unresolved),
          JSON.stringify(pinnedPolicyObligations),
          policyContextRef,
          policyContext.digest,
          JSON.stringify(policyContext),
          policy.policyRef,
          policy.policyDigest,
          effectiveDigest,
          now,
        );
      this.event(
        workItemId,
        current.activeWorkAttemptId,
        "requirement.policy_context_bound",
        JSON.stringify({
          previousRevision: previous.revision,
          revision: nextRevision,
          policyContextRef,
          policyContextDigest: policyContext.digest,
        }),
        now,
      );
      const row = this.db.prepare("SELECT * FROM work_items WHERE work_item_id=?").get(workItemId) as Row;
      const snapshot = this.getRequirementSnapshot(workItemId, nextRevision);
      this.db.exec("COMMIT");
      return { work: this.fromWorkRow(row), snapshot };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private getDagObligationsForRequirementRevision(workItemId: string, requirementRevision: number): DagObligation[] {
    const snapshot = this.getRequirementSnapshot(workItemId, requirementRevision);
    return effectiveObligations(snapshot.requirements, snapshot.unresolved, snapshot.policyObligations);
  }

  getEffectiveDagObligations(workItemId: string): DagObligation[] {
    let work = this.getWorkInternal(workItemId);
    if (work.currentRequirementRevision === 0) {
      this.ensureRequirementSnapshot(workItemId);
      work = this.getWorkInternal(workItemId);
    }
    return this.getDagObligationsForRequirementRevision(workItemId, work.currentRequirementRevision);
  }

  getDagRevision(workItemId: string, revision?: number): WorkDagRevisionRecord {
    const row =
      revision === undefined
        ? (this.db
            .prepare("SELECT * FROM work_dag_revisions WHERE work_item_id=? ORDER BY revision DESC LIMIT 1")
            .get(workItemId) as Row | undefined)
        : (this.db
            .prepare("SELECT * FROM work_dag_revisions WHERE work_item_id=? AND revision=?")
            .get(workItemId, revision) as Row | undefined);
    if (!row) throw new Error("DAG_REVISION_NOT_FOUND");
    return this.fromDagRevisionRow(row);
  }

  addDagCardComment(input: {
    workItemId: string;
    dagRevision: number;
    nodeId: string;
    body: string;
    actor: WorkEventActor;
    metadata?: {
      kind?: "comment" | "finding" | "rework_request" | "rework_link" | "verification_failure" | "review_rework";
      targetNodeId?: string | null;
      targetCapability?: string | null;
      sourceNodeId?: string | null;
      sourceCardId?: string | null;
      causeFindingRef?: string | null;
      nodeExecutionId?: string | null;
    };
    now?: number;
  }): WorkEventRecord {
    const workItemId = requiredText(input.workItemId, 100);
    const nodeId = requiredText(input.nodeId, 200);
    const body = requiredText(input.body, 4000);
    const actorId = requiredText(input.actor.id ?? "", 200);
    const actorSource = requiredText(input.actor.source ?? "", 100);
    const now = input.now ?? Date.now();
    const allowedActorKinds = new Set<WorkActorKind>(["human", "agent", "system"]);
    if (
      !workItemId ||
      !nodeId ||
      !body ||
      !actorId ||
      !actorSource ||
      !allowedActorKinds.has(input.actor.kind) ||
      !Number.isSafeInteger(input.dagRevision) ||
      input.dagRevision < 1 ||
      !Number.isFinite(now)
    ) {
      throw new Error("INVALID_DAG_CARD_COMMENT");
    }
    const work = this.getWorkInternal(workItemId);
    if (work.currentDagRevision !== input.dagRevision) throw new Error("STALE_DAG_CARD_REVISION");
    const revision = this.getDagRevision(workItemId, input.dagRevision);
    if (!revision.graph.nodes.some((node) => node.id === nodeId)) throw new Error("DAG_CARD_NODE_NOT_FOUND");
    const originRevision =
      this.listDagRevisions(workItemId).find(
        (item) => item.revision <= input.dagRevision && item.graph.nodes.some((node) => node.id === nodeId),
      )?.revision ?? input.dagRevision;
    const cardId = `${workItemId}/${originRevision}/${nodeId}`;
    const metadata = input.metadata
      ? {
          ...(input.metadata.kind ? { kind: input.metadata.kind } : {}),
          ...(input.metadata.targetNodeId ? { targetNodeId: input.metadata.targetNodeId.slice(0, 200) } : {}),
          ...(input.metadata.targetCapability
            ? { targetCapability: input.metadata.targetCapability.slice(0, 100) }
            : {}),
          ...(input.metadata.sourceNodeId ? { sourceNodeId: input.metadata.sourceNodeId.slice(0, 200) } : {}),
          ...(input.metadata.sourceCardId ? { sourceCardId: input.metadata.sourceCardId.slice(0, 400) } : {}),
          ...(input.metadata.causeFindingRef ? { causeFindingRef: input.metadata.causeFindingRef.slice(0, 400) } : {}),
          ...(input.metadata.nodeExecutionId ? { nodeExecutionId: input.metadata.nodeExecutionId.slice(0, 200) } : {}),
        }
      : {};
    const eventId = this.event(
      workItemId,
      work.activeWorkAttemptId,
      "dag.card_comment_added",
      JSON.stringify({
        dagRevision: input.dagRevision,
        cardOriginRevision: originRevision,
        nodeId,
        cardId,
        body,
        ...metadata,
      }),
      now,
      { kind: input.actor.kind, id: actorId, source: actorSource },
    );
    const row = this.db
      .prepare(
        "SELECT event_id,work_item_id,work_attempt_id,event_type,details,actor_kind,actor_id,actor_source,intervention_kind,intervention_ref,created_at FROM work_events WHERE event_id=?",
      )
      .get(eventId) as Row | undefined;
    if (!row) throw new Error("DAG_CARD_COMMENT_WRITE_FAILED");
    return this.fromWorkEventRow(row);
  }

  private fromWorkEventRow(row: Row): WorkEventRecord {
    return {
      eventId: Number(row.event_id),
      workItemId: String(row.work_item_id),
      workAttemptId: row.work_attempt_id == null ? null : String(row.work_attempt_id),
      eventType: String(row.event_type),
      details: row.details ? (JSON.parse(String(row.details)) as Record<string, unknown>) : null,
      actorKind: String(row.actor_kind ?? "unknown") as WorkActorKind,
      actorId: row.actor_id == null ? null : String(row.actor_id),
      actorSource: row.actor_source == null ? null : String(row.actor_source),
      interventionKind: row.intervention_kind == null ? null : (String(row.intervention_kind) as WorkInterventionKind),
      interventionRef: row.intervention_ref == null ? null : String(row.intervention_ref),
      createdAt: Number(row.created_at),
    };
  }

  listWorkDagCardComments(workItemId: string, limit = 50): WorkEventRecord[] {
    const normalizedWorkItemId = requiredText(workItemId, 100);
    if (!normalizedWorkItemId) throw new Error("INVALID_DAG_CARD_COMMENT_QUERY");
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        "SELECT event_id,work_item_id,work_attempt_id,event_type,details,actor_kind,actor_id,actor_source,intervention_kind,intervention_ref,created_at FROM work_events WHERE work_item_id=? AND event_type='dag.card_comment_added' ORDER BY event_id DESC LIMIT ?",
      )
      .all(normalizedWorkItemId, safeLimit) as Row[];
    return rows.map((row) => this.fromWorkEventRow(row)).reverse();
  }

  listDagCardReworkRequests(workItemId: string, limit = 20): WorkEventRecord[] {
    const normalizedWorkItemId = requiredText(workItemId, 100);
    if (!normalizedWorkItemId) throw new Error("INVALID_DAG_CARD_REWORK");
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(
        "SELECT event_id,work_item_id,work_attempt_id,event_type,details,actor_kind,actor_id,actor_source,intervention_kind,intervention_ref,created_at FROM work_events WHERE work_item_id=? AND event_type='dag.card_rework_requested' ORDER BY event_id DESC LIMIT ?",
      )
      .all(normalizedWorkItemId, safeLimit) as Row[];
    return rows.map((row) => this.fromWorkEventRow(row)).reverse();
  }

  requestDagCardRework(input: {
    workItemId: string;
    expectedDagRevision: number;
    sourceNodeId: string;
    targetNodeId?: string | null;
    targetCapability?: "repair" | "analysis" | "code_change";
    reason: string;
    evidenceSummary?: string | null;
    actor: WorkEventActor;
    now?: number;
  }): {
    comment: WorkEventRecord;
    reworkEvent: WorkEventRecord;
    replanRequest: WorkDagReplanRequestRecord;
  } {
    const workItemId = requiredText(input.workItemId, 100);
    const sourceNodeId = requiredText(input.sourceNodeId, 200);
    const targetNodeId = input.targetNodeId ? requiredText(input.targetNodeId, 200) : null;
    const targetCapability = input.targetCapability ?? "repair";
    const reason = requiredText(input.reason, 2_000);
    const evidenceSummary =
      input.evidenceSummary == null || input.evidenceSummary.trim() === ""
        ? null
        : requiredText(input.evidenceSummary, 4_000);
    const actorId = requiredText(input.actor.id ?? "", 200);
    const actorSource = requiredText(input.actor.source ?? "", 100);
    const now = input.now ?? Date.now();
    if (
      !workItemId ||
      !sourceNodeId ||
      (input.targetNodeId !== undefined && input.targetNodeId !== null && input.targetNodeId !== "" && !targetNodeId) ||
      !["repair", "analysis", "code_change"].includes(targetCapability) ||
      !reason ||
      (input.evidenceSummary !== undefined &&
        input.evidenceSummary !== null &&
        input.evidenceSummary.trim() !== "" &&
        !evidenceSummary) ||
      !actorId ||
      !actorSource ||
      (input.actor.kind !== "human" && input.actor.kind !== "agent") ||
      !Number.isSafeInteger(input.expectedDagRevision) ||
      input.expectedDagRevision < 1 ||
      !Number.isFinite(now)
    ) {
      throw new Error("INVALID_DAG_CARD_REWORK");
    }

    const work = this.getWorkInternal(workItemId);
    if (TERMINAL_WORK_STATUSES.has(work.status)) throw new Error("WORK_ALREADY_TERMINAL");
    if (work.orchestrationEngine !== "dynamic-dag") throw new Error("WORK_REPLAN_REQUIRES_DYNAMIC_DAG");
    if (work.currentDagRevision !== input.expectedDagRevision) throw new Error("STALE_DAG_REVISION");

    const revisions = this.listDagRevisions(workItemId);
    const currentRevision = revisions.find((rev) => rev.revision === input.expectedDagRevision);
    if (!currentRevision || !currentRevision.graph.nodes.some((node) => node.id === sourceNodeId)) {
      throw new Error("DAG_CARD_NODE_NOT_FOUND");
    }
    if (targetNodeId && !revisions.some((rev) => rev.graph.nodes.some((node) => node.id === targetNodeId))) {
      throw new Error("DAG_CARD_NODE_NOT_FOUND");
    }

    const sourceOriginRevision =
      revisions.find(
        (rev) => rev.revision <= input.expectedDagRevision && rev.graph.nodes.some((node) => node.id === sourceNodeId),
      )?.revision ?? input.expectedDagRevision;
    const sourceCardId = `${workItemId}/${sourceOriginRevision}/${sourceNodeId}`;

    const attemptReworks = (
      this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM work_attempts WHERE work_item_id=? AND reason IN ('human_rework','review_rework')",
        )
        .get(workItemId) as { n?: number }
    ).n;
    const cardReworks = (
      this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM work_events WHERE work_item_id=? AND event_type='dag.card_rework_requested'",
        )
        .get(workItemId) as { n?: number }
    ).n;
    const totalReworks = Number(attemptReworks ?? 0) + Number(cardReworks ?? 0);
    if (totalReworks >= work.policyContextSeed.limits.maxReworks) {
      throw new Error("WORK_REWORK_LIMIT_REACHED");
    }

    const prefix = input.actor.kind === "agent" ? "node_rework" : "card_rework";
    const replanReason =
      `${prefix}@${input.expectedDagRevision}|${targetCapability}|${encodeURIComponent(sourceNodeId)}: ${reason}`.slice(
        0,
        2_000,
      );
    const commentLines = [
      `请求返工（${targetCapability}${targetNodeId ? ` → ${targetNodeId}` : ""}）：${reason}`,
      ...(evidenceSummary ? [`证据摘要：${evidenceSummary}`] : []),
    ];
    const commentBody = commentLines.join("\n").slice(0, 4_000);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const pending = this.db
        .prepare("SELECT request_id FROM work_dag_replan_requests WHERE work_item_id=? AND state='pending' LIMIT 1")
        .get(workItemId) as Row | undefined;
      if (pending) throw new Error("WORK_REPLAN_ALREADY_PENDING");

      const commentEventId = this.event(
        workItemId,
        work.activeWorkAttemptId,
        "dag.card_comment_added",
        JSON.stringify({
          dagRevision: input.expectedDagRevision,
          cardOriginRevision: sourceOriginRevision,
          nodeId: sourceNodeId,
          cardId: sourceCardId,
          body: commentBody,
          kind: "rework_request",
          sourceNodeId,
          sourceCardId,
          targetCapability,
          ...(targetNodeId ? { targetNodeId } : {}),
        }),
        now,
        { kind: input.actor.kind, id: actorId, source: actorSource },
      );

      const reworkEventId = this.event(
        workItemId,
        work.activeWorkAttemptId,
        "dag.card_rework_requested",
        JSON.stringify({
          dagRevision: input.expectedDagRevision,
          sourceNodeId,
          sourceCardId,
          ...(targetNodeId ? { targetNodeId } : {}),
          targetCapability,
          reason,
          ...(evidenceSummary ? { evidenceSummary } : {}),
          requestedByKind: input.actor.kind,
        }),
        now,
        { kind: input.actor.kind, id: actorId, source: actorSource },
        input.actor.kind === "human" ? { kind: "rework", ref: sourceCardId } : undefined,
      );

      const requestId = randomUUID();
      this.db
        .prepare(
          "INSERT INTO work_dag_replan_requests(request_id,work_item_id,requested_by,reason,deployment_id,state,proposal_id,created_at,consumed_at) VALUES(?,?,?,?,?,'pending',NULL,?,NULL)",
        )
        .run(requestId, workItemId, actorId, replanReason, null, now);
      this.event(
        workItemId,
        work.activeWorkAttemptId,
        "dag.replan_requested",
        JSON.stringify({ requestId, requestedBy: actorId, reason: replanReason }),
        now,
        { kind: input.actor.kind, id: actorId, source: actorSource },
      );
      this.db
        .prepare(
          "UPDATE work_items SET next_action_at=?,state_revision=state_revision+1,updated_at=? WHERE work_item_id=?",
        )
        .run(now, now, workItemId);

      const commentRow = this.db
        .prepare(
          "SELECT event_id,work_item_id,work_attempt_id,event_type,details,actor_kind,actor_id,actor_source,intervention_kind,intervention_ref,created_at FROM work_events WHERE event_id=?",
        )
        .get(commentEventId) as Row;
      const reworkRow = this.db
        .prepare(
          "SELECT event_id,work_item_id,work_attempt_id,event_type,details,actor_kind,actor_id,actor_source,intervention_kind,intervention_ref,created_at FROM work_events WHERE event_id=?",
        )
        .get(reworkEventId) as Row;
      const requestRow = this.db
        .prepare("SELECT * FROM work_dag_replan_requests WHERE request_id=?")
        .get(requestId) as Row;

      this.db.exec("COMMIT");
      return {
        comment: this.fromWorkEventRow(commentRow),
        reworkEvent: this.fromWorkEventRow(reworkRow),
        replanRequest: this.fromDagReplanRequestRow(requestRow),
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listDagCardComments(workItemId: string, dagRevision: number, nodeId: string): WorkEventRecord[] {
    const normalizedWorkItemId = requiredText(workItemId, 100);
    const normalizedNodeId = requiredText(nodeId, 200);
    if (!normalizedWorkItemId || !normalizedNodeId || !Number.isSafeInteger(dagRevision) || dagRevision < 1) {
      throw new Error("INVALID_DAG_CARD_COMMENT_QUERY");
    }
    const revisions = this.listDagRevisions(normalizedWorkItemId);
    const originRevision = revisions.find(
      (revision) =>
        revision.revision <= dagRevision && revision.graph.nodes.some((node) => node.id === normalizedNodeId),
    )?.revision;
    if (originRevision === undefined) throw new Error("DAG_CARD_NODE_NOT_FOUND");
    const rows = this.db
      .prepare(
        "SELECT event_id,work_item_id,work_attempt_id,event_type,details,actor_kind,actor_id,actor_source,intervention_kind,intervention_ref,created_at FROM work_events WHERE work_item_id=? AND event_type='dag.card_comment_added' AND (json_extract(details,'$.cardOriginRevision')=? OR (json_extract(details,'$.cardOriginRevision') IS NULL AND json_extract(details,'$.dagRevision')=?)) AND json_extract(details,'$.nodeId')=? ORDER BY event_id DESC LIMIT 200",
      )
      .all(normalizedWorkItemId, originRevision, originRevision, normalizedNodeId) as Row[];
    return rows
      .map((row) => ({
        eventId: Number(row.event_id),
        workItemId: String(row.work_item_id),
        workAttemptId: row.work_attempt_id == null ? null : String(row.work_attempt_id),
        eventType: String(row.event_type),
        details: row.details ? (JSON.parse(String(row.details)) as Record<string, unknown>) : null,
        actorKind: String(row.actor_kind ?? "unknown") as WorkActorKind,
        actorId: row.actor_id == null ? null : String(row.actor_id),
        actorSource: row.actor_source == null ? null : String(row.actor_source),
        interventionKind:
          row.intervention_kind == null ? null : (String(row.intervention_kind) as WorkInterventionKind),
        interventionRef: row.intervention_ref == null ? null : String(row.intervention_ref),
        createdAt: Number(row.created_at),
      }))
      .filter(
        (event) =>
          (event.details?.cardOriginRevision ?? event.details?.dagRevision) === originRevision &&
          event.details?.nodeId === normalizedNodeId,
      )
      .reverse();
  }

  private fromDagCardLineageRow(row: Row): WorkDagCardLineageRecord {
    return {
      cardId: String(row.card_id),
      workItemId: String(row.work_item_id),
      nodeId: String(row.node_id),
      originDagRevision: Number(row.origin_dag_revision),
      latestDagRevision: Number(row.latest_dag_revision),
      status: String(row.status) as WorkDagCardLineageRecord["status"],
      supersededAtRevision: row.superseded_at_revision == null ? null : Number(row.superseded_at_revision),
      reworkFromCardId: row.rework_from_card_id == null ? null : String(row.rework_from_card_id),
      causeFindingRef: row.cause_finding_ref == null ? null : String(row.cause_finding_ref),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  listDagCardLineage(workItemId: string): WorkDagCardLineageRecord[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM work_dag_card_lineage WHERE work_item_id=? ORDER BY origin_dag_revision ASC, node_id ASC",
        )
        .all(workItemId) as Row[]
    ).map((row) => this.fromDagCardLineageRow(row));
  }

  private fromDagCardMessageRow(row: Row): WorkDagCardMessageRecord {
    return {
      messageId: String(row.message_id),
      workItemId: String(row.work_item_id),
      dagRevision: Number(row.dag_revision),
      sourceNodeId: String(row.source_node_id),
      sourceCardId: String(row.source_card_id),
      sourceNodeExecutionId: row.source_node_execution_id == null ? null : String(row.source_node_execution_id),
      targetNodeId: String(row.target_node_id),
      targetCardId: String(row.target_card_id),
      targetExpertId: row.target_expert_id == null ? null : String(row.target_expert_id),
      mode: String(row.mode) as WorkDagCardMessageRecord["mode"],
      initiatorKind: String(row.initiator_kind) as WorkDagCardMessageRecord["initiatorKind"],
      senderId: String(row.sender_id),
      question: String(row.question),
      contextExcerpt: row.context_excerpt == null ? null : String(row.context_excerpt),
      requestVersion: Number(row.request_version),
      requestDigest: String(row.request_digest),
      status: String(row.status) as WorkDagCardMessageStatus,
      childTaskId: row.child_task_id == null ? null : String(row.child_task_id),
      childRunId: row.child_run_id == null ? null : String(row.child_run_id),
      replyText: row.reply_text == null ? null : String(row.reply_text),
      replyResultRef: row.reply_result_ref == null ? null : String(row.reply_result_ref),
      consumableByNodeExecutionId:
        row.consumable_by_node_execution_id == null ? null : String(row.consumable_by_node_execution_id),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      repliedAt: row.replied_at == null ? null : Number(row.replied_at),
    };
  }

  private resolveCardIdForNode(workItemId: string, nodeId: string): string {
    const lineage = this.db
      .prepare(
        "SELECT card_id FROM work_dag_card_lineage WHERE work_item_id=? AND node_id=? ORDER BY latest_dag_revision DESC LIMIT 1",
      )
      .get(workItemId, nodeId) as { card_id?: string } | undefined;
    if (lineage?.card_id) return String(lineage.card_id);
    const revisions = this.listDagRevisions(workItemId);
    const first = revisions.find((rev) => rev.graph.nodes.some((n) => n.id === nodeId));
    if (!first) throw new Error("DAG_CARD_NODE_NOT_FOUND");
    return `${workItemId}/${first.revision}/${nodeId}`;
  }

  addDagCardMessage(input: {
    workItemId: string;
    expectedDagRevision?: number;
    sourceNodeId: string;
    sourceNodeExecutionId?: string | null;
    targetNodeId: string;
    targetExpertId?: string | null;
    mode?: "consultation" | "recall" | "card_message";
    initiatorKind: "agent" | "human";
    senderId: string;
    question: string;
    contextExcerpt?: string | null;
    requestVersion?: number;
    requestDigest?: string;
    status?: WorkDagCardMessageStatus;
    childTaskId?: string | null;
    consumableByNodeExecutionId?: string | null;
    now?: number;
  }): WorkDagCardMessageRecord {
    const workItemId = requiredText(input.workItemId, 100);
    const sourceNodeId = requiredText(input.sourceNodeId, 200);
    const targetNodeId = requiredText(input.targetNodeId, 200);
    const senderId = requiredText(input.senderId, 200);
    const question = requiredText(input.question, 4000);
    const contextExcerpt = optionalText(input.contextExcerpt ?? undefined, 8000);
    const requestVersion = input.requestVersion ?? 1;
    const now = input.now ?? Date.now();
    if (
      !workItemId ||
      !sourceNodeId ||
      !targetNodeId ||
      !senderId ||
      !question ||
      !Number.isSafeInteger(requestVersion) ||
      requestVersion < 1 ||
      !Number.isFinite(now)
    ) {
      throw new Error("INVALID_DAG_CARD_MESSAGE");
    }
    const work = this.getWorkInternal(workItemId);
    if (work.currentDagRevision < 1) throw new Error("DAG_REVISION_NOT_FOUND");
    if (input.expectedDagRevision !== undefined && input.expectedDagRevision !== work.currentDagRevision) {
      throw new Error("STALE_DAG_REVISION");
    }
    const sourceCardId = this.resolveCardIdForNode(workItemId, sourceNodeId);
    const targetCardId = this.resolveCardIdForNode(workItemId, targetNodeId);
    const normalizedQuestion = question.replace(/\s+/g, " ").trim();
    const targetExpertId = optionalText(input.targetExpertId ?? undefined, 200);
    const mode = input.mode ?? "card_message";
    const requestDigest =
      input.requestDigest ??
      createHash("sha256")
        .update(
          JSON.stringify({
            sourceCardId,
            targetCardId,
            targetExpertId,
            mode,
            question: normalizedQuestion,
            contextExcerpt,
          }),
        )
        .digest("hex");

    const activeSourceExec =
      input.consumableByNodeExecutionId !== undefined
        ? input.consumableByNodeExecutionId
        : (this.listDagExecutions(workItemId)
            .filter((e) => e.nodeId === sourceNodeId && e.state === "running")
            .sort((a, b) => b.generation - a.generation)[0]?.nodeExecutionId ?? null);

    const status: WorkDagCardMessageStatus =
      input.status ?? (input.childTaskId ? "queued" : activeSourceExec ? "queued" : "waiting_for_execution");

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare(
          "SELECT * FROM work_dag_card_messages WHERE work_item_id=? AND source_card_id=? AND target_card_id=? AND request_digest=? AND request_version=?",
        )
        .get(workItemId, sourceCardId, targetCardId, requestDigest, requestVersion) as Row | undefined;
      if (existing) {
        this.db.exec("COMMIT");
        return this.fromDagCardMessageRow(existing);
      }
      const messageId = randomUUID();
      this.db
        .prepare(
          `INSERT INTO work_dag_card_messages(
            message_id,work_item_id,dag_revision,source_node_id,source_card_id,source_node_execution_id,
            target_node_id,target_card_id,target_expert_id,mode,initiator_kind,sender_id,question,
            context_excerpt,request_version,request_digest,status,child_task_id,child_run_id,
            reply_text,reply_result_ref,consumable_by_node_execution_id,created_at,updated_at,replied_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,?,?,?,NULL)`,
        )
        .run(
          messageId,
          workItemId,
          work.currentDagRevision,
          sourceNodeId,
          sourceCardId,
          input.sourceNodeExecutionId ?? activeSourceExec,
          targetNodeId,
          targetCardId,
          targetExpertId,
          mode,
          input.initiatorKind,
          senderId,
          question,
          contextExcerpt,
          requestVersion,
          requestDigest,
          status,
          input.childTaskId ?? null,
          activeSourceExec,
          now,
          now,
        );
      this.event(
        workItemId,
        work.activeWorkAttemptId,
        "dag.card_message_sent",
        JSON.stringify({
          messageId,
          dagRevision: work.currentDagRevision,
          sourceNodeId,
          sourceCardId,
          targetNodeId,
          targetCardId,
          targetExpertId,
          mode,
          childTaskId: input.childTaskId ?? null,
          status,
        }),
        now,
        {
          kind: input.initiatorKind,
          id: senderId,
          source: input.initiatorKind === "agent" ? "dag_collaboration" : "admin_ui",
        },
      );
      const inserted = this.db.prepare("SELECT * FROM work_dag_card_messages WHERE message_id=?").get(messageId) as Row;
      this.db.exec("COMMIT");
      return this.fromDagCardMessageRow(inserted);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getDagCardMessage(messageId: string): WorkDagCardMessageRecord {
    const row = this.db.prepare("SELECT * FROM work_dag_card_messages WHERE message_id=?").get(messageId) as
      Row | undefined;
    if (!row) throw new Error("DAG_CARD_MESSAGE_NOT_FOUND");
    return this.fromDagCardMessageRow(row);
  }

  listDagCardMessages(workItemId: string, nodeId?: string, limit = 200): WorkDagCardMessageRecord[] {
    const safeLimit = Math.max(1, Math.min(500, limit));
    const rows = nodeId
      ? (this.db
          .prepare(
            "SELECT * FROM work_dag_card_messages WHERE work_item_id=? AND (source_node_id=? OR target_node_id=?) ORDER BY created_at ASC, rowid ASC LIMIT ?",
          )
          .all(workItemId, nodeId, nodeId, safeLimit) as Row[])
      : (this.db
          .prepare(
            "SELECT * FROM work_dag_card_messages WHERE work_item_id=? ORDER BY created_at ASC, rowid ASC LIMIT ?",
          )
          .all(workItemId, safeLimit) as Row[]);
    return rows.map((row) => this.fromDagCardMessageRow(row));
  }

  syncDagCardMessageFromTask(
    messageId: string,
    task: { taskId: string; status: string; runId?: string | null; result?: string | null },
    now = Date.now(),
  ): WorkDagCardMessageRecord {
    const existing = this.getDagCardMessage(messageId);
    let nextStatus: WorkDagCardMessageStatus = existing.status;
    let replyText = existing.replyText;
    let replyResultRef = existing.replyResultRef;
    let repliedAt = existing.repliedAt;
    if (task.status === "queued") nextStatus = "queued";
    else if (task.status === "running") nextStatus = "running";
    else if (task.status === "succeeded") {
      nextStatus = "answered";
      replyText = (task.result ?? "").trim().slice(0, 8000) || null;
      replyResultRef = `expert-task:${task.taskId}`;
      repliedAt = existing.repliedAt ?? now;
    } else if (task.status === "failed" || task.status === "cancelled") {
      nextStatus = "failed";
      replyText = (task.result ?? task.status).trim().slice(0, 4000) || null;
      replyResultRef = `expert-task:${task.taskId}`;
      repliedAt = existing.repliedAt ?? now;
    }
    const childRunId = task.runId ?? existing.childRunId;
    if (
      nextStatus !== existing.status ||
      replyText !== existing.replyText ||
      childRunId !== existing.childRunId ||
      repliedAt !== existing.repliedAt
    ) {
      this.db
        .prepare(
          "UPDATE work_dag_card_messages SET status=?,child_run_id=?,reply_text=?,reply_result_ref=?,updated_at=?,replied_at=? WHERE message_id=?",
        )
        .run(nextStatus, childRunId, replyText, replyResultRef, now, repliedAt, messageId);
      if (nextStatus === "answered" || nextStatus === "failed") {
        this.event(
          existing.workItemId,
          null,
          "dag.card_message_replied",
          JSON.stringify({
            messageId,
            sourceCardId: existing.sourceCardId,
            targetCardId: existing.targetCardId,
            childTaskId: task.taskId,
            status: nextStatus,
          }),
          now,
          { kind: "agent", id: existing.targetExpertId ?? "expert", source: "dag_collaboration" },
        );
      }
    }
    return this.getDagCardMessage(messageId);
  }

  listDagRevisions(workItemId: string): WorkDagRevisionRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM work_dag_revisions WHERE work_item_id=? ORDER BY revision")
        .all(workItemId) as Row[]
    ).map((row) => this.fromDagRevisionRow(row));
  }

  listDagProposals(workItemId: string): WorkDagProposalRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM work_dag_proposals WHERE work_item_id=? ORDER BY created_at,proposal_id")
        .all(workItemId) as Row[]
    ).map((row) => this.fromDagProposalRow(row));
  }

  listDagReplanRequests(workItemId: string): WorkDagReplanRequestRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM work_dag_replan_requests WHERE work_item_id=? ORDER BY created_at,request_id")
        .all(workItemId) as Row[]
    ).map((row) => ({
      requestId: String(row.request_id),
      workItemId: String(row.work_item_id),
      requestedBy: String(row.requested_by),
      reason: String(row.reason),
      deploymentId: row.deployment_id == null ? null : String(row.deployment_id),
      state: String(row.state) as WorkDagReplanRequestRecord["state"],
      proposalId: row.proposal_id == null ? null : String(row.proposal_id),
      createdAt: Number(row.created_at),
      consumedAt: row.consumed_at == null ? null : Number(row.consumed_at),
    }));
  }

  requestDagReplan(
    workItemId: string,
    principalId: string,
    scope: string,
    expectedWorkRevision: number,
    reason: string,
    now = Date.now(),
    options: { deploymentId?: string; actor?: WorkEventActor } = {},
  ): WorkDagReplanRequestRecord {
    const normalizedReason = requiredText(reason, 2_000);
    const deploymentId = options.deploymentId === undefined ? null : requiredText(options.deploymentId, 100);
    if (options.deploymentId !== undefined && !deploymentId) throw new Error("INVALID_RERUN_DEPLOYMENT_ID");
    if (!normalizedReason) throw new Error("INVALID_DAG_REPLAN_REQUEST");
    const rerunRevision = /^rerun@(\d+):/.exec(normalizedReason);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workItemId, principalId, scope);
      if (work.stateRevision !== expectedWorkRevision) throw new Error("STALE_WORK_REVISION");
      if (TERMINAL_WORK_STATUSES.has(work.status)) throw new Error("WORK_ALREADY_TERMINAL");
      if (work.orchestrationEngine !== "dynamic-dag") {
        throw new Error("WORK_REPLAN_REQUIRES_DYNAMIC_DAG");
      }
      if (rerunRevision) {
        if (
          (work.status !== "queued" && work.status !== "blocked") ||
          (work.status === "queued" && work.currentDagRevision > 0)
        ) {
          throw new Error("WORK_RERUN_UNSUPPORTED_STATUS");
        }
        if (work.activeWorkAttemptId) throw new Error("WORK_RERUN_ACTIVE_ATTEMPT");
        if (work.orchestrationLeaseUntil !== null && work.orchestrationLeaseUntil > now) {
          throw new Error("WORK_ORCHESTRATION_BUSY");
        }
        const unsafeExecution = this.db
          .prepare(
            "SELECT node_execution_id FROM work_dag_executions WHERE work_item_id=? AND state IN ('claimed','running','external_outcome_unknown') LIMIT 1",
          )
          .get(workItemId) as Row | undefined;
        if (unsafeExecution) throw new Error("WORK_RERUN_UNSAFE_EXECUTION");
        if (Number(rerunRevision[1]) !== work.stateRevision + 1) throw new Error("INVALID_WORK_RERUN_REVISION");
      }
      const existing = this.db
        .prepare(
          "SELECT * FROM work_dag_replan_requests WHERE work_item_id=? AND state='pending' ORDER BY created_at,request_id LIMIT 1",
        )
        .get(workItemId) as Row | undefined;
      if (existing) {
        if (rerunRevision) throw new Error("WORK_RERUN_ALREADY_PENDING");
        this.db.exec("COMMIT");
        return this.fromDagReplanRequestRow(existing);
      }
      const requestId = randomUUID();
      this.db
        .prepare(
          "INSERT INTO work_dag_replan_requests(request_id,work_item_id,requested_by,reason,deployment_id,state,proposal_id,created_at,consumed_at) VALUES(?,?,?,?,?,'pending',NULL,?,NULL)",
        )
        .run(requestId, workItemId, principalId, normalizedReason, deploymentId, now);
      this.event(
        workItemId,
        work.activeWorkAttemptId,
        "dag.replan_requested",
        JSON.stringify({
          requestId,
          requestedBy: principalId,
          reason: normalizedReason,
          ...(deploymentId ? { deploymentId } : {}),
        }),
        now,
        options.actor,
        options.actor ? { kind: "manual_replan", ref: requestId } : undefined,
      );
      if (rerunRevision) {
        const startingStateRevision = Number(rerunRevision[1]);
        if (startingStateRevision !== work.stateRevision + 1) throw new Error("INVALID_WORK_RERUN_REVISION");
        const changed = this.db
          .prepare(
            "UPDATE work_items SET status='queued',blocked_reason=NULL,blocked_context=NULL,blocked_at=NULL,resume_condition=NULL,blocked_by_type=NULL,blocked_by_ref=NULL,state_revision=?,updated_at=? WHERE work_item_id=? AND state_revision=?",
          )
          .run(startingStateRevision, now, workItemId, work.stateRevision);
        if (changed.changes !== 1) throw new Error("STALE_WORK_REVISION");
        this.event(
          workItemId,
          null,
          "work.rerun_requested",
          JSON.stringify({
            requestId,
            requestedBy: principalId,
            reason: normalizedReason.replace(/^rerun@\d+:\s*/, ""),
            ...(deploymentId ? { deploymentId } : {}),
            startingStateRevision,
          }),
          now,
        );
      }
      const row = this.db.prepare("SELECT * FROM work_dag_replan_requests WHERE request_id=?").get(requestId) as Row;
      this.db.exec("COMMIT");
      return this.fromDagReplanRequestRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  consumeDagReplanRequest(requestId: string, proposalId: string | null, now = Date.now()): WorkDagReplanRequestRecord {
    const changed = this.db
      .prepare(
        "UPDATE work_dag_replan_requests SET state='consumed',proposal_id=?,consumed_at=? WHERE request_id=? AND state='pending'",
      )
      .run(proposalId, now, requestId);
    const row = this.db.prepare("SELECT * FROM work_dag_replan_requests WHERE request_id=?").get(requestId) as
      Row | undefined;
    if (changed.changes !== 1) {
      if (row && row.state === "consumed" && (row.proposal_id ?? null) === proposalId) {
        return this.fromDagReplanRequestRow(row);
      }
      throw new Error("DAG_REPLAN_REQUEST_NOT_PENDING");
    }
    if (!row) throw new Error("DAG_REPLAN_REQUEST_NOT_FOUND");
    return this.fromDagReplanRequestRow(row);
  }

  listDagExecutions(workItemId: string): WorkDagNodeExecutionRecord[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM work_dag_executions WHERE work_item_id=? ORDER BY created_dag_revision,node_id,generation",
        )
        .all(workItemId) as Row[]
    ).map((row) => this.fromDagExecutionRow(row));
  }

  listDagLateResults(workItemId: string): WorkDagLateResultRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM work_dag_late_results WHERE work_item_id=? ORDER BY late_result_id")
        .all(workItemId) as Row[]
    ).map((row) => ({
      lateResultId: Number(row.late_result_id),
      workItemId: String(row.work_item_id),
      nodeExecutionId: String(row.node_execution_id),
      nodeId: String(row.node_id),
      ownerId: String(row.owner_id),
      fence: Number(row.fence),
      currentState: String(row.current_state) as WorkDagLateResultRecord["currentState"],
      currentFence: Number(row.current_fence),
      disposition: String(row.disposition) as WorkDagLateResultRecord["disposition"],
      result: JSON.parse(String(row.result_json)) as DagNodeResult,
      resultDigest: String(row.result_digest),
      createdAt: Number(row.created_at),
    }));
  }

  listDagFacts(workItemId: string): WorkDagFactRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM work_dag_facts WHERE work_item_id=? ORDER BY created_at,fact_id")
        .all(workItemId) as Row[]
    ).map((row) => ({
      factId: String(row.fact_id),
      workItemId: String(row.work_item_id),
      key: String(row.fact_key),
      value: JSON.parse(String(row.value_json)) as WorkDagFactRecord["value"],
      subjectRevision: row.subject_revision == null ? null : String(row.subject_revision),
      resourceIdentity: row.resource_identity == null ? null : String(row.resource_identity),
      sourceExecutionId: String(row.source_execution_id),
      contractVersion: String(row.contract_version ?? ""),
      contractDigest: String(row.contract_digest ?? ""),
      requirementSemanticsDigest: String(row.requirement_semantics_digest ?? ""),
      relevantPolicyDigest: String(row.relevant_policy_digest ?? ""),
      createdAt: Number(row.created_at),
    }));
  }

  getDeliveryExecutionAttempt(workItemId: string, executionId: string): string | null {
    const execution = this.db
      .prepare(
        "SELECT external_ref, created_dag_revision FROM work_dag_executions WHERE work_item_id=? AND node_execution_id=?",
      )
      .get(workItemId, executionId) as { external_ref: string | null; created_dag_revision: number } | undefined;
    if (!execution) return null;
    const ref = execution.external_ref?.split("#authority=", 1)[0];
    const taskIdPrefix = "expert-task:";
    const taskKeyPrefix = "expert-task-key:";
    const taskClause = ref?.startsWith(taskIdPrefix)
      ? "task_id=?"
      : ref?.startsWith(taskKeyPrefix)
        ? "idempotency_key=?"
        : null;
    if (ref && taskClause) {
      const key = ref.slice((taskClause === "task_id=?" ? taskIdPrefix : taskKeyPrefix).length);
      const rows = this.db
        .prepare(`SELECT work_attempt_id FROM expert_tasks WHERE work_item_id=? AND ${taskClause}`)
        .all(workItemId, key) as Array<{ work_attempt_id: string | null }>;
      return rows.length === 1 ? rows[0]!.work_attempt_id : null;
    }
    return this.getDagRevision(workItemId, execution.created_dag_revision).attemptId;
  }

  listDagEvidence(workItemId: string): WorkDagEvidenceRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM work_dag_evidence WHERE work_item_id=? ORDER BY created_at,evidence_id")
        .all(workItemId) as Row[]
    ).map((row) => ({
      evidenceId: String(row.evidence_id),
      workItemId: String(row.work_item_id),
      type: String(row.evidence_type),
      passed: Number(row.passed) === 1,
      subjectRevision: row.subject_revision == null ? null : String(row.subject_revision),
      resourceIdentity: row.resource_identity == null ? null : String(row.resource_identity),
      verifierIdentity: String(row.verifier_identity),
      artifactRef: row.artifact_ref == null ? null : String(row.artifact_ref),
      sourceExecutionId: String(row.source_execution_id),
      requirementSemanticsDigest: String(row.requirement_semantics_digest ?? ""),
      contractVersion: String(row.contract_version ?? ""),
      contractDigest: String(row.contract_digest ?? ""),
      relevantPolicyDigest: String(row.relevant_policy_digest ?? ""),
      environmentRevision: row.environment_revision == null ? null : Number(row.environment_revision),
      environmentImageRef: row.environment_image_ref == null ? null : String(row.environment_image_ref),
      environmentImageDigest: row.environment_image_digest == null ? null : String(row.environment_image_digest),
      environmentIdentity: row.environment_identity == null ? null : String(row.environment_identity),
      verificationStepId: row.verification_step_id == null ? null : String(row.verification_step_id),
      executionContractId: row.execution_contract_id == null ? null : String(row.execution_contract_id),
      executionContractDigest: row.execution_contract_digest == null ? null : String(row.execution_contract_digest),
      providerId: row.provider_id == null ? null : String(row.provider_id),
      providerVersion: row.provider_version == null ? null : String(row.provider_version),
      createdAt: Number(row.created_at),
    }));
  }

  listDagArtifacts(workItemId: string): WorkDagArtifactRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM work_dag_artifacts WHERE work_item_id=? ORDER BY created_at,artifact_id")
        .all(workItemId) as Row[]
    ).map((row) => ({
      artifactId: String(row.artifact_id),
      workItemId: String(row.work_item_id),
      type: String(row.artifact_type),
      ref: String(row.artifact_ref),
      subjectRevision: row.subject_revision == null ? null : String(row.subject_revision),
      resourceIdentity: row.resource_identity == null ? null : String(row.resource_identity),
      sourceExecutionId: String(row.source_execution_id),
      contractVersion: String(row.contract_version ?? ""),
      contractDigest: String(row.contract_digest ?? ""),
      requirementSemanticsDigest: String(row.requirement_semantics_digest ?? ""),
      relevantPolicyDigest: String(row.relevant_policy_digest ?? ""),
      createdAt: Number(row.created_at),
    }));
  }

  listDagDecisions(workItemId: string): WorkDagDecisionRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM work_dag_decisions WHERE work_item_id=? ORDER BY decision_id")
        .all(workItemId) as Row[]
    ).map((row) => ({
      decisionId: Number(row.decision_id),
      workItemId: String(row.work_item_id),
      workStateRevision: Number(row.work_state_revision),
      dagRevision: Number(row.dag_revision),
      requirementRevision: Number(row.requirement_revision),
      subjectRevision: row.subject_revision == null ? null : String(row.subject_revision),
      action: String(row.action),
      nodeId: row.node_id == null ? null : String(row.node_id),
      reasonCode: String(row.reason_code),
      requirementIds: JSON.parse(String(row.requirement_ids_json)) as string[],
      policyRef: String(row.policy_ref),
      idempotencyRef: row.idempotency_ref == null ? null : String(row.idempotency_ref),
      resultRef: row.result_ref == null ? null : String(row.result_ref),
      createdAt: Number(row.created_at),
    }));
  }

  private isCurrentDagOutput(
    kind: "fact" | "evidence" | "artifact",
    keyOrType: string,
    record: {
      value?: WorkDagFactRecord["value"];
      evidenceId?: string;
      passed?: boolean;
      verifierIdentity?: string;
      artifactRef?: string | null;
      artifactId?: string;
      ref?: string;
      subjectRevision: string | null;
      resourceIdentity: string | null;
      sourceExecutionId: string;
      contractVersion: string;
      contractDigest: string;
      requirementSemanticsDigest: string;
      relevantPolicyDigest: string;
      environmentRevision?: number | null;
      environmentImageRef?: string | null;
      environmentImageDigest?: string | null;
      environmentIdentity?: string | null;
    },
    work: WorkItemRecord,
    currentRequirementSnapshot: RequirementSnapshot,
    currentOutputSnapshot: WorkDagOutputContractSnapshot | null,
    currentObligations: readonly DagObligation[],
    currentResourceSubjects: Readonly<Record<string, string>>,
    executionsById: ReadonlyMap<string, WorkDagNodeExecutionRecord>,
    revisionCache: Map<number, WorkDagRevisionRecord>,
    requirementCache: Map<number, RequirementSnapshot>,
  ): boolean {
    if (!currentOutputSnapshot || !record.contractVersion || !record.contractDigest || !record.sourceExecutionId) {
      return false;
    }
    const contract =
      kind === "fact"
        ? getFactContract(keyOrType, currentOutputSnapshot)
        : kind === "evidence"
          ? getEvidenceContract(keyOrType, currentOutputSnapshot)
          : getArtifactContract(keyOrType, currentOutputSnapshot);
    if (!contract || record.contractVersion !== currentOutputSnapshot.version) {
      return false;
    }
    if (record.sourceExecutionId.startsWith("planner:")) {
      return (
        contract.producers.some((producer) => producer.kind === "platform") &&
        contract.validity.subject === "none" &&
        contract.validity.requirementSemantics === "none" &&
        contract.validity.policyContext === "none" &&
        record.subjectRevision === null &&
        record.resourceIdentity === null &&
        !record.requirementSemanticsDigest &&
        !record.relevantPolicyDigest
      );
    }
    const sourceExecution = executionsById.get(record.sourceExecutionId);
    if (!sourceExecution || !["succeeded", "failed"].includes(sourceExecution.state)) return false;
    if (record.resourceIdentity !== sourceExecution.resourceIdentity) return false;
    const platformApprovalFact =
      kind === "fact" && (keyOrType === "approval.work_completion" || keyOrType === "approval.publish_work_branch");
    const sourceResult = sourceExecution.result;
    if (!platformApprovalFact && (!sourceResult || sourceResult.status !== sourceExecution.state)) {
      return false;
    }
    const sourceOutputMatches =
      platformApprovalFact ||
      (kind === "fact"
        ? sourceResult?.facts?.some((item) => item.key === keyOrType && Object.is(item.value, record.value)) === true
        : kind === "evidence"
          ? sourceResult?.evidence?.some(
              (item) =>
                item.type === keyOrType &&
                item.passed === record.passed &&
                item.subjectRevision === record.subjectRevision &&
                (item.resourceIdentity ?? sourceExecution.resourceIdentity) === record.resourceIdentity &&
                item.verifierIdentity.trim() === record.verifierIdentity &&
                (item.artifactRef?.trim() || null) === (record.artifactRef ?? null) &&
                (!item.evidenceId?.trim() || item.evidenceId.trim() === record.evidenceId),
            ) === true
          : sourceResult?.artifacts?.some(
              (item) =>
                item.artifactId === record.artifactId &&
                item.type === keyOrType &&
                item.ref.trim() === record.ref &&
                item.subjectRevision === record.subjectRevision &&
                (item.resourceIdentity ?? sourceExecution.resourceIdentity) === record.resourceIdentity,
            ) === true);
    if (!sourceOutputMatches) return false;
    let sourceRevision: WorkDagRevisionRecord;
    try {
      sourceRevision =
        revisionCache.get(sourceExecution.createdDagRevision) ??
        this.getDagRevision(work.workItemId, sourceExecution.createdDagRevision);
      revisionCache.set(sourceExecution.createdDagRevision, sourceRevision);
    } catch {
      return false;
    }
    const sourceSnapshot = sourceRevision.outputContractSnapshot;
    if (!sourceSnapshot || sourceSnapshot.version !== record.contractVersion) return false;
    const sourceContract =
      kind === "fact"
        ? getFactContract(keyOrType, sourceSnapshot)
        : kind === "evidence"
          ? getEvidenceContract(keyOrType, sourceSnapshot)
          : getArtifactContract(keyOrType, sourceSnapshot);
    if (
      !sourceContract ||
      sourceContract.digest !== record.contractDigest ||
      workDagOutputContractCompatibilityDigest(sourceContract) !== workDagOutputContractCompatibilityDigest(contract)
    ) {
      return false;
    }
    const sourceNode = sourceRevision.graph.nodes.find((node) => node.id === sourceExecution.nodeId);
    if (!sourceNode) return false;
    if (kind === "fact" && (keyOrType === "approval.work_completion" || keyOrType === "approval.publish_work_branch")) {
      const expectedDecision = record.value === true ? "approved" : record.value === false ? "rejected" : null;
      if (!expectedDecision) return false;
      const approvals = this.listApprovals(work.workItemId);
      if (keyOrType === "approval.work_completion") {
        if (!record.subjectRevision) return false;
        const approval = approvals
          .filter(
            (item) =>
              item.approvalScope === "work_completion" &&
              item.subjectType === "workspace_revision" &&
              item.subjectRevision === record.subjectRevision,
          )
          .at(-1);
        const latestSucceededAttempt = this.listAttempts(work.workItemId)
          .filter((attempt) => attempt.status === "succeeded")
          .at(-1);
        if (
          !approval ||
          approval.stale ||
          approval.decision !== expectedDecision ||
          !latestSucceededAttempt ||
          approval.workAttemptId !== latestSucceededAttempt.workAttemptId ||
          (sourceRevision.attemptId !== null && sourceRevision.attemptId !== approval.workAttemptId)
        ) {
          return false;
        }
      } else {
        const prefix = "approval:" + work.workItemId + ":publish_work_branch:";
        const approvalSubject = sourceExecution.externalRef?.startsWith(prefix)
          ? sourceExecution.externalRef.slice(prefix.length)
          : "";
        if (!approvalSubject) return false;
        const approval = approvals
          .filter(
            (item) =>
              item.approvalScope === "publish_work_branch" &&
              item.subjectType === "publication_artifact" &&
              item.subjectRevision === approvalSubject,
          )
          .at(-1);
        if (!approval || approval.stale || approval.decision !== expectedDecision) return false;
      }
    }
    const sourceResource = canonicalResourceIdentity(sourceNode.resource, sourceSnapshot.primaryResource);
    if (
      sourceContract.scope === "resource" &&
      canonicalResourceIdentity(record.resourceIdentity, sourceSnapshot.primaryResource) !== sourceResource
    ) {
      return false;
    }
    if (
      !sourceContract.producers.some(
        (producer) =>
          producer.kind === sourceNode.kind &&
          producer.capability === sourceNode.capability &&
          producer.resource === sourceResource,
      )
    ) {
      return false;
    }
    const sourceRequirementRevision =
      sourceExecution.boundRequirementRevision ?? sourceRevision.requirementSnapshotRevision;
    let sourceRequirementSnapshot: RequirementSnapshot;
    try {
      sourceRequirementSnapshot =
        requirementCache.get(sourceRequirementRevision) ??
        this.getRequirementSnapshot(work.workItemId, sourceRequirementRevision);
      requirementCache.set(sourceRequirementRevision, sourceRequirementSnapshot);
    } catch {
      return false;
    }
    if (sourceRequirementSnapshot.policyContextDigest !== sourceSnapshot.policyContextDigest) return false;
    if (sourceContract.validity.policyContext === "required" && !sourceRequirementSnapshot.policyContext) return false;

    const canonicalResource =
      contract.scope === "resource"
        ? canonicalResourceIdentity(record.resourceIdentity, currentOutputSnapshot.primaryResource)
        : null;
    if (
      contract.scope === "resource" &&
      !canonicalResource &&
      !(record.resourceIdentity === "workspace" && !currentOutputSnapshot.primaryResource)
    )
      return false;
    const subjectContext: DagContext = {
      subject: work.currentSubjectRevision,
      primaryResource: dagPrimaryResourceIdentity(work, currentRequirementSnapshot),
      resourceSubjects: currentResourceSubjects,
      facts: {},
      evidence: [],
      artifacts: [],
      blockers: [],
      cancelled: false,
    };
    if (contract.validity.subject === "resource_subject") {
      const expectedSubject = subjectForResource(subjectContext, record.resourceIdentity);
      if (!expectedSubject || record.subjectRevision !== expectedSubject) return false;
    } else if (contract.validity.subject === "work_subject") {
      if (!work.currentSubjectRevision || record.subjectRevision !== work.currentSubjectRevision) return false;
    }
    const expectedPolicyDigest =
      contract.validity.policyContext === "required"
        ? workDagRelevantPolicyDigest(
            currentRequirementSnapshot.policyContext,
            canonicalResource,
            sourceNode.kind === "external_action" ? sourceNode.capability : undefined,
          )
        : "";
    if (
      contract.validity.policyContext === "required" &&
      (!expectedPolicyDigest || record.relevantPolicyDigest !== expectedPolicyDigest)
    ) {
      return false;
    }
    if (contract.validity.requirementSemantics === "required") {
      const expectedSemanticsDigest = outputRequirementSemanticsDigest(
        currentObligations,
        kind,
        keyOrType,
        canonicalResource,
        expectedPolicyDigest,
        sourceContract.digest,
      );
      if (!record.requirementSemanticsDigest || record.requirementSemanticsDigest !== expectedSemanticsDigest) {
        return false;
      }
    }
    if (contract.validity.environment === "required") {
      const latestAttempt = this.listAttempts(work.workItemId).at(-1);
      const resourceLookupKey = canonicalResource ?? record.resourceIdentity ?? "workspace";
      const workspace = (() => {
        if (!latestAttempt) return null;
        const direct = this.getWorkspaceForResource(latestAttempt.workAttemptId, resourceLookupKey, {
          workItemId: work.workItemId,
          revision: work.currentRequirementRevision,
          snapshot: currentRequirementSnapshot,
        });
        if (direct) return direct;
        if (resourceLookupKey.startsWith("repo:")) {
          const repoId = resourceLookupKey.slice("repo:".length);
          const binding = latestAttempt.dispatchBinding as
            { workspaceAuthorization?: { repositories?: Array<{ repository?: { id?: string } }> } } | undefined;
          const authorized = Boolean(
            binding?.workspaceAuthorization?.repositories?.some((entry) => entry.repository?.id === repoId),
          );
          if (authorized) {
            if (latestAttempt.workspaceId) {
              const shared = this.getWorkspace(latestAttempt.workspaceId);
              if (shared && shared.state !== "removed" && shared.state !== "failed") return shared;
            }
            for (const candidate of [...this.listAttempts(work.workItemId)].reverse()) {
              if (!candidate.workspaceId) continue;
              const shared = this.getWorkspace(candidate.workspaceId);
              if (shared && shared.state !== "removed" && shared.state !== "failed") return shared;
            }
          }
        }
        return null;
      })();
      const sshBinding = workspace ? this.getWorkspaceExecutionBinding(workspace.workspaceKey) : null;
      if (sshBinding?.kind === "ssh-target") {
        if (
          record.environmentRevision != null ||
          record.environmentImageRef != null ||
          record.environmentImageDigest != null ||
          record.environmentIdentity !== `ssh-target:${sshBinding.targetRef}`
        ) {
          return false;
        }
      } else {
        if (
          record.environmentRevision == null ||
          !record.environmentImageRef ||
          !record.environmentImageDigest ||
          !record.environmentIdentity
        ) {
          return false;
        }
        if (
          !workspace ||
          (workspace.environmentFailureRevision !== null &&
            workspace.environmentFailureRevision === workspace.environmentRevision)
        ) {
          return false;
        }
        const currentImageRef =
          workspace.environmentRevision === 0 ? workspace.environmentBaseImageRef : workspace.environmentImage;
        const currentImageDigest =
          workspace.environmentRevision === 0 ? workspace.environmentBaseImageDigest : workspace.environmentImageDigest;
        const currentIdentity =
          workspace.environmentRevision === 0 && currentImageDigest
            ? "workspace:" + workspace.workspaceKey + "|rev:0|image:" + currentImageDigest
            : workspace.environmentIdentity;
        if (
          workspace.environmentRevision !== record.environmentRevision ||
          currentImageRef !== record.environmentImageRef ||
          currentImageDigest !== record.environmentImageDigest ||
          currentIdentity !== record.environmentIdentity
        ) {
          return false;
        }
      }
    }
    return true;
  }

  getDagContext(workItemId: string): DagContext {
    let work = this.getWorkInternal(workItemId);
    if (work.currentRequirementRevision === 0) {
      this.ensureRequirementSnapshot(workItemId);
      work = this.getWorkInternal(workItemId);
    }
    const requirementSnapshot = this.getRequirementSnapshot(workItemId, work.currentRequirementRevision);
    const resourceSubjects = this.listDagResourceSubjects(workItemId);
    const primaryResource = dagPrimaryResourceIdentity(work, requirementSnapshot);
    const authorizedResources = [
      ...Object.keys(resourceSubjects),
      ...Object.keys(requirementSnapshot.policyContext?.resourcePolicies ?? {}),
      ...(requirementSnapshot.policyContext?.repository
        ? ["repo:" + requirementSnapshot.policyContext.repository.repositoryId]
        : []),
      ...(primaryResource ? [primaryResource] : ["workspace"]),
    ];
    const latestAttempt = this.listAttempts(workItemId).at(-1) ?? null;
    const resourceEnvironments: Record<
      string,
      {
        revision: number;
        imageRef: string | null;
        imageDigest: string | null;
        identity: string | null;
        mutationFailure?: { revision: number; errorCode: string; at: number } | null;
      }
    > = {};
    for (const resource of authorizedResources) {
      const workspace = latestAttempt
        ? this.getWorkspaceForResource(latestAttempt.workAttemptId, resource, {
            workItemId,
            revision: work.currentRequirementRevision,
            snapshot: requirementSnapshot,
          })
        : null;
      if (!workspace) continue;
      const imageRef =
        workspace.environmentRevision === 0 ? workspace.environmentBaseImageRef : workspace.environmentImage;
      const imageDigest =
        workspace.environmentRevision === 0 ? workspace.environmentBaseImageDigest : workspace.environmentImageDigest;
      const identity =
        workspace.environmentRevision === 0 && imageDigest
          ? "workspace:" + workspace.workspaceKey + "|rev:0|image:" + imageDigest
          : workspace.environmentIdentity;
      resourceEnvironments[canonicalResourceIdentity(resource, primaryResource) ?? "workspace"] = {
        revision: workspace.environmentRevision,
        imageRef,
        imageDigest,
        identity,
        mutationFailure:
          workspace.environmentFailureRevision === workspace.environmentRevision &&
          workspace.environmentFailureCode &&
          workspace.environmentFailureAt !== null
            ? {
                revision: workspace.environmentFailureRevision,
                errorCode: workspace.environmentFailureCode,
                at: workspace.environmentFailureAt,
              }
            : null,
      };
    }
    const currentDagRevision =
      work.currentDagRevision > 0 ? this.getDagRevision(workItemId, work.currentDagRevision) : null;
    const revisionCache = new Map<number, WorkDagRevisionRecord>();
    if (currentDagRevision) revisionCache.set(work.currentDagRevision, currentDagRevision);
    const requirementCache = new Map<number, RequirementSnapshot>([
      [work.currentRequirementRevision, requirementSnapshot],
    ]);
    const currentOutputSnapshot = currentDagRevision?.outputContractSnapshot ?? null;
    const currentObligations = effectiveObligations(
      requirementSnapshot.requirements,
      requirementSnapshot.unresolved,
      requirementSnapshot.policyObligations,
    );
    const executionRecords = this.listDagExecutions(workItemId);
    const executionsById = new Map(executionRecords.map((execution) => [execution.nodeExecutionId, execution]));
    const factRecords = this.listDagFacts(workItemId);
    const factContext: DagContext = {
      subject: work.currentSubjectRevision,
      primaryResource,
      resourceSubjects,
      facts: {},
      evidence: [],
      artifacts: [],
      blockers: [],
      cancelled: false,
    };
    const facts: Record<string, WorkDagFactRecord["value"]> = {};
    const projectedFacts = factRecords.map((fact) => {
      const stale =
        work.orchestrationEngine === "dynamic-dag"
          ? !this.isCurrentDagOutput(
              "fact",
              fact.key,
              fact,
              work,
              requirementSnapshot,
              currentOutputSnapshot,
              currentObligations,
              resourceSubjects,
              executionsById,
              revisionCache,
              requirementCache,
            )
          : fact.subjectRevision !== null &&
            fact.subjectRevision !== subjectForResource(factContext, fact.resourceIdentity);
      const projection = {
        factId: fact.factId,
        key: fact.key,
        value: fact.value,
        subject: fact.subjectRevision,
        resource: fact.resourceIdentity,
        sourceExecutionId: fact.sourceExecutionId,
        contractVersion: fact.contractVersion,
        contractDigest: fact.contractDigest,
        requirementSemanticsDigest: fact.requirementSemanticsDigest,
        relevantPolicyDigest: fact.relevantPolicyDigest,
        sourceKind: "dag_execution" as "dag_execution" | "platform_compatibility" | "legacy_compatibility",
        stale,
        createdAt: fact.createdAt,
      };
      if (!stale) {
        const contract = currentOutputSnapshot ? getFactContract(fact.key, currentOutputSnapshot) : null;
        const resource = canonicalResourceIdentity(fact.resourceIdentity, primaryResource);
        if (contract?.scope !== "resource" || resource === primaryResource) facts[fact.key] = fact.value;
      }
      return projection;
    });

    if (work.orchestrationEngine === "dynamic-dag" && currentOutputSnapshot) {
      const attemptContract = getFactContract("attempt.latest_succeeded", currentOutputSnapshot);
      const latestAttempt = this.listAttempts(workItemId).at(-1);
      if (
        latestAttempt &&
        attemptContract?.producers.some((producer) => producer.kind === "platform") &&
        attemptContract.validity.requirementSemantics === "none" &&
        attemptContract.validity.policyContext === "none"
      ) {
        const value = latestAttempt.status === "succeeded";
        facts["attempt.latest_succeeded"] = value;
        projectedFacts.push({
          factId: "platform-attempt:" + latestAttempt.workAttemptId,
          key: "attempt.latest_succeeded",
          value,
          subject: null,
          resource: null,
          sourceExecutionId: "platform-attempt:" + latestAttempt.workAttemptId,
          contractVersion: currentOutputSnapshot.version,
          contractDigest: attemptContract.digest,
          requirementSemanticsDigest: "",
          relevantPolicyDigest: "",
          sourceKind: "platform_compatibility",
          stale: false,
          createdAt: latestAttempt.finishedAt ?? latestAttempt.startedAt,
        });
      }

      const frozenBatchState = this.evaluateFrozenDeliveryBatchStages(
        workItemId,
        work,
        latestAttempt?.workAttemptId ?? null,
      );
      if (frozenBatchState) {
        const batchSubject =
          (primaryResource ? resourceSubjects[primaryResource] : null) ?? work.currentSubjectRevision ?? null;
        for (const [key, value] of [
          ["publication.succeeded", frozenBatchState.publicationSucceeded],
          ["change_request.created", frozenBatchState.changeRequestCreated],
        ] as const) {
          if (!value) continue;
          const contract = getFactContract(key, currentOutputSnapshot);
          if (!contract) continue;
          facts[key] = true;
          const existingNonStale = projectedFacts.some(
            (record) =>
              record.key === key &&
              record.value === true &&
              !record.stale &&
              canonicalResourceIdentity(record.resource, primaryResource) === primaryResource,
          );
          if (!existingNonStale) {
            projectedFacts.push({
              factId: "platform-batch:" + (latestAttempt?.workAttemptId ?? workItemId) + ":" + key,
              key,
              value: true,
              subject: batchSubject,
              resource: primaryResource ?? "workspace",
              sourceExecutionId: "platform-batch:" + (latestAttempt?.workAttemptId ?? workItemId),
              contractVersion: currentOutputSnapshot.version,
              contractDigest: contract.digest,
              requirementSemanticsDigest: "",
              relevantPolicyDigest: "",
              sourceKind: "platform_compatibility",
              stale: false,
              createdAt: latestAttempt?.finishedAt ?? latestAttempt?.startedAt ?? work.updatedAt,
            });
          }
        }
      }

      const projectedApprovalKeys = new Set<string>();
      for (const obligation of currentObligations) {
        if (obligation.satisfaction.kind !== "fact") continue;
        const approval = parseApprovalRequirementFactKey(obligation.satisfaction.key);
        if (!approval || projectedApprovalKeys.has(obligation.satisfaction.key)) continue;
        const sourceKey = "approval." + approval.scope;
        const sourceValue = facts[sourceKey];
        if (typeof sourceValue !== "boolean") continue;
        const contract = getFactContract(obligation.satisfaction.key, currentOutputSnapshot);
        if (!contract?.producers.some((producer) => producer.kind === "platform")) continue;
        const sourceRecord = [...projectedFacts].reverse().find((record) => record.key === sourceKey && !record.stale);
        const factId = "platform-approval:" + workItemId + ":" + approval.scope + ":" + approval.subjectType;
        facts[obligation.satisfaction.key] = sourceValue;
        if (!sourceRecord?.sourceExecutionId) continue;
        const relevantPolicyDigest =
          contract.validity.policyContext === "required"
            ? workDagRelevantPolicyDigest(requirementSnapshot.policyContext, null)
            : "";
        if (contract.validity.policyContext === "required" && !relevantPolicyDigest) continue;
        const requirementSemanticsDigest =
          contract.validity.requirementSemantics === "required"
            ? outputRequirementSemanticsDigest(
                currentObligations,
                "fact",
                obligation.satisfaction.key,
                null,
                relevantPolicyDigest,
                contract.digest,
              )
            : "";
        if (contract.validity.requirementSemantics === "required" && !requirementSemanticsDigest) continue;
        projectedFacts.push({
          factId,
          key: obligation.satisfaction.key,
          value: sourceValue,
          subject: sourceRecord.subject ?? work.currentSubjectRevision,
          resource: null,
          sourceExecutionId: factId,
          contractVersion: currentOutputSnapshot.version,
          contractDigest: contract.digest,
          requirementSemanticsDigest,
          relevantPolicyDigest,
          sourceKind: "platform_compatibility",
          stale: false,
          createdAt: sourceRecord.createdAt,
        });
        projectedApprovalKeys.add(obligation.satisfaction.key);
      }
    } else if (work.orchestrationEngine !== "dynamic-dag") {
      const compatibilityFacts = this.completionRuntimeFacts(workItemId, work, currentObligations);
      for (const [key, value] of Object.entries(compatibilityFacts)) {
        if (!Object.hasOwn(facts, key)) facts[key] = value;
      }
    }
    projectedFacts.sort(
      (left, right) =>
        left.createdAt - right.createdAt ||
        left.key.localeCompare(right.key) ||
        left.factId.localeCompare(right.factId),
    );

    const legacyEvidence = this.listEvidence(workItemId).map((evidence) => ({
      type: evidence.type,
      subject: evidence.subjectRevision,
      passed: evidence.status === "passed" && evidence.source !== "agent_reported",
      stale: work.orchestrationEngine === "dynamic-dag" || evidence.stale,
      createdAt: evidence.createdAt,
    }));
    const dagEvidence = this.listDagEvidence(workItemId).map((evidence) => ({
      evidenceId: evidence.evidenceId,
      type: evidence.type,
      subject: evidence.subjectRevision,
      resource: evidence.resourceIdentity,
      passed: evidence.passed,
      sourceExecutionId: evidence.sourceExecutionId,
      contractVersion: evidence.contractVersion,
      contractDigest: evidence.contractDigest,
      stale:
        work.orchestrationEngine === "dynamic-dag"
          ? !this.isCurrentDagOutput(
              "evidence",
              evidence.type,
              evidence,
              work,
              requirementSnapshot,
              currentOutputSnapshot,
              currentObligations,
              resourceSubjects,
              executionsById,
              revisionCache,
              requirementCache,
            )
          : evidence.subjectRevision !== null &&
              evidence.subjectRevision !== subjectForResource(factContext, evidence.resourceIdentity)
            ? true
            : evidence.requirementSemanticsDigest !==
              legacyEvidenceRequirementSemanticsDigest(
                requirementSnapshot.requirements,
                evidence.type,
                requirementSnapshot.policyObligations,
                requirementSnapshot.policyContextDigest,
              ),
      createdAt: evidence.createdAt,
    }));
    const artifacts = this.listDagArtifacts(workItemId).map((artifact) => ({
      type: artifact.type,
      subject: artifact.subjectRevision,
      resource: artifact.resourceIdentity,
      stale:
        work.orchestrationEngine === "dynamic-dag"
          ? !this.isCurrentDagOutput(
              "artifact",
              artifact.type,
              artifact,
              work,
              requirementSnapshot,
              currentOutputSnapshot,
              currentObligations,
              resourceSubjects,
              executionsById,
              revisionCache,
              requirementCache,
            )
          : false,
      createdAt: artifact.createdAt,
      artifactId: artifact.artifactId,
      sourceExecutionId: artifact.sourceExecutionId,
      contractVersion: artifact.contractVersion,
      contractDigest: artifact.contractDigest,
      requirementSemanticsDigest: artifact.requirementSemanticsDigest,
      relevantPolicyDigest: artifact.relevantPolicyDigest,
    }));

    return {
      subject: work.currentSubjectRevision,
      primaryResource,
      resourceSubjects,
      authorizedResources: [...new Set(authorizedResources)].sort(),
      ...(currentOutputSnapshot ? { outputContracts: currentOutputSnapshot } : {}),
      facts,
      factRecords: projectedFacts,
      evidence: [...legacyEvidence, ...dagEvidence],
      artifacts,
      blockers: work.status === "blocked" ? [work.blockedReason ?? "work.blocked"] : [],
      cancelled: work.status === "cancelled",
      resourceEnvironments,
    };
  }

  getDagPlannerInput(workItemId: string): WorkDagPlannerInput {
    let work = this.getWorkInternal(workItemId);
    if (work.currentRequirementRevision === 0) {
      this.ensureRequirementSnapshot(workItemId);
      work = this.getWorkInternal(workItemId);
    }
    const snapshot = this.getRequirementSnapshot(workItemId, work.currentRequirementRevision);
    const attempts = this.listAttempts(workItemId);
    const latestAttempt = attempts.at(-1) ?? null;
    const context = this.getDagContext(workItemId);
    const frozen: PlannerFrozenInput = {
      workRevision: work.stateRevision,
      dagRevision: work.currentDagRevision,
      requirementRevision: work.currentRequirementRevision,
      policyIdentity: snapshot.policyRef + ":" + snapshot.policyDigest + ":" + snapshot.policyContextDigest,
      deploymentIdentity: latestAttempt
        ? latestAttempt.deploymentId + "@" + latestAttempt.deploymentConfigVersion
        : null,
      subjectRevision: work.currentSubjectRevision,
      factsDigest: stableDigest({
        facts: context.facts,
        factRecords: [...(context.factRecords ?? [])].sort(
          (left, right) =>
            (left.createdAt ?? 0) - (right.createdAt ?? 0) ||
            left.key.localeCompare(right.key) ||
            (left.factId ?? "").localeCompare(right.factId ?? ""),
        ),
        blockers: context.blockers,
        cancelled: context.cancelled,
        artifacts: [...context.artifacts].sort(
          (left, right) =>
            (left.createdAt ?? 0) - (right.createdAt ?? 0) ||
            left.type.localeCompare(right.type) ||
            (left.artifactId ?? "").localeCompare(right.artifactId ?? ""),
        ),
        requirementEffectiveDigest: snapshot.effectiveDigest,
        policyContextDigest: snapshot.policyContextDigest,
        outputContractDigest:
          work.currentDagRevision > 0
            ? (this.getDagRevision(workItemId, work.currentDagRevision).outputContractSnapshot?.digest ?? "")
            : "",
      }),
      evidenceDigest: stableDigest({
        legacy: this.listEvidence(workItemId).map((item) => ({
          id: item.evidenceId,
          type: item.type,
          status: item.status,
          subject: item.subjectRevision,
          stale: item.stale,
          source: item.source,
          artifact: item.artifactRef,
        })),
        dag: this.listDagEvidence(workItemId),
      }),
      executionDigest: stableDigest(
        this.listDagExecutions(workItemId).map((execution) => ({
          nodeExecutionId: execution.nodeExecutionId,
          nodeId: execution.nodeId,
          generation: execution.generation,
          state: execution.state,
          fence: execution.fence,
          externalRef: execution.externalRef,
          result: execution.result,
          startEnvironment: execution.startEnvironment,
        })),
      ),
      environmentDigest: stableDigest(context.resourceEnvironments ?? {}),
    };
    return {
      frozen,
      digest: plannerInputDigest(frozen),
      currentGraph: work.currentDagRevision > 0 ? this.getDagRevision(workItemId, work.currentDagRevision).graph : null,
      obligations: this.getEffectiveDagObligations(workItemId),
    };
  }

  submitDagProposal(
    input: {
      workItemId: string;
      principalId: string;
      scope: string;
      expectedWorkRevision: number;
      expectedDagRevision: number;
      expectedRequirementRevision: number;
      attemptId?: string | null;
      plannerIdentity: string;
      plannerVersion: string;
      plannerInputDigest: string;
      reasonCode: string;
      graph: DagGraph;
      policyContext?: WorkDagPolicyContext;
      guidance?: PlannerGuidanceMetadata;
    },
    now = Date.now(),
  ): WorkDagProposalRecord {
    if (input.guidance) validatePlannerGuidanceSelection(input.guidance.snapshot, input.guidance.selection);
    const guidanceJson = input.guidance ? JSON.stringify(input.guidance) : null;
    const plannerIdentity = requiredText(input.plannerIdentity, 200);
    const plannerVersion = requiredText(input.plannerVersion, 200);
    const reasonCode = requiredText(input.reasonCode, 200);
    if (!plannerIdentity || !plannerVersion || !reasonCode) throw new Error("INVALID_DAG_PROPOSAL");
    const proposalId = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getWork(input.workItemId, input.principalId, input.scope);
      const currentInput = this.getDagPlannerInput(input.workItemId);
      this.db
        .prepare(
          "INSERT INTO work_dag_proposals(proposal_id,work_item_id,parent_revision,expected_work_revision,expected_requirement_revision,attempt_id,planner_identity,planner_version,validator_version,planner_input_digest,reason_code,graph_json,status,decision_codes_json,accepted_revision,created_at,decided_at,guidance_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'proposed','[]',NULL,?,NULL,?)",
        )
        .run(
          proposalId,
          input.workItemId,
          input.expectedDagRevision,
          input.expectedWorkRevision,
          input.expectedRequirementRevision,
          input.attemptId ?? null,
          plannerIdentity,
          plannerVersion,
          WORK_DAG_POLICY_VALIDATOR_VERSION,
          input.plannerInputDigest,
          reasonCode,
          JSON.stringify(input.graph),
          now,
          guidanceJson,
        );

      const finish = (
        status: WorkDagProposalRecord["status"],
        codes: string[],
        acceptedRevision: number | null,
      ): WorkDagProposalRecord => {
        this.db
          .prepare(
            "UPDATE work_dag_proposals SET status=?,decision_codes_json=?,accepted_revision=?,decided_at=? WHERE proposal_id=?",
          )
          .run(status, JSON.stringify(codes), acceptedRevision, now, proposalId);
        const row = this.db.prepare("SELECT * FROM work_dag_proposals WHERE proposal_id=?").get(proposalId) as Row;
        this.db.exec("COMMIT");
        return this.fromDagProposalRow(row);
      };

      if (
        current.stateRevision !== input.expectedWorkRevision ||
        current.currentDagRevision !== input.expectedDagRevision ||
        current.currentRequirementRevision !== input.expectedRequirementRevision ||
        currentInput.digest !== input.plannerInputDigest
      ) {
        return finish("stale", ["PLAN_STALE_INPUT"], null);
      }

      const snapshot = this.getRequirementSnapshot(input.workItemId, current.currentRequirementRevision);
      const policyContext = snapshot.policyContext ?? current.policyContextSeed;
      if (!policyContext) throw new Error("DAG_POLICY_CONTEXT_REQUIRED");
      const policyContextBound =
        verifyWorkDagPolicyContextSnapshot(policyContext) &&
        policyContext.digest === snapshot.policyContextDigest &&
        workDagPolicyContextRef(policyContext) === snapshot.policyContextRef;
      const suppliedPolicyContextMatches =
        !input.policyContext ||
        (verifyWorkDagPolicyContextSnapshot(input.policyContext) &&
          input.policyContext.digest === policyContext.digest &&
          workDagPolicyContextRef(input.policyContext) === workDagPolicyContextRef(policyContext));

      const dagContext = this.getDagContext(input.workItemId);
      const authorizedResources = [
        ...Object.keys(dagContext.resourceSubjects ?? {}),
        ...Object.keys(policyContext.resourcePolicies ?? {}),
        ...(policyContext.repository ? ["repo:" + policyContext.repository.repositoryId] : []),
      ];
      const obligations = expandResourceEvidenceObligations(
        this.getEffectiveDagObligations(input.workItemId),
        input.graph,
        authorizedResources,
      );
      const dagExecutions: DagExecution[] = this.listDagExecutions(input.workItemId).map((execution) => ({
        nodeId: execution.nodeId,
        generation: execution.generation,
        state: execution.state,
        fence: execution.fence,
        key: execution.idempotencyKey,
      }));
      const outstandingObligations = obligations.filter((obligation) => {
        const state = obligationState(obligation, dagContext, dagExecutions);
        return state === "unresolved_condition" || state === "missing_satisfaction";
      });
      const outputContractSnapshot = createWorkDagOutputContractSnapshot({
        graph: input.graph,
        policyContext,
        obligations,
        requirementIds: snapshot.unresolved
          .filter((requirement) => requirement.strength === "required")
          .map((requirement) => requirement.id),
        policyRequiredEvidence: snapshot.policyObligations.flatMap((obligation) =>
          obligation.satisfaction.kind === "evidence" ? [obligation.satisfaction.type] : [],
        ),
        requirements: snapshot.requirements,
      });
      const validationCodes: string[] = [];
      if (current.orchestrationEngine !== "dynamic-dag") validationCodes.push("PLAN_DYNAMIC_DAG_NOT_ENABLED");
      const pendingReplanRow = this.db
        .prepare(
          "SELECT reason FROM work_dag_replan_requests WHERE work_item_id=? AND state='pending' ORDER BY created_at DESC LIMIT 1",
        )
        .get(input.workItemId) as { reason?: string } | undefined;
      const pendingCardRework = pendingReplanRow?.reason ? parseCardReworkReplanReason(pendingReplanRow.reason) : null;
      const isReworkPlan =
        reasonCode === "review_rework" ||
        reasonCode === "node_rework" ||
        current.status === "rework" ||
        Boolean(pendingCardRework);
      const allowsNonMutatingReworkAgent = pendingCardRework?.targetCapability === "analysis";
      const requiresWorkspaceRepair =
        !allowsNonMutatingReworkAgent &&
        obligations.some(
          (obligation) =>
            (obligation.condition.kind === "fact" &&
              obligation.condition.key === "workspace.changed" &&
              obligation.condition.equals === true) ||
            (obligation.satisfaction.kind === "fact" &&
              obligation.satisfaction.key === "workspace.changed" &&
              obligation.satisfaction.equals === true),
        );
      // A review-rework Attempt must own a fresh Agent execution/result before its
      // verification/review/publication nodes can bind to that Attempt's workspace.
      if (
        isReworkPlan &&
        !input.graph.nodes.some((node) => node.kind === "agent" && (!requiresWorkspaceRepair || node.mutates))
      ) {
        validationCodes.push("PLAN_REWORK_AGENT_REQUIRED");
      }
      if (
        !policyContextBound ||
        !suppliedPolicyContextMatches ||
        snapshot.policyContextDigest !== policyContext.digest ||
        (current.activeWorkAttemptId && !policyContext.deployment)
      ) {
        validationCodes.push("PLAN_POLICY_CONTEXT_DRIFT");
      }
      const validation = validateDagProposal(input.graph, outstandingObligations, {
        outstandingOnly: true,
        policyContext,
        reasonCode,
        outputContracts: outputContractSnapshot,
        runtime: dagContext,
        executions: dagExecutions,
        requirements: snapshot.requirements,
      });
      validationCodes.push(...validation.codes);
      if (validation.routingIssue) validationCodes.push(validation.routingIssue);
      const subjectBoundKinds = new Set(["verification", "review", "publication", "approval", "change_request"]);
      for (const node of input.graph.nodes) {
        if (
          (node.subject !== null && node.subject !== subjectForResource(dagContext, node.resource)) ||
          (subjectBoundKinds.has(node.kind) &&
            subjectForResource(dagContext, node.resource) !== null &&
            node.subject !== subjectForResource(dagContext, node.resource))
        ) {
          validationCodes.push("PLAN_INVALID_SUBJECT_BINDING");
        }
      }

      const previous =
        current.currentDagRevision > 0 ? this.getDagRevision(input.workItemId, current.currentDagRevision) : null;
      const previousNodes = new Map(previous?.graph.nodes.map((node) => [node.id, node]) ?? []);
      const proposedNodes = new Map(input.graph.nodes.map((node) => [node.id, node]));
      const executions = this.listDagExecutions(input.workItemId);
      const latestExecution = new Map<string, WorkDagNodeExecutionRecord>();
      for (const execution of executions) {
        const old = latestExecution.get(execution.nodeId);
        if (!old || old.generation < execution.generation) latestExecution.set(execution.nodeId, execution);
      }

      for (const [id, node] of proposedNodes) {
        const previousNode = previousNodes.get(id);
        if (previousNode && stableDigest(previousNode) !== stableDigest(node)) {
          validationCodes.push("PLAN_LOGICAL_NODE_REDEFINED");
        } else if (!previousNode && executions.some((execution) => execution.nodeId === id)) {
          validationCodes.push("PLAN_LOGICAL_NODE_REUSED");
        }
      }
      for (const [id, previousNode] of previousNodes) {
        if (proposedNodes.has(id)) continue;
        const execution = latestExecution.get(id);
        const wait =
          execution?.state === "running" && previousNode.kind === "wait"
            ? this.getDagWaitByExecution(execution.nodeExecutionId)
            : null;
        const cancellableRunningWait =
          previousNode.kind === "wait" && execution?.state === "running" && wait?.state === "waiting";
        if (
          execution &&
          (execution.state === "claimed" ||
            execution.state === "external_outcome_unknown" ||
            (execution.state === "running" && !cancellableRunningWait))
        ) {
          validationCodes.push("PLAN_RUNNING_NODE_SUPERSESSION");
        }
      }
      const newMutatingAgentNodes = input.graph.nodes.filter(
        (node) => node.kind === "agent" && node.mutates && !previousNodes.has(node.id),
      );
      if (isReworkPlan && newMutatingAgentNodes.length > 0) {
        const adjacency = new Map<string, string[]>();
        for (const edge of input.graph.edges) {
          const list = adjacency.get(edge.from) ?? [];
          list.push(edge.to);
          adjacency.set(edge.from, list);
        }
        const startIds = newMutatingAgentNodes.map((node) => node.id);
        const reachable = new Set<string>(startIds);
        const queue = [...startIds];
        while (queue.length > 0) {
          const from = queue.shift()!;
          for (const next of adjacency.get(from) ?? []) {
            if (!reachable.has(next)) {
              reachable.add(next);
              queue.push(next);
            }
          }
        }
        const staleDownstreamKinds = new Set(["publication", "change_request", "approval"]);
        const mutatingResources = new Set(newMutatingAgentNodes.map((node) => node.resource ?? "workspace"));
        const hasStaleDownstream = input.graph.nodes.some((node) => {
          if (!staleDownstreamKinds.has(node.kind)) return false;
          if (node.resource !== null && !mutatingResources.has(node.resource)) return false;
          if (reachable.has(node.id)) return false;
          const execution = latestExecution.get(node.id);
          return !execution || (execution.state as string) === "pending";
        });
        if (hasStaleDownstream) validationCodes.push("PLAN_STALE_DOWNSTREAM_AFTER_REWORK");
      }
      const uniqueCodes = [...new Set(validationCodes)];
      if (uniqueCodes.length > 0) return finish("rejected", uniqueCodes, null);

      const semanticDigest = graphSemanticDigest(input.graph);
      const policyRevision =
        snapshot.policyRef +
        ":" +
        snapshot.policyDigest +
        ":" +
        snapshot.policyContextDigest +
        ":" +
        outputContractSnapshot.version +
        ":" +
        outputContractSnapshot.digest;
      if (previous?.semanticDigest === semanticDigest && previous.policyRevision === policyRevision) {
        return finish("noop", [], null);
      }

      const nextRevision = current.currentDagRevision + 1;
      this.db
        .prepare(
          "INSERT INTO work_dag_revisions(work_item_id,revision,parent_revision,attempt_id,planner_identity,planner_version,validator_version,policy_revision,requirement_revision,reason_code,planner_input_digest,graph_json,semantic_digest,output_contract_snapshot_json,created_at,guidance_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          input.workItemId,
          nextRevision,
          current.currentDagRevision > 0 ? current.currentDagRevision : null,
          input.attemptId ?? current.activeWorkAttemptId,
          plannerIdentity,
          plannerVersion,
          WORK_DAG_POLICY_VALIDATOR_VERSION,
          policyRevision,
          current.currentRequirementRevision,
          reasonCode,
          input.plannerInputDigest,
          JSON.stringify(input.graph),
          semanticDigest,
          JSON.stringify(outputContractSnapshot),
          now,
          guidanceJson,
        );

      const newNodes = input.graph.nodes.filter((node) => !previousNodes.has(node.id));
      const supersededBy = newNodes.length === 1 ? newNodes[0]!.id : null;
      for (const [id] of previousNodes) {
        if (proposedNodes.has(id)) continue;
        const execution = latestExecution.get(id);
        this.db
          .prepare(
            "INSERT INTO work_dag_supersessions(work_item_id,node_id,dag_revision,superseded_by_node_id,reason_code,created_at) VALUES(?,?,?,?,?,?)",
          )
          .run(input.workItemId, id, nextRevision, supersededBy, reasonCode, now);
        if (execution?.state === "pending") {
          this.db
            .prepare(
              "UPDATE work_dag_executions SET state='superseded',finished_at=?,superseded_by_node_id=?,superseded_dag_revision=?,updated_at=? WHERE node_execution_id=? AND state='pending'",
            )
            .run(now, supersededBy, nextRevision, now, execution.nodeExecutionId);
        }
        if (execution?.state === "running" && previousNodes.get(id)?.kind === "wait") {
          const wait = this.getDagWaitByExecution(execution.nodeExecutionId);
          if (wait?.state === "waiting") {
            const changedExecution = this.db
              .prepare(
                "UPDATE work_dag_executions SET state='superseded',fence=fence+1,claim_owner=NULL,claim_lease_until=NULL,finished_at=?,superseded_by_node_id=?,superseded_dag_revision=?,updated_at=? WHERE node_execution_id=? AND state='running'",
              )
              .run(now, supersededBy, nextRevision, now, execution.nodeExecutionId);
            if (changedExecution.changes !== 1) throw new Error("STALE_DAG_INSTALL");
            this.db
              .prepare("UPDATE work_dag_waits SET state='cancelled',updated_at=? WHERE wait_id=? AND state='waiting'")
              .run(now, wait.waitId);
          }
        }
      }

      for (const node of newNodes) {
        const generation = 1;
        const idempotencyKey = executionKey(input.workItemId, node, generation);
        this.db
          .prepare(
            "INSERT INTO work_dag_executions(node_execution_id,work_item_id,node_id,created_dag_revision,generation,state,fence,idempotency_key,subject_revision,resource_identity,claim_owner,claim_lease_until,started_at,finished_at,result_json,result_digest,superseded_by_node_id,superseded_dag_revision,created_at,updated_at) VALUES(?,?,?,?,?,'pending',0,?,?,?,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,?,?)",
          )
          .run(
            randomUUID(),
            input.workItemId,
            node.id,
            nextRevision,
            generation,
            idempotencyKey,
            node.subject,
            node.resource,
            now,
            now,
          );
      }

      // Persist durable card lineage for retained, superseded, and newly introduced nodes.
      const priorLineageRows = this.db
        .prepare("SELECT * FROM work_dag_card_lineage WHERE work_item_id=? AND status IN ('active','retained')")
        .all(input.workItemId) as Row[];
      const priorLineageByNode = new Map(priorLineageRows.map((row) => [String(row.node_id), row]));
      let reworkOriginRow: Row | undefined;
      let reworkCauseRef: string | null = null;
      if (reasonCode === "review_rework") {
        reworkOriginRow =
          priorLineageRows.find((row) => previousNodes.get(String(row.node_id))?.kind === "review") ??
          priorLineageRows.find((row) => !proposedNodes.has(String(row.node_id)));
        reworkCauseRef = current.currentDagRevision > 0 ? `review_rework:r${current.currentDagRevision}` : null;
      } else if (reasonCode === "verification_failure") {
        const failedVerificationRow = this.db
          .prepare(
            "SELECT node_id FROM work_dag_executions WHERE work_item_id=? AND created_dag_revision=? AND state='failed' ORDER BY updated_at DESC, generation DESC",
          )
          .all(input.workItemId, current.currentDagRevision)
          .find((execRow) => previousNodes.get(String((execRow as Row).node_id))?.kind === "verification") as
          Row | undefined;
        const failedNodeId = failedVerificationRow ? String(failedVerificationRow.node_id) : undefined;
        reworkOriginRow =
          (failedNodeId ? priorLineageByNode.get(failedNodeId) : undefined) ??
          priorLineageRows.find((row) => previousNodes.get(String(row.node_id))?.kind === "verification");
        if (reworkOriginRow && current.currentDagRevision > 0) {
          reworkCauseRef = `verification_failure:r${current.currentDagRevision}:${String(reworkOriginRow.node_id)}`;
        }
      } else if ((reasonCode === "node_rework" || reasonCode === "manual") && pendingCardRework) {
        const reworkKind = pendingCardRework.kind;
        const sourceNodeId = pendingCardRework.sourceNodeId;
        reworkOriginRow =
          priorLineageByNode.get(sourceNodeId) ??
          (this.db
            .prepare(
              "SELECT * FROM work_dag_card_lineage WHERE work_item_id=? AND node_id=? ORDER BY latest_dag_revision DESC LIMIT 1",
            )
            .get(input.workItemId, sourceNodeId) as Row | undefined);
        if (reworkOriginRow && current.currentDagRevision > 0) {
          reworkCauseRef = `${reworkKind}:r${current.currentDagRevision}:${sourceNodeId}`;
        }
      }
      const reworkOriginCardId = reworkOriginRow ? String(reworkOriginRow.card_id) : null;
      const reworkOriginNodeId = reworkOriginRow ? String(reworkOriginRow.node_id) : null;
      const reworkOriginRevision = reworkOriginRow ? Number(reworkOriginRow.origin_dag_revision) : null;

      for (const [priorNodeId, priorRow] of priorLineageByNode) {
        if (proposedNodes.has(priorNodeId)) {
          this.db
            .prepare(
              "UPDATE work_dag_card_lineage SET latest_dag_revision=?,status='retained',updated_at=? WHERE card_id=?",
            )
            .run(nextRevision, now, String(priorRow.card_id));
        } else {
          this.db
            .prepare(
              "UPDATE work_dag_card_lineage SET status='superseded',superseded_at_revision=?,updated_at=? WHERE card_id=?",
            )
            .run(nextRevision, now, String(priorRow.card_id));
        }
      }
      for (const node of input.graph.nodes) {
        if (priorLineageByNode.has(node.id)) continue;
        const cardId = `${input.workItemId}/${nextRevision}/${node.id}`;
        this.db
          .prepare(
            "INSERT OR REPLACE INTO work_dag_card_lineage(card_id,work_item_id,node_id,origin_dag_revision,latest_dag_revision,status,superseded_at_revision,rework_from_card_id,cause_finding_ref,created_at,updated_at) VALUES(?,?,?,?,?,'active',NULL,?,?,?,?)",
          )
          .run(
            cardId,
            input.workItemId,
            node.id,
            nextRevision,
            nextRevision,
            reworkOriginCardId,
            reworkCauseRef,
            now,
            now,
          );
        if (
          node.kind === "agent" &&
          reworkOriginCardId &&
          reworkOriginNodeId &&
          reworkOriginRevision !== null &&
          reworkCauseRef
        ) {
          const reworkActor: WorkEventActor = {
            kind: "system",
            id: "dag-rework",
            source: "work_dag_runtime",
          };
          this.event(
            input.workItemId,
            current.activeWorkAttemptId,
            "dag.card_comment_added",
            JSON.stringify({
              dagRevision: nextRevision,
              cardOriginRevision: reworkOriginRevision,
              nodeId: reworkOriginNodeId,
              cardId: reworkOriginCardId,
              body: `已生成返工节点 ${node.id}（${node.capability} · r${nextRevision}），来源：${reworkCauseRef}`,
              kind: "rework_link",
              sourceNodeId: reworkOriginNodeId,
              sourceCardId: reworkOriginCardId,
              targetNodeId: node.id,
              targetCapability: node.capability,
              causeFindingRef: reworkCauseRef,
            }),
            now,
            reworkActor,
          );
          this.event(
            input.workItemId,
            current.activeWorkAttemptId,
            "dag.card_comment_added",
            JSON.stringify({
              dagRevision: nextRevision,
              cardOriginRevision: nextRevision,
              nodeId: node.id,
              cardId,
              body: `本返工节点由 ${reworkOriginNodeId}（r${reworkOriginRevision}）触发，原因：${reworkCauseRef}`,
              kind: "rework_link",
              sourceNodeId: reworkOriginNodeId,
              sourceCardId: reworkOriginCardId,
              targetNodeId: node.id,
              targetCapability: node.capability,
              causeFindingRef: reworkCauseRef,
            }),
            now,
            reworkActor,
          );
        }
      }

      const changed = this.db
        .prepare(
          "UPDATE work_items SET current_dag_revision=?,state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND principal_id=? AND scope=? AND state_revision=? AND current_dag_revision=? AND current_requirement_revision=?",
        )
        .run(
          nextRevision,
          now,
          input.workItemId,
          input.principalId,
          input.scope,
          input.expectedWorkRevision,
          input.expectedDagRevision,
          input.expectedRequirementRevision,
        );
      if (changed.changes !== 1) throw new Error("STALE_DAG_INSTALL");

      this.db
        .prepare(
          "UPDATE work_dag_proposals SET status='accepted',decision_codes_json='[]',accepted_revision=?,decided_at=? WHERE proposal_id=?",
        )
        .run(nextRevision, now, proposalId);
      this.recordDagDecisionInternal(
        input.workItemId,
        input.expectedWorkRevision + 1,
        nextRevision,
        input.expectedRequirementRevision,
        current.currentSubjectRevision,
        "plan.accepted",
        null,
        reasonCode,
        obligations.map((item) => item.id),
        snapshot.policyRef,
        null,
        "proposal:" + proposalId,
        now,
      );
      this.event(
        input.workItemId,
        input.attemptId ?? current.activeWorkAttemptId,
        "dag.revision_accepted",
        JSON.stringify({ revision: nextRevision, parentRevision: current.currentDagRevision, reasonCode, proposalId }),
        now,
      );
      const row = this.db.prepare("SELECT * FROM work_dag_proposals WHERE proposal_id=?").get(proposalId) as Row;
      this.db.exec("COMMIT");
      return this.fromDagProposalRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  claimDagNode(
    workItemId: string,
    principalId: string,
    scope: string,
    nodeId: string,
    ownerId: string,
    expectedWorkRevision: number,
    expectedDagRevision: number,
    now = Date.now(),
    leaseMs = 30_000,
  ): WorkDagNodeExecutionRecord {
    const owner = requiredText(ownerId, 200);
    if (!owner || !Number.isFinite(leaseMs) || leaseMs <= 0) throw new Error("INVALID_DAG_CLAIM");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workItemId, principalId, scope);
      if (work.stateRevision !== expectedWorkRevision || work.currentDagRevision !== expectedDagRevision) {
        throw new Error("STALE_DAG_CLAIM");
      }
      if (TERMINAL_WORK_STATUSES.has(work.status) || work.status === "blocked") throw new Error("DAG_NODE_NOT_READY");
      const revision = this.getDagRevision(workItemId, expectedDagRevision);
      if (revision.requirementSnapshotRevision !== work.currentRequirementRevision) {
        const revalidated = this.db
          .prepare(
            "SELECT 1 FROM work_dag_proposals WHERE work_item_id=? AND parent_revision=? AND expected_requirement_revision=? AND reason_code='user_update' AND status='noop' LIMIT 1",
          )
          .get(workItemId, expectedDagRevision, work.currentRequirementRevision);
        if (!revalidated) throw new Error("STALE_DAG_CLAIM");
      }
      const node = revision.graph.nodes.find((candidate) => candidate.id === nodeId);
      if (!node) throw new Error("DAG_NODE_NOT_FOUND");
      const executions = this.listDagExecutions(workItemId);
      const dagExecutions: DagExecution[] = executions.map((execution) => ({
        nodeId: execution.nodeId,
        generation: execution.generation,
        state: execution.state,
        fence: execution.fence,
        key: execution.idempotencyKey,
      }));
      const ready = readyNodes(revision.graph, dagExecutions, this.getDagContext(workItemId));
      if (!ready.some((candidate) => candidate.id === nodeId)) {
        const currentExecution = executions
          .filter((execution) => execution.nodeId === nodeId)
          .sort((a, b) => b.generation - a.generation)[0];
        if (currentExecution && currentExecution.state !== "pending") throw new Error("DAG_NODE_NOT_PENDING");
        throw new Error("DAG_NODE_NOT_READY");
      }
      const execution = executions
        .filter((candidate) => candidate.nodeId === nodeId)
        .sort((a, b) => b.generation - a.generation)[0];
      if (!execution || execution.state !== "pending") throw new Error("DAG_NODE_NOT_PENDING");
      const nextFence = execution.fence + 1;
      const changed = this.db
        .prepare(
          "UPDATE work_dag_executions SET state='claimed',fence=?,claim_owner=?,claim_lease_until=?,bound_requirement_revision=?,updated_at=? WHERE node_execution_id=? AND state='pending' AND fence=?",
        )
        .run(
          nextFence,
          owner,
          now + leaseMs,
          work.currentRequirementRevision,
          now,
          execution.nodeExecutionId,
          execution.fence,
        );
      if (changed.changes !== 1) throw new Error("DAG_NODE_NOT_PENDING");
      const snapshot = this.getRequirementSnapshot(workItemId, work.currentRequirementRevision);
      this.recordDagDecisionInternal(
        workItemId,
        work.stateRevision,
        work.currentDagRevision,
        work.currentRequirementRevision,
        work.currentSubjectRevision,
        "node.claimed",
        nodeId,
        "ready",
        this.getEffectiveDagObligations(workItemId).map((item) => item.id),
        snapshot.policyRef,
        execution.idempotencyKey,
        null,
        now,
      );
      const row = this.db
        .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
        .get(execution.nodeExecutionId) as Row;
      this.db.exec("COMMIT");
      return this.fromDagExecutionRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  claimDagExecutionForStartRecovery(
    nodeExecutionId: string,
    ownerId: string,
    now = Date.now(),
    leaseMs = 30_000,
  ): WorkDagNodeExecutionRecord | null {
    const owner = requiredText(ownerId, 200);
    if (!owner || !Number.isFinite(leaseMs) || leaseMs <= 0) throw new Error("INVALID_DAG_CLAIM");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
        .get(nodeExecutionId) as Row | undefined;
      if (!row) throw new Error("DAG_EXECUTION_NOT_FOUND");
      const current = this.fromDagExecutionRow(row);
      if (current.state !== "claimed") {
        this.db.exec("COMMIT");
        return null;
      }
      if (current.claimOwner !== owner && current.claimLeaseUntil !== null && current.claimLeaseUntil > now) {
        this.db.exec("COMMIT");
        return null;
      }
      const nextFence = current.claimOwner === owner ? current.fence : current.fence + 1;
      const changed = this.db
        .prepare(
          "UPDATE work_dag_executions SET claim_owner=?,claim_lease_until=?,fence=?,updated_at=? WHERE node_execution_id=? AND state='claimed' AND fence=? AND (claim_owner=? OR claim_lease_until IS NULL OR claim_lease_until<=?)",
        )
        .run(owner, now + leaseMs, nextFence, now, nodeExecutionId, current.fence, owner, now);
      if (changed.changes !== 1) {
        this.db.exec("COMMIT");
        return null;
      }
      const updated = this.db
        .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
        .get(nodeExecutionId) as Row;
      this.db.exec("COMMIT");
      return this.fromDagExecutionRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  startDagNodeExecution(
    nodeExecutionId: string,
    ownerId: string,
    fence: number,
    now = Date.now(),
  ): WorkDagNodeExecutionRecord {
    const owner = requiredText(ownerId, 200);
    if (!owner) throw new Error("INVALID_DAG_CLAIM");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
        .get(nodeExecutionId) as Row | undefined;
      if (!row) throw new Error("DAG_EXECUTION_NOT_FOUND");
      const execution = this.fromDagExecutionRow(row);
      if (execution.state === "running" && execution.claimOwner === owner && execution.fence === fence) {
        this.db.exec("COMMIT");
        return execution;
      }
      if (
        execution.state !== "claimed" ||
        execution.claimOwner !== owner ||
        execution.fence !== fence ||
        execution.claimLeaseUntil === null ||
        execution.claimLeaseUntil <= now
      ) {
        throw new Error("STALE_DAG_EXECUTION_CLAIM");
      }
      const changed = this.db
        .prepare(
          "UPDATE work_dag_executions SET state='running',started_at=COALESCE(started_at,?),updated_at=? WHERE node_execution_id=? AND state='claimed' AND claim_owner=? AND fence=?",
        )
        .run(now, now, nodeExecutionId, owner, fence);
      if (changed.changes !== 1) throw new Error("STALE_DAG_EXECUTION_CLAIM");
      const updated = this.db
        .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
        .get(nodeExecutionId) as Row;
      this.db.exec("COMMIT");
      return this.fromDagExecutionRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  setDagExecutionExternalRef(
    nodeExecutionId: string,
    ownerId: string,
    fence: number,
    externalRef: string,
    now = Date.now(),
  ): WorkDagNodeExecutionRecord {
    const owner = requiredText(ownerId, 200);
    const ref = requiredText(externalRef, 2_000);
    if (!owner || !ref) throw new Error("INVALID_DAG_EXTERNAL_REF");
    const changed = this.db
      .prepare(
        "UPDATE work_dag_executions SET external_ref=?,updated_at=? WHERE node_execution_id=? AND state IN ('claimed','running') AND claim_owner=? AND fence=? AND (external_ref IS NULL OR external_ref=?)",
      )
      .run(ref, now, nodeExecutionId, owner, fence, ref);
    if (changed.changes !== 1) throw new Error("STALE_DAG_EXECUTION_CLAIM");
    const row = this.db
      .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
      .get(nodeExecutionId) as Row;
    return this.fromDagExecutionRow(row);
  }

  claimDagExecutionForReconciliation(
    nodeExecutionId: string,
    ownerId: string,
    now = Date.now(),
    leaseMs = 30_000,
  ): WorkDagNodeExecutionRecord | null {
    const owner = requiredText(ownerId, 200);
    if (!owner || !Number.isFinite(leaseMs) || leaseMs <= 0) throw new Error("INVALID_DAG_CLAIM");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
        .get(nodeExecutionId) as Row | undefined;
      if (!row) throw new Error("DAG_EXECUTION_NOT_FOUND");
      const current = this.fromDagExecutionRow(row);
      if (current.state !== "running" || current.externalRef === null) {
        this.db.exec("COMMIT");
        return null;
      }
      if (current.claimOwner !== owner && current.claimLeaseUntil !== null && current.claimLeaseUntil > now) {
        this.db.exec("COMMIT");
        return null;
      }
      const nextFence = current.claimOwner === owner ? current.fence : current.fence + 1;
      const changed = this.db
        .prepare(
          "UPDATE work_dag_executions SET claim_owner=?,claim_lease_until=?,fence=?,updated_at=? WHERE node_execution_id=? AND state='running' AND external_ref IS NOT NULL AND fence=? AND (claim_owner=? OR claim_lease_until IS NULL OR claim_lease_until<=?)",
        )
        .run(owner, now + leaseMs, nextFence, now, nodeExecutionId, current.fence, owner, now);
      if (changed.changes !== 1) {
        this.db.exec("COMMIT");
        return null;
      }
      const updated = this.db
        .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
        .get(nodeExecutionId) as Row;
      this.db.exec("COMMIT");
      return this.fromDagExecutionRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  markDagExecutionOutcomeUnknown(
    nodeExecutionId: string,
    externalRef: string,
    reason: string,
    now = Date.now(),
  ): WorkDagNodeExecutionRecord {
    const ref = requiredText(externalRef, 2_000);
    const summary = requiredText(reason, 2_000);
    if (!ref || !summary) throw new Error("INVALID_DAG_RESULT");
    const result: DagNodeResult = {
      status: "external_outcome_unknown",
      summary,
      externalRef: ref,
    };
    const digest = resultDigest(result);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
        .get(nodeExecutionId) as Row | undefined;
      if (!row) throw new Error("DAG_EXECUTION_NOT_FOUND");
      const execution = this.fromDagExecutionRow(row);
      if (execution.state === "external_outcome_unknown") {
        if (String(row.result_digest ?? "") !== digest) throw new Error("DAG_RESULT_CONFLICT");
        this.db.exec("COMMIT");
        return execution;
      }
      if (execution.state !== "running" && execution.state !== "claimed") {
        throw new Error("DAG_EXECUTION_NOT_RUNNING");
      }

      const nextFence = execution.fence + 1;
      const changed = this.db
        .prepare(
          "UPDATE work_dag_executions SET state='external_outcome_unknown',fence=?,claim_owner=NULL,claim_lease_until=NULL,finished_at=?,result_json=?,result_digest=?,external_ref=?,updated_at=? WHERE node_execution_id=? AND state IN ('claimed','running') AND fence=?",
        )
        .run(nextFence, now, JSON.stringify(result), digest, ref, now, nodeExecutionId, execution.fence);
      if (changed.changes !== 1) throw new Error("STALE_DAG_EXECUTION_CLAIM");

      const work = this.getWorkInternal(execution.workItemId);
      const workChanged = this.db
        .prepare(
          "UPDATE work_items SET state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND state_revision=?",
        )
        .run(now, execution.workItemId, work.stateRevision);
      if (workChanged.changes !== 1) throw new Error("STALE_WORK_REVISION");
      const executionDagRevision = this.getDagRevision(execution.workItemId, execution.createdDagRevision);
      const executionRequirementRevision =
        execution.boundRequirementRevision ?? executionDagRevision.requirementSnapshotRevision;
      const snapshot = this.getRequirementSnapshot(execution.workItemId, executionRequirementRevision);
      this.recordDagDecisionInternal(
        execution.workItemId,
        work.stateRevision + 1,
        execution.createdDagRevision,
        executionRequirementRevision,
        work.currentSubjectRevision,
        "node.outcome_unknown",
        execution.nodeId,
        "external_outcome_unknown",
        this.getDagObligationsForRequirementRevision(execution.workItemId, executionRequirementRevision).map(
          (item) => item.id,
        ),
        snapshot.policyRef,
        execution.idempotencyKey,
        digest,
        now,
      );
      this.event(
        execution.workItemId,
        work.activeWorkAttemptId,
        "dag.node_outcome_unknown",
        JSON.stringify({
          nodeId: execution.nodeId,
          nodeExecutionId,
          externalRef: ref,
          digest,
        }),
        now,
      );
      const updated = this.db
        .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
        .get(nodeExecutionId) as Row;
      this.db.exec("COMMIT");
      return this.fromDagExecutionRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private recordDagLateResultInternal(
    execution: WorkDagNodeExecutionRecord,
    ownerId: string,
    fence: number,
    result: DagNodeResult,
    digest: string,
    disposition: WorkDagLateResultRecord["disposition"],
    now: number,
  ): void {
    this.db
      .prepare(
        "INSERT INTO work_dag_late_results(work_item_id,node_execution_id,node_id,owner_id,fence,current_state,current_fence,disposition,result_json,result_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        execution.workItemId,
        execution.nodeExecutionId,
        execution.nodeId,
        ownerId,
        fence,
        execution.state,
        execution.fence,
        disposition,
        JSON.stringify(result),
        digest,
        now,
      );
  }

  private outputBindingMetadata(
    kind: "fact" | "evidence" | "artifact",
    keyOrType: string,
    resourceIdentity: string | null,
    outputSnapshot: WorkDagOutputContractSnapshot,
    producer: DagNode,
    requirementSnapshot: RequirementSnapshot,
    obligations: readonly DagObligation[],
  ): {
    contractVersion: string;
    contractDigest: string;
    requirementSemanticsDigest: string;
    relevantPolicyDigest: string;
  } {
    const contract =
      kind === "fact"
        ? getFactContract(keyOrType, outputSnapshot)
        : kind === "evidence"
          ? getEvidenceContract(keyOrType, outputSnapshot)
          : getArtifactContract(keyOrType, outputSnapshot);
    if (!contract) throw new Error("DAG_OUTPUT_CONTRACT_UNKNOWN");
    const canonicalResource =
      contract.scope === "resource"
        ? canonicalResourceIdentity(resourceIdentity, outputSnapshot.primaryResource)
        : null;
    if (
      contract.scope === "resource" &&
      !canonicalResource &&
      !(resourceIdentity === "workspace" && !outputSnapshot.primaryResource)
    ) {
      throw new Error("DAG_OUTPUT_RESOURCE_BINDING_REQUIRED");
    }
    const relevantPolicyDigest =
      contract.validity.policyContext === "required"
        ? workDagRelevantPolicyDigest(
            requirementSnapshot.policyContext,
            canonicalResource,
            producer.kind === "external_action" ? producer.capability : undefined,
          )
        : "";
    if (contract.validity.policyContext === "required" && !relevantPolicyDigest) {
      throw new Error("DAG_OUTPUT_POLICY_CONTEXT_UNBOUND");
    }
    const requirementSemanticsDigest =
      contract.validity.requirementSemantics === "required"
        ? outputRequirementSemanticsDigest(
            obligations,
            kind,
            keyOrType,
            canonicalResource,
            relevantPolicyDigest,
            contract.digest,
          )
        : "";
    return {
      contractVersion: outputSnapshot.version,
      contractDigest: contract.digest,
      requirementSemanticsDigest,
      relevantPolicyDigest,
    };
  }

  reconcileDagNodeResult(
    nodeExecutionId: string,
    ownerId: string,
    fence: number,
    result: DagNodeResult,
    now = Date.now(),
  ): WorkDagNodeExecutionRecord {
    const owner = requiredText(ownerId, 200);
    if (!owner || !["succeeded", "failed", "external_outcome_unknown"].includes(result.status)) {
      throw new Error("INVALID_DAG_RESULT");
    }
    const facts = result.facts ?? [];
    const artifacts = result.artifacts ?? [];
    const evidence = result.evidence ?? [];
    if (facts.length > 100 || artifacts.length > 100 || evidence.length > 100) throw new Error("INVALID_DAG_RESULT");
    const factKeys = new Set<string>();
    for (const fact of facts) {
      if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/.test(fact.key) || factKeys.has(fact.key)) {
        throw new Error("INVALID_DAG_RESULT");
      }
      factKeys.add(fact.key);
    }
    const artifactIds = new Set<string>();
    for (const artifact of artifacts) {
      if (!artifact.artifactId || !artifact.type || !artifact.ref || artifactIds.has(artifact.artifactId)) {
        throw new Error("INVALID_DAG_RESULT");
      }
      artifactIds.add(artifact.artifactId);
    }
    const evidenceIds = new Set<string>();
    for (const item of evidence) {
      const id = item.evidenceId?.trim() || "";
      if (
        !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/.test(item.type) ||
        !item.verifierIdentity?.trim() ||
        (id && evidenceIds.has(id))
      ) {
        throw new Error("INVALID_DAG_RESULT");
      }
      if (id) evidenceIds.add(id);
    }
    const normalizedExecutionEnvironment = result.executionEnvironment
      ? normalizeExecutionEnvironmentBinding(result.executionEnvironment)
      : null;
    const executionEnvironment = normalizedExecutionEnvironment
      ? {
          ...normalizedExecutionEnvironment,
          workerId: requiredText(result.executionEnvironment?.workerId, 200),
        }
      : null;
    if (result.executionEnvironment && !executionEnvironment?.workerId) {
      throw new Error("DAG_RESULT_ENVIRONMENT_WORKER_REQUIRED");
    }
    for (const item of evidence) {
      if (item.environmentRevision === undefined) continue;
      const evidenceEnvironment = normalizeExecutionEnvironmentBinding({
        revision: item.environmentRevision,
        imageRef: item.environmentImageRef,
        imageDigest: item.environmentImageDigest,
        identity: item.environmentIdentity,
      });
      if (
        !executionEnvironment ||
        !evidenceEnvironment ||
        evidenceEnvironment.revision < executionEnvironment.revision ||
        (evidenceEnvironment.revision === executionEnvironment.revision &&
          (evidenceEnvironment.imageRef !== executionEnvironment.imageRef ||
            evidenceEnvironment.imageDigest !== executionEnvironment.imageDigest ||
            evidenceEnvironment.identity !== executionEnvironment.identity))
      ) {
        throw new Error("DAG_RESULT_EVIDENCE_ENVIRONMENT_MISMATCH");
      }
    }
    const digest = resultDigest(result);
    this.db.exec("BEGIN IMMEDIATE");
    let committed = false;
    try {
      const row = this.db
        .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
        .get(nodeExecutionId) as Row | undefined;
      if (!row) throw new Error("DAG_EXECUTION_NOT_FOUND");
      const execution = this.fromDagExecutionRow(row);
      if (["succeeded", "failed", "external_outcome_unknown"].includes(execution.state)) {
        if (String(row.result_digest ?? "") === digest) {
          this.db.exec("COMMIT");
          committed = true;
          return execution;
        }
        this.recordDagLateResultInternal(execution, owner, fence, result, digest, "rejected_terminal_conflict", now);
        this.db.exec("COMMIT");
        committed = true;
        throw new Error("DAG_RESULT_CONFLICT");
      }
      if (
        (execution.state !== "claimed" && execution.state !== "running") ||
        execution.claimOwner !== owner ||
        execution.fence !== fence
      ) {
        this.recordDagLateResultInternal(execution, owner, fence, result, digest, "rejected_stale_claim", now);
        this.db.exec("COMMIT");
        committed = true;
        throw new Error("STALE_DAG_EXECUTION_CLAIM");
      }
      const claimDagRevision = this.getDagRevision(execution.workItemId, execution.createdDagRevision);
      const claimNode = claimDagRevision.graph.nodes.find((node) => node.id === execution.nodeId);
      if (!claimNode) throw new Error("DAG_NODE_NOT_FOUND");
      const executionRequirementRevision =
        execution.boundRequirementRevision ?? claimDagRevision.requirementSnapshotRevision;
      const requirementSnapshot = this.getRequirementSnapshot(execution.workItemId, executionRequirementRevision);
      const work = this.getWorkInternal(execution.workItemId);
      const primaryResource = dagPrimaryResourceIdentity(work, requirementSnapshot);
      const outputSnapshot =
        claimDagRevision.outputContractSnapshot ??
        createWorkDagOutputContractSnapshot({
          graph: claimDagRevision.graph,
          obligations: this.getDagObligationsForRequirementRevision(execution.workItemId, executionRequirementRevision),
          requirementIds: requirementSnapshot.unresolved
            .filter((requirement) => requirement.strength === "required")
            .map((requirement) => requirement.id),
        });
      const outputContractErrors = validateNodeOutputs(claimNode, result, outputSnapshot);
      if (outputContractErrors.length) throw new Error(outputContractErrors[0]);
      if (executionEnvironment) {
        const identityMatch =
          /^workspace:([A-Za-z0-9][A-Za-z0-9._-]{0,199})\|rev:(0|[1-9][0-9]*)\|image:(sha256:[a-f0-9]{64})$/i.exec(
            executionEnvironment.identity,
          );
        const workspace = identityMatch ? this.getWorkspaceByKey(identityMatch[1]!) : null;
        if (
          !workspace ||
          workspace.workItemId !== execution.workItemId ||
          workspace.ownerWorkerId !== executionEnvironment.workerId ||
          canonicalResourceIdentity(workspace.resourceKey, primaryResource) !==
            canonicalResourceIdentity(claimNode.resource, primaryResource) ||
          executionEnvironment.revision > workspace.environmentRevision
        ) {
          throw new Error("DAG_RESULT_ENVIRONMENT_WORKSPACE_MISMATCH");
        }
        if (
          executionEnvironment.revision === 0 &&
          workspace.environmentBaseImageDigest &&
          (executionEnvironment.imageRef !== workspace.environmentBaseImageRef ||
            executionEnvironment.imageDigest !== workspace.environmentBaseImageDigest)
        ) {
          throw new Error("DAG_RESULT_ENVIRONMENT_BASE_MISMATCH");
        }
        if (
          executionEnvironment.revision === workspace.environmentRevision &&
          executionEnvironment.revision > 0 &&
          (executionEnvironment.imageRef !== workspace.environmentImage ||
            executionEnvironment.imageDigest !== workspace.environmentImageDigest ||
            executionEnvironment.identity !== workspace.environmentIdentity)
        ) {
          throw new Error("DAG_RESULT_ENVIRONMENT_REVISION_MISMATCH");
        }
        const persistedStartEnvironment = this.db
          .prepare(
            "SELECT image_ref,image_digest,identity FROM work_workspace_environment_revisions WHERE workspace_id=? AND revision=?",
          )
          .get(workspace.workspaceId, executionEnvironment.revision) as Row | undefined;
        if (
          !persistedStartEnvironment ||
          String(persistedStartEnvironment.image_ref) !== executionEnvironment.imageRef ||
          String(persistedStartEnvironment.image_digest) !== executionEnvironment.imageDigest ||
          String(persistedStartEnvironment.identity) !== executionEnvironment.identity
        ) {
          throw new Error("DAG_RESULT_ENVIRONMENT_UNPERSISTED");
        }
        for (const item of evidence) {
          if (item.environmentRevision === undefined) continue;
          const binding = normalizeExecutionEnvironmentBinding({
            revision: item.environmentRevision,
            imageRef: item.environmentImageRef,
            imageDigest: item.environmentImageDigest,
            identity: item.environmentIdentity,
          });
          const bindingWorkspaceKey = binding
            ? /^workspace:([A-Za-z0-9][A-Za-z0-9._-]{0,199})\|rev:(0|[1-9][0-9]*)\|image:(sha256:[a-f0-9]{64})$/i.exec(
                binding.identity,
              )?.[1]
            : undefined;
          const evidenceWorkspace = bindingWorkspaceKey ? this.getWorkspaceByKey(bindingWorkspaceKey) : null;
          if (
            !binding ||
            !evidenceWorkspace ||
            evidenceWorkspace.workspaceId !== workspace.workspaceId ||
            evidenceWorkspace.workItemId !== execution.workItemId ||
            binding.revision > workspace.environmentRevision ||
            canonicalResourceIdentity(evidenceWorkspace.resourceKey, primaryResource) !==
              canonicalResourceIdentity(claimNode.resource, primaryResource)
          ) {
            throw new Error("DAG_RESULT_EVIDENCE_ENVIRONMENT_UNPERSISTED");
          }
          const persistedEvidenceEnvironment = this.db
            .prepare(
              "SELECT image_ref,image_digest,identity FROM work_workspace_environment_revisions WHERE workspace_id=? AND revision=?",
            )
            .get(workspace.workspaceId, binding.revision) as Row | undefined;
          if (
            !persistedEvidenceEnvironment ||
            String(persistedEvidenceEnvironment.image_ref) !== binding.imageRef ||
            String(persistedEvidenceEnvironment.image_digest) !== binding.imageDigest ||
            String(persistedEvidenceEnvironment.identity) !== binding.identity
          ) {
            throw new Error("DAG_RESULT_EVIDENCE_ENVIRONMENT_UNPERSISTED");
          }
        }
      }
      const executionObligations = this.getDagObligationsForRequirementRevision(
        execution.workItemId,
        executionRequirementRevision,
      );
      const factBindings = facts.map((fact) => ({
        fact,
        metadata: this.outputBindingMetadata(
          "fact",
          fact.key,
          execution.resourceIdentity,
          outputSnapshot,
          claimNode,
          requirementSnapshot,
          executionObligations,
        ),
      }));
      const artifactBindings = artifacts.map((artifact) => ({
        artifact,
        metadata: this.outputBindingMetadata(
          "artifact",
          artifact.type,
          artifact.resourceIdentity ?? execution.resourceIdentity,
          outputSnapshot,
          claimNode,
          requirementSnapshot,
          executionObligations,
        ),
      }));
      const evidenceBindings = evidence.map((item) => ({
        item,
        metadata: this.outputBindingMetadata(
          "evidence",
          item.type,
          item.resourceIdentity ?? execution.resourceIdentity,
          outputSnapshot,
          claimNode,
          requirementSnapshot,
          executionObligations,
        ),
      }));
      const assertOutputBinding = (resourceIdentity: string | null | undefined, subjectRevision: string | null) => {
        const outputResource = resourceIdentity ?? execution.resourceIdentity;
        if (outputResource !== execution.resourceIdentity) throw new Error("DAG_RESULT_RESOURCE_MISMATCH");
        const subjectPreserving = claimNode.kind === "verification" || claimNode.kind === "review";
        if (subjectPreserving && execution.subjectRevision !== null && subjectRevision !== execution.subjectRevision) {
          throw new Error("DAG_RESULT_SUBJECT_MISMATCH");
        }
      };
      for (const artifact of artifacts) assertOutputBinding(artifact.resourceIdentity, artifact.subjectRevision);
      for (const item of evidence) assertOutputBinding(item.resourceIdentity, item.subjectRevision);
      const changed = this.db
        .prepare(
          "UPDATE work_dag_executions SET state=?,finished_at=?,result_json=?,result_digest=?,start_environment_revision=?,start_environment_image_ref=?,start_environment_image_digest=?,start_environment_identity=?,start_environment_worker_id=?,updated_at=? WHERE node_execution_id=? AND state IN ('claimed','running') AND claim_owner=? AND fence=?",
        )
        .run(
          result.status,
          now,
          JSON.stringify(result),
          digest,
          executionEnvironment?.revision ?? null,
          executionEnvironment?.imageRef ?? null,
          executionEnvironment?.imageDigest ?? null,
          executionEnvironment?.identity ?? null,
          executionEnvironment?.workerId ?? null,
          now,
          nodeExecutionId,
          owner,
          fence,
        );
      if (changed.changes !== 1) {
        const latest = this.fromDagExecutionRow(
          this.db.prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?").get(nodeExecutionId) as Row,
        );
        this.recordDagLateResultInternal(latest, owner, fence, result, digest, "rejected_cas_race", now);
        this.db.exec("COMMIT");
        committed = true;
        throw new Error("STALE_DAG_EXECUTION_CLAIM");
      }

      const bindsFactsToCurrentSubject =
        claimNode.mutates ||
        ((claimNode.kind === "agent" || claimNode.kind === "review") && execution.subjectRevision === null) ||
        (claimNode.kind === "verification" &&
          result.status === "failed" &&
          result.summary === "STALE_VERIFICATION_SUBJECT");
      const resultFactSubject = bindsFactsToCurrentSubject
        ? subjectForResource(
            {
              subject: work.currentSubjectRevision,
              primaryResource,
              resourceSubjects: this.listDagResourceSubjects(execution.workItemId),
              facts: {},
              evidence: [],
              artifacts: [],
              blockers: [],
              cancelled: false,
            },
            execution.resourceIdentity,
          )
        : execution.subjectRevision;
      for (const { fact, metadata } of factBindings) {
        this.db
          .prepare(
            "INSERT INTO work_dag_facts(fact_id,work_item_id,fact_key,value_json,subject_revision,resource_identity,source_execution_id,contract_version,contract_digest,requirement_semantics_digest,relevant_policy_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            randomUUID(),
            execution.workItemId,
            fact.key,
            JSON.stringify(fact.value),
            resultFactSubject,
            execution.resourceIdentity,
            nodeExecutionId,
            metadata.contractVersion,
            metadata.contractDigest,
            metadata.requirementSemanticsDigest,
            metadata.relevantPolicyDigest,
            now,
          );
      }
      for (const { artifact, metadata } of artifactBindings) {
        this.db
          .prepare(
            "INSERT INTO work_dag_artifacts(artifact_id,work_item_id,artifact_type,artifact_ref,subject_revision,resource_identity,source_execution_id,contract_version,contract_digest,requirement_semantics_digest,relevant_policy_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            artifact.artifactId,
            execution.workItemId,
            artifact.type,
            artifact.ref,
            artifact.subjectRevision,
            artifact.resourceIdentity ?? execution.resourceIdentity,
            nodeExecutionId,
            metadata.contractVersion,
            metadata.contractDigest,
            metadata.requirementSemanticsDigest,
            metadata.relevantPolicyDigest,
            now,
          );
      }
      for (const { item, metadata } of evidenceBindings) {
        this.db
          .prepare(
            "INSERT INTO work_dag_evidence(evidence_id,work_item_id,evidence_type,passed,subject_revision,resource_identity,verifier_identity,artifact_ref,source_execution_id,requirement_semantics_digest,contract_version,contract_digest,relevant_policy_digest,environment_revision,environment_image_ref,environment_image_digest,environment_identity,verification_step_id,execution_contract_id,execution_contract_digest,provider_id,provider_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            item.evidenceId?.trim() || randomUUID(),
            execution.workItemId,
            item.type,
            item.passed ? 1 : 0,
            item.subjectRevision,
            item.resourceIdentity ?? execution.resourceIdentity,
            item.verifierIdentity.trim(),
            item.artifactRef?.trim() || null,
            nodeExecutionId,
            metadata.requirementSemanticsDigest,
            metadata.contractVersion,
            metadata.contractDigest,
            metadata.relevantPolicyDigest,
            item.environmentRevision ?? null,
            item.environmentImageRef ?? null,
            item.environmentImageDigest ?? null,
            item.environmentIdentity ?? null,
            item.verificationStepId ?? null,
            item.executionContractId ?? null,
            item.executionContractDigest ?? null,
            item.providerId ?? null,
            item.providerVersion ?? null,
            now,
          );
      }

      const workChanged = this.db
        .prepare(
          "UPDATE work_items SET state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND state_revision=?",
        )
        .run(now, execution.workItemId, work.stateRevision);
      if (workChanged.changes !== 1) throw new Error("STALE_WORK_REVISION");
      const snapshot = requirementSnapshot;
      this.recordDagDecisionInternal(
        execution.workItemId,
        work.stateRevision + 1,
        execution.createdDagRevision,
        executionRequirementRevision,
        work.currentSubjectRevision,
        "node.result",
        execution.nodeId,
        result.status,
        this.getDagObligationsForRequirementRevision(execution.workItemId, executionRequirementRevision).map(
          (item) => item.id,
        ),
        snapshot.policyRef,
        execution.idempotencyKey,
        digest,
        now,
      );
      this.event(
        execution.workItemId,
        null,
        "dag.node_result",
        JSON.stringify({ nodeId: execution.nodeId, nodeExecutionId, status: result.status, digest }),
        now,
      );
      const updated = this.db
        .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
        .get(nodeExecutionId) as Row;
      this.db.exec("COMMIT");
      committed = true;
      return this.fromDagExecutionRow(updated);
    } catch (error) {
      if (!committed) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  resolveUnknownDagExecution(
    nodeExecutionId: string,
    state: "succeeded" | "failed",
    reason: string,
    now = Date.now(),
    expectedWorkRevision?: number,
    actor?: WorkEventActor,
  ): WorkDagNodeExecutionRecord {
    const normalizedReason = requiredText(reason, 2_000);
    if (!normalizedReason) throw new Error("INVALID_DAG_RESULT");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
        .get(nodeExecutionId) as Row | undefined;
      if (!row) throw new Error("DAG_EXECUTION_NOT_FOUND");
      const execution = this.fromDagExecutionRow(row);
      if (execution.state !== "external_outcome_unknown") throw new Error("DAG_EXECUTION_NOT_UNKNOWN");
      const work = this.getWorkInternal(execution.workItemId);
      if (expectedWorkRevision !== undefined && work.stateRevision !== expectedWorkRevision) {
        throw new Error("STALE_WORK_REVISION");
      }
      const previous = execution.result;
      const resolved: DagNodeResult = {
        status: state,
        summary: normalizedReason,
        ...(previous?.externalRef ? { externalRef: previous.externalRef } : {}),
      };
      const digest = resultDigest(resolved);
      const changed = this.db
        .prepare(
          "UPDATE work_dag_executions SET state=?,result_json=?,result_digest=?,finished_at=?,updated_at=? WHERE node_execution_id=? AND state='external_outcome_unknown'",
        )
        .run(state, JSON.stringify(resolved), digest, now, now, nodeExecutionId);
      if (changed.changes !== 1) throw new Error("DAG_EXECUTION_NOT_UNKNOWN");
      const workChanged = this.db
        .prepare(
          "UPDATE work_items SET state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND state_revision=?",
        )
        .run(now, execution.workItemId, work.stateRevision);
      if (workChanged.changes !== 1) throw new Error("STALE_WORK_REVISION");
      const snapshot = this.getRequirementSnapshot(execution.workItemId, work.currentRequirementRevision);
      this.recordDagDecisionInternal(
        execution.workItemId,
        work.stateRevision + 1,
        work.currentDagRevision,
        work.currentRequirementRevision,
        work.currentSubjectRevision,
        "node.unknown_resolved",
        execution.nodeId,
        state,
        this.getEffectiveDagObligations(execution.workItemId).map((item) => item.id),
        snapshot.policyRef,
        execution.idempotencyKey,
        digest,
        now,
      );
      const updated = this.db
        .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
        .get(nodeExecutionId) as Row;
      this.event(
        execution.workItemId,
        null,
        "dag.node_unknown_resolved",
        JSON.stringify({ nodeExecutionId, nodeId: execution.nodeId, outcome: state, reason: normalizedReason }),
        now,
        actor,
        actor ? { kind: "manual_resolution", ref: nodeExecutionId } : undefined,
      );
      this.db.exec("COMMIT");
      return this.fromDagExecutionRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  recordDagPlannerRecovery(
    workItemId: string,
    mode: "repair" | "seed_fallback" | "sop_fallback",
    plannerIdentity: string,
    plannerVersion: string,
    failureCodes: readonly string[],
    now = Date.now(),
  ): void {
    const identity = requiredText(plannerIdentity, 200);
    const version = requiredText(plannerVersion, 200);
    if (mode !== "repair" && mode !== "seed_fallback" && mode !== "sop_fallback") {
      throw new Error("INVALID_PLANNER_RECOVERY");
    }
    if (
      !identity ||
      !version ||
      !Array.isArray(failureCodes) ||
      failureCodes.length === 0 ||
      failureCodes.length > 32 ||
      failureCodes.some((code) => typeof code !== "string" || !/^[A-Z0-9_]{1,100}$/.test(code))
    ) {
      throw new Error("INVALID_PLANNER_RECOVERY");
    }
    const work = this.getWorkInternal(workItemId);
    this.event(
      workItemId,
      work.activeWorkAttemptId,
      "dag.planner_recovered",
      JSON.stringify({ mode, plannerIdentity: identity, plannerVersion: version, failureCodes: [...failureCodes] }),
      now,
    );
  }

  recordDagPlannerFailure(
    workItemId: string,
    plannerIdentity: string,
    plannerVersion: string,
    reasonCode: string,
    inputDigest: string,
    errorCode: string,
    now = Date.now(),
    diagnostics?: { stage: string; outputDigest: string; outputPreview: string },
  ): void {
    const identity = requiredText(plannerIdentity, 200);
    const version = requiredText(plannerVersion, 200);
    const reason = requiredText(reasonCode, 200);
    const error = requiredText(errorCode, 100);
    if (!identity || !version || !reason || !error) throw new Error("INVALID_PLANNER_FAILURE");
    const diagnosticStage = diagnostics?.stage;
    const normalizedDiagnostics = diagnostics
      ? {
          stage: diagnosticStage,
          outputDigest: diagnostics.outputDigest,
          outputPreview: diagnostics.outputPreview,
        }
      : undefined;
    if (
      normalizedDiagnostics &&
      (!(["json_parse", "graph_shape", "graph_validation"] as const).includes(
        normalizedDiagnostics.stage as "json_parse" | "graph_shape" | "graph_validation",
      ) ||
        !/^[a-f0-9]{64}$/.test(normalizedDiagnostics.outputDigest) ||
        Buffer.byteLength(normalizedDiagnostics.outputPreview, "utf8") > 500)
    ) {
      throw new Error("INVALID_PLANNER_FAILURE_DIAGNOSTICS");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWorkInternal(workItemId);
      if (work.currentRequirementRevision === 0) throw new Error("REQUIREMENT_SNAPSHOT_NOT_FOUND");
      const snapshot = this.getRequirementSnapshot(workItemId, work.currentRequirementRevision);
      const factId = randomUUID();
      const currentDagRevision =
        work.currentDagRevision > 0 ? this.getDagRevision(workItemId, work.currentDagRevision) : null;
      const outputSnapshot = currentDagRevision?.outputContractSnapshot ?? null;
      const contract = outputSnapshot ? getFactContract("planner.failure", outputSnapshot) : null;
      this.db
        .prepare(
          "INSERT INTO work_dag_facts(fact_id,work_item_id,fact_key,value_json,subject_revision,resource_identity,source_execution_id,contract_version,contract_digest,requirement_semantics_digest,relevant_policy_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          factId,
          workItemId,
          "planner.failure",
          JSON.stringify(error),
          null,
          null,
          "planner:" + factId,
          contract ? outputSnapshot!.version : "",
          contract?.digest ?? "",
          "",
          "",
          now,
        );
      if (normalizedDiagnostics) {
        this.db
          .prepare(
            "INSERT INTO work_dag_facts(fact_id,work_item_id,fact_key,value_json,subject_revision,resource_identity,source_execution_id,contract_version,contract_digest,requirement_semantics_digest,relevant_policy_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            randomUUID(),
            workItemId,
            "planner.failure_detail",
            JSON.stringify(normalizedDiagnostics),
            null,
            null,
            "planner:" + factId,
            "",
            "",
            "",
            "",
            now,
          );
      }
      const changed = this.db
        .prepare(
          "UPDATE work_items SET state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND state_revision=?",
        )
        .run(now, workItemId, work.stateRevision);
      if (changed.changes !== 1) throw new Error("STALE_WORK_REVISION");
      this.recordDagDecisionInternal(
        workItemId,
        work.stateRevision + 1,
        work.currentDagRevision,
        work.currentRequirementRevision,
        work.currentSubjectRevision,
        "planner.failed",
        null,
        error,
        this.getEffectiveDagObligations(workItemId).map((item) => item.id),
        snapshot.policyRef,
        null,
        inputDigest,
        now,
      );
      this.event(
        workItemId,
        work.activeWorkAttemptId,
        "dag.planner_failed",
        JSON.stringify({
          plannerIdentity: identity,
          plannerVersion: version,
          reasonCode: reason,
          errorCode: error,
          ...(normalizedDiagnostics ? { diagnostics: normalizedDiagnostics } : {}),
        }),
        now,
      );
      this.db.exec("COMMIT");
    } catch (cause) {
      this.db.exec("ROLLBACK");
      throw cause;
    }
  }

  getDagWaitByExecution(nodeExecutionId: string): WorkDagWaitRecord | null {
    const row = this.db.prepare("SELECT * FROM work_dag_waits WHERE node_execution_id=?").get(nodeExecutionId) as
      Row | undefined;
    return row ? this.fromDagWaitRow(row) : null;
  }

  listDagWaits(workItemId: string): WorkDagWaitRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM work_dag_waits WHERE work_item_id=? ORDER BY created_at,wait_id")
        .all(workItemId) as Row[]
    ).map((row) => this.fromDagWaitRow(row));
  }

  ensureDagWait(
    nodeExecutionId: string,
    capability: string,
    correlationKey: string,
    expiresAt: number | null,
    now = Date.now(),
    condition: DagWaitCondition | null = null,
  ): WorkDagWaitRecord {
    if (condition !== null && !isDagWaitCondition(condition)) throw new Error("INVALID_DAG_WAIT_CONDITION");
    const cap = requiredText(capability, 200);
    const correlation = requiredText(correlationKey, 500);
    if (!cap || !correlation || (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= now))) {
      throw new Error("INVALID_DAG_WAIT");
    }
    const executionRow = this.db
      .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
      .get(nodeExecutionId) as Row | undefined;
    if (!executionRow) throw new Error("DAG_EXECUTION_NOT_FOUND");
    const execution = this.fromDagExecutionRow(executionRow);
    if (execution.state !== "running") throw new Error("DAG_WAIT_EXECUTION_NOT_RUNNING");
    const work = this.getWorkInternal(execution.workItemId);
    if (condition?.kind === "source_state" && (!work.sourceType || !work.sourceScope || !work.sourceRef)) {
      throw new Error("DAG_WAIT_SOURCE_NOT_BOUND");
    }
    if (condition?.kind === "node_succeeded") {
      const revision = this.getDagRevision(execution.workItemId, work.currentDagRevision);
      if (condition.nodeId === execution.nodeId || !revision.graph.nodes.some((node) => node.id === condition.nodeId)) {
        throw new Error("DAG_WAIT_NODE_NOT_FOUND");
      }
    }
    if (condition?.kind === "approval_recorded" && !work.currentSubjectRevision) {
      throw new Error("DAG_WAIT_SUBJECT_REQUIRED");
    }
    const existing = this.getDagWaitByExecution(nodeExecutionId);
    if (existing) {
      if (
        existing.capability !== cap ||
        existing.correlationKey !== correlation ||
        existing.expiresAt !== expiresAt ||
        stableDigest(existing.condition) !== stableDigest(condition)
      ) {
        throw new Error("DAG_WAIT_IDEMPOTENCY_CONFLICT");
      }
      return existing;
    }
    const waitId = randomUUID();
    this.db
      .prepare(
        "INSERT INTO work_dag_waits(wait_id,work_item_id,node_execution_id,correlation_key,capability,condition_json,state,expires_at,signal_event_id,signal_digest,signal_payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?,'waiting',?,NULL,NULL,NULL,?,?)",
      )
      .run(
        waitId,
        execution.workItemId,
        nodeExecutionId,
        correlation,
        cap,
        condition === null ? null : JSON.stringify(condition),
        expiresAt,
        now,
        now,
      );
    const row = this.db.prepare("SELECT * FROM work_dag_waits WHERE wait_id=?").get(waitId) as Row;
    return this.fromDagWaitRow(row);
  }

  private expireDagWaitInTransaction(wait: WorkDagWaitRecord, now: number): WorkDagWaitRecord {
    if (wait.state === "waiting" && wait.expiresAt !== null && wait.expiresAt <= now) {
      const changed = this.db
        .prepare(
          "UPDATE work_dag_waits SET state='expired',updated_at=? WHERE wait_id=? AND state='waiting' AND expires_at<=?",
        )
        .run(now, wait.waitId, now);
      if (changed.changes === 1) {
        this.event(
          wait.workItemId,
          null,
          "wait.escalated",
          JSON.stringify({
            waitId: wait.waitId,
            nodeExecutionId: wait.nodeExecutionId,
            capability: wait.capability,
            conditionKind: wait.condition?.kind ?? "external_callback",
            reason: "WAIT_EXPIRED",
            reasonCode: "WAIT_EXPIRED",
            action: "review_or_replan",
          }),
          now,
        );
      }
    }
    const row = this.db.prepare("SELECT * FROM work_dag_waits WHERE wait_id=?").get(wait.waitId) as Row;
    return this.fromDagWaitRow(row);
  }

  signalDagWait(
    correlationKey: string,
    payload: unknown,
    eventId: string,
    now = Date.now(),
    actor?: WorkEventActor,
  ): WorkDagWaitRecord {
    const correlation = requiredText(correlationKey, 500);
    const event = requiredText(eventId, 300);
    if (!correlation || !event) throw new Error("INVALID_DAG_WAIT_SIGNAL");
    const payloadJson = JSON.stringify(payload ?? null);
    if (Buffer.byteLength(payloadJson, "utf8") > 64 * 1024) throw new Error("INVALID_DAG_WAIT_SIGNAL");
    const digest = stableDigest(payload ?? null);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          "SELECT * FROM work_dag_waits WHERE correlation_key=? ORDER BY CASE state WHEN 'waiting' THEN 0 ELSE 1 END,created_at DESC LIMIT 1",
        )
        .get(correlation) as Row | undefined;
      if (!row) throw new Error("DAG_WAIT_NOT_FOUND");
      let wait = this.fromDagWaitRow(row);
      if (wait.state === "waiting" && wait.expiresAt !== null && wait.expiresAt <= now) {
        wait = this.expireDagWaitInTransaction(wait, now);
      }
      const replay = this.db
        .prepare("SELECT correlation_key,payload_digest FROM work_dag_wait_events WHERE event_id=?")
        .get(event) as { correlation_key?: string; payload_digest?: string } | undefined;
      if (replay) {
        if (replay.correlation_key !== correlation || replay.payload_digest !== digest)
          throw new Error("DAG_WAIT_SIGNAL_CONFLICT");
        this.db.exec("COMMIT");
        return wait;
      }
      const executionRow = this.db
        .prepare("SELECT state FROM work_dag_executions WHERE node_execution_id=?")
        .get(wait.nodeExecutionId) as { state?: string } | undefined;
      const work = this.getWorkInternal(wait.workItemId);
      const typedCondition = wait.condition !== null && wait.condition.kind !== "external_callback";
      if (typedCondition && wait.state === "expired") {
        const expiredRow = this.db.prepare("SELECT * FROM work_dag_waits WHERE wait_id=?").get(wait.waitId) as Row;
        this.db.exec("COMMIT");
        return this.fromDagWaitRow(expiredRow);
      }
      if (typedCondition) throw new Error("DAG_WAIT_CONDITION_NOT_MET");
      const canSignal =
        wait.state === "waiting" &&
        executionRow?.state === "running" &&
        !TERMINAL_WORK_STATUSES.has(work.status) &&
        (wait.expiresAt === null || wait.expiresAt > now);
      this.db
        .prepare(
          "INSERT INTO work_dag_wait_events(event_id,correlation_key,payload_digest,payload_json,disposition,created_at) VALUES(?,?,?,?,?,?)",
        )
        .run(event, correlation, digest, payloadJson, canSignal ? "accepted" : "late_ignored", now);
      if (canSignal) {
        this.db
          .prepare(
            "UPDATE work_dag_waits SET state='signaled',signal_event_id=?,signal_digest=?,signal_payload_json=?,updated_at=? WHERE wait_id=? AND state='waiting' AND (expires_at IS NULL OR expires_at>?)",
          )
          .run(event, digest, payloadJson, now, wait.waitId, now);
      }
      const updated = this.db.prepare("SELECT * FROM work_dag_waits WHERE wait_id=?").get(wait.waitId) as Row;
      if (canSignal) {
        this.event(
          wait.workItemId,
          null,
          "dag.wait_signaled",
          JSON.stringify({ waitId: wait.waitId, correlationKey: correlation, eventId: event }),
          now,
          actor,
          actor ? { kind: "external_signal", ref: event } : undefined,
        );
      }
      this.db.exec("COMMIT");
      return this.fromDagWaitRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Resolve a typed condition from durable WorkItem state; external signals cannot call this path. */
  resolveDagWaitCondition(waitId: string, payload: unknown, now = Date.now()): WorkDagWaitRecord {
    const id = requiredText(waitId, 100);
    if (!id) throw new Error("INVALID_DAG_WAIT");
    const payloadJson = JSON.stringify(payload ?? null);
    if (Buffer.byteLength(payloadJson, "utf8") > 64 * 1024) throw new Error("INVALID_DAG_WAIT");
    const digest = stableDigest(payload ?? null);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM work_dag_waits WHERE wait_id=?").get(id) as Row | undefined;
      if (!row) throw new Error("DAG_WAIT_NOT_FOUND");
      let wait = this.fromDagWaitRow(row);
      if (!wait.condition || wait.condition.kind === "external_callback")
        throw new Error("DAG_WAIT_TYPED_CONDITION_REQUIRED");
      if (wait.state === "waiting" && wait.expiresAt !== null && wait.expiresAt <= now) {
        wait = this.expireDagWaitInTransaction(wait, now);
        this.db.exec("COMMIT");
        return wait;
      }
      if (wait.state !== "waiting") {
        this.db.exec("COMMIT");
        return wait;
      }
      const changed = this.db
        .prepare(
          "UPDATE work_dag_waits SET state='signaled',signal_event_id=?,signal_digest=?,signal_payload_json=?,updated_at=? WHERE wait_id=? AND state='waiting' AND (expires_at IS NULL OR expires_at>?)",
        )
        .run("condition:" + wait.waitId, digest, payloadJson, now, wait.waitId, now);
      if (changed.changes === 1) {
        this.event(
          wait.workItemId,
          null,
          "wait.condition_satisfied",
          JSON.stringify({
            waitId: wait.waitId,
            nodeExecutionId: wait.nodeExecutionId,
            capability: wait.capability,
            conditionKind: wait.condition.kind,
          }),
          now,
        );
      }
      const updated = this.db.prepare("SELECT * FROM work_dag_waits WHERE wait_id=?").get(wait.waitId) as Row;
      this.db.exec("COMMIT");
      return this.fromDagWaitRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  expireDagWait(waitId: string, now = Date.now()): WorkDagWaitRecord {
    const id = requiredText(waitId, 100);
    if (!id) throw new Error("INVALID_DAG_WAIT");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM work_dag_waits WHERE wait_id=?").get(id) as Row | undefined;
      if (!row) throw new Error("DAG_WAIT_NOT_FOUND");
      const updated = this.expireDagWaitInTransaction(this.fromDagWaitRow(row), now);
      this.db.exec("COMMIT");
      return updated;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  cancelDagWaits(workItemId: string, now = Date.now()): number {
    const result = this.db
      .prepare("UPDATE work_dag_waits SET state='cancelled',updated_at=? WHERE work_item_id=? AND state='waiting'")
      .run(now, workItemId);
    return Number(result.changes);
  }

  evaluateDagCompletion(
    workItemId: string,
    dagContext?: DagContext,
  ): {
    ready: boolean;
    deadlocked: boolean;
    missing: string[];
    readyNodeIds: string[];
    runningNodeIds: string[];
    waitingNodeIds: string[];
    environmentDigest: string;
  } {
    const work = this.getWorkInternal(workItemId);
    const context = dagContext ?? this.getDagContext(workItemId);
    const environmentDigest = stableDigest(context.resourceEnvironments ?? {});
    let obligations = this.getEffectiveDagObligations(workItemId);
    if (work.currentDagRevision < 1) {
      const missing = [
        ...(work.status === "cancelled" ? ["WORK_CANCELLED"] : []),
        ...obligations.map((item) => item.id),
      ];
      return {
        ready: false,
        deadlocked: work.status !== "cancelled" && missing.length > 0,
        missing,
        readyNodeIds: [],
        runningNodeIds: [],
        waitingNodeIds: [],
        environmentDigest,
      };
    }

    const revision = this.getDagRevision(workItemId, work.currentDagRevision);
    const nodeIds = new Set(revision.graph.nodes.map((node) => node.id));
    const requirementSnapshot = this.getRequirementSnapshot(workItemId, work.currentRequirementRevision);
    const pinnedPolicyContext = requirementSnapshot.policyContext;
    const authorizedResources = [
      ...Object.keys(context.resourceSubjects ?? {}),
      ...Object.keys(pinnedPolicyContext?.resourcePolicies ?? {}),
      ...(pinnedPolicyContext?.repository ? ["repo:" + pinnedPolicyContext.repository.repositoryId] : []),
    ];
    obligations = expandResourceEvidenceObligations(obligations, revision.graph, authorizedResources);
    const latestByNode = new Map<string, WorkDagNodeExecutionRecord>();
    for (const execution of this.listDagExecutions(workItemId)) {
      if (!nodeIds.has(execution.nodeId)) continue;
      const old = latestByNode.get(execution.nodeId);
      if (!old || old.generation < execution.generation) latestByNode.set(execution.nodeId, execution);
    }
    const executions: DagExecution[] = [...latestByNode.values()].map((execution) => ({
      nodeId: execution.nodeId,
      generation: execution.generation,
      state: execution.state,
      fence: execution.fence,
      key: execution.idempotencyKey,
    }));
    const core = completion(obligations, executions, context);
    const missing = [...core.missing];
    const latestAttemptRow = this.db
      .prepare("SELECT work_attempt_id FROM work_attempts WHERE work_item_id=? ORDER BY sequence DESC LIMIT 1")
      .get(workItemId) as { work_attempt_id?: string } | undefined;
    const frozenBatchState = this.evaluateFrozenDeliveryBatchStages(
      workItemId,
      work,
      latestAttemptRow?.work_attempt_id ?? null,
    );
    const hasFrozenDeliveryBatch = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_delivery_batches'").get() &&
      this.db.prepare("SELECT 1 FROM workspace_delivery_batches WHERE work_item_id=? LIMIT 1").get(workItemId),
    );
    const deliveryStagePending: string[] = [];
    if (work.status !== "cancelled" && hasFrozenDeliveryBatch) {
      if (!frozenBatchState || !frozenBatchState.publicationSucceeded)
        deliveryStagePending.push("DELIVERY_BATCH_STAGE_PENDING:publication.succeeded");
      else if (!frozenBatchState.changeRequestCreated)
        deliveryStagePending.push("DELIVERY_BATCH_STAGE_PENDING:change_request.created");
      else if (!frozenBatchState.descriptionSynced)
        deliveryStagePending.push("DELIVERY_BATCH_STAGE_PENDING:delivery.description_synced");
      else if (!frozenBatchState.issueSynced)
        deliveryStagePending.push("DELIVERY_BATCH_STAGE_PENDING:delivery.issue_synced");
      for (const item of deliveryStagePending) {
        if (!missing.includes(item)) missing.push(item);
      }
    }
    const activeAttempt = this.getActiveAttempt(workItemId);
    if (activeAttempt) missing.push("ACTIVE_WORK_ATTEMPT:" + activeAttempt.workAttemptId);

    const ready = readyNodes(revision.graph, executions, context).map((node) => node.id);
    const running = [...latestByNode.values()]
      .filter((execution) => execution.state === "claimed" || execution.state === "running")
      .map((execution) => execution.nodeId);
    const waiting = revision.graph.nodes
      .filter((node) => {
        if (node.kind !== "wait") return false;
        const state = latestByNode.get(node.id)?.state;
        return state === "pending" || state === "claimed" || state === "running";
      })
      .map((node) => node.id);
    const outstanding = missing.filter(
      (item) =>
        item !== "WORK_CANCELLED" &&
        !item.startsWith("ACTIVE_WORK_ATTEMPT:") &&
        !item.startsWith("DELIVERY_BATCH_STAGE_PENDING:"),
    );
    const deadlocked =
      work.status !== "cancelled" &&
      detectPlanDeadlock({
        outstandingObligations: outstanding,
        ready,
        running,
        waiting,
      });
    if (deadlocked && !missing.includes("PLAN_DEADLOCK")) missing.push("PLAN_DEADLOCK");
    return {
      ready: core.ready && deliveryStagePending.length === 0 && !activeAttempt && !deadlocked,
      deadlocked,
      missing,
      readyNodeIds: ready,
      runningNodeIds: running,
      waitingNodeIds: waiting,
      environmentDigest,
    };
  }

  recordDeliveryBatchFact(
    workItemId: string,
    factKey: "delivery.description_synced" | "delivery.issue_synced",
    value: boolean,
    now = Date.now(),
  ): void {
    const work = this.getWorkInternal(workItemId);
    const subject = work.currentSubjectRevision ?? "workspace:delivery";
    this.db
      .prepare(
        "INSERT INTO work_dag_facts(work_item_id,fact_key,value_json,subject_revision,source_node_execution_id,updated_at) VALUES(?,?,?,?,NULL,?) ON CONFLICT(work_item_id,fact_key) DO UPDATE SET value_json=excluded.value_json,subject_revision=excluded.subject_revision,updated_at=excluded.updated_at",
      )
      .run(workItemId, factKey, JSON.stringify(value), subject, now);
  }

  evaluateFrozenDeliveryBatchStages(
    workItemId: string,
    work: WorkItemRecord,
    workAttemptId: string | null,
  ): {
    batchId: string;
    memberRepositories: string[];
    publicationSucceeded: boolean;
    changeRequestCreated: boolean;
    descriptionSynced: boolean;
    issueSynced: boolean;
  } | null {
    if (!workAttemptId || work.status === "rework") return null;
    const hasBatchTable = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_delivery_batches'").get(),
    );
    if (!hasBatchTable) return null;
    // Spec §4.2.1: Bind strictly to the current attempt's frozen delivery batch.
    // Only follow an explicit parent_work_attempt_id when a read-only followup attempt has no own batch.
    let batchRow = this.db
      .prepare(
        "SELECT batch_id, work_attempt_id, subject_revision, members_json FROM workspace_delivery_batches WHERE work_item_id=? AND work_attempt_id=? LIMIT 1",
      )
      .get(workItemId, workAttemptId) as
      { batch_id: string; work_attempt_id: string; subject_revision: string; members_json: string } | undefined;
    if (!batchRow) {
      const attemptRow = this.db
        .prepare("SELECT parent_work_attempt_id, reason FROM work_attempts WHERE work_attempt_id=? AND work_item_id=?")
        .get(workAttemptId, workItemId) as { parent_work_attempt_id: string | null; reason: string } | undefined;
      // Only follow explicit parent_work_attempt_id for non-rework followup attempts (never human_rework/review_rework).
      if (
        attemptRow &&
        isEligibleParentDeliveryContinuation({
          workStatus: work.status,
          attemptReason: attemptRow.reason,
          parentWorkAttemptId: attemptRow.parent_work_attempt_id,
        })
      ) {
        batchRow = this.db
          .prepare(
            "SELECT batch_id, work_attempt_id, subject_revision, members_json FROM workspace_delivery_batches WHERE work_item_id=? AND work_attempt_id=? LIMIT 1",
          )
          .get(workItemId, attemptRow.parent_work_attempt_id) as
          { batch_id: string; work_attempt_id: string; subject_revision: string; members_json: string } | undefined;
      }
    }
    if (!batchRow) return null;
    const workspaceSubject =
      work.orchestrationEngine === "dynamic-dag"
        ? (() => {
            const requirementSnapshot =
              work.currentRequirementRevision > 0
                ? this.getRequirementSnapshot(workItemId, work.currentRequirementRevision)
                : null;
            const primaryResource = dagPrimaryResourceIdentity(work, requirementSnapshot);
            const resourceSubjects = this.listDagResourceSubjects(workItemId);
            return subjectForResource(
              {
                subject: work.currentSubjectRevision,
                primaryResource,
                resourceSubjects,
                facts: {},
                evidence: [],
                artifacts: [],
                blockers: [],
                cancelled: false,
              },
              "workspace",
            );
          })()
        : work.currentSubjectRevision;
    if (!workspaceSubject || batchRow.subject_revision !== workspaceSubject) return null;
    let members: Array<{ repositoryId: string }> = [];
    try {
      const parsed = JSON.parse(batchRow.members_json);
      if (Array.isArray(parsed)) members = parsed as Array<{ repositoryId: string }>;
    } catch {
      return null;
    }
    const memberRepositories = members.map((m) => m.repositoryId).filter(Boolean);
    if (memberRepositories.length === 0) return null;
    const hasPubs = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_publications'").get(),
    );
    const hasCrs = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_change_requests'").get(),
    );
    if (!hasPubs || !hasCrs) {
      return {
        batchId: batchRow.batch_id,
        memberRepositories,
        publicationSucceeded: false,
        changeRequestCreated: false,
        descriptionSynced: false,
        issueSynced: false,
      };
    }
    const pubRows = this.db
      .prepare(
        "SELECT publication_id, repository_id, state, commit_sha FROM work_publications WHERE work_item_id=? AND work_attempt_id=? AND source_subject_revision=?",
      )
      .all(workItemId, batchRow.work_attempt_id, batchRow.subject_revision) as Array<{
      publication_id: string;
      repository_id: string;
      state: string;
      commit_sha: string | null;
    }>;
    const pubByRepo = new Map(pubRows.map((row) => [row.repository_id, row]));
    const publicationSucceeded = memberRepositories.every((repoId) => {
      const pub = pubByRepo.get(repoId);
      return Boolean(pub && pub.state === "pushed" && pub.commit_sha);
    });
    const crRows = this.db
      .prepare(
        "SELECT change_request_id, publication_id, state, url FROM work_change_requests WHERE work_item_id=? AND work_attempt_id=?",
      )
      .all(workItemId, batchRow.work_attempt_id) as Array<{
      change_request_id: string;
      publication_id: string;
      state: string;
      url: string | null;
    }>;
    const crByPub = new Map(crRows.map((row) => [row.publication_id, row]));
    const changeRequestCreated =
      publicationSucceeded &&
      memberRepositories.every((repoId) => {
        const pub = pubByRepo.get(repoId);
        const cr = pub ? crByPub.get(pub.publication_id) : undefined;
        return Boolean(cr && cr.state === "created" && cr.url);
      });
    const hasDescSyncTable = Boolean(
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_delivery_description_sync'")
        .get(),
    );
    const descRows = hasDescSyncTable
      ? (this.db
          .prepare(
            `SELECT repository_id, change_request_id, change_request_url, desired_digest, applied_digest, status
             FROM workspace_delivery_description_sync WHERE batch_id=?`,
          )
          .all(batchRow.batch_id) as Array<{
          repository_id: string;
          change_request_id: string | null;
          change_request_url: string | null;
          desired_digest: string;
          applied_digest: string | null;
          status: string;
        }>)
      : [];
    const descByRepo = new Map(descRows.map((row) => [row.repository_id, row]));
    const descriptionSynced =
      changeRequestCreated &&
      memberRepositories.every((repoId) => {
        const pub = pubByRepo.get(repoId);
        const cr = pub ? crByPub.get(pub.publication_id) : undefined;
        const sync = descByRepo.get(repoId);
        return Boolean(
          cr &&
          sync &&
          sync.status === "synced" &&
          sync.change_request_id === cr.change_request_id &&
          sync.change_request_url === cr.url &&
          sync.desired_digest &&
          sync.applied_digest === sync.desired_digest,
        );
      });
    const hasIssueSyncTable = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_delivery_issue_sync'").get(),
    );
    const issueRow = hasIssueSyncTable
      ? (this.db
          .prepare("SELECT status FROM workspace_delivery_issue_sync WHERE batch_id=? LIMIT 1")
          .get(batchRow.batch_id) as { status: string } | undefined)
      : undefined;
    const issueRequired = work.sourceType === "gitlab_issue";
    const issueSynced = descriptionSynced && (!issueRequired || issueRow?.status === "synced");
    return {
      batchId: batchRow.batch_id,
      memberRepositories,
      publicationSucceeded,
      changeRequestCreated,
      descriptionSynced,
      issueSynced,
    };
  }

  completeDagWork(
    workItemId: string,
    principalId: string,
    scope: string,
    expectedWorkRevision: number,
    expectedDagRevision: number,
    expectedRequirementRevision: number,
    expectedSubjectRevision: string | null,
    now = Date.now(),
    expectedEnvironmentDigest?: string,
  ): WorkItemRecord {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWork(workItemId, principalId, scope);
      if (
        work.stateRevision !== expectedWorkRevision ||
        work.currentDagRevision !== expectedDagRevision ||
        work.currentRequirementRevision !== expectedRequirementRevision ||
        work.currentSubjectRevision !== expectedSubjectRevision
      ) {
        throw new Error("STALE_DAG_COMPLETION");
      }
      if (expectedEnvironmentDigest !== undefined) {
        const currentEnvironmentDigest = stableDigest(this.getDagContext(workItemId).resourceEnvironments ?? {});
        if (currentEnvironmentDigest !== expectedEnvironmentDigest) throw new Error("STALE_DAG_COMPLETION");
      }
      if (work.status === "cancelled") throw new Error("DAG_COMPLETION_NOT_READY");
      if (TERMINAL_WORK_STATUSES.has(work.status)) {
        if (work.status === "completed") {
          this.db.exec("COMMIT");
          return work;
        }
        throw new Error("DAG_COMPLETION_NOT_READY");
      }
      const evaluation = this.evaluateDagCompletion(workItemId);
      if (
        !evaluation.ready ||
        (expectedEnvironmentDigest !== undefined && evaluation.environmentDigest !== expectedEnvironmentDigest)
      ) {
        throw new Error(expectedEnvironmentDigest !== undefined ? "STALE_DAG_COMPLETION" : "DAG_COMPLETION_NOT_READY");
      }
      const changed = this.db
        .prepare(
          "UPDATE work_items SET status='completed',completed_at=?,next_action_type=NULL,next_action_at=NULL,next_action_context=NULL,state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND principal_id=? AND scope=? AND state_revision=? AND current_dag_revision=? AND current_requirement_revision=? AND ((current_subject_revision IS NULL AND ? IS NULL) OR current_subject_revision=?)",
        )
        .run(
          now,
          now,
          workItemId,
          principalId,
          scope,
          expectedWorkRevision,
          expectedDagRevision,
          expectedRequirementRevision,
          expectedSubjectRevision,
          expectedSubjectRevision,
        );
      if (changed.changes !== 1) throw new Error("STALE_DAG_COMPLETION");
      const snapshot = this.getRequirementSnapshot(workItemId, expectedRequirementRevision);
      this.recordDagDecisionInternal(
        workItemId,
        expectedWorkRevision + 1,
        expectedDagRevision,
        expectedRequirementRevision,
        expectedSubjectRevision,
        "work.completed",
        null,
        "requirements_satisfied",
        this.getEffectiveDagObligations(workItemId).map((item) => item.id),
        snapshot.policyRef,
        null,
        null,
        now,
      );
      this.event(
        workItemId,
        work.activeWorkAttemptId,
        "dag.work_completed",
        JSON.stringify({
          dagRevision: expectedDagRevision,
          requirementRevision: expectedRequirementRevision,
          subjectRevision: expectedSubjectRevision,
        }),
        now,
      );
      const row = this.db.prepare("SELECT * FROM work_items WHERE work_item_id=?").get(workItemId) as Row;
      this.db.exec("COMMIT");
      return this.fromWorkRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  retryDagNode(
    workItemId: string,
    nodeId: string,
    reason: string,
    now = Date.now(),
    options: { manualRerun?: boolean } = {},
  ): WorkDagNodeExecutionRecord {
    const normalizedReason = requiredText(reason, 500);
    if (!normalizedReason) throw new Error("INVALID_DAG_RETRY");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWorkInternal(workItemId);
      if (TERMINAL_WORK_STATUSES.has(work.status) || work.currentDagRevision < 1) {
        throw new Error("DAG_RETRY_NOT_ALLOWED");
      }
      if (!work.lifecyclePolicy.retry.failure.enabled) throw new Error("DAG_RETRY_NOT_ALLOWED");
      const revision = this.getDagRevision(workItemId, work.currentDagRevision);
      const node = revision.graph.nodes.find((candidate) => candidate.id === nodeId);
      if (!node) throw new Error("DAG_NODE_NOT_FOUND");
      const previous = this.listDagExecutions(workItemId)
        .filter((execution) => execution.nodeId === nodeId)
        .sort((a, b) => b.generation - a.generation)[0];
      if (!previous || previous.state !== "failed") throw new Error("DAG_RETRY_NOT_ALLOWED");
      const nextGeneration = previous.generation + 1;
      if (nextGeneration > work.lifecyclePolicy.retry.failure.maxRunsPerWorkAttempt && !options.manualRerun) {
        throw new Error("DAG_RETRY_LIMIT_REACHED");
      }
      const idempotencyKey = executionKey(workItemId, node, nextGeneration);
      const nodeExecutionId = randomUUID();
      this.db
        .prepare(
          "INSERT INTO work_dag_executions(node_execution_id,work_item_id,node_id,created_dag_revision,generation,state,fence,idempotency_key,subject_revision,resource_identity,claim_owner,claim_lease_until,started_at,finished_at,result_json,result_digest,superseded_by_node_id,superseded_dag_revision,created_at,updated_at) VALUES(?,?,?,?,?,'pending',0,?,?,?,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,?,?)",
        )
        .run(
          nodeExecutionId,
          workItemId,
          nodeId,
          work.currentDagRevision,
          nextGeneration,
          idempotencyKey,
          node.subject,
          node.resource,
          now,
          now,
        );
      const changed = this.db
        .prepare(
          "UPDATE work_items SET state_revision=state_revision+1,updated_at=? WHERE work_item_id=? AND state_revision=?",
        )
        .run(now, workItemId, work.stateRevision);
      if (changed.changes !== 1) throw new Error("STALE_WORK_REVISION");
      const snapshot = this.getRequirementSnapshot(workItemId, work.currentRequirementRevision);
      this.recordDagDecisionInternal(
        workItemId,
        work.stateRevision + 1,
        work.currentDagRevision,
        work.currentRequirementRevision,
        work.currentSubjectRevision,
        "node.retry_created",
        nodeId,
        options.manualRerun ? "manual_rerun:" + normalizedReason : normalizedReason,
        this.getEffectiveDagObligations(workItemId).map((item) => item.id),
        snapshot.policyRef,
        idempotencyKey,
        "previous:" + previous.nodeExecutionId,
        now,
      );
      this.event(
        workItemId,
        work.activeWorkAttemptId,
        "dag.node_retry_created",
        JSON.stringify({
          nodeId,
          generation: nextGeneration,
          reason: normalizedReason,
          manualRerun: options.manualRerun === true,
        }),
        now,
      );
      const row = this.db
        .prepare("SELECT * FROM work_dag_executions WHERE node_execution_id=?")
        .get(nodeExecutionId) as Row;
      this.db.exec("COMMIT");
      return this.fromDagExecutionRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  cancelDagExecutions(workItemId: string, now = Date.now()): number {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const work = this.getWorkInternal(workItemId);
      if (work.status !== "cancelled") throw new Error("WORK_NOT_CANCELLED");
      const current = this.listDagExecutions(workItemId).filter((execution) =>
        ["pending", "claimed", "running"].includes(execution.state),
      );
      for (const execution of current) {
        this.db
          .prepare(
            "UPDATE work_dag_executions SET state='cancelled',fence=fence+1,claim_owner=NULL,claim_lease_until=NULL,finished_at=?,updated_at=? WHERE node_execution_id=? AND state IN ('pending','claimed','running')",
          )
          .run(now, now, execution.nodeExecutionId);
      }
      if (current.length > 0 && work.currentRequirementRevision > 0) {
        const snapshot = this.getRequirementSnapshot(workItemId, work.currentRequirementRevision);
        for (const execution of current) {
          this.recordDagDecisionInternal(
            workItemId,
            work.stateRevision,
            work.currentDagRevision,
            work.currentRequirementRevision,
            work.currentSubjectRevision,
            "node.cancelled",
            execution.nodeId,
            "work_cancelled",
            this.getEffectiveDagObligations(workItemId).map((item) => item.id),
            snapshot.policyRef,
            execution.idempotencyKey,
            null,
            now,
          );
        }
      }
      this.event(
        workItemId,
        work.activeWorkAttemptId,
        "dag.executions_cancelled",
        JSON.stringify({ count: current.length }),
        now,
      );
      this.db.exec("COMMIT");
      return current.length;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private assertWorkOrchestrationFence(work: WorkItemRecord, fence?: WorkOrchestrationFence): void {
    if (!fence) return;
    if (
      work.orchestrationOwnerId !== fence.ownerId ||
      work.orchestrationEpoch !== fence.epoch ||
      work.orchestrationLeaseUntil === null ||
      work.orchestrationLeaseUntil <= fence.now
    ) {
      throw new Error("STALE_ORCHESTRATION_CLAIM");
    }
  }

  private recordDagDecisionInternal(
    workItemId: string,
    workStateRevision: number,
    dagRevision: number,
    requirementRevision: number,
    subjectRevision: string | null,
    action: string,
    nodeId: string | null,
    reasonCode: string,
    requirementIds: string[],
    policyRef: string,
    idempotencyRef: string | null,
    resultRef: string | null,
    now: number,
  ): void {
    this.db
      .prepare(
        "INSERT INTO work_dag_decisions(work_item_id,work_state_revision,dag_revision,requirement_revision,subject_revision,action,node_id,reason_code,requirement_ids_json,policy_ref,idempotency_ref,result_ref,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        workItemId,
        workStateRevision,
        dagRevision,
        requirementRevision,
        subjectRevision,
        action,
        nodeId,
        reasonCode,
        JSON.stringify(requirementIds),
        policyRef,
        idempotencyRef,
        resultRef,
        now,
      );
  }

  private event(
    workItemId: string,
    workAttemptId: string | null,
    eventType: string,
    details: string | null,
    now: number,
    actor: WorkEventActor = { kind: "unknown", id: null, source: null },
    intervention?: { kind: WorkInterventionKind; ref?: string },
  ): number {
    const result = this.db
      .prepare(
        "INSERT INTO work_events(work_item_id,work_attempt_id,event_type,details,actor_kind,actor_id,actor_source,intervention_kind,intervention_ref,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        workItemId,
        workAttemptId,
        eventType,
        details,
        actor.kind,
        actor.id,
        actor.source,
        intervention?.kind ?? null,
        intervention?.ref ?? null,
        now,
      );
    return Number(result.lastInsertRowid);
  }

  private fromDagReplanRequestRow(row: Row): WorkDagReplanRequestRecord {
    return {
      requestId: String(row.request_id),
      workItemId: String(row.work_item_id),
      requestedBy: String(row.requested_by),
      reason: String(row.reason),
      deploymentId: row.deployment_id == null ? null : String(row.deployment_id),
      state: String(row.state) as WorkDagReplanRequestRecord["state"],
      proposalId: row.proposal_id == null ? null : String(row.proposal_id),
      createdAt: Number(row.created_at),
      consumedAt: row.consumed_at == null ? null : Number(row.consumed_at),
    };
  }

  private fromDagWaitRow(row: Row): WorkDagWaitRecord {
    const parsedCondition = row.condition_json == null ? null : JSON.parse(String(row.condition_json));
    if (row.condition_json != null && !isDagWaitCondition(parsedCondition)) {
      throw new Error("INVALID_DAG_WAIT_CONDITION");
    }
    return {
      waitId: String(row.wait_id),
      workItemId: String(row.work_item_id),
      nodeExecutionId: String(row.node_execution_id),
      correlationKey: String(row.correlation_key),
      capability: String(row.capability),
      condition: parsedCondition as DagWaitCondition | null,
      state: String(row.state) as WorkDagWaitRecord["state"],
      expiresAt: row.expires_at == null ? null : Number(row.expires_at),
      signalEventId: row.signal_event_id == null ? null : String(row.signal_event_id),
      signalDigest: row.signal_digest == null ? null : String(row.signal_digest),
      signalPayload: row.signal_payload_json == null ? null : JSON.parse(String(row.signal_payload_json)),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private fromDagRevisionRow(row: Row): WorkDagRevisionRecord {
    return {
      workItemId: String(row.work_item_id),
      revision: Number(row.revision),
      parentRevision: row.parent_revision == null ? null : Number(row.parent_revision),
      attemptId: row.attempt_id == null ? null : String(row.attempt_id),
      plannerIdentity: String(row.planner_identity),
      plannerVersion: String(row.planner_version),
      validatorVersion: String(row.validator_version ?? "work-dag-policy@1"),
      policyRevision: String(row.policy_revision),
      requirementSnapshotRevision: Number(row.requirement_revision),
      reasonCode: String(row.reason_code),
      plannerInputDigest: String(row.planner_input_digest),
      graph: JSON.parse(String(row.graph_json)) as DagGraph,
      semanticDigest: String(row.semantic_digest),
      guidance: row.guidance_json ? (JSON.parse(String(row.guidance_json)) as WorkDagRevisionRecord["guidance"]) : null,
      outputContractSnapshot: row.output_contract_snapshot_json
        ? (JSON.parse(String(row.output_contract_snapshot_json)) as WorkDagRevisionRecord["outputContractSnapshot"])
        : null,
      createdAt: Number(row.created_at),
    };
  }

  private fromDagProposalRow(row: Row): WorkDagProposalRecord {
    return {
      proposalId: String(row.proposal_id),
      workItemId: String(row.work_item_id),
      parentRevision: Number(row.parent_revision),
      expectedWorkRevision: Number(row.expected_work_revision),
      expectedRequirementRevision: Number(row.expected_requirement_revision),
      attemptId: row.attempt_id == null ? null : String(row.attempt_id),
      plannerIdentity: String(row.planner_identity),
      plannerVersion: String(row.planner_version),
      validatorVersion: String(row.validator_version ?? "work-dag-policy@1"),
      plannerInputDigest: String(row.planner_input_digest),
      reasonCode: String(row.reason_code),
      graph: JSON.parse(String(row.graph_json)) as DagGraph,
      status: String(row.status) as WorkDagProposalRecord["status"],
      guidance: row.guidance_json ? (JSON.parse(String(row.guidance_json)) as WorkDagProposalRecord["guidance"]) : null,
      decisionCodes: JSON.parse(String(row.decision_codes_json)) as string[],
      acceptedRevision: row.accepted_revision == null ? null : Number(row.accepted_revision),
      createdAt: Number(row.created_at),
      decidedAt: row.decided_at == null ? null : Number(row.decided_at),
    };
  }

  private fromDagExecutionRow(row: Row): WorkDagNodeExecutionRecord {
    return {
      nodeExecutionId: String(row.node_execution_id),
      workItemId: String(row.work_item_id),
      nodeId: String(row.node_id),
      createdDagRevision: Number(row.created_dag_revision),
      boundRequirementRevision: row.bound_requirement_revision == null ? null : Number(row.bound_requirement_revision),
      generation: Number(row.generation),
      state: String(row.state) as WorkDagNodeExecutionRecord["state"],
      fence: Number(row.fence),
      idempotencyKey: String(row.idempotency_key),
      subjectRevision: row.subject_revision == null ? null : String(row.subject_revision),
      resourceIdentity: row.resource_identity == null ? null : String(row.resource_identity),
      claimOwner: row.claim_owner == null ? null : String(row.claim_owner),
      claimLeaseUntil: row.claim_lease_until == null ? null : Number(row.claim_lease_until),
      startedAt: row.started_at == null ? null : Number(row.started_at),
      finishedAt: row.finished_at == null ? null : Number(row.finished_at),
      result: row.result_json == null ? null : (JSON.parse(String(row.result_json)) as DagNodeResult),
      startEnvironment:
        row.start_environment_revision == null ||
        row.start_environment_image_ref == null ||
        row.start_environment_image_digest == null ||
        row.start_environment_identity == null ||
        row.start_environment_worker_id == null
          ? null
          : {
              revision: Number(row.start_environment_revision),
              imageRef: String(row.start_environment_image_ref),
              imageDigest: String(row.start_environment_image_digest),
              identity: String(row.start_environment_identity),
              workerId: String(row.start_environment_worker_id),
            },
      externalRef: row.external_ref == null ? null : String(row.external_ref),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private fromWorkspaceRow(row: Row): WorkspaceRecord {
    return {
      workspaceId: String(row.workspace_id),
      workspaceKey: String(row.workspace_key),
      workItemId: String(row.work_item_id),
      workAttemptId: String(row.work_attempt_id),
      resourceKey: String(row.resource_key ?? "workspace"),
      repositoryId: row.repository_id == null ? null : String(row.repository_id),
      ownerWorkerId: row.owner_worker_id == null ? null : String(row.owner_worker_id),
      permissionModel: String(row.permission_model ?? "shared-gid-v1") as WorkspacePermissionModel,
      ownerUid: row.owner_uid == null ? null : Number(row.owner_uid),
      ownerGid: row.owner_gid == null ? null : Number(row.owner_gid),
      path: row.path == null ? null : String(row.path),
      repositoryUrl: row.repository_url == null ? null : String(row.repository_url),
      branch: row.branch == null ? null : String(row.branch),
      baseCommit: row.base_commit == null ? null : String(row.base_commit),
      environmentRevision: Number(row.environment_revision ?? 0),
      environmentBaseImageRef: row.environment_base_image == null ? null : String(row.environment_base_image),
      environmentBaseImageDigest: row.environment_base_digest == null ? null : String(row.environment_base_digest),
      environmentImage: row.environment_image == null ? null : String(row.environment_image),
      environmentImageDigest: row.environment_image_digest == null ? null : String(row.environment_image_digest),
      environmentIdentity: row.environment_identity == null ? null : String(row.environment_identity),
      environmentPackages: (() => {
        try {
          const parsed = JSON.parse(String(row.environment_packages_json ?? "[]"));
          return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
        } catch {
          return [];
        }
      })(),
      environmentUpdatedAt: row.environment_updated_at == null ? null : Number(row.environment_updated_at),
      environmentFailureRevision:
        row.environment_failure_revision == null ? null : Number(row.environment_failure_revision),
      environmentFailureCode: row.environment_failure_code == null ? null : String(row.environment_failure_code),
      environmentFailureAt: row.environment_failure_at == null ? null : Number(row.environment_failure_at),
      state: String(row.state) as WorkspaceRecord["state"],
      cleanupPolicy: String(row.cleanup_policy) as WorkspaceRecord["cleanupPolicy"],
      ownership: row.ownership === "external" ? "external" : "platform-managed",
      createdAt: Number(row.created_at),
      lastUsedAt: Number(row.last_used_at),
    };
  }

  private fromEvidenceRow(row: Row): WorkEvidenceRecord {
    return {
      evidenceId: String(row.evidence_id),
      workItemId: String(row.work_item_id),
      workAttemptId: String(row.work_attempt_id),
      resourceKey: String(row.resource_key ?? "workspace"),
      repositoryId: row.repository_id == null ? null : String(row.repository_id),
      taskId: row.task_id == null ? null : String(row.task_id),
      runId: row.run_id == null ? null : String(row.run_id),
      type: String(row.type),
      status: String(row.status) as WorkEvidenceStatus,
      source: String(row.source) as WorkEvidenceSource,
      summary: row.summary == null ? null : String(row.summary),
      artifactRef: row.artifact_ref == null ? null : String(row.artifact_ref),
      subjectRevision: String(row.subject_revision),
      environmentIdentity: row.environment_identity == null ? null : String(row.environment_identity),
      verifierIdentity: row.verifier_identity == null ? null : String(row.verifier_identity),
      stale: Number(row.stale) === 1,
      createdAt: Number(row.created_at),
    };
  }

  private fromReviewRow(row: Row): ReviewDecisionRecord {
    return {
      reviewDecisionId: String(row.review_decision_id),
      workItemId: String(row.work_item_id),
      subjectRevision: String(row.subject_revision),
      decision: String(row.decision) as ReviewDecision,
      reason: row.reason == null ? null : String(row.reason),
      actorPrincipalId: String(row.actor_principal_id),
      nodeExecutionId: row.node_execution_id == null ? null : String(row.node_execution_id),
      createdAt: Number(row.created_at),
    };
  }

  private fromSourceObservationRow(row: Row): WorkSourceObservationRecord {
    return {
      observationId: String(row.observation_id),
      workItemId: String(row.work_item_id),
      sourceType: String(row.source_type),
      sourceScope: String(row.source_scope),
      sourceRef: String(row.source_ref),
      state: String(row.state) as WorkSourceObservationRecord["state"],
      detail: row.detail == null ? null : String(row.detail),
      fingerprint: String(row.fingerprint),
      reconciliationAction:
        row.reconciliation_action == null
          ? null
          : (String(row.reconciliation_action) as WorkSourceObservationRecord["reconciliationAction"]),
      reconciledAt: row.reconciled_at == null ? null : Number(row.reconciled_at),
      observedAt: Number(row.observed_at),
      createdAt: Number(row.created_at),
    };
  }

  private fromApprovalRow(row: Row): WorkApprovalRecord {
    return {
      approvalId: String(row.approval_id),
      workItemId: String(row.work_item_id),
      workAttemptId: row.work_attempt_id == null ? null : String(row.work_attempt_id),
      actor: String(row.actor),
      role: String(row.role),
      approvalScope: String(row.approval_scope),
      subjectType: String(row.subject_type),
      subjectRevision: String(row.subject_revision),
      decision: String(row.decision) as ApprovalDecision,
      stale: Number(row.stale) === 1,
      createdAt: Number(row.created_at),
    };
  }
  private fromWorkDesignDraftRow(row: Row): WorkDesignDraftRecord {
    return {
      draftId: String(row.draft_id),
      workItemId: String(row.work_item_id),
      principalId: String(row.principal_id),
      scope: String(row.scope),
      title: String(row.title),
      currentVersion: Number(row.current_version),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      content: String(row.content),
      contentDigest: String(row.content_digest),
    };
  }
  private fromRequirementSnapshotRow(row: Row): RequirementSnapshot {
    let policyContext: WorkDagPolicyContext | null = null;
    const rawPolicyContext = String(row.policy_context_json ?? "");
    if (rawPolicyContext) {
      try {
        const candidate = JSON.parse(rawPolicyContext) as WorkDagPolicyContext;
        if (
          verifyWorkDagPolicyContextSnapshot(candidate) &&
          candidate.digest === String(row.policy_context_digest ?? "") &&
          workDagPolicyContextRef(candidate) === String(row.policy_context_ref ?? "")
        ) {
          policyContext = candidate;
        }
      } catch {
        policyContext = null;
      }
    }
    return {
      workItemId: String(row.work_item_id),
      revision: Number(row.revision),
      resolverIdentity: String(row.resolver_identity ?? "legacy-snapshot"),
      resolverVersion: String(row.resolver_version),
      originalRequest: String(row.original_request ?? ""),
      originalRequestDigest: String(row.original_request_digest ?? ""),
      requirements: normalizeWorkRequirements(JSON.parse(String(row.requirements_json)) as WorkRequirement[]),
      unresolved: normalizeUnresolvedWorkRequirements(
        JSON.parse(String(row.unresolved_json ?? "[]")) as ReturnType<typeof normalizeUnresolvedWorkRequirements>,
      ),
      policyObligations: normalizePinnedPolicyObligations(
        JSON.parse(String(row.policy_obligations_json ?? "[]")) as DagObligation[],
      ),
      policyContextRef: String(row.policy_context_ref ?? ""),
      policyContextDigest: String(row.policy_context_digest ?? ""),
      policyContext,
      policyRef: String(row.policy_ref),
      policyDigest: String(row.policy_digest),
      effectiveDigest: String(row.effective_digest),
      createdAt: Number(row.created_at),
    };
  }
  private fromWorkRow(row: Row): WorkItemRecord {
    return {
      workItemId: String(row.work_item_id),
      principalId: String(row.principal_id),
      scope: String(row.scope),
      idempotencyKey: String(row.idempotency_key),
      sourceType: String(row.source_type),
      sourceScope: row.source_scope == null ? null : String(row.source_scope),
      sourceRef: row.source_ref == null ? null : String(row.source_ref),
      sourceUrl: row.source_url == null ? null : String(row.source_url),
      sourceRequestId: row.source_request_id == null ? null : String(row.source_request_id),
      sourceRequestSlot: row.source_request_slot == null ? null : String(row.source_request_slot),
      title: String(row.title),
      description: String(row.description),
      status: String(row.status) as WorkStatus,
      stateRevision: Number(row.state_revision),
      orchestrationEngine: String(row.orchestration_engine) as WorkOrchestrationEngine,
      currentRequirementRevision: Number(row.current_requirement_revision ?? 0),
      currentDagRevision: Number(row.current_dag_revision ?? 0),
      activeWorkAttemptId: row.active_work_attempt_id == null ? null : String(row.active_work_attempt_id),
      orchestrationEpoch: Number(row.orchestration_epoch),
      orchestrationOwnerId: row.orchestration_owner_id == null ? null : String(row.orchestration_owner_id),
      orchestrationLeaseUntil: row.orchestration_lease_until == null ? null : Number(row.orchestration_lease_until),
      orchestrationClaimedAt: row.orchestration_claimed_at == null ? null : Number(row.orchestration_claimed_at),
      priority: row.priority == null ? null : Number(row.priority),
      nextActionType: row.next_action_type == null ? null : String(row.next_action_type),
      nextActionAt: row.next_action_at == null ? null : Number(row.next_action_at),
      nextActionContext: row.next_action_context == null ? null : String(row.next_action_context),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      completedAt: row.completed_at == null ? null : Number(row.completed_at),
      currentSubjectRevision: row.current_subject_revision == null ? null : String(row.current_subject_revision),
      requestedExpertId: row.requested_expert_id == null ? null : String(row.requested_expert_id),
      requestedDeploymentId: row.requested_deployment_id == null ? null : String(row.requested_deployment_id),
      repositoryId: row.repository_id == null ? null : String(row.repository_id),
      workspaceMutationAuthorization: row.workspace_mutation_authorization === "allowed" ? "allowed" : "forbidden",
      workspaceMutationAuthorizationSnapshot: (() => {
        try {
          const snapshot = JSON.parse(
            String(row.workspace_mutation_authorization_snapshot_json ?? "{}"),
          ) as WorkItemRecord["workspaceMutationAuthorizationSnapshot"];
          if (
            (snapshot.effective === "allowed" || snapshot.effective === "forbidden") &&
            (snapshot.requested === null || snapshot.requested === "allowed" || snapshot.requested === "forbidden")
          )
            return snapshot;
        } catch {}
        return {
          explicit: true,
          requested: row.workspace_mutation_authorization === "allowed" ? "allowed" : "forbidden",
          effective: row.workspace_mutation_authorization === "allowed" ? "allowed" : "forbidden",
          deploymentId: null,
          deploymentConfigVersion: null,
        };
      })(),
      dagRuntimePolicy: parsePersistedWorkDagRuntimePolicy(row.dag_runtime_policy_json),
      lifecyclePolicy: parsePersistedWorkLifecyclePolicy(row.lifecycle_policy_json),
      userRequirements: normalizeWorkRequirements(
        JSON.parse(String(row.user_requirements_json ?? "[]")) as WorkRequirement[],
      ),
      pinnedPolicyObligations: parsePersistedWorkPolicyObligations(row.pinned_policy_obligations_json),
      policyContextSeed: parsePersistedWorkPolicyContextSeed(row.policy_context_seed_json),
      blockedReason: row.blocked_reason == null ? null : String(row.blocked_reason),
      blockedContext: row.blocked_context == null ? null : String(row.blocked_context),
      blockedAt: row.blocked_at == null ? null : Number(row.blocked_at),
      resumeCondition: row.resume_condition == null ? null : String(row.resume_condition),
      blockedByType: row.blocked_by_type == null ? null : String(row.blocked_by_type),
      blockedByRef: row.blocked_by_ref == null ? null : String(row.blocked_by_ref),
    };
  }

  private fromAttemptRow(row: Row): WorkAttemptRecord {
    return {
      workAttemptId: String(row.work_attempt_id),
      workItemId: String(row.work_item_id),
      sequence: Number(row.sequence),
      reason: String(row.reason) as WorkAttemptReason,
      status: String(row.status) as WorkAttemptStatus,
      expertId: String(row.expert_id),
      deploymentId: String(row.deployment_id),
      deploymentConfigVersion: Number(row.deployment_config_version),
      workspaceId: row.workspace_id == null ? null : String(row.workspace_id),
      taskId: row.task_id == null ? null : String(row.task_id),
      reviewTaskId: row.review_task_id == null ? null : String(row.review_task_id),
      runCount: Number(row.run_count),
      parentWorkAttemptId: row.parent_work_attempt_id == null ? null : String(row.parent_work_attempt_id),
      originWorkAttemptId: row.parent_work_attempt_id == null ? null : String(row.parent_work_attempt_id),
      reviewContext: row.review_context == null ? null : String(row.review_context),
      whatShouldChange: row.what_should_change == null ? null : String(row.what_should_change),
      createdBy: row.created_by == null ? null : String(row.created_by),
      startedAt: Number(row.started_at),
      finishedAt: row.finished_at == null ? null : Number(row.finished_at),
      dispatchBinding: row.dispatch_binding_json
        ? (JSON.parse(String(row.dispatch_binding_json)) as Record<string, unknown>)
        : null,
    };
  }
}
