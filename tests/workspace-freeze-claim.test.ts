import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { resolveWorkspaceFreezeClaim } from "../src/expert-platform/workspace-freeze-claim.js";

test("freeze claim derives work and deployment identities from a live v3 task inside a transaction", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE expert_tasks(task_id TEXT, run_id TEXT, worker_id TEXT, fencing INTEGER, status TEXT, lease_until INTEGER, cancellation_requested INTEGER, workspace_key TEXT, schema_version INTEGER, work_item_id TEXT, work_attempt_id TEXT, deployment_id TEXT, deployment_config_version INTEGER, deployment_snapshot_json TEXT);
      CREATE TABLE expert_runs(run_id TEXT,task_id TEXT,worker_id TEXT,fencing INTEGER,status TEXT);
      INSERT INTO expert_tasks VALUES ('task','run','worker',2,'running',200,0,'workspace',3,'work','attempt','deployment',4,'{}');
      INSERT INTO expert_runs VALUES ('run','task','worker',2,'running');`);
    const request = { runId: "run", workerId: "worker", taskFencing: 2, workspaceKey: "workspace", now: 100 };
    assert.throws(() => resolveWorkspaceFreezeClaim(db, request), /WORKSPACE_FREEZE_TRANSACTION_REQUIRED/);
    db.exec("BEGIN IMMEDIATE");
    assert.deepEqual(resolveWorkspaceFreezeClaim(db, request), { taskId: "task", workItemId: "work", workAttemptId: "attempt", deploymentId: "deployment", deploymentConfigVersion: 4, snapshotJson: "{}" });
    assert.throws(() => resolveWorkspaceFreezeClaim(db, { ...request, now: 200 }), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    assert.throws(() => resolveWorkspaceFreezeClaim(db, { ...request, now: -1 }), /INVALID_WORKSPACE_FREEZE_CLAIM/);
    db.exec("UPDATE expert_runs SET status='failed'");
    assert.throws(() => resolveWorkspaceFreezeClaim(db, request), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE expert_runs SET status='running'; UPDATE expert_runs SET worker_id='other'");
    assert.throws(() => resolveWorkspaceFreezeClaim(db, request), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE expert_runs SET worker_id='worker'; UPDATE expert_runs SET fencing=3");
    assert.throws(() => resolveWorkspaceFreezeClaim(db, request), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE expert_runs SET fencing=2");
    for (const changed of [{ workerId: "other" }, { runId: "other" }, { workspaceKey: "other" }, { taskFencing: 1 }])
      assert.throws(() => resolveWorkspaceFreezeClaim(db, { ...request, ...changed }), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE expert_tasks SET cancellation_requested=1");
    assert.throws(() => resolveWorkspaceFreezeClaim(db, request), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE expert_tasks SET cancellation_requested=0, status='queued'");
    assert.throws(() => resolveWorkspaceFreezeClaim(db, request), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE expert_tasks SET status='running', work_item_id=NULL");
    assert.throws(() => resolveWorkspaceFreezeClaim(db, request), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE expert_tasks SET work_item_id='work', deployment_snapshot_json=NULL");
    assert.throws(() => resolveWorkspaceFreezeClaim(db, request), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE expert_tasks SET deployment_snapshot_json='{}', deployment_config_version=0");
    assert.throws(() => resolveWorkspaceFreezeClaim(db, request), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE expert_tasks SET deployment_config_version=4, schema_version=2");
    assert.throws(() => resolveWorkspaceFreezeClaim(db, request), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE expert_tasks SET schema_version=3; INSERT INTO expert_tasks SELECT * FROM expert_tasks");
    assert.throws(() => resolveWorkspaceFreezeClaim(db, request), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("ROLLBACK");
  } finally { db.close(); }
});
