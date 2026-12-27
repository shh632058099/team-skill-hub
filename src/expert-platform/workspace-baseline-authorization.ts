import path from "node:path";
import type { WorkspaceAuthorizationSnapshot } from "./workspace-authorization-snapshot.js";
import type { WorkspaceRepositoryBaseInfo } from "./execution-backend.js";
import { computeWorkspaceBaselineDigest } from "./workspace-baseline-digest.js";

export interface AuthorizedWorkspaceBaseline {
  repositoryId: string;
  baseline: WorkspaceRepositoryBaseInfo;
  baselineDigest: string;
}

/** Match captured paths to a trusted resolved root; callers must verify realpaths, Git identity and locking. */
export function authorizeWorkspaceBaselines(
  snapshot: WorkspaceAuthorizationSnapshot,
  baselines: readonly WorkspaceRepositoryBaseInfo[],
  workspaceRoot: string,
): AuthorizedWorkspaceBaseline[] {
  if (!path.posix.isAbsolute(workspaceRoot) || path.posix.normalize(workspaceRoot) !== workspaceRoot ||
      snapshot.version !== 1 || !snapshot.repositories.length || baselines.length !== snapshot.repositories.length)
    throw new Error("WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH");
  const seen = new Set<string>();
  const roots = new Set<string>();
  const identities = new Set<string>();
  return snapshot.repositories.map(({ repository, repositoryPath, editablePaths }) => {
    const matches = baselines.filter((baseline) => baseline.repositoryPath === repositoryPath);
    const baseline = matches[0];
    if (!baseline || matches.length !== 1 || seen.has(repository.id) || roots.has(repositoryPath) || identities.has(baseline.repositoryIdentity) ||
        path.posix.resolve(workspaceRoot, repositoryPath) !== baseline.repositoryIdentity ||
        !Array.isArray(baseline.editablePaths) || baseline.editablePaths.length !== editablePaths.length ||
        baseline.editablePaths.some((path, index) => path !== editablePaths[index]))
      throw new Error("WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH");
    seen.add(repository.id);
    roots.add(repositoryPath);
    identities.add(baseline.repositoryIdentity);
    return { repositoryId: repository.id, baseline: structuredClone(baseline), baselineDigest: computeWorkspaceBaselineDigest(baseline) };
  });
}
