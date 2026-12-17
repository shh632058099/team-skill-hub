import type { ExpertModelConfig } from "./expert-store.js";

const PROXY_ENV_NAMES = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
]);

const FORBIDDEN_MODEL_ENV_NAMES = new Set(["NODE_OPTIONS", "PATH", "HOME", "SHELL", "LD_PRELOAD", "LD_LIBRARY_PATH"]);

export function parseExpertModelEnvNames(raw: string | undefined, fallback: readonly string[] = []): string[] {
  const values = raw?.trim() ? raw.split(/[\r\n,]+/) : [...fallback];
  const names = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  if (
    names.length > 100 ||
    names.some(
      (name) =>
        !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) ||
        FORBIDDEN_MODEL_ENV_NAMES.has(name) ||
        name.startsWith("DOCKER_"),
    )
  ) {
    throw new Error("INVALID_EXPERT_MODEL_ENV_NAMES");
  }
  return names;
}

export function parseExpertModelCredentialEnvNames(
  raw: string | undefined,
  allowedEnvNames: readonly string[],
): Record<string, string> {
  if (!raw?.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("INVALID_EXPERT_MODEL_CREDENTIAL_REFS");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("INVALID_EXPERT_MODEL_CREDENTIAL_REFS");
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length > 100) throw new Error("INVALID_EXPERT_MODEL_CREDENTIAL_REFS");
  const allowed = new Set(allowedEnvNames);
  const result: Record<string, string> = {};
  for (const [ref, envName] of entries) {
    if (
      !/^[A-Za-z0-9._:-]{1,100}$/.test(ref) ||
      ref === "__proto__" ||
      ref === "constructor" ||
      ref === "prototype" ||
      typeof envName !== "string" ||
      !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(envName) ||
      FORBIDDEN_MODEL_ENV_NAMES.has(envName) ||
      envName.startsWith("DOCKER_") ||
      !allowed.has(envName)
    ) {
      throw new Error("INVALID_EXPERT_MODEL_CREDENTIAL_REFS");
    }
    result[ref] = envName;
  }
  return result;
}

export interface ResolveExpertModelCredentialOptions {
  allowedEnvNames: readonly string[];
  credentialEnvNames?: Readonly<Record<string, string>>;
  fallbackEnvNames?: readonly string[];
  environment?: NodeJS.ProcessEnv;
  requireValue?: boolean;
}

/** Resolve the canonical environment variable for an ExpertModelConfig credential. */
export function resolveExpertModelCredentialEnvName(
  config: ExpertModelConfig,
  options: ResolveExpertModelCredentialOptions,
): string | undefined {
  const processAllowed = new Set(options.allowedEnvNames);
  if (config.allowedEnvNames.some((name) => !processAllowed.has(name))) {
    throw new Error("EXPERT_MODEL_ENV_NOT_ALLOWED");
  }

  const source = config.credentialRef
    ? options.credentialEnvNames?.[config.credentialRef]
    : (options.fallbackEnvNames ?? config.allowedEnvNames).find(
        (name) => config.allowedEnvNames.includes(name) && processAllowed.has(name) && !PROXY_ENV_NAMES.has(name),
      );

  if (!source) {
    if (config.credentialRef || options.requireValue) {
      throw new Error("EXPERT_MODEL_CREDENTIAL_NOT_CONFIGURED");
    }
    return undefined;
  }
  if (
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(source) ||
    FORBIDDEN_MODEL_ENV_NAMES.has(source) ||
    PROXY_ENV_NAMES.has(source) ||
    !config.allowedEnvNames.includes(source) ||
    !processAllowed.has(source)
  ) {
    if (!processAllowed.has(source) || !config.allowedEnvNames.includes(source)) {
      throw new Error("EXPERT_MODEL_ENV_NOT_ALLOWED");
    }
    throw new Error("EXPERT_MODEL_CREDENTIAL_NOT_CONFIGURED");
  }
  if (options.requireValue && !(options.environment ?? process.env)[source]) {
    throw new Error("EXPERT_MODEL_CREDENTIAL_NOT_CONFIGURED");
  }
  return source;
}
