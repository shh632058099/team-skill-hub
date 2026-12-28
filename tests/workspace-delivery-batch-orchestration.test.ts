import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { GitLabIssueLifecycleSync } from "../src/expert-platform/gitlab-issue-lifecycle-sync.js";
import type { GitLabIssuePublisher } from "../src/expert-platform/gitlab-issue-publisher.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkChangeRequestStore } from "../src/expert-platform/work-change-request-store.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkOrchestrator } from "../src/expert-platform/work-orchestrator.js";
import { WorkPublicationStore } from "../src/expert-platform/work-publication-store.js";
import { WorkspaceDeliveryBatchStore } from "../src/expert-platform/workspace-delivery-batch-store.js";

function submitLegacy(
  orchestrator: WorkOrchestrator,
  dbPath: string,
  input: Parameters<WorkOrchestrator["stageWork"]>[0],
) {
  const staged = orchestrator.stageWork(input, 1000);
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("UPDATE work_items SET orchestration_engine='legacy-single-node' WHERE work_item_id=?").run(
      staged.work.workItemId,
    );
  } finally {
    db.close();
  }
  return orchestrator.reconcileWork(staged.work.workItemId, input.principalId, input.scope, 1000);
}

test("WorkOrchestrator gates multi-repo publication on frozen delivery batch and evaluates four-stage completion", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "batch-orch-"));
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
    };
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDeployment({
      id: "multi-deploy",
      expertId: "ota",
      repositoryIds: ["repo-a", "repo-b", "repo-c"],
      repositories: [
        { id: "repo-a", url: "https://gitlab.example/group/repo-a.git", branch: "main", publicationPolicy: policy },
        { id: "repo-b", url: "https://gitlab.example/group/repo-b.git", branch: "main", publicationPolicy: policy },
        { id: "repo-c", url: "https://gitlab.example/group/repo-c.git", branch: "main", publicationPolicy: policy },
      ],
      workspaceRepositories: [
        { repositoryId: "repo-a", repositoryPath: ".", editablePaths: ["meta-app"] },
        { repositoryId: "repo-b", repositoryPath: "bsp", editablePaths: ["meta-board"] },
        { repositoryId: "repo-c", repositoryPath: "meta-common", editablePaths: ["."] },
      ],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "model",
          baseUrl: "https://router.example/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });

    const submitted = submitLegacy(orchestrator, dbPath, {
      principalId: "alice",
      scope: "team-a",
      sourceType: "gitlab_issue",
      sourceRef: "75",
      sourceScope: "https://gitlab.example/2",
      idempotencyKey: "batch-gate-test",
      title: "Update A and B",
      description: "Update version and board",
      expertId: "ota",
      repositoryId: "repo-a",
      workspaceMutationAuthorization: "allowed",
      deploymentId: "multi-deploy",
    });
    const attempt = submitted.attempts[0]!;
    const ws = work.getWorkspace(attempt.workspaceId!);
    work.assignWorkspaceOwner(ws.workspaceId, "worker-a", "/srv/workspaces/" + ws.workspaceKey, 1100, "a".repeat(40));
    const claim = tasks.claim("worker-a", 1000, 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
      supportedTaskSchemaVersions: [1, 2, 3],
    })!;
    tasks.complete(claim, "changed", 2000, { commitSha: "a".repeat(40) }, undefined, {
      baseCommit: "a".repeat(40),
      changedFiles: ["bsp/meta-board/board.c", "meta-app/version.c"],
      addedFiles: [],
      deletedFiles: [],
      diffStat: { filesChanged: 2, insertions: 2, deletions: 2 },
      contentRevision: "9".repeat(64),
    });

    const compositeSubject = "workspace:" + "c".repeat(64);

    // Before freezing a batch: publication is blocked
    assert.throws(
      () =>
        orchestrator.ensurePublication(submitted.work.workItemId, "alice", "team-a", 2100, {
          resourceKey: "repo:repo-a",
          repositoryId: "repo-a",
          subjectRevision: compositeSubject,
        }),
      /PUBLICATION_SOURCE_STALE/,
    );

    // Freeze batch with only changed repos [repo-a, repo-b] (repo-c unchanged)
    const frozen = orchestrator.freezeDeliveryBatch({
      workItemId: submitted.work.workItemId,
      workAttemptId: attempt.workAttemptId,
      subjectRevision: compositeSubject,
      members: [
        {
          repositoryId: "repo-a",
          targetProject: "group/repo-a",
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: false,
          changeSummary: {
            baseCommit: "a".repeat(40),
            changedFiles: ["meta-app/version.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
            contentRevision: "1".repeat(64),
          },
        },
        {
          repositoryId: "repo-b",
          targetProject: "group/repo-b",
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: false,
          changeSummary: {
            baseCommit: "b".repeat(40),
            changedFiles: ["meta-board/board.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
            contentRevision: "2".repeat(64),
          },
        },
      ],
    });

    // Unchanged repo-c is still rejected
    assert.throws(
      () =>
        orchestrator.ensurePublication(submitted.work.workItemId, "alice", "team-a", 2300, {
          resourceKey: "repo:repo-c",
          repositoryId: "repo-c",
          subjectRevision: compositeSubject,
        }),
      /PUBLICATION_SOURCE_STALE/,
    );

    // Expected members repo-a and repo-b succeed
    const pubA = orchestrator.ensurePublication(submitted.work.workItemId, "alice", "team-a", 2300, {
      resourceKey: "repo:repo-a",
      repositoryId: "repo-a",
      subjectRevision: compositeSubject,
    });
    const pubB = orchestrator.ensurePublication(submitted.work.workItemId, "alice", "team-a", 2310, {
      resourceKey: "repo:repo-b",
      repositoryId: "repo-b",
      subjectRevision: compositeSubject,
    });
    assert.equal(pubA.repositoryId, "repo-a");
    assert.equal(pubB.repositoryId, "repo-b");

    // Four-stage evaluation blocks completion while repo-b is missing
    const partial = orchestrator.evaluateMultiRepoDeliveryBatch({
      workAttemptId: attempt.workAttemptId,
      issueRequired: true,
      members: [
        {
          batchId: frozen.batchId,
          workAttemptId: attempt.workAttemptId,
          subjectRevision: compositeSubject,
          repositoryId: "repo-a",
          targetProject: "group/repo-a",
          targetBranch: "main",
          policyRevision: 1,
          publicationId: pubA.publicationId,
          approvalSatisfied: true,
          pushedCommit: "a".repeat(40),
          verifiedRemoteCommit: "a".repeat(40),
          changeRequestId: "cr-a",
          changeRequestVerified: true,
          descriptionSynced: true,
        },
      ],
    });
    assert.equal(partial.publicationSucceeded, false);
    assert.equal(partial.complete, false);

    const complete = orchestrator.evaluateMultiRepoDeliveryBatch({
      workAttemptId: attempt.workAttemptId,
      issueRequired: true,
      issueEvidence: {
        batchId: frozen.batchId,
        workAttemptId: attempt.workAttemptId,
        subjectRevision: compositeSubject,
        verified: true,
      },
      members: [
        {
          batchId: frozen.batchId,
          workAttemptId: attempt.workAttemptId,
          subjectRevision: compositeSubject,
          repositoryId: "repo-a",
          targetProject: "group/repo-a",
          targetBranch: "main",
          policyRevision: 1,
          publicationId: pubA.publicationId,
          approvalSatisfied: true,
          pushedCommit: "a".repeat(40),
          verifiedRemoteCommit: "a".repeat(40),
          changeRequestId: "cr-a",
          changeRequestVerified: true,
          descriptionSynced: true,
        },
        {
          batchId: frozen.batchId,
          workAttemptId: attempt.workAttemptId,
          subjectRevision: compositeSubject,
          repositoryId: "repo-b",
          targetProject: "group/repo-b",
          targetBranch: "main",
          policyRevision: 1,
          publicationId: pubB.publicationId,
          approvalSatisfied: true,
          pushedCommit: "b".repeat(40),
          verifiedRemoteCommit: "b".repeat(40),
          changeRequestId: "cr-b",
          changeRequestVerified: true,
          descriptionSynced: true,
        },
      ],
    });
    assert.equal(complete.publicationSucceeded, true);
    assert.equal(complete.changeRequestCreated, true);
    assert.equal(complete.descriptionSynced, true);
    assert.equal(complete.issueSynced, true);
    assert.equal(complete.complete, true);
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

test("GitLabIssueLifecycleSync posts non-terminal batch delivery comment after description sync and avoids duplicate on completed", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "batch-sync-"));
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
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDeployment({
      id: "single-deploy",
      expertId: "ota",
      repositoryIds: ["repo-a"],
      repositories: [{ id: "repo-a", url: "https://gitlab.example/group/repo-a.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "model",
          baseUrl: "https://router.example/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
    const submitted = submitLegacy(orchestrator, dbPath, {
      principalId: "alice",
      scope: "team-a",
      sourceType: "gitlab_issue",
      sourceRef: "75",
      sourceScope: "https://gitlab.example/2",
      idempotencyKey: "issue-sync-non-terminal",
      title: "Multi-repo delivery",
      description: "Update A and B",
      expertId: "ota",
      repositoryId: "repo-a",
      deploymentId: "single-deploy",
    });
    const attempt = submitted.attempts[0]!;
    const frozen = deliveryBatches.freeze({
      workItemId: submitted.work.workItemId,
      workAttemptId: attempt.workAttemptId,
      subjectRevision: "workspace:" + "d".repeat(64),
      members: [
        {
          repositoryId: "repo-a",
          targetProject: "group/repo-a",
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: false,
          changeSummary: {
            baseCommit: "a".repeat(40),
            changedFiles: ["meta-app/version.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
            contentRevision: "1".repeat(64),
          },
        },
      ],
    });
    deliveryBatches.upsertDescriptionSync({
      batchId: frozen.batchId,
      repositoryId: "repo-a",
      changeRequestId: "cr-a",
      changeRequestUrl: "https://gitlab.example/group/repo-a/-/merge_requests/15",
      desiredDigest: "e".repeat(64),
      appliedDigest: "e".repeat(64),
      status: "synced",
      lastError: null,
      updatedAt: 110,
    });

    const comments: Array<{ id: string; body: string }> = [];
    let publishResultCalls = 0;
    const publisher = {
      publishStatus: async () => {},
      publishStarted: async () => {},
      publishResult: async () => {
        publishResultCalls++;
      },
    } as unknown as GitLabIssuePublisher;

    const sync = new GitLabIssueLifecycleSync(
      work,
      changeRequests,
      orchestrator,
      {
        enabled: true,
        instanceUrl: "https://gitlab.example",
        webhookToken: "secret",
        warnings: [],
        toPublicConfig: () => ({ enabled: true, instanceUrl: "https://gitlab.example", webhookTokenConfigured: true, projects: [], warnings: [] }),
        projects: [
          {
            instanceUrl: "https://gitlab.example",
            apiToken: "token",
            mapping: {
              projectId: 2,
              principalId: "alice",
              scope: "team-a",
              expertId: "ota",
              deploymentId: "single-deploy",
              repositoryId: "repo-a",
              triggerLabel: "skillhub-run",
            },
          },
        ],
      },
      new Map([[2, publisher]]),
      deliveryBatches,
      () => ({
        findCommentByMarker: async (marker) => comments.filter((c) => c.body.includes(marker)),
        createComment: async (body) => {
          const item = { id: `note-${comments.length + 1}`, body };
          comments.push(item);
          return { id: item.id };
        },
        readComment: async (id) => comments.find((c) => c.id === id)!,
      }),
    );

    await sync.syncRecent();
    assert.equal(comments.length, 1);
    assert.equal(deliveryBatches.getIssueSync(frozen.batchId)?.status, "synced");
    assert.equal(publishResultCalls, 0);

    // Second sync while still non-terminal does not post a duplicate comment
    await sync.syncRecent();
    assert.equal(comments.length, 1);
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
