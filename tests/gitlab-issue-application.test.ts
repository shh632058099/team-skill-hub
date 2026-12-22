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
import {
  loadGitLabIssueIntegrationConfig,
  resolveGitLabIssueRepositoryUrl,
} from "../src/expert-platform/gitlab-issue-config.js";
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
  deploymentId: "ota-default",
  repositoryId: "ota-repo",
  workspaceMutationAuthorization: "allowed" as const,
});
const envFor = (mappings: unknown[] = [mapping(42)]): NodeJS.ProcessEnv => ({
  GITLAB_ISSUE_WEBHOOK_TOKEN: "webhook-secret-do-not-expose",
  GITLAB_TOKEN: "api-secret-do-not-expose",
  GITLAB_ISSUE_PROJECT_MAPPINGS: JSON.stringify(mappings),
});
const repositoryUrl = (value: { expertId: string; repositoryId?: string }) =>
  `http://gitlab.example.test/${value.expertId}/${value.repositoryId ?? "missing"}.git`;
const loadConfig = (env: NodeJS.ProcessEnv) => loadGitLabIssueIntegrationConfig(env, repositoryUrl);

test("loads multiple project mappings from Hub config and exposes only redacted connection status", () => {
  const config = loadConfig(envFor([mapping(42), mapping(43)]));
  assert.equal(config.enabled, true);
  assert.equal(config.instanceUrl, "http://gitlab.example.test");
  assert.equal(config.projects.length, 2);
  assert.equal(config.toPublicConfig().instanceUrl, "http://gitlab.example.test");
  const publicConfig = config.toPublicConfig();
  assert.equal(publicConfig.projects[0]?.credentialConfigured, true);
  assert.equal(publicConfig.projects[0]?.workspaceMutationAuthorization, "allowed");
  assert.equal("workflowId" in (publicConfig.projects[0] ?? {}), false);
  const encoded = JSON.stringify(publicConfig);
  assert.equal(encoded.includes("workflowId"), false);
  assert.equal(encoded.includes("api-secret-do-not-expose"), false);
  assert.equal(encoded.includes("webhook-secret-do-not-expose"), false);
  assert.equal(encoded.includes("GITLAB_TOKEN"), false);
});

test("disables integration for missing credentials and rejects duplicate or malformed mappings", () => {
  const missing = loadConfig({
    GITLAB_WEBHOOK_TOKEN: "repository-webhook-token",
    GITLAB_ISSUE_PROJECT_MAPPINGS: JSON.stringify([mapping(42)]),
  });
  assert.equal(missing.enabled, false);
  assert.ok(missing.warnings.includes("api_token_missing"));
  assert.ok(missing.warnings.includes("webhook_token_missing"));
  const duplicate = loadConfig(envFor([mapping(42), mapping(42)]));
  assert.equal(duplicate.enabled, false);
  assert.ok(duplicate.warnings.includes("duplicate_project_mapping"));
  const invalid = loadConfig(envFor([{ ...mapping(42), projectId: "42" }]));
  assert.equal(invalid.enabled, false);
  const invalidAuthorization = loadConfig(envFor([{ ...mapping(42), workspaceMutationAuthorization: "yes" }]));
  assert.equal(invalidAuthorization.enabled, false);
  assert.ok(invalidAuthorization.warnings.includes("invalid_project_mapping"));
  assert.ok(invalid.warnings.includes("invalid_project_mapping"));
  const reservedTrigger = loadConfig(envFor([{ ...mapping(42), triggerLabel: "skillhub-running" }]));
  assert.equal(reservedTrigger.enabled, false);
  const sameSecretEnv = envFor();
  sameSecretEnv.GITLAB_TOKEN = sameSecretEnv.GITLAB_ISSUE_WEBHOOK_TOKEN;
  const sameSecret = loadConfig(sameSecretEnv);
  assert.equal(sameSecret.enabled, false);
  assert.ok(sameSecret.warnings.includes("webhook_api_token_must_differ"));
});

test("derives the GitLab origin from repository mappings and ignores legacy URL overrides", () => {
  const env = envFor();
  env.GITLAB_ISSUE_INSTANCE_URL = "https://attacker.example.test";
  env.GITLAB_INSTANCE_URL = "https://another.example.test";
  const config = loadConfig(env);
  assert.equal(config.enabled, true);
  assert.equal(config.instanceUrl, "http://gitlab.example.test");
  assert.equal(config.projects[0]?.instanceUrl, "http://gitlab.example.test");
});

test("fails closed when repository mapping references cannot resolve to one GitLab origin", () => {
  const missingDeployment = loadConfig(envFor([{ ...mapping(42), deploymentId: undefined }]));
  assert.equal(missingDeployment.enabled, false);
  assert.ok(missingDeployment.warnings.includes("repository_mapping_missing"));

  const missingRepository = loadConfig(envFor([{ ...mapping(42), repositoryId: undefined }]));
  assert.equal(missingRepository.enabled, false);
  assert.ok(missingRepository.warnings.includes("repository_mapping_missing"));

  const unresolved = loadGitLabIssueIntegrationConfig(envFor(), () => {
    throw new Error("repository deployment unavailable");
  });
  assert.equal(unresolved.enabled, false);
  assert.ok(unresolved.warnings.includes("repository_mapping_unresolved"));

  const nonGitLab = loadGitLabIssueIntegrationConfig(envFor(), () => "https://github.com/org/repo.git");
  assert.equal(nonGitLab.enabled, false);
  assert.ok(nonGitLab.warnings.includes("repository_url_not_gitlab"));

  const malformed = loadGitLabIssueIntegrationConfig(envFor(), () => "http://gitlab.example.test");
  assert.equal(malformed.enabled, false);
  assert.ok(malformed.warnings.includes("repository_url_invalid"));

  const mixedOrigins = loadGitLabIssueIntegrationConfig(
    envFor([mapping(42), mapping(43)]),
    (value) => `https://${value.projectId === 42 ? "gitlab-a" : "gitlab-b"}.example.test/group/repo.git`,
  );
  assert.equal(mixedOrigins.enabled, false);
  assert.ok(mixedOrigins.warnings.includes("multiple_gitlab_instance_origins"));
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
    repositories: [{ id: "ota-repo", url: "http://gitlab.example.test/firmware/ota.git", branch: "main" }],
    principals: ["alice"],
    runtimeProfile: "codex-readonly",
    active: true,
  });
  const orchestrator = new WorkOrchestrator(work, tasks, new ExpertDispatchService(experts, tasks));
  const ingestion = new GitLabIssueIngestion(work, new WorkSourceIngestion(work, orchestrator));
  const inbox = new GitLabIssueInbox(path.join(dir, "inbox.sqlite"));
  const payload = JSON.parse(
    readFileSync("tests/fixtures/gitlab-11.11.8/issue-hook-opened.json", "utf8"),
  ) as GitLabIssueHookPayload;
  return {
    dir,
    experts,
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

test("resolves GitLab repository URLs only from active matching deployments and repository records", () => {
  const f = runtimeFixture();
  try {
    assert.equal(
      resolveGitLabIssueRepositoryUrl(f.experts, mapping(42)),
      "http://gitlab.example.test/firmware/ota.git",
    );
    assert.throws(() => resolveGitLabIssueRepositoryUrl(f.experts, { ...mapping(42), deploymentId: "missing" }), {
      message: "repository_deployment_missing",
    });
    const deployment = f.experts.getDeployment("ota-default");
    f.experts.putDeployment({ ...deployment, active: false });
    assert.throws(() => resolveGitLabIssueRepositoryUrl(f.experts, mapping(42)), {
      message: "repository_deployment_inactive",
    });
    f.experts.putDeployment(deployment);
    assert.throws(() => resolveGitLabIssueRepositoryUrl(f.experts, { ...mapping(42), expertId: "other" }), {
      message: "repository_deployment_expert_mismatch",
    });
    f.experts.putDeployment({ ...deployment, repositories: [] });
    assert.throws(() => resolveGitLabIssueRepositoryUrl(f.experts, mapping(42)), {
      message: "repository_mapping_repository_missing",
    });
  } finally {
    f.close();
  }
});

function processor(
  f: ReturnType<typeof runtimeFixture>,
  apiResult: GitLabIssueApiIssue | Error,
  config = loadConfig(envFor()),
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
    const unmappedConfig = loadConfig(envFor([mapping(99)]));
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
    const config = loadConfig(envFor());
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
