import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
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

export type WorkspaceRestoreActionKind =
  | "already_restored"
  | "restore_modify"
  | "restore_recreate"
  | "restore_delete"
  | "conflict";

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
    const content = readFileSync(targetPath);
    return { state: "file", mode: info.mode & 0o777, sha256: sha256(content) };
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

export function previewWorkspaceRestore(input: {
  workspaceRoot: string;
  items: readonly WorkspaceRestoreItem[];
}): WorkspaceRestorePreview {
  const items = input.items.map((item) => classifyItem(input.workspaceRoot, item));
  const conflicts = items.filter((entry) => entry.action === "conflict");
  return { items, conflicts, canApply: conflicts.length === 0 };
}

/**
 * Apply Scheme C manual restore item-by-item (spec §5.3).
 * Refuses the entire batch before writing if any conflict exists.
 * Never runs git reset, git clean, or repo sync.
 */
export function applyWorkspaceRestore(input: {
  workspaceRoot: string;
  items: readonly WorkspaceRestoreItem[];
  operator: string;
  now?: number;
}): { restored: WorkspaceRestoreLogEntry[] } {
  if (!input.operator || !input.operator.trim()) {
    throw new Error("WORKSPACE_RESTORE_OPERATOR_REQUIRED");
  }
  const now = input.now ?? Date.now();
  const preview = previewWorkspaceRestore({ workspaceRoot: input.workspaceRoot, items: input.items });
  if (!preview.canApply) {
    throw new Error("WORKSPACE_RESTORE_CONFLICT");
  }
  const restored: WorkspaceRestoreLogEntry[] = [];
  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i]!;
    const plan = preview.items[i]!;
    if (plan.action === "already_restored") {
      restored.push({
        repositoryId: item.repositoryId,
        relativePath: item.relativePath,
        action: "already_restored",
        operator: input.operator,
        restoredAt: now,
        status: "skipped_already_restored",
      });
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
      symlinkSync(item.baseline.linkTargetBytes.toString("utf8"), targetPath);
    } else if (item.baseline.type === "directory") {
      mkdirSync(targetPath, { recursive: true, mode: item.baseline.mode & 0o777 });
      chmodSync(targetPath, item.baseline.mode & 0o777);
    }
    const after = inspectFilesystemFingerprint(targetPath);
    if (!fingerprintEqual(after, fingerprintFromBaseline(item.baseline))) {
      throw new Error("WORKSPACE_RESTORE_VERIFICATION_FAILED");
    }
    restored.push({
      repositoryId: item.repositoryId,
      relativePath: item.relativePath,
      action: plan.action,
      operator: input.operator,
      restoredAt: now,
      status: "restored",
    });
  }
  return { restored };
}
