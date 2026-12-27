import type { FrozenDeliveryBatch } from "./workspace-delivery-batch-store.js";

export interface DeliveryBatchMemberEvidence {
  repositoryId: string;
  publicationId?: string;
  approvalSatisfied: boolean;
  pushedCommit?: string;
  verifiedRemoteCommit?: string;
  changeRequestId?: string;
  changeRequestVerified: boolean;
  descriptionSynced: boolean;
}

export interface DeliveryBatchFacts {
  publicationSucceeded: boolean;
  changeRequestCreated: boolean;
  descriptionSynced: boolean;
  issueSynced: boolean;
  complete: boolean;
}

export interface BoundDeliveryBatchEvidence extends DeliveryBatchMemberEvidence {
  batchId: string;
  workAttemptId: string;
  subjectRevision: string;
  targetProject: string;
  targetBranch: string;
  policyRevision: number;
}

/** Inputs must be independently verified platform records, not assertions supplied by an agent. */
export function evaluateFrozenDeliveryBatch(input: {
  batch: FrozenDeliveryBatch;
  members: readonly BoundDeliveryBatchEvidence[];
  issueRequired: boolean;
  issueEvidence?: { batchId: string; workAttemptId: string; subjectRevision: string; verified: boolean };
}): DeliveryBatchFacts {
  if (input.issueEvidence && (input.issueEvidence.batchId !== input.batch.batchId ||
      input.issueEvidence.workAttemptId !== input.batch.workAttemptId || input.issueEvidence.subjectRevision !== input.batch.subjectRevision)) {
    throw new Error("DELIVERY_EVIDENCE_MISMATCH");
  }
  if (
    input.members.some((member) => {
      const expected = input.batch.members.find((item) => item.repositoryId === member.repositoryId);
      return (
        member.batchId !== input.batch.batchId ||
        member.workAttemptId !== input.batch.workAttemptId ||
        member.subjectRevision !== input.batch.subjectRevision ||
        !expected ||
        member.targetProject !== expected.targetProject ||
        member.targetBranch !== expected.targetBranch ||
        member.policyRevision !== expected.policyRevision
      );
    })
  ) {
    throw new Error("DELIVERY_EVIDENCE_MISMATCH");
  }
  return evaluateDeliveryBatch({
    expectedRepositoryIds: input.batch.members.map((member) => member.repositoryId),
    members: input.members.map((member) => {
      const required = input.batch.members.find((expected) => expected.repositoryId === member.repositoryId)!.approvalRequired;
      return { ...member, approvalSatisfied: required === false || (required === true && member.approvalSatisfied === true) };
    }),
    issueRequired: input.issueRequired,
    issueSynced: input.issueEvidence?.verified === true,
  });
}

/** Evaluate only a frozen nonempty expected set and platform-verified evidence for its current batch. */
export function evaluateDeliveryBatch(input: {
  expectedRepositoryIds: readonly string[];
  members: readonly DeliveryBatchMemberEvidence[];
  issueRequired: boolean;
  issueSynced: boolean;
}): DeliveryBatchFacts {
  const expected = new Set(input.expectedRepositoryIds);
  if (!expected.size || expected.size !== input.expectedRepositoryIds.length || [...expected].some((id) => !id)) {
    throw new Error("INVALID_DELIVERY_BATCH");
  }
  const members = new Map<string, DeliveryBatchMemberEvidence>();
  const publications = new Set<string>();
  for (const item of input.members) {
    if (!expected.has(item.repositoryId) || members.has(item.repositoryId) ||
        (item.publicationId && publications.has(item.publicationId))) throw new Error("INVALID_DELIVERY_BATCH");
    if (item.publicationId) publications.add(item.publicationId);
    members.set(item.repositoryId, item);
  }
  const eachMember = (predicate: (member: DeliveryBatchMemberEvidence) => boolean): boolean =>
    [...expected].every((id) => {
      const item = members.get(id);
      return item !== undefined && predicate(item);
    });
  const publicationSucceeded = eachMember((item) =>
    Boolean(
      item.publicationId &&
      item.approvalSatisfied === true &&
      item.pushedCommit &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(item.pushedCommit) &&
      item.verifiedRemoteCommit?.toLowerCase() === item.pushedCommit.toLowerCase(),
    ),
  );
  const changeRequestCreated =
    publicationSucceeded && eachMember((item) => Boolean(item.changeRequestId && item.changeRequestVerified === true));
  const descriptionSynced = changeRequestCreated && eachMember((item) => item.descriptionSynced === true);
  const issueSynced = descriptionSynced && (input.issueRequired === false || (input.issueRequired === true && input.issueSynced === true));
  return { publicationSucceeded, changeRequestCreated, descriptionSynced, issueSynced, complete: issueSynced };
}
