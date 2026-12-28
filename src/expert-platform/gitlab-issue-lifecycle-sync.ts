import type { GitLabIssuePublisher } from "./gitlab-issue-publisher.js";
import type { WorkChangeRequestStore } from "./work-change-request-store.js";
import type { WorkItemRecord, WorkOrchestrationStore } from "./work-orchestration-store.js";
import type { WorkOrchestrator } from "./work-orchestrator.js";
import type { GitLabIssueIntegrationConfig } from "./gitlab-issue-config.js";
import type { FrozenDeliveryBatch, WorkspaceDeliveryBatchStore } from "./workspace-delivery-batch-store.js";
import { syncBatchIssueComment, type DeliveryIssueAdapter } from "./workspace-delivery-coordinator.js";

export class GitLabIssueLifecycleSync {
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
  ) {}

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
      try {
        await publisher.publishStatus(work, work.status);
        const detail = this.orchestrator.getWork(work.workItemId, work.principalId, work.scope);
        const activeAttempt = detail.attempts.find((attempt) => attempt.status === "active");
        if (activeAttempt) await publisher.publishStarted(work, activeAttempt);

        // Spec §4.2.3: Non-terminal multi-repo delivery comment sync & readback before completion.
        const latestAttempt = detail.attempts.at(-1);
        const frozenBatch =
          latestAttempt && this.deliveryBatches
            ? this.deliveryBatches.get(latestAttempt.workAttemptId)
            : null;
        if (
          frozenBatch &&
          this.deliveryBatches &&
          this.resolveBatchIssueAdapter &&
          !["completed", "failed", "cancelled"].includes(work.status)
        ) {
          const descSyncs = this.deliveryBatches.listDescriptionSyncs(frozenBatch.batchId);
          const allDescsSynced = frozenBatch.members.every(
            (member) => descSyncs.find((s) => s.repositoryId === member.repositoryId)?.status === "synced",
          );
          const existingIssueSync = this.deliveryBatches.getIssueSync(frozenBatch.batchId);
          if (allDescsSynced && existingIssueSync?.status !== "synced") {
            const adapter = this.resolveBatchIssueAdapter(project.mapping.projectId, work, frozenBatch);
            if (adapter) {
              const expectedMrUrls = frozenBatch.members
                .map((member) => descSyncs.find((s) => s.repositoryId === member.repositoryId)?.changeRequestUrl ?? "")
                .filter(Boolean);
              await syncBatchIssueComment({
                store: this.deliveryBatches,
                batch: frozenBatch,
                source: {
                  kind: "gitlab-issue",
                  gitlabInstance: project.instanceUrl,
                  projectId: project.mapping.projectId,
                  issueIid: work.sourceRef ?? work.workItemId,
                },
                expectedMrUrls,
                adapter,
              });
            }
          }
        }

        if (["completed", "failed", "cancelled"].includes(work.status)) {
          const alreadySyncedBatchIssue =
            work.status === "completed" &&
            frozenBatch &&
            this.deliveryBatches?.getIssueSync(frozenBatch.batchId)?.status === "synced";
          if (!alreadySyncedBatchIssue) {
            const mergeRequests = this.changeRequests
              .listForWork(work.workItemId)
              .flatMap((changeRequest) => (changeRequest.url ? [changeRequest.url] : []))
              .filter((url, index, all) => all.indexOf(url) === index);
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
        processed += 1;
      } catch {
        // Publisher outbox owns retry state and error details; one Issue must not block others.
      }
    }
    return processed;
  }
}
