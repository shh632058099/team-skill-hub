/**
 * Read-only timeline over two independently monotonic event sources.
 * Source IDs, not timestamps, fence pagination: backdated worker events are
 * delivered on the next page, never dropped. A page interleaves source heads
 * by timestamp but cannot promise global chronological order across arrivals.
 */
export interface WorkActivityCursor {
  workEventId: number;
  expertEventId: number;
}
export interface WorkActivityWorkSource {
  eventId: number;
  workItemId: string;
  workAttemptId: string | null;
  eventType: string;
  details: Record<string, unknown> | null;
  actorKind?: "human" | "agent" | "system" | "external" | "unknown";
  actorId?: string | null;
  actorSource?: string | null;
  interventionKind?: string | null;
  createdAt: number;
}
export interface WorkActivityExpertSource {
  eventId: number;
  taskId: string;
  runId: string | null;
  type: string;
  details: string;
  tool: string | null;
  count: number | null;
  timestampMs: number;
}
export interface WorkActivityTaskContext {
  taskId: string;
  workItemId: string | null;
  workAttemptId: string | null;
  executionRef: string | null;
  executionReservationRef: string | null;
  runId: string | null;
  runtimeSessionId: string | null;
}
export interface WorkActivityExecutionContext {
  nodeExecutionId: string;
  workItemId: string;
  idempotencyKey: string;
  createdDagRevision: number;
  startEnvironment: { workerId: string } | null;
}
export interface WorkActivityContext {
  tasks?: readonly WorkActivityTaskContext[];
  executions?: readonly WorkActivityExecutionContext[];
  reviewTaskIds?: ReadonlySet<string>;
  sessionForRun?: (taskId: string, runId: string) => { generation: number; sessionId: string | null } | undefined;
  workHasMore?: boolean;
  expertHasMore?: boolean;
}
export interface WorkActivityEvent {
  workItemId: string;
  workAttemptId: string | null;
  dagRevision: number | null;
  nodeExecutionId: string | null;
  expertTaskId: string | null;
  runId: string | null;
  runtimeSessionGeneration: number | null;
  runtimeSessionId: string | null;
  workerId: string | null;
  sourceKind: "work" | "expert";
  sourceEventId: number;
  timestampMs: number;
  actorKind: "human" | "agent" | "system" | "external" | "unknown";
  actorId: string | null;
  actorSource: string | null;
  interventionKind: string | null;
  role: "execution" | "review" | null;
  type: string;
  summary: string;
  tool: string | null;
  count: number | null;
}
const WORK_SUMMARIES: Record<string, string> = {
  "work.created": "Work created",
  "work.queued": "Work queued",
  "work.running": "Work running",
  "work.rework": "Work rework",
  "work.waiting_review": "Work waiting for review",
  "work.blocked": "Work blocked",
  "work.resumed": "Work resumed",
  "work.completed": "Work completed",
  "work.failed": "Work failed",
  "work.cancelled": "Work cancelled",
  "work_attempt.created": "Work attempt created",
  "work_attempt.succeeded": "Work attempt succeeded",
  "work_attempt.failed": "Work attempt failed",
  "review.requested": "Review requested",
  "review.decided": "Review decision recorded",
  "approval.decided": "Approval decision recorded",
  "rework.started": "Rework started",
  "run.retry_scheduled": "Run retry scheduled",
  "run.continued": "Run continued",
  "source.observed": "External source observed",
  "source.reconciled": "External source reconciled",
  "work.subject_changed": "Subject revision changed",
  "approval.invalidated": "Approval invalidated",
  "evidence.staled": "Evidence invalidated",
  "evidence.recorded": "Evidence recorded",
  "dag.replan_requested": "DAG replan requested",
  "dag.revision_accepted": "DAG revision accepted",
  "dag.node_outcome_unknown": "DAG node outcome unknown",
  "dag.node_result": "DAG node result recorded",
  "dag.planner_failed": "DAG planner failed",
  "dag.work_completed": "DAG work completed",
  "dag.node_retry_created": "DAG node retry created",
  "dag.executions_cancelled": "DAG executions cancelled",
  "wait.escalated": "Wait expired; review required",
  "wait.condition_satisfied": "Wait condition satisfied",
};
const EXPERT_SUMMARIES: Record<string, string> = {
  queued: "Expert task queued",
  running: "Expert task running",
  succeeded: "Expert task succeeded",
  failed: "Expert task failed",
  cancelled: "Expert task cancelled",
  "repository.started": "Repository preparation started",
  "repository.completed": "Repository prepared",
  "repository.failed": "Repository preparation failed",
  "container.started": "Container started",
  "container.completed": "Container exited",
  "model.started": "Model started",
  "model.active": "Model active",
  "model.output": "Model output recorded",
  "model.completed": "Model completed",
  "model.failed": "Model failed",
  "model.retry": "Model retry",
  "tool.activity": "Tool activity",
  "execution.started": "Execution started",
  "execution.completed": "Execution completed",
  "execution.failed": "Execution failed",
  "agent.protocol_warning": "Agent protocol warning",
  "collaboration.requested": "Expert collaboration requested",
  "collaboration.completed": "Expert collaboration completed",
};
const SAFE_TOOLS = new Set(["Read", "Glob", "Grep", "other"]);
function safeId(value: unknown): string | null {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/.test(value) ? value : null;
}
function safeCounter(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function sourcePage<T extends { eventId: number }>(items: readonly T[], after: number): T[] {
  const seen = new Set<number>();
  return [...items]
    .sort((a, b) => a.eventId - b.eventId)
    .filter((item) => {
      if (item.eventId <= after || safeCounter(item.eventId) === null || seen.has(item.eventId)) return false;
      seen.add(item.eventId);
      return true;
    });
}

export function projectWorkActivityPage(
  workItemId: string,
  cursor: WorkActivityCursor,
  workEvents: readonly WorkActivityWorkSource[],
  expertEvents: readonly WorkActivityExpertSource[],
  limit: number,
  context: WorkActivityContext = {},
): { events: WorkActivityEvent[]; nextCursor: WorkActivityCursor; hasMore: boolean } {
  if (
    safeCounter(cursor.workEventId) === null ||
    safeCounter(cursor.expertEventId) === null ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new Error("INVALID_EVENT_CURSOR");
  const work = sourcePage(
    workEvents.filter((event) => event.workItemId === workItemId),
    cursor.workEventId,
  );
  const expert = sourcePage(expertEvents, cursor.expertEventId);
  const executions = (context.executions ?? []).filter((execution) => execution.workItemId === workItemId);
  const byNodeExecutionId = new Map(executions.map((execution) => [execution.nodeExecutionId, execution]));
  const byReference = new Map(executions.map((execution) => [execution.idempotencyKey, execution]));
  const byTask = new Map(
    (context.tasks ?? []).filter((task) => task.workItemId === workItemId).map((task) => [task.taskId, task]),
  );
  const nextCursor = { ...cursor };
  const events: WorkActivityEvent[] = [];
  let w = 0,
    e = 0;
  while (events.length < limit && (w < work.length || e < expert.length)) {
    const left = work[w],
      right = expert[e];
    if (left && (!right || left.createdAt <= right.timestampMs)) {
      w++;
      nextCursor.workEventId = left.eventId;
      const executionId = safeId(left.details?.nodeExecutionId);
      const execution = executionId ? byNodeExecutionId.get(executionId) : undefined;
      const type = Object.hasOwn(WORK_SUMMARIES, left.eventType) ? left.eventType : "work.updated";
      events.push({
        workItemId,
        workAttemptId: safeId(left.workAttemptId),
        dagRevision: execution?.createdDagRevision ?? safeCounter(left.details?.dagRevision ?? left.details?.revision),
        nodeExecutionId: execution?.nodeExecutionId ?? null,
        expertTaskId: null,
        runId: null,
        runtimeSessionGeneration: null,
        runtimeSessionId: null,
        workerId: null,
        sourceKind: "work",
        sourceEventId: left.eventId,
        timestampMs: left.createdAt,
        actorKind:
          left.actorKind === "human" ||
          left.actorKind === "agent" ||
          left.actorKind === "system" ||
          left.actorKind === "external" ||
          left.actorKind === "unknown"
            ? left.actorKind
            : left.details?.actorKind === "human" ||
                left.details?.actorKind === "agent" ||
                left.details?.actorKind === "system" ||
                left.details?.actorKind === "external"
              ? left.details.actorKind
              : type.startsWith("source.")
                ? "external"
                : "unknown",
        actorId: safeId(left.actorId),
        actorSource: safeId(left.actorSource),
        interventionKind: safeId(left.interventionKind),
        role: null,
        type,
        summary: WORK_SUMMARIES[type] ?? "Work event recorded",
        tool: null,
        count: null,
      });
    } else if (right) {
      e++;
      nextCursor.expertEventId = right.eventId;
      const task = byTask.get(right.taskId);
      const ref = task?.executionRef ?? task?.executionReservationRef;
      const execution = ref ? byReference.get(ref) : undefined;
      const type = Object.hasOwn(EXPERT_SUMMARIES, right.type) ? right.type : "expert.updated";
      const session = right.runId ? context.sessionForRun?.(right.taskId, right.runId) : undefined;
      events.push({
        workItemId,
        workAttemptId: safeId(task?.workAttemptId),
        dagRevision: execution?.createdDagRevision ?? null,
        nodeExecutionId: execution?.nodeExecutionId ?? null,
        expertTaskId: safeId(right.taskId),
        runId: safeId(right.runId),
        runtimeSessionGeneration: safeCounter(session?.generation),
        runtimeSessionId: safeId(
          session ? session.sessionId : right.runId && task?.runId === right.runId ? task.runtimeSessionId : null,
        ),
        workerId: safeId(execution?.startEnvironment?.workerId),
        sourceKind: "expert",
        sourceEventId: right.eventId,
        timestampMs: right.timestampMs,
        actorKind:
          type.startsWith("model.") ||
          type.startsWith("tool.") ||
          type.startsWith("agent.") ||
          type.startsWith("collaboration.")
            ? "agent"
            : "system",
        actorId: null,
        actorSource: null,
        interventionKind: null,
        role: context.reviewTaskIds?.has(right.taskId) ? "review" : "execution",
        type,
        summary: EXPERT_SUMMARIES[type] ?? "Expert event recorded",
        tool: type === "tool.activity" ? (right.tool && SAFE_TOOLS.has(right.tool) ? right.tool : "other") : null,
        count: type === "tool.activity" ? safeCounter(right.count) : null,
      });
    }
  }
  return {
    events,
    nextCursor,
    hasMore: w < work.length || e < expert.length || Boolean(context.workHasMore) || Boolean(context.expertHasMore),
  };
}
