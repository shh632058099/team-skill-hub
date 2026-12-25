import type { DagGraph, DagNode } from "./work-dag.js";
import type {
  DagNodeResult,
  WorkDagArtifactRecord,
  WorkDagEvidenceRecord,
  WorkDagNodeExecutionRecord,
  WorkDagWaitRecord,
} from "./work-dag-runtime.js";
import type {
  WorkDagCardLineageRecord,
  WorkDagCardMessageRecord,
  WorkEventRecord,
} from "./work-orchestration-store.js";

const MAX_CARD_NODES = 200;
const MAX_CARD_SUMMARY_CHARS = 2_000;
const MAX_CARD_HANDOFF_CHARS = 4_096;

export interface WorkDagCardProjectionOptions {
  summaryChars?: number;
  handoffChars?: number;
  workItemId?: string;
  acceptedRevisions?: readonly { revision: number; graph: DagGraph }[];
  lineage?: readonly WorkDagCardLineageRecord[];
  artifacts?: readonly WorkDagArtifactRecord[];
  evidence?: readonly (WorkDagEvidenceRecord & { stale?: boolean })[];
  messages?: readonly WorkDagCardMessageRecord[];
}

export interface WorkDagCardExecutionHistoryEntry {
  nodeExecutionId: string;
  generation: number;
  state: WorkDagNodeExecutionRecord["state"];
  dagRevision: number;
  startedAt: number | null;
  finishedAt: number | null;
  summary: string | null;
  outcomeCategory: "permission_denied" | null;
  outcomeCode: string | null;
  externalRef: string | null;
}

export interface WorkDagCardGateStatus {
  state: "not_started" | "running" | "passed" | "failed" | "not_applicable" | "blocked_missing_evidence";
  reason: string | null;
  subjectRevision: string | null;
}

export interface WorkDagCard {
  cardId: string;
  workItemId: string | null;
  plannedDagRevision: number;
  lineageState: "active" | "retained" | "superseded";
  supersededAtRevision: number | null;
  reworkFromCardId: string | null;
  causeFindingRef: string | null;
  nodeId: string;
  lane: number;
  kind: DagNode["kind"];
  capability: string;
  resource: string | null;
  subject: string | null;
  mutates: boolean;
  dependencies: string[];
  status: WorkDagNodeExecutionRecord["state"] | "pending" | "waiting";
  nodeExecutionId: string | null;
  executionGeneration: number | null;
  executionDagRevision: number | null;
  executionHistory: WorkDagCardExecutionHistoryEntry[];
  outcomeCategory: "permission_denied" | null;
  outcomeCode: string | null;
  waitState: WorkDagWaitRecord["state"] | null;
  waitCapability: string | null;
  waitExpiresAt: number | null;
  summary: string | null;
  handoff: DagNodeResult["handoff"] | null;
  artifacts: WorkDagArtifactRecord[];
  evidence: Array<WorkDagEvidenceRecord & { stale?: boolean }>;
  gateStatus: WorkDagCardGateStatus;
  boardStatus: "pending" | "running" | "waiting" | "blocked" | "completed";
  comments?: WorkEventRecord[];
  linkedMessages?: WorkDagCardMessageRecord[];
}

export interface WorkDagCardLane {
  index: number;
  nodes: WorkDagCard[];
}

export interface WorkDagCardFlow {
  dagRevision: number;
  lanes: WorkDagCardLane[];
  columns: Array<{ status: WorkDagCard["boardStatus"]; cards: WorkDagCard[] }>;
  supersededCards: WorkDagCard[];
}

function boundedText(value: unknown, maximum: number): string {
  if (maximum <= 0 || typeof value !== "string") return "";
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

function boundedList(values: unknown, maximum: number): string[] | undefined {
  if (!Array.isArray(values) || values.length === 0) return undefined;
  const perItem = Math.max(60, Math.floor(maximum / Math.min(values.length, 6)));
  const items = values
    .slice(0, 12)
    .map((item) => boundedText(item, perItem))
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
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
  const decision = handoff.decision ? boundedText(handoff.decision, maximum) : undefined;
  const impact = handoff.impact ? boundedText(handoff.impact, maximum) : undefined;
  const suggestedNextAction = handoff.suggestedNextAction
    ? boundedText(handoff.suggestedNextAction, maximum)
    : undefined;
  const assumptions = boundedList(handoff.assumptions, maximum);
  const unresolved = boundedList(handoff.unresolved, maximum);
  const risks = boundedList(handoff.risks, maximum);
  if (!decision && !impact && !suggestedNextAction && !assumptions && !unresolved && !risks) return null;
  return {
    ...(handoff.source ? { source: handoff.source } : {}),
    ...(decision ? { decision } : {}),
    ...(impact ? { impact } : {}),
    ...(assumptions ? { assumptions } : {}),
    ...(unresolved ? { unresolved } : {}),
    ...(risks ? { risks } : {}),
    ...(suggestedNextAction ? { suggestedNextAction } : {}),
  };
}

function computeGateStatus(
  node: DagNode,
  execution: WorkDagNodeExecutionRecord | undefined,
  wait: WorkDagWaitRecord | undefined,
  evidence: readonly (WorkDagEvidenceRecord & { stale?: boolean })[],
): WorkDagCardGateStatus {
  const subjectRevision = execution?.subjectRevision ?? node.subject ?? evidence.at(-1)?.subjectRevision ?? null;
  if (!execution) {
    return { state: "not_started", reason: null, subjectRevision };
  }
  if (wait?.state === "waiting") {
    return { state: "running", reason: `waiting:${wait.capability}`, subjectRevision };
  }
  if (execution.state === "running" || execution.state === "claimed") {
    return { state: "running", reason: null, subjectRevision };
  }
  if (
    execution.state === "failed" ||
    execution.state === "cancelled" ||
    execution.state === "external_outcome_unknown"
  ) {
    return {
      state: "failed",
      reason: execution.result?.outcomeCode ?? execution.result?.summary ?? execution.state,
      subjectRevision,
    };
  }
  if (execution.state === "succeeded") {
    const failedEvidence = evidence.find((item) => !item.passed);
    if (failedEvidence) {
      return {
        state: "failed",
        reason: `evidence_failed:${failedEvidence.type}`,
        subjectRevision: failedEvidence.subjectRevision ?? subjectRevision,
      };
    }
    const gateKinds = new Set<DagNode["kind"]>(["verification", "review", "publication", "approval", "change_request"]);
    if (gateKinds.has(node.kind) && evidence.length === 0 && node.kind === "verification") {
      return { state: "blocked_missing_evidence", reason: `missing_evidence:${node.capability}`, subjectRevision };
    }
    return { state: "passed", reason: null, subjectRevision };
  }
  return { state: "not_started", reason: null, subjectRevision };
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

  const executionsByNode = new Map<string, WorkDagNodeExecutionRecord[]>();
  for (const execution of executions) {
    const list = executionsByNode.get(execution.nodeId) ?? [];
    list.push(execution);
    executionsByNode.set(execution.nodeId, list);
  }
  for (const list of executionsByNode.values()) {
    list.sort((a, b) => a.generation - b.generation || a.updatedAt - b.updatedAt);
  }
  const waitByExecution = new Map(waits.map((wait) => [wait.nodeExecutionId, wait]));

  const sortedRevisions = [...(options.acceptedRevisions ?? []), { revision: dagRevision, graph }].sort(
    (left, right) => left.revision - right.revision,
  );
  const firstRevisionByNode = new Map<string, number>();
  const latestNodeDefByNode = new Map<string, { revision: number; node: DagNode; dependencies: string[] }>();
  for (const rev of sortedRevisions) {
    const revDeps = new Map<string, string[]>();
    for (const edge of rev.graph.edges) {
      const list = revDeps.get(edge.to) ?? [];
      if (!list.includes(edge.from)) list.push(edge.from);
      revDeps.set(edge.to, list);
    }
    for (const node of rev.graph.nodes) {
      if (!firstRevisionByNode.has(node.id)) firstRevisionByNode.set(node.id, rev.revision);
      latestNodeDefByNode.set(node.id, {
        revision: rev.revision,
        node,
        dependencies: [...(revDeps.get(node.id) ?? [])].sort(),
      });
    }
  }

  const lineageByNode = new Map<string, WorkDagCardLineageRecord>();
  for (const entry of options.lineage ?? []) {
    const previous = lineageByNode.get(entry.nodeId);
    if (!previous || entry.latestDagRevision >= previous.latestDagRevision) {
      lineageByNode.set(entry.nodeId, entry);
    }
  }

  const artifactsByExecution = new Map<string, WorkDagArtifactRecord[]>();
  for (const artifact of options.artifacts ?? []) {
    const list = artifactsByExecution.get(artifact.sourceExecutionId) ?? [];
    list.push(artifact);
    artifactsByExecution.set(artifact.sourceExecutionId, list);
  }
  const evidenceByExecution = new Map<string, Array<WorkDagEvidenceRecord & { stale?: boolean }>>();
  for (const item of options.evidence ?? []) {
    const list = evidenceByExecution.get(item.sourceExecutionId) ?? [];
    list.push(item);
    evidenceByExecution.set(item.sourceExecutionId, list);
  }

  const summaryChars = Math.max(0, Math.min(MAX_CARD_SUMMARY_CHARS, options.summaryChars ?? MAX_CARD_SUMMARY_CHARS));
  const handoffChars = Math.max(0, Math.min(MAX_CARD_HANDOFF_CHARS, options.handoffChars ?? MAX_CARD_HANDOFF_CHARS));
  const workItemId = options.workItemId ?? null;

  const buildCard = (
    node: DagNode,
    lane: number,
    deps: string[],
    lineageState: "active" | "retained" | "superseded",
    supersededAtRevision: number | null,
  ): WorkDagCard => {
    const nodeExecutions = executionsByNode.get(node.id) ?? [];
    const execution = nodeExecutions.at(-1);
    const wait = execution ? waitByExecution.get(execution.nodeExecutionId) : undefined;
    const lineage = lineageByNode.get(node.id);
    const plannedDagRevision = lineage?.originDagRevision ?? firstRevisionByNode.get(node.id) ?? dagRevision;
    const cardId = lineage?.cardId ?? `${workItemId ?? "work"}/${plannedDagRevision}/${node.id}`;
    const nodeExecIds = new Set(nodeExecutions.map((item) => item.nodeExecutionId));
    const cardArtifacts = [...nodeExecIds].flatMap((execId) => artifactsByExecution.get(execId) ?? []);
    const cardEvidence = [...nodeExecIds].flatMap((execId) => evidenceByExecution.get(execId) ?? []);
    const linkedMessages = options.messages
      ? options.messages.filter((msg) => msg.sourceNodeId === node.id || msg.targetNodeId === node.id)
      : undefined;

    return {
      cardId,
      workItemId,
      plannedDagRevision,
      lineageState,
      supersededAtRevision,
      reworkFromCardId: lineage?.reworkFromCardId ?? null,
      causeFindingRef: lineage?.causeFindingRef ?? null,
      nodeId: node.id,
      lane,
      kind: node.kind,
      capability: node.capability,
      resource: node.resource ?? null,
      subject: node.subject ?? null,
      mutates: node.mutates,
      dependencies: deps,
      status: wait?.state === "waiting" ? "waiting" : (execution?.state ?? "pending"),
      nodeExecutionId: execution?.nodeExecutionId ?? null,
      executionGeneration: execution?.generation ?? null,
      executionDagRevision: execution?.createdDagRevision ?? null,
      executionHistory: nodeExecutions.map((item) => ({
        nodeExecutionId: item.nodeExecutionId,
        generation: item.generation,
        state: item.state,
        dagRevision: item.createdDagRevision,
        startedAt: item.startedAt,
        finishedAt: item.finishedAt,
        summary: boundedSummary(item.result, summaryChars),
        outcomeCategory: item.result?.outcomeCategory ?? null,
        outcomeCode: item.result?.outcomeCode ?? null,
        externalRef: item.externalRef,
      })),
      outcomeCategory: execution?.result?.outcomeCategory ?? null,
      outcomeCode: execution?.result?.outcomeCode ?? null,
      waitState: wait?.state ?? null,
      waitCapability: wait?.capability ?? null,
      waitExpiresAt: wait?.expiresAt ?? null,
      summary: boundedSummary(execution?.result ?? null, summaryChars),
      handoff: boundedHandoff(execution?.result?.handoff, handoffChars),
      artifacts: cardArtifacts,
      evidence: cardEvidence,
      gateStatus: computeGateStatus(node, execution, wait, cardEvidence),
      boardStatus:
        wait?.state === "waiting"
          ? "waiting"
          : execution?.state === "succeeded"
            ? "completed"
            : execution?.state === "running" || execution?.state === "claimed"
              ? "running"
              : execution?.state === undefined
                ? "pending"
                : "blocked",
      ...(linkedMessages ? { linkedMessages } : {}),
    };
  };

  const cards = graph.nodes.map((node): WorkDagCard => {
    const lineage = lineageByNode.get(node.id);
    const plannedRev = lineage?.originDagRevision ?? firstRevisionByNode.get(node.id) ?? dagRevision;
    const lineageState: "active" | "retained" =
      lineage?.status === "retained" || plannedRev < dagRevision ? "retained" : "active";
    return buildCard(
      node,
      levelByNode.get(node.id) ?? 0,
      [...(dependencies.get(node.id) ?? [])].sort(),
      lineageState,
      null,
    );
  });

  const supersededCards: WorkDagCard[] = [];
  for (const [nodeId, historical] of latestNodeDefByNode) {
    if (nodeById.has(nodeId)) continue;
    const lineage = lineageByNode.get(nodeId);
    const supersededAt = lineage?.supersededAtRevision ?? dagRevision;
    supersededCards.push(buildCard(historical.node, 0, historical.dependencies, "superseded", supersededAt));
  }
  supersededCards.sort((a, b) => a.plannedDagRevision - b.plannedDagRevision || a.nodeId.localeCompare(b.nodeId));

  const maxLane = cards.reduce((max, card) => Math.max(max, card.lane), 0);
  const lanes = Array.from({ length: maxLane + 1 }, (_, index) => ({
    index,
    nodes: cards.filter((card) => card.lane === index).sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
  }));
  const boardStatuses: WorkDagCard["boardStatus"][] = ["pending", "running", "waiting", "blocked", "completed"];
  const columns = boardStatuses.map((status) => ({
    status,
    cards: cards.filter((card) => card.boardStatus === status).sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
  }));
  return { dagRevision, lanes, columns, supersededCards };
}
