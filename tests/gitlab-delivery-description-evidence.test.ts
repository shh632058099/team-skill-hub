import assert from "node:assert/strict";
import { test } from "node:test";
import { GitLabChangeRequestExecutor } from "../src/expert-platform/gitlab-change-request-executor.js";

const subjectRevision = `workspace:${"a".repeat(64)}`;
const batch = {
  batchId: "batch-current",
  workItemId: "work-1",
  workAttemptId: "attempt-current",
  subjectRevision,
  members: [
    {
      repositoryId: "repo-1",
      targetProject: "https://gitlab.example.test/group/project.git",
      targetBranch: "main",
      policyRevision: 1,
      approvalRequired: false,
      changeSummary: {
        baseCommit: "b".repeat(40),
        changedFiles: ["src/a.ts"],
        addedFiles: [],
        deletedFiles: [],
        diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
        contentRevision: "a".repeat(64),
      },
    },
  ],
};

function executorFor(workStore: Record<string, unknown>, descriptionResult: { value: string }) {
  const syncRows: Array<Record<string, unknown>> = [];
  return new GitLabChangeRequestExecutor({} as never, {
    instanceOrigin: "https://gitlab.example.test",
    apiToken: "token",
    deliveryBatches: {
      get: () => batch,
      getLatestForWork: () => batch,
      listDescriptionSyncs: () => syncRows,
      upsertDescriptionSync: (row: Record<string, unknown>) => {
        syncRows.push(row);
      },
    } as never,
    publications: {
      listPublications: () => [
        {
          publicationId: "pub-1",
          workAttemptId: "attempt-current",
          repositoryId: "repo-1",
          sourceSubjectRevision: subjectRevision,
        },
      ],
    } as never,
    changeRequests: {
      listForWork: () => [
        {
          changeRequestId: "cr-1",
          publicationId: "pub-1",
          state: "created",
          url: "https://gitlab.example.test/group/project/-/merge_requests/1",
        },
      ],
    } as never,
    workStore: workStore as never,
    fetchImpl: (async (_url, init) => {
      if (init?.method === "PUT") {
        descriptionResult.value = JSON.parse(String(init.body)).description;
      }
      return new Response(JSON.stringify({ description: descriptionResult.value }), { status: 200 });
    }) as typeof fetch,
  });
}

test("GitLab delivery descriptions exclude stale evidence and do not claim missing checks passed", async () => {
  const descriptionResult = { value: "Initial" };
  const executor = executorFor(
    {
      listEvidence: () => [
        {
          type: "build",
          status: "passed",
          source: "agent_reported",
          summary: "agent report",
          workAttemptId: "attempt-current",
          subjectRevision,
          stale: false,
        },
        {
          type: "build",
          status: "passed",
          summary: "old attempt build",
          workAttemptId: "attempt-old",
          subjectRevision,
          stale: false,
        },
        {
          type: "unit_test",
          status: "passed",
          summary: "old subject tests",
          workAttemptId: "attempt-current",
          subjectRevision: `workspace:${"c".repeat(64)}`,
          stale: false,
        },
      ],
      getDagContext: () => ({ evidence: [{ evidenceId: "stale-dag", stale: true }] }),
      listDagEvidence: () => [
        { evidenceId: "stale-dag", type: "build", passed: true, subjectRevision, sourceExecutionId: "execution" },
      ],
      listDagExecutions: () => [{ nodeExecutionId: "execution", createdDagRevision: 1 }],
      getDagRevision: () => ({ attemptId: "attempt-current" }),
      listReviewDecisions: () => [],
      listWorkspaces: () => [],
    },
    descriptionResult,
  );

  assert.equal(await executor.syncDeliveryBatchDescriptionsIfReady("work-1", "attempt-current"), true);
  assert.match(descriptionResult.value, /Build evidence not provided/);
  assert.match(descriptionResult.value, /Test evidence not provided/);
  assert.match(descriptionResult.value, /Review evidence not provided/);
  assert.doesNotMatch(descriptionResult.value, /passed|old attempt build|old subject tests/i);
});
