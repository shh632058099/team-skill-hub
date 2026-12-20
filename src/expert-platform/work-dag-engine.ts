import type { WorkItemRecord, WorkOrchestrationStore } from "./work-orchestration-store.js";
import { sourceEventResourceIdentity, type DagGraph, type DagKind, type DagNode } from "./work-dag.js";
import { workflowOnlyDagPolicyContext, type WorkDagPolicyContext } from "./work-dag-policy-context.js";
import type { DagNodeResult, WorkDagNodeExecutionRecord, WorkDagProposalRecord } from "./work-dag-runtime.js";
import { WorkDagSeedPlanner } from "./work-dag-planners.js";
import { selectRecentPlannerAgentHandoffs, type PlannerAgentHandoff } from "./agent-semantic-handoff.js";
import {
  BUILTIN_GUIDANCE,
  buildPlannerGuidanceSnapshot,
  emptyGuidanceSelection,
  validateDeterministicSopFallbackGraph,
  validatePlannerGuidanceSelection,
  type PlannerGuidanceEntry,
  type PlannerGuidanceSnapshot,
  type PlannerGuidanceSelection,
} from "./work-dag-playbooks.js";

export interface WorkDagPlannerContext {
  work: Pick<
    WorkItemRecord,
    | "workItemId"
    | "title"
    | "status"
    | "workflowId"
    | "workflowVersion"
    | "currentSubjectRevision"
    | "repositoryId"
    | "activeWorkAttemptId"
  > & {
    sourceEventResource: string | null;
  };
  workflow: ReturnType<WorkOrchestrationStore["getWorkflow"]>;
  requirementSnapshot: ReturnType<WorkOrchestrationStore["getRequirementSnapshot"]>;
  policyContext: WorkDagPolicyContext;
  runtime: ReturnType<WorkOrchestrationStore["getDagContext"]>;
  frozen: ReturnType<WorkOrchestrationStore["getDagPlannerInput"]>["frozen"];
  frozenDigest: string;
  digest: string;
  currentGraph: DagGraph | null;
  obligations: ReturnType<WorkOrchestrationStore["getEffectiveDagObligations"]>;
  executions: ReturnType<WorkOrchestrationStore["listDagExecutions"]>;
  handoffs?: PlannerAgentHandoff[];
  guidance?: PlannerGuidanceSnapshot;
  facts: ReturnType<WorkOrchestrationStore["listDagFacts"]>;
  evidence: ReturnType<WorkOrchestrationStore["listDagEvidence"]>;
  artifacts: ReturnType<WorkOrchestrationStore["listDagArtifacts"]>;
}

export interface WorkDagPlannerRepairFeedback {
  stage: "model_output" | "policy_validation";
  failureCodes: readonly string[];
}

export interface WorkDagPlanner {
  identity: string;
  version: string;
  propose(input: WorkDagPlannerContext, reasonCode: string, signal?: AbortSignal): Promise<DagGraph>;
  proposeWithGuidance?(
    input: WorkDagPlannerContext,
    reasonCode: string,
    signal?: AbortSignal,
  ): Promise<{ graph: DagGraph; selection: PlannerGuidanceSelection }>;
  repairWithGuidance?(
    input: WorkDagPlannerContext,
    reasonCode: string,
    feedback: WorkDagPlannerRepairFeedback,
    signal?: AbortSignal,
  ): Promise<{ graph: DagGraph; selection: PlannerGuidanceSelection }>;
}

export interface WorkDagPlannerFactory {
  create(input: {
    work: WorkItemRecord;
    workflow: ReturnType<WorkOrchestrationStore["getWorkflow"]>;
    policyContext: WorkDagPolicyContext;
  }): WorkDagPlanner;
}

function boundedErrorCode(error: unknown): string {
  if (!(error instanceof Error)) return "PLANNER_FAILED";
  const code = error.message.trim().split(/[:\s]/, 1)[0] ?? "";
  return /^[A-Z0-9_]{1,80}$/.test(code) ? code : "PLANNER_FAILED";
}

function plannerOutputDiagnostics(
  error: unknown,
):
  | { stage: "json_parse" | "graph_shape" | "graph_validation"; outputDigest: string; outputPreview: string }
  | undefined {
  if (!(error instanceof Error) || error.message !== "PLANNER_OUTPUT_INVALID") return undefined;
  const candidate = error as Error & {
    stage?: unknown;
    outputDigest?: unknown;
    outputPreview?: unknown;
  };
  if (
    (candidate.stage !== "json_parse" && candidate.stage !== "graph_shape" && candidate.stage !== "graph_validation") ||
    typeof candidate.outputDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(candidate.outputDigest) ||
    typeof candidate.outputPreview !== "string" ||
    Buffer.byteLength(candidate.outputPreview, "utf8") > 500
  ) {
    return undefined;
  }
  return {
    stage: candidate.stage,
    outputDigest: candidate.outputDigest,
    outputPreview: candidate.outputPreview,
  };
}

function canRepairRejectedProposal(codes: readonly string[]): boolean {
  if (codes.length === 0) return false;
  const nonRepairable = new Set([
    "PLAN_STALE_INPUT",
    "PLAN_POLICY_CONTEXT_DRIFT",
    "PLAN_RUNNING_NODE_SUPERSESSION",
    "PLAN_DYNAMIC_DAG_NOT_ENABLED",
  ]);
  return !codes.some((code) => nonRepairable.has(code));
}

function fallbackGuidanceSelection(
  snapshot: PlannerGuidanceSnapshot,
  input: WorkDagPlannerContext,
  reasonCode: string,
): PlannerGuidanceSelection {
  const resourceCount = Object.keys(input.policyContext.resourcePolicies ?? {}).length;
  const changeMode = input.workflow.definition.change?.mode;
  const normalizedReason = reasonCode.toLowerCase();
  const workflowId = input.workflow.workflowId.toLowerCase();
  const sopId =
    resourceCount > 1
      ? "cross-repository"
      : ["bug-fix", "build-fix", "review-fix-verify"].includes(workflowId) ||
          /rework|repair|verification|failure/.test(normalizedReason)
        ? "bug-fix"
        : changeMode === "code_change" || changeMode === "conditional_code_change"
          ? "feature-change"
          : null;
  if (!sopId) return emptyGuidanceSelection();
  const sop = snapshot.entries.find((entry) => entry.kind === "sop" && entry.ref.id === sopId);
  if (!sop) return emptyGuidanceSelection();
  const available = new Set(snapshot.entries.filter((entry) => entry.kind === "playbook").map((entry) => entry.ref.id));
  return {
    playbooks: sop.playbooks.filter((reference) => available.has(reference.id)),
    sops: [sop.ref],
  };
}

export interface WorkDagPolicyContextProvider {
  resolve(work: WorkItemRecord, workflow: ReturnType<WorkOrchestrationStore["getWorkflow"]>): WorkDagPolicyContext;
}

export class WorkDagPlannerCoordinator {
  constructor(
    private readonly store: WorkOrchestrationStore,
    private readonly planner: WorkDagPlanner | WorkDagPlannerFactory,
    private readonly plannerTimeoutMs = 30_000,
    private readonly policyContextProvider?: WorkDagPolicyContextProvider,
    private readonly guidanceCatalog: readonly PlannerGuidanceEntry[] = BUILTIN_GUIDANCE,
  ) {
    if (!Number.isSafeInteger(plannerTimeoutMs) || plannerTimeoutMs < 1 || plannerTimeoutMs > 10 * 60_000) {
      throw new Error("INVALID_PLANNER_TIMEOUT");
    }
  }
  async replan(
    workItemId: string,
    principalId: string,
    scope: string,
    reasonCode: string,
    now = Date.now(),
  ): Promise<WorkDagProposalRecord | null> {
    let work = this.store.getWork(workItemId, principalId, scope);
    let workflow = this.store.getWorkflow(work.workflowId, work.workflowVersion);
    let requirementSnapshot = this.store.getRequirementSnapshot(workItemId, work.currentRequirementRevision);
    let policyContext =
      this.policyContextProvider?.resolve(work, workflow) ??
      workflowOnlyDagPolicyContext(workflow.workflowId, workflow.version, workflow.definition);

    if (
      policyContext.digest !== requirementSnapshot.policyContextDigest &&
      (!work.activeWorkAttemptId || !requirementSnapshot.policyContextDigest)
    ) {
      const bound = this.store.bindRequirementPolicyContext(
        workItemId,
        principalId,
        scope,
        work.stateRevision,
        work.currentRequirementRevision,
        policyContext,
        now,
      );
      work = bound.work;
      requirementSnapshot = bound.snapshot;
      workflow = this.store.getWorkflow(work.workflowId, work.workflowVersion);
      policyContext =
        this.policyContextProvider?.resolve(work, workflow) ??
        workflowOnlyDagPolicyContext(workflow.workflowId, workflow.version, workflow.definition);
    }

    const input = this.store.getDagPlannerInput(workItemId);
    const executions = this.store.listDagExecutions(workItemId);
    const handoffs = selectRecentPlannerAgentHandoffs(executions, {
      workItemId: work.workItemId,
      dagRevision: work.currentDagRevision,
      subjectRevision: work.currentSubjectRevision,
    });
    const plannerExecutions = executions.map((execution) => {
      if (!execution.result?.handoff) return execution;
      const fallback = execution.result.handoff.source === "natural_language_fallback";
      return {
        ...execution,
        result: {
          ...execution.result,
          // The bounded fallback body is carried in `handoffs`; omit the duplicate
          // full summary from this execution projection to keep Planner context bounded.
          ...(fallback ? { summary: undefined } : {}),
          handoff: undefined,
        },
      };
    });
    const context: WorkDagPlannerContext = {
      work: {
        workItemId: work.workItemId,
        title: work.title,
        status: work.status,
        workflowId: work.workflowId,
        workflowVersion: work.workflowVersion,
        currentSubjectRevision: work.currentSubjectRevision,
        repositoryId: work.repositoryId,
        activeWorkAttemptId: work.activeWorkAttemptId,
        sourceEventResource:
          work.sourceScope && work.sourceRef
            ? sourceEventResourceIdentity(work.workItemId, work.sourceType, work.sourceScope, work.sourceRef)
            : null,
      },
      frozen: input.frozen,
      workflow,
      requirementSnapshot,
      policyContext,
      runtime: this.store.getDagContext(workItemId),
      frozenDigest: input.digest,
      digest: input.digest,
      currentGraph: input.currentGraph,
      obligations: this.store.getEffectiveDagObligations(workItemId),
      executions: plannerExecutions,
      handoffs,
      facts: this.store.listDagFacts(workItemId),
      evidence: this.store.listDagEvidence(workItemId),
      artifacts: this.store.listDagArtifacts(workItemId),
    };

    let guidance: PlannerGuidanceSnapshot;
    let planner: WorkDagPlanner | undefined;
    try {
      planner = "create" in this.planner ? this.planner.create({ work, workflow, policyContext }) : this.planner;
      guidance = buildPlannerGuidanceSnapshot(this.guidanceCatalog, {
        repository: policyContext.repository?.repositoryId,
        expert: policyContext.deployment?.expertId,
      });
      context.guidance = structuredClone(guidance);
    } catch (error) {
      this.store.recordDagPlannerFailure(
        workItemId,
        planner?.identity ?? "unresolved",
        planner?.version ?? "unresolved",
        reasonCode,
        input.digest,
        boundedErrorCode(error),
        now,
        plannerOutputDiagnostics(error),
      );
      return null;
    }

    const callBounded = async <T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      const controller = new AbortController();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const timedOut = new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            controller.abort();
            reject(new Error("PLANNER_TIMEOUT"));
          }, this.plannerTimeoutMs);
        });
        return await Promise.race([operation(controller.signal), timedOut]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    };
    const pendingPlannerFailures: unknown[] = [];
    const recordFailure = (error: unknown) => {
      pendingPlannerFailures.push(error);
    };
    const persistFailures = () => {
      for (const error of pendingPlannerFailures) {
        this.store.recordDagPlannerFailure(
          workItemId,
          planner!.identity,
          planner!.version,
          reasonCode,
          input.digest,
          boundedErrorCode(error),
          Date.now(),
          plannerOutputDiagnostics(error),
        );
      }
      pendingPlannerFailures.length = 0;
    };
    const submit = (
      proposal: { graph: DagGraph; selection: PlannerGuidanceSelection },
      plannerIdentity = planner!.identity,
      plannerVersion = planner!.version,
    ): WorkDagProposalRecord => {
      validatePlannerGuidanceSelection(guidance, proposal.selection);
      return this.store.submitDagProposal(
        {
          workItemId,
          principalId,
          scope,
          expectedWorkRevision: input.frozen.workRevision,
          expectedDagRevision: input.frozen.dagRevision,
          expectedRequirementRevision: input.frozen.requirementRevision,
          attemptId: work.activeWorkAttemptId,
          plannerIdentity,
          plannerVersion,
          plannerInputDigest: input.digest,
          reasonCode,
          graph: proposal.graph,
          policyContext,
          guidance: { snapshot: guidance, selection: proposal.selection },
        },
        now,
      );
    };
    const invokeInitial = (signal: AbortSignal) =>
      planner!.proposeWithGuidance
        ? planner!.proposeWithGuidance(context, reasonCode, signal)
        : planner!
            .propose(context, reasonCode, signal)
            .then((graph) => ({ graph, selection: emptyGuidanceSelection() }));

    let repairFeedback: WorkDagPlannerRepairFeedback | null = null;
    let first: { graph: DagGraph; selection: PlannerGuidanceSelection } | null = null;
    try {
      first = await callBounded(invokeInitial);
    } catch (error) {
      recordFailure(error);
      const outputDiagnostics = plannerOutputDiagnostics(error);
      if (outputDiagnostics) {
        repairFeedback = {
          stage: "model_output",
          failureCodes: ["PLANNER_OUTPUT_" + outputDiagnostics.stage.toUpperCase()],
        };
      } else if (error instanceof Error && error.message === "INVALID_GUIDANCE_SELECTION") {
        repairFeedback = { stage: "model_output", failureCodes: ["INVALID_GUIDANCE_SELECTION"] };
      } else {
        persistFailures();
        return null;
      }
    }

    if (first) {
      try {
        const initialProposal = submit(first);
        if (initialProposal.status !== "rejected") return initialProposal;
        if (!canRepairRejectedProposal(initialProposal.decisionCodes)) return initialProposal;
        repairFeedback = { stage: "policy_validation", failureCodes: initialProposal.decisionCodes.slice(0, 32) };
      } catch (error) {
        recordFailure(error);
        const outputDiagnostics = plannerOutputDiagnostics(error);
        if (!outputDiagnostics) {
          persistFailures();
          return null;
        }
        repairFeedback = {
          stage: "model_output",
          failureCodes: ["PLANNER_OUTPUT_" + outputDiagnostics.stage.toUpperCase()],
        };
      }
    }

    if (repairFeedback && planner.repairWithGuidance) {
      if (this.store.getDagPlannerInput(workItemId).digest !== input.digest) return null;
      try {
        const repaired = await callBounded((signal) =>
          planner!.repairWithGuidance!(context, reasonCode, repairFeedback!, signal),
        );
        const repairedProposal = submit(repaired, planner.identity, planner.version + "+repair-1");
        if (repairedProposal.status !== "rejected") {
          if (repairedProposal.status === "accepted" || repairedProposal.status === "noop") {
            this.store.recordDagPlannerRecovery(
              workItemId,
              "repair",
              planner.identity,
              planner.version + "+repair-1",
              repairFeedback.failureCodes,
              now,
            );
          }
          return repairedProposal;
        }
        if (!canRepairRejectedProposal(repairedProposal.decisionCodes)) {
          persistFailures();
          return repairedProposal;
        }
      } catch (error) {
        recordFailure(error);
      }
    }

    // The deterministic seed planner is the final recovery path after one strict
    // model repair attempt. It still goes through the same durable validator/CAS.
    if (this.store.getDagPlannerInput(workItemId).digest !== input.digest) return null;
    const fallbackPlanner = new WorkDagSeedPlanner();
    const fallbackGraph = await fallbackPlanner.propose(context, reasonCode);
    let fallbackSelection = fallbackGuidanceSelection(guidance, context, reasonCode);
    let fallbackSop = fallbackSelection.sops[0]?.id;
    if (fallbackSop) {
      try {
        validateDeterministicSopFallbackGraph(fallbackGraph, fallbackSop);
      } catch {
        // Do not claim a fixed SOP if the generic policy seed graph does not
        // conform to its declared phases. Keep only the seed fallback identity.
        fallbackSop = undefined;
        fallbackSelection = emptyGuidanceSelection();
      }
    }
    const fallbackProposal = submit(
      { graph: fallbackGraph, selection: fallbackSelection },
      fallbackSop ? "team-skill-hub-sop-fallback:" + fallbackSop : "team-skill-hub-seed-fallback",
      fallbackPlanner.version,
    );
    if (fallbackProposal.status === "rejected") {
      persistFailures();
    } else if (fallbackProposal.status === "accepted" || fallbackProposal.status === "noop") {
      this.store.recordDagPlannerRecovery(
        workItemId,
        fallbackSop ? "sop_fallback" : "seed_fallback",
        fallbackProposal.plannerIdentity,
        fallbackProposal.plannerVersion,
        repairFeedback?.failureCodes ?? ["PLANNER_OUTPUT_INVALID"],
        now,
      );
    }
    return fallbackProposal;
  }
}

export interface WorkDagExecutionContext {
  work: WorkItemRecord;
  node: DagNode;
  execution: WorkDagNodeExecutionRecord;
  dagRevision: number;
  signal: AbortSignal;
}

export interface DagDeferredExecution {
  kind: "deferred";
  externalRef: string;
}

export interface WorkDagExecutorAdapter {
  kind: DagKind;
  capability?: string;
  correlationRef?(context: WorkDagExecutionContext): string | null;
  canReconcile?(node: DagNode): boolean;
  execute(context: WorkDagExecutionContext): Promise<DagNodeResult | DagDeferredExecution>;
  reconcile?(context: WorkDagExecutionContext): Promise<DagNodeResult | null>;
}

export class DagExternalOutcomeUnknownError extends Error {
  constructor(readonly externalRef: string) {
    super("DAG_EXTERNAL_OUTCOME_UNKNOWN");
    this.name = "DagExternalOutcomeUnknownError";
  }
}

function safeExecutionFailure(error: unknown): string {
  if (!(error instanceof Error)) return "EXECUTION_FAILED";
  const code = error.message.trim().split(/[:\s]/, 1)[0] ?? "";
  return /^[A-Z0-9_]{1,80}$/.test(code) ? code : "EXECUTION_FAILED";
}

function isDeferredExecution(result: DagNodeResult | DagDeferredExecution): result is DagDeferredExecution {
  return "kind" in result && result.kind === "deferred";
}

export interface ReadyDagNodeCandidate {
  nodeId: string;
  resourceIdentity: string | null;
  createdAt: number;
}

export interface DagResourceObservation {
  resourceIdentity: string | null;
  state: string;
  startedAt: number | null;
  updatedAt: number;
}

/** Stable preference for older pending generations and less-busy resources. */
export function orderReadyDagNodes(
  ready: readonly ReadyDagNodeCandidate[],
  observations: readonly DagResourceObservation[],
): string[] {
  const resources = new Map<string, { active: number; lastDispatchedAt: number }>();
  for (const observation of observations) {
    if (!observation.resourceIdentity) continue;
    const metric = resources.get(observation.resourceIdentity) ?? { active: 0, lastDispatchedAt: 0 };
    if (["running", "claimed", "external_outcome_unknown"].includes(observation.state)) metric.active++;
    if (observation.startedAt !== null && Number.isSafeInteger(observation.startedAt)) {
      metric.lastDispatchedAt = Math.max(metric.lastDispatchedAt, observation.startedAt);
    }
    resources.set(observation.resourceIdentity, metric);
  }
  return ready
    .map((candidate, index) => ({ candidate, index }))
    .sort((left, right) => {
      const a = left.candidate,
        b = right.candidate;
      const age = a.createdAt - b.createdAt;
      if (age !== 0) return age;
      const aMetric = resources.get(a.resourceIdentity ?? "") ?? { active: 0, lastDispatchedAt: 0 };
      const bMetric = resources.get(b.resourceIdentity ?? "") ?? { active: 0, lastDispatchedAt: 0 };
      return (
        aMetric.active - bMetric.active ||
        aMetric.lastDispatchedAt - bMetric.lastDispatchedAt ||
        left.index - right.index
      );
    })
    .map((item) => item.candidate.nodeId);
}

function latestCurrentExecutions(
  nodes: readonly DagNode[],
  executions: readonly WorkDagNodeExecutionRecord[],
): Map<string, WorkDagNodeExecutionRecord> {
  const nodeIds = new Set(nodes.map((node) => node.id));
  const latest = new Map<string, WorkDagNodeExecutionRecord>();
  for (const execution of executions) {
    if (!nodeIds.has(execution.nodeId)) continue;
    const prior = latest.get(execution.nodeId);
    if (!prior || prior.generation < execution.generation) latest.set(execution.nodeId, execution);
  }
  return latest;
}

export class WorkDagScheduler {
  constructor(
    private readonly store: WorkOrchestrationStore,
    private readonly adapters: readonly WorkDagExecutorAdapter[],
    private readonly claimLeaseMs = 30_000,
  ) {}

  private adapterFor(node: DagNode): WorkDagExecutorAdapter | undefined {
    return this.adapters.find(
      (adapter) =>
        adapter.kind === node.kind && (adapter.capability === undefined || adapter.capability === node.capability),
    );
  }

  private adapterCanReconcile(adapter: WorkDagExecutorAdapter | undefined, node: DagNode): boolean {
    return Boolean(adapter?.reconcile) && (adapter?.canReconcile?.(node) ?? true);
  }

  /**
   * Reorder only eligible positions: blocked, unplanned and non-ready items
   * remain at their original slots. Groups use resolved deployment identity,
   * falling back to tenant scope when no attempt has pinned one.
   */
  orderReconciliationWorkIds(workItemIds: readonly string[], now = Date.now()): string[] {
    const eligible: Array<{
      index: number;
      workItemId: string;
      group: string;
      effectivePriority: number;
      createdAt: number;
      activeLoad: number;
      lastDispatchedAt: number;
    }> = [];
    const groups = new Map<string, { firstIndex: number; activeLoad: number; lastDispatchedAt: number }>();
    for (let index = 0; index < workItemIds.length; index++) {
      const workItemId = workItemIds[index]!;
      try {
        const work = this.store.getWorkInternal(workItemId);
        if (
          work.currentDagRevision < 1 ||
          ["blocked", "waiting_review", "completed", "failed", "cancelled"].includes(work.status)
        )
          continue;
        const revision = this.store.getDagRevision(workItemId, work.currentDagRevision);
        const latest = latestCurrentExecutions(revision.graph.nodes, this.store.listDagExecutions(workItemId));
        const evaluation = this.store.evaluateDagCompletion(workItemId);
        const needsReconciliation =
          evaluation.readyNodeIds.length > 0 ||
          [...latest.values()].some((execution) =>
            ["claimed", "running", "external_outcome_unknown"].includes(execution.state),
          );
        if (!needsReconciliation) continue;
        const activeLoad = [...latest.values()].filter((execution) =>
          ["claimed", "running", "external_outcome_unknown"].includes(execution.state),
        ).length;
        const lastDispatchedAt = [...latest.values()].reduce(
          (value, execution) => (execution.startedAt === null ? value : Math.max(value, execution.startedAt)),
          0,
        );
        const attempt = this.store.getActiveAttempt(workItemId);
        const group = attempt?.deploymentId ? "deployment:" + attempt.deploymentId : "tenant:" + work.scope;
        const prior = groups.get(group);
        if (prior) {
          prior.activeLoad += activeLoad;
          prior.lastDispatchedAt = Math.max(prior.lastDispatchedAt, lastDispatchedAt);
        } else {
          groups.set(group, { firstIndex: index, activeLoad, lastDispatchedAt });
        }
        // Priority is capped at 100; each full waiting minute adds one point.
        // The effective score is also capped, so old low-priority work eventually
        // ties the highest priority and FIFO breaks the tie.
        const basePriority = Math.min(100, Math.max(0, Math.floor(Number(work.priority ?? 0))));
        const ageBonus = Math.min(100, Math.floor(Math.max(0, now - work.createdAt) / 60_000));
        eligible.push({
          index,
          workItemId,
          group,
          effectivePriority: Math.min(100, basePriority + ageBonus),
          createdAt: work.createdAt,
          activeLoad,
          lastDispatchedAt,
        });
      } catch {
        // Preserve the slot when a candidate cannot be safely inspected.
      }
    }
    const grouped = new Map<string, typeof eligible>();
    for (const item of eligible) {
      const items = grouped.get(item.group) ?? [];
      items.push(item);
      grouped.set(item.group, items);
    }
    const orderedGroups = [...grouped.entries()].sort((a, b) => {
      const left = groups.get(a[0])!,
        right = groups.get(b[0])!;
      return (
        left.activeLoad - right.activeLoad ||
        left.lastDispatchedAt - right.lastDispatchedAt ||
        left.firstIndex - right.firstIndex
      );
    });
    for (const [, items] of orderedGroups) {
      items.sort(
        (a, b) =>
          b.effectivePriority - a.effectivePriority ||
          a.createdAt - b.createdAt ||
          a.workItemId.localeCompare(b.workItemId),
      );
    }
    const orderedEligible: string[] = [];
    for (let round = 0; orderedGroups.some(([, items]) => round < items.length); round++) {
      for (const [, items] of orderedGroups) {
        const item = items[round];
        if (item) orderedEligible.push(item.workItemId);
      }
    }
    const result = [...workItemIds];
    let next = 0;
    for (const item of eligible.sort((a, b) => a.index - b.index)) {
      result[item.index] = orderedEligible[next++] ?? item.workItemId;
    }
    return result;
  }

  async runOne(
    workItemId: string,
    principalId: string,
    scope: string,
    ownerId: string,
    now = Date.now(),
    signal = new AbortController().signal,
    preferredNodeId?: string,
  ): Promise<boolean> {
    const work = this.store.getWork(workItemId, principalId, scope);
    if (work.currentDagRevision < 1 || ["completed", "failed", "cancelled", "blocked"].includes(work.status)) {
      return false;
    }
    const evaluation = this.store.evaluateDagCompletion(workItemId);
    if (preferredNodeId && !evaluation.readyNodeIds.includes(preferredNodeId)) return false;
    const revision = this.store.getDagRevision(workItemId, work.currentDagRevision);
    const latest = latestCurrentExecutions(revision.graph.nodes, this.store.listDagExecutions(workItemId));
    const readyCandidates = evaluation.readyNodeIds.flatMap((nodeId) => {
      const node = revision.graph.nodes.find((candidate) => candidate.id === nodeId);
      if (!node || !this.adapterFor(node)) return [];
      const execution = latest.get(nodeId);
      return [
        {
          nodeId,
          resourceIdentity: execution?.resourceIdentity ?? node.resource,
          createdAt: execution?.createdAt ?? work.createdAt,
        },
      ];
    });
    if (!preferredNodeId && !readyCandidates.length && evaluation.readyNodeIds.length) {
      throw new Error("DAG_EXECUTOR_NOT_FOUND");
    }
    const orderedReady = orderReadyDagNodes(readyCandidates, [...latest.values()]);
    const nodeId = preferredNodeId ?? orderedReady[0];
    if (!nodeId || !evaluation.readyNodeIds.includes(nodeId)) return false;
    const node = revision.graph.nodes.find((candidate) => candidate.id === nodeId);
    if (!node) throw new Error("DAG_NODE_NOT_FOUND");
    const adapter = this.adapterFor(node);
    if (!adapter) throw new Error("DAG_EXECUTOR_NOT_FOUND");

    const claimed = this.store.claimDagNode(
      workItemId,
      principalId,
      scope,
      nodeId,
      ownerId,
      work.stateRevision,
      work.currentDagRevision,
      now,
      this.claimLeaseMs,
    );
    let claimedWithCorrelation = claimed;
    const claimedContext: WorkDagExecutionContext = {
      work: this.store.getWork(workItemId, principalId, scope),
      node,
      execution: claimedWithCorrelation,
      dagRevision: work.currentDagRevision,
      signal,
    };
    const correlationRef = adapter.correlationRef?.(claimedContext) ?? null;
    if (correlationRef) {
      claimedWithCorrelation = this.store.setDagExecutionExternalRef(
        claimedWithCorrelation.nodeExecutionId,
        ownerId,
        claimedWithCorrelation.fence,
        correlationRef,
        now,
      );
    }
    const running = this.store.startDagNodeExecution(
      claimedWithCorrelation.nodeExecutionId,
      ownerId,
      claimedWithCorrelation.fence,
      now,
    );
    const baseContext: WorkDagExecutionContext = {
      ...claimedContext,
      execution: running,
    };
    let result: DagNodeResult | DagDeferredExecution;
    try {
      result = await adapter.execute({
        ...baseContext,
        execution: running,
      });
    } catch (error) {
      result =
        error instanceof DagExternalOutcomeUnknownError
          ? {
              status: "external_outcome_unknown",
              summary: "External outcome requires reconciliation",
              externalRef: error.externalRef,
            }
          : { status: "failed", summary: safeExecutionFailure(error) };
    }
    if (isDeferredExecution(result)) {
      this.store.setDagExecutionExternalRef(
        running.nodeExecutionId,
        ownerId,
        running.fence,
        result.externalRef,
        Date.now(),
      );
      return true;
    }
    this.store.reconcileDagNodeResult(running.nodeExecutionId, ownerId, running.fence, result, Date.now());
    return true;
  }

  async recoverOne(
    workItemId: string,
    principalId: string,
    scope: string,
    ownerId: string,
    now = Date.now(),
    signal = new AbortController().signal,
  ): Promise<boolean> {
    const work = this.store.getWork(workItemId, principalId, scope);
    if (work.currentDagRevision < 1 || ["completed", "failed", "cancelled", "blocked"].includes(work.status)) {
      return false;
    }
    const revision = this.store.getDagRevision(workItemId, work.currentDagRevision);
    const executions = this.store.listDagExecutions(workItemId);
    const candidate = executions
      .filter(
        (execution) =>
          execution.state === "claimed" && revision.graph.nodes.some((node) => node.id === execution.nodeId),
      )
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!candidate) {
      const expiredRunning = executions
        .filter(
          (execution) =>
            execution.state === "running" &&
            (execution.claimLeaseUntil === null || execution.claimLeaseUntil <= now) &&
            revision.graph.nodes.some((node) => node.id === execution.nodeId),
        )
        .sort((a, b) => a.createdAt - b.createdAt);
      for (const indeterminate of expiredRunning) {
        const node = revision.graph.nodes.find((item) => item.id === indeterminate.nodeId);
        const adapter = node ? this.adapterFor(node) : undefined;
        if (indeterminate.externalRef !== null && node && this.adapterCanReconcile(adapter, node)) continue;
        this.store.markDagExecutionOutcomeUnknown(
          indeterminate.nodeExecutionId,
          indeterminate.externalRef ?? "unknown:" + indeterminate.idempotencyKey,
          "DAG_EXTERNAL_OUTCOME_UNKNOWN_AFTER_RESTART",
          now,
        );
        return true;
      }
      return false;
    }
    let claimed = this.store.claimDagExecutionForStartRecovery(
      candidate.nodeExecutionId,
      ownerId,
      now,
      this.claimLeaseMs,
    );
    if (!claimed) return false;
    const node = revision.graph.nodes.find((item) => item.id === claimed!.nodeId);
    if (!node) return false;
    const adapter = this.adapterFor(node);
    if (!adapter) throw new Error("DAG_EXECUTOR_NOT_FOUND");

    const claimedContext: WorkDagExecutionContext = {
      work: this.store.getWork(workItemId, principalId, scope),
      node,
      execution: claimed,
      dagRevision: work.currentDagRevision,
      signal,
    };
    if (claimed.externalRef === null) {
      const correlationRef = adapter.correlationRef?.(claimedContext) ?? null;
      if (correlationRef) {
        claimed = this.store.setDagExecutionExternalRef(
          claimed.nodeExecutionId,
          ownerId,
          claimed.fence,
          correlationRef,
          now,
        );
      }
    }
    const running = this.store.startDagNodeExecution(claimed.nodeExecutionId, ownerId, claimed.fence, now);
    const baseContext: WorkDagExecutionContext = {
      ...claimedContext,
      execution: running,
    };
    let result: DagNodeResult | DagDeferredExecution;
    try {
      result = await adapter.execute({ ...baseContext, execution: running });
    } catch (error) {
      result =
        error instanceof DagExternalOutcomeUnknownError
          ? {
              status: "external_outcome_unknown",
              summary: "External outcome requires reconciliation",
              externalRef: error.externalRef,
            }
          : { status: "failed", summary: safeExecutionFailure(error) };
    }
    if (isDeferredExecution(result)) {
      this.store.setDagExecutionExternalRef(
        running.nodeExecutionId,
        ownerId,
        running.fence,
        result.externalRef,
        Date.now(),
      );
      return true;
    }
    this.store.reconcileDagNodeResult(running.nodeExecutionId, ownerId, running.fence, result, Date.now());
    return true;
  }

  async reconcileOne(
    workItemId: string,
    principalId: string,
    scope: string,
    ownerId: string,
    now = Date.now(),
    signal = new AbortController().signal,
  ): Promise<boolean> {
    const work = this.store.getWork(workItemId, principalId, scope);
    if (work.currentDagRevision < 1 || ["completed", "failed", "cancelled"].includes(work.status)) return false;
    const revision = this.store.getDagRevision(workItemId, work.currentDagRevision);
    const candidates = this.store
      .listDagExecutions(workItemId)
      .filter(
        (execution) =>
          execution.state === "running" &&
          execution.externalRef !== null &&
          revision.graph.nodes.some((node) => node.id === execution.nodeId),
      )
      .sort((a, b) => a.createdAt - b.createdAt || a.nodeExecutionId.localeCompare(b.nodeExecutionId));
    for (const candidate of candidates) {
      const node = revision.graph.nodes.find((item) => item.id === candidate.nodeId);
      if (!node) continue;
      const adapter = this.adapterFor(node);
      if (!adapter || !this.adapterCanReconcile(adapter, node) || !adapter.reconcile) continue;
      const running = this.store.claimDagExecutionForReconciliation(
        candidate.nodeExecutionId,
        ownerId,
        now,
        this.claimLeaseMs,
      );
      if (!running) continue;
      const result = await adapter.reconcile({
        work,
        node,
        execution: running,
        dagRevision: work.currentDagRevision,
        signal,
      });
      if (!result) continue;
      this.store.reconcileDagNodeResult(running.nodeExecutionId, ownerId, running.fence, result, now);
      return true;
    }
    return false;
  }
}
