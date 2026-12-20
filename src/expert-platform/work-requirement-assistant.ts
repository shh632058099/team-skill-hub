import { randomUUID } from "node:crypto";
import { resolveWorkIntentDeterministically } from "./work-requirement-resolver.js";
import type {
  WorkEventActor,
  WorkOrchestrationStore,
  WorkRequirementAssistantProposalRecord,
} from "./work-orchestration-store.js";

export function createWorkRequirementAssistantProposal(
  store: WorkOrchestrationStore,
  workItemId: string,
  principalId: string,
  scope: string,
  draftId: string,
  draftVersion: number,
  expectedWorkRevision: number,
  expectedRequirementRevision: number,
  now = Date.now(),
): WorkRequirementAssistantProposalRecord {
  const work = store.getWork(workItemId, principalId, scope);
  if (
    work.stateRevision !== expectedWorkRevision ||
    work.currentRequirementRevision !== expectedRequirementRevision ||
    work.orchestrationEngine !== "dynamic-dag"
  ) {
    throw new Error("STALE_REQUIREMENT_ASSISTANT_PROPOSAL");
  }
  const draft = store.getWorkDesignDraft(workItemId, draftId, principalId, scope, draftVersion);
  if (draft.currentVersion !== draftVersion) throw new Error("STALE_WORK_DESIGN_DRAFT_VERSION");
  const resolved = resolveWorkIntentDeterministically(draft.content);
  const clarificationQuestions = resolved.unresolved.map(
    (item) => "请澄清并确认以下条款是否为可验证的必需条件（" + item.reason + "）：" + item.text,
  );
  if (resolved.requirements.length === 0 && resolved.unresolved.length === 0) {
    clarificationQuestions.push("未能从草稿中确定可类型化的验收条件；请补充明确的完成标准或验证方式。");
  }
  return store.createWorkRequirementAssistantProposal(
    {
      proposalId: randomUUID(),
      workItemId,
      draftId,
      draftVersion,
      expectedWorkRevision,
      expectedRequirementRevision,
      requirements: resolved.requirements,
      unresolved: resolved.unresolved,
      clarificationQuestions,
    },
    now,
  );
}

export function applyWorkRequirementAssistantProposal(
  store: WorkOrchestrationStore,
  workItemId: string,
  principalId: string,
  scope: string,
  proposalId: string,
  expectedWorkRevision: number,
  expectedRequirementRevision: number,
  actor: WorkEventActor,
  now = Date.now(),
) {
  const proposal = store.getWorkRequirementAssistantProposal(workItemId, proposalId, principalId, scope);
  if (proposal.status !== "proposed") throw new Error("WORK_REQUIREMENT_ASSISTANT_PROPOSAL_NOT_PENDING");
  const draft = store.getWorkDesignDraft(workItemId, proposal.draftId, principalId, scope);
  if (
    draft.currentVersion !== proposal.draftVersion ||
    proposal.expectedWorkRevision !== expectedWorkRevision ||
    proposal.expectedRequirementRevision !== expectedRequirementRevision
  ) {
    store.markWorkRequirementAssistantProposal(workItemId, proposalId, principalId, scope, "stale");
    throw new Error("STALE_REQUIREMENT_ASSISTANT_PROPOSAL");
  }
  const work = store.getWork(workItemId, principalId, scope);
  const previous = store.getRequirementSnapshot(workItemId, expectedRequirementRevision);
  if (work.stateRevision !== expectedWorkRevision || work.currentRequirementRevision !== expectedRequirementRevision) {
    store.markWorkRequirementAssistantProposal(workItemId, proposalId, principalId, scope, "stale");
    throw new Error("STALE_REQUIREMENT_ASSISTANT_PROPOSAL");
  }
  const requirements = [
    ...previous.requirements.filter((requirement) => requirement.source === "source"),
    ...proposal.requirements,
  ];
  const unresolvedById = new Map([...previous.unresolved, ...proposal.unresolved].map((item) => [item.id, item]));
  const updated = store.updateRequirementSnapshot(
    workItemId,
    principalId,
    scope,
    expectedWorkRevision,
    expectedRequirementRevision,
    requirements,
    "deterministic-requirement-assistant@1",
    now,
    [...unresolvedById.values()],
    actor,
  );
  store.markWorkRequirementAssistantProposal(workItemId, proposalId, principalId, scope, "applied");
  return updated;
}
