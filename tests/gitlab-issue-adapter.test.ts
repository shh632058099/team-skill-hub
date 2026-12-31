import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { GitLabIssueAdapter } from "../src/expert-platform/gitlab-issue-adapter.js";
import type { GitLabIssueHookPayload, GitLabIssueAdapterContext } from "../src/expert-platform/gitlab-issue-types.js";
import type { WorkItemRecord } from "../src/expert-platform/work-orchestration-store.js";

const fixture = (name: string) =>
  JSON.parse(readFileSync(path.join("tests/fixtures/gitlab-11.11.8", name), "utf8")) as GitLabIssueHookPayload;
const context = (instanceUrl = "http://gitlab.example.test"): GitLabIssueAdapterContext => ({
  instanceUrl,
  mapping: {
    projectId: 42,
    triggerLabel: "skillhub-run",
    principalId: "gitlab-integration",
    scope: "team",
    expertId: "ota-expert",
    deploymentId: "ota-deployment",
    repositoryId: "ota-repo",
    workspaceMutationAuthorization: "allowed",
  },
});
const workRecord = (sourceScope: string, sourceRef = "42001") =>
  ({
    sourceType: "gitlab_issue",
    sourceScope,
    sourceRef,
    sourceUrl: "http://gitlab.example.test/firmware/ota/issues/1",
  }) as WorkItemRecord;

test("normalizes GitLab 11.11.8 Issue Hook into stable WorkSource identity and mapped work", () => {
  const adapter = new GitLabIssueAdapter();
  const normalized = adapter.normalizeSubmission(
    fixture("issue-hook-opened.json"),
    context(),
    Date.parse("2019-05-01T10:00:00Z"),
  );
  assert.deepEqual(normalized.identity, {
    sourceType: "gitlab_issue",
    sourceScope: "http://gitlab.example.test/42",
    sourceRef: "42001",
    sourceUrl: "http://gitlab.example.test/firmware/ota/issues/1",
  });
  assert.equal(normalized.title, "Optimize OTA CRC");
  assert.match(normalized.description, /Acceptance: unit tests pass/);
  assert.equal(normalized.expertId, "ota-expert");
  assert.equal(normalized.workspaceMutationAuthorization, "allowed");
  assert.equal("workflowId" in normalized, false);
  assert.equal(normalized.repositoryId, "ota-repo");
  assert.equal(normalized.observation.state, "active");
});

test("preserves unset workspace authorization and ignores webhook authorization fields", () => {
  const payload = {
    ...fixture("issue-hook-opened.json"),
    workspaceMutationAuthorization: "allowed",
  } as GitLabIssueHookPayload;
  const normalized = new GitLabIssueAdapter().normalizeSubmission(
    payload,
    { ...context(), mapping: { ...context().mapping, workspaceMutationAuthorization: undefined } },
    1,
  );
  assert.equal("workspaceMutationAuthorization" in normalized, false);
});

test("preserves explicit forbidden workspace authorization", () => {
  const normalized = new GitLabIssueAdapter().normalizeSubmission(
    fixture("issue-hook-opened.json"),
    { ...context(), mapping: { ...context().mapping, workspaceMutationAuthorization: "forbidden" } },
    1,
  );
  assert.equal(normalized.workspaceMutationAuthorization, "forbidden");
});

test("normalizes closed Issue as terminal and open/update as active", () => {
  const adapter = new GitLabIssueAdapter();
  const ctx = context();
  const opened = adapter.normalizeSubmission(fixture("issue-hook-opened.json"), ctx, 1);
  const closed = adapter.normalizeSignal(
    workRecord(opened.identity.sourceScope),
    fixture("issue-hook-closed.json"),
    ctx,
    2,
  );
  assert.equal(closed.state, "terminal");
  const updated = adapter.normalizeSignal(
    workRecord(opened.identity.sourceScope),
    fixture("issue-hook-updated.json"),
    ctx,
    3,
  );
  assert.equal(updated.state, "active");
  const reopened = adapter.normalizeSubmission(fixture("issue-hook-reopened.json"), ctx, 4);
  assert.equal(reopened.observation.state, "active");
  assert.equal(adapter.isEligible(fixture("issue-hook-reopened.json"), ctx), true);
});

test("uses project ID rather than mutable project path and isolates GitLab instances", () => {
  const adapter = new GitLabIssueAdapter();
  const first = adapter.normalizeSubmission(fixture("issue-hook-opened.json"), context(), 1);
  const renamed = adapter.normalizeSubmission(fixture("issue-hook-updated.json"), context(), 2);
  const otherInstance = adapter.normalizeSubmission(
    fixture("issue-hook-opened.json"),
    context("https://gitlab.other.test/"),
    1,
  );
  assert.equal(first.identity.sourceScope, renamed.identity.sourceScope);
  assert.notEqual(first.identity.sourceScope, otherInstance.identity.sourceScope);
});

test("requires exact configured trigger label and matching configured project", () => {
  const adapter = new GitLabIssueAdapter();
  const payload = fixture("issue-hook-opened.json");
  assert.equal(adapter.isEligible(payload, context()), true);
  assert.equal(
    adapter.isEligible(payload, { ...context(), mapping: { ...context().mapping, triggerLabel: "SkillHub-Run" } }),
    false,
  );
  assert.throws(
    () => adapter.isEligible(payload, { ...context(), mapping: { ...context().mapping, projectId: 99 } }),
    /GITLAB_ISSUE_PROJECT_NOT_MAPPED/,
  );
});

test("rejects malformed source IDs and mismatched stored identity", () => {
  const adapter = new GitLabIssueAdapter();
  const payload = fixture("issue-hook-opened.json");
  const malformed = structuredClone(payload);
  malformed.object_attributes.id = 0;
  assert.throws(() => adapter.normalizeSubmission(malformed, context(), 1), /GITLAB_ISSUE_INVALID_ID/);
  const normalized = adapter.normalizeSubmission(payload, context(), 1);
  assert.throws(
    () =>
      adapter.normalizeSignal(
        workRecord("http://gitlab.example.test/999"),
        fixture("issue-hook-closed.json"),
        context(),
        2,
      ),
    /GITLAB_ISSUE_SOURCE_IDENTITY_MISMATCH/,
  );
  assert.equal(normalized.identity.sourceRef, "42001");
});

test("fingerprint is deterministic for the same normalized source revision", () => {
  const adapter = new GitLabIssueAdapter();
  const payload = fixture("issue-hook-opened.json");
  const first = adapter.normalizeSubmission(payload, context(), 1);
  const second = adapter.normalizeSubmission(payload, context(), 99);
  assert.equal(first.observation.fingerprint, second.observation.fingerprint);
});

test("normalizes an empty Issue description without violating WorkSubmission's non-empty description contract", () => {
  const payload = fixture("issue-hook-opened.json");
  payload.object_attributes.description = "  ";
  const normalized = new GitLabIssueAdapter().normalizeSubmission(payload, context(), 1);
  assert.match(normalized.description, /no description provided/i);
});

test("rejects Issue descriptions larger than the WorkItem source contract instead of silently truncating", () => {
  const payload = fixture("issue-hook-opened.json");
  payload.object_attributes.description = "x".repeat(20_001);
  assert.throws(
    () => new GitLabIssueAdapter().normalizeSubmission(payload, context(), 1),
    /GITLAB_ISSUE_DESCRIPTION_TOO_LONG/,
  );
});
