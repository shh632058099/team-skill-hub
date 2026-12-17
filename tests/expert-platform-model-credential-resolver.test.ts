import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseExpertModelCredentialEnvNames,
  resolveExpertModelCredentialEnvName,
} from "../src/expert-platform/model-credential-resolver.js";
import type { ExpertModelConfig } from "../src/expert-platform/expert-store.js";

const config = (overrides: Partial<ExpertModelConfig> = {}): ExpertModelConfig => ({
  providerId: "bst",
  model: "gpt-6-luna",
  baseUrl: "https://router.example/v1",
  wireApi: "responses",
  credentialRef: "bst-router",
  allowedEnvNames: ["OPENAI_API_KEY"],
  ...overrides,
});

test("shared credential resolver resolves the same explicit credential reference for model wire APIs", () => {
  for (const wireApi of ["responses", "anthropic-messages"] as const) {
    assert.equal(
      resolveExpertModelCredentialEnvName(config({ wireApi }), {
        allowedEnvNames: ["OPENAI_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
        credentialEnvNames: { "bst-router": "OPENAI_API_KEY" },
      }),
      "OPENAI_API_KEY",
    );
  }
});

test("shared credential resolver rejects missing references and names outside either allowlist", () => {
  assert.throws(
    () =>
      resolveExpertModelCredentialEnvName(config(), { allowedEnvNames: ["OPENAI_API_KEY"], credentialEnvNames: {} }),
    /EXPERT_MODEL_CREDENTIAL_NOT_CONFIGURED/,
  );
  assert.throws(
    () =>
      resolveExpertModelCredentialEnvName(config(), {
        allowedEnvNames: ["ANTHROPIC_API_KEY"],
        credentialEnvNames: { "bst-router": "OPENAI_API_KEY" },
      }),
    /EXPERT_MODEL_ENV_NOT_ALLOWED/,
  );
  assert.throws(
    () =>
      resolveExpertModelCredentialEnvName(config({ allowedEnvNames: ["NODE_OPTIONS"] }), {
        allowedEnvNames: ["NODE_OPTIONS"],
        credentialEnvNames: { "bst-router": "NODE_OPTIONS" },
      }),
    /EXPERT_MODEL_CREDENTIAL_NOT_CONFIGURED/,
  );
});

test("shared credential resolver rejects proxy variables as credentials", () => {
  assert.throws(
    () =>
      resolveExpertModelCredentialEnvName(config({ allowedEnvNames: ["HTTPS_PROXY"] }), {
        allowedEnvNames: ["HTTPS_PROXY"],
        credentialEnvNames: { "bst-router": "HTTPS_PROXY" },
      }),
    /EXPERT_MODEL_CREDENTIAL_NOT_CONFIGURED/,
  );
});

test("shared credential resolver supports backend fallback order and optional value check", () => {
  const claude = config({
    wireApi: "anthropic-messages",
    credentialRef: undefined,
    allowedEnvNames: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
  });
  assert.equal(
    resolveExpertModelCredentialEnvName(claude, {
      allowedEnvNames: claude.allowedEnvNames,
      credentialEnvNames: {},
      fallbackEnvNames: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
    }),
    "ANTHROPIC_AUTH_TOKEN",
  );
  assert.throws(
    () =>
      resolveExpertModelCredentialEnvName(config(), {
        allowedEnvNames: ["OPENAI_API_KEY"],
        credentialEnvNames: { "bst-router": "OPENAI_API_KEY" },
        environment: {},
        requireValue: true,
      }),
    /EXPERT_MODEL_CREDENTIAL_NOT_CONFIGURED/,
  );
  assert.equal(
    resolveExpertModelCredentialEnvName(config(), {
      allowedEnvNames: ["OPENAI_API_KEY"],
      credentialEnvNames: { "bst-router": "OPENAI_API_KEY" },
      environment: { OPENAI_API_KEY: "test-secret" },
      requireValue: true,
    }),
    "OPENAI_API_KEY",
  );
});

test("credential reference parser rejects prototype-polluting reference names", () => {
  assert.throws(
    () =>
      parseExpertModelCredentialEnvNames('{"__proto__":"OPENAI_API_KEY","bst-router":"OPENAI_API_KEY"}', [
        "OPENAI_API_KEY",
      ]),
    /INVALID_EXPERT_MODEL_CREDENTIAL_REFS/,
  );
  const mapping = parseExpertModelCredentialEnvNames('{"bst-router":"OPENAI_API_KEY"}', ["OPENAI_API_KEY"]);
  assert.deepEqual(mapping, { "bst-router": "OPENAI_API_KEY" });
});
