import {
  assertChangeRequestResultMatchesRepository,
  createHubGitLabChangeRequestProvider,
  createHubGitLabPipelineStatusProvider,
  type GitLabPipelineStatus,
} from "./git-change-request-provider.js";
import type { ChangeRequestResult } from "./change-request-provider.js";
import type { WorkPublicationRecord } from "./work-publication-store.js";
import type { WorkChangeRequestRecord, WorkChangeRequestStore } from "./work-change-request-store.js";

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

    this.store.complete(claim, { success: true, ...result }, undefined, explicitProvider, this.originOverride);
    return true;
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
