import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";

test("findWorkBySourceIdentity matches exact identity within the authorized principal and scope", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gitlab-issue-lookup-"));
  const store = new WorkOrchestrationStore(path.join(dir, "runtime.sqlite"));
  const baseWorkflow = store.getWorkflow("investigation").definition;
  store.putWorkflow("gitlab-issues", 1, { ...structuredClone(baseWorkflow), graph: { mode: "dynamic-dag" } });
  try {
    const work = store.createOrReuseWork(
      {
        principalId: "gitlab-bot",
        scope: "team-a",
        idempotencyKey: "gitlab:instance-a:42:42001",
        sourceType: "gitlab_issue",
        sourceScope: "https://gitlab.example.test/42",
        sourceRef: "42001",
        sourceUrl: "https://gitlab.example.test/firmware/ota/issues/1",
        title: "Issue",
        description: "Issue description",
        expertId: "ota",
        workflowId: "gitlab-issues",
        repositoryId: "ota-repo",
      },
      100,
    );
    const identity = { sourceType: "gitlab_issue", sourceScope: "https://gitlab.example.test/42", sourceRef: "42001" };
    assert.equal(
      store.findWorkBySourceIdentity(identity, { principalId: "gitlab-bot", scope: "team-a" })?.workItemId,
      work.workItemId,
    );
    assert.equal(
      store.findWorkBySourceIdentity(
        { ...identity, sourceScope: "https://gitlab.other.test/42" },
        { principalId: "gitlab-bot", scope: "team-a" },
      ),
      null,
    );
    assert.equal(store.findWorkBySourceIdentity(identity, { principalId: "another-bot", scope: "team-a" }), null);
    assert.equal(store.findWorkBySourceIdentity(identity, { principalId: "gitlab-bot", scope: "team-b" }), null);
    assert.equal(
      store.findWorkBySourceIdentity({ ...identity, sourceRef: "999" }, { principalId: "gitlab-bot", scope: "team-a" }),
      null,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import { readFileSync } from "node:fs";
import { GitLabIssueAdapter } from "../src/expert-platform/gitlab-issue-adapter.js";
import { GitLabIssueIngestion } from "../src/expert-platform/gitlab-issue-ingestion.js";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkOrchestrator } from "../src/expert-platform/work-orchestrator.js";
import { WorkSourceIngestion } from "../src/expert-platform/work-source-adapter.js";
import type { GitLabIssueAdapterContext, GitLabIssueHookPayload } from "../src/expert-platform/gitlab-issue-types.js";

function ingestionFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gitlab-issue-ingestion-"));
  const db = path.join(dir, "runtime.sqlite");
  const experts = new ExpertStore(db);
  const tasks = new ExpertTaskStore(db);
  const work = new WorkOrchestrationStore(db);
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
  const source = new WorkSourceIngestion(work, orchestrator);
  const adapter = new GitLabIssueAdapter();
  const integration = new GitLabIssueIngestion(work, source, adapter);
  const context: GitLabIssueAdapterContext = {
    instanceUrl: "http://gitlab.example.test",
    mapping: {
      projectId: 42,
      triggerLabel: "skillhub-run",
      principalId: "alice",
      scope: "team-a",
      expertId: "ota",
      workflowId: "gitlab-issues",
      deploymentId: "ota-default",
      repositoryId: "ota-repo",
    },
  };
  const issue = JSON.parse(
    readFileSync("tests/fixtures/gitlab-11.11.8/issue-hook-opened.json", "utf8"),
  ) as GitLabIssueHookPayload;
  return {
    dir,
    work,
    integration,
    context,
    issue,
    close() {
      work.close();
      tasks.close();
      experts.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("eligible Issue creates one WorkItem and duplicate delivery updates the same WorkItem", () => {
  const f = ingestionFixture();
  try {
    const first = f.integration.handleEligibleIssue(f.issue, f.context, 1000);
    assert.ok(first);
    const second = f.integration.handleEligibleIssue(f.issue, f.context, 1001);
    assert.ok(second);
    assert.equal(second.work.workItemId, first.work.workItemId);
    assert.equal(
      f.work.findWorkBySourceIdentity(
        { sourceType: "gitlab_issue", sourceScope: "http://gitlab.example.test/42", sourceRef: "42001" },
        { principalId: "alice", scope: "team-a" },
      )?.workItemId,
      first.work.workItemId,
    );
    assert.equal(second.sourceObservations.length, 1, "same normalized fingerprint is idempotent");
  } finally {
    f.close();
  }
});

test("Issue content changes record a new source observation without creating another WorkItem", () => {
  const f = ingestionFixture();
  try {
    const first = f.integration.handleEligibleIssue(f.issue, f.context, 1000)!;
    const updated = structuredClone(f.issue);
    updated.object_attributes.title = "Updated title";
    updated.object_attributes.description = "Updated requirements";
    updated.object_attributes.updated_at = "2019-05-01 10:05:00 UTC";
    const result = f.integration.handleEligibleIssue(updated, f.context, 2000)!;
    assert.equal(result.work.workItemId, first.work.workItemId);
    assert.equal(result.sourceObservations.length, 2);
    assert.equal(result.sourceObservations.at(-1)?.state, "active");
  } finally {
    f.close();
  }
});

test("ineligible Issue is ignored before creation and trigger-label removal terminally reconciles an existing WorkItem", () => {
  const f = ingestionFixture();
  try {
    const unlabelled = structuredClone(f.issue);
    unlabelled.object_attributes.labels = [];
    assert.equal(f.integration.handleEligibleIssue(unlabelled, f.context, 1000), null);
    const first = f.integration.handleEligibleIssue(f.issue, f.context, 1001)!;
    const removed = f.integration.handleEligibleIssue(unlabelled, f.context, 1002)!;
    assert.equal(removed.work.workItemId, first.work.workItemId);
    assert.equal(removed.work.status, "cancelled");
    assert.equal(removed.sourceObservations.at(-1)?.state, "terminal");
    assert.equal(removed.sourceObservations.at(-1)?.reconciliationAction, "cancel");
  } finally {
    f.close();
  }
});

test("Hub mapping controls principal, Expert, workflow and repository regardless of webhook extra fields", () => {
  const f = ingestionFixture();
  try {
    const hostile = {
      ...f.issue,
      principal_id: "attacker",
      expert_id: "admin",
      workflow_id: "unsafe",
      repository_id: "private",
    } as GitLabIssueHookPayload;
    const result = f.integration.handleEligibleIssue(hostile, f.context, 1000)!;
    assert.equal(result.work.principalId, "alice");
    assert.equal(result.work.scope, "team-a");
    assert.equal(result.work.requestedExpertId, "ota");
    assert.equal(result.work.workflowId, "gitlab-issues");
    assert.equal(result.work.repositoryId, "ota-repo");
  } finally {
    f.close();
  }
});
