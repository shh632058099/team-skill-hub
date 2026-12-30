import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WorkspaceDeliveryBatchStore } from "../src/expert-platform/workspace-delivery-batch-store.js";
import { syncBatchIssueComment } from "../src/expert-platform/workspace-delivery-coordinator.js";

function makeBatch(store: WorkspaceDeliveryBatchStore) {
  return store.freeze({
    workItemId: "wi-comment-race",
    workAttemptId: "att-comment-race",
    subjectRevision: `workspace:${"a".repeat(64)}`,
    members: [
      {
        repositoryId: "repo",
        targetProject: "group/repo",
        targetBranch: "main",
        policyRevision: 1,
        approvalRequired: false,
        changeSummary: {
          baseCommit: "b".repeat(40),
          changedFiles: ["a.c"],
          addedFiles: [],
          deletedFiles: [],
          diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
          contentRevision: "c".repeat(64),
        },
      },
    ],
  });
}

test("expired issue-comment claimant cannot overwrite current claimant state or create a duplicate", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "delivery-comment-race-"));
  const store = new WorkspaceDeliveryBatchStore(path.join(dir, "runtime.sqlite"));
  try {
    const batch = makeBatch(store);
    const comments: Array<{ id: string; body: string }> = [];
    let releaseFirstCreate!: () => void;
    let firstCreateStarted!: () => void;
    const createStarted = new Promise<void>((resolve) => {
      firstCreateStarted = resolve;
    });
    const holdCreate = new Promise<void>((resolve) => {
      releaseFirstCreate = resolve;
    });
    let creates = 0;
    const adapter = {
      async findCommentByMarker(value: string) {
        return comments.filter((comment) => comment.body.includes(value));
      },
      async createComment(body: string) {
        creates += 1;
        const comment = { id: `note-${creates}`, body };
        if (creates === 1) {
          firstCreateStarted();
          await holdCreate;
        }
        comments.push(comment); // GitLab accepted it, even if the caller loses the response.
        return { id: comment.id };
      },
      async readComment(id: string) {
        return comments.find((comment) => comment.id === id) ?? { id, body: "" };
      },
    };
    const input = {
      store,
      batch,
      source: {
        kind: "gitlab-issue" as const,
        gitlabInstance: "http://gitlab.example",
        projectId: "2",
        issueIid: "10",
      },
      expectedMrUrls: ["http://gitlab.example/group/repo/merge_requests/1"],
      adapter,
    };

    const baseTime = Date.now();
    const first = syncBatchIssueComment({ ...input, now: baseTime });
    await createStarted;
    const second = await syncBatchIssueComment({ ...input, now: baseTime + 30_001 });
    releaseFirstCreate();
    const stale = await first;

    assert.equal(creates, 1);
    assert.equal(second.synced, false);
    assert.equal(stale.synced, false);
    assert.equal(store.getIssueSync(batch.batchId)?.status, "failed");
    const reconciled = await syncBatchIssueComment({ ...input, now: baseTime + 60_002 });
    assert.equal(reconciled.synced, true);
    assert.equal(store.getIssueSync(batch.batchId)?.status, "synced");
    assert.equal(store.getIssueSync(batch.batchId)?.commentId, "note-1");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
