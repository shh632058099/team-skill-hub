import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { normalizeEditablePaths } from "./workspace-editable-paths.js";

export type WorkspaceExecutionRole = "developer" | "build" | "test" | "reviewer" | "publisher";

export interface MultiRepoDockerMountInput {
  role: WorkspaceExecutionRole;
  workspacePath: string;
  editablePaths?: readonly string[];
  nestedRepositoryPaths?: readonly string[];
  nestedGitMetadataPaths?: readonly string[];
  upperRepoDirPath?: string;
  writableBuildOutputPaths?: readonly string[];
}

function isInsideOrEqual(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function assertNoSymlinkEscape(workspaceReal: string, relPath: string): string {
  if (!relPath || path.posix.isAbsolute(relPath) || relPath.includes("\\")) {
    throw new Error("MULTI_REPO_MOUNT_PATH_INVALID");
  }
  const parts = relPath.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) {
    throw new Error("MULTI_REPO_MOUNT_PATH_INVALID");
  }
  let current = workspaceReal;
  for (const part of parts) {
    current = path.join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      throw new Error("MULTI_REPO_MOUNT_PATH_MISSING");
    }
    if (stat.isSymbolicLink()) {
      throw new Error("MULTI_REPO_MOUNT_SYMLINK_ESCAPE");
    }
  }
  const resolved = realpathSync(current);
  if (!isInsideOrEqual(resolved, workspaceReal)) {
    throw new Error("MULTI_REPO_MOUNT_SYMLINK_ESCAPE");
  }
  return resolved;
}

function containsGitOrRepoSegment(relPath: string): boolean {
  return relPath.split("/").some((segment) => segment === ".git" || segment === ".repo");
}

/**
 * Build role-enforced Docker bind mount arguments for an existing multi-repository workspace (spec §3.3 & §3.3.1).
 * - Always mounts `/workspace` read-only first.
 * - Developer: binds ONLY authorized editablePaths read-write (verified against symlink escapes, `.git`, `.repo`,
 *   and unauthorized nested repositories) and overlays `.git` metadata read-only.
 * - Build / Test: `/workspace` read-only + explicitly declared writableBuildOutputPaths only.
 * - Reviewer / Publisher: `/workspace` strictly read-only.
 */
export function buildMultiRepoDockerMounts(input: MultiRepoDockerMountInput): string[] {
  if (!input.workspacePath || !path.isAbsolute(input.workspacePath)) {
    throw new Error("MULTI_REPO_MOUNT_PATH_INVALID");
  }
  const workspaceReal = realpathSync(input.workspacePath);
  if (!lstatSync(workspaceReal).isDirectory()) {
    throw new Error("MULTI_REPO_MOUNT_PATH_INVALID");
  }

  const args: string[] = ["--mount", `type=bind,src=${workspaceReal},dst=/workspace,readonly`];

  if (input.upperRepoDirPath) {
    const repoReal = realpathSync(input.upperRepoDirPath);
    if (!lstatSync(repoReal).isDirectory()) {
      throw new Error("MULTI_REPO_UPPER_REPO_INVALID");
    }
    // Mount upper .repo read-only at the same relative parent location if adjacent, or at /.repo
    args.push("--mount", `type=bind,src=${repoReal},dst=${repoReal},readonly`);
  }

  const nestedRepos = new Set(input.nestedRepositoryPaths ?? []);

  if (input.role === "developer") {
    const normalized = normalizeEditablePaths(input.editablePaths ?? []);
    if (normalized.length === 0) {
      throw new Error("MULTI_REPO_ISOLATION_UNAVAILABLE");
    }
    for (const relPath of normalized) {
      if (relPath === "." || containsGitOrRepoSegment(relPath)) {
        throw new Error("MULTI_REPO_MOUNT_FORBIDDEN_TARGET");
      }
      const realTarget = assertNoSymlinkEscape(workspaceReal, relPath);
      args.push("--mount", `type=bind,src=${realTarget},dst=/workspace/${relPath}`);

      // Overlay .git inside an editable directory as read-only if present
      const innerGit = path.join(realTarget, ".git");
      if (existsSync(innerGit)) {
        args.push("--mount", `type=bind,src=${innerGit},dst=/workspace/${relPath}/.git,readonly`);
      }

      // Overlay any unauthorized nested repository under this editable path as read-only
      for (const nested of nestedRepos) {
        if (nested !== relPath && nested.startsWith(`${relPath}/`)) {
          const nestedReal = assertNoSymlinkEscape(workspaceReal, nested);
          args.push("--mount", `type=bind,src=${nestedReal},dst=/workspace/${nested},readonly`);
        }
      }
    }

    // Explicitly overlay any declared nested .git metadata paths read-only
    for (const metaRel of input.nestedGitMetadataPaths ?? []) {
      const metaFull = path.join(workspaceReal, metaRel);
      if (existsSync(metaFull)) {
        args.push("--mount", `type=bind,src=${metaFull},dst=/workspace/${metaRel},readonly`);
      }
    }
  }

  if (input.role === "developer" || input.role === "build" || input.role === "test") {
    for (const outRel of input.writableBuildOutputPaths ?? []) {
      if (containsGitOrRepoSegment(outRel)) {
        throw new Error("MULTI_REPO_MOUNT_FORBIDDEN_TARGET");
      }
      const outReal = assertNoSymlinkEscape(workspaceReal, outRel);
      args.push("--mount", `type=bind,src=${outReal},dst=/workspace/${outRel}`);
    }
  }

  return args;
}

/**
 * Pre-flight SSH role write-boundary verification (spec §3.3 & §3.3.1).
 * Fails closed with MULTI_REPO_ISOLATION_UNAVAILABLE if any unauthorized path
 * (unauthorized source, nested repo, `.git`, `.repo`) is writable by the SSH role identity.
 */
export async function verifySshRoleWriteBoundary(input: {
  role: WorkspaceExecutionRole;
  unauthorizedProbePaths: readonly string[];
  execProbe: (probePath: string) => Promise<{ writable: boolean }>;
}): Promise<void> {
  if (input.unauthorizedProbePaths.length === 0) {
    throw new Error("MULTI_REPO_ISOLATION_UNAVAILABLE");
  }
  for (const probePath of input.unauthorizedProbePaths) {
    const result = await input.execProbe(probePath);
    if (result.writable) {
      throw new Error("MULTI_REPO_ISOLATION_UNAVAILABLE");
    }
  }
}

export interface SshUnshareSandboxSpec {
  role: WorkspaceExecutionRole;
  workspacePath: string;
  editableAbsPaths?: readonly string[];
  writableBuildDirs?: readonly string[];
  readOnlyOverlayPaths?: readonly string[];
}

function posixShellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export const SSH_UNSHARE_SANDBOX_PROBE_SCRIPT =
  'ORIG_UID=$(id -u) && ORIG_GID=$(id -g) && [ "$ORIG_UID" -ne 0 ] && ' +
  'unshare -r -m bash -c \'mount --make-rprivate / 2>/dev/null || true; exec unshare -U --map-user="$1" --map-group="$2" true\' _ "$ORIG_UID" "$ORIG_GID"';

/**
 * Wraps a remote shell command in a two-stage unprivileged Linux user+mount namespace (`unshare`)
 * so an existing non-root SSH user (e.g. a Yocto developer account) can run Agent/Build/Test/Reviewer
 * with kernel-enforced read-only isolation (EROFS) on `workspacePath`, `.git`, `.repo`, and unauthorized
 * directories, while keeping the original non-root UID/GID (required by Yocto bitbake) and blocking
 * `mount -o remount,rw` escapes.
 */
export function buildSshUnshareSandboxCommand(spec: SshUnshareSandboxSpec, innerCommand: string): string {
  if (!spec.workspacePath || !spec.workspacePath.startsWith("/")) {
    throw new Error("MULTI_REPO_MOUNT_PATH_INVALID");
  }
  const setupLines: string[] = [
    "set -e",
    "mount --make-rprivate / 2>/dev/null || true",
    `mount --bind ${posixShellQuote(spec.workspacePath)} ${posixShellQuote(spec.workspacePath)}`,
    `mount -o remount,ro,bind ${posixShellQuote(spec.workspacePath)}`,
  ];

  const rwPaths = new Set<string>();
  if (spec.role === "developer") {
    for (const p of spec.editableAbsPaths ?? []) {
      if (p && p.startsWith("/") && !containsGitOrRepoSegment(p)) {
        rwPaths.add(p);
      }
    }
  }
  if (spec.role === "developer" || spec.role === "build" || spec.role === "test") {
    for (const p of spec.writableBuildDirs ?? []) {
      if (p && p.startsWith("/") && !containsGitOrRepoSegment(p)) {
        rwPaths.add(p);
      }
    }
  }
  for (const rw of rwPaths) {
    const q = posixShellQuote(rw);
    setupLines.push(`if [ -d ${q} ]; then mount --bind ${q} ${q} && mount -o remount,rw,bind ${q}; fi`);
  }

  const roOverlays = new Set<string>(spec.readOnlyOverlayPaths ?? []);
  roOverlays.add(path.posix.join(spec.workspacePath, ".git"));
  roOverlays.add(path.posix.join(path.posix.dirname(spec.workspacePath), ".repo"));
  for (const ro of roOverlays) {
    if (!ro || !ro.startsWith("/")) continue;
    const q = posixShellQuote(ro);
    setupLines.push(`if [ -e ${q} ]; then mount --bind ${q} ${q} && mount -o remount,ro,bind ${q}; fi`);
  }

  setupLines.push(
    `exec unshare -U --map-user="$1" --map-group="$2" bash -c ${posixShellQuote(innerCommand)}`,
  );
  const outerScript = setupLines.join("\n");
  return (
    `ORIG_UID=$(id -u) && ORIG_GID=$(id -g) && ` +
    `exec unshare -r -m bash -c ${posixShellQuote(outerScript)} _ "$ORIG_UID" "$ORIG_GID"`
  );
}
