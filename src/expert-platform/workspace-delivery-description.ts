import { createHash } from "node:crypto";

export interface ManagedDeliveryDescriptionInput {
  deliveryBatchId: string;
  workItemId: string;
  sourceIssueRef?: string;
  repositoryId: string;
  repositorySummary: string;
  jointBuildSummary: string;
  jointTestSummary: string;
  reviewSummary: string;
  subjectRevision: string;
  preexistingImpactSummary: string;
  relatedMrUrls: readonly string[];
  mergeDependencies?: readonly string[];
}

export function managedRegionMarkers(batchId: string): { start: string; end: string } {
  if (!batchId || /[\r\n<>]/.test(batchId)) throw new Error("INVALID_DELIVERY_BATCH_ID");
  return {
    start: `<!-- team-skill-hub:delivery-batch:${batchId}:start -->`,
    end: `<!-- team-skill-hub:delivery-batch:${batchId}:end -->`,
  };
}

export function digestManagedRegion(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function renderManagedDeliveryDescription(input: ManagedDeliveryDescriptionInput): {
  managedBlock: string;
  desiredDigest: string;
} {
  const { start, end } = managedRegionMarkers(input.deliveryBatchId);
  const mrLines = input.relatedMrUrls.length
    ? input.relatedMrUrls.map((url) => `- ${url}`).join("\n")
    : "- (none)";
  const depLines = input.mergeDependencies?.length
    ? input.mergeDependencies.map((item) => `- ${item}`).join("\n")
    : "- 无显式前置依赖";
  const body = [
    "### 联合验证与多仓库交付（来源：联合工作区，非单仓独立构建）",
    "",
    `- **交付批次**：\`${input.deliveryBatchId}\``,
    `- **WorkItem**：\`${input.workItemId}\``,
    ...(input.sourceIssueRef ? [`- **来源 Issue**：${input.sourceIssueRef}`] : []),
    `- **本仓修改（${input.repositoryId}）**：${input.repositorySummary}`,
    `- **联合构建**：${input.jointBuildSummary}`,
    `- **测试结果**：${input.jointTestSummary}`,
    `- **共享评审**：${input.reviewSummary}`,
    `- **联合版本**：\`${input.subjectRevision}\``,
    `- **预存状态影响**：${input.preexistingImpactSummary}`,
    "",
    "**关联 MR**：",
    mrLines,
    "",
    "**合入依赖**：",
    depLines,
  ].join("\n");
  const managedBlock = `${start}\n${body}\n${end}`;
  return { managedBlock, desiredDigest: digestManagedRegion(managedBlock) };
}

export function mergeManagedDeliveryDescription(input: {
  currentDescription: string;
  batchId: string;
  managedBlock: string;
  expectedAppliedDigest?: string;
}): { changed: boolean; description: string; digest: string } {
  const { start, end } = managedRegionMarkers(input.batchId);
  const desiredDigest = digestManagedRegion(input.managedBlock);
  const startIdx = input.currentDescription.indexOf(start);
  const endIdx = input.currentDescription.indexOf(end);

  if (startIdx === -1 && endIdx === -1) {
    const trimmed = input.currentDescription.trimEnd();
    const description = trimmed ? `${trimmed}\n\n${input.managedBlock}\n` : `${input.managedBlock}\n`;
    return { changed: true, description, digest: desiredDigest };
  }
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error("MR_DESCRIPTION_MANUAL_EDIT_CONFLICT");
  }
  const existingBlock = input.currentDescription.slice(startIdx, endIdx + end.length);
  const existingDigest = digestManagedRegion(existingBlock);
  if (existingDigest === desiredDigest) {
    return { changed: false, description: input.currentDescription, digest: desiredDigest };
  }
  if (input.expectedAppliedDigest && existingDigest !== input.expectedAppliedDigest) {
    throw new Error("MR_DESCRIPTION_MANUAL_EDIT_CONFLICT");
  }
  const before = input.currentDescription.slice(0, startIdx);
  const after = input.currentDescription.slice(endIdx + end.length);
  return { changed: true, description: `${before}${input.managedBlock}${after}`, digest: desiredDigest };
}

export function buildDeliveryIssueCommentMarker(deliveryBatchId: string): string {
  if (!deliveryBatchId || /[\r\n<>]/.test(deliveryBatchId)) throw new Error("INVALID_DELIVERY_BATCH_ID");
  return `<!-- team-skill-hub:delivery-issue:${deliveryBatchId} -->`;
}

/**
 * Stable idempotency key for GitLab Issue delivery comments (spec §4.2.3 & P0-1).
 * Intentionally excludes volatile stateRevision.
 */
export function buildDeliveryIssueCommentKey(input: {
  gitlabInstance: string;
  projectId: string | number;
  issueIid: string | number;
  deliveryBatchId: string;
}): string {
  const parts = [input.gitlabInstance, String(input.projectId), String(input.issueIid), input.deliveryBatchId];
  if (parts.some((p) => !p || /[\x00-\x1f\x7f]/.test(p))) {
    throw new Error("INVALID_DELIVERY_ISSUE_KEY");
  }
  return `delivery-issue:${createHash("sha256").update(parts.join("\0"), "utf8").digest("hex")}`;
}

export function verifyDeliveryIssueComment(input: {
  body: string;
  deliveryBatchId: string;
  expectedMrUrls: readonly string[];
}): boolean {
  if (!input.expectedMrUrls.length) return false;
  const marker = buildDeliveryIssueCommentMarker(input.deliveryBatchId);
  if (input.body.split(marker).length !== 2) return false;
  const expected = new Set(input.expectedMrUrls);
  if (expected.size !== input.expectedMrUrls.length || [...expected].some((url) => !/^https?:\/\/[^\s<>]+$/.test(url))) return false;
  const actual = input.body.match(/https?:\/\/[^\s<>]+/g) ?? [];
  return actual.length === expected.size && new Set(actual).size === expected.size && actual.every((url) => expected.has(url));
}
