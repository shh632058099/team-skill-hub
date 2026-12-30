import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkPublicationStore } from "../src/expert-platform/work-publication-store.js";
import { WorkChangeRequestStore } from "../src/expert-platform/work-change-request-store.js";
import { WorkspaceDeliveryBatchStore } from "../src/expert-platform/workspace-delivery-batch-store.js";
import { GitLabChangeRequestExecutor } from "../src/expert-platform/gitlab-change-request-executor.js";
import { computeWorkspaceChangeSummary } from "../src/expert-platform/workspace-change-summary.js";
import { WorkspaceRecoveryArtifactStore } from "../src/expert-platform/workspace-recovery-artifact-store.js";
import { encodeWorkspaceRecoveryArtifactUpload } from "../src/expert-platform/workspace-recovery-upload-codec.js";
import { createExpertWorkerRuntime } from "../src/expert-platform/worker-daemon.js";
import { createDockerAgentExecutor } from "../src/expert-platform/docker-agent-executor.js";
import { prepareGitPublication } from "../src/expert-platform/git-publication-executor.js";
import { symlinkSync } from "node:fs";
import { WorkspaceCheckpointStore } from "../src/expert-platform/workspace-checkpoint-store.js";
import {
  handleWorkspaceRestoreApply,
  loadRestoreItemsFromStores,
} from "../src/expert-platform/workspace-restore-http.js";
import {
  applyWorkspaceRestore,
  inspectFilesystemFingerprint,
} from "../src/expert-platform/workspace-restore-engine.js";
import { WorkspaceRestoreRecordStore } from "../src/expert-platform/workspace-restore-record-store.js";
import { syncBatchIssueComment } from "../src/expert-platform/workspace-delivery-coordinator.js";
import { assertWorkspaceFreezeFence } from "../src/expert-platform/workspace-freeze-fence.js";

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
    const attempt = workStore.createWorkAttempt(work.workItemId, "p1", "s1", work.stateRevision, {
      reason: "initial",
      expertId: "exp-1",
      deploymentId: "dep-1",
      deploymentConfigVersion: 1,
      dispatchBinding: {
        workspaceExecution: { kind: "ssh-target", targetRef: "demo-ssh" },
      },
    });
    const ws = workStore.ensureWorkspace(work.workItemId, attempt.workAttemptId, {
      repositoryId: "demo-app",
      repositoryUrl: "http://gitlab.example/group/demo-app.git",
      branch: "main",
    });
    assert.equal(ws.ownership, "external");
    assert.equal(ws.cleanupPolicy, "retain");

    const subject = "workspace:" + "a".repeat(64);
    workStore.setDagResourceSubject(work.workItemId, "repo:demo-app", subject);
    assert.equal(
      workStore.evaluateFrozenDeliveryBatchStages(
        work.workItemId,
        workStore.getWorkInternal(work.workItemId),
        attempt.workAttemptId,
      ),
      null,
    );
    // The batch must be frozen after the canonical primary resource subject is established.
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
    crStore.complete(
      claimApp,
      {
        success: true,
        provider: "gitlab",
        externalId: "10",
        url: "http://gitlab.example/group/demo-app/merge_requests/10",
        headCommit: "c".repeat(40),
        baseBranch: "main",
      },
      now,
    );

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
    crStore.complete(
      claimBsp,
      {
        success: true,
        provider: "gitlab",
        externalId: "11",
        url: "http://gitlab.example/group/demo-bsp/merge_requests/11",
        headCommit: "d".repeat(40),
        baseBranch: "main",
      },
      now,
    );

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

    // A synced row for a different MR URL must not satisfy this batch's description stage.
    batchStore.upsertDescriptionSync({
      batchId: batch.batchId,
      repositoryId: "demo-app",
      changeRequestId: crApp.changeRequestId,
      changeRequestUrl: "http://gitlab.example/group/other/merge_requests/10",
      desiredDigest: "d1",
      appliedDigest: "d1",
      status: "synced",
      lastError: null,
      updatedAt: now,
    });
    stages = workStore.evaluateFrozenDeliveryBatchStages(work.workItemId, work, attempt.workAttemptId)!;
    assert.equal(stages.descriptionSynced, false);
    assert.equal(stages.issueSynced, false);

    // Restore the current MR identity but mismatch the applied and desired content digests.
    batchStore.upsertDescriptionSync({
      batchId: batch.batchId,
      repositoryId: "demo-app",
      changeRequestId: crApp.changeRequestId,
      changeRequestUrl: "http://gitlab.example/group/demo-app/merge_requests/10",
      desiredDigest: "d1",
      appliedDigest: "stale-digest",
      status: "synced",
      lastError: null,
      updatedAt: now,
    });
    stages = workStore.evaluateFrozenDeliveryBatchStages(work.workItemId, work, attempt.workAttemptId)!;
    assert.equal(stages.descriptionSynced, false);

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

    // An Issue-origin batch must not accept a non-Issue-source exemption.
    batchStore.upsertIssueSync({
      batchId: batch.batchId,
      commentKey: "exempt:wrong-source",
      expectedUrls: [],
      commentId: null,
      status: "exempt",
      lastError: null,
      updatedAt: now,
    });
    stages = workStore.evaluateFrozenDeliveryBatchStages(work.workItemId, work, attempt.workAttemptId)!;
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
    const cr = crStore.createOrReuse(
      {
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
      },
      t0,
    );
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

test("loadRestoreItemsFromStores restores originally-clean modified tracked files and deletes task-added files (spec §5.2)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-clean-restore-"));
  const repoDir = path.join(dir, "repo");
  const artifactRoot = path.join(dir, "artifacts");
  const cpDb = path.join(dir, "checkpoints.sqlite");
  mkdirSync(repoDir, { recursive: true });
  const artifactStore = new WorkspaceRecoveryArtifactStore(artifactRoot);
  const checkpointStore = new WorkspaceCheckpointStore(cpDb);
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    mkdirSync(path.join(repoDir, "meta-app"), { recursive: true });
    writeFileSync(path.join(repoDir, "meta-app/version.c"), 'const char *v = "baseline";\n');
    execFileSync("git", ["add", "meta-app/version.c"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "baseline"], { cwd: repoDir });
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
    const indexBytes = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repoDir });

    // Freeze with clean baseline (entries = [])
    const ref = artifactStore.create({
      physicalWorkspaceId: repoDir,
      workItemId: "wi-clean-restore",
      workAttemptId: "wa-clean-restore",
      workspaceKey: "wk-clean-restore",
      repositories: [
        {
          repositoryId: "demo-app",
          repositoryPath: ".",
          baseCommit,
          branch: "main",
          detached: false,
          indexBytes,
          entries: [],
        },
      ],
    });

    // Task modifies originally-clean tracked file AND adds a brand-new untracked file
    writeFileSync(path.join(repoDir, "meta-app/version.c"), 'const char *v = "task-edit";\n');
    writeFileSync(path.join(repoDir, "meta-app/new_file.c"), "int added = 1;\n");
    const modFp = inspectFilesystemFingerprint(path.join(repoDir, "meta-app/version.c"));
    const addFp = inspectFilesystemFingerprint(path.join(repoDir, "meta-app/new_file.c"));

    checkpointStore.save({
      physicalWorkspaceId: repoDir,
      workAttemptId: "wa-clean-restore",
      baselineId: baseCommit,
      fencing: 1,
      capturedAt: Date.now(),
      repositories: [
        {
          repositoryId: "demo-app",
          repositoryPath: ".",
          repositoryIdentity: repoDir,
          headCommit: baseCommit,
          branch: "main",
          detached: false,
          indexDigest: "0".repeat(64),
          rawIndexDigest: "0".repeat(64),
          paths: {
            "meta-app/version.c": modFp,
            "meta-app/new_file.c": addFp,
          },
        },
      ],
    });

    const items = loadRestoreItemsFromStores(artifactStore, checkpointStore, {
      workAttemptId: "wa-clean-restore",
      workItemId: "wi-clean-restore",
      physicalWorkspaceId: repoDir,
      workspaceKey: "wk-clean-restore",
      artifactId: ref.artifactId,
      manifestDigest: ref.manifestDigest,
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      status: "available",
      updatedAt: Date.now(),
    });
    assert.equal(items.length, 2);

    const applied = applyWorkspaceRestore({
      workspaceRoot: repoDir,
      items,
      operator: "admin",
      isolation: {
        kind: "fenced-physical-lease",
        physicalWorkspaceId: repoDir,
        fencing: 1,
        assertHeld: () => {},
      },
    });
    assert.equal(applied.restored.length, 2);
    assert.equal(
      execFileSync("cat", [path.join(repoDir, "meta-app/version.c")], { encoding: "utf8" }),
      'const char *v = "baseline";\n',
    );
    assert.equal(inspectFilesystemFingerprint(path.join(repoDir, "meta-app/new_file.c")).state, "absent");
  } finally {
    checkpointStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("assertWorkspaceFreezeFence supports Docker environment without SSH target lease while enforcing task lease", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE expert_tasks (
        task_id TEXT PRIMARY KEY, run_id TEXT, worker_id TEXT, fencing INTEGER, status TEXT,
        lease_until INTEGER, cancellation_requested INTEGER, work_item_id TEXT,
        work_attempt_id TEXT, workspace_key TEXT, deployment_id TEXT, deployment_config_version INTEGER
      );
      CREATE TABLE work_items (work_item_id TEXT PRIMARY KEY, status TEXT, active_work_attempt_id TEXT);
      CREATE TABLE work_attempts (work_attempt_id TEXT PRIMARY KEY, work_item_id TEXT, status TEXT, parent_work_attempt_id TEXT);
      CREATE TABLE work_workspaces (workspace_key TEXT PRIMARY KEY, work_item_id TEXT, work_attempt_id TEXT, owner_worker_id TEXT, execution_environment_json TEXT);
    `);
    const now = 1_700_000_000_000;
    db.prepare(
      `INSERT INTO expert_tasks VALUES ('t1','r1','w-docker',1,'running',?,0,'wi1','a1','ws1','dep-docker',1)`,
    ).run(now + 60_000);
    db.prepare(`INSERT INTO work_items VALUES ('wi1','running','a1')`).run();
    db.prepare(`INSERT INTO work_attempts VALUES ('a1','wi1','active',NULL)`).run();
    db.prepare(`INSERT INTO work_workspaces VALUES ('ws1','wi1','a1','w-docker',NULL)`).run();

    db.exec("BEGIN IMMEDIATE");
    assert.doesNotThrow(() =>
      assertWorkspaceFreezeFence(db, {
        taskId: "t1",
        runId: "r1",
        workerId: "w-docker",
        taskFencing: 1,
        workItemId: "wi1",
        workAttemptId: "a1",
        workspaceKey: "ws1",
        environmentKind: "docker",
        targetRef: "docker-local",
        targetConfigRevision: "",
        deploymentId: "dep-docker",
        deploymentConfigVersion: 1,
        targetFencing: 0,
        now,
      }),
    );
    // Expired lease must still fail closed for Docker
    assert.throws(
      () =>
        assertWorkspaceFreezeFence(db, {
          taskId: "t1",
          runId: "r1",
          workerId: "w-docker",
          taskFencing: 1,
          workItemId: "wi1",
          workAttemptId: "a1",
          workspaceKey: "ws1",
          environmentKind: "docker",
          targetRef: "docker-local",
          targetConfigRevision: "",
          deploymentId: "dep-docker",
          deploymentConfigVersion: 1,
          targetFencing: 0,
          now: now + 120_000,
        }),
      /WORKSPACE_FREEZE_FENCE_REJECTED/,
    );
    db.exec("ROLLBACK");
  } finally {
    db.close();
  }
});

test("GitLabChangeRequestExecutor retries failed MR description sync independently and selects latest attempt batch", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-desc-retry-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const workStore = new WorkOrchestrationStore(dbPath);
  const pubStore = new WorkPublicationStore(dbPath);
  const crStore = new WorkChangeRequestStore(dbPath);
  const batchStore = new WorkspaceDeliveryBatchStore(dbPath);
  try {
    const work = workStore.createOrReuseWork({
      principalId: "p1",
      scope: "s1",
      title: "Desc retry & latest batch",
      description: "Verify independent retry and latest attempt selection",
      repositoryId: "demo-app",
      idempotencyKey: "desc-retry-1",
      sourceType: "gitlab_issue",
      sourceScope: "http://gitlab.example/2",
      sourceRef: "170",
      sourceUrl: "http://gitlab.example/g/demo-app/issues/170",
    });
    const a1 = workStore.createWorkAttempt(work.workItemId, "p1", "s1", work.stateRevision, {
      reason: "initial",
      expertId: "exp-1",
      deploymentId: "dep-1",
      deploymentConfigVersion: 1,
    });
    workStore.finishWorkAttempt(
      work.workItemId,
      a1.workAttemptId,
      "p1",
      "s1",
      workStore.getWorkInternal(work.workItemId).stateRevision,
      "failed",
      "rework",
    );
    const workAfterA1 = workStore.getWorkInternal(work.workItemId);
    const a2 = workStore.createWorkAttempt(work.workItemId, "p1", "s1", workAfterA1.stateRevision, {
      reason: "human_rework",
      expertId: "exp-1",
      deploymentId: "dep-1",
      deploymentConfigVersion: 1,
    });
    const ws1 = workStore.ensureWorkspace(work.workItemId, a1.workAttemptId, {
      repositoryId: "demo-app",
      repositoryUrl: "http://gitlab.example/g/demo-app.git",
      branch: "main",
    });
    const ws2 = workStore.ensureWorkspace(work.workItemId, a2.workAttemptId, {
      repositoryId: "demo-app",
      repositoryUrl: "http://gitlab.example/g/demo-app.git",
      branch: "main",
    });

    const subj1 = `workspace:${"1".repeat(64)}`;
    const subj2 = `workspace:${"2".repeat(64)}`;
    const base = "a".repeat(40);
    // Freeze old batch (a1) AND newer batch (a2)
    batchStore.freeze({
      workItemId: work.workItemId,
      workAttemptId: a1.workAttemptId,
      subjectRevision: subj1,
      members: [
        {
          repositoryId: "demo-app",
          targetProject: "http://gitlab.example/g/demo-app.git",
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: false,
          changeSummary: {
            baseCommit: base,
            changedFiles: ["a.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
            contentRevision: "1".repeat(64),
          },
        },
      ],
    });
    const batch2 = batchStore.freeze({
      workItemId: work.workItemId,
      workAttemptId: a2.workAttemptId,
      subjectRevision: subj2,
      members: [
        {
          repositoryId: "demo-app",
          targetProject: "http://gitlab.example/g/demo-app.git",
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: false,
          changeSummary: {
            baseCommit: base,
            changedFiles: ["b.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 2, deletions: 0 },
            contentRevision: "2".repeat(64),
          },
        },
      ],
    });

    const pub1 = pubStore.createOrReusePublication({
      workItemId: work.workItemId,
      workAttemptId: a1.workAttemptId,
      workspaceId: ws1.workspaceId,
      sourceSubjectRevision: subj1,
      baseCommit: base,
      repositoryId: "demo-app",
      repositoryIdentityRevision: 1,
      publicationPolicyRevision: 1,
      branchName: "skillhub/a1",
      pushRemoteName: "origin",
      ownerWorkerId: "w1",
      commitTimestamp: 1000,
      commitAuthorName: "a",
      commitAuthorEmail: "a@b",
      commitMessage: "m1",
    });
    const pub2 = pubStore.createOrReusePublication({
      workItemId: work.workItemId,
      workAttemptId: a2.workAttemptId,
      workspaceId: ws2.workspaceId,
      sourceSubjectRevision: subj2,
      baseCommit: base,
      repositoryId: "demo-app",
      repositoryIdentityRevision: 1,
      publicationPolicyRevision: 1,
      branchName: "skillhub/a2",
      pushRemoteName: "origin",
      ownerWorkerId: "w1",
      commitTimestamp: 2000,
      commitAuthorName: "a",
      commitAuthorEmail: "a@b",
      commitMessage: "m2",
    });

    const cr2 = crStore.createOrReuse({
      workItemId: work.workItemId,
      workAttemptId: a2.workAttemptId,
      publicationId: pub2.publicationId,
      ownerWorkerId: "w1",
      repositoryIdentity: "demo-app@1",
      repositoryUrl: "http://gitlab.example/g/demo-app.git",
      headBranch: "skillhub/a2",
      headCommit: "b".repeat(40),
      baseBranch: "main",
      title: "MR a2",
      body: "Initial",
      idempotencyKey: "cr-a2",
      credentialGrantRef: "c1",
    });
    const claim = crStore.claimForHubGitLab("http://gitlab.example", "hub")!;
    crStore.complete(claim, {
      success: true,
      provider: "gitlab",
      externalId: "99",
      url: "http://gitlab.example/g/demo-app/merge_requests/99",
      headCommit: "b".repeat(40),
      baseBranch: "main",
    });
    assert.ok(pub1 && cr2);

    // No pending CRs left, but batch2 description is not synced yet -> runOnce() must independently retry & sync batch2!
    let savedDesc = "Initial";
    const executor = new GitLabChangeRequestExecutor(crStore, {
      instanceOrigin: "http://gitlab.example",
      apiToken: "tok",
      deliveryBatches: batchStore,
      publications: pubStore,
      changeRequests: crStore,
      fetchImpl: (async (_url, init) => {
        if (init?.method === "PUT") {
          savedDesc = JSON.parse(String(init.body)).description;
          return new Response(JSON.stringify({ iid: 99, description: savedDesc }), { status: 200 });
        }
        return new Response(JSON.stringify({ iid: 99, description: savedDesc }), { status: 200 });
      }) as typeof fetch,
    });
    const progressed = await executor.runOnce();
    assert.equal(progressed, true);
    const syncs = batchStore.listDescriptionSyncs(batch2.batchId);
    assert.equal(syncs.length, 1);
    assert.equal(syncs[0]!.status, "synced");
  } finally {
    batchStore.close();
    crStore.close();
    pubStore.close();
    workStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("syncDeliveryIssueComment deduplicates concurrent overlapping invocations via atomic claim", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-issue-dedupe-"));
  const batchStore = new WorkspaceDeliveryBatchStore(path.join(dir, "runtime.sqlite"));
  try {
    const batch = batchStore.freeze({
      workItemId: "wi-dedupe",
      workAttemptId: "att-dedupe",
      subjectRevision: `workspace:${"3".repeat(64)}`,
      members: [
        {
          repositoryId: "demo-app",
          targetProject: "http://gitlab.example/g/demo-app.git",
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: false,
          changeSummary: {
            baseCommit: "c".repeat(40),
            changedFiles: ["a.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
            contentRevision: "3".repeat(64),
          },
        },
      ],
    });
    let createCalls = 0;
    const comments: Array<{ id: string; body: string }> = [];
    const adapter = {
      async findCommentByMarker(marker: string) {
        await new Promise((r) => setTimeout(r, 25));
        return comments.filter((c) => c.body.includes(marker));
      },
      async createComment(body: string) {
        createCalls += 1;
        const created = { id: `note-${createCalls}`, body };
        comments.push(created);
        return { id: created.id };
      },
      async readComment(id: string) {
        return comments.find((c) => c.id === id) ?? { id, body: "" };
      },
    };
    const [r1, r2] = await Promise.all([
      syncBatchIssueComment({
        store: batchStore,
        batch,
        source: { kind: "gitlab-issue", gitlabInstance: "http://gitlab.example", projectId: "2", issueIid: "10" },
        expectedMrUrls: ["http://gitlab.example/g/demo-app/merge_requests/1"],
        adapter,
      }),
      syncBatchIssueComment({
        store: batchStore,
        batch,
        source: { kind: "gitlab-issue", gitlabInstance: "http://gitlab.example", projectId: "2", issueIid: "10" },
        expectedMrUrls: ["http://gitlab.example/g/demo-app/merge_requests/1"],
        adapter,
      }),
    ]);
    assert.equal(createCalls, 1);
    assert.equal([r1.synced, r2.synced].filter(Boolean).length, 1);
  } finally {
    batchStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Scheme C restore verifies repo HEAD/branch/index in lock, persists per-item logs on partial failure, and supports remote Worker queue", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-restore-hardening-"));
  const repoDir = path.join(dir, "repo");
  const recordStore = new WorkspaceRestoreRecordStore(path.join(dir, "restore.sqlite"));
  try {
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "a.txt"), "base-a\n");
    writeFileSync(path.join(repoDir, "b.txt"), "base-b\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "base"], { cwd: repoDir });
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
    const rawIndexDigest = createHash("sha256")
      .update(readFileSync(path.join(repoDir, ".git/index")))
      .digest("hex");

    writeFileSync(path.join(repoDir, "a.txt"), "task-a\n");
    writeFileSync(path.join(repoDir, "b.txt"), "task-b\n");
    const fpA = inspectFilesystemFingerprint(path.join(repoDir, "a.txt"));
    const fpB = inspectFilesystemFingerprint(path.join(repoDir, "b.txt"));

    const iso = {
      kind: "fenced-physical-lease" as const,
      physicalWorkspaceId: repoDir,
      fencing: 1,
      assertHeld: () => {},
    };
    // 1. Wrong expected HEAD inside lock must reject with WORKSPACE_RESTORE_CONFLICT
    assert.throws(
      () =>
        applyWorkspaceRestore({
          workspaceRoot: repoDir,
          items: [
            {
              repositoryId: "r1",
              repositoryPath: ".",
              relativePath: "a.txt",
              baseline: {
                pathBytes: Buffer.from("a.txt"),
                baselineState: "present",
                type: "file",
                mode: 0o100644,
                content: Buffer.from("base-a\n"),
              },
              taskEnd: fpA,
            },
          ],
          operator: "admin",
          isolation: iso,
          expectedRepos: [
            {
              repositoryId: "r1",
              repositoryPath: ".",
              baseCommit: "0".repeat(40),
              branch: "main",
              detached: false,
              rawIndexDigest,
            },
          ],
        }),
      /WORKSPACE_RESTORE_CONFLICT/,
    );

    // 2. Mid-batch failure after item 1 persists item 1's log immediately and marks partially_restored
    const now = Date.now();
    recordStore.register({
      workAttemptId: "att-partial",
      workItemId: "wi-partial",
      physicalWorkspaceId: repoDir,
      workspaceKey: "ws-partial",
      artifactId: "art-1",
      manifestDigest: "a".repeat(64),
      createdAt: now,
      expiresAt: now + 60_000,
      status: "available",
      updatedAt: now,
    });
    let calls = 0;
    const res = handleWorkspaceRestoreApply(
      {
        restoreRecordStore: recordStore,
        hasWritePermission: () => true,
        loadRestoreItems: () => [
          {
            repositoryId: "r1",
            repositoryPath: ".",
            relativePath: "a.txt",
            baseline: {
              pathBytes: Buffer.from("a.txt"),
              baselineState: "present",
              type: "file",
              mode: 0o100644,
              content: Buffer.from("base-a\n"),
            },
            taskEnd: fpA,
          },
          {
            repositoryId: "r1",
            repositoryPath: ".",
            relativePath: "b.txt",
            baseline: {
              pathBytes: Buffer.from("b.txt"),
              baselineState: "present",
              type: "file",
              mode: 0o100644,
              content: Buffer.from("base-b\n"),
            },
            taskEnd: fpB,
          },
        ],
        loadExpectedRepoStates: () => [
          { repositoryId: "r1", repositoryPath: ".", baseCommit, branch: "main", detached: false, rawIndexDigest },
        ],
        withExclusiveLock: (_id, action) =>
          action({
            kind: "fenced-physical-lease",
            physicalWorkspaceId: repoDir,
            fencing: 1,
            assertHeld: () => {
              calls += 1;
              if (calls === 6) throw new Error("WORKSPACE_LEASE_EXPIRED");
            },
          }),
      },
      { principalId: "admin", workAttemptId: "att-partial", confirmed: true, now },
    );
    assert.equal(res.statusCode, 409);
    assert.equal(recordStore.get("att-partial")?.status, "partially_restored");
    assert.equal(recordStore.listLogs("att-partial").length, 1);
    assert.equal(recordStore.listLogs("att-partial")[0]!.relativePath, "a.txt");

    // 3. Remote Worker restore delegation lifecycle
    const req = recordStore.enqueueRemoteRequest({
      workAttemptId: "att-partial",
      workItemId: "wi-partial",
      ownerWorkerId: "multi-repo-ssh-01",
      physicalWorkspaceId: "/remote/ssh/ws",
      operation: "apply",
      operator: "admin",
      now,
    });
    const claimed = recordStore.claimRemoteRequest("multi-repo-ssh-01", now + 10);
    assert.equal(claimed?.requestId, req.requestId);
    assert.equal(recordStore.claimRemoteRequest("multi-repo-ssh-01", now + 20), null);
    const done = recordStore.completeRemoteRequest({
      requestId: req.requestId,
      workerId: "multi-repo-ssh-01",
      fencing: claimed!.fencing,
      success: true,
      result: { restoredCount: 1 },
      restoredLogs: [
        {
          repositoryId: "r1",
          relativePath: "b.txt",
          action: "restore_modify",
          operator: "admin",
          restoredAt: now + 30,
          status: "restored",
        },
      ],
      now: now + 30,
    });
    assert.equal(done.status, "completed");
    assert.equal(recordStore.get("att-partial")?.status, "restored");
    assert.equal(recordStore.listLogs("att-partial").length, 2);

    // 4. Expired claim retry, stale fencing / expired lease rejection, and idempotent replay
    const req2 = recordStore.enqueueRemoteRequest({
      workAttemptId: "att-partial",
      workItemId: "wi-partial",
      ownerWorkerId: "multi-repo-ssh-01",
      physicalWorkspaceId: "/remote/ssh/ws",
      targetRef: "ssh-target-1",
      operation: "preview",
      operator: "admin",
      now: now + 100,
    });
    const claim1 = recordStore.claimRemoteRequest("multi-repo-ssh-01", now + 110, 5_000)!;
    assert.equal(claim1.fencing, 1);
    assert.equal(claim1.targetRef, "ssh-target-1");
    assert.equal(recordStore.claimRemoteRequest("multi-repo-ssh-01", now + 1_000, 5_000), null);
    // Completing after lease expiry must fail closed with WORKSPACE_REMOTE_RESTORE_LEASE_EXPIRED
    assert.throws(
      () =>
        recordStore.completeRemoteRequest({
          requestId: req2.requestId,
          workerId: "multi-repo-ssh-01",
          fencing: 1,
          success: true,
          now: now + 10_000,
        }),
      /WORKSPACE_REMOTE_RESTORE_LEASE_EXPIRED/,
    );
    // After lease expires, Worker restart can re-claim with fencing=2
    const claim2 = recordStore.claimRemoteRequest("multi-repo-ssh-01", now + 10_000, 5_000)!;
    assert.equal(claim2.requestId, req2.requestId);
    assert.equal(claim2.fencing, 2);
    // Stale fencing=1 must be rejected
    assert.throws(
      () =>
        recordStore.completeRemoteRequest({
          requestId: req2.requestId,
          workerId: "multi-repo-ssh-01",
          fencing: 1,
          success: true,
          now: now + 10_100,
        }),
      /WORKSPACE_REMOTE_RESTORE_STALE_FENCING/,
    );
    const done2 = recordStore.completeRemoteRequest({
      requestId: req2.requestId,
      workerId: "multi-repo-ssh-01",
      fencing: 2,
      success: true,
      result: { ok: true },
      now: now + 10_100,
    });
    assert.equal(done2.status, "completed");
    // Idempotent replay with same fencing=2 succeeds without error
    const replay2 = recordStore.completeRemoteRequest({
      requestId: req2.requestId,
      workerId: "multi-repo-ssh-01",
      fencing: 2,
      success: true,
      result: { ok: true },
      now: now + 10_200,
    });
    assert.equal(replay2.status, "completed");
  } finally {
    recordStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ephemeral-docker Deployment snapshot passes full freezeAuthorizedWorkspaceBaseline with rawIndexDigest", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-docker-freeze-"));
  const repoDir = path.join(dir, "workspace");
  const dbPath = path.join(dir, "runtime.sqlite");
  const artifactStore = new WorkspaceRecoveryArtifactStore(path.join(dir, "artifacts"));
  const workStore = new WorkOrchestrationStore(dbPath);
  try {
    mkdirSync(path.join(repoDir, "meta-app"), { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "meta-app/v.c"), "int v = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
    const indexBytes = readFileSync(path.join(repoDir, ".git/index"));
    const rawIndexDigest = createHash("sha256").update(indexBytes).digest("hex");
    const indexDigest = createHash("sha256")
      .update(execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repoDir }))
      .digest("hex");
    const summary = await computeWorkspaceChangeSummary(repoDir, baseCommit);

    const now = Date.now();
    const work = workStore.createOrReuseWork(
      {
        principalId: "p1",
        scope: "s1",
        title: "Docker freeze e2e",
        description: "Verify ephemeral-docker freeze",
        repositoryId: "demo-app",
        idempotencyKey: "docker-freeze-1",
        sourceType: "gitlab_issue",
        sourceScope: "http://gitlab.example/2",
        sourceRef: "201",
        sourceUrl: "http://gitlab.example/g/demo-app/issues/201",
      },
      now,
    );
    const attempt = workStore.createWorkAttempt(
      work.workItemId,
      "p1",
      "s1",
      work.stateRevision,
      {
        reason: "initial",
        expertId: "multi-repo-dev",
        deploymentId: "dep-docker-live",
        deploymentConfigVersion: 1,
      },
      now,
    );
    const ws = workStore.ensureWorkspace(
      work.workItemId,
      attempt.workAttemptId,
      {
        repositoryId: "demo-app",
        repositoryUrl: "http://gitlab.example/g/demo-app.git",
        branch: "main",
      },
      now,
    );

    const snapshot = {
      deploymentId: "dep-docker-live",
      configVersion: 1,
      executor: { environment: { kind: "ephemeral-docker" } },
      workspaceAuthorization: {
        version: 1,
        deploymentId: "dep-docker-live",
        configVersion: 1,
        repositories: [
          {
            repository: {
              id: "demo-app",
              url: "http://gitlab.example/g/demo-app.git",
              branch: "main",
            },
            repositoryPath: ".",
            editablePaths: ["meta-app"],
          },
        ],
        verificationSteps: [],
      },
    };
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS expert_tasks (
        task_id TEXT PRIMARY KEY, run_id TEXT, worker_id TEXT, fencing INTEGER, status TEXT,
        lease_until INTEGER, cancellation_requested INTEGER, work_item_id TEXT,
        work_attempt_id TEXT, workspace_key TEXT, deployment_id TEXT, deployment_config_version INTEGER,
        schema_version INTEGER, deployment_snapshot_json TEXT
      );
      CREATE TABLE IF NOT EXISTS expert_runs (
        run_id TEXT PRIMARY KEY, task_id TEXT, worker_id TEXT, fencing INTEGER, status TEXT
      );`);
      db.prepare("UPDATE work_items SET status='running' WHERE work_item_id=?").run(work.workItemId);
      db.prepare("UPDATE work_workspaces SET path=?, owner_worker_id=? WHERE workspace_key=?").run(
        repoDir,
        "docker-worker-1",
        ws.workspaceKey,
      );
      db.prepare(`INSERT INTO expert_tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        "task-docker-1",
        "run-docker-1",
        "docker-worker-1",
        1,
        "running",
        now + 60_000,
        0,
        work.workItemId,
        attempt.workAttemptId,
        ws.workspaceKey,
        "dep-docker-live",
        1,
        3,
        JSON.stringify(snapshot),
      );
      db.prepare(`INSERT INTO expert_runs VALUES (?,?,?,?,?)`).run(
        "run-docker-1",
        "task-docker-1",
        "docker-worker-1",
        1,
        "running",
      );
    } finally {
      db.close();
    }

    const ref = artifactStore.create({
      physicalWorkspaceId: repoDir,
      workItemId: work.workItemId,
      workAttemptId: attempt.workAttemptId,
      workspaceKey: ws.workspaceKey,
      repositories: [
        {
          repositoryId: "demo-app",
          repositoryPath: ".",
          baseCommit,
          branch: "main",
          detached: false,
          indexBytes,
          entries: [],
        },
      ],
    });

    const frozen = workStore.freezeAuthorizedWorkspaceBaseline({
      workerId: "docker-worker-1",
      workspaceKey: ws.workspaceKey,
      runId: "run-docker-1",
      taskFencing: 1,
      targetRef: "",
      targetFencing: 0,
      targetConfigRevision: "",
      baselines: [
        {
          repositoryPath: ".",
          repositoryIdentity: repoDir,
          baseCommit,
          branch: "main",
          detached: false,
          indexDigest,
          rawIndexDigest,
          stagedPaths: [],
          editablePaths: ["meta-app"],
          initialSummary: summary,
        },
      ],
      recoveryArtifactStore: artifactStore,
      recoveryArtifact: ref,
      now,
    });
    assert.equal(frozen.alreadyFrozen, false);
    assert.equal(frozen.record.repositories[0]!.baseline.rawIndexDigest, rawIndexDigest);
    assert.deepEqual(workStore.getAuthorizedWorkspaceBaseline(ws.workspaceKey), frozen.record);
    assert.deepEqual(workStore.getWorkspaceExecutionBinding(ws.workspaceKey), {
      kind: "ephemeral-docker",
      workspaceKey: ws.workspaceKey,
      ownerWorkerId: "docker-worker-1",
    });

    const records = new WorkspaceRestoreRecordStore(":memory:");
    try {
      const old = workStore.getWorkInternal(work.workItemId);
      workStore.finishWorkAttempt(
        work.workItemId,
        attempt.workAttemptId,
        "p1",
        "s1",
        old.stateRevision,
        "failed",
        "rework",
        now,
      );
      const redo = workStore.createWorkAttempt(
        work.workItemId,
        "p1",
        "s1",
        workStore.getWorkInternal(work.workItemId).stateRevision,
        {
          reason: "human_rework",
          expertId: "multi-repo-dev",
          deploymentId: "dep-docker-live",
          deploymentConfigVersion: 1,
          parentWorkAttemptId: attempt.workAttemptId,
          dispatchBinding: { workspaceAuthorization: snapshot.workspaceAuthorization },
        },
        now,
      );
      const next = workStore.ensureWorkspace(work.workItemId, redo.workAttemptId, { repositoryId: "demo-app" }, now);
      assert.notEqual(next.workspaceKey, ws.workspaceKey);
      assert.equal(next.ownerWorkerId, "docker-worker-1");
      assert.equal(workStore.getWorkAttempt(redo.workAttemptId).workspaceId, next.workspaceId);
      const db2 = new DatabaseSync(dbPath);
      try {
        db2.prepare("UPDATE work_items SET status='running' WHERE work_item_id=?").run(work.workItemId);
        db2
          .prepare("UPDATE work_workspaces SET path=?, owner_worker_id=? WHERE workspace_key=?")
          .run(repoDir, "docker-worker-1", next.workspaceKey);
        db2
          .prepare("INSERT INTO expert_tasks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
          .run(
            "task-docker-2",
            "run-docker-2",
            "docker-worker-1",
            1,
            "running",
            now + 60_000,
            0,
            work.workItemId,
            redo.workAttemptId,
            next.workspaceKey,
            "dep-docker-live",
            1,
            3,
            JSON.stringify(snapshot),
          );
        db2
          .prepare("INSERT INTO expert_runs VALUES (?,?,?,?,?)")
          .run("run-docker-2", "task-docker-2", "docker-worker-1", 1, "running");
      } finally {
        db2.close();
      }
      const oldArtifact = artifactStore.inspect(ref.artifactId, ref.manifestDigest);
      const nextArtifact = artifactStore.create({
        ...oldArtifact,
        workspaceKey: next.workspaceKey,
        workAttemptId: redo.workAttemptId,
      });
      const nextInput = {
        workerId: "docker-worker-1",
        workspaceKey: next.workspaceKey,
        runId: "run-docker-2",
        taskFencing: 1,
        targetRef: "",
        targetFencing: 0,
        targetConfigRevision: "",
        baselines: frozen.record.repositories.map((x) => x.baseline),
        recoveryArtifactStore: artifactStore,
        recoveryArtifact: nextArtifact,
        restoreRecordStore: records,
        now,
      };
      assert.throws(() => workStore.freezeAuthorizedWorkspaceBaseline(nextInput), /WORKSPACE_PRIOR_RESTORE_REQUIRED/);
      records.register({
        workAttemptId: attempt.workAttemptId,
        workItemId: work.workItemId,
        physicalWorkspaceId: repoDir,
        workspaceKey: ws.workspaceKey,
        artifactId: ref.artifactId,
        manifestDigest: ref.manifestDigest,
        status: "restored",
        createdAt: now - 1,
        expiresAt: now + 60000,
        updatedAt: now,
      });
      const redoFreeze = workStore.freezeAuthorizedWorkspaceBaseline(nextInput);
      assert.equal(redoFreeze.record.workAttemptId, redo.workAttemptId);
      assert.deepEqual(workStore.getAuthorizedWorkspaceBaseline(ws.workspaceKey), frozen.record);
    } finally {
      records.close();
    }
  } finally {
    workStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listBatchesNeedingDescriptionSync does not starve an older pending batch behind 35 newer synced batches", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-desc-starvation-"));
  const batchStore = new WorkspaceDeliveryBatchStore(path.join(dir, "runtime.sqlite"));
  try {
    const base = "a".repeat(40);
    const oldBatch = batchStore.freeze({
      workItemId: "wi-old-pending",
      workAttemptId: "att-old-pending",
      subjectRevision: `workspace:${"1".repeat(64)}`,
      members: [
        {
          repositoryId: "demo-app",
          targetProject: "http://gitlab.example/g/demo-app.git",
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: false,
          changeSummary: {
            baseCommit: base,
            changedFiles: ["a.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
            contentRevision: "1".repeat(64),
          },
        },
      ],
    });
    for (let i = 0; i < 35; i++) {
      const b = batchStore.freeze({
        workItemId: `wi-synced-${i}`,
        workAttemptId: `att-synced-${i}`,
        subjectRevision: `workspace:${"2".repeat(64)}`,
        members: [
          {
            repositoryId: "demo-app",
            targetProject: "http://gitlab.example/g/demo-app.git",
            targetBranch: "main",
            policyRevision: 1,
            approvalRequired: false,
            changeSummary: {
              baseCommit: base,
              changedFiles: ["b.c"],
              addedFiles: [],
              deletedFiles: [],
              diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
              contentRevision: "2".repeat(64),
            },
          },
        ],
      });
      batchStore.upsertDescriptionSync({
        batchId: b.batchId,
        repositoryId: "demo-app",
        changeRequestId: `cr-${i}`,
        changeRequestUrl: `http://gitlab.example/g/demo-app/merge_requests/${i}`,
        desiredDigest: "d".repeat(64),
        appliedDigest: "d".repeat(64),
        status: "synced",
        lastError: null,
        updatedAt: 1_700_000_000_000 + i,
      });
    }
    const pending = batchStore.listBatchesNeedingDescriptionSync(10);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.batchId, oldBatch.batchId);
  } finally {
    batchStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worker daemon consumes remote restore request under physical lease and reports restored logs", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-worker-restore-"));
  const repoDir = path.join(dir, "workspace");
  const checkpointDbPath = path.join(dir, "checkpoints.sqlite");
  const leaseDbPath = path.join(dir, "leases.sqlite");
  try {
    mkdirSync(path.join(repoDir, "meta-app"), { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "meta-app/v.c"), 'const char *v = "base";\n');
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "base"], { cwd: repoDir });
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
    const indexBytes = readFileSync(path.join(repoDir, ".git/index"));
    const indexDigest = createHash("sha256").update(indexBytes).digest("hex");

    // Simulate task modifying file and recording checkpoint
    writeFileSync(path.join(repoDir, "meta-app/v.c"), 'const char *v = "task";\n');
    const taskEndFp = inspectFilesystemFingerprint(path.join(repoDir, "meta-app/v.c"));
    const cpStore = new WorkspaceCheckpointStore(checkpointDbPath);
    const cpRepos = [
      {
        repositoryId: "demo-app",
        repositoryPath: ".",
        repositoryIdentity: repoDir,
        headCommit: baseCommit,
        branch: "main",
        detached: false,
        indexDigest,
        rawIndexDigest: indexDigest,
        paths: { "meta-app/v.c": taskEndFp },
      },
    ];
    cpStore.advance({
      snapshot: {
        physicalWorkspaceId: `docker:${repoDir}`,
        workAttemptId: "att-remote-1",
        baselineId: baseCommit,
        fencing: 1,
        repositories: cpRepos,
        capturedAt: Date.now(),
      },
      preWriteCurrent: cpRepos,
    });
    cpStore.close();

    const payload = encodeWorkspaceRecoveryArtifactUpload({
      physicalWorkspaceId: repoDir,
      workItemId: "wi-remote-1",
      workAttemptId: "att-remote-1",
      workspaceKey: "ws-remote-1",
      repositories: [
        {
          repositoryId: "demo-app",
          repositoryPath: ".",
          baseCommit,
          branch: "main",
          detached: false,
          indexBytes,
          entries: [],
        },
      ],
    });
    const manifestDigest = createHash("sha256").update(payload).digest("hex");

    let completedPayload: unknown = null;
    let claimedOnce = false;
    const daemon = createExpertWorkerRuntime(
      {
        hubAddress: "127.0.0.1:50051",
        workerId: "multi-repo-ssh-01",
        workerCredential: "tok",
        capability: "multi-repo-dev",
        sourcePath: dir,
        repositoryRoot: dir,
        sharedTempRoot: dir,
        gitCredentialConfigs: {},
        dockerImage: "unused",
        dockerNetwork: "none",
        dockerSeccompProfile: "default",
        modelEnvNames: [],
        modelCredentialEnvNames: {},
        heartbeatMs: 5_000,
        pollMs: 1_000,
        taskTimeoutMs: 10_000,
        enableMultiRepoExecution: true,
        multiRepoWorkspacePath: repoDir,
        physicalLeaseDbPath: leaseDbPath,
        checkpointDbPath,
      },
      {
        createClient: () => ({
          registerWorker: async () => ({}),
          heartbeat: async () => ({}),
          claimTask: async () => null,
          renewLease: async () => ({}),
          completeTask: async () => ({}),
          failTask: async () => ({}),
          claimRemoteRestore: async () => {
            if (claimedOnce) return null;
            claimedOnce = true;
            return {
              requestId: "req-remote-1",
              workAttemptId: "att-remote-1",
              workItemId: "wi-remote-1",
              physicalWorkspaceId: repoDir,
              operation: "apply" as const,
              operator: "admin",
              fencing: 1,
              artifactId: "art-1",
              manifestDigest,
              recoveryArtifactBase64: payload.toString("base64"),
            };
          },
          completeRemoteRestore: async (_claim: unknown, res: unknown) => {
            completedPayload = res;
          },
          close: () => {},
        }),
      },
    );
    try {
      const handled = await daemon.runOnce();
      assert.equal(handled, true);
      assert.ok(completedPayload && (completedPayload as { success?: boolean }).success === true);
      assert.equal(readFileSync(path.join(repoDir, "meta-app/v.c"), "utf8"), 'const char *v = "base";\n');
    } finally {
      daemon.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SSH remote restore shares ssh:<targetRef>:<path> physical lock and executes on SSH transport", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-ssh-restore-"));
  const remoteRepoDir = path.join(dir, "remote-target-ws");
  const checkpointDbPath = path.join(dir, "checkpoints.sqlite");
  const leaseDbPath = path.join(dir, "leases.sqlite");
  try {
    mkdirSync(path.join(remoteRepoDir, "meta-app"), { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: remoteRepoDir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: remoteRepoDir });
    execFileSync("git", ["config", "user.name", "T"], { cwd: remoteRepoDir });
    writeFileSync(path.join(remoteRepoDir, "meta-app/v.c"), 'const char *v = "ssh-base";\n');
    execFileSync("git", ["add", "."], { cwd: remoteRepoDir });
    execFileSync("git", ["commit", "-m", "base"], { cwd: remoteRepoDir });
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: remoteRepoDir, encoding: "utf8" }).trim();
    const indexBytes = readFileSync(path.join(remoteRepoDir, ".git/index"));
    const indexDigest = createHash("sha256").update(indexBytes).digest("hex");

    writeFileSync(path.join(remoteRepoDir, "meta-app/v.c"), 'const char *v = "ssh-task";\n');
    const taskEndFp = inspectFilesystemFingerprint(path.join(remoteRepoDir, "meta-app/v.c"));
    const cpStore = new WorkspaceCheckpointStore(checkpointDbPath);
    const cpRepos = [
      {
        repositoryId: "demo-app",
        repositoryPath: ".",
        repositoryIdentity: remoteRepoDir,
        headCommit: baseCommit,
        branch: "main",
        detached: false,
        indexDigest,
        rawIndexDigest: indexDigest,
        paths: { "meta-app/v.c": taskEndFp },
      },
    ];
    cpStore.advance({
      snapshot: {
        physicalWorkspaceId: `ssh:yocto-demo:${remoteRepoDir}`,
        workAttemptId: "att-ssh-remote-1",
        baselineId: baseCommit,
        fencing: 1,
        repositories: cpRepos,
        capturedAt: Date.now(),
      },
      preWriteCurrent: cpRepos,
    });
    cpStore.close();

    const payload = encodeWorkspaceRecoveryArtifactUpload({
      physicalWorkspaceId: remoteRepoDir,
      workItemId: "wi-ssh-remote-1",
      workAttemptId: "att-ssh-remote-1",
      workspaceKey: "ws-ssh-remote-1",
      repositories: [
        {
          repositoryId: "demo-app",
          repositoryPath: ".",
          baseCommit,
          branch: "main",
          detached: false,
          indexBytes,
          entries: [],
        },
      ],
    });
    const manifestDigest = createHash("sha256").update(payload).digest("hex");

    // 1. Pre-acquire the exact SSH dev physical lock key -> restore MUST fail with WORKSPACE_LEASE_BUSY
    const leaseDb = new DatabaseSync(leaseDbPath);
    const { WorkspacePhysicalLeaseStore } = await import("../src/expert-platform/workspace-physical-lease.js");
    const leaseStore = new WorkspacePhysicalLeaseStore(leaseDb);
    const devLease = leaseStore.acquire({
      physicalWorkspaceId: `ssh:yocto-demo:${remoteRepoDir}`,
      workItemId: "wi-other-dev",
      workerId: "multi-repo-ssh-01",
      now: Date.now(),
      durationMs: 60_000,
    });

    const completions: Array<{ success: boolean; errorCode?: string }> = [];
    let sshExecCalls = 0;
    let claimQueue = [
      {
        requestId: "req-ssh-1",
        workAttemptId: "att-ssh-remote-1",
        workItemId: "wi-ssh-remote-1",
        physicalWorkspaceId: remoteRepoDir,
        targetRef: "yocto-demo",
        operation: "apply" as const,
        operator: "admin",
        fencing: 1,
        artifactId: "art-ssh-1",
        manifestDigest,
        recoveryArtifactBase64: payload.toString("base64"),
      },
      {
        requestId: "req-ssh-2",
        workAttemptId: "att-ssh-remote-1",
        workItemId: "wi-ssh-remote-1",
        physicalWorkspaceId: remoteRepoDir,
        targetRef: "yocto-demo",
        operation: "apply" as const,
        operator: "admin",
        fencing: 1,
        artifactId: "art-ssh-1",
        manifestDigest,
        recoveryArtifactBase64: payload.toString("base64"),
      },
    ];
    const daemon = createExpertWorkerRuntime(
      {
        hubAddress: "127.0.0.1:50051",
        workerId: "multi-repo-ssh-01",
        workerCredential: "tok",
        capability: "multi-repo-dev",
        sourcePath: dir,
        repositoryRoot: dir,
        sharedTempRoot: dir,
        gitCredentialConfigs: {},
        dockerImage: "unused",
        dockerNetwork: "none",
        dockerSeccompProfile: "default",
        modelEnvNames: [],
        modelCredentialEnvNames: {},
        heartbeatMs: 5_000,
        pollMs: 1_000,
        taskTimeoutMs: 10_000,
        enableMultiRepoExecution: true,
        physicalLeaseDbPath: leaseDbPath,
        checkpointDbPath,
        sshTargets: [
          {
            targetRef: "yocto-demo",
            host: "127.0.0.1",
            port: 22233,
            user: "skillhub",
            privateKeyPath: "/tmp/unused-key",
            knownHostsPath: "/tmp/unused-kh",
            workspacePath: remoteRepoDir,
            repositoryPath: ".",
            commands: [],
            allowRoot: false,
            stateDir: dir,
          },
        ],
      },
      {
        createClient: () => ({
          registerWorker: async () => ({}),
          heartbeat: async () => ({}),
          claimTask: async () => null,
          renewLease: async () => ({}),
          completeTask: async () => ({}),
          failTask: async () => ({}),
          claimRemoteRestore: async () => claimQueue.shift() ?? null,
          completeRemoteRestore: async (_claim: unknown, res: { success: boolean; errorCode?: string }) => {
            completions.push(res);
          },
          close: () => {},
        }),
        createSshRestoreTransport: () => ({
          exec: async (opts) => {
            sshExecCalls += 1;
            const out = execFileSync(opts.argv[0]!, opts.argv.slice(1), {
              cwd: opts.cwd,
              encoding: "utf8",
            });
            return { exitCode: 0, stdout: out, stderr: "", timedOut: false, cancelled: false, durationMs: 1 };
          },
        }),
      },
    );
    try {
      // First run: dev lease is held -> must fail with WORKSPACE_LEASE_BUSY and NOT invoke SSH transport
      await daemon.runOnce();
      assert.equal(completions[0]?.success, false);
      assert.equal(completions[0]?.errorCode, "WORKSPACE_LEASE_BUSY");
      assert.equal(sshExecCalls, 0);

      // Release dev lease -> second run executes over SSH transport and restores remote file
      leaseStore.release({
        physicalWorkspaceId: `ssh:yocto-demo:${remoteRepoDir}`,
        workItemId: "wi-other-dev",
        workerId: "multi-repo-ssh-01",
        fencing: devLease.fencing,
      });
      await daemon.runOnce();
      assert.equal(completions[1]?.success, true);
      assert.ok(sshExecCalls > 0);
      assert.equal(readFileSync(path.join(remoteRepoDir, "meta-app/v.c"), "utf8"), 'const char *v = "ssh-base";\n');
    } finally {
      daemon.close();
      leaseDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listBatchesNeedingDescriptionSync skips older batches without created MRs so ready batch is not starved", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-mr-ready-filter-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const workStore = new WorkOrchestrationStore(dbPath);
  const pubStore = new WorkPublicationStore(dbPath);
  const crStore = new WorkChangeRequestStore(dbPath);
  const batchStore = new WorkspaceDeliveryBatchStore(dbPath);
  try {
    const base = "a".repeat(40);
    // 10 older batches with NO created MRs
    for (let i = 0; i < 10; i++) {
      batchStore.freeze({
        workItemId: `wi-no-mr-${i}`,
        workAttemptId: `att-no-mr-${i}`,
        subjectRevision: `workspace:${"1".repeat(64)}`,
        members: [
          {
            repositoryId: "demo-app",
            targetProject: "http://gitlab.example/g/demo-app.git",
            targetBranch: "main",
            policyRevision: 1,
            approvalRequired: false,
            changeSummary: {
              baseCommit: base,
              changedFiles: ["a.c"],
              addedFiles: [],
              deletedFiles: [],
              diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
              contentRevision: "1".repeat(64),
            },
          },
        ],
      });
    }
    // 11th batch WITH a created MR
    const work = workStore.createOrReuseWork({
      principalId: "p1",
      scope: "s1",
      title: "Ready batch 11",
      description: "Ready for desc sync",
      repositoryId: "demo-app",
      idempotencyKey: "ready-batch-11",
      sourceType: "gitlab_issue",
      sourceScope: "http://gitlab.example/2",
      sourceRef: "311",
      sourceUrl: "http://gitlab.example/g/demo-app/issues/311",
    });
    const att = workStore.createWorkAttempt(work.workItemId, "p1", "s1", work.stateRevision, {
      reason: "initial",
      expertId: "exp-1",
      deploymentId: "dep-1",
      deploymentConfigVersion: 1,
    });
    const ws = workStore.ensureWorkspace(work.workItemId, att.workAttemptId, {
      repositoryId: "demo-app",
      repositoryUrl: "http://gitlab.example/g/demo-app.git",
      branch: "main",
    });
    const subj = `workspace:${"9".repeat(64)}`;
    const readyBatch = batchStore.freeze({
      workItemId: work.workItemId,
      workAttemptId: att.workAttemptId,
      subjectRevision: subj,
      members: [
        {
          repositoryId: "demo-app",
          targetProject: "http://gitlab.example/g/demo-app.git",
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: false,
          changeSummary: {
            baseCommit: base,
            changedFiles: ["b.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
            contentRevision: "9".repeat(64),
          },
        },
      ],
    });
    const pub = pubStore.createOrReusePublication({
      workItemId: work.workItemId,
      workAttemptId: att.workAttemptId,
      workspaceId: ws.workspaceId,
      sourceSubjectRevision: subj,
      baseCommit: base,
      repositoryId: "demo-app",
      repositoryIdentityRevision: 1,
      publicationPolicyRevision: 1,
      branchName: "skillhub/b11",
      pushRemoteName: "origin",
      ownerWorkerId: "w1",
      commitTimestamp: 1000,
      commitAuthorName: "a",
      commitAuthorEmail: "a@b",
      commitMessage: "m",
    });
    crStore.createOrReuse({
      workItemId: work.workItemId,
      workAttemptId: att.workAttemptId,
      publicationId: pub.publicationId,
      ownerWorkerId: "w1",
      repositoryIdentity: "demo-app@1",
      repositoryUrl: "http://gitlab.example/g/demo-app.git",
      headBranch: "skillhub/b11",
      headCommit: "b".repeat(40),
      baseBranch: "main",
      title: "MR 11",
      body: "Initial",
      idempotencyKey: "cr-11",
      credentialGrantRef: "c1",
    });
    const claim = crStore.claimForHubGitLab("http://gitlab.example", "hub")!;
    crStore.complete(claim, {
      success: true,
      provider: "gitlab",
      externalId: "111",
      url: "http://gitlab.example/g/demo-app/merge_requests/111",
      headCommit: "b".repeat(40),
      baseBranch: "main",
    });

    const pending = batchStore.listBatchesNeedingDescriptionSync(10);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.batchId, readyBatch.batchId);
  } finally {
    batchStore.close();
    crStore.close();
    pubStore.close();
    workStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Docker multi-repo executor excludes untouched pre-existing dirty files and passes real prepareGitPublication", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-docker-pub-"));
  const repoDir = path.join(dir, "demo");
  const remoteDir = path.join(dir, "remote.git");
  try {
    mkdirSync(path.join(repoDir, "meta-app"), { recursive: true });
    execFileSync("git", ["init", "--bare", remoteDir]);
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repoDir });
    execFileSync("git", ["remote", "add", "origin", "http://127.0.0.1:8929/g/demo.git"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "meta-app/app.c"), "int a = 1;\n");
    writeFileSync(path.join(repoDir, "meta-app/preexisting.c"), "int p = 0;\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();

    // Introduce a pre-existing dirty file BEFORE the Docker task starts
    writeFileSync(path.join(repoDir, "meta-app/preexisting.c"), "int p = 99;\n");
    const preexistingDigest = `100644:${createHash("sha256").update("int p = 99;\n").digest("hex")}`;

    const modelConfig = {
      providerId: "router",
      model: "test",
      baseUrl: "https://example.test",
      wireApi: "responses" as const,
      allowedEnvNames: [],
    };
    const makeClaim = (id: string) =>
      ({
        workerId: "w-docker",
        taskId: id,
        runId: `run-${id}`,
        fencing: 1,
        problem: "update app",
        executionWorkspaceAccess: "read-write",
        modelConfig,
        deploymentSnapshot: {
          deploymentId: "dep-docker",
          configVersion: 1,
          runtimeProfile: "codex-workspace-write",
          repository: null,
          executor: { backend: "codex", modelConfig, environment: { kind: "ephemeral-docker" } },
          workspaceAuthorization: {
            version: 1,
            deploymentId: "dep-docker",
            configVersion: 1,
            repositories: [
              {
                repository: { id: "demo-app", url: "http://127.0.0.1:8929/g/demo.git", branch: "main" },
                repositoryPath: ".",
                editablePaths: ["meta-app"],
              },
            ],
            verificationSteps: [],
          },
        },
      }) as unknown as import("../src/expert-platform/task-store.js").Claim;

    // 1. No-op run must report ZERO net task delta (untouched pre-existing dirty file excluded)
    const noopExec = createDockerAgentExecutor({
      backend: "codex",
      image: "expert-image",
      sourcePath: repoDir,
      network: "expert-network",
      envNames: [],
      timeoutMs: 10_000,
      multiRepoIsolation: { role: "developer", workspacePath: repoDir, editablePaths: ["meta-app"] },
      runProcess: async () => "noop",
    });
    const noopRes = await noopExec(makeClaim("t-noop"), new AbortController().signal);
    assert.equal(typeof noopRes, "object");
    const noopSummary = (
      noopRes as {
        workspaceChangeSummary?: import("../src/expert-platform/workspace-change-summary.js").WorkspaceChangeSummary;
      }
    ).workspaceChangeSummary!;
    assert.equal(noopSummary.diffStat.filesChanged, 0);
    assert.deepEqual(noopSummary.changedFiles, []);

    // 2. Real task edit produces net delta (excluding preexisting.c) AND passes real prepareGitPublication!
    const editExec = createDockerAgentExecutor({
      backend: "codex",
      image: "expert-image",
      sourcePath: repoDir,
      network: "expert-network",
      envNames: [],
      timeoutMs: 10_000,
      multiRepoIsolation: { role: "developer", workspacePath: repoDir, editablePaths: ["meta-app"] },
      runProcess: async () => {
        writeFileSync(path.join(repoDir, "meta-app/app.c"), "int a = 2;\n");
        return "edited";
      },
    });
    const editRes = await editExec(makeClaim("t-edit"), new AbortController().signal);
    const editSummary = (
      editRes as {
        workspaceChangeSummary?: import("../src/expert-platform/workspace-change-summary.js").WorkspaceChangeSummary;
      }
    ).workspaceChangeSummary!;
    assert.deepEqual(editSummary.changedFiles, ["meta-app/app.c"]);
    assert.deepEqual(editSummary.diffStat, { filesChanged: 1, insertions: 1, deletions: 1 });
    assert.ok(editSummary.compositeSubjectRevision?.startsWith("workspace:"));

    const protectedEdit = createDockerAgentExecutor({
      backend: "codex",
      image: "expert-image",
      sourcePath: repoDir,
      network: "expert-network",
      envNames: [],
      timeoutMs: 10_000,
      multiRepoIsolation: { role: "developer", workspacePath: repoDir, editablePaths: ["meta-app"] },
      runProcess: async () => {
        writeFileSync(path.join(repoDir, "meta-app/preexisting.c"), "int p = 0;\n");
        return "edited protected path";
      },
    });
    await assert.rejects(
      protectedEdit(makeClaim("t-protected"), new AbortController().signal),
      /WORKSPACE_PROTECTED_PATH_CHANGED/,
    );
    writeFileSync(path.join(repoDir, "meta-app/preexisting.c"), "int p = 99;\n");

    const prepared = await prepareGitPublication({
      workspacePath: repoDir,
      sourceSubjectRevision: editSummary.compositeSubjectRevision!,
      expectedContentRevision: editSummary.contentRevision,
      expectedSubjectRevision: editSummary.compositeSubjectRevision!,
      approvedChangeSummary: editSummary,
      initialDirtyDigests: { "meta-app/preexisting.c": preexistingDigest },
      baseCommit,
      repositoryUrl: "http://127.0.0.1:8929/g/demo.git",
      branchName: "skillhub/docker-test/a1",
      branchPrefix: "skillhub/docker-test/",
      defaultBranch: "main",
      protectedBranches: ["main"],
      commitMetadata: {
        authorName: "Hub",
        authorEmail: "hub@example.com",
        message: "docker edit",
        timestamp: 1700000000,
      },
    });
    assert.match(prepared.commitSha, /^[a-f0-9]{40}$/);
    const committedFiles = execFileSync(
      "git",
      ["diff-tree", "--no-commit-id", "--name-only", "-r", prepared.commitSha],
      {
        cwd: repoDir,
        encoding: "utf8",
      },
    )
      .trim()
      .split(/\r?\n/);
    assert.deepEqual(committedFiles, ["meta-app/app.c"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SSH remote restore shares lock with SSH dev even when config workspacePath is an unmounted remote symlink alias, and matches sha256 symlink checkpoints", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-ssh-alias-symlink-"));
  const remoteRealDir = path.join(dir, "real-target-ws");
  const checkpointDbPath = path.join(dir, "checkpoints.sqlite");
  const leaseDbPath = path.join(dir, "leases.sqlite");
  try {
    mkdirSync(path.join(remoteRealDir, "meta-app"), { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: remoteRealDir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: remoteRealDir });
    execFileSync("git", ["config", "user.name", "T"], { cwd: remoteRealDir });
    symlinkSync("target-v1", path.join(remoteRealDir, "meta-app/current"));
    execFileSync("git", ["add", "."], { cwd: remoteRealDir });
    execFileSync("git", ["commit", "-m", "base symlink"], { cwd: remoteRealDir });
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: remoteRealDir, encoding: "utf8" }).trim();
    const indexBytes = readFileSync(path.join(remoteRealDir, ".git/index"));
    const indexDigest = createHash("sha256").update(indexBytes).digest("hex");

    // Task updates symlink target -> SSH checkpoint stores ONLY { state: "symlink", mode: 0o777, sha256 } (no linkTarget!)
    rmSync(path.join(remoteRealDir, "meta-app/current"));
    symlinkSync("target-v2", path.join(remoteRealDir, "meta-app/current"));
    const symlinkTaskDigest = createHash("sha256").update("symlink\0").update("target-v2", "utf8").digest("hex");

    const cpStore = new WorkspaceCheckpointStore(checkpointDbPath);
    const cpRepos = [
      {
        repositoryId: "demo-app",
        repositoryPath: ".",
        repositoryIdentity: remoteRealDir,
        headCommit: baseCommit,
        branch: "main",
        detached: false,
        indexDigest,
        rawIndexDigest: indexDigest,
        paths: {
          "meta-app/current": { state: "symlink" as const, mode: 0o777, sha256: symlinkTaskDigest },
        },
      },
    ];
    cpStore.advance({
      snapshot: {
        physicalWorkspaceId: `ssh:yocto-alias:${remoteRealDir}`,
        workAttemptId: "att-symlink-1",
        baselineId: baseCommit,
        fencing: 1,
        repositories: cpRepos,
        capturedAt: Date.now(),
      },
      preWriteCurrent: cpRepos,
    });
    cpStore.close();

    const payload = encodeWorkspaceRecoveryArtifactUpload({
      physicalWorkspaceId: remoteRealDir,
      workItemId: "wi-symlink-1",
      workAttemptId: "att-symlink-1",
      workspaceKey: "ws-symlink-1",
      repositories: [
        {
          repositoryId: "demo-app",
          repositoryPath: ".",
          baseCommit,
          branch: "main",
          detached: false,
          indexBytes,
          entries: [],
        },
      ],
    });
    const manifestDigest = createHash("sha256").update(payload).digest("hex");

    // Simulate dev holding the canonical lock resolved by sshExecutor.resolveCanonicalWorkspacePath()
    // while config.sshTargets[0].workspacePath is an unmounted alias "/unmounted-alias/demo"
    let restoredResult: { success: boolean; errorCode?: string } | null = null;
    let claimed = false;
    const daemon = createExpertWorkerRuntime(
      {
        hubAddress: "127.0.0.1:50051",
        workerId: "multi-repo-ssh-01",
        workerCredential: "tok",
        capability: "multi-repo-dev",
        sourcePath: dir,
        repositoryRoot: dir,
        sharedTempRoot: dir,
        gitCredentialConfigs: {},
        dockerImage: "unused",
        dockerNetwork: "none",
        dockerSeccompProfile: "default",
        modelEnvNames: [],
        modelCredentialEnvNames: {},
        heartbeatMs: 5_000,
        pollMs: 1_000,
        taskTimeoutMs: 10_000,
        enableMultiRepoExecution: true,
        physicalLeaseDbPath: leaseDbPath,
        checkpointDbPath,
        sshTargets: [
          {
            targetRef: "yocto-alias",
            host: "127.0.0.1",
            port: 22233,
            user: "skillhub",
            privateKeyPath: "/tmp/unused",
            knownHostsPath: "/tmp/unused",
            workspacePath: "/unmounted-remote-alias/demo",
            repositoryPath: ".",
            commands: [],
            allowRoot: false,
            stateDir: dir,
          },
        ],
      },
      {
        createClient: () => ({
          registerWorker: async () => ({}),
          heartbeat: async () => ({}),
          claimTask: async () => null,
          renewLease: async () => ({}),
          completeTask: async () => ({}),
          failTask: async () => ({}),
          claimRemoteRestore: async () => {
            if (claimed) return null;
            claimed = true;
            return {
              requestId: "req-symlink-1",
              workAttemptId: "att-symlink-1",
              workItemId: "wi-symlink-1",
              physicalWorkspaceId: remoteRealDir,
              targetRef: "yocto-alias",
              operation: "apply" as const,
              operator: "admin",
              fencing: 1,
              artifactId: "art-symlink-1",
              manifestDigest,
              recoveryArtifactBase64: payload.toString("base64"),
            };
          },
          completeRemoteRestore: async (_c: unknown, res: { success: boolean; errorCode?: string }) => {
            restoredResult = res;
          },
          close: () => {},
        }),
        createSshRestoreTransport: () => ({
          exec: async (opts) => {
            const out =
              opts.argv[0] === "realpath"
                ? `${remoteRealDir}\n`
                : execFileSync(opts.argv[0]!, opts.argv.slice(1), {
                    cwd: opts.cwd,
                    encoding: "utf8",
                  });
            return { exitCode: 0, stdout: out, stderr: "", timedOut: false, cancelled: false, durationMs: 1 };
          },
        }),
      },
    );
    try {
      await daemon.runOnce();
      const finalRestored = restoredResult as { success: boolean; errorCode?: string } | null;
      assert.equal(finalRestored?.success, true, JSON.stringify(finalRestored));
      const { readlinkSync } = await import("node:fs");
      assert.equal(readlinkSync(path.join(remoteRealDir, "meta-app/current")), "target-v1");
    } finally {
      daemon.close();
    }

    // Verify SSH dev task path resolves remote realpath via sshExecutor.resolveCanonicalWorkspacePath()
    // and collides with a restore lease held on `ssh:yocto-alias:<remoteRealDir>`!
    const leaseDb = new DatabaseSync(leaseDbPath);
    const { WorkspacePhysicalLeaseStore } = await import("../src/expert-platform/workspace-physical-lease.js");
    const leaseStore = new WorkspacePhysicalLeaseStore(leaseDb);
    leaseStore.acquire({
      physicalWorkspaceId: `ssh:yocto-alias:${remoteRealDir}`,
      workItemId: "wi-restore-holding",
      workerId: "multi-repo-ssh-01",
      now: Date.now(),
      durationMs: 60_000,
    });
    let failedReason: string | null = null;
    let resolveCalled = false;
    let prepareWorkspaceCalled = false;
    let devClaimed = false;
    const devDaemon = createExpertWorkerRuntime(
      {
        hubAddress: "127.0.0.1:50051",
        workerId: "multi-repo-ssh-01",
        workerCredential: "tok",
        capability: "multi-repo-dev",
        sourcePath: dir,
        repositoryRoot: dir,
        sharedTempRoot: dir,
        gitCredentialConfigs: {},
        dockerImage: "unused",
        dockerNetwork: "none",
        dockerSeccompProfile: "default",
        modelEnvNames: [],
        modelCredentialEnvNames: {},
        heartbeatMs: 5_000,
        pollMs: 1_000,
        taskTimeoutMs: 10_000,
        enableMultiRepoExecution: true,
        multiRepoIsolationEnforced: true,
        physicalLeaseDbPath: leaseDbPath,
        checkpointDbPath,
        sshTargets: [
          {
            targetRef: "yocto-alias",
            host: "127.0.0.1",
            port: 22233,
            user: "skillhub",
            privateKeyPath: "/tmp/unused",
            knownHostsPath: "/tmp/unused",
            workspacePath: "/unmounted-remote-alias/demo",
            repositoryPath: ".",
            commands: [],
            allowRoot: false,
            stateDir: dir,
            editablePaths: ["meta-app"],
          },
        ],
      },
      {
        verifySshRoleIsolation: async () => {},
        createSshExecutor: () =>
          ({
            resolveCanonicalWorkspacePath: async () => {
              resolveCalled = true;
              return remoteRealDir;
            },
            prepareWorkspace: async () => {
              prepareWorkspaceCalled = true;
              throw new Error("SHOULD_NOT_RUN_WHILE_LEASE_HELD");
            },
          }) as unknown as import("../src/expert-platform/ssh-target-executor.js").SshTargetExecutor,
        createClient: () => ({
          registerWorker: async () => ({}),
          heartbeat: async () => ({}),
          claimTask: async () => {
            if (devClaimed) return null;
            devClaimed = true;
            return {
              workerId: "multi-repo-ssh-01",
              taskId: "task-ssh-alias-1",
              runId: "run-ssh-alias-1",
              fencing: 1,
              problem: "dev task",
              schemaVersion: 3,
              workspaceKey: "ws-ssh-alias-1",
              workItemId: "wi-dev-alias-1",
              workAttemptId: "att-dev-alias-1",
              targetRef: "yocto-alias",
              targetFencing: 1,
              executionKind: "agent",
              executionWorkspaceAccess: "read-write",
              executionEnvironment: {
                kind: "ssh-target",
                targetRef: "yocto-alias",
                workspaceKey: "ws-ssh-alias-1",
                ownerWorkerId: "multi-repo-ssh-01",
                targetConfigRevision: "rev-1",
              },
              deploymentSnapshot: {
                deploymentId: "dep-ssh",
                configVersion: 1,
                runtimeProfile: "claude-workspace-write",
                repository: null,
                executor: { backend: "claude", environment: { kind: "ssh-target", targetRef: "yocto-alias" } },
              },
            } as unknown as import("../src/expert-platform/task-store.js").Claim;
          },
          renewLease: async () => ({}),
          completeTask: async () => ({}),
          failTask: async (_claim: unknown, reason: string) => {
            failedReason = reason;
          },
          close: () => {},
        }),
      },
    );
    try {
      await devDaemon.runOnce();
      assert.equal(resolveCalled, true);
      assert.equal(prepareWorkspaceCalled, false);
      assert.equal(failedReason, "EXECUTION_FAILED");
      // The restore lease is STILL held (dev did not steal or release it)
      assert.equal(leaseStore.get(`ssh:yocto-alias:${remoteRealDir}`)?.workItemId, "wi-restore-holding");
    } finally {
      devDaemon.close();
      leaseDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const load of ["creation", "reconciliation"] as const) {
  test(`GitLabChangeRequestExecutor retries pending MR description sync under continuous ${load} load`, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "multi-repo-mr-quota-"));
    const dbPath = path.join(dir, "runtime.sqlite");
    const workStore = new WorkOrchestrationStore(dbPath);
    const pubStore = new WorkPublicationStore(dbPath);
    const crStore = new WorkChangeRequestStore(dbPath);
    const batchStore = new WorkspaceDeliveryBatchStore(dbPath);
    try {
      const base = "a".repeat(40);
      // 1. Create a ready batch whose MR already exists but description is NOT synced yet
      const wPending = workStore.createOrReuseWork({
        principalId: "p1",
        scope: "s1",
        title: "Pending desc sync",
        description: "Needs retry under load",
        repositoryId: "demo-app",
        idempotencyKey: "quota-pending-desc",
        sourceType: "gitlab_issue",
        sourceScope: "http://gitlab.example/2",
        sourceRef: "400",
        sourceUrl: "http://gitlab.example/g/demo-app/issues/400",
      });
      const attPending = workStore.createWorkAttempt(wPending.workItemId, "p1", "s1", wPending.stateRevision, {
        reason: "initial",
        expertId: "exp-1",
        deploymentId: "dep-1",
        deploymentConfigVersion: 1,
      });
      const wsPending = workStore.ensureWorkspace(wPending.workItemId, attPending.workAttemptId, {
        repositoryId: "demo-app",
        repositoryUrl: "http://gitlab.example/g/demo-app.git",
        branch: "main",
      });
      const subj = `workspace:${"7".repeat(64)}`;
      const pendingBatch = batchStore.freeze({
        workItemId: wPending.workItemId,
        workAttemptId: attPending.workAttemptId,
        subjectRevision: subj,
        members: [
          {
            repositoryId: "demo-app",
            targetProject: "http://gitlab.example/g/demo-app.git",
            targetBranch: "main",
            policyRevision: 1,
            approvalRequired: false,
            changeSummary: {
              baseCommit: base,
              changedFiles: ["a.c"],
              addedFiles: [],
              deletedFiles: [],
              diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
              contentRevision: "7".repeat(64),
            },
          },
        ],
      });
      const pubPending = pubStore.createOrReusePublication({
        workItemId: wPending.workItemId,
        workAttemptId: attPending.workAttemptId,
        workspaceId: wsPending.workspaceId,
        sourceSubjectRevision: subj,
        baseCommit: base,
        repositoryId: "demo-app",
        repositoryIdentityRevision: 1,
        publicationPolicyRevision: 1,
        branchName: "skillhub/pending",
        pushRemoteName: "origin",
        ownerWorkerId: "w1",
        commitTimestamp: 1000,
        commitAuthorName: "a",
        commitAuthorEmail: "a@b",
        commitMessage: "m",
      });
      crStore.createOrReuse({
        workItemId: wPending.workItemId,
        workAttemptId: attPending.workAttemptId,
        publicationId: pubPending.publicationId,
        ownerWorkerId: "w1",
        repositoryIdentity: "demo-app@1",
        repositoryUrl: "http://gitlab.example/g/demo-app.git",
        headBranch: "skillhub/pending",
        headCommit: "b".repeat(40),
        baseBranch: "main",
        title: "Pending MR",
        body: "Initial",
        idempotencyKey: "cr-pending-desc",
        credentialGrantRef: "c1",
      });
      const preClaim = crStore.claimForHubGitLab("http://gitlab.example", "hub")!;
      crStore.complete(preClaim, {
        success: true,
        provider: "gitlab",
        externalId: "400",
        url: "http://gitlab.example/g/demo-app/merge_requests/400",
        headCommit: "b".repeat(40),
        baseBranch: "main",
      });

      // Keep one source of competing work busy for the entire measured interval.
      const loadTime = Date.now() - 120_000;
      for (let i = 1; i <= 30; i++) {
        crStore.createOrReuse(
          {
            workItemId: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
            workAttemptId: `10000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
            publicationId: `20000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
            ownerWorkerId: "w1",
            repositoryIdentity: "demo-app@1",
            repositoryUrl: "http://gitlab.example/g/demo-app.git",
            headBranch: `skillhub/load-${i}`,
            headCommit: "c".repeat(40),
            baseBranch: "main",
            title: `Load MR ${i}`,
            body: "Body",
            idempotencyKey: `cr-load-${i}`,
            credentialGrantRef: "c1",
          },
          loadTime,
        );
        if (load === "reconciliation") {
          assert.ok(crStore.claimForHubGitLab("http://gitlab.example", "hub", loadTime, 1_000));
        }
      }

      let savedDesc = "Initial";
      let nextIid = 500;
      const executor = new GitLabChangeRequestExecutor(crStore, {
        instanceOrigin: "http://gitlab.example",
        apiToken: "tok",
        deliveryBatches: batchStore,
        publications: pubStore,
        changeRequests: crStore,
        fetchImpl: (async (url, init) => {
          const u = String(url);
          const headBranch = new URL(u).searchParams.get("source_branch");
          if (headBranch) {
            const iid = nextIid++;
            return Response.json([
              {
                iid,
                sha: "c".repeat(40),
                state: "opened",
                source_branch: headBranch,
                target_branch: "main",
                web_url: `http://gitlab.example/g/demo-app/merge_requests/${iid}`,
              },
            ]);
          }
          if (init?.method === "POST" && u.endsWith("/merge_requests")) {
            const iid = nextIid++;
            return new Response(
              JSON.stringify({ iid, web_url: `http://gitlab.example/g/demo-app/merge_requests/${iid}` }),
              { status: 201 },
            );
          }
          if (init?.method === "PUT") {
            savedDesc = JSON.parse(String(init.body)).description;
            return new Response(JSON.stringify({ iid: 400, description: savedDesc }), { status: 200 });
          }
          return new Response(JSON.stringify({ iid: 400, description: savedDesc }), { status: 200 });
        }) as typeof fetch,
      });

      // The pending description must sync before the competing queue drains.
      for (let i = 0; i < 6; i++) {
        await executor.runOnce();
      }
      const syncs = batchStore.listDescriptionSyncs(pendingBatch.batchId);
      assert.equal(syncs.length, 1);
      assert.equal(syncs[0]!.status, "synced");
    } finally {
      batchStore.close();
      crStore.close();
      pubStore.close();
      workStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
