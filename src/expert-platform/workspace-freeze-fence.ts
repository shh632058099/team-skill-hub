import type { DatabaseSync } from "node:sqlite";

export interface WorkspaceFreezeFence {
  taskId: string;
  runId: string;
  workerId: string;
  taskFencing: number;
  workItemId: string;
  workAttemptId: string;
  workspaceKey: string;
  environmentKind?: "ssh-target" | "docker";
  targetRef: string;
  targetConfigRevision: string;
  deploymentId: string;
  deploymentConfigVersion: number;
  targetFencing: number;
  now: number;
}

export interface WorkspaceFreezeAuthorization {
  deploymentId: string;
  configVersion: number;
  repositories: Array<{
    repositoryId: string;
    sourceUrl: string;
    branch: string;
    credentialRef?: string;
    publicationPolicy?: unknown;
    verificationPolicy?: unknown;
    repositoryPath: string;
    editablePaths: string[];
  }>;
  verificationSteps: unknown[];
}

/** Execute synchronous database work under a write transaction after checking both lease fences.
 * The callback must perform all database writes on this connection and must not perform asynchronous work.
 * This primitive does not authorize or freeze a baseline by itself.
 */
export function withWorkspaceFreezeFence<T>(db: DatabaseSync, input: WorkspaceFreezeFence, action: () => T): T {
  if (db.isTransaction) throw new Error("WORKSPACE_FREEZE_TRANSACTION_ACTIVE");
  db.exec("BEGIN IMMEDIATE");
  try {
    assertWorkspaceFreezeFence(db, input);
    const result = action();
    if (result && typeof (result as { then?: unknown }).then === "function")
      throw new Error("WORKSPACE_FREEZE_ASYNC_ACTION");
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/** Validate both leases on the caller's transaction connection. Does not freeze or authorize a baseline. */
export function assertWorkspaceFreezeFence(db: DatabaseSync, input: WorkspaceFreezeFence): void {
  const envKind = input.environmentKind ?? "ssh-target";
  const isSshTarget = envKind === "ssh-target";
  if (
    !db.isTransaction ||
    !Number.isSafeInteger(input.now) ||
    input.now < 0 ||
    !Number.isSafeInteger(input.taskFencing) ||
    input.taskFencing < 1 ||
    (isSshTarget && (!Number.isSafeInteger(input.targetFencing) || input.targetFencing < 1)) ||
    !Number.isSafeInteger(input.deploymentConfigVersion) ||
    input.deploymentConfigVersion < 1 ||
    [
      input.taskId,
      input.runId,
      input.workerId,
      input.workItemId,
      input.workAttemptId,
      input.workspaceKey,
      input.deploymentId,
      ...(isSshTarget ? [input.targetRef, input.targetConfigRevision] : []),
    ].some((value) => typeof value !== "string" || !value)
  ) {
    throw new Error("INVALID_WORKSPACE_FREEZE_FENCE");
  }
  const task = db
    .prepare(
      `SELECT 1 FROM expert_tasks WHERE task_id=? AND run_id=? AND worker_id=?
    AND fencing=? AND status='running' AND lease_until>? AND cancellation_requested=0
    AND work_item_id=? AND work_attempt_id=? AND workspace_key=? AND deployment_id=? AND deployment_config_version=?`,
    )
    .get(
      input.taskId,
      input.runId,
      input.workerId,
      input.taskFencing,
      input.now,
      input.workItemId,
      input.workAttemptId,
      input.workspaceKey,
      input.deploymentId,
      input.deploymentConfigVersion,
    );
  if (!task) throw new Error("WORKSPACE_FREEZE_FENCE_REJECTED");
  const activeAttempt = db
    .prepare(
      `SELECT 1 FROM work_items w JOIN work_attempts a
    ON a.work_item_id=w.work_item_id AND a.work_attempt_id=w.active_work_attempt_id
    WHERE w.work_item_id=? AND w.status='running' AND a.work_attempt_id=? AND a.status='active'`,
    )
    .get(input.workItemId, input.workAttemptId);
  if (!activeAttempt) throw new Error("WORKSPACE_FREEZE_FENCE_REJECTED");
  const workspace = db
    .prepare(
      `SELECT work_attempt_id,owner_worker_id,execution_environment_json
    FROM work_workspaces WHERE workspace_key=? AND work_item_id=?`,
    )
    .get(input.workspaceKey, input.workItemId) as
    { work_attempt_id: string; owner_worker_id: string | null; execution_environment_json: string | null } | undefined;
  if (!workspace || workspace.owner_worker_id !== input.workerId) throw new Error("WORKSPACE_FREEZE_FENCE_REJECTED");
  if (isSshTarget) {
    if (!workspace.execution_environment_json) throw new Error("WORKSPACE_FREEZE_FENCE_REJECTED");
    let binding: {
      kind?: unknown;
      targetRef?: unknown;
      targetConfigRevision?: unknown;
      workspaceKey?: unknown;
      ownerWorkerId?: unknown;
    };
    try {
      binding = JSON.parse(workspace.execution_environment_json);
    } catch {
      throw new Error("WORKSPACE_FREEZE_FENCE_REJECTED");
    }
    if (
      !binding ||
      binding.kind !== "ssh-target" ||
      binding.targetRef !== input.targetRef ||
      binding.targetConfigRevision !== input.targetConfigRevision ||
      !/^[a-f0-9]{16}$/.test(input.targetConfigRevision) ||
      binding.workspaceKey !== input.workspaceKey ||
      binding.ownerWorkerId !== input.workerId
    )
      throw new Error("WORKSPACE_FREEZE_FENCE_REJECTED");
  } else if (workspace.execution_environment_json) {
    let binding: { kind?: unknown; workspaceKey?: unknown; ownerWorkerId?: unknown };
    try {
      binding = JSON.parse(workspace.execution_environment_json);
    } catch {
      throw new Error("WORKSPACE_FREEZE_FENCE_REJECTED");
    }
    if (
      !binding ||
      (binding.kind !== "ephemeral-docker" && binding.kind !== "docker" && binding.kind !== "local") ||
      binding.workspaceKey !== input.workspaceKey ||
      binding.ownerWorkerId !== input.workerId
    )
      throw new Error("WORKSPACE_FREEZE_FENCE_REJECTED");
  }
  let attempt = input.workAttemptId;
  const visited = new Set<string>();
  while (attempt && !visited.has(attempt) && attempt !== workspace.work_attempt_id) {
    visited.add(attempt);
    const row = db
      .prepare("SELECT parent_work_attempt_id FROM work_attempts WHERE work_item_id=? AND work_attempt_id=?")
      .get(input.workItemId, attempt) as { parent_work_attempt_id: string | null } | undefined;
    attempt = row?.parent_work_attempt_id ?? "";
  }
  if (
    attempt !== workspace.work_attempt_id ||
    !db.prepare("SELECT 1 FROM work_attempts WHERE work_item_id=? AND work_attempt_id=?").get(input.workItemId, attempt)
  )
    throw new Error("WORKSPACE_FREEZE_FENCE_REJECTED");
  if (isSshTarget) {
    const lease = db
      .prepare(
        `SELECT 1 FROM execution_target_leases WHERE target_ref=? AND work_item_id=?
      AND worker_id=? AND fencing=? AND lease_until>? AND quarantined=0`,
      )
      .get(input.targetRef, input.workItemId, input.workerId, input.targetFencing, input.now);
    if (!lease) throw new Error("WORKSPACE_FREEZE_FENCE_REJECTED");
  }
}
