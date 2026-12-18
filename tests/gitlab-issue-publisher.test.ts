import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GitLabIssueApiError } from "../src/expert-platform/gitlab-issue-api.js";
import type {
  GitLabIssueApi,
  GitLabIssueApiIssue,
  GitLabIssueApiNote,
} from "../src/expert-platform/gitlab-issue-api.js";
import { GitLabIssuePublisher } from "../src/expert-platform/gitlab-issue-publisher.js";
import type { WorkAttemptRecord, WorkItemRecord, WorkStatus } from "../src/expert-platform/work-orchestration-store.js";

const makeWork = (status: WorkStatus = "running") =>
  ({
    workItemId: "work-1",
    sourceType: "gitlab_issue",
    sourceScope: "http://gitlab.example.test/42",
    sourceRef: "42001",
    sourceUrl: "http://gitlab.example.test/firmware/ota/issues/1",
    stateRevision: 7,
    status,
    title: "Optimize OTA CRC",
    description: "Improve CRC",
  }) as WorkItemRecord;
const attempt = { workAttemptId: "attempt-1", sequence: 1 } as WorkAttemptRecord;

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gitlab-issue-publisher-"));
  const issue: GitLabIssueApiIssue = {
    id: 42001,
    iid: 1,
    project_id: 42,
    title: "OTA",
    description: "",
    state: "opened",
    web_url: "http://gitlab.example.test/firmware/ota/issues/1",
    updated_at: "2019-05-01T10:00:00Z",
    labels: ["bug", "customer-label", "skillhub-run"],
  };
  const notes: GitLabIssueApiNote[] = [];
  const calls: Array<{ kind: string; value: unknown }> = [];
  let loseNextNoteResponse = false;
  let nextGetError: Error | null = null;
  const api = {
    origin: "http://gitlab.example.test",
    async getIssue(projectId: number, iid: number) {
      calls.push({ kind: "get", value: [projectId, iid] });
      if (nextGetError) {
        const error = nextGetError;
        nextGetError = null;
        throw error;
      }
      return structuredClone(issue);
    },
    async listNotes() {
      calls.push({ kind: "listNotes", value: null });
      return structuredClone(notes);
    },
    async createNote(_projectId: number, _iid: number, body: string) {
      calls.push({ kind: "createNote", value: body });
      notes.push({ id: notes.length + 1, body });
      if (loseNextNoteResponse) {
        loseNextNoteResponse = false;
        throw new Error("connection lost after commit");
      }
      return notes.at(-1)!;
    },
    async updateLabels(_projectId: number, _iid: number, labels: readonly string[]) {
      calls.push({ kind: "updateLabels", value: [...labels] });
      issue.labels = [...labels];
      return structuredClone(issue);
    },
    loseNoteResponse() {
      loseNextNoteResponse = true;
    },
    failNextGet(error: Error) {
      nextGetError = error;
    },
    issue,
    notes,
    calls,
  };
  const publisher = new GitLabIssuePublisher(api as unknown as GitLabIssueApi, path.join(dir, "outbox.sqlite"));
  return {
    dir,
    api,
    publisher,
    close() {
      publisher.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("started Note is durable and duplicate retry reconciles a lost create response by marker", async () => {
  const f = setup();
  try {
    f.api.loseNoteResponse();
    await assert.rejects(f.publisher.publishStarted(makeWork(), attempt));
    assert.equal(f.api.notes.length, 1);
    await f.publisher.publishStarted(makeWork(), attempt);
    assert.equal(f.api.notes.length, 1);
    assert.match(f.api.notes[0]!.body, /skillhub:event:/);
    assert.deepEqual(f.publisher.getOutboxStats(), { queued: 0, processing: 0, retrying: 0, succeeded: 2, failed: 0 });
  } finally {
    f.close();
  }
});

test("status publishing preserves user labels and replaces only SkillHub-owned labels", async () => {
  const f = setup();
  try {
    f.api.issue.labels = ["bug", "skillhub-running", "customer-label", "skillhub-run"];
    await f.publisher.publishStatus(makeWork("waiting_review"), "waiting_review");
    assert.deepEqual(f.api.issue.labels.sort(), ["bug", "customer-label", "skillhub-run", "skillhub-review"].sort());
  } finally {
    f.close();
  }
});

test("maps every Work lifecycle status to one reserved label without closing the Issue", async () => {
  const f = setup();
  try {
    const cases: Array<[WorkStatus, string]> = [
      ["queued", "skillhub-queued"],
      ["running", "skillhub-running"],
      ["waiting_review", "skillhub-review"],
      ["blocked", "skillhub-blocked"],
      ["rework", "skillhub-running"],
      ["failed", "skillhub-failed"],
      ["completed", "skillhub-completed"],
      ["cancelled", "skillhub-cancelled"],
    ];
    for (const [status, label] of cases) {
      await f.publisher.publishStatus(makeWork(status), status);
      assert.ok(f.api.issue.labels.includes(label), `${status} maps to ${label}`);
    }
    assert.equal(f.api.issue.state, "opened");
    assert.ok(f.api.calls.every((call) => call.kind !== "closeIssue"));
  } finally {
    f.close();
  }
});

test("final report includes verification, review outcome and every associated MR URL", async () => {
  const f = setup();
  try {
    await f.publisher.publishResult(makeWork("completed"), {
      summary: "CRC optimization complete",
      verification: [
        { name: "unit tests", status: "passed" },
        { name: "build", status: "passed" },
      ],
      reviewOutcome: "approved",
      mergeRequests: [
        "http://gitlab.example.test/firmware/ota/-/merge_requests/12",
        "http://gitlab.example.test/shared/lib/-/merge_requests/4",
      ],
    });
    const note = f.api.notes[0]!.body;
    assert.match(note, /CRC optimization complete/);
    assert.match(note, /unit tests/);
    assert.match(note, /approved/);
    assert.match(note, /merge_requests\/12/);
    assert.match(note, /merge_requests\/4/);
    assert.equal(f.api.issue.state, "opened");
  } finally {
    f.close();
  }
});

test("publishes results when the webhook Issue URL uses a host alias but source scope matches the configured GitLab API", async () => {
  const f = setup();
  try {
    const work = {
      ...makeWork("completed"),
      sourceScope: "http://gitlab.localhost:8929/42",
      sourceUrl: "http://localhost:8929/firmware/ota/issues/1",
    } as WorkItemRecord;
    const aliasApi = {
      ...f.api,
      origin: "http://gitlab.localhost:8929",
    } as unknown as GitLabIssueApi;
    const dir = mkdtempSync(path.join(os.tmpdir(), "gitlab-issue-publisher-alias-"));
    const publisher = new GitLabIssuePublisher(aliasApi, path.join(dir, "outbox.sqlite"));
    try {
      await publisher.publishResult(work, { summary: "CRC optimization complete" });
      assert.equal(f.api.notes.length, 1);
      assert.match(f.api.notes[0]!.body, /CRC optimization complete/);
      assert.ok(f.api.issue.labels.includes("skillhub-completed"));
      assert.ok(f.api.issue.labels.includes("skillhub-run"));
    } finally {
      publisher.close();
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    f.close();
  }
});

test("rejects a WorkItem whose source origin or Issue identity does not match the configured API", async () => {
  const f = setup();
  try {
    await assert.rejects(
      f.publisher.publishStatus({ ...makeWork(), sourceScope: "http://evil.example/42" } as WorkItemRecord, "running"),
      /GITLAB_ISSUE_PUBLISH_SOURCE_MISMATCH/,
    );
  } finally {
    f.close();
  }
});

test("publisher outbox survives process restart and resumes a retryable event", async () => {
  const f = setup();
  let reopened: GitLabIssuePublisher | undefined;
  try {
    f.api.loseNoteResponse();
    await assert.rejects(f.publisher.publishStarted(makeWork(), attempt));
    f.publisher.close();
    reopened = new GitLabIssuePublisher(f.api as unknown as GitLabIssueApi, path.join(f.dir, "outbox.sqlite"));
    await reopened.publishStarted(makeWork(), attempt);
    assert.equal(f.api.notes.length, 1);
    assert.equal(reopened.listOutbox().filter((event) => event.status === "succeeded").length, 2);
  } finally {
    reopened?.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("admin retry replays a failed Outbox event safely after credentials are restored", async () => {
  const f = setup();
  try {
    f.api.failNextGet(new GitLabIssueApiError("authorization", 403));
    await assert.rejects(f.publisher.publishStatus(makeWork("running"), "running"));
    const failed = f.publisher.listOutbox(1)[0]!;
    assert.equal(failed.status, "failed");
    assert.equal(await f.publisher.retryOutboxEvent(failed.eventId), true);
    assert.equal(f.publisher.listOutbox(1)[0]?.status, "succeeded");
    assert.ok(f.api.issue.labels.includes("skillhub-running"));
    assert.equal(await f.publisher.retryOutboxEvent(failed.eventId), false);
  } finally {
    f.close();
  }
});
