import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compareWorkspaceCheckpoint,
  WorkspaceCheckpointStore,
  type WorkspaceCheckpointSnapshot,
} from "../src/expert-platform/workspace-checkpoint-store.js";
import { assertWorkspaceCleanupAllowed } from "../src/expert-platform/workspace-ownership-guard.js";

function baseSnapshot(): WorkspaceCheckpointSnapshot {
  return {
    physicalWorkspaceId: "/srv/demo",
    workAttemptId: "att-1",
    baselineId: "base-1",
    fencing: 2,
    capturedAt: 100,
    repositories: [
      {
        repositoryId: "repo-b",
        repositoryPath: "bsp",
        repositoryIdentity: "/srv/demo/bsp",
        headCommit: "b".repeat(40),
        branch: "main",
        detached: false,
        indexDigest: "1".repeat(64),
        rawIndexDigest: "2".repeat(64),
        paths: {
          "meta-board/board.c": { state: "file", mode: 0o100644, sha256: "a".repeat(64) },
          "meta-board/new.c": { state: "absent" },
        },
      },
    ],
  };
}

test("checkpoint comparison detects external modification to a previously clean file (spec P1-2)", () => {
  const cp = baseSnapshot();
  assert.equal(compareWorkspaceCheckpoint(cp, cp.repositories).matches, true);

  const modified = structuredClone(cp.repositories);
  modified[0]!.paths["meta-board/board.c"] = { state: "file", mode: 0o100644, sha256: "f".repeat(64) };
  modified[0]!.paths["meta-board/new.c"] = { state: "file", mode: 0o100644, sha256: "e".repeat(64) };
  const cmp = compareWorkspaceCheckpoint(cp, modified);
  assert.equal(cmp.matches, false);
  assert.deepEqual(cmp.drifts, [
    { repositoryId: "repo-b", reason: "path_modified", path: "meta-board/board.c" },
    { repositoryId: "repo-b", reason: "path_added", path: "meta-board/new.c" },
  ]);
});

test("checkpoint store enforces monotonic fencing and identity immutability", () => {
  const store = new WorkspaceCheckpointStore(":memory:");
  try {
    const cp = baseSnapshot();
    store.save(cp);
    // Idempotent replay with same fencing and content
    store.save(cp);
    // Stale fencing rejected
    assert.throws(() => store.save({ ...cp, fencing: 1 }), /WORKSPACE_CHECKPOINT_STALE_FENCE/);
    // Same fencing with different content rejected
    const altered = structuredClone(cp);
    altered.repositories[0]!.headCommit = "c".repeat(40);
    assert.throws(() => store.save(altered), /WORKSPACE_CHECKPOINT_CONFLICT/);
    // Identity mismatch rejected
    assert.throws(
      () => store.save({ ...cp, fencing: 3, baselineId: "base-2" }),
      /WORKSPACE_CHECKPOINT_IDENTITY_CONFLICT/,
    );
    // Higher fencing with same identity succeeds
    store.save({ ...altered, fencing: 3 });
    assert.equal(store.get("att-1")?.fencing, 3);
  } finally {
    store.close();
  }
});

test("external workspace cleanup guard forbids source/git/container destruction and protects recovery root", () => {
  for (const action of ["remove_source", "git_reset", "git_clean", "remove_container"] as const) {
    assert.throws(
      () =>
        assertWorkspaceCleanupAllowed({
          ownership: "external",
          action,
          targetRealPath: "/srv/demo",
          workspaceRealPath: "/srv/demo",
          tempRootRealPath: "/tmp/skillhub",
          recoveryRootRealPath: "/var/lib/skillhub/recovery",
        }),
      /EXTERNAL_WORKSPACE_CLEANUP_FORBIDDEN/,
    );
  }

  // Temp cleanup strictly inside tempRoot is allowed
  assert.doesNotThrow(() =>
    assertWorkspaceCleanupAllowed({
      ownership: "external",
      action: "remove_temp_resource",
      targetRealPath: "/tmp/skillhub/run-1",
      workspaceRealPath: "/srv/demo",
      tempRootRealPath: "/tmp/skillhub",
      recoveryRootRealPath: "/var/lib/skillhub/recovery",
    }),
  );

  // Unknown ownership fails closed
  assert.throws(
    () =>
      assertWorkspaceCleanupAllowed({
        ownership: undefined,
        action: "remove_temp_resource",
        targetRealPath: "/tmp/skillhub/run-1",
        workspaceRealPath: "/srv/demo",
        tempRootRealPath: "/tmp/skillhub",
      }),
    /WORKSPACE_OWNERSHIP_UNKNOWN/,
  );

  // Deleting recovery root is forbidden even for platform-managed workspaces
  assert.throws(
    () =>
      assertWorkspaceCleanupAllowed({
        ownership: "platform-managed",
        action: "remove_temp_resource",
        targetRealPath: "/var/lib/skillhub/recovery/art-1",
        workspaceRealPath: "/srv/demo",
        recoveryRootRealPath: "/var/lib/skillhub/recovery",
      }),
    /WORKSPACE_CLEANUP_PROTECTED_RECOVERY_PATH/,
  );
});
