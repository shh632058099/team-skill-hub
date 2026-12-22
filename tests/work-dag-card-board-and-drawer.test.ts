import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SkillHubApplicationService } from "../src/application.js";
import { LoggingEventSink } from "../src/events.js";
import { ADMIN_EXPERTS_HTML } from "../src/expert-admin-ui.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { PersistentWorkerRegistry } from "../src/expert-platform/persistent-worker-registry.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkDagSeedPlanner } from "../src/expert-platform/work-dag-planners.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import type { DagGraph } from "../src/expert-platform/work-dag.js";
import { MemoryRegistryStore } from "../src/registry.js";
import { SearchRoutingStrategy, SqliteFtsSearchBackend } from "../src/search.js";
import { DevelopmentAuthenticationProvider, StaticRolePermissionProvider } from "../src/security.js";
import { startServer } from "../src/server.js";

test("AdminUI Running Tray exposes DSH-inspired board filters, attention summary, superseded cards, and card detail drawer", () => {
  for (const token of [
    'id="runningBoardSummary"',
    'id="runningTraySearch"',
    'id="runningTraySource"',
    'id="runningTrayRole"',
    'id="runningTrayCardState"',
    'id="runningTrayViewMode"',
    'id="dagCardDetailDrawer"',
    "/dag-card-messages",
    "/dag-cards/",
    "supersededCards",
    "linkedMessages",
  ]) {
    assert.ok(ADMIN_EXPERTS_HTML.includes(token), `ADMIN_EXPERTS_HTML must include ${token}`);
  }
  const scripts = [...ADMIN_EXPERTS_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]!);
  assert.ok(scripts.length > 0);
  for (const script of scripts) {
    assert.doesNotThrow(() => new Function(script), "inline script must parse as valid JS");
  }
});

test("Admin board API returns global attentionSummary, supports filters, card detail drawer endpoint, and linked cross-card messages", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dag-board-api-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const workerDbPath = path.join(dir, "workers.sqlite");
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
  process.env.EXPERT_RUNTIME_DB = dbPath;
  process.env.EXPERT_WORKER_REGISTRY_DB = workerDbPath;

  const experts = new ExpertStore(dbPath);
  const tasks = new ExpertTaskStore(dbPath);
  const work = new WorkOrchestrationStore(dbPath);
  const workers = new PersistentWorkerRegistry(workerDbPath);
  const now = Date.now();
  experts.putDefinition({
    id: "architect",
    displayName: "Architect",
    capabilities: ["arch"],
    keywords: ["arch"],
    active: true,
  });
  experts.putDeployment({
    id: "arch-ro",
    expertId: "architect",
    repositoryIds: ["ota-repo"],
    repositories: [{ id: "ota-repo", url: "http://gitlab.example.test/firmware/ota.git", branch: "main" }],
    principals: ["alice"],
    runtimeProfile: "codex-readonly",
    active: true,
  });
  workers.enroll("worker-arch", ["arch"]);
  workers.approve("worker-arch");
  workers.recordHeartbeat("worker-arch", now, "architect");

  const item = work.createOrReuseWork({
    principalId: "alice",
    scope: "team-a",
    idempotencyKey: "board-api-1",
    sourceType: "gitlab_issue",
    sourceScope: "gitlab:42",
    sourceRef: "42#1",
    title: "Optimize OTA CRC",
    description: "Inspect and fix CRC",
    expertId: "architect",
    deploymentId: "arch-ro",
    repositoryId: "ota-repo",
    workspaceMutationAuthorization: "allowed",
  });
  work.ensureRequirementSnapshot(item.workItemId);
  const input = work.getDagPlannerInput(item.workItemId);
  const graph: DagGraph = {
    nodes: [
      {
        id: "arch",
        kind: "agent",
        capability: "design",
        resource: "workspace",
        subject: null,
        mutates: false,
        requirements: [],
      },
      {
        id: "impl",
        kind: "agent",
        capability: "code_change",
        resource: "workspace",
        subject: null,
        mutates: true,
        requirements: [],
      },
    ],
    edges: [{ from: "arch", to: "impl" }],
  };
  const proposal = work.submitDagProposal({
    workItemId: item.workItemId,
    principalId: "alice",
    scope: "team-a",
    expectedWorkRevision: input.frozen.workRevision,
    expectedDagRevision: 0,
    expectedRequirementRevision: input.frozen.requirementRevision,
    plannerIdentity: "test",
    plannerVersion: "1",
    plannerInputDigest: input.digest,
    reasonCode: "initial",
    graph,
  });
  assert.equal(proposal.status, "accepted");

  const w1 = work.getWork(item.workItemId, "alice", "team-a");
  const claimed = work.claimDagNode(
    item.workItemId,
    "alice",
    "team-a",
    "arch",
    "sched",
    w1.stateRevision,
    1,
    now,
    30_000,
  );
  work.startDagNodeExecution(claimed.nodeExecutionId, "sched", claimed.fence, now + 5);
  work.reconcileDagNodeResult(
    claimed.nodeExecutionId,
    "sched",
    claimed.fence,
    {
      status: "succeeded",
      summary: "CRC design ready",
      handoff: {
        decision: "Use const lookup table",
        suggestedNextAction: "Implement in crc.c",
      },
    },
    now + 10,
  );
  workers.close();
  work.close();
  tasks.close();
  experts.close();

  const search = new SqliteFtsSearchBackend();
  const config = {
    host: "127.0.0.1",
    port: 0,
    dataDir: path.join(dir, "data"),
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
    const boardRes = await app.inject({
      method: "GET",
      url: "/admin/api/work-dag-card-board?sourceType=gitlab_issue&cardState=completed",
    });
    assert.equal(boardRes.statusCode, 200);
    const board = boardRes.json();
    assert.ok(board.attentionSummary, "attentionSummary must be returned");
    assert.equal(board.attentionSummary.activeWorkItems, 1);
    assert.equal(board.items.length, 1);
    const completedCards = board.items[0].cardFlow.columns.flatMap((c: { cards: unknown[] }) => c.cards);
    assert.equal(completedCards.length, 1);
    assert.equal(completedCards[0].nodeId, "arch");

    // Stale revision rejected
    const staleMsg = await app.inject({
      method: "POST",
      url: `/admin/api/work-items/${item.workItemId}/dag-card-messages`,
      payload: {
        expectedDagRevision: 99,
        sourceNodeId: "impl",
        targetNodeId: "arch",
        targetExpertId: "architect",
        question: "Flash vs SRAM?",
      },
    });
    assert.equal(staleMsg.statusCode, 409);

    // Valid linked message from impl to completed predecessor arch
    const postMsg = await app.inject({
      method: "POST",
      url: `/admin/api/work-items/${item.workItemId}/dag-card-messages`,
      payload: {
        expectedDagRevision: 1,
        sourceNodeId: "impl",
        targetNodeId: "arch",
        targetExpertId: "architect",
        question: "Flash vs SRAM?",
      },
    });
    assert.equal(postMsg.statusCode, 200);
    const msg = postMsg.json().message;
    assert.equal(msg.sourceNodeId, "impl");
    assert.equal(msg.targetNodeId, "arch");
    assert.ok(msg.childTaskId, "eligible read-only target expert should receive bounded advisory child task");

    // Card detail endpoint on target card ("arch") shows the linked message, handoff, and gate status
    const detailRes = await app.inject({
      method: "GET",
      url: `/admin/api/work-items/${item.workItemId}/dag-cards/arch`,
    });
    assert.equal(detailRes.statusCode, 200);
    const cardDetail = detailRes.json();
    assert.equal(cardDetail.card.nodeId, "arch");
    assert.equal(cardDetail.card.handoff.decision, "Use const lookup table");
    assert.equal(cardDetail.messages.length, 1);
    assert.equal(cardDetail.messages[0].messageId, msg.messageId);
  } finally {
    await app.close();
    for (const [k, v] of previous.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
