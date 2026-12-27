import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WorkspaceRecoveryArtifactStore } from "../src/expert-platform/workspace-recovery-artifact-store.js";

function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "workspace-recovery-artifact-"));
  return { root, store: new WorkspaceRecoveryArtifactStore(path.join(root, "state", "recovery")) };
}

const artifactInput = {
  physicalWorkspaceId: "/srv/workspaces/demo",
  workItemId: "work-1",
  workAttemptId: "attempt-1",
  workspaceKey: "workspace-1",
  repositories: [{
    repositoryId: "repo-a",
    repositoryPath: ".",
    baseCommit: "a".repeat(40),
    branch: "main",
    detached: false,
    indexBytes: Buffer.from("git index bytes"),
    entries: [
      { pathBytes: Buffer.from("src/file.c"), type: "file" as const, mode: 0o100644, content: Buffer.from("original\n") },
      { pathBytes: Buffer.from("src/link"), type: "symlink" as const, mode: 0o120000, linkTargetBytes: Buffer.from("file.c") },
    ],
  }],
};

test("recovery artifact rejects an impossible symlink target containing NUL", () => {
  const { root, store } = fixture();
  try {
    assert.throws(() => store.create({ ...artifactInput, repositories: [{ ...artifactInput.repositories[0]!, entries: [
      { pathBytes: Buffer.from("link"), type: "symlink", mode: 0o120000, linkTargetBytes: Buffer.from([97, 0, 98]) },
    ] }] }), /INVALID_RECOVERY_ARTIFACT/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery artifact rejects a workspace identity containing NUL", () => {
  const { root, store } = fixture();
  try {
    assert.throws(() => store.create({ ...artifactInput, physicalWorkspaceId: "/workspace\u0000other" }), /INVALID_RECOVERY_ARTIFACT/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery artifact rejects file entries with contradictory symlink data", () => {
  const { root, store } = fixture();
  try {
    assert.throws(() => store.create({ ...artifactInput, repositories: [{ ...artifactInput.repositories[0]!, entries: [
      { pathBytes: Buffer.from("file"), type: "file", mode: 0o100644, content: Buffer.from("x"), linkTargetBytes: Buffer.from("other") },
    ] }] }), /INVALID_RECOVERY_ARTIFACT/);
    assert.throws(() => store.create({ ...artifactInput, repositories: [{ ...artifactInput.repositories[0]!, entries: [
      { pathBytes: Buffer.from("link"), type: "symlink", mode: 0o120000, linkTargetBytes: Buffer.from("x"), content: Buffer.from("other") },
    ] }] }), /INVALID_RECOVERY_ARTIFACT/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery artifact rejects an impossible mode beyond POSIX mode bits", () => {
  const { root, store } = fixture();
  try {
    assert.throws(() => store.create({ ...artifactInput, repositories: [{ ...artifactInput.repositories[0]!, entries: [
      { pathBytes: Buffer.from("file"), type: "file", mode: 0o1100644, content: Buffer.from("x") },
    ] }] }), /INVALID_RECOVERY_ARTIFACT/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery artifact rejects a null repository with a validation error", () => {
  const { root, store } = fixture();
  try {
    assert.throws(() => store.create({ ...artifactInput, repositories: [null] }), /INVALID_RECOVERY_ARTIFACT/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery inventory rejects a null entry with a validation error", () => {
  const { root, store } = fixture();
  try {
    const input = { ...artifactInput, repositories: [{ ...artifactInput.repositories[0]!, entries: [null] }] };
    assert.throws(() => store.create(input as unknown as Parameters<typeof store.create>[0]), /INVALID_RECOVERY_ARTIFACT/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery inventory rejects a file that is an ancestor of another entry", () => {
  const { root, store } = fixture();
  try {
    assert.throws(() => store.create({
      ...artifactInput,
      repositories: [{ ...artifactInput.repositories[0]!, entries: [
        { pathBytes: Buffer.from("parent"), type: "file", mode: 0o100644, content: Buffer.from("x") },
        { pathBytes: Buffer.from("parent/child"), type: "file", mode: 0o100644, content: Buffer.from("y") },
      ] }],
    }), /INVALID_RECOVERY_ARTIFACT/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery store rejects a symlinked ancestor without creating directories through it", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "workspace-recovery-ancestor-"));
  try {
    const target = path.join(root, "target");
    mkdirSync(target);
    const link = path.join(root, "link");
    symlinkSync(target, link);
    assert.throws(() => new WorkspaceRecoveryArtifactStore(path.join(link, "recovery")), /INVALID_RECOVERY_ARTIFACT_ROOT/);
    assert.deepEqual(readdirSync(target), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery store rejects a symlink root without changing its target permissions", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "workspace-recovery-root-"));
  try {
    const target = path.join(root, "target");
    mkdirSync(target);
    chmodSync(target, 0o755);
    const link = path.join(root, "link");
    symlinkSync(target, link);
    assert.throws(() => new WorkspaceRecoveryArtifactStore(link), /INVALID_RECOVERY_ARTIFACT_ROOT/);
    assert.equal(statSync(target).mode & 0o777, 0o755);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery artifact preserves an explicitly absent baseline path", () => {
  const { root, store } = fixture();
  try {
    const record = store.create({
      ...artifactInput,
      repositories: [{ ...artifactInput.repositories[0]!, entries: [
        { pathBytes: Buffer.from("deleted"), baselineState: "absent" },
      ] }],
    });
    assert.deepEqual(store.inspect(record.artifactId).repositories[0]!.entries[0], {
      pathBytes: Buffer.from("deleted"), baselineState: "absent",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery verification rejects a symlink in place of the artifact directory", () => {
  const { root, store } = fixture();
  try {
    const record = store.create(artifactInput);
    const artifactPath = path.join(root, "state", "recovery", record.artifactId);
    const movedPath = path.join(root, "moved-artifact");
    renameSync(artifactPath, movedPath);
    symlinkSync(movedPath, artifactPath);
    assert.throws(() => store.verify(record.artifactId), /RECOVERY_ARTIFACT_INTEGRITY_MISMATCH/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery inspection rejects a manifest replaced by a symlink after verification", () => {
  const { root, store } = fixture();
  try {
    const reference = store.create(artifactInput);
    const manifest = path.join(root, "state", "recovery", reference.artifactId, "manifest.json");
    const replacement = path.join(root, "replacement-manifest");
    const verify = store.verify.bind(store);
    store.verify = (id) => {
      const verified = verify(id);
      renameSync(manifest, replacement);
      symlinkSync(replacement, manifest);
      return verified;
    };
    assert.throws(() => store.inspect(reference.artifactId), /RECOVERY_ARTIFACT_INTEGRITY_MISMATCH/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery inspection rejects a blob replaced by a symlink after verification", () => {
  const { root, store } = fixture();
  try {
    const reference = store.create(artifactInput);
    const directory = path.join(root, "state", "recovery", reference.artifactId);
    const manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json"), "utf8"));
    const blob = path.join(directory, manifest.repositories[0].index.file);
    const replacement = path.join(root, "replacement");
    writeFileSync(replacement, artifactInput.repositories[0]!.indexBytes);
    const verify = store.verify.bind(store);
    store.verify = (id) => {
      const verified = verify(id);
      rmSync(blob);
      symlinkSync(replacement, blob);
      return verified;
    };
    assert.throws(() => store.inspect(reference.artifactId), /RECOVERY_ARTIFACT_INTEGRITY_MISMATCH/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery inspection does not return bytes changed after verification", () => {
  const { root, store } = fixture();
  try {
    const record = store.create(artifactInput);
    const originalVerify = store.verify.bind(store);
    store.verify = (artifactId) => {
      const result = originalVerify(artifactId);
      const directory = path.join(root, "state", "recovery", artifactId);
      const blob = readdirSync(directory).find((name) => name.endsWith(".bin") && readFileSync(path.join(directory, name)).equals(Buffer.from("original\n")))!;
      writeFileSync(path.join(directory, blob), Buffer.from("tampered\n"));
      return result;
    };
    assert.throws(() => store.inspect(record.artifactId), /RECOVERY_ARTIFACT_INTEGRITY_MISMATCH/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery artifact rejects a manifest that is not an object", () => {
  const { root, store } = fixture();
  try {
    const record = store.create(artifactInput);
    writeFileSync(path.join(root, "state", "recovery", record.artifactId, "manifest.json"), "null");
    assert.throws(() => store.verify(record.artifactId), /RECOVERY_ARTIFACT_INTEGRITY_MISMATCH/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery artifact reference has a real persistent creation timestamp", () => {
  const { root, store } = fixture();
  try {
    const before = Date.now();
    const record = store.create(artifactInput);
    const after = Date.now();
    assert.ok(record.createdAt >= before && record.createdAt <= after);
    assert.equal(store.verify(record.artifactId).createdAt, record.createdAt);
    assert.deepEqual(store.create(artifactInput), record);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery artifact byte length counts shared blob contents once", () => {
  const { root, store } = fixture();
  try {
    const record = store.create({
      ...artifactInput,
      repositories: [{ ...artifactInput.repositories[0]!, indexBytes: Buffer.from("same"), entries: [
        { pathBytes: Buffer.from("first"), type: "file", mode: 0o100644, content: Buffer.from("same") },
        { pathBytes: Buffer.from("second"), type: "file", mode: 0o100644, content: Buffer.from("same") },
      ] }],
    });
    assert.equal(record.byteLength, 4);
    assert.equal(store.verify(record.artifactId).byteLength, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery artifact preserves non-UTF-8 path bytes without replacement", () => {
  const { root, store } = fixture();
  try {
    const rawPath = Buffer.from([0x73, 0x72, 0x63, 0x2f, 0xff]);
    const record = store.create({
      ...artifactInput,
      repositories: [{ ...artifactInput.repositories[0]!, entries: [
        { pathBytes: rawPath, type: "file", mode: 0o100644, content: Buffer.from("original") },
      ] }],
    });
    assert.deepEqual(store.readEntry(record.artifactId, "repo-a", rawPath).content, Buffer.from("original"));
    assert.deepEqual(store.inspect(record.artifactId).repositories[0]!.entries[0]!.pathBytes, rawPath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery artifact store atomically persists immutable bytes with private permissions and verifies them", () => {
  const { root, store } = fixture();
  try {
    const record = store.create(artifactInput);
    assert.match(record.artifactId, /^[a-f0-9]{64}$/);
    assert.equal(record.manifestDigest.length, 64);
    assert.equal(store.verify(record.artifactId).manifestDigest, record.manifestDigest);
    const rootStat = statSync(path.join(root, "state", "recovery"));
    const artifactStat = statSync(path.join(root, "state", "recovery", record.artifactId));
    assert.equal(rootStat.mode & 0o777, 0o700);
    assert.equal(artifactStat.mode & 0o777, 0o700);
    for (const entry of readdirSync(path.join(root, "state", "recovery", record.artifactId))) {
      assert.equal(statSync(path.join(root, "state", "recovery", record.artifactId, entry)).mode & 0o777, 0o600);
    }
    assert.deepEqual(store.readEntry(record.artifactId, "repo-a", Buffer.from("src/file.c")).content, Buffer.from("original\n"));
    assert.deepEqual(store.readRepositoryIndex(record.artifactId, "repo-a"), Buffer.from("git index bytes"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery artifact rejects conflicting content for a directory entry", () => {
  const { root, store } = fixture();
  try {
    assert.throws(() => store.create({ ...artifactInput, repositories: [{ ...artifactInput.repositories[0]!, entries: [
      { pathBytes: Buffer.from("folder"), type: "directory", mode: 0o040755, linkTargetBytes: Buffer.from("elsewhere") },
    ] }] }), /INVALID_RECOVERY_ARTIFACT/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery artifact identity does not depend on inventory order", () => {
  const { root, store } = fixture();
  try {
    const original = store.create(artifactInput);
    const reversed = store.create({ ...artifactInput, repositories: [{ ...artifactInput.repositories[0]!, entries: [...artifactInput.repositories[0]!.entries].reverse() }] });
    assert.deepEqual(reversed, original);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("recovery artifact IDs are content-addressed, idempotent, and reject tampered bytes", () => {
  const { root, store } = fixture();
  try {
    const first = store.create(artifactInput);
    const again = store.create(artifactInput);
    assert.equal(again.artifactId, first.artifactId);
    assert.deepEqual(again, first);
    const contentPath = path.join(
      root,
      "state",
      "recovery",
      first.artifactId,
      readdirSync(path.join(root, "state", "recovery", first.artifactId)).find((entry) => entry.endsWith(".bin"))!,
    );
    const original = readFileSync(contentPath);
    assert.deepEqual(original, Buffer.from("original\n"));
    // Store API is immutable; external tampering is detected before any bytes are returned.
    writeFileSync(contentPath, Buffer.from("tampered\n"));
    assert.throws(() => store.verify(first.artifactId), /RECOVERY_ARTIFACT_INTEGRITY_MISMATCH/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery artifact rejects unsafe identifiers, paths, types and incomplete file records", () => {
  const { root, store } = fixture();
  try {
    assert.throws(() => store.create({ ...artifactInput, workItemId: "../escape" }), /INVALID_RECOVERY_ARTIFACT/);
    assert.throws(() => store.create({
      ...artifactInput,
      repositories: [{ ...artifactInput.repositories[0]!, entries: [{
        pathBytes: Buffer.from("../outside"), type: "file", mode: 0o100644, content: Buffer.from("x"),
      }] }],
    }), /INVALID_RECOVERY_ARTIFACT/);
    assert.throws(() => store.create({
      ...artifactInput,
      repositories: [{ ...artifactInput.repositories[0]!, entries: [{
        pathBytes: Buffer.from("src/file"), type: "file", mode: 0o100644,
      }] }],
    }), /INVALID_RECOVERY_ARTIFACT/);
    assert.throws(() => store.create({
      ...artifactInput,
      repositories: [{ ...artifactInput.repositories[0]!, entries: [{
        pathBytes: Buffer.from("src/link"), type: "symlink", mode: 0o120000,
      }] }],
    }), /INVALID_RECOVERY_ARTIFACT/);
    assert.deepEqual(readdirSync(path.join(root, "state", "recovery")), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
