import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkPublicationStore } from "../src/expert-platform/work-publication-store.js";
import { WorkChangeRequestStore } from "../src/expert-platform/work-change-request-store.js";
import { WorkspaceDeliveryBatchStore } from "../src/expert-platform/workspace-delivery-batch-store.js";
import { GitLabChangeRequestExecutor } from "../src/expert-platform/gitlab-change-request-executor.js";
import { computeWorkspaceChangeSummary } from "../src/expert-platform/workspace-change-summary.js";

test("four-stage delivery batch gate enforces all members and sequential stage completion (spec §4.2.3)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-closure-gate-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const workStore = new WorkOrchestrationStore(dbPath);
  const pubStore = new WorkPublicationStore(dbPath);
  const crStore = new WorkChangeRequestStore(dbPath);
  const batchStore = new WorkspaceDeliveryBatchStore(dbPath);
  try {
    const work = workStore.createOrReuseWork({
      principalId: "p1",
      scope: "s1",
      title: "Multi-repo 4-stage gate",
      description: "Verify 4-stage batch gate",
      repositoryId: "demo-app",
      idempotencyKey: "idem-multi-repo-4stage",
      sourceType: "gitlab_issue",
      sourceScope: "http://gitlab.example/2",
      sourceRef: "166",
      sourceUrl: "http://gitlab.example/group/demo-app/issues/105",
    });
    const attempt = workStore.createWorkAttempt(
      work.workItemId,
      "p1",
      "s1",
      work.stateRevision,
      {
        reason: "initial",
        expertId: "exp-1",
        deploymentId: "dep-1",
        deploymentConfigVersion: 1,
        dispatchBinding: {
          workspaceExecution: { kind: "ssh-target", targetRef: "demo-ssh" },
        },
      },
    );
    const ws = workStore.ensureWorkspace(work.workItemId, attempt.workAttemptId, {
      repositoryId: "demo-app",
      repositoryUrl: "http://gitlab.example/group/demo-app.git",
      branch: "main",
    });
    assert.equal(ws.ownership, "external");
    assert.equal(ws.cleanupPolicy, "retain");

    const subject = "workspace:" + "a".repeat(64);
    const batch = batchStore.freeze({
      workItemId: work.workItemId,
      workAttemptId: attempt.workAttemptId,
      subjectRevision: subject,
      members: [
        {
          repositoryId: "demo-app",
          targetProject: "group/demo-app",
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: false,
          changeSummary: {
            baseCommit: "1".repeat(40),
            changedFiles: ["meta-app/version.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
            contentRevision: "a".repeat(64),
          },
        },
        {
          repositoryId: "demo-bsp",
          targetProject: "group/demo-bsp",
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: false,
          changeSummary: {
            baseCommit: "2".repeat(40),
            changedFiles: ["meta-board/board.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
            contentRevision: "a".repeat(64),
          },
        },
      ],
    });

    // Stage 0: nothing pushed yet
    let stages = workStore.evaluateFrozenDeliveryBatchStages(work.workItemId, work, attempt.workAttemptId)!;
    assert.equal(stages.publicationSucceeded, false);
    assert.equal(stages.changeRequestCreated, false);
    assert.equal(stages.descriptionSynced, false);
    assert.equal(stages.issueSynced, false);

    // Push only demo-app -> still NOT publicationSucceeded
    const pubApp = pubStore.createOrReusePublication({
      workItemId: work.workItemId,
      workAttemptId: attempt.workAttemptId,
      workspaceId: ws.workspaceId,
      ownerWorkerId: "worker-1",
      sourceSubjectRevision: subject,
      baseCommit: "1".repeat(40),
      repositoryId: "demo-app",
      repositoryIdentityRevision: 1,
      publicationPolicyRevision: 1,
      pushRemoteName: "local",
      branchName: "skillhub/test/a1",
      commitAuthorName: "SkillHub",
      commitAuthorEmail: "bot@example.com",
      commitTimestamp: 1700000000,
      commitMessage: "app",
    });
    pubStore.transitionPublication(pubApp.publicationId, "prepared", {
      commitSha: "c".repeat(40),
      treeSha: "1".repeat(40),
      artifactRef: "art-app",
      pushRefspec: "refs/heads/skillhub/test/a1:refs/heads/skillhub/test/a1",
    });
    pubStore.transitionPublication(pubApp.publicationId, "approved");
    pubStore.transitionPublication(pubApp.publicationId, "pushing");
    pubStore.transitionPublication(pubApp.publicationId, "pushed", {
      commitSha: "c".repeat(40),
      artifactRef: "art-app",
    });
    stages = workStore.evaluateFrozenDeliveryBatchStages(work.workItemId, work, attempt.workAttemptId)!;
    assert.equal(stages.publicationSucceeded, false);

    // Push demo-bsp -> Stage 1 satisfied, Stage 2 still false
    const pubBsp = pubStore.createOrReusePublication({
      workItemId: work.workItemId,
      workAttemptId: attempt.workAttemptId,
      workspaceId: ws.workspaceId,
      ownerWorkerId: "worker-1",
      sourceSubjectRevision: subject,
      baseCommit: "2".repeat(40),
      repositoryId: "demo-bsp",
      repositoryIdentityRevision: 1,
      publicationPolicyRevision: 1,
      pushRemoteName: "local",
      branchName: "skillhub/test/a1",
      commitAuthorName: "SkillHub",
      commitAuthorEmail: "bot@example.com",
      commitTimestamp: 1700000000,
      commitMessage: "bsp",
    });
    pubStore.transitionPublication(pubBsp.publicationId, "prepared", {
      commitSha: "d".repeat(40),
      treeSha: "2".repeat(40),
      artifactRef: "art-bsp",
      pushRefspec: "refs/heads/skillhub/test/a1:refs/heads/skillhub/test/a1",
    });
    pubStore.transitionPublication(pubBsp.publicationId, "approved");
    pubStore.transitionPublication(pubBsp.publicationId, "pushing");
    pubStore.transitionPublication(pubBsp.publicationId, "pushed", {
      commitSha: "d".repeat(40),
      artifactRef: "art-bsp",
    });
    stages = workStore.evaluateFrozenDeliveryBatchStages(work.workItemId, work, attempt.workAttemptId)!;
    assert.equal(stages.publicationSucceeded, true);
    assert.equal(stages.changeRequestCreated, false);

    // Create both MRs -> Stage 2 satisfied, Stage 3 still false
    const now = Date.now();
    const crApp = crStore.createOrReuse({
      workItemId: work.workItemId,
      workAttemptId: attempt.workAttemptId,
      publicationId: pubApp.publicationId,
      ownerWorkerId: "worker-1",
      repositoryIdentity: "demo-app@1",
      repositoryUrl: "http://gitlab.example/group/demo-app.git",
      headBranch: "skillhub/test/a1",
      headCommit: "c".repeat(40),
      baseBranch: "main",
      title: "app mr",
      body: "app body",
      idempotencyKey: "idem-app",
      credentialGrantRef: "cred-1",
    });
    const claimApp = crStore.claimForHubGitLab("http://gitlab.example", "hub", now)!;
    crStore.complete(claimApp, {
      success: true,
      provider: "gitlab",
      externalId: "10",
      url: "http://gitlab.example/group/demo-app/merge_requests/10",
      headCommit: "c".repeat(40),
      baseBranch: "main",
    }, now);

    const crBsp = crStore.createOrReuse({
      workItemId: work.workItemId,
      workAttemptId: attempt.workAttemptId,
      publicationId: pubBsp.publicationId,
      ownerWorkerId: "worker-1",
      repositoryIdentity: "demo-bsp@1",
      repositoryUrl: "http://gitlab.example/group/demo-bsp.git",
      headBranch: "skillhub/test/a1",
      headCommit: "d".repeat(40),
      baseBranch: "main",
      title: "bsp mr",
      body: "bsp body",
      idempotencyKey: "idem-bsp",
      credentialGrantRef: "cred-1",
    });
    const claimBsp = crStore.claimForHubGitLab("http://gitlab.example", "hub", now)!;
    crStore.complete(claimBsp, {
      success: true,
      provider: "gitlab",
      externalId: "11",
      url: "http://gitlab.example/group/demo-bsp/merge_requests/11",
      headCommit: "d".repeat(40),
      baseBranch: "main",
    }, now);

    stages = workStore.evaluateFrozenDeliveryBatchStages(work.workItemId, work, attempt.workAttemptId)!;
    assert.equal(stages.changeRequestCreated, true);
    assert.equal(stages.descriptionSynced, false);

    // Sync descriptions for both -> Stage 3 satisfied, Stage 4 still false for gitlab_issue
    batchStore.upsertDescriptionSync({
      batchId: batch.batchId,
      repositoryId: "demo-app",
      changeRequestId: crApp.changeRequestId,
      changeRequestUrl: "http://gitlab.example/group/demo-app/merge_requests/10",
      desiredDigest: "d1",
      appliedDigest: "d1",
      status: "synced",
      lastError: null,
      updatedAt: now,
    });
    batchStore.upsertDescriptionSync({
      batchId: batch.batchId,
      repositoryId: "demo-bsp",
      changeRequestId: crBsp.changeRequestId,
      changeRequestUrl: "http://gitlab.example/group/demo-bsp/merge_requests/11",
      desiredDigest: "d2",
      appliedDigest: "d2",
      status: "synced",
      lastError: null,
      updatedAt: now,
    });
    stages = workStore.evaluateFrozenDeliveryBatchStages(work.workItemId, work, attempt.workAttemptId)!;
    assert.equal(stages.descriptionSynced, true);
    assert.equal(stages.issueSynced, false);

    // Sync issue comment -> Stage 4 satisfied
    batchStore.upsertIssueSync({
      batchId: batch.batchId,
      commentKey: "evt-1",
      expectedUrls: [
        "http://gitlab.example/group/demo-app/merge_requests/10",
        "http://gitlab.example/group/demo-bsp/merge_requests/11",
      ],
      commentId: "999",
      status: "synced",
      lastError: null,
      updatedAt: now,
    });
    stages = workStore.evaluateFrozenDeliveryBatchStages(work.workItemId, work, attempt.workAttemptId)!;
    assert.equal(stages.issueSynced, true);
  } finally {
    batchStore.close();
    crStore.close();
    pubStore.close();
    workStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GitLabChangeRequestExecutor reconciles expired creating lease against remote MR without duplicating (spec §4.2.2)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-closure-reconcile-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const crStore = new WorkChangeRequestStore(dbPath);
  try {
    const t0 = 1_700_000_000_000;
    const headCommit = "e".repeat(40);
    const cr = crStore.createOrReuse({
      workItemId: "00000000-0000-0000-0000-000000000001",
      workAttemptId: "00000000-0000-0000-0000-000000000002",
      publicationId: "00000000-0000-0000-0000-000000000003",
      ownerWorkerId: "worker-1",
      repositoryIdentity: "demo-app@1",
      repositoryUrl: "http://gitlab.example/group/demo-app.git",
      headBranch: "skillhub/test/a1",
      headCommit,
      baseBranch: "main",
      title: "Lost response MR",
      body: "Body",
      idempotencyKey: "idem-lost-resp",
      credentialGrantRef: "cred-1",
    }, t0);
    // Simulate Hub claiming `creating` lease, crashing/losing response, and lease expiring
    const claimed = crStore.claimForHubGitLab("http://gitlab.example", "hub", t0, 1_000);
    assert.ok(claimed);

    let postCalled = false;
    const executor = new GitLabChangeRequestExecutor(crStore, {
      instanceOrigin: "http://gitlab.example",
      apiToken: "test-token",
      fetchImpl: async (url, init) => {
        if (init?.method === "POST") {
          postCalled = true;
          throw new Error("SHOULD_NOT_CREATE_DUPLICATE_MR");
        }
        assert.match(String(url), /\/api\/v4\/projects\/group%2Fdemo-app\/merge_requests\?/);
        return new Response(
          JSON.stringify([
            {
              iid: 42,
              sha: headCommit,
              state: "opened",
              source_branch: "skillhub/test/a1",
              target_branch: "main",
              web_url: "http://gitlab.example/group/demo-app/merge_requests/42",
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const handled = await executor.reconcileUnknownOnce(t0 + 5_000);
    assert.equal(handled, true);
    assert.equal(postCalled, false);
    const updated = crStore.get(cr.changeRequestId);
    assert.equal(updated.state, "created");
    assert.equal(updated.externalId, "42");
    assert.equal(updated.url, "http://gitlab.example/group/demo-app/merge_requests/42");
  } finally {
    crStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("computeWorkspaceChangeSummary skips nested Git repo and handles regular files without throwing on empty dir", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-closure-summary-"));
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    writeFileSync(path.join(dir, "a.txt"), "hello\n");
    execFileSync("git", ["add", "a.txt"], { cwd: dir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    // Create an unignored nested git repo
    const nested = path.join(dir, "vendor");
    mkdirSync(nested);
    execFileSync("git", ["init", "-b", "main"], { cwd: nested });
    writeFileSync(path.join(nested, "v.c"), "int v = 1;\n");
    // Modify a tracked file
    writeFileSync(path.join(dir, "a.txt"), "hello world\n");

    const summary = await computeWorkspaceChangeSummary(dir, baseCommit);
    assert.deepEqual(summary.changedFiles, ["a.txt"]);
    assert.deepEqual(summary.addedFiles, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
