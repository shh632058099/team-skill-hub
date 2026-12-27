import assert from "node:assert/strict";
import { test } from "node:test";
import { detectPreviousTaskConflicts } from "../src/expert-platform/workspace-previous-task-conflict.js";
import { evaluateCrossAttemptRedelivery } from "../src/expert-platform/workspace-redelivery-guard.js";
import type { FrozenDeliveryBatch } from "../src/expert-platform/workspace-delivery-batch-store.js";

function sampleBatch(): FrozenDeliveryBatch {
  return {
    batchId: "batch-1",
    workItemId: "wi-1",
    workAttemptId: "att-1",
    subjectRevision: `workspace:${"a".repeat(64)}`,
    members: [
      {
        repositoryId: "repo-a",
        targetProject: "demo/demo-app",
        targetBranch: "main",
        policyRevision: 1,
        approvalRequired: true,
        changeSummary: {
          baseCommit: "1".repeat(40),
          changedFiles: ["meta-app/version.c"],
          addedFiles: [],
          deletedFiles: [],
          diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
          contentRevision: "2".repeat(64),
        },
      },
      {
        repositoryId: "repo-b",
        targetProject: "demo/demo-bsp",
        targetBranch: "main",
        policyRevision: 1,
        approvalRequired: true,
        changeSummary: {
          baseCommit: "3".repeat(40),
          changedFiles: ["meta-board/board.c"],
          addedFiles: [],
          deletedFiles: [],
          diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
          contentRevision: "4".repeat(64),
        },
      },
    ],
  };
}

test("cross-attempt redelivery blocks un-restored baselines and keeps undelivered repo B in scope (spec P1-1)", () => {
  const batch = sampleBatch();
  assert.throws(
    () =>
      evaluateCrossAttemptRedelivery({
        previousBatch: batch,
        deliveredRepositoryIds: ["repo-a"],
        previousAttemptRestoreState: "pending",
        newAttemptDeltaRepositoryIds: ["repo-b"],
      }),
    /REDELIVERY_RESTORE_CONFIRMATION_REQUIRED/,
  );

  assert.throws(
    () =>
      evaluateCrossAttemptRedelivery({
        previousBatch: batch,
        deliveredRepositoryIds: ["repo-a"],
        previousAttemptRestoreState: "external_drift",
        newAttemptDeltaRepositoryIds: ["repo-b"],
      }),
    /REDELIVERY_EXTERNAL_DRIFT_BLOCKED/,
  );

  assert.throws(
    () =>
      evaluateCrossAttemptRedelivery({
        previousBatch: batch,
        deliveredRepositoryIds: ["repo-a"],
        previousAttemptRestoreState: "restored",
        newAttemptDeltaRepositoryIds: [],
      }),
    /REDELIVERY_UNDELIVERED_UNACCOUNTED:repo-b/,
  );

  const plan = evaluateCrossAttemptRedelivery({
    previousBatch: batch,
    deliveredRepositoryIds: ["repo-a"],
    previousAttemptRestoreState: "restored",
    newAttemptDeltaRepositoryIds: ["repo-b"],
  });
  assert.deepEqual(plan.preservedDeliveredRepositoryIds, ["repo-a"]);
  assert.deepEqual(plan.previouslyUndeliveredRepositoryIds, ["repo-b"]);
  assert.equal(plan.canStartNewBaseline, true);
});

test("continuous task conflict detector surfaces previous WorkItem and MR URLs (spec P2-2)", () => {
  const conflicts = detectPreviousTaskConflicts({
    requestedPaths: [
      { repositoryId: "repo-a", relativePath: "meta-app/version.c" },
      { repositoryId: "repo-b", relativePath: "meta-board/other.c" },
    ],
    previousModifications: [
      {
        workItemId: "wi-prev",
        workAttemptId: "att-prev",
        repositoryId: "repo-a",
        relativePath: "meta-app/version.c",
        mrUrls: ["https://gitlab.example/demo/demo-app/merge_requests/1"],
        restorable: true,
      },
    ],
  });
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]!.previousWorkItemId, "wi-prev");
  assert.deepEqual(conflicts[0]!.previousMrUrls, ["https://gitlab.example/demo/demo-app/merge_requests/1"]);
  assert.equal(conflicts[0]!.restorable, true);
});
