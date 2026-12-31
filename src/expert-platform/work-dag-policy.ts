import { parseApprovalRequirementFactKey } from "./work-dag-requirements.js";
import { DEFAULT_WORK_DAG_RUNTIME_POLICY, type WorkDagReplanPolicyEntry } from "./work-dag-runtime-policy.js";
import {
  canonicalResourceIdentity,
  evaluatePredicate,
  obligationState,
  stableDigest,
  validateGraph,
  type DagContext,
  type DagExecution,
  type DagGraph,
  type DagNode,
  type DagObligation,
  type DagPredicate,
} from "./work-dag.js";
import type { WorkDagPolicyContext } from "./work-dag-policy-context.js";
import type { WorkRequirement } from "./work-dag-requirements.js";
import {
  createWorkDagOutputContractSnapshot,
  getArtifactContract,
  getEvidenceContract,
  getFactContract,
  type WorkDagOutputContract,
  type WorkDagOutputContractSnapshot,
} from "./work-dag-output-contracts.js";
export const WORK_DAG_POLICY_VALIDATOR_VERSION = "work-dag-policy@2";

export const DEFAULT_WORK_DAG_PLANNING_POLICY: {
  maxReplans: number;
  replanPolicy: WorkDagReplanPolicyEntry[];
} = {
  maxReplans: DEFAULT_WORK_DAG_RUNTIME_POLICY.maxReplans,
  replanPolicy: [...DEFAULT_WORK_DAG_RUNTIME_POLICY.replanPolicy],
};

export type DagPlanValidationCode =
  | "PLAN_INVALID_GRAPH"
  | "PLAN_MISSING_REQUIRED_EVIDENCE_PATH"
  | "PLAN_MISSING_REQUIRED_OBLIGATION_PATH"
  | "PLAN_INVALID_PREDICATE_CONTRACT"
  | "PLAN_FORBIDDEN_NODE_TYPE"
  | "PLAN_WORKSPACE_WRITE_NOT_ALLOWED"
  | "PLAN_PARALLEL_WRITE_CONFLICT"
  | "PLAN_PUBLICATION_WITHOUT_REVIEW"
  | "PLAN_PUBLICATION_PATH_MISSING"
  | "PLAN_PUBLICATION_WITHOUT_APPROVAL"
  | "PLAN_UNREQUESTED_APPROVAL"
  | "PLAN_APPROVAL_WITHOUT_PREPARED_PUBLICATION"
  | "PLAN_CHANGE_REQUEST_WITHOUT_PUBLICATION"
  | "PLAN_INVALID_SUBJECT_BINDING"
  | "PLAN_EXECUTOR_CAPABILITY_UNAVAILABLE"
  | "PLAN_EXECUTOR_BEHAVIOR_MISMATCH"
  | "PLAN_REPOSITORY_CAPABILITY_UNAVAILABLE"
  | "PLAN_VERIFICATION_METHOD_UNAVAILABLE"
  | "PLAN_VERIFICATION_METHOD_CONFLICT"
  | "PLAN_VERIFICATION_PROVIDER_UNAVAILABLE"
  | "PLAN_POLICY_CONTEXT_DRIFT"
  | "PLAN_REPLAN_LIMIT_REACHED"
  | "PLAN_REWORK_LIMIT_REACHED"
  | "PLAN_CONTINUATION_LIMIT_REACHED";

export interface DagPlanValidation {
  accepted: boolean;
  codes: DagPlanValidationCode[];
  routingIssue?: string;
  details?: string[];
}

export interface DagPlanValidationOptions {
  outstandingOnly?: boolean;
  policyContext?: WorkDagPolicyContext;
  reasonCode?: string;
  outputContracts?: WorkDagOutputContractSnapshot;
  runtime?: DagContext;
  executions?: readonly DagExecution[];
  requirements?: readonly WorkRequirement[];
}

const ALLOWED_KINDS = new Set([
  "agent",
  "verification",
  "review",
  "approval",
  "publication",
  "change_request",
  "wait",
  "external_action",
]);

function ancestors(graph: DagGraph, nodeId: string): Set<string> {
  const result = new Set<string>();
  const pending = graph.edges.filter((e) => e.to === nodeId).map((e) => e.from);
  while (pending.length) {
    const id = pending.pop()!;
    if (result.has(id)) continue;
    result.add(id);
    for (const edge of graph.edges) if (edge.to === id) pending.push(edge.from);
  }
  return result;
}

function predicateContract(
  predicate: DagPredicate,
  contracts: WorkDagOutputContractSnapshot,
): WorkDagOutputContract | null {
  switch (predicate.kind) {
    case "fact":
      return getFactContract(predicate.key, contracts);
    case "evidence":
      return getEvidenceContract(predicate.type, contracts);
    case "artifact":
      return getArtifactContract(predicate.type, contracts);
    default:
      return null;
  }
}

function contractConsumerAllowed(
  contract: WorkDagOutputContract,
  consumer: "node_requirement" | "edge_predicate" | "requirement_condition" | "requirement_satisfaction",
): boolean {
  return (
    contract.consumers.includes(consumer) && (consumer !== "requirement_satisfaction" || contract.maySatisfyRequirement)
  );
}

function contractProducerNodes(
  graph: DagGraph,
  contract: WorkDagOutputContract,
  resource: string | null | undefined,
  policyContext: WorkDagPolicyContext | undefined,
): DagNode[] {
  const primaryResource = policyContext?.repository ? "repo:" + policyContext.repository.repositoryId : null;
  const requestedResource =
    resource === undefined
      ? contract.scope === "resource" ||
        contract.requiresResourceBinding === true ||
        (contract.scope === "event" && contract.requiresResourceBinding !== false)
        ? canonicalResourceIdentity("workspace", primaryResource)
        : null
      : canonicalResourceIdentity(resource, primaryResource);
  const workspaceOnly =
    primaryResource === null &&
    Object.keys(policyContext?.resourcePolicies ?? {}).length === 0 &&
    !graph.nodes.some((node) => node.resource?.startsWith("repo:")) &&
    resource !== null &&
    (resource === undefined || resource === "workspace");
  const resourceBound =
    contract.scope === "resource" ||
    contract.requiresResourceBinding === true ||
    (contract.scope === "event" && contract.requiresResourceBinding !== false);
  return graph.nodes.filter((node) => {
    const nodeResource = canonicalResourceIdentity(node.resource, primaryResource);
    return contract.producers.some((producer) => {
      if (producer.kind === "platform") return false;
      if (
        node.kind !== producer.kind ||
        (producer.capability !== undefined && producer.capability !== "*" && producer.capability !== node.capability) ||
        (producer.resource !== "*" && canonicalResourceIdentity(producer.resource, primaryResource) !== nodeResource)
      ) {
        return false;
      }
      if (contract.scope === "work" || contract.scope === "attempt") {
        return requestedResource === null && nodeResource === null;
      }
      if (contract.scope === "resource" || resourceBound) {
        return requestedResource !== null ? requestedResource === nodeResource : workspaceOnly && nodeResource === null;
      }
      if (contract.scope === "global") return nodeResource === null;
      return true;
    });
  });
}

function contractProducerExists(
  graph: DagGraph,
  contract: WorkDagOutputContract,
  resource: string | null | undefined,
  policyContext: WorkDagPolicyContext | undefined,
): boolean {
  return contractProducerNodes(graph, contract, resource, policyContext).length > 0;
}

function platformPredicateProducerExists(
  predicate: DagPredicate,
  graph: DagGraph,
  contracts: WorkDagOutputContractSnapshot,
  resource: string | null | undefined,
  policyContext: WorkDagPolicyContext | undefined,
): boolean {
  if (predicate.kind !== "fact") return false;
  const primaryResource = policyContext?.repository ? "repo:" + policyContext.repository.repositoryId : null;
  const key = predicate.key;
  const factContract = contracts.facts[key];
  const requestedResource =
    resource === undefined
      ? factContract?.scope === "resource" ||
        factContract?.requiresResourceBinding === true ||
        (factContract?.scope === "event" && factContract.requiresResourceBinding !== false)
        ? canonicalResourceIdentity("workspace", primaryResource)
        : null
      : canonicalResourceIdentity(resource, primaryResource);
  if (contracts.facts[key]?.scope === "work" || contracts.facts[key]?.scope === "attempt") {
    if (requestedResource !== null) return false;
  }
  const has = (matches: (node: DagNode) => boolean) =>
    graph.nodes.some((node) => {
      const nodeResource = canonicalResourceIdentity(node.resource, primaryResource);
      return (requestedResource === null ? nodeResource === null : nodeResource === requestedResource) && matches(node);
    });
  if (key === "attempt.latest_succeeded") {
    // The platform derives this only after every required node in this accepted attempt succeeds.
    return graph.nodes.length > 0;
  }
  if (key === "approval.required_approved") return has((node) => node.kind === "approval");
  const approval = parseApprovalRequirementFactKey(key);
  if (approval) return has((node) => node.kind === "approval" && node.capability === approval.scope);
  if (key.startsWith("requirement.resolved.")) {
    return contracts.requirementIds.includes(key.slice("requirement.resolved.".length));
  }
  return false;
}

function knownPredicateProducer(
  graph: DagGraph,
  predicate: DagPredicate,
  contracts: WorkDagOutputContractSnapshot,
  policyContext: WorkDagPolicyContext | undefined,
  resource: string | null | undefined,
  consumer: "requirement_condition" | "requirement_satisfaction",
  runtime: DagContext,
  executions: readonly DagExecution[],
): { known: boolean; produced: boolean } {
  switch (predicate.kind) {
    case "fact":
    case "evidence":
    case "artifact": {
      const contract =
        predicateContract(predicate, contracts) ??
        (runtime.outputContracts ? predicateContract(predicate, runtime.outputContracts) : null);
      if (!contract || !contractConsumerAllowed(contract, consumer)) return { known: false, produced: false };
      if (evaluatePredicate(predicate, runtime, executions, resource, consumer) === true) {
        return { known: true, produced: true };
      }
      return {
        known: true,
        produced:
          platformPredicateProducerExists(predicate, graph, contracts, resource, policyContext) ||
          contractProducerExists(graph, contract, resource, policyContext),
      };
    }
    case "subject": {
      const primaryResource = policyContext?.repository ? "repo:" + policyContext.repository.repositoryId : null;
      const requestedResource =
        resource === undefined
          ? canonicalResourceIdentity("workspace", primaryResource)
          : canonicalResourceIdentity(resource, primaryResource);
      return {
        known: true,
        produced: graph.nodes.some((node) => {
          const nodeResource = canonicalResourceIdentity(node.resource, primaryResource);
          return node.kind === "agent" && node.mutates && nodeResource === requestedResource;
        }),
      };
    }
    case "node_result":
      return { known: true, produced: graph.nodes.some((node) => node.id === predicate.nodeId) };
    case "always":
    case "resource_active":
    case "no_blocker":
      return { known: true, produced: true };
  }
}

function predicatePathExists(
  graph: DagGraph,
  predicate: DagPredicate,
  contract: WorkDagOutputContract | null,
  policyContext: WorkDagPolicyContext | undefined,
  resource: string | null | undefined,
  reachableNodeIds: ReadonlySet<string>,
): boolean {
  if (predicate.kind === "node_result") return reachableNodeIds.has(predicate.nodeId);
  if (predicate.kind === "subject") {
    const primaryResource = policyContext?.repository ? "repo:" + policyContext.repository.repositoryId : null;
    const requestedResource =
      resource === undefined
        ? canonicalResourceIdentity("workspace", primaryResource)
        : canonicalResourceIdentity(resource, primaryResource);
    return graph.nodes.some(
      (node) =>
        reachableNodeIds.has(node.id) &&
        node.kind === "agent" &&
        node.mutates &&
        canonicalResourceIdentity(node.resource, primaryResource) === requestedResource,
    );
  }
  if (predicate.kind === "always" || predicate.kind === "resource_active" || predicate.kind === "no_blocker") {
    return true;
  }
  return (
    contract !== null &&
    contractProducerNodes(graph, contract, resource, policyContext).some((node) => reachableNodeIds.has(node.id))
  );
}
function externalActionPolicy(node: DagGraph["nodes"][number], policyContext: WorkDagPolicyContext | undefined) {
  if (node.kind !== "external_action") return null;
  return policyContext?.externalActionPolicies?.[node.capability] ?? null;
}

function externalResourceMatches(resource: string | null, prefix: string | undefined): boolean {
  if (!prefix) return true;
  if (!resource) return false;
  return resource === prefix || resource.startsWith(prefix.endsWith(":") ? prefix : prefix + ":");
}

function effectiveNodeMutates(
  node: DagGraph["nodes"][number],
  policyContext: WorkDagPolicyContext | undefined,
): boolean {
  return externalActionPolicy(node, policyContext)?.mutates ?? node.mutates;
}

function verificationStepsForResource(
  policyContext: WorkDagPolicyContext,
  resource: string | null | undefined,
  primaryResource: string | null,
): NonNullable<WorkDagPolicyContext["verificationStepContracts"]> {
  const canonicalResource = canonicalResourceIdentity(resource ?? "workspace", primaryResource);
  const repositoryPolicy = canonicalResource?.startsWith("repo:")
    ? canonicalResource === primaryResource
      ? policyContext.repository
      : policyContext.resourcePolicies?.[canonicalResource]?.repository
    : policyContext.repository;
  return (
    repositoryPolicy?.verificationStepContracts ??
    (canonicalResource === primaryResource || !canonicalResource?.startsWith("repo:")
      ? (policyContext.verificationStepContracts ?? [])
      : [])
  );
}

export function validateDagProposal(
  graph: DagGraph,
  obligations: readonly DagObligation[],
  options: DagPlanValidationOptions = {},
): DagPlanValidation {
  const codes = new Set<DagPlanValidationCode>();
  const details: string[] = [];
  const addDetail = (message: string) => {
    const clean = message.trim().slice(0, 240);
    if (clean && details.length < 16 && !details.includes(clean)) details.push(clean);
  };
  const routingIssue =
    Array.isArray(graph?.nodes) &&
    graph.nodes.some(
      (node) => node && (node.kind === "agent" || node.kind === "verification" || node.kind === "review"),
    )
      ? options.policyContext?.routingIssue
      : undefined;
  try {
    validateGraph(graph);
  } catch {
    codes.add("PLAN_INVALID_GRAPH");
    return {
      accepted: false,
      codes: [...codes],
      ...(routingIssue ? { routingIssue } : {}),
    };
  }

  if (graph.nodes.some((node) => !ALLOWED_KINDS.has(node.kind))) codes.add("PLAN_FORBIDDEN_NODE_TYPE");
  const policyContext = options.policyContext;
  if (policyContext) {
    const primaryResource = policyContext.repository ? "repo:" + policyContext.repository.repositoryId : null;
    for (const requirement of options.requirements ?? []) {
      if (requirement.strength !== "required" || requirement.satisfaction.kind !== "evidence") continue;
      const evidenceType = requirement.satisfaction.type;
      const methodConstraints = (requirement.executionConstraints ?? []).filter(
        (constraint) => constraint.strength === "required" && constraint.dimension === "method.framework",
      );
      const configuredSteps = verificationStepsForResource(policyContext, requirement.resource, primaryResource);
      if (["build", "unit_test", "ctest", "integration_test"].includes(evidenceType)) {
        if (!configuredSteps.some((step) => step.evidenceType === evidenceType)) {
          codes.add("PLAN_VERIFICATION_PROVIDER_UNAVAILABLE");
        }
      }
      if (methodConstraints.length === 0) continue;
      const requiredFrameworks = new Set(
        methodConstraints
          .filter((constraint) => constraint.dimension === "method.framework")
          .map((constraint) => constraint.value),
      );
      if (requiredFrameworks.size > 1) {
        codes.add("PLAN_VERIFICATION_METHOD_CONFLICT");
        continue;
      }
      for (const constraint of methodConstraints) {
        const supported = configuredSteps.some(
          (step) => step.evidenceType === evidenceType && step.method?.framework === constraint.value,
        );
        if (!supported) codes.add("PLAN_VERIFICATION_METHOD_UNAVAILABLE");
      }
    }
  }
  const outputContracts =
    options.outputContracts ??
    createWorkDagOutputContractSnapshot({
      graph,
      policyContext,
      obligations,
      policyRequiredEvidence: obligations.flatMap((obligation) =>
        obligation.satisfaction.kind === "evidence" ? [obligation.satisfaction.type] : [],
      ),
      requirements: options.requirements,
    });

  const runtime: DagContext = {
    ...(options.runtime ?? {
      subject: null,
      facts: {},
      evidence: [],
      artifacts: [],
      blockers: [],
      cancelled: false,
    }),
    outputContracts: options.runtime?.outputContracts ?? outputContracts,
  };
  const executions = options.executions ?? [];
  if (policyContext) {
    const organizationKinds = new Set(policyContext.organization.allowedNodeKinds);
    for (const node of graph.nodes) {
      if (!organizationKinds.has(node.kind)) codes.add("PLAN_FORBIDDEN_NODE_TYPE");
      const hasPinnedResourcePolicies = policyContext.resourcePolicies !== undefined;
      const resourcePolicy =
        node.resource?.startsWith("repo:") && hasPinnedResourcePolicies
          ? policyContext.resourcePolicies?.[node.resource]
          : undefined;
      if (node.resource?.startsWith("repo:") && hasPinnedResourcePolicies && !resourcePolicy) {
        codes.add("PLAN_REPOSITORY_CAPABILITY_UNAVAILABLE");
        if (node.kind === "agent" || node.kind === "verification" || node.kind === "review") {
          codes.add("PLAN_EXECUTOR_CAPABILITY_UNAVAILABLE");
        }
        continue;
      }
      const capabilities =
        resourcePolicy?.executorCapabilities[node.kind] ?? policyContext.executorCapabilities[node.kind] ?? [];
      if (!capabilities.includes("*") && !capabilities.includes(node.capability)) {
        codes.add("PLAN_EXECUTOR_CAPABILITY_UNAVAILABLE");
        if (node.kind === "verification" || node.kind === "publication" || node.kind === "change_request") {
          codes.add("PLAN_REPOSITORY_CAPABILITY_UNAVAILABLE");
        }
      }
      if (
        node.kind === "verification" &&
        node.capability !== "verification" &&
        node.capability !== "all" &&
        node.capability !== "*"
      ) {
        const configuredSteps = [
          ...(policyContext.verificationSteps ?? []),
          ...(resourcePolicy?.repository.verificationSteps ?? policyContext.repository?.verificationSteps ?? []),
        ];
        if (configuredSteps.length > 0) {
          const declaredEvidenceTypes = new Set(configuredSteps.map((step) => step.evidenceType));
          if (!declaredEvidenceTypes.has(node.capability)) {
            codes.add("PLAN_EXECUTOR_CAPABILITY_UNAVAILABLE");
            codes.add("PLAN_REPOSITORY_CAPABILITY_UNAVAILABLE");
            addDetail(
              `verification node "${node.id}" capability "${node.capability}" is not in declared evidenceTypes [${[...declaredEvidenceTypes].sort().join(", ")}]`,
            );
          }
        }
      }
      if (node.kind === "external_action") {
        const actionPolicy = externalActionPolicy(node, policyContext);
        if (
          !actionPolicy ||
          node.mutates !== actionPolicy.mutates ||
          !externalResourceMatches(node.resource, actionPolicy.resourcePrefix)
        ) {
          codes.add("PLAN_EXECUTOR_BEHAVIOR_MISMATCH");
        }
      }
    }
    if (routingIssue) {
      codes.add("PLAN_EXECUTOR_CAPABILITY_UNAVAILABLE");
    }
    if (policyContext.usage.replansUsed >= policyContext.limits.maxReplans) {
      codes.add("PLAN_REPLAN_LIMIT_REACHED");
    }
    if (
      (options.reasonCode === "review_rework" || options.reasonCode === "node_rework") &&
      policyContext.usage.reworksUsed >= policyContext.limits.maxReworks
    ) {
      codes.add("PLAN_REWORK_LIMIT_REACHED");
    }
    if (
      (options.reasonCode === "verification_failure" || options.reasonCode === "failure") &&
      policyContext.usage.continuationTurns >= policyContext.limits.maxTurnsPerRun
    ) {
      codes.add("PLAN_CONTINUATION_LIMIT_REACHED");
    }
  }
  const forbidsWorkspaceWrite =
    policyContext?.executionConstraints?.workspaceMutation === "forbidden" ||
    policyContext?.executionConstraints?.userWorkspaceMutationAuthorization === "forbidden";
  if (
    forbidsWorkspaceWrite &&
    graph.nodes.some(
      (node) =>
        node.mutates && (node.resource === "workspace" || node.resource?.startsWith("repo:") || node.kind === "agent"),
    )
  ) {
    codes.add("PLAN_WORKSPACE_WRITE_NOT_ALLOWED");
  }
  const mutating = graph.nodes.filter((node) => effectiveNodeMutates(node, policyContext));
  const primaryResource = policyContext?.repository ? "repo:" + policyContext.repository.repositoryId : null;
  for (let leftIndex = 0; leftIndex < mutating.length; leftIndex++) {
    const left = mutating[leftIndex]!;
    for (let rightIndex = leftIndex + 1; rightIndex < mutating.length; rightIndex++) {
      const right = mutating[rightIndex]!;
      if (
        canonicalResourceIdentity(left.resource, primaryResource) !==
        canonicalResourceIdentity(right.resource, primaryResource)
      )
        continue;
      const leftUpstream = ancestors(graph, left.id);
      const rightUpstream = ancestors(graph, right.id);
      if (!leftUpstream.has(right.id) && !rightUpstream.has(left.id)) {
        codes.add("PLAN_PARALLEL_WRITE_CONFLICT");
      }
    }
  }

  for (const node of graph.nodes) {
    if (node.subject !== null && !node.subject.trim()) {
      codes.add("PLAN_INVALID_SUBJECT_BINDING");
      addDetail(`node "${node.id}" has blank subject binding`);
    }
  }

  const effectiveReplanPolicy = policyContext?.replanPolicy ?? DEFAULT_WORK_DAG_PLANNING_POLICY.replanPolicy;
  const deferredAfterAgent =
    graph.nodes.some((node) => node.kind === "agent") && effectiveReplanPolicy.includes("always_after_agent_turn");
  const hasConditionalWorkspaceMutation = obligations.some(
    (obligation) =>
      obligation.condition.kind === "fact" &&
      obligation.condition.key === "workspace.changed" &&
      obligation.condition.equals === true,
  );
  const deferredAfterInitialConditionalReview =
    options.outstandingOnly === true &&
    options.reasonCode === "initial" &&
    hasConditionalWorkspaceMutation &&
    graph.nodes.length === 1 &&
    graph.nodes[0]?.kind === "review" &&
    effectiveReplanPolicy.includes("on_review_rework");
  const deferredAfterReplanBoundary = deferredAfterAgent || deferredAfterInitialConditionalReview;

  for (const node of graph.nodes) {
    const reachable = ancestors(graph, node.id);
    for (const predicate of node.requirements) {
      const contract =
        predicateContract(predicate, outputContracts) ??
        (runtime.outputContracts ? predicateContract(predicate, runtime.outputContracts) : null);
      if (
        (predicate.kind === "fact" || predicate.kind === "evidence" || predicate.kind === "artifact") &&
        (!contract || !contractConsumerAllowed(contract, "node_requirement"))
      ) {
        codes.add("PLAN_INVALID_PREDICATE_CONTRACT");
        continue;
      }
      if (evaluatePredicate(predicate, runtime, executions, node.resource, "node_requirement") === true) continue;
      if (!predicatePathExists(graph, predicate, contract, policyContext, node.resource, reachable)) {
        codes.add("PLAN_MISSING_REQUIRED_OBLIGATION_PATH");
      }
    }
  }

  for (const edge of graph.edges) {
    if (!edge.predicate) continue;
    const sourceNode = graph.nodes.find((node) => node.id === edge.from);
    if (!sourceNode) continue;
    const reachable = new Set([edge.from, ...ancestors(graph, edge.from)]);
    const contract =
      predicateContract(edge.predicate, outputContracts) ??
      (runtime.outputContracts ? predicateContract(edge.predicate, runtime.outputContracts) : null);
    if (
      (edge.predicate.kind === "fact" || edge.predicate.kind === "evidence" || edge.predicate.kind === "artifact") &&
      (!contract || !contractConsumerAllowed(contract, "edge_predicate"))
    ) {
      codes.add("PLAN_INVALID_PREDICATE_CONTRACT");
      continue;
    }
    if (evaluatePredicate(edge.predicate, runtime, executions, sourceNode.resource, "edge_predicate") === true)
      continue;
    if (!predicatePathExists(graph, edge.predicate, contract, policyContext, sourceNode.resource, reachable)) {
      codes.add("PLAN_MISSING_REQUIRED_OBLIGATION_PATH");
    }
  }

  const requiredEvidence = new Set<string>();
  const activeObligations = obligations.filter((obligation) => {
    const state = obligationState(obligation, runtime, executions);
    return state === "unresolved_condition" || state === "missing_satisfaction";
  });
  const obligationNeedsSatisfactionPath = (
    item: (typeof activeObligations)[number],
    state = obligationState(item, runtime, executions),
  ): boolean => {
    if (state === "missing_satisfaction") return true;
    if (state !== "unresolved_condition" || deferredAfterReplanBoundary) return false;
    return (
      evaluatePredicate(item.satisfaction, runtime, executions, item.resource, "requirement_satisfaction") !== true
    );
  };
  const requiredEvidenceObligations = activeObligations.filter(
    (item) => item.satisfaction.kind === "evidence" && obligationNeedsSatisfactionPath(item),
  );
  for (const obligation of requiredEvidenceObligations) {
    requiredEvidence.add(obligation.satisfaction.kind === "evidence" ? obligation.satisfaction.type : "");
  }
  const hasOutstandingFact = (key: string) =>
    activeObligations.some(
      (obligation) =>
        obligationNeedsSatisfactionPath(obligation) &&
        obligation.satisfaction.kind === "fact" &&
        obligation.satisfaction.key === key &&
        obligation.satisfaction.equals === true,
    );
  const requiresReview = hasOutstandingFact("review.accepted");
  const requiresPublication = hasOutstandingFact("publication.succeeded");
  const requiresChangeRequest = hasOutstandingFact("change_request.created");
  const declaredApprovalScopes = new Set(
    activeObligations
      .filter(
        (obligation) =>
          obligation.satisfaction.kind === "fact" &&
          obligation.satisfaction.equals === true &&
          parseApprovalRequirementFactKey(obligation.satisfaction.key) !== null,
      )
      .map((obligation) =>
        obligation.satisfaction.kind === "fact"
          ? parseApprovalRequirementFactKey(obligation.satisfaction.key)!.scope
          : null,
      )
      .filter((scope): scope is "work_completion" | "publish_work_branch" => scope !== null),
  );
  const hasDeclaredGenericApproval = activeObligations.some(
    (obligation) =>
      obligation.satisfaction.kind === "fact" &&
      obligation.satisfaction.key === "approval.required_approved" &&
      obligation.satisfaction.equals === true,
  );
  const outstandingApprovalScopes = new Set(
    activeObligations
      .filter(
        (obligation) =>
          obligationNeedsSatisfactionPath(obligation) &&
          obligation.satisfaction.kind === "fact" &&
          obligation.satisfaction.equals === true &&
          parseApprovalRequirementFactKey(obligation.satisfaction.key) !== null,
      )
      .map((obligation) =>
        obligation.satisfaction.kind === "fact"
          ? parseApprovalRequirementFactKey(obligation.satisfaction.key)!.scope
          : null,
      )
      .filter((scope): scope is "work_completion" | "publish_work_branch" => scope !== null),
  );
  const requiresApprovalFact = hasOutstandingFact("approval.required_approved") || outstandingApprovalScopes.size > 0;
  for (const type of requiredEvidence) {
    if (!type) continue;
    const resourceBound = requiredEvidenceObligations.filter(
      (item) => item.satisfaction.kind === "evidence" && item.satisfaction.type === type && item.resource !== undefined,
    );
    const contract = getEvidenceContract(type, outputContracts);
    if (!contract || !contract.maySatisfyRequirement || !contract.consumers.includes("requirement_satisfaction")) {
      if (!deferredAfterReplanBoundary) codes.add("PLAN_MISSING_REQUIRED_EVIDENCE_PATH");
      continue;
    }
    if (resourceBound.length > 0) {
      for (const obligation of resourceBound) {
        if (
          !contractProducerExists(graph, contract, obligation.resource, policyContext) &&
          !deferredAfterReplanBoundary
        ) {
          codes.add("PLAN_MISSING_REQUIRED_EVIDENCE_PATH");
        }
      }
    } else if (!contractProducerExists(graph, contract, undefined, policyContext) && !deferredAfterReplanBoundary) {
      codes.add("PLAN_MISSING_REQUIRED_EVIDENCE_PATH");
    }
  }

  for (const obligation of activeObligations) {
    const state = obligationState(obligation, runtime, executions);
    if (state === "unresolved_condition") {
      const producer = knownPredicateProducer(
        graph,
        obligation.condition,
        outputContracts,
        policyContext,
        obligation.resource,
        "requirement_condition",
        runtime,
        executions,
      );
      if (!producer.known || (!producer.produced && !deferredAfterReplanBoundary)) {
        codes.add("PLAN_MISSING_REQUIRED_OBLIGATION_PATH");
      }
      if (!obligationNeedsSatisfactionPath(obligation, state)) continue;
    }
    if (obligation.satisfaction.kind === "evidence") continue;
    const producer = knownPredicateProducer(
      graph,
      obligation.satisfaction,
      outputContracts,
      policyContext,
      obligation.resource,
      "requirement_satisfaction",
      runtime,
      executions,
    );
    if (!producer.known || (!producer.produced && !deferredAfterReplanBoundary)) {
      codes.add("PLAN_MISSING_REQUIRED_OBLIGATION_PATH");
    }
  }

  const reviewIds = new Set(graph.nodes.filter((node) => node.kind === "review").map((node) => node.id));
  const prepareIds = new Set(
    graph.nodes.filter((node) => node.kind === "publication" && node.capability === "prepare").map((node) => node.id),
  );
  const pushIds = new Set(
    graph.nodes.filter((node) => node.kind === "publication" && node.capability === "push").map((node) => node.id),
  );
  const publishApprovalIds = new Set(
    graph.nodes
      .filter((node) => node.kind === "approval" && node.capability === "publish_work_branch")
      .map((node) => node.id),
  );

  for (const publication of graph.nodes.filter((node) => node.kind === "publication")) {
    const upstream = ancestors(graph, publication.id);
    if (requiresReview && (reviewIds.size === 0 || ![...reviewIds].every((id) => upstream.has(id)))) {
      codes.add("PLAN_PUBLICATION_WITHOUT_REVIEW");
    }
    if (publication.capability === "push" && ![...prepareIds].some((id) => upstream.has(id))) {
      codes.add("PLAN_PUBLICATION_PATH_MISSING");
    }
  }

  const requiresPublishApproval = outstandingApprovalScopes.has("publish_work_branch");
  if (requiresPublishApproval) {
    if (publishApprovalIds.size === 0 && !deferredAfterReplanBoundary) {
      codes.add("PLAN_PUBLICATION_WITHOUT_APPROVAL");
    }
    for (const approvalId of publishApprovalIds) {
      const upstream = ancestors(graph, approvalId);
      if (![...prepareIds].some((id) => upstream.has(id))) {
        codes.add("PLAN_APPROVAL_WITHOUT_PREPARED_PUBLICATION");
      }
    }
    for (const pushId of pushIds) {
      const upstream = ancestors(graph, pushId);
      if (![...publishApprovalIds].some((id) => upstream.has(id))) {
        codes.add("PLAN_PUBLICATION_WITHOUT_APPROVAL");
      }
    }
  }

  const requiresWorkCompletionApproval = outstandingApprovalScopes.has("work_completion");
  if (
    requiresWorkCompletionApproval &&
    !graph.nodes.some((node) => node.kind === "approval" && node.capability === "work_completion") &&
    !deferredAfterReplanBoundary
  ) {
    codes.add("PLAN_PUBLICATION_WITHOUT_APPROVAL");
  }

  for (const approvalNode of graph.nodes.filter((node) => node.kind === "approval")) {
    const scope = approvalNode.capability;
    if (
      !hasDeclaredGenericApproval &&
      (scope === "work_completion" || scope === "publish_work_branch") &&
      !declaredApprovalScopes.has(scope)
    ) {
      codes.add("PLAN_UNREQUESTED_APPROVAL");
      addDetail(`approval node "${approvalNode.id}" capability "${scope}" is not required by WorkItem obligations`);
    }
  }

  if (requiresPublication && pushIds.size === 0 && !deferredAfterReplanBoundary) {
    codes.add("PLAN_PUBLICATION_PATH_MISSING");
  }

  for (const request of graph.nodes.filter((node) => node.kind === "change_request")) {
    const upstream = ancestors(graph, request.id);
    if (![...pushIds].some((id) => upstream.has(id))) {
      codes.add("PLAN_CHANGE_REQUEST_WITHOUT_PUBLICATION");
    }
  }
  if (
    requiresChangeRequest &&
    !graph.nodes.some((node) => node.kind === "change_request") &&
    !deferredAfterReplanBoundary
  ) {
    codes.add("PLAN_CHANGE_REQUEST_WITHOUT_PUBLICATION");
  }
  const ordered: DagPlanValidationCode[] = [
    "PLAN_INVALID_GRAPH",
    "PLAN_FORBIDDEN_NODE_TYPE",
    "PLAN_WORKSPACE_WRITE_NOT_ALLOWED",
    "PLAN_PARALLEL_WRITE_CONFLICT",
    "PLAN_MISSING_REQUIRED_EVIDENCE_PATH",
    "PLAN_MISSING_REQUIRED_OBLIGATION_PATH",
    "PLAN_INVALID_PREDICATE_CONTRACT",
    "PLAN_INVALID_SUBJECT_BINDING",
    "PLAN_PUBLICATION_WITHOUT_REVIEW",
    "PLAN_PUBLICATION_PATH_MISSING",
    "PLAN_APPROVAL_WITHOUT_PREPARED_PUBLICATION",
    "PLAN_PUBLICATION_WITHOUT_APPROVAL",
    "PLAN_UNREQUESTED_APPROVAL",
    "PLAN_CHANGE_REQUEST_WITHOUT_PUBLICATION",
    "PLAN_EXECUTOR_CAPABILITY_UNAVAILABLE",
    "PLAN_EXECUTOR_BEHAVIOR_MISMATCH",
    "PLAN_REPOSITORY_CAPABILITY_UNAVAILABLE",
    "PLAN_VERIFICATION_METHOD_UNAVAILABLE",
    "PLAN_VERIFICATION_METHOD_CONFLICT",
    "PLAN_VERIFICATION_PROVIDER_UNAVAILABLE",
    "PLAN_POLICY_CONTEXT_DRIFT",
    "PLAN_REPLAN_LIMIT_REACHED",
    "PLAN_REWORK_LIMIT_REACHED",
    "PLAN_CONTINUATION_LIMIT_REACHED",
  ];
  const result = ordered.filter((code) => codes.has(code));
  return {
    accepted: result.length === 0,
    codes: result,
    ...(routingIssue ? { routingIssue } : {}),
    ...(details.length > 0 ? { details } : {}),
  };
}

export interface PlannerFrozenInput {
  workRevision: number;
  dagRevision: number;
  requirementRevision: number;
  policyIdentity: string;
  deploymentIdentity: string | null;
  subjectRevision: string | null;
  factsDigest: string;
  evidenceDigest: string;
  executionDigest: string;
  environmentDigest: string;
}

export function plannerInputDigest(input: PlannerFrozenInput): string {
  return stableDigest(input);
}

export type ReplanReason =
  | "new_information"
  | "verification_failure"
  | "executor_retry"
  | "pending_plan_change"
  | "review_rework"
  | "node_rework"
  | "human_rework"
  | "policy_incompatible"
  | "workspace_incompatible";

export function classifyReplanBoundary(reason: ReplanReason): "same_attempt" | "new_attempt" {
  switch (reason) {
    case "review_rework":
    case "human_rework":
    case "policy_incompatible":
    case "workspace_incompatible":
      return "new_attempt";
    default:
      return "same_attempt";
  }
}

export function detectPlanDeadlock(input: {
  outstandingObligations: readonly string[];
  ready: readonly string[];
  running: readonly string[];
  waiting: readonly string[];
}): boolean {
  return (
    input.outstandingObligations.length > 0 &&
    input.ready.length === 0 &&
    input.running.length === 0 &&
    input.waiting.length === 0
  );
}
