import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Script } from "node:vm";
import { SkillHubApplicationService } from "../src/application.js";
import { LoggingEventSink } from "../src/events.js";
import { MemoryRegistryStore } from "../src/registry.js";
import { SearchRoutingStrategy, SqliteFtsSearchBackend } from "../src/search.js";
import { DevelopmentAuthenticationProvider, StaticRolePermissionProvider } from "../src/security.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { startServer } from "../src/server.js";
import { ADMIN_EXPERTS_HTML } from "../src/expert-admin-ui.js";
import { WorkDagSeedPlanner } from "../src/expert-platform/work-dag-planners.js";

test("Admin expert configuration UI manages definitions and execution configurations in the runtime database", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "skill-hub-expert-admin-"));
  const dataDir = path.join(root, "data");
  const runtimeDb = path.join(root, "runtime", "expert-runtime.sqlite3");
  const search = new SqliteFtsSearchBackend();
  const envKeys = [
    "AUTH_MODE",
    "ADMIN_LOGIN_REQUIRED",
    "ADMIN_API_KEY",
    "EXPERT_RUNTIME_DB",
    "EXPERT_WORKER_REGISTRY_DB",
  ] as const;
  const previous = new Map(envKeys.map((key) => [key, process.env[key]]));
  process.env.AUTH_MODE = "development";
  process.env.ADMIN_LOGIN_REQUIRED = "false";
  delete process.env.ADMIN_API_KEY;
  process.env.EXPERT_RUNTIME_DB = runtimeDb;
  process.env.EXPERT_WORKER_REGISTRY_DB = path.join(root, "runtime", "expert-workers.sqlite");
  const config = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    defaultRoles: ["developer", "internal"],
    authentication: { mode: "development" as const, apiKeys: {} },
    repositories: [],
  };
  const service = new SkillHubApplicationService(
    config,
    [],
    new MemoryRegistryStore(),
    search,
    new SearchRoutingStrategy(search),
    new DevelopmentAuthenticationProvider(["developer", "internal"]),
    new StaticRolePermissionProvider(),
    [],
    new LoggingEventSink(),
  );
  await service.initialize();
  const app = await startServer(config, service, undefined, undefined, undefined, undefined, {
    workDagPlanner: new WorkDagSeedPlanner(),
  });
  try {
    const address = app.server.address();
    assert.ok(address && typeof address !== "string");
    const base = "http://127.0.0.1:" + address.port;
    const page = await fetch(base + "/admin/experts");
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /专家配置/);
    assert.match(html, /执行配置/);
    assert.match(html, /任务工作区修改授权默认值/);
    assert.match(html, /执行权限（Runtime Profile 上限）/);
    assert.match(html, /Worker 管理/);
    assert.match(html, /自动 Reviewer/);
    assert.match(html, /id="sharedReviewerForm"/);
    assert.match(html, /只列出启用状态且 Runtime Profile 为 Read-only 的 Deployment/);
    assert.match(html, /\/admin\/api\/shared-reviewer/);
    assert.match(html, /任务运行记录/);
    assert.match(html, /模型调用诊断/);
    assert.match(html, /requestId/);
    assert.match(html, /Work Items/);
    assert.match(html, /id="workItems"/);
    assert.match(html, /Source Observations/);
    assert.doesNotMatch(html, /id="workflows"|admin\/api\/workflows|策略模板只为/);
    const workflowsResponse = await fetch(base + "/admin/api/workflows");
    assert.equal(workflowsResponse.status, 200);
    assert.match(workflowsResponse.headers.get("content-type") ?? "", /text\/html/);
    assert.match(html, /id="workPage"/);
    assert.match(html, /id="workRerun"/);
    assert.match(html, /id="workRerunDeployment"/);
    assert.match(html, /id="workPrimarySummary"/);
    assert.match(html, /id="workResultSummary"/);
    assert.match(html, /id="workFlowSummary"/);
    assert.match(html, /id="workGateDetails"/);
    assert.match(html, /id="workTechnicalDetails"/);
    assert.match(html, /id="workActionBar"/);
    assert.match(html, /id="workOpenChangeRequest"[^>]*hidden/);
    assert.doesNotMatch(html, /class="[^"]*hidden[^"]*" id="workOpenChangeRequest"/);
    assert.match(html, /id="workChangeRequestDetail"/);
    assert.match(html, /filter\(type=>type!==['"]expert_result['"]\)/);
    assert.match(html, /id="workGateSummary"/);
    assert.match(html, /id="workExecutionDetails"/);
    assert.match(html, /id="workDagDetails"/);
    assert.match(html, /id="workAuditDetails"/);
    assert.doesNotMatch(html, /<h2>工作项详情<\/h2>/);
    assert.match(html, /完成条件/);
    assert.match(html, /Verification/);
    assert.match(html, /执行轮次/);
    assert.match(html, /返工审计/);
    assert.match(html, /workVerification/);
    assert.match(html, /workTurnRows/);
    assert.match(html, /id="workResume"/);
    assert.match(html, /Runtime Profile/);
    assert.match(html, /验证详情/);
    assert.match(html, /人工审核/);
    assert.match(html, /id="workReviewAccept"/);
    assert.match(html, /id="workReviewRework"/);
    assert.match(html, /id="workReviewReject"/);
    assert.match(html, /源码或关键环境变化后/);
    assert.match(html, /高级执行与审计信息/);
    assert.match(html, /Dynamic DAG/);
    assert.match(html, /id="workDagSummary"/);
    assert.match(html, /id="workDagCardFlow"/);
    assert.match(html, /卡片从 DAG 节点\/执行投影/);
    assert.match(html, /id="workDagNodeRows"/);
    assert.match(html, /id="workDagRevisionRows"/);
    assert.match(html, /id="workDagProposalRows"/);
    assert.match(html, /id="workDagExecutionRows"/);
    assert.match(html, /id="workDagWaitRows"/);
    assert.match(html, /id="workDagLateResultRows"/);
    assert.match(html, /id="workDagAuditDecisionRows"/);
    assert.match(html, /执行权限/);
    assert.match(html, /Workspace 可写/);
    assert.match(html, /实际 Runtime Profile/);
    assert.match(html, /value="claude-workspace-write"/);
    assert.match(html, /runtimeProfileMigration/);
    assert.match(html, /当前历史 Runtime Profile/);
    assert.match(html, /保存前请确认“执行 Backend”和“执行权限”/);
    assert.match(html, /还需补齐/);
    assert.doesNotMatch(html, /请新建标准执行配置完成迁移后再停用旧配置/);
    assert.match(html, /注册 Worker/);
    assert.match(html, /仅本次显示/);
    assert.match(html, /Git 仓库地址/);
    assert.match(html, /Git 代理地址/);
    assert.match(html, /Verification Policy JSON/);
    assert.match(html, /Repository Verification Policy/);
    assert.match(html, /发布策略模板/);
    assert.match(html, /name="publicationTemplate"/);
    assert.match(html, /标准 PR\/MR/);
    assert.match(html, /保留已有设置（新仓库默认 PR\/MR）/);
    assert.match(html, /新仓库默认使用标准 PR\/MR/);
    assert.match(html, /仅推送工作分支/);
    assert.match(html, /name="publicationBranchPrefix"/);
    assert.match(html, /name="verificationTemplate"/);
    assert.match(html, /CMake \+ CTest/);
    assert.match(html, /Executor \/ Model/);
    assert.match(html, /MCP Credential Ref/);
    assert.doesNotMatch(html, /源码仓库 ID（每行一项）/);
    const scriptStart = html.indexOf("<script>");
    const scriptEnd = html.indexOf("</script>", scriptStart + 8);
    assert.ok(scriptStart >= 0 && scriptEnd > scriptStart, "expert admin page must include its controller script");
    const inlineScript = html.slice(scriptStart + 8, scriptEnd);
    assert.match(inlineScript, /function nextCopyId\(base,items\)/);
    assert.match(inlineScript, /openDefinitionEditor\(x,true\)/);
    assert.match(inlineScript, /openDeploymentEditor\(x,true\)/);
    assert.match(inlineScript, /copy\.textContent='复制'/);
    assert.match(inlineScript, /f\.elements\.active\.checked=copy\?false:x\.active/);
    assert.match(inlineScript, /state\.cloningDefinitionModelConfig/);
    assert.match(inlineScript, /verificationTemplate\.value=copy\?'custom':'keep'/);
    assert.match(inlineScript, /publicationTemplate\.value=copy\?'custom':'keep'/);
    assert.match(
      inlineScript,
      /existing\?\(existing\.publicationPolicy\?\{publicationPolicy:existing\.publicationPolicy\}:\{\}\):\{publicationTemplate:\{preset:'change-request'\}\}/,
    );
    assert.ok(inlineScript, "expert admin page must include its controller script");
    assert.doesNotThrow(
      () => new Script(inlineScript),
      "expert admin inline JavaScript must parse before browser execution",
    );

    const sharedReviewerDefault = await fetch(base + "/admin/api/shared-reviewer");
    assert.equal(sharedReviewerDefault.status, 200);
    const sharedReviewerDefaultBody = (await sharedReviewerDefault.json()) as {
      config: { enabled: boolean; deploymentId: string | null; fallback: string };
    };
    assert.equal(sharedReviewerDefaultBody.config.enabled, false);
    assert.equal(sharedReviewerDefaultBody.config.deploymentId, null);
    assert.equal(sharedReviewerDefaultBody.config.fallback, "human");

    const createdDefinition = await fetch(base + "/admin/api/expert-config/definitions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "ota",
        displayName: "OTA 专家",
        capabilities: ["ota-analysis"],
        keywords: ["OTA", "升级失败"],
        active: true,
        modelConfig: {
          providerId: "bst",
          model: "gpt-5.6-luna",
          baseUrl: "https://route.briancs.shop/v1",
          wireApi: "responses",
          credentialRef: "ai-router-default",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      }),
    });
    assert.equal(createdDefinition.status, 201);
    const legacyStore = new ExpertStore(runtimeDb);
    legacyStore.putDeployment({
      id: "msgbx-worker-01",
      expertId: "ota",
      repositoryIds: ["legacy-msgbx-repo"],
      repositories: [],
      principals: ["team-a"],
      runtimeProfile: "linux-msgbox",
      active: true,
    });
    legacyStore.close();

    const legacyDisabled = await fetch(base + "/admin/api/expert-config/deployments/msgbx-worker-01/active", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(legacyDisabled.status, 200);
    const legacyDisabledBody = (await legacyDisabled.json()) as {
      deployment: { runtimeProfile: string; active: boolean };
    };
    assert.equal(legacyDisabledBody.deployment.runtimeProfile, "linux-msgbox");
    assert.equal(legacyDisabledBody.deployment.active, false);

    const legacyMigrated = await fetch(base + "/admin/api/expert-config/deployments/msgbx-worker-01", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "msgbx-worker-01",
        expertId: "ota",
        repositoryIds: ["legacy-msgbx-repo"],
        repositories: [],
        principals: ["team-a"],
        runtimeProfile: "claude-workspace-write",
        executor: {
          backend: "claude",
          modelConfig: {
            providerId: "router",
            model: "sonnet",
            baseUrl: "https://router.example/v1",
            wireApi: "anthropic-messages",
            allowedEnvNames: ["ANTHROPIC_AUTH_TOKEN"],
          },
        },
        active: false,
      }),
    });
    assert.equal(legacyMigrated.status, 200);
    const legacyMigratedBody = (await legacyMigrated.json()) as {
      deployment: { runtimeProfile: string; active: boolean; executor?: { backend: string } };
    };
    assert.equal(legacyMigratedBody.deployment.runtimeProfile, "claude-workspace-write");
    assert.equal(legacyMigratedBody.deployment.executor?.backend, "claude");
    const definitionsBody = (await createdDefinition.json()) as {
      definition: { id: string; modelConfig?: { providerId: string; baseUrl: string; credentialRef?: string } };
    };
    assert.equal(definitionsBody.definition.id, "ota");
    assert.equal(definitionsBody.definition.modelConfig?.providerId, "bst");
    assert.equal(definitionsBody.definition.modelConfig?.baseUrl, "https://route.briancs.shop/v1");
    assert.equal(definitionsBody.definition.modelConfig?.credentialRef, "ai-router-default");
    assert.doesNotMatch(JSON.stringify(definitionsBody), /api[_-]?key\s*[=:]\s*[^,}]+/i);

    const rejectedUnsafeModelConfig = await fetch(base + "/admin/api/expert-config/definitions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "unsafe-model-config",
        displayName: "Unsafe Model Config",
        capabilities: ["test"],
        keywords: [],
        active: true,
        modelConfig: {
          providerId: "p",
          model: "m",
          baseUrl: "https://router.example/v1",
          wireApi: "responses",
          allowedEnvNames: ["CODEX_HOME"],
        },
      }),
    });
    assert.equal(rejectedUnsafeModelConfig.status, 400);

    const createdDeployment = await fetch(base + "/admin/api/expert-config/deployments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "ota-product-a",
        expertId: "ota",
        repositoryIds: ["product-a-ota"],
        principals: ["team-a"],
        runtimeProfile: "claude-workspace-write",
        workspaceMutationAuthorization: "allowed",
        active: true,
      }),
    });
    assert.equal(createdDeployment.status, 201);
    const createdDeploymentBody = (await createdDeployment.json()) as {
      deployment: { workspaceMutationAuthorization?: string };
    };
    assert.equal(createdDeploymentBody.deployment.workspaceMutationAuthorization, "allowed");

    const createdReviewerDefinition = await fetch(base + "/admin/api/expert-config/definitions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "code-review",
        displayName: "Code Reviewer",
        capabilities: ["review"],
        keywords: [],
        active: true,
      }),
    });
    assert.equal(createdReviewerDefinition.status, 201);
    const createdReviewerDeployment = await fetch(base + "/admin/api/expert-config/deployments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "shared-reviewer-readonly",
        expertId: "code-review",
        repositoryIds: ["product-a-ota"],
        principals: ["team-a"],
        runtimeProfile: "codex-readonly",
        active: true,
        executor: {
          backend: "codex",
          modelConfig: {
            providerId: "router",
            model: "review-model",
            baseUrl: "https://router.example/v1",
            wireApi: "responses",
            allowedEnvNames: ["OPENAI_API_KEY"],
          },
        },
      }),
    });
    assert.equal(createdReviewerDeployment.status, 201);
    const rejectWritableReviewer = await fetch(base + "/admin/api/shared-reviewer", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, deploymentId: "ota-product-a", maxReworkAttempts: 3 }),
    });
    assert.equal(rejectWritableReviewer.status, 400);
    const savedSharedReviewer = await fetch(base + "/admin/api/shared-reviewer", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, deploymentId: "shared-reviewer-readonly", maxReworkAttempts: 2 }),
    });
    assert.equal(savedSharedReviewer.status, 200);
    const savedSharedReviewerBody = (await savedSharedReviewer.json()) as {
      config: { enabled: boolean; deploymentId: string; maxReworkAttempts: number };
    };
    assert.deepEqual(savedSharedReviewerBody.config, {
      enabled: true,
      deploymentId: "shared-reviewer-readonly",
      maxReworkAttempts: 2,
      fallback: "human",
    });
    const rejectInvalidReviewerLimit = await fetch(base + "/admin/api/shared-reviewer", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, deploymentId: "shared-reviewer-readonly", maxReworkAttempts: 0 }),
    });
    assert.equal(rejectInvalidReviewerLimit.status, 400);

    const rejectedUnknownRuntimeProfile = await fetch(base + "/admin/api/expert-config/deployments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "bad-runtime-profile",
        expertId: "ota",
        repositoryIds: ["product-a-ota"],
        principals: ["team-a"],
        runtimeProfile: "linux-ota",
        active: true,
      }),
    });
    assert.equal(rejectedUnknownRuntimeProfile.status, 400);

    const rejectedBackendMismatch = await fetch(base + "/admin/api/expert-config/deployments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "bad-runtime-backend",
        expertId: "ota",
        repositoryIds: ["product-a-ota"],
        principals: ["team-a"],
        runtimeProfile: "claude-workspace-write",
        executor: {
          backend: "codex",
          modelConfig: {
            providerId: "router",
            model: "test-model",
            baseUrl: "https://router.example/v1",
            wireApi: "responses",
            allowedEnvNames: ["OPENAI_API_KEY"],
          },
        },
        active: true,
      }),
    });
    assert.equal(rejectedBackendMismatch.status, 400);

    const createdUrlDeployment = await fetch(base + "/admin/api/expert-config/deployments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "ota-from-url",
        expertId: "ota",
        repositories: [
          {
            url: "https://github.com/example/ota-firmware.git",
            branch: "main",
            publicationPolicy: {
              version: 1,
              permissions: ["prepare-commit", "push-work-branch", "create-change-request"],
              branchPrefix: "tsh/",
              protectedBranches: ["main", "master"],
              allowedPushRemote: "origin",
              allowForcePush: false,
              allowDeleteRef: false,
            },
            verificationPolicy: {
              version: 1,
              required: [
                {
                  id: "build",
                  type: "command",
                  argv: ["sh", "-lc", "./scripts/build.sh"],
                  timeoutMs: 600000,
                  evidenceType: "build",
                },
                {
                  id: "unit",
                  type: "command",
                  argv: ["sh", "-lc", "./scripts/unit-test.sh"],
                  timeoutMs: 600000,
                  evidenceType: "unit_test",
                },
              ],
            },
          },
        ],
        principals: ["team-a"],
        runtimeProfile: "claude-workspace-write",
        active: true,
      }),
    });
    assert.equal(createdUrlDeployment.status, 201);
    const urlDeploymentBody = (await createdUrlDeployment.json()) as {
      deployment: {
        repositoryIds: string[];
        repositories: Array<{
          id: string;
          url: string;
          branch: string;
          publicationPolicy?: { version: number; branchPrefix: string };
          verificationPolicy?: { version: number; required: Array<{ evidenceType: string }> };
        }>;
      };
    };
    assert.match(urlDeploymentBody.deployment.repositoryIds[0] ?? "", /^repo-[a-f0-9]{20}$/);
    assert.equal(urlDeploymentBody.deployment.repositories[0]?.url, "https://github.com/example/ota-firmware.git");
    assert.equal(urlDeploymentBody.deployment.repositories[0]?.branch, "main");
    assert.equal(urlDeploymentBody.deployment.repositories[0]?.publicationPolicy?.branchPrefix, "tsh/");
    assert.equal(urlDeploymentBody.deployment.repositories[0]?.verificationPolicy?.version, 1);
    assert.deepEqual(
      urlDeploymentBody.deployment.repositories[0]?.verificationPolicy?.required.map((step) => step.evidenceType),
      ["build", "unit_test"],
    );
    const scopedDeploymentBody = {
      id: "scoped-deployment",
      expertId: "ota",
      repositories: [{ url: "https://github.com/example/ota-firmware.git", branch: "main" }],
      principals: ["team-a"],
      runtimeProfile: "claude-workspace-write",
      active: true,
      executor: {
        backend: "claude",
        modelConfig: {
          providerId: "router",
          model: "test-model",
          baseUrl: "https://router.example/v1",
          wireApi: "anthropic-messages",
          credentialRef: "bst-router",
          allowedEnvNames: ["ANTHROPIC_AUTH_TOKEN"],
        },
      },
      workspaceRepositories: [
        { repositoryId: urlDeploymentBody.deployment.repositoryIds[0], repositoryPath: ".", editablePaths: ["src"] },
      ],
    };
    const scopedDeployment = await fetch(base + "/admin/api/expert-config/deployments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(scopedDeploymentBody),
    });
    assert.equal(scopedDeployment.status, 201);
    const { workspaceRepositories: _scope, ...legacyUpdate } = scopedDeploymentBody;
    const updatedScopedDeployment = await fetch(base + "/admin/api/expert-config/deployments/scoped-deployment", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(legacyUpdate),
    });
    assert.equal(updatedScopedDeployment.status, 200);
    const updatedScopedBody = (await updatedScopedDeployment.json()) as {
      deployment: { workspaceRepositories: unknown };
    };
    assert.deepEqual(updatedScopedBody.deployment.workspaceRepositories, scopedDeploymentBody.workspaceRepositories);

    const alternateRerunDeployment = await fetch(base + "/admin/api/expert-config/deployments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "ota-from-url-alt",
        expertId: "ota",
        repositories: [{ url: "https://github.com/example/ota-firmware.git", branch: "main" }],
        principals: ["team-a"],
        runtimeProfile: "claude-workspace-write",
        active: true,
        executor: {
          backend: "claude",
          modelConfig: {
            providerId: "router",
            model: "rerun-test-model",
            baseUrl: "https://router.example/v1",
            wireApi: "anthropic-messages",
            credentialRef: "bst-router",
            allowedEnvNames: ["ANTHROPIC_AUTH_TOKEN"],
          },
        },
      }),
    });
    assert.equal(alternateRerunDeployment.status, 201);
    const templatedDeployment = await fetch(base + "/admin/api/expert-config/deployments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "ota-publication-template",
        expertId: "ota",
        repositories: [
          {
            url: "https://github.com/example/templated.git",
            branch: "release/2026",
            credentialRef: "git-writer",
            publicationTemplate: { preset: "change-request" },
          },
        ],
        principals: ["team-a"],
        runtimeProfile: "claude-workspace-write",
        active: true,
      }),
    });
    assert.equal(templatedDeployment.status, 201);
    const templatedBody = (await templatedDeployment.json()) as {
      deployment: {
        repositories: Array<{
          publicationPolicy?: {
            permissions: string[];
            branchPrefix: string;
            protectedBranches: string[];
            allowForcePush: boolean;
            allowDeleteRef: boolean;
          };
          credentialRef?: string;
        }>;
      };
    };
    const generatedPolicy = templatedBody.deployment.repositories[0]?.publicationPolicy;
    assert.deepEqual(generatedPolicy?.permissions, ["prepare-commit", "push-work-branch", "create-change-request"]);
    assert.deepEqual(generatedPolicy?.protectedBranches, ["main", "master", "release/2026"]);
    assert.equal(generatedPolicy?.branchPrefix, "tsh/");
    assert.equal(generatedPolicy?.allowForcePush, false);
    assert.equal(generatedPolicy?.allowDeleteRef, false);
    assert.equal(templatedBody.deployment.repositories[0]?.credentialRef, "git-writer");

    const cmakeTemplate = await fetch(base + "/admin/api/expert-config/deployments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "ota-verification-template",
        expertId: "ota",
        repositories: [
          {
            url: "https://github.com/example/templated.git",
            branch: "main",
            verificationTemplate: { preset: "cmake-ctest" },
          },
        ],
        principals: ["team-a"],
        runtimeProfile: "claude-workspace-write",
        active: true,
      }),
    });
    assert.equal(cmakeTemplate.status, 201);
    const cmakeBody = (await cmakeTemplate.json()) as {
      deployment: { repositories: Array<{ verificationPolicy?: { required: Array<{ evidenceType: string }> } }> };
    };
    assert.deepEqual(
      cmakeBody.deployment.repositories[0]?.verificationPolicy?.required.map((step) => step.evidenceType),
      ["build", "unit_test"],
    );
    const removedCmakeTemplate = await fetch(base + "/admin/api/expert-config/deployments/ota-verification-template", {
      method: "DELETE",
    });
    assert.equal(removedCmakeTemplate.status, 200);
    const conflictingTemplate = await fetch(base + "/admin/api/expert-config/deployments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "ota-publication-conflict",
        expertId: "ota",
        repositories: [
          {
            url: "https://github.com/example/templated.git",
            branch: "main",
            publicationTemplate: { preset: "change-request" },
            publicationPolicy: {
              version: 1,
              permissions: ["prepare-commit", "push-work-branch"],
              branchPrefix: "tsh/",
              protectedBranches: ["main", "master"],
              allowedPushRemote: "origin",
              allowForcePush: false,
              allowDeleteRef: false,
            },
          },
        ],
        principals: ["team-a"],
        runtimeProfile: "claude-workspace-write",
        active: true,
      }),
    });
    assert.equal(conflictingTemplate.status, 400);
    const removedTemplatedDeployment = await fetch(
      base + "/admin/api/expert-config/deployments/ota-publication-template",
      { method: "DELETE" },
    );
    assert.equal(removedTemplatedDeployment.status, 200);
    const rejectedLocalUrl = await fetch(base + "/admin/api/expert-config/deployments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "bad-repository",
        expertId: "ota",
        repositories: [{ url: "https://127.0.0.1/private.git", branch: "main" }],
        principals: ["team-a"],
        runtimeProfile: "claude-workspace-write",
        active: true,
      }),
    });
    assert.equal(rejectedLocalUrl.status, 400);

    const disabled = await fetch(base + "/admin/api/expert-config/deployments/ota-product-a", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "ota-product-a",
        expertId: "ota",
        repositoryIds: ["product-a-ota"],
        principals: ["team-a"],
        runtimeProfile: "claude-workspace-write",
        active: false,
      }),
    });
    assert.equal(disabled.status, 200);
    const disabledBody = (await disabled.json()) as { deployment: { workspaceMutationAuthorization?: string } };
    assert.equal(disabledBody.deployment.workspaceMutationAuthorization, "allowed");

    const principalsOnly = await fetch(base + "/admin/api/expert-config/deployments/ota-product-a/principals", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ principals: [] }),
    });
    assert.equal(principalsOnly.status, 200);
    const principalsOnlyBody = (await principalsOnly.json()) as {
      deployment: { principals: string[]; runtimeProfile: string; active: boolean };
    };
    assert.deepEqual(principalsOnlyBody.deployment.principals, []);
    assert.equal(principalsOnlyBody.deployment.runtimeProfile, "claude-workspace-write");
    assert.equal(principalsOnlyBody.deployment.active, false);

    const enrolledWorker = await fetch(base + "/admin/api/expert-workers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "yocto-worker-01", capabilities: ["yocto", "build"] }),
    });
    assert.equal(enrolledWorker.status, 201);
    assert.deepEqual((await enrolledWorker.json()).worker, {
      id: "yocto-worker-01",
      capabilities: ["yocto", "build"],
      status: "pending",
    });

    const pendingWorkers = await fetch(base + "/admin/api/expert-workers");
    assert.equal(pendingWorkers.status, 200);
    assert.deepEqual((await pendingWorkers.json()).workers, [
      {
        id: "yocto-worker-01",
        capabilities: ["yocto", "build"],
        status: "pending",
        connectionStatus: "not_connected",
        lastSeenAt: null,
      },
    ]);

    const rejectedCredential = await fetch(base + "/admin/api/expert-workers/yocto-worker-01/issue-credential", {
      method: "POST",
    });
    assert.equal(rejectedCredential.status, 400);
    assert.equal((await rejectedCredential.json()).error, "WORKER_NOT_ACTIVE");

    const approvedWorker = await fetch(base + "/admin/api/expert-workers/yocto-worker-01/approve", {
      method: "POST",
    });
    assert.equal(approvedWorker.status, 200);
    assert.equal((await approvedWorker.json()).worker.status, "active");

    const rejectedActiveDelete = await fetch(base + "/admin/api/expert-workers/yocto-worker-01", {
      method: "DELETE",
    });
    assert.equal(rejectedActiveDelete.status, 409);
    assert.equal((await rejectedActiveDelete.json()).error, "WORKER_ACTIVE");

    const issuedCredentialResponse = await fetch(base + "/admin/api/expert-workers/yocto-worker-01/issue-credential", {
      method: "POST",
    });
    assert.equal(issuedCredentialResponse.status, 200);
    assert.match(issuedCredentialResponse.headers.get("cache-control") ?? "", /no-store/);
    const issuedCredential = (await issuedCredentialResponse.json()) as { credential: string };
    assert.match(issuedCredential.credential, /^ewc_/);
    const listedAfterIssue = await fetch(base + "/admin/api/expert-workers");
    const safeWorkerList = JSON.stringify(await listedAfterIssue.json());
    assert.doesNotMatch(safeWorkerList, /ewc_/);
    assert.doesNotMatch(safeWorkerList, /credential_hash|credential/);

    const revokedWorker = await fetch(base + "/admin/api/expert-workers/yocto-worker-01/revoke", {
      method: "POST",
    });
    assert.equal(revokedWorker.status, 200);
    assert.equal((await revokedWorker.json()).worker.status, "revoked");

    const deletedWorker = await fetch(base + "/admin/api/expert-workers/yocto-worker-01", {
      method: "DELETE",
    });
    assert.equal(deletedWorker.status, 200);
    assert.equal((await deletedWorker.json()).deleted, true);

    const workersAfterDelete = await fetch(base + "/admin/api/expert-workers");
    assert.deepEqual((await workersAfterDelete.json()).workers, []);

    const reEnrolledWorker = await fetch(base + "/admin/api/expert-workers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "yocto-worker-01", capabilities: ["yocto"] }),
    });
    assert.equal(reEnrolledWorker.status, 201);
    assert.equal((await reEnrolledWorker.json()).worker.status, "pending");

    assert.match(html, /永久删除 Worker/);
    assert.match(html, /method:'DELETE'/);

    const taskStore = new ExpertTaskStore(runtimeDb);
    const task = taskStore.submit({
      principalId: "alice",
      scope: "org",
      idempotencyKey: "admin-log-e2e",
      problem: "analyse ota safely",
      expertId: "ota",
    });
    const run = taskStore.claim("worker-01", Date.now(), 30000, "ota")!;
    taskStore.recordStage(run, "repository.started");
    taskStore.recordStage(run, "repository.completed");
    taskStore.complete(run, "Read-only findings");
    taskStore.close();
    const list = await fetch(base + "/admin/api/expert-tasks?status=succeeded&expertId=ota");
    assert.equal(list.status, 200);
    const listed = await list.json();
    assert.equal(listed.total, 1);
    assert.equal(listed.tasks[0].task_id, task.taskId);
    assert.ok(Number.isSafeInteger(listed.tasks[0].created_at) && listed.tasks[0].created_at > 0);
    assert.equal(listed.tasks[0].result, undefined, "list must not expose full report");
    const detail = await fetch(base + "/admin/api/expert-tasks/" + task.taskId);
    assert.equal(detail.status, 200);
    const body = await detail.json();
    assert.equal(body.task.result, "Read-only findings");
    assert.equal(body.runs.length, 1);
    assert.ok(body.events.some((x: any) => x.event_type === "repository.started"));
    assert.equal(body.eventsPage.limit, 50);
    assert.equal(body.eventsPage.offset, 0);
    assert.equal(body.eventsPage.hasNewer, false);
    const newestPageResponse = await fetch(base + "/admin/api/expert-tasks/" + task.taskId + "?limit=1&offset=0");
    assert.equal(newestPageResponse.status, 200);
    const newestPage = await newestPageResponse.json();
    assert.equal(newestPage.events.length, 1);
    assert.equal(newestPage.eventsPage.hasOlder, true);
    const olderPageResponse = await fetch(base + "/admin/api/expert-tasks/" + task.taskId + "?limit=1&offset=1");
    const olderPage = await olderPageResponse.json();
    assert.equal(olderPage.eventsPage.hasNewer, true);
    assert.ok(Number(newestPage.events[0].event_id) > Number(olderPage.events[0].event_id));
    const metricsStore = new ExpertTaskStore(runtimeDb);
    const makeDeploymentTask = (idempotencyKey: string, version: number) => {
      const created = metricsStore.submit({
        principalId: "alice",
        scope: "org",
        idempotencyKey,
        problem: `deployment v${version} feedback`,
        expertId: "ota",
        repositoryId: "repo-a",
        deploymentSnapshot: {
          deploymentId: "ota-prod",
          configVersion: version,
          runtimeProfile: "linux-ota",
          repository: { id: "repo-a", url: "https://example.com/ota.git", branch: "main" },
          executor: {
            backend: "claude",
            modelConfig: {
              providerId: "test",
              model: "test-model",
              baseUrl: "http://localhost",
              wireApi: "anthropic-messages",
              allowedEnvNames: [],
            },
          },
        },
      });
      const claimed = metricsStore.claim("metrics-worker", Date.now(), 30000, "ota", {
        backend: "claude",
        runtimeProfiles: ["linux-ota"],
      })!;
      assert.equal(claimed.taskId, created.taskId);
      metricsStore.complete(claimed, `result-v${version}`);
      return created;
    };
    const version1 = makeDeploymentTask("feedback-version-1", 1);
    metricsStore.submitFeedback(version1.taskId, "alice", "org", { disposition: "adopted" });
    const version2Rejected = makeDeploymentTask("feedback-version-2-rejected", 2);
    metricsStore.submitFeedback(version2Rejected.taskId, "alice", "org", {
      disposition: "not_adopted",
      reason: "结果不适用",
      needsRework: true,
    });
    makeDeploymentTask("feedback-version-2-unreviewed", 2);
    metricsStore.close();

    const metricsResponse = await fetch(base + "/admin/api/expert-tasks?status=succeeded&expertId=ota");
    const metricsBody = await metricsResponse.json();
    const metrics = metricsBody.feedbackMetrics as any[];
    const legacyGroup = metrics.find((x) => x.expertId === "ota" && x.deploymentId === "unknown");
    assert.equal(legacyGroup.successful, 1);
    assert.equal(legacyGroup.reviewed, 0);
    assert.equal(legacyGroup.unreviewed, 1);
    assert.equal(legacyGroup.adoptionRate, null);
    const version1Group = metrics.find((x) => x.deploymentId === "ota-prod" && x.deploymentConfigVersion === 1);
    assert.deepEqual(
      { successful: version1Group.successful, reviewed: version1Group.reviewed, adopted: version1Group.adopted },
      { successful: 1, reviewed: 1, adopted: 1 },
    );
    assert.equal(version1Group.adoptionRate, 1);
    const version2Group = metrics.find((x) => x.deploymentId === "ota-prod" && x.deploymentConfigVersion === 2);
    assert.deepEqual(
      {
        successful: version2Group.successful,
        reviewed: version2Group.reviewed,
        unreviewed: version2Group.unreviewed,
        notAdopted: version2Group.notAdopted,
        rework: version2Group.rework,
      },
      { successful: 2, reviewed: 1, unreviewed: 1, notAdopted: 1, rework: 1 },
    );
    assert.equal(version2Group.adoptionRate, 0);
    const rejectedDetailResponse = await fetch(base + "/admin/api/expert-tasks/" + version2Rejected.taskId);
    const rejectedDetail = await rejectedDetailResponse.json();
    assert.deepEqual(rejectedDetail.feedback, {
      taskId: version2Rejected.taskId,
      disposition: "not_adopted",
      reason: "结果不适用",
      needsRework: true,
      updatedAt: rejectedDetail.feedback.updatedAt,
    });
    assert.equal(typeof rejectedDetail.feedback.updatedAt, "number");
    assert.match(html, /taskFeedbackSummary/);
    assert.match(html, /taskFeedbackMetrics/);
    assert.match(html, /用户反馈统计明细/);
    assert.match(html, /friendlyMetricValue/);
    assert.match(html, /用户采纳反馈/);
    assert.equal((await fetch(base + "/admin/api/expert-tasks/not-a-uuid")).status, 400);
    assert.match(html, /id="taskPage"/);
    assert.match(html, /<th>时间<\/th>/);
    assert.match(html, /item\.created_at/);
    assert.match(html, /id="taskStop"/);
    assert.match(html, /id="taskDelete"/);
    assert.match(html, /id="taskEventsNewer"/);
    assert.match(html, /id="taskEventsOlder"/);
    assert.match(html, /taskEventOffset=0/);
    assert.match(html, /hashchange/);
    // Deletion is transactional and includes events + runs; active tasks cannot be removed.
    const deleted = await fetch(base + "/admin/api/expert-tasks/" + task.taskId, { method: "DELETE" });
    assert.equal(deleted.status, 200);
    assert.equal((await deleted.json()).deleted, true);
    assert.equal((await fetch(base + "/admin/api/expert-tasks/" + task.taskId)).status, 404);
    assert.equal((await fetch(base + "/admin/api/expert-tasks/" + task.taskId, { method: "DELETE" })).status, 404);
    const controlStore = new ExpertTaskStore(runtimeDb);
    const queued = controlStore.submit({
      principalId: "alice",
      scope: "org",
      idempotencyKey: "admin-stop-queued",
      problem: "wait for stop",
      expertId: "ota",
    });
    const running = controlStore.submit({
      principalId: "alice",
      scope: "org",
      idempotencyKey: "admin-stop-running",
      problem: "run then stop",
      expertId: "ota",
    });
    const activeClaim = controlStore.claim("worker-02", Date.now(), 30000, "ota")!;
    assert.equal(activeClaim.taskId, queued.taskId);
    controlStore.close();
    assert.equal((await fetch(base + "/admin/api/expert-tasks/" + queued.taskId, { method: "DELETE" })).status, 409);
    const stopRunning = await fetch(base + "/admin/api/expert-tasks/" + queued.taskId + "/stop", { method: "POST" });
    assert.equal(stopRunning.status, 200);
    assert.equal((await stopRunning.json()).outcome, "cancellation_requested");
    const storeAfterStop = new ExpertTaskStore(runtimeDb);
    assert.equal(storeAfterStop.cancellationRequested(activeClaim), true);
    storeAfterStop.fail(activeClaim, "TASK_CANCELLED");
    storeAfterStop.close();
    assert.equal((await fetch(base + "/admin/api/expert-tasks/" + queued.taskId, { method: "DELETE" })).status, 200);
    const queuedStop = await fetch(base + "/admin/api/expert-tasks/" + running.taskId + "/stop", { method: "POST" });
    assert.equal(queuedStop.status, 200);
    assert.equal((await queuedStop.json()).outcome, "cancelled");
    assert.equal((await fetch(base + "/admin/api/expert-tasks/" + running.taskId, { method: "DELETE" })).status, 200);
    assert.equal(
      (await fetch(base + "/admin/api/expert-tasks/" + running.taskId + "/stop", { method: "POST" })).status,
      404,
    );
    assert.equal((await fetch(base + "/admin/api/expert-tasks/not-a-uuid/stop", { method: "POST" })).status, 400);

    const workStore = new WorkOrchestrationStore(runtimeDb);
    const adminWork = workStore.createOrReuseWork({
      principalId: "team-a",
      scope: "org",
      idempotencyKey: "admin-work-list",
      sourceType: "admin-test",
      title: "Admin WorkItem",
      description: "inspect through admin work page",
      expertId: "ota",
      deploymentId: "ota-from-url",
      repositoryId: urlDeploymentBody.deployment.repositoryIds[0],
    });
    const rerunWork = workStore.createOrReuseWork({
      principalId: "team-a",
      scope: "org",
      idempotencyKey: "admin-work-rerun",
      sourceType: "admin-test",
      title: "Admin WorkItem rerun",
      description: "rerun planner on the same work item",
      expertId: "ota",
      deploymentId: "ota-from-url",
      repositoryId: urlDeploymentBody.deployment.repositoryIds[0],
    });
    // Keep the server's periodic DAG reconciler from racing the admin rerun
    // assertions on this otherwise-unclaimed sample WorkItem.
    workStore.transitionWork(rerunWork.workItemId, "team-a", "org", rerunWork.stateRevision, "blocked");
    workStore.close();

    const workListResponse = await fetch(base + "/admin/api/work-items?q=" + encodeURIComponent(adminWork.workItemId));
    assert.equal(workListResponse.status, 200);
    const workList = await workListResponse.json();
    assert.ok(workList.total >= 1);
    assert.ok(workList.items.some((item: { workItemId: string }) => item.workItemId === adminWork.workItemId));

    const workDetailBefore = await fetch(base + "/admin/api/work-items/" + adminWork.workItemId);
    assert.equal(workDetailBefore.status, 200);
    const workDetailBeforeBody = await workDetailBefore.json();
    assert.ok(["queued", "running"].includes(workDetailBeforeBody.work.status));
    assert.equal(workDetailBeforeBody.work.orchestrationEngine, "dynamic-dag");
    assert.ok(workDetailBeforeBody.attempts.length <= 1);
    assert.ok(workDetailBeforeBody.analytics);
    assert.equal(workDetailBeforeBody.analytics.semantics, "observed_only");
    assert.equal(workDetailBeforeBody.analytics.cost, null);
    assert.equal(typeof workDetailBeforeBody.analytics.retries, "number");
    assert.ok(workDetailBeforeBody.analytics.impact);
    const rerunDetail = await fetch(base + "/admin/api/work-items/" + rerunWork.workItemId);
    assert.equal(rerunDetail.status, 200);
    const rerunDetailBody = await rerunDetail.json();
    const invalidDeploymentRerun = await fetch(base + "/admin/api/work-items/" + rerunWork.workItemId + "/rerun", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expectedRevision: rerunDetailBody.work.stateRevision,
        reason: "test rerun",
        deploymentId: "missing-deployment",
      }),
    });
    assert.equal(invalidDeploymentRerun.status, 404);
    const rerunDetailAfterInvalidDeployment = await fetch(base + "/admin/api/work-items/" + rerunWork.workItemId);
    assert.equal(rerunDetailAfterInvalidDeployment.status, 200);
    const rerunDetailAfterInvalidDeploymentBody = await rerunDetailAfterInvalidDeployment.json();
    let rerunWorkRevision = rerunDetailAfterInvalidDeploymentBody.work.stateRevision;
    let rerunResponse: Response | null = null;
    let rerunResponseText = "";
    for (let retry = 0; retry < 3; retry++) {
      rerunResponse = await fetch(base + "/admin/api/work-items/" + rerunWork.workItemId + "/rerun", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedRevision: rerunWorkRevision,
          reason: "test rerun",
          deploymentId: "ota-from-url-alt",
        }),
      });
      rerunResponseText = await rerunResponse.clone().text();
      if (rerunResponse.status !== 409 || JSON.parse(rerunResponseText).error !== "STALE_WORK_REVISION") break;
      const latestWorkDetail = await fetch(base + "/admin/api/work-items/" + rerunWork.workItemId);
      rerunWorkRevision = (await latestWorkDetail.json()).work.stateRevision;
    }
    assert.ok(rerunResponse);
    assert.equal(rerunResponse.status, 200, rerunResponseText);
    const rerunResponseBody = JSON.parse(rerunResponseText);
    assert.equal(rerunResponseBody.work.workItemId, rerunWork.workItemId);
    assert.ok(
      rerunResponseBody.dag.replanRequests.some(
        (request: { deploymentId: string | null }) => request.deploymentId === "ota-from-url-alt",
      ),
    );
    assert.ok(
      rerunResponseBody.events.some((event: { eventType: string }) => event.eventType === "work.rerun_requested"),
    );
    const staleRerun = await fetch(base + "/admin/api/work-items/" + rerunWork.workItemId + "/rerun", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: rerunDetailBody.work.stateRevision, reason: "stale retry" }),
    });
    assert.equal(staleRerun.status, 409);

    const workReconcile = await fetch(base + "/admin/api/work-items/" + adminWork.workItemId + "/reconcile", {
      method: "POST",
    });
    assert.equal(workReconcile.status, 200);
    const reconciledWork = await workReconcile.json();
    assert.equal(reconciledWork.work.status, "running");
    assert.equal(reconciledWork.attempts.length, 1);
    assert.ok(reconciledWork.currentTask?.taskId);
    assert.equal(Array.isArray(reconciledWork.workspaces), true);
    assert.equal(Array.isArray(reconciledWork.events), true);
    assert.equal(Array.isArray(reconciledWork.turns), true);
    assert.ok(reconciledWork.workspace);
    assert.ok(reconciledWork.workspace.workspaceKey);
    assert.deepEqual(reconciledWork.verification.requiredEvidence, ["expert_result"]);
    assert.equal(Array.isArray(reconciledWork.verification.requiredSteps), true);
    assert.equal(Array.isArray(reconciledWork.verification.results), true);
    assert.deepEqual(reconciledWork.runtime, { requiredProfile: null, effectiveProfile: "claude-workspace-write" });
    assert.equal(reconciledWork.workspaceChangeSummary, null);
    assert.equal(Array.isArray(reconciledWork.reviews), true);
    assert.equal(Array.isArray(reconciledWork.approvals), true);
    assert.equal(reconciledWork.publication, null);
    assert.equal(reconciledWork.changeRequest, null);
    assert.ok(reconciledWork.dag);
    assert.ok(reconciledWork.dag.currentRevision >= 1);
    assert.equal(Array.isArray(reconciledWork.dag.revision.graph.nodes), true);
    assert.equal(Array.isArray(reconciledWork.dag.revision.graph.edges), true);
    assert.equal(Array.isArray(reconciledWork.dag.executions), true);
    assert.equal(Array.isArray(reconciledWork.dag.revisions), true);
    assert.equal(Array.isArray(reconciledWork.dag.replanRequests), true);
    assert.equal(Array.isArray(reconciledWork.dag.proposals), true);
    assert.equal(Array.isArray(reconciledWork.dag.decisions), true);
    assert.equal(Array.isArray(reconciledWork.dag.waits), true);
    assert.equal(Array.isArray(reconciledWork.dag.lateResults), true);
    assert.ok(reconciledWork.dag.requirementSnapshot);
    assert.equal(reconciledWork.dag.requirementSnapshot.revision, reconciledWork.work.currentRequirementRevision);
    const linkedTaskListResponse = await fetch(
      base + "/admin/api/expert-tasks?q=" + encodeURIComponent(reconciledWork.currentTask.taskId),
    );
    assert.equal(linkedTaskListResponse.status, 200);
    const linkedTaskList = await linkedTaskListResponse.json();
    const linkedTaskListRow = linkedTaskList.tasks.find(
      (item: { task_id: string }) => item.task_id === reconciledWork.currentTask.taskId,
    );
    assert.ok(linkedTaskListRow);
    assert.equal(linkedTaskListRow.work_item_id, adminWork.workItemId);
    assert.equal(linkedTaskListRow.work_status, reconciledWork.work.status);
    assert.equal(linkedTaskListRow.work_created_at, reconciledWork.work.createdAt);

    const linkedTaskResponse = await fetch(base + "/admin/api/expert-tasks/" + reconciledWork.currentTask.taskId);
    assert.equal(linkedTaskResponse.status, 200);
    const linkedTask = await linkedTaskResponse.json();
    assert.equal(linkedTask.task.work_item_id, adminWork.workItemId);
    assert.equal(linkedTask.work.workItemId, adminWork.workItemId);
    assert.equal(linkedTask.changeRequest, null);

    const reviewStore = new WorkOrchestrationStore(runtimeDb);
    const reviewWork = reviewStore.createOrReuseWork({
      principalId: "team-a",
      scope: "org",
      idempotencyKey: "admin-work-review",
      sourceType: "admin-test",
      title: "Admin review WorkItem",
      description: "review through admin work page",
      expertId: "ota",
      deploymentId: "ota-from-url",
      repositoryId: urlDeploymentBody.deployment.repositoryIds[0],
    });
    const legacyReviewDb = new DatabaseSync(runtimeDb);
    legacyReviewDb
      .prepare("UPDATE work_items SET orchestration_engine='legacy-single-node' WHERE work_item_id=?")
      .run(reviewWork.workItemId);
    legacyReviewDb.close();
    const reviewAttempt = reviewStore.createWorkAttempt(
      reviewWork.workItemId,
      "team-a",
      "org",
      reviewWork.stateRevision,
      { reason: "initial", expertId: "ota", deploymentId: "ota-from-url", deploymentConfigVersion: 1 },
    );
    let reviewCurrent = reviewStore.getWork(reviewWork.workItemId, "team-a", "org");
    const reviewSubject = "f".repeat(40);
    reviewCurrent = reviewStore.setCurrentSubjectRevision(
      reviewWork.workItemId,
      "team-a",
      "org",
      reviewCurrent.stateRevision,
      reviewSubject,
    );
    reviewStore.recordEvidence(reviewWork.workItemId, "team-a", "org", {
      workAttemptId: reviewAttempt.workAttemptId,
      type: "expert_result",
      status: "passed",
      source: "worker_verified",
      subjectRevision: reviewSubject,
      environmentIdentity: "worker:admin-test",
      verifierIdentity: "team-skill-hub-test@1",
    });
    reviewCurrent = reviewStore.finishWorkAttempt(
      reviewWork.workItemId,
      reviewAttempt.workAttemptId,
      "team-a",
      "org",
      reviewCurrent.stateRevision,
      "succeeded",
      "waiting_review",
    );
    reviewStore.close();

    const reviewResponse = await fetch(base + "/admin/api/work-items/" + reviewWork.workItemId + "/review", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expectedRevision: reviewCurrent.stateRevision,
        subjectRevision: reviewSubject,
        decision: "accepted",
        reason: "admin accepted",
      }),
    });
    assert.equal(reviewResponse.status, 200);
    const reviewedWork = await reviewResponse.json();
    assert.equal(reviewedWork.work.status, "completed");
    assert.equal(reviewedWork.reviews.length, 1);
    assert.equal(reviewedWork.reviews[0].decision, "accepted");
    assert.equal(reviewedWork.reviews[0].actorPrincipalId, "admin-http");

    const reviewAuditStore = new WorkOrchestrationStore(runtimeDb);
    const adminReviewEvent = reviewAuditStore
      .listEvents(reviewWork.workItemId)
      .events.find((event) => event.eventType === "review.decided");
    assert.ok(adminReviewEvent);
    assert.equal(adminReviewEvent.actorKind, "unknown");
    assert.equal(adminReviewEvent.actorId, "admin-http");
    assert.equal(adminReviewEvent.actorSource, "development");
    reviewAuditStore.close();

    const blockedStore = new WorkOrchestrationStore(runtimeDb);
    const latestAdminWork = blockedStore.getWork(adminWork.workItemId, "team-a", "org");
    const blockedAdminWork = blockedStore.blockWork(
      adminWork.workItemId,
      "team-a",
      "org",
      latestAdminWork.stateRevision,
      "operator_input",
      "ADMIN_RESUME_TEST",
      Date.now(),
      { resumeCondition: "manual", blockedByType: "operator", blockedByRef: "admin" },
    );
    assert.equal(blockedAdminWork.status, "blocked");
    assert.equal(blockedAdminWork.activeWorkAttemptId, null);
    assert.equal(blockedStore.getActiveAttempt(adminWork.workItemId), null);
    assert.equal(blockedStore.listAttempts(adminWork.workItemId).at(-1)?.status, "failed");
    blockedStore.close();

    const workResume = await fetch(base + "/admin/api/work-items/" + adminWork.workItemId + "/resume", {
      method: "POST",
    });
    assert.equal(workResume.status, 200);
    const resumedAdminWork = await workResume.json();
    assert.equal(resumedAdminWork.work.status, "queued");
    assert.equal(resumedAdminWork.work.activeWorkAttemptId, null);
    assert.equal(resumedAdminWork.work.blockedReason, null);

    const workCancel = await fetch(base + "/admin/api/work-items/" + adminWork.workItemId + "/cancel", {
      method: "POST",
    });
    assert.equal(workCancel.status, 200);
    const cancelledWork = await workCancel.json();
    assert.equal(cancelledWork.work.status, "cancelled");

    assert.equal((await fetch(base + "/admin/api/work-items/not-a-uuid")).status, 400);
    const store = new ExpertStore(runtimeDb);
    try {
      assert.deepEqual(
        store.listDefinitions().map((item) => item.id),
        ["code-review", "ota"],
      );
      assert.equal(store.getDefinition("ota").modelConfig?.providerId, "bst");
      assert.equal(store.getDeployment("ota-product-a").active, false);
      assert.equal(store.getDeployment("ota-from-url").repositories?.[0]?.branch, "main");
    } finally {
      store.close();
    }

    const blockedDefinitionDelete = await fetch(base + "/admin/api/expert-config/definitions/ota", {
      method: "DELETE",
    });
    assert.equal(blockedDefinitionDelete.status, 409);
    assert.equal((await blockedDefinitionDelete.json()).error, "EXPERT_IN_USE");

    const deletedLegacyDeployment = await fetch(base + "/admin/api/expert-config/deployments/ota-product-a", {
      method: "DELETE",
    });
    assert.equal(deletedLegacyDeployment.status, 200);
    assert.equal((await deletedLegacyDeployment.json()).deleted, true);
    assert.equal(
      (await fetch(base + "/admin/api/expert-config/deployments/ota-product-a", { method: "DELETE" })).status,
      404,
    );

    const deletedUrlDeployment = await fetch(base + "/admin/api/expert-config/deployments/ota-from-url", {
      method: "DELETE",
    });
    assert.equal(deletedUrlDeployment.status, 200);
    const deletedAlternateRerunDeployment = await fetch(
      base + "/admin/api/expert-config/deployments/ota-from-url-alt",
      {
        method: "DELETE",
      },
    );
    assert.equal(deletedAlternateRerunDeployment.status, 200);
    const deletedMigratedLegacyDeployment = await fetch(base + "/admin/api/expert-config/deployments/msgbx-worker-01", {
      method: "DELETE",
    });
    assert.equal(deletedMigratedLegacyDeployment.status, 200);

    const deletedScopedDeployment = await fetch(base + "/admin/api/expert-config/deployments/scoped-deployment", {
      method: "DELETE",
    });
    assert.equal(deletedScopedDeployment.status, 200);
    const deletedDefinition = await fetch(base + "/admin/api/expert-config/definitions/ota", { method: "DELETE" });
    assert.equal(deletedDefinition.status, 200);
    assert.equal((await deletedDefinition.json()).deleted, true);
    assert.equal((await fetch(base + "/admin/api/expert-config/definitions/ota", { method: "DELETE" })).status, 404);
  } finally {
    await app.close();
    search.close();
    await rm(root, { recursive: true, force: true });
    for (const key of envKeys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

// Task detail must expose the persisted client/session identity to operators.
test("expert task detail UI displays persisted source session and client", () => {
  assert.match(ADMIN_EXPERTS_HTML, /Publication/);
  assert.match(ADMIN_EXPERTS_HTML, /workPublication/);
  assert.match(ADMIN_EXPERTS_HTML, /workChangeRequest/);
  assert.match(ADMIN_EXPERTS_HTML, /taskChangeRequest/);
  assert.match(ADMIN_EXPERTS_HTML, /renderChangeRequest/);
  assert.match(ADMIN_EXPERTS_HTML, /GitHub PR/);
  assert.match(ADMIN_EXPERTS_HTML, /GitLab MR/);
  assert.match(ADMIN_EXPERTS_HTML, /source_session_id/);
  assert.match(ADMIN_EXPERTS_HTML, /source_client/);
});
