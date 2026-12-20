export const DEFAULT_WORK_PROGRESS_WINDOW_MS = 10 * 60_000;

export type ProgressOperation = "none" | "in_flight" | "unknown";
export type ProgressClassification =
  | "active"
  | "stalled"
  | "waiting"
  | "queued"
  | "operation_in_flight"
  | "unknown"
  | "lease_expired"
  | "terminal"
  | "unknown_outcome";

export interface WorkProgressPolicy {
  progressWindowMs: number;
}

export interface ProgressActivityEvent {
  type: string;
  timestampMs: number;
}

export interface ProgressTaskObservation {
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  runId: string | null;
  leaseUntil: number | null;
  cancellationRequested: boolean;
  lastProgressAt?: number | null;
  operation?: ProgressOperation;
}

export interface WorkNodeProgressInput {
  taskId?: string;
  nodeId: string;
  nodeExecutionId: string;
  kind: string;
  state: string;
  workStatus: string;
  createdAt: number;
  startedAt: number | null;
  claimLeaseUntil: number | null;
  deferred: boolean;
  waitState: "waiting" | "signaled" | "expired" | "cancelled" | null;
  durableProgressAt: number | null;
  task: ProgressTaskObservation | null;
}

export interface WorkNodeProgressResult {
  nodeId: string;
  nodeExecutionId: string;
  classification: ProgressClassification;
  lastProgressAt: number | null;
  quietDurationMs: number | null;
  recommendedAction: "observe" | "wait" | "reconcile" | "escalate";
}

function validTimestamp(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

function latestTimestamp(...values: Array<number | null | undefined>): number | null {
  const valid = values.filter(validTimestamp);
  return valid.length ? Math.max(...valid) : null;
}

/**
 * Project only the current run's sanitized lifecycle events. Heartbeats are
 * deliberately excluded: lease renewal proves liveness, not useful progress.
 */
export function projectTaskProgress<T extends Omit<ProgressTaskObservation, "lastProgressAt" | "operation">>(
  task: T,
  events: readonly ProgressActivityEvent[],
): T & Pick<ProgressTaskObservation, "lastProgressAt" | "operation"> {
  const ordered = [...events]
    .filter((event) => validTimestamp(event.timestampMs) && typeof event.type === "string")
    .sort((a, b) => a.timestampMs - b.timestampMs);
  let lastProgressAt: number | null = null;
  let operation: ProgressOperation = "none";
  let unknownOperationAt: number | null = null;
  for (const event of ordered) {
    const type = event.type;
    if (type === "heartbeat" || type === "lease.renewed") continue;
    if (type === "tool.activity") {
      operation = "unknown";
      unknownOperationAt = event.timestampMs;
      lastProgressAt = latestTimestamp(lastProgressAt, event.timestampMs);
      continue;
    }
    if (/^(repository|container)\.started$/.test(type)) {
      operation = "in_flight";
      unknownOperationAt = null;
      lastProgressAt = latestTimestamp(lastProgressAt, event.timestampMs);
      continue;
    }
    if (/^(repository|container)\.(completed|failed)$/.test(type)) {
      operation = "none";
      unknownOperationAt = null;
      lastProgressAt = latestTimestamp(lastProgressAt, event.timestampMs);
      continue;
    }
    if (/^(model|execution|codex|claude)\.(started|active|output|completed|failed)$/.test(type)) {
      lastProgressAt = latestTimestamp(lastProgressAt, event.timestampMs);
      if (operation === "unknown" && unknownOperationAt !== null && event.timestampMs > unknownOperationAt) {
        operation = "none";
        unknownOperationAt = null;
      }
    }
  }
  return { ...task, lastProgressAt, operation };
}

export function classifyWorkNodeProgress(
  input: WorkNodeProgressInput,
  policy: WorkProgressPolicy,
  now = Date.now(),
): WorkNodeProgressResult {
  if (
    !Number.isSafeInteger(policy.progressWindowMs) ||
    policy.progressWindowMs < 1 ||
    !Number.isSafeInteger(now) ||
    now < 0
  ) {
    throw new Error("INVALID_WORK_PROGRESS_POLICY");
  }
  const lastProgressAt = latestTimestamp(input.durableProgressAt, input.task?.lastProgressAt);
  const result = (
    classification: ProgressClassification,
    recommendedAction: WorkNodeProgressResult["recommendedAction"],
    quietDurationMs: number | null = null,
  ): WorkNodeProgressResult => ({
    nodeId: input.nodeId,
    nodeExecutionId: input.nodeExecutionId,
    classification,
    lastProgressAt,
    quietDurationMs,
    recommendedAction,
  });

  if (input.state === "external_outcome_unknown") return result("unknown_outcome", "reconcile");
  if (
    ["succeeded", "failed", "cancelled"].includes(input.state) ||
    ["completed", "failed", "cancelled"].includes(input.workStatus) ||
    input.waitState === "expired" ||
    input.waitState === "cancelled" ||
    input.task?.status === "succeeded" ||
    input.task?.status === "failed" ||
    input.task?.status === "cancelled"
  ) {
    return result("terminal", "reconcile");
  }
  if (input.workStatus === "blocked" || input.workStatus === "waiting_review") {
    return result("waiting", "wait");
  }
  if (input.waitState === "signaled") return result("active", "reconcile");
  if (input.kind === "wait" || input.waitState === "waiting") return result("waiting", "wait");
  if (input.state === "pending" || input.task?.status === "queued") return result("queued", "wait");
  if (!input.task) return result("unknown", "observe");
  if (input.task.cancellationRequested) return result("unknown", "reconcile");
  if (input.task.operation === "in_flight") return result("operation_in_flight", "observe");
  if (input.task.operation === "unknown") return result("unknown", "observe");
  if (!validTimestamp(input.task.leaseUntil)) return result("unknown", "observe");
  if (input.task.leaseUntil < now || (validTimestamp(input.claimLeaseUntil) && input.claimLeaseUntil < now)) {
    return result("lease_expired", "reconcile");
  }
  if (lastProgressAt === null) return result("unknown", "observe");
  const quietDurationMs = Math.max(0, now - lastProgressAt);
  if (quietDurationMs < policy.progressWindowMs) return result("active", "observe", quietDurationMs);
  return result("stalled", "escalate", quietDurationMs);
}
