import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkDagPlannerCoordinator, type WorkDagPlanner } from "../src/expert-platform/work-dag-engine.js";
import { emptyGuidanceSelection } from "../src/expert-platform/work-dag-playbooks.js";
import { WorkDagPlannerOutputError, WorkDagSeedPlanner } from "../src/expert-platform/work-dag-planners.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import type { DagGraph } from "../src/expert-platform/work-dag.js";

function withStore(run: (store: WorkOrchestrationStore) => Promise<void>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "work-dag-planner-recovery-"));
  const store = new WorkOrchestrationStore(path.join(dir, "runtime.db"));
  return run(store).finally(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
}

function work(store: WorkOrchestrationStore, workspaceMutationAuthorization: "allowed" | "forbidden" = "forbidden") {
  const record = store.createOrReuseWork({
    principalId: "alice",
    scope: "team",
    idempotencyKey: "planner-recovery",
    sourceType: "test",
    title: "Add a feature",
    description: "Add a small feature and verify it.",
    workspaceMutationAuthorization,
    ...(workspaceMutationAuthorization === "allowed"
      ? {
          policy: {
            requiredEvidence: ["expert_result", "build", "unit_test"],
            reviewRequired: true,
          },
        }
      : {}),
  });
  store.ensureRequirementSnapshot(record.workItemId);
  return record;
}

const invalidSubjectGraph: DagGraph = {
  nodes: [
    {
      id: "bad-agent",
      kind: "agent",
      capability: "code_change",
      subject: "subject-invented-by-model",
      resource: "workspace",
      mutates: true,
      requirements: [],
    },
  ],
  edges: [],
};

test("invalid Planner graph gets one repair attempt then a generic authorization-bounded seed fallback", async () => {
  await withStore(async (store) => {
    const created = work(store);
    let repairCalls = 0;
    const planner: WorkDagPlanner = {
      identity: "test-model-planner",
      version: "test-v1",
      async propose() {
        return invalidSubjectGraph;
      },
      async proposeWithGuidance() {
        return { graph: invalidSubjectGraph, selection: emptyGuidanceSelection() };
      },
      async repairWithGuidance(_input, _reason, feedback) {
        repairCalls += 1;
        assert.equal(feedback.stage, "policy_validation");
        assert.ok(feedback.failureCodes.includes("PLAN_INVALID_SUBJECT_BINDING"));
        return { graph: invalidSubjectGraph, selection: emptyGuidanceSelection() };
      },
    };
    const coordinator = new WorkDagPlannerCoordinator(store, planner);
    const proposal = await coordinator.replan(created.workItemId, "alice", "team", "initial");
    assert.ok(proposal);
    assert.equal(repairCalls, 1);
    assert.equal(proposal?.status, "accepted");
    assert.equal(proposal?.plannerIdentity, "team-skill-hub-seed-fallback");
    assert.equal(proposal?.guidance?.selection.sops.length, 0);
    const accepted = store.getDagRevision(created.workItemId, proposal!.acceptedRevision!);
    assert.ok(accepted.graph.nodes.every((node) => !node.mutates));

    const rows = store.listDagProposals(created.workItemId);
    assert.equal(rows.filter((row) => row.status === "rejected").length, 2);
    const rejected = rows.filter((row) => row.status === "rejected");
    assert.ok(rejected.every((row) => row.decisionCodes.includes("PLAN_INVALID_SUBJECT_BINDING")));
    const recovery = store
      .listEvents(created.workItemId, 0, 20)
      .events.find((event) => event.eventType === "dag.planner_recovered");
    assert.ok(recovery);
    assert.equal(recovery?.details?.mode, "seed_fallback");
    assert.ok(!store.listDagFacts(created.workItemId).some((fact) => fact.key === "planner.failure"));
  });
});

test("review rework requires an Agent repair node and fallback provides it", async () => {
  await withStore(async (store) => {
    const created = work(store, "allowed");
    const reviewOnly: DagGraph = {
      nodes: [
        {
          id: "review-only",
          kind: "review",
          capability: "review",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    let repairCalls = 0;
    const planner: WorkDagPlanner = {
      identity: "test-review-rework-planner",
      version: "v1",
      async propose() {
        return reviewOnly;
      },
      async proposeWithGuidance() {
        return { graph: reviewOnly, selection: emptyGuidanceSelection() };
      },
      async repairWithGuidance() {
        repairCalls += 1;
        return { graph: reviewOnly, selection: emptyGuidanceSelection() };
      },
    };
    const proposal = await new WorkDagPlannerCoordinator(store, planner).replan(
      created.workItemId,
      "alice",
      "team",
      "review_rework",
    );
    assert.equal(repairCalls, 1);
    assert.equal(proposal?.status, "accepted");
    assert.ok(proposal?.plannerIdentity.startsWith("team-skill-hub-sop-fallback:bug-fix"));
    const rejected = store.listDagProposals(created.workItemId).filter((row) => row.status === "rejected");
    assert.equal(rejected.length, 2);
    assert.ok(rejected.every((row) => row.decisionCodes.includes("PLAN_REWORK_AGENT_REQUIRED")));
    const acceptedGraph = store.getDagRevision(created.workItemId, proposal!.acceptedRevision!).graph;
    assert.ok(acceptedGraph.nodes.some((node) => node.kind === "agent" && node.mutates));
  });
});

test("a stale Planner input is never repaired or replaced with an SOP fallback", async () => {
  await withStore(async (store) => {
    const created = work(store);
    let repairCalls = 0;
    const seed = new WorkDagSeedPlanner();
    const planner: WorkDagPlanner = {
      identity: "test-stale-planner",
      version: "test-v1",
      async propose(input, reasonCode) {
        const graph = await seed.propose(input, reasonCode);
        const current = store.getWorkInternal(created.workItemId);
        const snapshot = store.getRequirementSnapshot(created.workItemId, current.currentRequirementRevision);
        store.updateRequirementSnapshot(
          created.workItemId,
          "alice",
          "team",
          current.stateRevision,
          snapshot.revision,
          snapshot.requirements,
          "test-stale-input",
          Date.now(),
          snapshot.unresolved,
        );
        return graph;
      },
      async proposeWithGuidance(input, reasonCode) {
        return { graph: await this.propose(input, reasonCode), selection: emptyGuidanceSelection() };
      },
      async repairWithGuidance() {
        repairCalls += 1;
        return { graph: invalidSubjectGraph, selection: emptyGuidanceSelection() };
      },
    };
    const coordinator = new WorkDagPlannerCoordinator(store, planner);
    const proposal = await coordinator.replan(created.workItemId, "alice", "team", "initial");
    assert.ok(proposal);
    assert.equal(proposal?.status, "stale");
    assert.equal(repairCalls, 0);
    assert.equal(store.listDagProposals(created.workItemId).length, 1);
  });
});

test("SOP fallback cannot supersede a running accepted node", async () => {
  await withStore(async (store) => {
    const created = work(store);
    const initial = await new WorkDagPlannerCoordinator(store, new WorkDagSeedPlanner()).replan(
      created.workItemId,
      "alice",
      "team",
      "initial",
    );
    assert.equal(initial?.status, "accepted");
    const current = store.getWorkInternal(created.workItemId);
    const acceptedGraph = store.getDagRevision(created.workItemId, current.currentDagRevision).graph;
    const firstAgent = acceptedGraph.nodes.find((node) => node.kind === "agent");
    assert.ok(firstAgent);
    const claimed = store.claimDagNode(
      created.workItemId,
      "alice",
      "team",
      firstAgent.id,
      "test-worker",
      current.stateRevision,
      current.currentDagRevision,
      Date.now(),
    );
    assert.equal(claimed.state, "claimed");

    const invalidPlanner: WorkDagPlanner = {
      identity: "test-invalid-after-claim",
      version: "1",
      async propose() {
        throw new WorkDagPlannerOutputError("json_parse", "not json");
      },
      async proposeWithGuidance() {
        throw new WorkDagPlannerOutputError("json_parse", "not json");
      },
      async repairWithGuidance() {
        throw new Error("PLANNER_REPAIR_UNAVAILABLE");
      },
    };
    const rejectedFallback = await new WorkDagPlannerCoordinator(store, invalidPlanner).replan(
      created.workItemId,
      "alice",
      "team",
      "new_information",
    );
    assert.equal(rejectedFallback?.status, "rejected");
    assert.ok(rejectedFallback?.decisionCodes.includes("PLAN_RUNNING_NODE_SUPERSESSION"));
    assert.equal(
      store.getDagRevision(created.workItemId, current.currentDagRevision).graph.nodes[0]?.id,
      firstAgent.id,
    );
    assert.equal(
      store.listDagExecutions(created.workItemId).find((item) => item.nodeId === firstAgent.id)?.state,
      "claimed",
    );
  });
});

test("malformed model JSON gets exactly one repair call before accepting a valid DAG", async () => {
  await withStore(async (store) => {
    const created = work(store);
    let repairCalls = 0;
    const seed = new WorkDagSeedPlanner();
    const planner: WorkDagPlanner = {
      identity: "test-json-planner",
      version: "test-v1",
      async propose() {
        throw new WorkDagPlannerOutputError("json_parse", "not json");
      },
      async proposeWithGuidance() {
        throw new WorkDagPlannerOutputError("json_parse", "not json");
      },
      async repairWithGuidance(input, reasonCode, feedback) {
        repairCalls += 1;
        assert.equal(feedback.stage, "model_output");
        assert.deepEqual(feedback.failureCodes, ["PLANNER_OUTPUT_JSON_PARSE"]);
        return { graph: await seed.propose(input, reasonCode), selection: emptyGuidanceSelection() };
      },
    };
    const coordinator = new WorkDagPlannerCoordinator(store, planner);
    const proposal = await coordinator.replan(created.workItemId, "alice", "team", "initial");
    assert.equal(repairCalls, 1);
    assert.equal(proposal?.status, "accepted");
    assert.equal(proposal?.plannerIdentity, "test-json-planner");
    assert.equal(proposal?.plannerVersion, "test-v1+repair-1");
    const recovery = store
      .listEvents(created.workItemId, 0, 20)
      .events.find((event) => event.eventType === "dag.planner_recovered");
    assert.ok(recovery);
    assert.equal(recovery?.details?.mode, "repair");
    assert.equal(store.listDagProposals(created.workItemId).length, 1);
  });
});
