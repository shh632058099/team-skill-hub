import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WorkspaceRecoveryArtifactStore } from "../src/expert-platform/workspace-recovery-artifact-store.js";

test("recovery directory constructor retry synchronizes entries left by a failed attempt", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-root-retry-"));
  const original = fs.fsyncSync;
  try {
    const target = path.join(root, "state", "recovery");
    fs.fsyncSync = () => { throw new Error("INJECTED_SYNC_FAILURE"); };
    syncBuiltinESMExports();
    assert.throws(() => new WorkspaceRecoveryArtifactStore(target), /INJECTED_SYNC_FAILURE/);
    const synced: string[] = [];
    fs.fsyncSync = (fd) => { synced.push(fs.readlinkSync(`/proc/self/fd/${fd}`)); return original(fd); };
    syncBuiltinESMExports();
    new WorkspaceRecoveryArtifactStore(target);
    assert.ok(synced.includes(root), "existing directory entry must be synchronized on retry");
  } finally {
    fs.fsyncSync = original;
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("new recovery directories synchronize their parent entries", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-parent-sync-"));
  const original = fs.fsyncSync;
  try {
    const synced: string[] = [];
    fs.fsyncSync = (fd) => { synced.push(fs.readlinkSync(`/proc/self/fd/${fd}`)); return original(fd); };
    syncBuiltinESMExports();
    new WorkspaceRecoveryArtifactStore(path.join(root, "state", "recovery"));
    assert.ok(synced.includes(root));
    assert.ok(synced.includes(path.join(root, "state")));
  } finally {
    fs.fsyncSync = original;
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recovery retry re-synchronizes file data after a post-promotion failure", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-sync-retry-"));
  const original = fs.fsyncSync;
  const input = { physicalWorkspaceId: "/workspace", workItemId: "work", workAttemptId: "attempt", workspaceKey: "workspace",
    repositories: [{ repositoryId: "repo", repositoryPath: ".", baseCommit: "a".repeat(40), branch: "main", detached: false,
      indexBytes: Buffer.from("index"), entries: [] }] };
  try {
    const store = new WorkspaceRecoveryArtifactStore(path.join(root, "recovery"));
    let count = 0;
    fs.fsyncSync = (fd) => { if (++count === 4) throw new Error("INJECTED_SYNC_FAILURE"); return original(fd); };
    syncBuiltinESMExports();
    assert.throws(() => store.create(input), /INJECTED_SYNC_FAILURE/);
    assert.equal(fs.readdirSync(path.join(root, "recovery")).filter((name) => /^[a-f0-9]{64}$/.test(name)).length, 1);
    const synced: string[] = [];
    fs.fsyncSync = (fd) => { synced.push(fs.readlinkSync(`/proc/self/fd/${fd}`)); return original(fd); };
    syncBuiltinESMExports();
    store.create(input);
    assert.ok(synced.some((name) => /\/[a-f0-9]{64}\/blob-[a-f0-9]+\.bin$/.test(name)), "existing blob must be synchronized on retry");
    assert.ok(synced.some((name) => /\/[a-f0-9]{64}\/manifest\.json$/.test(name)), "existing manifest must be synchronized on retry");
  } finally {
    fs.fsyncSync = original;
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("recovery creation fails if durability synchronization fails", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-sync-"));
  const original = fs.fsyncSync;
  try {
    const store = new WorkspaceRecoveryArtifactStore(path.join(root, "recovery"));
    fs.fsyncSync = () => { throw new Error("INJECTED_SYNC_FAILURE"); };
    syncBuiltinESMExports();
    assert.throws(() => store.create({
      physicalWorkspaceId: "/workspace", workItemId: "work", workAttemptId: "attempt", workspaceKey: "workspace",
      repositories: [{ repositoryId: "repo", repositoryPath: ".", baseCommit: "a".repeat(40), branch: "main", detached: false,
        indexBytes: Buffer.from("index"), entries: [] }],
    }), /INJECTED_SYNC_FAILURE/);
    assert.deepEqual(fs.readdirSync(path.join(root, "recovery")), []);
  } finally {
    fs.fsyncSync = original;
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
