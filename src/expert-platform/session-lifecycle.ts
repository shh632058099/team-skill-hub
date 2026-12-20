export interface SessionContextObservation {
  usedTokens: number;
  contextWindowTokens: number;
}

export interface SessionLifecyclePolicy {
  rotationThreshold: number;
  maxRotations: number;
}

export interface RuntimeSessionGeneration {
  generation: number;
  sessionId: string | null;
  status: "active" | "retired";
  runIds: string[];
  createdAt: number;
  retiredAt: number | null;
  lastContextObservation: SessionContextObservation | null;
}

// Codex and Claude backends can compact context automatically. The Hub does
// not observe reliable per-session occupancy or invoke explicit compaction;
// turn usage totals are not context occupancy.
export function sessionBackendCapabilities(backend: "claude" | "codex") {
  return {
    backend,
    tokenUsage: true,
    contextOccupancy: false,
    backendManagedAutoCompaction: true,
    hubCompactionControl: false,
  } as const;
}

export function normalizeSessionPolicy(policy: SessionLifecyclePolicy | undefined): SessionLifecyclePolicy | undefined {
  if (!policy) return undefined;
  if (
    !Number.isFinite(policy.rotationThreshold) ||
    policy.rotationThreshold <= 0 ||
    policy.rotationThreshold > 1 ||
    !Number.isSafeInteger(policy.maxRotations) ||
    policy.maxRotations < 0 ||
    policy.maxRotations > 20
  )
    throw new Error("INVALID_SESSION_LIFECYCLE_POLICY");
  return { ...policy };
}

export function normalizeSessionObservation(observation: SessionContextObservation): SessionContextObservation {
  if (
    !Number.isSafeInteger(observation.usedTokens) ||
    observation.usedTokens < 0 ||
    !Number.isSafeInteger(observation.contextWindowTokens) ||
    observation.contextWindowTokens <= 0
  )
    throw new Error("INVALID_SESSION_CONTEXT_OBSERVATION");
  return { usedTokens: observation.usedTokens, contextWindowTokens: observation.contextWindowTokens };
}

export function evaluateSessionPressure(
  observation: SessionContextObservation | null,
  policy: SessionLifecyclePolicy | undefined,
): "unknown" | "normal" | "high" {
  if (!observation || !policy) return "unknown";
  return normalizeSessionObservation(observation).usedTokens / observation.contextWindowTokens >=
    policy.rotationThreshold
    ? "high"
    : "normal";
}

export interface SessionTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
}

export function normalizeSessionUsage(value: unknown): SessionTokenUsage | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const keys = ["inputTokens", "outputTokens", "cachedInputTokens", "cacheCreationInputTokens"];
  if (Object.keys(record).some((key) => !keys.includes(key))) return null;
  const required = [record.inputTokens, record.outputTokens];
  const optional = [record.cachedInputTokens, record.cacheCreationInputTokens];
  if (
    required.some((token) => typeof token !== "number" || token < 0 || !Number.isSafeInteger(token)) ||
    optional.some(
      (token) => token !== undefined && (typeof token !== "number" || token < 0 || !Number.isSafeInteger(token)),
    )
  )
    return null;
  return {
    inputTokens: record.inputTokens as number,
    outputTokens: record.outputTokens as number,
    ...(record.cachedInputTokens !== undefined ? { cachedInputTokens: record.cachedInputTokens as number } : {}),
    ...(record.cacheCreationInputTokens !== undefined
      ? { cacheCreationInputTokens: record.cacheCreationInputTokens as number }
      : {}),
  };
}
