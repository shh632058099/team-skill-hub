import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as grpc from "@grpc/grpc-js";
import type { WorkspaceRepositoryBaseInfo } from "../src/expert-platform/execution-backend.js";
import {
  ExpertWorkerClient,
  startExpertWorkerGrpcServer,
} from "../src/expert-platform/grpc-transport.js";
import { PersistentWorkerRegistry } from "../src/expert-platform/persistent-worker-registry.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import type { WorkspaceAuthorizationSnapshot } from "../src/expert-platform/workspace-authorization-snapshot.js";
import { WorkspaceRecoveryArtifactStore } from "../src/expert-platform/workspace-recovery-artifact-store.js";
import { encodeWorkspaceRecoveryArtifactUpload } from "../src/expert-platform/workspace-recovery-upload-codec.js";

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

async function setupGrpc() {
  const root = mkdtempSync(path.join(os.tmpdir(), "grpc-v3-freeze-"));
  const dbPath = path.join(root, "runtime.db");
  const recoveryRoot = path.join(root, "recovery");
  const uploadRoot = path.join(root, "uploads");
  mkdirSync(uploadRoot, { mode: 0o700 });

  const tasks = new ExpertTaskStore(dbPath);
  const work = new WorkOrchestrationStore(dbPath);
  const workers = new PersistentWorkerRegistry(dbPath);
  const recoveryArtifactStore = new WorkspaceRecoveryArtifactStore(recoveryRoot);
  workers.enroll("worker-1", ["dev"]);
  workers.approve("worker-1");
  const workerCred = workers.issueCredential("worker-1");

  const db = new DatabaseSync(dbPath);
  const now = Date.now();
  const leaseUntil = now + 60_000;
  const targetConfigRevision = "c".repeat(16);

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

  const binding = {
    kind: "ssh-target",
    targetRef: "target-a",
    targetConfigRevision,
    workspaceKey: "ws-1",
    ownerWorkerId: "worker-1",
  };

  db.prepare(
    `INSERT INTO work_items (work_item_id,principal_id,scope,idempotency_key,request_digest,source_type,title,description,status,active_work_attempt_id,state_revision,orchestration_engine,current_requirement_revision,current_dag_revision,orchestration_epoch,created_at,updated_at,workspace_mutation_authorization,user_requirements_json,pinned_policy_obligations_json,policy_context_seed_json)
     VALUES ('wi-1','p-1','team','wi-idem-1','req-dig-1','api','Demo','Multi-repo demo','running','att-1',1,'dynamic-dag',1,1,1,?,?, 'allowed','[]','[]','{}')`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO work_attempts (work_attempt_id,work_item_id,parent_work_attempt_id,sequence,reason,status,expert_id,deployment_id,deployment_config_version,run_count,started_at)
     VALUES ('att-1','wi-1',NULL,1,'initial','active','exp-1','dep-1',1,1,?)`,
  ).run(now);
  db.prepare(
    `INSERT INTO work_workspaces (workspace_id,workspace_key,work_item_id,work_attempt_id,owner_worker_id,path,state,cleanup_policy,execution_environment_json,created_at,last_used_at)
     VALUES ('ws-id-1','ws-1','wi-1','att-1','worker-1','/srv/demo','ready','retain',?,?,?)`,
  ).run(JSON.stringify(binding), now, now);
  db.prepare(
    `INSERT INTO execution_target_leases (target_ref,work_item_id,worker_id,fencing,lease_until,quarantined,updated_at)
     VALUES ('target-a','wi-1','worker-1',3,?,0,?)`,
  ).run(leaseUntil, now);
  db.prepare(
    `INSERT INTO expert_tasks (task_id,principal_id,scope,idempotency_key,request_digest,problem,execution_kind,expert_id,selection_mode,schema_version,cancellation_requested,status,fencing,continuation_count,run_id,worker_id,lease_until,work_item_id,work_attempt_id,workspace_key,deployment_id,deployment_config_version,deployment_snapshot_json)
     VALUES ('task-1','p-1','team','idem-1','dig-1','demo','agent','exp-1','explicit',3,0,'running',2,0,'run-1','worker-1',?,'wi-1','att-1','ws-1','dep-1',1,?)`,
  ).run(leaseUntil, JSON.stringify(deploymentSnapshot));
  db.prepare(
    `INSERT INTO expert_runs (run_id,task_id,worker_id,fencing,status)
     VALUES ('run-1','task-1','worker-1',2,'running')`,
  ).run();

  const indexBytesA = Buffer.from("index-a");
  const indexBytesB = Buffer.from("index-b");
  const dirtyContentA = Buffer.from("dirty-a");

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

  const payloadBytes = encodeWorkspaceRecoveryArtifactUpload({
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

  const server = await startExpertWorkerGrpcServer(tasks, workers, "127.0.0.1:0", {
    workStore: work,
    recoveryArtifactStore,
    recoveryUploadRoot: uploadRoot,
  });
  const client = new ExpertWorkerClient(server.address, { workerId: "worker-1", credential: workerCred });

  const cleanup = async () => {
    client.close();
    await server.close();
    db.close();
    work.close();
    tasks.close();
    rmSync(root, { recursive: true, force: true });
  };

  return { client, baselines, payloadBytes, targetConfigRevision, cleanup };
}

test("gRPC UploadWorkspaceRecoveryArtifact + v3 FreezeWorkspaceBase works atomically and replays idempotently", async () => {
  const ctx = await setupGrpc();
  try {
    const mid = Math.floor(ctx.payloadBytes.length / 2);
    const chunks = [ctx.payloadBytes.subarray(0, mid), ctx.payloadBytes.subarray(mid)];
    const manifestDigest = sha256(ctx.payloadBytes);

    const uploaded = await ctx.client.uploadWorkspaceRecoveryArtifact({
      workerId: "worker-1",
      uploadId: "upload-1",
      manifestDigest,
      totalBytes: ctx.payloadBytes.length,
      chunks,
    });
    assert.ok(uploaded.artifact_id);
    assert.equal(uploaded.version, 1);

    // Replaying the same uploadId + digest returns the exact same server-issued artifact ref
    const replayed = await ctx.client.uploadWorkspaceRecoveryArtifact({
      workerId: "worker-1",
      uploadId: "upload-1",
      manifestDigest,
      totalBytes: ctx.payloadBytes.length,
      chunks,
    });
    assert.equal(replayed.artifact_id, uploaded.artifact_id);
    assert.equal(replayed.manifest_digest, uploaded.manifest_digest);

    // Conflict when reusing uploadId with a different digest
    await assert.rejects(
      () =>
        ctx.client.uploadWorkspaceRecoveryArtifact({
          workerId: "worker-1",
          uploadId: "upload-1",
          manifestDigest: "0".repeat(64),
          totalBytes: ctx.payloadBytes.length,
          chunks,
        }),
      (error: grpc.ServiceError) =>
        error.code === grpc.status.FAILED_PRECONDITION && error.details.includes("RECOVERY_UPLOAD_CONFLICT"),
    );

    // Legacy request without freezeSchemaVersion still fails closed for v3 workspace
    await assert.rejects(
      () =>
        ctx.client.freezeWorkspaceBase({
          workerId: "worker-1",
          workspaceKey: "ws-1",
          runId: "run-1",
          fencing: 2,
          targetRef: "target-a",
          targetFencing: 3,
          repositoryIdentity: "/srv/demo",
          baseCommit: "a".repeat(40),
          branch: "main",
          detached: false,
          initialSummaryJson: "{}",
        }),
      (error: grpc.ServiceError) =>
        error.code === grpc.status.FAILED_PRECONDITION && error.details.includes("MULTI_REPO_EXECUTION_NOT_SUPPORTED"),
    );

    // Unsupported freezeSchemaVersion fails closed
    await assert.rejects(
      () =>
        ctx.client.freezeWorkspaceBase({
          workerId: "worker-1",
          workspaceKey: "ws-1",
          runId: "run-1",
          fencing: 2,
          targetRef: "target-a",
          targetFencing: 3,
          targetConfigRevision: ctx.targetConfigRevision,
          repositoryIdentity: "/srv/demo",
          baseCommit: "a".repeat(40),
          branch: "main",
          detached: false,
          initialSummaryJson: "{}",
          freezeSchemaVersion: 99,
          recoveryUploadId: "upload-1",
          observedRepositoriesJson: JSON.stringify(ctx.baselines),
        }),
      (error: grpc.ServiceError) =>
        error.code === grpc.status.FAILED_PRECONDITION && error.details.includes("UNSUPPORTED_FREEZE_SCHEMA_VERSION"),
    );

    // Missing uploadId fails closed
    await assert.rejects(
      () =>
        ctx.client.freezeWorkspaceBase({
          workerId: "worker-1",
          workspaceKey: "ws-1",
          runId: "run-1",
          fencing: 2,
          targetRef: "target-a",
          targetFencing: 3,
          targetConfigRevision: ctx.targetConfigRevision,
          repositoryIdentity: "/srv/demo",
          baseCommit: "a".repeat(40),
          branch: "main",
          detached: false,
          initialSummaryJson: "{}",
          freezeSchemaVersion: 1,
          recoveryUploadId: "missing-upload",
          observedRepositoriesJson: JSON.stringify(ctx.baselines),
        }),
      (error: grpc.ServiceError) =>
        error.code === grpc.status.FAILED_PRECONDITION && error.details.includes("WORKSPACE_RECOVERY_ARTIFACT_REQUIRED"),
    );

    // Valid v3 freeze succeeds and derives authoritative IDs server-side
    const frozen = await ctx.client.freezeWorkspaceBase({
      workerId: "worker-1",
      workspaceKey: "ws-1",
      runId: "run-1",
      fencing: 2,
      targetRef: "target-a",
      targetFencing: 3,
      targetConfigRevision: ctx.targetConfigRevision,
      repositoryIdentity: "/srv/demo",
      baseCommit: "a".repeat(40),
      branch: "main",
      detached: false,
      initialSummaryJson: "{}",
      freezeSchemaVersion: 1,
      recoveryUploadId: "upload-1",
      observedRepositoriesJson: JSON.stringify(ctx.baselines),
    });
    assert.equal(frozen.already_frozen, false);
    assert.equal(frozen.freeze_schema_version, 1);
    const record = JSON.parse(frozen.freeze_record_json ?? "{}");
    assert.equal(record.taskId, "task-1");
    assert.equal(record.workItemId, "wi-1");
    assert.equal(record.workAttemptId, "att-1");
    assert.equal(record.authorization.deploymentId, "dep-1");
    assert.equal(record.repositories.length, 2);

    // Idempotent retry returns the exact same canonical record
    const retry = await ctx.client.freezeWorkspaceBase({
      workerId: "worker-1",
      workspaceKey: "ws-1",
      runId: "run-1",
      fencing: 2,
      targetRef: "target-a",
      targetFencing: 3,
      targetConfigRevision: ctx.targetConfigRevision,
      repositoryIdentity: "/srv/demo",
      baseCommit: "a".repeat(40),
      branch: "main",
      detached: false,
      initialSummaryJson: "{}",
      freezeSchemaVersion: 1,
      recoveryUploadId: "upload-1",
      observedRepositoriesJson: JSON.stringify(ctx.baselines),
    });
    assert.equal(retry.already_frozen, true);
    assert.equal(retry.freeze_record_json, frozen.freeze_record_json);
  } finally {
    await ctx.cleanup();
  }
});
