import type { WorkflowDefinition } from "./work-orchestration-store.js";
import {
  canonicalResourceIdentity,
  stableDigest,
  type DagGraph,
  type DagObligation,
  type DagPredicate,
} from "./work-dag.js";
import type { WorkDagPolicyContext } from "./work-dag-policy-context.js";

export type WorkRequirementSource = "user" | "source";
export type WorkRequirementStrength = "required" | "preferred";

export interface WorkExecutionConstraint {
  id: string;
  strength: WorkRequirementStrength;
  dimension: string;
  operator: "equals";
  value: string;
}

export interface WorkRequirement {
  id: string;
  source: WorkRequirementSource;
  strength: WorkRequirementStrength;
  condition: DagPredicate;
  satisfaction: DagPredicate;
  /** Required/preferred execution method, independent from the outcome predicate. */
  executionConstraints?: WorkExecutionConstraint[];
  /** Canonical resource scope; null is explicit Work scope, undefined is legacy-unpinned. */
  resource?: string | null;
}

export interface UnresolvedWorkRequirement {
  id: string;
  source: WorkRequirementSource;
  strength: WorkRequirementStrength;
  text: string;
  reason: string;
}

export interface RequirementSnapshot {
  workItemId: string;
  revision: number;
  resolverIdentity: string;
  resolverVersion: string;
  originalRequest: string;
  originalRequestDigest: string;
  requirements: WorkRequirement[];
  unresolved: UnresolvedWorkRequirement[];
  policyObligations: DagObligation[];
  policyContextRef: string;
  policyContextDigest: string;
  policyContext?: WorkDagPolicyContext | null;
  policyRef: string;
  policyDigest: string;
  effectiveDigest: string;
  createdAt: number;
}

export type RequirementUpdateImpactKind = "compatible_stricter" | "semantics_changed" | "execution_contract_changed";

export interface RequirementUpdateImpact {
  kinds: RequirementUpdateImpactKind[];
  changedRequirementIds: string[];
  addedRequiredObligationIds: string[];
  removedRequiredObligationIds: string[];
}
const ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/;

export type ApprovalRequirementScope = "work_completion" | "publish_work_branch";
export type ApprovalRequirementSubjectType = "workspace_revision" | "publication_artifact";

export function approvalRequirementFactKey(
  scope: ApprovalRequirementScope,
  subjectType: ApprovalRequirementSubjectType,
): string {
  return "approval." + scope + "." + subjectType + ".approved";
}

export function parseApprovalRequirementFactKey(
  key: string,
): { scope: ApprovalRequirementScope; subjectType: ApprovalRequirementSubjectType } | null {
  const match =
    /^approval\.(work_completion|publish_work_branch)\.(workspace_revision|publication_artifact)\.approved$/.exec(key);
  if (!match) return null;
  return {
    scope: match[1] as ApprovalRequirementScope,
    subjectType: match[2] as ApprovalRequirementSubjectType,
  };
}

function validateRequirementPredicate(predicate: DagPredicate): void {
  if (!predicate || typeof predicate !== "object") throw new Error("INVALID_WORK_REQUIREMENT");
  switch (predicate.kind) {
    case "always":
    case "no_blocker":
      return;
    case "fact":
      if (
        ID.test(predicate.key) &&
        (predicate.equals === null ||
          typeof predicate.equals === "string" ||
          typeof predicate.equals === "boolean" ||
          (typeof predicate.equals === "number" && Number.isFinite(predicate.equals)))
      ) {
        return;
      }
      break;
    case "evidence":
    case "artifact":
      if (ID.test(predicate.type)) return;
      break;
    case "subject":
      if (predicate.revision.trim()) return;
      break;
    case "node_result":
      // Work requirements cannot bind to a planner-created logical node.
      break;
  }
  throw new Error("INVALID_WORK_REQUIREMENT");
}

export function requirementPredicateSummary(predicate: DagPredicate): string {
  switch (predicate.kind) {
    case "always":
      return "always";
    case "resource_active":
      return "resource_active";
    case "fact":
      return "fact:" + predicate.key + "=" + JSON.stringify(predicate.equals);
    case "evidence":
      return "evidence:" + predicate.type;
    case "artifact":
      return "artifact:" + predicate.type;
    case "subject":
      return "subject:" + predicate.revision;
    case "no_blocker":
      return "no_blocker";
    case "node_result":
      return "node_result:" + predicate.nodeId + "=" + predicate.state;
  }
}

export function requirementCurrentSemantics(snapshot: RequirementSnapshot): string[] {
  const requirementLines = snapshot.requirements.map(
    (requirement) =>
      requirement.strength +
      " requirement " +
      requirement.id +
      ": when " +
      requirementPredicateSummary(requirement.condition) +
      " satisfy " +
      requirementPredicateSummary(requirement.satisfaction) +
      " scope " +
      (requirement.resource === undefined ? "default-resource-scope" : (requirement.resource ?? "work")),
  );
  const unresolvedLines = snapshot.unresolved.map(
    (requirement) =>
      requirement.strength +
      " unresolved " +
      requirement.id +
      ": " +
      requirement.text +
      " (" +
      requirement.reason +
      ")",
  );
  return [...requirementLines, ...unresolvedLines];
}

export function requirementRoutingProblems(snapshot: RequirementSnapshot): string[] {
  const current = requirementCurrentSemantics(snapshot);
  if (current.length === 0) return [snapshot.originalRequest];
  const primary = current.join("\n");
  return primary === snapshot.originalRequest ? [primary] : [primary, snapshot.originalRequest];
}

export function resolveRequirementRouting<T>(snapshot: RequirementSnapshot, resolve: (problem: string) => T): T {
  const problems = requirementRoutingProblems(snapshot);
  for (let index = 0; index < problems.length; index++) {
    try {
      return resolve(problems[index]!);
    } catch (error) {
      const mayFallback =
        index + 1 < problems.length && error instanceof Error && error.message === "EXPERT_UNAVAILABLE";
      if (!mayFallback) throw error;
    }
  }
  throw new Error("EXPERT_UNAVAILABLE");
}

export function requirementPromptContext(snapshot: RequirementSnapshot): string {
  const current = requirementCurrentSemantics(snapshot);
  return [
    "RequirementSnapshot revision: " + snapshot.revision,
    "Original request: " + snapshot.originalRequest,
    "Current requirements:",
    ...(current.length > 0 ? current.map((line) => "- " + line) : ["- none beyond original request"]),
  ].join("\n");
}

export function downstreamReviewRequirementTexts(
  snapshot: Pick<RequirementSnapshot, "originalRequest" | "unresolved">,
  graph: DagGraph,
  reviewNodeId: string,
): string[] {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  if (!nodes.has(reviewNodeId)) return [];
  const outgoing = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const targets = outgoing.get(edge.from) ?? [];
    targets.push(edge.to);
    outgoing.set(edge.from, targets);
  }
  const visited = new Set<string>();
  const pending = [...(outgoing.get(reviewNodeId) ?? [])];
  while (pending.length > 0) {
    const nodeId = pending.shift()!;
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);
    pending.push(...(outgoing.get(nodeId) ?? []));
  }
  const downstreamKinds = new Set(
    [...visited]
      .map((nodeId) => nodes.get(nodeId)?.kind)
      .filter((kind) => kind === "publication" || kind === "change_request"),
  );
  if (downstreamKinds.size === 0) return [];
  const requirementTexts = [
    ...snapshot.unresolved.map((requirement) => requirement.text),
    ...snapshot.originalRequest.split(/\r?\n/).map((line) => line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, "").trim()),
  ];
  return [...new Set(requirementTexts)].filter((text) => {
    const negatesDelivery =
      /\b(?:do not|don't|must not|should not|never|avoid)\s+(?:create|open|submit|raise|push|publish)\b/i.test(text) ||
      /\b(?:no|without)\s+(?:a\s+)?(?:merge|pull)\s+requests?\b/i.test(text);
    if (negatesDelivery) return false;
    const requestsChangeRequest = /\b(?:merge|pull)\s+requests?\b|\b(?:mr|pr)\b/i.test(text);
    const requestsPublication = /\b(?:push|publish|publication)\b/i.test(text);
    return (
      (requestsChangeRequest && downstreamKinds.has("change_request")) ||
      (requestsPublication && downstreamKinds.has("publication"))
    );
  });
}

function requirementResourceScope(
  requirement: WorkRequirement,
  policyContext: WorkDagPolicyContext,
): "resource" | "work" | "non-resource" | "unknown" {
  const satisfaction = requirement.satisfaction;
  if (satisfaction.kind === "evidence") {
    if (satisfaction.type === "expert_result") return "non-resource";
    const knownResourceEvidence = new Set([
      "build",
      "unit_test",
      "ctest",
      "integration_test",
      "lint",
      "static_analysis",
      "security_scan",
      "package_test",
      "publication",
    ]);
    const authorizedEvidence = [
      ...(policyContext.repository?.requiredEvidence ?? []),
      ...(policyContext.repository?.verificationCapabilities ?? []),
      ...Object.values(policyContext.resourcePolicies ?? {}).flatMap((item) => [
        ...(item.repository.requiredEvidence ?? []),
        ...(item.repository.verificationCapabilities ?? []),
      ]),
    ];
    return knownResourceEvidence.has(satisfaction.type) || authorizedEvidence.includes(satisfaction.type)
      ? "resource"
      : "unknown";
  }
  if (satisfaction.kind === "artifact") {
    if (satisfaction.type === "report") return "non-resource";
    const authorizedArtifacts = Object.values(policyContext.externalActionPolicies ?? {}).flatMap((policy) =>
      Object.keys(policy.outputs?.artifacts ?? {}),
    );
    return ["git_commit", "change_request"].includes(satisfaction.type) ||
      authorizedArtifacts.includes(satisfaction.type)
      ? "resource"
      : "unknown";
  }
  if (satisfaction.kind !== "fact") return "non-resource";
  if (
    satisfaction.key === "workspace.changed" ||
    satisfaction.key === "verification.stale" ||
    satisfaction.key === "review.accepted" ||
    satisfaction.key === "review.rework" ||
    satisfaction.key === "review.rejected" ||
    satisfaction.key === "review.agent_failed" ||
    satisfaction.key === "review.stale" ||
    satisfaction.key === "review.agent_invalid" ||
    satisfaction.key === "publication.prepared" ||
    satisfaction.key === "publication.succeeded" ||
    satisfaction.key === "change_request.created" ||
    Object.values(policyContext.externalActionPolicies ?? {}).some((policy) =>
      Object.hasOwn(policy.outputs?.facts ?? {}, satisfaction.key),
    )
  )
    return "resource";
  if (
    satisfaction.key === "attempt.latest_succeeded" ||
    satisfaction.key.startsWith("wait.") ||
    satisfaction.key === "agent.completed" ||
    satisfaction.key === "verification.completed"
  )
    return "non-resource";
  if (
    satisfaction.key.startsWith("approval.") ||
    satisfaction.key === "planner.failure" ||
    satisfaction.key === "blocker.resolved" ||
    satisfaction.key.startsWith("requirement.resolved.")
  )
    return "work";
  return "unknown";
}

export function pinLegacyRequirementResourceScopes(
  requirements: readonly WorkRequirement[],
  policyContext: WorkDagPolicyContext | null | undefined,
): WorkRequirement[] {
  if (!policyContext) return normalizeWorkRequirements(requirements);
  const primaryResource = policyContext.repository ? "repo:" + policyContext.repository.repositoryId : null;
  const authorized = new Set(Object.keys(policyContext.resourcePolicies ?? {}));
  if (primaryResource) authorized.add(primaryResource);
  return normalizeWorkRequirements(
    requirements.map((requirement) => {
      if (requirement.resource !== undefined) {
        if (requirement.resource === null) return requirement;
        const canonical = canonicalResourceIdentity(requirement.resource, primaryResource);
        if (canonical === null && requirement.resource === "workspace" && !primaryResource) {
          return { ...requirement, resource: null };
        }
        if (!canonical || !authorized.has(canonical)) throw new Error("WORK_REQUIREMENT_RESOURCE_NOT_AUTHORIZED");
        return { ...requirement, resource: canonical };
      }
      const scope = requirementResourceScope(requirement, policyContext);
      if (scope === "resource") {
        if (primaryResource && authorized.has(primaryResource)) return { ...requirement, resource: primaryResource };
        return requirement;
      }
      if (scope === "work" || scope === "non-resource") return { ...requirement, resource: null };
      return requirement;
    }),
  );
}

export function normalizeWorkRequirements(value: readonly WorkRequirement[]): WorkRequirement[] {
  if (!Array.isArray(value) || value.length > 200) throw new Error("INVALID_WORK_REQUIREMENT");
  const ids = new Set<string>();
  return value.map((raw) => {
    if (
      !raw ||
      typeof raw !== "object" ||
      !ID.test(raw.id) ||
      (raw.source !== "user" && raw.source !== "source") ||
      (raw.strength !== "required" && raw.strength !== "preferred")
    ) {
      throw new Error("INVALID_WORK_REQUIREMENT");
    }
    if (ids.has(raw.id)) throw new Error("DUPLICATE_WORK_REQUIREMENT");
    if (
      raw.resource !== undefined &&
      raw.resource !== null &&
      (typeof raw.resource !== "string" || !raw.resource.trim() || raw.resource.length > 200)
    ) {
      throw new Error("INVALID_WORK_REQUIREMENT");
    }
    ids.add(raw.id);
    validateRequirementPredicate(raw.condition);
    validateRequirementPredicate(raw.satisfaction);
    if (raw.executionConstraints !== undefined) {
      if (!Array.isArray(raw.executionConstraints) || raw.executionConstraints.length > 20) {
        throw new Error("INVALID_WORK_REQUIREMENT_EXECUTION_CONSTRAINT");
      }
      const constraintIds = new Set<string>();
      for (const constraint of raw.executionConstraints) {
        if (
          !constraint ||
          typeof constraint !== "object" ||
          !ID.test(constraint.id) ||
          constraintIds.has(constraint.id) ||
          (constraint.strength !== "required" && constraint.strength !== "preferred") ||
          !/^[a-z][a-z0-9._-]{0,127}$/.test(constraint.dimension) ||
          constraint.operator !== "equals" ||
          typeof constraint.value !== "string" ||
          !constraint.value.trim() ||
          constraint.value.length > 200 ||
          constraint.value.trim() !== constraint.value
        ) {
          throw new Error("INVALID_WORK_REQUIREMENT_EXECUTION_CONSTRAINT");
        }
        constraintIds.add(constraint.id);
      }
    }
    const normalized: WorkRequirement = structuredClone(raw);
    if (normalized.executionConstraints) {
      normalized.executionConstraints.sort(
        (left, right) => left.dimension.localeCompare(right.dimension) || left.id.localeCompare(right.id),
      );
    }
    return normalized;
  });
}

export function normalizeUnresolvedWorkRequirements(
  value: readonly UnresolvedWorkRequirement[],
): UnresolvedWorkRequirement[] {
  if (!Array.isArray(value) || value.length > 200) throw new Error("INVALID_WORK_REQUIREMENT");
  const ids = new Set<string>();
  return value.map((raw) => {
    if (
      !raw ||
      typeof raw !== "object" ||
      !ID.test(raw.id) ||
      (raw.source !== "user" && raw.source !== "source") ||
      (raw.strength !== "required" && raw.strength !== "preferred") ||
      typeof raw.text !== "string" ||
      !raw.text.trim() ||
      raw.text.length > 10_000 ||
      typeof raw.reason !== "string" ||
      !ID.test(raw.reason)
    ) {
      throw new Error("INVALID_WORK_REQUIREMENT");
    }
    if (ids.has(raw.id)) throw new Error("DUPLICATE_WORK_REQUIREMENT");
    ids.add(raw.id);
    return { ...structuredClone(raw), text: raw.text.trim() };
  });
}

export function normalizePinnedPolicyObligations(value: readonly DagObligation[]): DagObligation[] {
  if (!Array.isArray(value) || value.length > 500) throw new Error("INVALID_POLICY_OBLIGATION");
  const ids = new Set<string>();
  return value.map((raw) => {
    if (!raw || typeof raw !== "object" || !ID.test(raw.id) || ids.has(raw.id)) {
      throw new Error("INVALID_POLICY_OBLIGATION");
    }
    if (
      raw.resource !== undefined &&
      raw.resource !== null &&
      (typeof raw.resource !== "string" || !raw.resource.trim())
    ) {
      throw new Error("INVALID_POLICY_OBLIGATION");
    }
    const validate = (predicate: DagPredicate) => {
      if (predicate.kind === "resource_active") return;
      validateRequirementPredicate(predicate);
    };
    validate(raw.condition);
    validate(raw.satisfaction);
    ids.add(raw.id);
    return structuredClone(raw);
  });
}

export function policyObligations(workflow: WorkflowDefinition): DagObligation[] {
  const obligations: DagObligation[] = [];
  const conditionalChange = workflow.change?.mode === "conditional_code_change";
  const changedDelivery =
    workflow.change?.mode === "code_change" || workflow.change?.mode === "conditional_code_change";
  const changedCondition: DagPredicate = { kind: "fact", key: "workspace.changed", equals: true };
  const add = (id: string, satisfaction: DagPredicate, condition: DagPredicate = { kind: "always" }) => {
    if (!obligations.some((item) => item.id === id)) {
      obligations.push({ id, condition, satisfaction });
    }
  };
  for (const evidenceType of workflow.validation.requiredEvidence) {
    add(
      "policy:evidence:" + evidenceType,
      { kind: "evidence", type: evidenceType },
      conditionalChange ? changedCondition : { kind: "always" },
    );
  }
  for (const gate of workflow.completion.require) {
    switch (gate) {
      case "required_evidence_passed":
        break;
      case "latest_work_attempt_succeeded":
        add("policy:latest_work_attempt_succeeded", {
          kind: "fact",
          key: "attempt.latest_succeeded",
          equals: true,
        });
        break;
      case "no_unresolved_blocker":
        add("policy:no_unresolved_blocker", { kind: "no_blocker" });
        break;
      case "review_accepted":
        add("policy:review_accepted", { kind: "fact", key: "review.accepted", equals: true });
        break;
      case "required_approvals_approved": {
        const requiredApprovals = workflow.completion.requiredApprovals ?? [];
        if (requiredApprovals.length === 0) {
          add(
            "policy:required_approvals_approved",
            {
              kind: "fact",
              key: "approval.required_approved",
              equals: true,
            },
            conditionalChange ? changedCondition : { kind: "always" },
          );
          break;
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
        break;
      }
      case "publication_succeeded":
        add(
          "policy:publication_succeeded",
          { kind: "fact", key: "publication.succeeded", equals: true },
          changedDelivery ? changedCondition : { kind: "always" },
        );
        break;
      case "change_request_created":
        add(
          "policy:change_request_created",
          { kind: "fact", key: "change_request.created", equals: true },
          changedDelivery ? changedCondition : { kind: "always" },
        );
        break;
    }
  }
  return obligations;
}

export function effectiveObligations(
  _workflow: WorkflowDefinition,
  requirements: readonly WorkRequirement[],
  unresolved: readonly UnresolvedWorkRequirement[] = [],
  pinnedPolicyObligations: readonly DagObligation[] = [],
): DagObligation[] {
  const result: DagObligation[] = [];
  const ids = new Set(result.map((item) => item.id));
  const add = (obligation: DagObligation) => {
    if (ids.has(obligation.id)) throw new Error("WORK_REQUIREMENT_POLICY_ID_CONFLICT");
    ids.add(obligation.id);
    result.push(structuredClone(obligation));
  };
  for (const obligation of normalizePinnedPolicyObligations(pinnedPolicyObligations)) add(obligation);
  for (const requirement of requirements) {
    if (requirement.strength !== "required") continue;
    add({
      id: requirement.id,
      condition: structuredClone(requirement.condition),
      satisfaction: structuredClone(requirement.satisfaction),
      ...(requirement.resource !== undefined ? { resource: requirement.resource } : {}),
    });
  }
  for (const requirement of unresolved) {
    if (requirement.strength !== "required") continue;
    add({
      id: requirement.id,
      condition: { kind: "always" },
      satisfaction: { kind: "fact", key: "requirement.resolved." + requirement.id, equals: true },
    });
  }
  return result;
}

function obligationSemanticDigest(obligation: DagObligation): string {
  return stableDigest({
    condition: obligation.condition,
    satisfaction: obligation.satisfaction,
    resource: obligation.resource ?? null,
  });
}

export function classifyRequirementUpdateImpact(
  workflow: WorkflowDefinition,
  previousRequirements: readonly WorkRequirement[],
  nextRequirements: readonly WorkRequirement[],
  previousUnresolved: readonly UnresolvedWorkRequirement[] = [],
  nextUnresolved: readonly UnresolvedWorkRequirement[] = previousUnresolved,
  pinnedPolicyObligations: readonly DagObligation[] = [],
): RequirementUpdateImpact {
  const previousById = new Map<string, WorkRequirement | UnresolvedWorkRequirement>([
    ...previousRequirements.map((item) => [item.id, item] as const),
    ...previousUnresolved.map((item) => [item.id, item] as const),
  ]);
  const nextById = new Map<string, WorkRequirement | UnresolvedWorkRequirement>([
    ...nextRequirements.map((item) => [item.id, item] as const),
    ...nextUnresolved.map((item) => [item.id, item] as const),
  ]);
  const changedRequirementIds = [...new Set([...previousById.keys(), ...nextById.keys()])]
    .filter((id) => {
      const previous = previousById.get(id);
      const next = nextById.get(id);
      if (!previous || !next) return true;
      return stableDigest(previous) !== stableDigest(next);
    })
    .sort();
  let executionConstraintChanged = false;
  let nonExecutionRequirementChanged = false;
  for (const id of changedRequirementIds) {
    const previous = previousById.get(id);
    const next = nextById.get(id);
    if (!previous && next) continue;
    if (!previous || !next || !("satisfaction" in previous) || !("satisfaction" in next)) {
      nonExecutionRequirementChanged = true;
      continue;
    }
    const previousSemantic = { ...previous };
    const nextSemantic = { ...next };
    delete previousSemantic.executionConstraints;
    delete nextSemantic.executionConstraints;
    if (stableDigest(previousSemantic) !== stableDigest(nextSemantic)) {
      nonExecutionRequirementChanged = true;
    } else if (stableDigest(previous.executionConstraints ?? []) !== stableDigest(next.executionConstraints ?? [])) {
      executionConstraintChanged = true;
    }
  }

  const previousObligations = effectiveObligations(
    workflow,
    previousRequirements,
    previousUnresolved,
    pinnedPolicyObligations,
  );
  const nextObligations = effectiveObligations(workflow, nextRequirements, nextUnresolved, pinnedPolicyObligations);
  const previousSemantics = new Set(previousObligations.map(obligationSemanticDigest));
  const nextSemantics = new Set(nextObligations.map(obligationSemanticDigest));
  const addedRequiredObligationIds = nextObligations
    .filter((item) => !previousSemantics.has(obligationSemanticDigest(item)))
    .map((item) => item.id)
    .sort();
  const removedRequiredObligationIds = previousObligations
    .filter((item) => !nextSemantics.has(obligationSemanticDigest(item)))
    .map((item) => item.id)
    .sort();

  const kinds: RequirementUpdateImpactKind[] = [];
  if (nonExecutionRequirementChanged || removedRequiredObligationIds.length > 0) {
    kinds.push("semantics_changed");
  }
  if (executionConstraintChanged || addedRequiredObligationIds.length > 0) {
    kinds.push("execution_contract_changed");
  }
  if (kinds.length === 0) kinds.push("compatible_stricter");

  return {
    kinds,
    changedRequirementIds,
    addedRequiredObligationIds,
    removedRequiredObligationIds,
  };
}
export function policyIdentity(
  workflowId: string,
  workflowVersion: number,
  workflow: WorkflowDefinition,
): {
  policyRef: string;
  policyDigest: string;
} {
  return {
    policyRef: workflowId + "@" + workflowVersion,
    policyDigest: stableDigest(workflow),
  };
}

export function outputRequirementSemanticsDigest(
  obligations: readonly DagObligation[],
  outputKind: "fact" | "evidence" | "artifact",
  keyOrType: string,
  canonicalResource: string | null,
  relevantPolicyDigest: string,
  contractDigest: string,
): string {
  const scoped = obligations
    .filter((obligation) => {
      const satisfaction = obligation.satisfaction;
      const matches =
        (outputKind === "fact" && satisfaction.kind === "fact" && satisfaction.key === keyOrType) ||
        (outputKind === "evidence" && satisfaction.kind === "evidence" && satisfaction.type === keyOrType) ||
        (outputKind === "artifact" && satisfaction.kind === "artifact" && satisfaction.type === keyOrType);
      if (!matches) return false;
      return canonicalResourceIdentity(obligation.resource, canonicalResource) === canonicalResource;
    })
    .map((obligation) => ({
      id: obligation.id,
      condition: obligation.condition,
      satisfaction: obligation.satisfaction,
      resource: canonicalResourceIdentity(obligation.resource, canonicalResource),
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return stableDigest({
    version: "output-requirement-semantics@1",
    outputKind,
    keyOrType,
    resource: canonicalResource,
    relevantPolicyDigest,
    contractDigest,
    obligations: scoped,
  });
}

/** Read-only compatibility digest for pre-output-contract rows in the legacy single-node engine. */
export function legacyEvidenceRequirementSemanticsDigest(
  workflow: WorkflowDefinition,
  requirements: readonly WorkRequirement[],
  evidenceType: string,
  pinnedPolicyObligations: readonly DagObligation[] = [],
  policyContextDigest = "",
): string {
  return stableDigest({
    policyContextDigest,
    obligations: effectiveObligations(workflow, requirements, [], pinnedPolicyObligations)
      .filter((item) => item.satisfaction.kind === "evidence" && item.satisfaction.type === evidenceType)
      .sort((a, b) => a.id.localeCompare(b.id)),
  });
}

/** Compatibility wrapper for callers that still evaluate Work-wide Evidence semantics. */
export function evidenceRequirementSemanticsDigest(
  workflow: WorkflowDefinition,
  requirements: readonly WorkRequirement[],
  evidenceType: string,
  pinnedPolicyObligations: readonly DagObligation[] = [],
  policyContextDigest = "",
): string {
  return outputRequirementSemanticsDigest(
    effectiveObligations(workflow, requirements, [], pinnedPolicyObligations),
    "evidence",
    evidenceType,
    null,
    policyContextDigest,
    "legacy-evidence-contract:" + evidenceType,
  );
}
export function effectiveRequirementDigest(
  workflowId: string,
  workflowVersion: number,
  workflow: WorkflowDefinition,
  requirements: readonly WorkRequirement[],
  unresolved: readonly UnresolvedWorkRequirement[] = [],
  originalRequestDigest = "",
  policyContextDigest = "",
  pinnedPolicyObligations: readonly DagObligation[] = [],
): string {
  const policy = policyIdentity(workflowId, workflowVersion, workflow);
  return stableDigest({
    policyRef: policy.policyRef,
    policyDigest: policy.policyDigest,
    originalRequestDigest,
    policyContextDigest,
    requirements: normalizeWorkRequirements(requirements)
      .map((requirement) => ({
        id: requirement.id,
        executionConstraints: [...(requirement.executionConstraints ?? [])].sort(
          (left, right) => left.dimension.localeCompare(right.dimension) || left.id.localeCompare(right.id),
        ),
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    obligations: effectiveObligations(workflow, requirements, unresolved, pinnedPolicyObligations),
  });
}
