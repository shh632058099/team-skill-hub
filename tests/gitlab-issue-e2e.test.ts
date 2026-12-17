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
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkOrchestrator } from "../src/expert-platform/work-orchestrator.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkSourceIngestion } from "../src/expert-platform/work-source-adapter.js";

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
      workflowId: "gitlab-issues",
      deploymentId: "ota-default",
      repositoryId: "ota-repo",
    },
  ]),
};

test("Issue Hook → durable Inbox → WorkSource → WorkOrchestrator → Note/label publisher", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gitlab-issue-e2e-"));
  const db = path.join(dir, "runtime.sqlite");
  const app = Fastify();
  const inbox = new GitLabIssueInbox(path.join(dir, "inbox.sqlite"));
  const experts = new ExpertStore(db);
  const tasks = new ExpertTaskStore(db);
  const work = new WorkOrchestrationStore(db);
  const changeRequests = new WorkChangeRequestStore(db);
  const fixture = JSON.parse(readFileSync("tests/fixtures/gitlab-11.11.8/issue-hook-opened.json", "utf8"));
  const issue = {
    id: 42001,
    iid: 1,
    project_id: 42,
    title: "Optimize OTA CRC",
    description: "Improve CRC performance",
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
  experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
  experts.putDeployment({
    id: "ota-default",
    expertId: "ota",
    repositoryIds: ["ota-repo"],
    repositories: [{ id: "ota-repo", url: "http://gitlab.example.test/firmware/ota.git", branch: "main" }],
    principals: ["gitlab-issues-bot"],
    runtimeProfile: "codex-readonly",
    active: true,
  });
  const config = loadGitLabIssueIntegrationConfig(env, (mapping) => resolveGitLabIssueRepositoryUrl(experts, mapping));
  assert.equal(config.enabled, true);
  assert.equal(config.instanceUrl, "http://gitlab.example.test");
  const api = new GitLabIssueApi({
    origin: config.projects[0]!.instanceUrl,
    token: config.projects[0]!.apiToken,
    fetchImpl,
  });
  const publisher = new GitLabIssuePublisher(api, path.join(dir, "outbox.sqlite"));
  work.putWorkflow("gitlab-issues", 1, {
    ...structuredClone(work.getWorkflow("investigation").definition),
    graph: { mode: "dynamic-dag" },
  });
  const orchestrator = new WorkOrchestrator(work, tasks, new ExpertDispatchService(experts, tasks));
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
    const startedAt = Date.now();
    assert.equal(await processor.processNext(startedAt + 1), true);
    assert.ok(apiOrigins.length > 0);
    assert.ok(apiOrigins.every((origin) => origin === config.instanceUrl));
    const created = work.listWorkBySourceType("gitlab_issue", 10);
    assert.equal(created.length, 1);
    assert.equal(created[0]?.status, "queued");
    assert.equal(await lifecycle.syncRecent(10), 1);
    assert.ok(issue.labels.includes("skillhub-run"));
    assert.ok(issue.labels.includes("skillhub-queued"));
    assert.ok(issue.labels.includes("bug"));
    assert.ok(issue.labels.includes("customer-label"));

    // Exact duplicate webhook is acknowledged but does not create another inbox event or WorkItem.
    const duplicateHook = await app.inject({
      method: "POST",
      url: "/api/integrations/gitlab/issues/webhook",
      headers: { "x-gitlab-token": "e2e-webhook-secret", "x-gitlab-event": "Issue Hook" },
      payload: fixture,
    });
    assert.equal(duplicateHook.statusCode, 202);
    assert.equal(duplicateHook.json().duplicate, true);
    assert.equal(work.listWorkBySourceType("gitlab_issue", 10).length, 1);

    // Close the Issue and remove the trigger label while its WorkItem is still queued.
    issue.state = "closed";
    issue.updated_at = "2019-05-01T10:10:00Z";
    issue.labels = ["bug", "customer-label", "skillhub-queued"];
    const closeHook = structuredClone(fixture);
    closeHook.object_attributes.state = "closed";
    closeHook.object_attributes.action = "close";
    closeHook.object_attributes.updated_at = "2019-05-01 10:10:00 UTC";
    closeHook.labels = [{ title: "bug" }, { title: "customer-label" }, { title: "skillhub-queued" }];
    const closeResponse = await app.inject({
      method: "POST",
      url: "/api/integrations/gitlab/issues/webhook",
      headers: { "x-gitlab-token": "e2e-webhook-secret", "x-gitlab-event": "Issue Hook" },
      payload: closeHook,
    });
    assert.equal(closeResponse.statusCode, 202);
    assert.equal(await processor.processNext(Date.now() + 2_000), true);
    const cancelled = work.listWorkBySourceType("gitlab_issue", 10);
    assert.equal(cancelled.length, 1);
    assert.equal(cancelled[0]?.status, "cancelled");
    await lifecycle.syncRecent(10);
    assert.ok(issue.labels.includes("skillhub-cancelled"));
    assert.ok(issue.labels.includes("bug"));
    assert.ok(issue.labels.includes("customer-label"));
    assert.equal(issue.state, "closed");
    assert.equal(notes.length, 1);
    assert.match(notes[0]!.body, /SkillHub cancelled/);
    assert.match(notes[0]!.body, /skillhub:event:/);
    assert.equal(inbox.getStats().succeeded, 2);
    assert.equal(publisher.getOutboxStats().failed, 0);
  } finally {
    await app.close();
    publisher.close();
    inbox.close();
    changeRequests.close();
    work.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
