import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pushGitPublication } from "../src/expert-platform/git-publication-executor.js";
import { WorkPublicationStore } from "../src/expert-platform/work-publication-store.js";
import {
  compareWorkspaceCheckpoint,
  WorkspaceCheckpointStore,
} from "../src/expert-platform/workspace-checkpoint-store.js";
import { evaluateFrozenDeliveryBatch } from "../src/expert-platform/workspace-delivery-batch.js";
import { WorkspaceDeliveryBatchStore } from "../src/expert-platform/workspace-delivery-batch-store.js";
import {
  buildDeliveryIssueCommentKey,
  buildDeliveryIssueCommentMarker,
  mergeManagedDeliveryDescription,
  renderManagedDeliveryDescription,
  verifyDeliveryIssueComment,
} from "../src/expert-platform/workspace-delivery-description.js";
import { validateWorkspaceDelta } from "../src/expert-platform/workspace-delta-guard.js";
import { WorkspaceRecoveryArtifactStore } from "../src/expert-platform/workspace-recovery-artifact-store.js";
import {
  applyWorkspaceRestore,
  inspectFilesystemFingerprint,
  previewWorkspaceRestore,
  type WorkspaceRestoreItem,
} from "../src/expert-platform/workspace-restore-engine.js";
import { computeWorkspaceSubjectRevision } from "../src/expert-platform/workspace-subject-revision.js";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "SkillHub E2E",
      GIT_AUTHOR_EMAIL: "e2e@example.invalid",
      GIT_COMMITTER_NAME: "SkillHub E2E",
      GIT_COMMITTER_EMAIL: "e2e@example.invalid",
    },
  }).trim();
}

test("local multi-repo lifecycle fixture through delivery and fail-closed restore", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "mr-e2e-lifecycle-"));
  const runId = "E2E-RUN-20261227";
  const dbPath = path.join(root, "hub.db");
  const recoveryStore = new WorkspaceRecoveryArtifactStore(path.join(root, "recovery"));
  const checkpointStore = new WorkspaceCheckpointStore(dbPath);
  const batchStore = new WorkspaceDeliveryBatchStore(dbPath);
  const publicationStore = new WorkPublicationStore(dbPath);

  try {
    // 1. Prepare real §7.1 multi-repo C workspace with remote='local'
    const meta = JSON.parse(
      execFileSync(
        "python3",
        ["scripts/e2e/prepare-multi-repo-demo.py", "--output-dir", path.join(root, "ws"), "--run-id", runId],
        { encoding: "utf8" },
      ),
    ) as {
      workspacePath: string;
      remoteName: string;
      repositories: Record<string, { path: string; head: string; remote: string }>;
    };
    const demo = meta.workspacePath;
    const repoA = meta.repositories["demo-app"]!;
    const repoB = meta.repositories["demo-bsp"]!;
    const repoC = meta.repositories["demo-common"]!;
    const repoD = meta.repositories["demo-vendor"]!;

    // Verify unignored vendor/ appears in parent untracked listing
    const untracked = git(demo, ["ls-files", "--others", "--exclude-standard"]).split(/\r?\n/);
    assert.ok(untracked.includes("vendor/"));

    // 2. Capture initial recovery artifact for A, B, C before any writes
    const versionFile = path.join(demo, "meta-app", "version.c");
    const boardFile = path.join(demo, "bsp", "meta-board", "board.c");
    const baseVersionBytes = readFileSync(versionFile);
    const baseBoardBytes = readFileSync(boardFile);
    const indexBytesA = readFileSync(path.join(demo, ".git", "index"));
    const indexBytesB = readFileSync(path.join(demo, "bsp", ".git", "index"));
    const indexBytesC = readFileSync(path.join(demo, "meta-common", ".git", "index"));

    const artifact = recoveryStore.create({
      physicalWorkspaceId: demo,
      workItemId: "wi-e2e",
      workAttemptId: "att-e2e",
      workspaceKey: "ws-e2e",
      repositories: [
        {
          repositoryId: "demo-app",
          repositoryPath: ".",
          baseCommit: repoA.head,
          branch: "main",
          detached: false,
          indexBytes: indexBytesA,
          entries: [{ pathBytes: Buffer.from("meta-app/version.c"), type: "file", mode: 0o100644, content: baseVersionBytes }],
        },
        {
          repositoryId: "demo-bsp",
          repositoryPath: "bsp",
          baseCommit: repoB.head,
          branch: "main",
          detached: false,
          indexBytes: indexBytesB,
          entries: [{ pathBytes: Buffer.from("meta-board/board.c"), type: "file", mode: 0o100644, content: baseBoardBytes }],
        },
        {
          repositoryId: "demo-common",
          repositoryPath: "meta-common",
          baseCommit: repoC.head,
          branch: "main",
          detached: false,
          indexBytes: indexBytesC,
          entries: [],
        },
      ],
    });
    assert.ok(artifact.artifactId);

    // 3. Apply changes only to A and B; C and D remain unchanged
    writeFileSync(versionFile, `const char *app_version(void) {\n    return "${runId}";\n}\n`);
    writeFileSync(boardFile, `const char *board_version(void) {\n    return "${runId}";\n}\n`);

    validateWorkspaceDelta(
      [
        {
          repositoryId: "demo-app",
          editablePaths: ["meta-app"],
          protectedPaths: [],
          changedPaths: ["meta-app/version.c"],
          stagedPaths: [],
          nestedRepositoryPaths: ["bsp", "meta-common", "vendor"],
        },
        {
          repositoryId: "demo-bsp",
          editablePaths: ["bsp/meta-board".replace(/^bsp\//, "")],
          protectedPaths: [],
          changedPaths: ["meta-board/board.c"],
          stagedPaths: [],
        },
      ],
      10,
    );

    // 4. Pause checkpoint + P1-2 external edit detection on repo B
    const savedCheckpoint = {
      physicalWorkspaceId: demo,
      workAttemptId: "att-e2e",
      baselineId: artifact.artifactId,
      fencing: 1,
      capturedAt: Date.now(),
      repositories: [
        {
          repositoryId: "demo-bsp",
          repositoryPath: "bsp",
          repositoryIdentity: path.join(demo, "bsp"),
          headCommit: repoB.head,
          branch: "main",
          detached: false,
          indexDigest: sha256(indexBytesB),
          rawIndexDigest: sha256(indexBytesB),
          paths: { "meta-board/board.c": inspectFilesystemFingerprint(boardFile) },
        },
      ],
    };
    checkpointStore.save(savedCheckpoint);

    // Simulate external user edit while lock is released
    const taskBoardBytes = readFileSync(boardFile);
    writeFileSync(boardFile, "/* external user edit */\n");
    const tamperedCmp = compareWorkspaceCheckpoint(checkpointStore.get("att-e2e")!, [
      {
        ...savedCheckpoint.repositories[0]!,
        paths: { "meta-board/board.c": inspectFilesystemFingerprint(boardFile) },
      },
    ]);
    assert.equal(tamperedCmp.matches, false);
    assert.equal(tamperedCmp.drifts[0]!.reason, "path_modified");

    // Revert external edit → resume check passes
    writeFileSync(boardFile, taskBoardBytes);
    assert.equal(
      compareWorkspaceCheckpoint(checkpointStore.get("att-e2e")!, [
        {
          ...savedCheckpoint.repositories[0]!,
          paths: { "meta-board/board.c": inspectFilesystemFingerprint(boardFile) },
        },
      ]).matches,
      true,
    );

    // 5. Joint build & real binary output test
    execFileSync("make", ["-B", "all"], { cwd: demo, stdio: "pipe" });
    const testOutput = execFileSync("bash", ["tests/check-output.sh"], { cwd: demo, encoding: "utf8" });
    assert.ok(testOutput.includes(`ACTUAL=A=${runId} B=${runId} C=stable`));

    // 6. Compute composite workspace subject revision
    const subjectRevision = computeWorkspaceSubjectRevision({
      environmentIdentity: "local-gcc-make",
      verificationConfigRevision: "v1",
      repositories: [
        {
          repositoryId: "demo-app",
          repositoryPath: ".",
          baseCommit: repoA.head,
          headCommit: repoA.head,
          baselineDigest: sha256(baseVersionBytes),
          indexDigest: sha256(indexBytesA),
          contentRevision: sha256(readFileSync(versionFile)),
        },
        {
          repositoryId: "demo-bsp",
          repositoryPath: "bsp",
          baseCommit: repoB.head,
          headCommit: repoB.head,
          baselineDigest: sha256(baseBoardBytes),
          indexDigest: sha256(indexBytesB),
          contentRevision: sha256(readFileSync(boardFile)),
        },
        {
          repositoryId: "demo-common",
          repositoryPath: "meta-common",
          baseCommit: repoC.head,
          headCommit: repoC.head,
          baselineDigest: sha256(indexBytesC),
          indexDigest: sha256(indexBytesC),
          contentRevision: sha256(indexBytesC),
        },
      ],
    });
    assert.ok(subjectRevision.startsWith("workspace:"));

    // 7. Create publication records with non-origin remote 'local'
    const pubA = publicationStore.createOrReusePublication({
      workItemId: "wi-e2e",
      workAttemptId: "att-e2e",
      workspaceId: "ws-id-e2e",
      sourceSubjectRevision: subjectRevision,
      baseCommit: repoA.head,
      repositoryId: "demo-app",
      repositoryIdentityRevision: null,
      publicationPolicyRevision: 1,
      branchName: "skillhub/e2e-app",
      pushRemoteName: "local",
      ownerWorkerId: "worker-e2e",
      commitTimestamp: 1700000000,
      commitAuthorName: "SkillHub",
      commitAuthorEmail: "skillhub@example.invalid",
      commitMessage: `update app for ${runId}`,
    });
    const pubB = publicationStore.createOrReusePublication({
      workItemId: "wi-e2e",
      workAttemptId: "att-e2e",
      workspaceId: "ws-id-e2e",
      sourceSubjectRevision: subjectRevision,
      baseCommit: repoB.head,
      repositoryId: "demo-bsp",
      repositoryIdentityRevision: null,
      publicationPolicyRevision: 1,
      branchName: "skillhub/e2e-bsp",
      pushRemoteName: "local",
      ownerWorkerId: "worker-e2e",
      commitTimestamp: 1700000000,
      commitAuthorName: "SkillHub",
      commitAuthorEmail: "skillhub@example.invalid",
      commitMessage: `update bsp for ${runId}`,
    });
    assert.equal(pubA.pushRemoteName, "local");
    assert.equal(pubB.pushRemoteName, "local");

    // 8. Build commits using temporary GIT_INDEX_FILE (user HEAD/branch/index untouched!)
    const makeTempCommit = (repoDir: string, baseSha: string, relFile: string, branchName: string): string => {
      const tmpIndex = path.join(root, `idx-${path.basename(repoDir)}`);
      const env = {
        ...process.env,
        GIT_INDEX_FILE: tmpIndex,
        GIT_AUTHOR_NAME: "SkillHub",
        GIT_AUTHOR_EMAIL: "skillhub@example.invalid",
        GIT_COMMITTER_NAME: "SkillHub",
        GIT_COMMITTER_EMAIL: "skillhub@example.invalid",
      };
      execFileSync("git", ["read-tree", baseSha], { cwd: repoDir, env });
      execFileSync("git", ["add", relFile], { cwd: repoDir, env });
      const treeSha = execFileSync("git", ["write-tree"], { cwd: repoDir, env, encoding: "utf8" }).trim();
      const commitSha = execFileSync("git", ["commit-tree", treeSha, "-p", baseSha, "-m", `e2e ${runId}`], {
        cwd: repoDir,
        env,
        encoding: "utf8",
      }).trim();
      git(repoDir, ["update-ref", `refs/heads/${branchName}`, commitSha]);
      return commitSha;
    };

    const commitA = makeTempCommit(demo, repoA.head, "meta-app/version.c", "skillhub/e2e-app");
    const commitB = makeTempCommit(path.join(demo, "bsp"), repoB.head, "meta-board/board.c", "skillhub/e2e-bsp");

    // Push A and B via remote 'local'
    const pushA = await pushGitPublication({
      workspacePath: demo,
      repositoryUrl: repoA.remote,
      branchName: "skillhub/e2e-app",
      branchPrefix: "skillhub/",
      defaultBranch: "main",
      protectedBranches: ["main"],
      commitSha: commitA,
      allowedPushRemote: "local",
    });
    const pushB = await pushGitPublication({
      workspacePath: path.join(demo, "bsp"),
      repositoryUrl: repoB.remote,
      branchName: "skillhub/e2e-bsp",
      branchPrefix: "skillhub/",
      defaultBranch: "main",
      protectedBranches: ["main"],
      commitSha: commitB,
      allowedPushRemote: "local",
    });
    assert.equal(pushA.status, "pushed");
    assert.equal(pushB.status, "pushed");
    // C and D have zero new refs pushed
    assert.equal(git(repoC.remote, ["for-each-ref", "refs/heads/skillhub/"]), "");
    assert.equal(git(repoD.remote, ["for-each-ref", "refs/heads/skillhub/"]), "");

    // User HEAD & index remain unchanged!
    assert.equal(git(demo, ["rev-parse", "HEAD"]), repoA.head);
    assert.equal(git(path.join(demo, "bsp"), ["rev-parse", "HEAD"]), repoB.head);
    assert.deepEqual(readFileSync(path.join(demo, ".git", "index")), indexBytesA);

    // 9. Freeze DeliveryBatch & verify P0-3 sequential 4-stage completion gating
    const batch = batchStore.freeze({
      workItemId: "wi-e2e",
      workAttemptId: "att-e2e",
      subjectRevision,
      members: [
        {
          repositoryId: "demo-app",
          targetProject: "demo/demo-app",
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: true,
          changeSummary: {
            baseCommit: repoA.head,
            changedFiles: ["meta-app/version.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
            contentRevision: sha256(readFileSync(versionFile)),
          },
        },
        {
          repositoryId: "demo-bsp",
          targetProject: "demo/demo-bsp",
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: true,
          changeSummary: {
            baseCommit: repoB.head,
            changedFiles: ["meta-board/board.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
            contentRevision: sha256(readFileSync(boardFile)),
          },
        },
      ],
    });

    const mrUrlA = "https://gitlab.example/demo/demo-app/merge_requests/1";
    const mrUrlB = "https://gitlab.example/demo/demo-bsp/merge_requests/1";

    // Stage 1: pushed only → publicationSucceeded=true, changeRequestCreated=false, complete=false
    const s1 = evaluateFrozenDeliveryBatch({
      batch,
      issueRequired: true,
      members: [
        {
          batchId: batch.batchId,
          workAttemptId: "att-e2e",
          subjectRevision,
          repositoryId: "demo-app",
          targetProject: "demo/demo-app",
          targetBranch: "main",
          policyRevision: 1,
          publicationId: pubA.publicationId,
          approvalSatisfied: true,
          pushedCommit: commitA,
          verifiedRemoteCommit: pushA.remoteCommitSha,
          changeRequestVerified: false,
          descriptionSynced: false,
        },
        {
          batchId: batch.batchId,
          workAttemptId: "att-e2e",
          subjectRevision,
          repositoryId: "demo-bsp",
          targetProject: "demo/demo-bsp",
          targetBranch: "main",
          policyRevision: 1,
          publicationId: pubB.publicationId,
          approvalSatisfied: true,
          pushedCommit: commitB,
          verifiedRemoteCommit: pushB.remoteCommitSha,
          changeRequestVerified: false,
          descriptionSynced: false,
        },
      ],
    });
    assert.deepEqual(s1, {
      publicationSucceeded: true,
      changeRequestCreated: false,
      descriptionSynced: false,
      issueSynced: false,
      complete: false,
    });

    // Stage 2: both MRs created (distinct internal changeRequestIds even though both have GitLab IID 1!)
    const mrDescA = renderManagedDeliveryDescription({
      deliveryBatchId: batch.batchId,
      workItemId: "wi-e2e",
      repositoryId: "demo-app",
      repositorySummary: "meta-app/version.c",
      jointBuildSummary: "make -B all passed",
      jointTestSummary: `A=${runId} B=${runId} C=stable`,
      reviewSummary: "approved",
      subjectRevision,
      preexistingImpactSummary: "none",
      relatedMrUrls: [mrUrlA, mrUrlB],
    });
    const mergedA = mergeManagedDeliveryDescription({
      currentDescription: "Keep this user note.\n",
      batchId: batch.batchId,
      managedBlock: mrDescA.managedBlock,
    });
    batchStore.upsertDescriptionSync({
      batchId: batch.batchId,
      repositoryId: "demo-app",
      changeRequestId: "cr-uuid-a",
      changeRequestUrl: mrUrlA,
      desiredDigest: mrDescA.desiredDigest,
      appliedDigest: mergedA.digest,
      status: "synced",
      lastError: null,
      updatedAt: Date.now(),
    });
    assert.ok(mergedA.description.includes("Keep this user note."));
    assert.ok(mergedA.description.includes(mrUrlB));

    // Stage 3 & 4: Issue comment marker + full URLs readback verified
    const commentKey = buildDeliveryIssueCommentKey({
      gitlabInstance: "gitlab.example",
      projectId: "demo-app",
      issueIid: 1,
      deliveryBatchId: batch.batchId,
    });
    const commentBody = `${buildDeliveryIssueCommentMarker(batch.batchId)}\n${mrUrlA}\n${mrUrlB}`;
    assert.equal(verifyDeliveryIssueComment({ body: commentBody, deliveryBatchId: batch.batchId, expectedMrUrls: [mrUrlA, mrUrlB] }), true);
    batchStore.upsertIssueSync({
      batchId: batch.batchId,
      commentKey,
      commentId: "note-99",
      expectedUrls: [mrUrlA, mrUrlB],
      status: "synced",
      lastError: null,
      updatedAt: Date.now(),
    });
    assert.equal(batchStore.getIssueSync(batch.batchId)?.status, "synced");

    const s4 = evaluateFrozenDeliveryBatch({
      batch,
      issueRequired: true,
      issueEvidence: { batchId: batch.batchId, workAttemptId: "att-e2e", subjectRevision, verified: true },
      members: [
        {
          batchId: batch.batchId,
          workAttemptId: "att-e2e",
          subjectRevision,
          repositoryId: "demo-app",
          targetProject: "demo/demo-app",
          targetBranch: "main",
          policyRevision: 1,
          publicationId: pubA.publicationId,
          approvalSatisfied: true,
          pushedCommit: commitA,
          verifiedRemoteCommit: pushA.remoteCommitSha,
          changeRequestId: "cr-uuid-a",
          changeRequestVerified: true,
          descriptionSynced: true,
        },
        {
          batchId: batch.batchId,
          workAttemptId: "att-e2e",
          subjectRevision,
          repositoryId: "demo-bsp",
          targetProject: "demo/demo-bsp",
          targetBranch: "main",
          policyRevision: 1,
          publicationId: pubB.publicationId,
          approvalSatisfied: true,
          pushedCommit: commitB,
          verifiedRemoteCommit: pushB.remoteCommitSha,
          changeRequestId: "cr-uuid-b",
          changeRequestVerified: true,
          descriptionSynced: true,
        },
      ],
    });
    assert.equal(s4.complete, true);

    // 10. Scheme C: preserve changes while safe restore isolation is unavailable.
    assert.ok(readFileSync(versionFile, "utf8").includes(runId));
    assert.ok(readFileSync(boardFile, "utf8").includes(runId));

    const restoreItems: WorkspaceRestoreItem[] = [
      {
        repositoryId: "demo-app",
        repositoryPath: ".",
        relativePath: "meta-app/version.c",
        baseline: { pathBytes: Buffer.from("meta-app/version.c"), baselineState: "present", type: "file", mode: 0o100644, content: baseVersionBytes },
        taskEnd: inspectFilesystemFingerprint(versionFile),
      },
      {
        repositoryId: "demo-bsp",
        repositoryPath: "bsp",
        relativePath: "meta-board/board.c",
        baseline: { pathBytes: Buffer.from("meta-board/board.c"), baselineState: "present", type: "file", mode: 0o100644, content: baseBoardBytes },
        taskEnd: inspectFilesystemFingerprint(boardFile),
      },
    ];
    const preview = previewWorkspaceRestore({ workspaceRoot: demo, items: restoreItems });
    assert.equal(preview.canApply, false);
    assert.equal(preview.unavailableReason, "WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE");
    assert.throws(() => applyWorkspaceRestore({ workspaceRoot: demo, items: restoreItems, operator: "e2e-operator" }), /WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE/);
    assert.ok(readFileSync(versionFile, "utf8").includes(runId));
    assert.ok(readFileSync(boardFile, "utf8").includes(runId));
    // Remote pushed branches remain accessible.
    assert.equal(git(repoA.remote, ["rev-parse", "refs/heads/skillhub/e2e-app"]), commitA);
    assert.equal(git(repoB.remote, ["rev-parse", "refs/heads/skillhub/e2e-bsp"]), commitB);
  } finally {
    publicationStore.close();
    batchStore.close();
    checkpointStore.close();
    rmSync(root, { recursive: true, force: true });
  }
});
