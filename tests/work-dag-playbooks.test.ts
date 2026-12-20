import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DETERMINISTIC_SOP_FALLBACKS,
  buildPlannerGuidanceSnapshot,
  validatePlannerGuidanceSelection,
  validateDeterministicSopFallbackGraph,
  BUILTIN_GUIDANCE,
  type PlannerGuidanceEntry,
} from "../src/expert-platform/work-dag-playbooks.js";

const base = BUILTIN_GUIDANCE[0]!;
function entry(id: string, scope: PlannerGuidanceEntry["scope"]): PlannerGuidanceEntry {
  return { ...structuredClone(base), ref: { id, version: 1 }, scope };
}
test("scope filters guidance and unavailable SOP references", () => {
  const repo = entry("repo", { kind: "repository", id: "a" });
  const team = entry("team", { kind: "team", id: "b" });
  const expert = entry("expert", { kind: "expert", id: "c" });
  const sop = { ...entry("sop", { kind: "global" }), kind: "sop" as const, playbooks: [expert.ref] };
  const entries = [repo, team, expert, sop];
  assert.deepEqual(
    buildPlannerGuidanceSnapshot(entries, { repository: "a", team: "b" }).entries.map((e) => e.ref.id),
    ["repo", "team"],
  );
  assert.equal(buildPlannerGuidanceSnapshot(entries, {}).entries.length, 0);
  assert.equal(buildPlannerGuidanceSnapshot(entries, { expert: "c" }).entries.length, 2);
});
test("snapshots are deterministic and detached from source", () => {
  const a = entry("a", { kind: "global" });
  const b = entry("b", { kind: "global" });
  const snapshot = buildPlannerGuidanceSnapshot([a, b], {});
  assert.equal(snapshot.digest, buildPlannerGuidanceSnapshot([b, a], {}).digest);
  (a.activities as string[]).push("changed");
  assert.ok(!snapshot.entries[0]!.activities.includes("changed"));
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.entries), true);
  assert.equal(Object.isFrozen(snapshot.entries[0]), true);
  assert.equal(Object.isFrozen(snapshot.entries[0]!.activities), true);
  assert.throws(() => ((snapshot.entries[0] as any).title = "mutated"), TypeError);
  assert.throws(() => buildPlannerGuidanceSnapshot([b, b], {}), /GUIDANCE/);
});
test("selection validates exact version and kind without requiring any role", () => {
  const snapshot = buildPlannerGuidanceSnapshot(BUILTIN_GUIDANCE, {});
  const ref = base.ref;
  assert.doesNotThrow(() => validatePlannerGuidanceSelection(snapshot, { playbooks: [], sops: [] }));
  assert.doesNotThrow(() => validatePlannerGuidanceSelection(snapshot, { playbooks: [ref], sops: [] }));
  for (const selection of [
    { playbooks: [ref, ref], sops: [] },
    { playbooks: [{ ...ref, version: 999 }], sops: [] },
    { playbooks: [], sops: [ref] },
    { playbooks: [{ id: "unknown", version: 1 }], sops: [] },
  ])
    assert.throws(() => validatePlannerGuidanceSelection(snapshot, selection), /GUIDANCE/);
});

test("deterministic feature-change SOP fallback validates the actual DAG phase order", () => {
  const graph = {
    nodes: [
      {
        id: "agent",
        kind: "agent" as const,
        capability: "code_change",
        subject: null,
        resource: "workspace",
        mutates: true,
        requirements: [],
      },
      {
        id: "build",
        kind: "verification" as const,
        capability: "build",
        subject: "s1",
        resource: "workspace",
        mutates: false,
        requirements: [],
      },
      {
        id: "review",
        kind: "review" as const,
        capability: "review",
        subject: "s1",
        resource: "workspace",
        mutates: false,
        requirements: [],
      },
      {
        id: "prepare",
        kind: "publication" as const,
        capability: "prepare",
        subject: "s1",
        resource: "workspace",
        mutates: true,
        requirements: [],
      },
      {
        id: "publish-approval",
        kind: "approval" as const,
        capability: "publish_work_branch",
        subject: "s1",
        resource: null,
        mutates: false,
        requirements: [],
      },
      {
        id: "push",
        kind: "publication" as const,
        capability: "push",
        subject: "s1",
        resource: "workspace",
        mutates: true,
        requirements: [],
      },
      {
        id: "mr",
        kind: "change_request" as const,
        capability: "create",
        subject: "s1",
        resource: "workspace",
        mutates: true,
        requirements: [],
      },
    ],
    edges: [
      { from: "agent", to: "build" },
      { from: "build", to: "review" },
      { from: "review", to: "prepare" },
      { from: "prepare", to: "publish-approval" },
      { from: "publish-approval", to: "push" },
      { from: "push", to: "mr" },
    ],
  };
  assert.ok(DETERMINISTIC_SOP_FALLBACKS.some((sop) => sop.id === "feature-change"));
  assert.doesNotThrow(() => validateDeterministicSopFallbackGraph(graph, "feature-change"));
  assert.throws(
    () =>
      validateDeterministicSopFallbackGraph({ nodes: [graph.nodes[1]!, graph.nodes[0]!], edges: [] }, "feature-change"),
    /SOP_FALLBACK_ORDER_INVALID/,
  );
  assert.throws(
    () =>
      validateDeterministicSopFallbackGraph(
        { nodes: [{ ...graph.nodes[0]!, kind: "external_action" }], edges: [] } as any,
        "feature-change",
      ),
    /SOP_FALLBACK_PHASE_UNSUPPORTED/,
  );
});
