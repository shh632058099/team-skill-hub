import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  applyWorkspaceRestore,
  inspectFilesystemFingerprint,
  previewWorkspaceRestore,
  type WorkspaceRestoreItem,
} from "../src/expert-platform/workspace-restore-engine.js";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

test("Scheme C restore preview/apply handles modified, deleted, added, and already-restored items safely", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "restore-engine-"));
  try {
    mkdirSync(path.join(root, "meta-app"), { recursive: true });
    mkdirSync(path.join(root, "bsp", "meta-board"), { recursive: true });

    // 1. Modified file
    const modPath = path.join(root, "meta-app", "version.c");
    writeFileSync(modPath, "return \"RUN-1\";\n", { mode: 0o644 });
    // 2. Deleted file (absent now)
    const delPath = path.join(root, "bsp", "meta-board", "old.c");
    // 3. Newly added file
    const addPath = path.join(root, "meta-app", "added.c");
    writeFileSync(addPath, "int added = 1;\n", { mode: 0o644 });
    // 4. Unrelated dirty file left untouched
    const otherPath = path.join(root, "user-dirty.txt");
    writeFileSync(otherPath, "user content\n", { mode: 0o644 });

    const items: WorkspaceRestoreItem[] = [
      {
        repositoryId: "repo-a",
        repositoryPath: ".",
        relativePath: "meta-app/version.c",
        baseline: {
          pathBytes: Buffer.from("meta-app/version.c"),
          baselineState: "present",
          type: "file",
          mode: 0o100644,
          content: Buffer.from("return \"BASE\";\n"),
        },
        taskEnd: inspectFilesystemFingerprint(modPath),
      },
      {
        repositoryId: "repo-b",
        repositoryPath: "bsp",
        relativePath: "meta-board/old.c",
        baseline: {
          pathBytes: Buffer.from("meta-board/old.c"),
          baselineState: "present",
          type: "file",
          mode: 0o100755,
          content: Buffer.from("old content\n"),
        },
        taskEnd: { state: "absent" },
      },
      {
        repositoryId: "repo-a",
        repositoryPath: ".",
        relativePath: "meta-app/added.c",
        baseline: { pathBytes: Buffer.from("meta-app/added.c"), baselineState: "absent" },
        taskEnd: inspectFilesystemFingerprint(addPath),
      },
    ];

    const preview = previewWorkspaceRestore({ workspaceRoot: root, items });
    assert.equal(preview.canApply, true);
    assert.equal(preview.conflicts.length, 0);
    assert.deepEqual(
      preview.items.map((item) => item.action),
      ["restore_modify", "restore_recreate", "restore_delete"],
    );

    const applied = applyWorkspaceRestore({ workspaceRoot: root, items, operator: "alice", now: 1234 });
    assert.equal(applied.restored.length, 3);
    assert.equal(readFileSync(modPath, "utf8"), "return \"BASE\";\n");
    assert.equal(readFileSync(delPath, "utf8"), "old content\n");
    assert.equal(existsSync(addPath), false);
    assert.equal(readFileSync(otherPath, "utf8"), "user content\n");

    // Re-running apply is idempotent and skips already_restored items
    const retry = applyWorkspaceRestore({ workspaceRoot: root, items, operator: "alice", now: 1235 });
    assert.ok(retry.restored.every((entry) => entry.status === "skipped_already_restored"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Scheme C restore refuses entire batch before writing if any file was modified by user after task end", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "restore-conflict-"));
  try {
    mkdirSync(path.join(root, "meta-app"), { recursive: true });
    const fileA = path.join(root, "meta-app", "a.c");
    const fileB = path.join(root, "meta-app", "b.c");
    writeFileSync(fileA, "task-a\n", { mode: 0o644 });
    writeFileSync(fileB, "user-edit-b\n", { mode: 0o644 });

    const items: WorkspaceRestoreItem[] = [
      {
        repositoryId: "repo-a",
        repositoryPath: ".",
        relativePath: "meta-app/a.c",
        baseline: {
          pathBytes: Buffer.from("meta-app/a.c"),
          baselineState: "present",
          type: "file",
          mode: 0o100644,
          content: Buffer.from("base-a\n"),
        },
        taskEnd: { state: "file", mode: 0o644, sha256: sha256("task-a\n") },
      },
      {
        repositoryId: "repo-a",
        repositoryPath: ".",
        relativePath: "meta-app/b.c",
        baseline: {
          pathBytes: Buffer.from("meta-app/b.c"),
          baselineState: "present",
          type: "file",
          mode: 0o100644,
          content: Buffer.from("base-b\n"),
        },
        taskEnd: { state: "file", mode: 0o644, sha256: sha256("task-b\n") },
      },
    ];

    const preview = previewWorkspaceRestore({ workspaceRoot: root, items });
    assert.equal(preview.canApply, false);
    assert.equal(preview.conflicts.length, 1);
    assert.equal(preview.conflicts[0]!.relativePath, "meta-app/b.c");

    assert.throws(
      () => applyWorkspaceRestore({ workspaceRoot: root, items, operator: "alice" }),
      /WORKSPACE_RESTORE_CONFLICT/,
    );
    // Neither file was overwritten
    assert.equal(readFileSync(fileA, "utf8"), "task-a\n");
    assert.equal(readFileSync(fileB, "utf8"), "user-edit-b\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
