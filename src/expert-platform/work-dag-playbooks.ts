import { stableDigest, type DagGraph, type DagNode } from "./work-dag.js";

export interface GuidanceRef {
  readonly id: string;
  readonly version: number;
}
export type GuidanceScope =
  | { readonly kind: "global" }
  | { readonly kind: "organization" | "team" | "repository" | "expert"; readonly id: string };
export type GuidanceScopeContext = Partial<Record<Exclude<GuidanceScope["kind"], "global">, string>>;
export interface PlannerGuidanceEntry {
  readonly ref: GuidanceRef;
  readonly kind: "playbook" | "sop";
  readonly scope: GuidanceScope;
  readonly title: string;
  readonly responsibilities: readonly string[];
  readonly activities: readonly string[];
  readonly checks: readonly string[];
  readonly outputs: readonly string[];
  readonly risks: readonly string[];
  readonly handoff: readonly string[];
  readonly suggestedDependencies: readonly { readonly from: GuidanceRef; readonly to: GuidanceRef }[];
  readonly playbooks: readonly GuidanceRef[];
}
export interface PlannerGuidanceSnapshot {
  readonly entries: readonly PlannerGuidanceEntry[];
  readonly digest: string;
}
export interface PlannerGuidanceSelection {
  readonly playbooks: readonly GuidanceRef[];
  readonly sops: readonly GuidanceRef[];
}
export interface PlannerGuidanceMetadata {
  readonly snapshot: PlannerGuidanceSnapshot;
  readonly selection: PlannerGuidanceSelection;
}
export interface DeterministicSopFallback {
  readonly id: string;
  readonly version: number;
  readonly phases: readonly string[];
}

const FALLBACK_PHASE_ORDER = [
  "agent",
  "verification",
  "review",
  "publication.prepare",
  "approval.publish",
  "publication.push",
  "approval.complete",
  "change_request.create",
] as const;

export const DETERMINISTIC_SOP_FALLBACKS: readonly DeterministicSopFallback[] = Object.freeze([
  Object.freeze({ id: "feature-change", version: 1, phases: FALLBACK_PHASE_ORDER }),
  Object.freeze({ id: "bug-fix", version: 1, phases: FALLBACK_PHASE_ORDER }),
  Object.freeze({ id: "cross-repository", version: 1, phases: FALLBACK_PHASE_ORDER }),
]);

function fallbackPhase(node: DagNode): string | null {
  switch (node.kind) {
    case "agent":
      return "agent";
    case "verification":
      return "verification";
    case "review":
      return "review";
    case "approval":
      return node.capability === "publish_work_branch" ? "approval.publish" : "approval.complete";
    case "publication":
      return node.capability === "prepare"
        ? "publication.prepare"
        : node.capability === "push"
          ? "publication.push"
          : null;
    case "change_request":
      return node.capability === "create" ? "change_request.create" : null;
    default:
      return null;
  }
}

export function validateDeterministicSopFallbackGraph(graph: DagGraph, sopId: string): void {
  const fallback = DETERMINISTIC_SOP_FALLBACKS.find((candidate) => candidate.id === sopId);
  if (!fallback) throw new Error("SOP_FALLBACK_NOT_FOUND");
  const phaseIndex = new Map(fallback.phases.map((phase, index) => [phase, index]));
  const nodePhase = new Map<string, number>();
  for (const node of graph.nodes) {
    const phase = fallbackPhase(node);
    if (!phase || !phaseIndex.has(phase)) throw new Error("SOP_FALLBACK_PHASE_UNSUPPORTED");
    nodePhase.set(node.id, phaseIndex.get(phase)!);
  }
  for (const edge of graph.edges) {
    const from = nodePhase.get(edge.from);
    const to = nodePhase.get(edge.to);
    if (from === undefined || to === undefined || from > to) throw new Error("SOP_FALLBACK_ORDER_INVALID");
  }
  let previous = -1;
  for (const node of graph.nodes) {
    const phase = nodePhase.get(node.id)!;
    if (phase < previous) throw new Error("SOP_FALLBACK_ORDER_INVALID");
    previous = phase;
  }
}
export function emptyGuidanceSelection(): PlannerGuidanceSelection {
  return { playbooks: [], sops: [] };
}

function refKey(ref: GuidanceRef): string {
  if (
    !ref ||
    typeof ref.id !== "string" ||
    !/^[a-zA-Z0-9._-]{1,100}$/.test(ref.id) ||
    !Number.isSafeInteger(ref.version) ||
    ref.version < 1
  )
    throw new Error("INVALID_GUIDANCE_REF");
  return ref.id + "@" + ref.version;
}

export function buildPlannerGuidanceSnapshot(
  entries: readonly PlannerGuidanceEntry[],
  scope: GuidanceScopeContext,
): PlannerGuidanceSnapshot {
  if (entries.length > 64) throw new Error("GUIDANCE_CATALOG_LIMIT");
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = refKey(entry.ref);
    if (seen.has(key)) throw new Error("DUPLICATE_GUIDANCE_REF");
    seen.add(key);
    if (entry.kind !== "playbook" && entry.kind !== "sop") throw new Error("INVALID_GUIDANCE_KIND");
    if (!["global", "organization", "team", "repository", "expert"].includes(entry.scope.kind))
      throw new Error("INVALID_GUIDANCE_SCOPE");
    if (
      entry.scope.kind !== "global" &&
      (typeof entry.scope.id !== "string" ||
        !entry.scope.id.trim() ||
        entry.scope.id.length > 200 ||
        entry.scope.id.trim() !== entry.scope.id)
    )
      throw new Error("INVALID_GUIDANCE_SCOPE");
    if (typeof entry.title !== "string" || entry.title.length > 200 || !entry.title.trim())
      throw new Error("INVALID_GUIDANCE_TITLE");
    for (const list of [
      entry.responsibilities,
      entry.activities,
      entry.checks,
      entry.outputs,
      entry.risks,
      entry.handoff,
    ]) {
      if (
        !Array.isArray(list) ||
        list.length > 16 ||
        list.some((text) => typeof text !== "string" || text.length > 500)
      )
        throw new Error("GUIDANCE_TEXT_LIMIT");
    }
    if (
      !Array.isArray(entry.playbooks) ||
      entry.playbooks.length > 16 ||
      !Array.isArray(entry.suggestedDependencies) ||
      entry.suggestedDependencies.length > 32
    )
      throw new Error("GUIDANCE_REFERENCE_LIMIT");
    for (const ref of entry.playbooks) refKey(ref);
    for (const edge of entry.suggestedDependencies) {
      refKey(edge.from);
      refKey(edge.to);
    }
  }
  const eligible = entries.filter(
    (entry) => entry.scope.kind === "global" || scope[entry.scope.kind] === entry.scope.id,
  );
  const playbooks = new Set(eligible.filter((e) => e.kind === "playbook").map((e) => refKey(e.ref)));
  const filtered = eligible.filter(
    (e) =>
      e.kind === "playbook" ||
      (e.playbooks.every((ref) => playbooks.has(refKey(ref))) &&
        e.suggestedDependencies.every((edge) => playbooks.has(refKey(edge.from)) && playbooks.has(refKey(edge.to)))),
  );
  const sorted = structuredClone(filtered).sort((a, b) => refKey(a.ref).localeCompare(refKey(b.ref)));
  const immutableEntries = Object.freeze(
    sorted.map((entry) =>
      Object.freeze({
        ...entry,
        ref: Object.freeze({ ...entry.ref }),
        scope: Object.freeze({ ...entry.scope }),
        responsibilities: Object.freeze([...entry.responsibilities]),
        activities: Object.freeze([...entry.activities]),
        checks: Object.freeze([...entry.checks]),
        outputs: Object.freeze([...entry.outputs]),
        risks: Object.freeze([...entry.risks]),
        handoff: Object.freeze([...entry.handoff]),
        suggestedDependencies: Object.freeze(
          entry.suggestedDependencies.map((edge) =>
            Object.freeze({
              from: Object.freeze({ ...edge.from }),
              to: Object.freeze({ ...edge.to }),
            }),
          ),
        ),
        playbooks: Object.freeze(entry.playbooks.map((ref) => Object.freeze({ ...ref }))),
      }),
    ),
  );
  return Object.freeze({ entries: immutableEntries, digest: stableDigest(sorted) });
}

export function validatePlannerGuidanceSelection(
  snapshot: PlannerGuidanceSnapshot,
  selection: PlannerGuidanceSelection,
): void {
  if (snapshot.digest !== stableDigest(snapshot.entries)) throw new Error("INVALID_GUIDANCE_DIGEST");
  if (!selection || typeof selection !== "object" || Object.keys(selection).sort().join(",") !== "playbooks,sops")
    throw new Error("INVALID_GUIDANCE_SELECTION");
  const seen = new Set<string>();
  for (const [refs, kind] of [
    [selection.playbooks, "playbook"],
    [selection.sops, "sop"],
  ] as const) {
    if (!Array.isArray(refs) || refs.length > 64) throw new Error("INVALID_GUIDANCE_SELECTION");
    for (const ref of refs) {
      if (!ref || Object.keys(ref).sort().join(",") !== "id,version") throw new Error("INVALID_GUIDANCE_REF");
      const key = refKey(ref);
      if (seen.has(key) || !snapshot.entries.some((e) => e.kind === kind && refKey(e.ref) === key))
        throw new Error("INVALID_GUIDANCE_SELECTION");
      seen.add(key);
    }
  }
}

function playbook(
  id: string,
  title: string,
  activities: string[],
  checks: string[],
  outputs: string[],
): PlannerGuidanceEntry {
  return {
    ref: { id, version: 1 },
    kind: "playbook",
    scope: { kind: "global" },
    title,
    responsibilities: [title],
    activities,
    checks,
    outputs,
    risks: [],
    handoff: ["Summarize decisions, evidence and outstanding risks."],
    suggestedDependencies: [],
    playbooks: [],
  };
}
function sop(id: string, title: string, ids: string[], activities: string[]): PlannerGuidanceEntry {
  return { ...playbook(id, title, activities, [], []), kind: "sop", playbooks: ids.map((id) => ({ id, version: 1 })) };
}
export const BUILTIN_GUIDANCE: readonly PlannerGuidanceEntry[] = [
  playbook(
    "product",
    "Requirements",
    ["Clarify ambiguous intent and acceptance criteria when needed."],
    ["Do not invent requirements."],
    ["Acceptance criteria"],
  ),
  playbook(
    "architecture",
    "Architecture",
    ["Examine interfaces, dependencies and design alternatives when complexity warrants it."],
    ["Respect resource and capability constraints."],
    ["Design decisions"],
  ),
  playbook(
    "development",
    "Development",
    ["Inspect existing code, make minimal coherent changes; reproduce faults before repair."],
    ["Limit scope; preserve unrelated changes."],
    ["Code and change summary"],
  ),
  playbook(
    "verification",
    "Verification",
    ["Run required build and tests; repeat relevant verification after repair."],
    ["Use actual evidence bound to current subject."],
    ["Test and build evidence"],
  ),
  playbook(
    "review",
    "Review",
    ["Review correctness, security and regressions; narrow review may require no other role."],
    ["Escalate actionable findings for rework."],
    ["Review findings"],
  ),
  sop(
    "bug-fix",
    "Bug fix",
    ["development", "verification", "review"],
    ["Reproduce, repair, verify, review; revisit earlier work when evidence requires it."],
  ),
  sop(
    "feature-change",
    "Feature change",
    ["product", "architecture", "development", "verification", "review"],
    [
      "Clarify acceptance criteria when needed; inspect design when warranted; implement, verify and review before policy-required delivery.",
    ],
  ),
  sop(
    "cross-repository",
    "Cross-repository change",
    ["architecture", "development", "verification", "review"],
    ["Coordinate dependencies; parallelize independent resources; integrate and verify."],
  ),
];
