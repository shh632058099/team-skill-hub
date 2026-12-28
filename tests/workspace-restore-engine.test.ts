import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  applyWorkspaceRestore,
  inspectFilesystemFingerprint,
  previewWorkspaceRestore,
  type WorkspaceRestoreIsolationContext,
  type WorkspaceRestoreItem,
} from "../src/expert-platform/workspace-restore-engine.js";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function makeFencedIsolation(physicalWorkspaceId: string): WorkspaceRestoreIsolationContext {
  return {
    kind: "fenced-physical-lease",
    physicalWorkspaceId,
    fencing: 1,
    assertHeld: () => {},
  };
}

test("preview does not inspect the filesystem when isolation is unavailable", () => {
  const item: WorkspaceRestoreItem = {
    repositoryId: "a", repositoryPath: ".", relativePath: "file",
    baseline: { pathBytes: Buffer.from("file"), baselineState: "absent" },
    taskEnd: { state: "absent" },
  };
  const result = previewWorkspaceRestore({ workspaceRoot: "/nonexistent-restore-root", items: [item] });
  assert.equal(result.canApply, false);
  assert.equal(result.items[0]?.reason, "WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE");
});

test("restore refuses mutation when writer exclusion is unavailable", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "restore-no-exclusion-"));
  try {
    const file = path.join(root, "file");
    writeFileSync(file, "task content");
    const item: WorkspaceRestoreItem = {
      repositoryId: "a", repositoryPath: ".", relativePath: "file",
      baseline: { pathBytes: Buffer.from("file"), type: "file", mode: 0o644, content: Buffer.from("baseline") },
      taskEnd: inspectFilesystemFingerprint(file),
    };
    assert.throws(() => applyWorkspaceRestore({ workspaceRoot: root, items: [item], operator: "tester" }), /WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE/);
    assert.equal(readFileSync(file, "utf8"), "task content");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("restore rejects a baseline belonging to a different path", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "restore-path-binding-"));
  try {
    const file = path.join(root, "target");
    writeFileSync(file, "task content");
    const item: WorkspaceRestoreItem = {
      repositoryId: "a", repositoryPath: ".", relativePath: "target",
      baseline: { pathBytes: Buffer.from("different"), type: "file", mode: 0o644, content: Buffer.from("other baseline") },
      taskEnd: inspectFilesystemFingerprint(file),
    };
    const otherFile = path.join(root, "other");
    writeFileSync(otherFile, "other task content");
    const otherItem: WorkspaceRestoreItem = {
      repositoryId: "a", repositoryPath: ".", relativePath: "other",
      baseline: { pathBytes: Buffer.from("other"), type: "file", mode: 0o644, content: Buffer.from("other baseline") },
      taskEnd: inspectFilesystemFingerprint(otherFile),
    };
    const items = [otherItem, item];
    const preview = previewWorkspaceRestore({ workspaceRoot: root, items });
    assert.equal(preview.canApply, false);
    assert.throws(() => applyWorkspaceRestore({ workspaceRoot: root, items, operator: "tester" }), /WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE/);
    assert.equal(readFileSync(file, "utf8"), "task content");
    assert.equal(readFileSync(otherFile, "utf8"), "other task content");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("restore preview refuses a symlink in a workspace root ancestor", () => {
  const container = mkdtempSync(path.join(os.tmpdir(), "restore-ancestor-link-"));
  const outside = mkdtempSync(path.join(os.tmpdir(), "restore-outside-"));
  try {
    mkdirSync(path.join(outside, "workspace"));
    const file = path.join(outside, "workspace", "file");
    writeFileSync(file, "protected");
    symlinkSync(outside, path.join(container, "link"));
    const item: WorkspaceRestoreItem = {
      repositoryId: "a", repositoryPath: ".", relativePath: "file",
      baseline: { pathBytes: Buffer.from("file"), baselineState: "absent" },
      taskEnd: inspectFilesystemFingerprint(file),
    };
    assert.equal(
      previewWorkspaceRestore({
        workspaceRoot: path.join(container, "link", "workspace"),
        items: [item],
        isolation: makeFencedIsolation(path.join(container, "link", "workspace")),
      }).conflicts[0]?.reason,
      "WORKSPACE_RESTORE_PATH_ESCAPE",
    );
  } finally {
    rmSync(container, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("restore refuses a symlink workspace root", () => {
  const container = mkdtempSync(path.join(os.tmpdir(), "restore-root-link-"));
  const outside = mkdtempSync(path.join(os.tmpdir(), "restore-outside-"));
  try {
    const root = path.join(container, "workspace");
    const file = path.join(outside, "file");
    writeFileSync(file, "protected");
    symlinkSync(outside, root);
    const item: WorkspaceRestoreItem = {
      repositoryId: "a", repositoryPath: ".", relativePath: "file",
      baseline: { pathBytes: Buffer.from("file"), baselineState: "absent" },
      taskEnd: inspectFilesystemFingerprint(file),
    };
    assert.equal(previewWorkspaceRestore({ workspaceRoot: root, items: [item] }).canApply, false);
    assert.throws(() => applyWorkspaceRestore({ workspaceRoot: root, items: [item], operator: "tester" }), /WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE/);
    assert.equal(readFileSync(file, "utf8"), "protected");
  } finally {
    rmSync(container, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("restore refuses a parent symlink escaping the workspace", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "restore-root-"));
  const outside = mkdtempSync(path.join(os.tmpdir(), "restore-outside-"));
  try {
    const file = path.join(outside, "file");
    writeFileSync(file, "protected");
    symlinkSync(outside, path.join(root, "link"));
    const item: WorkspaceRestoreItem = {
      repositoryId: "a", repositoryPath: ".", relativePath: "link/file",
      baseline: { pathBytes: Buffer.from("link/file"), baselineState: "absent" },
      taskEnd: inspectFilesystemFingerprint(file),
    };
    assert.equal(previewWorkspaceRestore({ workspaceRoot: root, items: [item] }).canApply, false);
    assert.throws(() => applyWorkspaceRestore({ workspaceRoot: root, items: [item], operator: "tester" }), /WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE/);
    assert.equal(readFileSync(file, "utf8"), "protected");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("restore preview classifies changes while apply is unavailable", () => {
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

    // Without isolation: fail closed
    const unisolatedPreview = previewWorkspaceRestore({ workspaceRoot: root, items });
    assert.equal(unisolatedPreview.canApply, false);
    assert.equal(unisolatedPreview.unavailableReason, "WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE");
    assert.throws(() => applyWorkspaceRestore({ workspaceRoot: root, items, operator: "alice", now: 1234 }), /WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE/);

    // With fenced physical lease isolation: classifies accurately and restores cleanly
    const isolation = makeFencedIsolation(root);
    const preview = previewWorkspaceRestore({ workspaceRoot: root, items, isolation });
    assert.equal(preview.canApply, true);
    assert.equal(preview.conflicts.length, 0);
    assert.deepEqual(
      preview.items.map((item) => item.action),
      ["restore_modify", "restore_recreate", "restore_delete"],
    );

    const applied = applyWorkspaceRestore({ workspaceRoot: root, items, operator: "alice", now: 1234, isolation });
    assert.equal(applied.restored.length, 3);
    assert.equal(readFileSync(modPath, "utf8"), "return \"BASE\";\n");
    assert.equal(existsSync(delPath), true);
    assert.equal(readFileSync(delPath, "utf8"), "old content\n");
    assert.equal(existsSync(addPath), false);
    assert.equal(readFileSync(otherPath, "utf8"), "user content\n");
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

    const isolation = makeFencedIsolation(root);
    const preview = previewWorkspaceRestore({ workspaceRoot: root, items, isolation });
    assert.equal(preview.canApply, false);
    assert.equal(preview.conflicts.length, 1);
    assert.equal(preview.conflicts[0]!.relativePath, "meta-app/b.c");

    assert.throws(
      () => applyWorkspaceRestore({ workspaceRoot: root, items, operator: "alice", isolation }),
      /WORKSPACE_RESTORE_CONFLICT/,
    );
    // Neither file was overwritten
    assert.equal(readFileSync(fileA, "utf8"), "task-a\n");
    assert.equal(readFileSync(fileB, "utf8"), "user-edit-b\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
