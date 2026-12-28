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

test("checkpoint comparison rejects duplicate repository identities", () => {
  const cp = baseSnapshot();
  const duplicate = structuredClone(cp.repositories[0]!);
  duplicate.headCommit = "f".repeat(40);
  assert.throws(() => compareWorkspaceCheckpoint(cp, [duplicate, cp.repositories[0]!]), /INVALID_WORKSPACE_CHECKPOINT/);
  assert.throws(() => compareWorkspaceCheckpoint({ ...cp, repositories: [duplicate, cp.repositories[0]!] }, cp.repositories), /INVALID_WORKSPACE_CHECKPOINT/);
});

test("checkpoint comparison rejects distinct repositories sharing a workspace path", () => {
  const cp = baseSnapshot();
  const duplicatePath = { ...structuredClone(cp.repositories[0]!), repositoryId: "repo-c" };
  assert.throws(() => compareWorkspaceCheckpoint(cp, [...cp.repositories, duplicatePath]), /INVALID_WORKSPACE_CHECKPOINT/);
  assert.throws(() => compareWorkspaceCheckpoint({ ...cp, repositories: [...cp.repositories, duplicatePath] }, cp.repositories), /INVALID_WORKSPACE_CHECKPOINT/);
  const store = new WorkspaceCheckpointStore(":memory:");
  try {
    assert.throws(() => store.save({ ...cp, repositories: [...cp.repositories, duplicatePath] }), /INVALID_WORKSPACE_CHECKPOINT/);
    assert.equal(store.get(cp.workAttemptId), null);
  } finally { store.close(); }
});

test("checkpoint store enforces monotonic fencing and identity immutability", () => {
  const store = new WorkspaceCheckpointStore(":memory:");
  try {
    const cp = baseSnapshot();
    assert.throws(() => store.save({ ...cp, repositories: [cp.repositories[0]!, cp.repositories[0]!] }), /INVALID_WORKSPACE_CHECKPOINT/);
    assert.equal(store.get(cp.workAttemptId), null);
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
    // Reacquisition must not replace the trusted checkpoint before drift is checked.
    assert.throws(() => store.save({ ...altered, fencing: 3 }), /WORKSPACE_CHECKPOINT_CONFLICT/);
    assert.deepEqual(store.get("att-1")?.repositories, cp.repositories);
    // A matching snapshot can advance the fence without losing evidence.
    store.save({ ...cp, fencing: 3 });
    assert.equal(store.get("att-1")?.fencing, 3);

    // Drift-checked checkpoint advancement succeeds when pre-write state matches trusted checkpoint
    const nextState = structuredClone(cp);
    nextState.fencing = 3;
    nextState.capturedAt = 200;
    nextState.repositories[0]!.paths["meta-board/board.c"] = { state: "file", mode: 0o100644, sha256: "d".repeat(64) };
    store.advance({ snapshot: nextState, preWriteCurrent: cp.repositories });
    assert.equal(store.get("att-1")?.repositories[0]!.paths["meta-board/board.c"]?.sha256, "d".repeat(64));

    // External drift between checkpoint and pre-write blocks advancement
    assert.throws(
      () => store.advance({ snapshot: { ...nextState, capturedAt: 300 }, preWriteCurrent: cp.repositories }),
      /WORKSPACE_CHECKPOINT_DRIFT/,
    );

    // Missing checkpoint after crash fails closed on verifyResume
    assert.throws(
      () => store.verifyResume({ workAttemptId: "missing-att", current: cp.repositories }),
      /WORKSPACE_CHECKPOINT_MISSING/,
    );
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
