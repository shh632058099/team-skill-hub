import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { createSkillHubMcpHandler, type McpExpertRuntime } from "../src/mcp.js";
import type { SkillHubApplicationService } from "../src/application.js";

type RpcResponse = {
  result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  error?: { message?: string };
};

async function callTool(
  handler: ReturnType<typeof createSkillHubMcpHandler>,
  token: string | undefined,
  name: string,
  apiKey = "worker-key",
): Promise<void> {
  const response = await handler.fetch(
    new Request("http://team-skill-hub.local/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-skill-hub-api-key": apiKey,
        ...(token ? { "x-skill-hub-execution-token": token } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: name,
        method: "tools/call",
        params: {
          name,
          arguments:
            name === "get_knowledge"
              ? { repository: "repo-a", path: "work.md" }
              : name === "list_knowledge_sources"
                ? {}
                : { query: "context", repositories: ["repo-a"] },
        },
      }),
    }),
  );
  assert.equal(response.status, 200);
  const raw = await response.text();
  const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
  const rpc = JSON.parse(dataLine ? dataLine.slice(6) : raw) as RpcResponse;
  assert.equal(rpc.result?.isError, undefined, rpc.result?.content?.[0]?.text ?? rpc.error?.message);
}

test("MCP injects only a live execution token's expert and WorkItem scopes into Knowledge retrieval", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mcp-trusted-knowledge-scope-"));
  const tasks = new ExpertTaskStore(path.join(root, "runtime.sqlite"));
  try {
    tasks.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "dag:node-1",
      sourceClient: "work_dag",
      workItemId: "work-1",
      workAttemptId: "attempt-1",
      workflowId: "workflow-1",
      workflowVersion: 1,
      problem: "implement",
      expertId: "ota-expert",
      executionKind: "agent",
    });
    const now = Date.now();
    const claim = tasks.claim("worker-1", now, 10_000)!;
    assert.ok(claim.collaborationToken);

    const observed: Array<{ tool: string; scope: unknown }> = [];
    const emptyDiscovery = {
      selected: null,
      ambiguous: false,
      skills: [],
      knowledge: [],
      prompts: [],
      agents: [],
      tools: [],
    };
    const appService = {
      authenticateRequest(headers: Headers) {
        return headers.get("x-skill-hub-api-key") === "developer-key"
          ? { id: "developer", roles: ["developer"], tenantId: "team-a" }
          : { id: "worker-principal", roles: ["worker-mcp-readonly"], tenantId: "team-a" };
      },
      newMcpTraceId() {
        return "trace-trusted-knowledge-scope";
      },
      getKnowledgeMatchThreshold() {
        return 0.5;
      },
      async recordMcpCall(input: { traceId: string; sessionId?: string }) {
        return { id: 1, traceId: input.traceId, sessionId: input.sessionId ?? null };
      },
      searchKnowledge(...args: unknown[]) {
        observed.push({ tool: "search_knowledge", scope: args[5] });
        return [];
      },
      discover(_query: string, _options: unknown, _principal: unknown, scope: unknown) {
        observed.push({ tool: "discover", scope });
        return emptyDiscovery;
      },
      discoverScoped(_query: string, _options: unknown, _principal: unknown, scope: unknown) {
        observed.push({ tool: "discover_scoped", scope });
        return emptyDiscovery;
      },
      recommendProjectContext(_input: unknown, _principal: unknown, scope: unknown) {
        observed.push({ tool: "project_recommendations", scope });
        return { project: null, profile: null, query: "context", reason: "test", recommendations: emptyDiscovery };
      },
      getKnowledge(_repository: string, _path: string, _chunk: unknown, _principal: unknown, scope: unknown) {
        observed.push({ tool: "get_knowledge", scope });
        return { document: { revision: "r1", title: "work memory", metadata: {}, content: "private", chunkCount: 1 } };
      },
      listKnowledgeDocuments(_principal: unknown, _repositories: unknown, scope: unknown) {
        observed.push({ tool: "list_knowledge_sources", scope });
        return [];
      },
    };
    const handler = createSkillHubMcpHandler(
      appService as unknown as SkillHubApplicationService,
      { expertTaskStore: tasks } as unknown as McpExpertRuntime,
    );

    for (const tool of [
      "search_knowledge",
      "discover",
      "discover_scoped",
      "project_recommendations",
      "list_knowledge_sources",
      "get_knowledge",
    ]) {
      await callTool(handler, claim.collaborationToken, tool);
    }
    await callTool(handler, undefined, "search_knowledge");
    await callTool(handler, "shc_invalid", "search_knowledge");
    await callTool(handler, claim.collaborationToken, "search_knowledge", "developer-key");

    const expectedScope = { expertIds: ["ota-expert"], workItemIds: [claim.workItemId] };
    assert.deepEqual(
      observed.slice(0, 6).map((item) => item.scope),
      [expectedScope, expectedScope, expectedScope, expectedScope, expectedScope, expectedScope],
    );
    assert.equal(observed[6]?.scope, undefined, "missing execution token must fail closed");
    assert.equal(observed[7]?.scope, undefined, "invalid execution token must fail closed");
    assert.equal(observed[8]?.scope, undefined, "non-worker principals cannot activate execution scopes");
  } finally {
    tasks.close();
    rmSync(root, { recursive: true, force: true });
  }
});
