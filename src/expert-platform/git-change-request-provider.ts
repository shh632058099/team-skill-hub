import type {
  ChangeRequestProvider,
  ChangeRequestResult,
  CreateChangeRequestInput,
} from "./change-request-provider.js";
import type { GitCredentialConfig } from "./repository-workspace.js";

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
};

function required(value: string, code: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(code);
  return normalized;
}

function parseRepositoryTarget(repositoryUrl: string): RepositoryTarget {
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
  return { origin, host: host.toLowerCase(), projectPath };
}

function providerForTarget(target: RepositoryTarget): "github" | "gitlab" {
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
): void {
  const expectedProvider = providerForTarget(target);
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

export function changeRequestProviderIdForRepositoryUrl(repositoryUrl: string): "github" | "gitlab" {
  return providerForTarget(parseRepositoryTarget(repositoryUrl));
}

export function changeRequestRepositoryOriginForUrl(repositoryUrl: string): string {
  return parseRepositoryTarget(repositoryUrl).origin;
}

export function assertChangeRequestResultMatchesRepository(
  repositoryUrl: string,
  result: Pick<ChangeRequestResult, "provider" | "externalId" | "url">,
): void {
  assertChangeRequestResultMatchesTarget(parseRepositoryTarget(repositoryUrl), result);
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

function assertIdentity(input: CreateChangeRequestInput, result: ChangeRequestResult): void {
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
    assertChangeRequestResultMatchesTarget(this.target, result);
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
  ) {
    this.target = parseRepositoryTarget(repositoryUrl);
    this.apiToken = required(apiToken, "CHANGE_REQUEST_CREDENTIAL_UNAVAILABLE");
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

  private result(input: CreateChangeRequestInput, mr: GitLabMergeRequest): ChangeRequestResult {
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
    assertChangeRequestResultMatchesTarget(this.target, result);
    return result;
  }

  async create(input: CreateChangeRequestInput): Promise<ChangeRequestResult> {
    const token = this.apiToken;
    const project = encodeURIComponent(this.target.projectPath);
    const mrUrl = `${this.target.origin}/api/v4/projects/${project}/merge_requests`;
    let response = await requestWithUnknownOutcome(() =>
      this.request(mrUrl, token, {
        method: "POST",
        body: JSON.stringify({
          source_branch: input.headBranch,
          target_branch: input.baseBranch,
          title: input.title,
          description: input.body,
        }),
      }),
    );
    const postAccepted = response.ok;
    let mr: GitLabMergeRequest | undefined;
    if (response.ok) mr = (await response.json().catch(() => undefined)) as GitLabMergeRequest | undefined;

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

export function createHubGitLabChangeRequestProvider(
  repositoryUrl: string,
  instanceOrigin: string,
  apiToken: string,
  fetchImpl: FetchLike = fetch,
): ChangeRequestProvider {
  const allowedOrigin = new URL(required(instanceOrigin, "GITLAB_INSTANCE_ORIGIN_INVALID")).origin;
  let repositoryOrigin: string;
  try {
    if (changeRequestProviderIdForRepositoryUrl(repositoryUrl) !== "gitlab") {
      throw new Error("CHANGE_REQUEST_TARGET_MISMATCH");
    }
    repositoryOrigin = changeRequestRepositoryOriginForUrl(repositoryUrl);
  } catch {
    throw new Error("CHANGE_REQUEST_TARGET_MISMATCH");
  }
  if (repositoryOrigin !== allowedOrigin) throw new Error("CHANGE_REQUEST_TARGET_MISMATCH");
  return new GitLabChangeRequestProvider(
    repositoryUrl,
    required(apiToken, "CHANGE_REQUEST_CREDENTIAL_UNAVAILABLE"),
    fetchImpl,
  );
}

export function createGitChangeRequestProvider(
  repositoryUrl: string,
  credentials: CredentialMap,
  fetchImpl: FetchLike = fetch,
): ChangeRequestProvider {
  const provider = changeRequestProviderIdForRepositoryUrl(repositoryUrl);
  if (provider === "gitlab") throw new Error("GITLAB_CHANGE_REQUEST_MUST_RUN_IN_HUB");
  return new GitHubChangeRequestProvider(repositoryUrl, credentials, fetchImpl);
}
