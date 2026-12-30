import {
  assertChangeRequestResultMatchesRepository,
  createHubGitLabChangeRequestProvider,
  createHubGitLabPipelineStatusProvider,
  type GitLabPipelineStatus,
} from "./git-change-request-provider.js";
import type { ChangeRequestResult } from "./change-request-provider.js";
import type { WorkPublicationRecord, WorkPublicationStore } from "./work-publication-store.js";
import type { WorkChangeRequestRecord, WorkChangeRequestStore } from "./work-change-request-store.js";
import type { WorkspaceDeliveryBatchStore } from "./workspace-delivery-batch-store.js";
import {
  buildDeliveryBatchEvidenceSummary,
  syncBatchDescriptions,
  type DeliveryBatchEvidenceWorkStore,
} from "./workspace-delivery-coordinator.js";
import { managedRegionMarkers, renderManagedDeliveryDescription } from "./workspace-delivery-description.js";

function managedRegionFromBody(body: string, batchId: string): string | undefined {
  const { start, end } = managedRegionMarkers(batchId);
  const startIndex = body.indexOf(start);
  const endIndex = body.indexOf(end);
  if (startIndex < 0 && endIndex < 0) return undefined;
  if (startIndex < 0 || endIndex < startIndex || body.split(start).length !== 2 || body.split(end).length !== 2) {
    return undefined;
  }
  return body.slice(startIndex, endIndex + end.length);
}

type FetchLike = typeof fetch;
type ChangeRequestStore = Pick<WorkChangeRequestStore, "claimForHubGitLab" | "complete"> &
  Partial<Pick<WorkChangeRequestStore, "get" | "listReconcilableUnknown" | "reconcileUnknown">>;

export interface GitLabChangeRequestExecutorOptions {
  instanceOrigin: string;
  originOverride?: string;
  apiToken: string;
  explicitGitLabRepositoryUrls?: string[];
  claimantId?: string;
  fetchImpl?: FetchLike;
  requestTimeoutMs?: number;
  deliveryBatches?: WorkspaceDeliveryBatchStore;
  publications?: Pick<WorkPublicationStore, "listPublications">;
  changeRequests?: Pick<WorkChangeRequestStore, "listForWork">;
  workStore?: {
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
    listReviewDecisions?: (
      workItemId: string,
    ) => Array<{ decision: string; reason?: string | null; subjectRevision: string; nodeExecutionId?: string | null }>;
    listWorkspaces?: (workItemId: string) => Array<{ workspaceKey: string; workAttemptId?: string }>;
    getWorkspaceBaseFreeze?: (workspaceKey: string) => {
      initialSummaryJson?: string;
      repositories?: Array<{
        repositoryId?: string;
        baseline?: {
          repositoryPath?: string;
          baseCommit?: string;
          initialSummary?: { diffStat?: { filesChanged?: number } };
        };
      }>;
    } | null;
  };
  onDeliveryBatchDescriptionsSynced?: (workItemId: string, batchId: string) => void | Promise<void>;
}

function required(value: string, code: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(code);
  return normalized;
}

export class GitLabChangeRequestExecutor {
  private readonly instanceOrigin: string;
  private readonly originOverride?: string;
  private readonly apiToken: string;
  private readonly explicitGitLabRepositoryUrls: Set<string>;
  private readonly claimantId: string;
  private readonly fetchImpl: FetchLike;
  private readonly requestTimeoutMs: number;
  private readonly deliveryBatches?: WorkspaceDeliveryBatchStore;
  private readonly publications?: Pick<WorkPublicationStore, "listPublications">;
  private readonly changeRequests?: Pick<WorkChangeRequestStore, "listForWork">;
  private readonly workStore?: GitLabChangeRequestExecutorOptions["workStore"];
  private readonly onDeliveryBatchDescriptionsSynced?: (workItemId: string, batchId: string) => void | Promise<void>;
  private readonly descriptionRetryAfter = new Map<string, number>();
  private requestsSinceDescriptionRetry = 0;

  constructor(
    private readonly store: ChangeRequestStore,
    options: GitLabChangeRequestExecutorOptions,
  ) {
    this.instanceOrigin = new URL(required(options.instanceOrigin, "GITLAB_INSTANCE_ORIGIN_INVALID")).origin;
    this.originOverride = options.originOverride?.trim() ? new URL(options.originOverride.trim()).origin : undefined;
    this.apiToken = required(options.apiToken, "CHANGE_REQUEST_CREDENTIAL_UNAVAILABLE");
    this.explicitGitLabRepositoryUrls = new Set(
      (options.explicitGitLabRepositoryUrls ?? []).map((url) => url.trim()).filter(Boolean),
    );
    this.claimantId = required(options.claimantId ?? "hub:gitlab-change-request", "INVALID_CHANGE_REQUEST_CLAIMANT");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.deliveryBatches = options.deliveryBatches;
    this.publications = options.publications;
    this.changeRequests = options.changeRequests;
    this.workStore = options.workStore;
    this.onDeliveryBatchDescriptionsSynced = options.onDeliveryBatchDescriptionsSynced;
    if (!Number.isSafeInteger(this.requestTimeoutMs) || this.requestTimeoutMs < 1 || this.requestTimeoutMs > 60_000) {
      throw new Error("CHANGE_REQUEST_STATUS_TIMEOUT_INVALID");
    }
  }

  private explicitProviderFor(
    repositoryUrl: string,
    recordProvider?: "github" | "gitlab" | null,
  ): "github" | "gitlab" | undefined {
    if (recordProvider) return recordProvider;
    if (this.explicitGitLabRepositoryUrls.has(repositoryUrl.trim())) return "gitlab";
    return undefined;
  }

  private frozenBatchId(record: WorkChangeRequestRecord): string | undefined {
    const batch = this.deliveryBatches?.get(record.workAttemptId);
    if (!batch) return undefined;
    if (
      batch.workItemId !== record.workItemId ||
      !batch.members.some(
        (member) =>
          record.repositoryIdentity.startsWith(`${member.repositoryId}@`) &&
          member.targetProject === record.repositoryUrl &&
          member.targetBranch === record.baseBranch,
      )
    )
      throw new Error("CHANGE_REQUEST_RECONCILIATION_REQUIRED");
    return batch.batchId;
  }

  async reconcileUnknownOnce(now = Date.now()): Promise<boolean> {
    if (!this.store.listReconcilableUnknown || !this.store.reconcileUnknown) return false;
    const candidates = this.store.listReconcilableUnknown(now, 10);
    for (const record of candidates) {
      const explicitProvider = this.explicitProviderFor(record.repositoryUrl, record.targetProvider);
      try {
        const batchId = this.frozenBatchId(record);
        if (batchId) {
          const provider = createHubGitLabChangeRequestProvider(
            record.repositoryUrl,
            this.instanceOrigin,
            this.apiToken,
            this.fetchImpl,
            this.requestTimeoutMs,
            explicitProvider,
            this.originOverride,
          );
          const match = await provider.reconcileFrozen(record, batchId);
          this.store.reconcileUnknown(
            record.changeRequestId,
            match ? { outcome: "created", ...match } : { outcome: "not_created" },
            now,
            explicitProvider,
            this.originOverride,
          );
          if (match) await this.syncDeliveryBatchDescriptionsIfReady(record.workItemId).catch(() => {});
          return true;
        }
      } catch {
        continue; // Unknown outcome remains blocked unless the remote evidence is definitive.
      }
      const repoPathMatch = record.repositoryUrl.replace(/\.git$/i, "").match(/^https?:\/\/[^/]+\/(.+)$/i);
      if (!repoPathMatch) continue;
      const apiBase = this.originOverride ?? this.instanceOrigin;
      const projectPath = encodeURIComponent(repoPathMatch[1]!);
      try {
        const query = new URLSearchParams({
          source_branch: record.headBranch,
          target_branch: record.baseBranch,
          state: "all",
        });
        const res = await this.fetchImpl(`${apiBase}/api/v4/projects/${projectPath}/merge_requests?${query}`, {
          headers: { "PRIVATE-TOKEN": this.apiToken },
        });
        if (!res.ok) continue;
        const mrs = (await res.json()) as Array<{
          iid?: number;
          sha?: string;
          state?: string;
          web_url?: string;
          source_branch?: string;
          target_branch?: string;
        }>;
        const exact = mrs.filter(
          (mr) =>
            mr.source_branch === record.headBranch &&
            mr.target_branch === record.baseBranch &&
            typeof mr.sha === "string" &&
            mr.sha.toLowerCase() === record.headCommit.toLowerCase(),
        );
        if (exact.length === 1 && exact[0]!.state === "opened" && exact[0]!.web_url && exact[0]!.iid != null) {
          this.store.reconcileUnknown(
            record.changeRequestId,
            {
              outcome: "created",
              provider: "gitlab",
              externalId: String(exact[0]!.iid),
              url: exact[0]!.web_url,
              headCommit: record.headCommit,
              baseBranch: record.baseBranch,
            },
            now,
            explicitProvider,
            this.originOverride,
          );
          await this.syncDeliveryBatchDescriptionsIfReady(record.workItemId).catch(() => {});
          return true;
        }
        if (exact.length === 0 && mrs.length === 0) {
          this.store.reconcileUnknown(
            record.changeRequestId,
            { outcome: "not_created" },
            now,
            explicitProvider,
            this.originOverride,
          );
          return true;
        }
        // Closed/merged or ambiguous MR stays blocked for operator review (Spec §4.2.2).
      } catch {
        /* transient reconciliation failure; keep unknown state for retry */
      }
    }
    return false;
  }

  async runOnce(): Promise<boolean> {
    // Both creation and reconciliation consume the quota before the next description retry.
    if (this.requestsSinceDescriptionRetry >= 3) {
      this.requestsSinceDescriptionRetry = 0;
      if (await this.retryPendingDeliveryBatchDescriptionsOnce(Date.now(), 2).catch(() => false)) {
        return true;
      }
    }
    if (await this.reconcileUnknownOnce().catch(() => false)) {
      this.requestsSinceDescriptionRetry += 1;
      return true;
    }
    const claim = this.store.claimForHubGitLab(
      this.instanceOrigin,
      this.claimantId,
      undefined,
      undefined,
      this.explicitGitLabRepositoryUrls,
      this.originOverride,
    );
    if (!claim) {
      this.requestsSinceDescriptionRetry = 0;
      return this.retryPendingDeliveryBatchDescriptionsOnce();
    }
    this.requestsSinceDescriptionRetry += 1;
    const explicitProvider = this.explicitProviderFor(claim.repositoryUrl, claim.targetProvider);

    let result: ChangeRequestResult;
    try {
      const provider = createHubGitLabChangeRequestProvider(
        claim.repositoryUrl,
        this.instanceOrigin,
        this.apiToken,
        this.fetchImpl,
        this.requestTimeoutMs,
        explicitProvider,
        this.originOverride,
      );
      const record = this.store.get?.(claim.changeRequestId);
      const batchId = record && this.frozenBatchId(record);
      result = await provider.create(
        {
          repositoryIdentity: claim.repositoryIdentity,
          headBranch: claim.headBranch,
          headCommit: claim.headCommit,
          baseBranch: claim.baseBranch,
          title: claim.title,
          body: claim.body,
          idempotencyKey: claim.idempotencyKey,
          credentialGrantRef: claim.credentialGrantRef,
        },
        batchId,
      );
    } catch (error) {
      const raw = error instanceof Error ? error.message : "CHANGE_REQUEST_CREATE_FAILED";
      const errorCode = /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : "CHANGE_REQUEST_CREATE_FAILED";
      this.store.complete(claim, { success: false, errorCode }, undefined, explicitProvider, this.originOverride);
      return true;
    }

    const completed = this.store.complete(
      claim,
      { success: true, ...result },
      undefined,
      explicitProvider,
      this.originOverride,
    );
    await this.syncDeliveryBatchDescriptionsIfReady(completed.workItemId).catch(() => {});
    return true;
  }

  private parseGitLabMrTarget(mrUrl: string): { apiBase: string; projectPath: string; iid: string } | null {
    const match = mrUrl.match(/^https?:\/\/[^/]+\/(.+?)(?:\/-)?\/merge_requests\/(\d+)(?:[/?#].*)?$/i);
    if (!match) return null;
    const apiBase = this.originOverride ?? this.instanceOrigin;
    return { apiBase, projectPath: encodeURIComponent(match[1]!), iid: match[2]! };
  }

  private async retryPendingDeliveryBatchDescriptionsOnce(now = Date.now(), batchLimit = 10): Promise<boolean> {
    if (!this.deliveryBatches || !this.publications || !this.changeRequests) return false;
    const activeBackoffIds: string[] = [];
    for (const [batchId, retryAfter] of this.descriptionRetryAfter.entries()) {
      if (now < retryAfter) activeBackoffIds.push(batchId);
      else this.descriptionRetryAfter.delete(batchId);
    }
    const batches = this.deliveryBatches.listBatchesNeedingDescriptionSync(batchLimit, {
      excludeBatchIds: activeBackoffIds,
      requireCreatedChangeRequests: true,
    });
    let progressed = false;
    for (const batch of batches) {
      try {
        const synced = await this.syncDeliveryBatchDescriptionsIfReady(batch.workItemId, batch.workAttemptId);
        if (synced) {
          this.descriptionRetryAfter.delete(batch.batchId);
          progressed = true;
        } else {
          this.descriptionRetryAfter.set(batch.batchId, now + 5_000);
        }
      } catch {
        this.descriptionRetryAfter.set(batch.batchId, now + 5_000);
      }
    }
    return progressed;
  }

  async syncDeliveryBatchDescriptionsIfReady(workItemId: string, preferredWorkAttemptId?: string): Promise<boolean> {
    if (!this.deliveryBatches || !this.publications || !this.changeRequests) return false;
    const pubs = this.publications.listPublications(workItemId);
    const attemptIds = [...new Set(pubs.map((p) => p.workAttemptId))].reverse();
    const batch =
      (preferredWorkAttemptId ? this.deliveryBatches.get(preferredWorkAttemptId) : null) ??
      this.deliveryBatches.getLatestForWork(workItemId) ??
      attemptIds.map((id) => this.deliveryBatches!.get(id)).find((b) => b !== null) ??
      null;
    if (!batch || batch.members.length === 0) return false;
    const crs = this.changeRequests.listForWork(workItemId).filter((cr) => cr.state === "created" && cr.url);
    const crByRepo = new Map<string, WorkChangeRequestRecord>();
    for (const member of batch.members) {
      const pub = pubs.find(
        (p) =>
          p.workAttemptId === batch.workAttemptId &&
          p.repositoryId === member.repositoryId &&
          p.sourceSubjectRevision === batch.subjectRevision,
      );
      if (!pub) return false;
      const cr = crs.find((c) => c.publicationId === pub.publicationId);
      if (!cr?.url) return false;
      crByRepo.set(member.repositoryId, cr);
    }
    const { jointBuildSummary, jointTestSummary, reviewSummary, preexistingImpactSummary } =
      buildDeliveryBatchEvidenceSummary(
        this.workStore as DeliveryBatchEvidenceWorkStore | undefined,
        workItemId,
        batch,
      );
    const targets = batch.members.map((member) => {
      const cr = crByRepo.get(member.repositoryId)!;
      const relatedMrUrls = batch.members
        .filter((other) => other.repositoryId !== member.repositoryId)
        .map((other) => crByRepo.get(other.repositoryId)!.url!)
        .filter(Boolean);
      const rendered = renderManagedDeliveryDescription({
        deliveryBatchId: batch.batchId,
        workItemId: batch.workItemId,
        repositoryId: member.repositoryId,
        repositorySummary: `Target branch: ${member.targetBranch} (${member.changeSummary.diffStat.filesChanged} file(s) changed, +${member.changeSummary.diffStat.insertions}/-${member.changeSummary.diffStat.deletions})`,
        subjectRevision: batch.subjectRevision,
        jointBuildSummary,
        jointTestSummary,
        reviewSummary,
        preexistingImpactSummary,
        relatedMrUrls,
      });
      return {
        repositoryId: member.repositoryId,
        changeRequestId: cr.changeRequestId,
        changeRequestUrl: cr.url!,
        managedBlock: rendered.managedBlock,
        desiredDigest: rendered.desiredDigest,
        frozenManagedBlock: typeof cr.body === "string" ? managedRegionFromBody(cr.body, batch.batchId) : undefined,
      };
    });
    const synced = await syncBatchDescriptions({
      store: this.deliveryBatches,
      batch,
      targets,
      adapter: {
        readDescription: async (target) => {
          const parsed = this.parseGitLabMrTarget(target.changeRequestUrl);
          if (!parsed) throw new Error("GITLAB_MR_URL_INVALID");
          const res = await this.fetchImpl(
            `${parsed.apiBase}/api/v4/projects/${parsed.projectPath}/merge_requests/${parsed.iid}`,
            { headers: { "PRIVATE-TOKEN": this.apiToken } },
          );
          if (!res.ok) throw new Error(`GITLAB_MR_READ_${res.status}`);
          const body = (await res.json()) as { description?: string | null };
          return body.description ?? "";
        },
        updateDescription: async (target, description) => {
          const parsed = this.parseGitLabMrTarget(target.changeRequestUrl);
          if (!parsed) throw new Error("GITLAB_MR_URL_INVALID");
          const res = await this.fetchImpl(
            `${parsed.apiBase}/api/v4/projects/${parsed.projectPath}/merge_requests/${parsed.iid}`,
            {
              method: "PUT",
              headers: { "PRIVATE-TOKEN": this.apiToken, "content-type": "application/json" },
              body: JSON.stringify({ description }),
            },
          );
          if (!res.ok) throw new Error(`GITLAB_MR_UPDATE_${res.status}`);
        },
      },
    });
    if (synced.allSynced && this.onDeliveryBatchDescriptionsSynced) {
      await Promise.resolve(this.onDeliveryBatchDescriptionsSynced(workItemId, batch.batchId)).catch(() => {});
    }
    return synced.allSynced;
  }
  async getStatus(record: WorkChangeRequestRecord): Promise<{ state: string; mergedAt: string | null }> {
    if (record.state !== "created" || !record.externalId || !record.url) {
      throw new Error("CHANGE_REQUEST_NOT_CREATED");
    }
    if (record.provider !== "gitlab") throw new Error("CHANGE_REQUEST_PROVIDER_MISMATCH");
    const explicitProvider = this.explicitProviderFor(record.repositoryUrl, record.targetProvider);
    assertChangeRequestResultMatchesRepository(
      record.repositoryUrl,
      {
        provider: "gitlab",
        externalId: record.externalId,
        url: record.url,
      },
      explicitProvider,
      this.originOverride,
    );
    const provider = createHubGitLabChangeRequestProvider(
      record.repositoryUrl,
      this.instanceOrigin,
      this.apiToken,
      this.fetchImpl,
      this.requestTimeoutMs,
      explicitProvider,
      this.originOverride,
    );
    return provider.getStatus(record.externalId);
  }

  async getPipelineStatus(publication: WorkPublicationRecord): Promise<GitLabPipelineStatus | null> {
    if (publication.state !== "pushed" || !publication.commitSha || !publication.executionSnapshot) {
      throw new Error("PUBLICATION_NOT_PUSHED");
    }
    const repositoryUrl = publication.executionSnapshot.repositoryUrl;
    const provider = createHubGitLabPipelineStatusProvider(
      repositoryUrl,
      this.instanceOrigin,
      this.apiToken,
      this.fetchImpl,
      this.requestTimeoutMs,
      this.explicitProviderFor(repositoryUrl),
      this.originOverride,
    );
    return provider.getLatestForCommit(publication.commitSha, publication.branchName);
  }
}
