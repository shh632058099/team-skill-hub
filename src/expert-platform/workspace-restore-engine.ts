import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { WorkspacePathFingerprint } from "./workspace-checkpoint-store.js";
import type { WorkspaceRecoveryEntryInput } from "./workspace-recovery-artifact-store.js";

export interface WorkspaceRestoreItem {
  repositoryId: string;
  repositoryPath: string;
  relativePath: string;
  baseline: WorkspaceRecoveryEntryInput;
  taskEnd: WorkspacePathFingerprint;
}

export interface WorkspaceRestoreIsolationContext {
  kind: "fenced-physical-lease";
  physicalWorkspaceId: string;
  fencing: number;
  assertHeld: () => void;
}

export type WorkspaceRestoreActionKind =
  "already_restored" | "restore_modify" | "restore_recreate" | "restore_delete" | "conflict";

export interface WorkspaceRestorePreviewEntry {
  repositoryId: string;
  repositoryPath: string;
  relativePath: string;
  action: WorkspaceRestoreActionKind;
  reason?: string;
}

export interface WorkspaceRestorePreview {
  items: WorkspaceRestorePreviewEntry[];
  conflicts: WorkspaceRestorePreviewEntry[];
  canApply: boolean;
  unavailableReason?: string;
}

export interface WorkspaceRestoreLogEntry {
  repositoryId: string;
  relativePath: string;
  action: WorkspaceRestoreActionKind;
  operator: string;
  restoredAt: number;
  status: "restored" | "skipped_already_restored";
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fingerprintFromBaseline(entry: WorkspaceRecoveryEntryInput): WorkspacePathFingerprint {
  if (entry.baselineState === "absent") return { state: "absent" };
  if (entry.type === "file") {
    return { state: "file", mode: entry.mode & 0o777, sha256: sha256(entry.content) };
  }
  if (entry.type === "symlink") {
    return { state: "symlink", mode: 0o777, sha256: sha256(entry.linkTargetBytes) };
  }
  return { state: "directory", mode: entry.mode & 0o777 };
}

function fingerprintEqual(a: WorkspacePathFingerprint, b: WorkspacePathFingerprint): boolean {
  if (a.state !== b.state) return false;
  if (a.state === "absent") return true;
  if (a.state === "symlink") return a.sha256 === b.sha256;
  if (a.state === "directory") return a.mode === b.mode;
  return a.mode === b.mode && a.sha256 === b.sha256;
}

function resolveSafeTarget(workspaceRoot: string, repositoryPath: string, relativePath: string): string {
  if (
    !path.posix.isAbsolute(workspaceRoot) ||
    !relativePath ||
    path.posix.isAbsolute(relativePath) ||
    relativePath.includes("\\") ||
    relativePath.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error("WORKSPACE_RESTORE_PATH_INVALID");
  }
  if (
    repositoryPath !== "." &&
    (!repositoryPath ||
      path.posix.isAbsolute(repositoryPath) ||
      repositoryPath.includes("\\") ||
      repositoryPath.split("/").some((part) => !part || part === "." || part === ".."))
  ) {
    throw new Error("WORKSPACE_RESTORE_PATH_INVALID");
  }
  // Reject static symlink ancestors as well as a symlink at the root itself.
  let ancestor = path.parse(workspaceRoot).root;
  for (const component of path.resolve(workspaceRoot).slice(ancestor.length).split(path.sep).filter(Boolean)) {
    ancestor = path.join(ancestor, component);
    if (lstatSync(ancestor).isSymbolicLink()) throw new Error("WORKSPACE_RESTORE_PATH_ESCAPE");
  }
  const components = [
    ...(repositoryPath === "." ? [] : repositoryPath.split("/")),
    ...relativePath.split("/").slice(0, -1),
  ];
  let parent = workspaceRoot;
  for (const component of components) {
    parent = path.join(parent, component);
    try {
      if (lstatSync(parent).isSymbolicLink()) throw new Error("WORKSPACE_RESTORE_PATH_ESCAPE");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      break;
    }
  }
  const repoRoot = path.resolve(workspaceRoot, repositoryPath);
  const fullPath = path.resolve(repoRoot, relativePath);
  if (!fullPath.startsWith(`${repoRoot}${path.sep}`)) {
    throw new Error("WORKSPACE_RESTORE_PATH_ESCAPE");
  }
  return fullPath;
}

export function inspectFilesystemFingerprint(targetPath: string): WorkspacePathFingerprint {
  let info;
  try {
    info = lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
    throw error;
  }
  if (info.isSymbolicLink()) {
    const linkTarget = readlinkSync(targetPath, { encoding: "buffer" });
    return { state: "symlink", mode: 0o777, sha256: sha256(linkTarget) };
  }
  if (info.isFile()) {
    // Open with O_NOFOLLOW to avoid symlink race between lstat and read.
    const fd = openSync(targetPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile()) throw new Error("WORKSPACE_RESTORE_UNSUPPORTED_FILE_TYPE");
      const content = readFileSync(fd);
      return { state: "file", mode: fdStat.mode & 0o777, sha256: sha256(content) };
    } finally {
      closeSync(fd);
    }
  }
  if (info.isDirectory()) {
    return { state: "directory", mode: info.mode & 0o777 };
  }
  throw new Error("WORKSPACE_RESTORE_UNSUPPORTED_FILE_TYPE");
}

function classifyItem(workspaceRoot: string, item: WorkspaceRestoreItem): WorkspaceRestorePreviewEntry {
  const base = {
    repositoryId: item.repositoryId,
    repositoryPath: item.repositoryPath,
    relativePath: item.relativePath,
  };
  if (
    !Buffer.isBuffer(item.baseline.pathBytes) ||
    !item.baseline.pathBytes.equals(Buffer.from(item.relativePath, "utf8"))
  ) {
    return { ...base, action: "conflict", reason: "WORKSPACE_RESTORE_PATH_MISMATCH" };
  }
  let targetPath: string;
  try {
    targetPath = resolveSafeTarget(workspaceRoot, item.repositoryPath, item.relativePath);
  } catch (error) {
    return { ...base, action: "conflict", reason: error instanceof Error ? error.message : "INVALID_PATH" };
  }
  const baselineFp = fingerprintFromBaseline(item.baseline);
  let currentFp: WorkspacePathFingerprint;
  try {
    currentFp = inspectFilesystemFingerprint(targetPath);
  } catch (error) {
    return { ...base, action: "conflict", reason: error instanceof Error ? error.message : "INSPECT_FAILED" };
  }
  if (fingerprintEqual(currentFp, baselineFp)) {
    return { ...base, action: "already_restored" };
  }
  if (!fingerprintEqual(currentFp, item.taskEnd)) {
    return { ...base, action: "conflict", reason: "CURRENT_STATE_DIVERGED_FROM_TASK_END" };
  }
  if (baselineFp.state === "absent") {
    return { ...base, action: "restore_delete" };
  }
  if (currentFp.state === "absent") {
    return { ...base, action: "restore_recreate" };
  }
  if (currentFp.state === "symlink" && baselineFp.state !== "symlink") {
    return { ...base, action: "conflict", reason: "PATH_REPLACED_WITH_SYMLINK" };
  }
  return { ...base, action: "restore_modify" };
}

function assertIsolationAvailable(
  isolation: WorkspaceRestoreIsolationContext | undefined,
): asserts isolation is WorkspaceRestoreIsolationContext {
  if (
    !isolation ||
    isolation.kind !== "fenced-physical-lease" ||
    !Number.isSafeInteger(isolation.fencing) ||
    isolation.fencing < 1
  ) {
    throw new Error("WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE");
  }
  isolation.assertHeld();
}

export function previewWorkspaceRestore(input: {
  workspaceRoot: string;
  items: readonly WorkspaceRestoreItem[];
  isolation?: WorkspaceRestoreIsolationContext;
}): WorkspaceRestorePreview {
  if (!input.isolation) {
    const items: WorkspaceRestorePreviewEntry[] = input.items.map((item) => ({
      repositoryId: item.repositoryId,
      repositoryPath: item.repositoryPath,
      relativePath: item.relativePath,
      action: "conflict",
      reason:
        !Buffer.isBuffer(item.baseline.pathBytes) ||
        !item.baseline.pathBytes.equals(Buffer.from(item.relativePath, "utf8"))
          ? "WORKSPACE_RESTORE_PATH_MISMATCH"
          : "WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE",
    }));
    const conflicts = items.filter((entry) => entry.action === "conflict");
    return { items, conflicts, canApply: false, unavailableReason: "WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE" };
  }
  assertIsolationAvailable(input.isolation);
  const items = input.items.map((item) => classifyItem(input.workspaceRoot, item));
  const conflicts = items.filter((entry) => entry.action === "conflict");
  return { items, conflicts, canApply: conflicts.length === 0 };
}

/**
 * Scheme C restore (spec §5.3).
 * Fails closed with WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE when no verified
 * fenced physical lease isolation context is provided.
 */
export interface WorkspaceRestoreExpectedRepoState {
  repositoryId: string;
  repositoryPath: string;
  baseCommit: string;
  branch: string;
  detached: boolean;
  rawIndexDigest: string;
}

export function verifyRepositoryStatesInLock(
  workspaceRoot: string,
  expectedRepos: readonly WorkspaceRestoreExpectedRepoState[],
): void {
  for (const repo of expectedRepos) {
    const repoRoot = repo.repositoryPath === "." ? workspaceRoot : path.resolve(workspaceRoot, repo.repositoryPath);
    try {
      const head = execFileSync("git", ["-c", "safe.directory=*", "rev-parse", "HEAD"], {
        cwd: repoRoot,
        encoding: "utf8",
      }).trim();
      if (head.toLowerCase() !== repo.baseCommit.toLowerCase()) {
        throw new Error("WORKSPACE_RESTORE_CONFLICT");
      }
      let currentBranch: string | null = null;
      try {
        currentBranch = execFileSync("git", ["-c", "safe.directory=*", "symbolic-ref", "--short", "-q", "HEAD"], {
          cwd: repoRoot,
          encoding: "utf8",
        }).trim();
      } catch {
        currentBranch = null;
      }
      if (repo.detached) {
        if (currentBranch !== null) throw new Error("WORKSPACE_RESTORE_CONFLICT");
      } else if (currentBranch !== repo.branch) {
        throw new Error("WORKSPACE_RESTORE_CONFLICT");
      }
      const indexRel = execFileSync("git", ["-c", "safe.directory=*", "rev-parse", "--git-path", "index"], {
        cwd: repoRoot,
        encoding: "utf8",
      }).trim();
      const indexPath = path.resolve(repoRoot, indexRel);
      const indexBytes = readFileSync(indexPath);
      const actualIndexDigest = createHash("sha256").update(indexBytes).digest("hex");
      if (actualIndexDigest.toLowerCase() !== repo.rawIndexDigest.toLowerCase()) {
        throw new Error("WORKSPACE_RESTORE_CONFLICT");
      }
    } catch (error) {
      if (error instanceof Error && error.message === "WORKSPACE_RESTORE_CONFLICT") throw error;
      throw new Error("WORKSPACE_RESTORE_CONFLICT");
    }
  }
}

export function* restoreWorkspaceItems(input: {
  workspaceRoot: string;
  items: readonly WorkspaceRestoreItem[];
  operator: string;
  now?: number;
  isolation?: WorkspaceRestoreIsolationContext;
  expectedRepos?: readonly WorkspaceRestoreExpectedRepoState[];
}): Generator<WorkspaceRestoreLogEntry> {
  if (!input.operator || !input.operator.trim()) {
    throw new Error("WORKSPACE_RESTORE_OPERATOR_REQUIRED");
  }
  assertIsolationAvailable(input.isolation);
  const now = input.now ?? Date.now();
  input.isolation.assertHeld();
  if (input.expectedRepos && input.expectedRepos.length > 0) {
    verifyRepositoryStatesInLock(input.workspaceRoot, input.expectedRepos);
  }
  const preview = previewWorkspaceRestore({
    workspaceRoot: input.workspaceRoot,
    items: input.items,
    isolation: input.isolation,
  });
  if (!preview.canApply) {
    throw new Error("WORKSPACE_RESTORE_CONFLICT");
  }

  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i]!;
    const plan = preview.items[i]!;
    input.isolation.assertHeld();
    if (plan.action === "already_restored") {
      const entry: WorkspaceRestoreLogEntry = {
        repositoryId: item.repositoryId,
        relativePath: item.relativePath,
        action: "already_restored",
        operator: input.operator,
        restoredAt: now,
        status: "skipped_already_restored",
      };
      yield entry;
      continue;
    }
    const targetPath = resolveSafeTarget(input.workspaceRoot, item.repositoryPath, item.relativePath);
    const currentBefore = inspectFilesystemFingerprint(targetPath);
    if (!fingerprintEqual(currentBefore, item.taskEnd)) {
      throw new Error("WORKSPACE_RESTORE_CONFLICT");
    }
    if (item.baseline.baselineState === "absent") {
      rmSync(targetPath, { force: false });
    } else if (item.baseline.type === "file") {
      mkdirSync(path.dirname(targetPath), { recursive: true });
      if (currentBefore.state === "symlink") rmSync(targetPath, { force: false });
      writeFileSync(targetPath, item.baseline.content, { mode: item.baseline.mode & 0o777 });
      chmodSync(targetPath, item.baseline.mode & 0o777);
    } else if (item.baseline.type === "symlink") {
      mkdirSync(path.dirname(targetPath), { recursive: true });
      if (currentBefore.state !== "absent") rmSync(targetPath, { force: false });
      symlinkSync(item.baseline.linkTargetBytes, targetPath);
    } else if (item.baseline.type === "directory") {
      mkdirSync(targetPath, { recursive: true, mode: item.baseline.mode & 0o777 });
      chmodSync(targetPath, item.baseline.mode & 0o777);
    }
    const after = inspectFilesystemFingerprint(targetPath);
    if (!fingerprintEqual(after, fingerprintFromBaseline(item.baseline))) {
      throw new Error("WORKSPACE_RESTORE_VERIFICATION_FAILED");
    }
    const entry: WorkspaceRestoreLogEntry = {
      repositoryId: item.repositoryId,
      relativePath: item.relativePath,
      action: plan.action,
      operator: input.operator,
      restoredAt: now,
      status: "restored",
    };
    input.isolation.assertHeld();
    yield entry;
  }
  input.isolation.assertHeld();
}

export function applyWorkspaceRestore(
  input: Parameters<typeof restoreWorkspaceItems>[0] & {
    onItemRestored?: (entry: WorkspaceRestoreLogEntry) => void;
  },
): { restored: WorkspaceRestoreLogEntry[] } {
  const restored: WorkspaceRestoreLogEntry[] = [];
  for (const entry of restoreWorkspaceItems(input)) {
    restored.push(entry);
    input.onItemRestored?.(entry);
  }
  return { restored };
}
