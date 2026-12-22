import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";

test("DAG card comments are bound to the accepted revision and node", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "dag-card-comments-"));
  const store = new WorkOrchestrationStore(path.join(root, "runtime.db"));
  try {
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "card-comment-work",
      sourceType: "mcp",
      title: "Card comment fixture",
      description: "Inspect the configured repository",
    });
    const plannerInput = store.getDagPlannerInput(work.workItemId);
    assert.equal(
      store.submitDagProposal({
        workItemId: work.workItemId,
        principalId: "alice",
        scope: "team-a",
        expectedWorkRevision: plannerInput.frozen.workRevision,
        expectedDagRevision: plannerInput.frozen.dagRevision,
        expectedRequirementRevision: plannerInput.frozen.requirementRevision,
        plannerIdentity: "test-planner",
        plannerVersion: "1",
        plannerInputDigest: plannerInput.digest,
        reasonCode: "initial",
        graph: {
          nodes: [
            {
              id: "architecture",
              kind: "agent",
              capability: "analysis",
              subject: null,
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
            {
              id: "unrelated-node",
              kind: "agent",
              capability: "analysis",
              subject: null,
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
          ],
          edges: [],
        },
      }).status,
      "accepted",
    );
    const comment = store.addDagCardComment({
      workItemId: work.workItemId,
      dagRevision: 1,
      nodeId: "architecture",
      body: "Please clarify the design boundary.",
      actor: { kind: "human", id: "alice", source: "admin_ui" },
    });
    assert.equal(comment.eventType, "dag.card_comment_added");
    assert.deepEqual(
      store.listDagCardComments(work.workItemId, 1, "architecture").map((event) => event.details?.body),
      ["Please clarify the design boundary."],
    );
    const replanInput = store.getDagPlannerInput(work.workItemId);
    assert.equal(
      store.submitDagProposal({
        workItemId: work.workItemId,
        principalId: "alice",
        scope: "team-a",
        expectedWorkRevision: replanInput.frozen.workRevision,
        expectedDagRevision: replanInput.frozen.dagRevision,
        expectedRequirementRevision: replanInput.frozen.requirementRevision,
        plannerIdentity: "test-planner",
        plannerVersion: "1",
        plannerInputDigest: replanInput.digest,
        reasonCode: "new_information",
        graph: {
          nodes: [
            {
              id: "architecture",
              kind: "agent",
              capability: "analysis",
              subject: null,
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
            {
              id: "unrelated-node",
              kind: "agent",
              capability: "analysis",
              subject: null,
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
            {
              id: "new-node",
              kind: "agent",
              capability: "analysis",
              subject: null,
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
          ],
          edges: [],
        },
      }).status,
      "accepted",
    );
    const retainedComment = store.addDagCardComment({
      workItemId: work.workItemId,
      dagRevision: 2,
      nodeId: "architecture",
      body: "Follow-up on the retained architecture card.",
      actor: { kind: "human", id: "alice", source: "admin_ui" },
    });
    assert.equal(retainedComment.details?.cardId, `${work.workItemId}/1/architecture`);
    assert.deepEqual(
      store.listDagCardComments(work.workItemId, 2, "architecture").map((event) => event.details?.body),
      ["Please clarify the design boundary.", "Follow-up on the retained architecture card."],
    );
    for (let index = 0; index < 205; index += 1) {
      store.addDagCardComment({
        workItemId: work.workItemId,
        dagRevision: 2,
        nodeId: "architecture",
        body: `Comment ${index}`,
        actor: { kind: "human", id: "alice", source: "admin_ui" },
      });
    }
    assert.equal(store.listDagCardComments(work.workItemId, 2, "architecture").length, 200);
    assert.equal(store.listDagCardComments(work.workItemId, 2, "architecture")[0]?.details?.body, "Comment 5");
    assert.throws(
      () =>
        store.addDagCardComment({
          workItemId: work.workItemId,
          dagRevision: 1,
          nodeId: "architecture",
          body: "Stale comment",
          actor: { kind: "human", id: "alice", source: "admin_ui" },
        }),
      /STALE_DAG_CARD_REVISION/,
    );
    assert.throws(
      () =>
        store.addDagCardComment({
          workItemId: work.workItemId,
          dagRevision: 1,
          nodeId: "architecture",
          body: "Untrusted actor kind",
          actor: { kind: "agent", id: "agent-1", source: "worker" },
        }),
      /INVALID_DAG_CARD_COMMENT/,
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
