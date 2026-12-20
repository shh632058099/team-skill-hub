import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import {
  applyWorkRequirementAssistantProposal,
  createWorkRequirementAssistantProposal,
} from "../src/expert-platform/work-requirement-assistant.js";

function withStore(run: (store: WorkOrchestrationStore) => void) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "work-requirement-assistant-"));
  const store = new WorkOrchestrationStore(path.join(dir, "runtime.db"));
  try {
    run(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function createWork(store: WorkOrchestrationStore) {
  const work = store.createOrReuseWork({
    principalId: "alice",
    scope: "team-a",
    idempotencyKey: "design-assistant-work",
    sourceType: "admin",
    title: "Design the feature",
    description: "A simple task",
    workflowId: "investigation",
  });
  const snapshot = store.ensureRequirementSnapshot(work.workItemId, 10);
  const draft = store.createWorkDesignDraft(
    work.workItemId,
    "alice",
    "team-a",
    work.stateRevision,
    "Acceptance design",
    "Must run unit tests. Must support the payment gateway.",
    11,
  );
  return { work, snapshot, draft };
}

test("design drafts preserve immutable versions and compare exact revisions after reopen", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "work-design-draft-reopen-"));
  const file = path.join(dir, "runtime.db");
  let store = new WorkOrchestrationStore(file);
  try {
    const { work, draft } = createWork(store);
    const updated = store.updateWorkDesignDraft(
      work.workItemId,
      draft.draftId,
      "alice",
      "team-a",
      work.stateRevision,
      draft.currentVersion,
      draft.title,
      "Must run unit tests. The UI must preserve keyboard navigation.",
      12,
    );
    assert.equal(updated.currentVersion, 2);
    assert.equal(store.getWorkDesignDraft(work.workItemId, draft.draftId, "alice", "team-a", 1).content, draft.content);
    assert.deepEqual(
      store.listWorkDesignDraftRevisions(work.workItemId, draft.draftId, "alice", "team-a").map((r) => r.version),
      [1, 2],
    );
    store.close();
    store = new WorkOrchestrationStore(file);
    assert.equal(store.getWorkDesignDraft(work.workItemId, draft.draftId, "alice", "team-a").content, updated.content);
    assert.throws(
      () => store.getWorkDesignDraft(work.workItemId, draft.draftId, "mallory", "team-a"),
      /WORK_NOT_FOUND/,
    );
    assert.throws(
      () =>
        store.updateWorkDesignDraft(
          work.workItemId,
          draft.draftId,
          "alice",
          "team-a",
          work.stateRevision,
          1,
          "stale",
          "stale write",
          13,
        ),
      /STALE_WORK_DESIGN_DRAFT_VERSION/,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requirement assistant proposal is advisory until explicit apply and uses CAS", () => {
  withStore((store) => {
    const { work, snapshot, draft } = createWork(store);
    const proposal = createWorkRequirementAssistantProposal(
      store,
      work.workItemId,
      "alice",
      "team-a",
      draft.draftId,
      draft.currentVersion,
      work.stateRevision,
      snapshot.revision,
      20,
    );
    assert.equal(proposal.status, "proposed");
    assert.ok(
      proposal.requirements.some(
        (item) => item.satisfaction.kind === "evidence" && item.satisfaction.type === "unit_test",
      ),
    );
    assert.ok(proposal.clarificationQuestions.some((question) => question.includes("payment gateway")));
    assert.equal(store.getWork(work.workItemId, "alice", "team-a").currentRequirementRevision, snapshot.revision);
    assert.throws(
      () =>
        store.updateWorkRequirementAssistantProposal(
          work.workItemId,
          proposal.proposalId,
          "alice",
          "team-a",
          proposal.requirements.map((requirement) => ({ ...requirement, source: "source" as const })),
          proposal.unresolved,
        ),
      /INVALID_WORK_REQUIREMENT_ASSISTANT_PROPOSAL/,
    );
    const applied = applyWorkRequirementAssistantProposal(
      store,
      work.workItemId,
      "alice",
      "team-a",
      proposal.proposalId,
      work.stateRevision,
      snapshot.revision,
      { kind: "human", id: "alice", source: "admin-browser-session" },
      21,
    );
    assert.equal(applied.snapshot.revision, snapshot.revision + 1);
    assert.equal(applied.work.currentRequirementRevision, snapshot.revision + 1);
    assert.deepEqual(applied.snapshot.policyObligations, snapshot.policyObligations);
    assert.equal(
      store.getWorkRequirementAssistantProposal(work.workItemId, proposal.proposalId, "alice", "team-a").status,
      "applied",
    );
    assert.throws(
      () =>
        applyWorkRequirementAssistantProposal(
          store,
          work.workItemId,
          "alice",
          "team-a",
          proposal.proposalId,
          work.stateRevision,
          snapshot.revision,
          { kind: "human", id: "alice", source: "admin-browser-session" },
          22,
        ),
      /WORK_REQUIREMENT_ASSISTANT_PROPOSAL_NOT_PENDING/,
    );
  });
});

test("assistant rejects stale source draft or WorkItem revision", () => {
  withStore((store) => {
    const { work, snapshot, draft } = createWork(store);
    store.updateWorkDesignDraft(
      work.workItemId,
      draft.draftId,
      "alice",
      "team-a",
      work.stateRevision,
      1,
      draft.title,
      "Must build.",
      12,
    );
    assert.throws(
      () =>
        createWorkRequirementAssistantProposal(
          store,
          work.workItemId,
          "alice",
          "team-a",
          draft.draftId,
          1,
          work.stateRevision,
          snapshot.revision,
          13,
        ),
      /STALE_WORK_DESIGN_DRAFT_VERSION/,
    );
    assert.throws(
      () =>
        createWorkRequirementAssistantProposal(
          store,
          work.workItemId,
          "alice",
          "team-a",
          draft.draftId,
          2,
          work.stateRevision + 1,
          snapshot.revision,
          13,
        ),
      /STALE_REQUIREMENT_ASSISTANT_PROPOSAL/,
    );
  });
});
