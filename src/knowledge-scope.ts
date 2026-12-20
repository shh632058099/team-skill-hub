import type { KnowledgeMemoryScopeContext, Principal, ProjectConfig } from "./types.js";

export interface TrustedKnowledgeExecutionScope {
  expertIds?: readonly string[];
  workItemIds?: readonly string[];
}

function matchesRepositoryPattern(pattern: string, repositoryId: string): boolean {
  const escaped = pattern
    .trim()
    .toLowerCase()
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return escaped.length > 0 && new RegExp(`^${escaped}$`, "i").test(repositoryId.trim());
}

function exactIdentities(values: readonly string[] | undefined): string[] | undefined {
  if (!values?.length) return undefined;
  const normalized = [
    ...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0 && value.length <= 200)),
  ];
  return normalized.length ? normalized : undefined;
}

/**
 * Builds memory scope identities from authorization and trusted runtime data.
 * No caller-provided scope filters are accepted by this function.
 */
export function buildKnowledgeMemoryScopeContext(
  principal: Principal,
  allowedRepositoryIds: readonly string[],
  projects: readonly ProjectConfig[],
  trustedExecution?: TrustedKnowledgeExecutionScope,
): KnowledgeMemoryScopeContext {
  const repositoryIds = exactIdentities(allowedRepositoryIds) ?? [];
  const allowed = new Set(repositoryIds);
  const projectIds = projects
    .filter((project) =>
      project.repositoryPatterns.some((pattern) =>
        [...allowed].some((repositoryId) => matchesRepositoryPattern(pattern, repositoryId)),
      ),
    )
    .map((project) => project.id);
  const teamIds = exactIdentities([principal.tenantId]);
  return {
    repositoryIds,
    ...(projectIds.length ? { projectIds: [...new Set(projectIds)] } : {}),
    ...(teamIds ? { teamIds } : {}),
    ...(exactIdentities(trustedExecution?.expertIds)
      ? { expertIds: exactIdentities(trustedExecution?.expertIds) }
      : {}),
    ...(exactIdentities(trustedExecution?.workItemIds)
      ? { workItemIds: exactIdentities(trustedExecution?.workItemIds) }
      : {}),
  };
}
