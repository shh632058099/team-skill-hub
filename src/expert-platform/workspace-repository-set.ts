import path from "node:path";
import type { RemoteCommandTransport } from "./remote-command-transport.js";
import type { WorkspaceRepositoryAuthorization } from "./expert-store.js";
import { normalizeEditablePaths } from "./workspace-editable-paths.js";

export interface WorkspaceRepositoryScope {
  repositoryPath: string;
  repositoryRoot: string;
  editablePaths: string[];
}

/** Match server-owned mappings to observed scopes; this alone does not verify remote Git identity. */
export function matchAuthorizedRepositoryScopes(
  authorized: readonly WorkspaceRepositoryAuthorization[],
  observed: readonly WorkspaceRepositoryScope[],
  workspaceRoot: string,
): Array<WorkspaceRepositoryScope & { repositoryId: string }> {
  if (
    !path.posix.isAbsolute(workspaceRoot) ||
    path.posix.normalize(workspaceRoot) !== workspaceRoot ||
    authorized.length === 0 ||
    authorized.length !== observed.length
  )
    throw new Error("WORKSPACE_REPOSITORY_SCOPE_MISMATCH");
  const ids = new Set<string>();
  const roots = new Set<string>();
  const physicalRoots = new Set<string>();
  return authorized.map((entry) => {
    const matches = observed.filter((scope) => scope.repositoryPath === entry.repositoryPath);
    const scope = matches[0];
    if (
      !entry.repositoryId || /[\x00-\x1f\x7f]/.test(entry.repositoryId) ||
      ids.has(entry.repositoryId) ||
      roots.has(entry.repositoryPath) ||
      matches.length !== 1 ||
      !scope ||
      !path.posix.isAbsolute(scope.repositoryRoot) ||
      path.posix.normalize(scope.repositoryRoot) !== scope.repositoryRoot ||
      physicalRoots.has(scope.repositoryRoot) ||
      entry.editablePaths.length === 0 ||
      scope.editablePaths.length !== entry.editablePaths.length ||
      new Set(scope.editablePaths).size !== scope.editablePaths.length ||
      new Set(entry.editablePaths).size !== entry.editablePaths.length ||
      entry.editablePaths.some((item) => !scope.editablePaths.includes(item))
    ) {
      throw new Error("WORKSPACE_REPOSITORY_SCOPE_MISMATCH");
    }
    try {
      const normalized = normalizeEditablePaths(entry.editablePaths);
      if (
        normalized.length !== entry.editablePaths.length ||
        normalized.some((value, index) => value !== entry.editablePaths[index])
      ) {
        throw new Error("INVALID_EDITABLE_PATH");
      }
    } catch {
      throw new Error("WORKSPACE_REPOSITORY_SCOPE_MISMATCH");
    }
    const parts = entry.repositoryPath === "." ? [] : entry.repositoryPath.split("/");
    if (path.posix.isAbsolute(entry.repositoryPath) || entry.repositoryPath.includes("\\") ||
        parts.some((part) => !part || part === "." || part === ".."))
      throw new Error("WORKSPACE_REPOSITORY_SCOPE_MISMATCH");
    if (path.posix.resolve(workspaceRoot, entry.repositoryPath) !== scope.repositoryRoot) {
      throw new Error("WORKSPACE_REPOSITORY_SCOPE_MISMATCH");
    }
    ids.add(entry.repositoryId);
    roots.add(entry.repositoryPath);
    physicalRoots.add(scope.repositoryRoot);
    return { ...scope, editablePaths: [...scope.editablePaths], repositoryId: entry.repositoryId };
  });
}

/** Resolve configured writable paths into their owning Git repositories without following a path outside the workspace. */
export async function resolveWorkspaceRepositoryScopes(
  transport: RemoteCommandTransport,
  workspaceRealPath: string,
  editablePaths: readonly string[],
): Promise<WorkspaceRepositoryScope[]> {
  if (!path.posix.isAbsolute(workspaceRealPath) || path.posix.normalize(workspaceRealPath) !== workspaceRealPath ||
      /[\0\r\n]/.test(workspaceRealPath) || editablePaths.length === 0) {
    throw new Error("INVALID_WORKSPACE_REPOSITORY_SCOPE");
  }
  const workspace = path.posix.resolve(workspaceRealPath);
  const workspacePrefix = workspace.endsWith("/") ? workspace : `${workspace}/`;
  const grouped = new Map<string, { root: string; paths: Set<string> }>();

  for (const editablePath of editablePaths) {
    if (
      !editablePath ||
      path.posix.isAbsolute(editablePath) ||
      editablePath.includes("\\") ||
      editablePath.includes("\0") ||
      /[\r\n]/.test(editablePath) ||
      editablePath.split("/").some((part) => part === ".." || part === "")
    ) {
      throw new Error("INVALID_EDITABLE_PATH");
    }
    const requested = path.posix.resolve(workspace, editablePath);
    const resolvedPath = await transport.exec({ argv: ["realpath", "-e", "--", requested] });
    if (resolvedPath.exitCode !== 0 || resolvedPath.timedOut || resolvedPath.cancelled)
      throw new Error("REMOTE_EDITABLE_PATH_MISSING");
    const directory = await transport.exec({ argv: ["test", "-d", requested] });
    if (directory.exitCode !== 0 || directory.timedOut || directory.cancelled)
      throw new Error("REMOTE_EDITABLE_PATH_NOT_DIRECTORY");
    const resolvedText = resolvedPath.stdout.endsWith("\n") ? resolvedPath.stdout.slice(0, -1) : resolvedPath.stdout;
    if (!path.posix.isAbsolute(resolvedText) || /[\0\r\n]/.test(resolvedText))
      throw new Error("REMOTE_EDITABLE_PATH_MISSING");
    const realPath = path.posix.resolve(resolvedText);
    if (realPath !== workspace && !realPath.startsWith(workspacePrefix)) {
      throw new Error("REMOTE_EDITABLE_PATH_ESCAPES_WORKSPACE");
    }
    const gitRootResult = await transport.exec({
      cwd: realPath,
      argv: ["git", "rev-parse", "--show-toplevel"],
      env: { GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" },
    });
    const rootText = gitRootResult.stdout.endsWith("\n") ? gitRootResult.stdout.slice(0, -1) : gitRootResult.stdout;
    if (gitRootResult.exitCode !== 0 || gitRootResult.timedOut || gitRootResult.cancelled ||
        !path.posix.isAbsolute(rootText) || /[\0\r\n]/.test(rootText))
      throw new Error("REMOTE_EDITABLE_PATH_NOT_IN_GIT_REPOSITORY");
    const repositoryRoot = path.posix.resolve(rootText);
    if (repositoryRoot !== workspace && !repositoryRoot.startsWith(workspacePrefix)) {
      throw new Error("REMOTE_GIT_ROOT_ESCAPES_WORKSPACE");
    }
    if (realPath !== repositoryRoot && !realPath.startsWith(`${repositoryRoot}/`)) {
      throw new Error("REMOTE_GIT_ROOT_MISMATCH");
    }
    const repositoryPath = path.posix.relative(workspace, repositoryRoot) || ".";
    const repositoryEditablePath = path.posix.relative(repositoryRoot, realPath) || ".";
    const existing = grouped.get(repositoryPath) ?? { root: repositoryRoot, paths: new Set<string>() };
    existing.paths.add(repositoryEditablePath);
    grouped.set(repositoryPath, existing);
  }

  return [...grouped.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([repositoryPath, value]) => ({
      repositoryPath,
      repositoryRoot: value.root,
      editablePaths: [...value.paths].sort(),
    }));
}
