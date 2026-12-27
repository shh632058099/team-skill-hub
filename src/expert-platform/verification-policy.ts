export interface VerificationPolicyStep {
  id: string;
  type: string;
  argv: string[];
  timeoutMs: number;
  evidenceType: string;
  method?: { framework: string };
}

export interface VerificationRunResult {
  stepId: string;
  type: string;
  evidenceType: string;
  status: "passed" | "failed";
  exitCode: number | null;
  durationMs: number;
  errorCode: string | null;
  outputTail?: string;
}

const DEFAULT_VERIFICATION_OUTPUT_TAIL_CHARS = 4_000;

export function sanitizeVerificationOutputTail(
  value: unknown,
  maxChars = DEFAULT_VERIFICATION_OUTPUT_TAIL_CHARS,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = Array.from(value, (character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 8 ||
      codePoint === 11 ||
      codePoint === 12 ||
      (codePoint >= 14 && codePoint <= 31) ||
      codePoint === 127
      ? " "
      : character;
  })
    .join("")
    .replace(/\r\n/g, "\n")
    .replace(/(["']?authorization["']?\s*[=:]\s*["']?(?:Bearer|Basic)\s+)[^,\s"'}`]+/gi, "$1[REDACTED]")
    .replace(
      /(["']?(?:x-api-key|api[_-]?key|authorization|access[_-]?token|token|secret|password)["']?\s*[=:]\s*["']?)[^,\s;"'}`]+/gi,
      "$1[REDACTED]",
    )
    .trim();
  if (!cleaned) return undefined;
  const limit = Math.max(64, Math.min(16_000, Math.floor(maxChars)));
  if (cleaned.length <= limit) return cleaned;
  const prefix = "…[truncated head]\n";
  const tailBudget = Math.max(1, limit - prefix.length);
  return prefix + cleaned.slice(-tailBudget);
}

export interface ExecutionEnvironmentBinding {
  revision: number;
  imageRef: string;
  imageDigest: string;
  identity: string;
}

export interface VerificationEvidenceResult extends VerificationRunResult {
  subjectRevision: string;
  environmentIdentity: string;
  environmentRevision?: number;
  environmentImageRef?: string;
  environmentImageDigest?: string;
  verifierIdentity: string;
}

export function normalizeExecutionEnvironmentBinding(
  value: unknown,
  expectedWorkspaceKey?: string,
): ExecutionEnvironmentBinding | null {
  if (value == null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("INVALID_EXECUTION_ENVIRONMENT_BINDING");
  }
  const record = value as Record<string, unknown>;
  const revision = Number(record.revision);
  const imageRef = typeof record.imageRef === "string" ? record.imageRef.trim() : "";
  const imageDigest = typeof record.imageDigest === "string" ? record.imageDigest.trim() : "";
  const identity = typeof record.identity === "string" ? record.identity.trim() : "";
  const identityMatch =
    /^workspace:([A-Za-z0-9][A-Za-z0-9._-]{0,199})\|rev:(0|[1-9][0-9]*)\|image:(sha256:[a-f0-9]{64})$/i.exec(identity);
  if (
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    !imageRef ||
    imageRef.length > 500 ||
    !/^sha256:[a-f0-9]{64}$/i.test(imageDigest) ||
    !identityMatch ||
    Number(identityMatch[2]) !== revision ||
    identityMatch[3]!.toLowerCase() !== imageDigest.toLowerCase() ||
    (expectedWorkspaceKey !== undefined && identityMatch[1] !== expectedWorkspaceKey)
  ) {
    throw new Error("INVALID_EXECUTION_ENVIRONMENT_BINDING");
  }
  return { revision, imageRef, imageDigest, identity };
}

export function normalizeVerificationEvidenceResults(value: unknown): VerificationEvidenceResult[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error("INVALID_VERIFICATION_RESULTS");
  const seen = new Set<string>();
  return value.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("INVALID_VERIFICATION_RESULTS");
    const record = raw as Record<string, unknown>;
    const stepId = typeof record.stepId === "string" ? record.stepId.trim() : "";
    const type = typeof record.type === "string" ? record.type.trim() : "";
    const evidenceType = typeof record.evidenceType === "string" ? record.evidenceType.trim() : "";
    const status = record.status;
    const exitCode = record.exitCode == null ? null : Number(record.exitCode);
    const durationMs = Number(record.durationMs);
    const errorCode = record.errorCode == null ? null : String(record.errorCode).trim();
    const subjectRevision = typeof record.subjectRevision === "string" ? record.subjectRevision.trim() : "";
    const environmentIdentity = typeof record.environmentIdentity === "string" ? record.environmentIdentity.trim() : "";
    const environmentRevision = record.environmentRevision == null ? null : Number(record.environmentRevision);
    const environmentImageRef = typeof record.environmentImageRef === "string" ? record.environmentImageRef.trim() : "";
    const environmentImageDigest =
      typeof record.environmentImageDigest === "string" ? record.environmentImageDigest.trim() : "";
    const hasEnvironmentBinding =
      environmentRevision !== null || environmentImageRef.length > 0 || environmentImageDigest.length > 0;
    const environmentBinding = hasEnvironmentBinding
      ? normalizeExecutionEnvironmentBinding({
          revision: environmentRevision,
          imageRef: environmentImageRef,
          imageDigest: environmentImageDigest,
          identity: environmentIdentity,
        })
      : null;
    const verifierIdentity = typeof record.verifierIdentity === "string" ? record.verifierIdentity.trim() : "";
    if (record.outputTail !== undefined && record.outputTail !== null && typeof record.outputTail !== "string") {
      throw new Error("INVALID_VERIFICATION_RESULTS");
    }
    const outputTail = sanitizeVerificationOutputTail(record.outputTail);
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(stepId) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(type) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(evidenceType) ||
      (status !== "passed" && status !== "failed") ||
      (exitCode !== null && (!Number.isSafeInteger(exitCode) || exitCode < -1 || exitCode > 255)) ||
      !Number.isFinite(durationMs) ||
      durationMs < 0 ||
      durationMs > 86_400_000 ||
      (errorCode !== null && !/^[A-Z][A-Z0-9_]{0,79}$/.test(errorCode)) ||
      !(/^[a-f0-9]{40,64}$/i.test(subjectRevision) || /^workspace:[a-f0-9]{64}$/i.test(subjectRevision)) ||
      !environmentIdentity ||
      environmentIdentity.length > 500 ||
      !verifierIdentity ||
      verifierIdentity.length > 500 ||
      seen.has(stepId)
    ) {
      throw new Error("INVALID_VERIFICATION_RESULTS");
    }
    seen.add(stepId);
    return {
      stepId,
      type,
      evidenceType,
      status,
      exitCode,
      durationMs,
      errorCode,
      subjectRevision,
      environmentIdentity,
      ...(environmentBinding
        ? {
            environmentRevision: environmentBinding.revision,
            environmentImageRef: environmentBinding.imageRef,
            environmentImageDigest: environmentBinding.imageDigest,
          }
        : {}),
      verifierIdentity,
      ...(outputTail ? { outputTail } : {}),
    };
  });
}

export function normalizeVerificationPolicy(
  value: unknown,
  options?: { allowInternalTargetCommand?: boolean },
): VerificationPolicyStep[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error("INVALID_VERIFICATION_POLICY");
  const seen = new Set<string>();
  const allowInternal = options?.allowInternalTargetCommand === true;
  return value.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("INVALID_VERIFICATION_POLICY");
    const record = raw as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    const type = typeof record.type === "string" ? record.type.trim() : "";
    const evidenceType = typeof record.evidenceType === "string" ? record.evidenceType.trim() : "";
    const timeoutMs = Number(record.timeoutMs);
    const argv = record.argv;
    const rawMethod = record.method;
    let method: { framework: string } | undefined;
    if (rawMethod !== undefined) {
      if (!rawMethod || typeof rawMethod !== "object" || Array.isArray(rawMethod)) {
        throw new Error("INVALID_VERIFICATION_POLICY");
      }
      const methodRecord = rawMethod as Record<string, unknown>;
      const framework = methodRecord.framework;
      if (
        Object.keys(methodRecord).length !== 1 ||
        typeof framework !== "string" ||
        !/^[a-z][a-z0-9._-]{0,63}$/.test(framework)
      ) {
        throw new Error("INVALID_VERIFICATION_POLICY");
      }
      method = { framework };
    } else if (Array.isArray(argv) && typeof argv[0] === "string") {
      const executable = argv[0].split(/[\\/]/).pop()?.toLowerCase();
      if (executable === "ctest" || executable === "ctest.exe") method = { framework: "ctest" };
    }
    const isInternalTargetCommand = allowInternal && type === "target_command";
    const argvValid =
      Array.isArray(argv) &&
      (isInternalTargetCommand
        ? argv.length === 0
        : argv.length >= 1 &&
          argv.length <= 64 &&
          argv.every((part) => typeof part === "string" && part.trim().length > 0 && part.length <= 2_000));
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(type) ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(evidenceType) ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 100 ||
      timeoutMs > 3_600_000 ||
      !argvValid ||
      seen.has(id)
    ) {
      throw new Error("INVALID_VERIFICATION_POLICY");
    }
    seen.add(id);
    return {
      id,
      type,
      evidenceType,
      timeoutMs,
      argv: (argv as unknown[]).map((part) => String(part)),
      ...(method ? { method } : {}),
    };
  });
}

/** Union independently validated policies while rejecting ambiguous step identifiers. */
export function mergeVerificationPolicies(
  policies: readonly (readonly VerificationPolicyStep[])[],
  options?: { allowInternalTargetCommand?: boolean },
): VerificationPolicyStep[] {
  const unique = new Map<string, VerificationPolicyStep>();
  for (const policy of policies) {
    for (const raw of policy) {
      const step = normalizeVerificationPolicy([raw], options)[0]!;
      const existing = unique.get(step.id);
      if (existing && JSON.stringify(existing) !== JSON.stringify(step)) {
        throw new Error("VERIFICATION_POLICY_CONFLICT");
      }
      if (!existing) unique.set(step.id, step);
    }
  }
  return [...unique.values()];
}

export function isSshTargetEnvironmentIdentity(identity: string, expectedTargetRef?: string): boolean {
  const match = /^ssh-target:([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/.exec(identity.trim());
  if (!match) return false;
  if (expectedTargetRef !== undefined && match[1] !== expectedTargetRef) return false;
  return true;
}

export function selectVerificationPolicySteps(
  steps: readonly VerificationPolicyStep[],
  evidenceType: string,
  requiredMethod?: Readonly<Record<string, string>>,
): VerificationPolicyStep[] {
  let selected = steps.filter((step) => step.id === evidenceType || step.evidenceType === evidenceType);
  if (requiredMethod) {
    selected = selected.filter((step) =>
      Object.entries(requiredMethod).every(([key, value]) => step.method?.[key as "framework"] === value),
    );
    if (selected.length === 0) throw new Error("VERIFICATION_METHOD_NOT_CONFIGURED");
  }
  if (selected.length === 0) throw new Error("VERIFICATION_CAPABILITY_NOT_CONFIGURED");
  return selected.map((step) => structuredClone(step));
}
