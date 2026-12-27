import { isEditableRepositoryPath, normalizeEditablePaths } from "./workspace-editable-paths.js";

export interface WorkspaceDeltaScope {
  repositoryId: string;
  editablePaths: readonly string[];
  protectedPaths: readonly string[];
  changedPaths: readonly string[];
  /** Paths whose index entries changed relative to the frozen index, not all staged paths. */
  stagedPaths: readonly string[];
  nestedRepositoryPaths?: readonly string[];
}

/** Check independently captured paths; neither detects missing changes nor enforces OS isolation. */
export function validateWorkspaceDelta(scopes: readonly WorkspaceDeltaScope[], maxChangedFiles: number): void {
  if (!scopes.length || !Number.isSafeInteger(maxChangedFiles) || maxChangedFiles < 1)
    throw new Error("INVALID_WORKSPACE_DELTA");
  const ids = new Set<string>();
  let total = 0;
  const validPath = (p: string) => typeof p === "string" && isEditableRepositoryPath(p, ["."]);
  for (const scope of scopes) {
    if (!scope.repositoryId || ids.has(scope.repositoryId)) throw new Error("INVALID_WORKSPACE_DELTA");
    ids.add(scope.repositoryId);
    let allowed: string[];
    try {
      allowed = normalizeEditablePaths(scope.editablePaths);
    } catch {
      throw new Error("INVALID_WORKSPACE_DELTA");
    }
    const nested = scope.nestedRepositoryPaths ?? [];
    const protectedPaths = scope.protectedPaths;
    if (![...scope.changedPaths, ...scope.stagedPaths, ...nested, ...protectedPaths].every(validPath))
      throw new Error("INVALID_WORKSPACE_DELTA");
    const changed = new Set([...scope.changedPaths, ...scope.stagedPaths]);
    total += changed.size;
    for (const p of changed) {
      if (
        protectedPaths.some(
          (protectedPath) =>
            p === protectedPath || p.startsWith(`${protectedPath}/`) || protectedPath.startsWith(`${p}/`),
        )
      )
        throw new Error("WORKSPACE_PROTECTED_PATH_CHANGED");
      if (
        !isEditableRepositoryPath(p, allowed) ||
        nested.some((root) => p === root || p.startsWith(`${root}/`) || root.startsWith(`${p}/`))
      )
        throw new Error("WORKSPACE_EDIT_SCOPE_VIOLATION");
    }
  }
  if (total > maxChangedFiles) throw new Error("WORKSPACE_CHANGE_LIMIT_EXCEEDED");
}
