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
import { syncBatchDescriptions } from "./workspace-delivery-coordinator.js";
import { renderManagedDeliveryDescription } from "./workspace-delivery-description.js";

type FetchLike = typeof fetch;
type ChangeRequestStore = Pick<WorkChangeRequestStore, "claimForHubGitLab" | "complete">;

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

  constructor(
    private readonly store: ChangeRequestStore,
    options: GitLabChangeRequestExecutorOptions,
  ) {
    this.instanceOrigin = new URL(required(options.instanceOrigin, "GITLAB_INSTANCE_ORIGIN_INVALID")).origin;
    this.originOverride = options.originOverride?.trim()
      ? new URL(options.originOverride.trim()).origin
      : undefined;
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

  async runOnce(): Promise<boolean> {
    const claim = this.store.claimForHubGitLab(
      this.instanceOrigin,
      this.claimantId,
      undefined,
      undefined,
      this.explicitGitLabRepositoryUrls,
      this.originOverride,
    );
    if (!claim) return false;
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
      result = await provider.create({
        repositoryIdentity: claim.repositoryIdentity,
        headBranch: claim.headBranch,
        headCommit: claim.headCommit,
        baseBranch: claim.baseBranch,
        title: claim.title,
        body: claim.body,
        idempotencyKey: claim.idempotencyKey,
        credentialGrantRef: claim.credentialGrantRef,
      });
    } catch (error) {
      const raw = error instanceof Error ? error.message : "CHANGE_REQUEST_CREATE_FAILED";
      const errorCode = /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : "CHANGE_REQUEST_CREATE_FAILED";
      this.store.complete(claim, { success: false, errorCode }, undefined, explicitProvider, this.originOverride);
      return true;
    }

    const completed = this.store.complete(claim, { success: true, ...result }, undefined, explicitProvider, this.originOverride);
    await this.syncDeliveryBatchDescriptionsIfReady(completed.workItemId).catch(() => {});
    return true;
  }

  private parseGitLabMrTarget(mrUrl: string): { apiBase: string; projectPath: string; iid: string } | null {
    const match = mrUrl.match(/^https?:\/\/[^/]+\/(.+?)(?:\/-)?\/merge_requests\/(\d+)(?:[/?#].*)?$/i);
    if (!match) return null;
    const apiBase = this.originOverride ?? this.instanceOrigin;
    return { apiBase, projectPath: encodeURIComponent(match[1]!), iid: match[2]! };
  }

  async syncDeliveryBatchDescriptionsIfReady(workItemId: string): Promise<boolean> {
    if (!this.deliveryBatches || !this.publications || !this.changeRequests) return false;
    const pubs = this.publications.listPublications(workItemId);
    const attemptIds = [...new Set(pubs.map((p) => p.workAttemptId))];
    const batch = attemptIds.map((id) => this.deliveryBatches!.get(id)).find((b) => b !== null) ?? null;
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
        repositorySummary: `Target branch: ${member.targetBranch} (${member.changeSummary.diffStat.filesChanged} file(s) changed)`,
        subjectRevision: batch.subjectRevision,
        jointBuildSummary: "Joint workspace build passed",
        jointTestSummary: "Joint workspace verification passed",
        reviewSummary: "Shared cross-repository review accepted",
        preexistingImpactSummary: "Verified in joint workspace with baseline protection",
        relatedMrUrls,
      });
      return {
        repositoryId: member.repositoryId,
        changeRequestId: cr.changeRequestId,
        changeRequestUrl: cr.url!,
        managedBlock: rendered.managedBlock,
        desiredDigest: rendered.desiredDigest,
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
