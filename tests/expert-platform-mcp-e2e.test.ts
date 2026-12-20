import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SkillHubApplicationService } from "../src/application.js";
import { LoggingEventSink } from "../src/events.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { startExpertHubRuntimeFromEnv } from "../src/expert-platform/hub-runtime.js";
import { ExpertWorkerClient } from "../src/expert-platform/grpc-transport.js";
import { PersistentWorkerRegistry } from "../src/expert-platform/persistent-worker-registry.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { runRemoteWorkerOnce } from "../src/expert-platform/remote-worker.js";
import { MemoryRegistryStore } from "../src/registry.js";
import { LocalRepositoryProvider } from "../src/repository.js";
import { SearchRoutingStrategy, SqliteFtsSearchBackend } from "../src/search.js";
import { ApiKeyAuthenticationProvider, StaticRolePermissionProvider } from "../src/security.js";
import type { AppConfig } from "../src/types.js";
import type { startServer as StartServer } from "../src/server.js";

interface McpResponse {
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    tools?: Array<{
      name: string;
      description?: string;
      inputSchema?: { properties?: Record<string, unknown>; required?: string[] };
    }>;
  };
  error?: { message?: string };
}

async function callMcp(
  url: string,
  apiKey: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
  executionToken?: string,
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-skill-hub-api-key": apiKey,
      "x-skill-hub-client": "codex",
      ...(executionToken ? { "x-skill-hub-execution-token": executionToken } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  const rpc = JSON.parse(dataLine ? dataLine.slice(6) : body) as McpResponse;
  if (rpc.error) throw new Error(rpc.error.message ?? "MCP_REQUEST_FAILED");
  const content = rpc.result?.content?.find((item) => item.type === "text")?.text;
  if (!content || rpc.result?.isError) throw new Error(content ?? "MCP_TOOL_FAILED");
  return JSON.parse(content) as Record<string, unknown>;
}

async function listMcpTools(
  url: string,
  apiKey: string,
): Promise<NonNullable<NonNullable<McpResponse["result"]>["tools"]>> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-skill-hub-api-key": apiKey,
      "x-skill-hub-client": "codex",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list", params: {} }),
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  const rpc = JSON.parse(dataLine ? dataLine.slice(6) : body) as McpResponse;
  if (rpc.error) throw new Error(rpc.error.message ?? "MCP_REQUEST_FAILED");
  assert.ok(rpc.result?.tools, "MCP tools/list should return the registered tools");
  return rpc.result.tools;
}

test("MCP routes an OTA task through the persisted Expert, gRPC Worker and result tools", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "expert-mcp-e2e-"));
  const runtimeDb = path.join(root, "expert-runtime.sqlite");
  const workerDb = path.join(root, "expert-workers.sqlite");
  const dataDir = path.join(root, "app-data");
  const previousRuntimeDb = process.env.EXPERT_RUNTIME_DB;
  process.env.EXPERT_RUNTIME_DB = runtimeDb;

  const search = new SqliteFtsSearchBackend();
  let app: Awaited<ReturnType<typeof StartServer>> | undefined;
  let hub: Awaited<ReturnType<typeof startExpertHubRuntimeFromEnv>> = null;
  let workerClient: ExpertWorkerClient | undefined;
  let tasks: ExpertTaskStore | undefined;
  let experts: ExpertStore | undefined;
  let workers: PersistentWorkerRegistry | undefined;

  try {
    // Import only after setting EXPERT_RUNTIME_DB: the MCP module opens its persistent stores at module load.
    const { startServer } = await import("../src/server.js");
    const apiKey = "expert-mcp-e2e-key";
    const teamSkillRoot = path.join(root, "team-skills");
    const sharedSkillDir = path.join(teamSkillRoot, "shared", "diagnostics");
    mkdirSync(sharedSkillDir, { recursive: true });
    writeFileSync(
      path.join(sharedSkillDir, "SKILL.md"),
      `---
schema_version: 1
name: shared-diagnostics
version: 1.0.0
description: Shared diagnostics and recovery workflow.
metadata:
  audience: [developer]
  domain: [diagnostics]
  category: [troubleshooting]
  keywords: [shared, diagnostics, recovery]
  visibility: [internal]
  maturity: stable
  owner: platform-team
  priority: 80
  depends_on: []
  compatibility:
    codex: true
---
# Shared diagnostics
`,
      "utf8",
    );
    const auth = new ApiKeyAuthenticationProvider({
      [apiKey]: { id: "ota-test-client", roles: ["developer", "internal"], tenantId: "rd" },
      "other-expert-test-key": { id: "other-client", roles: ["developer", "internal"], tenantId: "rd" },
      "worker-readonly-test-key": { id: "mcp-worker-only", roles: ["worker-mcp-readonly"], tenantId: "rd" },
    });
    const config: AppConfig = {
      host: "127.0.0.1",
      port: 0,
      dataDir,
      defaultRoles: [],
      authentication: { mode: "api-key", apiKeys: {} },
      repositories: [
        {
          id: "team-skills",
          name: "Team Skills",
          provider: "local",
          gitAuth: { type: "none" },
          webhookAliases: [],
          path: teamSkillRoot,
          enabled: true,
          audience: ["developer"],
          visibility: ["internal"],
          pollingIntervalSeconds: 0,
          readRoles: ["developer", "internal", "worker-mcp-readonly"],
          syncRoles: ["developer"],
        },
      ],
    };
    const service = new SkillHubApplicationService(
      config,
      [new LocalRepositoryProvider()],
      new MemoryRegistryStore(),
      search,
      new SearchRoutingStrategy(search),
      auth,
      new StaticRolePermissionProvider(),
      [],
      new LoggingEventSink(),
    );
    await service.initialize();
    app = await startServer(config, service);
    const httpAddress = app.server.address();
    assert.ok(httpAddress && typeof httpAddress !== "string");
    const mcpUrl = `http://127.0.0.1:${httpAddress.port}/mcp`;

    const listedTools = await listMcpTools(mcpUrl, apiKey);
    const readonlyTools = await listMcpTools(mcpUrl, "worker-readonly-test-key");
    assert.ok(readonlyTools.some((item) => item.name === "search_skills"));
    assert.ok(readonlyTools.some((item) => item.name === "search_knowledge"));
    assert.ok(readonlyTools.some((item) => item.name === "discover"));
    assert.ok(readonlyTools.some((item) => item.name === "get_server_info"));
    assert.ok(readonlyTools.some((item) => item.name === "consult_expert"));
    assert.ok(readonlyTools.some((item) => item.name === "recall_expert"));
    await assert.rejects(
      () =>
        callMcp(mcpUrl, "worker-readonly-test-key", 985, "consult_expert", {
          expertId: "ota",
          question: "Please give a second opinion.",
        }),
      /COLLABORATION_CONTEXT_REQUIRED/,
    );
    await assert.rejects(
      () =>
        callMcp(mcpUrl, apiKey, 986, "consult_expert", {
          expertId: "ota",
          question: "Please give a second opinion.",
        }),
      /MCP_TOOL_FORBIDDEN_FOR_PRINCIPAL/,
    );
    for (const name of [
      "discover",
      "list_skills",
      "search_skills",
      "resolve_skill",
      "list_knowledge_sources",
      "search_knowledge",
    ]) {
      const tool = readonlyTools.find((item) => item.name === name);
      assert.ok(tool, `${name} should be listed`);
      assert.equal(
        Object.prototype.hasOwnProperty.call(tool.inputSchema?.properties ?? {}, "repositories"),
        false,
        `${name} must not expose repository narrowing on the default search path`,
      );
    }
    const scopedDiscover = readonlyTools.find((item) => item.name === "discover_scoped");
    assert.ok(scopedDiscover, "explicit repository narrowing should use discover_scoped");
    assert.ok(scopedDiscover.inputSchema?.required?.includes("repositories"));
    assert.match(
      readonlyTools.find((item) => item.name === "list_skill_repositories")?.description ?? "",
      /not.*(?:preflight|prerequisite)|only.*explicit/i,
    );
    const legacyDiscover = await callMcp(mcpUrl, apiKey, 981, "discover", {
      query: "shared diagnostics recovery",
      repositories: ["agent-guessed-wrong-repository"],
    });
    assert.equal((legacyDiscover.skills as Array<{ name: string }>)[0]?.name, "shared-diagnostics");
    const legacySkillSearch = await callMcp(mcpUrl, apiKey, 982, "search_skills", {
      query: "shared diagnostics recovery",
      repositories: ["agent-guessed-wrong-repository"],
    });
    assert.equal((legacySkillSearch.results as Array<{ name: string }>)[0]?.name, "shared-diagnostics");

    const explicitlyScoped = await callMcp(mcpUrl, apiKey, 983, "discover_scoped", {
      query: "shared diagnostics recovery",
      repositories: ["team-skills"],
    });
    assert.equal((explicitlyScoped.skills as Array<{ name: string }>)[0]?.name, "shared-diagnostics");
    await assert.rejects(
      () =>
        callMcp(mcpUrl, apiKey, 984, "discover_scoped", {
          query: "shared diagnostics recovery",
          repositories: ["agent-guessed-wrong-repository"],
        }),
      /REPOSITORY_SCOPE_NOT_VISIBLE:agent-guessed-wrong-repository/,
    );
    // Tool discovery is no longer a hard-coded permission boundary. The credential principal and
    // each application handler decide whether an invocation is authorized.
    assert.ok(readonlyTools.some((item) => item.name === "submit_expert_task"));
    assert.ok(readonlyTools.some((item) => item.name === "submit_knowledge_candidate"));
    assert.deepEqual(
      readonlyTools.map((item) => item.name).sort(),
      listedTools.map((item) => item.name).sort(),
      "tools/list should describe the MCP surface; authorization happens when tools execute",
    );
    const readonlySearch = await callMcp(mcpUrl, "worker-readonly-test-key", 987, "search_skills", {
      query: "ota upgrade",
    });
    assert.ok(Array.isArray(readonlySearch.results));
    const readonlyKnowledge = await callMcp(mcpUrl, "worker-readonly-test-key", 988, "search_knowledge", {
      query: "firmware",
    });
    assert.ok(Array.isArray(readonlyKnowledge.results));
    await assert.rejects(
      () =>
        callMcp(mcpUrl, "worker-readonly-test-key", 989, "submit_knowledge_candidate", {
          spec_version: 1,
          title: "should be blocked",
          content: "readonly principal must not write",
        }),
      /MCP_TOOL_FORBIDDEN_FOR_PRINCIPAL/,
    );
    const catalogDescription = listedTools.find((tool) => tool.name === "list_available_experts")?.description ?? "";
    assert.ok(listedTools.some((tool) => tool.name === "submit_expert_task"));
    assert.ok(listedTools.some((tool) => tool.name === "submit_expert_task_auto"));
    assert.ok(listedTools.some((tool) => tool.name === "submit_work"));
    const submitDescription = listedTools.find((tool) => tool.name === "submit_expert_task")?.description ?? "";
    const submitAutoDescription =
      listedTools.find((tool) => tool.name === "submit_expert_task_auto")?.description ?? "";
    const submitWorkDescription = listedTools.find((tool) => tool.name === "submit_work")?.description ?? "";
    assert.match(catalogDescription, /submit_work/i);
    assert.match(catalogDescription, /routingMode=explicit/i);
    assert.match(catalogDescription, /deprecated compatibility/i);
    for (const description of [submitDescription, submitAutoDescription]) {
      assert.match(description, /DEPRECATED compatibility-only/i);
      assert.match(description, /submit_work/i);
    }
    assert.match(submitWorkDescription, /PRIMARY submission tool/i);
    assert.match(submitWorkDescription, /submit_expert_task/i);
    assert.match(submitWorkDescription, /automatic and explicit routing/i);
    experts = new ExpertStore(runtimeDb);
    experts.putDefinition({
      id: "ota",
      displayName: "OTA Expert",
      capabilities: ["ota"],
      keywords: ["upgrade", "rollback", "firmware"],
      active: true,
    });
    experts.putDefinition({
      id: "yocto",
      displayName: "Yocto Expert",
      capabilities: ["yocto"],
      keywords: ["bitbake", "recipe"],
      active: true,
    });
    experts.putDeployment({
      id: "ota-default",
      expertId: "ota",
      repositoryIds: ["ota-repo"],
      repositories: [],
      principals: ["ota-test-client"],
      runtimeProfile: "codex-readonly",
      active: true,
    });
    experts.putDeployment({
      id: "yocto-private",
      expertId: "yocto",
      repositoryIds: ["yocto-repo"],
      repositories: [],
      principals: ["another-client"],
      runtimeProfile: "codex-readonly",
      active: true,
    });
    experts.close();
    experts = undefined;

    workers = new PersistentWorkerRegistry(workerDb);
    workers.enroll("ota-worker", ["ota"]);
    workers.approve("ota-worker");
    const credential = workers.issueCredential("ota-worker");
    workers.close();
    workers = undefined;

    hub = await startExpertHubRuntimeFromEnv({
      EXPERT_RUNTIME_DB: runtimeDb,
      EXPERT_WORKER_REGISTRY_DB: workerDb,
      EXPERT_GRPC_ADDRESS: "127.0.0.1:0",
    });
    assert.ok(hub);

    tasks = new ExpertTaskStore(runtimeDb);
    const collaborationParent = tasks.submit({
      principalId: "ota-test-client",
      scope: "rd",
      idempotencyKey: "dag:mcp-collaboration-source",
      sourceClient: "work_dag",
      workItemId: "work-mcp-collaboration",
      workAttemptId: "attempt-mcp-collaboration",
      workflowId: "workflow-mcp-collaboration",
      workflowVersion: 1,
      problem: "parent node",
      expertId: "ota",
    });
    const collaborationParentClaim = tasks.claim("ota-worker", Date.now(), 60_000)!;
    assert.equal(collaborationParentClaim.taskId, collaborationParent.taskId);
    const collaborationChild = tasks.submit({
      principalId: "ota-test-client",
      scope: "rd",
      idempotencyKey: "collaboration:mcp-child",
      sourceClient: "work_dag_collaboration",
      problem: "read-only second opinion",
      expertId: "ota",
      executionKind: "agent",
      executionWorkspaceAccess: "read-only",
      excludedWorkerId: "ota-worker",
    });
    const collaborationChildClaim = tasks.claim("other-worker", Date.now() + 1, 60_000)!;
    assert.equal(collaborationChildClaim.taskId, collaborationChild.taskId);
    tasks.recordCollaborationLink({
      parentTaskId: collaborationParent.taskId,
      parentRunId: collaborationParentClaim.runId,
      parentNodeExecutionId: "node-execution-mcp-collaboration",
      workItemId: "work-mcp-collaboration",
      workAttemptId: "attempt-mcp-collaboration",
      childTaskId: collaborationChild.taskId,
      mode: "recall",
      expertId: "ota",
      requestDigest: "c".repeat(64),
    });
    tasks.complete(collaborationChildClaim, "second opinion result", Date.now() + 2);
    const collaborationResult = await callMcp(
      mcpUrl,
      "worker-readonly-test-key",
      985,
      "get_expert_task_result",
      { taskId: collaborationChild.taskId },
      collaborationParentClaim.collaborationToken,
    );
    assert.equal(collaborationResult.result, "second opinion result");
    await assert.rejects(
      () =>
        callMcp(mcpUrl, "worker-readonly-test-key", 986, "get_expert_task_result", {
          taskId: collaborationChild.taskId,
        }),
      /TASK_NOT_FOUND_OR_FORBIDDEN/,
    );
    tasks.complete(collaborationParentClaim, "parent complete");
    const unauthorizedExpertTask = tasks.submit({
      principalId: "ota-test-client",
      scope: "rd",
      idempotencyKey: "wrong-expert",
      problem: "Inspect Yocto recipe build failure",
      expertId: "yocto",
      repositoryId: "yocto-repo",
      selectionMode: "explicit",
      schemaVersion: 1,
    });

    workerClient = new ExpertWorkerClient(hub.address, {
      workerId: "ota-worker",
      credential,
    });
    await assert.rejects(
      () => workerClient!.claimTask("ota-worker", "yocto", "ota"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /WORKER_EXPERT_CAPABILITY_MISMATCH/);
        const serviceError = error as Error & { metadata?: { get(key: string): unknown[] } };
        assert.equal(serviceError.metadata?.get("x-expert-error-code")[0], "WORKER_EXPERT_CAPABILITY_MISMATCH");
        assert.match(
          Buffer.from(serviceError.metadata?.get("x-expert-error-hint-bin")[0] as Buffer).toString("utf8"),
          /Expert 配置的 capabilities 不包含该 Worker 的 EXPERT_CAPABILITY/,
        );
        return true;
      },
    );
    assert.equal(tasks.get(unauthorizedExpertTask.taskId, "ota-test-client", "rd").status, "queued");

    const catalog = await callMcp(mcpUrl, apiKey, 4, "list_available_experts", {});
    const availableExperts = catalog.experts as Array<{
      expertId: string;
      displayName: string;
      repositoryIds: string[];
    }>;
    assert.deepEqual(
      availableExperts.map((expert) => expert.expertId),
      ["ota"],
    );
    assert.equal(availableExperts[0]?.displayName, "OTA Expert");
    assert.deepEqual(availableExperts[0]?.repositoryIds, ["ota-repo"]);

    const submitted = await callMcp(mcpUrl, apiKey, 1, "submit_expert_task", {
      problem: "Investigate OTA firmware upgrade rollback failure after power loss",
      idempotencyKey: "ota-power-loss-e2e",
      selectionMode: "auto",
      repositoryId: "ota-repo",
    });
    assert.equal(submitted.expertId, "ota");
    assert.equal(submitted.selectionMode, "auto");
    assert.equal(submitted.repositoryId, "ota-repo");
    const taskId = String(submitted.taskId);
    assert.match(taskId, /^[0-9a-f-]{36}$/i);

    assert.ok(listedTools.some((tool) => tool.name === "get_expert_task_events"));
    assert.ok(listedTools.some((tool) => tool.name === "wait_expert_task"));
    assert.ok(listedTools.some((tool) => tool.name === "submit_expert_task_feedback"));
    const initial = await callMcp(mcpUrl, apiKey, 40, "get_expert_task_events", { taskId });
    assert.equal(initial.status, "queued");
    assert.ok(Array.isArray(initial.events));
    let observedWorkerActivity = false;
    // Explicit signed clientSessionId bridges HTTP MCP clients that omit session headers.
    const perConversationId = "eac7bfb7-4dfa-46a3-ab19-f283991f9161";
    const duplicateProblem = "Inspect OTA recovery state machine without modifying files";
    const proof = (session: string, key: string) => {
      const stamp = String(Date.now());
      const hash = createHmac("sha256", apiKey)
        .update(`team-skill-hub/client-session/v1\n${session}\n${key}\n${stamp}`)
        .digest("hex");
      return `${stamp}.${hash}`;
    };
    const sourceRequestId = "srq_" + "d".repeat(64);
    const sourceRequestSessionId = "9c4d43d0-7bd4-4a72-9e6b-b47dce6eec2f";
    const sourceRequestProof = (session: string, requestId: string, key: string) => {
      const stamp = String(Date.now());
      const hash = createHmac("sha256", apiKey)
        .update(`team-skill-hub/client-session/v2\n${session}\n${requestId}\n${key}\n${stamp}`)
        .digest("hex");
      return `${stamp}.${hash}`;
    };
    const sourceRequestFirst = await callMcp(mcpUrl, apiKey, 50, "submit_expert_task_auto", {
      problem: "OTA locate pipe writer ring full logging branch",
      idempotencyKey: "source-request-first",
      clientSessionId: sourceRequestSessionId,
      sourceRequestId,
      clientSessionProof: sourceRequestProof(sourceRequestSessionId, sourceRequestId, "source-request-first"),
    });
    const sourceRequestReplay = await callMcp(mcpUrl, apiKey, 49, "submit_expert_task_auto", {
      problem: "completely rephrased words with no expert routing keywords",
      idempotencyKey: "source-request-rephrased",
      clientSessionId: sourceRequestSessionId,
      sourceRequestId,
      clientSessionProof: sourceRequestProof(sourceRequestSessionId, sourceRequestId, "source-request-rephrased"),
    });
    assert.equal(sourceRequestReplay.taskId, sourceRequestFirst.taskId);
    assert.equal(sourceRequestReplay.reusedExistingTask, true);
    assert.equal(sourceRequestReplay.deduplicationReason, "same_source_request");
    assert.equal(
      tasks!.get(String(sourceRequestFirst.taskId), "ota-test-client", "rd").sourceRequestId,
      sourceRequestId,
    );

    const firstOfSession = await callMcp(mcpUrl, apiKey, 51, "submit_expert_task_auto", {
      problem: duplicateProblem,
      idempotencyKey: "same-session-first",
      clientSessionId: perConversationId,
      clientSessionProof: proof(perConversationId, "same-session-first"),
    });
    const secondOfSession = await callMcp(mcpUrl, apiKey, 52, "submit_expert_task_auto", {
      problem: duplicateProblem,
      idempotencyKey: "same-session-second",
      clientSessionId: perConversationId,
      clientSessionProof: proof(perConversationId, "same-session-second"),
    });
    assert.equal(firstOfSession.reusedExistingTask, false);
    assert.equal(firstOfSession.activeSessionTaskId, firstOfSession.taskId);
    assert.equal(secondOfSession.taskId, firstOfSession.taskId, "same active task must reuse taskId");
    assert.equal(secondOfSession.reusedExistingTask, true);
    assert.equal(secondOfSession.deduplicationReason, "same_active_session_task");
    assert.equal(secondOfSession.activeSessionTaskId, firstOfSession.taskId);
    assert.equal(tasks!.get(String(firstOfSession.taskId), "ota-test-client", "rd").sourceSessionId, perConversationId);
    const differentTaskSameSession = await callMcp(mcpUrl, apiKey, 55, "submit_expert_task_auto", {
      problem: "Inspect a separate OTA rollback timeout issue",
      idempotencyKey: "same-session-distinct-task",
      clientSessionId: perConversationId,
      clientSessionProof: proof(perConversationId, "same-session-distinct-task"),
    });
    assert.notEqual(differentTaskSameSession.taskId, firstOfSession.taskId);
    assert.equal(differentTaskSameSession.reusedExistingTask, false);
    assert.equal(differentTaskSameSession.activeSessionTaskId, firstOfSession.taskId);
    assert.equal(differentTaskSameSession.activeSessionTaskStatus, "queued");
    const separateSession = await callMcp(mcpUrl, apiKey, 53, "submit_expert_task_auto", {
      problem: duplicateProblem,
      idempotencyKey: "other-session-first",
      clientSessionId: "8c03e269-183b-449a-b975-e16bdf1add11",
      clientSessionProof: proof("8c03e269-183b-449a-b975-e16bdf1add11", "other-session-first"),
    });
    assert.notEqual(separateSession.taskId, firstOfSession.taskId, "different conversations must remain independent");
    assert.equal(separateSession.activeSessionTaskId, separateSession.taskId);
    const spoofed = await callMcp(mcpUrl, apiKey, 60, "submit_expert_task_auto", {
      problem: duplicateProblem,
      idempotencyKey: "unverified-forged-session",
      clientSessionId: perConversationId,
    });
    assert.notEqual(spoofed.taskId, firstOfSession.taskId, "unverified model UUID must not deduplicate");
    assert.equal(spoofed.activeSessionTaskId, undefined);
    assert.equal(tasks!.get(String(spoofed.taskId), "ota-test-client", "rd").sourceSessionId, null);
    const noSession = await callMcp(mcpUrl, apiKey, 54, "submit_expert_task_auto", {
      problem: duplicateProblem,
      idempotencyKey: "without-session-first",
    });
    assert.notEqual(noSession.taskId, firstOfSession.taskId, "missing session must not cross-dedup");
    assert.equal(noSession.activeSessionTaskId, undefined);
    // Do not leave additional queue entries running; the main assertion concerns pending tasks.
    for (const pending of [
      sourceRequestFirst,
      firstOfSession,
      differentTaskSameSession,
      separateSession,
      spoofed,
      noSession,
    ]) {
      tasks!.cancel(String(pending.taskId), "ota-test-client", "rd");
    }

    const claimed = await runRemoteWorkerOnce(
      workerClient,
      "ota-worker",
      "ota",
      async (claim) => {
        assert.equal(claim.taskId, taskId);
        await workerClient!.reportTaskStage(claim, "tool.activity", "", { sequence: 1, tool: "Read", count: 2 });
        const progress = await callMcp(mcpUrl, apiKey, 41, "get_expert_task_events", { taskId, afterEventId: 0 });
        const events = progress.events as Array<{ type: string; tool: string | null; count: number | null }>;
        observedWorkerActivity = events.some(
          (event) => event.type === "tool.activity" && event.tool === "Read" && event.count === 2,
        );
        const waited = await callMcp(mcpUrl, apiKey, 42, "wait_expert_task", { taskId, waitMs: 1000 });
        assert.equal(waited.status, "running");
        assert.ok((waited.events as unknown[]).length > 0);
        return "Read-only OTA analysis: the task was routed to the OTA expert and completed by the remote worker.";
      },
      { expertId: "ota", heartbeatMs: 1000 },
    );
    assert.equal(claimed, true);
    assert.equal(observedWorkerActivity, true);

    const status = await callMcp(mcpUrl, apiKey, 2, "get_expert_task_status", { taskId });
    assert.equal(status.status, "succeeded");
    assert.equal(status.expertId, "ota");
    const result = await callMcp(mcpUrl, apiKey, 3, "get_expert_task_result", { taskId });
    assert.match(String(result.result), /Read-only OTA analysis/);
    assert.equal((result.feedbackGuidance as any)?.tool, "submit_expert_task_feedback");
    assert.equal(result.feedback, null);
    const feedback = await callMcp(mcpUrl, apiKey, 61, "submit_expert_task_feedback", {
      taskId,
      disposition: "partially_adopted",
      reason: "需要补验证",
      needsRework: true,
    });
    assert.deepEqual(feedback.feedback, {
      taskId,
      disposition: "partially_adopted",
      reason: "需要补验证",
      needsRework: true,
      updatedAt: (feedback.feedback as any).updatedAt,
    });
    assert.equal(typeof (feedback.feedback as any).updatedAt, "number");
    const reviewedResult = await callMcp(mcpUrl, apiKey, 62, "get_expert_task_result", { taskId });
    assert.equal(reviewedResult.feedbackGuidance, undefined);
    assert.equal((reviewedResult.feedback as any)?.disposition, "partially_adopted");
    await assert.rejects(
      () =>
        callMcp(mcpUrl, "other-expert-test-key", 63, "submit_expert_task_feedback", {
          taskId,
          disposition: "adopted",
        }),
      /TASK_NOT_FOUND_OR_FORBIDDEN/,
    );
    await assert.rejects(
      () =>
        callMcp(mcpUrl, apiKey, 64, "submit_expert_task_feedback", {
          taskId: unauthorizedExpertTask.taskId,
          disposition: "not_adopted",
        }),
      /TASK_FEEDBACK_NOT_ALLOWED/,
    );

    const explicit = await callMcp(mcpUrl, apiKey, 5, "submit_expert_task", {
      problem: "Review the OTA upgrade state machine after an interrupted firmware write",
      idempotencyKey: "ota-explicit-e2e",
      expertId: "ota",
      repositoryId: "ota-repo",
    });
    assert.equal(explicit.expertId, "ota");
    assert.equal(explicit.selectionMode, "explicit");
    assert.equal(explicit.repositoryId, "ota-repo");
    const explicitTaskId = String(explicit.taskId);
    // Exercise a real in-flight MCP progress-token request over HTTP/SSE.
    const notifiedProgress = fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-skill-hub-api-key": apiKey,
        "x-skill-hub-client": "claude-code",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 79,
        method: "tools/call",
        params: {
          name: "wait_expert_task",
          arguments: { taskId: explicitTaskId, waitMs: 8000, limit: 50 },
          _meta: { progressToken: "progress-expert-e2e" },
        },
      }),
    }).then(async (response) => {
      assert.equal(response.status, 200);
      return await response.text();
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(
      await runRemoteWorkerOnce(
        workerClient,
        "ota-worker",
        "ota",
        async (claim) => {
          assert.equal(claim.taskId, explicitTaskId);
          await workerClient!.reportTaskStage(claim, "tool.activity", "", { sequence: 1, tool: "Grep", count: 1 });
          await new Promise((resolve) => setTimeout(resolve, 1100));
          await workerClient!.reportTaskStage(claim, "tool.activity", "", { sequence: 2, tool: "Read", count: 3 });
          return "Explicit OTA analysis completed.";
        },
        { expertId: "ota", heartbeatMs: 1000 },
      ),
      true,
    );
    const notifications = await notifiedProgress;
    assert.match(notifications, /notifications\/progress/);
    assert.match(notifications, /progress-expert-e2e/);
    const explicitStatus = await callMcp(mcpUrl, apiKey, 6, "get_expert_task_status", {
      taskId: explicitTaskId,
    });
    assert.equal(explicitStatus.status, "succeeded");
    assert.equal(explicitStatus.selectionMode, "explicit");
    const explicitResult = await callMcp(mcpUrl, apiKey, 7, "get_expert_task_result", {
      taskId: explicitTaskId,
    });
    assert.match(String(explicitResult.result), /Explicit OTA analysis completed/);

    const autoDelegated = await callMcp(mcpUrl, apiKey, 31, "submit_expert_task_auto", {
      problem: "Inspect OTA rollback source code, without any modifications",
      idempotencyKey: "auto-tool-no-expert-id",
    });
    assert.equal(autoDelegated.expertId, "ota");
    assert.equal(autoDelegated.selectionMode, "auto");
    assert.equal(autoDelegated.repositoryId, null); // legacy repository ID requires explicit selection
  } finally {
    workerClient?.close();
    await hub?.close();
    await app?.close();
    tasks?.close();
    experts?.close();
    workers?.close();
    search.close();
    if (previousRuntimeDb === undefined) delete process.env.EXPERT_RUNTIME_DB;
    else process.env.EXPERT_RUNTIME_DB = previousRuntimeDb;
    rmSync(root, { recursive: true, force: true });
  }
});
