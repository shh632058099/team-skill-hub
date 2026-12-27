import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { inspectFilesystemFingerprint, type WorkspaceRestoreItem } from "../src/expert-platform/workspace-restore-engine.js";
import {
  handleWorkspaceRestoreApply,
  handleWorkspaceRestorePreview,
} from "../src/expert-platform/workspace-restore-http.js";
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

    // 200 preview
    const preview = handleWorkspaceRestorePreview(ctx, { principalId: "alice", workAttemptId: "att-1", now: 200 });
    assert.equal(preview.statusCode, 200);
    assert.equal((preview.body.preview as { canApply: boolean }).canApply, true);

    // External modification after preview → 409 conflict without overwriting
    writeFileSync(file, "user-edit\n", { mode: 0o644 });
    const conflict = handleWorkspaceRestoreApply(ctx, { principalId: "alice", workAttemptId: "att-1", confirmed: true, now: 250 });
    assert.equal(conflict.statusCode, 409);
    assert.equal(readFileSync(file, "utf8"), "user-edit\n");

    // Revert external edit → 200 restore under exclusive lock
    writeFileSync(file, "task-modified\n", { mode: 0o644 });
    const applied = handleWorkspaceRestoreApply(ctx, { principalId: "alice", workAttemptId: "att-1", confirmed: true, now: 300 });
    assert.equal(applied.statusCode, 200);
    assert.equal(applied.body.status, "restored");
    assert.equal(lockCalls, 2);
    assert.equal(readFileSync(file, "utf8"), "baseline\n");
    assert.equal(store.get("att-1")?.status, "restored");
    assert.equal(store.listLogs("att-1").length, 1);

    // 410 expired
    assert.equal(handleWorkspaceRestorePreview(ctx, { principalId: "alice", workAttemptId: "att-1", now: 1000 }).statusCode, 410);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
