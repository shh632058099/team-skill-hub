import type { GitLabIssuePublisher } from "./gitlab-issue-publisher.js";
import type { WorkChangeRequestStore } from "./work-change-request-store.js";
import type { WorkItemRecord, WorkOrchestrationStore } from "./work-orchestration-store.js";
import type { WorkOrchestrator } from "./work-orchestrator.js";
import type { GitLabIssueIntegrationConfig } from "./gitlab-issue-config.js";
import type { FrozenDeliveryBatch, WorkspaceDeliveryBatchStore } from "./workspace-delivery-batch-store.js";
import { syncBatchIssueComment, type DeliveryIssueAdapter } from "./workspace-delivery-coordinator.js";

export class GitLabIssueLifecycleSync {
  private readonly syncedFingerprints = new Map<string, string>();

  constructor(
    private readonly workStore: WorkOrchestrationStore,
    private readonly changeRequests: WorkChangeRequestStore,
    private readonly orchestrator: WorkOrchestrator,
    private readonly config: GitLabIssueIntegrationConfig,
    private readonly publishers: ReadonlyMap<number, GitLabIssuePublisher>,
    private readonly deliveryBatches?: WorkspaceDeliveryBatchStore,
    private readonly resolveBatchIssueAdapter?: (
      projectId: number,
      work: WorkItemRecord,
      batch: FrozenDeliveryBatch,
    ) => DeliveryIssueAdapter | null,
    private readonly onBatchIssueSynced?: (workItemId: string, batchId: string) => void,
  ) {}

  private buildWorkFingerprint(work: WorkItemRecord): { fingerprint: string; canSkipIfMatched: boolean } {
    const isTerminal = ["completed", "failed", "cancelled"].includes(work.status);
    const latestBatch = this.deliveryBatches?.getLatestForWork(work.workItemId) ?? null;
    const issueSync = latestBatch ? this.deliveryBatches?.getIssueSync(latestBatch.batchId) : null;
    const descSyncSummary = latestBatch
      ? this.deliveryBatches!
          .listDescriptionSyncs(latestBatch.batchId)
          .map((entry) => `${entry.repositoryId}:${entry.status}:${entry.appliedDigest ?? ""}`)
          .sort()
          .join(",")
      : "";
    const fingerprint = JSON.stringify([
      work.status,
      work.stateRevision,
      work.activeWorkAttemptId ?? null,
      work.updatedAt,
      latestBatch?.batchId ?? null,
      issueSync?.status ?? null,
      descSyncSummary,
    ]);
    const hasPendingBatchComment = !isTerminal && Boolean(latestBatch) && issueSync?.status !== "synced";
    const canSkipIfMatched = isTerminal || (!work.activeWorkAttemptId && !hasPendingBatchComment);
    return { fingerprint, canSkipIfMatched };
  }

  async syncRecent(limit = 500): Promise<number> {
    if (!this.config.enabled) return 0;
    let processed = 0;
    for (const work of this.workStore.listWorkBySourceType("gitlab_issue", limit)) {
      const sourceProjectId = work.sourceScope?.match(/\/(\d+)$/)?.[1];
      const project = this.config.projects.find(
        (candidate) =>
          candidate.mapping.projectId === Number(sourceProjectId) &&
          work.sourceScope === `${candidate.instanceUrl}/${candidate.mapping.projectId}`,
      );
      if (!project) continue;
      const publisher = this.publishers.get(project.mapping.projectId);
      if (!publisher) continue;
      const { fingerprint, canSkipIfMatched } = this.buildWorkFingerprint(work);
      if (canSkipIfMatched && this.syncedFingerprints.get(work.workItemId) === fingerprint) {
        continue;
      }
      try {
        await publisher.publishStatus(work, work.status);
        const detail = this.orchestrator.getWork(work.workItemId, work.principalId, work.scope);
        const activeAttempt = detail.attempts.find((attempt) => attempt.status === "active");
        if (activeAttempt) await publisher.publishStarted(work, activeAttempt);

        // Spec §4.2.3: Non-terminal multi-repo delivery comment sync & readback before completion.
        let pendingBatchCommentFailed = false;
        const delivery = detail.deliveryBatch;
        if (
          delivery?.issueReadyUrls &&
          delivery.issueStatus !== "synced" &&
          this.deliveryBatches &&
          this.resolveBatchIssueAdapter &&
          !["completed", "failed", "cancelled"].includes(detail.work.status)
        ) {
          const frozenBatch = this.deliveryBatches.get(delivery.workAttemptId);
          const adapter =
            frozenBatch?.batchId === delivery.batchId
              ? this.resolveBatchIssueAdapter(project.mapping.projectId, detail.work, frozenBatch)
              : null;
          if (adapter && frozenBatch) {
            const expectedMrUrls = delivery.issueReadyUrls;
            const isCurrent = () => {
              const latest = this.orchestrator.getWork(work.workItemId, work.principalId, work.scope);
              return (
                !["completed", "failed", "cancelled"].includes(latest.work.status) &&
                latest.deliveryBatch?.batchId === delivery.batchId &&
                JSON.stringify(latest.deliveryBatch.issueReadyUrls) === JSON.stringify(expectedMrUrls)
              );
            };
            const issueSyncResult = await syncBatchIssueComment({
              store: this.deliveryBatches,
              batch: frozenBatch,
              source: {
                kind: "gitlab-issue",
                gitlabInstance: project.instanceUrl,
                projectId: project.mapping.projectId,
                issueIid: work.sourceUrl?.match(/\/issues\/(\d+)\/?$/)?.[1] ?? work.sourceRef ?? work.workItemId,
              },
              expectedMrUrls,
              adapter,
              isCurrent,
            });
            if (issueSyncResult.synced && isCurrent()) this.onBatchIssueSynced?.(work.workItemId, frozenBatch.batchId);
            else if (!issueSyncResult.synced) pendingBatchCommentFailed = true;
          }
        }

        if (["completed", "failed", "cancelled"].includes(work.status)) {
          const alreadySyncedBatchIssue = work.status === "completed" && delivery?.issueStatus === "synced";
          if (!alreadySyncedBatchIssue) {
            const mergeRequests =
              delivery === undefined && !this.deliveryBatches?.getLatestForWork(work.workItemId)
                ? [
                    ...new Set(
                      this.changeRequests
                        .listForWork(work.workItemId)
                        .flatMap((request) => (request.url ? [request.url] : [])),
                    ),
                  ]
                : (delivery?.members.flatMap((member) => (member.changeRequestUrl ? [member.changeRequestUrl] : [])) ??
                  []);
            const latestReview = detail.reviews.at(-1);
            const currentReview =
              latestReview && latestReview.subjectRevision === work.currentSubjectRevision ? latestReview : null;
            await publisher.publishResult(work, {
              summary: `SkillHub ${work.status}: ${work.title}`,
              verification: detail.evidence
                .filter((evidence) => !evidence.stale)
                .map((evidence) => ({
                  name: evidence.type,
                  status: evidence.status,
                  ...(evidence.summary ? { summary: evidence.summary } : {}),
                })),
              ...(currentReview ? { reviewOutcome: currentReview.decision } : {}),
              mergeRequests,
            });
          }
        }
        if (canSkipIfMatched && !pendingBatchCommentFailed) {
          if (this.syncedFingerprints.size >= 2000 && !this.syncedFingerprints.has(work.workItemId)) {
            this.syncedFingerprints.clear();
          }
          this.syncedFingerprints.set(work.workItemId, fingerprint);
        }
        processed += 1;
      } catch {
        this.syncedFingerprints.delete(work.workItemId);
        // Publisher outbox owns retry state and error details; one Issue must not block others.
      }
    }
    return processed;
  }
}
