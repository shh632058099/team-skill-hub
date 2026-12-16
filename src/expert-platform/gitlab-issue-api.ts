export interface GitLabIssueApiIssue {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  description: string | null;
  state: "opened" | "closed" | string;
  web_url: string;
  updated_at: string;
  labels: string[];
}

export interface GitLabIssueApiNote {
  id: number;
  body: string;
  system?: boolean;
  author?: { id?: number; username?: string; name?: string };
  created_at?: string;
  updated_at?: string;
}

export type GitLabIssueApiErrorKind = "authorization" | "not_found" | "retryable" | "permanent" | "invalid_response";

export class GitLabIssueApiError extends Error {
  constructor(
    readonly kind: GitLabIssueApiErrorKind,
    readonly status: number | null,
    message = "GitLab Issue API request failed",
  ) {
    super(message);
    this.name = "GitLabIssueApiError";
  }
}

export interface GitLabIssueApiOptions {
  origin: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function normalizeOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("GITLAB_ISSUE_API_INVALID_ORIGIN");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("GITLAB_ISSUE_API_INVALID_ORIGIN");
  }
  return url.origin;
}

function assertIds(projectId: number, issueIid: number): void {
  if (!Number.isSafeInteger(projectId) || projectId <= 0 || !Number.isSafeInteger(issueIid) || issueIid <= 0) {
    throw new Error("GITLAB_ISSUE_API_INVALID_ID");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIssue(value: unknown): GitLabIssueApiIssue {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.id) ||
    !Number.isSafeInteger(value.iid) ||
    !Number.isSafeInteger(value.project_id) ||
    typeof value.title !== "string" ||
    !(typeof value.description === "string" || value.description === null) ||
    typeof value.state !== "string" ||
    typeof value.web_url !== "string" ||
    typeof value.updated_at !== "string" ||
    !Array.isArray(value.labels) ||
    !value.labels.every((label) => typeof label === "string")
  ) {
    throw new GitLabIssueApiError("invalid_response", null, "GitLab returned an invalid Issue response");
  }
  return value as unknown as GitLabIssueApiIssue;
}

function parseNote(value: unknown): GitLabIssueApiNote {
  if (!isRecord(value) || !Number.isSafeInteger(value.id) || typeof value.body !== "string") {
    throw new GitLabIssueApiError("invalid_response", null, "GitLab returned an invalid Note response");
  }
  return value as unknown as GitLabIssueApiNote;
}

export class GitLabIssueApi {
  readonly origin: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitLabIssueApiOptions) {
    this.origin = normalizeOrigin(options.origin);
    if (!options.token.trim()) throw new Error("GITLAB_ISSUE_API_TOKEN_REQUIRED");
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 120_000) {
      throw new Error("GITLAB_ISSUE_API_INVALID_TIMEOUT");
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async getIssue(projectId: number, issueIid: number): Promise<GitLabIssueApiIssue> {
    assertIds(projectId, issueIid);
    return parseIssue(await this.request(`/projects/${projectId}/issues/${issueIid}`, { method: "GET" }));
  }

  async createNote(projectId: number, issueIid: number, body: string): Promise<GitLabIssueApiNote> {
    assertIds(projectId, issueIid);
    if (!body.trim() || body.length > 1_000_000) throw new Error("GITLAB_ISSUE_API_INVALID_NOTE");
    return parseNote(
      await this.request(`/projects/${projectId}/issues/${issueIid}/notes`, {
        method: "POST",
        body: JSON.stringify({ body }),
      }),
    );
  }

  async listNotes(projectId: number, issueIid: number): Promise<GitLabIssueApiNote[]> {
    assertIds(projectId, issueIid);
    const notes: GitLabIssueApiNote[] = [];
    for (let page = 1; page <= 100; page += 1) {
      const response = await this.requestWithHeaders(
        `/projects/${projectId}/issues/${issueIid}/notes?per_page=100&page=${page}`,
        { method: "GET" },
      );
      if (!Array.isArray(response.body)) {
        throw new GitLabIssueApiError("invalid_response", null, "GitLab returned an invalid Notes response");
      }
      notes.push(...response.body.map(parseNote));
      const nextPage = response.headers.get("x-next-page");
      if (nextPage) {
        const parsed = Number(nextPage);
        if (!Number.isSafeInteger(parsed) || parsed <= page) {
          throw new GitLabIssueApiError("invalid_response", null, "GitLab returned invalid Notes pagination");
        }
        page = parsed - 1;
      } else if (response.body.length < 100) {
        return notes;
      }
    }
    throw new GitLabIssueApiError("permanent", null, "GitLab Notes pagination exceeded safety limit");
  }

  async updateLabels(projectId: number, issueIid: number, labels: readonly string[]): Promise<GitLabIssueApiIssue> {
    assertIds(projectId, issueIid);
    if (labels.some((label) => !label.trim() || label.includes(",")))
      throw new Error("GITLAB_ISSUE_API_INVALID_LABELS");
    return parseIssue(
      await this.request(`/projects/${projectId}/issues/${issueIid}`, {
        method: "PUT",
        body: JSON.stringify({ labels: labels.join(",") }),
      }),
    );
  }

  private async request(path: string, init: RequestInit): Promise<unknown> {
    return (await this.requestWithHeaders(path, init)).body;
  }

  private async requestWithHeaders(path: string, init: RequestInit): Promise<{ body: unknown; headers: Headers }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.origin}/api/v4${path}`, {
        ...init,
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "PRIVATE-TOKEN": this.token,
          ...init.headers,
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        const kind: GitLabIssueApiErrorKind =
          response.status === 401 || response.status === 403
            ? "authorization"
            : response.status === 404
              ? "not_found"
              : response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500
                ? "retryable"
                : "permanent";
        throw new GitLabIssueApiError(kind, response.status);
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new GitLabIssueApiError("invalid_response", response.status, "GitLab returned invalid JSON");
      }
      return { body, headers: response.headers };
    } catch (error) {
      if (error instanceof GitLabIssueApiError) throw error;
      throw new GitLabIssueApiError(
        "retryable",
        null,
        error instanceof Error && error.name === "AbortError"
          ? "GitLab Issue API timed out"
          : "GitLab Issue API transport failed",
      );
    } finally {
      clearTimeout(timeout);
    }
  }
}
