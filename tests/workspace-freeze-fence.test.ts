import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assertWorkspaceFreezeFence, withWorkspaceFreezeFence } from "../src/expert-platform/workspace-freeze-fence.js";

test("workspace freeze fence requires active task and target leases and an inherited workspace binding", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE expert_tasks(task_id TEXT,run_id TEXT,worker_id TEXT,fencing INTEGER,status TEXT,lease_until INTEGER,cancellation_requested INTEGER,work_item_id TEXT,work_attempt_id TEXT,workspace_key TEXT,deployment_id TEXT,deployment_config_version INTEGER);
    CREATE TABLE work_workspaces(workspace_key TEXT,work_item_id TEXT,work_attempt_id TEXT,owner_worker_id TEXT,execution_environment_json TEXT);
    CREATE TABLE work_attempts(work_item_id TEXT,work_attempt_id TEXT,parent_work_attempt_id TEXT,status TEXT);
    CREATE TABLE work_items(work_item_id TEXT,active_work_attempt_id TEXT,status TEXT);
    CREATE TABLE execution_target_leases(target_ref TEXT,work_item_id TEXT,worker_id TEXT,fencing INTEGER,lease_until INTEGER,quarantined INTEGER);
    INSERT INTO expert_tasks VALUES('task','run','worker',2,'running',200,0,'work','child','workspace','deployment',1);
    INSERT INTO work_workspaces VALUES('workspace','work','parent','worker','{"kind":"ssh-target","targetRef":"target","targetConfigRevision":"cccccccccccccccc","workspaceKey":"workspace","ownerWorkerId":"worker"}');
    INSERT INTO work_attempts VALUES('work','child','parent','active');
    INSERT INTO work_attempts VALUES('work','parent',NULL,'succeeded');
    INSERT INTO work_items VALUES('work','child','running');
    INSERT INTO execution_target_leases VALUES('target','work','worker',3,200,0);
  `);
  const input = { taskId: "task", runId: "run", workerId: "worker", taskFencing: 2, workItemId: "work", workAttemptId: "child", workspaceKey: "workspace", targetRef: "target", targetConfigRevision: "c".repeat(16), deploymentId: "deployment", deploymentConfigVersion: 1, targetFencing: 3, now: 100 };
  try {
    assert.throws(() => assertWorkspaceFreezeFence(db, input), /INVALID_WORKSPACE_FREEZE_FENCE/);
    db.exec("BEGIN IMMEDIATE");
    assert.doesNotThrow(() => assertWorkspaceFreezeFence(db, input));
    assert.throws(() => assertWorkspaceFreezeFence(db, { ...input, now: -1 }), /INVALID_WORKSPACE_FREEZE_FENCE/);
    db.exec("UPDATE work_items SET status='cancelled'");
    assert.throws(() => assertWorkspaceFreezeFence(db, input), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE work_items SET status='running'; UPDATE work_items SET active_work_attempt_id=NULL");
    assert.throws(() => assertWorkspaceFreezeFence(db, input), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE work_items SET active_work_attempt_id='child'; UPDATE work_attempts SET status='failed' WHERE work_attempt_id='child'");
    assert.throws(() => assertWorkspaceFreezeFence(db, input), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE work_attempts SET status='active' WHERE work_attempt_id='child'");
    for (const changed of [
      { taskFencing: 1 }, { targetFencing: 2 }, { runId: "old" }, { workerId: "other" },
      { workItemId: "other" }, { workAttemptId: "other" }, { workspaceKey: "other" },
      { targetRef: "other" }, { now: 200 },
    ]) assert.throws(() => assertWorkspaceFreezeFence(db, { ...input, ...changed }), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE expert_tasks SET lease_until=100");
    assert.throws(() => assertWorkspaceFreezeFence(db, input), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE expert_tasks SET lease_until=99");
    assert.throws(() => assertWorkspaceFreezeFence(db, input), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE expert_tasks SET lease_until=200; UPDATE execution_target_leases SET lease_until=100");
    assert.throws(() => assertWorkspaceFreezeFence(db, input), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE execution_target_leases SET lease_until=200; UPDATE expert_tasks SET cancellation_requested=1");
    assert.throws(() => assertWorkspaceFreezeFence(db, input), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE expert_tasks SET cancellation_requested=0; UPDATE execution_target_leases SET quarantined=1");
    assert.throws(() => assertWorkspaceFreezeFence(db, input), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE execution_target_leases SET quarantined=0; UPDATE work_attempts SET parent_work_attempt_id='child'");
    assert.throws(() => assertWorkspaceFreezeFence(db, input), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("UPDATE work_attempts SET parent_work_attempt_id='parent'; UPDATE work_workspaces SET work_attempt_id='child'; DELETE FROM work_attempts WHERE work_attempt_id='child'");
    assert.throws(() => assertWorkspaceFreezeFence(db, input), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("INSERT INTO work_attempts VALUES('work','child','parent','active'); UPDATE work_workspaces SET work_attempt_id='parent'; UPDATE work_workspaces SET execution_environment_json='{}'");
    assert.throws(() => assertWorkspaceFreezeFence(db, input), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    db.exec("ROLLBACK");
    db.exec("CREATE TABLE records(value TEXT)");
    withWorkspaceFreezeFence(db, input, () => db.prepare("INSERT INTO records VALUES(?)").run("saved"));
    assert.equal((db.prepare("SELECT count(*) AS n FROM records").get() as { n: number }).n, 1);
    assert.throws(() => withWorkspaceFreezeFence(db, input, () => {
      db.prepare("INSERT INTO records VALUES(?)").run("rollback");
      throw new Error("failure");
    }), /failure/);
    assert.equal((db.prepare("SELECT count(*) AS n FROM records").get() as { n: number }).n, 1);
    assert.throws(() => withWorkspaceFreezeFence(db, { ...input, taskFencing: 1 }, () => {
      db.prepare("INSERT INTO records VALUES(?)").run("stale");
    }), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    assert.equal((db.prepare("SELECT count(*) AS n FROM records").get() as { n: number }).n, 1);
    assert.throws(() => withWorkspaceFreezeFence(db, input, () => {
      db.prepare("INSERT INTO records VALUES(?)").run("async");
      return Promise.resolve();
    }), /WORKSPACE_FREEZE_ASYNC_ACTION/);
    assert.equal((db.prepare("SELECT count(*) AS n FROM records").get() as { n: number }).n, 1);
    db.exec("BEGIN IMMEDIATE");
    assert.throws(() => withWorkspaceFreezeFence(db, input, () => undefined), /WORKSPACE_FREEZE_TRANSACTION_ACTIVE/);
    db.exec("ROLLBACK");
  } finally { db.close(); }
});
