import { normalizeVerificationPolicy, type VerificationPolicyStep } from "./verification-policy.js";
import type { DagObligation, DagPredicate } from "./work-dag.js";
import { approvalRequirementFactKey } from "./work-dag-requirements.js";

export type WorkDagReplanPolicyEntry =
  | "always_after_agent_turn"
  | "on_new_information"
  | "on_failure"
  | "on_review_rework"
  | "on_blocker_resolution"
  | "on_user_update"
  | "manual";

export interface WorkDagRuntimePolicySnapshot {
  schemaVersion: 1;
  maxReplans: number;
  replanPolicy: WorkDagReplanPolicyEntry[];
}

export interface WorkLifecyclePolicySnapshot {
  schemaVersion: 1;
  attempt: { maxWorkAttempts: number; maxReworks: number };
  continuation: { maxTurnsPerRun: number };
  retry: {
    failure: {
      enabled: boolean;
      maxRunsPerWorkAttempt: number;
      initialBackoffMs: number;
      maxBackoffMs: number;
    };
  };
  workspace: { cleanup: "on_terminal" | "retain" };
  sourceTerminal: { active: "cancel"; waitingReview: "retain_review" };
}

export interface WorkPolicyInput {
  dagRuntimePolicy?: Partial<Pick<WorkDagRuntimePolicySnapshot, "maxReplans" | "replanPolicy">>;
  lifecyclePolicy?: {
    attempt?: Partial<WorkLifecyclePolicySnapshot["attempt"]>;
    continuation?: Partial<WorkLifecyclePolicySnapshot["continuation"]>;
    retry?: { failure?: Partial<WorkLifecyclePolicySnapshot["retry"]["failure"]> };
    workspace?: Partial<WorkLifecyclePolicySnapshot["workspace"]>;
    sourceTerminal?: Partial<WorkLifecyclePolicySnapshot["sourceTerminal"]>;
  };
  requiredEvidence?: string[];
  verificationSteps?: VerificationPolicyStep[];
  reviewRequired?: boolean;
  conditionalOnWorkspaceChange?: boolean;
  publication?: { required: boolean; approvalRequired?: boolean };
  changeRequestRequired?: boolean;
  requiredApprovals?: Array<
    | { scope: "work_completion"; subjectType: "workspace_revision" }
    | { scope: "publish_work_branch"; subjectType: "publication_artifact" }
  >;
}

export interface ResolvedWorkPolicySnapshot {
  dagRuntimePolicy: WorkDagRuntimePolicySnapshot;
  lifecyclePolicy: WorkLifecyclePolicySnapshot;
  verificationSteps: VerificationPolicyStep[];
  pinnedPolicyObligations: DagObligation[];
}

const REPLAN_POLICY_ORDER: readonly WorkDagReplanPolicyEntry[] = [
  "always_after_agent_turn",
  "on_new_information",
  "on_failure",
  "on_review_rework",
  "on_blocker_resolution",
  "on_user_update",
  "manual",
];

export const DEFAULT_WORK_DAG_RUNTIME_POLICY: WorkDagRuntimePolicySnapshot = {
  schemaVersion: 1,
  maxReplans: 24,
  replanPolicy: [...REPLAN_POLICY_ORDER],
};

export const DEFAULT_WORK_LIFECYCLE_POLICY: WorkLifecyclePolicySnapshot = {
  schemaVersion: 1,
  attempt: { maxWorkAttempts: 5, maxReworks: 3 },
  continuation: { maxTurnsPerRun: 20 },
  retry: {
    failure: {
      enabled: true,
      maxRunsPerWorkAttempt: 3,
      initialBackoffMs: 1_000,
      maxBackoffMs: 30_000,
    },
  },
  workspace: { cleanup: "on_terminal" },
  sourceTerminal: { active: "cancel", waitingReview: "retain_review" },
};

export function normalizeWorkDagRuntimePolicySnapshot(value: unknown): WorkDagRuntimePolicySnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("INVALID_WORK_DAG_RUNTIME_POLICY");
  }
  const record = value as Record<string, unknown>;
  if (
    record.schemaVersion !== 1 ||
    !Number.isSafeInteger(record.maxReplans) ||
    Number(record.maxReplans) < 1 ||
    Number(record.maxReplans) > 1_000 ||
    !Array.isArray(record.replanPolicy)
  ) {
    throw new Error("INVALID_WORK_DAG_RUNTIME_POLICY");
  }
  const requested = new Set<WorkDagReplanPolicyEntry>();
  for (const entry of record.replanPolicy) {
    if (typeof entry !== "string" || !REPLAN_POLICY_ORDER.includes(entry as WorkDagReplanPolicyEntry)) {
      throw new Error("INVALID_WORK_DAG_RUNTIME_POLICY");
    }
    requested.add(entry as WorkDagReplanPolicyEntry);
  }
  return {
    schemaVersion: 1,
    maxReplans: Number(record.maxReplans),
    replanPolicy: REPLAN_POLICY_ORDER.filter((entry) => requested.has(entry)),
  };
}

export function normalizeWorkLifecyclePolicySnapshot(value: unknown): WorkLifecyclePolicySnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("INVALID_WORK_LIFECYCLE_POLICY");
  }
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1) throw new Error("INVALID_WORK_LIFECYCLE_POLICY");
  const attempt = record.attempt as Record<string, unknown> | undefined;
  const continuation = record.continuation as Record<string, unknown> | undefined;
  const retry = record.retry as Record<string, unknown> | undefined;
  const failure = retry?.failure as Record<string, unknown> | undefined;
  const workspace = record.workspace as Record<string, unknown> | undefined;
  const sourceTerminal = record.sourceTerminal as Record<string, unknown> | undefined;
  if (
    !attempt ||
    !continuation ||
    !failure ||
    !workspace ||
    !sourceTerminal ||
    !Number.isSafeInteger(attempt.maxWorkAttempts) ||
    Number(attempt.maxWorkAttempts) < 1 ||
    Number(attempt.maxWorkAttempts) > 100 ||
    !Number.isSafeInteger(attempt.maxReworks) ||
    Number(attempt.maxReworks) < 0 ||
    Number(attempt.maxReworks) > 100 ||
    !Number.isSafeInteger(continuation.maxTurnsPerRun) ||
    Number(continuation.maxTurnsPerRun) < 1 ||
    Number(continuation.maxTurnsPerRun) > 500 ||
    typeof failure.enabled !== "boolean" ||
    !Number.isSafeInteger(failure.maxRunsPerWorkAttempt) ||
    Number(failure.maxRunsPerWorkAttempt) < 1 ||
    Number(failure.maxRunsPerWorkAttempt) > 100 ||
    !Number.isSafeInteger(failure.initialBackoffMs) ||
    Number(failure.initialBackoffMs) < 0 ||
    Number(failure.initialBackoffMs) > 3_600_000 ||
    !Number.isSafeInteger(failure.maxBackoffMs) ||
    Number(failure.maxBackoffMs) < Number(failure.initialBackoffMs) ||
    Number(failure.maxBackoffMs) > 86_400_000 ||
    (workspace.cleanup !== "on_terminal" && workspace.cleanup !== "retain") ||
    sourceTerminal.active !== "cancel" ||
    sourceTerminal.waitingReview !== "retain_review"
  ) {
    throw new Error("INVALID_WORK_LIFECYCLE_POLICY");
  }
  return {
    schemaVersion: 1,
    attempt: {
      maxWorkAttempts: Number(attempt.maxWorkAttempts),
      maxReworks: Number(attempt.maxReworks),
    },
    continuation: {
      maxTurnsPerRun: Number(continuation.maxTurnsPerRun),
    },
    retry: {
      failure: {
        enabled: Boolean(failure.enabled),
        maxRunsPerWorkAttempt: Number(failure.maxRunsPerWorkAttempt),
        initialBackoffMs: Number(failure.initialBackoffMs),
        maxBackoffMs: Number(failure.maxBackoffMs),
      },
    },
    workspace: { cleanup: workspace.cleanup },
    sourceTerminal: { active: "cancel", waitingReview: "retain_review" },
  };
}

export function resolveWorkPolicySnapshot(input: {
  workspaceMutationAuthorization?: "allowed" | "forbidden";
  policy?: WorkPolicyInput;
}): ResolvedWorkPolicySnapshot {
  const authorization = input.workspaceMutationAuthorization === "allowed" ? "allowed" : "forbidden";
  const policy = input.policy;
  const dagRuntimePolicy = normalizeWorkDagRuntimePolicySnapshot({
    schemaVersion: 1,
    maxReplans: policy?.dagRuntimePolicy?.maxReplans ?? DEFAULT_WORK_DAG_RUNTIME_POLICY.maxReplans,
    replanPolicy: policy?.dagRuntimePolicy?.replanPolicy ?? DEFAULT_WORK_DAG_RUNTIME_POLICY.replanPolicy,
  });
  const lifecyclePolicy = normalizeWorkLifecyclePolicySnapshot({
    schemaVersion: 1,
    attempt: {
      ...DEFAULT_WORK_LIFECYCLE_POLICY.attempt,
      ...(policy?.lifecyclePolicy?.attempt ?? {}),
    },
    continuation: {
      ...DEFAULT_WORK_LIFECYCLE_POLICY.continuation,
      ...(policy?.lifecyclePolicy?.continuation ?? {}),
    },
    retry: {
      failure: {
        ...DEFAULT_WORK_LIFECYCLE_POLICY.retry.failure,
        ...(policy?.lifecyclePolicy?.retry?.failure ?? {}),
      },
    },
    workspace: {
      ...DEFAULT_WORK_LIFECYCLE_POLICY.workspace,
      ...(policy?.lifecyclePolicy?.workspace ?? {}),
    },
    sourceTerminal: {
      ...DEFAULT_WORK_LIFECYCLE_POLICY.sourceTerminal,
      ...(policy?.lifecyclePolicy?.sourceTerminal ?? {}),
    },
  });
  const verificationSteps = normalizeVerificationPolicy(policy?.verificationSteps ?? []);
  const conditionalChange = policy?.conditionalOnWorkspaceChange === true;
  const changedCondition: DagPredicate = { kind: "fact", key: "workspace.changed", equals: true };
  const obligations: DagObligation[] = [];
  const add = (id: string, satisfaction: DagPredicate, condition: DagPredicate = { kind: "always" }) => {
    if (!obligations.some((item) => item.id === id)) {
      obligations.push({ id, condition, satisfaction });
    }
  };

  const evidenceList = policy?.requiredEvidence
    ? [...new Set(policy.requiredEvidence.map((item) => item.trim()).filter(Boolean))]
    : ["expert_result"];
  for (const evidenceType of evidenceList) {
    add(
      "policy:evidence:" + evidenceType,
      { kind: "evidence", type: evidenceType },
      conditionalChange ? changedCondition : { kind: "always" },
    );
  }
  add("policy:latest_work_attempt_succeeded", {
    kind: "fact",
    key: "attempt.latest_succeeded",
    equals: true,
  });
  add("policy:no_unresolved_blocker", { kind: "no_blocker" });

  if (policy?.reviewRequired === true) {
    add(
      "policy:review_accepted",
      { kind: "fact", key: "review.accepted", equals: true },
      conditionalChange ? changedCondition : { kind: "always" },
    );
  } else if (policy?.reviewRequired === undefined && authorization === "allowed") {
    add("policy:review_accepted", { kind: "fact", key: "review.accepted", equals: true }, changedCondition);
  }

  const requiredApprovals = [...(policy?.requiredApprovals ?? [])];
  if (
    policy?.publication?.required === true &&
    policy.publication.approvalRequired === true &&
    !requiredApprovals.some(
      (item) => item.scope === "publish_work_branch" && item.subjectType === "publication_artifact",
    )
  ) {
    requiredApprovals.push({ scope: "publish_work_branch", subjectType: "publication_artifact" });
  }
  for (const required of requiredApprovals) {
    add(
      "policy:approval:" + required.scope + ":" + required.subjectType,
      {
        kind: "fact",
        key: approvalRequirementFactKey(required.scope, required.subjectType),
        equals: true,
      },
      conditionalChange ? changedCondition : { kind: "always" },
    );
  }

  const changedDelivery = authorization === "allowed" || conditionalChange;
  if (policy?.publication?.required === true) {
    add(
      "policy:publication_succeeded",
      { kind: "fact", key: "publication.succeeded", equals: true },
      changedDelivery ? changedCondition : { kind: "always" },
    );
  }
  if (policy?.changeRequestRequired === true) {
    add(
      "policy:change_request_created",
      { kind: "fact", key: "change_request.created", equals: true },
      changedDelivery ? changedCondition : { kind: "always" },
    );
  }

  return {
    dagRuntimePolicy,
    lifecyclePolicy,
    verificationSteps,
    pinnedPolicyObligations: obligations,
  };
}
