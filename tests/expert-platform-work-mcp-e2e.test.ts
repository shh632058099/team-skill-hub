import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SkillHubApplicationService } from "../src/application.js";
import { LoggingEventSink } from "../src/events.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkOrchestrator } from "../src/expert-platform/work-orchestrator.js";
import { WorkPublicationStore } from "../src/expert-platform/work-publication-store.js";
import { WorkChangeRequestStore } from "../src/expert-platform/work-change-request-store.js";
import { McpWorkAdapter } from "../src/expert-platform/mcp-work-adapter.js";
import { createSkillHubMcpHandler, listSkillHubMcpTools } from "../src/mcp.js";
import { PersistentWorkerRegistry } from "../src/expert-platform/persistent-worker-registry.js";
import { MemoryRegistryStore } from "../src/registry.js";
import { SearchRoutingStrategy, SqliteFtsSearchBackend } from "../src/search.js";
import { ApiKeyAuthenticationProvider, StaticRolePermissionProvider } from "../src/security.js";
import type { AppConfig } from "../src/types.js";
import type { startServer as StartServer } from "../src/server.js";
import { WorkDagSeedPlanner } from "../src/expert-platform/work-dag-planners.js";

interface McpResponse {
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    tools?: Array<{
      name: string;
      description?: string;
      inputSchema?: { properties?: Record<string, { description?: string }> };
    }>;
  };
  error?: { message?: string };
}

function markPreCutoverLegacy(dbPath: string, workItemId: string) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE work_items SET orchestration_engine='legacy-single-node' WHERE work_item_id=?").run(workItemId);
  } finally {
    db.close();
  }
}

function submitPreCutoverLegacy(
  orchestrator: WorkOrchestrator,
  dbPath: string,
  input: Parameters<WorkOrchestrator["stageWork"]>[0],
  now = Date.now(),
) {
  const staged = orchestrator.stageWork(input, now);
  markPreCutoverLegacy(dbPath, staged.work.workItemId);
  return orchestrator.reconcileWork(staged.work.workItemId, input.principalId, input.scope, now);
}

async function callMcp(
  url: string,
  apiKey: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, any>> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-skill-hub-api-key": apiKey,
      "x-skill-hub-client": "mcp-e2e-test",
      "x-skill-hub-session-id": "mcp-e2e-session",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  const rpc = JSON.parse(dataLine ? dataLine.slice(6) : body) as McpResponse;
  if (rpc.error) throw new Error(rpc.error.message ?? "MCP_REQUEST_FAILED");
  const text = rpc.result?.content?.find((item) => item.type === "text")?.text;
  if (!text || rpc.result?.isError) throw new Error(text ?? "MCP_TOOL_FAILED");
  return JSON.parse(text) as Record<string, any>;
}

async function callMcpWithoutSessionHeader(
  url: string,
  apiKey: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
  client = "codex-proof-test",
): Promise<Record<string, any>> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-skill-hub-api-key": apiKey,
      "x-skill-hub-client": client,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  });
  assert.equal(response.status, 200);
  const body = await response.text();
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  const rpc = JSON.parse(dataLine ? dataLine.slice(6) : body) as McpResponse;
  if (rpc.error) throw new Error(rpc.error.message ?? "MCP_REQUEST_FAILED");
  const text = rpc.result?.content?.find((item) => item.type === "text")?.text;
  if (!text || rpc.result?.isError) throw new Error(text ?? "MCP_TOOL_FAILED");
  return JSON.parse(text) as Record<string, any>;
}

function mergeSubmittedWithAdvanced(
  submitted: Record<string, any>,
  advanced: Record<string, any>,
): Record<string, any> {
  return {
    ...advanced,
    sourceControlToken: submitted.sourceControlToken,
    workItemId: submitted.workItemId ?? submitted.work?.workItemId,
    status: advanced.work?.status ?? submitted.status,
    followUp: submitted.followUp,
    work: {
      ...advanced.work,
      ...(submitted.work?.reusedExistingWork === undefined
        ? {}
        : { reusedExistingWork: submitted.work.reusedExistingWork }),
      ...(submitted.work?.deduplicationReason === undefined
        ? {}
        : { deduplicationReason: submitted.work.deduplicationReason }),
    },
  };
}

async function submitWorkAndAdvance(
  url: string,
  apiKey: string,
  id: number,
  args: Record<string, unknown>,
): Promise<Record<string, any>> {
  const submitted = await callMcp(url, apiKey, id, "submit_work", args);
  const advanced = await callMcp(url, apiKey, id + 100_000, "get_work", {
    workItemId: submitted.work.workItemId,
  });
  return mergeSubmittedWithAdvanced(submitted, advanced);
}

async function submitWorkAndAdvanceWithoutSessionHeader(
  url: string,
  apiKey: string,
  id: number,
  args: Record<string, unknown>,
  client = "codex-proof-test",
): Promise<Record<string, any>> {
  const submitted = await callMcpWithoutSessionHeader(url, apiKey, id, "submit_work", args, client);
  const advanced = await callMcpWithoutSessionHeader(
    url,
    apiKey,
    id + 100_000,
    "get_work",
    { workItemId: submitted.work.workItemId },
    client,
  );
  return mergeSubmittedWithAdvanced(submitted, advanced);
}

async function listMcpTools(
  url: string,
  apiKey: string,
): Promise<
  Array<{
    name: string;
    description?: string;
    inputSchema?: { properties?: Record<string, { description?: string }> };
  }>
> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-skill-hub-api-key": apiKey,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list", params: {} }),
  });

  assert.equal(response.status, 200);
  const body = await response.text();
  const dataLine = body.split("\n").find((line) => line.startsWith("data: "));
  const rpc = JSON.parse(dataLine ? dataLine.slice(6) : body) as McpResponse;
  assert.ok(rpc.result?.tools);
  return rpc.result!.tools!;
}

test("MCP handler prefers an injected app-scoped Expert runtime over opening EXPERT_RUNTIME_DB again", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mcp-runtime-injection-"));
  const injectedDb = path.join(root, "injected.sqlite");
  const fallbackDb = path.join(root, "fallback.sqlite");
  const oldRuntimeDb = process.env.EXPERT_RUNTIME_DB;
  process.env.EXPERT_RUNTIME_DB = fallbackDb;

  const tasks = new ExpertTaskStore(injectedDb);
  const experts = new ExpertStore(injectedDb);
  const works = new WorkOrchestrationStore(injectedDb);
  const publications = new WorkPublicationStore(injectedDb);
  const changeRequests = new WorkChangeRequestStore(injectedDb);
  try {
    const dispatch = new ExpertDispatchService(experts, tasks);
    const orchestrator = new WorkOrchestrator(works, tasks, dispatch, () => true, publications, changeRequests);
    const work = works.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "runtime-injection-work",
      sourceType: "mcp",
      title: "Injected runtime",
      description: "must be read from injected runtime",
      policy: { requiredEvidence: [], reviewRequired: false },
    });
    works.ensureRequirementSnapshot(work.workItemId);

    const appService = {
      authenticateRequest() {
        return { id: "alice", roles: ["developer", "internal"], tenantId: "team-a" };
      },
      newMcpTraceId() {
        return "trace-runtime-injection";
      },
      getKnowledgeMatchThreshold() {
        return 0.5;
      },
      async recordMcpCall(input: any) {
        return { id: 1, traceId: input.traceId, sessionId: input.sessionId ?? null };
      },
    } as any;
    const expertRuntime = {
      expertTaskStore: tasks,
      expertStore: experts,
      expertDispatchService: dispatch,
      workOrchestrationStore: works,
      workPublicationStore: publications,
      workChangeRequestStore: changeRequests,
      workOrchestrator: orchestrator,
      mcpWorkAdapter: new McpWorkAdapter(works, orchestrator),
    };
    const handler = createSkillHubMcpHandler(appService, expertRuntime);
    const response = await handler.fetch(
      new Request("http://team-skill-hub.local/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_work", arguments: { workItemId: work.workItemId } },
        }),
      }),
    );
    assert.equal(response.status, 200);
    const raw = await response.text();
    const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
    const rpc = JSON.parse(dataLine ? dataLine.slice(6) : raw) as McpResponse;
    assert.notEqual(rpc.result?.isError, true);
    const text = rpc.result?.content?.find((item) => item.type === "text")?.text;
    assert.ok(text);
    assert.equal(JSON.parse(text).work.workItemId, work.workItemId);
    assert.equal(
      JSON.parse(text).progressDiagnostics,
      null,
      "legacy injected runtimes retain an explicit unavailable diagnostic value",
    );
    delete process.env.EXPERT_RUNTIME_DB;
    const catalog = await listSkillHubMcpTools(appService, expertRuntime);
    assert.ok(catalog.some((tool) => tool.name === "get_work"));
    const discoverTool = catalog.find((tool) => tool.name === "discover")!;
    assert.equal(
      catalog.some((tool) => tool.name === "list_workflows"),
      false,
      "Workflow catalog is removed from MCP",
    );
    const submitSchema = (
      catalog.find((tool) => tool.name === "submit_work") as unknown as
        { inputSchema?: { properties?: Record<string, unknown> } } | undefined
    )?.inputSchema;
    assert.equal(
      Object.hasOwn(submitSchema?.properties ?? {}, "workflowId"),
      false,
      "submit_work does not accept workflowId",
    );
    assert.equal(
      Object.hasOwn(submitSchema?.properties ?? {}, "workspaceMutationAuthorization"),
      true,
      "submit_work exposes explicit workspace mutation authorization",
    );
    const submitTool = catalog.find((tool) => tool.name === "submit_work")!;
    assert.match(discoverTool.description ?? "", /not.*execution tool|不是.*执行入口/i);
    assert.match(discoverTool.description ?? "", /submit_work/i);
    assert.match(submitTool.description ?? "", /Team Skill Hub.*execute|使用 Team Skill Hub.*执行/i);
    process.env.EXPERT_RUNTIME_DB = fallbackDb;
  } finally {
    works.close();
    publications.close();
    changeRequests.close();
    tasks.close();
    experts.close();
    if (oldRuntimeDb === undefined) delete process.env.EXPERT_RUNTIME_DB;
    else process.env.EXPERT_RUNTIME_DB = oldRuntimeDb;
    rmSync(root, { recursive: true, force: true });
  }
});

test("127f7e47: MCP rejects noncanonical lifecycle aliases with WORK_REQUIREMENT_UNSUPPORTED_LIFECYCLE_ALIAS and preserves requirement revisions", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "work-dag-mcp-control-"));
  const runtimeDb = path.join(root, "runtime.sqlite");
  const dataDir = path.join(root, "app-data");
  const oldRuntimeDb = process.env.EXPERT_RUNTIME_DB;
  const oldInterval = process.env.EXPERT_WORK_RECONCILE_INTERVAL_MS;
  process.env.EXPERT_RUNTIME_DB = runtimeDb;
  process.env.EXPERT_WORK_RECONCILE_INTERVAL_MS = "600000";

  let app: Awaited<ReturnType<typeof StartServer>> | undefined;
  let observer: WorkOrchestrationStore | undefined;
  try {
    const { startServer } = await import("../src/server.js");
    const apiKey = "dag-control-alice";
    const otherKey = "dag-control-bob";
    const auth = new ApiKeyAuthenticationProvider({
      [apiKey]: { id: "alice", roles: ["developer", "internal"], tenantId: "team-a" },
      [otherKey]: { id: "bob", roles: ["developer", "internal"], tenantId: "team-a" },
    });
    const search = new SqliteFtsSearchBackend();
    const config: AppConfig = {
      host: "127.0.0.1",
      port: 0,
      dataDir,
      defaultRoles: [],
      authentication: { mode: "api-key", apiKeys: {} },
      repositories: [],
    };
    const service = new SkillHubApplicationService(
      config,
      [],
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
    const address = app.server.address();
    assert.ok(address && typeof address !== "string");
    const mcpUrl = `http://127.0.0.1:${address.port}/mcp`;

    observer = new WorkOrchestrationStore(runtimeDb);
    const controlExperts = new ExpertStore(runtimeDb);
    controlExperts.putDefinition({
      id: "noop",
      displayName: "Noop Control Expert",
      capabilities: ["analysis"],
      keywords: [],
      active: true,
    });
    controlExperts.putDeployment({
      id: "dep",
      expertId: "noop",
      repositoryIds: ["repo"],
      repositories: [],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
    });
    controlExperts.close();

    const tools = await listMcpTools(mcpUrl, apiKey);
    for (const name of [
      "update_work_requirements",
      "request_work_replan",
      "signal_work_wait",
      "resolve_work_dag_unknown",
    ]) {
      assert.ok(
        tools.some((tool) => tool.name === name),
        `missing MCP tool ${name}`,
      );
    }

    const cutoverSubmission = await callMcp(mcpUrl, apiKey, 1999, "submit_work", {
      title: "Cutover requirement control",
      description: "Dynamic DAG requirements are preserved on workflow-free submission.",
      idempotencyKey: "dag-cutover-investigation-requirements",
      routingMode: "explicit",
      expertId: "noop",
      repositoryId: "repo",
      deploymentId: "dep",
      requirements: [
        {
          id: "user:cutover-check",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "evidence", type: "cutover_check" },
        },
      ],
    });
    assert.equal(cutoverSubmission.work.orchestrationEngine, "dynamic-dag");
    assert.equal(cutoverSubmission.dag.requirementRevision, 1);
    assert.deepEqual(
      cutoverSubmission.dag.requirementSnapshot.requirements.map((item: any) => item.id),
      ["user:cutover-check"],
    );

    await assert.rejects(
      () =>
        callMcp(mcpUrl, apiKey, 2000, "submit_work", {
          title: "Invalid lifecycle aliases",
          description: "The workflow already owns review and verification lifecycle semantics.",
          idempotencyKey: "dag-control-invalid-lifecycle-aliases",
          routingMode: "explicit",
          expertId: "noop",
          repositoryId: "repo",
          deploymentId: "dep",
          requirements: [
            {
              id: "user:review",
              strength: "required",
              condition: { kind: "always" },
              satisfaction: { kind: "evidence", type: "review" },
            },
            {
              id: "user:no-publish",
              strength: "required",
              condition: { kind: "always" },
              satisfaction: { kind: "fact", key: "publication_required", equals: false },
            },
          ],
        }),
      /WORK_REQUIREMENT_UNSUPPORTED_LIFECYCLE_ALIAS/,
    );

    for (const [suffix, satisfaction] of [
      ["review-findings", { kind: "evidence", type: "review_findings" }],
      ["generic-test-results", { kind: "evidence", type: "test_results" }],
      ["merge-request", { kind: "artifact", type: "merge_request" }],
    ] as const) {
      await assert.rejects(
        () =>
          callMcp(mcpUrl, apiKey, 2100 + suffix.length, "submit_work", {
            title: "Reject invented lifecycle requirement " + suffix,
            description: "Lifecycle outcomes must use Team Skill Hub canonical workflow semantics.",
            idempotencyKey: "dag-control-invalid-lifecycle-" + suffix,
            routingMode: "explicit",
            expertId: "noop",
            repositoryId: "repo",
            deploymentId: "dep",
            requirements: [
              {
                id: "user:" + suffix,
                strength: "required",
                condition: { kind: "always" },
                satisfaction,
              },
            ],
          }),
        /WORK_REQUIREMENT_UNSUPPORTED_LIFECYCLE_ALIAS/,
      );
    }

    await assert.rejects(
      () =>
        callMcp(mcpUrl, apiKey, 2000, "submit_work", {
          title: "Unproducible custom predicates",
          description: "Should return repair suggestions instead of creating a blocked WorkItem",
          idempotencyKey: "dag-control-unproducible-predicates",
          routingMode: "explicit",
          expertId: "noop",
          repositoryId: "repo",
          deploymentId: "dep",
          requirements: [
            {
              id: "tests.unit",
              strength: "required",
              condition: { kind: "always" },
              satisfaction: { kind: "fact", key: "tests.unit.completed", equals: true },
            },
            {
              id: "review.cpp",
              strength: "required",
              condition: { kind: "always" },
              satisfaction: { kind: "fact", key: "review.cpp_compatibility.complete", equals: true },
            },
            {
              id: "mr",
              strength: "required",
              condition: { kind: "always" },
              satisfaction: { kind: "artifact", type: "merge-request" },
            },
            {
              id: "unit-ev",
              strength: "required",
              condition: { kind: "always" },
              satisfaction: { kind: "evidence", type: "unit-test-results" },
            },
          ],
        }),
      (err: Error) => {
        assert.match(err.message, /WORK_REQUIREMENT_UNPRODUCIBLE_PREDICATE/);
        const payload = JSON.parse(err.message.replace(/^WORK_REQUIREMENT_UNPRODUCIBLE_PREDICATE:\s*/, ""));
        assert.equal(payload.invalidRequirements.length, 4);
        assert.ok(payload.supportedPredicates.facts.includes("review.accepted"));
        assert.ok(payload.supportedPredicates.facts.includes("change_request.created"));
        assert.ok(payload.supportedPredicates.evidence.includes("unit_test"));
        assert.match(payload.invalidRequirements[0].suggestion, /unit_test/);
        assert.match(payload.invalidRequirements[1].suggestion, /review\.accepted/);
        assert.match(payload.invalidRequirements[2].suggestion, /change_request\.created/);
        assert.match(payload.invalidRequirements[3].suggestion, /unit_test/);
        return true;
      },
    );

    const initialRequirements = [
      {
        id: "user:ctest",
        strength: "required",
        condition: { kind: "always" },
        satisfaction: { kind: "evidence", type: "ctest" },
      },
    ];
    const submitted = await callMcp(mcpUrl, apiKey, 2001, "submit_work", {
      title: "Dynamic requirement control",
      description: "Exercise typed requirements over MCP",
      idempotencyKey: "dag-control-requirements",
      routingMode: "explicit",
      expertId: "noop",
      repositoryId: "repo",
      deploymentId: "dep",
      requirements: initialRequirements,
    });
    const workId = String(submitted.work.workItemId);
    assert.equal(submitted.work.status, "queued");
    assert.equal(submitted.dag.requirementRevision, 1);
    assert.deepEqual(
      submitted.dag.requirementSnapshot.requirements.map((item: any) => item.id),
      ["user:ctest"],
    );

    const replay = await callMcp(mcpUrl, apiKey, 2002, "submit_work", {
      title: "Dynamic requirement control",
      description: "Exercise typed requirements over MCP",
      idempotencyKey: "dag-control-requirements",
      routingMode: "explicit",
      expertId: "noop",
      repositoryId: "repo",
      deploymentId: "dep",
      requirements: initialRequirements,
    });
    assert.equal(replay.work.workItemId, workId);
    assert.equal(replay.dag.requirementRevision, 1);
    await assert.rejects(
      () =>
        callMcp(mcpUrl, apiKey, 2003, "submit_work", {
          title: "Dynamic requirement control",
          description: "Exercise typed requirements over MCP",
          idempotencyKey: "dag-control-requirements",
          routingMode: "explicit",
          expertId: "noop",
          repositoryId: "repo",
          deploymentId: "dep",
          requirements: [
            {
              id: "user:build",
              strength: "required",
              condition: { kind: "always" },
              satisfaction: { kind: "evidence", type: "build" },
            },
          ],
        }),
      /WORK_IDEMPOTENCY_CONFLICT/,
    );

    const current = observer.getWorkInternal(workId);
    const updated = await callMcp(mcpUrl, apiKey, 2004, "update_work_requirements", {
      workItemId: workId,
      expectedRevision: current.stateRevision,
      expectedRequirementRevision: current.currentRequirementRevision,
      requirements: [],
    });
    assert.equal(updated.dag.requirementRevision, 2);
    const requirementEvent = observer
      .listEvents(workId)
      .events.find((event) => event.eventType === "requirement.updated");
    assert.ok(requirementEvent);
    assert.equal(requirementEvent.actorKind, "unknown");
    assert.equal(requirementEvent.actorId, "alice");
    assert.equal(requirementEvent.actorSource, "mcp");
    assert.equal(requirementEvent.interventionKind, "user_update");
    await assert.rejects(
      () =>
        callMcp(mcpUrl, apiKey, 2005, "update_work_requirements", {
          workItemId: workId,
          expectedRevision: current.stateRevision,
          expectedRequirementRevision: current.currentRequirementRevision,
          requirements: [],
        }),
      /STALE_WORK_REVISION|STALE_REQUIREMENT_REVISION/,
    );

    const unresolvedSubmission = await callMcp(mcpUrl, apiKey, 2010, "submit_work", {
      title: "Resolve hard requirement",
      description: "You must satisfy the custom release gate.",
      idempotencyKey: "dag-control-resolve-unresolved",
      routingMode: "explicit",
      expertId: "noop",
      repositoryId: "repo",
      deploymentId: "dep",
    });
    assert.equal(unresolvedSubmission.dag.requirementSnapshot.unresolved.length, 1);
    const unresolvedId = String(unresolvedSubmission.dag.requirementSnapshot.unresolved[0].id);
    const unresolvedCurrent = observer.getWorkInternal(String(unresolvedSubmission.work.workItemId));
    await assert.rejects(
      () =>
        callMcp(mcpUrl, apiKey, 2011, "update_work_requirements", {
          workItemId: unresolvedSubmission.work.workItemId,
          expectedRevision: unresolvedCurrent.stateRevision,
          expectedRequirementRevision: unresolvedCurrent.currentRequirementRevision,
          requirements: [
            {
              id: "user:unrelated",
              strength: "required",
              condition: { kind: "always" },
              satisfaction: { kind: "evidence", type: "unrelated" },
            },
          ],
          unresolvedResolutions: [
            {
              unresolvedId,
              replacementRequirementIds: ["user:missing-replacement"],
            },
          ],
        }),
      /WORK_REQUIREMENT_RESOLUTION_REPLACEMENT_REQUIRED/,
    );

    await assert.rejects(
      () =>
        callMcp(mcpUrl, apiKey, 2012, "update_work_requirements", {
          workItemId: unresolvedSubmission.work.workItemId,
          expectedRevision: unresolvedCurrent.stateRevision,
          expectedRequirementRevision: unresolvedCurrent.currentRequirementRevision,
          requirements: [
            {
              id: "user:preferred-replacement",
              strength: "preferred",
              condition: { kind: "always" },
              satisfaction: { kind: "evidence", type: "custom_release_gate" },
            },
          ],
          unresolvedResolutions: [
            {
              unresolvedId,
              replacementRequirementIds: ["user:preferred-replacement"],
            },
          ],
        }),
      /WORK_REQUIREMENT_RESOLUTION_REPLACEMENT_REQUIRED/,
    );

    const resolvedRequirements = await callMcp(mcpUrl, apiKey, 2011, "update_work_requirements", {
      workItemId: unresolvedSubmission.work.workItemId,
      expectedRevision: unresolvedCurrent.stateRevision,
      expectedRequirementRevision: unresolvedCurrent.currentRequirementRevision,
      requirements: [
        {
          id: "user:custom-release-gate",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "evidence", type: "custom_release_gate" },
        },
      ],
      unresolvedResolutions: [
        {
          unresolvedId,
          replacementRequirementIds: ["user:custom-release-gate"],
        },
      ],
    });
    assert.deepEqual(resolvedRequirements.dag.requirementSnapshot.unresolved, []);
    assert.deepEqual(
      resolvedRequirements.dag.requirementSnapshot.requirements.map((item: any) => item.id),
      ["user:custom-release-gate"],
    );

    let work: any;
    const unknownSubmitted = await callMcp(mcpUrl, apiKey, 2009, "submit_work", {
      title: "Unknown outcome control",
      description: "Exercise manual outcome reconciliation",
      idempotencyKey: "dag-control-unknown",
      routingMode: "explicit",
      expertId: "noop",
      repositoryId: "repo",
      deploymentId: "dep",
      requirements: [],
    });
    const unknownWorkId = String(unknownSubmitted.work.workItemId);
    const unknownInput = observer.getDagPlannerInput(unknownWorkId);
    observer.submitDagProposal(
      {
        workItemId: unknownWorkId,
        principalId: "alice",
        scope: "team-a",
        expectedWorkRevision: unknownInput.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: unknownInput.frozen.requirementRevision,
        plannerIdentity: "mcp-test",
        plannerVersion: "1",
        plannerInputDigest: unknownInput.digest,
        reasonCode: "manual",
        graph: {
          nodes: [
            {
              id: "agent",
              kind: "agent",
              capability: "analysis",
              subject: null,
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
          ],
          edges: [],
        },
      },
      4000,
    );
    work = observer.getWorkInternal(unknownWorkId);
    let unknownExecution = observer.claimDagNode(
      unknownWorkId,
      "alice",
      "team-a",
      "agent",
      "hub",
      work.stateRevision,
      1,
      4001,
      10000,
    );
    unknownExecution = observer.startDagNodeExecution(
      unknownExecution.nodeExecutionId,
      "hub",
      unknownExecution.fence,
      4002,
    );
    unknownExecution = observer.markDagExecutionOutcomeUnknown(
      unknownExecution.nodeExecutionId,
      "external:op-1",
      "remote result unknown",
      4003,
    );
    work = observer.getWorkInternal(unknownWorkId);
    const resolved = await callMcp(mcpUrl, apiKey, 2010, "resolve_work_dag_unknown", {
      workItemId: unknownWorkId,
      nodeExecutionId: unknownExecution.nodeExecutionId,
      expectedRevision: work.stateRevision,
      outcome: "failed",
      reason: "remote provider confirmed failure",
    });
    assert.equal(resolved.resolvedExecution.state, "failed");
    const resolutionEvent = observer
      .listEvents(unknownWorkId)
      .events.find((event) => event.eventType === "dag.node_unknown_resolved");
    assert.ok(resolutionEvent);
    assert.equal(resolutionEvent.actorKind, "unknown");
    assert.equal(resolutionEvent.actorId, "alice");
    assert.equal(resolutionEvent.actorSource, "mcp");
    assert.equal(resolutionEvent.interventionKind, "manual_resolution");
    await assert.rejects(
      () =>
        callMcp(mcpUrl, otherKey, 2011, "resolve_work_dag_unknown", {
          workItemId: unknownWorkId,
          nodeExecutionId: unknownExecution.nodeExecutionId,
          expectedRevision: resolved.work.stateRevision,
          outcome: "failed",
          reason: "unauthorized",
        }),
      /WORK_NOT_FOUND/,
    );
  } finally {
    observer?.close();
    if (app) await app.close();
    if (oldRuntimeDb === undefined) delete process.env.EXPERT_RUNTIME_DB;
    else process.env.EXPERT_RUNTIME_DB = oldRuntimeDb;
    if (oldInterval === undefined) delete process.env.EXPERT_WORK_RECONCILE_INTERVAL_MS;
    else process.env.EXPERT_WORK_RECONCILE_INTERVAL_MS = oldInterval;
    rmSync(root, { recursive: true, force: true });
  }
});

test("95e75c41: wait_work streams retry-generation ExpertTask activity beyond the primary Attempt.taskId", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "work-mcp-e2e-"));
  const runtimeDb = path.join(root, "runtime.sqlite");
  const dataDir = path.join(root, "app-data");
  const oldRuntimeDb = process.env.EXPERT_RUNTIME_DB;
  process.env.EXPERT_RUNTIME_DB = runtimeDb;

  let app: Awaited<ReturnType<typeof StartServer>> | undefined;
  let tasks: ExpertTaskStore | undefined;
  try {
    const { startServer } = await import("../src/server.js");
    const apiKey = "work-api-key";
    const otherKey = "other-work-api-key";
    const adminKey = "admin-work-api-key";
    const workerKey = "worker-work-api-key";
    const auth = new ApiKeyAuthenticationProvider({
      [apiKey]: { id: "alice", roles: ["developer", "internal"], tenantId: "team-a" },
      [otherKey]: { id: "bob", roles: ["developer", "internal"], tenantId: "team-a" },
      [adminKey]: { id: "alice", roles: ["admin", "developer", "internal"], tenantId: "team-a" },
      [workerKey]: { id: "worker", roles: ["worker-mcp-readonly"], tenantId: "team-a" },
    });
    const search = new SqliteFtsSearchBackend();
    const config: AppConfig = {
      host: "127.0.0.1",
      port: 0,
      dataDir,
      defaultRoles: [],
      authentication: { mode: "api-key", apiKeys: {} },
      repositories: [],
    };
    const service = new SkillHubApplicationService(
      config,
      [],
      new MemoryRegistryStore(),
      search,
      new SearchRoutingStrategy(search),
      auth,
      new StaticRolePermissionProvider(),
      [],
      new LoggingEventSink(),
    );
    await service.initialize();
    app = await startServer(config, service, undefined, undefined, undefined, undefined, {
      workDagPlanner: new WorkDagSeedPlanner(),
    });
    const address = app.server.address();
    assert.ok(address && typeof address !== "string");
    const mcpUrl = `http://127.0.0.1:${address.port}/mcp`;

    const experts = new ExpertStore(runtimeDb);
    experts.putDefinition({
      id: "ota",
      displayName: "OTA Expert",
      capabilities: ["ota"],
      keywords: ["ota", "upgrade", "rollback"],
      active: true,
    });
    experts.putDefinition({
      id: "ota-write",
      displayName: "OTA Write Expert",
      capabilities: ["ota-write"],
      keywords: ["ota-write", "mutation"],
      active: true,
    });
    experts.putDeployment({
      id: "ota-default",
      expertId: "ota",
      repositoryIds: ["ota-repo"],
      repositories: [
        {
          id: "ota-repo",
          url: "https://example.test/ota.git",
          branch: "main",
          verificationPolicy: {
            version: 1,
            required: [{ id: "build", type: "command", argv: ["true"], timeoutMs: 1000, evidenceType: "build" }],
          },
        },
      ],
      principals: ["alice"],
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
      active: true,
    });
    experts.putDeployment({
      id: "ota-agent-write",
      expertId: "ota",
      repositoryIds: ["ota-repo"],
      repositories: [
        {
          id: "ota-repo",
          url: "https://example.test/ota.git",
          branch: "main",
          verificationPolicy: {
            version: 1,
            required: [{ id: "build", type: "command", argv: ["true"], timeoutMs: 1000, evidenceType: "build" }],
          },
        },
      ],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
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
      active: true,
    });
    experts.putDeployment({
      id: "ota-write-default",
      expertId: "ota-write",
      repositoryIds: ["ota-repo"],
      repositories: [
        {
          id: "ota-repo",
          url: "https://example.test/ota.git",
          branch: "main",
        },
      ],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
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
      active: true,
    });
    experts.close();
    tasks = new ExpertTaskStore(runtimeDb);

    const tools = await listMcpTools(mcpUrl, apiKey);
    for (const name of [
      "submit_work",
      "update_work_source",
      "get_work",
      "wait_work",
      "review_work",
      "approve_work",
      "record_work_evidence",
      "resume_work",
      "cancel_work",
    ]) {
      assert.ok(
        tools.some((tool) => tool.name === name),
        `missing MCP tool ${name}`,
      );
    }

    const submitWorkTool = tools.find((tool) => tool.name === "submit_work");
    const waitWorkTool = tools.find((tool) => tool.name === "wait_work");
    assert.match(submitWorkTool?.description ?? "", /must execute.*followUp/i);
    assert.match(submitWorkTool?.description ?? "", /followUp\.tool.*wait_work/i);
    assert.match(submitWorkTool?.description ?? "", /followUp\.tool.*get_work/i);
    assert.match(waitWorkTool?.description ?? "", /MUST continue calling wait_work/i);
    assert.match(waitWorkTool?.description ?? "", /followUp/i);

    const resolveAgentTool = tools.find((tool) => tool.name === "resolve_agent");
    const getAgentTool = tools.find((tool) => tool.name === "get_agent");
    const availableExpertsTool = tools.find((tool) => tool.name === "list_available_experts");
    assert.match(resolveAgentTool?.description ?? "", /Agent Profile/i);
    assert.match(resolveAgentTool?.description ?? "", /not an Expert Platform execution expert/i);
    assert.match(getAgentTool?.description ?? "", /Agent Profile/i);
    assert.match(getAgentTool?.description ?? "", /not an Expert Platform execution expert/i);
    assert.match(availableExpertsTool?.description ?? "", /Expert Platform ID/i);
    assert.match(availableExpertsTool?.description ?? "", /submit_work\.expertId/i);
    assert.match(availableExpertsTool?.description ?? "", /routingMode=auto/i);
    assert.match(availableExpertsTool?.description ?? "", /routingMode=explicit/i);
    assert.match(submitWorkTool?.description ?? "", /Agent Profile ID/i);
    assert.match(submitWorkTool?.description ?? "", /routingMode=auto/i);
    const expertIdDescription = submitWorkTool?.inputSchema?.properties?.expertId?.description ?? "";
    const routingModeDescription = submitWorkTool?.inputSchema?.properties?.routingMode?.description ?? "";
    assert.match(expertIdDescription, /Expert Platform/i);
    assert.match(expertIdDescription, /Agent Profile/i);
    assert.match(routingModeDescription, /only controls.*Deployment.*Repository/i);
    assert.match(routingModeDescription, /expertId.*auto/i);

    const countWorkItems = () => {
      const db = new DatabaseSync(runtimeDb);
      try {
        const row = db
          .prepare("SELECT COUNT(*) AS count FROM work_items WHERE principal_id=? AND scope=?")
          .get("alice", "team-a") as { count: number };
        return Number(row.count);
      } finally {
        db.close();
      }
    };
    const workCountBeforeInvalidExpert = countWorkItems();
    await assert.rejects(
      () =>
        callMcp(mcpUrl, apiKey, 898, "submit_work", {
          title: "Reject Agent Profile ID as execution Expert",
          description: "An Agent Profile ID must not create a WorkItem when passed as expertId",
          idempotencyKey: "reject-agent-profile-as-expert",
          expertId: "ota-expert",
          routingMode: "auto",
        }),
      /EXPERT_NOT_FOUND/,
    );
    assert.equal(
      countWorkItems(),
      workCountBeforeInvalidExpert,
      "invalid Expert ID must be rejected before WorkItem creation",
    );

    await assert.rejects(
      () =>
        callMcpWithoutSessionHeader(
          mcpUrl,
          apiKey,
          900,
          "submit_work",
          {
            title: "Managed client without hook binding",
            description: "Must fail closed instead of creating an unbound Work",
            idempotencyKey: "managed-client-unbound",
            expertId: "ota",
            routingMode: "explicit",
            repositoryId: "ota-repo",
            deploymentId: "ota-default",
          },
          "claude-code_2.1.326 (sdk-cli)",
        ),
      /CLIENT_SESSION_BINDING_REQUIRED/,
    );

    const managedSessionId = "22222222-2222-4222-8222-222222222222";
    const managedClient = "claude-code_2.1.326 (sdk-cli)";
    const v1OnlyKey = "managed-v1-only";
    const v1OnlyAt = Date.now();
    const v1OnlyProof = `${v1OnlyAt}.${createHmac("sha256", apiKey)
      .update(`team-skill-hub/client-session/v1\n${managedSessionId}\n${v1OnlyKey}\n${v1OnlyAt}`)
      .digest("hex")}`;
    await assert.rejects(
      () =>
        callMcpWithoutSessionHeader(
          mcpUrl,
          apiKey,
          903,
          "submit_work",
          {
            title: "Managed Work missing native turn identity",
            description: "A managed client must not fall back to session-only dedup",
            idempotencyKey: v1OnlyKey,
            routingMode: "explicit",
            expertId: "ota",
            repositoryId: "ota-repo",
            deploymentId: "__missing_turn_dedup__",
            clientSessionId: managedSessionId,
            clientSessionProof: v1OnlyProof,
          },
          managedClient,
        ),
      /CLIENT_SOURCE_REQUEST_BINDING_REQUIRED/,
    );

    const sourceRequestId = "srq_" + "e".repeat(64);
    const submitWithTurn = async (
      id: number,
      key: string,
      title: string,
      requestId = sourceRequestId,
      expertId = "ota",
      routingMode: "auto" | "explicit" = "explicit",
    ) => {
      const at = Date.now();
      const proof = `${at}.${createHmac("sha256", apiKey)
        .update(`team-skill-hub/client-session/v2\n${managedSessionId}\n${requestId}\n${key}\n${at}`)
        .digest("hex")}`;
      return callMcpWithoutSessionHeader(
        mcpUrl,
        apiKey,
        id,
        "submit_work",
        {
          title,
          description: title + " description",
          idempotencyKey: key,
          routingMode,
          expertId,
          ...(routingMode === "explicit" ? { repositoryId: "ota-repo", deploymentId: "__missing_turn_dedup__" } : {}),
          clientSessionId: managedSessionId,
          sourceRequestId: requestId,
          clientSessionProof: proof,
        },
        managedClient,
      );
    };
    const turnFirst = await submitWithTurn(904, "turn-work-first", "First phrasing");
    const turnReplay = await submitWithTurn(905, "turn-work-second", "Completely rephrased same native turn");
    assert.equal(turnReplay.workItemId, turnFirst.workItemId);
    assert.equal(turnReplay.work.reusedExistingWork, true);
    assert.equal(turnReplay.work.deduplicationReason, "same_source_request");
    assert.equal(turnReplay.work.sourceRequestId, sourceRequestId);

    const nextTurn = await submitWithTurn(906, "turn-work-third", "Later native user turn", "srq_" + "f".repeat(64));
    assert.notEqual(nextTurn.workItemId, turnFirst.workItemId);

    const autoSourceRequestId = "srq_" + "a".repeat(64);
    const autoExpertFirst = await submitWithTurn(
      907,
      "auto-expert-first",
      "Auto routing with pinned OTA Expert",
      autoSourceRequestId,
      "ota",
      "auto",
    );
    const autoExpertReplay = await submitWithTurn(
      908,
      "auto-expert-replay",
      "Replay same native turn with same pinned OTA Expert",
      autoSourceRequestId,
      "ota",
      "auto",
    );
    assert.equal(autoExpertReplay.workItemId, autoExpertFirst.workItemId);
    assert.equal(autoExpertReplay.work.reusedExistingWork, true);
    assert.equal(autoExpertReplay.work.deduplicationReason, "same_source_request");

    const autoDifferentExpert = await submitWithTurn(
      909,
      "auto-expert-different",
      "Same native turn but pinned to OTA Write Expert",
      autoSourceRequestId,
      "ota-write",
      "auto",
    );
    assert.notEqual(
      autoDifferentExpert.workItemId,
      autoExpertFirst.workItemId,
      "auto routing must not deduplicate different explicitly pinned Experts",
    );
    await callMcp(mcpUrl, apiKey, 910, "cancel_work", { workItemId: autoExpertFirst.workItemId });
    await callMcp(mcpUrl, apiKey, 911, "cancel_work", { workItemId: autoDifferentExpert.workItemId });

    const signedSessionId = "11111111-1111-4111-8111-111111111111";
    const signedIdempotencyKey = "mcp-signed-session-work";
    const signedAt = Date.now();
    const signedProof = `${signedAt}.${createHmac("sha256", apiKey)
      .update(`team-skill-hub/client-session/v1\n${signedSessionId}\n${signedIdempotencyKey}\n${signedAt}`)
      .digest("hex")}`;
    const signedSubmission = await submitWorkAndAdvanceWithoutSessionHeader(mcpUrl, apiKey, 901, {
      title: "Signed native MCP session",
      description: "Verify stateless MCP can bind native client session",
      idempotencyKey: signedIdempotencyKey,
      expertId: "ota",
      routingMode: "explicit",
      repositoryId: "ota-repo",
      deploymentId: "ota-default",
      clientSessionId: signedSessionId,
      clientSessionProof: signedProof,
    });
    assert.equal(signedSubmission.work.sourceScope, `codex-proof-test/${signedSessionId}`);
    assert.equal(Object.hasOwn(signedSubmission.work, "workflowId"), false);
    assert.equal(Object.hasOwn(signedSubmission.work, "workflowVersion"), false);
    assert.deepEqual(signedSubmission.currentTask.validationSnapshot, []);
    const signedWorkId = String(signedSubmission.work.workItemId);
    const updateAt = Date.now();
    const updateProof = `${updateAt}.${createHmac("sha256", apiKey)
      .update(`team-skill-hub/client-session/v1\n${signedSessionId}\n${signedWorkId}\n${updateAt}`)
      .digest("hex")}`;
    const signedTerminal = await callMcpWithoutSessionHeader(mcpUrl, apiKey, 902, "update_work_source", {
      workItemId: signedWorkId,
      sourceControlToken: signedSubmission.sourceControlToken,
      state: "terminal",
      clientSessionId: signedSessionId,
      clientSessionProof: updateProof,
    });
    assert.equal(signedTerminal.work.status, "cancelled");
    assert.equal(signedTerminal.sourceObservations.at(-1).reconciliationAction, "cancel");

    const submitted = await submitWorkAndAdvance(mcpUrl, apiKey, 1, {
      title: "Inspect OTA rollback",
      description: "Inspect OTA rollback handling after power loss",
      idempotencyKey: "mcp-work-1",
      expertId: "ota",
      routingMode: "explicit",
      repositoryId: "ota-repo",
      deploymentId: "ota-agent-write",
      workspaceMutationAuthorization: "allowed",
      requirements: [
        {
          id: "req:human-review",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "review.accepted", equals: true },
        },
      ],
    });
    const workId = String(submitted.work.workItemId);
    assert.equal(submitted.workItemId, workId);
    assert.equal(submitted.status, "running");
    assert.match(submitted.sourceControlToken, /^wsc_[A-Za-z0-9_-]{40,}$/);
    const taskId = String(submitted.currentTask.taskId);
    assert.match(workId, /^[0-9a-f-]{36}$/i);
    assert.equal(submitted.work.status, "running");
    assert.equal(submitted.work.sourceType, "mcp");
    assert.equal(submitted.work.sourceScope, "mcp-e2e-test/mcp-e2e-session");
    assert.equal(submitted.work.sourceRef, "mcp-work-1");
    assert.equal(submitted.sourceObservations.length, 1);
    assert.equal(submitted.sourceObservations[0].state, "active");
    assert.equal(submitted.sourceObservations[0].reconciliationAction, "noop");
    assert.equal(submitted.attempts.length, 1);
    assert.deepEqual(submitted.followUp, {
      required: true,
      tool: "wait_work",
      arguments: {
        workItemId: workId,
        afterEventId: 0,
        afterActivityEventId: 0,
        timeoutMs: 30_000,
      },
    });

    const replay = await submitWorkAndAdvance(mcpUrl, apiKey, 2, {
      title: "Inspect OTA rollback",
      description: "Inspect OTA rollback handling after power loss",
      idempotencyKey: "mcp-work-1",
      expertId: "ota",
      routingMode: "explicit",
      repositoryId: "ota-repo",
      deploymentId: "ota-agent-write",
      workspaceMutationAuthorization: "allowed",
      requirements: [
        {
          id: "req:human-review",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "review.accepted", equals: true },
        },
      ],
    });
    assert.equal(replay.work.workItemId, workId);
    assert.equal(replay.currentTask.taskId, taskId);

    await assert.rejects(
      () =>
        callMcp(mcpUrl, apiKey, 3, "submit_work", {
          title: "Conflicting work",
          description: "Different payload",
          idempotencyKey: "mcp-work-1",
          expertId: "ota",
          routingMode: "explicit",
          repositoryId: "ota-repo",
          deploymentId: "ota-agent-write",
        }),
      /WORK_IDEMPOTENCY_CONFLICT/,
    );
    await assert.rejects(() => callMcp(mcpUrl, otherKey, 4, "get_work", { workItemId: workId }), /FORBIDDEN|NOT_FOUND/);

    const claim = tasks.claim("worker-a", 1_000, 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
    })!;
    assert.equal(claim.taskId, taskId);

    const baseline = await callMcp(mcpUrl, apiKey, 40, "wait_work", {
      workItemId: workId,
      afterEventId: 0,
      afterActivityEventId: 0,
      timeoutMs: 0,
    });
    assert.ok(Number(baseline.nextEventId) > 0);
    assert.ok(Number(baseline.nextActivityEventId) > 0);
    const timelinePage = await callMcp(mcpUrl, apiKey, 157, "wait_work", {
      workItemId: workId,
      timelineCursor: { workEventId: 0, expertEventId: 0 },
      timeoutMs: 0,
      limit: 1,
    });
    assert.equal(timelinePage.timeline.events.length, 1);
    assert.ok(timelinePage.timeline.hasMore);
    assert.deepEqual(timelinePage.events, []);
    assert.deepEqual(timelinePage.activityEvents, []);
    assert.deepEqual(timelinePage.followUp.arguments.timelineCursor, timelinePage.timeline.nextCursor);
    const timelineRemainder = await callMcp(mcpUrl, apiKey, 158, "wait_work", {
      workItemId: workId,
      timelineCursor: timelinePage.timeline.nextCursor,
      timeoutMs: 0,
      limit: 100,
    });
    const mergedTimeline = [...timelinePage.timeline.events, ...timelineRemainder.timeline.events];
    assert.ok(mergedTimeline.some((event: { sourceKind: string }) => event.sourceKind === "work"));
    assert.ok(
      mergedTimeline.some(
        (event: { sourceKind: string; expertTaskId: string }) =>
          event.sourceKind === "expert" && event.expertTaskId === taskId,
      ),
    );
    assert.equal(
      new Set(
        mergedTimeline.map(
          (event: { sourceKind: string; sourceEventId: number }) => event.sourceKind + ":" + event.sourceEventId,
        ),
      ).size,
      mergedTimeline.length,
    );
    assert.ok(mergedTimeline.every((event: Record<string, unknown>) => !("details" in event)));
    await assert.rejects(
      () =>
        callMcp(mcpUrl, otherKey, 159, "wait_work", {
          workItemId: workId,
          timelineCursor: { workEventId: 0, expertEventId: 0 },
          timeoutMs: 0,
        }),
      /FORBIDDEN|NOT_FOUND/,
    );
    assert.deepEqual(baseline.followUp, {
      required: true,
      tool: "wait_work",
      arguments: {
        workItemId: workId,
        afterEventId: baseline.nextEventId,
        afterActivityEventId: baseline.nextActivityEventId,
        timeoutMs: 30_000,
      },
    });

    const primaryTask = tasks.get(taskId, "alice", "team-a");
    assert.equal(submitted.currentTask.taskId, primaryTask.taskId);
    const retryTask = tasks.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "mcp-work-1-retry-generation",
      problem: "Retry the same DAG Agent node",
      expertId: primaryTask.expertId,
      repositoryId: primaryTask.repositoryId ?? undefined,
      selectionMode: primaryTask.selectionMode,
      deploymentId: primaryTask.deploymentId ?? undefined,
      schemaVersion: primaryTask.schemaVersion,
      deploymentSnapshot: primaryTask.deploymentSnapshot ?? undefined,
      workItemId: primaryTask.workItemId ?? undefined,
      workAttemptId: primaryTask.workAttemptId ?? undefined,
      workspaceKey: primaryTask.workspaceKey ?? undefined,
      executionKind: "agent",
    });
    assert.notEqual(retryTask.taskId, primaryTask.taskId);
    tasks.requireWorker(retryTask.taskId, "worker-retry");
    const retryClaim = tasks.claim("worker-retry", 1_050, 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
    })!;
    assert.equal(retryClaim.taskId, retryTask.taskId);
    tasks.recordActivity(retryClaim, "model.started", 1, "", 0, 1_100);
    tasks.complete(retryClaim, "Retry generation complete", 1_150, { commitSha: "a".repeat(40) });

    const retryActivity = await callMcp(mcpUrl, apiKey, 47, "wait_work", {
      workItemId: workId,
      afterEventId: baseline.nextEventId,
      afterActivityEventId: baseline.nextActivityEventId,
      timeoutMs: 0,
    });
    assert.ok(
      retryActivity.activityEvents.some(
        (event: { type?: string; role?: string; taskId?: string }) =>
          event.type === "model.started" && event.role === "execution" && event.taskId === retryTask.taskId,
      ),
      "wait_work must follow activity from a retry-generation ExpertTask that is not attempt.taskId",
    );
    assert.ok(Number(retryActivity.nextActivityEventId) > Number(baseline.nextActivityEventId));

    const legacyWait = await callMcp(mcpUrl, apiKey, 43, "wait_work", {
      workItemId: workId,
      afterEventId: baseline.nextEventId,
      timeoutMs: 250,
    });
    assert.equal(legacyWait.timedOut, true);
    assert.deepEqual(legacyWait.activityEvents, []);
    assert.equal(legacyWait.nextActivityEventId, 0);
    assert.equal(Object.hasOwn(legacyWait.followUp.arguments, "afterActivityEventId"), false);

    const incrementalWait = callMcp(mcpUrl, apiKey, 41, "wait_work", {
      workItemId: workId,
      afterEventId: baseline.nextEventId,
      afterActivityEventId: retryActivity.nextActivityEventId,
      timeoutMs: 3_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    tasks.recordActivity(claim, "model.started", 1, "", 0, 1_100);
    const incremental = await incrementalWait;
    assert.equal(incremental.work.status, "running");
    assert.equal(incremental.timedOut, false);
    assert.ok(
      incremental.activityEvents.some(
        (event: { type?: string; role?: string; taskId?: string }) =>
          event.type === "model.started" && event.role === "execution" && event.taskId === taskId,
      ),
    );
    assert.ok(Number(incremental.nextActivityEventId) > Number(retryActivity.nextActivityEventId));
    assert.equal(incremental.followUp.required, true);
    assert.equal(incremental.followUp.tool, "wait_work");
    assert.deepEqual(incremental.followUp.arguments, {
      workItemId: workId,
      afterEventId: incremental.nextEventId,
      afterActivityEventId: incremental.nextActivityEventId,
      timeoutMs: 30_000,
    });

    const notifiedProgress = fetch(mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-skill-hub-api-key": apiKey,
        "x-skill-hub-client": "claude-code-test",
        "x-skill-hub-session-id": "mcp-e2e-session",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: {
          name: "wait_work",
          arguments: {
            workItemId: workId,
            afterEventId: incremental.nextEventId,
            afterActivityEventId: incremental.nextActivityEventId,
            timeoutMs: 5_000,
          },
          _meta: { progressToken: "progress-work-e2e" },
        },
      }),
    }).then(async (response) => {
      assert.equal(response.status, 200);
      return await response.text();
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    tasks.recordActivity(claim, "model.output", 2, "", 0, 1_175, "Reviewing the failing retry path");
    tasks.recordActivity(claim, "tool.activity", 3, "Grep", 1, 1_200);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    tasks.recordActivity(claim, "model.completed", 4, "", 0, 1_300);
    tasks.complete(claim, "OTA analysis complete", 2_000, { commitSha: "a".repeat(40) });

    const notifications = await notifiedProgress;
    assert.match(notifications, /notifications\/progress/);
    assert.match(notifications, /progress-work-e2e/);
    assert.match(notifications, /Worker/);
    const progressMessages = notifications
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)))
      .filter((message) => message.method === "notifications/progress")
      .map((message) => message.params?.message as string);
    assert.ok(
      progressMessages.some((message) => message.includes("Reviewing the failing retry path")),
      "wait_work progress notifications must include safe model output previews, not only generic activity labels",
    );

    const waiting = await callMcp(mcpUrl, apiKey, 5, "wait_work", {
      workItemId: workId,
      afterEventId: 0,
      afterActivityEventId: 0,
      timeoutMs: 500,
    });
    assert.equal(waiting.work.status, "waiting_review");
    assert.equal(waiting.latestModelOutput, "Reviewing the failing retry path");
    assert.equal(waiting.humanActionRequired, true);
    assert.equal(waiting.evidence, undefined);
    assert.equal(waiting.turns, undefined);
    assert.equal(waiting.workspace, undefined);
    assert.equal(waiting.verification, undefined);
    assert.ok(Array.isArray(waiting.events));
    assert.ok(Number(waiting.nextEventId) > 0);
    assert.ok(Array.isArray(waiting.activityEvents));
    assert.ok(
      waiting.activityEvents.some(
        (event: { type?: string; details?: string }) =>
          event.type === "model.output" && event.details === "Reviewing the failing retry path",
      ),
    );
    assert.ok(Number(waiting.nextActivityEventId) > 0);
    assert.deepEqual(waiting.followUp, {
      required: true,
      tool: "get_work",
      arguments: { workItemId: workId },
    });

    const fullWaiting = await callMcp(mcpUrl, apiKey, 44, "get_work", { workItemId: workId });
    const dagExpertEvidence = fullWaiting.dag.evidence.find((item: any) => item.type === "expert_result");
    assert.ok(dagExpertEvidence);
    assert.equal(dagExpertEvidence.subjectRevision, "a".repeat(40));
    assert.equal(dagExpertEvidence.passed, true);
    assert.equal(fullWaiting.turns.length, 1);
    assert.equal(fullWaiting.turns[0].runId, claim.runId);
    assert.equal(fullWaiting.turns[0].status, "succeeded");
    assert.equal(fullWaiting.workspace.workspaceKey, submitted.currentTask.workspaceKey);
    assert.deepEqual(fullWaiting.verification.requiredEvidence, ["expert_result"]);
    assert.deepEqual(fullWaiting.verification.requiredSteps, []);
    assert.deepEqual(fullWaiting.verification.results, []);
    assert.equal(fullWaiting.verification.passed, 0);
    assert.equal(fullWaiting.verification.failed, 0);

    const completed = await callMcp(mcpUrl, apiKey, 6, "review_work", {
      workItemId: workId,
      expectedRevision: fullWaiting.work.stateRevision,
      subjectRevision: "a".repeat(40),
      decision: "accepted",
      reason: "verified",
    });
    assert.equal(completed.work.status, "completed");
    assert.equal(completed.gate.ready, true);
    assert.equal(completed.gate.ready, true);
    const completedWait = await callMcp(mcpUrl, apiKey, 45, "wait_work", {
      workItemId: workId,
      afterEventId: waiting.nextEventId,
      afterActivityEventId: waiting.nextActivityEventId,
      timeoutMs: 0,
    });
    assert.equal(completedWait.terminal, true);
    assert.deepEqual(completedWait.followUp, {
      required: true,
      tool: "get_work",
      arguments: { workItemId: workId },
    });

    const completedReplay = await callMcp(mcpUrl, apiKey, 46, "submit_work", {
      title: "Inspect OTA rollback",
      description: "Inspect OTA rollback handling after power loss",
      idempotencyKey: "mcp-work-1",
      expertId: "ota",
      routingMode: "explicit",
      repositoryId: "ota-repo",
      deploymentId: "ota-agent-write",
      workspaceMutationAuthorization: "allowed",
      requirements: [
        {
          id: "req:human-review",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "review.accepted", equals: true },
        },
      ],
    });
    assert.equal(completedReplay.work.status, "completed");
    assert.deepEqual(completedReplay.followUp, {
      required: true,
      tool: "get_work",
      arguments: { workItemId: workId },
    });

    const workflowFree = await callMcp(mcpUrl, apiKey, 59, "submit_work", {
      title: "Workflow-free MCP work",
      description: "Verify durable work submission has no workflow selector",
      idempotencyKey: "mcp-work-workflow-free",
      expertId: "ota",
      routingMode: "explicit",
      repositoryId: "ota-repo",
      deploymentId: "ota-default",
    });
    assert.equal(Object.hasOwn(workflowFree.work, "workflowId"), false);
    assert.equal(Object.hasOwn(workflowFree.work, "workflowVersion"), false);
    await callMcp(mcpUrl, apiKey, 58, "cancel_work", {
      workItemId: workflowFree.work.workItemId,
    });

    const approvalSubmission = await submitWorkAndAdvance(mcpUrl, apiKey, 66, {
      title: "Approval-gated workspace change",
      description: "Modify a fixture and require explicit completion approval",
      idempotencyKey: "mcp-work-approval",
      expertId: "ota-write",
      routingMode: "explicit",
      repositoryId: "ota-repo",
      deploymentId: "ota-write-default",
      workspaceMutationAuthorization: "allowed",
      requirements: [
        {
          id: "user:work-completion-approval",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "approval.work_completion.workspace_revision.approved", equals: true },
        },
      ],
    });
    const approvalTaskId = String(approvalSubmission.currentTask.taskId);
    const approvalClaim = tasks.claim("worker-a", 7_000, 30_000, "ota-write", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
      workspacePermissionModels: ["shared-gid-v1", "single-uid-v2"],
    })!;
    assert.equal(approvalClaim.taskId, approvalTaskId);
    const approvalSummary = {
      baseCommit: "c".repeat(40),
      changedFiles: ["fixture.txt"],
      addedFiles: [],
      deletedFiles: [],
      diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
      contentRevision: "d".repeat(64),
    };
    const approvalSubject = "workspace:" + approvalSummary.contentRevision;
    tasks.complete(
      approvalClaim,
      "workspace updated",
      8_000,
      { commitSha: approvalSummary.baseCommit },
      undefined,
      approvalSummary,
    );
    const approvalWaiting = await callMcp(mcpUrl, apiKey, 67, "get_work", {
      workItemId: approvalSubmission.work.workItemId,
    });
    assert.equal(approvalWaiting.work.status, "waiting_review");
    assert.equal(approvalWaiting.work.currentSubjectRevision, approvalSubject);
    assert.ok(approvalWaiting.gate.missing.includes("policy:review_accepted"));
    assert.ok(approvalWaiting.gate.missing.includes("user:work-completion-approval"));
    assert.deepEqual(approvalWaiting.runtime, {
      requiredProfile: null,
      effectiveProfile: "codex-workspace-write",
    });
    assert.deepEqual(approvalWaiting.workspaceChangeSummary, approvalSummary);
    assert.equal(Array.isArray(approvalWaiting.reviews), true);
    assert.equal(Array.isArray(approvalWaiting.approvals), true);

    const approvalReviewed = await callMcp(mcpUrl, apiKey, 68, "review_work", {
      workItemId: approvalSubmission.work.workItemId,
      expectedRevision: approvalWaiting.work.stateRevision,
      subjectRevision: approvalSubject,
      decision: "accepted",
    });
    assert.equal(approvalReviewed.work.status, "running");
    assert.ok(approvalReviewed.gate.missing.includes("user:work-completion-approval"));
    assert.ok(approvalReviewed.gate.missing.some((item: string) => item.startsWith("NODE_RUNNING:approval:")));
    assert.equal(approvalReviewed.reviews.at(-1).decision, "accepted");
    assert.equal(approvalReviewed.reviews.at(-1).subjectRevision, approvalSubject);

    await assert.rejects(
      () =>
        callMcp(mcpUrl, workerKey, 69, "approve_work", {
          workItemId: approvalSubmission.work.workItemId,
          expectedRevision: approvalReviewed.work.stateRevision,
          subjectRevision: approvalSubject,
          approvalScope: "work_completion",
          decision: "approved",
        }),
      /MCP_TOOL_FORBIDDEN_FOR_PRINCIPAL|WORK_APPROVAL_FORBIDDEN/,
    );
    await assert.rejects(
      () =>
        callMcp(mcpUrl, apiKey, 70, "approve_work", {
          workItemId: approvalSubmission.work.workItemId,
          expectedRevision: approvalReviewed.work.stateRevision - 1,
          subjectRevision: approvalSubject,
          approvalScope: "work_completion",
          decision: "approved",
        }),
      /STALE_WORK_REVISION/,
    );
    await assert.rejects(
      () =>
        callMcp(mcpUrl, apiKey, 71, "approve_work", {
          workItemId: approvalSubmission.work.workItemId,
          expectedRevision: approvalReviewed.work.stateRevision,
          subjectRevision: "workspace:" + "e".repeat(64),
          approvalScope: "work_completion",
          decision: "approved",
        }),
      /STALE_WORK_SUBJECT/,
    );

    const approvalCompleted = await callMcp(mcpUrl, apiKey, 72, "approve_work", {
      workItemId: approvalSubmission.work.workItemId,
      expectedRevision: approvalReviewed.work.stateRevision,
      subjectRevision: approvalSubject,
      approvalScope: "work_completion",
      decision: "approved",
      actor: "mallory",
      role: "admin",
    });
    assert.equal(approvalCompleted.work.status, "completed");
    assert.equal(approvalCompleted.gate.ready, true);
    assert.equal(approvalCompleted.approvals.at(-1).actor, "alice");
    assert.equal(approvalCompleted.approvals.at(-1).role, "developer");
    const approvalStore = new WorkOrchestrationStore(runtimeDb);
    const reviewEvent = approvalStore
      .listEvents(approvalSubmission.work.workItemId)
      .events.find((event) => event.eventType === "review.decided");
    assert.ok(reviewEvent);
    assert.equal(reviewEvent.actorKind, "unknown");
    assert.equal(reviewEvent.actorId, "alice");
    assert.equal(reviewEvent.actorSource, "mcp");
    assert.equal(reviewEvent.interventionKind, "review_decision");
    const approvalEvent = approvalStore
      .listEvents(approvalSubmission.work.workItemId)
      .events.find((event) => event.eventType === "approval.decided");
    assert.ok(approvalEvent);
    assert.equal(approvalEvent.actorKind, "unknown");
    assert.equal(approvalEvent.actorId, "alice");
    assert.equal(approvalEvent.actorSource, "mcp");
    assert.equal(approvalEvent.interventionKind, "approval_decision");
    const developerApproval = approvalStore.listApprovals(approvalSubmission.work.workItemId).at(-1)!;
    assert.equal(developerApproval.actor, "alice");
    assert.equal(developerApproval.role, "developer");
    assert.equal(developerApproval.approvalScope, "work_completion");
    assert.equal(developerApproval.subjectType, "workspace_revision");
    assert.equal(developerApproval.subjectRevision, approvalSubject);
    approvalStore.close();

    const adminSubmission = await submitWorkAndAdvance(mcpUrl, apiKey, 73, {
      title: "Admin approval precedence",
      description: "Verify admin role is recorded when principal has admin and developer",
      idempotencyKey: "mcp-work-admin-approval",
      expertId: "ota-write",
      routingMode: "explicit",
      repositoryId: "ota-repo",
      deploymentId: "ota-write-default",
      workspaceMutationAuthorization: "allowed",
      requirements: [
        {
          id: "user:work-completion-approval",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "approval.work_completion.workspace_revision.approved", equals: true },
        },
      ],
    });
    const adminClaim = tasks.claim("worker-a", 9_000, 30_000, "ota-write", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
      workspacePermissionModels: ["shared-gid-v1", "single-uid-v2"],
    })!;
    assert.equal(adminClaim.taskId, adminSubmission.currentTask.taskId);
    const adminSummary = {
      ...approvalSummary,
      contentRevision: "f".repeat(64),
    };
    const adminSubject = "workspace:" + adminSummary.contentRevision;
    tasks.complete(
      adminClaim,
      "admin workspace updated",
      10_000,
      { commitSha: adminSummary.baseCommit },
      undefined,
      adminSummary,
    );
    const adminWaiting = await callMcp(mcpUrl, apiKey, 74, "get_work", { workItemId: adminSubmission.work.workItemId });
    const adminReviewed = await callMcp(mcpUrl, apiKey, 75, "review_work", {
      workItemId: adminSubmission.work.workItemId,
      expectedRevision: adminWaiting.work.stateRevision,
      subjectRevision: adminSubject,
      decision: "accepted",
    });
    const adminCompleted = await callMcp(mcpUrl, adminKey, 76, "approve_work", {
      workItemId: adminSubmission.work.workItemId,
      expectedRevision: adminReviewed.work.stateRevision,
      subjectRevision: adminSubject,
      approvalScope: "work_completion",
      decision: "approved",
    });
    assert.equal(adminCompleted.work.status, "completed");
    const adminStore = new WorkOrchestrationStore(runtimeDb);
    assert.equal(adminStore.listApprovals(adminSubmission.work.workItemId).at(-1)!.role, "admin");
    adminStore.close();

    const publicationSubmission = await submitWorkAndAdvance(mcpUrl, apiKey, 77, {
      title: "Publication approval via MCP",
      description: "Prepare a publication artifact and approve only its exact commit",
      idempotencyKey: "mcp-work-publication-approval",
      expertId: "ota-write",
      routingMode: "explicit",
      repositoryId: "ota-repo",
      deploymentId: "ota-write-default",
      workspaceMutationAuthorization: "allowed",
      requirements: [
        {
          id: "user:work-completion-approval",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "approval.work_completion.workspace_revision.approved", equals: true },
        },
      ],
    });
    const publicationClaim = tasks.claim("worker-a", 11_000, 30_000, "ota-write", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
      workspacePermissionModels: ["shared-gid-v1", "single-uid-v2"],
    })!;
    assert.equal(publicationClaim.taskId, publicationSubmission.currentTask.taskId);
    const publicationSummary = {
      ...approvalSummary,
      contentRevision: "1".repeat(64),
    };
    const publicationWorkspaceSubject = "workspace:" + publicationSummary.contentRevision;
    tasks.complete(
      publicationClaim,
      "publication workspace updated",
      12_000,
      { commitSha: publicationSummary.baseCommit },
      undefined,
      publicationSummary,
    );
    const publicationWaiting = await callMcp(mcpUrl, apiKey, 78, "get_work", {
      workItemId: publicationSubmission.work.workItemId,
    });
    const publicationReviewed = await callMcp(mcpUrl, apiKey, 79, "review_work", {
      workItemId: publicationSubmission.work.workItemId,
      expectedRevision: publicationWaiting.work.stateRevision,
      subjectRevision: publicationWorkspaceSubject,
      decision: "accepted",
    });
    const publicationStore = new WorkPublicationStore(runtimeDb);
    const publication = publicationStore.createOrReusePublication(
      {
        workItemId: publicationSubmission.work.workItemId,
        workAttemptId: publicationReviewed.attempts.at(-1).workAttemptId,
        workspaceId: publicationReviewed.workspace.workspaceId,
        sourceSubjectRevision: publicationWorkspaceSubject,
        baseCommit: publicationSummary.baseCommit,
        repositoryId: "ota-repo",
        repositoryIdentityRevision: 1,
        publicationPolicyRevision: 1,
        branchName: "skillhub/work/mcp-publication-a1",
        pushRemoteName: "origin",
        pushRefspec: "2".repeat(40) + ":refs/heads/skillhub/work/mcp-publication-a1",
        ownerWorkerId: "worker-a",
        commitTimestamp: 1_800_000_000_000,
        commitAuthorName: "Team Skill Hub",
        commitAuthorEmail: "team-skill-hub@local.invalid",
        commitMessage: "Publication approval MCP\n",
        executionSnapshot: {
          workspacePath: "/srv/workspaces/mcp-publication",
          repositoryUrl: "https://example.test/ota.git",
          defaultBranch: "main",
          branchPrefix: "skillhub/work/",
          protectedBranches: ["main"],
          allowedPushRemote: "origin",
          credentialRef: "publish-ref",
          expectedContentRevision: publicationSummary.contentRevision,
          approvedChangeSummary: publicationSummary,
        },
      },
      13_000,
    );
    const preparedPublication = publicationStore.transitionPublication(
      publication.publicationId,
      "prepared",
      {
        commitSha: "2".repeat(40),
        treeSha: "3".repeat(40),
        artifactRef: "publication:" + publication.publicationId,
      },
      13_100,
    );
    publicationStore.close();
    const publicationVisible = await callMcp(mcpUrl, apiKey, 82, "get_work", {
      workItemId: publicationSubmission.work.workItemId,
    });
    assert.deepEqual(publicationVisible.publication, {
      publicationId: preparedPublication.publicationId,
      state: "prepared",
      sourceSubjectRevision: publicationWorkspaceSubject,
      repositoryId: "ota-repo",
      publicationPolicyRevision: 1,
      branchName: "skillhub/work/mcp-publication-a1",
      commitSha: "2".repeat(40),
      treeSha: "3".repeat(40),
      artifactRef: "publication:" + preparedPublication.publicationId,
      approvalState: "pending",
      retryCount: 0,
      nextAttemptAt: null,
      lastErrorCode: null,
      lastErrorContext: null,
      preparedAt: 13_100,
      approvedAt: null,
      pushedAt: null,
    });
    const visibleJson = JSON.stringify(publicationVisible);
    assert.equal(visibleJson.includes("credentialRef"), false);
    assert.equal(visibleJson.includes("publish-ref"), false);
    assert.equal(visibleJson.includes("executionSnapshot"), false);
    const publicationSubject = "publication:" + preparedPublication.publicationId + ":" + preparedPublication.commitSha;

    const compactChangeRequests = new WorkChangeRequestStore(runtimeDb);
    const compactChangeRequest = compactChangeRequests.createOrReuse(
      {
        workItemId: publicationSubmission.work.workItemId,
        workAttemptId: publicationReviewed.attempts.at(-1).workAttemptId,
        publicationId: preparedPublication.publicationId,
        ownerWorkerId: "worker-a",
        repositoryIdentity: "https://github.com/example/ota.git",
        repositoryUrl: "https://github.com/example/ota.git",
        headBranch: "skillhub/work/mcp-publication-a1",
        headCommit: "2".repeat(40),
        baseBranch: "main",
        title: "Publication approval MCP",
        body: "Created by MCP E2E",
        idempotencyKey: "mcp-publication-change-request",
        credentialGrantRef: "publish-ref",
      },
      13_200,
    );
    const compactClaim = compactChangeRequests.claim("worker-a", 13_300, 30_000)!;
    assert.equal(compactClaim.changeRequestId, compactChangeRequest.changeRequestId);
    compactChangeRequests.complete(
      compactClaim,
      {
        success: true,
        provider: "github",
        externalId: "8",
        url: "https://github.com/example/ota/pull/8",
        headCommit: "2".repeat(40),
        baseBranch: "main",
      },
      13_400,
    );
    compactChangeRequests.close();
    const compactPublicationWait = await callMcp(mcpUrl, apiKey, 820, "wait_work", {
      workItemId: publicationSubmission.work.workItemId,
      afterEventId: 0,
      timeoutMs: 0,
    });
    assert.deepEqual(compactPublicationWait.changeRequest, {
      state: "created",
      provider: "github",
      externalId: "8",
      url: "https://github.com/example/ota/pull/8",
    });

    await assert.rejects(
      () =>
        callMcp(mcpUrl, workerKey, 80, "approve_work", {
          workItemId: publicationSubmission.work.workItemId,
          expectedRevision: publicationReviewed.work.stateRevision,
          subjectRevision: publicationSubject,
          approvalScope: "publish_work_branch",
          decision: "approved",
        }),
      /MCP_TOOL_FORBIDDEN_FOR_PRINCIPAL|WORK_APPROVAL_FORBIDDEN/,
    );
    const publicationApproved = await callMcp(mcpUrl, apiKey, 81, "approve_work", {
      workItemId: publicationSubmission.work.workItemId,
      expectedRevision: publicationReviewed.work.stateRevision,
      subjectRevision: publicationSubject,
      approvalScope: "publish_work_branch",
      decision: "approved",
      actor: "mallory",
      role: "admin",
    });
    assert.equal(publicationApproved.work.status, "running");
    assert.ok(
      publicationApproved.gate.missing.some(
        (item: string) => item.startsWith("NODE_RUNNING:") || item.includes("publication"),
      ),
    );
    const publicationCheck = new WorkPublicationStore(runtimeDb);
    assert.equal(publicationCheck.getPublication(preparedPublication.publicationId).state, "approved");
    publicationCheck.close();
    const publicationApprovalStore = new WorkOrchestrationStore(runtimeDb);
    const storedPublicationApproval = publicationApprovalStore
      .listApprovals(publicationSubmission.work.workItemId)
      .at(-1)!;
    assert.equal(storedPublicationApproval.actor, "alice");
    assert.equal(storedPublicationApproval.role, "developer");
    assert.equal(storedPublicationApproval.approvalScope, "publish_work_branch");
    assert.equal(storedPublicationApproval.subjectType, "publication_artifact");
    assert.equal(storedPublicationApproval.subjectRevision, publicationSubject);
    publicationApprovalStore.close();

    const omittedRouteIds = await submitWorkAndAdvance(mcpUrl, apiKey, 60, {
      title: "Auto route omitted identifiers",
      description: "Verify Claude optional routing placeholders are treated as omitted",
      idempotencyKey: "mcp-work-omit-route-ids",
      expertId: "ota",
      repositoryId: ":omit:",
      deploymentId: ":omit:",
    });
    assert.equal(omittedRouteIds.work.status, "running");
    assert.equal(omittedRouteIds.work.repositoryId, null);
    assert.equal(omittedRouteIds.work.requestedDeploymentId, null);
    assert.equal(omittedRouteIds.currentTask.deploymentId, "ota-default");
    await callMcp(mcpUrl, apiKey, 61, "cancel_work", {
      workItemId: omittedRouteIds.work.workItemId,
    });

    const unspecifiedRouteIds = await submitWorkAndAdvance(mcpUrl, apiKey, 62, {
      title: "Auto route unspecified identifiers",
      description: "Verify Claude unspecified routing placeholders are treated as omitted",
      idempotencyKey: "mcp-work-unspecified-route-ids",
      expertId: "ota",
      repositoryId: "__UNSPECIFIED__",
      deploymentId: "__UNSPECIFIED__",
    });
    assert.equal(unspecifiedRouteIds.work.status, "running");
    assert.equal(unspecifiedRouteIds.work.repositoryId, null);
    assert.equal(unspecifiedRouteIds.work.requestedDeploymentId, null);
    assert.equal(unspecifiedRouteIds.currentTask.deploymentId, "ota-default");
    await callMcp(mcpUrl, apiKey, 63, "cancel_work", {
      workItemId: unspecifiedRouteIds.work.workItemId,
    });

    const autoRoutingIgnoresPlaceholders = await submitWorkAndAdvance(mcpUrl, apiKey, 64, {
      title: "Auto routing ignores placeholder route values",
      description: "Auto routing ignores model-generated placeholder route identifiers",
      idempotencyKey: "mcp-work-auto-routing-placeholder",
      expertId: "ota",
      routingMode: "auto",
      repositoryId: "unspecified",
      deploymentId: "unspecified",
    });
    assert.equal(autoRoutingIgnoresPlaceholders.work.status, "running");
    assert.equal(autoRoutingIgnoresPlaceholders.work.repositoryId, null);
    assert.equal(autoRoutingIgnoresPlaceholders.work.requestedDeploymentId, null);
    assert.equal(autoRoutingIgnoresPlaceholders.currentTask.deploymentId, "ota-default");
    await callMcp(mcpUrl, apiKey, 65, "cancel_work", {
      workItemId: autoRoutingIgnoresPlaceholders.work.workItemId,
    });

    const sourceTerminalSubmission = await submitWorkAndAdvance(mcpUrl, apiKey, 801, {
      title: "MCP source terminal",
      description: "validate source terminal cancellation",
      idempotencyKey: "mcp-source-terminal",
      expertId: "ota",
      routingMode: "explicit",
      repositoryId: "ota-repo",
      deploymentId: "ota-default",
    });
    const sourceTerminalClaim = tasks.claim("worker-source-terminal", 10_000, 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.equal(sourceTerminalClaim.taskId, sourceTerminalSubmission.currentTask.taskId);
    const sourceTerminal = await callMcp(mcpUrl, apiKey, 802, "update_work_source", {
      workItemId: sourceTerminalSubmission.work.workItemId,
      sourceControlToken: sourceTerminalSubmission.sourceControlToken,
      state: "terminal",
      detail: "source lifecycle ended",
    });
    assert.equal(sourceTerminal.work.status, "cancelled");
    assert.equal(sourceTerminal.currentTask.status, "running");
    assert.equal(sourceTerminal.currentTask.cancellationRequested, true);
    assert.equal(sourceTerminal.sourceObservations.at(-1).state, "terminal");
    assert.equal(sourceTerminal.sourceObservations.at(-1).reconciliationAction, "cancel");

    const blockedSubmission = await submitWorkAndAdvance(mcpUrl, apiKey, 82, {
      title: "Resume blocked OTA work",
      description: "Block on a missing deployment and resume after it is configured",
      idempotencyKey: "mcp-work-resume",
      expertId: "ota",
      routingMode: "explicit",
      repositoryId: "ota-repo",
      deploymentId: "ota-resume-default",
    });
    assert.equal(blockedSubmission.work.status, "blocked");
    assert.equal(blockedSubmission.work.resumeCondition, "manual");
    assert.ok(Number(blockedSubmission.work.blockedAt) > 0);

    const resumeExperts = new ExpertStore(runtimeDb);
    resumeExperts.putDeployment({
      id: "ota-resume-default",
      expertId: "ota",
      repositoryIds: ["ota-repo"],
      repositories: [
        {
          id: "ota-repo",
          url: "https://example.test/ota.git",
          branch: "main",
          verificationPolicy: {
            version: 1,
            required: [{ id: "build", type: "command", argv: ["true"], timeoutMs: 1000, evidenceType: "build" }],
          },
        },
      ],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
    });
    resumeExperts.close();
    const resumedWork = await callMcp(mcpUrl, apiKey, 83, "resume_work", {
      workItemId: blockedSubmission.work.workItemId,
      expectedRevision: blockedSubmission.work.stateRevision,
    });
    assert.equal(resumedWork.work.status, "running");
    assert.equal(resumedWork.work.blockedReason, null);
    assert.ok(resumedWork.currentTask?.taskId);
    const resumeStore = new WorkOrchestrationStore(runtimeDb);
    const resumeEvent = resumeStore
      .listEvents(blockedSubmission.work.workItemId)
      .events.find((event) => event.eventType === "work.resumed");
    assert.ok(resumeEvent);
    assert.equal(resumeEvent.actorKind, "unknown");
    assert.equal(resumeEvent.actorId, "alice");
    assert.equal(resumeEvent.actorSource, "mcp");
    assert.equal(resumeEvent.interventionKind, "resume");
    resumeStore.close();
    await callMcp(mcpUrl, apiKey, 84, "cancel_work", { workItemId: blockedSubmission.work.workItemId });
    const cancelStore = new WorkOrchestrationStore(runtimeDb);
    const cancelEvent = cancelStore
      .listEvents(blockedSubmission.work.workItemId)
      .events.find((event) => event.eventType === "work_attempt.cancelled");
    assert.ok(cancelEvent);
    assert.equal(cancelEvent.actorKind, "unknown");
    assert.equal(cancelEvent.actorId, "alice");
    assert.equal(cancelEvent.actorSource, "mcp");
    assert.equal(cancelEvent.interventionKind, "cancel");
    cancelStore.close();

    const reworkSubmission = await submitWorkAndAdvance(mcpUrl, apiKey, 7, {
      title: "Inspect OTA retry",
      description: "Inspect OTA retry path",
      idempotencyKey: "mcp-work-rework",
      expertId: "ota",
      routingMode: "explicit",
      repositoryId: "ota-repo",
      deploymentId: "ota-default",
      requirements: [
        {
          id: "req:rework-review",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "review.accepted", equals: true },
        },
      ],
    });
    const reworkTaskId = String(reworkSubmission.currentTask.taskId);
    const reworkClaim = tasks.claim("worker-a", 3_000, 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.equal(reworkClaim.taskId, reworkTaskId);
    tasks.complete(reworkClaim, "needs more validation", 4_000, { commitSha: "b".repeat(40) });
    const reworkWaiting = await callMcp(mcpUrl, apiKey, 8, "get_work", {
      workItemId: reworkSubmission.work.workItemId,
    });
    assert.equal(reworkWaiting.work.status, "waiting_review");

    const feedback = await callMcp(mcpUrl, apiKey, 9, "submit_expert_task_feedback", {
      taskId: reworkTaskId,
      disposition: "partially_adopted",
      reason: "补验证",
      needsRework: true,
    });
    assert.equal(feedback.feedback.disposition, "partially_adopted");
    assert.equal(feedback.work.attempts.length, 2);
    assert.equal(feedback.work.work.status, "running");
    assert.equal(feedback.work.attempts[1].originWorkAttemptId, feedback.work.attempts[0].workAttemptId);
    assert.equal(feedback.work.attempts[1].whatShouldChange, "补验证");
    assert.equal(feedback.work.attempts[1].createdBy, "alice");

    const cancellable = await callMcp(mcpUrl, apiKey, 10, "submit_work", {
      title: "Cancel OTA work",
      description: "Cancel this OTA work before execution",
      idempotencyKey: "mcp-work-cancel",
      expertId: "ota",
      routingMode: "explicit",
      repositoryId: "ota-repo",
      deploymentId: "ota-default",
      workspaceMutationAuthorization: "forbidden",
    });
    const cancelled = await callMcp(mcpUrl, apiKey, 11, "cancel_work", {
      workItemId: cancellable.work.workItemId,
    });
    assert.equal(cancelled.work.status, "cancelled");
    assert.equal(cancelled.attempts.length, 0);
  } finally {
    tasks?.close();
    if (app) await app.close();
    if (oldRuntimeDb === undefined) delete process.env.EXPERT_RUNTIME_DB;
    else process.env.EXPERT_RUNTIME_DB = oldRuntimeDb;
    rmSync(root, { recursive: true, force: true });
  }
});

test("server startup reconciliation advances durable completed work without a client read", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "work-reconcile-server-"));
  const runtimeDb = path.join(root, "runtime.sqlite");
  const dataDir = path.join(root, "app-data");
  const oldRuntimeDb = process.env.EXPERT_RUNTIME_DB;
  const oldInterval = process.env.EXPERT_WORK_RECONCILE_INTERVAL_MS;
  process.env.EXPERT_RUNTIME_DB = runtimeDb;
  process.env.EXPERT_WORK_RECONCILE_INTERVAL_MS = "20";

  let app: Awaited<ReturnType<typeof StartServer>> | undefined;
  let observer: WorkOrchestrationStore | undefined;
  try {
    const experts = new ExpertStore(runtimeDb);
    const tasks = new ExpertTaskStore(runtimeDb);
    const work = new WorkOrchestrationStore(runtimeDb);
    experts.putDefinition({
      id: "ota",
      displayName: "OTA Expert",
      capabilities: ["ota"],
      keywords: ["ota"],
      active: true,
    });
    experts.putDeployment({
      id: "ota-default",
      expertId: "ota",
      repositoryIds: ["ota-repo"],
      repositories: [
        {
          id: "ota-repo",
          url: "https://example.test/ota.git",
          branch: "main",
          verificationPolicy: {
            version: 1,
            required: [{ id: "build", type: "command", argv: ["true"], timeoutMs: 1000, evidenceType: "build" }],
          },
        },
      ],
      principals: ["alice"],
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
      active: true,
    });
    const orchestrator = new WorkOrchestrator(work, tasks, new ExpertDispatchService(experts, tasks));
    const detail = submitPreCutoverLegacy(orchestrator, runtimeDb, {
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "server-reconcile-1",
      sourceType: "mcp",
      title: "Recover completed work",
      description: "observe task completion after server restart",
      policy: { reviewRequired: true },
      expertId: "ota",
      deploymentId: "ota-default",
      repositoryId: "ota-repo",
    });
    const claim = tasks.claim("worker-a", 1_000, 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    tasks.complete(claim, "done before restart", 2_000, { commitSha: "e".repeat(40) });
    work.close();
    tasks.close();
    experts.close();

    const auth = new ApiKeyAuthenticationProvider({
      "work-reconcile-key": { id: "alice", roles: ["developer", "internal"], tenantId: "team-a" },
    });
    const search = new SqliteFtsSearchBackend();
    const config: AppConfig = {
      host: "127.0.0.1",
      port: 0,
      dataDir,
      defaultRoles: [],
      authentication: { mode: "api-key", apiKeys: {} },
      repositories: [],
    };
    const service = new SkillHubApplicationService(
      config,
      [],
      new MemoryRegistryStore(),
      search,
      new SearchRoutingStrategy(search),
      auth,
      new StaticRolePermissionProvider(),
      [],
      new LoggingEventSink(),
    );
    await service.initialize();
    const { startServer } = await import("../src/server.js");
    app = await startServer(config, service);

    observer = new WorkOrchestrationStore(runtimeDb);
    const deadline = Date.now() + 1_500;
    let status = observer.getWork(detail.work.workItemId, "alice", "team-a").status;
    while (status !== "waiting_review" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      status = observer.getWork(detail.work.workItemId, "alice", "team-a").status;
    }
    assert.equal(status, "waiting_review");
  } finally {
    observer?.close();
    if (app) await app.close();
    if (oldRuntimeDb === undefined) delete process.env.EXPERT_RUNTIME_DB;
    else process.env.EXPERT_RUNTIME_DB = oldRuntimeDb;
    if (oldInterval === undefined) delete process.env.EXPERT_WORK_RECONCILE_INTERVAL_MS;
    else process.env.EXPERT_WORK_RECONCILE_INTERVAL_MS = oldInterval;
    rmSync(root, { recursive: true, force: true });
  }
});

test("server restart resumes one durable verification continuation and preserves one WorkAttempt", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "work-verification-restart-"));
  const runtimeDb = path.join(root, "runtime.sqlite");
  const dataDir = path.join(root, "app-data");
  const oldRuntimeDb = process.env.EXPERT_RUNTIME_DB;
  const oldInterval = process.env.EXPERT_WORK_RECONCILE_INTERVAL_MS;
  process.env.EXPERT_RUNTIME_DB = runtimeDb;
  process.env.EXPERT_WORK_RECONCILE_INTERVAL_MS = "20";

  let app: Awaited<ReturnType<typeof StartServer>> | undefined;
  let observerTasks: ExpertTaskStore | undefined;
  let observerWork: WorkOrchestrationStore | undefined;
  try {
    const experts = new ExpertStore(runtimeDb);
    const tasks = new ExpertTaskStore(runtimeDb);
    const work = new WorkOrchestrationStore(runtimeDb);
    experts.putDefinition({
      id: "ota",
      displayName: "OTA Expert",
      capabilities: ["ota"],
      keywords: ["ota"],
      active: true,
    });
    experts.putDeployment({
      id: "ota-default",
      expertId: "ota",
      repositoryIds: ["ota-repo"],
      repositories: [
        {
          id: "ota-repo",
          url: "https://example.test/ota.git",
          branch: "main",
          verificationPolicy: {
            version: 1,
            required: [{ id: "build", type: "command", argv: ["true"], timeoutMs: 1000, evidenceType: "build" }],
          },
        },
      ],
      principals: ["alice"],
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
      active: true,
    });
    const orchestrator = new WorkOrchestrator(work, tasks, new ExpertDispatchService(experts, tasks));
    const detail = submitPreCutoverLegacy(orchestrator, runtimeDb, {
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "restart-verification-continuation",
      sourceType: "mcp",
      title: "Restart verification continuation",
      description: "resume a failed verifier exactly once after restart",
      policy: {
        lifecyclePolicy: { continuation: { maxTurnsPerRun: 2 } },
        requiredEvidence: ["expert_result", "unit_test"],
        verificationSteps: [
          {
            id: "unit",
            type: "command",
            argv: ["npm", "test"],
            timeoutMs: 60_000,
            evidenceType: "unit_test",
          },
        ],
        reviewRequired: true,
      },
      expertId: "ota",
      deploymentId: "ota-default",
      repositoryId: "ota-repo",
    });
    const attempt = detail.attempts[0]!;
    const workspace = work.getWorkspace(attempt.workspaceId!);
    const revision = "f".repeat(40);
    work.assignWorkspaceOwner(
      workspace.workspaceId,
      "worker-a",
      "/srv/workspaces/" + workspace.workspaceKey,
      1_100,
      revision,
    );
    const first = tasks.claim("worker-a", 1_000, 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    tasks.complete(first, "first run", 2_000, { commitSha: revision }, [
      {
        stepId: "unit",
        type: "command",
        evidenceType: "unit_test",
        status: "failed",
        exitCode: 1,
        durationMs: 10,
        errorCode: "VERIFICATION_EXIT_NONZERO",
        subjectRevision: revision,
        environmentIdentity: "worker:worker-a",
        verifierIdentity: "team-skill-hub-worker",
      },
    ]);
    const scheduled = orchestrator.reconcileWork(detail.work.workItemId, "alice", "team-a", 3_000);
    assert.equal(scheduled.work.nextActionType, "continuation");
    assert.equal(scheduled.currentTask!.continuationCount, 0);
    assert.equal(scheduled.attempts.length, 1);
    const taskId = scheduled.currentTask!.taskId;
    work.close();
    tasks.close();
    experts.close();

    const registry = new PersistentWorkerRegistry(path.join(root, "expert-workers.sqlite"));
    registry.enroll("worker-a", ["ota"]);
    registry.approve("worker-a");
    registry.recordHeartbeat("worker-a", Date.now());
    registry.close();

    const auth = new ApiKeyAuthenticationProvider({
      "work-restart-key": { id: "alice", roles: ["developer", "internal"], tenantId: "team-a" },
    });
    const search = new SqliteFtsSearchBackend();
    const config: AppConfig = {
      host: "127.0.0.1",
      port: 0,
      dataDir,
      defaultRoles: [],
      authentication: { mode: "api-key", apiKeys: {} },
      repositories: [],
    };
    const service = new SkillHubApplicationService(
      config,
      [],
      new MemoryRegistryStore(),
      search,
      new SearchRoutingStrategy(search),
      auth,
      new StaticRolePermissionProvider(),
      [],
      new LoggingEventSink(),
    );
    await service.initialize();
    const { startServer } = await import("../src/server.js");
    app = await startServer(config, service);

    observerTasks = new ExpertTaskStore(runtimeDb);
    observerWork = new WorkOrchestrationStore(runtimeDb);
    const requeueDeadline = Date.now() + 1_500;
    let continued = observerTasks.get(taskId, "alice", "team-a");
    while ((continued.status !== "queued" || continued.continuationCount !== 1) && Date.now() < requeueDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      continued = observerTasks.get(taskId, "alice", "team-a");
    }
    assert.equal(continued.status, "queued");
    assert.equal(continued.continuationCount, 1);
    assert.equal(observerWork.listAttempts(detail.work.workItemId).length, 1);

    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(observerTasks.get(taskId, "alice", "team-a").continuationCount, 1);

    const second = observerTasks.claim("worker-a", Date.now(), 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.equal(second.taskId, taskId);
    assert.notEqual(second.runId, first.runId);
    observerTasks.complete(second, "second run", Date.now(), { commitSha: revision }, [
      {
        stepId: "unit",
        type: "command",
        evidenceType: "unit_test",
        status: "passed",
        exitCode: 0,
        durationMs: 8,
        errorCode: null,
        subjectRevision: revision,
        environmentIdentity: "worker:worker-a",
        verifierIdentity: "team-skill-hub-worker",
      },
    ]);

    const finishDeadline = Date.now() + 1_500;
    let finalStatus = observerWork.getWork(detail.work.workItemId, "alice", "team-a").status;
    while (finalStatus !== "waiting_review" && Date.now() < finishDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      finalStatus = observerWork.getWork(detail.work.workItemId, "alice", "team-a").status;
    }
    assert.equal(finalStatus, "waiting_review");
    assert.equal(observerWork.listAttempts(detail.work.workItemId).length, 1);
    const unitEvidence = observerWork
      .listEvidence(detail.work.workItemId)
      .filter((item) => item.type === "unit_test" && item.subjectRevision === revision);
    assert.equal(unitEvidence.length, 2);
    assert.deepEqual(unitEvidence.map((item) => item.status).sort(), ["failed", "passed"]);
  } finally {
    observerTasks?.close();
    observerWork?.close();
    if (app) await app.close();
    if (oldRuntimeDb === undefined) delete process.env.EXPERT_RUNTIME_DB;
    else process.env.EXPERT_RUNTIME_DB = oldRuntimeDb;
    if (oldInterval === undefined) delete process.env.EXPERT_WORK_RECONCILE_INTERVAL_MS;
    else process.env.EXPERT_WORK_RECONCILE_INTERVAL_MS = oldInterval;
    rmSync(root, { recursive: true, force: true });
  }
});
