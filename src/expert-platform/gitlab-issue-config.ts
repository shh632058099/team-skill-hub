import type { GitLabIssueProjectMapping } from "./gitlab-issue-types.js";
import type { ExpertStore, GitRepositoryProvider } from "./expert-store.js";
import {
  changeRequestProviderIdForRepositoryUrl,
  changeRequestRepositoryOriginForUrl,
} from "./git-change-request-provider.js";

export type GitLabIssueRepositoryTarget = { url: string; provider?: GitRepositoryProvider };
export type GitLabIssueRepositoryResolver = (mapping: GitLabIssueProjectMapping) => string | GitLabIssueRepositoryTarget;

export function resolveGitLabIssueRepository(
  experts: Pick<ExpertStore, "getDeployment"> | undefined,
  mapping: GitLabIssueProjectMapping,
): GitLabIssueRepositoryTarget {
  if (!mapping.deploymentId || !mapping.repositoryId) throw new Error("repository_mapping_missing");
  if (!experts) throw new Error("repository_deployment_missing");
  let deployment: ReturnType<ExpertStore["getDeployment"]>;
  try {
    deployment = experts.getDeployment(mapping.deploymentId);
  } catch {
    throw new Error("repository_deployment_missing");
  }
  if (!deployment.active) throw new Error("repository_deployment_inactive");
  if (deployment.expertId !== mapping.expertId) throw new Error("repository_deployment_expert_mismatch");
  if (!deployment.repositoryIds.includes(mapping.repositoryId)) {
    throw new Error("repository_mapping_repository_missing");
  }
  const matches = (deployment.repositories ?? []).filter(
    (repository) => repository.id === mapping.repositoryId && Boolean(repository.url.trim()),
  );
  if (matches.length !== 1) throw new Error("repository_mapping_repository_missing");
  const repo = matches[0]!;
  return {
    url: repo.url,
    ...(repo.provider ? { provider: repo.provider } : {}),
  };
}

export function resolveGitLabIssueRepositoryUrl(
  experts: Pick<ExpertStore, "getDeployment"> | undefined,
  mapping: GitLabIssueProjectMapping,
): string {
  return resolveGitLabIssueRepository(experts, mapping).url;
}

export interface GitLabIssueConfiguredProject {
  instanceUrl: string;
  mapping: GitLabIssueProjectMapping;
  apiToken: string;
}

export interface GitLabIssuePublicProjectConfig {
  projectId: number;
  triggerLabel: string;
  principalId: string;
  scope: string;
  expertId: string;
  deploymentId?: string;
  repositoryId?: string;
  workspaceMutationAuthorization?: "allowed" | "forbidden";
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

function parseProject(value: unknown, env: NodeJS.ProcessEnv): Omit<GitLabIssueConfiguredProject, "instanceUrl"> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("GITLAB_ISSUE_MAPPING_INVALID");
  const input = value as Record<string, unknown>;
  const projectId = input.projectId;
  const triggerLabel = text(input.triggerLabel ?? "skillhub-run", 255);
  const principalId = text(input.principalId, 200);
  const scope = text(input.scope, 200);
  const expertId = text(input.expertId, 200);
  const deploymentId = text(input.deploymentId, 200);
  const repositoryId = text(input.repositoryId, 200);
  const workspaceMutationAuthorization = input.workspaceMutationAuthorization;
  if (
    workspaceMutationAuthorization !== undefined &&
    workspaceMutationAuthorization !== "allowed" &&
    workspaceMutationAuthorization !== "forbidden"
  ) {
    throw new Error("GITLAB_ISSUE_MAPPING_INVALID");
  }
  if (!deploymentId || !repositoryId) throw new Error("repository_mapping_missing");
  if (
    !Number.isSafeInteger(projectId) ||
    Number(projectId) <= 0 ||
    !triggerLabel ||
    !principalId ||
    !scope ||
    !expertId ||
    managedStatusLabels.has(triggerLabel)
  )
    throw new Error("GITLAB_ISSUE_MAPPING_INVALID");
  const apiToken = env.GITLAB_TOKEN?.trim() ?? "";
  return {
    mapping: {
      projectId: Number(projectId),
      triggerLabel,
      principalId,
      scope,
      expertId,
      deploymentId,
      repositoryId,
      workspaceMutationAuthorization,
      ...(Number.isSafeInteger(input.priority) ? { priority: Number(input.priority) } : {}),
    },
    apiToken,
  };
}

export function loadGitLabIssueIntegrationConfig(
  env: NodeJS.ProcessEnv,
  resolveRepositoryUrl: GitLabIssueRepositoryResolver,
): GitLabIssueIntegrationConfig {
  const warnings: string[] = [];
  let configurationValid = true;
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
    configurationValid = false;
  } else {
    for (const value of rawMappings) {
      let parsed: Omit<GitLabIssueConfiguredProject, "instanceUrl">;
      try {
        parsed = parseProject(value, env);
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        warnings.push(code === "repository_mapping_missing" ? code : "invalid_project_mapping");
        configurationValid = false;
        continue;
      }
      let repositoryUrl: string;
      let repositoryProvider: GitRepositoryProvider | undefined;
      try {
        const resolved = resolveRepositoryUrl(parsed.mapping);
        if (typeof resolved === "string") {
          repositoryUrl = resolved;
        } else {
          repositoryUrl = resolved.url;
          repositoryProvider = resolved.provider;
        }
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        const knownCodes = new Set([
          "repository_deployment_missing",
          "repository_deployment_inactive",
          "repository_deployment_expert_mismatch",
          "repository_mapping_repository_missing",
        ]);
        warnings.push(knownCodes.has(code) ? code : "repository_mapping_unresolved");
        configurationValid = false;
        continue;
      }
      let instanceUrl: string;
      try {
        if (changeRequestProviderIdForRepositoryUrl(repositoryUrl, repositoryProvider) !== "gitlab") {
          throw new Error("repository_url_not_gitlab");
        }
        const origin = changeRequestRepositoryOriginForUrl(repositoryUrl);
        const normalizedOrigin = normalizeOrigin(origin);
        if (!normalizedOrigin) throw new Error("repository_url_invalid");
        instanceUrl = normalizedOrigin;
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        warnings.push(code === "repository_url_not_gitlab" ? code : "repository_url_invalid");
        configurationValid = false;
        continue;
      }
      projects.push({ ...parsed, instanceUrl });
    }
  }
  const seen = new Set<number>();
  for (const project of projects) {
    if (seen.has(project.mapping.projectId)) {
      warnings.push("duplicate_project_mapping");
      configurationValid = false;
    }
    seen.add(project.mapping.projectId);
  }
  const origins = new Set(projects.map((project) => project.instanceUrl));
  if (origins.size > 1) {
    warnings.push("multiple_gitlab_instance_origins");
    configurationValid = false;
  }
  if (Array.isArray(rawMappings) && projects.length !== rawMappings.length) configurationValid = false;
  const instanceUrl = configurationValid && origins.size === 1 ? [...origins][0]! : "";
  if (projects.some((project) => !project.apiToken)) warnings.push("api_token_missing");
  if (projects.some((project) => project.apiToken && project.apiToken === webhookToken)) {
    warnings.push("webhook_api_token_must_differ");
  }
  if (projects.length > 0 && !webhookToken) warnings.push("webhook_token_missing");
  const unique = [...new Set(warnings)];
  const enabled =
    projects.length > 0 &&
    projects.every((project) => Boolean(project.apiToken)) &&
    Boolean(webhookToken) &&
    Boolean(instanceUrl) &&
    configurationValid &&
    !unique.includes("webhook_api_token_must_differ");
  return {
    enabled,
    instanceUrl,
    webhookToken,
    projects,
    warnings: unique,
    toPublicConfig() {
      return {
        enabled,
        instanceUrl: instanceUrl || null,
        webhookTokenConfigured: Boolean(webhookToken),
        projects: projects.map(({ mapping, apiToken }) => ({
          projectId: mapping.projectId,
          triggerLabel: mapping.triggerLabel,
          principalId: mapping.principalId,
          scope: mapping.scope,
          expertId: mapping.expertId,
          ...(mapping.deploymentId ? { deploymentId: mapping.deploymentId } : {}),
          ...(mapping.repositoryId ? { repositoryId: mapping.repositoryId } : {}),
          ...(mapping.workspaceMutationAuthorization === undefined
            ? {}
            : { workspaceMutationAuthorization: mapping.workspaceMutationAuthorization }),
          credentialConfigured: Boolean(apiToken),
        })),
        warnings: unique,
      };
    },
  };
}
