import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import {
  StaticWorkDagOrganizationPolicyProvider,
  WorkDagPolicyContextResolver,
  createWorkDagOrganizationPolicyProviderFromEnv,
  genericDagPolicyContext,
  workDagPolicyContextRef,
} from "../src/expert-platform/work-dag-policy-context.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";

function persistedPolicyContext(workStore: WorkOrchestrationStore, workItemId: string) {
  let work = workStore.getWorkInternal(workItemId);
  if (work.currentRequirementRevision === 0) {
    workStore.ensureRequirementSnapshot(workItemId);
    work = workStore.getWorkInternal(workItemId);
  }
  return workStore.getRequirementSnapshot(workItemId, work.currentRequirementRevision).policyContext ?? null;
}

test("policy routing freezes omitted authorization and honors read-only deployments for read-only work", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-policy-auth-freeze-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const store = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "dev", displayName: "Dev", capabilities: ["dev"], keywords: [], active: true });
    experts.putDeployment({
      id: "allowed-default",
      expertId: "dev",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
      workspaceMutationAuthorization: "allowed",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://example.test/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "inherit-default",
      sourceType: "mcp",
      title: "Change",
      description: "change source",
      expertId: "dev",
      repositoryId: "repo",
    });
    store.ensureRequirementSnapshot(work.workItemId);
    const resolver = new WorkDagPolicyContextResolver(store, new ExpertDispatchService(experts, tasks), experts, tasks);
    const context = resolver.resolve(
      store.getWorkInternal(work.workItemId),
      persistedPolicyContext(store, work.workItemId),
    );
    assert.equal(context.executionConstraints?.workspaceMutation, "allowed");
    assert.equal(store.getWorkInternal(work.workItemId).workspaceMutationAuthorization, "allowed");
    assert.equal(
      store.getWorkInternal(work.workItemId).workspaceMutationAuthorizationSnapshot?.deploymentId,
      "allowed-default",
    );
    const readOnlyWork = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "inherit-readonly",
      sourceType: "mcp",
      title: "Inspect",
      description: "inspect source",
      expertId: "dev",
      repositoryId: "repo",
      deploymentId: "readonly-default",
    });
    experts.putDeployment({
      id: "readonly-default",
      expertId: "dev",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      workspaceMutationAuthorization: "forbidden",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://example.test/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
    store.ensureRequirementSnapshot(readOnlyWork.workItemId);
    const readOnlyContext = resolver.resolve(
      store.getWorkInternal(readOnlyWork.workItemId),
      persistedPolicyContext(store, readOnlyWork.workItemId),
    );
    assert.equal(readOnlyContext.routingIssue, undefined);
    assert.equal(readOnlyContext.executionConstraints?.workspaceMutation, "forbidden");
  } finally {
    store.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit authorization takes precedence while readonly runtime remains a hard cap", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-policy-auth-explicit-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const store = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "dev", displayName: "Dev", capabilities: ["dev"], keywords: [], active: true });
    experts.putDeployment({
      id: "readonly",
      expertId: "dev",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      workspaceMutationAuthorization: "allowed",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://example.test/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "explicit-allow",
      sourceType: "mcp",
      title: "Change",
      description: "change source",
      expertId: "dev",
      repositoryId: "repo",
      workspaceMutationAuthorization: "allowed",
    });
    store.ensureRequirementSnapshot(work.workItemId);
    const context = new WorkDagPolicyContextResolver(
      store,
      new ExpertDispatchService(experts, tasks),
      experts,
      tasks,
    ).resolve(store.getWorkInternal(work.workItemId), persistedPolicyContext(store, work.workItemId));
    assert.equal(context.routingIssue, "RUNTIME_PROFILE_UNAVAILABLE");
    assert.equal(store.getWorkInternal(work.workItemId).workspaceMutationAuthorizationSnapshot.deploymentId, null);
  } finally {
    store.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit forbidden authorization overrides an allowed deployment default", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-policy-auth-forbidden-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const store = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "dev", displayName: "Dev", capabilities: ["dev"], keywords: [], active: true });
    experts.putDeployment({
      id: "write-default",
      expertId: "dev",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
      workspaceMutationAuthorization: "allowed",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://example.test/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "explicit-forbid",
      sourceType: "mcp",
      title: "Inspect",
      description: "inspect source",
      expertId: "dev",
      repositoryId: "repo",
      workspaceMutationAuthorization: "forbidden",
    });
    store.ensureRequirementSnapshot(work.workItemId);
    const context = new WorkDagPolicyContextResolver(
      store,
      new ExpertDispatchService(experts, tasks),
      experts,
      tasks,
    ).resolve(store.getWorkInternal(work.workItemId), persistedPolicyContext(store, work.workItemId));
    assert.equal(context.routingIssue, undefined);
    assert.equal(context.executionConstraints?.workspaceMutation, "forbidden");
    assert.equal(store.getWorkInternal(work.workItemId).workspaceMutationAuthorizationSnapshot.explicit, true);
    assert.equal(store.getWorkInternal(work.workItemId).workspaceMutationAuthorizationSnapshot.deploymentId, null);
  } finally {
    store.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("omitted authorization freezes allowed from a readonly deployment without a runtime mismatch", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-policy-auth-readonly-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const store = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "dev", displayName: "Dev", capabilities: ["dev"], keywords: [], active: true });
    experts.putDeployment({
      id: "readonly-allowed",
      expertId: "dev",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      workspaceMutationAuthorization: "allowed",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://example.test/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "readonly-allowed-default",
      sourceType: "mcp",
      title: "Change",
      description: "change source",
      expertId: "dev",
      repositoryId: "repo",
    });
    store.ensureRequirementSnapshot(work.workItemId);
    const context = new WorkDagPolicyContextResolver(
      store,
      new ExpertDispatchService(experts, tasks),
      experts,
      tasks,
    ).resolve(store.getWorkInternal(work.workItemId), persistedPolicyContext(store, work.workItemId));
    const frozen = store.getWorkInternal(work.workItemId);
    assert.equal(context.routingIssue, undefined);
    assert.equal(context.executionConstraints?.workspaceMutation, "allowed");
    assert.equal(frozen.workspaceMutationAuthorizationSnapshot.deploymentId, "readonly-allowed");
    assert.equal(frozen.workspaceMutationAuthorizationSnapshot.effective, "allowed");
    assert.throws(
      () =>
        new ExpertDispatchService(experts, tasks).resolve({
          principalId: frozen.principalId,
          scope: frozen.scope,
          problem: "mutate the repository",
          expertId: frozen.requestedExpertId ?? "dev",
          deploymentId: frozen.workspaceMutationAuthorizationSnapshot.deploymentId!,
          repositoryId: frozen.repositoryId ?? "repo",
          selectionMode: "explicit",
          requiredWorkspaceAccess: "read-write",
        }),
      /RUNTIME_PROFILE_MISMATCH/,
    );
  } finally {
    store.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("omitted authorization freezes forbidden when the selected deployment default is unset", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-policy-auth-unset-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const store = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "dev", displayName: "Dev", capabilities: ["dev"], keywords: [], active: true });
    experts.putDeployment({
      id: "unset-default",
      expertId: "dev",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://example.test/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "unset-default",
      sourceType: "mcp",
      title: "Inspect",
      description: "inspect source",
      expertId: "dev",
      repositoryId: "repo",
    });
    store.ensureRequirementSnapshot(work.workItemId);
    const context = new WorkDagPolicyContextResolver(
      store,
      new ExpertDispatchService(experts, tasks),
      experts,
      tasks,
    ).resolve(store.getWorkInternal(work.workItemId), persistedPolicyContext(store, work.workItemId));
    const frozen = store.getWorkInternal(work.workItemId);
    assert.equal(context.routingIssue, undefined);
    assert.equal(context.executionConstraints?.workspaceMutation, "forbidden");
    assert.equal(frozen.workspaceMutationAuthorizationSnapshot.deploymentId, "unset-default");
    assert.equal(frozen.workspaceMutationAuthorizationSnapshot.effective, "forbidden");
  } finally {
    store.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("omitted authorization prefers read-only among same-backend candidates and freezes selection", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-policy-auth-auto-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const store = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "dev", displayName: "Dev", capabilities: ["dev"], keywords: [], active: true });
    const repository = [{ id: "repo", url: "https://example.test/repo", branch: "main" }];
    experts.putDeployment({
      id: "ota-default",
      expertId: "dev",
      repositoryIds: ["repo"],
      repositories: repository,
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      workspaceMutationAuthorization: "forbidden",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://example.test/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
    experts.putDeployment({
      id: "ota-agent-write",
      expertId: "dev",
      repositoryIds: ["repo"],
      repositories: repository,
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
      workspaceMutationAuthorization: "allowed",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://example.test/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "omitted-auto-backend",
      sourceType: "mcp",
      sourceScope: "claude-cli/session-1",
      sourceRef: "request-1",
      title: "Inspect",
      description: "inspect source",
      expertId: "dev",
      repositoryId: "repo",
    });
    store.ensureRequirementSnapshot(work.workItemId);
    const resolver = new WorkDagPolicyContextResolver(store, new ExpertDispatchService(experts, tasks), experts, tasks);
    const context = resolver.resolve(
      store.getWorkInternal(work.workItemId),
      persistedPolicyContext(store, work.workItemId),
    );
    const frozen = store.getWorkInternal(work.workItemId);
    assert.equal(context.routingIssue, undefined);
    assert.equal(context.deployment?.deploymentId, "ota-default");
    assert.equal(context.executionConstraints?.workspaceMutation, "forbidden");
    assert.equal(frozen.workspaceMutationAuthorizationSnapshot.deploymentId, "ota-default");
    assert.equal(frozen.workspaceMutationAuthorizationSnapshot.effective, "forbidden");
  } finally {
    store.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("frozen omitted authorization rejects deployment config changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-policy-auth-stale-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const store = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "dev", displayName: "Dev", capabilities: ["dev"], keywords: [], active: true });
    const deployment = {
      id: "frozen-default",
      expertId: "dev",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      workspaceMutationAuthorization: "forbidden" as const,
      active: true,
      executor: {
        backend: "codex" as const,
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://example.test/v1",
          wireApi: "responses" as const,
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    };
    experts.putDeployment(deployment);
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "frozen-default-config",
      sourceType: "mcp",
      title: "Inspect",
      description: "inspect source",
      expertId: "dev",
      repositoryId: "repo",
    });
    store.ensureRequirementSnapshot(work.workItemId);
    const resolver = new WorkDagPolicyContextResolver(store, new ExpertDispatchService(experts, tasks), experts, tasks);
    const first = resolver.resolve(
      store.getWorkInternal(work.workItemId),
      persistedPolicyContext(store, work.workItemId),
    );
    assert.equal(first.routingIssue, undefined);
    assert.equal(
      store.getWorkInternal(work.workItemId).workspaceMutationAuthorizationSnapshot.deploymentConfigVersion,
      1,
    );
    experts.putDeployment({
      ...deployment,
      runtimeProfile: "codex-workspace-write",
      workspaceMutationAuthorization: "allowed",
    });
    const stale = resolver.resolve(
      store.getWorkInternal(work.workItemId),
      persistedPolicyContext(store, work.workItemId),
    );
    assert.equal(stale.routingIssue, "STALE_DEPLOYMENT_CONFIG");
    assert.equal(store.getWorkInternal(work.workItemId).workspaceMutationAuthorization, "forbidden");
  } finally {
    store.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generic policy context identity excludes Workflow catalog ids and fields", () => {
  const first = genericDagPolicyContext();
  const second = genericDagPolicyContext({ usage: { replansUsed: 2, reworksUsed: 1, continuationTurns: 3 } });
  assert.equal(Object.hasOwn(first, "workflowRef"), false);
  assert.equal(Object.hasOwn(first, "workflowDigest"), false);
  assert.equal(workDagPolicyContextRef(first), workDagPolicyContextRef(second));
  assert.equal(first.digest, second.digest);
});

test("multi-repository policy context includes verification steps from both authorized repositories", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-multi-policy-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const store = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "dev", displayName: "Dev", capabilities: ["dev"], keywords: [], active: true });
    experts.putDeployment({
      id: "multi",
      expertId: "dev",
      repositoryIds: ["a", "b"],
      repositories: [
        {
          id: "a",
          url: "https://example.test/a",
          branch: "main",
          verificationPolicy: {
            version: 1,
            required: [{ id: "build-a", type: "command", argv: ["build-a"], timeoutMs: 1000, evidenceType: "build" }],
          },
        },
        {
          id: "b",
          url: "https://example.test/b",
          branch: "main",
          verificationPolicy: {
            version: 1,
            required: [{ id: "test-b", type: "command", argv: ["test-b"], timeoutMs: 1000, evidenceType: "unit_test" }],
          },
        },
      ],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://example.test/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
      workspaceRepositories: [
        { repositoryId: "a", repositoryPath: ".", editablePaths: ["src"] },
        { repositoryId: "b", repositoryPath: "b", editablePaths: ["src"] },
      ],
    });
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "multi-policy",
      sourceType: "mcp",
      title: "Inspect",
      description: "Inspect",
      expertId: "dev",
      repositoryId: "a",
      deploymentId: "multi",
      workspaceMutationAuthorization: "forbidden",
    });
    const context = new WorkDagPolicyContextResolver(
      store,
      new ExpertDispatchService(experts, tasks),
      experts,
      tasks,
    ).resolve(work, persistedPolicyContext(store, work.workItemId));
    assert.equal(context.routingIssue, undefined);
    assert.deepEqual(context.repository?.verificationSteps?.map((step) => step.id).sort(), ["build-a", "test-b"]);
    assert.deepEqual(
      context.resourcePolicies?.["repo:a"]?.repository?.verificationSteps?.map((step) => step.id),
      ["build-a"],
    );
    assert.deepEqual(
      context.resourcePolicies?.["repo:b"]?.repository?.verificationSteps?.map((step) => step.id),
      ["test-b"],
    );
    assert.deepEqual(context.verificationSteps?.map((step) => step.id).sort(), ["build-a", "test-b"]);
  } finally {
    store.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("policy context is derived from pinned deployment and repository capabilities", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-policy-context-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({
      id: "ota",
      displayName: "OTA",
      capabilities: ["ota-analysis"],
      keywords: ["ota"],
      active: true,
    });
    experts.putDeployment({
      id: "ota-ro",
      expertId: "ota",
      repositoryIds: ["repo", "repo-b"],
      repositories: [
        {
          id: "repo",
          url: "https://example.test/repo.git",
          branch: "main",
          verificationPolicy: {
            version: 1,
            required: [
              {
                id: "build",
                type: "command",
                argv: ["sh", "-lc", "./build.sh"],
                timeoutMs: 60_000,
                evidenceType: "build",
              },
              {
                id: "unit",
                type: "command",
                argv: ["ctest", "--test-dir", "build"],
                timeoutMs: 60_000,
                evidenceType: "unit_test",
              },
            ],
          },
          publicationPolicy: {
            version: 1,
            permissions: ["prepare-commit"],
            branchPrefix: "work/",
            protectedBranches: ["main"],
            allowedPushRemote: "origin",
            allowForcePush: false,
            allowDeleteRef: false,
          },
        },
        {
          id: "repo-b",
          url: "https://example.test/repo-b.git",
          branch: "main",
        },
      ],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://router.example/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });

    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "policy-context",
      sourceType: "mcp",
      title: "Inspect OTA",
      description: "Inspect OTA",
      expertId: "ota",
      repositoryId: "repo",
      deploymentId: "ota-ro",
      workspaceMutationAuthorization: "forbidden",
    });
    const requirementSnapshot = workStore.ensureRequirementSnapshot(work.workItemId);
    const resolver = new WorkDagPolicyContextResolver(
      workStore,
      new ExpertDispatchService(experts, tasks),
      experts,
      tasks,
    );
    const context = resolver.resolve(work, requirementSnapshot.policyContext ?? null);

    assert.equal(context.routingIssue, undefined);
    assert.equal(context.executionConstraints?.userWorkspaceMutationAuthorization, "forbidden");
    assert.equal(context.deployment?.deploymentId, "ota-ro");
    assert.equal(context.repository?.repositoryId, "repo");
    assert.deepEqual(context.repository?.verificationCapabilities, ["build", "unit", "unit_test"]);
    assert.deepEqual(context.repository?.verificationMethods, [
      { stepId: "unit", evidenceType: "unit_test", framework: "ctest" },
    ]);
    assert.deepEqual(context.executorCapabilities.verification, ["build", "unit", "unit_test"]);
    assert.deepEqual(context.executorCapabilities.publication, ["prepare"]);
    assert.deepEqual(context.executorCapabilities.change_request, []);
    assert.ok(context.resourcePolicies);
    const resourcePolicies = context.resourcePolicies;
    assert.deepEqual(resourcePolicies["repo:repo"]?.executorCapabilities.verification, ["build", "unit", "unit_test"]);
    assert.deepEqual(resourcePolicies["repo:repo"]?.repository.verificationMethods, [
      { stepId: "unit", evidenceType: "unit_test", framework: "ctest" },
    ]);
    assert.deepEqual(resourcePolicies["repo:repo-b"]?.executorCapabilities.verification, []);
    assert.notEqual(
      resourcePolicies["repo:repo"]?.repository.policyDigest,
      resourcePolicies["repo:repo-b"]?.repository.policyDigest,
    );
    assert.ok(context.digest.length > 20);

    experts.putDeployment({
      id: "ota-bst",
      expertId: "ota",
      repositoryIds: ["repo", "repo-b"],
      repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "bst",
          model: "gpt-6-luna",
          baseUrl: "https://router.example/v1",
          wireApi: "responses",
          credentialRef: "bst-router",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
    workStore.requestDagReplan(
      work.workItemId,
      "alice",
      "team",
      work.stateRevision,
      `rerun@${work.stateRevision + 1}: switch deployment`,
      100,
      { deploymentId: "ota-bst" },
    );
    const rerunWork = workStore.getWorkInternal(work.workItemId);
    const rerunContext = resolver.resolve(rerunWork, persistedPolicyContext(workStore, rerunWork.workItemId));
    assert.equal(rerunContext.routingIssue, undefined);
    assert.equal(rerunContext.deployment?.deploymentId, "ota-bst");
    const rerunModel = resolver.resolvePlannerModelConfig(rerunWork, rerunContext);
    assert.equal(rerunModel.deploymentId, "ota-bst");
    assert.equal(rerunModel.modelConfig.model, "gpt-6-luna");
    assert.equal(
      rerunWork.requestedDeploymentId,
      "ota-ro",
      "Rerun must not mutate the original WorkItem routing intent",
    );

    const baseA = genericDagPolicyContext({
      usage: { replansUsed: 0, reworksUsed: 0, continuationTurns: 0 },
    });
    const baseB = genericDagPolicyContext({
      usage: { replansUsed: 7, reworksUsed: 1, continuationTurns: 5 },
    });
    assert.equal(baseA.digest, baseB.digest, "dynamic usage must not change pinned policy identity");
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Planner model config resolves from the selected Deployment and then the immutable active Attempt snapshot", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-planner-model-snapshot-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    const deployment = {
      id: "ota-model",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
      executor: {
        backend: "codex" as const,
        modelConfig: {
          providerId: "bst",
          model: "gpt-6-luna",
          baseUrl: "https://router.example/v1",
          wireApi: "responses" as const,
          credentialRef: "bst-router",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    };
    experts.putDeployment(deployment);
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "planner-model-snapshot",
      sourceType: "mcp",
      title: "Inspect OTA",
      description: "Inspect OTA",
      expertId: "ota",
      repositoryId: "repo",
      deploymentId: "ota-model",
    });
    const dispatch = new ExpertDispatchService(experts, tasks);
    const resolver = new WorkDagPolicyContextResolver(workStore, dispatch, experts, tasks);
    const initialContext = resolver.resolve(work, persistedPolicyContext(workStore, work.workItemId));
    const initial = resolver.resolvePlannerModelConfig(work, initialContext);
    assert.equal(initial.deploymentId, "ota-model");
    assert.equal(initial.deploymentConfigVersion, 1);
    assert.equal(initial.modelConfig.model, "gpt-6-luna");

    experts.putDeployment({ ...deployment, id: "ota-model-stale" });
    const staleWork = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "planner-model-stale",
      sourceType: "mcp",
      title: "Inspect OTA stale",
      description: "Inspect OTA stale",
      expertId: "ota",
      repositoryId: "repo",
      deploymentId: "ota-model-stale",
    });
    const staleContext = resolver.resolve(staleWork, persistedPolicyContext(workStore, staleWork.workItemId));
    experts.putDeployment({
      ...deployment,
      id: "ota-model-stale",
      executor: {
        ...deployment.executor,
        modelConfig: { ...deployment.executor.modelConfig, model: "changed-before-attempt" },
      },
    });
    assert.throws(() => resolver.resolvePlannerModelConfig(staleWork, staleContext), /PLANNER_DEPLOYMENT_CONFIG_STALE/);

    const binding = dispatch.resolve({
      principalId: "alice",
      scope: "team",
      problem: "Inspect OTA",
      expertId: "ota",
      selectionMode: "explicit",
      repositoryId: "repo",
      deploymentId: "ota-model",
    });
    workStore.createWorkAttempt(work.workItemId, "alice", "team", work.stateRevision, {
      reason: "initial",
      expertId: binding.expertId,
      deploymentId: binding.deploymentId,
      deploymentConfigVersion: binding.deploymentConfigVersion,
      createdBy: "test",
      dispatchBinding: binding as unknown as Record<string, unknown>,
    });
    experts.putDeployment({
      ...deployment,
      executor: { ...deployment.executor, modelConfig: { ...deployment.executor.modelConfig, model: "live-model-v2" } },
    });
    const activeWork = workStore.getWorkInternal(work.workItemId);
    const activeContext = resolver.resolve(activeWork, persistedPolicyContext(workStore, activeWork.workItemId));
    const pinned = resolver.resolvePlannerModelConfig(activeWork, activeContext);
    assert.equal(pinned.modelConfig.model, "gpt-6-luna", "active Attempt must ignore live Deployment changes");
    assert.equal(pinned.deploymentConfigVersion, 1);
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("default Rerun retains the previous Attempt Deployment instead of silently auto-routing to a newer one", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-rerun-deployment-default-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({
      id: "ota",
      displayName: "OTA",
      capabilities: ["ota-analysis"],
      keywords: ["ota"],
      active: true,
    });
    const previousDeployment = {
      id: "ota-previous",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
      executor: {
        backend: "codex" as const,
        modelConfig: {
          providerId: "bst",
          model: "previous-model",
          baseUrl: "https://router.example/v1",
          wireApi: "responses" as const,
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    };
    experts.putDeployment(previousDeployment);
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "rerun-default-deployment",
      sourceType: "mcp",
      title: "Inspect OTA",
      description: "Inspect OTA",
      expertId: "ota",
      repositoryId: "repo",
    });
    const dispatch = new ExpertDispatchService(experts, tasks);
    const binding = dispatch.resolve({
      principalId: "alice",
      scope: "team",
      problem: work.description,
      expertId: "ota",
      selectionMode: "explicit",
      repositoryId: "repo",
      deploymentId: "ota-previous",
    });
    const attempt = workStore.createWorkAttempt(work.workItemId, "alice", "team", work.stateRevision, {
      reason: "initial",
      expertId: binding.expertId,
      deploymentId: binding.deploymentId,
      deploymentConfigVersion: binding.deploymentConfigVersion,
      createdBy: "test",
      dispatchBinding: binding as unknown as Record<string, unknown>,
    });
    const activeWork = workStore.getWorkInternal(work.workItemId);
    workStore.finishWorkAttempt(
      work.workItemId,
      attempt.workAttemptId,
      "alice",
      "team",
      activeWork.stateRevision,
      "failed",
      "blocked",
      200,
    );

    experts.putDeployment({ ...previousDeployment, active: false });
    experts.putDeployment({
      ...previousDeployment,
      id: "ota-newer",
      active: true,
      executor: {
        ...previousDeployment.executor,
        modelConfig: { ...previousDeployment.executor.modelConfig, model: "newer-model" },
      },
    });
    const blockedWork = workStore.getWorkInternal(work.workItemId);
    workStore.requestDagReplan(
      work.workItemId,
      "alice",
      "team",
      blockedWork.stateRevision,
      `rerun@${blockedWork.stateRevision + 1}: retry`,
      300,
    );
    const rerunWork = workStore.getWorkInternal(work.workItemId);
    const resolver = new WorkDagPolicyContextResolver(workStore, dispatch, experts, tasks);
    const context = resolver.resolve(rerunWork, persistedPolicyContext(workStore, rerunWork.workItemId));
    assert.equal(
      context.routingIssue,
      "RERUN_DEPLOYMENT_FORBIDDEN",
      "default Rerun must fail closed if its prior Deployment is no longer usable",
    );
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("policy context prefers caller backend when explicit expert and repository leave deployments ambiguous", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-policy-backend-preference-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({
      id: "ota",
      displayName: "OTA",
      capabilities: ["ota"],
      keywords: ["ota"],
      active: true,
    });
    const common = {
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
      principals: ["alice"],
      active: true,
    };
    experts.putDeployment({
      ...common,
      id: "ota-claude-ro",
      runtimeProfile: "claude-readonly",
      executor: {
        backend: "claude",
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://router.example/v1",
          wireApi: "anthropic-messages",
          allowedEnvNames: ["ANTHROPIC_AUTH_TOKEN"],
        },
      },
    });
    experts.putDeployment({
      ...common,
      id: "ota-codex-ro",
      runtimeProfile: "codex-readonly",
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://router.example/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });

    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "policy-backend-preference",
      sourceType: "mcp",
      sourceScope: "claude-code_2.1.332 (sdk-cli)/session-1",
      sourceRef: "request-1",
      title: "Inspect OTA",
      description: "Inspect OTA",
      expertId: "ota",
      repositoryId: "repo",
    });
    const resolver = new WorkDagPolicyContextResolver(
      workStore,
      new ExpertDispatchService(experts, tasks),
      experts,
      tasks,
    );

    const context = resolver.resolve(work, persistedPolicyContext(workStore, work.workItemId));

    assert.equal(context.routingIssue, undefined);
    assert.equal(context.deployment?.deploymentId, "ota-claude-ro");
    assert.equal(context.deployment?.runtimeProfile, "claude-readonly");
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("policy context auto routing selects a workspace-write deployment for code-change workflows", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-policy-workspace-access-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({
      id: "ota",
      displayName: "OTA",
      capabilities: ["ota"],
      keywords: ["ota"],
      active: true,
    });
    const common = {
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
      principals: ["alice"],
      active: true,
      executor: {
        backend: "claude" as const,
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://router.example/v1",
          wireApi: "anthropic-messages" as const,
          allowedEnvNames: ["ANTHROPIC_AUTH_TOKEN"],
        },
      },
    };
    experts.putDeployment({ ...common, id: "ota-ro", runtimeProfile: "claude-readonly" });
    experts.putDeployment({ ...common, id: "ota-rw", runtimeProfile: "claude-workspace-write" });

    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "policy-workspace-access",
      sourceType: "mcp",
      sourceScope: "claude-code_2.1.333 (sdk-cli)/session-1",
      sourceRef: "request-1",
      title: "Fix OTA",
      description: "在 OTA 仓库实现 CRC 查表",
      workspaceMutationAuthorization: "allowed",
    });
    const resolver = new WorkDagPolicyContextResolver(
      workStore,
      new ExpertDispatchService(experts, tasks),
      experts,
      tasks,
    );

    const context = resolver.resolve(work, persistedPolicyContext(workStore, work.workItemId));

    assert.equal(context.routingIssue, undefined);
    assert.equal(context.deployment?.expertId, "ota");
    assert.equal(context.deployment?.deploymentId, "ota-rw");
    assert.equal(context.deployment?.runtimeProfile, "claude-workspace-write");
    assert.equal(context.repository?.repositoryId, "repo");
    assert.deepEqual(context.executorCapabilities.agent, ["*"]);
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("policy context auto routing follows current RequirementSnapshot before original request", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-policy-requirement-routing-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    for (const [expertId, keyword] of [
      ["legacy", "legacy"],
      ["snapshot", "snapshot-specialist"],
    ] as const) {
      experts.putDefinition({
        id: expertId,
        displayName: expertId,
        capabilities: [keyword],
        keywords: [keyword],
        active: true,
      });
      experts.putDeployment({
        id: expertId + "-ro",
        expertId,
        repositoryIds: ["repo"],
        repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
        principals: ["alice"],
        runtimeProfile: "codex-readonly",
        active: true,
        executor: {
          backend: "codex",
          modelConfig: {
            providerId: "router",
            model: "test",
            baseUrl: "https://router.example/v1",
            wireApi: "responses",
            allowedEnvNames: ["OPENAI_API_KEY"],
          },
        },
      });
    }

    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "policy-requirement-routing",
      sourceType: "mcp",
      title: "route current requirement",
      description: "legacy diagnosis",
      repositoryId: "repo",
    });
    const initial = workStore.ensureRequirementSnapshot(work.workItemId);
    let current = workStore.getWorkInternal(work.workItemId);
    const updated = workStore.updateRequirementSnapshot(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      initial.revision,
      [
        {
          id: "user:snapshot-specialist",
          source: "user",
          strength: "preferred",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "snapshot-specialist", equals: true },
        },
      ],
      "test",
      20,
    );
    current = updated.work;

    const resolver = new WorkDagPolicyContextResolver(
      workStore,
      new ExpertDispatchService(experts, tasks),
      experts,
      tasks,
    );
    const context = resolver.resolve(current, persistedPolicyContext(workStore, current.workItemId));

    assert.equal(context.routingIssue, undefined);
    assert.equal(context.deployment?.expertId, "snapshot");
    assert.equal(context.deployment?.deploymentId, "snapshot-ro");
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repository verification policy is pinned into RequirementSnapshot and gates completion when that resource becomes active", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-repository-obligation-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({
      id: "ota-write",
      displayName: "OTA write",
      capabilities: ["ota"],
      keywords: ["ota"],
      active: true,
    });
    experts.putDeployment({
      id: "ota-write-deployment",
      expertId: "ota-write",
      repositoryIds: ["repo"],
      repositories: [
        {
          id: "repo",
          url: "https://example.test/repo.git",
          branch: "main",
          verificationPolicy: {
            version: 1,
            required: [
              {
                id: "repo-integration",
                type: "command",
                argv: ["sh", "-lc", "./integration.sh"],
                timeoutMs: 60_000,
                evidenceType: "integration_test",
              },
            ],
          },
        },
      ],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://router.example/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });

    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "repo-policy-obligation",
      sourceType: "mcp",
      title: "Fix OTA",
      description: "Fix OTA",
      workspaceMutationAuthorization: "allowed",
      policy: {
        requiredEvidence: ["expert_result", "build", "unit_test"],
        reviewRequired: true,
      },
      expertId: "ota-write",
      repositoryId: "repo",
      deploymentId: "ota-write-deployment",
    });
    const first = workStore.ensureRequirementSnapshot(work.workItemId, 100);
    const resolver = new WorkDagPolicyContextResolver(
      workStore,
      new ExpertDispatchService(experts, tasks),
      experts,
      tasks,
    );
    const context = resolver.resolve(work, persistedPolicyContext(workStore, work.workItemId));
    const current = workStore.getWorkInternal(work.workItemId);
    const bound = workStore.bindRequirementPolicyContext(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      first.revision,
      context,
      110,
    );

    const integrationObligations = bound.snapshot.policyObligations.filter(
      (obligation) =>
        obligation.satisfaction.kind === "evidence" && obligation.satisfaction.type === "integration_test",
    );
    assert.equal(integrationObligations.length, 1, "primary repository alias must not duplicate one policy obligation");
    assert.equal(integrationObligations[0]?.resource, "workspace");
    assert.ok(
      workStore
        .getEffectiveDagObligations(work.workItemId)
        .some(
          (obligation) =>
            obligation.resource === "workspace" &&
            obligation.satisfaction.kind === "evidence" &&
            obligation.satisfaction.type === "integration_test",
        ),
    );

    workStore.setCurrentSubjectRevision(
      work.workItemId,
      "alice",
      "team",
      bound.work.stateRevision,
      "workspace:changed",
      120,
    );
    const completion = workStore.evaluateDagCompletion(work.workItemId);
    assert.ok(completion.missing.some((id) => id.includes("integration_test")));

    const persistedRevision = bound.snapshot.revision;
    workStore.close();
    tasks.close();
    experts.close();

    const reopened = new WorkOrchestrationStore(file);
    const persisted = reopened.getRequirementSnapshot(work.workItemId, persistedRevision);
    assert.deepEqual(persisted.policyObligations, bound.snapshot.policyObligations);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("organization policy provider is authoritative, pinned and environment-configurable", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-organization-policy-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({
      id: "reviewer",
      displayName: "Reviewer",
      capabilities: ["review"],
      keywords: ["review"],
      active: true,
    });
    experts.putDeployment({
      id: "reviewer-ro",
      expertId: "reviewer",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "test",
          baseUrl: "https://router.example/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "organization-policy",
      sourceType: "mcp",
      title: "Review",
      description: "Review only",
      expertId: "reviewer",
      repositoryId: "repo",
      deploymentId: "reviewer-ro",
    });
    const provider = new StaticWorkDagOrganizationPolicyProvider({
      ref: "organization:restricted@7",
      allowedNodeKinds: ["agent", "verification", "review", "approval", "wait"],
    });
    const context = new WorkDagPolicyContextResolver(
      workStore,
      new ExpertDispatchService(experts, tasks),
      experts,
      tasks,
      [],
      provider,
    ).resolve(work, persistedPolicyContext(workStore, work.workItemId));
    assert.equal(context.organization.ref, "organization:restricted@7");
    assert.ok(context.organization.digest.length > 20);
    assert.equal(context.organization.allowedNodeKinds.includes("publication"), false);

    const envProvider = createWorkDagOrganizationPolicyProviderFromEnv({
      WORK_DAG_ORGANIZATION_POLICY_REF: "organization:env@2",
      WORK_DAG_ORGANIZATION_ALLOWED_NODE_KINDS: "agent,review,wait",
    });
    const envPolicy = envProvider.resolve(work);
    assert.equal(envPolicy.ref, "organization:env@2");
    assert.deepEqual(envPolicy.allowedNodeKinds, ["agent", "review", "wait"]);
    assert.ok(envPolicy.digest.length > 20);
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
