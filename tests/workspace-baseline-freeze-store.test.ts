import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import * as freezeStore from "../src/expert-platform/workspace-baseline-freeze-store.js";
import { freezeWorkspaceBaseline } from "../src/expert-platform/workspace-baseline-freeze-store.js";
import { WorkspaceRecoveryArtifactStore } from "../src/expert-platform/workspace-recovery-artifact-store.js";
import type { WorkspaceAuthorizationSnapshot } from "../src/expert-platform/workspace-authorization-snapshot.js";

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE expert_tasks(task_id TEXT,run_id TEXT,worker_id TEXT,fencing INTEGER,status TEXT,lease_until INTEGER,cancellation_requested INTEGER,work_item_id TEXT,work_attempt_id TEXT,workspace_key TEXT,deployment_id TEXT,deployment_config_version INTEGER,deployment_snapshot_json TEXT,schema_version INTEGER);
    CREATE TABLE work_workspaces(workspace_key TEXT,work_item_id TEXT,work_attempt_id TEXT,owner_worker_id TEXT,execution_environment_json TEXT,base_commit_frozen_json TEXT,base_commit TEXT,branch TEXT,last_used_at INTEGER);
    CREATE TABLE work_attempts(work_item_id TEXT,work_attempt_id TEXT,parent_work_attempt_id TEXT,status TEXT);
    CREATE TABLE work_items(work_item_id TEXT,active_work_attempt_id TEXT,status TEXT);
    CREATE TABLE execution_target_leases(target_ref TEXT,work_item_id TEXT,worker_id TEXT,fencing INTEGER,lease_until INTEGER,quarantined INTEGER);
    INSERT INTO expert_tasks VALUES('task','run','worker',2,'running',200,0,'work','attempt','workspace','dep',1,'{"deploymentId":"dep","configVersion":1,"workspaceAuthorization":{"version":1,"deploymentId":"dep","configVersion":1,"verificationSteps":[],"repositories":[{"repository":{"id":"repo","url":"https://example.org/repo.git","branch":"main"},"repositoryPath":".","editablePaths":["src"]}]},"executor":{"environment":{"kind":"ssh-target","targetRef":"target"}}}',3);
    INSERT INTO work_workspaces VALUES('workspace','work','attempt','worker','{"kind":"ssh-target","targetRef":"target","targetConfigRevision":"cccccccccccccccc","workspaceKey":"workspace","ownerWorkerId":"worker"}',NULL,NULL,NULL,0);
    INSERT INTO work_attempts VALUES('work','attempt',NULL,'active');
    INSERT INTO work_items VALUES('work','attempt','running');
    INSERT INTO execution_target_leases VALUES('target','work','worker',3,200,0);
  `);
  const snapshot: WorkspaceAuthorizationSnapshot = {
    version: 1, deploymentId: "dep", configVersion: 1, verificationSteps: [],
    repositories: [{ repository: { id: "repo", url: "https://example.org/repo.git", branch: "main" }, repositoryPath: ".", editablePaths: ["src"] }],
  };
  const baseline = {
    repositoryPath: ".", repositoryIdentity: "/workspace", editablePaths: ["src"],
    baseCommit: "a".repeat(40), branch: "main", detached: false,
    initialSummary: { baseCommit: "a".repeat(40), changedFiles: ["src/original.c"], addedFiles: [], deletedFiles: [],
      diffStat: { filesChanged: 1, insertions: 1, deletions: 1 }, contentRevision: "b".repeat(64) },
    initialDirtyDigests: { "src/original.c": `100644:${createHash("sha256").update(Buffer.from("original")).digest("hex")}` },
    indexDigest: createHash("sha256").update(Buffer.from("git stage listing")).digest("hex"),
    rawIndexDigest: createHash("sha256").update(Buffer.from("index bytes")).digest("hex"), stagedPaths: [],
  };
  const fence = { taskId: "task", runId: "run", workerId: "worker", taskFencing: 2,
    workItemId: "work", workAttemptId: "attempt", workspaceKey: "workspace", targetRef: "target",
    targetConfigRevision: "c".repeat(16), deploymentId: "dep", deploymentConfigVersion: 1,
    targetFencing: 3, now: 100 };
  return { db, snapshot, baseline, fence };
}

function createRecoveryArtifact(root: string) {
  const store = new WorkspaceRecoveryArtifactStore(path.join(root, "protected-recovery"));
  const reference = store.create({
    physicalWorkspaceId: "/workspace",
    workItemId: "work",
    workAttemptId: "attempt",
    workspaceKey: "workspace",
    repositories: [{
      repositoryId: "repo", repositoryPath: ".", baseCommit: "a".repeat(40), branch: "main", detached: false,
      indexBytes: Buffer.from("index bytes"),
      entries: [{ pathBytes: Buffer.from("src/original.c"), type: "file", mode: 0o100644, content: Buffer.from("original") }],
    }],
  });
  return { store, reference };
}

test("multi-repository freeze rejects an observation without a raw index digest", () => {
  const { db, snapshot, baseline, fence } = setup();
  const root = mkdtempSync(path.join(os.tmpdir(), "baseline-raw-index-required-"));
  try {
    const recoveryArtifact = createRecoveryArtifact(root);
    const { rawIndexDigest: _ignored, ...withoutRawIndex } = baseline;
    assert.throws(() => freezeWorkspaceBaseline(db, { fence, snapshot, baselines: [withoutRawIndex], workspaceRoot: "/workspace", recoveryArtifact }), /WORKSPACE_RECOVERY_ARTIFACT_INVALID/);
    assert.equal((db.prepare("SELECT base_commit_frozen_json AS frozen FROM work_workspaces").get() as { frozen: unknown }).frozen, null);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("multi-repository freeze rejects a legacy schema task even with a matching snapshot", () => {
  const { db, snapshot, baseline, fence } = setup();
  const root = mkdtempSync(path.join(os.tmpdir(), "baseline-legacy-schema-"));
  try {
    const recoveryArtifact = createRecoveryArtifact(root);
    db.exec("UPDATE expert_tasks SET schema_version=2");
    assert.throws(() => freezeWorkspaceBaseline(db, { fence, snapshot, baselines: [baseline], workspaceRoot: "/workspace", recoveryArtifact }), /WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH/);
    assert.equal((db.prepare("SELECT base_commit_frozen_json AS frozen FROM work_workspaces").get() as { frozen: unknown }).frozen, null);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("freeze rejects recovery manifest changed between verification and inspection", () => {
  const { db, snapshot, baseline, fence } = setup();
  const root = mkdtempSync(path.join(os.tmpdir(), "baseline-manifest-race-"));
  try {
    const recoveryArtifact = createRecoveryArtifact(root);
    const originalInspect = recoveryArtifact.store.inspect.bind(recoveryArtifact.store);
    recoveryArtifact.store.inspect = (id, expectedDigest) => {
      const file = path.join(root, "protected-recovery", id, "manifest.json");
      const manifest = JSON.parse(readFileSync(file, "utf8"));
      manifest.createdAt += 1;
      writeFileSync(file, JSON.stringify(manifest));
      return originalInspect(id, expectedDigest);
    };
    assert.throws(() => freezeWorkspaceBaseline(db, { fence, snapshot, baselines: [baseline], workspaceRoot: "/workspace", recoveryArtifact }), /WORKSPACE_RECOVERY_ARTIFACT_INVALID/);
    const row = db.prepare("SELECT base_commit_frozen_json FROM work_workspaces WHERE workspace_key='workspace'").get() as { base_commit_frozen_json: string | null };
    assert.equal(row.base_commit_frozen_json, null);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("freeze rejects a recovery artifact whose repository path aliases another root", () => {
  const { db, snapshot, baseline, fence } = setup();
  const root = mkdtempSync(path.join(os.tmpdir(), "baseline-root-mismatch-"));
  try {
    const store = new WorkspaceRecoveryArtifactStore(path.join(root, "protected-recovery"));
    const reference = store.create({ physicalWorkspaceId: "/workspace", workItemId: "work", workAttemptId: "attempt", workspaceKey: "workspace", repositories: [{
      repositoryId: "repo", repositoryPath: "other", baseCommit: "a".repeat(40), branch: "main", detached: false, indexBytes: Buffer.from("index bytes"),
      entries: [{ pathBytes: Buffer.from("src/original.c"), type: "file", mode: 0o100644, content: Buffer.from("original") }],
    }] });
    assert.throws(() => freezeWorkspaceBaseline(db, { fence, snapshot, baselines: [baseline], workspaceRoot: "/workspace", recoveryArtifact: { store, reference } }), /WORKSPACE_RECOVERY_ARTIFACT_INVALID/);
    const row = db.prepare("SELECT base_commit_frozen_json FROM work_workspaces WHERE workspace_key='workspace'").get() as { base_commit_frozen_json: string | null };
    assert.equal(row.base_commit_frozen_json, null);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("freeze rejects recovery bytes that differ from the observed dirty file", () => {
  const { db, snapshot, baseline, fence } = setup();
  const root = mkdtempSync(path.join(os.tmpdir(), "baseline-content-mismatch-"));
  try {
    const store = new WorkspaceRecoveryArtifactStore(path.join(root, "protected-recovery"));
    const reference = store.create({ physicalWorkspaceId: "/workspace", workItemId: "work", workAttemptId: "attempt", workspaceKey: "workspace", repositories: [{
      repositoryId: "repo", repositoryPath: ".", baseCommit: "a".repeat(40), branch: "main", detached: false, indexBytes: Buffer.from("index bytes"),
      entries: [{ pathBytes: Buffer.from("src/original.c"), type: "file", mode: 0o100644, content: Buffer.from("different") }],
    }] });
    assert.throws(() => freezeWorkspaceBaseline(db, { fence, snapshot, baselines: [baseline], workspaceRoot: "/workspace", recoveryArtifact: { store, reference } }), /WORKSPACE_RECOVERY_ARTIFACT_INVALID/);
    const row = db.prepare("SELECT base_commit_frozen_json FROM work_workspaces WHERE workspace_key='workspace'").get() as { base_commit_frozen_json: string | null };
    assert.equal(row.base_commit_frozen_json, null);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("freeze rejects a recovery reference with a mismatched creation timestamp", () => {
  const { db, snapshot, baseline, fence } = setup();
  const root = mkdtempSync(path.join(os.tmpdir(), "baseline-ref-mismatch-"));
  try {
    const recoveryArtifact = createRecoveryArtifact(root);
    const reference = { ...recoveryArtifact.reference, createdAt: recoveryArtifact.reference.createdAt + 1 };
    assert.throws(() => freezeWorkspaceBaseline(db, { fence, snapshot, baselines: [baseline], workspaceRoot: "/workspace", recoveryArtifact: { ...recoveryArtifact, reference } }), /WORKSPACE_RECOVERY_ARTIFACT_INVALID/);
    const row = db.prepare("SELECT base_commit_frozen_json FROM work_workspaces WHERE workspace_key='workspace'").get() as { base_commit_frozen_json: string | null };
    assert.equal(row.base_commit_frozen_json, null);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("transaction-owned freeze rolls back with its caller", () => {
  const { db, snapshot, baseline, fence } = setup();
  const root = mkdtempSync(path.join(os.tmpdir(), "baseline-outer-transaction-"));
  try {
    const recoveryArtifact = createRecoveryArtifact(root);
    const input = { fence, snapshot, baselines: [baseline], workspaceRoot: "/workspace", recoveryArtifact };
    const build = (freezeStore as typeof freezeStore & { buildWorkspaceBaselineFreezeRecord?: typeof freezeWorkspaceBaseline }).buildWorkspaceBaselineFreezeRecord;
    assert.equal(typeof build, "function", "transaction-neutral freeze primitive must be exported");
    assert.throws(() => build!(db, input), /WORKSPACE_FREEZE_TRANSACTION_REQUIRED/);
    db.exec("BEGIN IMMEDIATE");
    const result = build!(db, input);
    assert.equal(result.alreadyFrozen, false);
    db.exec("ROLLBACK");
    const row = db.prepare("SELECT base_commit_frozen_json FROM work_workspaces WHERE workspace_key='workspace'").get() as { base_commit_frozen_json: string | null };
    assert.equal(row.base_commit_frozen_json, null);
  } finally { if (db.isTransaction) db.exec("ROLLBACK"); db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("freeze rejects non-UTF-8 recovery paths that collide when decoded", () => {
  const { db, snapshot, baseline, fence } = setup();
  const root = mkdtempSync(path.join(os.tmpdir(), "baseline-invalid-utf8-"));
  try {
    const store = new WorkspaceRecoveryArtifactStore(path.join(root, "protected-recovery"));
    const reference = store.create({ physicalWorkspaceId: "/workspace", workItemId: "work", workAttemptId: "attempt", workspaceKey: "workspace", repositories: [{
      repositoryId: "repo", repositoryPath: ".", baseCommit: "a".repeat(40), branch: "main", detached: false, indexBytes: Buffer.from("index bytes"),
      entries: [{ pathBytes: Buffer.from([0x73, 0x72, 0x63, 0x2f, 0xff]), type: "file", mode: 0o100644, content: Buffer.from("original") }],
    }] });
    const name = "src/\ufffd";
    const observed = { ...baseline, initialSummary: { ...baseline.initialSummary, changedFiles: [name] }, initialDirtyDigests: { [name]: baseline.initialDirtyDigests["src/original.c"] } };
    assert.throws(() => freezeWorkspaceBaseline(db, { fence, snapshot, baselines: [observed], workspaceRoot: "/workspace", recoveryArtifact: { store, reference } }), /WORKSPACE_RECOVERY_ARTIFACT_INVALID/);
    const row = db.prepare("SELECT base_commit_frozen_json FROM work_workspaces WHERE workspace_key='workspace'").get() as { base_commit_frozen_json: string | null };
    assert.equal(row.base_commit_frozen_json, null);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("freeze accepts a matching deleted-path tombstone", () => {
  const { db, snapshot, baseline, fence } = setup();
  const root = mkdtempSync(path.join(os.tmpdir(), "baseline-tombstone-valid-"));
  try {
    const store = new WorkspaceRecoveryArtifactStore(path.join(root, "protected-recovery"));
    const reference = store.create({ physicalWorkspaceId: "/workspace", workItemId: "work", workAttemptId: "attempt", workspaceKey: "workspace", repositories: [{
      repositoryId: "repo", repositoryPath: ".", baseCommit: "a".repeat(40), branch: "main", detached: false, indexBytes: Buffer.from("index bytes"),
      entries: [{ pathBytes: Buffer.from("src/original.c"), type: "file", mode: 0o100644, content: Buffer.from("original") }, { pathBytes: Buffer.from("src/deleted.c"), baselineState: "absent" }],
    }] });
    const observed = { ...baseline, initialSummary: { ...baseline.initialSummary, deletedFiles: ["src/deleted.c"], diffStat: { ...baseline.initialSummary.diffStat, filesChanged: 2 } }, initialDirtyDigests: { ...baseline.initialDirtyDigests, "src/deleted.c": "DELETED" } };
    assert.equal(freezeWorkspaceBaseline(db, { fence, snapshot, baselines: [observed], workspaceRoot: "/workspace", recoveryArtifact: { store, reference } }).alreadyFrozen, false);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("freeze rejects a deleted baseline path without its recovery tombstone", () => {
  const { db, snapshot, baseline, fence } = setup();
  const root = mkdtempSync(path.join(os.tmpdir(), "baseline-tombstone-"));
  try {
    const recoveryArtifact = createRecoveryArtifact(root);
    const observed = { ...baseline, initialSummary: { ...baseline.initialSummary, deletedFiles: ["src/deleted.c"], diffStat: { ...baseline.initialSummary.diffStat, filesChanged: 2 } }, initialDirtyDigests: { ...baseline.initialDirtyDigests, "src/deleted.c": "DELETED" } };
    assert.throws(() => freezeWorkspaceBaseline(db, { fence, snapshot, baselines: [observed], workspaceRoot: "/workspace", recoveryArtifact }), /WORKSPACE_RECOVERY_ARTIFACT_INVALID/);
    const row = db.prepare("SELECT base_commit_frozen_json FROM work_workspaces WHERE workspace_key='workspace'").get() as { base_commit_frozen_json: string | null };
    assert.equal(row.base_commit_frozen_json, null);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("multi-repository baseline freeze requires a matching verified recovery artifact", () => {
  const { db, snapshot, baseline, fence } = setup();
  const root = mkdtempSync(path.join(os.tmpdir(), "baseline-recovery-freeze-"));
  try {
    const store = new WorkspaceRecoveryArtifactStore(path.join(root, "protected-recovery"));
    const artifact = store.create({
      physicalWorkspaceId: "/workspace",
      workItemId: "work",
      workAttemptId: "attempt",
      workspaceKey: "workspace",
      repositories: [{
        repositoryId: "repo",
        repositoryPath: ".",
        baseCommit: "a".repeat(40),
        branch: "main",
        detached: false,
        indexBytes: Buffer.from("index bytes"),
        entries: [{ pathBytes: Buffer.from("src/original.c"), type: "file", mode: 0o100644, content: Buffer.from("original") }],
      }],
    });
    const badArtifact = store.create({
      physicalWorkspaceId: "/workspace",
      workItemId: "work",
      workAttemptId: "attempt",
      workspaceKey: "workspace",
      repositories: [{
        repositoryId: "repo", repositoryPath: ".", baseCommit: "a".repeat(40), branch: "main", detached: false,
        indexBytes: Buffer.from("tampered index bytes"),
        entries: [{ pathBytes: Buffer.from("src/original.c"), type: "file", mode: 0o100644, content: Buffer.from("original") }],
      }],
    });
    assert.throws(() => freezeWorkspaceBaseline(db, {
      fence, snapshot, baselines: [baseline], workspaceRoot: "/workspace",
      recoveryArtifact: { store, reference: badArtifact },
    }), /WORKSPACE_RECOVERY_ARTIFACT_INVALID/);
    const unfrozen = db.prepare("SELECT base_commit_frozen_json FROM work_workspaces WHERE workspace_key='workspace'").get() as { base_commit_frozen_json: string | null };
    assert.equal(unfrozen.base_commit_frozen_json, null);
    const frozen = freezeWorkspaceBaseline(db, {
      fence, snapshot, baselines: [baseline], workspaceRoot: "/workspace",
      recoveryArtifact: { store, reference: artifact },
    });
    assert.equal(frozen.record.recoveryArtifact?.artifactId, artifact.artifactId);
    assert.equal(store.verify(frozen.record.recoveryArtifact!.artifactId).manifestDigest, artifact.manifestDigest);
    assert.throws(() => freezeWorkspaceBaseline(db, {
      fence, snapshot, baselines: [baseline], workspaceRoot: "/workspace",
    }), /WORKSPACE_RECOVERY_ARTIFACT_REQUIRED/);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("freeze baseline atomically persists authorization and idempotently returns the exact record", () => {
  const { db, snapshot, baseline, fence } = setup();
  const root = mkdtempSync(path.join(os.tmpdir(), "baseline-freeze-recovery-"));
  const recoveryArtifact = createRecoveryArtifact(root);
  try {
    const first = freezeWorkspaceBaseline(db, { fence, snapshot, baselines: [baseline], workspaceRoot: "/workspace", recoveryArtifact });
    assert.equal(first.alreadyFrozen, false);
    assert.equal(first.record.repositories[0]!.repositoryId, "repo");
    assert.equal(first.record.authorization.deploymentId, "dep");
    const retry = freezeWorkspaceBaseline(db, { fence, snapshot, baselines: [baseline], workspaceRoot: "/workspace", recoveryArtifact });
    assert.equal(retry.alreadyFrozen, true);
    assert.deepEqual(retry.record, first.record);
    assert.throws(() => freezeWorkspaceBaseline(db, { fence: { ...fence, targetFencing: 2 }, snapshot, baselines: [baseline], workspaceRoot: "/workspace", recoveryArtifact }), /WORKSPACE_FREEZE_FENCE_REJECTED/);
    assert.throws(() => freezeWorkspaceBaseline(db, { fence, snapshot, baselines: [{ ...baseline, indexDigest: "d".repeat(64) }], workspaceRoot: "/workspace", recoveryArtifact }), /WORKSPACE_BASE_CONFLICT/);
    assert.throws(() => freezeWorkspaceBaseline(db, { fence, snapshot, baselines: [{ ...baseline, rawIndexDigest: "d".repeat(64) }], workspaceRoot: "/workspace", recoveryArtifact }), /WORKSPACE_RECOVERY_ARTIFACT_INVALID/);
    const row = db.prepare("SELECT base_commit_frozen_json FROM work_workspaces WHERE workspace_key='workspace'").get() as { base_commit_frozen_json: string };
    const record = JSON.parse(row.base_commit_frozen_json) as { repositories: unknown[] };
    record.repositories = [];
    db.prepare("UPDATE work_workspaces SET base_commit_frozen_json=? WHERE workspace_key='workspace'").run(JSON.stringify(record));
    assert.throws(() => freezeWorkspaceBaseline(db, { fence, snapshot, baselines: [baseline], workspaceRoot: "/workspace", recoveryArtifact }), /WORKSPACE_BASE_CONFLICT/);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
