export interface GitLabIssueLabel {
  id?: number;
  title: string;
  color?: string;
  project_id?: number;
}

export interface GitLabIssueProject {
  id: number;
  name?: string;
  path_with_namespace?: string;
  web_url: string;
  default_branch?: string;
}

export interface GitLabIssueAttributes {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  description?: string | null;
  state: "opened" | "closed" | string;
  action?: "open" | "update" | "close" | "reopen" | string;
  updated_at: string;
  url?: string;
  web_url?: string;
  labels?: GitLabIssueLabel[];
}

/** Minimal Issue Hook payload fields used by GitLab CE 11.11.8. */
export interface GitLabIssueHookPayload {
  object_kind: "issue" | string;
  project: GitLabIssueProject;
  object_attributes: GitLabIssueAttributes;
  event_type?: string;
  labels?: GitLabIssueLabel[];
  changes?: Record<string, unknown>;
  repository?: Record<string, unknown>;
  user?: { id?: number; name?: string; username?: string; avatar_url?: string };
}

export interface GitLabIssueProjectMapping {
  projectId: number;
  triggerLabel: string;
  /** Hub-owned execution identity; never populated from webhook user fields. */
  principalId: string;
  scope: string;
  expertId: string;
  deploymentId?: string;
  repositoryId?: string;
  workspaceMutationAuthorization?: "allowed" | "forbidden";
  priority?: number;
}

export interface GitLabIssueAdapterContext {
  instanceUrl: string;
  mapping: GitLabIssueProjectMapping;
}

export type GitLabIssueAdapterInput = GitLabIssueHookPayload;
