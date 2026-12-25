import assert from "node:assert/strict";
import test from "node:test";
import { projectWorkDagCards } from "../src/expert-platform/work-dag-card-projection.js";
import type { DagGraph } from "../src/expert-platform/work-dag.js";
import type { WorkDagNodeExecutionRecord, WorkDagWaitRecord } from "../src/expert-platform/work-dag-runtime.js";

const graph: DagGraph = {
  nodes: [
    {
      id: "implement",
      kind: "agent",
      capability: "code_change",
      subject: null,
      resource: "workspace",
      mutates: true,
      requirements: [],
    },
    {
      id: "build",
      kind: "verification",
      capability: "build",
      subject: "workspace-r1",
      resource: "workspace",
      mutates: false,
      requirements: [],
    },
    {
      id: "review",
      kind: "review",
      capability: "review",
      subject: "workspace-r1",
      resource: "workspace",
      mutates: false,
      requirements: [],
    },
  ],
  edges: [
    { from: "implement", to: "build" },
    { from: "build", to: "review" },
  ],
};

function execution(
  nodeId: string,
  generation: number,
  state: WorkDagNodeExecutionRecord["state"],
  overrides: Partial<WorkDagNodeExecutionRecord> = {},
): WorkDagNodeExecutionRecord {
  return {
    nodeExecutionId: "execution-" + nodeId + "-" + generation,
    workItemId: "work-1",
    nodeId,
    createdDagRevision: 1,
    boundRequirementRevision: 1,
    generation,
    state,
    fence: 0,
    idempotencyKey: nodeId + ":" + generation,
    subjectRevision: null,
    resourceIdentity: "workspace",
    claimOwner: null,
    claimLeaseUntil: null,
    startedAt: 10,
    finishedAt: state === "succeeded" ? 20 : null,
    result: state === "succeeded" ? { status: "succeeded", summary: "done" } : null,
    externalRef: null,
    createdAt: 10,
    updatedAt: 20,
    ...overrides,
  } as WorkDagNodeExecutionRecord;
}

test("DAG card projection groups graph nodes by dependency and derives status from latest execution", () => {
  const result = projectWorkDagCards(3, graph, [
    execution("implement", 1, "succeeded", {
      result: {
        status: "succeeded",
        summary: "Updated README.",
        handoff: { source: "natural_language_fallback", fallbackText: "Documented CRC32 examples." },
      },
    }),
    execution("build", 1, "running"),
  ]);
  assert.ok(result);
  assert.equal(result.dagRevision, 3);
  assert.deepEqual(
    result.lanes.map((lane) => lane.nodes.map((node) => node.nodeId)),
    [["implement"], ["build"], ["review"]],
  );
  assert.equal(result.lanes[0]?.nodes[0]?.status, "succeeded");
  assert.equal(result.lanes[0]?.nodes[0]?.handoff?.source, "natural_language_fallback");
  assert.equal(result.lanes[1]?.nodes[0]?.status, "running");
  assert.equal(result.lanes[2]?.nodes[0]?.status, "pending");
  assert.deepEqual(result.lanes[1]?.nodes[0]?.dependencies, ["implement"]);
  assert.deepEqual(result.lanes[2]?.nodes[0]?.dependencies, ["build"]);
  assert.deepEqual(
    result.lanes.flatMap((lane) => lane.nodes.map((card) => card.boardStatus)),
    ["completed", "running", "pending"],
  );
});

test("accepted DAG revisions preserve card identity for retained nodes and create new identities for new nodes", () => {
  const nextGraph: DagGraph = {
    nodes: [graph.nodes[0]!, { ...graph.nodes[1]!, id: "build-v2" }, graph.nodes[2]!],
    edges: [
      { from: "implement", to: "build-v2" },
      { from: "build-v2", to: "review" },
    ],
  };
  const old = projectWorkDagCards(1, graph, [], [], { workItemId: "work-1" });
  const current = projectWorkDagCards(2, nextGraph, [], [], {
    workItemId: "work-1",
    acceptedRevisions: [{ revision: 1, graph }],
  });
  assert.equal(old?.lanes[0]?.nodes[0]?.cardId, "work-1/1/implement");
  assert.equal(current?.lanes[0]?.nodes.find((card) => card.nodeId === "implement")?.cardId, "work-1/1/implement");
  assert.equal(current?.lanes[1]?.nodes[0]?.cardId, "work-1/2/build-v2");
  assert.equal(current?.lanes[2]?.nodes[0]?.cardId, "work-1/1/review");
});

test("DAG card projection chooses latest logical-node generation and bounds unsafe summaries", () => {
  const long = "<img src=x onerror=alert(1)>" + "x".repeat(3000);
  const result = projectWorkDagCards(2, graph, [
    execution("implement", 1, "failed", { updatedAt: 15 }),
    execution("implement", 2, "succeeded", {
      updatedAt: 21,
      result: { status: "succeeded", summary: long },
    }),
  ]);
  const card = result?.lanes[0]?.nodes[0];
  assert.equal(card?.status, "succeeded");
  assert.equal(card?.executionGeneration, 2);
  assert.ok((card?.summary?.length ?? 0) <= 2_000);
  assert.ok(card?.summary?.startsWith("<img"));
});

test("Studio board can apply tighter aggregate summary and handoff budgets", () => {
  const result = projectWorkDagCards(
    2,
    graph,
    [
      execution("implement", 1, "succeeded", {
        result: {
          status: "succeeded",
          summary: "s".repeat(2_000),
          handoff: { source: "natural_language_fallback", fallbackText: "h".repeat(4_000) },
        },
      }),
    ],
    [],
    { summaryChars: 400, handoffChars: 400 },
  );
  const card = result?.lanes[0]?.nodes[0];
  assert.ok((card?.summary?.length ?? 0) <= 400);
  assert.ok((card?.handoff?.fallbackText?.length ?? 0) <= 400);
  const tinyBudget = projectWorkDagCards(
    2,
    graph,
    [
      execution("implement", 1, "succeeded", {
        result: {
          status: "succeeded",
          summary: "s".repeat(2_000),
          handoff: { source: "natural_language_fallback", fallbackText: "h".repeat(4_000) },
        },
      }),
    ],
    [],
    { summaryChars: 8, handoffChars: 8 },
  );
  assert.ok((tinyBudget?.lanes[0]?.nodes[0]?.summary?.length ?? 0) <= 8);
  assert.ok((tinyBudget?.lanes[0]?.nodes[0]?.handoff?.fallbackText?.length ?? 0) <= 8);
});

test("DAG card projection rejects malformed, duplicate-node and cyclic graphs safely", () => {
  assert.equal(projectWorkDagCards(1, null, []), null);
  const duplicate = structuredClone(graph);
  duplicate.nodes.push(structuredClone(duplicate.nodes[0]!));
  assert.equal(projectWorkDagCards(1, duplicate, []), null);
  const cyclic = structuredClone(graph);
  cyclic.edges.push({ from: "review", to: "implement" });
  assert.equal(projectWorkDagCards(1, cyclic, []), null);
});

test("durable waiting state is projected separately from a running Agent card", () => {
  const waitGraph: DagGraph = {
    nodes: [
      {
        id: "wait-for-source",
        kind: "wait",
        capability: "source_state_changed",
        subject: null,
        resource: null,
        mutates: false,
        requirements: [],
      },
    ],
    edges: [],
  };
  const waitExecution = execution("wait-for-source", 1, "running", { nodeExecutionId: "wait-execution" });
  const wait: WorkDagWaitRecord = {
    waitId: "wait-1",
    workItemId: "work-1",
    nodeExecutionId: "wait-execution",
    correlationKey: "source-key",
    capability: "source_state_changed",
    condition: null,
    state: "waiting",
    expiresAt: 1000,
    signalEventId: null,
    signalDigest: null,
    signalPayload: null,
    createdAt: 1,
    updatedAt: 2,
  };
  const card = projectWorkDagCards(1, waitGraph, [waitExecution], [wait])?.lanes[0]?.nodes[0];
  assert.equal(card?.status, "waiting");
  assert.equal(card?.waitState, "waiting");
  assert.equal(card?.waitCapability, "source_state_changed");
  assert.equal(card?.waitExpiresAt, 1000);
});

test("DAG card projection tolerates malformed non-array handoff lists and non-string items", () => {
  const result = projectWorkDagCards(1, graph, [
    execution("implement", 1, "succeeded", {
      result: {
        status: "succeeded",
        summary: "done",
        handoff: {
          decision: "Keep legacy format safe",
          assumptions: "not an array",
          unresolved: 42,
          risks: ["real risk", null, 123, "  "],
          impact: { nested: true },
        } as unknown as NonNullable<WorkDagNodeExecutionRecord["result"]>["handoff"],
      },
    }),
  ]);
  const handoff = result?.lanes[0]?.nodes[0]?.handoff;
  assert.deepEqual(handoff, {
    decision: "Keep legacy format safe",
    risks: ["real risk"],
  });
});
