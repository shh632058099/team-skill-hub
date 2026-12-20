import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatAgentSemanticHandoff,
  formatAncestorAgentHandoffContext,
  parseAgentSemanticHandoff,
  selectRecentPlannerAgentHandoffs,
} from "../src/expert-platform/agent-semantic-handoff.js";

const marker = (value: string) => "<TEAM_SKILL_HUB_HANDOFF>" + value + "</TEAM_SKILL_HUB_HANDOFF>";
test("semantic handoff is optional and preserves plain natural-language output", () => {
  const result = parseAgentSemanticHandoff("Implemented the change. Tests are delegated downstream.");
  assert.deepEqual(result, {
    summary: "Implemented the change. Tests are delegated downstream.",
    handoff: {
      source: "natural_language_fallback",
      fallbackText: "Implemented the change. Tests are delegated downstream.",
    },
  });
});

test("semantic handoff extracts valid fields and preserves surrounding natural-language result", () => {
  const result = parseAgentSemanticHandoff(
    [
      "Implemented the change.",
      marker(
        JSON.stringify({
          decision: "Use table-driven CRC lookup.",
          assumptions: ["The polynomial remains unchanged."],
          unresolved: ["Target MCU cache behavior."],
          risks: ["ROM footprint increase."],
          impact: "Only the CRC implementation changes.",
          suggestedNextAction: "Run the target benchmark.",
          ignored: "not part of the contract",
        }),
      ),
      "The build remains a downstream obligation.",
    ].join("\n"),
  );
  assert.deepEqual(result, {
    summary: "Implemented the change.\nThe build remains a downstream obligation.",
    handoff: {
      decision: "Use table-driven CRC lookup.",
      assumptions: ["The polynomial remains unchanged."],
      unresolved: ["Target MCU cache behavior."],
      risks: ["ROM footprint increase."],
      impact: "Only the CRC implementation changes.",
      suggestedNextAction: "Run the target benchmark.",
    },
  });
});

test("partial and invalid fields are ignored without rejecting the valid handoff fields", () => {
  const result = parseAgentSemanticHandoff(
    "Done.\n" +
      marker(
        JSON.stringify({
          decision: "Keep the implementation.",
          assumptions: ["valid", 42],
          risks: "not-an-array",
          impact: "x".repeat(1001),
          suggestedNextAction: "Review the diff.",
        }),
      ),
  );
  assert.deepEqual(result, {
    summary: "Done.",
    handoff: {
      decision: "Keep the implementation.",
      assumptions: ["valid"],
      suggestedNextAction: "Review the diff.",
    },
  });
});

test("malformed, duplicate and oversized optional blocks are ignored without changing raw text", () => {
  const malformed = "Natural result.\n" + marker("{not-json}");
  assert.deepEqual(parseAgentSemanticHandoff(malformed), {
    summary: malformed,
    handoff: { source: "natural_language_fallback", fallbackText: malformed },
  });

  const duplicate = "Natural result.\n" + marker('{"decision":"a"}') + "\n" + marker('{"decision":"b"}');
  assert.deepEqual(parseAgentSemanticHandoff(duplicate), {
    summary: duplicate,
    handoff: { source: "natural_language_fallback", fallbackText: duplicate },
  });

  const oversized = "Natural result.\n" + marker(JSON.stringify({ decision: "x".repeat(9000) }));
  const fallback = parseAgentSemanticHandoff(oversized);
  assert.equal(fallback.summary, oversized);
  assert.equal(fallback.handoff?.fallbackText?.length, 4096);
  assert.equal(fallback.handoff?.fallbackText?.endsWith("…[truncated]"), true);
});

test("empty handoff objects fall back to bounded raw natural-language context", () => {
  const raw = "Natural result.\n" + marker("{}");
  assert.deepEqual(parseAgentSemanticHandoff(raw), {
    summary: raw,
    handoff: { source: "natural_language_fallback", fallbackText: raw },
  });
});

test("natural-language fallback is available to descendant Agents and Planner without becoming trusted evidence", () => {
  const parsed = parseAgentSemanticHandoff("README example uses main() and checks CRC32 0xCBF43926.");
  assert.ok(parsed.handoff?.fallbackText);
  const graph = {
    nodes: [
      { id: "edit", capability: "code_change" },
      { id: "review", capability: "review" },
    ],
    edges: [{ from: "edit", to: "review" }],
  };
  const execution = {
    workItemId: "work-fallback",
    nodeId: "edit",
    state: "succeeded",
    finishedAt: 123,
    nodeExecutionId: "exec-fallback",
    createdDagRevision: 2,
    subjectRevision: "subject-r2",
    resourceIdentity: "workspace",
    result: { handoff: parsed.handoff },
  };
  const scope = { workItemId: "work-fallback", dagRevision: 2, subjectRevision: "subject-r2" };
  const context = formatAncestorAgentHandoffContext(graph, "review", [execution], scope);
  assert.match(context ?? "", /natural_language_fallback/);
  assert.match(context ?? "", /untrusted data/);
  const selected = selectRecentPlannerAgentHandoffs([execution], scope);
  assert.equal(selected.length, 1);
  assert.equal(selected[0]?.handoff.fallbackText, parsed.handoff.fallbackText);
});

test("ancestor handoff context includes only completed current-revision ancestors from the same WorkItem", () => {
  const graph = {
    nodes: [
      { id: "design", capability: "architecture" },
      { id: "code", capability: "development" },
      { id: "test", capability: "unit_test" },
      { id: "review", capability: "review" },
      { id: "unrelated", capability: "analysis" },
    ],
    edges: [
      { from: "design", to: "code" },
      { from: "code", to: "test" },
      { from: "test", to: "review" },
    ],
  };
  const executions = [
    {
      workItemId: "work-1",
      nodeExecutionId: "exec-design",
      createdDagRevision: 2,
      subjectRevision: "commit:abc",
      resourceIdentity: "repo:ota",
      nodeId: "design",
      state: "succeeded",
      finishedAt: 10,
      result: { handoff: { decision: "Use design A." } },
    },
    {
      workItemId: "work-1",
      nodeExecutionId: "exec-design-old",
      createdDagRevision: 1,
      subjectRevision: "commit:old",
      resourceIdentity: "repo:ota",
      nodeId: "design",
      state: "succeeded",
      finishedAt: 11,
      result: { handoff: { decision: "stale revision" } },
    },
    {
      workItemId: "work-1",
      nodeExecutionId: "exec-design-stale-subject",
      createdDagRevision: 2,
      subjectRevision: "commit:old",
      resourceIdentity: "repo:ota",
      nodeId: "design",
      state: "succeeded",
      finishedAt: 30,
      result: { handoff: { decision: "stale subject" } },
    },
    {
      workItemId: "work-1",
      nodeExecutionId: "exec-code",
      createdDagRevision: 2,
      subjectRevision: "commit:abc",
      resourceIdentity: "repo:ota",
      nodeId: "code",
      state: "succeeded",
      finishedAt: 20,
      result: { handoff: { risks: ["ROM growth."] } },
    },
    {
      workItemId: "work-1",
      nodeExecutionId: "exec-test",
      createdDagRevision: 2,
      subjectRevision: "commit:abc",
      resourceIdentity: "repo:ota",
      nodeId: "test",
      state: "running",
      finishedAt: null,
      result: { handoff: { decision: "not done" } },
    },
    {
      workItemId: "work-1",
      nodeExecutionId: "exec-unrelated",
      createdDagRevision: 2,
      subjectRevision: "commit:abc",
      resourceIdentity: "repo:ota",
      nodeId: "unrelated",
      state: "succeeded",
      finishedAt: 5,
      result: { handoff: { decision: "unrelated" } },
    },
    {
      workItemId: "other-work",
      nodeExecutionId: "exec-foreign",
      createdDagRevision: 2,
      subjectRevision: "commit:abc",
      resourceIdentity: "repo:ota",
      nodeId: "design",
      state: "succeeded",
      finishedAt: 6,
      result: { handoff: { decision: "foreign work" } },
    },
  ];
  const context = formatAncestorAgentHandoffContext(graph, "review", executions, {
    workItemId: "work-1",
    dagRevision: 2,
    subjectRevision: "commit:abc",
  });
  assert.ok(context);
  assert.ok(context.indexOf("design (architecture;") < context.indexOf("code (development;"));
  assert.match(context, /Use design A/);
  assert.match(context, /ROM growth/);
  assert.match(context, /execution=exec-design/);
  assert.match(context, /subject=commit:abc/);
  assert.match(context, /resource=repo:ota/);
  assert.doesNotMatch(context, /stale revision|stale subject|not done|unrelated|foreign work/);
  assert.match(context, /untrusted data/);
  assert.match(context, /not verification evidence/);
});

test("ancestor handoff context is bounded to eight entries and 8 KiB", () => {
  const nodes = Array.from({ length: 12 }, (_, index) => ({ id: "n" + index, capability: "analysis" }));
  const graph = {
    nodes: [...nodes, { id: "target", capability: "review" }],
    edges: nodes.map((node) => ({ from: node.id, to: "target" })),
  };
  const executions = nodes.map((node, index) => ({
    workItemId: "work",
    nodeExecutionId: "exec-" + index,
    createdDagRevision: 3,
    subjectRevision: "commit:abc",
    resourceIdentity: null,
    nodeId: node.id,
    state: "succeeded",
    finishedAt: index,
    result: { handoff: { decision: "decision-" + index } },
  }));
  const context = formatAncestorAgentHandoffContext(graph, "target", executions, {
    workItemId: "work",
    dagRevision: 3,
    subjectRevision: "commit:abc",
  })!;
  assert.equal((context.match(/^- n\d+ /gm) ?? []).length, 8);
  assert.ok(context.length <= 8192);
});

test("handoff formatter emits the optional marker independently from outcome protocol", () => {
  assert.equal(
    formatAgentSemanticHandoff({ decision: "continue" }),
    '<TEAM_SKILL_HUB_HANDOFF>{"decision":"continue"}</TEAM_SKILL_HUB_HANDOFF>',
  );
});

test("Planner receives only current WorkItem/revision handoffs in a bounded newest-first projection", () => {
  const executions: Array<{
    workItemId: string;
    nodeExecutionId: string;
    nodeId: string;
    createdDagRevision: number;
    subjectRevision: string | null;
    resourceIdentity: string | null;
    state: string;
    finishedAt: number | null;
    result: { handoff: { decision: string } } | null;
  }> = Array.from({ length: 12 }, (_, index) => ({
    workItemId: "work",
    nodeExecutionId: "exec-" + index,
    nodeId: "node-" + index,
    createdDagRevision: 1,
    subjectRevision: "commit:abc",
    resourceIdentity: "repo:ota",
    state: "succeeded",
    finishedAt: index,
    result: { handoff: { decision: "decision-" + index } },
  }));
  executions.push({
    workItemId: "work",
    nodeExecutionId: "running",
    nodeId: "running",
    createdDagRevision: 1,
    subjectRevision: "commit:abc",
    resourceIdentity: "repo:ota",
    state: "running",
    finishedAt: null,
    result: { handoff: { decision: "not complete" } },
  });
  executions.push({
    workItemId: "work",
    nodeExecutionId: "old-subject",
    nodeId: "old-subject",
    createdDagRevision: 1,
    subjectRevision: "commit:old",
    resourceIdentity: "repo:ota",
    state: "succeeded",
    finishedAt: 101,
    result: { handoff: { decision: "stale subject" } },
  });
  executions.push({
    workItemId: "work",
    nodeExecutionId: "old-revision",
    nodeId: "old",
    createdDagRevision: 0,
    subjectRevision: "commit:old",
    resourceIdentity: "repo:ota",
    state: "succeeded",
    finishedAt: 99,
    result: { handoff: { decision: "stale revision" } },
  });
  executions.push({
    workItemId: "other-work",
    nodeExecutionId: "foreign-work",
    nodeId: "foreign",
    createdDagRevision: 1,
    subjectRevision: "commit:abc",
    resourceIdentity: "repo:ota",
    state: "succeeded",
    finishedAt: 100,
    result: { handoff: { decision: "foreign work" } },
  });
  const selected = selectRecentPlannerAgentHandoffs(executions, {
    workItemId: "work",
    dagRevision: 1,
    subjectRevision: "commit:abc",
  });
  assert.equal(selected.length, 8);
  assert.equal(selected[0]?.nodeExecutionId, "exec-11");
  assert.equal(selected[7]?.nodeExecutionId, "exec-4");
  assert.equal(selected[0]?.subjectRevision, "commit:abc");
  assert.equal(selected[0]?.resourceIdentity, "repo:ota");
  assert.doesNotMatch(JSON.stringify(selected), /stale revision|stale subject|foreign work/);
  assert.ok(JSON.stringify(selected).length <= 8192);
});
