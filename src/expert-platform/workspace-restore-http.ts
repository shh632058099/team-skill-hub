import type { WorkspaceCheckpointStore } from "./workspace-checkpoint-store.js";
import type { WorkspaceRecoveryArtifactStore } from "./workspace-recovery-artifact-store.js";
import {
  applyWorkspaceRestore,
  previewWorkspaceRestore,
  type WorkspaceRestoreIsolationContext,
  type WorkspaceRestoreItem,
  type WorkspaceRestorePreview,
} from "./workspace-restore-engine.js";
import type { WorkspaceRestoreRecord, WorkspaceRestoreRecordStore } from "./workspace-restore-record-store.js";

export interface WorkspaceRestoreHttpResult {
  statusCode: number;
  body: Record<string, unknown>;
}

export interface WorkspaceRestoreHttpContext {
  restoreRecordStore: WorkspaceRestoreRecordStore;
  hasWritePermission: (principalId: string, workItemId: string) => boolean;
  loadRestoreItems: (record: WorkspaceRestoreRecord) => WorkspaceRestoreItem[];
  withExclusiveLock: <T>(physicalWorkspaceId: string, action: (isolation?: WorkspaceRestoreIsolationContext) => T) => T;
  acquirePreviewIsolation?: (physicalWorkspaceId: string, now: number) => WorkspaceRestoreIsolationContext | null;
}

const RESTORE_NOTICE = "恢复仅影响当前工作区现场，远端分支、提交和 MR 保持不变。";

/**
 * Load verified baseline recovery entries from WorkspaceRecoveryArtifactStore and pair them
 * with the attempt's last trusted taskEnd fingerprints from WorkspaceCheckpointStore (spec §5.2).
 * Fails closed with WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED if no trusted checkpoint exists.
 */
export function loadRestoreItemsFromStores(
  artifactStore: WorkspaceRecoveryArtifactStore,
  checkpointStore: WorkspaceCheckpointStore,
  record: WorkspaceRestoreRecord,
): WorkspaceRestoreItem[] {
  const checkpoint = checkpointStore.get(record.workAttemptId);
  if (!checkpoint) {
    throw new Error("WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED");
  }
  const artifact = artifactStore.inspect(record.artifactId, record.manifestDigest);
  const checkpointByRepo = new Map(checkpoint.repositories.map((repo) => [repo.repositoryId, repo]));
  const items: WorkspaceRestoreItem[] = [];
  for (const repo of artifact.repositories) {
    const repoCheckpoint = checkpointByRepo.get(repo.repositoryId);
    if (!repoCheckpoint) {
      throw new Error("WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED");
    }
    for (const entry of repo.entries) {
      const relativePath = entry.pathBytes.toString("utf8");
      const taskEnd = repoCheckpoint.paths[relativePath];
      if (!taskEnd) {
        throw new Error("WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED");
      }
      items.push({
        repositoryId: repo.repositoryId,
        repositoryPath: repo.repositoryPath,
        relativePath,
        baseline: entry,
        taskEnd,
      });
    }
  }
  return items;
}

function mapErrorStatus(message: string): number {
  if (message === "WORKSPACE_RECOVERY_MISSING") return 404;
  if (message === "WORKSPACE_RECOVERY_EXPIRED") return 410;
  if (
    message === "WORKSPACE_RESTORE_CONFLICT" ||
    message === "WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED" ||
    message === "WORKSPACE_LEASE_STALE" ||
    message === "WORKSPACE_LEASE_BUSY" ||
    message === "WORKSPACE_LEASE_RECOVERY_REQUIRED"
  ) {
    return 409;
  }
  if (message === "WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE") return 503;
  if (message === "WORKSPACE_RESTORE_OPERATOR_REQUIRED") return 400;
  return 500;
}

export function handleWorkspaceRestorePreview(
  ctx: WorkspaceRestoreHttpContext,
  input: { principalId: string; workAttemptId: string; now?: number },
): WorkspaceRestoreHttpResult {
  const now = input.now ?? Date.now();
  const existing = ctx.restoreRecordStore.get(input.workAttemptId);
  if (!existing) return { statusCode: 404, body: { error: "WORKSPACE_RECOVERY_MISSING" } };
  if (!ctx.hasWritePermission(input.principalId, existing.workItemId)) {
    return { statusCode: 403, body: { error: "WORKSPACE_RESTORE_FORBIDDEN" } };
  }
  try {
    const record = ctx.restoreRecordStore.assertRestorable(input.workAttemptId, now);
    const isolation = ctx.acquirePreviewIsolation?.(record.physicalWorkspaceId, now) ?? null;
    if (!isolation) {
      throw new Error("WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE");
    }
    const items = ctx.loadRestoreItems(record);
    const preview: WorkspaceRestorePreview = previewWorkspaceRestore({
      workspaceRoot: record.physicalWorkspaceId,
      items,
      isolation,
    });
    return {
      statusCode: 200,
      body: {
        status: "ok",
        workItemId: record.workItemId,
        workAttemptId: record.workAttemptId,
        expiresAt: record.expiresAt,
        restoreStatus: record.status,
        notice: RESTORE_NOTICE,
        preview,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "WORKSPACE_RESTORE_PREVIEW_FAILED";
    return { statusCode: mapErrorStatus(message), body: { error: message } };
  }
}

export function handleWorkspaceRestoreApply(
  ctx: WorkspaceRestoreHttpContext,
  input: { principalId: string; workAttemptId: string; confirmed: boolean; now?: number },
): WorkspaceRestoreHttpResult {
  const now = input.now ?? Date.now();
  const existing = ctx.restoreRecordStore.get(input.workAttemptId);
  if (!existing) return { statusCode: 404, body: { error: "WORKSPACE_RECOVERY_MISSING" } };
  if (!ctx.hasWritePermission(input.principalId, existing.workItemId)) {
    return { statusCode: 403, body: { error: "WORKSPACE_RESTORE_FORBIDDEN" } };
  }
  if (input.confirmed !== true) {
    return { statusCode: 400, body: { error: "WORKSPACE_RESTORE_CONFIRMATION_REQUIRED" } };
  }
  try {
    return ctx.withExclusiveLock(existing.physicalWorkspaceId, (isolation) => {
      const record = ctx.restoreRecordStore.assertRestorable(input.workAttemptId, now);
      const items = ctx.loadRestoreItems(record);
      const applied = applyWorkspaceRestore({
        workspaceRoot: record.physicalWorkspaceId,
        items,
        operator: input.principalId,
        now,
        isolation,
      });
      ctx.restoreRecordStore.appendLogs(record.workAttemptId, applied.restored);
      ctx.restoreRecordStore.setStatus(record.workAttemptId, "restored", now);
      return {
        statusCode: 200,
        body: {
          status: "restored",
          workItemId: record.workItemId,
          workAttemptId: record.workAttemptId,
          notice: RESTORE_NOTICE,
          restored: applied.restored,
        },
      };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "WORKSPACE_RESTORE_APPLY_FAILED";
    return { statusCode: mapErrorStatus(message), body: { error: message } };
  }
}
