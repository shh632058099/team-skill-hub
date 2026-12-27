import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateDeliveryBatch,
  evaluateFrozenDeliveryBatch,
  type DeliveryBatchMemberEvidence,
} from "../src/expert-platform/workspace-delivery-batch.js";

const member = (repositoryId: string): DeliveryBatchMemberEvidence => ({
  repositoryId,
  publicationId: `pub-${repositoryId}`,
  approvalSatisfied: true,
  pushedCommit: "a".repeat(40),
  verifiedRemoteCommit: "a".repeat(40),
  changeRequestId: `cr-${repositoryId}`,
  changeRequestVerified: true,
  descriptionSynced: true,
});

test("batch facts advance in order only when all expected repositories have verified evidence", () => {
  const base = {
    expectedRepositoryIds: ["a", "b"],
    members: [member("a"), member("b")],
    issueRequired: true,
    issueSynced: true,
  };
  assert.deepEqual(evaluateDeliveryBatch(base), {
    publicationSucceeded: true,
    changeRequestCreated: true,
    descriptionSynced: true,
    issueSynced: true,
    complete: true,
  });
  const missing = evaluateDeliveryBatch({ ...base, members: [member("a")] });
  assert.deepEqual(missing, {
    publicationSucceeded: false,
    changeRequestCreated: false,
    descriptionSynced: false,
    issueSynced: false,
    complete: false,
  });
  const unverified = evaluateDeliveryBatch({ ...base, members: [member("a"), { ...member("b"), changeRequestVerified: "false" as unknown as boolean }] });
  assert.equal(unverified.complete, false);
  const pushed = evaluateDeliveryBatch({
    ...base,
    members: [member("a"), { ...member("b"), changeRequestId: undefined, changeRequestVerified: false }],
  });
  assert.equal(pushed.publicationSucceeded, true);
  assert.equal(pushed.changeRequestCreated, false);
  assert.equal(pushed.complete, false);
  const unsynced = evaluateDeliveryBatch({
    ...base,
    members: [member("a"), { ...member("b"), descriptionSynced: false }],
  });
  assert.equal(unsynced.changeRequestCreated, true);
  assert.equal(unsynced.descriptionSynced, false);
  assert.equal(unsynced.issueSynced, false);
});

test("batch rejects empty or ambiguous sets and mismatched pushed SHA", () => {
  assert.throws(
    () => evaluateDeliveryBatch({ expectedRepositoryIds: [], members: [], issueRequired: false, issueSynced: false }),
    /INVALID_DELIVERY_BATCH/,
  );
  assert.throws(
    () =>
      evaluateDeliveryBatch({
        expectedRepositoryIds: ["a", "a"],
        members: [member("a")],
        issueRequired: false,
        issueSynced: false,
      }),
    /INVALID_DELIVERY_BATCH/,
  );
  assert.throws(
    () =>
      evaluateDeliveryBatch({
        expectedRepositoryIds: ["a"],
        members: [member("a"), member("a")],
        issueRequired: false,
        issueSynced: false,
      }),
    /INVALID_DELIVERY_BATCH/,
  );
  assert.throws(() => evaluateDeliveryBatch({
    expectedRepositoryIds: ["a", "b"], members: [member("a"), { ...member("b"), publicationId: "pub-a" }], issueRequired: false, issueSynced: false,
  }), /INVALID_DELIVERY_BATCH/);
  const facts = evaluateDeliveryBatch({
    expectedRepositoryIds: ["a"],
    members: [{ ...member("a"), verifiedRemoteCommit: "b".repeat(40) }],
    issueRequired: false,
    issueSynced: false,
  });
  assert.equal(facts.publicationSucceeded, false);
  const malformed = evaluateDeliveryBatch({
    expectedRepositoryIds: ["a"],
    members: [{ ...member("a"), pushedCommit: "a".repeat(41), verifiedRemoteCommit: "a".repeat(41) }],
    issueRequired: false,
    issueSynced: false,
  });
  assert.equal(malformed.publicationSucceeded, false);
});

test("frozen delivery evaluation rejects evidence from another batch, attempt, or subject", () => {
  const batch = {
    batchId: "batch-1",
    workItemId: "work-1",
    workAttemptId: "attempt-1",
    subjectRevision: `workspace:${"a".repeat(64)}`,
    members: [
      {
        repositoryId: "a",
        targetProject: "group/a",
        targetBranch: "main",
        policyRevision: 1,
        approvalRequired: true,
        changeSummary: {
          baseCommit: "a".repeat(40),
          changedFiles: ["src/a"],
          addedFiles: [],
          deletedFiles: [],
          diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
          contentRevision: "b".repeat(64),
        },
      },
    ],
  };
  const evidence = {
    ...member("a"),
    batchId: batch.batchId,
    workAttemptId: batch.workAttemptId,
    subjectRevision: batch.subjectRevision,
    targetProject: "group/a",
    targetBranch: "main",
    policyRevision: 1,
  };
  const evaluate = (entry: typeof evidence) =>
    evaluateFrozenDeliveryBatch({ batch, members: [entry], issueRequired: false });
  assert.equal(evaluate(evidence).complete, true);
  assert.equal(evaluate({ ...evidence, approvalSatisfied: false }).complete, false);
  assert.equal(evaluateFrozenDeliveryBatch({ batch: { ...batch, members: [{ ...batch.members[0]!, approvalRequired: undefined as unknown as boolean }] }, members: [{ ...evidence, approvalSatisfied: false }], issueRequired: false }).complete, false);
  assert.equal(evaluateFrozenDeliveryBatch({ batch: { ...batch, members: [{ ...batch.members[0]!, approvalRequired: undefined as unknown as boolean }] }, members: [evidence], issueRequired: false }).complete, false);
  assert.equal(evaluateFrozenDeliveryBatch({ batch: { ...batch, members: [{ ...batch.members[0]!, approvalRequired: false }] }, members: [{ ...evidence, approvalSatisfied: false }], issueRequired: false }).complete, true);
  assert.throws(() => evaluate({ ...evidence, batchId: "old" }), /DELIVERY_EVIDENCE_MISMATCH/);
  assert.throws(() => evaluate({ ...evidence, workAttemptId: "old" }), /DELIVERY_EVIDENCE_MISMATCH/);
  assert.throws(
    () => evaluate({ ...evidence, subjectRevision: `workspace:${"b".repeat(64)}` }),
    /DELIVERY_EVIDENCE_MISMATCH/,
  );
  assert.throws(() => evaluate({ ...evidence, targetProject: "group/other" }), /DELIVERY_EVIDENCE_MISMATCH/);
  assert.throws(() => evaluate({ ...evidence, targetBranch: "other" }), /DELIVERY_EVIDENCE_MISMATCH/);
  assert.throws(() => evaluate({ ...evidence, policyRevision: 2 }), /DELIVERY_EVIDENCE_MISMATCH/);
  const issueEvidence = { batchId: batch.batchId, workAttemptId: batch.workAttemptId, subjectRevision: batch.subjectRevision, verified: true };
  assert.equal(evaluateFrozenDeliveryBatch({ batch, members: [evidence], issueRequired: true }).complete, false);
  assert.equal(evaluateFrozenDeliveryBatch({ batch, members: [evidence], issueRequired: true, issueEvidence }).complete, true);
  assert.throws(() => evaluateFrozenDeliveryBatch({ batch, members: [evidence], issueRequired: true, issueEvidence: { ...issueEvidence, batchId: "old" } }), /DELIVERY_EVIDENCE_MISMATCH/);
});

test("approval evidence must be an explicit boolean true", () => {
  const facts = evaluateDeliveryBatch({ expectedRepositoryIds: ["a"], members: [{ ...member("a"), approvalSatisfied: "false" as unknown as boolean }], issueRequired: false, issueSynced: false });
  assert.equal(facts.complete, false);
});

test("description synchronization must be an explicit boolean true", () => {
  const facts = evaluateDeliveryBatch({ expectedRepositoryIds: ["a"], members: [{ ...member("a"), descriptionSynced: "false" as unknown as boolean }], issueRequired: false, issueSynced: false });
  assert.equal(facts.complete, false);
});

test("required Issue synchronization must be an explicit boolean true", () => {
  const facts = evaluateDeliveryBatch({ expectedRepositoryIds: ["a"], members: [member("a")], issueRequired: true, issueSynced: "false" as unknown as boolean });
  assert.equal(facts.complete, false);
});

test("malformed Issue requirement cannot exempt Issue synchronization", () => {
  const facts = evaluateDeliveryBatch({ expectedRepositoryIds: ["a"], members: [member("a")], issueRequired: undefined as unknown as boolean, issueSynced: false });
  assert.equal(facts.complete, false);
});

test("non-Issue batches exempt Issue sync only after descriptions are verified", () => {
  const facts = evaluateDeliveryBatch({
    expectedRepositoryIds: ["a"],
    members: [member("a")],
    issueRequired: false,
    issueSynced: false,
  });
  assert.equal(facts.issueSynced, true);
  assert.equal(facts.complete, true);
});
