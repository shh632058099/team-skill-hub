import {
  canonicalResourceIdentity,
  stableDigest,
  type DagGraph,
  type DagKind,
  type DagNode,
  type DagObligation,
  type DagScalar,
} from "./work-dag.js";
import type { WorkDagPolicyContext } from "./work-dag-policy-context.js";
import type { WorkRequirement } from "./work-dag-requirements.js";
import { createVerificationExecutionContractFromMetadata } from "./config-verification-provider.js";
import {
  createCapabilityDescriptor,
  createCapabilityProviderDescriptor,
  createExecutionContractSnapshot,
  type ExecutionContractSnapshot,
} from "./capability-provider.js";
import type { DagNodeResult } from "./work-dag-runtime.js";
import { isSshTargetEnvironmentIdentity } from "./verification-policy.js";

export const WORK_DAG_OUTPUT_CONTRACT_VERSION = "work-dag-output-contracts@2";
const LEGACY_WORK_DAG_OUTPUT_CONTRACT_VERSION = "work-dag-output-contracts@1";

export type WorkDagOutputValueType = "string" | "number" | "boolean" | "null";
export type WorkDagOutputScope = "global" | "work" | "attempt" | "execution" | "resource" | "event";
export type WorkDagOutputConsumer =
  "requirement_condition" | "requirement_satisfaction" | "node_requirement" | "edge_predicate" | "planner_context";

export interface WorkDagOutputProducer {
  kind: DagKind | "platform";
  capability?: string;
  resource: string | null;
  providerId?: string;
  providerVersion?: string;
  executionContractId?: string;
}

export interface WorkDagOutputValidity {
  subject: "none" | "work_subject" | "resource_subject";
  requirementSemantics: "none" | "required";
  policyContext: "none" | "required";
  environment: "none" | "required";
}

export interface WorkDagOutputContract {
  kind: "fact" | "evidence" | "artifact";
  key: string;
  valueType?: WorkDagOutputValueType;
  producers: WorkDagOutputProducer[];
  consumers: WorkDagOutputConsumer[];
  scope: WorkDagOutputScope;
  validity: WorkDagOutputValidity;
  maySatisfyRequirement: boolean;
  cardinality: "latest_state" | "append_only_event";
  verifierIdentity?: { kind: "exact" | "pattern"; value: string };
  requiresSubjectBinding?: boolean;
  requiresResourceBinding?: boolean;
  digest: string;
}

export function workDagOutputContractCompatibilityDigest(contract: WorkDagOutputContract): string {
  return stableDigest({
    kind: contract.kind,
    key: contract.key,
    valueType: contract.valueType ?? null,
    scope: contract.scope,
    validity: contract.validity,
    maySatisfyRequirement: contract.maySatisfyRequirement,
    cardinality: contract.cardinality,
    verifierIdentity: contract.verifierIdentity ?? null,
    requiresSubjectBinding: contract.requiresSubjectBinding ?? null,
    requiresResourceBinding: contract.requiresResourceBinding ?? null,
  });
}

export interface WorkDagOutputContractSnapshot {
  version: string;
  digest: string;
  policyContextDigest: string;
  primaryResource: string | null;
  requirementIds: string[];
  facts: Record<string, WorkDagOutputContract>;
  evidence: Record<string, WorkDagOutputContract>;
  artifacts: Record<string, WorkDagOutputContract>;
  /** Immutable provider contracts pinned to each verification node/step. Absent only on legacy v1 snapshots. */
  executionContracts?: Record<string, ExecutionContractSnapshot>;
}

export interface CreateWorkDagOutputContractSnapshotInput {
  graph: DagGraph;
  policyContext?: WorkDagPolicyContext;
  obligations?: readonly DagObligation[];
  requirementIds?: readonly string[];
  policyRequiredEvidence?: readonly string[];
  requirements?: readonly WorkRequirement[];
}

const FACT_KEY = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/;
const ARTIFACT_TYPE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/;
const SUBJECT_NONE: WorkDagOutputValidity = {
  subject: "none",
  requirementSemantics: "none",
  policyContext: "none",
  environment: "none",
};
const RESOURCE_STATE: WorkDagOutputValidity = {
  subject: "resource_subject",
  requirementSemantics: "none",
  policyContext: "none",
  environment: "none",
};
const RESOURCE_DECISION: WorkDagOutputValidity = {
  subject: "resource_subject",
  requirementSemantics: "required",
  policyContext: "required",
  environment: "none",
};
const RESOURCE_EVIDENCE: WorkDagOutputValidity = {
  subject: "resource_subject",
  requirementSemantics: "required",
  policyContext: "required",
  environment: "required",
};
const WORK_DECISION: WorkDagOutputValidity = {
  subject: "work_subject",
  requirementSemantics: "required",
  policyContext: "required",
  environment: "none",
};
const PLANNER_ONLY: WorkDagOutputConsumer[] = ["planner_context"];
const SATISFACTION: WorkDagOutputConsumer[] = ["requirement_satisfaction", "planner_context"];
const PREDICATE: WorkDagOutputConsumer[] = [
  "requirement_condition",
  "requirement_satisfaction",
  "node_requirement",
  "edge_predicate",
  "planner_context",
];

function canonicalResource(resource: string | null | undefined, primaryResource: string | null): string | null {
  return canonicalResourceIdentity(resource, primaryResource);
}

function producerForNode(node: DagNode, primaryResource: string | null): WorkDagOutputProducer {
  return {
    kind: node.kind,
    capability: node.capability,
    resource: canonicalResource(node.resource, primaryResource),
  };
}

function producerKey(producer: WorkDagOutputProducer): string {
  return [
    producer.kind,
    producer.capability ?? "",
    producer.resource ?? "",
    producer.providerId ?? "",
    producer.providerVersion ?? "",
    producer.executionContractId ?? "",
  ].join("|");
}

function addContract(
  target: Record<string, WorkDagOutputContract>,
  input: Omit<WorkDagOutputContract, "digest">,
): void {
  const previous = target[input.key];
  if (previous) {
    const { producers: _previousProducers, digest: _previousDigest, ...previousSemantics } = previous;
    const { producers: _nextProducers, ...nextSemantics } = input;
    nextSemantics.consumers = [...new Set(nextSemantics.consumers)].sort();
    if (stableDigest(previousSemantics) !== stableDigest(nextSemantics)) {
      throw new Error("DAG_OUTPUT_CONTRACT_CONFLICT");
    }
  }
  const producers = [...(previous?.producers ?? [])];
  for (const producer of input.producers) {
    if (!producers.some((item) => producerKey(item) === producerKey(producer))) producers.push(producer);
  }
  producers.sort((a, b) => producerKey(a).localeCompare(producerKey(b)));
  const contract = {
    ...input,
    producers,
    consumers: [...new Set(input.consumers)].sort(),
    digest: "",
  };
  const { digest: _unusedDigest, ...contractPayload } = contract;
  contract.digest = stableDigest(contractPayload);
  target[input.key] = contract;
}

function addNodeFact(
  facts: Record<string, WorkDagOutputContract>,
  key: string,
  nodes: readonly DagNode[],
  primaryResource: string | null,
  options: {
    valueType?: WorkDagOutputValueType;
    scope: WorkDagOutputScope;
    validity: WorkDagOutputValidity;
    consumers?: WorkDagOutputConsumer[];
    maySatisfyRequirement?: boolean;
    cardinality?: "latest_state" | "append_only_event";
    producers?: WorkDagOutputProducer[];
  },
): void {
  addContract(facts, {
    kind: "fact",
    key,
    ...(options.valueType ? { valueType: options.valueType } : {}),
    producers: options.producers ?? nodes.map((node) => producerForNode(node, primaryResource)),
    consumers: options.consumers ?? PLANNER_ONLY,
    scope: options.scope,
    validity: options.validity,
    maySatisfyRequirement: options.maySatisfyRequirement ?? false,
    cardinality: options.cardinality ?? "latest_state",
  });
}

function addPlatformFact(
  facts: Record<string, WorkDagOutputContract>,
  key: string,
  valueType: WorkDagOutputValueType,
  options: {
    scope: WorkDagOutputScope;
    validity?: WorkDagOutputValidity;
    consumers?: WorkDagOutputConsumer[];
    maySatisfyRequirement?: boolean;
    cardinality?: "latest_state" | "append_only_event";
  },
): void {
  addContract(facts, {
    kind: "fact",
    key,
    valueType,
    producers: [{ kind: "platform", resource: null }],
    consumers: options.consumers ?? PLANNER_ONLY,
    scope: options.scope,
    validity: options.validity ?? SUBJECT_NONE,
    maySatisfyRequirement: options.maySatisfyRequirement ?? false,
    cardinality: options.cardinality ?? "latest_state",
  });
}

function addEvidence(
  evidence: Record<string, WorkDagOutputContract>,
  key: string,
  nodes: readonly DagNode[],
  primaryResource: string | null,
  verifierIdentity: WorkDagOutputContract["verifierIdentity"],
  options: {
    consumers?: WorkDagOutputConsumer[];
    scope?: WorkDagOutputScope;
    validity?: WorkDagOutputValidity;
    maySatisfyRequirement?: boolean;
    requiresSubjectBinding?: boolean;
    requiresResourceBinding?: boolean;
    producers?: WorkDagOutputProducer[];
  } = {},
): void {
  addContract(evidence, {
    kind: "evidence",
    key,
    producers: options.producers ?? nodes.map((node) => producerForNode(node, primaryResource)),
    consumers: options.consumers ?? [...SATISFACTION, "node_requirement", "edge_predicate"],
    scope: options.scope ?? "resource",
    validity: options.validity ?? RESOURCE_EVIDENCE,
    maySatisfyRequirement: options.maySatisfyRequirement ?? true,
    cardinality: "append_only_event",
    ...(verifierIdentity ? { verifierIdentity } : {}),
    requiresSubjectBinding: options.requiresSubjectBinding ?? true,
    requiresResourceBinding: options.requiresResourceBinding ?? true,
  });
}

function addArtifact(
  artifacts: Record<string, WorkDagOutputContract>,
  key: string,
  nodes: readonly DagNode[],
  primaryResource: string | null,
  options: {
    consumers?: WorkDagOutputConsumer[];
    scope?: WorkDagOutputScope;
    validity?: WorkDagOutputValidity;
    maySatisfyRequirement?: boolean;
    requiresSubjectBinding?: boolean;
    requiresResourceBinding?: boolean;
    producers?: WorkDagOutputProducer[];
  } = {},
): void {
  addContract(artifacts, {
    kind: "artifact",
    key,
    producers: options.producers ?? nodes.map((node) => producerForNode(node, primaryResource)),
    consumers: options.consumers ?? SATISFACTION,
    scope: options.scope ?? "resource",
    validity: options.validity ?? RESOURCE_DECISION,
    maySatisfyRequirement: options.maySatisfyRequirement ?? true,
    cardinality: "append_only_event",
    requiresSubjectBinding: options.requiresSubjectBinding ?? true,
    requiresResourceBinding: options.requiresResourceBinding ?? true,
  });
}

export function createWorkDagOutputContractSnapshot(
  input: CreateWorkDagOutputContractSnapshotInput,
): WorkDagOutputContractSnapshot {
  const primaryResource = input.policyContext?.repository?.repositoryId
    ? "repo:" + input.policyContext.repository.repositoryId
    : null;
  const facts: Record<string, WorkDagOutputContract> = {};
  const evidence: Record<string, WorkDagOutputContract> = {};
  const artifacts: Record<string, WorkDagOutputContract> = {};
  const nodes = input.graph.nodes;
  const agents = nodes.filter((node) => node.kind === "agent");
  const mutatingAgents = agents.filter((node) => node.mutates);
  const verifiers = nodes.filter((node) => node.kind === "verification");
  const reviewers = nodes.filter((node) => node.kind === "review");
  const approvals = nodes.filter((node) => node.kind === "approval");
  const publications = nodes.filter((node) => node.kind === "publication");
  const prepares = publications.filter((node) => node.capability === "prepare");
  const pushes = publications.filter((node) => node.capability === "push");
  const changeRequests = nodes.filter((node) => node.kind === "change_request" && node.capability === "create");
  const waits = nodes.filter((node) => node.kind === "wait");

  addNodeFact(facts, "agent.completed", agents, primaryResource, {
    valueType: "boolean",
    scope: "execution",
    validity: SUBJECT_NONE,
    consumers: SATISFACTION,
    maySatisfyRequirement: true,
  });
  addNodeFact(facts, "workspace.changed", [...agents, ...reviewers, ...verifiers], primaryResource, {
    valueType: "boolean",
    scope: "resource",
    validity: RESOURCE_STATE,
    consumers: PREDICATE,
    maySatisfyRequirement: true,
  });
  addNodeFact(facts, "workspace.changed_repositories", [...agents, ...reviewers, ...verifiers], primaryResource, {
    valueType: "string",
    scope: "resource",
    validity: RESOURCE_STATE,
    consumers: PREDICATE,
    maySatisfyRequirement: false,
  });
  addNodeFact(facts, "verification.completed", verifiers, primaryResource, {
    valueType: "boolean",
    scope: "execution",
    validity: SUBJECT_NONE,
  });
  addNodeFact(facts, "verification.stale", verifiers, primaryResource, {
    valueType: "boolean",
    scope: "resource",
    validity: RESOURCE_STATE,
  });
  for (const key of [
    "review.accepted",
    "review.rework",
    "review.rejected",
    "review.agent_failed",
    "review.stale",
    "review.agent_invalid",
  ]) {
    addNodeFact(facts, key, reviewers, primaryResource, {
      valueType: "boolean",
      scope: "resource",
      validity: RESOURCE_DECISION,
      consumers: key === "review.accepted" ? SATISFACTION : PLANNER_ONLY,
      maySatisfyRequirement: key === "review.accepted",
    });
  }
  addNodeFact(facts, "publication.prepared", prepares, primaryResource, {
    valueType: "boolean",
    scope: "resource",
    validity: RESOURCE_DECISION,
  });
  addNodeFact(facts, "publication.succeeded", pushes, primaryResource, {
    valueType: "boolean",
    scope: "resource",
    validity: RESOURCE_DECISION,
    consumers: SATISFACTION,
    maySatisfyRequirement: true,
  });
  addNodeFact(facts, "change_request.created", changeRequests, primaryResource, {
    valueType: "boolean",
    scope: "resource",
    validity: RESOURCE_DECISION,
    consumers: SATISFACTION,
    maySatisfyRequirement: true,
  });
  for (const capability of ["work_completion", "publish_work_branch"]) {
    addNodeFact(
      facts,
      "approval." + capability,
      approvals.filter((node) => node.capability === capability),
      primaryResource,
      {
        valueType: "boolean",
        scope: "work",
        validity: WORK_DECISION,
      },
    );
  }
  for (const node of waits) {
    addNodeFact(facts, "wait." + node.capability, [node], primaryResource, {
      valueType: "boolean",
      scope: "event",
      validity: SUBJECT_NONE,
      consumers: PREDICATE,
      maySatisfyRequirement: true,
      cardinality: "append_only_event",
    });
  }
  addNodeFact(facts, "wait.signal_digest", waits, primaryResource, {
    valueType: "string",
    scope: "event",
    validity: SUBJECT_NONE,
    cardinality: "append_only_event",
  });

  addPlatformFact(facts, "attempt.latest_succeeded", "boolean", {
    scope: "attempt",
    consumers: SATISFACTION,
    maySatisfyRequirement: true,
  });
  addPlatformFact(facts, "approval.required_approved", "boolean", {
    scope: "work",
    validity: WORK_DECISION,
    consumers: SATISFACTION,
    maySatisfyRequirement: true,
  });
  addPlatformFact(facts, "blocker.resolved", "boolean", {
    scope: "work",
    cardinality: "append_only_event",
  });
  addPlatformFact(facts, "planner.failure", "string", { scope: "work" });

  const knownFactKeys = new Set<string>();
  for (const obligation of input.obligations ?? []) {
    for (const predicate of [obligation.condition, obligation.satisfaction]) {
      if (predicate.kind === "fact") knownFactKeys.add(predicate.key);
    }
  }
  for (const key of knownFactKeys) {
    const approval =
      /^approval\.(work_completion|publish_work_branch)\.(workspace_revision|publication_artifact)\.approved$/.exec(
        key,
      );
    if (approval) {
      addPlatformFact(facts, key, "boolean", {
        scope: "work",
        validity: WORK_DECISION,
        consumers: SATISFACTION,
        maySatisfyRequirement: true,
      });
    }
  }
  const requirementIds = [...new Set(input.requirementIds ?? [])].sort();
  for (const id of requirementIds) {
    if (FACT_KEY.test(id)) {
      addPlatformFact(facts, "requirement.resolved." + id, "boolean", {
        scope: "work",
        validity: WORK_DECISION,
        consumers: SATISFACTION,
        maySatisfyRequirement: true,
      });
    }
  }

  addEvidence(
    evidence,
    "expert_result",
    agents,
    primaryResource,
    { kind: "exact", value: "team-skill-hub" },
    {
      scope: "execution",
      validity: SUBJECT_NONE,
      consumers: SATISFACTION,
      maySatisfyRequirement: true,
      requiresSubjectBinding: false,
      requiresResourceBinding: false,
    },
  );
  addEvidence(
    evidence,
    "publication",
    pushes,
    primaryResource,
    { kind: "exact", value: "team-skill-hub-publication" },
    { validity: RESOURCE_DECISION },
  );
  const verificationTypes = new Set<string>([
    ...verifiers.map((node) => node.capability),
    ...(input.policyRequiredEvidence ?? []).filter((type) => type !== "expert_result" && type !== "publication"),
  ]);
  for (const resourcePolicy of [
    ...(input.policyContext?.repository ? [input.policyContext.repository] : []),
    ...Object.values(input.policyContext?.resourcePolicies ?? {}).map((policy) => policy.repository),
  ]) {
    for (const type of [
      ...(resourcePolicy.requiredEvidence ?? []).filter((type) => type !== "expert_result" && type !== "publication"),
      ...(resourcePolicy.verificationCapabilities ?? []).filter(
        (type) => type !== "expert_result" && type !== "publication",
      ),
    ]) {
      if (type && type !== "*") verificationTypes.add(type);
    }
  }
  const verificationBindings: Array<{
    node: DagNode;
    step: NonNullable<WorkDagPolicyContext["verificationStepContracts"]>[number];
    resourceIdentity: string;
    resourceKind: "git_repository" | "workspace";
    executionContractId: string;
    providerId: string;
    providerVersion: string;
  }> = [];
  for (const node of verifiers) {
    const canonicalResource = canonicalResourceIdentity(node.resource ?? "workspace", primaryResource);
    const resourcePolicy = canonicalResource?.startsWith("repo:")
      ? canonicalResource === primaryResource
        ? input.policyContext?.repository
        : input.policyContext?.resourcePolicies?.[canonicalResource]?.repository
      : input.policyContext?.repository;
    const configuredSteps =
      resourcePolicy?.verificationStepContracts ?? input.policyContext?.verificationStepContracts ?? [];
    const requiredFrameworks = new Set(
      (input.requirements ?? [])
        .filter(
          (requirement) =>
            requirement.strength === "required" &&
            requirement.satisfaction.kind === "evidence" &&
            requirement.satisfaction.type === node.capability &&
            canonicalResourceIdentity(requirement.resource ?? "workspace", primaryResource) === canonicalResource,
        )
        .flatMap((requirement) =>
          (requirement.executionConstraints ?? [])
            .filter((constraint) => constraint.strength === "required" && constraint.dimension === "method.framework")
            .map((constraint) => constraint.value),
        ),
    );
    const selectedSteps = configuredSteps.filter(
      (step) =>
        (step.evidenceType === node.capability || step.stepId === node.capability) &&
        (requiredFrameworks.size === 0 || (step.method && requiredFrameworks.has(step.method.framework))),
    );
    const resourceIdentity = canonicalResource ?? "workspace";
    const resourceKind = resourceIdentity.startsWith("repo:") ? "git_repository" : "workspace";
    for (const step of selectedSteps) {
      const capabilitySuffix = step.evidenceType === "build" ? "build" : "test";
      const providerId = `builtin.verification.${step.method?.framework ?? "command"}.${capabilitySuffix}`;
      verificationBindings.push({
        node,
        step,
        resourceIdentity,
        resourceKind,
        executionContractId: `${node.id}:${step.stepId}`,
        providerId,
        providerVersion: "1.0.0",
      });
    }
  }

  for (const type of [...verificationTypes].sort()) {
    const bindings = verificationBindings.filter((binding) => binding.step.evidenceType === type);
    const providerProducers: WorkDagOutputProducer[] = bindings.map((binding) => ({
      kind: "verification",
      capability: binding.node.capability,
      resource: canonicalResource(binding.node.resource, primaryResource),
      providerId: binding.providerId,
      providerVersion: binding.providerVersion,
      executionContractId: binding.executionContractId,
    }));
    addEvidence(
      evidence,
      type,
      verifiers.filter((node) => node.capability === type),
      primaryResource,
      { kind: "pattern", value: "^team-skill-hub-worker@1\\|policy:[a-f0-9]{16}$" },
      ...(providerProducers.length ? [{ producers: providerProducers }] : []),
    );
  }

  const executionContracts: Record<string, ExecutionContractSnapshot> = {};
  for (const binding of verificationBindings) {
    const outputContract = evidence[binding.step.evidenceType];
    if (!outputContract) continue;
    const contract = createVerificationExecutionContractFromMetadata(
      binding.step,
      binding.resourceIdentity,
      binding.resourceKind,
      outputContract.digest,
    );
    executionContracts[binding.executionContractId] = contract;
  }

  addArtifact(artifacts, "git_commit", prepares, primaryResource);
  addArtifact(artifacts, "change_request", changeRequests, primaryResource);
  addArtifact(artifacts, "report", agents, primaryResource, {
    consumers: PLANNER_ONLY,
    scope: "execution",
    validity: SUBJECT_NONE,
    maySatisfyRequirement: false,
    requiresSubjectBinding: false,
    requiresResourceBinding: false,
  });

  for (const node of nodes.filter((item) => item.kind === "external_action")) {
    const policy = input.policyContext?.externalActionPolicies?.[node.capability];
    if (!policy) continue;
    const outputs = {
      facts: Object.fromEntries(Object.entries(policy.outputs?.facts ?? {}).sort(([a], [b]) => a.localeCompare(b))),
      artifacts: [...new Set(policy.outputs?.artifacts ?? [])].sort(),
    };
    if (
      !policy.providerId ||
      !policy.providerVersion ||
      !policy.providerDescriptorDigest ||
      !policy.capabilityDescriptorDigest
    ) {
      // Older policy fixtures and persisted revisions may predate provider pinning.
      // Keep their legacy node-bound output semantics; newly registered providers always carry full metadata.
      for (const [key, valueType] of Object.entries(outputs.facts)) {
        if (FACT_KEY.test(key))
          addNodeFact(facts, key, [node], primaryResource, {
            valueType,
            scope: "resource",
            validity: RESOURCE_DECISION,
            consumers: SATISFACTION,
            maySatisfyRequirement: true,
          });
      }
      for (const type of outputs.artifacts) {
        if (ARTIFACT_TYPE.test(type)) addArtifact(artifacts, type, [node], primaryResource);
      }
      continue;
    }
    const capability = createCapabilityDescriptor({
      id: policy.capabilityId ?? "external.action.execute",
      version: policy.capabilityVersion ?? 1,
      inputSchemaRef: policy.inputSchemaRef ?? "work-dag-external-action@1",
      resourceKinds: ["external_resource"],
    });
    const provider = createCapabilityProviderDescriptor({
      id: policy.providerId,
      providerClass: "plugin",
      version: policy.providerVersion,
      executionTarget: policy.providerExecutionTarget ?? "hub",
      capabilities: [capability.id],
      permissions: policy.providerPermissions ?? ["external.action.execute"],
      sideEffectClass: policy.providerSideEffectClass ?? (policy.mutates ? "external_mutation" : "read_only"),
      idempotency: policy.providerIdempotency ?? "non_retryable",
    });
    if (
      capability.digest !== policy.capabilityDescriptorDigest ||
      provider.digest !== policy.providerDescriptorDigest
    ) {
      throw new Error("DAG_EXTERNAL_ACTION_PROVIDER_POLICY_TAMPERED");
    }
    const executionContractId = `${node.id}:external-action`;
    const executionContract = createExecutionContractSnapshot({
      id: `external-action.${node.id}`,
      version: 1,
      capability,
      provider,
      method: {},
      inputSchemaRef: capability.inputSchemaRef,
      inputDigest: stableDigest({
        capability: node.capability,
        mutates: policy.mutates,
        resourcePrefix: policy.resourcePrefix ?? null,
      }),
      outputContractDigest: stableDigest(outputs),
      resourceIdentity: canonicalResource(node.resource, primaryResource),
      timeoutMs: 3_600_000,
    });
    executionContracts[executionContractId] = executionContract;
    const providerProducer: WorkDagOutputProducer = {
      kind: "external_action",
      capability: node.capability,
      resource: canonicalResource(node.resource, primaryResource),
      providerId: executionContract.providerId,
      providerVersion: executionContract.providerVersion,
      executionContractId,
    };
    for (const [key, valueType] of Object.entries(outputs.facts)) {
      if (!FACT_KEY.test(key)) continue;
      addNodeFact(facts, key, [node], primaryResource, {
        valueType,
        scope: "resource",
        validity: RESOURCE_DECISION,
        consumers: SATISFACTION,
        maySatisfyRequirement: true,
        producers: [providerProducer],
      });
    }
    for (const type of outputs.artifacts) {
      if (ARTIFACT_TYPE.test(type)) {
        addArtifact(artifacts, type, [node], primaryResource, {
          requiresSubjectBinding: false,
          requiresResourceBinding: false,
          producers: [providerProducer],
        });
      }
    }
  }

  const contracts = {
    facts: Object.fromEntries(Object.entries(facts).sort(([a], [b]) => a.localeCompare(b))),
    evidence: Object.fromEntries(Object.entries(evidence).sort(([a], [b]) => a.localeCompare(b))),
    artifacts: Object.fromEntries(Object.entries(artifacts).sort(([a], [b]) => a.localeCompare(b))),
  };
  const snapshotWithoutDigest = {
    version: WORK_DAG_OUTPUT_CONTRACT_VERSION,
    policyContextDigest: input.policyContext?.digest ?? "",
    primaryResource,
    requirementIds,
    ...contracts,
    executionContracts: Object.fromEntries(Object.entries(executionContracts).sort(([a], [b]) => a.localeCompare(b))),
  };
  return {
    ...snapshotWithoutDigest,
    digest: stableDigest(snapshotWithoutDigest),
  };
}

export function getFactContract(key: string, context: WorkDagOutputContractSnapshot): WorkDagOutputContract | null {
  return context.facts[key] ?? null;
}

export function getEvidenceContract(
  type: string,
  context: WorkDagOutputContractSnapshot,
): WorkDagOutputContract | null {
  return context.evidence[type] ?? null;
}

export function getArtifactContract(
  type: string,
  context: WorkDagOutputContractSnapshot,
): WorkDagOutputContract | null {
  return context.artifacts[type] ?? null;
}

export function verifyWorkDagOutputContractSnapshot(context: WorkDagOutputContractSnapshot): boolean {
  if (
    (context.version !== WORK_DAG_OUTPUT_CONTRACT_VERSION &&
      context.version !== LEGACY_WORK_DAG_OUTPUT_CONTRACT_VERSION) ||
    !context.digest
  ) {
    return false;
  }
  const { digest, ...payload } = context;
  if (context.version === LEGACY_WORK_DAG_OUTPUT_CONTRACT_VERSION && "executionContracts" in context) return false;
  return digest === stableDigest(payload);
}

function valueMatches(type: WorkDagOutputValueType | undefined, value: DagScalar): boolean {
  if (!type) return false;
  if (type === "null") return value === null;
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === type;
}

function producerMatches(
  contract: WorkDagOutputContract,
  node: DagNode,
  context: WorkDagOutputContractSnapshot,
  providerIdentity?: {
    providerId?: string;
    providerVersion?: string;
    executionContractId?: string;
    executionContractDigest?: string;
  },
): boolean {
  const resource = canonicalResource(node.resource, context.primaryResource);
  return contract.producers.some(
    (producer) =>
      producer.kind === node.kind &&
      (producer.capability === undefined || producer.capability === "*" || producer.capability === node.capability) &&
      producer.resource === resource &&
      (producer.executionContractId === undefined ||
        (providerIdentity?.executionContractId === producer.executionContractId &&
          providerIdentity.providerId === producer.providerId &&
          providerIdentity.providerVersion === producer.providerVersion &&
          context.executionContracts?.[producer.executionContractId]?.providerId === producer.providerId &&
          context.executionContracts?.[producer.executionContractId]?.providerVersion === producer.providerVersion &&
          providerIdentity.executionContractDigest ===
            context.executionContracts?.[producer.executionContractId]?.digest)),
  );
}

function verifierIdentityMatches(contract: WorkDagOutputContract, identity: string): boolean {
  if (!contract.verifierIdentity) return false;
  if (contract.verifierIdentity.kind === "exact") return identity === contract.verifierIdentity.value;
  try {
    return new RegExp(contract.verifierIdentity.value).test(identity);
  } catch {
    return false;
  }
}

export function validateNodeOutputs(
  node: DagNode,
  result: DagNodeResult,
  context: WorkDagOutputContractSnapshot,
): string[] {
  if (!verifyWorkDagOutputContractSnapshot(context)) return ["DAG_OUTPUT_CONTRACT_SNAPSHOT_INVALID"];
  for (const fact of result.facts ?? []) {
    const contract = getFactContract(fact.key, context);
    if (!contract) return ["DAG_OUTPUT_FACT_CONTRACT_UNKNOWN"];
    if (!producerMatches(contract, node, context, result)) return ["DAG_OUTPUT_FACT_PRODUCER_FORBIDDEN"];
    if (!valueMatches(contract.valueType, fact.value)) return ["DAG_OUTPUT_FACT_VALUE_INVALID"];
  }
  for (const item of result.evidence ?? []) {
    const contract = getEvidenceContract(item.type, context);
    if (!contract) return ["DAG_OUTPUT_EVIDENCE_CONTRACT_UNKNOWN"];
    if (
      !producerMatches(contract, node, context, {
        providerId: item.providerId,
        providerVersion: item.providerVersion,
        executionContractId: item.executionContractId,
        executionContractDigest: item.executionContractDigest,
      })
    )
      return ["DAG_OUTPUT_EVIDENCE_PRODUCER_FORBIDDEN"];
    if (!verifierIdentityMatches(contract, item.verifierIdentity.trim())) {
      return ["DAG_OUTPUT_EVIDENCE_VERIFIER_UNTRUSTED"];
    }
    if (contract.validity.environment === "required") {
      const environmentIdentity = typeof item.environmentIdentity === "string" ? item.environmentIdentity.trim() : "";
      const environmentImageRef = typeof item.environmentImageRef === "string" ? item.environmentImageRef.trim() : "";
      const environmentImageDigest =
        typeof item.environmentImageDigest === "string" ? item.environmentImageDigest.trim() : "";
      const environmentRevision = item.environmentRevision;
      const isValidSshBinding =
        isSshTargetEnvironmentIdentity(environmentIdentity) &&
        environmentRevision === undefined &&
        !environmentImageRef &&
        !environmentImageDigest;
      if (!isValidSshBinding) {
        const identityMatch =
          /^workspace:([A-Za-z0-9][A-Za-z0-9._-]{0,199})\|rev:(0|[1-9][0-9]*)\|image:(sha256:[a-f0-9]{64})$/i.exec(
            environmentIdentity,
          );
        if (
          !Number.isSafeInteger(environmentRevision) ||
          Number(environmentRevision) < 0 ||
          !environmentImageRef ||
          environmentImageRef.length > 500 ||
          !/^sha256:[a-f0-9]{64}$/i.test(environmentImageDigest) ||
          !identityMatch ||
          Number(identityMatch[2]) !== environmentRevision ||
          identityMatch[3]!.toLowerCase() !== environmentImageDigest.toLowerCase()
        ) {
          return ["DAG_OUTPUT_EVIDENCE_ENVIRONMENT_BINDING_REQUIRED"];
        }
      }
    }
    if (contract.requiresSubjectBinding && !item.subjectRevision?.trim()) {
      return ["DAG_OUTPUT_EVIDENCE_BINDING_REQUIRED"];
    }
    if (contract.requiresResourceBinding && !item.resourceIdentity?.trim() && !node.resource) {
      return ["DAG_OUTPUT_EVIDENCE_BINDING_REQUIRED"];
    }
  }
  for (const item of result.artifacts ?? []) {
    const contract = getArtifactContract(item.type, context);
    if (!contract) return ["DAG_OUTPUT_ARTIFACT_CONTRACT_UNKNOWN"];
    if (!producerMatches(contract, node, context, result)) return ["DAG_OUTPUT_ARTIFACT_PRODUCER_FORBIDDEN"];
    if (contract.requiresSubjectBinding && !item.subjectRevision?.trim()) {
      return ["DAG_OUTPUT_ARTIFACT_BINDING_REQUIRED"];
    }
    if (contract.requiresResourceBinding && !item.resourceIdentity?.trim() && !node.resource) {
      return ["DAG_OUTPUT_ARTIFACT_BINDING_REQUIRED"];
    }
  }
  return [];
}

export function buildProviderExecutionDiagnostics(input: {
  graph: DagGraph;
  requirements: readonly WorkRequirement[];
  policyObligations?: readonly DagObligation[];
  snapshot: WorkDagOutputContractSnapshot | null;
  evidence: readonly {
    evidenceId: string;
    type: string;
    passed: boolean;
    sourceExecutionId: string;
    verificationStepId?: string | null;
    executionContractId?: string | null;
    executionContractDigest?: string | null;
    providerId?: string | null;
    providerVersion?: string | null;
    stale?: boolean;
  }[];
}) {
  const contracts = input.snapshot?.executionContracts ?? {};
  return Object.entries(contracts)
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([executionContractId, contract]) => {
      const separator = executionContractId.lastIndexOf(":");
      if (separator <= 0) return [];
      const nodeId = executionContractId.slice(0, separator);
      const stepId = executionContractId.slice(separator + 1);
      const node = input.graph.nodes.find((candidate) => candidate.id === nodeId);
      if (!node) return [];
      const userObligationIds = input.requirements
        .filter((requirement) => {
          if (requirement.strength !== "required" || requirement.satisfaction.kind !== "evidence") return false;
          if (requirement.satisfaction.type !== node.capability) return false;
          if (
            requirement.resource &&
            canonicalResourceIdentity(requirement.resource, input.snapshot?.primaryResource ?? null) !==
              canonicalResourceIdentity(node.resource ?? "workspace", input.snapshot?.primaryResource ?? null)
          )
            return false;
          const requiredFrameworks = (requirement.executionConstraints ?? [])
            .filter((constraint) => constraint.strength === "required" && constraint.dimension === "method.framework")
            .map((constraint) => constraint.value);
          return requiredFrameworks.length === 0 || requiredFrameworks.includes(contract.method.framework ?? "");
        })
        .map((requirement) => requirement.id)
        .sort();
      const policyObligationIds = (input.policyObligations ?? [])
        .filter((obligation) => {
          if (obligation.satisfaction.kind !== "evidence" || obligation.satisfaction.type !== node.capability)
            return false;
          return (
            !obligation.resource ||
            canonicalResourceIdentity(obligation.resource, input.snapshot?.primaryResource ?? null) ===
              canonicalResourceIdentity(node.resource ?? "workspace", input.snapshot?.primaryResource ?? null)
          );
        })
        .map((obligation) => obligation.id)
        .sort();
      const obligationIds = [...new Set([...userObligationIds, ...policyObligationIds])].sort();
      const evidence = input.evidence
        .filter(
          (item) =>
            item.executionContractId === executionContractId &&
            item.executionContractDigest === contract.digest &&
            item.providerId === contract.providerId &&
            item.providerVersion === contract.providerVersion,
        )
        .map((item) => ({
          evidenceId: item.evidenceId,
          type: item.type,
          passed: item.passed,
          sourceExecutionId: item.sourceExecutionId,
          stepId: item.verificationStepId ?? stepId,
          providerId: item.providerId ?? null,
          providerVersion: item.providerVersion ?? null,
          executionContractDigest: item.executionContractDigest ?? null,
          stale: item.stale ?? false,
        }));
      return [
        {
          nodeId,
          nodeKind: node.kind,
          capability: node.capability,
          obligationIds,
          userObligationIds,
          policyObligationIds,
          capabilityId: contract.capabilityId,
          providerId: contract.providerId,
          providerVersion: contract.providerVersion,
          executionContractId,
          executionContractDigest: contract.digest,
          method: contract.method,
          stepId,
          evidence,
        },
      ];
    });
}
