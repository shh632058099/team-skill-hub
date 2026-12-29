import { randomUUID } from "node:crypto";
import type { WorkEventActor, WorkItemRecord, WorkOrchestrationStore } from "./work-orchestration-store.js";
import { subjectForResource, type DagGraph, type DagNode } from "./work-dag.js";
import { WorkDagPlannerCoordinator, WorkDagScheduler } from "./work-dag-engine.js";
import type { WorkDagNodeExecutionRecord, WorkDagProposalRecord } from "./work-dag-runtime.js";
import type { ExpertTaskStore } from "./task-store.js";
import {
  classifyWorkNodeProgress,
  projectTaskProgress,
  DEFAULT_WORK_PROGRESS_WINDOW_MS,
  type WorkProgressPolicy,
} from "./work-progress-diagnostics.js";
import {
  deterministicWorkspaceFailureCode,
  executorFailureDisposition,
  executorRetryDelayMs,
  safeExecutorFailureCode,
} from "./executor-failure.js";
import {
  normalizeWorkDagRuntimePolicySnapshot,
  type WorkDagReplanPolicyEntry,
  type WorkDagRuntimePolicySnapshot,
} from "./work-dag-runtime-policy.js";

export { DEFAULT_WORK_DAG_RUNTIME_POLICY } from "./work-dag-runtime-policy.js";
export type { WorkDagRuntimePolicySnapshot as WorkDagRuntimePolicy } from "./work-dag-runtime-policy.js";

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

type ReplanTrigger =
  | "initial"
  | "agent_result"
  | "verification_failure"
  | "review_rework"
  | "node_rework"
  | "failure"
  | "user_update"
  | "new_information"
  | "subject_changed"
  | "blocker_resolution"
  | "manual"
  | "deadlock";

function latestCurrentExecutions(
  nodes: readonly DagNode[],
  executions: readonly WorkDagNodeExecutionRecord[],
): Map<string, WorkDagNodeExecutionRecord> {
  const ids = new Set(nodes.map((node) => node.id));
  const result = new Map<string, WorkDagNodeExecutionRecord>();
  for (const execution of executions) {
    if (!ids.has(execution.nodeId)) continue;
    const old = result.get(execution.nodeId);
    if (!old || old.generation < execution.generation) result.set(execution.nodeId, execution);
  }
  return result;
}

function failureActivatedReadyNodeId(
  graph: DagGraph,
  failedNodeId: string,
  readyNodeIds: readonly string[],
): string | null {
  const ready = new Set(readyNodeIds);
  const isFailurePredicate = (predicate: DagGraph["edges"][number]["predicate"]) =>
    predicate?.kind === "node_result" && predicate.nodeId === failedNodeId && predicate.state === "failed";
  return (
    graph.nodes.find(
      (node) =>
        ready.has(node.id) &&
        (node.requirements.some((predicate) => isFailurePredicate(predicate)) ||
          graph.edges.some((edge) => edge.to === node.id && isFailurePredicate(edge.predicate))),
    )?.id ?? null
  );
}

function triggerAllowed(policy: readonly WorkDagReplanPolicyEntry[], trigger: ReplanTrigger): boolean {
  if (trigger === "initial" || trigger === "deadlock") return true;
  switch (trigger) {
    case "agent_result":
      return policy.includes("always_after_agent_turn");
    case "verification_failure":
    case "failure":
      return policy.includes("on_failure");
    case "review_rework":
      return policy.includes("on_review_rework");
    case "node_rework":
      return policy.includes("on_review_rework") || policy.includes("on_failure") || policy.includes("manual");
    case "subject_changed":
      return true;
    case "manual":
      return policy.includes("manual");
    case "blocker_resolution":
      return policy.includes("on_blocker_resolution");
    case "user_update":
      return policy.includes("on_user_update");
    case "new_information":
      return policy.includes("on_new_information");
    default:
      return false;
  }
}

const NON_RETRYABLE_EXECUTOR_ROUTING_CODES = new Set([
  "EXPERT_UNAVAILABLE",
  "AMBIGUOUS_EXPERT",
  "EXPERT_FORBIDDEN",
  "DEPLOYMENT_REQUIRED",
  "DEPLOYMENT_FORBIDDEN",
  "REPOSITORY_REQUIRED",
  "REPOSITORY_FORBIDDEN",
  "RUNTIME_PROFILE_UNAVAILABLE",
  "RUNTIME_PROFILE_MISMATCH",
  "SOURCE_REPOSITORY_UNAVAILABLE",
]);

function executorRoutingFailureCode(execution: WorkDagNodeExecutionRecord): string | null {
  const summary = execution.result?.summary?.trim() ?? "";
  return NON_RETRYABLE_EXECUTOR_ROUTING_CODES.has(summary) ? summary : null;
}

function semanticAgentBlocker(execution: WorkDagNodeExecutionRecord): { code: string; summary: string } | null {
  const summary = execution.result?.summary?.trim() ?? "";
  const firstLine = summary.split(/\r?\n/, 1)[0] ?? "";
  const match = /^AGENT_BLOCKED(?::([A-Z][A-Z0-9_]{0,79}))?$/.exec(firstLine);
  if (!match) return null;
  return { code: match[1] ?? "AGENT_BLOCKED", summary };
}

const RECONCILE_FAILURE_BACKOFF_BASE_MS = 2_000;
const RECONCILE_FAILURE_BACKOFF_MAX_MS = 30_000;
const RECONCILE_FAILURE_CIRCUIT_BREAKER_THRESHOLD = 5;
const DETERMINISTIC_RECONCILE_ERROR_CODES = new Set([
  "INVALID_WORK_REQUEST",
  "INVALID_REVIEW_DECISION",
  "INVALID_REWORK_REQUEST",
  "WORK_SUBJECT_REQUIRED",
  "WORK_ATTEMPT_NOT_FOUND",
  "WORK_REWORK_NOT_ALLOWED",
]);

export class WorkDagRuntime {
  private readonly ownerId = "work-dag-runtime:" + randomUUID();
  private readonly policyOverride: WorkDagRuntimePolicySnapshot | null;
  private readonly reconcileFailures = new Map<string, { count: number; lastFailedAt: number; nextRetryAt: number }>();

  constructor(
    private readonly store: WorkOrchestrationStore,
    private readonly planner: WorkDagPlannerCoordinator,
    private readonly scheduler: WorkDagScheduler,
    private readonly tasks?: ExpertTaskStore,
    policyOverride?: WorkDagRuntimePolicySnapshot,
  ) {
    this.policyOverride = policyOverride ? normalizeWorkDagRuntimePolicySnapshot(policyOverride) : null;
  }

  /**
   * Read-only progress diagnosis over the current accepted DAG revision.
   * The report never changes leases, execution state, retries or graph state.
   */
  inspectProgress(
    workItemId: string,
    principalId: string,
    scope: string,
    policy: WorkProgressPolicy = { progressWindowMs: DEFAULT_WORK_PROGRESS_WINDOW_MS },
    now = Date.now(),
  ) {
    const work = this.store.getWork(workItemId, principalId, scope);
    if (work.orchestrationEngine !== "dynamic-dag" || work.currentDagRevision < 1) {
      return {
        workItemId,
        observedAt: now,
        nodes: [] as Array<{
          nodeId: string;
          nodeExecutionId: string;
          kind: string;
          state: string;
          classification: string;
          lastProgressAt: number | null;
          quietDurationMs: number | null;
          recommendedAction: "observe" | "wait" | "reconcile" | "escalate";
        }>,
      };
    }
    const revision = this.store.getDagRevision(workItemId, work.currentDagRevision);
    const current = latestCurrentExecutions(revision.graph.nodes, this.store.listDagExecutions(workItemId));
    const facts = this.store.listDagFacts(workItemId);
    const evidence = this.store.listDagEvidence(workItemId);
    const artifacts = this.store.listDagArtifacts(workItemId);
    const nodes = revision.graph.nodes.flatMap((node) => {
      const execution = current.get(node.id);
      if (!execution) return [];
      const wait = this.store.getDagWaitByExecution(execution.nodeExecutionId);
      let task: ReturnType<NonNullable<ExpertTaskStore>["getProgressObservation"]> | null = null;
      const ref = execution.externalRef;
      if (this.tasks && ref?.startsWith("expert-task:")) {
        const taskId = ref.slice("expert-task:".length);
        try {
          const observation = this.tasks.getProgressObservation(taskId, principalId, scope);
          if (
            observation.workItemId === workItemId &&
            (observation.workAttemptId === null || observation.workAttemptId === work.activeWorkAttemptId)
          ) {
            task = observation;
          }
        } catch {
          task = null;
        }
      }
      const projectedTask = task ? projectTaskProgress(task, task.events) : null;
      const durableProgressAt = [
        ...facts.filter((item) => item.sourceExecutionId === execution.nodeExecutionId).map((item) => item.createdAt),
        ...evidence
          .filter((item) => item.sourceExecutionId === execution.nodeExecutionId)
          .map((item) => item.createdAt),
        ...artifacts
          .filter((item) => item.sourceExecutionId === execution.nodeExecutionId)
          .map((item) => item.createdAt),
      ].reduce<number | null>((latest, value) => (latest === null ? value : Math.max(latest, value)), null);
      const diagnosis = classifyWorkNodeProgress(
        {
          nodeId: node.id,
          nodeExecutionId: execution.nodeExecutionId,
          kind: node.kind,
          state: execution.state,
          workStatus: work.status,
          createdAt: execution.createdAt,
          startedAt: execution.startedAt,
          claimLeaseUntil: execution.claimLeaseUntil,
          deferred: execution.externalRef !== null,
          waitState: wait?.state ?? null,
          durableProgressAt,
          task: projectedTask,
        },
        policy,
        now,
      );
      return [
        {
          kind: node.kind,
          state: execution.state,
          ...diagnosis,
        },
      ];
    });
    return { workItemId, observedAt: now, workStatus: work.status, nodes };
  }

  private planningBudget(policy: WorkDagRuntimePolicySnapshot): number {
    return policy.maxReplans;
  }

  private planningAttempts(workItemId: string): number {
    const runStartRevision = this.store.listDagReplanRequests(workItemId).reduce(
      (latest, request) => {
        const match = /^rerun@(\d+):/.exec(request.reason);
        const revision = match ? Number(match[1]) : null;
        return revision !== null && Number.isSafeInteger(revision) ? Math.max(latest ?? 0, revision) : latest;
      },
      null as number | null,
    );
    const proposals = this.store
      .listDagProposals(workItemId)
      .filter((proposal) => runStartRevision === null || proposal.expectedWorkRevision >= runStartRevision).length;
    const failures = this.store
      .listDagDecisions(workItemId)
      .filter(
        (decision) =>
          decision.action === "planner.failed" &&
          (runStartRevision === null || decision.workStateRevision >= runStartRevision),
      ).length;
    return proposals + failures;
  }

  requestRerun(
    workItemId: string,
    principalId: string,
    scope: string,
    expectedRevision: number,
    reason = "Manual rerun",
    now = Date.now(),
    options: { deploymentId?: string; actor?: WorkEventActor } = {},
  ) {
    const work = this.store.getWork(workItemId, principalId, scope);
    if (work.stateRevision !== expectedRevision) throw new Error("STALE_WORK_REVISION");
    if (work.orchestrationEngine !== "dynamic-dag") throw new Error("WORK_RERUN_REQUIRES_DYNAMIC_DAG");
    if (work.activeWorkAttemptId) throw new Error("WORK_RERUN_ACTIVE_ATTEMPT");
    if (
      (work.status !== "queued" && work.status !== "blocked") ||
      (work.status === "queued" && work.currentDagRevision > 0)
    ) {
      throw new Error("WORK_RERUN_UNSUPPORTED_STATUS");
    }
    if (work.orchestrationLeaseUntil !== null && work.orchestrationLeaseUntil > now) {
      throw new Error("WORK_ORCHESTRATION_BUSY");
    }
    if (this.store.listDagReplanRequests(workItemId).some((request) => request.state === "pending")) {
      throw new Error("WORK_RERUN_ALREADY_PENDING");
    }
    const unsafeExecution = this.store
      .listDagExecutions(workItemId)
      .find((execution) => ["claimed", "running", "external_outcome_unknown"].includes(execution.state));
    if (unsafeExecution) throw new Error("WORK_RERUN_UNSAFE_EXECUTION");
    const normalizedReason = reason.trim().slice(0, 1_000) || "Manual rerun";
    return this.store.requestDagReplan(
      workItemId,
      principalId,
      scope,
      expectedRevision,
      `rerun@${work.stateRevision + 1}: ${normalizedReason}`,
      now,
      options,
    );
  }

  private block(
    workItemId: string,
    principalId: string,
    scope: string,
    reason: string,
    context: string | null,
    now: number,
    blockedByType = "dag",
    blockedByRef?: string,
  ): boolean {
    const work = this.store.getWork(workItemId, principalId, scope);
    if (work.status === "blocked" || TERMINAL.has(work.status)) return false;
    this.store.blockWork(workItemId, principalId, scope, work.stateRevision, reason, context, now, {
      resumeCondition: "manual",
      blockedByType,
      ...(blockedByRef ? { blockedByRef } : {}),
    });
    return true;
  }

  private async replan(
    workItemId: string,
    principalId: string,
    scope: string,
    trigger: ReplanTrigger,
    now: number,
  ): Promise<boolean> {
    const work = this.store.getWork(workItemId, principalId, scope);
    const policy = this.policyOverride ?? work.dagRuntimePolicy;
    if (trigger === "deadlock" && !this.store.evaluateDagCompletion(workItemId).deadlocked) {
      return true;
    }
    if (!triggerAllowed(policy.replanPolicy, trigger)) {
      return this.block(workItemId, principalId, scope, "DAG_REPLAN_NOT_ALLOWED", JSON.stringify({ trigger }), now);
    }

    const budget = this.planningBudget(policy);
    if (this.planningAttempts(workItemId) >= budget) {
      return this.block(
        workItemId,
        principalId,
        scope,
        "DAG_REPLAN_LIMIT_REACHED",
        JSON.stringify({ trigger, maxReplans: budget }),
        now,
      );
    }

    const proposal = await this.planner.replan(workItemId, principalId, scope, trigger, now);
    if (!proposal) {
      if (this.planningAttempts(workItemId) >= budget) {
        return this.block(
          workItemId,
          principalId,
          scope,
          "DAG_REPLAN_LIMIT_REACHED",
          JSON.stringify({ trigger, maxReplans: budget }),
          now,
        );
      }
      return true;
    }

    if (proposal.status === "rejected") {
      if (proposal.decisionCodes.includes("PLAN_POLICY_CONTEXT_DRIFT")) {
        const current = this.store.getWork(workItemId, principalId, scope);
        if (current.activeWorkAttemptId) {
          this.store.finishWorkAttempt(
            workItemId,
            current.activeWorkAttemptId,
            principalId,
            scope,
            current.stateRevision,
            "cancelled",
            "queued",
            now,
          );
          return true;
        }
      }
      return this.block(
        workItemId,
        principalId,
        scope,
        "DAG_PLAN_REJECTED",
        JSON.stringify({
          proposalId: proposal.proposalId,
          trigger,
          codes: proposal.decisionCodes,
        }),
        now,
        "dag_proposal",
        proposal.proposalId,
      );
    }
    if (proposal.status === "noop") {
      if (trigger === "deadlock") {
        return this.block(
          workItemId,
          principalId,
          scope,
          "DAG_PLAN_DEADLOCK",
          JSON.stringify({ proposalId: proposal.proposalId, trigger }),
          now,
          "dag_proposal",
          proposal.proposalId,
        );
      }
      return true;
    }
    // A stale proposal mutated no current plan. Returning true causes the next reconcile
    // to capture a fresh Planner input instead of installing a stale result.
    return proposal.status === "accepted" || proposal.status === "stale";
  }

  private currentFailureReason(
    work: WorkItemRecord,
    nodes: readonly DagNode[],
    executions: Map<string, WorkDagNodeExecutionRecord>,
  ): { trigger: ReplanTrigger; execution: WorkDagNodeExecutionRecord; node: DagNode } | null {
    for (const node of nodes) {
      const execution = executions.get(node.id);
      if (execution?.state !== "failed") continue;
      if (node.kind === "verification") {
        if (execution.result?.summary === "STALE_VERIFICATION_SUBJECT") {
          return { trigger: "subject_changed", execution, node };
        }
        return { trigger: "verification_failure", execution, node };
      }
      if (node.kind === "review" && work.status === "rework") {
        return { trigger: "review_rework", execution, node };
      }
      return { trigger: "failure", execution, node };
    }
    return null;
  }

  private canFinishAttempt(missing: readonly string[]): boolean {
    return missing.every(
      (item) =>
        item === "policy:latest_work_attempt_succeeded" ||
        item === "PLAN_DEADLOCK" ||
        item.startsWith("ACTIVE_WORK_ATTEMPT:") ||
        item.startsWith("DELIVERY_BATCH_STAGE_PENDING:"),
    );
  }

  private async reconcileManualReplanRequest(
    workItemId: string,
    principalId: string,
    scope: string,
    request: ReturnType<WorkOrchestrationStore["listDagReplanRequests"]>[number],
    inFlight: boolean,
    now: number,
  ): Promise<boolean> {
    if (inFlight) return false;
    const isNodeRework = request.reason.startsWith("node_rework@") || request.reason.startsWith("card_rework@");
    const trigger: ReplanTrigger = isNodeRework ? "node_rework" : "manual";
    const changed = await this.replan(workItemId, principalId, scope, trigger, now);
    const proposal = this.store
      .listDagProposals(workItemId)
      .filter((candidate) => candidate.reasonCode === trigger && candidate.createdAt >= request.createdAt)
      .at(-1);
    const after = this.store.getWorkInternal(workItemId);
    const terminalPolicyRejection =
      after.status === "blocked" &&
      (after.blockedReason === "DAG_REPLAN_NOT_ALLOWED" || after.blockedReason === "DAG_REPLAN_LIMIT_REACHED");

    if (proposal && proposal.status !== "stale") {
      if (
        after.status === "blocked" &&
        (proposal.status === "accepted" || proposal.status === "noop") &&
        after.currentDagRevision > 0
      ) {
        this.store.resumeBlockedWork(workItemId, principalId, scope, after.stateRevision, "queued", now, undefined, {
          recordBlockerResolved: false,
          consumeReplanRequest: { requestId: request.requestId, proposalId: proposal.proposalId },
        });
      } else {
        if (after.status === "waiting_review" && proposal.status === "accepted") {
          this.store.transitionWork(workItemId, principalId, scope, after.stateRevision, "queued", now);
        }
        if (request.reason.startsWith("rerun@") && proposal.status === "noop") {
          const revision = this.store.getDagRevision(workItemId, after.currentDagRevision);
          const executions = latestCurrentExecutions(revision.graph.nodes, this.store.listDagExecutions(workItemId));
          const failure = this.currentFailureReason(after, revision.graph.nodes, executions);
          if (failure) {
            try {
              this.store.retryDagNode(
                workItemId,
                failure.node.id,
                "manual_rerun_after_unchanged_plan:" + request.reason.replace(/^rerun@\d+:\s*/, ""),
                now,
                { manualRerun: true },
              );
            } catch (error) {
              if (!(error instanceof Error) || error.message !== "DAG_RETRY_NOT_ALLOWED") throw error;
              const latest = this.store
                .listDagExecutions(workItemId)
                .filter((execution) => execution.nodeId === failure.node.id)
                .sort((left, right) => right.generation - left.generation)[0];
              if (!latest || latest.generation <= failure.execution.generation) throw error;
            }
          }
        }
        this.store.consumeDagReplanRequest(request.requestId, proposal.proposalId, now);
      }
    } else if (terminalPolicyRejection) {
      this.store.consumeDagReplanRequest(request.requestId, null, now);
    }
    return changed;
  }

  async reconcileWork(workItemId: string, principalId: string, scope: string, now = Date.now()): Promise<boolean> {
    let work = this.store.getWork(workItemId, principalId, scope);
    const policy = this.policyOverride ?? work.dagRuntimePolicy;
    if (work.orchestrationEngine !== "dynamic-dag" || TERMINAL.has(work.status)) return false;
    let manualRequest = this.store.listDagReplanRequests(workItemId).find((request) => request.state === "pending");
    if (work.status === "blocked" && !manualRequest) return false;

    if (work.currentRequirementRevision === 0) {
      this.store.ensureRequirementSnapshot(workItemId, now);
      return true;
    }

    // A blocked Work may only resume through an explicit manual re-plan request.
    // Do not recover or reconcile side effects while its blocked state is authoritative.
    if (work.status !== "blocked") {
      // Recover a durable intent that was claimed before the process crashed but before
      // the external executor was entered. No new execution generation is created.
      if (await this.scheduler.recoverOne(workItemId, principalId, scope, this.ownerId, now)) return true;

      // Reconcile a previously dispatched asynchronous/external action before scheduling
      // any new mutation. This also performs lease/fence handoff after restart.
      if (await this.scheduler.reconcileOne(workItemId, principalId, scope, this.ownerId, now)) return true;
    }

    work = this.store.getWork(workItemId, principalId, scope);
    manualRequest = this.store.listDagReplanRequests(workItemId).find((request) => request.state === "pending");
    if (work.status === "blocked" && !manualRequest) return false;
    if (work.currentDagRevision === 0) {
      if (manualRequest) {
        return this.reconcileManualReplanRequest(workItemId, principalId, scope, manualRequest, false, now);
      }
      return this.replan(workItemId, principalId, scope, "initial", now);
    }

    const revision = this.store.getDagRevision(workItemId, work.currentDagRevision);
    const currentExecutions = latestCurrentExecutions(revision.graph.nodes, this.store.listDagExecutions(workItemId));
    const unknown = [...currentExecutions.values()].find((execution) => execution.state === "external_outcome_unknown");
    if (unknown) {
      if (work.status === "blocked") return false;
      const scopedEvaluation = this.store.evaluateDagCompletion(workItemId);
      if (scopedEvaluation.readyNodeIds.length > 0) {
        try {
          return await this.scheduler.runOne(workItemId, principalId, scope, this.ownerId, now);
        } catch (error) {
          const code =
            error instanceof Error && /^[A-Z0-9_]{1,100}$/.test(error.message) ? error.message : "DAG_EXECUTOR_FAILED";
          return this.block(
            workItemId,
            principalId,
            scope,
            code === "DAG_EXECUTOR_NOT_FOUND" ? "DAG_EXECUTOR_UNAVAILABLE" : "DAG_EXECUTOR_FAILED",
            JSON.stringify({ code }),
            now,
            "dag_executor",
          );
        }
      }
      if (scopedEvaluation.runningNodeIds.length > 0 || scopedEvaluation.waitingNodeIds.length > 0) return false;
      return this.block(
        workItemId,
        principalId,
        scope,
        "DAG_EXTERNAL_OUTCOME_UNKNOWN",
        JSON.stringify({
          nodeId: unknown.nodeId,
          nodeExecutionId: unknown.nodeExecutionId,
          externalRef: unknown.externalRef,
        }),
        now,
        "dag_execution",
        unknown.nodeExecutionId,
      );
    }
    const inFlight = [...currentExecutions.values()].some(
      (execution) => execution.state === "claimed" || execution.state === "running",
    );
    if (manualRequest) {
      return this.reconcileManualReplanRequest(workItemId, principalId, scope, manualRequest, inFlight, now);
    }
    const blockerResolved = this.store
      .listDagFacts(workItemId)
      .filter((fact) => fact.key === "blocker.resolved")
      .at(-1);
    const blockerResolutionProposal = this.store
      .listDagProposals(workItemId)
      .filter((proposal) => proposal.reasonCode === "blocker_resolution")
      .at(-1);
    if (
      blockerResolved &&
      triggerAllowed(policy.replanPolicy, "blocker_resolution") &&
      (!blockerResolutionProposal || blockerResolutionProposal.createdAt < blockerResolved.createdAt)
    ) {
      if (inFlight) return false;
      return this.replan(workItemId, principalId, scope, "blocker_resolution", now);
    }
    if (revision.requirementSnapshotRevision !== work.currentRequirementRevision) {
      if (inFlight) return false;
      const requirementUpdateConsumed = this.store
        .listDagProposals(workItemId)
        .some(
          (proposal) =>
            proposal.parentRevision === revision.revision &&
            proposal.expectedRequirementRevision === work.currentRequirementRevision &&
            proposal.reasonCode === "user_update" &&
            proposal.status === "noop",
        );
      if (!requirementUpdateConsumed) {
        return this.replan(workItemId, principalId, scope, "user_update", now);
      }
    }

    const subjectBoundKinds = new Set(["verification", "review", "publication", "approval", "change_request"]);
    const dagContext = this.store.getDagContext(workItemId);
    const stalePending = revision.graph.nodes.find((node) => {
      const execution = currentExecutions.get(node.id);
      const currentSubject = subjectForResource(dagContext, node.resource);
      return (
        execution?.state === "pending" &&
        ((node.subject !== null && node.subject !== currentSubject) ||
          (subjectBoundKinds.has(node.kind) && currentSubject !== null && node.subject !== currentSubject))
      );
    });
    if (stalePending) {
      if (inFlight) return false;
      return this.replan(workItemId, principalId, scope, "new_information", now);
    }

    const failure = this.currentFailureReason(work, revision.graph.nodes, currentExecutions);
    if (failure) {
      const agentBlocker = semanticAgentBlocker(failure.execution);
      if (agentBlocker) {
        return this.block(
          workItemId,
          principalId,
          scope,
          "DAG_AGENT_BLOCKED",
          JSON.stringify({ code: agentBlocker.code, nodeId: failure.node.id, summary: agentBlocker.summary }),
          now,
          "dag_execution",
          failure.execution.nodeExecutionId,
        );
      }
      const routingCode = executorRoutingFailureCode(failure.execution);
      if (routingCode) {
        return this.block(
          workItemId,
          principalId,
          scope,
          "DAG_EXECUTOR_UNAVAILABLE",
          JSON.stringify({ code: routingCode, nodeId: failure.node.id }),
          now,
          "dag_executor",
          failure.execution.nodeExecutionId,
        );
      }

      const failureEvaluation = this.store.evaluateDagCompletion(workItemId);
      const failureBranchNodeId = failureActivatedReadyNodeId(
        revision.graph,
        failure.node.id,
        failureEvaluation.readyNodeIds,
      );
      if (failureBranchNodeId) {
        try {
          return await this.scheduler.runOne(
            workItemId,
            principalId,
            scope,
            this.ownerId,
            now,
            undefined,
            failureBranchNodeId,
          );
        } catch (error) {
          const code =
            error instanceof Error && /^[A-Z0-9_]{1,100}$/.test(error.message) ? error.message : "DAG_EXECUTOR_FAILED";
          return this.block(
            workItemId,
            principalId,
            scope,
            code === "DAG_EXECUTOR_NOT_FOUND" ? "DAG_EXECUTOR_UNAVAILABLE" : "DAG_EXECUTOR_FAILED",
            JSON.stringify({ code }),
            now,
            "dag_executor",
          );
        }
      }

      const failureSummary = failure.execution.result?.summary ?? "";
      if (failure.node.kind === "wait" && ["WAIT_EXPIRED", "WAIT_CANCELLED"].includes(failureSummary)) {
        return this.block(
          workItemId,
          principalId,
          scope,
          failureSummary,
          JSON.stringify({
            reasonCode: failureSummary,
            action: "review_or_replan",
            nodeId: failure.node.id,
            nodeExecutionId: failure.execution.nodeExecutionId,
          }),
          now,
          "dag_wait",
          failure.execution.nodeExecutionId,
        );
      }
      const executorFailureCode = safeExecutorFailureCode(failureSummary);
      const deterministicWorkspaceCode = deterministicWorkspaceFailureCode(failureSummary);
      const executorDisposition = executorFailureDisposition(failureSummary);
      if (executorDisposition === "timeout") {
        return this.block(
          workItemId,
          principalId,
          scope,
          "DAG_EXECUTOR_TIMEOUT",
          JSON.stringify({
            code: executorFailureCode,
            nodeId: failure.node.id,
            nodeKind: failure.node.kind,
            summary: failure.execution.result?.summary ?? null,
          }),
          now,
          "dag_execution",
          failure.execution.nodeExecutionId,
        );
      }
      if (executorDisposition === "non_retryable") {
        return this.block(
          workItemId,
          principalId,
          scope,
          deterministicWorkspaceCode ?? "DAG_EXECUTOR_FAILED",
          JSON.stringify({
            code: executorFailureCode,
            nodeId: failure.node.id,
            nodeKind: failure.node.kind,
            summary: failure.execution.result?.summary ?? null,
          }),
          now,
          "dag_execution",
          failure.execution.nodeExecutionId,
        );
      }

      const executorRetry =
        failure.node.kind === "agent" || (failure.node.kind === "review" && work.status !== "rework");
      if (executorRetry) {
        if (executorDisposition === "transient") {
          const retryAfter =
            (failure.execution.finishedAt ?? failure.execution.updatedAt) +
            executorRetryDelayMs(failure.execution.generation);
          if (now < retryAfter) return false;
        }
        try {
          this.store.retryDagNode(
            workItemId,
            failure.node.id,
            executorFailureCode ? "executor_failure:" + executorFailureCode : "executor_failure",
            now,
          );
          return true;
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !["DAG_RETRY_LIMIT_REACHED", "DAG_RETRY_NOT_ALLOWED"].includes(error.message)
          ) {
            throw error;
          }
          return this.block(
            workItemId,
            principalId,
            scope,
            "DAG_EXECUTOR_FAILED",
            JSON.stringify({
              code: error.message,
              nodeId: failure.node.id,
              nodeKind: failure.node.kind,
              summary: failure.execution.result?.summary ?? null,
            }),
            now,
            "dag_execution",
            failure.execution.nodeExecutionId,
          );
        }
      }
      return this.replan(workItemId, principalId, scope, failure.trigger, now);
    }
    let evaluation = this.store.evaluateDagCompletion(workItemId);
    if (evaluation.ready) {
      const completeWithEvaluation = (snapshot: typeof evaluation): void => {
        const currentWork = this.store.getWork(workItemId, principalId, scope);
        this.store.completeDagWork(
          workItemId,
          principalId,
          scope,
          currentWork.stateRevision,
          currentWork.currentDagRevision,
          currentWork.currentRequirementRevision,
          currentWork.currentSubjectRevision,
          now,
          snapshot.environmentDigest,
        );
      };
      try {
        completeWithEvaluation(evaluation);
        this.store.requestTerminalWorkspaceCleanup(workItemId, now);
        return true;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "STALE_DAG_COMPLETION") throw error;
        evaluation = this.store.evaluateDagCompletion(workItemId);
        if (!evaluation.ready) return false;
        try {
          completeWithEvaluation(evaluation);
          this.store.requestTerminalWorkspaceCleanup(workItemId, now);
          return true;
        } catch (retryError) {
          if (retryError instanceof Error && retryError.message === "STALE_DAG_COMPLETION") return false;
          throw retryError;
        }
      }
    }

    if (evaluation.readyNodeIds.length > 0) {
      try {
        return await this.scheduler.runOne(workItemId, principalId, scope, this.ownerId, now);
      } catch (error) {
        const code =
          error instanceof Error && /^[A-Z0-9_]{1,100}$/.test(error.message) ? error.message : "DAG_EXECUTOR_FAILED";
        return this.block(
          workItemId,
          principalId,
          scope,
          code === "DAG_EXECUTOR_NOT_FOUND" ? "DAG_EXECUTOR_UNAVAILABLE" : "DAG_EXECUTOR_FAILED",
          JSON.stringify({ code }),
          now,
          "dag_executor",
        );
      }
    }

    if (evaluation.runningNodeIds.length > 0 || evaluation.waitingNodeIds.length > 0) {
      return false;
    }

    const allSucceeded =
      revision.graph.nodes.length > 0 &&
      revision.graph.nodes.every((node) => currentExecutions.get(node.id)?.state === "succeeded");

    if (allSucceeded) {
      const activeAttempt = this.store.getActiveAttempt(workItemId);
      if (activeAttempt && this.canFinishAttempt(evaluation.missing)) {
        work = this.store.getWork(workItemId, principalId, scope);
        this.store.finishWorkAttempt(
          workItemId,
          activeAttempt.workAttemptId,
          principalId,
          scope,
          work.stateRevision,
          "succeeded",
          "running",
          now,
        );
        return true;
      }

      const lastNode = revision.graph.nodes.at(-1);
      if (lastNode?.kind === "agent" && !this.store.evaluateDagCompletion(workItemId).ready) {
        return this.replan(workItemId, principalId, scope, "agent_result", now);
      }
    }

    evaluation = this.store.evaluateDagCompletion(workItemId);
    if (evaluation.deadlocked) {
      return this.replan(workItemId, principalId, scope, "deadlock", now);
    }
    return false;
  }

  async reconcileUntilBoundary(
    workItemId: string,
    principalId: string,
    scope: string,
    now = Date.now(),
    maxSteps = 16,
  ): Promise<boolean> {
    const boundedSteps = Math.max(1, Math.min(64, Math.floor(maxSteps)));
    let changedAny = false;
    for (let step = 0; step < boundedSteps; step++) {
      const before = this.store.getWork(workItemId, principalId, scope);
      if (before.orchestrationEngine !== "dynamic-dag" || TERMINAL.has(before.status)) return changedAny;
      const changed = await this.reconcileWork(workItemId, principalId, scope, now + step);
      changedAny ||= changed;
      const current = this.store.getWork(workItemId, principalId, scope);
      if (!changed) return changedAny;
      if (TERMINAL.has(current.status) || current.status === "blocked" || current.status === "waiting_review") {
        return changedAny;
      }
      if (this.store.listDagExecutions(workItemId).some((execution) => execution.state === "running")) {
        return changedAny;
      }
    }
    return changedAny;
  }

  async reconcileActive(now = Date.now(), limit = 100): Promise<string[]> {
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const processed: string[] = [];
    const candidates = this.store.listReconciliationWorkIds(now, Math.min(500, bounded + 32), "dynamic-dag");
    const ordered = this.scheduler.orderReconciliationWorkIds(candidates, now).slice(0, bounded);
    for (const workItemId of ordered) {
      const work = this.store.getWorkInternal(workItemId);
      if (work.orchestrationEngine !== "dynamic-dag") continue;
      const failureState = this.reconcileFailures.get(workItemId);
      if (failureState && now < failureState.nextRetryAt) continue;
      try {
        if (await this.reconcileWork(workItemId, work.principalId, work.scope, now)) {
          processed.push(workItemId);
        }
        this.reconcileFailures.delete(workItemId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = /^[A-Z0-9_]{1,100}$/.test(message) ? message : "DAG_RECONCILE_FAILED";
        const deterministic = DETERMINISTIC_RECONCILE_ERROR_CODES.has(code);
        const count = (failureState?.count ?? 0) + 1;
        if (deterministic || count >= RECONCILE_FAILURE_CIRCUIT_BREAKER_THRESHOLD) {
          const reason = deterministic ? "DAG_RECONCILE_DETERMINISTIC_FAILURE" : "DAG_RECONCILE_REPEATED_FAILURE";
          this.reconcileFailures.delete(workItemId);
          try {
            this.block(workItemId, work.principalId, work.scope, reason, JSON.stringify({ code, count }), now);
          } catch (blockError) {
            console.warn(
              JSON.stringify({
                ts: new Date(now).toISOString(),
                event: "work.reconcile_circuit_breaker_block_failed",
                workItemId,
                code,
                count,
                error: blockError instanceof Error ? blockError.message : String(blockError),
              }),
            );
          }
          console.warn(
            JSON.stringify({
              ts: new Date(now).toISOString(),
              event: "work.reconcile_circuit_breaker_tripped",
              workItemId,
              dagRevision: work.currentDagRevision,
              code,
              reason,
              consecutiveFailures: count,
            }),
          );
          continue;
        }
        const backoffMs = Math.min(
          RECONCILE_FAILURE_BACKOFF_MAX_MS,
          RECONCILE_FAILURE_BACKOFF_BASE_MS * 2 ** (count - 1),
        );
        const nextRetryAt = now + backoffMs;
        this.reconcileFailures.set(workItemId, { count, lastFailedAt: now, nextRetryAt });
        console.warn(
          JSON.stringify({
            ts: new Date(now).toISOString(),
            event: "work.reconcile_item_failed",
            workItemId,
            dagRevision: work.currentDagRevision,
            error: message,
            consecutiveFailures: count,
            nextRetryAt,
          }),
        );
      }
    }
    return processed;
  }
}
