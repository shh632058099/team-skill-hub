import { stableDigest } from "./work-dag.js";
import {
  createCapabilityDescriptor,
  createCapabilityProviderDescriptor,
  createExecutionContractSnapshot,
  type CapabilityDescriptor,
  type CapabilityProviderDescriptor,
  type ExecutionContractSnapshot,
} from "./capability-provider.js";
import type { VerificationPolicyStep } from "./verification-policy.js";

const VERIFICATION_INPUT_SCHEMA = "schema:verification-policy-step@1";
const VERIFICATION_PERMISSIONS = ["workspace.execute", "workspace.read"] as const;

function capabilityForEvidence(evidenceType: string): { id: string; version: number } {
  if (evidenceType === "build") return { id: "verification.build", version: 1 };
  if (["unit_test", "ctest", "integration_test"].includes(evidenceType)) {
    return { id: "verification.test", version: 1 };
  }
  throw new Error("VERIFICATION_CAPABILITY_UNSUPPORTED");
}

export interface VerificationStepContractMetadata {
  stepId: string;
  evidenceType: string;
  timeoutMs: number;
  inputDigest: string;
  method?: { framework: string };
}

export function createVerificationCapabilityDescriptor(
  evidenceType: string,
  resourceKind: "git_repository" | "workspace",
) {
  const capability = capabilityForEvidence(evidenceType);
  return createCapabilityDescriptor({
    ...capability,
    inputSchemaRef: VERIFICATION_INPUT_SCHEMA,
    resourceKinds: [resourceKind],
  });
}

export function createVerificationProviderRegistration(
  step: Pick<VerificationPolicyStep, "evidenceType" | "method">,
  resourceKind: "git_repository" | "workspace",
) {
  const capability = capabilityForEvidence(step.evidenceType);
  const providerId = `builtin.verification.${step.method?.framework ?? "command"}.${capability.id.slice("verification.".length)}`;
  const descriptor = createCapabilityProviderDescriptor({
    id: providerId,
    providerClass: "config",
    version: "1.0.0",
    executionTarget: "worker",
    capabilities: [capability.id],
    permissions: VERIFICATION_PERMISSIONS,
    sideEffectClass: "workspace_mutation",
    idempotency: "idempotent",
  });
  const method: Record<string, string> = step.method ? { framework: step.method.framework } : {};
  return {
    descriptor,
    method,
    resourceKind,
  };
}

/** Pins a normalized trusted verification step as a config-provider contract. */
export function createVerificationExecutionContractFromMetadata(
  step: VerificationStepContractMetadata,
  resourceIdentity: string,
  resourceKind: "git_repository" | "workspace",
  outputContractDigest: string,
): ExecutionContractSnapshot {
  if (!step || !resourceIdentity || resourceIdentity.length > 512) {
    throw new Error("VERIFICATION_EXECUTION_CONTRACT_INVALID");
  }
  const capabilityDescriptor = createVerificationCapabilityDescriptor(step.evidenceType, resourceKind);
  const registration = createVerificationProviderRegistration(step, resourceKind);
  const providerDescriptor = registration.descriptor;
  const method: Record<string, string> = step.method ? { framework: step.method.framework } : {};
  return createExecutionContractSnapshot({
    id: `verification.${capabilityDescriptor.id.slice("verification.".length)}.${step.stepId}.${stableDigest(resourceIdentity).slice(0, 16)}`,
    version: 1,
    capability: capabilityDescriptor,
    provider: providerDescriptor,
    method,
    inputSchemaRef: VERIFICATION_INPUT_SCHEMA,
    inputDigest: step.inputDigest,
    outputContractDigest,
    resourceIdentity,
    timeoutMs: step.timeoutMs,
  });
}

/** Fails closed unless the active trusted descriptors exactly match the accepted immutable contract. */
export function assertVerificationExecutionContractBinding(input: {
  contract: ExecutionContractSnapshot;
  step: VerificationPolicyStep;
  resourceIdentity: string;
  outputContractDigest: string;
  capability: CapabilityDescriptor;
  provider: CapabilityProviderDescriptor;
}): void {
  const expectedMethod = input.step.method ? { framework: input.step.method.framework } : {};
  if (
    input.contract.capabilityId !== input.capability.id ||
    input.contract.capabilityVersion !== input.capability.version ||
    input.contract.capabilityDescriptorDigest !== input.capability.digest ||
    input.contract.providerId !== input.provider.id ||
    input.contract.providerClass !== input.provider.providerClass ||
    input.contract.providerVersion !== input.provider.version ||
    input.contract.providerDescriptorDigest !== input.provider.digest ||
    input.contract.inputSchemaRef !== input.capability.inputSchemaRef ||
    input.contract.inputDigest !== stableDigest(input.step) ||
    input.contract.outputContractDigest !== input.outputContractDigest ||
    input.contract.resourceIdentity !== input.resourceIdentity ||
    stableDigest(input.contract.method) !== stableDigest(expectedMethod) ||
    input.contract.timeoutMs !== input.step.timeoutMs
  ) {
    throw new Error("VERIFICATION_EXECUTION_CONTRACT_MISMATCH");
  }
}

/** Pins a full trusted repository verification step. */
export function createVerificationExecutionContract(
  step: VerificationPolicyStep,
  resourceIdentity: string,
  resourceKind: "git_repository" | "workspace",
  outputContractDigest: string,
): ExecutionContractSnapshot {
  return createVerificationExecutionContractFromMetadata(
    {
      stepId: step.id,
      evidenceType: step.evidenceType,
      timeoutMs: step.timeoutMs,
      inputDigest: stableDigest(step),
      ...(step.method ? { method: { framework: step.method.framework } } : {}),
    },
    resourceIdentity,
    resourceKind,
    outputContractDigest,
  );
}
