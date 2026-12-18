import { stableDigest } from "./work-dag.js";

const CAPABILITY_ID = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const PROVIDER_ID = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?$/;
const SCHEMA_REF = /^[A-Za-z0-9][A-Za-z0-9:._/@-]{0,199}$/;
const RESOURCE_KIND = /^[a-z][a-z0-9_]{0,63}$/;
const PERMISSION = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const DIGEST = /^(?:sha256:)?[a-f0-9]{16,128}$/i;

export type CapabilityProviderClass = "config" | "plugin";
export type CapabilityExecutionTarget = "hub" | "worker" | { kind: "service"; serviceId: string; trustProfile: string };
export type CapabilitySideEffectClass = "read_only" | "workspace_mutation" | "external_mutation";
export type CapabilityIdempotency = "idempotent" | "reconcile_before_retry" | "non_retryable";

export interface CapabilityDescriptorInput {
  id: string;
  version: number;
  inputSchemaRef: string;
  resourceKinds: readonly string[];
}

export interface CapabilityDescriptor extends CapabilityDescriptorInput {
  resourceKinds: string[];
  digest: string;
}

export interface CapabilityProviderDescriptorInput {
  id: string;
  providerClass: CapabilityProviderClass;
  version: string;
  executionTarget: CapabilityExecutionTarget;
  capabilities: readonly string[];
  permissions: readonly string[];
  sideEffectClass: CapabilitySideEffectClass;
  idempotency: CapabilityIdempotency;
}

export interface CapabilityProviderDescriptor extends CapabilityProviderDescriptorInput {
  capabilities: string[];
  permissions: string[];
  executionTarget: CapabilityExecutionTarget;
  digest: string;
}

export interface ExecutionMethodConstraint {
  id: string;
  strength: "required" | "preferred";
  dimension: string;
  operator: "equals";
  value: string;
}

export interface ExecutionContractSnapshotInput {
  id: string;
  version: number;
  capability: CapabilityDescriptor;
  provider: CapabilityProviderDescriptor;
  method: Readonly<Record<string, string>>;
  inputSchemaRef: string;
  inputDigest: string;
  outputContractDigest: string;
  resourceIdentity: string | null;
  permissions?: readonly string[];
  timeoutMs: number;
}

export interface ExecutionContractSnapshot {
  id: string;
  version: number;
  capabilityId: string;
  capabilityVersion: number;
  capabilityDescriptorDigest: string;
  providerId: string;
  providerClass: CapabilityProviderClass;
  providerVersion: string;
  providerDescriptorDigest: string;
  executionTarget: CapabilityExecutionTarget;
  method: Record<string, string>;
  inputSchemaRef: string;
  inputDigest: string;
  outputContractDigest: string;
  resourceIdentity: string | null;
  permissions: string[];
  sideEffectClass: CapabilitySideEffectClass;
  idempotency: CapabilityIdempotency;
  timeoutMs: number;
  digest: string;
}

export interface ProviderExecutionContext {
  workItemId: string;
  attemptId: string;
  nodeExecutionId: string;
  dagRevision: number;
  subjectRevision: string | null;
  resourceIdentity: string | null;
  environmentIdentity: string | null;
  policyContextDigest: string;
}

export interface ProviderExecutionResult {
  status: "succeeded" | "failed" | "external_outcome_unknown";
  summary?: string;
  facts?: readonly unknown[];
  evidence?: readonly unknown[];
  artifacts?: readonly unknown[];
  externalRef?: string;
  /** Opaque adapter payload; the consuming DAG Output Contract remains authoritative. */
  output?: unknown;
}

export interface CapabilityProvider<TInput = unknown> {
  descriptor(): CapabilityProviderDescriptor;
  validateInput(input: unknown, context: ProviderExecutionContext): TInput | Promise<TInput>;
  execute(input: TInput, context: ProviderExecutionContext, signal: AbortSignal): Promise<ProviderExecutionResult>;
  reconcile?(input: TInput, context: ProviderExecutionContext): Promise<ProviderExecutionResult | null>;
}

function requiredString(value: unknown, maxLength = 200): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength && value.trim() === value;
}

function normalizeStringList(values: readonly string[], pattern: RegExp, code: string): string[] {
  if (!Array.isArray(values)) throw new Error(code);
  const normalized = [...new Set(values.map((value) => value.trim()))].sort();
  if (normalized.some((value) => !requiredString(value) || !pattern.test(value))) throw new Error(code);
  return normalized;
}

function normalizeExecutionTarget(target: CapabilityExecutionTarget): CapabilityExecutionTarget {
  if (target === "hub" || target === "worker") return target;
  if (
    !target ||
    typeof target !== "object" ||
    target.kind !== "service" ||
    !requiredString(target.serviceId, 128) ||
    !/^[a-z][a-z0-9._-]*$/.test(target.serviceId) ||
    !requiredString(target.trustProfile, 128) ||
    !/^[a-z][a-z0-9._-]*$/.test(target.trustProfile)
  ) {
    throw new Error("CAPABILITY_PROVIDER_DESCRIPTOR_INVALID");
  }
  return { kind: "service", serviceId: target.serviceId, trustProfile: target.trustProfile };
}

export function createCapabilityDescriptor(input: CapabilityDescriptorInput): CapabilityDescriptor {
  if (
    !input ||
    !requiredString(input.id, 128) ||
    !CAPABILITY_ID.test(input.id) ||
    !Number.isSafeInteger(input.version) ||
    input.version < 1 ||
    !requiredString(input.inputSchemaRef, 200) ||
    !SCHEMA_REF.test(input.inputSchemaRef)
  ) {
    throw new Error("CAPABILITY_DESCRIPTOR_INVALID");
  }
  const payload = {
    id: input.id,
    version: input.version,
    inputSchemaRef: input.inputSchemaRef,
    resourceKinds: normalizeStringList(input.resourceKinds, RESOURCE_KIND, "CAPABILITY_DESCRIPTOR_INVALID"),
  };
  return Object.freeze({
    ...payload,
    resourceKinds: Object.freeze([...payload.resourceKinds]) as unknown as string[],
    digest: stableDigest(payload),
  });
}

export function createCapabilityProviderDescriptor(
  input: CapabilityProviderDescriptorInput,
): CapabilityProviderDescriptor {
  if (
    !input ||
    !requiredString(input.id, 128) ||
    !PROVIDER_ID.test(input.id) ||
    (input.providerClass !== "config" && input.providerClass !== "plugin") ||
    !requiredString(input.version, 64) ||
    !VERSION.test(input.version) ||
    !["read_only", "workspace_mutation", "external_mutation"].includes(input.sideEffectClass) ||
    !["idempotent", "reconcile_before_retry", "non_retryable"].includes(input.idempotency)
  ) {
    throw new Error("CAPABILITY_PROVIDER_DESCRIPTOR_INVALID");
  }
  const payload = {
    id: input.id,
    providerClass: input.providerClass,
    version: input.version,
    executionTarget: normalizeExecutionTarget(input.executionTarget),
    capabilities: normalizeStringList(input.capabilities, CAPABILITY_ID, "CAPABILITY_PROVIDER_DESCRIPTOR_INVALID"),
    permissions: normalizeStringList(input.permissions, PERMISSION, "CAPABILITY_PROVIDER_DESCRIPTOR_INVALID"),
    sideEffectClass: input.sideEffectClass,
    idempotency: input.idempotency,
  };
  if (payload.capabilities.length === 0) throw new Error("CAPABILITY_PROVIDER_DESCRIPTOR_INVALID");
  const executionTarget =
    payload.executionTarget === "hub" || payload.executionTarget === "worker"
      ? payload.executionTarget
      : Object.freeze({ ...payload.executionTarget });
  return Object.freeze({
    ...payload,
    executionTarget,
    capabilities: Object.freeze([...payload.capabilities]) as unknown as string[],
    permissions: Object.freeze([...payload.permissions]) as unknown as string[],
    digest: stableDigest(payload),
  });
}

export function createExecutionContractSnapshot(input: ExecutionContractSnapshotInput): ExecutionContractSnapshot {
  if (!input?.capability || !input?.provider) {
    throw new Error("EXECUTION_CONTRACT_SNAPSHOT_INVALID");
  }
  const capability = createCapabilityDescriptor(input.capability);
  const provider = createCapabilityProviderDescriptor(input.provider);
  if (capability.digest !== input.capability.digest || provider.digest !== input.provider.digest) {
    throw new Error("EXECUTION_CONTRACT_DESCRIPTOR_TAMPERED");
  }
  if (
    !input ||
    !requiredString(input.id, 200) ||
    !Number.isSafeInteger(input.version) ||
    input.version < 1 ||
    !provider.capabilities.includes(capability.id) ||
    !requiredString(input.inputSchemaRef, 200) ||
    !SCHEMA_REF.test(input.inputSchemaRef) ||
    !requiredString(input.inputDigest, 200) ||
    !DIGEST.test(input.inputDigest) ||
    !requiredString(input.outputContractDigest, 200) ||
    !DIGEST.test(input.outputContractDigest) ||
    (input.resourceIdentity !== null && !requiredString(input.resourceIdentity, 512)) ||
    !Number.isSafeInteger(input.timeoutMs) ||
    input.timeoutMs < 1 ||
    input.timeoutMs > 3_600_000
  ) {
    throw new Error("EXECUTION_CONTRACT_SNAPSHOT_INVALID");
  }
  const methodEntries = Object.entries(input.method ?? {}).sort(([left], [right]) => left.localeCompare(right));
  if (
    methodEntries.some(
      ([key, value]) => !requiredString(key, 128) || !/^[a-z][a-z0-9._-]*$/.test(key) || !requiredString(value, 200),
    )
  ) {
    throw new Error("EXECUTION_CONTRACT_SNAPSHOT_INVALID");
  }
  const permissions = normalizeStringList(
    input.permissions ?? provider.permissions,
    PERMISSION,
    "EXECUTION_CONTRACT_SNAPSHOT_INVALID",
  );
  if (permissions.some((permission) => !provider.permissions.includes(permission))) {
    throw new Error("EXECUTION_CONTRACT_PERMISSION_ESCALATION");
  }
  const payload = {
    id: input.id,
    version: input.version,
    capabilityId: capability.id,
    capabilityVersion: capability.version,
    capabilityDescriptorDigest: capability.digest,
    providerId: provider.id,
    providerClass: provider.providerClass,
    providerVersion: provider.version,
    providerDescriptorDigest: provider.digest,
    executionTarget: normalizeExecutionTarget(provider.executionTarget),
    method: Object.fromEntries(methodEntries),
    inputSchemaRef: input.inputSchemaRef,
    inputDigest: input.inputDigest,
    outputContractDigest: input.outputContractDigest,
    resourceIdentity: input.resourceIdentity,
    permissions,
    sideEffectClass: provider.sideEffectClass,
    idempotency: provider.idempotency,
    timeoutMs: input.timeoutMs,
  };
  const executionTarget =
    payload.executionTarget === "hub" || payload.executionTarget === "worker"
      ? payload.executionTarget
      : Object.freeze({ ...payload.executionTarget });
  return Object.freeze({
    ...payload,
    executionTarget,
    method: Object.freeze({ ...payload.method }),
    permissions: Object.freeze([...payload.permissions]) as unknown as string[],
    digest: stableDigest(payload),
  });
}
