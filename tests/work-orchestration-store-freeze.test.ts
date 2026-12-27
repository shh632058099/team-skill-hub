import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { WorkspaceRepositoryBaseInfo } from "../src/expert-platform/execution-backend.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import type { WorkspaceAuthorizationSnapshot } from "../src/expert-platform/workspace-authorization-snapshot.js";
import { WorkspaceRecoveryArtifactStore } from "../src/expert-platform/workspace-recovery-artifact-store.js";

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), "workstore-freeze-"));
  const dbPath = path.join(root, "runtime.db");
  const tasks = new ExpertTaskStore(dbPath);
  const work = new WorkOrchestrationStore(dbPath);
  const db = new DatabaseSync(dbPath);

  const snapshot: WorkspaceAuthorizationSnapshot = {
    version: 1,
    deploymentId: "dep-1",
    configVersion: 1,
    verificationSteps: [],
    repositories: [
      {
        repository: { id: "repo-a", url: "https://example.org/repo-a.git", branch: "main" },
        repositoryPath: ".",
        editablePaths: ["meta-app"],
      },
      {
        repository: { id: "repo-b", url: "https://example.org/repo-b.git", branch: "main" },
        repositoryPath: "bsp",
        editablePaths: ["meta-board"],
      },
    ],
  };

  const deploymentSnapshot = {
    deploymentId: "dep-1",
    configVersion: 1,
    workspaceAuthorization: snapshot,
    executor: { environment: { kind: "ssh-target", targetRef: "target-a" } },
  };

  const indexBytesA = Buffer.from("index-a");
  const indexBytesB = Buffer.from("index-b");
  const dirtyContentA = Buffer.from("dirty-a");
  const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

  const baselines: WorkspaceRepositoryBaseInfo[] = [
    {
      repositoryPath: ".",
      repositoryIdentity: "/srv/demo",
      editablePaths: ["meta-app"],
      baseCommit: "a".repeat(40),
      branch: "main",
      detached: false,
      initialSummary: {
        baseCommit: "a".repeat(40),
        changedFiles: ["meta-app/version.c"],
        addedFiles: [],
        deletedFiles: [],
        diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
        contentRevision: "1".repeat(64),
      },
      initialDirtyDigests: {
        "meta-app/version.c": `100644:${sha256(dirtyContentA)}`,
      },
      indexDigest: sha256(Buffer.from("stage-a")),
      rawIndexDigest: sha256(indexBytesA),
      stagedPaths: [],
    },
    {
      repositoryPath: "bsp",
      repositoryIdentity: "/srv/demo/bsp",
      editablePaths: ["meta-board"],
      baseCommit: "b".repeat(40),
      branch: "main",
      detached: false,
      initialSummary: {
        baseCommit: "b".repeat(40),
        changedFiles: [],
        addedFiles: [],
        deletedFiles: [],
        diffStat: { filesChanged: 0, insertions: 0, deletions: 0 },
        contentRevision: "2".repeat(64),
      },
      initialDirtyDigests: {},
      indexDigest: sha256(Buffer.from("stage-b")),
      rawIndexDigest: sha256(indexBytesB),
      stagedPaths: [],
    },
  ];

  const targetConfigRevision = "c".repeat(16);
  const binding = {
    kind: "ssh-target",
    targetRef: "target-a",
    targetConfigRevision,
    workspaceKey: "ws-1",
    ownerWorkerId: "worker-1",
  };

  db.prepare(
    `INSERT INTO work_items (work_item_id,principal_id,scope,idempotency_key,request_digest,source_type,title,description,status,active_work_attempt_id,state_revision,orchestration_engine,current_requirement_revision,current_dag_revision,orchestration_epoch,created_at,updated_at,workspace_mutation_authorization,user_requirements_json,pinned_policy_obligations_json,policy_context_seed_json)
     VALUES ('wi-1','p-1','team','wi-idem-1','req-dig-1','api','Demo','Multi-repo demo','running','att-1',1,'dynamic-dag',1,1,1,10,10,'allowed','[]','[]','{}')`,
  ).run();
  db.prepare(
    `INSERT INTO work_attempts (work_attempt_id,work_item_id,parent_work_attempt_id,sequence,reason,status,expert_id,deployment_id,deployment_config_version,run_count,started_at)
     VALUES ('att-1','wi-1',NULL,1,'initial','active','exp-1','dep-1',1,1,10)`,
  ).run();
  db.prepare(
    `INSERT INTO work_workspaces (workspace_id,workspace_key,work_item_id,work_attempt_id,owner_worker_id,path,state,cleanup_policy,execution_environment_json,created_at,last_used_at)
     VALUES ('ws-id-1','ws-1','wi-1','att-1','worker-1','/srv/demo','ready','retain',?,10,10)`,
  ).run(JSON.stringify(binding));
  db.prepare(
    `INSERT INTO execution_target_leases (target_ref,work_item_id,worker_id,fencing,lease_until,quarantined,updated_at)
     VALUES ('target-a','wi-1','worker-1',3,500,0,10)`,
  ).run();
  db.prepare(
    `INSERT INTO expert_tasks (task_id,principal_id,scope,idempotency_key,request_digest,problem,execution_kind,expert_id,selection_mode,schema_version,cancellation_requested,status,fencing,continuation_count,run_id,worker_id,lease_until,work_item_id,work_attempt_id,workspace_key,deployment_id,deployment_config_version,deployment_snapshot_json)
     VALUES ('task-1','p-1','team','idem-1','dig-1','demo','agent','exp-1','explicit',3,0,'running',2,0,'run-1','worker-1',500,'wi-1','att-1','ws-1','dep-1',1,?)`,
  ).run(JSON.stringify(deploymentSnapshot));
  db.prepare(
    `INSERT INTO expert_runs (run_id,task_id,worker_id,fencing,status)
     VALUES ('run-1','task-1','worker-1',2,'running')`,
  ).run();

  const recoveryArtifactStore = new WorkspaceRecoveryArtifactStore(path.join(root, "recovery"));
  const recoveryArtifact = recoveryArtifactStore.create({
    physicalWorkspaceId: "/srv/demo",
    workItemId: "wi-1",
    workAttemptId: "att-1",
    workspaceKey: "ws-1",
    repositories: [
      {
        repositoryId: "repo-a",
        repositoryPath: ".",
        baseCommit: "a".repeat(40),
        branch: "main",
        detached: false,
        indexBytes: indexBytesA,
        entries: [{ pathBytes: Buffer.from("meta-app/version.c"), type: "file", mode: 0o100644, content: dirtyContentA }],
      },
      {
        repositoryId: "repo-b",
        repositoryPath: "bsp",
        baseCommit: "b".repeat(40),
        branch: "main",
        detached: false,
        indexBytes: indexBytesB,
        entries: [],
      },
    ],
  });

  const frozenJson = () =>
    (db.prepare("SELECT base_commit_frozen_json AS frozen FROM work_workspaces WHERE workspace_key='ws-1'").get() as {
      frozen: string | null;
    }).frozen;

  const cleanup = () => {
    db.close();
    work.close();
    tasks.close();
    rmSync(root, { recursive: true, force: true });
  };

  return { work, db, baselines, recoveryArtifactStore, recoveryArtifact, targetConfigRevision, frozenJson, cleanup };
}

test("WorkOrchestrationStore freezes two-repository baseline atomically and returns canonical record on retry", () => {
  const ctx = setup();
  try {
    const first = ctx.work.freezeAuthorizedWorkspaceBaseline({
      workerId: "worker-1",
      workspaceKey: "ws-1",
      runId: "run-1",
      taskFencing: 2,
      targetRef: "target-a",
      targetFencing: 3,
      targetConfigRevision: ctx.targetConfigRevision,
      baselines: ctx.baselines,
      recoveryArtifactStore: ctx.recoveryArtifactStore,
      recoveryArtifact: ctx.recoveryArtifact,
      now: 100,
    });
    assert.equal(first.alreadyFrozen, false);
    assert.equal(first.record.taskId, "task-1");
    assert.equal(first.record.workItemId, "wi-1");
    assert.equal(first.record.workAttemptId, "att-1");
    assert.equal(first.record.authorization.deploymentId, "dep-1");
    assert.equal(first.record.repositories.length, 2);
    assert.ok(ctx.frozenJson());

    const retry = ctx.work.freezeAuthorizedWorkspaceBaseline({
      workerId: "worker-1",
      workspaceKey: "ws-1",
      runId: "run-1",
      taskFencing: 2,
      targetRef: "target-a",
      targetFencing: 3,
      targetConfigRevision: ctx.targetConfigRevision,
      baselines: ctx.baselines,
      recoveryArtifactStore: ctx.recoveryArtifactStore,
      recoveryArtifact: ctx.recoveryArtifact,
      now: 150,
    });
    assert.equal(retry.alreadyFrozen, true);
    assert.deepEqual(retry.record, first.record);
  } finally {
    ctx.cleanup();
  }
});

test("WorkOrchestrationStore rejects stale task/target fencing, expiry, quarantine, and config mismatch without writing", () => {
  const ctx = setup();
  try {
    const baseInput = {
      workerId: "worker-1",
      workspaceKey: "ws-1",
      runId: "run-1",
      taskFencing: 2,
      targetRef: "target-a",
      targetFencing: 3,
      targetConfigRevision: ctx.targetConfigRevision,
      baselines: ctx.baselines,
      recoveryArtifactStore: ctx.recoveryArtifactStore,
      recoveryArtifact: ctx.recoveryArtifact,
      now: 100,
    };

    assert.throws(() => ctx.work.freezeAuthorizedWorkspaceBaseline({ ...baseInput, taskFencing: 99 }), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    assert.throws(() => ctx.work.freezeAuthorizedWorkspaceBaseline({ ...baseInput, now: 500 }), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    assert.throws(() => ctx.work.freezeAuthorizedWorkspaceBaseline({ ...baseInput, workerId: "worker-other" }), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    assert.throws(() => ctx.work.freezeAuthorizedWorkspaceBaseline({ ...baseInput, targetFencing: 99 }), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    assert.throws(() => ctx.work.freezeAuthorizedWorkspaceBaseline({ ...baseInput, targetConfigRevision: "d".repeat(16) }), /WORKSPACE_FREEZE_FENCE_REJECTED/);

    ctx.db.exec("UPDATE execution_target_leases SET quarantined=1 WHERE target_ref='target-a'");
    assert.throws(() => ctx.work.freezeAuthorizedWorkspaceBaseline(baseInput), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    ctx.db.exec("UPDATE execution_target_leases SET quarantined=0 WHERE target_ref='target-a'");

    ctx.db.exec("UPDATE expert_tasks SET cancellation_requested=1 WHERE task_id='task-1'");
    assert.throws(() => ctx.work.freezeAuthorizedWorkspaceBaseline(baseInput), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    ctx.db.exec("UPDATE expert_tasks SET cancellation_requested=0 WHERE task_id='task-1'");

    ctx.db.exec("UPDATE work_items SET status='blocked' WHERE work_item_id='wi-1'");
    assert.throws(() => ctx.work.freezeAuthorizedWorkspaceBaseline(baseInput), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    ctx.db.exec("UPDATE work_items SET status='running' WHERE work_item_id='wi-1'");

    ctx.db.exec("UPDATE work_workspaces SET path='relative/path' WHERE workspace_key='ws-1'");
    assert.throws(() => ctx.work.freezeAuthorizedWorkspaceBaseline(baseInput), /WORKSPACE_FREEZE_FENCE_REJECTED/);

    assert.equal(ctx.frozenJson(), null);
  } finally {
    ctx.cleanup();
  }
});
