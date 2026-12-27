import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WorkspaceDeliveryBatchStore } from "../src/expert-platform/workspace-delivery-batch-store.js";

const summary = {
  baseCommit: "a".repeat(40),
  changedFiles: ["src/file"],
  addedFiles: [],
  deletedFiles: [],
  diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
  contentRevision: "b".repeat(64),
};

test("delivery batch freezes its exact members and subject across retries and restarts", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "delivery-batch-"));
  try {
    const file = path.join(dir, "batches.db");
    const batch = {
      workItemId: "work-1",
      workAttemptId: "attempt-1",
      subjectRevision: `workspace:${"a".repeat(64)}`,
      members: [
        {
          repositoryId: "b",
          targetProject: "group/b",
          targetBranch: "main",
          policyRevision: 1,
          changeSummary: summary,
          approvalRequired: true,
        },
        {
          repositoryId: "a",
          targetProject: "group/a",
          targetBranch: "main",
          policyRevision: 2,
          changeSummary: summary,
          approvalRequired: false,
        },
      ],
    };
    const store = new WorkspaceDeliveryBatchStore(file);
    const first = store.freeze(batch);
    assert.deepEqual(
      first.members.map((member) => member.repositoryId),
      ["a", "b"],
    );
    assert.deepEqual(store.freeze({ ...batch, members: [...batch.members].reverse() }), first);
    assert.throws(() => store.freeze({ ...batch, members: [batch.members[0]!] }), /DELIVERY_BATCH_CONFLICT/);
    assert.throws(
      () => store.freeze({ ...batch, members: [{ ...batch.members[0]!, approvalRequired: false }, batch.members[1]!] }),
      /DELIVERY_BATCH_CONFLICT/,
    );
    assert.throws(
      () => store.freeze({ ...batch, subjectRevision: `workspace:${"b".repeat(64)}` }),
      /DELIVERY_BATCH_CONFLICT/,
    );
    store.close();
    const reopened = new WorkspaceDeliveryBatchStore(file);
    assert.deepEqual(reopened.get("attempt-1"), first);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delivery batch rejects empty, duplicate and malformed members", () => {
  const store = new WorkspaceDeliveryBatchStore(":memory:");
  const base = { workItemId: "w", workAttemptId: "a", subjectRevision: `workspace:${"a".repeat(64)}` };
  const member = {
    repositoryId: "repo",
    targetProject: "group/repo",
    targetBranch: "main",
    policyRevision: 1,
    changeSummary: summary,
    approvalRequired: true,
  };
  assert.throws(
    () =>
      store.freeze({
        ...base,
        members: [
          {
            ...member,
            changeSummary: { ...summary, changedFiles: [], diffStat: { ...summary.diffStat, filesChanged: 0 } },
          },
        ],
      }),
    /INVALID_DELIVERY_BATCH/,
  );
  assert.throws(() => store.freeze({ ...base, members: [{ ...member, repositoryId: "repo\u0001x" }] }), /INVALID_DELIVERY_BATCH/);
  assert.throws(() => store.freeze({ ...base, members: [] }), /INVALID_DELIVERY_BATCH/);
  assert.throws(() => store.freeze({ ...base, members: [member, member] }), /INVALID_DELIVERY_BATCH/);
  assert.throws(() => store.freeze({ ...base, members: [{ ...member, policyRevision: 0 }] }), /INVALID_DELIVERY_BATCH/);
  assert.throws(
    () => store.freeze({ ...base, members: [{ ...member, changeSummary: { ...summary, baseCommit: "a".repeat(41) } }] }),
    /INVALID_DELIVERY_BATCH/,
  );
  store.close();
});
