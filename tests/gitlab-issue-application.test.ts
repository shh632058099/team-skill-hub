import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  GitLabIssueApiError,
  type GitLabIssueApi,
  type GitLabIssueApiIssue,
} from "../src/expert-platform/gitlab-issue-api.js";
import { loadGitLabIssueIntegrationConfig } from "../src/expert-platform/gitlab-issue-config.js";
import { GitLabIssueInbox } from "../src/expert-platform/gitlab-issue-inbox.js";
import { GitLabIssueIngestion } from "../src/expert-platform/gitlab-issue-ingestion.js";
import { GitLabIssueEventProcessor } from "../src/expert-platform/gitlab-issue-processor.js";
import { GitLabIssueLifecycleSync } from "../src/expert-platform/gitlab-issue-lifecycle-sync.js";
import type { GitLabIssueHookPayload } from "../src/expert-platform/gitlab-issue-types.js";
import type { GitLabIssuePublisher } from "../src/expert-platform/gitlab-issue-publisher.js";
import { WorkChangeRequestStore } from "../src/expert-platform/work-change-request-store.js";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkOrchestrator } from "../src/expert-platform/work-orchestrator.js";
import { WorkSourceIngestion } from "../src/expert-platform/work-source-adapter.js";

const mapping = (projectId: number) => ({
  projectId,
  triggerLabel: "skillhub-run",
  principalId: "alice",
  scope: "team-a",
  expertId: "ota",
  workflowId: "gitlab-issues",
  deploymentId: "ota-default",
  repositoryId: "ota-repo",
  credentialRef: "GITLAB_ISSUE_API_TOKEN",
});
const envFor = (mappings: unknown[] = [mapping(42)]): NodeJS.ProcessEnv => ({
  GITLAB_ISSUE_INSTANCE_URL: "http://gitlab.example.test",
  GITLAB_ISSUE_WEBHOOK_TOKEN: "webhook-secret-do-not-expose",
  GITLAB_ISSUE_API_TOKEN: "api-secret-do-not-expose",
  GITLAB_ISSUE_PROJECT_MAPPINGS: JSON.stringify(mappings),
});

test("loads multiple project mappings from Hub config and exposes only redacted connection status", () => {
  const config = loadGitLabIssueIntegrationConfig(envFor([mapping(42), mapping(43)]));
  assert.equal(config.enabled, true);
  assert.equal(config.projects.length, 2);
  const publicConfig = config.toPublicConfig();
  assert.equal(publicConfig.projects[0]?.credentialConfigured, true);
  const encoded = JSON.stringify(publicConfig);
  assert.equal(encoded.includes("api-secret-do-not-expose"), false);
  assert.equal(encoded.includes("webhook-secret-do-not-expose"), false);
  assert.equal(encoded.includes("GITLAB_ISSUE_API_TOKEN"), false);
});

test("disables integration for missing credentials and rejects duplicate or malformed mappings", () => {
  const missing = loadGitLabIssueIntegrationConfig({
    GITLAB_INSTANCE_URL: "http://gitlab.example.test",
    GITLAB_WEBHOOK_TOKEN: "repository-webhook-token",
    GITLAB_TOKEN: "repository-api-token",
    GITLAB_ISSUE_PROJECT_MAPPINGS: JSON.stringify([mapping(42)]),
  });
  assert.equal(missing.enabled, false);
  assert.ok(missing.warnings.includes("api_token_missing"));
  assert.ok(missing.warnings.includes("webhook_token_missing"));
  const duplicate = loadGitLabIssueIntegrationConfig(envFor([mapping(42), mapping(42)]));
  assert.equal(duplicate.enabled, false);
  assert.ok(duplicate.warnings.includes("duplicate_project_mapping"));
  const invalid = loadGitLabIssueIntegrationConfig(envFor([{ projectId: "42", expertId: "attacker" }]));
  assert.equal(invalid.enabled, false);
  assert.ok(invalid.warnings.includes("invalid_project_mapping"));
  const reservedTrigger = loadGitLabIssueIntegrationConfig(
    envFor([{ ...mapping(42), triggerLabel: "skillhub-running" }]),
  );
  assert.equal(reservedTrigger.enabled, false);
  const sharedSecret = loadGitLabIssueIntegrationConfig(
    envFor([{ ...mapping(42), credentialRef: "GITLAB_ISSUE_WEBHOOK_TOKEN" }]),
  );
  assert.equal(sharedSecret.enabled, false);
  const sameSecretEnv = envFor();
  sameSecretEnv.GITLAB_ISSUE_API_TOKEN = sameSecretEnv.GITLAB_ISSUE_WEBHOOK_TOKEN;
  const sameSecret = loadGitLabIssueIntegrationConfig(sameSecretEnv);
  assert.equal(sameSecret.enabled, false);
  assert.ok(sameSecret.warnings.includes("webhook_api_token_must_differ"));
});

function runtimeFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gitlab-issue-processor-"));
  const db = path.join(dir, "runtime.sqlite");
  const experts = new ExpertStore(db);
  const tasks = new ExpertTaskStore(db);
  const work = new WorkOrchestrationStore(db);
  const changeRequests = new WorkChangeRequestStore(db);
  experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
  experts.putDeployment({
    id: "ota-default",
    expertId: "ota",
    repositoryIds: ["ota-repo"],
    repositories: [],
    principals: ["alice"],
    runtimeProfile: "codex-readonly",
    active: true,
  });
  work.putWorkflow("gitlab-issues", 1, {
    ...structuredClone(work.getWorkflow("investigation").definition),
    graph: { mode: "dynamic-dag" },
  });
  const orchestrator = new WorkOrchestrator(work, tasks, new ExpertDispatchService(experts, tasks));
  const ingestion = new GitLabIssueIngestion(work, new WorkSourceIngestion(work, orchestrator));
  const inbox = new GitLabIssueInbox(path.join(dir, "inbox.sqlite"));
  const payload = JSON.parse(
    readFileSync("tests/fixtures/gitlab-11.11.8/issue-hook-opened.json", "utf8"),
  ) as GitLabIssueHookPayload;
  return {
    dir,
    work,
    changeRequests,
    orchestrator,
    inbox,
    ingestion,
    payload,
    close() {
      inbox.close();
      changeRequests.close();
      work.close();
      tasks.close();
      experts.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function enqueue(f: ReturnType<typeof runtimeFixture>, payload: GitLabIssueHookPayload, now = 1000) {
  return f.inbox.enqueue(
    {
      fingerprint: `event-${now}-${payload.object_attributes.id}`,
      instanceUrl: "http://gitlab.example.test",
      projectId: 42,
      issueId: payload.object_attributes.id,
      issueIid: payload.object_attributes.iid,
      action: payload.object_attributes.action ?? "update",
      updatedAt: payload.object_attributes.updated_at,
      payload,
    },
    now,
  );
}

const currentIssue = (overrides: Partial<GitLabIssueApiIssue> = {}): GitLabIssueApiIssue => ({
  id: 42001,
  iid: 1,
  project_id: 42,
  title: "Latest OTA CRC",
  description: "Latest description",
  state: "opened",
  web_url: "http://gitlab.example.test/firmware/ota/issues/1",
  updated_at: "2019-05-01T10:10:00Z",
  labels: ["skillhub-run"],
  ...overrides,
});

function processor(
  f: ReturnType<typeof runtimeFixture>,
  apiResult: GitLabIssueApiIssue | Error,
  config = loadGitLabIssueIntegrationConfig(envFor()),
) {
  const fakeApi = {
    async getIssue() {
      if (apiResult instanceof Error) throw apiResult;
      return apiResult;
    },
  } as unknown as GitLabIssueApi;
  return new GitLabIssueEventProcessor(f.inbox, f.ingestion, config, () => fakeApi);
}

test("processor fetches the latest Issue before ingestion so an old webhook cannot regress source state", async () => {
  const f = runtimeFixture();
  try {
    const old = structuredClone(f.payload);
    old.object_attributes.title = "Old title";
    old.object_attributes.updated_at = "2019-05-01 10:00:00 UTC";
    enqueue(f, old);
    const worker = processor(f, currentIssue());
    assert.equal(await worker.processNext(2000), true);
    const work = f.work.findWorkBySourceIdentity(
      { sourceType: "gitlab_issue", sourceScope: "http://gitlab.example.test/42", sourceRef: "42001" },
      { principalId: "alice", scope: "team-a" },
    );
    assert.ok(work);
    assert.equal(work.title, "Latest OTA CRC");
    assert.equal(f.inbox.getStats().succeeded, 1);
  } finally {
    f.close();
  }
});

test("processor records ignored unmapped or unlabelled Issues without creating WorkItems", async () => {
  const f = runtimeFixture();
  try {
    enqueue(f, f.payload);
    const unmappedConfig = loadGitLabIssueIntegrationConfig(envFor([mapping(99)]));
    assert.equal(await processor(f, currentIssue(), unmappedConfig).processNext(2000), true);
    assert.equal(f.inbox.getStats().ignored, 1);
    const unlabelled = currentIssue({ labels: [] });
    enqueue(f, f.payload, 3000);
    await processor(f, unlabelled).processNext(4000);
    assert.equal(f.inbox.getStats().ignored, 2);
    assert.equal(
      f.work.findWorkBySourceIdentity(
        { sourceType: "gitlab_issue", sourceScope: "http://gitlab.example.test/42", sourceRef: "42001" },
        { principalId: "alice", scope: "team-a" },
      ),
      null,
    );
  } finally {
    f.close();
  }
});

test("processor schedules bounded retries for GitLab 429/5xx and marks permanent failures", async () => {
  const f = runtimeFixture();
  try {
    enqueue(f, f.payload, 1000);
    await processor(f, new GitLabIssueApiError("retryable", 503)).processNext(2000);
    const retrying = f.inbox.listRecent(1)[0]!;
    assert.equal(retrying.status, "retryable");
    assert.equal(retrying.attempts, 1);
    assert.equal(retrying.nextAttemptAt, 3000);
    assert.equal(f.inbox.claimNext(2999), null);
    enqueue(f, { ...f.payload, object_attributes: { ...f.payload.object_attributes, id: 42002 } }, 4000);
    await processor(f, new GitLabIssueApiError("authorization", 403)).processNext(5000);
    assert.equal(f.inbox.getStats().failed, 1);
  } finally {
    f.close();
  }
});

test("admin-safe inbox summaries omit raw webhook payload and fingerprint", () => {
  const f = runtimeFixture();
  try {
    enqueue(f, f.payload);
    const [recent] = f.inbox.listRecent(10);
    assert.ok(recent);
    assert.equal("payload" in recent, false);
    assert.equal("fingerprint" in recent, false);
    assert.equal(f.inbox.getStats().received, 1);
    assert.equal(f.inbox.getStats().queued, 1);
  } finally {
    f.close();
  }
});

test("lifecycle sync publishes only mapped GitLab WorkItems and is idempotent through publisher outbox", async () => {
  const f = runtimeFixture();
  try {
    const config = loadGitLabIssueIntegrationConfig(envFor());
    const context = { instanceUrl: config.projects[0]!.instanceUrl, mapping: config.projects[0]!.mapping };
    f.ingestion.handleEligibleIssue(f.payload, context, 1000);
    const calls: string[] = [];
    const fakePublisher = {
      async publishStatus(_work: unknown, status: string) {
        calls.push(`status:${status}`);
      },
      async publishStarted() {
        calls.push("started");
      },
      async publishResult() {
        calls.push("result");
      },
    } as unknown as GitLabIssuePublisher;
    const sync = new GitLabIssueLifecycleSync(
      f.work,
      f.changeRequests,
      f.orchestrator,
      config,
      new Map([[42, fakePublisher]]),
    );
    assert.equal(await sync.syncRecent(20), 1);
    assert.deepEqual(calls, ["status:queued"]);
  } finally {
    f.close();
  }
});
