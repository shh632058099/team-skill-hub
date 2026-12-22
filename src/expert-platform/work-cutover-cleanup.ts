import { DatabaseSync } from "node:sqlite";
import type { ExpertTaskStore } from "./task-store.js";
import type { WorkOrchestrationStore } from "./work-orchestration-store.js";

export interface CutoverAmbiguousRecord {
  table: string;
  id: string;
  reason: string;
}

export interface WorkCutoverCleanupOptions {
  dbPath: string;
  workStore: WorkOrchestrationStore;
  taskStore: ExpertTaskStore;
  /** Called first to freeze submissions and pause orchestration dispatch during cutover. */
  pauseDispatch: () => void | Promise<void>;
  /** Optional hook to wait for active worker task cancellations to reach terminal status. */
  waitForTerminalCancellation?: (taskIds: readonly string[]) => void | Promise<void>;
  now?: number;
}

export interface WorkCutoverCleanupReport {
  cancelledWorkItemIds: string[];
  cancelledTaskIds: string[];
  deletedWorkItemCount: number;
  deletedTaskCount: number;
  droppedLegacyTables: string[];
  preservedSharedCounts: {
    expertDefinitions: number;
    expertDeployments: number;
    unrelatedTasks: number;
  };
  ambiguousRecords: CutoverAmbiguousRecord[];
  verifiedClean: boolean;
}

const TERMINAL_WORK_STATUSES = new Set(["completed", "failed", "cancelled"]);
const TERMINAL_TASK_STATUSES = new Set(["succeeded", "failed", "cancelled"]);

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table) as
    { name?: string } | undefined;
  return Boolean(row?.name);
}

function countRows(db: DatabaseSync, table: string, where = "1=1"): number {
  if (!tableExists(db, table)) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number };
  return Number(row.n);
}

/**
 * Safely executes the one-time (and idempotent) Workflow-free cutover cleanup:
 * 1. Pauses orchestration dispatch and freezes new submissions.
 * 2. Cancels active test WorkItems and exclusively WorkItem-owned ExpertTasks, confirming terminal status.
 * 3. Deletes exclusively WorkItem-owned rows and drops legacy Workflow tables.
 * 4. Preserves shared Expert definitions, deployments, repositories, workers, and unrelated ExpertTasks.
 *    Ambiguous records that cannot be proven to belong exclusively to a WorkItem are left intact and reported.
 */
export async function runWorkflowFreeCutoverCleanup(
  options: WorkCutoverCleanupOptions,
): Promise<WorkCutoverCleanupReport> {
  const now = options.now ?? Date.now();
  await options.pauseDispatch();

  const db = new DatabaseSync(options.dbPath);
  try {
    db.exec("PRAGMA foreign_keys=ON;");

    const workRows = tableExists(db, "work_items")
      ? (db
          .prepare("SELECT work_item_id, principal_id, scope, status FROM work_items ORDER BY work_item_id")
          .all() as Array<{ work_item_id: string; principal_id: string; scope: string; status: string }>)
      : [];

    const ownedTasks = tableExists(db, "expert_tasks")
      ? (db
          .prepare(
            "SELECT task_id, principal_id, scope, status FROM expert_tasks WHERE work_item_id IS NOT NULL OR source_client='work_dag_collaboration' ORDER BY task_id",
          )
          .all() as Array<{ task_id: string; principal_id: string; scope: string; status: string }>)
      : [];

    const ambiguousRows = tableExists(db, "expert_tasks")
      ? (db
          .prepare(
            "SELECT task_id FROM expert_tasks WHERE work_item_id IS NULL AND COALESCE(source_client,'')<>'work_dag_collaboration' AND (idempotency_key LIKE 'work:%' OR idempotency_key LIKE 'dag:%' OR idempotency_key LIKE 'collaboration:%') ORDER BY task_id",
          )
          .all() as Array<{ task_id: string }>)
      : [];

    const ambiguousRecords: CutoverAmbiguousRecord[] = ambiguousRows.map((row) => ({
      table: "expert_tasks",
      id: String(row.task_id),
      reason: "WORK_LIKE_KEY_WITHOUT_WORK_ITEM_ID",
    }));

    const cancelledWorkItemIds: string[] = [];
    for (const row of workRows) {
      if (!TERMINAL_WORK_STATUSES.has(row.status)) {
        const work = options.workStore.getWork(row.work_item_id, row.principal_id, row.scope);
        if (work.activeWorkAttemptId) {
          options.workStore.finishWorkAttempt(
            work.workItemId,
            work.activeWorkAttemptId,
            work.principalId,
            work.scope,
            work.stateRevision,
            "cancelled",
            "cancelled",
            now,
          );
        } else {
          options.workStore.transitionWork(
            work.workItemId,
            work.principalId,
            work.scope,
            work.stateRevision,
            "cancelled",
            now,
          );
        }
        cancelledWorkItemIds.push(row.work_item_id);
      }
    }

    const cancelledTaskIds: string[] = [];
    for (const task of ownedTasks) {
      if (!TERMINAL_TASK_STATUSES.has(task.status)) {
        options.taskStore.cancel(task.task_id, task.principal_id, task.scope);
        cancelledTaskIds.push(task.task_id);
      }
    }

    if (cancelledTaskIds.length > 0 && options.waitForTerminalCancellation) {
      await options.waitForTerminalCancellation(cancelledTaskIds);
    }

    // Fail closed if any exclusively owned task is still actively running and unconfirmed terminal.
    if (ownedTasks.length > 0) {
      const stillActive = db
        .prepare(
          "SELECT task_id, status FROM expert_tasks WHERE (work_item_id IS NOT NULL OR source_client='work_dag_collaboration') AND status NOT IN ('succeeded','failed','cancelled')",
        )
        .all() as Array<{ task_id: string; status: string }>;
      if (stillActive.length > 0) {
        throw new Error("CUTOVER_CANCELLATION_NOT_TERMINAL:" + stillActive.map((item) => item.task_id).join(","));
      }
    }

    const droppedLegacyTables: string[] = [];
    let deletedWorkItemCount = 0;
    let deletedTaskCount = 0;

    db.exec("BEGIN IMMEDIATE");
    try {
      for (const table of ["work_change_requests", "work_publications"]) {
        if (tableExists(db, table)) {
          db.exec(`DELETE FROM ${table}`);
        }
      }

      if (tableExists(db, "work_items")) {
        const result = db.prepare("DELETE FROM work_items").run();
        deletedWorkItemCount = Number(result.changes);
      }

      if (ownedTasks.length > 0) {
        const taskIds = ownedTasks.map((t) => t.task_id);
        const placeholders = taskIds.map(() => "?").join(",");
        if (tableExists(db, "expert_task_collaborations")) {
          db.prepare(
            `DELETE FROM expert_task_collaborations WHERE parent_task_id IN (${placeholders}) OR child_task_id IN (${placeholders})`,
          ).run(...taskIds, ...taskIds);
        }
        if (tableExists(db, "expert_task_collaboration_capabilities")) {
          db.prepare(`DELETE FROM expert_task_collaboration_capabilities WHERE task_id IN (${placeholders})`).run(
            ...taskIds,
          );
        }
        if (tableExists(db, "expert_runtime_usage_observations") && tableExists(db, "expert_runs")) {
          db.prepare(
            `DELETE FROM expert_runtime_usage_observations WHERE run_id IN (SELECT run_id FROM expert_runs WHERE task_id IN (${placeholders}))`,
          ).run(...taskIds);
        }
        for (const childTable of [
          "expert_runtime_session_generations",
          "expert_run_turns",
          "expert_events",
          "expert_runs",
          "expert_task_feedback",
        ]) {
          if (tableExists(db, childTable)) {
            db.prepare(`DELETE FROM ${childTable} WHERE task_id IN (${placeholders})`).run(...taskIds);
          }
        }
        const delTasks = db.prepare(`DELETE FROM expert_tasks WHERE task_id IN (${placeholders})`).run(...taskIds);
        deletedTaskCount = Number(delTasks.changes);
      }

      for (const legacyTable of ["work_repository_workflow_defaults", "work_workflows"]) {
        if (tableExists(db, legacyTable)) {
          db.exec(`DROP TABLE ${legacyTable}`);
          droppedLegacyTables.push(legacyTable);
        }
      }

      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    const remainingWorks = countRows(db, "work_items");
    const remainingOwnedTasks = countRows(
      db,
      "expert_tasks",
      "work_item_id IS NOT NULL OR source_client='work_dag_collaboration'",
    );
    const hasLegacyTables = tableExists(db, "work_workflows") || tableExists(db, "work_repository_workflow_defaults");

    return {
      cancelledWorkItemIds,
      cancelledTaskIds,
      deletedWorkItemCount,
      deletedTaskCount,
      droppedLegacyTables,
      preservedSharedCounts: {
        expertDefinitions: countRows(db, "expert_definitions"),
        expertDeployments: countRows(db, "expert_deployments"),
        unrelatedTasks: countRows(
          db,
          "expert_tasks",
          "work_item_id IS NULL AND COALESCE(source_client,'')<>'work_dag_collaboration'",
        ),
      },
      ambiguousRecords,
      verifiedClean: remainingWorks === 0 && remainingOwnedTasks === 0 && !hasLegacyTables,
    };
  } finally {
    db.close();
  }
}
