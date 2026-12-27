import type { ExpertDeploymentRecord, ExpertSourceRepository } from "./expert-store.js";
import { mergeVerificationPolicies, type VerificationPolicyStep } from "./verification-policy.js";
import { normalizeEditablePaths } from "./workspace-editable-paths.js";

export interface WorkspaceAuthorizationSnapshot {
  version: 1;
  deploymentId: string;
  configVersion: number;
  repositories: Array<{
    repository: ExpertSourceRepository;
    repositoryPath: string;
    editablePaths: string[];
  }>;
  verificationSteps: VerificationPolicyStep[];
}

/** Construct a detached authorization snapshot from validated server-owned Deployment data. */
export function createWorkspaceAuthorizationSnapshot(
  deployment: ExpertDeploymentRecord,
): WorkspaceAuthorizationSnapshot {
  if (
    !deployment.id ||
    !Number.isSafeInteger(deployment.configVersion) ||
    deployment.configVersion! < 1 ||
    !deployment.workspaceRepositories?.length
  )
    throw new Error("INVALID_WORKSPACE_AUTHORIZATION");
  const ids = new Set<string>();
  const roots = new Set<string>();
  const repositories = deployment.workspaceRepositories
    .map((mapping) => {
      const matches = (deployment.repositories ?? []).filter((repository) => repository.id === mapping.repositoryId);
      if (
        matches.length !== 1 ||
        ids.has(mapping.repositoryId) ||
        roots.has(mapping.repositoryPath) ||
        !mapping.editablePaths.length
      ) {
        throw new Error("INVALID_WORKSPACE_AUTHORIZATION");
      }
      try {
        const root = normalizeEditablePaths([mapping.repositoryPath]);
        const paths = normalizeEditablePaths(mapping.editablePaths);
        const hasControl = (value: string) => [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
        if (root[0] !== mapping.repositoryPath || paths.length !== mapping.editablePaths.length ||
            paths.some((value, index) => value !== mapping.editablePaths[index]) ||
            hasControl(mapping.repositoryPath) || mapping.editablePaths.some(hasControl))
          throw new Error("INVALID_WORKSPACE_AUTHORIZATION");
      } catch {
        throw new Error("INVALID_WORKSPACE_AUTHORIZATION");
      }
      ids.add(mapping.repositoryId);
      roots.add(mapping.repositoryPath);
      return {
        repository: structuredClone(matches[0]!),
        repositoryPath: mapping.repositoryPath,
        editablePaths: [...mapping.editablePaths],
      };
    })
    .sort((a, b) => (a.repository.id < b.repository.id ? -1 : a.repository.id > b.repository.id ? 1 : 0));
  return {
    version: 1,
    deploymentId: deployment.id,
    configVersion: deployment.configVersion!,
    repositories,
    verificationSteps: mergeVerificationPolicies(
      repositories.map(({ repository }) => repository.verificationPolicy?.required ?? []),
    ),
  };
}
