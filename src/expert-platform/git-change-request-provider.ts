import type {
  ChangeRequestProvider,
  ChangeRequestResult,
  CreateChangeRequestInput,
} from "./change-request-provider.js";
import type { GitCredentialConfig } from "./repository-workspace.js";

import { managedRegionMarkers } from "./workspace-delivery-description.js";

type FetchLike = typeof fetch;
type CredentialMap = Readonly<Record<string, GitCredentialConfig>>;

type RepositoryTarget = {
  origin: string;
  host: string;
  projectPath: string;
};

type GitHubPullRequest = {
  number?: number;
  html_url?: string;
  state?: string;
  merged_at?: string | null;
  head?: { sha?: string; ref?: string };
  base?: { ref?: string };
};

type GitLabMergeRequest = {
  iid?: number;
  web_url?: string;
  state?: string;
  merged_at?: string | null;
  sha?: string;
  source_branch?: string;
  target_branch?: string;
  description?: string;
};
export interface GitLabMergeRequestStatus {
  state: string;
  mergedAt: string | null;
}

export interface GitLabPipelineStatus {
  id: number;
  sha: string;
  ref: string;
  status: string;
  createdAt: string | null;
}

function required(value: string, code: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(code);
  return normalized;
}

function resolveMatchingOriginOverride(host: string, originOverride?: string): string | null {
  const raw = originOverride?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    if (parsed.hostname.toLowerCase() !== host.toLowerCase()) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function parseRepositoryTarget(repositoryUrl: string, originOverride?: string): RepositoryTarget {
  const value = required(repositoryUrl, "CHANGE_REQUEST_REPOSITORY_INVALID");
  let host = "";
  let origin = "";
  let projectPath = "";

  if (/^https?:\/\//i.test(value) || /^ssh:\/\//i.test(value)) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error("CHANGE_REQUEST_REPOSITORY_INVALID");
    }
    host = parsed.hostname;
    origin = `${parsed.protocol === "http:" ? "http" : "https"}://${parsed.host}`;
    projectPath = parsed.pathname.replace(/^\/+/, "");
  } else {
    const ssh = /^git@([^:]+):(.+)$/.exec(value);
    if (!ssh) throw new Error("CHANGE_REQUEST_REPOSITORY_INVALID");
    host = ssh[1]!;
    origin = `https://${host}`;
    projectPath = ssh[2]!;
  }

  projectPath = projectPath
    .replace(/^\/+/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  if (!host || !projectPath || !projectPath.includes("/")) throw new Error("CHANGE_REQUEST_REPOSITORY_INVALID");
  const normalizedHost = host.toLowerCase();
  const effectiveOrigin = resolveMatchingOriginOverride(normalizedHost, originOverride) ?? origin;
  return { origin: effectiveOrigin, host: normalizedHost, projectPath };
}

function providerForTarget(target: RepositoryTarget, explicitProvider?: "github" | "gitlab"): "github" | "gitlab" {
  if (explicitProvider) return explicitProvider;
  if (target.host === "github.com" || target.host.includes("github")) return "github";
  if (target.host === "gitlab.com" || target.host.includes("gitlab")) return "gitlab";
  throw new Error("CHANGE_REQUEST_PROVIDER_UNSUPPORTED");
}

export function isEquivalentGitLabOrigin(configuredOrigin: string, advertisedUrl: string): boolean {
  try {
    const configured = new URL(configuredOrigin);
    const advertised = new URL(advertisedUrl);
    if (
      (configured.protocol !== "http:" && configured.protocol !== "https:") ||
      (advertised.protocol !== "http:" && advertised.protocol !== "https:") ||
      configured.username ||
      configured.password ||
      advertised.username ||
      advertised.password ||
      configured.pathname !== "/" ||
      configured.search ||
      configured.hash
    ) {
      return false;
    }
    if (configured.origin === advertised.origin) return true;
    return (
      configured.hostname.toLowerCase().endsWith(".localhost") &&
      advertised.hostname.toLowerCase() === "localhost" &&
      configured.protocol === advertised.protocol &&
      configured.port === advertised.port
    );
  } catch {
    return false;
  }
}

function assertChangeRequestResultMatchesTarget(
  target: RepositoryTarget,
  result: Pick<ChangeRequestResult, "provider" | "externalId" | "url">,
  explicitProvider?: "github" | "gitlab",
): void {
  const expectedProvider = providerForTarget(target, explicitProvider);
  if (result.provider !== expectedProvider) throw new Error("CHANGE_REQUEST_PROVIDER_MISMATCH");
  const externalId = required(result.externalId, "CHANGE_REQUEST_EXTERNAL_ID_INVALID");
  if (!/^\d+$/.test(externalId)) throw new Error("CHANGE_REQUEST_EXTERNAL_ID_INVALID");
  let url: URL;
  try {
    url = new URL(required(result.url, "CHANGE_REQUEST_TARGET_MISMATCH"));
  } catch {
    throw new Error("CHANGE_REQUEST_TARGET_MISMATCH");
  }
  const originMatches =
    expectedProvider === "gitlab"
      ? isEquivalentGitLabOrigin(target.origin, url.origin)
      : url.hostname.toLowerCase() === target.host;
  if (!originMatches) throw new Error("CHANGE_REQUEST_TARGET_MISMATCH");
  const actualPath = decodeURIComponent(url.pathname).replace(/\/+$/, "");
  const expectedPaths =
    expectedProvider === "github"
      ? [`/${target.projectPath}/pull/${externalId}`]
      : [
          `/${target.projectPath}/-/merge_requests/${externalId}`,
          // GitLab 11.x predates the /-/ route prefix used by newer GitLab releases.
          `/${target.projectPath}/merge_requests/${externalId}`,
        ];
  if (!expectedPaths.includes(actualPath)) throw new Error("CHANGE_REQUEST_TARGET_MISMATCH");
}

export function changeRequestProviderIdForRepositoryUrl(
  repositoryUrl: string,
  explicitProvider?: "github" | "gitlab",
): "github" | "gitlab" {
  return providerForTarget(parseRepositoryTarget(repositoryUrl), explicitProvider);
}

export function changeRequestRepositoryOriginForUrl(repositoryUrl: string, originOverride?: string): string {
  return parseRepositoryTarget(repositoryUrl, originOverride).origin;
}

export function assertChangeRequestResultMatchesRepository(
  repositoryUrl: string,
  result: Pick<ChangeRequestResult, "provider" | "externalId" | "url">,
  explicitProvider?: "github" | "gitlab",
  originOverride?: string,
): void {
  assertChangeRequestResultMatchesTarget(
    parseRepositoryTarget(repositoryUrl, originOverride),
    result,
    explicitProvider,
  );
}

async function requestWithUnknownOutcome(request: () => Promise<Response>): Promise<Response> {
  let response: Response;
  try {
    response = await request();
  } catch {
    throw new Error("CHANGE_REQUEST_OUTCOME_UNKNOWN");
  }
  if (response.status >= 500) throw new Error("CHANGE_REQUEST_OUTCOME_UNKNOWN");
  return response;
}

function resolveToken(credentials: CredentialMap, credentialGrantRef: string): string {
  const ref = required(credentialGrantRef, "CHANGE_REQUEST_CREDENTIAL_UNAVAILABLE");
  const credential = credentials[ref];
  if (!credential || credential.type !== "https-token") throw new Error("CHANGE_REQUEST_CREDENTIAL_UNAVAILABLE");
  const token = process.env[credential.tokenEnv]?.trim();
  if (!token) throw new Error("CHANGE_REQUEST_CREDENTIAL_UNAVAILABLE");
  return token;
}

function assertIdentity(
  input: Pick<CreateChangeRequestInput, "headCommit" | "baseBranch">,
  result: ChangeRequestResult,
): void {
  if (result.headCommit.toLowerCase() !== input.headCommit.toLowerCase()) {
    throw new Error("CHANGE_REQUEST_HEAD_MISMATCH");
  }
  if (result.baseBranch !== input.baseBranch) throw new Error("CHANGE_REQUEST_BASE_MISMATCH");
}

export class GitHubChangeRequestProvider implements ChangeRequestProvider {
  private readonly target: RepositoryTarget;

  constructor(
    repositoryUrl: string,
    private readonly credentials: CredentialMap,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly explicitProvider?: "github" | "gitlab",
  ) {
    this.target = parseRepositoryTarget(repositoryUrl);
  }

  private apiBase(): string {
    return this.target.host === "github.com" ? "https://api.github.com" : this.target.origin + "/api/v3";
  }

  private async request(url: string, token: string, init: RequestInit): Promise<Response> {
    return this.fetchImpl(url, {
      ...init,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        ...(init.headers ?? {}),
      },
    });
  }

  private result(input: CreateChangeRequestInput, pr: GitHubPullRequest): ChangeRequestResult {
    if (!pr.number || !pr.html_url || !pr.head?.sha || !pr.base?.ref) {
      throw new Error("CHANGE_REQUEST_RESPONSE_INVALID");
    }
    const result = {
      provider: "github",
      externalId: String(pr.number),
      url: pr.html_url,
      headCommit: pr.head.sha,
      baseBranch: pr.base.ref,
    };
    assertIdentity(input, result);
    assertChangeRequestResultMatchesTarget(this.target, result, this.explicitProvider);
    return result;
  }

  async create(input: CreateChangeRequestInput): Promise<ChangeRequestResult> {
    const token = resolveToken(this.credentials, input.credentialGrantRef);
    const pullsUrl = `${this.apiBase()}/repos/${this.target.projectPath}/pulls`;
    let response = await requestWithUnknownOutcome(() =>
      this.request(pullsUrl, token, {
        method: "POST",
        body: JSON.stringify({
          title: input.title,
          head: input.headBranch,
          base: input.baseBranch,
          body: input.body,
        }),
      }),
    );
    const postAccepted = response.ok;
    let pr: GitHubPullRequest | undefined;
    if (response.ok) pr = (await response.json().catch(() => undefined)) as GitHubPullRequest | undefined;

    if (response.status === 422 || !pr?.number || !pr.html_url) {
      const owner = this.target.projectPath.split("/")[0]!;
      const query = new URLSearchParams({
        state: "all",
        head: `${owner}:${input.headBranch}`,
        base: input.baseBranch,
      });
      response = await requestWithUnknownOutcome(() =>
        this.request(`${pullsUrl}?${query.toString()}`, token, { method: "GET" }),
      );
      if (!response.ok) throw new Error("CHANGE_REQUEST_CREATE_FAILED");
      const rows = (await response.json().catch(() => [])) as GitHubPullRequest[];
      pr = rows[0];
      if (pr && pr.state === "closed" && !pr.merged_at && pr.number) {
        const pullRequestNumber = pr.number;
        const reopened = await requestWithUnknownOutcome(() =>
          this.request(`${pullsUrl}/${pullRequestNumber}`, token, {
            method: "PATCH",
            body: JSON.stringify({ state: "open" }),
          }),
        );
        if (!reopened.ok) throw new Error("CHANGE_REQUEST_CREATE_FAILED");
        pr = (await reopened.json().catch(() => undefined)) as GitHubPullRequest | undefined;
      }
    }

    if (!pr || !pr.number || !pr.html_url) {
      throw new Error(postAccepted ? "CHANGE_REQUEST_OUTCOME_UNKNOWN" : "CHANGE_REQUEST_CREATE_FAILED");
    }
    if (!pr.head?.sha || !pr.base?.ref) {
      const pullRequestNumber = pr.number;
      const detail = await requestWithUnknownOutcome(() =>
        this.request(`${pullsUrl}/${pullRequestNumber}`, token, { method: "GET" }),
      );
      if (!detail.ok) throw new Error("CHANGE_REQUEST_CREATE_FAILED");
      pr = (await detail.json().catch(() => undefined)) as GitHubPullRequest | undefined;
    }
    if (!pr) throw new Error("CHANGE_REQUEST_RESPONSE_INVALID");
    return this.result(input, pr);
  }
}

export class GitLabChangeRequestProvider implements ChangeRequestProvider {
  private readonly target: RepositoryTarget;
  private readonly apiToken: string;

  constructor(
    repositoryUrl: string,
    apiToken: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly requestTimeoutMs = 10_000,
    private readonly explicitProvider?: "github" | "gitlab",
    originOverride?: string,
  ) {
    this.target = parseRepositoryTarget(repositoryUrl, originOverride);
    this.apiToken = required(apiToken, "CHANGE_REQUEST_CREDENTIAL_UNAVAILABLE");
    if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 60_000) {
      throw new Error("CHANGE_REQUEST_STATUS_TIMEOUT_INVALID");
    }
  }

  private async request(url: string, token: string, init: RequestInit): Promise<Response> {
    return this.fetchImpl(url, {
      ...init,
      headers: {
        "private-token": token,
        "content-type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  }
  async getStatus(externalId: string): Promise<GitLabMergeRequestStatus> {
    const id = required(externalId, "CHANGE_REQUEST_EXTERNAL_ID_INVALID");
    if (!/^\d+$/.test(id)) throw new Error("CHANGE_REQUEST_EXTERNAL_ID_INVALID");
    const url =
      this.target.origin + "/api/v4/projects/" + encodeURIComponent(this.target.projectPath) + "/merge_requests/" + id;
    const signal = AbortSignal.timeout(this.requestTimeoutMs);
    let response: Response;
    try {
      response = await this.request(url, this.apiToken, { method: "GET", signal, redirect: "error" });
    } catch {
      if (signal.aborted) throw new Error("CHANGE_REQUEST_STATUS_TIMEOUT");
      throw new Error("CHANGE_REQUEST_STATUS_READ_FAILED");
    }
    if (!response.ok) throw new Error("CHANGE_REQUEST_STATUS_READ_FAILED");
    const mr = (await response.json().catch(() => undefined)) as GitLabMergeRequest | undefined;
    if (!mr || !Number.isSafeInteger(mr.iid) || String(mr.iid) !== id || !mr.web_url) {
      throw new Error("CHANGE_REQUEST_TARGET_MISMATCH");
    }
    assertChangeRequestResultMatchesTarget(
      this.target,
      { provider: "gitlab", externalId: id, url: mr.web_url },
      this.explicitProvider,
    );
    if (mr.state !== "opened" && mr.state !== "closed" && mr.state !== "merged") {
      throw new Error("CHANGE_REQUEST_RESPONSE_INVALID");
    }
    const mergedAt = mr.merged_at ?? null;
    if (mergedAt !== null && (typeof mergedAt !== "string" || !Number.isFinite(Date.parse(mergedAt)))) {
      throw new Error("CHANGE_REQUEST_RESPONSE_INVALID");
    }
    if (mergedAt !== null && mr.state !== "merged") throw new Error("CHANGE_REQUEST_RESPONSE_INVALID");
    return { state: mr.state, mergedAt };
  }

  private result(
    input: Pick<CreateChangeRequestInput, "headCommit" | "baseBranch" | "headBranch">,
    mr: GitLabMergeRequest,
  ): ChangeRequestResult {
    if (!mr.iid || !mr.web_url || !mr.sha || !mr.target_branch) throw new Error("CHANGE_REQUEST_RESPONSE_INVALID");
    const result = {
      provider: "gitlab",
      externalId: String(mr.iid),
      url: mr.web_url,
      headCommit: mr.sha,
      baseBranch: mr.target_branch,
    };
    assertIdentity(input, result);
    if (mr.source_branch && mr.source_branch !== input.headBranch) throw new Error("CHANGE_REQUEST_HEAD_MISMATCH");
    assertChangeRequestResultMatchesTarget(this.target, result, this.explicitProvider);
    return result;
  }

  private frozenResult(
    input: Pick<CreateChangeRequestInput, "headBranch" | "headCommit" | "baseBranch">,
    mr: GitLabMergeRequest,
    batchId: string,
  ): ChangeRequestResult {
    const { start, end } = managedRegionMarkers(batchId);
    const lines = mr.description?.split(/\r?\n/) ?? [];
    if (
      mr.state !== "opened" ||
      mr.merged_at ||
      !Number.isSafeInteger(mr.iid) ||
      (mr.iid ?? 0) < 1 ||
      mr.source_branch !== input.headBranch ||
      mr.target_branch !== input.baseBranch ||
      mr.sha?.toLowerCase() !== input.headCommit.toLowerCase() ||
      lines.filter((line) => line === start).length !== 1 ||
      lines.filter((line) => line === end).length !== 1 ||
      lines.indexOf(start) >= lines.indexOf(end)
    )
      throw new Error("CHANGE_REQUEST_RECONCILIATION_REQUIRED");
    return this.result(input, mr);
  }

  async reconcileFrozen(
    input: Pick<CreateChangeRequestInput, "headBranch" | "headCommit" | "baseBranch">,
    batchId: string,
  ): Promise<ChangeRequestResult | null> {
    const endpoint = `${this.target.origin}/api/v4/projects/${encodeURIComponent(this.target.projectPath)}/merge_requests`;
    const query = new URLSearchParams({
      state: "all",
      source_branch: input.headBranch,
      target_branch: input.baseBranch,
    });
    const response = await requestWithUnknownOutcome(() =>
      this.request(`${endpoint}?${query}`, this.apiToken, {
        method: "GET",
        signal: AbortSignal.timeout(this.requestTimeoutMs),
        redirect: "error",
      }),
    );
    if (!response.ok) throw new Error("CHANGE_REQUEST_OUTCOME_UNKNOWN");
    const rows = (await response.json().catch(() => null)) as GitLabMergeRequest[] | null;
    if (
      !Array.isArray(rows) ||
      rows.length > 1 ||
      response.headers.get("x-next-page") ||
      /rel="next"/i.test(response.headers.get("link") ?? "")
    ) {
      throw new Error("CHANGE_REQUEST_RECONCILIATION_REQUIRED");
    }
    if (rows.length === 0) return null;
    if (!rows[0] || typeof rows[0] !== "object") throw new Error("CHANGE_REQUEST_RECONCILIATION_REQUIRED");
    return this.frozenResult(input, rows[0], batchId);
  }

  async create(input: CreateChangeRequestInput, batchId?: string): Promise<ChangeRequestResult> {
    const token = this.apiToken;
    const project = encodeURIComponent(this.target.projectPath);
    const mrUrl = `${this.target.origin}/api/v4/projects/${project}/merge_requests`;
    const description = batchId
      ? (() => {
          const { start, end } = managedRegionMarkers(batchId);
          const lines = input.body.split(/\r?\n/);
          const hasManagedRegion =
            lines.filter((line) => line === start).length === 1 &&
            lines.filter((line) => line === end).length === 1 &&
            lines.indexOf(start) < lines.indexOf(end);
          return hasManagedRegion ? input.body : `${input.body}\n\n${start}\n${end}`;
        })()
      : input.body;
    let response = await requestWithUnknownOutcome(() =>
      this.request(mrUrl, token, {
        method: "POST",
        body: JSON.stringify({
          source_branch: input.headBranch,
          target_branch: input.baseBranch,
          title: input.title,
          description,
        }),
      }),
    );
    const postAccepted = response.ok;
    let mr: GitLabMergeRequest | undefined;
    if (response.ok) mr = (await response.json().catch(() => undefined)) as GitLabMergeRequest | undefined;

    if (batchId) {
      if (!postAccepted && response.status !== 409) throw new Error("CHANGE_REQUEST_CREATE_FAILED");
      if (!postAccepted || !mr?.iid) {
        const reconciled = await this.reconcileFrozen(input, batchId);
        if (reconciled) return reconciled;
        throw new Error(postAccepted ? "CHANGE_REQUEST_OUTCOME_UNKNOWN" : "CHANGE_REQUEST_RECONCILIATION_REQUIRED");
      }
      if (
        !mr.state ||
        !mr.source_branch ||
        !mr.target_branch ||
        !mr.sha ||
        !mr.web_url ||
        mr.description === undefined
      ) {
        const detail = await requestWithUnknownOutcome(() =>
          this.request(`${mrUrl}/${mr!.iid}`, token, {
            method: "GET",
            signal: AbortSignal.timeout(this.requestTimeoutMs),
            redirect: "error",
          }),
        );
        if (!detail.ok) throw new Error("CHANGE_REQUEST_OUTCOME_UNKNOWN");
        const readback = (await detail.json().catch(() => null)) as GitLabMergeRequest | null;
        if (!readback || readback.iid !== mr.iid) throw new Error("CHANGE_REQUEST_RECONCILIATION_REQUIRED");
        mr = readback;
      }
      return this.frozenResult(input, mr, batchId);
    }

    if (response.status === 409 || !mr?.iid || !mr.web_url) {
      const query = new URLSearchParams({
        state: "all",
        source_branch: input.headBranch,
        target_branch: input.baseBranch,
      });
      response = await requestWithUnknownOutcome(() =>
        this.request(`${mrUrl}?${query.toString()}`, token, { method: "GET" }),
      );
      if (!response.ok) throw new Error("CHANGE_REQUEST_CREATE_FAILED");
      const rows = (await response.json().catch(() => [])) as GitLabMergeRequest[];
      mr = rows[0];
      if (mr && mr.state === "closed" && !mr.merged_at && mr.iid) {
        const mergeRequestIid = mr.iid;
        const reopened = await requestWithUnknownOutcome(() =>
          this.request(`${mrUrl}/${mergeRequestIid}`, token, {
            method: "PUT",
            body: JSON.stringify({ state_event: "reopen" }),
          }),
        );
        if (!reopened.ok) throw new Error("CHANGE_REQUEST_CREATE_FAILED");
        mr = (await reopened.json().catch(() => undefined)) as GitLabMergeRequest | undefined;
      }
    }

    if (!mr || !mr.iid || !mr.web_url) {
      throw new Error(postAccepted ? "CHANGE_REQUEST_OUTCOME_UNKNOWN" : "CHANGE_REQUEST_CREATE_FAILED");
    }
    if (!mr.sha || !mr.target_branch) {
      const mergeRequestIid = mr.iid;
      const detail = await requestWithUnknownOutcome(() =>
        this.request(`${mrUrl}/${mergeRequestIid}`, token, { method: "GET" }),
      );
      if (!detail.ok) throw new Error("CHANGE_REQUEST_CREATE_FAILED");
      mr = (await detail.json().catch(() => undefined)) as GitLabMergeRequest | undefined;
    }
    if (!mr) throw new Error("CHANGE_REQUEST_RESPONSE_INVALID");
    return this.result(input, mr);
  }
}

export function createHubGitLabPipelineStatusProvider(
  repositoryUrl: string,
  instanceOrigin: string,
  apiToken: string,
  fetchImpl: FetchLike = fetch,
  requestTimeoutMs = 10_000,
  explicitProvider?: "github" | "gitlab",
  originOverride?: string,
): { getLatestForCommit(commitSha: string, branchName: string): Promise<GitLabPipelineStatus | null> } {
  const allowedOrigin = new URL(required(instanceOrigin, "GITLAB_INSTANCE_ORIGIN_INVALID")).origin;
  let target: RepositoryTarget;
  try {
    if (changeRequestProviderIdForRepositoryUrl(repositoryUrl, explicitProvider) !== "gitlab") throw new Error();
    target = parseRepositoryTarget(repositoryUrl, originOverride);
  } catch {
    throw new Error("CHANGE_REQUEST_TARGET_MISMATCH");
  }
  if (target.origin !== allowedOrigin) throw new Error("CHANGE_REQUEST_TARGET_MISMATCH");
  const token = required(apiToken, "CHANGE_REQUEST_CREDENTIAL_UNAVAILABLE");
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 60_000) {
    throw new Error("GITLAB_PIPELINE_STATUS_TIMEOUT_INVALID");
  }
  return {
    async getLatestForCommit(commitSha: string, branchName: string): Promise<GitLabPipelineStatus | null> {
      if (!/^[a-f0-9]{40}([a-f0-9]{24})?$/i.test(commitSha)) throw new Error("GITLAB_PIPELINE_COMMIT_INVALID");
      const branch = required(branchName, "GITLAB_PIPELINE_REF_INVALID");
      const query = new URLSearchParams({ sha: commitSha, ref: branch, order_by: "id", sort: "desc", per_page: "100" });
      let response: Response;
      try {
        response = await fetchImpl(
          `${target.origin}/api/v4/projects/${encodeURIComponent(target.projectPath)}/pipelines?${query.toString()}`,
          {
            method: "GET",
            headers: { "private-token": token, accept: "application/json" },
            signal: AbortSignal.timeout(requestTimeoutMs),
            redirect: "error",
          },
        );
      } catch {
        throw new Error("GITLAB_PIPELINE_STATUS_READ_FAILED");
      }
      if (!response.ok) throw new Error("GITLAB_PIPELINE_STATUS_READ_FAILED");
      const payload: unknown = await response.json().catch(() => undefined);
      if (!Array.isArray(payload) || payload.length > 100) throw new Error("GITLAB_PIPELINE_RESPONSE_INVALID");
      const pipelines = payload.map((entry): GitLabPipelineStatus => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          throw new Error("GITLAB_PIPELINE_RESPONSE_INVALID");
        }
        const row = entry as Record<string, unknown>;
        const createdAt = row.created_at;
        if (
          !Number.isSafeInteger(row.id) ||
          (row.id as number) <= 0 ||
          typeof row.sha !== "string" ||
          !/^[a-f0-9]{40}([a-f0-9]{24})?$/i.test(row.sha) ||
          row.sha.toLowerCase() !== commitSha.toLowerCase() ||
          row.ref !== branch ||
          typeof row.status !== "string" ||
          ![
            "created",
            "waiting_for_resource",
            "preparing",
            "pending",
            "running",
            "success",
            "failed",
            "canceled",
            "skipped",
            "manual",
            "scheduled",
          ].includes(row.status) ||
          (createdAt !== undefined && createdAt !== null && typeof createdAt !== "string")
        ) {
          throw new Error("GITLAB_PIPELINE_RESPONSE_INVALID");
        }
        return {
          id: row.id as number,
          sha: row.sha,
          ref: row.ref,
          status: row.status,
          createdAt: typeof createdAt === "string" ? createdAt : null,
        };
      });
      return pipelines.sort((a, b) => b.id - a.id)[0] ?? null;
    },
  };
}

export function createHubGitLabChangeRequestProvider(
  repositoryUrl: string,
  instanceOrigin: string,
  apiToken: string,
  fetchImpl: FetchLike = fetch,
  requestTimeoutMs = 10_000,
  explicitProvider?: "github" | "gitlab",
  originOverride?: string,
): GitLabChangeRequestProvider {
  const allowedOrigin = new URL(required(instanceOrigin, "GITLAB_INSTANCE_ORIGIN_INVALID")).origin;
  let repositoryOrigin: string;
  try {
    if (changeRequestProviderIdForRepositoryUrl(repositoryUrl, explicitProvider) !== "gitlab") {
      throw new Error("CHANGE_REQUEST_TARGET_MISMATCH");
    }
    repositoryOrigin = changeRequestRepositoryOriginForUrl(repositoryUrl, originOverride);
  } catch {
    throw new Error("CHANGE_REQUEST_TARGET_MISMATCH");
  }
  if (repositoryOrigin !== allowedOrigin) throw new Error("CHANGE_REQUEST_TARGET_MISMATCH");
  return new GitLabChangeRequestProvider(
    repositoryUrl,
    required(apiToken, "CHANGE_REQUEST_CREDENTIAL_UNAVAILABLE"),
    fetchImpl,
    requestTimeoutMs,
    explicitProvider,
    originOverride,
  );
}

export function createGitChangeRequestProvider(
  repositoryUrl: string,
  credentials: CredentialMap,
  fetchImpl: FetchLike = fetch,
  explicitProvider?: "github" | "gitlab",
): ChangeRequestProvider {
  const provider = changeRequestProviderIdForRepositoryUrl(repositoryUrl, explicitProvider);
  if (provider === "gitlab") throw new Error("GITLAB_CHANGE_REQUEST_MUST_RUN_IN_HUB");
  return new GitHubChangeRequestProvider(repositoryUrl, credentials, fetchImpl, explicitProvider);
}
