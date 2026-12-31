import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ExpertStore } from "../src/expert-platform/expert-store.js";

test("deployment workspace mutation authorization validates and persists both values", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-store-workspace-auth-"));
  try {
    const store = new ExpertStore(path.join(dir, "runtime.sqlite"));
    store.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: [], active: true });
    const deployment = { id: "ota-default", expertId: "ota", repositoryIds: ["repo"], repositories: [], principals: [], runtimeProfile: "readonly", active: true };
    store.putDeployment({ ...deployment, workspaceMutationAuthorization: "allowed" });
    assert.equal(store.getDeployment("ota-default").workspaceMutationAuthorization, "allowed");
    store.putDeployment({ ...deployment, workspaceMutationAuthorization: "forbidden" });
    assert.equal(store.getDeployment("ota-default").workspaceMutationAuthorization, "forbidden");
    assert.throws(() => store.putDeployment({ ...deployment, workspaceMutationAuthorization: "sometimes" as "allowed" }), /INVALID_EXPERT_DEPLOYMENT/);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("expert definitions and deployments persist across reopen", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-store-"));
  const file = path.join(dir, "runtime.sqlite");
  try {
    const first = new ExpertStore(file);
    first.putDefinition({
      id: "ota",
      displayName: "OTA Expert",
      capabilities: ["ota", "upgrade"],
      keywords: ["firmware"],
      active: true,
    });
    first.putDeployment({
      id: "ota-default",
      expertId: "ota",
      repositoryIds: ["ota-repo"],
      repositories: [],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
    });
    first.close();

    const second = new ExpertStore(file);
    assert.deepEqual(second.getDefinition("ota").capabilities, ["ota", "upgrade"]);
    assert.deepEqual(second.getDeployment("ota-default"), {
      id: "ota-default",
      expertId: "ota",
      repositoryIds: ["ota-repo"],
      repositories: [],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
    });
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deployment principals can be updated independently and may be empty", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-store-principals-"));
  try {
    const store = new ExpertStore(path.join(dir, "runtime.sqlite"));
    store.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: [], active: true });
    store.putDeployment({
      id: "ota-default",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [],
      principals: ["alice"],
      runtimeProfile: "readonly",
      active: true,
    });
    const before = store.getDeployment("ota-default");
    const updated = store.updateDeploymentPrincipals("ota-default", []);
    assert.deepEqual(updated.principals, []);
    assert.equal(updated.runtimeProfile, before.runtimeProfile);
    assert.equal(updated.active, before.active);
    assert.throws(() => store.updateDeploymentPrincipals("missing", ["alice"]), /EXPERT_DEPLOYMENT_NOT_FOUND/);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expert and deployment deletion protects referenced experts", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-store-delete-"));
  try {
    const store = new ExpertStore(path.join(dir, "runtime.sqlite"));
    store.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: [], active: true });
    store.putDeployment({
      id: "ota-default",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [],
      principals: ["alice"],
      runtimeProfile: "readonly",
      active: true,
    });
    assert.throws(() => store.deleteDefinition("ota"), /EXPERT_IN_USE/);
    store.deleteDeployment("ota-default");
    assert.throws(() => store.getDeployment("ota-default"), /EXPERT_DEPLOYMENT_NOT_FOUND/);
    store.deleteDefinition("ota");
    assert.throws(() => store.getDefinition("ota"), /EXPERT_NOT_FOUND/);
    assert.throws(() => store.deleteDeployment("ota-default"), /EXPERT_DEPLOYMENT_NOT_FOUND/);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deployment executor and MCP policy persist with versioned updates", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-deployment-v2-"));
  try {
    const file = path.join(dir, "runtime.sqlite");
    const store = new ExpertStore(file);
    store.putDefinition({ id: "review", displayName: "Review", capabilities: ["review"], keywords: [], active: true });
    const executor = {
      backend: "codex" as const,
      modelConfig: {
        providerId: "router",
        model: "review-model",
        baseUrl: "https://router.example/v1",
        wireApi: "responses" as const,
        credentialRef: "model-readonly",
        allowedEnvNames: ["OPENAI_API_KEY"],
      },
    };
    const mcp = {
      credentialRef: "skillhub-readonly",
      allowedTools: ["search_skills", "search_knowledge"],
      required: true,
    };
    const deployment = {
      id: "review-codex",
      expertId: "review",
      repositoryIds: ["repo"],
      repositories: [],
      principals: ["alice"],
      runtimeProfile: "readonly",
      active: true,
      executor,
      mcp,
    };
    store.putDeployment(deployment);
    assert.equal(store.getDeployment("review-codex").configVersion, 1);
    store.putDeployment(deployment);
    assert.equal(store.getDeployment("review-codex").configVersion, 2);
    assert.deepEqual(store.getDeployment("review-codex").executor, executor);
    assert.deepEqual(store.getDeployment("review-codex").mcp, mcp);
    assert.throws(
      () =>
        store.putDeployment({
          ...deployment,
          executor: { ...executor, modelConfig: { ...executor.modelConfig, wireApi: "anthropic-messages" as const } },
        }),
      /INVALID_EXPERT_DEPLOYMENT/,
    );
    assert.throws(
      () => store.putDeployment({ ...deployment, mcp: { ...mcp, allowedTools: ["bad tool name"] } }),
      /INVALID_EXPERT_DEPLOYMENT/,
    );
    store.close();
    const reopened = new ExpertStore(file);
    assert.equal(reopened.getDeployment("review-codex").configVersion, 2);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deployment requires an existing expert", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-store-"));
  try {
    const store = new ExpertStore(path.join(dir, "runtime.sqlite"));
    assert.throws(
      () =>
        store.putDeployment({
          id: "missing",
          expertId: "missing",
          repositoryIds: ["repo"],
          repositories: [],
          principals: ["alice"],
          runtimeProfile: "codex-readonly",
          active: true,
        }),
      /EXPERT_NOT_FOUND/,
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expert model config persists independently per expert", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-model-config-"));
  const file = path.join(dir, "runtime.sqlite");
  const modelConfig = {
    providerId: "bst",
    model: "gpt-5.6-luna",
    baseUrl: "https://route.briancs.shop/v1",
    wireApi: "responses" as const,
    credentialRef: "ai-router-default",
    allowedEnvNames: ["OPENAI_API_KEY"],
  };
  try {
    const store = new ExpertStore(file);
    store.putDefinition({
      id: "ota",
      displayName: "OTA",
      capabilities: ["ota"],
      keywords: [],
      active: true,
      modelConfig,
    });
    store.putDefinition({
      id: "review",
      displayName: "Review",
      capabilities: ["review"],
      keywords: [],
      active: true,
      modelConfig: { ...modelConfig, providerId: "review-router", model: "review-model" },
    });
    store.close();

    const reopened = new ExpertStore(file);
    assert.deepEqual(reopened.getDefinition("ota").modelConfig, modelConfig);
    assert.equal(reopened.getDefinition("review").modelConfig?.providerId, "review-router");
    assert.equal(reopened.getDefinition("review").modelConfig?.model, "review-model");
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expert model config rejects unsafe env names and invalid API URLs", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-model-config-invalid-"));
  try {
    const store = new ExpertStore(path.join(dir, "runtime.sqlite"));
    const base = { id: "bad", displayName: "Bad", capabilities: ["test"], keywords: [], active: true };
    assert.throws(
      () =>
        store.putDefinition({
          ...base,
          modelConfig: {
            providerId: "p",
            model: "m",
            baseUrl: "https://router.example/v1",
            wireApi: "responses",
            allowedEnvNames: ["CODEX_HOME"],
          },
        }),
      /INVALID_EXPERT/,
    );
    assert.throws(
      () =>
        store.putDefinition({
          ...base,
          modelConfig: {
            providerId: "p",
            model: "m",
            baseUrl: "https://user:pass@router.example/v1",
            wireApi: "responses",
            allowedEnvNames: ["OPENAI_API_KEY"],
          },
        }),
      /INVALID_EXPERT/,
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Expert store retains Anthropic Messages model configuration", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-anthropic-"));
  try {
    const store = new ExpertStore(path.join(dir, "runtime.sqlite"));
    const modelConfig = {
      providerId: "router",
      model: "claude-sonnet-router",
      baseUrl: "https://router.example/anthropic",
      wireApi: "anthropic-messages" as const,
      credentialRef: "router-api",
      allowedEnvNames: ["ANTHROPIC_API_KEY"],
    };
    store.putDefinition({
      id: "ota",
      displayName: "OTA",
      capabilities: ["ota"],
      keywords: [],
      active: true,
      modelConfig,
    });
    assert.deepEqual(store.getDefinition("ota").modelConfig, modelConfig);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repository publication policy persists only explicit safe permissions", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-publication-policy-"));
  try {
    const store = new ExpertStore(path.join(dir, "runtime.sqlite"));
    store.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: [], active: true });
    const policy = {
      version: 3,
      permissions: ["prepare-commit", "push-work-branch"] as const,
      branchPrefix: "skillhub/work/",
      protectedBranches: ["main", "master"],
      allowedPushRemote: "origin" as const,
      credentialRef: "git-publish-ota",
      allowForcePush: false as const,
      allowDeleteRef: false as const,
    };
    store.putDeployment({
      id: "ota-write",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [
        {
          id: "repo",
          url: "https://example.org/ota.git",
          branch: "main",
          credentialRef: "git-readonly",
          publicationPolicy: policy,
        } as any,
      ],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
      active: true,
    });
    const persisted = store.getDeployment("ota-write").repositories?.[0] as any;
    assert.deepEqual(persisted.publicationPolicy, policy);
    assert.equal(JSON.stringify(persisted).includes("super-secret"), false);
    const localPolicy = { ...policy, permissions: [...policy.permissions], allowedPushRemote: "local" };
    store.putDeployment({
      id: "ota-local", expertId: "ota", repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.org/ota.git", branch: "main", publicationPolicy: localPolicy }],
      principals: ["alice"], runtimeProfile: "codex-workspace-write", active: true,
    });
    assert.deepEqual(store.getDeployment("ota-local").repositories?.[0]?.publicationPolicy, localPolicy);

    for (const publicationPolicy of [
      { ...policy, version: 0 },
      { ...policy, permissions: ["push-everything"] },
      { ...policy, branchPrefix: "../main" },
      { ...policy, branchPrefix: "refs/heads/main" },
      { ...policy, allowedPushRemote: "../upstream" },
      { ...policy, allowedPushRemote: "" },
      { ...policy, allowForcePush: true },
      { ...policy, allowDeleteRef: true },
    ]) {
      assert.throws(
        () =>
          store.putDeployment({
            id: "bad",
            expertId: "ota",
            repositoryIds: ["repo"],
            repositories: [
              {
                id: "repo",
                url: "https://example.org/ota.git",
                branch: "main",
                publicationPolicy,
              } as any,
            ],
            principals: ["alice"],
            runtimeProfile: "codex-workspace-write",
            active: true,
          }),
        /INVALID_EXPERT_DEPLOYMENT/,
      );
    }

    assert.doesNotThrow(() =>
      store.putDeployment({
        id: "legacy-no-publication",
        expertId: "ota",
        repositoryIds: ["repo"],
        repositories: [{ id: "repo", url: "https://example.org/ota.git", branch: "main" }],
        principals: ["alice"],
        runtimeProfile: "codex-readonly",
        active: true,
      }),
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
