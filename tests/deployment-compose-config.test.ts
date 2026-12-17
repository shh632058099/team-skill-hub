import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const composePath = new URL("../docker-compose.gitlab.yml", import.meta.url);
const localComposePath = new URL("../docker-compose.yml", import.meta.url);

test("GitLab compose keeps ADMIN_API_KEY optional for session-based admin login", async () => {
  const compose = await readFile(composePath, "utf8");
  assert.match(compose, /ADMIN_API_KEY:\s*\$\{ADMIN_API_KEY:-\}/);
  assert.doesNotMatch(compose, /ADMIN_API_KEY:\s*\$\{ADMIN_API_KEY:\?/);
});

test("local compose always appends its internal service hostname for Worker MCP", async () => {
  const compose = await readFile(localComposePath, "utf8");
  assert.match(compose, /SKILL_HUB_ALLOWED_HOSTS:\s*"\$\{SKILL_HUB_ALLOWED_HOSTS:-\},team-skill-hub"/);
});

test("local compose forwards the shared Expert model credential contract to the Hub", async () => {
  const compose = await readFile(localComposePath, "utf8");
  assert.match(compose, /EXPERT_MODEL_ENV_NAMES:/);
  assert.match(compose, /EXPERT_MODEL_CREDENTIAL_REFS_JSON:/);
  assert.match(compose, /ANTHROPIC_AUTH_TOKEN:/);
  assert.match(compose, /EXPERT_WORK_DAG_PLANNER_TIMEOUT_MS:/);
  assert.doesNotMatch(compose, /EXPERT_WORK_DAG_PLANNER_MODEL_CONFIG_JSON:/);
  assert.doesNotMatch(compose, /EXPERT_WORK_DAG_PLANNER_CREDENTIAL_REFS_JSON:/);
  assert.doesNotMatch(compose, /^\s+EXPERT_WORK_DAG_PLANNER_AUTH_TOKEN:/m);
});

test("shared Expert model env example documents refs and canonical secret names without secret values", async () => {
  const example = await readFile(new URL("../examples/deployment/expert-model.env.example", import.meta.url), "utf8");
  assert.match(example, /^EXPERT_MODEL_ENV_NAMES=ANTHROPIC_AUTH_TOKEN$/m);
  assert.match(example, /^EXPERT_MODEL_CREDENTIAL_REFS_JSON=.*bst-router.*ANTHROPIC_AUTH_TOKEN/m);
  assert.match(example, /^ANTHROPIC_AUTH_TOKEN=$/m);
  assert.doesNotMatch(example, /EXPERT_WORK_DAG_PLANNER_MODEL_CONFIG_JSON/);
  assert.doesNotMatch(example, /EXPERT_WORK_DAG_PLANNER_AUTH_TOKEN/);
});
