import {
  applyWorkspaceRestore,
  previewWorkspaceRestore,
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
  withExclusiveLock: <T>(physicalWorkspaceId: string, action: () => T) => T;
}

const RESTORE_NOTICE = "恢复仅影响当前工作区现场，远端分支、提交和 MR 保持不变。";

function mapErrorStatus(message: string): number {
  if (message === "WORKSPACE_RECOVERY_MISSING") return 404;
  if (message === "WORKSPACE_RECOVERY_EXPIRED") return 410;
  if (message === "WORKSPACE_RESTORE_CONFLICT" || message === "WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED") return 409;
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
    const items = ctx.loadRestoreItems(record);
    const preview: WorkspaceRestorePreview = previewWorkspaceRestore({
      workspaceRoot: record.physicalWorkspaceId,
      items,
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
    return ctx.withExclusiveLock(existing.physicalWorkspaceId, () => {
      const record = ctx.restoreRecordStore.assertRestorable(input.workAttemptId, now);
      const items = ctx.loadRestoreItems(record);
      const applied = applyWorkspaceRestore({
        workspaceRoot: record.physicalWorkspaceId,
        items,
        operator: input.principalId,
        now,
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
