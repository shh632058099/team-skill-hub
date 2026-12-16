import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GitLabIssueInbox } from "../src/expert-platform/gitlab-issue-inbox.js";

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gitlab-issue-inbox-"));
  const file = path.join(dir, "inbox.sqlite");
  const inbox = new GitLabIssueInbox(file);
  return {
    dir,
    file,
    inbox,
    close: () => {
      inbox.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
const event = (fingerprint = "event-a") => ({
  fingerprint,
  instanceUrl: "http://gitlab.example.test",
  projectId: 42,
  issueId: 42001,
  issueIid: 1,
  action: "open",
  updatedAt: "2019-05-01 10:00:00 UTC",
  payload: { object_kind: "issue", object_attributes: { id: 42001 } },
});

test("inbox deduplicates the same event fingerprint", () => {
  const f = fixture();
  try {
    const first = f.inbox.enqueue(event(), 100);
    assert.equal(first.inserted, true);
    assert.ok(first.eventId);
    assert.deepEqual(f.inbox.enqueue(event(), 101), { inserted: false, eventId: first.eventId });
  } finally {
    f.close();
  }
});

test("inbox persists state transitions and retry schedule", () => {
  const f = fixture();
  try {
    const queued = f.inbox.enqueue(event(), 100);
    assert.equal(queued.inserted, true);
    const claimed = f.inbox.claimNext(101);
    assert.equal(claimed?.status, "processing");
    assert.equal(f.inbox.claimNext(102), null);
    f.inbox.markRetryable(claimed!.eventId, "temporary", 200, 103);
    assert.equal(f.inbox.claimNext(199), null);
    const retry = f.inbox.claimNext(200);
    assert.equal(retry?.attempts, 2);
    f.inbox.markSucceeded(retry!.eventId, 201);
    assert.equal(f.inbox.claimNext(300), null);
  } finally {
    f.close();
  }
});

test("inbox recovers processing events after repository restart", () => {
  const f = fixture();
  try {
    f.inbox.enqueue(event(), 100);
    assert.ok(f.inbox.claimNext(101));
    f.inbox.close();
    const recovered = new GitLabIssueInbox(f.file);
    try {
      const next = recovered.claimNext(102);
      assert.equal(next?.status, "processing");
      assert.equal(next?.attempts, 2);
    } finally {
      recovered.close();
    }
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});
