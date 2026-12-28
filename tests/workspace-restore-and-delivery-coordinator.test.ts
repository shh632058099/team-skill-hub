import assert from "node:assert/strict";
import { test } from "node:test";
import { removeWorkspaceDirectory } from "../src/expert-platform/workspace-cleanup.js";
import { WorkspaceDeliveryBatchStore } from "../src/expert-platform/workspace-delivery-batch-store.js";
import {
  syncBatchDescriptions,
  syncBatchIssueComment,
} from "../src/expert-platform/workspace-delivery-coordinator.js";
import { renderManagedDeliveryDescription } from "../src/expert-platform/workspace-delivery-description.js";
import { WorkspaceRestoreRecordStore } from "../src/expert-platform/workspace-restore-record-store.js";

test("removeWorkspaceDirectory refuses external workspace ownership before touching filesystem", async () => {
  let touched = false;
  await assert.rejects(
    () =>
      removeWorkspaceDirectory("/srv/workspaces", "ws-external", {
        image: "img:1",
        workerGroupId: 1000,
        ownership: "external",
        removeDirectory: async () => {
          touched = true;
        },
      }),
    /EXTERNAL_WORKSPACE_CLEANUP_FORBIDDEN/,
  );
  assert.equal(touched, false);
});

test("WorkspaceRestoreRecordStore enforces expiry, manual review block, and keeps audit logs", () => {
  const store = new WorkspaceRestoreRecordStore(":memory:");
  try {
    store.register({
      workAttemptId: "att-1",
      workItemId: "wi-1",
      physicalWorkspaceId: "/srv/demo",
      workspaceKey: "ws-1",
      artifactId: "art-1",
      manifestDigest: "a".repeat(64),
      createdAt: 100,
      expiresAt: 1000,
      status: "available",
      updatedAt: 100,
    });
    assert.equal(store.assertRestorable("att-1", 500).artifactId, "art-1");

    store.appendLogs("att-1", [
      {
        repositoryId: "repo-a",
        relativePath: "meta-app/version.c",
        action: "restore_modify",
        operator: "alice",
        status: "restored",
        restoredAt: 600,
      },
    ]);
    assert.equal(store.listLogs("att-1").length, 1);

    // Expired blocks restore and persists expired status
    assert.throws(() => store.assertRestorable("att-1", 1000), /WORKSPACE_RECOVERY_EXPIRED/);
    assert.equal(store.get("att-1")?.status, "expired");

    // Missing blocks restore
    assert.throws(() => store.assertRestorable("missing", 500), /WORKSPACE_RECOVERY_MISSING/);

    // Manual review required blocks restore
    store.register({
      workAttemptId: "att-2",
      workItemId: "wi-2",
      physicalWorkspaceId: "/srv/demo",
      workspaceKey: "ws-2",
      artifactId: "art-2",
      manifestDigest: "b".repeat(64),
      createdAt: 100,
      expiresAt: 1000,
      status: "manual_review_required",
      updatedAt: 100,
    });
    assert.throws(() => store.assertRestorable("att-2", 500), /WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED/);
  } finally {
    store.close();
  }
});

test("syncBatchDescriptions isolates per-repo conflict and syncBatchIssueComment reconciles lost response without duplicates (P0-1)", async () => {
  const store = new WorkspaceDeliveryBatchStore(":memory:");
  try {
    const subjectRevision = `workspace:${"a".repeat(64)}`;
    const batch = store.freeze({
      workItemId: "wi-1",
      workAttemptId: "att-1",
      subjectRevision,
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
    });

    const mrUrlA = "https://gitlab.example/demo/demo-app/merge_requests/1";
    const mrUrlB = "https://gitlab.example/demo/demo-bsp/merge_requests/1";
    const descA = renderManagedDeliveryDescription({
      deliveryBatchId: batch.batchId,
      workItemId: "wi-1",
      repositoryId: "repo-a",
      repositorySummary: "meta-app/version.c",
      jointBuildSummary: "passed",
      jointTestSummary: "passed",
      reviewSummary: "approved",
      subjectRevision,
      preexistingImpactSummary: "none",
      relatedMrUrls: [mrUrlA, mrUrlB],
    });
    const descB = renderManagedDeliveryDescription({
      deliveryBatchId: batch.batchId,
      workItemId: "wi-1",
      repositoryId: "repo-b",
      repositorySummary: "meta-board/board.c",
      jointBuildSummary: "passed",
      jointTestSummary: "passed",
      reviewSummary: "approved",
      subjectRevision,
      preexistingImpactSummary: "none",
      relatedMrUrls: [mrUrlA, mrUrlB],
    });

    const descriptions = new Map<string, string>([
      ["repo-a", "user note A\n"],
      ["repo-b", `${descB.managedBlock.replace("approved", "hand-edited")}\n`],
    ]);

    // First sync: repo-a succeeds, repo-b hits manual edit conflict
    store.upsertDescriptionSync({
      batchId: batch.batchId,
      repositoryId: "repo-b",
      changeRequestId: "cr-b",
      changeRequestUrl: mrUrlB,
      desiredDigest: descB.desiredDigest,
      appliedDigest: "f".repeat(64),
      status: "synced",
      lastError: null,
      updatedAt: 100,
    });
    const res1 = await syncBatchDescriptions({
      store,
      batch,
      targets: [
        { repositoryId: "repo-a", changeRequestId: "cr-a", changeRequestUrl: mrUrlA, managedBlock: descA.managedBlock, desiredDigest: descA.desiredDigest },
        { repositoryId: "repo-b", changeRequestId: "cr-b", changeRequestUrl: mrUrlB, managedBlock: descB.managedBlock, desiredDigest: descB.desiredDigest },
      ],
      adapter: {
        readDescription: async (t) => descriptions.get(t.repositoryId) ?? "",
        updateDescription: async (t, d) => {
          descriptions.set(t.repositoryId, d);
        },
      },
    });
    assert.equal(res1.allSynced, false);
    assert.deepEqual(res1.failedRepositoryIds, ["repo-b"]);
    const syncs = new Map(store.listDescriptionSyncs(batch.batchId).map((r) => [r.repositoryId, r]));
    assert.equal(syncs.get("repo-a")?.status, "synced");
    assert.equal(syncs.get("repo-b")?.status, "conflict");

    // Stale persisted success must never stand in for current target coverage.
    store.upsertDescriptionSync({
      batchId: batch.batchId, repositoryId: "repo-b", changeRequestId: "cr-b", changeRequestUrl: mrUrlB,
      desiredDigest: descB.desiredDigest, appliedDigest: descB.desiredDigest, status: "synced", lastError: null, updatedAt: 101,
    });
    const noTargets = await syncBatchDescriptions({
      store, batch, targets: [],
      adapter: { readDescription: async () => { throw new Error("unexpected read"); }, updateDescription: async () => {} },
    });
    assert.equal(noTargets.allSynced, false);
    assert.deepEqual(new Set(noTargets.failedRepositoryIds), new Set(["repo-a", "repo-b"]));

    const targetA = { repositoryId: "repo-a", changeRequestId: "cr-a", changeRequestUrl: mrUrlA, managedBlock: descA.managedBlock, desiredDigest: descA.desiredDigest };
    const targetB = { repositoryId: "repo-b", changeRequestId: "cr-b", changeRequestUrl: mrUrlB, managedBlock: descB.managedBlock, desiredDigest: descB.desiredDigest };
    let reads = 0;
    const duplicate = await syncBatchDescriptions({ store, batch, targets: [targetA, targetA], adapter: {
      readDescription: async () => { reads++; return ""; }, updateDescription: async () => {},
    } });
    assert.equal(duplicate.allSynced, false);
    assert.equal(reads, 0);
    const corrupt = await syncBatchDescriptions({ store, batch, targets: [targetA, targetB], adapter: {
      readDescription: async (target) => target.managedBlock + target.managedBlock,
      updateDescription: async () => {},
    } });
    assert.equal(corrupt.allSynced, false);
    assert.deepEqual(new Set(corrupt.failedRepositoryIds), new Set(["repo-a", "repo-b"]));

    // P0-1: Simulate comment created remotely but response lost, then retry reconciles cleanly without duplicate
    const notes: Array<{ id: string; body: string }> = [];
    let createCalls = 0;
    const issueAdapter = {
      findCommentByMarker: async (marker: string) => notes.filter((n) => n.body.includes(marker)),
      createComment: async (body: string) => {
        createCalls++;
        const note = { id: `note-${createCalls}`, body };
        notes.push(note);
        if (createCalls === 1) throw new Error("NETWORK_RESPONSE_LOST");
        return { id: note.id };
      },
      readComment: async (id: string) => notes.find((n) => n.id === id)!,
    };

    const attempt1 = await syncBatchIssueComment({
      store,
      batch,
      source: { kind: "gitlab-issue", gitlabInstance: "gitlab.example", projectId: 10, issueIid: 1 },
      expectedMrUrls: [mrUrlA, mrUrlB],
      adapter: issueAdapter,
    });
    assert.equal(attempt1.synced, false);
    assert.equal(attempt1.status, "failed");

    const attempt2 = await syncBatchIssueComment({
      store,
      batch,
      source: { kind: "gitlab-issue", gitlabInstance: "gitlab.example", projectId: 10, issueIid: 1 },
      expectedMrUrls: [mrUrlA, mrUrlB],
      adapter: issueAdapter,
    });
    assert.equal(attempt2.synced, true);
    assert.equal(attempt2.status, "synced");
    assert.equal(attempt2.commentId, "note-1");
    assert.equal(createCalls, 1); // No duplicate comment created!
    assert.equal(notes.length, 1);

    // Non-issue source exempt
    const exempt = await syncBatchIssueComment({
      store,
      batch,
      source: { kind: "non-issue" },
      expectedMrUrls: [mrUrlA, mrUrlB],
    });
    assert.equal(exempt.synced, true);
    assert.equal(exempt.status, "exempt");
  } finally {
    store.close();
  }
});
