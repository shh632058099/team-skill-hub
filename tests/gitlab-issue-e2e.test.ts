import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import test from "node:test";
import { GitLabIssueApi } from "../src/expert-platform/gitlab-issue-api.js";
import {
  loadGitLabIssueIntegrationConfig,
  resolveGitLabIssueRepositoryUrl,
} from "../src/expert-platform/gitlab-issue-config.js";
import { GitLabIssueInbox } from "../src/expert-platform/gitlab-issue-inbox.js";
import { GitLabIssueIngestion } from "../src/expert-platform/gitlab-issue-ingestion.js";
import { GitLabIssueLifecycleSync } from "../src/expert-platform/gitlab-issue-lifecycle-sync.js";
import { GitLabIssuePublisher } from "../src/expert-platform/gitlab-issue-publisher.js";
import { GitLabIssueEventProcessor } from "../src/expert-platform/gitlab-issue-processor.js";
import { registerGitLabIssueWebhookRoute } from "../src/expert-platform/gitlab-issue-webhook.js";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { WorkChangeRequestStore } from "../src/expert-platform/work-change-request-store.js";
import { WorkPublicationStore } from "../src/expert-platform/work-publication-store.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkOrchestrator } from "../src/expert-platform/work-orchestrator.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkSourceIngestion } from "../src/expert-platform/work-source-adapter.js";
import { WorkDagPlannerCoordinator, WorkDagScheduler } from "../src/expert-platform/work-dag-engine.js";
import { WorkDagSeedPlanner } from "../src/expert-platform/work-dag-planners.js";
import { WorkDagPolicyContextResolver } from "../src/expert-platform/work-dag-policy-context.js";
import { createExpertTaskDagAdapters } from "../src/expert-platform/work-dag-expert-adapters.js";
import { createDeliveryDagAdapters } from "../src/expert-platform/work-dag-delivery-adapters.js";
import { WorkDagRuntime } from "../src/expert-platform/work-dag-runtime-service.js";
import { projectWorkDagCards } from "../src/expert-platform/work-dag-card-projection.js";
import type { WorkspaceChangeSummary } from "../src/expert-platform/workspace-change-summary.js";

const TRUSTED_VERIFIER_IDENTITY = "team-skill-hub-worker@1|policy:0123456789abcdef";

function makeChangeSummary(revHex: string, file: string): WorkspaceChangeSummary {
  return {
    baseCommit: "a".repeat(40),
    contentRevision: revHex,
    changedFiles: [file],
    addedFiles: [],
    deletedFiles: [],
    diffStat: { filesChanged: 1, insertions: 12, deletions: 3 },
  };
}

test("Read-only GitLab Issue → Workflow-free WorkItem → Worker/DAG execution → structured card handoff → terminal completed & cancellation", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gitlab-issue-ro-e2e-"));
  const db = path.join(dir, "runtime.sqlite");
  const app = Fastify();
  const inbox = new GitLabIssueInbox(path.join(dir, "inbox.sqlite"));
  const experts = new ExpertStore(db);
  const tasks = new ExpertTaskStore(db);
  const work = new WorkOrchestrationStore(db);
  const publications = new WorkPublicationStore(db);
  const changeRequests = new WorkChangeRequestStore(db);
  const fixture = JSON.parse(readFileSync("tests/fixtures/gitlab-11.11.8/issue-hook-opened.json", "utf8"));
  const issue = {
    id: 42001,
    iid: 1,
    project_id: 42,
    title: "Analyze OTA CRC path",
    description: "Read-only inspection of OTA CRC bottlenecks.",
    state: "opened",
    web_url: "http://gitlab.example.test/firmware/ota/issues/1",
    updated_at: "2019-05-01T10:00:00Z",
    labels: ["bug", "customer-label", "skillhub-run"],
  };
  const notes: Array<{ id: number; body: string }> = [];
  const apiOrigins: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    apiOrigins.push(url.origin);
    const method = init?.method ?? "GET";
    if (url.pathname === "/api/v4/projects/42/issues/1/notes" && method === "GET") {
      return new Response(JSON.stringify(notes), { status: 200 });
    }
    if (url.pathname === "/api/v4/projects/42/issues/1/notes" && method === "POST") {
      const body = JSON.parse(String(init?.body)).body as string;
      const note = { id: notes.length + 1, body };
      notes.push(note);
      return new Response(JSON.stringify(note), { status: 201 });
    }
    if (url.pathname === "/api/v4/projects/42/issues/1" && method === "GET") {
      return new Response(JSON.stringify(issue), { status: 200 });
    }
    if (url.pathname === "/api/v4/projects/42/issues/1" && method === "PUT") {
      issue.labels = (JSON.parse(String(init?.body)).labels as string).split(",").filter(Boolean);
      return new Response(JSON.stringify(issue), { status: 200 });
    }
    return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
  };
  const env: NodeJS.ProcessEnv = {
    GITLAB_ISSUE_WEBHOOK_TOKEN: "e2e-webhook-secret",
    GITLAB_TOKEN: "e2e-api-secret",
    GITLAB_ISSUE_PROJECT_MAPPINGS: JSON.stringify([
      {
        projectId: 42,
        triggerLabel: "skillhub-run",
        principalId: "gitlab-issues-bot",
        scope: "team-e2e",
        expertId: "ota",
        deploymentId: "ota-default",
        repositoryId: "ota-repo",
      },
    ]),
  };
  experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
  experts.putDeployment({
    id: "ota-default",
    expertId: "ota",
    repositoryIds: ["ota-repo"],
    repositories: [{ id: "ota-repo", url: "http://gitlab.example.test/firmware/ota.git", branch: "main" }],
    principals: ["gitlab-issues-bot"],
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
  const config = loadGitLabIssueIntegrationConfig(env, (mapping) => resolveGitLabIssueRepositoryUrl(experts, mapping));
  assert.equal(config.enabled, true);
  const api = new GitLabIssueApi({
    origin: config.projects[0]!.instanceUrl,
    token: config.projects[0]!.apiToken,
    fetchImpl,
  });
  const publisher = new GitLabIssuePublisher(api, path.join(dir, "outbox.sqlite"));
  const dispatch = new ExpertDispatchService(experts, tasks);
  const orchestrator = new WorkOrchestrator(work, tasks, dispatch, undefined, publications, changeRequests);
  const policyResolver = new WorkDagPolicyContextResolver(work, dispatch, experts, tasks);
  const coordinator = new WorkDagPlannerCoordinator(work, new WorkDagSeedPlanner(), 30_000, policyResolver);
  const scheduler = new WorkDagScheduler(work, [
    ...createExpertTaskDagAdapters(work, tasks, dispatch),
    ...createDeliveryDagAdapters(work, publications, changeRequests, orchestrator),
  ]);
  const dagRuntime = new WorkDagRuntime(work, coordinator, scheduler);
  const ingestion = new GitLabIssueIngestion(work, new WorkSourceIngestion(work, orchestrator));
  const processor = new GitLabIssueEventProcessor(inbox, ingestion, config, () => api);
  const lifecycle = new GitLabIssueLifecycleSync(
    work,
    changeRequests,
    orchestrator,
    config,
    new Map([[42, publisher]]),
  );
  registerGitLabIssueWebhookRoute(app, inbox, {
    secret: "e2e-webhook-secret",
    instanceUrl: config.instanceUrl,
  });
  try {
    const openHook = await app.inject({
      method: "POST",
      url: "/api/integrations/gitlab/issues/webhook",
      headers: { "x-gitlab-token": "e2e-webhook-secret", "x-gitlab-event": "Issue Hook" },
      payload: fixture,
    });
    assert.equal(openHook.statusCode, 202);
    const now = Date.now();
    assert.equal(await processor.processNext(now + 1), true);
    assert.ok(apiOrigins.every((origin) => origin === config.instanceUrl));

    const created = work.listWorkBySourceType("gitlab_issue", 10);
    assert.equal(created.length, 1);
    const workItem = created[0]!;
    assert.equal("workflowId" in workItem, false);
    assert.equal(workItem.workspaceMutationAuthorization, "forbidden");
    assert.equal(workItem.currentDagRevision, 0);

    // Advance via real WorkDagRuntime -> plans read-only Agent node and dispatches ExpertTask
    await dagRuntime.reconcileUntilBoundary(workItem.workItemId, workItem.principalId, workItem.scope, now + 10);
    const claim = tasks.claim("worker-ro", now + 20, 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    });
    assert.ok(claim, "worker must claim the planned read-only agent task");
    assert.equal(claim.executionWorkspaceAccess, "read-only");

    // Worker completes with structured semantic handoff (read-only analysis, no code changes)
    const handoffPayload = [
      "Analyzed OTA CRC32 hot loop in src/ota/crc.c.",
      '<TEAM_SKILL_HUB_HANDOFF>{"decision":"Use 256-entry const CRC table","impact":"2.4x faster OTA verification","unresolved":[],"risks":["+1KB flash"],"suggestedNextAction":"Review findings with firmware owner"}</TEAM_SKILL_HUB_HANDOFF>',
    ].join("\n\n");
    tasks.complete(claim, handoffPayload, now + 30, {
      repositoryUrl: "http://gitlab.example.test/firmware/ota.git",
      repositoryBranch: "main",
      commitSha: "b".repeat(40),
    });

    // Reconcile until terminal completed (read-only completes WITHOUT invented build/test/review/MR gates!)
    await dagRuntime.reconcileUntilBoundary(workItem.workItemId, workItem.principalId, workItem.scope, now + 40);
    const completedWork = work.getWork(workItem.workItemId, workItem.principalId, workItem.scope);
    assert.equal(completedWork.status, "completed");
    assert.deepEqual(work.getEffectiveRequiredEvidence(workItem.workItemId), ["expert_result"]);

    const accepted = work.getDagRevision(workItem.workItemId, completedWork.currentDagRevision);
    const cardFlow = projectWorkDagCards(
      accepted.revision,
      accepted.graph,
      work.listDagExecutions(workItem.workItemId),
      work.listDagWaits(workItem.workItemId),
      {
        workItemId: workItem.workItemId,
        acceptedRevisions: work
          .listDagRevisions(workItem.workItemId)
          .map((r) => ({ revision: r.revision, graph: r.graph })),
        lineage: work.listDagCardLineage(workItem.workItemId),
        artifacts: work.listDagArtifacts(workItem.workItemId),
        evidence: work.listDagEvidence(workItem.workItemId),
      },
    );
    assert.ok(cardFlow);
    const doneCards = cardFlow.columns.find((c) => c.status === "completed")!.cards;
    assert.equal(doneCards.length, 1);
    assert.equal(doneCards[0]!.handoff?.decision, "Use 256-entry const CRC table");
    assert.equal(doneCards[0]!.gateStatus.state, "passed");

    // Sync terminal completion back to GitLab Issue
    assert.equal(await lifecycle.syncRecent(10), 1);
    assert.ok(issue.labels.includes("skillhub-completed"));
    assert.ok(issue.labels.includes("bug"));
    assert.ok(issue.labels.includes("customer-label"));
    assert.equal(notes.length, 1);
    assert.match(notes[0]!.body, /SkillHub completed/);
    assert.match(notes[0]!.body, /skillhub:event:/);

    // Exact duplicate webhook is acknowledged without creating a second WorkItem
    const duplicateHook = await app.inject({
      method: "POST",
      url: "/api/integrations/gitlab/issues/webhook",
      headers: { "x-gitlab-token": "e2e-webhook-secret", "x-gitlab-event": "Issue Hook" },
      payload: fixture,
    });
    assert.equal(duplicateHook.statusCode, 202);
    assert.equal(duplicateHook.json().duplicate, true);
    assert.equal(work.listWorkBySourceType("gitlab_issue", 10).length, 1);
    assert.equal(inbox.getStats().succeeded, 1);
    assert.equal(publisher.getOutboxStats().failed, 0);
  } finally {
    await app.close();
    publisher.close();
    inbox.close();
    changeRequests.close();
    publications.close();
    work.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Code-change GitLab Issue → DAG planning → verification evidence → review rework lineage → publication/MR → terminal completed", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gitlab-issue-rw-e2e-"));
  const db = path.join(dir, "runtime.sqlite");
  const app = Fastify();
  const inbox = new GitLabIssueInbox(path.join(dir, "inbox.sqlite"));
  const experts = new ExpertStore(db);
  const tasks = new ExpertTaskStore(db);
  const work = new WorkOrchestrationStore(db);
  const publications = new WorkPublicationStore(db);
  const changeRequests = new WorkChangeRequestStore(db);
  const fixture = JSON.parse(readFileSync("tests/fixtures/gitlab-11.11.8/issue-hook-opened.json", "utf8"));
  fixture.object_attributes.id = 42002;
  fixture.object_attributes.iid = 2;
  fixture.object_attributes.title = "Implement table-driven OTA CRC and create merge request";
  fixture.object_attributes.description =
    "You must modify code to implement table-driven CRC32, run build and unit tests, and create a merge request.";
  const issue = {
    id: 42002,
    iid: 2,
    project_id: 42,
    title: fixture.object_attributes.title,
    description: fixture.object_attributes.description,
    state: "opened",
    web_url: "http://gitlab.example.test/firmware/ota/issues/2",
    updated_at: "2019-05-01T10:00:00Z",
    labels: ["bug", "skillhub-run"],
  };
  const notes: Array<{ id: number; body: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.pathname === "/api/v4/projects/42/issues/2/notes" && method === "GET") {
      return new Response(JSON.stringify(notes), { status: 200 });
    }
    if (url.pathname === "/api/v4/projects/42/issues/2/notes" && method === "POST") {
      const body = JSON.parse(String(init?.body)).body as string;
      const note = { id: notes.length + 1, body };
      notes.push(note);
      return new Response(JSON.stringify(note), { status: 201 });
    }
    if (url.pathname === "/api/v4/projects/42/issues/2" && method === "GET") {
      return new Response(JSON.stringify(issue), { status: 200 });
    }
    if (url.pathname === "/api/v4/projects/42/issues/2" && method === "PUT") {
      issue.labels = (JSON.parse(String(init?.body)).labels as string).split(",").filter(Boolean);
      return new Response(JSON.stringify(issue), { status: 200 });
    }
    return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
  };
  const env: NodeJS.ProcessEnv = {
    GITLAB_ISSUE_WEBHOOK_TOKEN: "e2e-webhook-secret",
    GITLAB_TOKEN: "e2e-api-secret",
    GITLAB_ISSUE_PROJECT_MAPPINGS: JSON.stringify([
      {
        projectId: 42,
        triggerLabel: "skillhub-run",
        principalId: "gitlab-issues-bot",
        scope: "team-e2e",
        expertId: "ota",
        deploymentId: "ota-write",
        repositoryId: "ota-repo",
        workspaceMutationAuthorization: "allowed",
      },
    ]),
  };
  experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
  experts.putDeployment({
    id: "ota-write",
    expertId: "ota",
    repositoryIds: ["ota-repo"],
    repositories: [
      {
        id: "ota-repo",
        url: "http://gitlab.example.test/firmware/ota.git",
        branch: "main",
        credentialRef: "gitlab-write-token",
        verificationPolicy: {
          version: 1,
          required: [
            { id: "build", type: "command", argv: ["make"], timeoutMs: 30_000, evidenceType: "build" },
            { id: "unit", type: "command", argv: ["ctest"], timeoutMs: 30_000, evidenceType: "unit_test" },
          ],
        },
        publicationPolicy: {
          version: 1,
          permissions: ["prepare-commit", "push-work-branch", "create-change-request"],
          branchPrefix: "tsh/",
          protectedBranches: ["main", "master"],
          allowedPushRemote: "origin",
          allowForcePush: false,
          allowDeleteRef: false,
        },
      },
    ],
    principals: ["gitlab-issues-bot"],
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

  const config = loadGitLabIssueIntegrationConfig(env, (mapping) => resolveGitLabIssueRepositoryUrl(experts, mapping));
  const api = new GitLabIssueApi({
    origin: config.projects[0]!.instanceUrl,
    token: config.projects[0]!.apiToken,
    fetchImpl,
  });
  const publisher = new GitLabIssuePublisher(api, path.join(dir, "outbox.sqlite"));
  const dispatch = new ExpertDispatchService(experts, tasks);
  const orchestrator = new WorkOrchestrator(work, tasks, dispatch, undefined, publications, changeRequests);
  const policyResolver = new WorkDagPolicyContextResolver(work, dispatch, experts, tasks);
  const coordinator = new WorkDagPlannerCoordinator(work, new WorkDagSeedPlanner(), 30_000, policyResolver);
  const scheduler = new WorkDagScheduler(work, [
    ...createExpertTaskDagAdapters(work, tasks, dispatch),
    ...createDeliveryDagAdapters(work, publications, changeRequests, orchestrator),
  ]);
  const dagRuntime = new WorkDagRuntime(work, coordinator, scheduler);
  const ingestion = new GitLabIssueIngestion(work, new WorkSourceIngestion(work, orchestrator));
  const processor = new GitLabIssueEventProcessor(inbox, ingestion, config, () => api);
  const lifecycle = new GitLabIssueLifecycleSync(
    work,
    changeRequests,
    orchestrator,
    config,
    new Map([[42, publisher]]),
  );
  registerGitLabIssueWebhookRoute(app, inbox, {
    secret: "e2e-webhook-secret",
    instanceUrl: config.instanceUrl,
  });

  try {
    const hook = await app.inject({
      method: "POST",
      url: "/api/integrations/gitlab/issues/webhook",
      headers: { "x-gitlab-token": "e2e-webhook-secret", "x-gitlab-event": "Issue Hook" },
      payload: fixture,
    });
    assert.equal(hook.statusCode, 202);
    let now = Date.now();
    assert.equal(await processor.processNext(++now), true);
    const item = work.listWorkBySourceType("gitlab_issue", 10)[0]!;
    assert.equal(item.workspaceMutationAuthorization, "allowed");

    // 1. Plan & dispatch initial write agent node
    await dagRuntime.reconcileUntilBoundary(item.workItemId, item.principalId, item.scope, ++now);
    const agentClaim1 = tasks.claim("worker-rw", ++now, 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
    })!;
    assert.equal(agentClaim1.executionWorkspaceAccess, "read-write");
    const attempt1 = work.getActiveAttempt(item.workItemId)!;
    const ws1 = work.getWorkspaceForResource(attempt1.workAttemptId, "workspace")!;
    work.assignWorkspaceOwner(ws1.workspaceId, "worker-rw", "/tmp/ws-1", ++now, "a".repeat(40));
    work.bindWorkspaceExecutionEnvironmentBase(
      ws1.workspaceId,
      "worker-rw",
      "team-skill-hub-expert-codex:0.1.1",
      "sha256:" + "1".repeat(64),
      ++now,
    );
    const env1 = work.getWorkspaceExecutionEnvironment(ws1.workspaceId);
    const envFields = {
      environmentRevision: env1.revision,
      environmentImageRef: env1.imageRef ?? env1.baseImageRef!,
      environmentImageDigest: env1.imageDigest ?? env1.baseImageDigest!,
      environmentIdentity: env1.identity ?? `workspace:${env1.workspaceKey}|rev:0|image:${env1.baseImageDigest}`,
    };
    const envBinding = {
      revision: envFields.environmentRevision,
      imageRef: envFields.environmentImageRef,
      imageDigest: envFields.environmentImageDigest,
      identity: envFields.environmentIdentity,
      workerId: "worker-rw",
    };

    const rev1 = "1".repeat(64);
    const summary1 = makeChangeSummary(rev1, "src/ota/crc.c");
    tasks.complete(
      agentClaim1,
      'Implemented initial CRC32 table.\n<TEAM_SKILL_HUB_HANDOFF>{"decision":"Implemented table-driven CRC32","suggestedNextAction":"Verify build and unit tests"}</TEAM_SKILL_HUB_HANDOFF>',
      ++now,
      {
        repositoryUrl: "http://gitlab.example.test/firmware/ota.git",
        repositoryBranch: "main",
        commitSha: "a".repeat(40),
      },
      undefined,
      summary1,
    );

    // 2. Reconcile -> plans build + unit_test + review; run build & unit_test verifications on workspace:<rev1>
    for (let step = 0; step < 3; step++) {
      await dagRuntime.reconcileUntilBoundary(item.workItemId, item.principalId, item.scope, ++now);
      const vClaim = tasks.claim("worker-rw", ++now, 30_000, "ota", {
        backend: "codex",
        runtimeProfiles: ["codex-workspace-write"],
      });
      if (!vClaim) break;
      assert.equal(vClaim.executionKind, "verification");
      assert.equal(vClaim.executionWorkspaceAccess, "read-only");
      const vResults = (vClaim.validationSnapshot ?? []).map((s) => ({
        stepId: s.id,
        type: s.type,
        evidenceType: s.evidenceType,
        status: "passed" as const,
        exitCode: 0,
        durationMs: 15,
        errorCode: null,
        subjectRevision: `workspace:${rev1}`,
        ...envFields,
        verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
      }));
      tasks.complete(
        vClaim,
        "Verification passed",
        ++now,
        {
          repositoryUrl: "http://gitlab.example.test/firmware/ota.git",
          repositoryBranch: "main",
          commitSha: "a".repeat(40),
        },
        vResults,
        summary1,
        undefined,
        envBinding,
      );
    }
    await dagRuntime.reconcileUntilBoundary(item.workItemId, item.principalId, item.scope, ++now);
    const waitingReview1 = work.getWork(item.workItemId, item.principalId, item.scope);
    assert.equal(waitingReview1.status, "waiting_review");
    assert.equal(waitingReview1.currentSubjectRevision, `workspace:${rev1}`);

    // 3. Human reviewer requests rework -> verifies durable rework card lineage & superseded history!
    orchestrator.submitReview(
      item.workItemId,
      item.principalId,
      item.scope,
      {
        expectedRevision: waitingReview1.stateRevision,
        subjectRevision: `workspace:${rev1}`,
        decision: "rework",
        reason: "Mark lookup table const to place in flash (.rodata)",
        actorPrincipalId: "reviewer-bob",
        actorKind: "human",
        actorSource: "admin_ui",
      },
      ++now,
    );
    await dagRuntime.reconcileUntilBoundary(item.workItemId, item.principalId, item.scope, ++now);
    const reworkLineage = work.listDagCardLineage(item.workItemId);
    assert.ok(
      reworkLineage.some(
        (l) => l.status === "active" && Boolean(l.reworkFromCardId) && l.causeFindingRef?.startsWith("review_rework:"),
      ),
      "rework card must link to originating review finding",
    );
    assert.ok(
      reworkLineage.some((l) => l.status === "superseded"),
      "prior cards must remain preserved as superseded",
    );

    // 4. Repair Worker produces revision 2 -> fresh verification passes on rev2 -> human review accepts
    const repairClaim = tasks.claim("worker-rw", ++now, 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
    })!;
    assert.equal(repairClaim.executionWorkspaceAccess, "read-write");
    const rev2 = "2".repeat(64);
    const summary2 = makeChangeSummary(rev2, "src/ota/crc.c");
    tasks.complete(
      repairClaim,
      'Moved CRC32 table to const .rodata.\n<TEAM_SKILL_HUB_HANDOFF>{"decision":"Table marked const for flash placement","suggestedNextAction":"Re-verify and accept review"}</TEAM_SKILL_HUB_HANDOFF>',
      ++now,
      {
        repositoryUrl: "http://gitlab.example.test/firmware/ota.git",
        repositoryBranch: "main",
        commitSha: "a".repeat(40),
      },
      undefined,
      summary2,
    );
    for (let step = 0; step < 3; step++) {
      await dagRuntime.reconcileUntilBoundary(item.workItemId, item.principalId, item.scope, ++now);
      const vClaim = tasks.claim("worker-rw", ++now, 30_000, "ota", {
        backend: "codex",
        runtimeProfiles: ["codex-workspace-write"],
      });
      if (!vClaim) break;
      const vResults = (vClaim.validationSnapshot ?? []).map((s) => ({
        stepId: s.id,
        type: s.type,
        evidenceType: s.evidenceType,
        status: "passed" as const,
        exitCode: 0,
        durationMs: 12,
        errorCode: null,
        subjectRevision: `workspace:${rev2}`,
        ...envFields,
        verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
      }));
      tasks.complete(
        vClaim,
        "Verification passed on rev2",
        ++now,
        {
          repositoryUrl: "http://gitlab.example.test/firmware/ota.git",
          repositoryBranch: "main",
          commitSha: "a".repeat(40),
        },
        vResults,
        summary2,
        undefined,
        envBinding,
      );
    }
    await dagRuntime.reconcileUntilBoundary(item.workItemId, item.principalId, item.scope, ++now);
    const waitingReview2 = work.getWork(item.workItemId, item.principalId, item.scope);
    assert.equal(waitingReview2.status, "waiting_review");
    assert.equal(waitingReview2.currentSubjectRevision, `workspace:${rev2}`);

    orchestrator.submitReview(
      item.workItemId,
      item.principalId,
      item.scope,
      {
        expectedRevision: waitingReview2.stateRevision,
        subjectRevision: `workspace:${rev2}`,
        decision: "accepted",
        reason: "Looks good",
        actorPrincipalId: "reviewer-bob",
        actorKind: "human",
        actorSource: "admin_ui",
      },
      ++now,
    );

    // 5. Publication (prepare -> push via real Worker lease) + Change Request (MR #77 via real lease) -> terminal completed!
    await dagRuntime.reconcileUntilBoundary(item.workItemId, item.principalId, item.scope, ++now);
    const prepareLease = publications.claimPublicationOperation("worker-rw", ++now, 30_000)!;
    assert.ok(prepareLease, "worker must claim prepare publication operation after review accepted");
    assert.equal(prepareLease.operation, "prepare");
    const pubCommit = "c".repeat(40);
    const pubTree = "d".repeat(40);
    publications.completePublicationOperation(
      prepareLease,
      {
        success: true,
        commitSha: pubCommit,
        treeSha: pubTree,
        artifactRef: `artifact:pub:${prepareLease.publicationId}`,
        pushRefspec: `${pubCommit}:refs/heads/${prepareLease.branchName}`,
      },
      ++now,
    );
    await dagRuntime.reconcileUntilBoundary(item.workItemId, item.principalId, item.scope, ++now);
    const pushLease = publications.claimPublicationOperation("worker-rw", ++now, 30_000)!;
    assert.ok(pushLease, "worker must claim push publication operation");
    assert.equal(pushLease.operation, "push");
    publications.completePublicationOperation(
      pushLease,
      { success: true, remoteCommitSha: pubCommit, remoteRef: `refs/heads/${pushLease.branchName}` },
      ++now,
    );
    await dagRuntime.reconcileUntilBoundary(item.workItemId, item.principalId, item.scope, ++now);

    const crLease = changeRequests.claimForHubGitLab(
      "http://gitlab.example.test",
      "hub-gitlab-executor",
      ++now,
      30_000,
    )!;
    assert.ok(crLease, "MR/change request must be claimable after push");
    changeRequests.complete(
      crLease,
      {
        success: true,
        provider: "gitlab",
        externalId: "77",
        url: "http://gitlab.example.test/firmware/ota/merge_requests/77",
        headCommit: pubCommit,
        baseBranch: "main",
      },
      ++now,
    );
    await dagRuntime.reconcileUntilBoundary(item.workItemId, item.principalId, item.scope, ++now);

    const terminalWork = work.getWork(item.workItemId, item.principalId, item.scope);
    assert.equal(terminalWork.status, "completed");
    assert.equal(work.evaluateDagCompletion(item.workItemId).ready, true);

    // 6. Sync completion & MR link back to GitLab Issue!
    assert.equal(await lifecycle.syncRecent(10), 1);
    assert.ok(issue.labels.includes("skillhub-completed"));
    assert.equal(notes.length, 1);
    assert.match(notes[0]!.body, /SkillHub completed/);
    assert.match(notes[0]!.body, /merge_requests\/77/);
  } finally {
    await app.close();
    publisher.close();
    inbox.close();
    changeRequests.close();
    publications.close();
    work.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
