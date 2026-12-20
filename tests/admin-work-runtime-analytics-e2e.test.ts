import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SkillHubApplicationService } from "../src/application.js";
import { LoggingEventSink } from "../src/events.js";
import { WorkDagPlannerCoordinator } from "../src/expert-platform/work-dag-engine.js";
import { WorkDagSeedPlanner } from "../src/expert-platform/work-dag-planners.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { MemoryRegistryStore } from "../src/registry.js";
import { SearchRoutingStrategy, SqliteFtsSearchBackend } from "../src/search.js";
import { DevelopmentAuthenticationProvider, StaticRolePermissionProvider } from "../src/security.js";
import { startServer } from "../src/server.js";

test("admin WorkItem runtime analytics endpoint is authenticated and exposes only observed aggregates", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "skill-hub-work-runtime-analytics-"));
  const priorRuntimeDb = process.env.EXPERT_RUNTIME_DB;
  const priorAdminKey = process.env.ADMIN_API_KEY;
  process.env.EXPERT_RUNTIME_DB = path.join(dataDir, "runtime.db");
  process.env.ADMIN_API_KEY = "runtime-analytics-admin-key";
  const workStore = new WorkOrchestrationStore(process.env.EXPERT_RUNTIME_DB);
  const work = workStore.createOrReuseWork(
    {
      principalId: "owner",
      scope: "default",
      idempotencyKey: "analytics-work",
      sourceType: "mcp",
      title: "Analytics task",
      description: "admin analytics fixture",
      workflowId: "investigation",
    },
    100,
  );
  workStore.ensureRequirementSnapshot(work.workItemId, 100);
  const planned = await new WorkDagPlannerCoordinator(workStore, new WorkDagSeedPlanner()).replan(
    work.workItemId,
    "owner",
    "default",
    "initial",
  );
  assert.equal(planned?.status, "accepted");
  const completedWork = workStore.createOrReuseWork(
    {
      principalId: "owner",
      scope: "default",
      idempotencyKey: "analytics-human-assisted-work",
      sourceType: "mcp",
      title: "Human assisted analytics task",
      description: "explicit human review intervention",
      workflowId: "investigation",
    },
    110,
  );
  const completedSubject = workStore.setCurrentSubjectRevision(
    completedWork.workItemId,
    "owner",
    "default",
    completedWork.stateRevision,
    "subject-r1",
  );
  workStore.submitReviewDecision(
    completedWork.workItemId,
    "owner",
    "default",
    {
      expectedRevision: completedSubject.stateRevision,
      subjectRevision: "subject-r1",
      decision: "accepted",
      actorPrincipalId: "owner",
      actorKind: "human",
      actorSource: "test",
    },
    120,
  );
  const reviewedWork = workStore.getWork(completedWork.workItemId, "owner", "default");
  workStore.transitionWork(completedWork.workItemId, "owner", "default", reviewedWork.stateRevision, "completed", 130);
  const reworkWork = workStore.createOrReuseWork(
    {
      principalId: "owner",
      scope: "default",
      idempotencyKey: "analytics-rework-work",
      sourceType: "mcp",
      title: "Rework analytics task",
      description: "review rework analytics fixture",
      workflowId: "investigation",
    },
    140,
  );
  const reworkStatus = workStore.transitionWork(
    reworkWork.workItemId,
    "owner",
    "default",
    reworkWork.stateRevision,
    "rework",
    145,
  );
  const reworkSubject = workStore.setCurrentSubjectRevision(
    reworkWork.workItemId,
    "owner",
    "default",
    reworkStatus.stateRevision,
    "subject-rework-r1",
  );
  workStore.submitReviewDecision(
    reworkWork.workItemId,
    "owner",
    "default",
    {
      expectedRevision: reworkSubject.stateRevision,
      subjectRevision: "subject-rework-r1",
      decision: "rework",
      reason: "More verification is required",
      actorPrincipalId: "owner",
      actorKind: "unknown",
      actorSource: "test",
    },
    150,
  );
  workStore.close();
  const config = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    defaultRoles: ["developer", "internal"],
    authentication: { mode: "development" as const, apiKeys: {} },
    repositories: [],
  };
  const search = new SqliteFtsSearchBackend();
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
  const app = await startServer(config, service);
  try {
    const address = app.server.address();
    assert.ok(address && typeof address !== "string");
    const base = "http://127.0.0.1:" + address.port;
    const adminPage = await fetch(base + "/admin/experts", {
      headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key" },
    });
    assert.equal(adminPage.status, 200);
    const activityResponse = await fetch(
      base + "/admin/api/work-items/" + work.workItemId + "/activity?workEventId=0&expertEventId=0&limit=20",
      {
        headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key" },
      },
    );
    assert.equal(activityResponse.status, 200);
    const activityPage = await activityResponse.json();
    assert.ok(Array.isArray(activityPage.events));
    assert.ok(Number.isSafeInteger(activityPage.nextCursor.workEventId));
    assert.ok(Number.isSafeInteger(activityPage.nextCursor.expertEventId));
    assert.ok(
      activityPage.events.every(
        (event: { sourceKind?: string; summary?: string }) => event.sourceKind && event.summary,
      ),
    );
    const artifactResponse = await fetch(base + "/admin/api/work-artifacts?limit=20&offset=0", {
      headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key" },
    });
    assert.equal(artifactResponse.status, 200);
    const artifactPage = await artifactResponse.json();
    assert.ok(Array.isArray(artifactPage.items));
    assert.ok(Number.isSafeInteger(artifactPage.total));
    const deniedActivity = await fetch(base + "/admin/api/work-items/" + work.workItemId + "/activity");
    assert.equal(deniedActivity.status, 403);
    const deniedArtifacts = await fetch(base + "/admin/api/work-artifacts");
    assert.equal(deniedArtifacts.status, 403);
    const deniedDagCardBoard = await fetch(base + "/admin/api/work-dag-card-board");
    assert.equal(deniedDagCardBoard.status, 403);
    const dagCardBoardResponse = await fetch(base + "/admin/api/work-dag-card-board?limit=10", {
      headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key" },
    });
    assert.equal(dagCardBoardResponse.status, 200);
    const oversizedDagCardBoard = await fetch(base + "/admin/api/work-dag-card-board?limit=11", {
      headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key" },
    });
    assert.equal(oversizedDagCardBoard.status, 400);
    const dagCardBoard = await dagCardBoardResponse.json();
    assert.equal(dagCardBoard.semantics, "read_only_current_DAG_projection");
    assert.ok(Array.isArray(dagCardBoard.items));
    const activeCardItems = dagCardBoard.items as Array<{
      workItemId?: string;
      status?: string;
      currentDagRevision: number;
      cardFlow: { dagRevision: number; lanes: Array<{ nodes: unknown[] }> } | null;
    }>;
    const unplannedWork = activeCardItems.find((item) => item.workItemId === work.workItemId);
    assert.ok(unplannedWork?.cardFlow);
    assert.equal(unplannedWork.cardFlow.dagRevision, unplannedWork.currentDagRevision);
    assert.ok(unplannedWork.cardFlow.lanes.some((lane) => lane.nodes.length > 0));
    const reworkCardItem = activeCardItems.find((item) => item.workItemId === reworkWork.workItemId);
    assert.ok(reworkCardItem);
    assert.equal(reworkCardItem.cardFlow, null);
    assert.ok(
      activeCardItems.every((item) =>
        ["queued", "running", "blocked", "waiting_review", "rework"].includes(item.status || ""),
      ),
    );
    const firstCardPageResponse = await fetch(base + "/admin/api/work-dag-card-board?limit=1&offset=0", {
      headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key" },
    });
    assert.equal(firstCardPageResponse.status, 200);
    const firstCardPage = await firstCardPageResponse.json();
    assert.equal(firstCardPage.hasMore, true);
    assert.equal(firstCardPage.items.length, 1);
    const secondCardPageResponse = await fetch(base + "/admin/api/work-dag-card-board?limit=1&offset=1", {
      headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key" },
    });
    assert.equal(secondCardPageResponse.status, 200);
    const secondCardPage = await secondCardPageResponse.json();
    assert.equal(secondCardPage.offset, 1);
    assert.equal(secondCardPage.items.length, 1);
    assert.equal(secondCardPage.hasMore, false);
    const adminHtml = await adminPage.text();
    assert.match(adminHtml, /运行分析/);
    assert.match(adminHtml, /runtimeDashboard/);
    assert.match(adminHtml, /admin\/api\/work-runtime-analytics/);
    assert.match(adminHtml, /上下文峰值/);
    assert.match(adminHtml, /runtimeDashboardStatusRows/);
    assert.match(adminHtml, /停滞 WorkItem/);
    assert.match(adminHtml, /data-view="runningTray"/);
    assert.match(adminHtml, /runningTrayCards/);
    assert.match(adminHtml, /admin\/api\/work-dag-card-board/);
    assert.doesNotMatch(adminHtml, /runningTrayRows/);
    assert.match(adminHtml, /id="artifactCenter"/);
    assert.match(adminHtml, /id="commandPalette"/);
    assert.match(adminHtml, /workActivityDetails/);
    assert.match(adminHtml, /workDesignDrafts/);
    assert.match(adminHtml, /requirementAssistantAnalyze/);
    assert.match(adminHtml, /不调用模型/);
    const denied = await fetch(base + "/admin/api/work-items/" + work.workItemId + "/runtime-analytics");
    assert.equal(denied.status, 403);
    const deniedAggregate = await fetch(base + "/admin/api/work-runtime-analytics");
    assert.equal(deniedAggregate.status, 403);
    const aggregateResponse = await fetch(base + "/admin/api/work-runtime-analytics", {
      headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key" },
    });
    assert.equal(aggregateResponse.status, 200);
    const aggregate = (await aggregateResponse.json()) as {
      semantics: string;
      completion: {
        completedWorkItems: number;
        autonomousCompletedWorkItems: number;
        humanAssistedCompletedWorkItems: number;
        unknownAttributionCompletedWorkItems: number;
        classifiedCompletedWorkItems: number;
        autonomousCompletionRate: number | null;
        attributionCoverageRate: number | null;
      };
      interventions: {
        total: number;
        byActorKind: { human: number; agent: number; system: number; external: number; unknown: number };
      };
      operations: {
        workItemsByStatus: Record<string, number>;
        reviewReworkDecisionCount: number;
        stallDiagnostics: {
          available: boolean;
          count: number;
          observedWorkItems: number;
          totalActiveWorkItems: number;
          truncated: boolean;
        };
      };
    };
    assert.equal(aggregate.semantics, "observed_only");
    assert.equal(aggregate.completion.completedWorkItems, 1);
    assert.equal(aggregate.completion.autonomousCompletedWorkItems, 0);
    assert.equal(aggregate.completion.humanAssistedCompletedWorkItems, 1);
    assert.equal(aggregate.completion.unknownAttributionCompletedWorkItems, 0);
    assert.equal(aggregate.completion.classifiedCompletedWorkItems, 1);
    assert.equal(aggregate.completion.autonomousCompletionRate, 0);
    assert.equal(aggregate.completion.attributionCoverageRate, 1);
    assert.equal(aggregate.interventions.byActorKind.human, 1);
    assert.equal(aggregate.operations.workItemsByStatus.queued, 1);
    assert.equal(aggregate.operations.workItemsByStatus.completed, 1);
    assert.equal(aggregate.operations.workItemsByStatus.rework, 1);
    assert.equal(aggregate.operations.reviewReworkDecisionCount, 1);
    assert.equal(aggregate.operations.stallDiagnostics.available, true);
    assert.equal(aggregate.operations.stallDiagnostics.count, 0);
    assert.equal(aggregate.operations.stallDiagnostics.observedWorkItems, 2);
    assert.equal(aggregate.operations.stallDiagnostics.totalActiveWorkItems, 2);
    assert.equal(aggregate.operations.stallDiagnostics.truncated, false);
    const draftUrl = base + "/admin/api/work-items/" + work.workItemId + "/design-drafts";
    const deniedDrafts = await fetch(draftUrl);
    assert.equal(deniedDrafts.status, 403);
    const currentWorkResponse = await fetch(base + "/admin/api/work-items/" + work.workItemId, {
      headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key" },
    });
    assert.equal(currentWorkResponse.status, 200);
    const currentWorkBody = (await currentWorkResponse.json()) as {
      work: { stateRevision: number; currentRequirementRevision: number };
      dagCardProjection?: unknown;
    };
    assert.ok(Object.hasOwn(currentWorkBody, "dagCardProjection"));
    const expectedWorkRevision = currentWorkBody.work.stateRevision;
    const expectedRequirementRevision = currentWorkBody.work.currentRequirementRevision;
    const draftResponse = await fetch(draftUrl, {
      method: "POST",
      headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key", "content-type": "application/json" },
      body: JSON.stringify({
        expectedWorkRevision,
        title: "Requirement draft",
        content: "Must run unit tests. Must support the payment gateway.",
      }),
    });
    assert.equal(draftResponse.status, 201);
    const createdDraft = (await draftResponse.json()) as { draft: { draftId: string; currentVersion: number } };
    assert.equal(createdDraft.draft.currentVersion, 1);
    const draftRevisionResponse = await fetch(draftUrl + "/" + createdDraft.draft.draftId, {
      method: "PUT",
      headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key", "content-type": "application/json" },
      body: JSON.stringify({
        expectedWorkRevision,
        expectedDraftVersion: 1,
        title: "Requirement draft",
        content: "Must run unit tests. Must support the payment gateway. Must build.",
      }),
    });
    assert.equal(draftRevisionResponse.status, 200);
    const revisedDraft = (await draftRevisionResponse.json()) as { draft: { currentVersion: number } };
    assert.equal(revisedDraft.draft.currentVersion, 2);
    const compareResponse = await fetch(draftUrl + "/" + createdDraft.draft.draftId + "/compare", {
      method: "POST",
      headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key", "content-type": "application/json" },
      body: JSON.stringify({ fromVersion: 1, toVersion: 2 }),
    });
    assert.equal(compareResponse.status, 200);
    const compareBody = (await compareResponse.json()) as { hunks: Array<{ added?: boolean; value: string }> };
    assert.ok(compareBody.hunks.some((hunk) => hunk.added && hunk.value.includes("Must build")));
    const proposalResponse = await fetch(
      base + "/admin/api/work-items/" + work.workItemId + "/requirement-assistant/proposals",
      {
        method: "POST",
        headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key", "content-type": "application/json" },
        body: JSON.stringify({
          draftId: createdDraft.draft.draftId,
          draftVersion: 2,
          expectedWorkRevision,
          expectedRequirementRevision,
        }),
      },
    );
    assert.equal(proposalResponse.status, 201);
    const proposalBody = (await proposalResponse.json()) as {
      proposal: {
        proposalId: string;
        status: string;
        requirements: unknown[];
        unresolved: unknown[];
        clarificationQuestions: string[];
      };
    };
    assert.equal(proposalBody.proposal.status, "proposed");
    assert.ok(proposalBody.proposal.requirements.length > 0);
    assert.ok(proposalBody.proposal.clarificationQuestions.length > 0);
    const proposalRead = await fetch(
      base +
        "/admin/api/work-items/" +
        work.workItemId +
        "/requirement-assistant/proposals/" +
        proposalBody.proposal.proposalId,
      { headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key" } },
    );
    assert.equal(proposalRead.status, 200);
    const proposalEdit = await fetch(
      base +
        "/admin/api/work-items/" +
        work.workItemId +
        "/requirement-assistant/proposals/" +
        proposalBody.proposal.proposalId,
      {
        method: "PUT",
        headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key", "content-type": "application/json" },
        body: JSON.stringify({
          requirements: proposalBody.proposal.requirements,
          unresolved: proposalBody.proposal.unresolved,
        }),
      },
    );
    assert.equal(proposalEdit.status, 200);
    const proposalApply = await fetch(
      base +
        "/admin/api/work-items/" +
        work.workItemId +
        "/requirement-assistant/proposals/" +
        proposalBody.proposal.proposalId +
        "/apply",
      {
        method: "POST",
        headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key", "content-type": "application/json" },
        body: JSON.stringify({ expectedWorkRevision, expectedRequirementRevision }),
      },
    );
    assert.equal(proposalApply.status, 200);
    const appliedProposal = (await proposalApply.json()) as { snapshot: { revision: number } };
    assert.equal(appliedProposal.snapshot.revision, expectedRequirementRevision + 1);
    const deniedIntegrity = await fetch(base + "/admin/api/knowledge/integrity-audit");
    assert.equal(deniedIntegrity.status, 403);
    const integrityResponse = await fetch(base + "/admin/api/knowledge/integrity-audit", {
      headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key" },
    });
    assert.equal(integrityResponse.status, 200);
    const integrityBody = (await integrityResponse.json()) as { documents: number; findings: unknown[] };
    assert.equal(integrityBody.documents, 0);
    assert.deepEqual(integrityBody.findings, []);
    const response = await fetch(base + "/admin/api/work-items/" + work.workItemId + "/runtime-analytics", {
      headers: { "x-skill-hub-admin-key": "runtime-analytics-admin-key" },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      workItemId: string;
      semantics: string;
      limitations: {
        tokens: string;
        cost: string;
        contextPeak: string;
        stallDuration: string;
        actorAttribution: string;
      };
      analytics: {
        tokens: unknown;
        cost: unknown;
        stallDurationMs: unknown;
        impact: { evidence: { details: unknown[]; total: number; truncated: number } };
        autonomousCompletion: {
          status: string;
          eligible: boolean;
          humanInterventionCount: number;
          unknownInterventionCount: number;
        };
        interventions: {
          total: number;
          byActorKind: { human: number; agent: number; system: number; external: number; unknown: number };
          details: unknown[];
        };
      };
    };
    assert.equal(body.workItemId, work.workItemId);
    assert.equal(body.semantics, "observed_only");
    assert.equal(body.analytics.tokens, null);
    assert.equal(body.analytics.cost, null);
    assert.equal(body.analytics.stallDurationMs, null);
    assert.deepEqual(body.analytics.impact.evidence.details, []);
    assert.equal(body.analytics.impact.evidence.total, 0);
    assert.equal(body.analytics.impact.evidence.truncated, 0);
    assert.equal(body.analytics.autonomousCompletion.status, "not_completed");
    assert.equal(body.analytics.autonomousCompletion.eligible, false);
    assert.equal(body.analytics.interventions.total, 1);
    assert.equal(body.analytics.interventions.byActorKind.unknown, 1);
    assert.deepEqual(body.limitations, {
      tokens: "unavailable_from_durable_DAG_records",
      cost: "unavailable_from_durable_DAG_records",
      contextPeak: "unavailable_from_durable_DAG_records",
      stallDuration: "not_inferred_without_progress_diagnostics",
      actorAttribution: "explicit_at_write_paths; legacy_or_uninstrumented_interventions_remain_unknown",
    });
    assert.equal(JSON.stringify(body).includes("admin analytics fixture"), false);
  } finally {
    await app.close();
    search.close?.();
    if (priorRuntimeDb === undefined) delete process.env.EXPERT_RUNTIME_DB;
    else process.env.EXPERT_RUNTIME_DB = priorRuntimeDb;
    if (priorAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = priorAdminKey;
    await rm(dataDir, { recursive: true, force: true });
  }
});
