import { createHash } from "node:crypto";
import type {
  WorkDagOutputContract,
  WorkDagOutputConsumer as WorkDagOutputContractConsumer,
  WorkDagOutputContractSnapshot,
} from "./work-dag-output-contracts.js";

export type DagScalar = string | number | boolean | null;
export type DagPredicate =
  | { kind: "always" }
  | { kind: "resource_active" }
  | { kind: "fact"; key: string; equals: DagScalar }
  | { kind: "evidence"; type: string }
  | { kind: "artifact"; type: string }
  | { kind: "subject"; revision: string }
  | { kind: "no_blocker" }
  | { kind: "node_result"; nodeId: string; state: "succeeded" | "failed" };
export type DagTruth = boolean | "unknown";
export type DagKind =
  "agent" | "verification" | "review" | "approval" | "publication" | "change_request" | "wait" | "external_action";
export type DagState =
  "pending" | "claimed" | "running" | "succeeded" | "failed" | "cancelled" | "superseded" | "external_outcome_unknown";
export type DagWaitCondition =
  | { kind: "external_callback" }
  | { kind: "source_state"; state: "active" | "terminal" }
  | { kind: "node_succeeded"; nodeId: string }
  | { kind: "approval_recorded"; approvalScope: "work_completion" | "publish_work_branch" }
  | { kind: "change_request_merged" }
  | { kind: "pipeline_succeeded" }
  | { kind: "environment_mutation_finished"; nodeId: string };

export function isDagWaitCondition(value: unknown): value is DagWaitCondition {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const condition = value as Record<string, unknown>;
  const keys = Object.keys(condition).sort().join(",");
  switch (condition.kind) {
    case "external_callback":
    case "change_request_merged":
    case "pipeline_succeeded":
      return keys === "kind";
    case "environment_mutation_finished":
      return (
        keys === "kind,nodeId" &&
        typeof condition.nodeId === "string" &&
        condition.nodeId.length > 0 &&
        condition.nodeId.length <= 200 &&
        condition.nodeId.trim() === condition.nodeId
      );
    case "source_state":
      return keys === "kind,state" && (condition.state === "active" || condition.state === "terminal");
    case "node_succeeded":
      return (
        keys === "kind,nodeId" &&
        typeof condition.nodeId === "string" &&
        condition.nodeId.length > 0 &&
        condition.nodeId.length <= 200 &&
        condition.nodeId.trim() === condition.nodeId
      );
    case "approval_recorded":
      return (
        keys === "approvalScope,kind" &&
        (condition.approvalScope === "work_completion" || condition.approvalScope === "publish_work_branch")
      );
    default:
      return false;
  }
}
export interface DagNode {
  id: string;
  kind: DagKind;
  capability: string;
  subject: string | null;
  resource: string | null;
  mutates: boolean;
  requirements: DagPredicate[];
  timeoutMs?: number;
  waitCondition?: DagWaitCondition;
}

export function dagWaitConditionForNode(node: DagNode): DagWaitCondition | null {
  if (node.waitCondition) return node.waitCondition;
  if (node.capability === "source_active") return { kind: "source_state", state: "active" };
  if (node.capability === "source_terminal") return { kind: "source_state", state: "terminal" };
  if (node.capability === "approval_recorded:work_completion") {
    return { kind: "approval_recorded", approvalScope: "work_completion" };
  }
  if (node.capability === "approval_recorded:publish_work_branch") {
    return { kind: "approval_recorded", approvalScope: "publish_work_branch" };
  }
  if (node.capability === "change_request_merged") return { kind: "change_request_merged" };
  if (node.capability === "pipeline_succeeded") return { kind: "pipeline_succeeded" };
  if (node.capability.startsWith("environment_mutation_finished:")) {
    const nodeId = node.capability.slice("environment_mutation_finished:".length).trim();
    return nodeId ? { kind: "environment_mutation_finished", nodeId } : null;
  }
  if (node.capability.startsWith("node_succeeded:")) {
    const nodeId = node.capability.slice("node_succeeded:".length).trim();
    return nodeId ? { kind: "node_succeeded", nodeId } : null;
  }
  return null;
}
export interface DagEdge {
  from: string;
  to: string;
  predicate?: DagPredicate;
}
export interface DagGraph {
  nodes: DagNode[];
  edges: DagEdge[];
}
export interface DagExecution {
  nodeId: string;
  generation: number;
  state: DagState;
  fence: number;
  key: string;
}
export interface DagContext {
  subject: string | null;
  primaryResource?: string | null;
  resourceSubjects?: Readonly<Record<string, string>>;
  outputContracts?: WorkDagOutputContractSnapshot;
  authorizedResources?: readonly string[];
  resourceEnvironments?: Readonly<
    Record<
      string,
      {
        revision: number;
        imageRef: string | null;
        imageDigest: string | null;
        identity: string | null;
        mutationFailure?: { revision: number; errorCode: string; at: number } | null;
      }
    >
  >;
  facts: Readonly<Record<string, DagScalar>>;
  factRecords?: ReadonlyArray<{
    key: string;
    value: DagScalar;
    subject: string | null;
    resource?: string | null;
    createdAt?: number;
    factId?: string;
    sourceExecutionId?: string;
    contractVersion?: string;
    contractDigest?: string;
    requirementSemanticsDigest?: string;
    relevantPolicyDigest?: string;
    sourceKind?: "dag_execution" | "platform_compatibility" | "legacy_compatibility";
    stale?: boolean;
  }>;
  evidence: ReadonlyArray<{
    evidenceId?: string;
    type: string;
    subject: string | null;
    resource?: string | null;
    passed: boolean;
    stale: boolean;
    createdAt?: number;
    sourceExecutionId?: string;
    contractVersion?: string;
    contractDigest?: string;
    requirementSemanticsDigest?: string;
    relevantPolicyDigest?: string;
    environmentRevision?: number | null;
    environmentImageRef?: string | null;
    environmentImageDigest?: string | null;
    environmentIdentity?: string | null;
  }>;
  sourceExecutionId?: string;
  contractVersion?: string;
  contractDigest?: string;
  artifacts: ReadonlyArray<{
    type: string;
    subject: string | null;
    resource?: string | null;
    stale?: boolean;
    createdAt?: number;
    artifactId?: string;
    sourceExecutionId?: string;
    contractVersion?: string;
    contractDigest?: string;
    requirementSemanticsDigest?: string;
    relevantPolicyDigest?: string;
  }>;
  blockers: readonly string[];
  cancelled: boolean;
}
export interface DagObligation {
  id: string;
  condition: DagPredicate;
  satisfaction: DagPredicate;
  resource?: string | null;
}
const kinds = new Set<DagKind>([
  "agent",
  "verification",
  "review",
  "approval",
  "publication",
  "change_request",
  "wait",
  "external_action",
]);

export function stableDigest(value: unknown): string {
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => [k, canonical(x)]),
      );
    }
    return v;
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}

export function sourceEventResourceIdentity(
  workItemId: string,
  sourceType: string,
  sourceScope: string,
  sourceRef: string,
): string {
  const values = [workItemId, sourceType, sourceScope, sourceRef].map((value) => value.trim());
  if (values.some((value) => !value)) throw new Error("INVALID_SOURCE_EVENT_RESOURCE");
  return "source-event:" + stableDigest(values);
}

export function executionKey(workId: string, node: DagNode, generation: number): string {
  if (!Number.isSafeInteger(generation) || generation < 1) throw new Error("DAG_INVALID_GENERATION");
  return stableDigest([workId, node.id, generation, node.kind, node.capability, node.subject, node.resource]);
}

function validatePredicate(p: DagPredicate, ids: Set<string>): void {
  if (!p || typeof p !== "object") throw new Error("DAG_INVALID_PREDICATE");
  const nonempty = (v: unknown) => typeof v === "string" && v.length > 0;
  switch (p.kind) {
    case "always":
    case "resource_active":
    case "no_blocker":
      return;
    case "fact":
      if (
        nonempty(p.key) &&
        (p.equals === null ||
          typeof p.equals === "string" ||
          typeof p.equals === "boolean" ||
          (typeof p.equals === "number" && Number.isFinite(p.equals)))
      )
        return;
      break;
    case "evidence":
    case "artifact":
      if (nonempty(p.type)) return;
      break;
    case "subject":
      if (nonempty(p.revision)) return;
      break;
    case "node_result":
      if (ids.has(p.nodeId) && (p.state === "succeeded" || p.state === "failed")) return;
      break;
  }
  throw new Error("DAG_INVALID_PREDICATE");
}

export function validateGraph(graph: DagGraph): void {
  if (
    !Array.isArray(graph.nodes) ||
    !Array.isArray(graph.edges) ||
    graph.nodes.length > 1000 ||
    graph.edges.length > 10000
  )
    throw new Error("DAG_INVALID_SIZE");
  const ids = new Set<string>();
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const n of graph.nodes) {
    if (
      !n.id ||
      typeof n.id !== "string" ||
      !kinds.has(n.kind) ||
      typeof n.capability !== "string" ||
      !n.capability ||
      typeof n.mutates !== "boolean" ||
      !Array.isArray(n.requirements) ||
      (n.subject !== null && typeof n.subject !== "string") ||
      (n.resource !== null && typeof n.resource !== "string") ||
      (n.mutates && !n.resource) ||
      (n.timeoutMs !== undefined && (!Number.isSafeInteger(n.timeoutMs) || n.timeoutMs <= 0))
    )
      throw new Error("DAG_INVALID_NODE");
    if (ids.has(n.id)) throw new Error("DAG_DUPLICATE_NODE");
    ids.add(n.id);
    incoming.set(n.id, 0);
    outgoing.set(n.id, []);
  }
  for (const n of graph.nodes) {
    for (const p of n.requirements) validatePredicate(p, ids);
    if (n.waitCondition !== undefined && !isDagWaitCondition(n.waitCondition)) {
      throw new Error("DAG_INVALID_WAIT_CONDITION");
    }
    const waitCondition = dagWaitConditionForNode(n);
    if (waitCondition !== null) {
      if (n.kind !== "wait") throw new Error("DAG_INVALID_WAIT_CONDITION");
      const condition = waitCondition;
      if (condition.kind === "source_state") {
        if (condition.state !== "active" && condition.state !== "terminal")
          throw new Error("DAG_INVALID_WAIT_CONDITION");
      } else if (condition.kind === "node_succeeded") {
        if (!condition.nodeId || condition.nodeId === n.id || !ids.has(condition.nodeId)) {
          throw new Error("DAG_INVALID_WAIT_CONDITION");
        }
        incoming.set(n.id, incoming.get(n.id)! + 1);
        outgoing.get(condition.nodeId)!.push(n.id);
      } else if (condition.kind === "environment_mutation_finished") {
        const target = graph.nodes.find((candidate) => candidate.id === condition.nodeId);
        if (
          !target ||
          target.id === n.id ||
          target.kind !== "agent" ||
          !target.mutates ||
          n.mutates ||
          !n.resource ||
          target.resource !== n.resource ||
          target.subject !== n.subject
        ) {
          throw new Error("DAG_INVALID_WAIT_CONDITION");
        }
      } else if (condition.kind === "approval_recorded") {
        if (condition.approvalScope !== "work_completion" && condition.approvalScope !== "publish_work_branch") {
          throw new Error("DAG_INVALID_WAIT_CONDITION");
        }
      } else if (condition.kind === "pipeline_succeeded") {
        const predecessors = graph.edges
          .filter((edge) => edge.to === n.id)
          .flatMap((edge) => {
            const candidate = graph.nodes.find((item) => item.id === edge.from);
            return candidate?.kind === "publication" ? [candidate] : [];
          });
        if (
          n.mutates ||
          !n.resource ||
          !n.subject ||
          predecessors.length !== 1 ||
          predecessors[0]!.capability !== "push" ||
          predecessors[0]!.resource !== n.resource ||
          predecessors[0]!.subject !== n.subject
        ) {
          throw new Error("DAG_INVALID_WAIT_CONDITION");
        }
      } else if (condition.kind === "change_request_merged") {
        const predecessors = graph.edges
          .filter((edge) => edge.to === n.id)
          .flatMap((edge) => {
            const candidate = graph.nodes.find((item) => item.id === edge.from);
            return candidate?.kind === "change_request" ? [candidate] : [];
          });
        if (
          n.mutates ||
          !n.resource ||
          !n.subject ||
          predecessors.length !== 1 ||
          predecessors[0]!.capability !== "create" ||
          predecessors[0]!.resource !== n.resource ||
          predecessors[0]!.subject !== n.subject
        ) {
          throw new Error("DAG_INVALID_WAIT_CONDITION");
        }
      } else if (condition.kind !== "external_callback") {
        throw new Error("DAG_INVALID_WAIT_CONDITION");
      }
    }
  }
  const seen = new Set<string>();
  for (const e of graph.edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) throw new Error("DAG_INVALID_ENDPOINT");
    const key = JSON.stringify([e.from, e.to]);
    if (seen.has(key)) throw new Error("DAG_DUPLICATE_EDGE");
    seen.add(key);
    if (e.predicate !== undefined) validatePredicate(e.predicate, ids);
    incoming.set(e.to, incoming.get(e.to)! + 1);
    outgoing.get(e.from)!.push(e.to);
  }
  const queue = [...ids].filter((id) => incoming.get(id) === 0);
  for (let i = 0; i < queue.length; i++) {
    for (const child of outgoing.get(queue[i]!)!) {
      const degree = incoming.get(child)! - 1;
      incoming.set(child, degree);
      if (!degree) queue.push(child);
    }
  }
  if (queue.length !== ids.size) throw new Error("DAG_CYCLE");
}

function latestExecutions(executions: readonly DagExecution[]): Map<string, DagExecution> {
  const result = new Map<string, DagExecution>();
  for (const e of executions) {
    const old = result.get(e.nodeId);
    if (!old || old.generation < e.generation) result.set(e.nodeId, e);
  }
  return result;
}

export function canonicalResourceIdentity(resource?: string | null, primaryResource?: string | null): string | null {
  if (resource === "workspace") return primaryResource ?? null;
  return resource ?? null;
}

export function subjectForResource(context: DagContext, resource?: string | null): string | null {
  const canonical = canonicalResourceIdentity(resource, context.primaryResource);
  if (canonical && context.resourceSubjects && Object.hasOwn(context.resourceSubjects, canonical)) {
    return context.resourceSubjects[canonical] ?? null;
  }
  if (canonical?.startsWith("repo:")) {
    if (canonical !== context.primaryResource) return null;
    // Once resource-specific subjects exist, the Work subject may be a composite
    // digest. Never reuse that aggregate digest as the primary repository subject.
    if (Object.keys(context.resourceSubjects ?? {}).length > 0) return null;
    return context.subject;
  }
  return context.subject;
}

function contractForPredicate(
  predicate: DagPredicate,
  contracts: WorkDagOutputContractSnapshot,
): WorkDagOutputContract | null {
  switch (predicate.kind) {
    case "fact":
      return contracts.facts[predicate.key] ?? null;
    case "evidence":
      return contracts.evidence[predicate.type] ?? null;
    case "artifact":
      return contracts.artifacts[predicate.type] ?? null;
    default:
      return null;
  }
}

function contractAllowsConsumer(contract: WorkDagOutputContract, consumer: WorkDagOutputContractConsumer): boolean {
  return (
    contract.consumers.includes(consumer) && (consumer !== "requirement_satisfaction" || contract.maySatisfyRequirement)
  );
}

function contractValueMatches(contract: WorkDagOutputContract, value: DagScalar): boolean {
  switch (contract.valueType) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

function outputRecordScopeMatches(
  contract: WorkDagOutputContract,
  record: {
    subject: string | null;
    resource?: string | null;
    sourceExecutionId?: string;
    contractVersion?: string;
    contractDigest?: string;
  },
  context: DagContext,
  resource?: string | null,
): boolean {
  if (
    !record.sourceExecutionId ||
    !context.outputContracts ||
    record.contractVersion !== context.outputContracts.version
  ) {
    return false;
  }
  // The store validates the immutable source snapshot digest and compares the
  // compatibility digest before projecting stale=false. Exact digests also
  // encode producer/consumer sets, which may legitimately change after replan.
  const targetResource = canonicalResourceIdentity(resource, context.primaryResource);
  const recordResource = canonicalResourceIdentity(record.resource, context.primaryResource);
  const targetSubject = subjectForResource(context, resource);
  const workspaceOnly =
    resource === "workspace" &&
    context.primaryResource === null &&
    !(context.authorizedResources ?? Object.keys(context.resourceSubjects ?? {})).some((item) =>
      item.startsWith("repo:"),
    ) &&
    recordResource === null;

  switch (contract.scope) {
    case "global":
      if (recordResource !== null) return false;
      break;
    case "work":
    case "attempt":
      if (targetResource !== null || recordResource !== null) return false;
      break;
    case "resource": {
      if (targetResource === null || recordResource !== targetResource) {
        if (!workspaceOnly) return false;
      }
      break;
    }
    case "execution":
    case "event":
      if (
        (contract.requiresResourceBinding === true ||
          (contract.scope === "event" && contract.requiresResourceBinding !== false)) &&
        (targetResource === null || recordResource !== targetResource)
      ) {
        return false;
      }
      if (!record.sourceExecutionId) return false;
      break;
  }

  switch (contract.validity.subject) {
    case "none":
      // The output does not depend on a subject revision. A producer may still
      // attach one as audit provenance; it must not make the output stale.
      return true;
    case "work_subject":
      return targetResource === null && context.subject !== null && record.subject === context.subject;
    case "resource_subject":
      return (
        (targetResource !== null && targetSubject !== null && record.subject === targetSubject) ||
        (workspaceOnly && context.subject !== null && record.subject === context.subject)
      );
  }
}

export function evaluatePredicate(
  p: DagPredicate,
  c: DagContext,
  executions: readonly DagExecution[] = [],
  resource?: string | null,
  consumer: WorkDagOutputContractConsumer = "planner_context",
): DagTruth {
  const contract = c.outputContracts ? contractForPredicate(p, c.outputContracts) : null;
  const evaluationResource =
    resource === undefined &&
    contract &&
    (contract.scope === "resource" ||
      contract.requiresResourceBinding === true ||
      (contract.scope === "event" && contract.requiresResourceBinding !== false))
      ? (c.primaryResource ?? "workspace")
      : resource;
  if (
    c.outputContracts &&
    (p.kind === "fact" || p.kind === "evidence" || p.kind === "artifact") &&
    (!contract || !contractAllowsConsumer(contract, consumer))
  ) {
    return "unknown";
  }

  switch (p.kind) {
    case "always":
      return true;
    case "resource_active": {
      const canonical = canonicalResourceIdentity(evaluationResource, c.primaryResource);
      if (canonical?.startsWith("repo:")) {
        if (c.resourceSubjects && Object.hasOwn(c.resourceSubjects, canonical)) return true;
        return canonical === c.primaryResource && c.subject !== null;
      }
      if (canonical === "workspace") {
        const explicitRepositories = Object.keys(c.resourceSubjects ?? {}).some((key) => key.startsWith("repo:"));
        return !explicitRepositories && c.subject !== null;
      }
      return c.subject !== null;
    }
    case "fact": {
      const records = c.factRecords?.filter((record) => record.key === p.key && record.stale !== true) ?? [];
      if (c.outputContracts) {
        const currentContract = contract!;
        const matches = records.filter(
          (record) =>
            record.sourceKind !== "legacy_compatibility" &&
            contractValueMatches(currentContract, record.value) &&
            outputRecordScopeMatches(currentContract, record, c, evaluationResource),
        );
        if (!matches.length) return "unknown";
        let latest = matches[0]!;
        for (let index = 1; index < matches.length; index++) {
          const candidate = matches[index]!;
          if ((candidate.createdAt ?? index) >= (latest.createdAt ?? index - 1)) latest = candidate;
        }
        return latest.value === p.equals;
      }
      if (records.length > 0) {
        const targetResource = canonicalResourceIdentity(resource, c.primaryResource);
        const targetSubject = subjectForResource(c, resource);
        const matches = records.filter((record) => {
          const global = record.subject === null && (record.resource ?? null) === null;
          const resourceMatches =
            resource == null || canonicalResourceIdentity(record.resource, c.primaryResource) === targetResource;
          const subjectMatches = record.subject === null || record.subject === targetSubject;
          return global || (resourceMatches && subjectMatches);
        });
        if (!matches.length) return "unknown";
        let latest = matches[0]!;
        for (let index = 1; index < matches.length; index++) {
          const candidate = matches[index]!;
          if ((candidate.createdAt ?? index) >= (latest.createdAt ?? index - 1)) latest = candidate;
        }
        return latest.value === p.equals;
      }
      return Object.hasOwn(c.facts, p.key) ? c.facts[p.key] === p.equals : "unknown";
    }
    case "evidence": {
      const subject = subjectForResource(c, evaluationResource);
      const targetResource = canonicalResourceIdentity(evaluationResource, c.primaryResource);
      const matches = c.evidence.filter(
        (e) =>
          e.type === p.type &&
          !e.stale &&
          (c.outputContracts
            ? outputRecordScopeMatches(contract!, e, c, evaluationResource)
            : e.subject === subject &&
              (evaluationResource == null ||
                canonicalResourceIdentity(e.resource, c.primaryResource) === targetResource)),
      );
      if (!matches.length) return "unknown";
      let latest = matches[0]!;
      for (let index = 1; index < matches.length; index++) {
        const candidate = matches[index]!;
        if ((candidate.createdAt ?? index) >= (latest.createdAt ?? index - 1)) latest = candidate;
      }
      return latest.passed;
    }
    case "artifact": {
      const targetResource = canonicalResourceIdentity(evaluationResource, c.primaryResource);
      return c.artifacts.some(
        (a) =>
          a.type === p.type &&
          a.stale !== true &&
          (c.outputContracts
            ? outputRecordScopeMatches(contract!, a, c, evaluationResource)
            : a.subject === subjectForResource(c, evaluationResource) &&
              (evaluationResource == null ||
                canonicalResourceIdentity(a.resource, c.primaryResource) === targetResource)),
      )
        ? true
        : "unknown";
    }
    case "subject":
      return subjectForResource(c, evaluationResource) === null
        ? "unknown"
        : subjectForResource(c, evaluationResource) === p.revision;
    case "no_blocker":
      return c.blockers.length === 0;
    case "node_result": {
      const e = latestExecutions(executions).get(p.nodeId);
      return e && (e.state === "succeeded" || e.state === "failed") ? e.state === p.state : "unknown";
    }
    default:
      return "unknown";
  }
}

export type DagObligationState = "inactive" | "satisfied" | "unresolved_condition" | "missing_satisfaction";

export function obligationState(
  obligation: DagObligation,
  context: DagContext,
  executions: readonly DagExecution[] = [],
): DagObligationState {
  let condition = evaluatePredicate(
    obligation.condition,
    context,
    executions,
    obligation.resource,
    "requirement_condition",
  );
  if (
    condition === "unknown" &&
    obligation.resource !== undefined &&
    obligation.resource !== "workspace" &&
    obligation.condition.kind === "fact" &&
    obligation.condition.key === "workspace.changed"
  ) {
    condition = evaluatePredicate(
      obligation.condition,
      context,
      executions,
      "workspace",
      "requirement_condition",
    );
  }
  if (condition === false) return "inactive";
  if (condition === "unknown") return "unresolved_condition";
  return evaluatePredicate(
    obligation.satisfaction,
    context,
    executions,
    obligation.resource,
    "requirement_satisfaction",
  ) === true
    ? "satisfied"
    : "missing_satisfaction";
}

function hasDependencyPath(graph: DagGraph, sourceNodeId: string, targetNodeId: string): boolean {
  if (sourceNodeId === targetNodeId) return true;
  const pending = graph.edges.filter((edge) => edge.from === sourceNodeId).map((edge) => edge.to);
  const seen = new Set<string>();
  while (pending.length) {
    const current = pending.pop()!;
    if (current === targetNodeId) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const edge of graph.edges) if (edge.from === current) pending.push(edge.to);
  }
  return false;
}

export function readyNodes(graph: DagGraph, executions: readonly DagExecution[], context: DagContext): DagNode[] {
  validateGraph(graph);
  if (context.cancelled || context.blockers.length) return [];
  const latest = latestExecutions(executions);
  const nodesById = new Map(graph.nodes.map((node) => [node.id, node] as const));
  const unknownCurrent = [...latest.values()].filter(
    (execution) => execution.state === "external_outcome_unknown" && nodesById.has(execution.nodeId),
  );
  const active = [...latest.values()].filter((e) => e.state === "claimed" || e.state === "running");
  return graph.nodes.filter((n) => {
    const state = latest.get(n.id)?.state;
    if (state && state !== "pending") return false;
    if (n.subject !== null && n.subject !== subjectForResource(context, n.resource)) return false;
    const environmentResource = canonicalResourceIdentity(n.resource, context.primaryResource) ?? "workspace";
    if (
      context.resourceEnvironments?.[environmentResource]?.mutationFailure &&
      n.kind !== "agent" &&
      n.kind !== "wait"
    ) {
      return false;
    }
    if (
      unknownCurrent.some((execution) => {
        const unknownNode = nodesById.get(execution.nodeId);
        if (!unknownNode) return false;
        if (hasDependencyPath(graph, execution.nodeId, n.id)) return true;
        if (!n.mutates) return false;
        return (
          unknownNode.resource === null ||
          canonicalResourceIdentity(unknownNode.resource, context.primaryResource) ===
            canonicalResourceIdentity(n.resource, context.primaryResource)
        );
      })
    ) {
      return false;
    }
    if (
      active.some((e) => {
        const other = graph.nodes.find((x) => x.id === e.nodeId);
        return (
          !other ||
          (canonicalResourceIdentity(other.resource, context.primaryResource) ===
            canonicalResourceIdentity(n.resource, context.primaryResource) &&
            (n.mutates || other.mutates))
        );
      })
    )
      return false;
    return (
      n.requirements.every(
        (predicate) => evaluatePredicate(predicate, context, executions, n.resource, "node_requirement") === true,
      ) &&
      graph.edges
        .filter((edge) => edge.to === n.id)
        .every((edge) => {
          const sourceNode = nodesById.get(edge.from);
          const sourceState = latest.get(edge.from)?.state;
          if (edge.predicate?.kind === "node_result" && edge.predicate.nodeId === edge.from) {
            return evaluatePredicate(edge.predicate, context, executions, sourceNode?.resource) === true;
          }
          return (
            sourceState === "succeeded" &&
            (!edge.predicate ||
              evaluatePredicate(edge.predicate, context, executions, sourceNode?.resource, "edge_predicate") === true)
          );
        })
    );
  });
}

export function expandResourceEvidenceObligations(
  obligations: readonly DagObligation[],
  _graph: DagGraph,
  retainedResources: readonly string[] = [],
): DagObligation[] {
  const resources = [...new Set(retainedResources.filter((resource) => resource.startsWith("repo:")))].sort();
  if (resources.length < 2) return obligations.map((item) => structuredClone(item));
  return obligations.flatMap((obligation) => {
    if (obligation.resource !== undefined) return [structuredClone(obligation)];

    let satisfaction: DagPredicate | null = null;
    if (obligation.satisfaction.kind === "evidence" || obligation.satisfaction.kind === "artifact") {
      satisfaction = structuredClone(obligation.satisfaction);
    } else if (
      obligation.satisfaction.kind === "fact" &&
      obligation.satisfaction.key === "publication.succeeded" &&
      obligation.satisfaction.equals === true
    ) {
      satisfaction = { kind: "evidence", type: "publication" };
    } else if (
      obligation.satisfaction.kind === "fact" &&
      obligation.satisfaction.key === "change_request.created" &&
      obligation.satisfaction.equals === true
    ) {
      satisfaction = { kind: "artifact", type: "change_request" };
    }
    if (!satisfaction) return [structuredClone(obligation)];

    return resources.map((resource) => ({
      ...structuredClone(obligation),
      id: obligation.id + "@" + resource,
      satisfaction: structuredClone(satisfaction),
      resource,
    }));
  });
}
export function completion(
  obligations: readonly DagObligation[],
  currentExecutions: readonly DagExecution[],
  c: DagContext,
): { ready: boolean; missing: string[] } {
  const missing = [...c.blockers];
  if (c.cancelled) missing.push("WORK_CANCELLED");
  for (const e of latestExecutions(currentExecutions).values()) {
    if (e.state !== "succeeded" && e.state !== "superseded")
      missing.push("NODE_" + e.state.toUpperCase() + ":" + e.nodeId);
  }
  for (const obligation of obligations) {
    const state = obligationState(obligation, c, currentExecutions);
    if (state !== "inactive" && state !== "satisfied") missing.push(obligation.id);
  }
  return { ready: missing.length === 0, missing };
}
