import type { ExpertModelConfig } from "./expert-store.js";
import { createHash } from "node:crypto";
import { WorkDagJsonPlanner, type WorkDagPlannerModel } from "./work-dag-planners.js";
import type { WorkDagPlannerFactory } from "./work-dag-engine.js";
import {
  parseExpertModelCredentialEnvNames,
  parseExpertModelEnvNames,
  resolveExpertModelCredentialEnvName,
} from "./model-credential-resolver.js";

const FORBIDDEN_ENV = /^(PATH|HOME|CODEX_HOME|LD_PRELOAD|LD_LIBRARY_PATH|NODE_OPTIONS|BASH_ENV|ENV|IFS|SHELLOPTS)$/;
const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const DEFAULT_MAX_TRANSIENT_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 1000;
const DEFAULT_RETRY_MAX_DELAY_MS = 8000;

function parseRetryAfterMs(headerValue: string | null, maxDelayMs: number): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(maxDelayMs, Math.round(seconds * 1000));
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.min(maxDelayMs, Math.max(0, timestamp - Date.now()));
  }
  return null;
}

function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

export interface WorkDagPlannerModelClientOptions {
  config: ExpertModelConfig;
  credentialEnvNames?: Readonly<Record<string, string>>;
  allowedEnvNames?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: typeof fetch;
  maxResponseBytes?: number;
  maxTransientRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
}

export interface LoadedWorkDagPlannerConfig {
  config: ExpertModelConfig;
  credentialEnvNames: Record<string, string>;
  timeoutMs: number;
}

function validModelConfig(value: unknown): value is ExpertModelConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const config = value as Partial<ExpertModelConfig>;
  if (
    typeof config.providerId !== "string" ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(config.providerId) ||
    typeof config.model !== "string" ||
    !config.model.trim() ||
    config.model.length > 200 ||
    (config.wireApi !== "responses" && config.wireApi !== "anthropic-messages") ||
    !Array.isArray(config.allowedEnvNames) ||
    config.allowedEnvNames.length === 0 ||
    config.allowedEnvNames.length > 100 ||
    config.allowedEnvNames.some(
      (name) =>
        typeof name !== "string" ||
        !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) ||
        FORBIDDEN_ENV.test(name) ||
        name.startsWith("DOCKER_"),
    ) ||
    (config.credentialRef !== undefined &&
      (typeof config.credentialRef !== "string" || !config.credentialRef.trim() || config.credentialRef.length > 100))
  ) {
    return false;
  }
  try {
    const url = new URL(String(config.baseUrl));
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      String(config.baseUrl).length > 2048
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

function endpoint(baseUrl: string, suffix: "responses" | "messages"): string {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, "");
  if (path.endsWith("/" + suffix)) return url.toString().replace(/\/$/, "");
  url.pathname = (path || "") + "/" + suffix;
  return url.toString().replace(/\/$/, "");
}

function extractResponsesText(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.output_text === "string") return record.output_text;
  if (!Array.isArray(record.output)) return null;
  const parts: string[] = [];
  for (const item of record.output) {
    if (!item || typeof item !== "object") continue;
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "output_text" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        parts.push((part as { text: string }).text);
      }
    }
  }
  return parts.length ? parts.join("") : null;
}

function extractAnthropicText(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const content = (value as { content?: unknown }).content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const part of content) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      parts.push((part as { text: string }).text);
    }
  }
  return parts.length ? parts.join("") : null;
}

export class HttpWorkDagPlannerModel implements WorkDagPlannerModel {
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly fetchImpl: typeof fetch;
  private readonly maxResponseBytes: number;

  constructor(private readonly options: WorkDagPlannerModelClientOptions) {
    if (!validModelConfig(options.config)) throw new Error("INVALID_WORK_DAG_PLANNER_CONFIG");
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxResponseBytes = options.maxResponseBytes ?? 1024 * 1024;
    if (
      !Number.isSafeInteger(this.maxResponseBytes) ||
      this.maxResponseBytes < 1024 ||
      this.maxResponseBytes > 8 * 1024 * 1024
    ) {
      throw new Error("INVALID_WORK_DAG_PLANNER_CONFIG");
    }
  }

  private credential(): { envName: string; value: string } {
    const envName = resolveExpertModelCredentialEnvName(this.options.config, {
      allowedEnvNames: this.options.allowedEnvNames ?? this.options.config.allowedEnvNames,
      credentialEnvNames: this.options.credentialEnvNames,
      environment: this.env as NodeJS.ProcessEnv,
      requireValue: true,
    });
    if (!envName) throw new Error("EXPERT_MODEL_CREDENTIAL_NOT_CONFIGURED");
    const value = this.env[envName]?.trim();
    if (!value) throw new Error("EXPERT_MODEL_CREDENTIAL_NOT_CONFIGURED");
    return { envName, value };
  }

  async complete(input: { system: string; payload: Record<string, unknown> }, signal?: AbortSignal): Promise<string> {
    const credential = this.credential();
    const config = this.options.config;
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    let url: string;
    let body: Record<string, unknown>;

    if (config.wireApi === "responses") {
      url = endpoint(config.baseUrl, "responses");
      headers.authorization = "Bearer " + credential.value;
      body = {
        model: config.model,
        input: [
          {
            role: "system",
            content: [{ type: "input_text", text: input.system }],
          },
          {
            role: "user",
            content: [
              {
                type: "input_text",
                text: JSON.stringify(input.payload),
              },
            ],
          },
        ],
      };
    } else {
      url = endpoint(config.baseUrl, "messages");
      headers["anthropic-version"] = "2023-06-01";
      if (/AUTH_TOKEN|OAUTH/i.test(credential.envName)) {
        headers.authorization = "Bearer " + credential.value;
      } else {
        headers["x-api-key"] = credential.value;
      }
      body = {
        model: config.model,
        max_tokens: 8192,
        system: input.system,
        messages: [{ role: "user", content: JSON.stringify(input.payload) }],
      };
    }

    const maxRetries = Math.max(
      0,
      Math.min(5, Math.floor(this.options.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES)),
    );
    const baseDelayMs = Math.max(
      0,
      Math.min(30_000, Math.floor(this.options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS)),
    );
    const maxDelayMs = Math.max(
      baseDelayMs,
      Math.min(60_000, Math.floor(this.options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS)),
    );
    const requestInit: RequestInit = {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    };

    let response: Response | undefined;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let transportError: unknown = null;
      try {
        response = await this.fetchImpl(url, requestInit);
      } catch (error) {
        if (isAbortError(error, signal) || attempt === maxRetries) throw error;
        transportError = error;
      }
      if (transportError === null && response) {
        if (response.ok) break;
        if (!TRANSIENT_HTTP_STATUSES.has(response.status) || attempt === maxRetries) {
          throw new Error("PLANNER_MODEL_HTTP_" + response.status);
        }
      }
      const retryAfterMs =
        transportError === null && response ? parseRetryAfterMs(response.headers.get("retry-after"), maxDelayMs) : null;
      const delayMs = retryAfterMs ?? Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      await waitWithAbort(delayMs, signal);
    }
    if (!response) throw new Error("PLANNER_MODEL_REQUEST_FAILED");

    const raw = await response.text();
    if (Buffer.byteLength(raw, "utf8") > this.maxResponseBytes) {
      throw new Error("PLANNER_MODEL_OUTPUT_TOO_LARGE");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("PLANNER_MODEL_OUTPUT_INVALID");
    }
    const text = config.wireApi === "responses" ? extractResponsesText(parsed) : extractAnthropicText(parsed);
    if (!text || Buffer.byteLength(text, "utf8") > this.maxResponseBytes) {
      throw new Error(text ? "PLANNER_MODEL_OUTPUT_TOO_LARGE" : "PLANNER_MODEL_OUTPUT_INVALID");
    }
    return text;
  }
}

export interface WorkDagPlannerModelSelection {
  modelConfig: ExpertModelConfig;
  deploymentId: string;
  deploymentConfigVersion: number;
}

export function createWorkDagPlannerFactory(
  env: Readonly<Record<string, string | undefined>>,
  resolveModelConfig: (input: Parameters<WorkDagPlannerFactory["create"]>[0]) => WorkDagPlannerModelSelection,
  fetchImpl: typeof fetch = fetch,
): WorkDagPlannerFactory & { timeoutMs: number } {
  const allowedEnvNames = parseExpertModelEnvNames(env.EXPERT_MODEL_ENV_NAMES);
  const credentialEnvNames = parseExpertModelCredentialEnvNames(env.EXPERT_MODEL_CREDENTIAL_REFS_JSON, allowedEnvNames);
  const rawOverride = env.EXPERT_WORK_DAG_PLANNER_MODEL_OVERRIDE_JSON?.trim();
  let overrideModelConfig: ExpertModelConfig | null = null;
  if (rawOverride) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawOverride);
    } catch {
      throw new Error("INVALID_WORK_DAG_PLANNER_CONFIG");
    }
    if (!validModelConfig(parsed as ExpertModelConfig)) {
      throw new Error("INVALID_WORK_DAG_PLANNER_CONFIG");
    }
    overrideModelConfig = parsed as ExpertModelConfig;
  }
  const rawTimeout = env.EXPERT_WORK_DAG_PLANNER_TIMEOUT_MS?.trim();
  const timeoutMs = rawTimeout ? Number(rawTimeout) : 30_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 10 * 60_000) {
    throw new Error("INVALID_WORK_DAG_PLANNER_CONFIG");
  }
  return {
    timeoutMs,
    create(input) {
      const selected = resolveModelConfig(input);
      const effectiveModelConfig = overrideModelConfig ?? selected.modelConfig;
      if (
        !selected.deploymentId ||
        !Number.isSafeInteger(selected.deploymentConfigVersion) ||
        selected.deploymentConfigVersion < 1 ||
        !validModelConfig(effectiveModelConfig)
      ) {
        throw new Error("PLANNER_MODEL_CONFIG_MISSING");
      }
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify({
            deploymentId: selected.deploymentId,
            deploymentConfigVersion: selected.deploymentConfigVersion,
            providerId: effectiveModelConfig.providerId,
            model: effectiveModelConfig.model,
            baseUrl: effectiveModelConfig.baseUrl,
            wireApi: effectiveModelConfig.wireApi,
            credentialRef: effectiveModelConfig.credentialRef ?? null,
            allowedEnvNames: effectiveModelConfig.allowedEnvNames,
          }),
        )
        .digest("hex")
        .slice(0, 16);
      return new WorkDagJsonPlanner(
        new HttpWorkDagPlannerModel({
          config: effectiveModelConfig,
          credentialEnvNames,
          allowedEnvNames,
          env,
          fetchImpl,
        }),
        "llm:" + effectiveModelConfig.providerId + ":" + effectiveModelConfig.model,
        selected.deploymentId + "@" + selected.deploymentConfigVersion + ":" + fingerprint,
      );
    },
  };
}
