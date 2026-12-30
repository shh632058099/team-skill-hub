import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { GitLabChangeRequestProvider } from "../src/expert-platform/git-change-request-provider.js";
import { GitLabChangeRequestExecutor } from "../src/expert-platform/gitlab-change-request-executor.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkChangeRequestStore } from "../src/expert-platform/work-change-request-store.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkOrchestrator } from "../src/expert-platform/work-orchestrator.js";
import { WorkPublicationStore } from "../src/expert-platform/work-publication-store.js";
import { WorkspaceDeliveryBatchStore } from "../src/expert-platform/workspace-delivery-batch-store.js";
import { managedRegionMarkers } from "../src/expert-platform/workspace-delivery-description.js";
import { syncBatchDescriptions } from "../src/expert-platform/workspace-delivery-coordinator.js";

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

test("initial MR POST already embeds frozen batch markers and verified joint build/test/review evidence (§4.2.2) and later sync preserves human remarks", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "initial-mr-evidence-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const experts = new ExpertStore(dbPath);
  const tasks = new ExpertTaskStore(dbPath);
  const work = new WorkOrchestrationStore(dbPath);
  const publications = new WorkPublicationStore(dbPath);
  const changeRequests = new WorkChangeRequestStore(dbPath);
  const deliveryBatches = new WorkspaceDeliveryBatchStore(dbPath);
  const dispatch = new ExpertDispatchService(experts, tasks);
  const orchestrator = new WorkOrchestrator(work, tasks, dispatch, () => true, publications, changeRequests, deliveryBatches);

  try {
    const policy = {
      version: 1,
      permissions: ["prepare-commit", "push-work-branch", "create-change-request"] as Array<
        "prepare-commit" | "push-work-branch" | "create-change-request"
      >,
      branchPrefix: "skillhub/work/",
      protectedBranches: ["main"],
      allowedPushRemote: "local",
      allowForcePush: false as const,
      allowDeleteRef: false as const,
      credentialRef: "gitlab-e2e",
    };
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDeployment({
      id: "multi-deploy",
      expertId: "ota",
      repositoryIds: ["repo-a", "repo-b"],
      repositories: [
        { id: "repo-a", url: "https://gitlab.example.test/group/repo-a.git", branch: "main", provider: "gitlab", credentialRef: "gitlab-e2e", publicationPolicy: policy },
        { id: "repo-b", url: "https://gitlab.example.test/group/repo-b.git", branch: "main", provider: "gitlab", credentialRef: "gitlab-e2e", publicationPolicy: policy },
      ],
      workspaceRepositories: [
        { repositoryId: "repo-a", repositoryPath: ".", editablePaths: ["meta-app"] },
        { repositoryId: "repo-b", repositoryPath: "bsp", editablePaths: ["meta-board"] },
      ],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: { providerId: "router", model: "model", baseUrl: "https://router.example/v1", wireApi: "responses", allowedEnvNames: ["OPENAI_API_KEY"] },
      },
    });

    const staged = orchestrator.stageWork(
      {
        principalId: "alice",
        scope: "team-a",
        sourceType: "gitlab_issue",
        sourceRef: "88",
        sourceScope: "https://gitlab.example.test/2",
        idempotencyKey: "initial-mr-body-evidence",
        title: "Joint build evidence on initial MR POST",
        description: "Update repo-a and repo-b",
        expertId: "ota",
        repositoryId: "repo-a",
        workspaceMutationAuthorization: "allowed",
        deploymentId: "multi-deploy",
      },
      1000,
    );
    const workItemId = staged.work.workItemId;
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE work_items SET orchestration_engine='legacy-single-node' WHERE work_item_id=?").run(workItemId);
    } finally {
      db.close();
    }
    const reconciled = orchestrator.reconcileWork(workItemId, "alice", "team-a", 1100);
    const attempt = reconciled.attempts[0]!;
    const ws = work.getWorkspace(attempt.workspaceId!);
    work.assignWorkspaceOwner(ws.workspaceId, "worker", "/srv/workspaces/" + ws.workspaceKey, 1150, "a".repeat(40));
    const taskClaim = tasks.claim("worker", 1160, 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
      supportedTaskSchemaVersions: [1, 2, 3],
    })!;
    tasks.complete(taskClaim, "changed", 1180, { commitSha: "a".repeat(40) }, undefined, {
      baseCommit: "a".repeat(40),
      changedFiles: ["bsp/meta-board/board.c", "meta-app/version.c"],
      addedFiles: [],
      deletedFiles: [],
      diffStat: { filesChanged: 2, insertions: 4, deletions: 2 },
      contentRevision: "9".repeat(64),
    });

    const compositeSubject = "workspace:" + "e".repeat(64);
    work.setCurrentSubjectRevision(workItemId, "alice", "team-a", reconciled.work.stateRevision, compositeSubject);
    work.recordEvidence(
      workItemId,
      "alice",
      "team-a",
      {
        workAttemptId: attempt.workAttemptId,
        type: "build",
        status: "passed",
        source: "worker_verified",
        summary: "make all succeeded",
        subjectRevision: compositeSubject,
      },
      1200,
    );
    work.recordEvidence(
      workItemId,
      "alice",
      "team-a",
      {
        workAttemptId: attempt.workAttemptId,
        type: "unit_test",
        status: "passed",
        source: "worker_verified",
        summary: "check-output.sh passed",
        subjectRevision: compositeSubject,
      },
      1210,
    );

    const frozen = deliveryBatches.freeze({
      workItemId,
      workAttemptId: attempt.workAttemptId,
      subjectRevision: compositeSubject,
      members: [
        {
          repositoryId: "repo-a",
          targetProject: "https://gitlab.example.test/group/repo-a.git",
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: false,
          changeSummary: {
            baseCommit: "a".repeat(40),
            changedFiles: ["meta-app/version.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 2, deletions: 1 },
            contentRevision: "1".repeat(64),
          },
        },
        {
          repositoryId: "repo-b",
          targetProject: "https://gitlab.example.test/group/repo-b.git",
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: false,
          changeSummary: {
            baseCommit: "b".repeat(40),
            changedFiles: ["meta-board/board.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 2, deletions: 1 },
            contentRevision: "2".repeat(64),
          },
        },
      ],
    });

    const commitA = "1".repeat(40);
    const pubA = orchestrator.ensurePublication(workItemId, "alice", "team-a", 1250, {
      resourceKey: "repo:repo-a",
      repositoryId: "repo-a",
      subjectRevision: compositeSubject,
    });
    publications.transitionPublication(pubA.publicationId, "prepared", {
      commitSha: commitA,
      treeSha: "d".repeat(40),
      artifactRef: "ref-a",
      pushRefspec: `${commitA}:refs/heads/${pubA.branchName}`,
    });
    publications.transitionPublication(pubA.publicationId, "approved");
    publications.transitionPublication(pubA.publicationId, "pushing");
    publications.transitionPublication(pubA.publicationId, "pushed");

    const reviewWork = work.getWork(workItemId, "alice", "team-a");
    work.submitReviewDecision(workItemId, "alice", "team-a", {
      expectedRevision: reviewWork.stateRevision,
      subjectRevision: compositeSubject,
      decision: "accepted",
      reason: "Cross-repository review accepted",
    }, 1220);

    // 1) Request created by WorkOrchestrator must already freeze joint evidence + batch markers into body
    const crA = orchestrator.ensureChangeRequest(workItemId, "alice", "team-a", 1300, {
      resourceKey: "repo:repo-a",
      repositoryId: "repo-a",
      subjectRevision: compositeSubject,
    });
    const { start, end } = managedRegionMarkers(frozen.batchId);
    assert.equal(crA.body.split(start).length, 2);
    assert.equal(crA.body.split(end).length, 2);
    assert.match(crA.body, /make all succeeded/);
    assert.match(crA.body, /check-output\.sh passed/);
    assert.match(crA.body, /meta-app|repo-a/);

    // Simulate an edit made after the initial POST but before cross-link synchronization.
    const durableRequest = changeRequests.get(crA.changeRequestId);
    const frozenBlock = durableRequest.body.slice(durableRequest.body.indexOf(start), durableRequest.body.indexOf(end) + end.length);
    let remoteDescription = `${durableRequest.body}\nHuman note outside the managed region.\n`;
    remoteDescription = remoteDescription.replace(frozenBlock, frozenBlock.replace("make all succeeded", "human-edited build"));
    const rendered = { managedBlock: crA.body.slice(crA.body.indexOf(start), crA.body.indexOf(end) + end.length) };
    let putCount = 0;
    const syncResult = await syncBatchDescriptions({
      store: deliveryBatches,
      batch: { ...frozen, members: [frozen.members[0]!] },
      targets: [{
        repositoryId: "repo-a",
        changeRequestId: crA.changeRequestId,
        changeRequestUrl: "https://gitlab.example.test/group/repo-a/-/merge_requests/42",
        managedBlock: rendered.managedBlock,
        desiredDigest: (await import("../src/expert-platform/workspace-delivery-description.js")).digestManagedRegion(rendered.managedBlock),
        frozenManagedBlock: frozenBlock,
      }],
      adapter: {
        readDescription: async () => remoteDescription,
        updateDescription: async (_target, description) => { putCount += 1; remoteDescription = description; },
      },
    });
    assert.equal(syncResult.allSynced, false);
    assert.equal(putCount, 0);
    assert.match(remoteDescription, /human-edited build/);
    assert.match(remoteDescription, /Human note outside the managed region/);
    assert.equal(deliveryBatches.listDescriptionSyncs(frozen.batchId).find((row) => row.repositoryId === "repo-a")?.status, "conflict");

    remoteDescription = `${durableRequest.body}\nHuman note outside the managed region.\n`;
    const cleanStore = new WorkspaceDeliveryBatchStore(":memory:");
    const initialSync = await syncBatchDescriptions({
      store: cleanStore,
      batch: { ...frozen, members: [frozen.members[0]!] },
      targets: [{
        repositoryId: "repo-a",
        changeRequestId: crA.changeRequestId,
        changeRequestUrl: "https://gitlab.example.test/group/repo-a/-/merge_requests/42",
        managedBlock: rendered.managedBlock,
        desiredDigest: (await import("../src/expert-platform/workspace-delivery-description.js")).digestManagedRegion(rendered.managedBlock),
        frozenManagedBlock: frozenBlock,
      }],
      adapter: {
        readDescription: async () => remoteDescription,
        updateDescription: async (_target, description) => { putCount += 1; remoteDescription = description; },
      },
    });
    assert.equal(initialSync.allSynced, true);
    assert.match(remoteDescription, /Human note outside the managed region/);
    const putCountAfterFirstSync = putCount;
    const retrySync = await syncBatchDescriptions({
      store: cleanStore,
      batch: { ...frozen, members: [frozen.members[0]!] },
      targets: [{
        repositoryId: "repo-a",
        changeRequestId: crA.changeRequestId,
        changeRequestUrl: "https://gitlab.example.test/group/repo-a/-/merge_requests/42",
        managedBlock: rendered.managedBlock,
        desiredDigest: (await import("../src/expert-platform/workspace-delivery-description.js")).digestManagedRegion(rendered.managedBlock),
        frozenManagedBlock: frozenBlock,
      }],
      adapter: {
        readDescription: async () => remoteDescription,
        updateDescription: async (_target, description) => { putCount += 1; remoteDescription = description; },
      },
    });
    assert.equal(retrySync.allSynced, true);
    assert.equal(putCount, putCountAfterFirstSync, "successful retry must not issue another PUT");
    cleanStore.close();

    remoteDescription = `${durableRequest.body}\nHuman note outside the managed region.\n`.replace(frozenBlock, "");
    const deletionStore = new WorkspaceDeliveryBatchStore(":memory:");
    const deletedMarkers = await syncBatchDescriptions({
      store: deletionStore,
      batch: { ...frozen, members: [frozen.members[0]!] },
      targets: [{
        repositoryId: "repo-a",
        changeRequestId: crA.changeRequestId,
        changeRequestUrl: "https://gitlab.example.test/group/repo-a/-/merge_requests/42",
        managedBlock: rendered.managedBlock,
        desiredDigest: (await import("../src/expert-platform/workspace-delivery-description.js")).digestManagedRegion(rendered.managedBlock),
        frozenManagedBlock: frozenBlock,
      }],
      adapter: {
        readDescription: async () => remoteDescription,
        updateDescription: async () => { putCount += 1; },
      },
    });
    assert.equal(deletedMarkers.allSynced, false);
    assert.equal(deletionStore.listDescriptionSyncs(frozen.batchId)[0]?.status, "conflict");
    assert.match(remoteDescription, /Human note outside the managed region/);
    deletionStore.close();

    // 2) Initial POST /merge_requests via GitLabChangeRequestProvider sends the frozen evidence without duplicating markers
    let postedDescription = "";
    const provider = new GitLabChangeRequestProvider(
      "https://gitlab.example.test/group/repo-a.git",
      "token",
      (async (_url, init) => {
        const payload = JSON.parse(String(init?.body ?? "{}"));
        postedDescription = payload.description;
        return new Response(
          JSON.stringify({
            iid: 42,
            web_url: "https://gitlab.example.test/group/repo-a/-/merge_requests/42",
            state: "opened",
            source_branch: payload.source_branch,
            target_branch: payload.target_branch,
            sha: commitA,
            description: payload.description,
          }),
          { status: 201 },
        );
      }) as typeof fetch,
    );
    const created = await provider.create(
      {
        repositoryIdentity: crA.repositoryIdentity,
        headBranch: crA.headBranch,
        headCommit: crA.headCommit,
        baseBranch: crA.baseBranch,
        title: crA.title,
        body: crA.body,
        idempotencyKey: crA.idempotencyKey,
        credentialGrantRef: crA.credentialGrantRef,
      },
      frozen.batchId,
    );
    assert.equal(created.externalId, "42");
    assert.equal(postedDescription.split(start).length, 2, "must not duplicate batch start marker");
    assert.equal(postedDescription.split(end).length, 2, "must not duplicate batch end marker");
    assert.match(postedDescription, /make all succeeded/);
    assert.match(postedDescription, /check-output\.sh passed/);
    assert.match(postedDescription, /Shared cross-repository review accepted/);
  } finally {
    deliveryBatches.close();
    changeRequests.close();
    publications.close();
    work.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
