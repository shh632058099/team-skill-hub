import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pushGitPublication } from "../../src/expert-platform/git-publication-executor.js";
import { WorkspaceDeliveryBatchStore } from "../../src/expert-platform/workspace-delivery-batch-store.js";
import {
  syncBatchDescriptions,
  syncBatchIssueComment,
} from "../../src/expert-platform/workspace-delivery-coordinator.js";
import { renderManagedDeliveryDescription } from "../../src/expert-platform/workspace-delivery-description.js";
import { evaluateFrozenDeliveryBatch } from "../../src/expert-platform/workspace-delivery-batch.js";
import {
  applyWorkspaceRestore,
  inspectFilesystemFingerprint,
  previewWorkspaceRestore,
  type WorkspaceRestoreItem,
} from "../../src/expert-platform/workspace-restore-engine.js";
import { computeWorkspaceSubjectRevision } from "../../src/expert-platform/workspace-subject-revision.js";

const gitlabBase = (process.env.GITLAB_URL ?? "http://gitlab.localhost:8929").replace(/\/+$/, "");
const tokenFile = process.env.GITLAB_TOKEN_FILE ?? "/tmp/production-hub-gitlab-e2e-token";
const token = (process.env.GITLAB_TOKEN ?? readFileSync(tokenFile, "utf8")).trim();
if (!token) throw new Error("GITLAB_TOKEN missing");

const runId = process.env.ACCEPTANCE_RUN_ID ?? `MR-LIVE-${Date.now()}`;
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

async function api<T = Record<string, unknown>>(method: string, route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${gitlabBase}/api/v4${route}`, {
    method,
    headers: {
      "PRIVATE-TOKEN": token,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GITLAB_API_${res.status} ${method} ${route}: ${text.slice(0, 300)}`);
  return text ? (JSON.parse(text) as T) : ({} as T);
}

interface GitLabProject {
  id: number;
  name: string;
  path_with_namespace: string;
  http_url_to_repo: string;
  web_url: string;
}

async function ensurePrivateProject(name: string): Promise<GitLabProject> {
  const user = await api<{ username: string; id: number }>("GET", "/user");
  const fullPath = encodeURIComponent(`${user.username}/${name}`);
  try {
    return await api<GitLabProject>("GET", `/projects/${fullPath}`);
  } catch {
    return await api<GitLabProject>("POST", "/projects", {
      name,
      visibility: "private",
      initialize_with_readme: false,
    });
  }
}

function makeAskpass(dir: string): { askpass: string; env: NodeJS.ProcessEnv } {
  const askpass = path.join(dir, "askpass.sh");
  writeFileSync(
    askpass,
    `#!/bin/sh\ncase "$1" in\n  *sername*) printf '%s\\n' "oauth2" ;;\n  *) printf '%s\\n' "$GITLAB_ACCEPT_TOKEN" ;;\nesac\n`,
    { mode: 0o700 },
  );
  chmodSync(askpass, 0o700);
  return {
    askpass,
    env: {
      ...process.env,
      GIT_ASKPASS: askpass,
      GIT_TERMINAL_PROMPT: "0",
      GITLAB_ACCEPT_TOKEN: token,
      GIT_AUTHOR_NAME: "SkillHub Acceptance",
      GIT_AUTHOR_EMAIL: "acceptance@example.invalid",
      GIT_COMMITTER_NAME: "SkillHub Acceptance",
      GIT_COMMITTER_EMAIL: "acceptance@example.invalid",
    },
  };
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

function toLocalGitUrl(httpUrl: string): string {
  const u = new URL(httpUrl);
  const b = new URL(gitlabBase);
  u.protocol = b.protocol;
  u.host = b.host;
  return u.toString();
}

async function main() {
  const version = await api<{ version: string; revision: string }>("GET", "/version");
  const bot = await api<{ id: number; username: string }>("GET", "/user");
  console.log("GITLAB_VERSION:", version.version, version.revision, "USER:", bot.username);

  const root = mkdtempSync(path.join(os.tmpdir(), "gitlab-mr-live-"));
  const batchStore = new WorkspaceDeliveryBatchStore(path.join(root, "batches.db"));
  const { env } = makeAskpass(root);
  try {
    // 1. Ensure 5 isolated private projects under bot namespace
    const projA = await ensurePrivateProject("mr-e2e-demo-app");
    const projB = await ensurePrivateProject("mr-e2e-demo-bsp");
    const projC = await ensurePrivateProject("mr-e2e-demo-common");
    const projD = await ensurePrivateProject("mr-e2e-demo-vendor");
    const projManifest = await ensurePrivateProject("mr-e2e-manifest");

    const urlA = toLocalGitUrl(projA.http_url_to_repo);
    const urlB = toLocalGitUrl(projB.http_url_to_repo);
    const urlC = toLocalGitUrl(projC.http_url_to_repo);
    const urlD = toLocalGitUrl(projD.http_url_to_repo);
    const urlM = toLocalGitUrl(projManifest.http_url_to_repo);

    // 2. Prepare §7.1 fixture locally and push baseline to GitLab (remote='local')
    const fixtureMeta = JSON.parse(
      execFileSync(
        "python3",
        ["scripts/e2e/prepare-multi-repo-demo.py", "--output-dir", path.join(root, "fx"), "--run-id", runId],
        { encoding: "utf8" },
      ),
    ) as { workspacePath: string };
    const demo = fixtureMeta.workspacePath;

    const bindAndPushMain = (dir: string, url: string) => {
      git(dir, ["remote", "set-url", "local", url], env);
      const existing = git(dir, ["ls-remote", "--heads", "local", "refs/heads/main"], env);
      if (existing) {
        git(dir, ["fetch", "local", "main"], env);
        git(dir, ["reset", "--hard", "FETCH_HEAD"], env);
      } else {
        git(dir, ["push", "local", "main:refs/heads/main"], env);
      }
      return git(dir, ["rev-parse", "HEAD"], env);
    };
    const headA = bindAndPushMain(demo, urlA);
    const headB = bindAndPushMain(path.join(demo, "bsp"), urlB);
    const headC = bindAndPushMain(path.join(demo, "meta-common"), urlC);
    bindAndPushMain(path.join(demo, "vendor"), urlD);
    bindAndPushMain(path.join(root, "fx", "manifest-work"), urlM);
    console.log("PROJECTS_READY:", {
      A: projA.path_with_namespace,
      B: projB.path_with_namespace,
      C: projC.path_with_namespace,
      D: projD.path_with_namespace,
      M: projManifest.path_with_namespace,
    });

    // 3. Create live GitLab Issue on Project A
    const issue = await api<{ iid: number; web_url: string }>("POST", `/projects/${projA.id}/issues`, {
      title: `[multi-repo acceptance] ${runId}`,
      description: `Set meta-app/version.c and bsp/meta-board/board.c to ${runId} so build/demo prints A=${runId} B=${runId} C=stable`,
      labels: "skillhub-run",
    });
    console.log("ISSUE_CREATED:", issue.iid, issue.web_url);

    // 4. Snapshot baselines, edit A and B (zero changes to C & D)
    const versionFile = path.join(demo, "meta-app", "version.c");
    const boardFile = path.join(demo, "bsp", "meta-board", "board.c");
    const baseVersionBytes = readFileSync(versionFile);
    const baseBoardBytes = readFileSync(boardFile);
    const baseIndexA = readFileSync(path.join(demo, ".git", "index"));

    writeFileSync(versionFile, `const char *app_version(void) {\n    return "${runId}";\n}\n`);
    writeFileSync(boardFile, `const char *board_version(void) {\n    return "${runId}";\n}\n`);

    // 5. Real build & binary test
    execFileSync("make", ["-B", "all"], { cwd: demo, stdio: "pipe" });
    const testOut = execFileSync("bash", ["tests/check-output.sh"], { cwd: demo, encoding: "utf8" });
    assert.ok(testOut.includes(`ACTUAL=A=${runId} B=${runId} C=stable`));
    console.log("BUILD_AND_TEST_OK:", testOut.trim().replace(/\n/g, " | "));

    // 6. Create temp-index commits & push A and B via remote 'local' to REAL GitLab CE 11.11.8
    const branchA = `skillhub/mr-a-${runId.toLowerCase()}`;
    const branchB = `skillhub/mr-b-${runId.toLowerCase()}`;
    const makeTempCommit = (repoDir: string, baseSha: string, relFile: string, branchName: string): string => {
      const tmpIndex = path.join(root, `idx-${path.basename(repoDir)}`);
      const cEnv = { ...env, GIT_INDEX_FILE: tmpIndex };
      execFileSync("git", ["read-tree", baseSha], { cwd: repoDir, env: cEnv });
      execFileSync("git", ["add", relFile], { cwd: repoDir, env: cEnv });
      const treeSha = execFileSync("git", ["write-tree"], { cwd: repoDir, env: cEnv, encoding: "utf8" }).trim();
      const sha = execFileSync("git", ["commit-tree", treeSha, "-p", baseSha, "-m", `feat: ${runId}`], {
        cwd: repoDir,
        env: cEnv,
        encoding: "utf8",
      }).trim();
      git(repoDir, ["update-ref", `refs/heads/${branchName}`, sha], env);
      return sha;
    };
    const commitA = makeTempCommit(demo, headA, "meta-app/version.c", branchA);
    const commitB = makeTempCommit(path.join(demo, "bsp"), headB, "meta-board/board.c", branchB);

    const pushEnvCred = {
      GITLAB_ACCEPT_TOKEN: { type: "http-token" as const, tokenEnv: "GITLAB_ACCEPT_TOKEN", username: "oauth2" },
    };
    process.env.GITLAB_ACCEPT_TOKEN = token;
    const pushA = await pushGitPublication({
      workspacePath: demo,
      repositoryUrl: urlA,
      branchName: branchA,
      branchPrefix: "skillhub/",
      defaultBranch: "main",
      protectedBranches: ["main"],
      commitSha: commitA,
      allowedPushRemote: "local",
      credentialRef: "GITLAB_ACCEPT_TOKEN",
      credentials: pushEnvCred,
    });
    const pushB = await pushGitPublication({
      workspacePath: path.join(demo, "bsp"),
      repositoryUrl: urlB,
      branchName: branchB,
      branchPrefix: "skillhub/",
      defaultBranch: "main",
      protectedBranches: ["main"],
      commitSha: commitB,
      allowedPushRemote: "local",
      credentialRef: "GITLAB_ACCEPT_TOKEN",
      credentials: pushEnvCred,
    });
    assert.equal(pushA.remoteCommitSha, commitA);
    assert.equal(pushB.remoteCommitSha, commitB);
    // Verify user HEAD & index untouched
    assert.equal(git(demo, ["rev-parse", "HEAD"], env), headA);
    assert.deepEqual(readFileSync(path.join(demo, ".git", "index")), baseIndexA);
    console.log("PUSHED_A_B_OK:", commitA.slice(0, 12), commitB.slice(0, 12));

    // 7. Create REAL GitLab MRs on Project A and Project B (same IID test possible across distinct projects!)
    const mrA = await api<{ iid: number; web_url: string; sha: string }>(
      "POST",
      `/projects/${projA.id}/merge_requests`,
      { source_branch: branchA, target_branch: "main", title: `[${runId}] app version update`, description: "Initial user note A." },
    );
    const mrB = await api<{ iid: number; web_url: string; sha: string }>(
      "POST",
      `/projects/${projB.id}/merge_requests`,
      { source_branch: branchB, target_branch: "main", title: `[${runId}] bsp board update`, description: "Initial user note B." },
    );
    console.log("MRS_CREATED:", { mrA: { iid: mrA.iid, url: mrA.web_url }, mrB: { iid: mrB.iid, url: mrB.web_url } });

    // 8. Freeze DeliveryBatch + sync managed MR descriptions + verify readback
    const subjectRevision = computeWorkspaceSubjectRevision({
      environmentIdentity: "wsl2-gitlab-11.11.8",
      verificationConfigRevision: "v1",
      repositories: [
        { repositoryId: "demo-app", repositoryPath: ".", baseCommit: headA, headCommit: headA, baselineDigest: sha256(baseVersionBytes), indexDigest: sha256(baseIndexA), contentRevision: sha256(readFileSync(versionFile)) },
        { repositoryId: "demo-bsp", repositoryPath: "bsp", baseCommit: headB, headCommit: headB, baselineDigest: sha256(baseBoardBytes), indexDigest: sha256(readFileSync(path.join(demo, "bsp", ".git", "index"))), contentRevision: sha256(readFileSync(boardFile)) },
        { repositoryId: "demo-common", repositoryPath: "meta-common", baseCommit: headC, headCommit: headC, baselineDigest: sha256("c"), indexDigest: sha256("c"), contentRevision: sha256("c") },
      ],
    });
    const batch = batchStore.freeze({
      workItemId: `wi-${runId}`,
      workAttemptId: `att-${runId}`,
      subjectRevision,
      members: [
        { repositoryId: "demo-app", targetProject: projA.path_with_namespace, targetBranch: "main", policyRevision: 1, approvalRequired: true, changeSummary: { baseCommit: headA, changedFiles: ["meta-app/version.c"], addedFiles: [], deletedFiles: [], diffStat: { filesChanged: 1, insertions: 1, deletions: 1 }, contentRevision: sha256(readFileSync(versionFile)) } },
        { repositoryId: "demo-bsp", targetProject: projB.path_with_namespace, targetBranch: "main", policyRevision: 1, approvalRequired: true, changeSummary: { baseCommit: headB, changedFiles: ["meta-board/board.c"], addedFiles: [], deletedFiles: [], diffStat: { filesChanged: 1, insertions: 1, deletions: 1 }, contentRevision: sha256(readFileSync(boardFile)) } },
      ],
    });

    const relatedMrUrls = [mrA.web_url, mrB.web_url];
    const descA = renderManagedDeliveryDescription({
      deliveryBatchId: batch.batchId,
      workItemId: `wi-${runId}`,
      sourceIssueRef: issue.web_url,
      repositoryId: "demo-app",
      repositorySummary: "meta-app/version.c",
      jointBuildSummary: "make -B all passed",
      jointTestSummary: `A=${runId} B=${runId} C=stable`,
      reviewSummary: "read-only snapshot verified",
      subjectRevision,
      preexistingImpactSummary: "none",
      relatedMrUrls,
    });
    const descB = renderManagedDeliveryDescription({
      deliveryBatchId: batch.batchId,
      workItemId: `wi-${runId}`,
      sourceIssueRef: issue.web_url,
      repositoryId: "demo-bsp",
      repositorySummary: "meta-board/board.c",
      jointBuildSummary: "make -B all passed",
      jointTestSummary: `A=${runId} B=${runId} C=stable`,
      reviewSummary: "read-only snapshot verified",
      subjectRevision,
      preexistingImpactSummary: "none",
      relatedMrUrls,
    });

    const projMap = new Map<string, { projectId: number; iid: number }>([
      ["demo-app", { projectId: projA.id, iid: mrA.iid }],
      ["demo-bsp", { projectId: projB.id, iid: mrB.iid }],
    ]);
    const descSync = await syncBatchDescriptions({
      store: batchStore,
      batch,
      targets: [
        { repositoryId: "demo-app", changeRequestId: `cr-${projA.id}-${mrA.iid}`, changeRequestUrl: mrA.web_url, managedBlock: descA.managedBlock, desiredDigest: descA.desiredDigest },
        { repositoryId: "demo-bsp", changeRequestId: `cr-${projB.id}-${mrB.iid}`, changeRequestUrl: mrB.web_url, managedBlock: descB.managedBlock, desiredDigest: descB.desiredDigest },
      ],
      adapter: {
        readDescription: async (t) => {
          const info = projMap.get(t.repositoryId)!;
          const res = await api<{ description: string }>("GET", `/projects/${info.projectId}/merge_requests/${info.iid}`);
          return res.description ?? "";
        },
        updateDescription: async (t, description) => {
          const info = projMap.get(t.repositoryId)!;
          await api("PUT", `/projects/${info.projectId}/merge_requests/${info.iid}`, { description });
        },
      },
    });
    assert.equal(descSync.allSynced, true);
    console.log("DESCRIPTIONS_SYNCED_OK");

    // 9. Post & readback single Issue delivery comment (P0-1 idempotent check)
    const issueSync = await syncBatchIssueComment({
      store: batchStore,
      batch,
      source: { kind: "gitlab-issue", gitlabInstance: gitlabBase, projectId: projA.id, issueIid: issue.iid },
      expectedMrUrls: relatedMrUrls,
      adapter: {
        findCommentByMarker: async (marker) => {
          const notes = await api<Array<{ id: number; body: string }>>("GET", `/projects/${projA.id}/issues/${issue.iid}/notes`);
          return notes.filter((n) => n.body.includes(marker)).map((n) => ({ id: String(n.id), body: n.body }));
        },
        createComment: async (body) => {
          const note = await api<{ id: number }>("POST", `/projects/${projA.id}/issues/${issue.iid}/notes`, { body });
          return { id: String(note.id) };
        },
        readComment: async (id) => {
          const note = await api<{ id: number; body: string }>("GET", `/projects/${projA.id}/issues/${issue.iid}/notes/${id}`);
          return { id: String(note.id), body: note.body };
        },
      },
    });
    assert.equal(issueSync.synced, true);
    console.log("ISSUE_SYNCED_OK:", issueSync.commentId);

    // 10. Confirm 4-stage batch completion = true
    const finalFacts = evaluateFrozenDeliveryBatch({
      batch,
      issueRequired: true,
      issueEvidence: { batchId: batch.batchId, workAttemptId: batch.workAttemptId, subjectRevision, verified: true },
      members: [
        { batchId: batch.batchId, workAttemptId: batch.workAttemptId, subjectRevision, repositoryId: "demo-app", targetProject: projA.path_with_namespace, targetBranch: "main", policyRevision: 1, publicationId: `pub-a-${runId}`, approvalSatisfied: true, pushedCommit: commitA, verifiedRemoteCommit: pushA.remoteCommitSha, changeRequestId: `cr-${projA.id}-${mrA.iid}`, changeRequestVerified: true, descriptionSynced: true },
        { batchId: batch.batchId, workAttemptId: batch.workAttemptId, subjectRevision, repositoryId: "demo-bsp", targetProject: projB.path_with_namespace, targetBranch: "main", policyRevision: 1, publicationId: `pub-b-${runId}`, approvalSatisfied: true, pushedCommit: commitB, verifiedRemoteCommit: pushB.remoteCommitSha, changeRequestId: `cr-${projB.id}-${mrB.iid}`, changeRequestVerified: true, descriptionSynced: true },
      ],
    });
    assert.equal(finalFacts.complete, true);
    console.log("FOUR_STAGE_FACTS_OK:", finalFacts);

    // 11. Scheme C: changes retained, then manual restore restores exact baseline while live GitLab MRs stay open!
    const items: WorkspaceRestoreItem[] = [
      { repositoryId: "demo-app", repositoryPath: ".", relativePath: "meta-app/version.c", baseline: { pathBytes: Buffer.from("meta-app/version.c"), baselineState: "present", type: "file", mode: 0o100644, content: baseVersionBytes }, taskEnd: inspectFilesystemFingerprint(versionFile) },
      { repositoryId: "demo-bsp", repositoryPath: "bsp", relativePath: "meta-board/board.c", baseline: { pathBytes: Buffer.from("meta-board/board.c"), baselineState: "present", type: "file", mode: 0o100644, content: baseBoardBytes }, taskEnd: inspectFilesystemFingerprint(boardFile) },
    ];
    assert.equal(previewWorkspaceRestore({ workspaceRoot: demo, items }).canApply, true);
    applyWorkspaceRestore({ workspaceRoot: demo, items, operator: "gitlab-acceptance" });
    assert.deepEqual(readFileSync(versionFile), baseVersionBytes);
    assert.deepEqual(readFileSync(boardFile), baseBoardBytes);

    // Confirm both live GitLab MRs are still opened and reachable
    const readMrA = await api<{ state: string }>("GET", `/projects/${projA.id}/merge_requests/${mrA.iid}`);
    const readMrB = await api<{ state: string }>("GET", `/projects/${projB.id}/merge_requests/${mrB.iid}`);
    assert.equal(readMrA.state, "opened");
    assert.equal(readMrB.state, "opened");
    console.log("SCHEME_C_RESTORE_AND_MR_ACCESSIBLE_OK");
  } finally {
    batchStore.close();
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
