import type { DagDeferredExecution, WorkDagExecutionContext, WorkDagExecutorAdapter } from "./work-dag-engine.js";
import type { DagNodeResult } from "./work-dag-runtime.js";
import type { WorkDagExternalActionPolicyContext } from "./work-dag-policy-context.js";
import {
  createCapabilityDescriptor,
  createCapabilityProviderDescriptor,
  type CapabilityDescriptor,
  type CapabilityProvider,
  type CapabilityProviderDescriptor,
  type ExecutionContractSnapshot,
  type ProviderExecutionContext,
  type ProviderExecutionResult,
} from "./capability-provider.js";
import { CapabilityProviderRegistry } from "./capability-provider-registry.js";
import { stableDigest } from "./work-dag.js";
import type { WorkOrchestrationStore } from "./work-orchestration-store.js";

export interface ExternalActionHandler {
  capability: string;
  mutates: boolean;
  resourcePrefix?: string;
  outputs?: WorkDagExternalActionPolicyContext["outputs"];
  correlationRef?(context: WorkDagExecutionContext): string | null;
  execute(context: WorkDagExecutionContext, signal?: AbortSignal): Promise<DagNodeResult | DagDeferredExecution>;
  reconcile?(context: WorkDagExecutionContext, signal?: AbortSignal): Promise<DagNodeResult | null>;
}

const CAPABILITY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const EXTERNAL_ACTION_CAPABILITY_ID = "external.action.execute";

function providerContext(context: WorkDagExecutionContext, policyContextDigest: string): ProviderExecutionContext {
  return {
    workItemId: context.work.workItemId,
    attemptId: context.work.activeWorkAttemptId ?? "dag-attempt",
    nodeExecutionId: context.execution.nodeExecutionId,
    dagRevision: context.dagRevision,
    subjectRevision: context.execution.subjectRevision,
    resourceIdentity: context.execution.resourceIdentity,
    environmentIdentity: context.execution.startEnvironment?.identity ?? null,
    policyContextDigest,
  };
}

export function externalActionCapabilityDescriptor() {
  return createCapabilityDescriptor({
    id: EXTERNAL_ACTION_CAPABILITY_ID,
    version: 1,
    inputSchemaRef: "work-dag-external-action@1",
    resourceKinds: ["external_resource"],
  });
}

function externalActionProviderDescriptor(handler: ExternalActionHandler) {
  const suffix = stableDigest(handler.capability).slice(0, 20);
  return createCapabilityProviderDescriptor({
    id: `builtin.external-action.${suffix}`,
    providerClass: "plugin",
    version: "1.0.0",
    executionTarget: "hub",
    capabilities: [EXTERNAL_ACTION_CAPABILITY_ID],
    permissions: handler.mutates ? ["external.action.execute", "external.action.mutate"] : ["external.action.execute"],
    sideEffectClass: handler.mutates ? "external_mutation" : "read_only",
    idempotency: handler.reconcile ? "reconcile_before_retry" : "non_retryable",
  });
}

class ExternalActionCapabilityProvider implements CapabilityProvider<WorkDagExecutionContext> {
  private readonly providerDescriptor;

  constructor(private readonly handler: ExternalActionHandler) {
    this.providerDescriptor = externalActionProviderDescriptor(handler);
  }

  descriptor() {
    return this.providerDescriptor;
  }

  validateInput(input: unknown): WorkDagExecutionContext {
    if (!input || typeof input !== "object" || !("work" in input) || !("node" in input) || !("execution" in input)) {
      throw new Error("EXTERNAL_ACTION_PROVIDER_INPUT_INVALID");
    }
    const context = input as WorkDagExecutionContext;
    assertTrustedBehavior(this.handler, context);
    return context;
  }

  async execute(
    context: WorkDagExecutionContext,
    _providerContext: ProviderExecutionContext,
    signal: AbortSignal,
  ): Promise<ProviderExecutionResult> {
    if (signal.aborted) throw new Error("EXTERNAL_ACTION_ABORTED");
    const result = await this.handler.execute(context, signal);
    if (!("status" in result)) {
      return { status: "external_outcome_unknown", externalRef: result.externalRef };
    }
    if (result.status === "external_outcome_unknown") {
      return { status: "external_outcome_unknown", externalRef: context.execution.externalRef ?? undefined };
    }
    return {
      status: result.status === "succeeded" ? "succeeded" : "failed",
      output: result,
      externalRef: result.externalRef,
    };
  }

  async reconcile(
    context: WorkDagExecutionContext,
    _providerContext: ProviderExecutionContext,
  ): Promise<ProviderExecutionResult | null> {
    if (!this.handler.reconcile) return null;
    const result = await this.handler.reconcile(context, context.signal);
    if (!result) return null;
    if (result.status === "external_outcome_unknown") {
      return { status: "external_outcome_unknown", externalRef: context.execution.externalRef ?? undefined };
    }
    return {
      status: result.status === "succeeded" ? "succeeded" : "failed",
      output: result,
      externalRef: result.externalRef,
    };
  }
}

export function assertExternalActionExecutionContractBinding(input: {
  contract: ExecutionContractSnapshot;
  capability: CapabilityDescriptor;
  provider: CapabilityProviderDescriptor;
  policy: WorkDagExternalActionPolicyContext;
  resourceIdentity: string | null;
}): void {
  const outputs = {
    facts: input.policy.outputs?.facts ?? {},
    artifacts: input.policy.outputs?.artifacts ?? [],
  };
  const expectedInputDigest = stableDigest({
    capability: input.policy.capability,
    mutates: input.policy.mutates,
    resourcePrefix: input.policy.resourcePrefix ?? null,
  });
  if (
    input.contract.capabilityId !== input.capability.id ||
    input.contract.capabilityVersion !== input.capability.version ||
    input.contract.capabilityDescriptorDigest !== input.capability.digest ||
    input.contract.providerId !== input.provider.id ||
    input.contract.providerClass !== input.provider.providerClass ||
    input.contract.providerVersion !== input.provider.version ||
    input.contract.providerDescriptorDigest !== input.provider.digest ||
    input.contract.inputSchemaRef !== input.capability.inputSchemaRef ||
    input.contract.inputDigest !== expectedInputDigest ||
    input.contract.outputContractDigest !== stableDigest(outputs) ||
    input.contract.resourceIdentity !== input.resourceIdentity ||
    input.contract.timeoutMs !== 3_600_000
  ) {
    throw new Error("EXTERNAL_ACTION_EXECUTION_CONTRACT_MISMATCH");
  }
}

export class ExternalActionRegistry {
  private readonly handlers = new Map<string, ExternalActionHandler>();
  private readonly providers = new CapabilityProviderRegistry();

  register(handler: ExternalActionHandler): void {
    const capability = handler.capability.trim();
    const resourcePrefix = handler.resourcePrefix?.trim();
    if (!CAPABILITY.test(capability)) throw new Error("INVALID_EXTERNAL_ACTION_CAPABILITY");
    if (typeof handler.mutates !== "boolean") throw new Error("INVALID_EXTERNAL_ACTION_BEHAVIOR");
    if (resourcePrefix !== undefined && !CAPABILITY.test(resourcePrefix)) {
      throw new Error("INVALID_EXTERNAL_ACTION_RESOURCE_PREFIX");
    }
    for (const [key, valueType] of Object.entries(handler.outputs?.facts ?? {})) {
      if (!CAPABILITY.test(key) || !["string", "number", "boolean", "null"].includes(valueType)) {
        throw new Error("INVALID_EXTERNAL_ACTION_OUTPUT_CONTRACT");
      }
    }
    for (const type of handler.outputs?.artifacts ?? []) {
      if (!CAPABILITY.test(type)) throw new Error("INVALID_EXTERNAL_ACTION_OUTPUT_CONTRACT");
    }
    if (this.handlers.has(capability)) throw new Error("DUPLICATE_EXTERNAL_ACTION_CAPABILITY");
    const normalized = {
      ...handler,
      capability,
      ...(resourcePrefix ? { resourcePrefix } : {}),
    };
    this.providers.registerPlugin(new ExternalActionCapabilityProvider(normalized));
    this.handlers.set(capability, normalized);
  }

  listCapabilities(): string[] {
    return [...this.handlers.keys()].sort();
  }

  getPolicy(capability: string): WorkDagExternalActionPolicyContext | null {
    return this.listPolicies().find((policy) => policy.capability === capability) ?? null;
  }

  listPolicies(): WorkDagExternalActionPolicyContext[] {
    return [...this.handlers.values()]
      .map((handler) => ({
        capability: handler.capability,
        mutates: handler.mutates,
        ...(handler.resourcePrefix ? { resourcePrefix: handler.resourcePrefix } : {}),
        ...(handler.outputs ? { outputs: structuredClone(handler.outputs) } : {}),
        capabilityId: externalActionCapabilityDescriptor().id,
        capabilityVersion: externalActionCapabilityDescriptor().version,
        capabilityDescriptorDigest: externalActionCapabilityDescriptor().digest,
        inputSchemaRef: "work-dag-external-action@1",
        providerId: externalActionProviderDescriptor(handler).id,
        providerVersion: externalActionProviderDescriptor(handler).version,
        providerDescriptorDigest: externalActionProviderDescriptor(handler).digest,
        providerExecutionTarget: externalActionProviderDescriptor(handler).executionTarget,
        providerPermissions: externalActionProviderDescriptor(handler).permissions,
        providerSideEffectClass: externalActionProviderDescriptor(handler).sideEffectClass,
        providerIdempotency: externalActionProviderDescriptor(handler).idempotency,
      }))
      .sort((left, right) => left.capability.localeCompare(right.capability));
  }

  get(capability: string): ExternalActionHandler | null {
    return this.handlers.get(capability) ?? null;
  }

  require(capability: string): ExternalActionHandler {
    const handler = this.get(capability);
    if (!handler) throw new Error("EXTERNAL_ACTION_CAPABILITY_UNAVAILABLE");
    return handler;
  }

  resolveProvider(capability: string): CapabilityProvider<WorkDagExecutionContext> {
    const handler = this.require(capability);
    const descriptor = externalActionProviderDescriptor(handler);
    const capabilityDescriptor = externalActionCapabilityDescriptor();
    const resolved = this.providers.resolve({
      capability: capabilityDescriptor,
      resourceKind: "external_resource",
      policy: {
        allowedProviderIds: [descriptor.id],
        allowedCapabilities: [EXTERNAL_ACTION_CAPABILITY_ID],
        allowedPermissions: descriptor.permissions,
      },
    });
    if (!resolved.implementation) throw new Error("EXTERNAL_ACTION_PROVIDER_UNAVAILABLE");
    return resolved.implementation as CapabilityProvider<WorkDagExecutionContext>;
  }
}

function resourceMatchesPrefix(resource: string | null, prefix: string | undefined): boolean {
  if (!prefix) return true;
  if (!resource) return false;
  return resource === prefix || resource.startsWith(prefix.endsWith(":") ? prefix : prefix + ":");
}

function assertTrustedBehavior(handler: ExternalActionHandler, context: WorkDagExecutionContext): void {
  if (
    context.node.mutates !== handler.mutates ||
    !resourceMatchesPrefix(context.node.resource, handler.resourcePrefix)
  ) {
    throw new Error("EXTERNAL_ACTION_BEHAVIOR_MISMATCH");
  }
}

class ExternalActionDagAdapter implements WorkDagExecutorAdapter {
  readonly kind = "external_action" as const;

  constructor(
    private readonly registry: ExternalActionRegistry,
    private readonly workStore: WorkOrchestrationStore,
  ) {}

  private resolvePinnedProvider(context: WorkDagExecutionContext) {
    const provider = this.registry.resolveProvider(context.node.capability);
    const snapshot = this.workStore.getDagRevision(context.work.workItemId, context.dagRevision).outputContractSnapshot;
    const executionContractId = `${context.node.id}:external-action`;
    const contract = snapshot?.executionContracts?.[executionContractId];
    const policy = this.registry.getPolicy(context.node.capability);
    if (!contract || !policy) throw new Error("EXTERNAL_ACTION_EXECUTION_CONTRACT_MISMATCH");
    assertExternalActionExecutionContractBinding({
      contract,
      capability: externalActionCapabilityDescriptor(),
      provider: provider.descriptor(),
      policy,
      resourceIdentity: context.execution.resourceIdentity,
    });
    return { provider, contract, executionContractId, policyContextDigest: snapshot?.policyContextDigest ?? "" };
  }

  private bindProviderOutput(
    result: DagNodeResult,
    binding: ReturnType<ExternalActionDagAdapter["resolvePinnedProvider"]>,
  ): DagNodeResult {
    return {
      ...result,
      providerId: binding.contract.providerId,
      providerVersion: binding.contract.providerVersion,
      executionContractId: binding.executionContractId,
      executionContractDigest: binding.contract.digest,
    };
  }

  correlationRef(context: WorkDagExecutionContext): string | null {
    const handler = this.registry.require(context.node.capability);
    assertTrustedBehavior(handler, context);
    return handler.correlationRef?.(context) ?? null;
  }

  canReconcile(node: WorkDagExecutionContext["node"]): boolean {
    return Boolean(this.registry.get(node.capability)?.reconcile);
  }

  execute(context: WorkDagExecutionContext): Promise<DagNodeResult | DagDeferredExecution> {
    const binding = this.resolvePinnedProvider(context);
    const provider = binding.provider;
    const executionContext = providerContext(context, binding.policyContextDigest);
    return (
      provider.validateInput(context, executionContext) &&
      provider.execute(context, executionContext, context.signal).then((result) => {
        if (result.status === "external_outcome_unknown") {
          return {
            kind: "deferred",
            externalRef:
              result.externalRef ?? context.execution.externalRef ?? "unknown:" + context.execution.idempotencyKey,
          };
        }
        if (!result.output || typeof result.output !== "object" || !("status" in result.output)) {
          throw new Error("EXTERNAL_ACTION_PROVIDER_OUTPUT_INVALID");
        }
        return this.bindProviderOutput(result.output as DagNodeResult, binding);
      })
    );
  }

  async reconcile(context: WorkDagExecutionContext): Promise<DagNodeResult | null> {
    const binding = this.resolvePinnedProvider(context);
    const provider = binding.provider;
    if (!provider.reconcile) return null;
    const executionContext = providerContext(context, binding.policyContextDigest);
    const validatedInput = await provider.validateInput(context, executionContext);
    const result = await provider.reconcile(validatedInput, executionContext);
    if (!result || result.status === "external_outcome_unknown") return null;
    if (!result.output || typeof result.output !== "object" || !("status" in result.output)) {
      throw new Error("EXTERNAL_ACTION_PROVIDER_OUTPUT_INVALID");
    }
    return this.bindProviderOutput(result.output as DagNodeResult, binding);
  }
}

export function createExternalActionDagAdapters(
  registry: ExternalActionRegistry,
  workStore: WorkOrchestrationStore,
): WorkDagExecutorAdapter[] {
  return [new ExternalActionDagAdapter(registry, workStore)];
}
