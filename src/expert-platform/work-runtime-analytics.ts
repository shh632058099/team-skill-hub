import type { DagContext } from "./work-dag.js";
import type { WorkDagNodeExecutionRecord, WorkDagProposalRecord } from "./work-dag-runtime.js";
import type { WorkEventRecord, WorkInterventionSummary, WorkItemRecord } from "./work-orchestration-store.js";

interface WorkRuntimeAnalyticsInput {
  work: Pick<WorkItemRecord, "createdAt" | "completedAt" | "status">;
  executions: readonly Pick<
    WorkDagNodeExecutionRecord,
    "nodeExecutionId" | "nodeId" | "generation" | "state" | "createdAt" | "startedAt" | "finishedAt"
  >[];
  proposals: readonly Pick<WorkDagProposalRecord, "status" | "parentRevision">[];
  context: DagContext;
  reviewDecisions: readonly { decision: string }[];
  approvalDecisions: readonly { decision: string }[];
  events?: readonly WorkEventRecord[];
  interventionSummary?: WorkInterventionSummary;
}
function duration(start: number | null, end: number | null): number | null {
  return start !== null && end !== null && Number.isFinite(start) && Number.isFinite(end) && end >= start
    ? end - start
    : null;
}
const IMPACT_DETAIL_LIMIT = 100;

type ImpactStatus = "current" | "stale" | "unknown";

function impactStatus(stale: boolean | undefined): ImpactStatus {
  return stale === false ? "current" : stale === true ? "stale" : "unknown";
}

function impactReason(status: ImpactStatus): string {
  return status === "current" ? "current_binding" : status === "stale" ? "stale_binding" : "freshness_unknown";
}

interface ImpactDetail {
  recordId: string | null;
  key: string;
  type: string;
  status: ImpactStatus;
  sourceExecutionId: string | null;
  sourceNodeId: string | null;
  reason: string;
  outcome?: "passed" | "failed";
}

function impact<T extends { stale?: boolean }>(records: readonly T[], toDetail: (record: T) => ImpactDetail) {
  const ordered = [...records].sort((a, b) => {
    const left = toDetail(a);
    const right = toDetail(b);
    return left.key.localeCompare(right.key) || (left.recordId ?? "").localeCompare(right.recordId ?? "");
  });
  return {
    current: records.filter((record) => record.stale === false).length,
    stale: records.filter((record) => record.stale === true).length,
    unknown: records.filter((record) => record.stale === undefined).length,
    total: records.length,
    truncated: Math.max(0, records.length - IMPACT_DETAIL_LIMIT),
    details: ordered.slice(0, IMPACT_DETAIL_LIMIT).map(toDetail),
  };
}

function summarizeInterventionEvents(events: readonly WorkEventRecord[]): WorkInterventionSummary {
  const byActorKind = { human: 0, agent: 0, system: 0, external: 0, unknown: 0 };
  const byKind = new Map<string, number>();
  const selected = events.filter((event) => event.interventionKind !== null);
  for (const event of selected) {
    byActorKind[event.actorKind] += 1;
    const kind = event.interventionKind!;
    byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
  }
  const ordered = [...selected].sort((a, b) => a.eventId - b.eventId);
  return {
    total: selected.length,
    byActorKind,
    byKind: Object.fromEntries([...byKind.entries()].sort(([left], [right]) => left.localeCompare(right))),
    truncated: Math.max(0, selected.length - 100),
    details: ordered.slice(0, 100).map((event) => ({
      eventId: event.eventId,
      kind: event.interventionKind!,
      eventType: event.eventType,
      actorKind: event.actorKind,
      actorId: event.actorId,
      actorSource: event.actorSource,
      reference: event.interventionRef,
      createdAt: event.createdAt,
    })),
  };
}

/** Read-only operational projection. No lifecycle decision may be derived from these summaries. */
export function projectWorkRuntimeAnalytics(input: WorkRuntimeAnalyticsInput, now = Date.now()) {
  const { work, executions, proposals, context, reviewDecisions, approvalDecisions } = input;
  const nodeByExecutionId = new Map(executions.map((execution) => [execution.nodeExecutionId, execution.nodeId]));
  const sourceNodeId = (sourceExecutionId: string | undefined) =>
    (sourceExecutionId ? nodeByExecutionId.get(sourceExecutionId) : undefined) ?? null;
  const starts = executions
    .filter((e) => duration(e.createdAt, e.startedAt) !== null && duration(work.createdAt, e.startedAt) !== null)
    .map((e) => e.startedAt!);
  const nodeStates: Record<string, number> = {};
  for (const item of executions) nodeStates[item.state] = (nodeStates[item.state] ?? 0) + 1;
  const replans = proposals.filter((p) => p.parentRevision > 0);
  const interventionSummary = input.interventionSummary ?? summarizeInterventionEvents(input.events ?? []);
  const humanInterventionCount = interventionSummary.byActorKind.human;
  const unknownInterventionCount = interventionSummary.byActorKind.unknown;
  const completionStatus =
    work.status !== "completed"
      ? "not_completed"
      : humanInterventionCount > 0
        ? "human_assisted"
        : unknownInterventionCount > 0
          ? "unknown"
          : "autonomous";
  return {
    semantics: "observed_only" as const,
    durationMs: duration(work.createdAt, work.completedAt ?? now),
    timeToFirstExecutionMs: starts.length ? Math.min(...starts) - work.createdAt : null,
    totalQueueMs: executions.reduce((total, e) => total + (duration(e.createdAt, e.startedAt) ?? 0), 0),
    totalExecutionMs: executions.reduce((total, e) => total + (duration(e.startedAt, e.finishedAt) ?? 0), 0),
    nodeStates,
    retries: executions.filter((e) => e.generation > 1).length,
    replans: {
      accepted: replans.filter((p) => p.status === "accepted").length,
      stale: replans.filter((p) => p.status === "stale").length,
      rejected: replans.filter((p) => p.status === "rejected").length,
      noop: replans.filter((p) => p.status === "noop").length,
    },
    autonomousCompletion: {
      status: completionStatus as "not_completed" | "autonomous" | "human_assisted" | "unknown",
      completed: work.status === "completed",
      eligible: work.status === "completed" && (humanInterventionCount > 0 || unknownInterventionCount === 0),
      humanInterventionCount,
      unknownInterventionCount,
    },
    interventions: interventionSummary,
    evidence: {
      currentPassed: context.evidence.filter((e) => e.stale === false && e.passed === true).length,
      currentFailed: context.evidence.filter((e) => e.stale === false && e.passed === false).length,
      stale: context.evidence.filter((e) => e.stale === true).length,
      unknown: context.evidence.filter((e) => e.stale === undefined).length,
    },
    impact: {
      facts: impact(context.factRecords ?? [], (record) => {
        const status = impactStatus(record.stale);
        return {
          recordId: record.factId ?? null,
          key: record.key,
          type: "fact",
          status,
          sourceExecutionId: record.sourceExecutionId ?? null,
          sourceNodeId: sourceNodeId(record.sourceExecutionId),
          reason: impactReason(status),
        };
      }),
      evidence: impact(context.evidence, (record) => {
        const status = impactStatus(record.stale);
        return {
          recordId: record.evidenceId ?? null,
          key: record.type,
          type: record.type,
          status,
          sourceExecutionId: record.sourceExecutionId ?? null,
          sourceNodeId: sourceNodeId(record.sourceExecutionId),
          reason: impactReason(status),
          outcome: record.passed ? ("passed" as const) : ("failed" as const),
        };
      }),
      artifacts: impact(context.artifacts, (record) => {
        const status = impactStatus(record.stale);
        return {
          recordId: record.artifactId ?? null,
          key: record.type,
          type: record.type,
          status,
          sourceExecutionId: record.sourceExecutionId ?? null,
          sourceNodeId: sourceNodeId(record.sourceExecutionId),
          reason: impactReason(status),
        };
      }),
    },
    reviewReworkCount: reviewDecisions.filter((r) => r.decision === "rework").length,
    explicitDecisionCount: reviewDecisions.length + approvalDecisions.length,
    // Cost/model tokens/context/stall duration cannot be reconstructed from DAG timestamps.
    tokens: null,
    cost: null,
    contextPeak: null,
    stallDurationMs: null,
    limitations: {
      tokens: "unavailable_from_durable_DAG_records",
      cost: "unavailable_from_durable_DAG_records",
      contextPeak: "unavailable_from_durable_DAG_records",
      stallDuration: "not_inferred_without_progress_diagnostics",
      actorAttribution: "explicit_at_write_paths; legacy_or_uninstrumented_interventions_remain_unknown",
    },
  };
}
