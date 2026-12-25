import type {
  SshTargetConfig,
  SshTargetVerificationStageSummary,
  WorkspaceExecutionBinding,
} from "./ssh-target-config.js";
import {
  selectSshTargetVerificationSteps,
  sshTargetStagesToInternalSteps,
} from "./ssh-target-config.js";
import {
  isSshTargetEnvironmentIdentity,
  normalizeVerificationPolicy,
  type VerificationEvidenceResult,
  type VerificationPolicyStep,
} from "./verification-policy.js";

export interface SshVerificationEvidenceBinding {
  workspaceKey: string;
  targetRef: string;
  targetConfigRevision: string;
  contentRevision: string;
  verificationPolicyRevision: number;
  stepId: string;
}

/**
 * Resolve effective verification steps for an SSH target.
 * - If Hub repository verificationPolicy.required is non-empty, it takes full priority.
 * - Otherwise, inherit the target's declared stages mapped to internal `target_command` steps (`argv: []`).
 */
export function resolveEffectiveSshVerificationSteps(input: {
  explicitPolicyRequired?: readonly VerificationPolicyStep[];
  targetStages: readonly SshTargetVerificationStageSummary[];
  requiredEvidenceTypes?: readonly string[];
  requiredMethods?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}): VerificationPolicyStep[] {
  if (input.explicitPolicyRequired && input.explicitPolicyRequired.length > 0) {
    return normalizeVerificationPolicy(input.explicitPolicyRequired);
  }
  const steps = sshTargetStagesToInternalSteps(input.targetStages);
  if (input.requiredEvidenceTypes && input.requiredEvidenceTypes.length > 0) {
    for (const evidenceType of input.requiredEvidenceTypes) {
      const method = input.requiredMethods?.[evidenceType];
      selectSshTargetVerificationSteps(input.targetStages, evidenceType, method);
    }
  }
  return steps;
}

/**
 * Resolve an internal `target_command` step back to its concrete argv/timeout/method
 * on the Worker using the frozen target config.
 */
export function resolveWorkerTargetCommand(
  target: SshTargetConfig,
  step: VerificationPolicyStep,
): { argv: string[]; timeoutMs: number; method?: { framework: string }; cwd: string } {
  if (step.type !== "target_command") {
    throw new Error("NOT_A_TARGET_COMMAND_STEP");
  }
  const match = target.commands.find((cmd) => cmd.id === step.id);
  if (!match) {
    throw new Error(`VERIFICATION_CAPABILITY_NOT_CONFIGURED: step ${step.id} not found on target ${target.targetRef}`);
  }
  if (step.method?.framework && match.method?.framework !== step.method.framework) {
    throw new Error(`VERIFICATION_METHOD_NOT_CONFIGURED: step ${step.id} expects ${step.method.framework}`);
  }
  return {
    argv: [...match.argv],
    timeoutMs: match.timeoutMs,
    ...(match.method ? { method: { framework: match.method.framework } } : {}),
    cwd: target.workspacePath,
  };
}

/**
 * Build an SSH verification evidence record (without Docker image fields).
 */
export function buildSshVerificationEvidence(input: {
  step: VerificationPolicyStep;
  status: "passed" | "failed";
  exitCode: number | null;
  durationMs: number;
  errorCode: string | null;
  outputTail?: string;
  binding: WorkspaceExecutionBinding & { kind: "ssh-target" };
  subjectRevision: string;
  verifierIdentity: string;
}): VerificationEvidenceResult {
  return {
    stepId: input.step.id,
    type: input.step.type,
    evidenceType: input.step.evidenceType,
    status: input.status,
    exitCode: input.exitCode,
    durationMs: input.durationMs,
    errorCode: input.errorCode,
    subjectRevision: input.subjectRevision,
    environmentIdentity: `ssh-target:${input.binding.targetRef}`,
    verifierIdentity: input.verifierIdentity,
    ...(input.outputTail ? { outputTail: input.outputTail } : {}),
  };
}

/**
 * Verify that an evidence record matches the expected SSH binding.
 * Never allows Docker image fields to masquerade as SSH evidence, and rejects mismatched targetRef.
 */
export function verifySshEvidenceBinding(
  evidence: VerificationEvidenceResult,
  expected: { targetRef: string; subjectRevision: string; stepId: string },
): boolean {
  if (!isSshTargetEnvironmentIdentity(evidence.environmentIdentity, expected.targetRef)) {
    return false;
  }
  if (evidence.environmentImageRef || evidence.environmentImageDigest || evidence.environmentRevision !== undefined) {
    return false;
  }
  if (evidence.stepId !== expected.stepId) return false;
  if (evidence.subjectRevision.toLowerCase() !== expected.subjectRevision.toLowerCase()) return false;
  return true;
}

/**
 * Validate whether a Claude shared Reviewer can run on the same Worker & SSH target.
 * Checks single-backend (claude), dev + read-only profiles, and target CLI availability.
 */
export function validateSshSharedReviewerCapability(input: {
  workerBackend: string;
  supportedRuntimeProfiles: readonly string[];
  developerProfile: string;
  reviewerProfile: string;
  targetClis: readonly string[];
}): { ok: true } | { ok: false; reason: string; missing: string[] } {
  const missing: string[] = [];
  if (input.workerBackend !== "claude") {
    missing.push(`backend:claude (got ${input.workerBackend})`);
  }
  if (!input.supportedRuntimeProfiles.includes(input.developerProfile)) {
    missing.push(`runtimeProfile:${input.developerProfile}`);
  }
  if (!input.supportedRuntimeProfiles.includes(input.reviewerProfile)) {
    missing.push(`runtimeProfile:${input.reviewerProfile}`);
  }
  if (!input.targetClis.includes("claude")) {
    missing.push("targetCli:claude");
  }
  if (missing.length > 0) {
    return {
      ok: false,
      reason: `SSH_SHARED_REVIEWER_CAPABILITY_MISSING: ${missing.join(", ")}`,
      missing,
    };
  }
  return { ok: true };
}
