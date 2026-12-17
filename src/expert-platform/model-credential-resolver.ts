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

const FORBIDDEN_CREDENTIAL_ENV_NAMES = new Set([
  ...PROXY_ENV_NAMES,
  "NODE_OPTIONS",
  "PATH",
  "HOME",
  "SHELL",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
]);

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
    FORBIDDEN_CREDENTIAL_ENV_NAMES.has(source) ||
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
