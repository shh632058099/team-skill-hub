import type { ExpertStore } from "./expert-store.js";
import {
  changeRequestProviderIdForRepositoryUrl,
  changeRequestRepositoryOriginForUrl,
} from "./git-change-request-provider.js";

export interface GitLabChangeRequestConfig {
  enabled: boolean;
  instanceOrigin: string;
  originOverride?: string;
  apiToken: string;
  explicitGitLabRepositoryUrls: string[];
  warnings: string[];
}

type GitLabChangeRequestRepositoryStore = Pick<ExpertStore, "listDeployments">;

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
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * GitLab MR creation is a Hub capability independent of the optional Issue
 * integration. Its target origin is derived only from active deployment
 * repositories explicitly granted create-change-request permission.
 *
 * The current Hub credential model supports one GitLab API token, so mixed
 * GitLab origins fail closed rather than risking sending that token to the
 * wrong instance.
 */
export function loadGitLabChangeRequestConfig(
  experts: GitLabChangeRequestRepositoryStore | undefined,
  env: NodeJS.ProcessEnv,
  enabledIssueIntegrationOrigin?: string,
): GitLabChangeRequestConfig {
  const warnings: string[] = [];
  const apiToken = env.GITLAB_TOKEN?.trim() ?? "";
  if (!apiToken) warnings.push("api_token_missing");
  if (!experts) warnings.push("expert_store_unavailable");

  const rawOriginOverride = env.GITLAB_CR_ORIGIN?.trim() ?? "";
  let originOverride: string | undefined;
  if (rawOriginOverride) {
    const normalized = normalizeOrigin(rawOriginOverride);
    if (normalized) originOverride = normalized;
    else warnings.push("gitlab_cr_origin_invalid");
  }

  const origins = new Set<string>();
  const explicitGitLabRepositoryUrls = new Set<string>();
  let configurationValid = Boolean(experts);

  if (experts) {
    for (const deployment of experts.listDeployments()) {
      if (!deployment.active) continue;

      for (const repositoryId of deployment.repositoryIds) {
        const matches = (deployment.repositories ?? []).filter((repository) => repository.id === repositoryId);
        if (matches.length === 0) continue;

        const canCreateChangeRequest = matches.some((repository) =>
          repository.publicationPolicy?.permissions.includes("create-change-request"),
        );
        if (!canCreateChangeRequest) continue;

        if (matches.length !== 1) {
          warnings.push("repository_mapping_ambiguous");
          configurationValid = false;
          continue;
        }

        const repository = matches[0]!;
        let provider: "github" | "gitlab";
        try {
          provider = changeRequestProviderIdForRepositoryUrl(repository.url, repository.provider);
        } catch (error) {
          const code = error instanceof Error ? error.message : "";
          if (code === "CHANGE_REQUEST_PROVIDER_UNSUPPORTED") {
            warnings.push("repository_provider_unsupported");
            continue;
          }
          warnings.push("repository_url_invalid");
          configurationValid = false;
          continue;
        }
        if (provider !== "gitlab") continue;
        if (repository.provider === "gitlab") {
          explicitGitLabRepositoryUrls.add(repository.url.trim());
        }

        try {
          const origin = normalizeOrigin(changeRequestRepositoryOriginForUrl(repository.url, originOverride));
          if (!origin) throw new Error("repository_url_invalid");
          origins.add(origin);
        } catch {
          warnings.push("repository_url_invalid");
          configurationValid = false;
        }
      }
    }
  }

  if (origins.size === 0) warnings.push("gitlab_change_request_repository_missing");
  if (origins.size > 1) {
    warnings.push("multiple_gitlab_instance_origins");
    configurationValid = false;
  }
  if (enabledIssueIntegrationOrigin && origins.size === 1) {
    const issueOrigin = normalizeOrigin(enabledIssueIntegrationOrigin);
    if (!issueOrigin || issueOrigin !== [...origins][0]) {
      warnings.push("issue_mr_origin_mismatch");
      configurationValid = false;
    }
  }

  const instanceOrigin = configurationValid && origins.size === 1 ? [...origins][0]! : "";
  const uniqueWarnings = [...new Set(warnings)];
  return {
    enabled: Boolean(apiToken) && Boolean(instanceOrigin) && configurationValid,
    instanceOrigin,
    ...(originOverride ? { originOverride } : {}),
    apiToken,
    explicitGitLabRepositoryUrls: [...explicitGitLabRepositoryUrls],
    warnings: uniqueWarnings,
  };
}
