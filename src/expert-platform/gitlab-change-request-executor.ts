import { createHubGitLabChangeRequestProvider } from "./git-change-request-provider.js";
import type { ChangeRequestResult } from "./change-request-provider.js";
import type { WorkChangeRequestStore } from "./work-change-request-store.js";

type FetchLike = typeof fetch;
type ChangeRequestStore = Pick<WorkChangeRequestStore, "claimForHubGitLab" | "complete">;

export interface GitLabChangeRequestExecutorOptions {
  instanceOrigin: string;
  apiToken: string;
  claimantId?: string;
  fetchImpl?: FetchLike;
}

function required(value: string, code: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(code);
  return normalized;
}

export class GitLabChangeRequestExecutor {
  private readonly instanceOrigin: string;
  private readonly apiToken: string;
  private readonly claimantId: string;
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly store: ChangeRequestStore,
    options: GitLabChangeRequestExecutorOptions,
  ) {
    this.instanceOrigin = new URL(required(options.instanceOrigin, "GITLAB_INSTANCE_ORIGIN_INVALID")).origin;
    this.apiToken = required(options.apiToken, "CHANGE_REQUEST_CREDENTIAL_UNAVAILABLE");
    this.claimantId = required(options.claimantId ?? "hub:gitlab-change-request", "INVALID_CHANGE_REQUEST_CLAIMANT");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async runOnce(): Promise<boolean> {
    const claim = this.store.claimForHubGitLab(this.instanceOrigin, this.claimantId);
    if (!claim) return false;

    let result: ChangeRequestResult;
    try {
      const provider = createHubGitLabChangeRequestProvider(
        claim.repositoryUrl,
        this.instanceOrigin,
        this.apiToken,
        this.fetchImpl,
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
      this.store.complete(claim, { success: false, errorCode });
      return true;
    }

    this.store.complete(claim, { success: true, ...result });
    return true;
  }
}
