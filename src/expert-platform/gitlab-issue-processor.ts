import { GitLabIssueApi, GitLabIssueApiError, type GitLabIssueApiIssue } from "./gitlab-issue-api.js";
import type { GitLabIssueIntegrationConfig } from "./gitlab-issue-config.js";
import type { GitLabIssueInbox } from "./gitlab-issue-inbox.js";
import type { GitLabIssueIngestion } from "./gitlab-issue-ingestion.js";
import type { GitLabIssueAdapterContext, GitLabIssueHookPayload } from "./gitlab-issue-types.js";

function projectPathFromIssueUrl(issueUrl: string): string {
  const url = new URL(issueUrl);
  const segments = url.pathname.split("/").filter(Boolean);
  const issueIndex = segments.lastIndexOf("issues");
  if (issueIndex <= 0 || !/^\d+$/.test(segments[issueIndex + 1] ?? "")) {
    throw new Error("GITLAB_ISSUE_API_INVALID_PROJECT_URL");
  }
  const projectSegments = segments.slice(0, issueIndex).filter((segment) => segment !== "-");
  if (projectSegments.length === 0) throw new Error("GITLAB_ISSUE_API_INVALID_PROJECT_URL");
  return projectSegments.join("/");
}

export function issueApiToHookPayload(issue: GitLabIssueApiIssue): GitLabIssueHookPayload {
  const projectPath = projectPathFromIssueUrl(issue.web_url);
  const projectName = projectPath.split("/").at(-1) ?? projectPath;
  const projectUrl = new URL(issue.web_url);
  projectUrl.pathname = `/${projectPath}`;
  projectUrl.search = "";
  projectUrl.hash = "";
  return {
    object_kind: "issue",
    project: {
      id: issue.project_id,
      name: projectName,
      path_with_namespace: projectPath,
      web_url: projectUrl.toString().replace(/\/$/, ""),
    },
    object_attributes: {
      id: issue.id,
      iid: issue.iid,
      project_id: issue.project_id,
      title: issue.title,
      description: issue.description,
      state: issue.state,
      action: "update",
      updated_at: issue.updated_at,
      url: issue.web_url,
      labels: issue.labels.map((title) => ({ title, color: "", project_id: issue.project_id })),
    },
  };
}

export class GitLabIssueEventProcessor {
  constructor(
    private readonly inbox: GitLabIssueInbox,
    private readonly ingestion: GitLabIssueIngestion,
    private readonly config: GitLabIssueIntegrationConfig,
    private readonly apiFactory: (origin: string, token: string) => GitLabIssueApi = (origin, token) =>
      new GitLabIssueApi({ origin, token }),
  ) {}

  async processNext(now = Date.now()): Promise<boolean> {
    const event = this.inbox.claimNext(now);
    if (!event) return false;
    const project = this.config.projects.find(
      (candidate) => candidate.instanceUrl === event.instanceUrl && candidate.mapping.projectId === event.projectId,
    );
    if (!project) {
      this.inbox.markIgnored(event.eventId, "project_not_mapped", now);
      return true;
    }
    try {
      const api = this.apiFactory(project.instanceUrl, project.apiToken);
      // Always fetch the latest Issue before applying an observation. Older/out-of-order
      // webhook deliveries therefore cannot regress the WorkSource state.
      const issue = await api.getIssue(event.projectId, event.issueIid);
      if (issue.id !== event.issueId || issue.project_id !== event.projectId || issue.iid !== event.issueIid) {
        throw new GitLabIssueApiError("permanent", null, "GitLab Issue identity mismatch");
      }
      const context: GitLabIssueAdapterContext = { instanceUrl: project.instanceUrl, mapping: project.mapping };
      const result = this.ingestion.handleEligibleIssue(issueApiToHookPayload(issue), context, now);
      if (result) this.inbox.markSucceeded(event.eventId, now);
      else this.inbox.markIgnored(event.eventId, "issue_not_eligible", now);
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown error";
      if (error instanceof GitLabIssueApiError && error.kind === "retryable") {
        const delay = Math.min(300_000, 1_000 * 2 ** Math.min(Math.max(event.attempts - 1, 0), 8));
        this.inbox.markRetryable(event.eventId, message, now + delay, now);
      } else {
        this.inbox.markFailed(event.eventId, message, now);
      }
    }
    return true;
  }
}
