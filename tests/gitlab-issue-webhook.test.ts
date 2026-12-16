import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { GitLabIssueInbox } from "../src/expert-platform/gitlab-issue-inbox.js";
import { registerGitLabIssueWebhookRoute } from "../src/expert-platform/gitlab-issue-webhook.js";

const payload = JSON.parse(readFileSync("tests/fixtures/gitlab-11.11.8/issue-hook-opened.json", "utf8"));

test("GitLab Issue Hook route authenticates and durably enqueues without processing inline", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gitlab-issue-webhook-"));
  const app = Fastify();
  const inbox = new GitLabIssueInbox(path.join(dir, "inbox.sqlite"));
  try {
    registerGitLabIssueWebhookRoute(app, inbox, { secret: "test-secret", instanceUrl: "http://gitlab.example.test" });
    const invalid = await app.inject({
      method: "POST",
      url: "/api/integrations/gitlab/issues/webhook",
      headers: { "x-gitlab-token": "bad", "x-gitlab-event": "Issue Hook" },
      payload,
    });
    assert.equal(invalid.statusCode, 401);
    const wrongEvent = await app.inject({
      method: "POST",
      url: "/api/integrations/gitlab/issues/webhook",
      headers: { "x-gitlab-token": "test-secret", "x-gitlab-event": "Push Hook" },
      payload,
    });
    assert.equal(wrongEvent.statusCode, 202);
    const valid = await app.inject({
      method: "POST",
      url: "/api/integrations/gitlab/issues/webhook",
      headers: { "x-gitlab-token": "test-secret", "x-gitlab-event": "Issue Hook" },
      payload,
    });
    assert.equal(valid.statusCode, 202);
    assert.equal(inbox.claimNext(Date.now())?.issueId, 42001);
  } finally {
    await app.close();
    inbox.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GitLab Issue Hook route rejects missing secret configuration and malformed payload", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gitlab-issue-webhook-"));
  const app = Fastify();
  const inbox = new GitLabIssueInbox(path.join(dir, "inbox.sqlite"));
  try {
    registerGitLabIssueWebhookRoute(app, inbox, { secret: "", instanceUrl: "http://gitlab.example.test" });
    const disabled = await app.inject({ method: "POST", url: "/api/integrations/gitlab/issues/webhook", payload });
    assert.equal(disabled.statusCode, 503);
  } finally {
    await app.close();
    inbox.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GitLab Issue Hook route rejects malformed payload after authentication", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gitlab-issue-webhook-"));
  const app = Fastify();
  const inbox = new GitLabIssueInbox(path.join(dir, "inbox.sqlite"));
  try {
    registerGitLabIssueWebhookRoute(app, inbox, { secret: "test-secret", instanceUrl: "http://gitlab.example.test" });
    const response = await app.inject({
      method: "POST",
      url: "/api/integrations/gitlab/issues/webhook",
      headers: { "x-gitlab-token": "test-secret", "x-gitlab-event": "Issue Hook" },
      payload: { object_kind: "issue", project: {}, object_attributes: {} },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(inbox.claimNext(Date.now()), null);
  } finally {
    await app.close();
    inbox.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
