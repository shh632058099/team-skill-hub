import path from "node:path";

export type WorkspaceOwnership = "external" | "platform-managed";

export type WorkspaceCleanupAction =
  | "remove_source"
  | "git_reset"
  | "git_clean"
  | "remove_container"
  | "remove_temp_resource";

function isInsideOrEqual(target: string, root: string): boolean {
  const normalizedTarget = path.posix.normalize(target);
  const normalizedRoot = path.posix.normalize(root);
  if (normalizedRoot === "/") return normalizedTarget.startsWith("/");
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}/`);
}

/**
 * Enforce spec §3.2 cleanup ownership safety:
 * - external workspaces NEVER allow deleting source trees, resetting indices, or removing existing containers.
 * - temp resource removal must stay strictly inside tempRoot and never overlap workspacePath or recoveryRoot.
 * - unknown ownership fails closed.
 */
export function assertWorkspaceCleanupAllowed(input: {
  ownership: string | null | undefined;
  action: WorkspaceCleanupAction;
  targetRealPath: string;
  workspaceRealPath: string;
  recoveryRootRealPath?: string;
  tempRootRealPath?: string;
}): void {
  if (input.ownership !== "external" && input.ownership !== "platform-managed") {
    throw new Error("WORKSPACE_OWNERSHIP_UNKNOWN");
  }
  if (
    !path.posix.isAbsolute(input.targetRealPath) ||
    !path.posix.isAbsolute(input.workspaceRealPath) ||
    path.posix.normalize(input.targetRealPath) !== input.targetRealPath ||
    path.posix.normalize(input.workspaceRealPath) !== input.workspaceRealPath
  ) {
    throw new Error("WORKSPACE_CLEANUP_PATH_INVALID");
  }
  if (input.recoveryRootRealPath) {
    if (
      !path.posix.isAbsolute(input.recoveryRootRealPath) ||
      isInsideOrEqual(input.targetRealPath, input.recoveryRootRealPath) ||
      isInsideOrEqual(input.recoveryRootRealPath, input.targetRealPath)
    ) {
      throw new Error("WORKSPACE_CLEANUP_PROTECTED_RECOVERY_PATH");
    }
  }
  if (input.ownership === "external") {
    if (input.action !== "remove_temp_resource") {
      throw new Error("EXTERNAL_WORKSPACE_CLEANUP_FORBIDDEN");
    }
    if (!input.tempRootRealPath || !path.posix.isAbsolute(input.tempRootRealPath)) {
      throw new Error("EXTERNAL_WORKSPACE_CLEANUP_FORBIDDEN");
    }
    const normalizedTemp = path.posix.normalize(input.tempRootRealPath);
    const normalizedTarget = path.posix.normalize(input.targetRealPath);
    const strictlyInsideTemp =
      normalizedTarget !== normalizedTemp && isInsideOrEqual(normalizedTarget, normalizedTemp);
    if (
      !strictlyInsideTemp ||
      isInsideOrEqual(normalizedTarget, input.workspaceRealPath) ||
      isInsideOrEqual(input.workspaceRealPath, normalizedTarget)
    ) {
      throw new Error("EXTERNAL_WORKSPACE_CLEANUP_FORBIDDEN");
    }
  }
}
