import assert from "node:assert/strict";
import test from "node:test";
import { GitLabIssueApi, GitLabIssueApiError } from "../src/expert-platform/gitlab-issue-api.js";

function response(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(body === null ? null : JSON.stringify(body), { status, headers });
}

const issue = {
  id: 42001,
  iid: 1,
  project_id: 42,
  title: "OTA CRC",
  description: "Improve CRC",
  state: "opened",
  web_url: "http://gitlab.example.test/firmware/ota/issues/1",
  updated_at: "2019-05-01T10:00:00Z",
  labels: ["skillhub-run"],
};

test("GET Issue uses numeric project ID and PRIVATE-TOKEN header", async () => {
  let seenUrl = "";
  let seenToken = "";
  const api = new GitLabIssueApi({
    origin: "http://gitlab.example.test/",
    token: "secret",
    fetchImpl: async (url, init) => {
      seenUrl = String(url);
      seenToken = new Headers(init?.headers).get("PRIVATE-TOKEN") ?? "";
      return response(200, issue);
    },
  });
  assert.equal((await api.getIssue(42, 1)).id, 42001);
  assert.equal(seenUrl, "http://gitlab.example.test/api/v4/projects/42/issues/1");
  assert.equal(seenToken, "secret");
});

test("creates Notes and updates full label set using Issue API endpoints", async () => {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  const api = new GitLabIssueApi({
    origin: "http://gitlab.example.test",
    token: "secret",
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? "GET", body: String(init?.body ?? "") });
      return response(200, init?.method === "POST" ? { id: 5, body: "note" } : issue);
    },
  });
  await api.createNote(42, 1, "note");
  await api.updateLabels(42, 1, ["bug", "skillhub-running"]);
  assert.equal(calls[0]?.url, "http://gitlab.example.test/api/v4/projects/42/issues/1/notes");
  assert.equal(JSON.parse(calls[0]!.body).body, "note");
  assert.equal(calls[1]?.method, "PUT");
  assert.equal(JSON.parse(calls[1]!.body).labels, "bug,skillhub-running");
});

test("rejects invalid origin, IDs, and malformed response payloads", async () => {
  assert.throws(
    () => new GitLabIssueApi({ origin: "http://user:pass@gitlab.example.test/path", token: "secret" }),
    /GITLAB_ISSUE_API_INVALID_ORIGIN/,
  );
  const api = new GitLabIssueApi({
    origin: "http://gitlab.example.test",
    token: "secret",
    fetchImpl: async () => response(200, { id: 1 }),
  });
  await assert.rejects(api.getIssue(0, 1), /GITLAB_ISSUE_API_INVALID_ID/);
  await assert.rejects(
    api.getIssue(42, 1),
    (error: unknown) => error instanceof GitLabIssueApiError && error.kind === "invalid_response",
  );
});

test("classifies authorization, not-found, rate-limit, server, and timeout failures", async () => {
  for (const [status, kind] of [
    [401, "authorization"],
    [403, "authorization"],
    [404, "not_found"],
    [429, "retryable"],
    [503, "retryable"],
  ] as const) {
    const api = new GitLabIssueApi({
      origin: "http://gitlab.example.test",
      token: "secret",
      fetchImpl: async () => response(status, { message: "failed" }),
    });
    await assert.rejects(
      api.getIssue(42, 1),
      (error: unknown) => error instanceof GitLabIssueApiError && error.kind === kind && error.status === status,
    );
  }
  const timeoutApi = new GitLabIssueApi({
    origin: "http://gitlab.example.test",
    token: "secret",
    timeoutMs: 5,
    fetchImpl: async (_url, init) =>
      await new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
      ),
  });
  await assert.rejects(
    timeoutApi.getIssue(42, 1),
    (error: unknown) => error instanceof GitLabIssueApiError && error.kind === "retryable",
  );
});

test("lists Notes with pagination for marker reconciliation", async () => {
  const urls: string[] = [];
  const api = new GitLabIssueApi({
    origin: "http://gitlab.example.test",
    token: "secret",
    fetchImpl: async (url) => {
      urls.push(String(url));
      return response(200, [{ id: urls.length, body: "note", system: false }]);
    },
  });
  const notes = await api.listNotes(42, 1);
  assert.equal(notes.length, 1);
  assert.match(urls[0]!, /per_page=100&page=1/);
});
