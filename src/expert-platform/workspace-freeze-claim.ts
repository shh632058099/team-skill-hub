import type { DatabaseSync } from "node:sqlite";

/** Resolve identities on the caller's transaction connection; this alone does not authorize a freeze. */
export function resolveWorkspaceFreezeClaim(db: DatabaseSync, input: {
  runId: string; workerId: string; taskFencing: number; workspaceKey: string; now: number;
}): { taskId: string; workItemId: string; workAttemptId: string; deploymentId: string; deploymentConfigVersion: number; snapshotJson: string } {
  if (!db.isTransaction) throw new Error("WORKSPACE_FREEZE_TRANSACTION_REQUIRED");
  if (!Number.isSafeInteger(input.now) || input.now < 0 || !Number.isSafeInteger(input.taskFencing) || input.taskFencing < 1 ||
      [input.runId, input.workerId, input.workspaceKey].some((value) => typeof value !== "string" || !value)) throw new Error("INVALID_WORKSPACE_FREEZE_CLAIM");
  const rows = db.prepare(`SELECT t.task_id,t.work_item_id,t.work_attempt_id,t.deployment_id,t.deployment_config_version,t.deployment_snapshot_json
    FROM expert_tasks t JOIN expert_runs r ON r.run_id=t.run_id AND r.task_id=t.task_id AND r.worker_id=t.worker_id AND r.fencing=t.fencing AND r.status='running'
    WHERE t.run_id=? AND t.worker_id=? AND t.fencing=? AND t.workspace_key=? AND t.status='running'
    AND t.lease_until>? AND t.cancellation_requested=0 AND t.schema_version=3`).all(input.runId, input.workerId, input.taskFencing, input.workspaceKey, input.now);
  if (rows.length !== 1) throw new Error("WORKSPACE_FREEZE_FENCE_REJECTED");
  const row = rows[0]!;
  if ([row.task_id, row.work_item_id, row.work_attempt_id, row.deployment_id, row.deployment_snapshot_json].some((value) => typeof value !== "string" || !value) ||
      !Number.isSafeInteger(row.deployment_config_version) || Number(row.deployment_config_version) < 1) throw new Error("WORKSPACE_FREEZE_FENCE_REJECTED");
  return { taskId: row.task_id as string, workItemId: row.work_item_id as string, workAttemptId: row.work_attempt_id as string, deploymentId: row.deployment_id as string, deploymentConfigVersion: Number(row.deployment_config_version), snapshotJson: row.deployment_snapshot_json as string };
}
