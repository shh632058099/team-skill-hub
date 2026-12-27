import type { FrozenDeliveryBatch } from "./workspace-delivery-batch-store.js";

export type PreviousAttemptRestoreState = "pending" | "restored" | "verified_absent" | "external_drift" | "recovery_missing";

export interface RedeliveryCheckInput {
  previousBatch: FrozenDeliveryBatch;
  deliveredRepositoryIds: readonly string[];
  previousAttemptRestoreState: PreviousAttemptRestoreState;
  newAttemptDeltaRepositoryIds: readonly string[];
  resolvedUndeliveredReasons?: Readonly<Record<string, string>>;
}

export interface RedeliveryPlan {
  preservedDeliveredRepositoryIds: string[];
  previouslyUndeliveredRepositoryIds: string[];
  unaccountedRepositoryIds: string[];
  canStartNewBaseline: boolean;
}

/**
 * Enforce spec §4.2.4 & §7.4 P1-1 cross-attempt redelivery rules:
 * - Never freeze a new baseline on top of un-restored half-finished work.
 * - Retain already-pushed/delivered records and track previously undelivered repositories.
 * - Previously undelivered repositories must either appear in the new attempt's delta
 *   or carry an explicit verified disposition reason (never silently dropped as zero-delta).
 */
export function evaluateCrossAttemptRedelivery(input: RedeliveryCheckInput): RedeliveryPlan {
  if (input.previousAttemptRestoreState === "external_drift") {
    throw new Error("REDELIVERY_EXTERNAL_DRIFT_BLOCKED");
  }
  if (input.previousAttemptRestoreState === "recovery_missing") {
    throw new Error("REDELIVERY_RECOVERY_MISSING_BLOCKED");
  }
  const canStartNewBaseline =
    input.previousAttemptRestoreState === "restored" ||
    input.previousAttemptRestoreState === "verified_absent";
  if (!canStartNewBaseline) {
    throw new Error("REDELIVERY_RESTORE_CONFIRMATION_REQUIRED");
  }

  const deliveredSet = new Set(input.deliveredRepositoryIds);
  const newDeltaSet = new Set(input.newAttemptDeltaRepositoryIds);
  const reasons = input.resolvedUndeliveredReasons ?? {};

  const preservedDeliveredRepositoryIds: string[] = [];
  const previouslyUndeliveredRepositoryIds: string[] = [];
  const unaccountedRepositoryIds: string[] = [];

  for (const member of input.previousBatch.members) {
    if (deliveredSet.has(member.repositoryId)) {
      preservedDeliveredRepositoryIds.push(member.repositoryId);
      continue;
    }
    previouslyUndeliveredRepositoryIds.push(member.repositoryId);
    const reason = reasons[member.repositoryId]?.trim();
    if (!newDeltaSet.has(member.repositoryId) && !reason) {
      unaccountedRepositoryIds.push(member.repositoryId);
    }
  }

  if (unaccountedRepositoryIds.length > 0) {
    throw new Error(`REDELIVERY_UNDELIVERED_UNACCOUNTED:${unaccountedRepositoryIds.join(",")}`);
  }

  return {
    preservedDeliveredRepositoryIds,
    previouslyUndeliveredRepositoryIds,
    unaccountedRepositoryIds,
    canStartNewBaseline,
  };
}
