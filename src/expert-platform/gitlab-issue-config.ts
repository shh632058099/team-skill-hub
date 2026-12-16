import type { GitLabIssueProjectMapping } from "./gitlab-issue-types.js";

export interface GitLabIssueConfiguredProject {
  instanceUrl: string;
  mapping: GitLabIssueProjectMapping;
  credentialRef: string;
  apiToken: string;
}

export interface GitLabIssuePublicProjectConfig {
  projectId: number;
  triggerLabel: string;
  principalId: string;
  scope: string;
  expertId: string;
  workflowId: string;
  deploymentId?: string;
  repositoryId?: string;
  credentialConfigured: boolean;
}

export interface GitLabIssueIntegrationPublicConfig {
  enabled: boolean;
  instanceUrl: string | null;
  webhookTokenConfigured: boolean;
  projects: GitLabIssuePublicProjectConfig[];
  warnings: string[];
}

export interface GitLabIssueIntegrationConfig {
  enabled: boolean;
  instanceUrl: string;
  webhookToken: string;
  projects: GitLabIssueConfiguredProject[];
  warnings: string[];
  toPublicConfig(): GitLabIssueIntegrationPublicConfig;
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized && normalized.length <= max ? normalized : null;
}

function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      return null;
    return url.origin;
  } catch {
    return null;
  }
}

const managedStatusLabels = new Set([
  "skillhub-queued",
  "skillhub-running",
  "skillhub-blocked",
  "skillhub-review",
  "skillhub-completed",
  "skillhub-failed",
  "skillhub-cancelled",
]);

function parseProject(value: unknown, instanceUrl: string, env: NodeJS.ProcessEnv): GitLabIssueConfiguredProject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("GITLAB_ISSUE_MAPPING_INVALID");
  const input = value as Record<string, unknown>;
  const projectId = input.projectId;
  const triggerLabel = text(input.triggerLabel ?? "skillhub-run", 255);
  const principalId = text(input.principalId, 200);
  const scope = text(input.scope, 200);
  const expertId = text(input.expertId, 200);
  const workflowId = text(input.workflowId, 200);
  const credentialRef = text(input.credentialRef ?? "GITLAB_ISSUE_API_TOKEN", 128);
  if (
    !Number.isSafeInteger(projectId) ||
    Number(projectId) <= 0 ||
    !triggerLabel ||
    !principalId ||
    !scope ||
    !expertId ||
    !workflowId ||
    !credentialRef ||
    !/^[A-Z_][A-Z0-9_]*$/.test(credentialRef) ||
    credentialRef === "GITLAB_ISSUE_WEBHOOK_TOKEN" ||
    managedStatusLabels.has(triggerLabel)
  )
    throw new Error("GITLAB_ISSUE_MAPPING_INVALID");
  const apiToken = env[credentialRef]?.trim() ?? "";
  return {
    instanceUrl,
    mapping: {
      projectId: Number(projectId),
      triggerLabel,
      principalId,
      scope,
      expertId,
      workflowId,
      ...(text(input.deploymentId, 200) ? { deploymentId: text(input.deploymentId, 200)! } : {}),
      ...(text(input.repositoryId, 200) ? { repositoryId: text(input.repositoryId, 200)! } : {}),
      ...(Number.isSafeInteger(input.priority) ? { priority: Number(input.priority) } : {}),
    },
    credentialRef,
    apiToken,
  };
}

export function loadGitLabIssueIntegrationConfig(env: NodeJS.ProcessEnv): GitLabIssueIntegrationConfig {
  const warnings: string[] = [];
  const configuredOrigin = text(env.GITLAB_ISSUE_INSTANCE_URL ?? env.GITLAB_INSTANCE_URL, 2048);
  const instanceUrl = configuredOrigin ? normalizeOrigin(configuredOrigin) : null;
  if (configuredOrigin && !instanceUrl) warnings.push("invalid_instance_url");
  // Issue Hook authentication is intentionally separate from repository-sync webhooks.
  const webhookToken = env.GITLAB_ISSUE_WEBHOOK_TOKEN?.trim() ?? "";
  let rawMappings: unknown = [];
  if (env.GITLAB_ISSUE_PROJECT_MAPPINGS?.trim()) {
    try {
      rawMappings = JSON.parse(env.GITLAB_ISSUE_PROJECT_MAPPINGS);
    } catch {
      warnings.push("invalid_project_mappings_json");
      rawMappings = [];
    }
  }
  const projects: GitLabIssueConfiguredProject[] = [];
  if (!Array.isArray(rawMappings)) {
    warnings.push("project_mappings_must_be_array");
  } else if (rawMappings.length > 0 && !instanceUrl) {
    warnings.push("instance_url_missing");
  } else if (instanceUrl) {
    for (const value of rawMappings) {
      try {
        projects.push(parseProject(value, instanceUrl, env));
      } catch {
        warnings.push("invalid_project_mapping");
      }
    }
  }
  const seen = new Set<number>();
  for (const project of projects) {
    if (seen.has(project.mapping.projectId)) warnings.push("duplicate_project_mapping");
    seen.add(project.mapping.projectId);
  }
  if (projects.some((project) => !project.apiToken)) warnings.push("api_token_missing");
  if (projects.some((project) => project.apiToken && project.apiToken === webhookToken)) {
    warnings.push("webhook_api_token_must_differ");
  }
  if (projects.length > 0 && !webhookToken) warnings.push("webhook_token_missing");
  if (projects.length > 0 && !instanceUrl) warnings.push("instance_url_missing");
  const unique = [...new Set(warnings)];
  const enabled =
    projects.length > 0 &&
    projects.every((project) => Boolean(project.apiToken)) &&
    Boolean(webhookToken) &&
    Boolean(instanceUrl) &&
    !unique.some(
      (warning) =>
        warning.startsWith("invalid_") ||
        warning.startsWith("duplicate_") ||
        warning === "project_mappings_must_be_array" ||
        warning === "webhook_api_token_must_differ",
    );
  return {
    enabled,
    instanceUrl: instanceUrl ?? "",
    webhookToken,
    projects,
    warnings: unique,
    toPublicConfig() {
      return {
        enabled,
        instanceUrl: instanceUrl ?? null,
        webhookTokenConfigured: Boolean(webhookToken),
        projects: projects.map(({ mapping, apiToken }) => ({
          projectId: mapping.projectId,
          triggerLabel: mapping.triggerLabel,
          principalId: mapping.principalId,
          scope: mapping.scope,
          expertId: mapping.expertId,
          workflowId: mapping.workflowId,
          ...(mapping.deploymentId ? { deploymentId: mapping.deploymentId } : {}),
          ...(mapping.repositoryId ? { repositoryId: mapping.repositoryId } : {}),
          credentialConfigured: Boolean(apiToken),
        })),
        warnings: unique,
      };
    },
  };
}
