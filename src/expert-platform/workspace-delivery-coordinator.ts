import { randomUUID } from "node:crypto";
import type { FrozenDeliveryBatch, WorkspaceDeliveryBatchStore } from "./workspace-delivery-batch-store.js";
import {
  buildDeliveryIssueCommentKey,
  buildDeliveryIssueCommentMarker,
  mergeManagedDeliveryDescription,
  managedRegionMarkers,
  digestManagedRegion,
  verifyDeliveryIssueComment,
} from "./workspace-delivery-description.js";

/**
 * Unified eligibility rule for whether a read-only continuation attempt may inherit
 * its parent attempt's frozen delivery batch (used by completion gate, Admin view,
 * and Issue comment sync). Never allows rework attempts to borrow a prior batch.
 */
export function isEligibleParentDeliveryContinuation(input: {
  workStatus: string;
  attemptReason: string;
  parentWorkAttemptId: string | null | undefined;
}): boolean {
  if (input.workStatus === "rework") return false;
  if (!input.parentWorkAttemptId) return false;
  return input.attemptReason === "initial" || input.attemptReason === "policy_replan";
}

export interface DeliveryBatchEvidenceWorkStore {
  listDagEvidence?: (workItemId: string) => Array<{
    evidenceId?: string;
    type: string;
    passed: boolean;
    summary?: string | null;
    resourceIdentity?: string | null;
    subjectRevision?: string | null;
    sourceExecutionId?: string;
  }>;
  getDagContext?: (workItemId: string) => {
    evidence: ReadonlyArray<{
      evidenceId?: string;
      stale: boolean;
      sourceExecutionId?: string;
      type: string;
      subject: string | null;
      resource?: string | null;
      passed: boolean;
    }>;
  };
  listDagExecutions?: (workItemId: string) => Array<{ nodeExecutionId: string; createdDagRevision: number }>;
  getDagRevision?: (workItemId: string, revision?: number) => { attemptId: string | null };
  getDeliveryExecutionAttempt?: (workItemId: string, executionId: string) => string | null;
  listEvidence?: (workItemId: string) => Array<{
    type: string;
    status: string;
    source?: string;
    summary?: string | null;
    workAttemptId?: string;
    subjectRevision?: string;
    stale?: boolean;
  }>;
  listReviewDecisions?: (workItemId: string) => Array<{
    decision: string;
    reason?: string | null;
    subjectRevision?: string | null;
    nodeExecutionId?: string | null;
  }>;
  listWorkspaces?: (workItemId: string) => Array<{ workAttemptId: string; workspaceKey: string }>;
  getWorkspaceBaseFreeze?: (workspaceKey: string) => {
    repositories?: Array<{
      repositoryId?: string;
      baseline?: {
        initialSummary?: { diffStat?: { filesChanged?: number } };
        initialDirtyDigests?: Record<string, string>;
      };
    }>;
  } | null;
}

export interface DeliveryBatchEvidenceSummary {
  jointBuildSummary: string;
  jointTestSummary: string;
  reviewSummary: string;
  preexistingImpactSummary: string;
}

export function buildDeliveryBatchEvidenceSummary(
  workStore: DeliveryBatchEvidenceWorkStore | undefined,
  workItemId: string,
  batch: Pick<FrozenDeliveryBatch, "workAttemptId" | "subjectRevision">,
): DeliveryBatchEvidenceSummary {
  const executionAttempts = new Map<string, string | null>();
  if (workStore?.listDagExecutions) {
    const revisionAttempts = new Map<number, string | null>();
    for (const execution of workStore.listDagExecutions(workItemId)) {
      if (workStore.getDeliveryExecutionAttempt) {
        executionAttempts.set(
          execution.nodeExecutionId,
          workStore.getDeliveryExecutionAttempt(workItemId, execution.nodeExecutionId),
        );
      } else if (workStore.getDagRevision) {
        let attemptId = revisionAttempts.get(execution.createdDagRevision);
        if (attemptId === undefined) {
          try {
            attemptId = workStore.getDagRevision(workItemId, execution.createdDagRevision).attemptId ?? null;
          } catch {
            attemptId = null;
          }
          revisionAttempts.set(execution.createdDagRevision, attemptId);
        }
        executionAttempts.set(execution.nodeExecutionId, attemptId);
      }
    }
  }
  const currentDagEvidence = workStore?.getDagContext?.(workItemId).evidence ?? [];
  const evidenceKey = (
    execution: string | undefined,
    type: string,
    subject: string | null | undefined,
    resource: string | null | undefined,
    passed: boolean,
  ) => JSON.stringify([execution, type, subject, resource ?? null, passed]);
  const currentEvidenceKeys = new Set(
    currentDagEvidence
      .filter((e) => !e.stale && e.sourceExecutionId)
      .map((e) => e.evidenceId ?? evidenceKey(e.sourceExecutionId, e.type, e.subject, e.resource, e.passed)),
  );
  const evidenceFromDag = (workStore?.listDagEvidence?.(workItemId) ?? []).filter(
    (e) =>
      e.subjectRevision === batch.subjectRevision &&
      e.sourceExecutionId &&
      executionAttempts.get(e.sourceExecutionId) === batch.workAttemptId &&
      currentEvidenceKeys.has(
        e.evidenceId ?? evidenceKey(e.sourceExecutionId, e.type, e.subjectRevision, e.resourceIdentity, e.passed),
      ),
  );
  const evidenceFromWork = (workStore?.listEvidence?.(workItemId) ?? []).filter(
    (e) =>
      e.workAttemptId === batch.workAttemptId &&
      e.subjectRevision === batch.subjectRevision &&
      e.stale === false &&
      e.source !== "agent_reported" &&
      Boolean(e.source),
  );
  const buildItems = [
    ...evidenceFromDag
      .filter((e) => e.type === "build")
      .map((e) => `${e.resourceIdentity ?? "workspace"}:${e.passed ? "passed" : "failed"}`),
    ...evidenceFromWork
      .filter((e) => e.type === "build")
      .map((e) => `${e.status}${e.summary ? ` (${e.summary.slice(0, 80)})` : ""}`),
  ];
  const testItems = [
    ...evidenceFromDag
      .filter((e) => e.type === "unit_test" || e.type === "integration_test")
      .map((e) => `${e.type}@${e.resourceIdentity ?? "workspace"}:${e.passed ? "passed" : "failed"}`),
    ...evidenceFromWork
      .filter((e) => e.type === "unit_test" || e.type === "integration_test")
      .map((e) => `${e.type}:${e.status}${e.summary ? ` (${e.summary.slice(0, 80)})` : ""}`),
  ];
  const reviews = (workStore?.listReviewDecisions?.(workItemId) ?? []).filter((review) => {
    if (review.subjectRevision !== batch.subjectRevision) return false;
    if (!review.nodeExecutionId) return true;
    return executionAttempts.get(review.nodeExecutionId) === batch.workAttemptId;
  });
  const acceptedReview = reviews.filter((r) => r.decision === "accepted").at(-1);
  const workspaces = (workStore?.listWorkspaces?.(workItemId) ?? []).filter(
    (workspace) => workspace.workAttemptId === batch.workAttemptId,
  );
  const freeze = workspaces[0] ? workStore?.getWorkspaceBaseFreeze?.(workspaces[0].workspaceKey) : null;
  const dirtyBaselineRepos = (freeze?.repositories ?? [])
    .filter((r) => Number(r.baseline?.initialSummary?.diffStat?.filesChanged ?? 0) > 0)
    .map((r) => `${r.repositoryId ?? "repo"}(${r.baseline?.initialSummary?.diffStat?.filesChanged} dirty)`);

  return {
    jointBuildSummary:
      buildItems.length > 0
        ? `Joint workspace build evidence: ${[...new Set(buildItems)].join(", ")}`
        : "Build evidence not provided for this attempt and joint version",
    jointTestSummary:
      testItems.length > 0
        ? `Joint workspace test evidence: ${[...new Set(testItems)].join(", ")}`
        : "Test evidence not provided for this attempt and joint version",
    reviewSummary: acceptedReview
      ? `Shared cross-repository review accepted (${acceptedReview.subjectRevision})${acceptedReview.reason ? `: ${acceptedReview.reason.slice(0, 120)}` : ""}`
      : "Review evidence not provided for this attempt and joint version",
    preexistingImpactSummary:
      dirtyBaselineRepos.length > 0
        ? `Pre-existing dirty baseline preserved and excluded from MR commits: ${dirtyBaselineRepos.join(", ")}`
        : "Baseline evidence not provided for this attempt (not isolated per-MR build)",
  };
}

export interface DeliveryDescriptionTarget {
  repositoryId: string;
  changeRequestId: string;
  changeRequestUrl: string;
  managedBlock: string;
  desiredDigest: string;
  /** Exact managed block persisted in the initial change-request body; absent only for legacy rows. */
  frozenManagedBlock?: string;
}

export interface DeliveryDescriptionAdapter {
  readDescription(target: DeliveryDescriptionTarget): Promise<string>;
  updateDescription(target: DeliveryDescriptionTarget, description: string): Promise<void>;
}

/**
 * Sync batch-managed MR description regions for every repository in the batch (spec §4.2.2).
 * Preserves user remarks, skips already-applied digests, records conflicts/failures per repo
 * without aborting sibling repos, and reads back to confirm applied digest.
 */
export async function syncBatchDescriptions(input: {
  store: WorkspaceDeliveryBatchStore;
  batch: FrozenDeliveryBatch;
  targets: readonly DeliveryDescriptionTarget[];
  adapter: DeliveryDescriptionAdapter;
  now?: number;
}): Promise<{ allSynced: boolean; failedRepositoryIds: string[] }> {
  const now = input.now ?? Date.now();
  const memberIds = input.batch.members.map((member) => member.repositoryId);
  const targetIds = input.targets.map((target) => target.repositoryId);
  const members = new Set(memberIds);
  const targets = new Set(targetIds);
  if (
    !memberIds.length ||
    members.size !== memberIds.length ||
    targets.size !== targetIds.length ||
    targets.size !== members.size ||
    targetIds.some((id) => !members.has(id))
  ) {
    return { allSynced: false, failedRepositoryIds: [...new Set([...memberIds, ...targetIds])] };
  }
  const previous = new Map(input.store.listDescriptionSyncs(input.batch.batchId).map((row) => [row.repositoryId, row]));
  const failedRepositoryIds: string[] = [];

  for (const target of input.targets) {
    const prev = previous.get(target.repositoryId);
    try {
      const { start, end } = managedRegionMarkers(input.batch.batchId);
      if (
        !target.managedBlock.startsWith(start) ||
        !target.managedBlock.endsWith(end) ||
        target.managedBlock.split(start).length !== 2 ||
        target.managedBlock.split(end).length !== 2 ||
        digestManagedRegion(target.managedBlock) !== target.desiredDigest
      ) {
        throw new Error("MR_DESCRIPTION_INVALID_MANAGED_BLOCK");
      }
      const current = await input.adapter.readDescription(target);
      const frozenManagedBlock = target.frozenManagedBlock;
      const frozenDigest = frozenManagedBlock ? digestManagedRegion(frozenManagedBlock) : undefined;
      if (frozenManagedBlock && (!frozenManagedBlock.startsWith(start) || !frozenManagedBlock.endsWith(end))) {
        throw new Error("MR_DESCRIPTION_INVALID_FROZEN_MANAGED_BLOCK");
      }
      if (frozenDigest && (!current.includes(start) || !current.includes(end))) {
        throw new Error("MR_DESCRIPTION_MANUAL_EDIT_CONFLICT");
      }
      const merged = mergeManagedDeliveryDescription({
        currentDescription: current,
        batchId: input.batch.batchId,
        managedBlock: target.managedBlock,
        ...(prev?.appliedDigest ? { expectedAppliedDigest: prev.appliedDigest } : {}),
        ...(!prev && frozenDigest ? { expectedAppliedDigest: frozenDigest } : {}),
      });
      if (merged.changed) {
        await input.adapter.updateDescription(target, merged.description);
      }
      const readback = await input.adapter.readDescription(target);
      const begin = readback.indexOf(start);
      const finish = readback.indexOf(end);
      if (
        begin < 0 ||
        finish < begin ||
        readback.split(start).length !== 2 ||
        readback.split(end).length !== 2 ||
        readback.slice(begin, finish + end.length) !== target.managedBlock
      ) {
        throw new Error("MR_DESCRIPTION_READBACK_MISMATCH");
      }
      input.store.upsertDescriptionSync({
        batchId: input.batch.batchId,
        repositoryId: target.repositoryId,
        changeRequestId: target.changeRequestId,
        changeRequestUrl: target.changeRequestUrl,
        desiredDigest: target.desiredDigest,
        appliedDigest: merged.digest,
        status: "synced",
        lastError: null,
        updatedAt: now,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "MR_DESCRIPTION_SYNC_FAILED";
      const status = message === "MR_DESCRIPTION_MANUAL_EDIT_CONFLICT" ? "conflict" : "failed";
      input.store.upsertDescriptionSync({
        batchId: input.batch.batchId,
        repositoryId: target.repositoryId,
        changeRequestId: target.changeRequestId,
        changeRequestUrl: target.changeRequestUrl,
        desiredDigest: target.desiredDigest,
        appliedDigest: prev?.appliedDigest ?? null,
        status,
        lastError: message,
        updatedAt: now,
      });
      failedRepositoryIds.push(target.repositoryId);
    }
  }

  const allExpected = input.batch.members.every((member) => {
    const record = input.store
      .listDescriptionSyncs(input.batch.batchId)
      .find((r) => r.repositoryId === member.repositoryId);
    return record?.status === "synced";
  });
  return { allSynced: allExpected && failedRepositoryIds.length === 0, failedRepositoryIds };
}

export interface DeliveryIssueAdapter {
  findCommentByMarker(marker: string): Promise<Array<{ id: string; body: string }>>;
  createComment(body: string, commentKey: string): Promise<{ id: string }>;
  readComment(id: string): Promise<{ id: string; body: string }>;
}

/**
 * Reconcile and verify the single delivery comment on the source GitLab Issue (spec §4.2.3 & P0-1).
 * Queries by batch marker before creating so a lost create response never produces duplicate comments.
 * Marks non-Issue sources as `exempt`.
 */
export async function syncBatchIssueComment(input: {
  store: WorkspaceDeliveryBatchStore;
  batch: FrozenDeliveryBatch;
  source:
    | { kind: "non-issue" }
    | { kind: "gitlab-issue"; gitlabInstance: string; projectId: string | number; issueIid: string | number };
  expectedMrUrls: readonly string[];
  adapter?: DeliveryIssueAdapter;
  now?: number;
  isCurrent?: () => boolean;
}): Promise<{ synced: boolean; status: "synced" | "exempt" | "blocked" | "failed"; commentId: string | null }> {
  const now = input.now ?? Date.now();
  const superseded = () => input.isCurrent?.() === false;
  if (superseded()) return { synced: false, status: "failed", commentId: null };
  if (input.source.kind === "non-issue") {
    input.store.upsertIssueSync({
      batchId: input.batch.batchId,
      commentKey: `exempt:${input.batch.batchId}`,
      commentId: null,
      expectedUrls: [...input.expectedMrUrls],
      status: "exempt",
      lastError: null,
      updatedAt: now,
    });
    return { synced: true, status: "exempt", commentId: null };
  }
  if (!input.adapter || !input.expectedMrUrls.length) {
    throw new Error("DELIVERY_ISSUE_ADAPTER_REQUIRED");
  }
  const commentKey = buildDeliveryIssueCommentKey({
    gitlabInstance: input.source.gitlabInstance,
    projectId: input.source.projectId,
    issueIid: input.source.issueIid,
    deliveryBatchId: input.batch.batchId,
  });
  const marker = buildDeliveryIssueCommentMarker(input.batch.batchId);
  const ownerId = randomUUID();
  const claimed = input.store.claimIssueSync({
    batchId: input.batch.batchId,
    ownerId,
    now,
    leaseMs: 30_000,
  });
  if (!claimed) {
    const existingRecord = input.store.getIssueSync(input.batch.batchId);
    if (existingRecord && (existingRecord.status === "synced" || existingRecord.status === "exempt")) {
      return { synced: true, status: existingRecord.status, commentId: existingRecord.commentId };
    }
    return {
      synced: false,
      status: existingRecord?.status === "blocked" ? "blocked" : "failed",
      commentId: existingRecord?.commentId ?? null,
    };
  }
  const persist = (record: Parameters<WorkspaceDeliveryBatchStore["upsertIssueSyncIfClaimed"]>[0]) =>
    input.store.upsertIssueSyncIfClaimed(record, ownerId, Date.now());
  let createUnresolved = input.store.getIssueSync(input.batch.batchId)?.lastError === "DELIVERY_ISSUE_CREATE_IN_FLIGHT";
  try {
    const existing = await input.adapter.findCommentByMarker(marker);
    if (superseded() || !input.store.ownsIssueSyncClaim(input.batch.batchId, ownerId)) {
      return { synced: false, status: "failed", commentId: null };
    }
    if (existing.length > 1) {
      persist({
        batchId: input.batch.batchId,
        commentKey,
        commentId: null,
        expectedUrls: [...input.expectedMrUrls],
        status: "blocked",
        lastError: "DUPLICATE_DELIVERY_ISSUE_MARKER",
        updatedAt: now,
      });
      return { synced: false, status: "blocked", commentId: null };
    }
    let commentId: string;
    if (existing.length === 1) {
      commentId = existing[0]!.id;
    } else if (createUnresolved) {
      // Previous create outcome was ambiguous. Finding zero comments is not proof
      // that GitLab rejected it, so do not issue another POST automatically.
      persist({
        batchId: input.batch.batchId,
        commentKey,
        commentId: null,
        expectedUrls: [...input.expectedMrUrls],
        status: "failed",
        lastError: "DELIVERY_ISSUE_CREATE_IN_FLIGHT",
        updatedAt: Date.now(),
      });
      return { synced: false, status: "failed", commentId: null };
    } else {
      const body = [marker, "多仓库交付已完成，本次关联 MR：", ...input.expectedMrUrls.map((url) => `- ${url}`)].join(
        "\n",
      );
      if (
        !persist({
          batchId: input.batch.batchId,
          commentKey,
          commentId: null,
          expectedUrls: [...input.expectedMrUrls],
          status: "pending",
          lastError: "DELIVERY_ISSUE_CREATE_IN_FLIGHT",
          updatedAt: Date.now(),
        })
      ) {
        return { synced: false, status: "failed", commentId: null };
      }
      createUnresolved = true;
      const created = await input.adapter.createComment(body, commentKey);
      commentId = created.id;
    }
    const readback = await input.adapter.readComment(commentId);
    if (superseded()) return { synced: false, status: "failed", commentId };
    if (
      !verifyDeliveryIssueComment({
        body: readback.body,
        deliveryBatchId: input.batch.batchId,
        expectedMrUrls: input.expectedMrUrls,
      })
    ) {
      persist({
        batchId: input.batch.batchId,
        commentKey,
        commentId,
        expectedUrls: [...input.expectedMrUrls],
        status: "failed",
        lastError: createUnresolved ? "DELIVERY_ISSUE_CREATE_IN_FLIGHT" : "DELIVERY_ISSUE_READBACK_MISMATCH",
        updatedAt: Date.now(),
      });
      return { synced: false, status: "failed", commentId };
    }
    if (
      !persist({
        batchId: input.batch.batchId,
        commentKey,
        commentId,
        expectedUrls: [...input.expectedMrUrls],
        status: "synced",
        lastError: null,
        updatedAt: Date.now(),
      })
    ) {
      return { synced: false, status: "failed", commentId };
    }
    return { synced: true, status: "synced", commentId };
  } catch (error) {
    const message = error instanceof Error ? error.message : "DELIVERY_ISSUE_SYNC_FAILED";
    persist({
      batchId: input.batch.batchId,
      commentKey,
      commentId: null,
      expectedUrls: [...input.expectedMrUrls],
      status: "failed",
      lastError: createUnresolved ? "DELIVERY_ISSUE_CREATE_IN_FLIGHT" : message,
      updatedAt: Date.now(),
    });
    return { synced: false, status: "failed", commentId: null };
  } finally {
    input.store.releaseIssueSyncClaim(input.batch.batchId, ownerId);
  }
}
