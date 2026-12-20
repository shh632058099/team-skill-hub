import type { DagGraph, DagNode } from "./work-dag.js";
import type { DagNodeResult, WorkDagNodeExecutionRecord, WorkDagWaitRecord } from "./work-dag-runtime.js";

const MAX_CARD_NODES = 200;
const MAX_CARD_SUMMARY_CHARS = 2_000;
const MAX_CARD_HANDOFF_CHARS = 4_096;

export interface WorkDagCardProjectionOptions {
  summaryChars?: number;
  handoffChars?: number;
}

export interface WorkDagCard {
  nodeId: string;
  lane: number;
  kind: DagNode["kind"];
  capability: string;
  resource: string | null;
  subject: string | null;
  mutates: boolean;
  dependencies: string[];
  status: WorkDagNodeExecutionRecord["state"] | "pending" | "waiting";
  executionGeneration: number | null;
  executionDagRevision: number | null;
  waitState: WorkDagWaitRecord["state"] | null;
  waitCapability: string | null;
  waitExpiresAt: number | null;
  summary: string | null;
  handoff: DagNodeResult["handoff"] | null;
}

export interface WorkDagCardLane {
  index: number;
  nodes: WorkDagCard[];
}

export interface WorkDagCardFlow {
  dagRevision: number;
  lanes: WorkDagCardLane[];
}

function boundedText(value: string, maximum: number): string {
  if (maximum <= 0) return "";
  const text = value.trim();
  if (text.length <= maximum) return text;
  const suffix = "…[truncated]";
  if (maximum <= suffix.length) return suffix.slice(0, maximum);
  return text.slice(0, Math.max(0, maximum - suffix.length)) + suffix;
}

function boundedSummary(result: DagNodeResult | null, maximum: number): string | null {
  if (maximum <= 0 || typeof result?.summary !== "string" || !result.summary.trim()) return null;
  return boundedText(result.summary, maximum);
}

function boundedHandoff(
  handoff: DagNodeResult["handoff"] | undefined,
  maximum: number,
): DagNodeResult["handoff"] | null {
  if (!handoff || maximum <= 0) return null;
  if (handoff.source === "natural_language_fallback") {
    return handoff.fallbackText
      ? { source: handoff.source, fallbackText: boundedText(handoff.fallbackText, maximum) }
      : null;
  }
  const excerpt =
    handoff.decision ??
    handoff.impact ??
    handoff.suggestedNextAction ??
    handoff.assumptions?.[0] ??
    handoff.unresolved?.[0] ??
    handoff.risks?.[0];
  return excerpt ? { decision: boundedText(excerpt, maximum) } : null;
}

export function projectWorkDagCards(
  dagRevision: number,
  graph: DagGraph | null,
  executions: readonly WorkDagNodeExecutionRecord[],
  waits: readonly WorkDagWaitRecord[] = [],
  options: WorkDagCardProjectionOptions = {},
): WorkDagCardFlow | null {
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || graph.nodes.length > MAX_CARD_NODES) {
    return null;
  }
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  if (nodeById.size !== graph.nodes.length) return null;
  const dependencies = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();
  const inDegree = new Map<string, number>(graph.nodes.map((node) => [node.id, 0]));
  for (const edge of graph.edges) {
    if (!nodeById.has(edge.from) || !nodeById.has(edge.to) || edge.from === edge.to) return null;
    const deps = dependencies.get(edge.to) ?? [];
    if (!deps.includes(edge.from)) deps.push(edge.from);
    dependencies.set(edge.to, deps);
    const next = outgoing.get(edge.from) ?? [];
    if (!next.includes(edge.to)) {
      next.push(edge.to);
      outgoing.set(edge.from, next);
      inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
    }
  }

  const levelByNode = new Map<string, number>();
  const ready = graph.nodes
    .filter((node) => inDegree.get(node.id) === 0)
    .map((node) => node.id)
    .sort();
  let visited = 0;
  while (ready.length) {
    const nodeId = ready.shift()!;
    visited += 1;
    const currentLevel = levelByNode.get(nodeId) ?? 0;
    for (const target of (outgoing.get(nodeId) ?? []).sort()) {
      levelByNode.set(target, Math.max(levelByNode.get(target) ?? 0, currentLevel + 1));
      const remaining = (inDegree.get(target) ?? 0) - 1;
      inDegree.set(target, remaining);
      if (remaining === 0) {
        ready.push(target);
        ready.sort();
      }
    }
  }
  if (visited !== graph.nodes.length) return null;

  const latestExecution = new Map<string, WorkDagNodeExecutionRecord>();
  for (const execution of executions) {
    if (!nodeById.has(execution.nodeId)) continue;
    const previous = latestExecution.get(execution.nodeId);
    if (
      !previous ||
      execution.generation > previous.generation ||
      (execution.generation === previous.generation && execution.updatedAt > previous.updatedAt)
    ) {
      latestExecution.set(execution.nodeId, execution);
    }
  }
  const waitByExecution = new Map(waits.map((wait) => [wait.nodeExecutionId, wait]));
  const summaryChars = Math.max(0, Math.min(MAX_CARD_SUMMARY_CHARS, options.summaryChars ?? MAX_CARD_SUMMARY_CHARS));
  const handoffChars = Math.max(0, Math.min(MAX_CARD_HANDOFF_CHARS, options.handoffChars ?? MAX_CARD_HANDOFF_CHARS));

  const cards = graph.nodes.map((node): WorkDagCard => {
    const execution = latestExecution.get(node.id);
    const wait = execution ? waitByExecution.get(execution.nodeExecutionId) : undefined;
    return {
      nodeId: node.id,
      lane: levelByNode.get(node.id) ?? 0,
      kind: node.kind,
      capability: node.capability,
      resource: node.resource ?? null,
      subject: node.subject ?? null,
      mutates: node.mutates,
      dependencies: [...(dependencies.get(node.id) ?? [])].sort(),
      status: wait?.state === "waiting" ? "waiting" : (execution?.state ?? "pending"),
      executionGeneration: execution?.generation ?? null,
      executionDagRevision: execution?.createdDagRevision ?? null,
      waitState: wait?.state ?? null,
      waitCapability: wait?.capability ?? null,
      waitExpiresAt: wait?.expiresAt ?? null,
      summary: boundedSummary(execution?.result ?? null, summaryChars),
      handoff: boundedHandoff(execution?.result?.handoff, handoffChars),
    };
  });
  const maxLane = cards.reduce((max, card) => Math.max(max, card.lane), 0);
  const lanes = Array.from({ length: maxLane + 1 }, (_, index) => ({
    index,
    nodes: cards.filter((card) => card.lane === index).sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
  }));
  return { dagRevision, lanes };
}
