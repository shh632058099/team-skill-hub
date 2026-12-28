import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { inspectFilesystemFingerprint, type WorkspaceRestoreItem } from "../src/expert-platform/workspace-restore-engine.js";
import {
  handleWorkspaceRestoreApply,
  handleWorkspaceRestorePreview,
  loadRestoreItemsFromStores,
} from "../src/expert-platform/workspace-restore-http.js";
import { WorkspaceCheckpointStore } from "../src/expert-platform/workspace-checkpoint-store.js";
import { WorkspaceRecoveryArtifactStore } from "../src/expert-platform/workspace-recovery-artifact-store.js";
import { WorkspaceRestoreRecordStore } from "../src/expert-platform/workspace-restore-record-store.js";

test("restore HTTP handlers enforce permission, confirmation, expiry, conflict (409), and exclusive lock", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "restore-http-"));
  const store = new WorkspaceRestoreRecordStore(":memory:");
  try {
    const file = path.join(root, "meta-app", "version.c");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "task-modified\n", { mode: 0o644 });

    store.register({
      workAttemptId: "att-1",
      workItemId: "wi-1",
      physicalWorkspaceId: root,
      workspaceKey: "ws-1",
      artifactId: "art-1",
      manifestDigest: "a".repeat(64),
      createdAt: 100,
      expiresAt: 1000,
      status: "available",
      updatedAt: 100,
    });

    const taskEndFp = inspectFilesystemFingerprint(file);
    let lockCalls = 0;
    const ctx = {
      restoreRecordStore: store,
      hasWritePermission: (principalId: string) => principalId === "alice",
      loadRestoreItems: (): WorkspaceRestoreItem[] => [
        {
          repositoryId: "repo-a",
          repositoryPath: ".",
          relativePath: "meta-app/version.c",
          baseline: {
            pathBytes: Buffer.from("meta-app/version.c"),
            baselineState: "present",
            type: "file",
            mode: 0o100644,
            content: Buffer.from("baseline\n"),
          },
          taskEnd: taskEndFp,
        },
      ],
      withExclusiveLock: <T>(_id: string, action: () => T): T => {
        lockCalls++;
        return action();
      },
    };

    // 404 missing
    assert.equal(handleWorkspaceRestorePreview(ctx, { principalId: "alice", workAttemptId: "missing", now: 200 }).statusCode, 404);
    // 403 unauthorized user
    assert.equal(handleWorkspaceRestorePreview(ctx, { principalId: "bob", workAttemptId: "att-1", now: 200 }).statusCode, 403);
    assert.equal(handleWorkspaceRestoreApply(ctx, { principalId: "bob", workAttemptId: "att-1", confirmed: true, now: 200 }).statusCode, 403);
    // 400 unconfirmed apply
    assert.equal(handleWorkspaceRestoreApply(ctx, { principalId: "alice", workAttemptId: "att-1", confirmed: false, now: 200 }).statusCode, 400);

    // Preview must not inspect paths without race-resistant confinement either.
    const preview = handleWorkspaceRestorePreview(ctx, { principalId: "alice", workAttemptId: "att-1", now: 200 });
    assert.equal(preview.statusCode, 503);
    assert.equal(preview.body.error, "WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE");

    // A cooperative lock alone is not proof that other writers are excluded.
    const applied = handleWorkspaceRestoreApply(ctx, { principalId: "alice", workAttemptId: "att-1", confirmed: true, now: 300 });
    assert.equal(applied.statusCode, 503);
    assert.equal(applied.body.error, "WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE");
    assert.equal(lockCalls, 1);
    assert.equal(readFileSync(file, "utf8"), "task-modified\n");
    assert.equal(store.get("att-1")?.status, "available");
    assert.equal(store.listLogs("att-1").length, 0);

    // 410 expired
    assert.equal(handleWorkspaceRestorePreview(ctx, { principalId: "alice", workAttemptId: "att-1", now: 1000 }).statusCode, 410);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("restore HTTP handlers preview and apply when backed by fenced physical lease isolation", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "restore-http-fenced-"));
  const store = new WorkspaceRestoreRecordStore(":memory:");
  try {
    const file = path.join(root, "meta-app", "version.c");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "task-modified\n", { mode: 0o644 });

    store.register({
      workAttemptId: "att-2",
      workItemId: "wi-2",
      physicalWorkspaceId: root,
      workspaceKey: "ws-2",
      artifactId: "art-2",
      manifestDigest: "b".repeat(64),
      createdAt: 100,
      expiresAt: 1000,
      status: "available",
      updatedAt: 100,
    });

    const taskEndFp = inspectFilesystemFingerprint(file);
    const fenced = {
      kind: "fenced-physical-lease" as const,
      physicalWorkspaceId: root,
      fencing: 2,
      assertHeld: () => {},
    };
    const ctx = {
      restoreRecordStore: store,
      hasWritePermission: (principalId: string) => principalId === "alice",
      loadRestoreItems: (): WorkspaceRestoreItem[] => [
        {
          repositoryId: "repo-a",
          repositoryPath: ".",
          relativePath: "meta-app/version.c",
          baseline: {
            pathBytes: Buffer.from("meta-app/version.c"),
            baselineState: "present",
            type: "file",
            mode: 0o100644,
            content: Buffer.from("baseline\n"),
          },
          taskEnd: taskEndFp,
        },
      ],
      acquirePreviewIsolation: () => fenced,
      withExclusiveLock: <T>(_id: string, action: (isolation?: typeof fenced) => T): T => action(fenced),
    };

    const preview = handleWorkspaceRestorePreview(ctx, { principalId: "alice", workAttemptId: "att-2", now: 200 });
    assert.equal(preview.statusCode, 200);
    const applied = handleWorkspaceRestoreApply(ctx, { principalId: "alice", workAttemptId: "att-2", confirmed: true, now: 300 });
    assert.equal(applied.statusCode, 200);
    assert.equal(readFileSync(file, "utf8"), "baseline\n");
    assert.equal(store.get("att-2")?.status, "restored");
    assert.equal(store.listLogs("att-2").length, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadRestoreItemsFromStores loads verified recovery artifact entries paired with trusted checkpoint fingerprints", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "restore-from-stores-"));
  const artifactRoot = path.join(root, "artifacts");
  const ws = path.join(root, "ws");
  const artifacts = new WorkspaceRecoveryArtifactStore(artifactRoot);
  const checkpoints = new WorkspaceCheckpointStore(":memory:");
  const records = new WorkspaceRestoreRecordStore(":memory:");
  try {
    mkdirSync(path.join(ws, "meta-app"), { recursive: true });
    const file = path.join(ws, "meta-app", "version.c");
    writeFileSync(file, "task-modified\n", { mode: 0o644 });
    const taskEndFp = inspectFilesystemFingerprint(file);

    const ref = artifacts.create({
      physicalWorkspaceId: ws,
      workItemId: "wi-9",
      workAttemptId: "att-9",
      workspaceKey: "ws-9",
      repositories: [
        {
          repositoryId: "repo-a",
          repositoryPath: ".",
          baseCommit: "a".repeat(40),
          branch: "main",
          detached: false,
          indexBytes: Buffer.from("DIRC"),
          entries: [
            {
              pathBytes: Buffer.from("meta-app/version.c"),
              baselineState: "present",
              type: "file",
              mode: 0o100644,
              content: Buffer.from("baseline-content\n"),
            },
          ],
        },
      ],
    });
    records.register({
      workAttemptId: "att-9",
      workItemId: "wi-9",
      physicalWorkspaceId: ws,
      workspaceKey: "ws-9",
      artifactId: ref.artifactId,
      manifestDigest: ref.manifestDigest,
      createdAt: 100,
      expiresAt: 1000,
      status: "available",
      updatedAt: 100,
    });
    const record = records.get("att-9")!;

    // Missing trusted checkpoint fails closed with manual review required
    assert.throws(
      () => loadRestoreItemsFromStores(artifacts, checkpoints, record),
      /WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED/,
    );

    checkpoints.save({
      physicalWorkspaceId: ws,
      workAttemptId: "att-9",
      baselineId: "base-9",
      fencing: 1,
      capturedAt: 150,
      repositories: [
        {
          repositoryId: "repo-a",
          repositoryPath: ".",
          repositoryIdentity: ws,
          headCommit: "a".repeat(40),
          branch: "main",
          detached: false,
          indexDigest: "1".repeat(64),
          rawIndexDigest: "2".repeat(64),
          paths: { "meta-app/version.c": taskEndFp },
        },
      ],
    });

    const items = loadRestoreItemsFromStores(artifacts, checkpoints, record);
    assert.equal(items.length, 1);
    assert.equal(items[0]!.relativePath, "meta-app/version.c");
    assert.deepEqual(items[0]!.taskEnd, taskEndFp);
  } finally {
    records.close();
    checkpoints.close();
    rmSync(root, { recursive: true, force: true });
  }
});
