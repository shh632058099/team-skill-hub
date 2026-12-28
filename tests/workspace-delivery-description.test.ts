import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildDeliveryIssueCommentKey,
  buildDeliveryIssueCommentMarker,
  mergeManagedDeliveryDescription,
  renderManagedDeliveryDescription,
  verifyDeliveryIssueComment,
} from "../src/expert-platform/workspace-delivery-description.js";

test("managed MR description preserves user remarks, updates idempotently, and detects manual edit conflicts", () => {
  const first = renderManagedDeliveryDescription({
    deliveryBatchId: "batch-1",
    workItemId: "wi-1",
    sourceIssueRef: "https://gitlab.example/demo/demo-app/issues/1",
    repositoryId: "repo-a",
    repositorySummary: "meta-app/version.c",
    jointBuildSummary: "make -B all passed (1.2s)",
    jointTestSummary: "A=RUN-1 B=RUN-1 C=stable",
    reviewSummary: "approved",
    subjectRevision: `workspace:${"a".repeat(64)}`,
    preexistingImpactSummary: "none",
    relatedMrUrls: ["https://gitlab.example/demo/demo-app/merge_requests/1"],
  });
  assert.ok(first.managedBlock.includes("来源：联合工作区，非单仓独立构建"));

  const merged = mergeManagedDeliveryDescription({
    currentDescription: "用户备注：请先评审。\n",
    batchId: "batch-1",
    managedBlock: first.managedBlock,
  });
  assert.equal(merged.changed, true);
  assert.ok(merged.description.startsWith("用户备注：请先评审。"));

  // Re-applying identical block is a no-op
  const noop = mergeManagedDeliveryDescription({
    currentDescription: merged.description,
    batchId: "batch-1",
    managedBlock: first.managedBlock,
    expectedAppliedDigest: merged.digest,
  });
  assert.equal(noop.changed, false);

  // Updating with second MR URL replaces only managed region
  const second = renderManagedDeliveryDescription({
    deliveryBatchId: "batch-1",
    workItemId: "wi-1",
    repositoryId: "repo-a",
    repositorySummary: "meta-app/version.c",
    jointBuildSummary: "make -B all passed (1.2s)",
    jointTestSummary: "A=RUN-1 B=RUN-1 C=stable",
    reviewSummary: "approved",
    subjectRevision: `workspace:${"a".repeat(64)}`,
    preexistingImpactSummary: "none",
    relatedMrUrls: [
      "https://gitlab.example/demo/demo-app/merge_requests/1",
      "https://gitlab.example/demo/demo-bsp/merge_requests/1",
    ],
  });
  const updated = mergeManagedDeliveryDescription({
    currentDescription: `${merged.description}\n尾部人工说明\n`,
    batchId: "batch-1",
    managedBlock: second.managedBlock,
    expectedAppliedDigest: merged.digest,
  });
  assert.equal(updated.changed, true);
  assert.ok(updated.description.includes("用户备注：请先评审。"));
  assert.ok(updated.description.includes("尾部人工说明"));
  assert.ok(updated.description.includes("demo-bsp/merge_requests/1"));

  // Manual edit inside managed region triggers conflict
  const tampered = updated.description.replace("approved", "manually-edited");
  assert.throws(
    () =>
      mergeManagedDeliveryDescription({
        currentDescription: tampered,
        batchId: "batch-1",
        managedBlock: first.managedBlock,
        expectedAppliedDigest: updated.digest,
      }),
    /MR_DESCRIPTION_MANUAL_EDIT_CONFLICT/,
  );
});

test("Issue delivery comment key is stable across stateRevision and readback requires marker plus all MR URLs", () => {
  const keyA = buildDeliveryIssueCommentKey({
    gitlabInstance: "gitlab.example",
    projectId: 42,
    issueIid: 7,
    deliveryBatchId: "batch-1",
  });
  const keyB = buildDeliveryIssueCommentKey({
    gitlabInstance: "gitlab.example",
    projectId: "42",
    issueIid: "7",
    deliveryBatchId: "batch-1",
  });
  assert.equal(keyA, keyB);

  const marker = buildDeliveryIssueCommentMarker("batch-1");
  const urls = [
    "https://gitlab.example/demo/demo-app/merge_requests/1",
    "https://gitlab.example/demo/demo-bsp/merge_requests/1",
  ];
  assert.equal(verifyDeliveryIssueComment({ body: `${marker}\n${urls.join("\n")}`, deliveryBatchId: "batch-1", expectedMrUrls: urls }), true);
  assert.equal(verifyDeliveryIssueComment({ body: `${marker}\n${urls[0]}`, deliveryBatchId: "batch-1", expectedMrUrls: urls }), false);
  assert.equal(verifyDeliveryIssueComment({ body: urls.join("\n"), deliveryBatchId: "batch-1", expectedMrUrls: urls }), false);
  assert.equal(verifyDeliveryIssueComment({ body: `${marker}\n${urls.join("\n")}\nhttps://gitlab.example/old/merge_requests/3`, deliveryBatchId: "batch-1", expectedMrUrls: urls }), false);
  assert.equal(verifyDeliveryIssueComment({ body: `${marker}\n${urls[0]}0\n${urls[1]}`, deliveryBatchId: "batch-1", expectedMrUrls: urls }), false);
});
