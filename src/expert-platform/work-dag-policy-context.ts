import type {
  CapabilityExecutionTarget,
  CapabilityIdempotency,
  CapabilitySideEffectClass,
} from "./capability-provider.js";
import type { ExpertDispatchService, ResolvedDispatch } from "./expert-dispatch-service.js";
import type { ExpertModelConfig, ExpertStore } from "./expert-store.js";
import type { ExpertTaskStore } from "./task-store.js";
import type { WorkItemRecord, WorkOrchestrationStore } from "./work-orchestration-store.js";
import { resolveRuntimeProfilePolicy } from "./runtime-profile-policy.js";
import { canonicalResourceIdentity, stableDigest, type DagKind, type DagObligation } from "./work-dag.js";
import {
  DEFAULT_WORK_DAG_RUNTIME_POLICY,
  DEFAULT_WORK_LIFECYCLE_POLICY,
  type WorkDagReplanPolicyEntry,
  type WorkDagRuntimePolicySnapshot,
  type WorkLifecyclePolicySnapshot,
} from "./work-dag-runtime-policy.js";
import { normalizeVerificationPolicy, type VerificationPolicyStep } from "./verification-policy.js";
import { sshTargetStagesToInternalSteps, type SshTargetCapabilitySummary } from "./ssh-target-config.js";
import { validateSshSharedReviewerCapability } from "./ssh-verification-adapter.js";
import type { PersistentWorkerRegistry } from "./persistent-worker-registry.js";
import { requirementRoutingProblems, resolveRequirementRouting } from "./work-dag-requirements.js";

export interface WorkDagOrganizationPolicyContext {
  ref: string;
  digest: string;
  allowedNodeKinds: DagKind[];
}

export interface WorkDagRepositoryPolicyContext {
  repositoryId: string;
  policyDigest: string;
  verificationSteps?: VerificationPolicyStep[];
  verificationCapabilities: string[];
  verificationMethods?: Array<{ stepId: string; evidenceType: string; framework: string }>;
  verificationStepContracts?: Array<{
    stepId: string;
    evidenceType: string;
    timeoutMs: number;
    inputDigest: string;
    method?: { framework: string };
  }>;
  requiredEvidence?: string[];
  publicationPermissions: string[];
}

export interface WorkDagDeploymentPolicyContext {
  deploymentId: string;
  configVersion: number;
  expertId: string;
  runtimeProfile: string;
  digest: string;
}

export interface WorkDagResourcePolicyContext {
  repository: WorkDagRepositoryPolicyContext;
  deployment: WorkDagDeploymentPolicyContext;
  executorCapabilities: Readonly<Record<DagKind, readonly string[]>>;
}
export type WorkDagExternalActionFactValueType = "string" | "number" | "boolean" | "null";
export interface WorkDagExternalActionOutputContracts {
  facts?: Record<string, WorkDagExternalActionFactValueType>;
  artifacts?: string[];
}
export interface WorkDagExternalActionPolicyContext {
  capability: string;
  mutates: boolean;
  resourcePrefix?: string;
  outputs?: WorkDagExternalActionOutputContracts;
  capabilityId?: string;
  capabilityVersion?: number;
  capabilityDescriptorDigest?: string;
  inputSchemaRef?: string;
  providerId?: string;
  providerVersion?: string;
  providerDescriptorDigest?: string;
  providerExecutionTarget?: CapabilityExecutionTarget;
  providerPermissions?: string[];
  providerSideEffectClass?: CapabilitySideEffectClass;
  providerIdempotency?: CapabilityIdempotency;
}
export interface WorkDagPolicyLimits {
  maxWorkAttempts?: number;
  maxReplans: number;
  maxReworks: number;
  maxTurnsPerRun: number;
}

export interface WorkDagPolicyUsage {
  replansUsed: number;
  reworksUsed: number;
  continuationTurns: number;
}

export interface WorkDagPolicyContext {
  /** Stable identity of the effective generic runtime policy snapshot. */
  executionConstraints?: {
    workspaceMutation: "allowed" | "forbidden" | "unspecified";
    /** Effective user authorization upper bound, independent of Planner node intent. */
    userWorkspaceMutationAuthorization?: "allowed" | "forbidden";
  };
  organization: WorkDagOrganizationPolicyContext;
  repository: WorkDagRepositoryPolicyContext | null;
  deployment: WorkDagDeploymentPolicyContext | null;
  executorCapabilities: Record<DagKind, string[]>;
  externalActionPolicies?: Record<string, WorkDagExternalActionPolicyContext>;
  verificationSteps?: VerificationPolicyStep[];
  workspaceCleanupPolicy?: "on_terminal" | "retain";
  verificationStepContracts?: Array<{
    stepId: string;
    evidenceType: string;
    timeoutMs: number;
    inputDigest: string;
    method?: { framework: string };
  }>;
  resourcePolicies?: Record<string, WorkDagResourcePolicyContext>;
  limits: WorkDagPolicyLimits;
  usage: WorkDagPolicyUsage;
  replanPolicy?: WorkDagReplanPolicyEntry[];
  routingIssue?: string;
  digest: string;
}

const ALL_KINDS: DagKind[] = [
  "agent",
  "verification",
  "review",
  "approval",
  "publication",
  "change_request",
  "wait",
  "external_action",
];
export interface WorkDagOrganizationPolicyProvider {
  resolve(work: Pick<WorkItemRecord, "principalId" | "scope">): WorkDagOrganizationPolicyContext;
}

function normalizeOrganizationPolicy(input: {
  ref: string;
  allowedNodeKinds: readonly DagKind[];
}): WorkDagOrganizationPolicyContext {
  const ref = input.ref.trim();
  if (!ref || ref.length > 200) throw new Error("INVALID_DAG_ORGANIZATION_POLICY");
  const allowed = [...new Set(input.allowedNodeKinds)];
  if (allowed.length === 0 || allowed.some((kind) => !ALL_KINDS.includes(kind))) {
    throw new Error("INVALID_DAG_ORGANIZATION_POLICY");
  }
  allowed.sort();
  const value = { ref, allowedNodeKinds: allowed };
  return { ...value, digest: stableDigest(value) };
}

export class StaticWorkDagOrganizationPolicyProvider implements WorkDagOrganizationPolicyProvider {
  private readonly policy: WorkDagOrganizationPolicyContext;

  constructor(
    input: { ref: string; allowedNodeKinds: readonly DagKind[] } = {
      ref: "organization:default@1",
      allowedNodeKinds: ALL_KINDS,
    },
  ) {
    this.policy = normalizeOrganizationPolicy(input);
  }

  resolve(_work: Pick<WorkItemRecord, "principalId" | "scope">): WorkDagOrganizationPolicyContext {
    return structuredClone(this.policy);
  }
}

const DEFAULT_ORGANIZATION_POLICY_PROVIDER = new StaticWorkDagOrganizationPolicyProvider();

export function createWorkDagOrganizationPolicyProviderFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): WorkDagOrganizationPolicyProvider {
  const ref = env.WORK_DAG_ORGANIZATION_POLICY_REF?.trim() || "organization:default@1";
  const rawKinds = env.WORK_DAG_ORGANIZATION_ALLOWED_NODE_KINDS?.trim();
  if (!rawKinds) return new StaticWorkDagOrganizationPolicyProvider({ ref, allowedNodeKinds: ALL_KINDS });
  const kinds = rawKinds
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean) as DagKind[];
  return new StaticWorkDagOrganizationPolicyProvider({ ref, allowedNodeKinds: kinds });
}

function defaultOrganizationPolicy(): WorkDagOrganizationPolicyContext {
  return DEFAULT_ORGANIZATION_POLICY_PROVIDER.resolve({ principalId: "platform", scope: "default" });
}

function limitsFromPolicy(
  lifecycle: WorkLifecyclePolicySnapshot = DEFAULT_WORK_LIFECYCLE_POLICY,
  runtimePolicy: WorkDagRuntimePolicySnapshot = DEFAULT_WORK_DAG_RUNTIME_POLICY,
): WorkDagPolicyLimits {
  return {
    maxWorkAttempts: lifecycle.attempt.maxWorkAttempts,
    maxReplans: runtimePolicy.maxReplans,
    maxReworks: lifecycle.attempt.maxReworks,
    maxTurnsPerRun: lifecycle.continuation.maxTurnsPerRun,
  };
}

function defaultCapabilities(): Record<DagKind, string[]> {
  return {
    agent: ["*"],
    verification: ["*"],
    review: ["review"],
    approval: ["work_completion", "publish_work_branch"],
    publication: ["*"],
    change_request: ["*"],
    wait: ["*"],
    external_action: [],
  };
}

export function workDagPolicyContextDigest(context: WorkDagPolicyContext): string {
  const { usage: _usage, digest: _previousDigest, ...pinnedPolicy } = context;
  return stableDigest(pinnedPolicy);
}

export function verifyWorkDagPolicyContextSnapshot(context: WorkDagPolicyContext | null | undefined): boolean {
  return Boolean(context?.digest) && context!.digest === workDagPolicyContextDigest(context!);
}

function finalize(input: Omit<WorkDagPolicyContext, "digest"> | WorkDagPolicyContext): WorkDagPolicyContext {
  return { ...input, digest: workDagPolicyContextDigest(input as WorkDagPolicyContext) };
}

export function withExternalActionCapabilities(
  context: WorkDagPolicyContext,
  policies: readonly WorkDagExternalActionPolicyContext[],
): WorkDagPolicyContext {
  const normalized = Object.fromEntries(
    policies
      .map((policy) => ({
        capability: policy.capability.trim(),
        mutates: policy.mutates,
        ...(policy.resourcePrefix ? { resourcePrefix: policy.resourcePrefix.trim() } : {}),
        ...(policy.outputs
          ? {
              outputs: {
                facts: Object.fromEntries(
                  Object.entries(policy.outputs.facts ?? {}).sort(([left], [right]) => left.localeCompare(right)),
                ),
                artifacts: [...new Set(policy.outputs.artifacts ?? [])].sort(),
              },
            }
          : {}),
        ...(policy.capabilityId ? { capabilityId: policy.capabilityId } : {}),
        ...(policy.capabilityVersion !== undefined ? { capabilityVersion: policy.capabilityVersion } : {}),
        ...(policy.capabilityDescriptorDigest ? { capabilityDescriptorDigest: policy.capabilityDescriptorDigest } : {}),
        ...(policy.inputSchemaRef ? { inputSchemaRef: policy.inputSchemaRef } : {}),
        ...(policy.providerId ? { providerId: policy.providerId } : {}),
        ...(policy.providerVersion ? { providerVersion: policy.providerVersion } : {}),
        ...(policy.providerDescriptorDigest ? { providerDescriptorDigest: policy.providerDescriptorDigest } : {}),
        ...(policy.providerExecutionTarget
          ? { providerExecutionTarget: structuredClone(policy.providerExecutionTarget) }
          : {}),
        ...(policy.providerPermissions ? { providerPermissions: [...new Set(policy.providerPermissions)].sort() } : {}),
        ...(policy.providerSideEffectClass ? { providerSideEffectClass: policy.providerSideEffectClass } : {}),
        ...(policy.providerIdempotency ? { providerIdempotency: policy.providerIdempotency } : {}),
      }))
      .filter((policy) => policy.capability)
      .sort((left, right) => left.capability.localeCompare(right.capability))
      .map((policy) => [policy.capability, policy]),
  );
  return finalize({
    ...context,
    externalActionPolicies: normalized,
    executorCapabilities: {
      ...context.executorCapabilities,
      external_action: Object.keys(normalized).sort(),
    },
  });
}

export function workDagRelevantPolicyDigest(
  context: WorkDagPolicyContext | null | undefined,
  resource: string | null,
  capability?: string,
): string {
  if (!context) return "";
  if (resource === null) return context.digest || "";
  const primaryResource = context.repository ? "repo:" + context.repository.repositoryId : null;
  const canonicalResource = canonicalResourceIdentity(resource, primaryResource);
  if (!canonicalResource) return "";
  const shared = {
    executionConstraints: context.executionConstraints ?? null,
    organization: context.organization,
    limits: context.limits,
  };
  if (canonicalResource.startsWith("external:")) {
    const policy = capability ? context.externalActionPolicies?.[capability] : undefined;
    if (!policy || !context.executorCapabilities.external_action.includes(capability!)) return "";
    const prefix = policy.resourcePrefix?.trim();
    if (
      prefix &&
      canonicalResource !== prefix &&
      !canonicalResource.startsWith(prefix.endsWith(":") ? prefix : prefix + ":")
    ) {
      return "";
    }
    return stableDigest({
      shared,
      resource: canonicalResource,
      externalActionPolicy: {
        capability: policy.capability,
        mutates: policy.mutates,
        resourcePrefix: policy.resourcePrefix ?? null,
        outputs: policy.outputs ?? null,
      },
    });
  }
  const matchingPolicy =
    context.resourcePolicies?.[canonicalResource] ??
    (canonicalResource === primaryResource && context.repository && context.deployment
      ? {
          repository: context.repository,
          deployment: context.deployment,
          executorCapabilities: context.executorCapabilities,
        }
      : null);
  if (!matchingPolicy) {
    if (canonicalResource !== "workspace" || context.repository || Object.keys(context.resourcePolicies ?? {}).length) {
      return "";
    }
    return stableDigest({ shared, resource: canonicalResource, resourcePolicy: null });
  }
  return stableDigest({ shared, resource: canonicalResource, resourcePolicy: matchingPolicy });
}

export function workDagPolicyContextRef(context: WorkDagPolicyContext): string {
  const resources = Object.entries(context.resourcePolicies ?? {})
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => key + "=" + value.repository.policyDigest + ":" + value.deployment.digest)
    .join(",");
  return [
    context.organization.ref,
    context.repository?.repositoryId ?? "no-repository",
    context.deployment ? context.deployment.deploymentId + "@" + context.deployment.configVersion : "no-deployment",
    resources || "no-resource-policies",
  ].join("|");
}
export function genericDagPolicyContext(
  options: {
    workspaceMutationAuthorization?: "allowed" | "forbidden";
    verificationSteps?: readonly VerificationPolicyStep[];
    lifecyclePolicy?: WorkLifecyclePolicySnapshot;
    dagRuntimePolicy?: WorkDagRuntimePolicySnapshot;
    usage?: WorkDagPolicyUsage;
    organization?: WorkDagOrganizationPolicyContext;
  } = {},
): WorkDagPolicyContext {
  const lifecycle = options.lifecyclePolicy ?? DEFAULT_WORK_LIFECYCLE_POLICY;
  const runtimePolicy = options.dagRuntimePolicy ?? DEFAULT_WORK_DAG_RUNTIME_POLICY;
  const workspaceMutation = options.workspaceMutationAuthorization === "allowed" ? "allowed" : "forbidden";
  const verificationSteps = normalizeVerificationPolicy(options.verificationSteps ?? [], {
    allowInternalTargetCommand: true,
  });
  return finalize({
    executionConstraints: {
      workspaceMutation,
      userWorkspaceMutationAuthorization: workspaceMutation,
    },
    organization: structuredClone(options.organization ?? defaultOrganizationPolicy()),
    repository: null,
    deployment: null,
    executorCapabilities: defaultCapabilities(),
    externalActionPolicies: {},
    verificationSteps,
    workspaceCleanupPolicy: lifecycle.workspace.cleanup,
    verificationStepContracts: staticVerificationStepContracts(verificationSteps),
    limits: limitsFromPolicy(lifecycle, runtimePolicy),
    usage: options.usage ?? { replansUsed: 0, reworksUsed: 0, continuationTurns: 0 },
    replanPolicy: [...runtimePolicy.replanPolicy],
  });
}

function effectiveRepositorySteps(
  resolved: ResolvedDispatch,
  sshTarget?: SshTargetCapabilitySummary | null,
): VerificationPolicyStep[] {
  const explicit = resolved.workspaceAuthorization?.verificationSteps ?? resolved.deploymentSnapshot?.workspaceAuthorization?.verificationSteps ?? resolved.deploymentSnapshot?.repository?.verificationPolicy?.required ?? [];
  if (explicit.length > 0) {
    return normalizeVerificationPolicy(explicit);
  }
  if (sshTarget && sshTarget.stages.length > 0) {
    return sshTargetStagesToInternalSteps(sshTarget.stages);
  }
  return [];
}

function repositoryRequiredEvidence(
  resolved: ResolvedDispatch,
  sshTarget?: SshTargetCapabilitySummary | null,
): string[] {
  const steps = effectiveRepositorySteps(resolved, sshTarget);
  return [...new Set(steps.map((step) => step.evidenceType))].sort();
}

type VerificationStepContract = NonNullable<WorkDagPolicyContext["verificationStepContracts"]>[number];

function configuredVerificationSteps(
  base: WorkDagPolicyContext,
  resolved: ResolvedDispatch,
  sshTarget?: SshTargetCapabilitySummary | null,
): VerificationPolicyStep[] {
  const steps = new Map((base.verificationSteps ?? []).map((step) => [step.id, structuredClone(step)]));
  const repositorySteps = effectiveRepositorySteps(resolved, sshTarget);
  for (const step of repositorySteps) {
    const existing = steps.get(step.id);
    if (existing && JSON.stringify(existing) !== JSON.stringify(step)) throw new Error("VERIFICATION_POLICY_CONFLICT");
    steps.set(step.id, structuredClone(step));
  }
  return [...steps.values()];
}

function configuredVerificationCapabilities(
  base: WorkDagPolicyContext,
  resolved: ResolvedDispatch,
  sshTarget?: SshTargetCapabilitySummary | null,
): string[] {
  return [
    ...new Set(configuredVerificationSteps(base, resolved, sshTarget).flatMap((step) => [step.id, step.evidenceType])),
  ].sort();
}

function configuredVerificationMethods(
  base: WorkDagPolicyContext,
  resolved: ResolvedDispatch,
  sshTarget?: SshTargetCapabilitySummary | null,
): Array<{ stepId: string; evidenceType: string; framework: string }> {
  const methods = configuredVerificationSteps(base, resolved, sshTarget)
    .filter((step) => step.method?.framework)
    .map((step) => ({ stepId: step.id, evidenceType: step.evidenceType, framework: step.method!.framework }));
  return [...new Map(methods.map((method) => [method.stepId + "|" + method.evidenceType, method])).values()].sort(
    (left, right) =>
      left.evidenceType.localeCompare(right.evidenceType) ||
      left.framework.localeCompare(right.framework) ||
      left.stepId.localeCompare(right.stepId),
  );
}

function configuredVerificationStepContracts(
  base: WorkDagPolicyContext,
  resolved: ResolvedDispatch,
  sshTarget?: SshTargetCapabilitySummary | null,
): VerificationStepContract[] {
  return configuredVerificationSteps(base, resolved, sshTarget)
    .map((step) => ({
      stepId: step.id,
      evidenceType: step.evidenceType,
      timeoutMs: step.timeoutMs,
      inputDigest: stableDigest(step),
      ...(step.method ? { method: { framework: step.method.framework } } : {}),
    }))
    .sort(
      (left, right) => left.evidenceType.localeCompare(right.evidenceType) || left.stepId.localeCompare(right.stepId),
    );
}

function staticVerificationStepContracts(steps: readonly VerificationPolicyStep[]): VerificationStepContract[] {
  return normalizeVerificationPolicy(steps, { allowInternalTargetCommand: true })
    .map((step) => ({
      stepId: step.id,
      evidenceType: step.evidenceType,
      timeoutMs: step.timeoutMs,
      inputDigest: stableDigest(step),
      ...(step.method ? { method: { framework: step.method.framework } } : {}),
    }))
    .sort(
      (left, right) => left.evidenceType.localeCompare(right.evidenceType) || left.stepId.localeCompare(right.stepId),
    );
}

function configuredPublicationCapabilities(resolved: ResolvedDispatch): {
  permissions: string[];
  capabilities: string[];
} {
  const permissions = [...(resolved.deploymentSnapshot?.repository?.publicationPolicy?.permissions ?? [])].sort();
  const capabilities: string[] = [];
  if (permissions.includes("prepare-commit")) capabilities.push("prepare");
  if (permissions.includes("push-work-branch")) capabilities.push("push");
  return { permissions, capabilities };
}

function preferredBackend(work: WorkItemRecord): "claude" | "codex" | undefined {
  const source = (work.sourceScope ?? "").split("/", 1)[0]!.toLowerCase();
  if (source.includes("claude")) return "claude";
  if (source.includes("codex")) return "codex";
  return undefined;
}

function requiredWorkspaceAccess(
  work: Pick<WorkItemRecord, "workspaceMutationAuthorization">,
): "read-only" | "read-write" {
  return work.workspaceMutationAuthorization === "allowed" ? "read-write" : "read-only";
}

function boundedCode(error: unknown): string {
  if (!(error instanceof Error)) return "POLICY_CONTEXT_UNAVAILABLE";
  const code = error.message.trim().split(/[:\s]/, 1)[0] ?? "";
  return /^[A-Z0-9_]{1,100}$/.test(code) ? code : "POLICY_CONTEXT_UNAVAILABLE";
}

function resolvedResourcePolicy(
  base: WorkDagPolicyContext,
  resolved: ResolvedDispatch,
  expertCapabilities: readonly string[],
  externalActionCapabilities: readonly string[],
  sshTarget?: { ownerWorkerId: string; summary: SshTargetCapabilitySummary } | null,
): WorkDagResourcePolicyContext | null {
  const repositorySnapshot = resolved.deploymentSnapshot?.repository ?? null;
  if (!repositorySnapshot) return null;
  const targetSummary = sshTarget?.summary ?? null;
  const verificationCapabilities = configuredVerificationCapabilities(base, resolved, targetSummary);
  const publication = configuredPublicationCapabilities(resolved);
  const repository: WorkDagRepositoryPolicyContext = {
    repositoryId: repositorySnapshot.id,
    policyDigest: stableDigest({
      id: repositorySnapshot.id,
      verificationPolicy: repositorySnapshot.verificationPolicy ?? null,
      publicationPolicy: repositorySnapshot.publicationPolicy ?? null,
      ...(sshTarget
        ? {
            sshTargetRef: sshTarget.summary.targetRef,
            sshTargetConfigRevision: sshTarget.summary.targetConfigRevision,
            sshTargetOwnerWorkerId: sshTarget.ownerWorkerId,
            sshTargetStages: sshTarget.summary.stages,
          }
        : {}),
    }),
    verificationSteps: configuredVerificationSteps(base, resolved, targetSummary),
    verificationCapabilities,
    verificationMethods: configuredVerificationMethods(base, resolved, targetSummary),
    verificationStepContracts: configuredVerificationStepContracts(base, resolved, targetSummary),
    requiredEvidence: repositoryRequiredEvidence(resolved, targetSummary),
    publicationPermissions: publication.permissions,
  };
  const deployment: WorkDagDeploymentPolicyContext = {
    deploymentId: resolved.deploymentId,
    configVersion: resolved.deploymentConfigVersion,
    expertId: resolved.expertId,
    runtimeProfile: resolved.runtimeProfile ?? "",
    digest: stableDigest({
      deploymentId: resolved.deploymentId,
      configVersion: resolved.deploymentConfigVersion,
      expertId: resolved.expertId,
      expertCapabilities,
      runtimeProfile: resolved.runtimeProfile ?? null,
      deploymentSnapshot: resolved.deploymentSnapshot ?? null,
      ...(sshTarget
        ? {
            sshTargetRef: sshTarget.summary.targetRef,
            sshTargetConfigRevision: sshTarget.summary.targetConfigRevision,
            sshTargetOwnerWorkerId: sshTarget.ownerWorkerId,
          }
        : {}),
    }),
  };
  return {
    repository,
    deployment,
    executorCapabilities: {
      agent: ["*"],
      verification: verificationCapabilities.length ? verificationCapabilities : [],
      review: ["review"],
      approval: ["work_completion", "publish_work_branch"],
      publication: publication.capabilities,
      change_request: publication.permissions.includes("create-change-request") ? ["create"] : [],
      wait: ["*"],
      external_action: [...new Set(externalActionCapabilities)].sort(),
    },
  };
}

export function policyContextObligations(
  baseObligations: readonly DagObligation[],
  context: WorkDagPolicyContext,
): DagObligation[] {
  const conditionalMutation = baseObligations.some(
    (obligation) =>
      obligation.condition.kind === "fact" &&
      obligation.condition.key === "workspace.changed" &&
      obligation.condition.equals === true,
  );
  const mutationContract =
    conditionalMutation ||
    baseObligations.some(
      (obligation) =>
        (obligation.satisfaction.kind === "evidence" &&
          (obligation.satisfaction.type === "build" || obligation.satisfaction.type === "unit_test")) ||
        (obligation.satisfaction.kind === "fact" &&
          obligation.satisfaction.equals === true &&
          (obligation.satisfaction.key === "workspace.changed" ||
            obligation.satisfaction.key === "publication.succeeded" ||
            obligation.satisfaction.key === "change_request.created")),
    );
  if (!mutationContract) return [];
  const result: DagObligation[] = [];
  const seen = new Set<string>();
  const primaryResource = context.repository ? "repo:" + context.repository.repositoryId : null;
  const addRepository = (resource: string, repository: WorkDagRepositoryPolicyContext | null | undefined) => {
    if (!repository) return;
    const canonicalResource = canonicalResourceIdentity(resource, primaryResource) ?? resource;
    for (const evidenceType of repository.requiredEvidence ?? []) {
      const semanticKey = repository.repositoryId + ":" + evidenceType + ":" + canonicalResource;
      if (seen.has(semanticKey)) continue;
      seen.add(semanticKey);
      const id = "policy:repository:" + repository.repositoryId + ":evidence:" + evidenceType + ":resource:" + resource;
      result.push({
        id,
        condition: conditionalMutation
          ? { kind: "fact", key: "workspace.changed", equals: true }
          : { kind: "resource_active" },
        satisfaction: { kind: "evidence", type: evidenceType },
        resource,
      });
    }
  };
  addRepository("workspace", context.repository);
  for (const [resource, policy] of Object.entries(context.resourcePolicies ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    addRepository(resource, policy.repository);
  }
  return result;
}

export class WorkDagPolicyContextResolver {
  constructor(
    private readonly workStore: WorkOrchestrationStore,
    private readonly dispatch: ExpertDispatchService,
    private readonly experts: ExpertStore,
    private readonly tasks?: ExpertTaskStore,
    private readonly externalActionPolicies: readonly WorkDagExternalActionPolicyContext[] = [],
    private readonly organizationPolicyProvider: WorkDagOrganizationPolicyProvider = DEFAULT_ORGANIZATION_POLICY_PROVIDER,
    private readonly resolveSshTarget?: (targetRef: string) => ReturnType<PersistentWorkerRegistry["findTargetOwner"]>,
  ) {}
  resolvePlannerModelConfig(
    work: WorkItemRecord,
    policyContext: WorkDagPolicyContext,
  ): { modelConfig: ExpertModelConfig; deploymentId: string; deploymentConfigVersion: number } {
    const activeAttempt = this.workStore.getActiveAttempt(work.workItemId);
    if (activeAttempt) {
      const binding = activeAttempt.dispatchBinding as {
        deploymentSnapshot?: { executor?: { modelConfig?: unknown } };
      } | null;
      const modelConfig = binding?.deploymentSnapshot?.executor?.modelConfig;
      if (!modelConfig || typeof modelConfig !== "object" || Array.isArray(modelConfig)) {
        throw new Error("PLANNER_MODEL_CONFIG_MISSING");
      }
      return {
        modelConfig: structuredClone(modelConfig) as ExpertModelConfig,
        deploymentId: activeAttempt.deploymentId,
        deploymentConfigVersion: activeAttempt.deploymentConfigVersion,
      };
    }

    const deploymentId = policyContext.deployment?.deploymentId ?? work.requestedDeploymentId;
    if (!deploymentId) throw new Error("PLANNER_DEPLOYMENT_NOT_SELECTED");
    let deployment: ReturnType<ExpertStore["getDeployment"]>;
    try {
      deployment = this.experts.getDeployment(deploymentId);
    } catch {
      throw new Error("PLANNER_DEPLOYMENT_NOT_AVAILABLE");
    }
    if (
      !deployment.active ||
      (policyContext.deployment &&
        (policyContext.deployment.deploymentId !== deployment.id ||
          policyContext.deployment.configVersion !== deployment.configVersion ||
          policyContext.deployment.expertId !== deployment.expertId)) ||
      (work.requestedExpertId && work.requestedExpertId !== deployment.expertId)
    ) {
      throw new Error("PLANNER_DEPLOYMENT_CONFIG_STALE");
    }
    const modelConfig = deployment.executor?.modelConfig;
    if (!modelConfig) throw new Error("PLANNER_MODEL_CONFIG_MISSING");
    return {
      modelConfig: structuredClone(modelConfig),
      deploymentId: deployment.id,
      deploymentConfigVersion: deployment.configVersion ?? 1,
    };
  }
  resolve(work: WorkItemRecord, persistedContext: WorkDagPolicyContext | null): WorkDagPolicyContext {
    if (!persistedContext) throw new Error("DAG_POLICY_CONTEXT_REQUIRED");
    const attempts = this.workStore.listAttempts(work.workItemId);
    const reworksUsed = attempts.filter(
      (attempt) => attempt.reason === "human_rework" || attempt.reason === "review_rework",
    ).length;
    const plannerFailures = this.workStore
      .listDagDecisions(work.workItemId)
      .filter((decision) => decision.action === "planner.failed").length;
    const effectiveProposals = this.workStore
      .listDagProposals(work.workItemId)
      .filter((proposal) => proposal.status === "accepted" || proposal.status === "noop").length;
    const usage: WorkDagPolicyUsage = {
      replansUsed: effectiveProposals + plannerFailures,
      reworksUsed,
      continuationTurns: 0,
    };
    const activeAttempt = attempts.find((attempt) => attempt.workAttemptId === work.activeWorkAttemptId);
    if (activeAttempt && this.tasks) {
      try {
        usage.continuationTurns = this.tasks.reservedAgentTurnsForWorkAttempt(
          activeAttempt.workAttemptId,
          work.principalId,
          work.scope,
        );
      } catch {
        usage.continuationTurns = 0;
      }
    }

    const organization = this.organizationPolicyProvider.resolve(work);
    const base = structuredClone(persistedContext);
    base.usage = usage;
    base.limits.maxReplans = work.dagRuntimePolicy.maxReplans;
    base.replanPolicy = [...work.dagRuntimePolicy.replanPolicy];
    base.organization = structuredClone(organization);
    base.repository = null;
    base.deployment = null;
    base.resourcePolicies = {};
    base.executorCapabilities = defaultCapabilities();
    delete base.routingIssue;
    base.executionConstraints = {
      // For dynamic DAG work, only the user's typed authorization is authoritative;
      // a legacy named policy must not grant or deny this capability.
      workspaceMutation: work.workspaceMutationAuthorization,
      userWorkspaceMutationAuthorization: work.workspaceMutationAuthorization,
    };
    const requirementSnapshot =
      work.currentRequirementRevision > 0
        ? this.workStore.getRequirementSnapshot(work.workItemId, work.currentRequirementRevision)
        : null;
    const pendingRerun = this.workStore
      .listDagReplanRequests(work.workItemId)
      .find((request) => request.state === "pending" && /^rerun@\d+:/.test(request.reason));
    const rerunDeploymentId = pendingRerun
      ? (pendingRerun.deploymentId ?? attempts.at(-1)?.deploymentId ?? work.requestedDeploymentId ?? undefined)
      : undefined;
    let rerunDeployment: ReturnType<ExpertStore["getDeployment"]> | undefined;
    if (rerunDeploymentId) {
      try {
        rerunDeployment = this.experts.getDeployment(rerunDeploymentId);
        const previousExpertId =
          work.requestedExpertId ??
          (work.requestedDeploymentId ? this.experts.getDeployment(work.requestedDeploymentId).expertId : undefined) ??
          attempts.at(-1)?.expertId;
        if (
          !rerunDeployment.active ||
          !rerunDeployment.principals.includes(work.principalId) ||
          (previousExpertId && rerunDeployment.expertId !== previousExpertId) ||
          (work.repositoryId && !rerunDeployment.repositoryIds.includes(work.repositoryId))
        ) {
          return finalize({ ...base, routingIssue: "RERUN_DEPLOYMENT_FORBIDDEN" });
        }
      } catch {
        return finalize({ ...base, routingIssue: "RERUN_DEPLOYMENT_FORBIDDEN" });
      }
    }
    const selectedExpertId = rerunDeployment?.expertId ?? work.requestedExpertId;
    const resolveForProblem = (problem: string) => {
      const routing = {
        principalId: work.principalId,
        scope: work.scope,
        problem,
        ...(selectedExpertId
          ? { expertId: selectedExpertId, selectionMode: "explicit" as const }
          : { selectionMode: "auto" as const }),
        ...(work.repositoryId ? { repositoryId: work.repositoryId } : {}),
        ...((rerunDeploymentId ?? work.requestedDeploymentId ?? work.workspaceMutationAuthorizationSnapshot.deploymentId)
          ? { deploymentId: rerunDeploymentId ?? work.requestedDeploymentId ?? work.workspaceMutationAuthorizationSnapshot.deploymentId! }
          : {}),
        ...(preferredBackend(work) ? { preferredBackend: preferredBackend(work) } : {}),
        ...(work.workspaceMutationAuthorizationSnapshot.deploymentId !== null || work.workspaceMutationAuthorizationSnapshot.explicit
          ? { requiredWorkspaceAccess: requiredWorkspaceAccess(work) }
          : {}),
      };
      if (work.workspaceMutationAuthorizationSnapshot.deploymentId !== null || work.workspaceMutationAuthorizationSnapshot.explicit) {
        return this.dispatch.resolve(routing);
      }
      try {
        return this.dispatch.resolve({ ...routing, requiredWorkspaceAccess: "read-only" });
      } catch (error) {
        if (boundedCode(error) !== "RUNTIME_PROFILE_UNAVAILABLE") throw error;
        return this.dispatch.resolve(routing);
      }
    };
    let resolved: ResolvedDispatch;
    try {
      resolved = requirementSnapshot
        ? resolveRequirementRouting(requirementSnapshot, resolveForProblem)
        : resolveForProblem(work.description);
    } catch (error) {
      return finalize({ ...base, routingIssue: boundedCode(error) });
    }

    if (work.workspaceMutationAuthorizationSnapshot.deploymentId === null) {
      const selectedDeployment = this.experts.getDeployment(resolved.deploymentId);
      const runtimePolicy = resolveRuntimeProfilePolicy(selectedDeployment.runtimeProfile);
      const intendedAccess = work.workspaceMutationAuthorizationSnapshot.explicit
        ? work.workspaceMutationAuthorizationSnapshot.requested
        : selectedDeployment.workspaceMutationAuthorization;
      if (work.workspaceMutationAuthorizationSnapshot.explicit && intendedAccess === "allowed" && runtimePolicy.workspaceAccess !== "read-write") {
        return finalize({ ...base, routingIssue: "RUNTIME_PROFILE_MISMATCH" });
      }
      const frozen = this.workStore.freezeWorkspaceMutationAuthorization(work.workItemId, {
        deploymentId: resolved.deploymentId,
        deploymentConfigVersion: resolved.deploymentConfigVersion,
        workspaceMutationAuthorization: selectedDeployment.workspaceMutationAuthorization,
      });
      work = frozen;
      base.executionConstraints = {
        workspaceMutation: frozen.workspaceMutationAuthorization,
        userWorkspaceMutationAuthorization: frozen.workspaceMutationAuthorization,
      };
    } else if (
      work.workspaceMutationAuthorizationSnapshot.deploymentId !== null &&
      (work.workspaceMutationAuthorizationSnapshot.deploymentId !== resolved.deploymentId ||
        work.workspaceMutationAuthorizationSnapshot.deploymentConfigVersion !== resolved.deploymentConfigVersion)
    ) {
      return finalize({ ...base, routingIssue: "STALE_DEPLOYMENT_CONFIG" });
    }

    let sshTarget: { ownerWorkerId: string; summary: SshTargetCapabilitySummary } | null = null;
    const targetEnv = resolved.deploymentSnapshot?.executor.environment;
    if (targetEnv?.kind === "ssh-target" && this.resolveSshTarget) {
      const owner = this.resolveSshTarget(targetEnv.targetRef);
      if (owner.status === "conflict") {
        return finalize({ ...base, routingIssue: "SSH_TARGET_CONFLICT" });
      }
      if (owner.status === "not_synced") {
        return finalize({ ...base, routingIssue: "SSH_TARGET_CAPABILITY_NOT_SYNCED" });
      }
      if (owner.status === "offline") {
        return finalize({ ...base, routingIssue: "SSH_TARGET_WORKER_OFFLINE" });
      }
      if (owner.status === "unreachable") {
        return finalize({ ...base, routingIssue: "SSH_TARGET_UNREACHABLE" });
      }
      const reviewerConfig = this.workStore.getSharedReviewerConfig();
      if (reviewerConfig.enabled && reviewerConfig.deploymentId) {
        let reviewerDeployment: ReturnType<ExpertStore["getDeployment"]> | null = null;
        try {
          reviewerDeployment = this.experts.getDeployment(reviewerConfig.deploymentId);
        } catch {
          return finalize({ ...base, routingIssue: "SSH_SHARED_REVIEWER_CAPABILITY_MISSING" });
        }
        if (reviewerDeployment.executor?.backend !== "claude") {
          return finalize({ ...base, routingIssue: "SSH_SHARED_REVIEWER_BACKEND_MISMATCH" });
        }
        if (!owner.target.clis.includes("claude")) {
          return finalize({ ...base, routingIssue: "SSH_SHARED_REVIEWER_CAPABILITY_MISSING" });
        }
        const hasSyncedProfiles = Boolean(
          owner.supportedRuntimeProfiles && owner.supportedRuntimeProfiles.length > 0,
        );
        if (owner.workerBackend || hasSyncedProfiles) {
          const check = validateSshSharedReviewerCapability({
            workerBackend: owner.workerBackend ?? resolved.deploymentSnapshot?.executor.backend ?? "claude",
            supportedRuntimeProfiles: hasSyncedProfiles
              ? owner.supportedRuntimeProfiles!
              : [resolved.runtimeProfile ?? "", reviewerDeployment.runtimeProfile ?? ""].filter(Boolean),
            developerProfile: resolved.runtimeProfile ?? "",
            reviewerProfile: reviewerDeployment.runtimeProfile ?? "",
            targetClis: owner.target.clis,
          });
          if (!check.ok) {
            return finalize({ ...base, routingIssue: "SSH_SHARED_REVIEWER_CAPABILITY_MISSING" });
          }
        }
      }
      sshTarget = { ownerWorkerId: owner.workerId, summary: owner.target };
    }

    const definition = this.experts.getDefinition(resolved.expertId);
    const primaryPolicy = resolvedResourcePolicy(
      base,
      resolved,
      definition.capabilities,
      this.externalActionPolicies.map((policy) => policy.capability),
      sshTarget,
    );
    const resourcePolicies: Record<string, WorkDagResourcePolicyContext> = {};
    const selectedDeployment = this.experts.getDeployment(resolved.deploymentId);
    for (const repositoryId of selectedDeployment.repositoryIds) {
      try {
        const repositoryResolved =
          repositoryId === resolved.repositoryId
            ? resolved
            : this.dispatch.resolve({
                principalId: work.principalId,
                scope: work.scope,
                problem: requirementSnapshot
                  ? (requirementRoutingProblems(requirementSnapshot)[0] ?? work.description)
                  : work.description,
                expertId: resolved.expertId,
                selectionMode: "explicit",
                repositoryId,
                deploymentId: resolved.deploymentId,
                requiredWorkspaceAccess: requiredWorkspaceAccess(work),
              });
        const { workspaceAuthorization: _jointAuthorization, ...repositoryOnly } = repositoryResolved;
        const repositorySnapshot = repositoryOnly.deploymentSnapshot;
        const perRepositoryResolved = repositorySnapshot?.workspaceAuthorization
          ? { ...repositoryOnly, deploymentSnapshot: { ...repositorySnapshot, workspaceAuthorization: undefined } }
          : repositoryOnly;
        const resourcePolicy = resolvedResourcePolicy(
          base,
          perRepositoryResolved,
          definition.capabilities,
          this.externalActionPolicies.map((policy) => policy.capability),
          sshTarget,
        );
        if (resourcePolicy) resourcePolicies["repo:" + repositoryId] = resourcePolicy;
      } catch {
        // Configured but non-resolvable repositories are omitted. Nodes targeting
        // them are rejected deterministically by the validator.
      }
    }
    const fallbackCapabilities: Record<DagKind, string[]> = {
      ...defaultCapabilities(),
      external_action: [...new Set(this.externalActionPolicies.map((policy) => policy.capability))].sort(),
    };
    const primaryCapabilities = Object.fromEntries(
      ALL_KINDS.map((kind) => [kind, [...(primaryPolicy?.executorCapabilities[kind] ?? fallbackCapabilities[kind])]]),
    ) as Record<DagKind, string[]>;
    return finalize({
      ...base,
      repository: primaryPolicy?.repository ?? null,
      deployment: primaryPolicy?.deployment ?? null,
      executorCapabilities: primaryCapabilities,
      ...(resolved.workspaceAuthorization ? { verificationSteps: configuredVerificationSteps(base, resolved, sshTarget?.summary) } : {}),
      verificationStepContracts: resolved.workspaceAuthorization ? configuredVerificationStepContracts(base, resolved, sshTarget?.summary) : base.verificationStepContracts,
      externalActionPolicies: Object.fromEntries(
        this.externalActionPolicies
          .map((policy) => structuredClone(policy))
          .sort((left, right) => left.capability.localeCompare(right.capability))
          .map((policy) => [policy.capability, policy]),
      ),
      resourcePolicies,
    });
  }
}
