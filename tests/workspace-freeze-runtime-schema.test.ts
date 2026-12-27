import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { resolveWorkspaceFreezeClaim } from "../src/expert-platform/workspace-freeze-claim.js";

test("normal runtime store construction provides freeze claim tables on a shared database", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "freeze-schema-"));
  const file = path.join(root, "runtime.db");
  const tasks = new ExpertTaskStore(file);
  const work = new WorkOrchestrationStore(file);
  const db = new DatabaseSync(file);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
    for (const name of ["expert_tasks", "expert_runs", "work_items", "work_attempts", "work_workspaces", "execution_target_leases"]) assert.ok(tables.includes(name), name);
    const workspaceColumns = db.prepare("PRAGMA table_info(work_workspaces)").all().map((row) => row.name);
    for (const name of ["workspace_key", "work_item_id", "work_attempt_id", "owner_worker_id", "execution_environment_json", "base_commit_frozen_json"]) assert.ok(workspaceColumns.includes(name), name);
    const taskColumns = db.prepare("PRAGMA table_info(expert_tasks)").all().map((row) => row.name);
    for (const name of ["task_id", "run_id", "worker_id", "fencing", "status", "lease_until", "cancellation_requested", "workspace_key", "schema_version", "work_item_id", "work_attempt_id", "deployment_id", "deployment_config_version", "deployment_snapshot_json"]) assert.ok(taskColumns.includes(name), name);
    db.exec("BEGIN IMMEDIATE");
    assert.throws(() => resolveWorkspaceFreezeClaim(db, { runId: "missing", workerId: "worker", taskFencing: 1, workspaceKey: "workspace", now: 1 }), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("ROLLBACK");
  } finally { db.close(); work.close(); tasks.close(); rmSync(root, { recursive: true, force: true }); }
});
