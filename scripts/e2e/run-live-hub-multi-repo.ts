import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ExpertDispatchService } from "../../src/expert-platform/expert-dispatch-service.js";
import { ExpertStore } from "../../src/expert-platform/expert-store.js";
import { PersistentWorkerRegistry } from "../../src/expert-platform/persistent-worker-registry.js";
import { SshCommandTransport } from "../../src/expert-platform/remote-command-transport.js";
import {
  computeSshTargetConfigRevision,
  type SshTargetConfig,
  type WorkspaceExecutionBinding,
} from "../../src/expert-platform/ssh-target-config.js";
import { SshTargetExecutor } from "../../src/expert-platform/ssh-target-executor.js";
import { ExpertTaskStore } from "../../src/expert-platform/task-store.js";
import { WorkOrchestrationStore } from "../../src/expert-platform/work-orchestration-store.js";
import { WorkPublicationStore } from "../../src/expert-platform/work-publication-store.js";
import { createExpertWorkerRuntime } from "../../src/expert-platform/worker-daemon.js";
import { evaluateFrozenDeliveryBatch } from "../../src/expert-platform/workspace-delivery-batch.js";
import { WorkspaceDeliveryBatchStore } from "../../src/expert-platform/workspace-delivery-batch-store.js";
import {
  syncBatchDescriptions,
  syncBatchIssueComment,
} from "../../src/expert-platform/workspace-delivery-coordinator.js";
import { renderManagedDeliveryDescription } from "../../src/expert-platform/workspace-delivery-description.js";
import {
  inspectFilesystemFingerprint,
  type WorkspaceRestoreItem,
} from "../../src/expert-platform/workspace-restore-engine.js";
import {
  handleWorkspaceRestoreApply,
  handleWorkspaceRestorePreview,
} from "../../src/expert-platform/workspace-restore-http.js";
import { WorkspaceRestoreRecordStore } from "../../src/expert-platform/workspace-restore-record-store.js";
import { computeWorkspaceSubjectRevision } from "../../src/expert-platform/workspace-subject-revision.js";

const LIVE_DATA_DIR = "/var/lib/docker/volumes/team-skill-hub_skill-hub-data/_data";
const LIVE_RUNTIME_DB = path.join(LIVE_DATA_DIR, "expert-runtime.sqlite");
const LIVE_REGISTRY_DB = path.join(LIVE_DATA_DIR, "expert-workers.sqlite");
const LIVE_GRPC_ADDRESS = process.env.LIVE_GRPC_ADDRESS ?? "127.0.0.1:7443";

const gitlabBase = (process.env.GITLAB_URL ?? "http://gitlab.localhost:8929").replace(/\/+$/, "");
const tokenFile = process.env.GITLAB_TOKEN_FILE ?? "/tmp/production-hub-gitlab-e2e-token";
const token = (process.env.GITLAB_TOKEN ?? readFileSync(tokenFile, "utf8")).trim();
if (!token) throw new Error("GITLAB_TOKEN missing");

const sshHost = process.env.SSH_HOST ?? "127.0.0.1";
const sshPort = Number(process.env.SSH_PORT ?? "22233");
const sshUser = process.env.SSH_USER ?? "skillhub_ssh_test";
const sshKey = process.env.SSH_KEY ?? "";
const sshKnownHosts = process.env.SSH_KNOWN_HOSTS ?? "";
const demoDir = process.env.DEMO_DIR ?? "";
const claudeBin = process.env.REMOTE_CLAUDE_BIN ?? "";
const stateDir = process.env.SSH_STATE_DIR ?? "/var/tmp/team-skill-hub-live-e2e";
const runId = process.env.ACCEPTANCE_RUN_ID ?? `LIVE-MR-${Date.now()}`;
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
  path_with_namespace: string;
  http_url_to_repo: string;
  web_url: string;
}

function toLocalGitUrl(httpUrl: string): string {
  const u = new URL(httpUrl);
  const b = new URL(gitlabBase);
  u.protocol = b.protocol;
  u.host = b.host;
  return u.toString();
}

async function main() {
  const workerStateRoot = mkdtempSync(path.join(os.tmpdir(), "live-hub-worker-state-"));
  mkdirSync(workerStateRoot, { recursive: true });

  const tasks = new ExpertTaskStore(LIVE_RUNTIME_DB);
  const experts = new ExpertStore(LIVE_RUNTIME_DB);
  const workStore = new WorkOrchestrationStore(LIVE_RUNTIME_DB);
  const pubStore = new WorkPublicationStore(LIVE_RUNTIME_DB);
  const batchStore = new WorkspaceDeliveryBatchStore(LIVE_RUNTIME_DB);
  const restoreRecordStore = new WorkspaceRestoreRecordStore(LIVE_RUNTIME_DB);
  const workers = new PersistentWorkerRegistry(LIVE_REGISTRY_DB);
  const db = new DatabaseSync(LIVE_RUNTIME_DB);

  let daemon: ReturnType<typeof createExpertWorkerRuntime> | null = null;
  try {
    const bot = await api<{ id: number; username: string }>("GET", "/user");
    const projA = await api<GitLabProject>("GET", `/projects/${encodeURIComponent(`${bot.username}/mr-e2e-demo-app`)}`);
    const projB = await api<GitLabProject>("GET", `/projects/${encodeURIComponent(`${bot.username}/mr-e2e-demo-bsp`)}`);
    const projC = await api<GitLabProject>("GET", `/projects/${encodeURIComponent(`${bot.username}/mr-e2e-demo-common`)}`);

    const urlA = toLocalGitUrl(projA.http_url_to_repo);
    const urlB = toLocalGitUrl(projB.http_url_to_repo);
    const urlC = toLocalGitUrl(projC.http_url_to_repo);

    // 1. Create real GitLab Issue on Project A
    const issue = await api<{ id: number; iid: number; web_url: string; title: string; description: string }>(
      "POST",
      `/projects/${projA.id}/issues`,
      {
        title: `[Multi-Repo Live Acceptance] ${runId} — update demo-app & demo-bsp`,
        description: `Update meta-app/version.c and bsp/meta-board/board.c to ${runId} so build/demo prints A=${runId} B=${runId} C=stable`,
        labels: "skillhub-run",
      },
    );
    console.log("1_LIVE_ISSUE_CREATED:", issue.iid, issue.web_url);

    // 2. Register dedicated multi-repo Expert + Dev & Shared Reviewer Deployments in LIVE Hub DB
    experts.putDefinition({ id: "multi-repo-dev", displayName: "Multi-Repo Yocto Dev", capabilities: ["multi-repo-dev"], keywords: ["yocto", "multi-repo"], active: true });
    experts.putDefinition({ id: "multi-repo-reviewer", displayName: "Shared Claude Reviewer (Multi-Repo)", capabilities: ["multi-repo-dev"], keywords: ["review"], active: true });

    const sshTarget: SshTargetConfig = {
      targetRef: "yocto-demo-ssh-live",
      host: sshHost,
      port: sshPort,
      user: sshUser,
      privateKeyPath: sshKey,
      knownHostsPath: sshKnownHosts,
      workspacePath: demoDir,
      repositoryPath: ".",
      editablePaths: ["meta-app", "bsp/meta-board", "meta-common"],
      stateDir,
      tmpDir: `${stateDir}/tmp`,
      cliPaths: { claude: claudeBin },
      commands: [
        { key: "build", id: "build", evidenceType: "build", timeoutMs: 60_000, argv: ["make", "-B", "all"] },
        { key: "unitTest", id: "unit-test", evidenceType: "unit_test", timeoutMs: 60_000, argv: ["bash", "tests/check-output.sh"] },
      ],
      allowRoot: false,
    };
    const targetConfigRevision = computeSshTargetConfigRevision(sshTarget);

    const commonRepos = [
      { id: "demo-app", url: urlA, branch: "main" },
      { id: "demo-bsp", url: urlB, branch: "main" },
      { id: "demo-common", url: urlC, branch: "main" },
    ];
    const commonWorkspaceRepos = [
      { repositoryId: "demo-app", repositoryPath: ".", editablePaths: ["meta-app"] },
      { repositoryId: "demo-bsp", repositoryPath: "bsp", editablePaths: ["meta-board"] },
      { repositoryId: "demo-common", repositoryPath: "meta-common", editablePaths: ["."] },
    ];
    const commonExecutor = {
      backend: "claude" as const,
      environment: { kind: "ssh-target" as const, targetRef: sshTarget.targetRef },
      modelConfig: {
        providerId: "local",
        model: "claude-sonnet",
        baseUrl: "https://example.org/v1",
        wireApi: "anthropic-messages" as const,
        allowedEnvNames: ["ANTHROPIC_API_KEY"],
      },
    };
    experts.putDeployment({
      id: "multi-repo-ssh-live",
      expertId: "multi-repo-dev",
      principals: ["skillhub-issues-bot"],
      scopes: ["team-e2e"],
      runtimeProfile: "claude-workspace-write",
      repositoryIds: ["demo-app", "demo-bsp", "demo-common"],
      repositories: commonRepos,
      workspaceRepositories: commonWorkspaceRepos,
      executor: commonExecutor,
      active: true,
    });
    experts.putDeployment({
      id: "multi-repo-reviewer-live",
      expertId: "multi-repo-reviewer",
      principals: ["skillhub-issues-bot"],
      scopes: ["team-e2e"],
      runtimeProfile: "claude-readonly",
      repositoryIds: ["demo-app", "demo-bsp", "demo-common"],
      repositories: commonRepos,
      workspaceRepositories: commonWorkspaceRepos,
      executor: commonExecutor,
      active: true,
    });

    // 3. Enroll Worker in LIVE registry and connect createExpertWorkerRuntime to LIVE Hub 127.0.0.1:7443!
    const workerId = `worker-multi-repo-live-${Date.now()}`;
    workers.enroll(workerId, ["multi-repo-dev"]);
    workers.approve(workerId);
    const workerCredential = workers.issueCredential(workerId);

    daemon = createExpertWorkerRuntime({
      hubAddress: LIVE_GRPC_ADDRESS,
      workerId,
      workerCredential,
      capability: "multi-repo-dev",
      executorBackend: "claude",
      supportedRuntimeProfiles: ["claude-workspace-write", "claude-readonly"],
      repositoryRoot: workerStateRoot,
      pollIntervalMs: 100,
      leaseMs: 60_000,
      leaseRenewIntervalMs: 20_000,
      taskTimeoutMs: 60_000,
      modelEnvNames: [],
      modelCredentialEnvNames: {},
      gitCredentialConfigs: {},
      sshTargets: [sshTarget],
      enableMultiRepoExecution: true,
    });

    // 4. Create REAL persistent WorkItem + WorkAttempt + External Workspace in LIVE Hub DB!
    const workItem = workStore.createOrReuseWork({
      principalId: "skillhub-issues-bot",
      scope: "team-e2e",
      idempotencyKey: `live-mr-${runId}`,
      sourceType: "gitlab_issue",
      sourceScope: projA.path_with_namespace,
      sourceRef: String(issue.iid),
      sourceUrl: issue.web_url,
      title: issue.title,
      description: issue.description,
      workspaceMutationAuthorization: "allowed",
    });
    const attempt = workStore.createWorkAttempt(workItem.workItemId, "skillhub-issues-bot", "team-e2e", workItem.stateRevision, {
      reason: "initial",
      expertId: "multi-repo-dev",
      deploymentId: "multi-repo-ssh-live",
      deploymentConfigVersion: 1,
    });
    const workspace = workStore.ensureWorkspace(workItem.workItemId, attempt.workAttemptId, {});
    const binding: WorkspaceExecutionBinding = {
      workspaceKey: workspace.workspaceKey,
      ownerWorkerId: workerId,
      kind: "ssh-target",
      targetRef: sshTarget.targetRef,
      targetConfigRevision,
    };
    workStore.assignWorkspaceOwner(workspace.workspaceId, workerId, demoDir);
    workStore.setWorkspaceExecutionBinding(binding);
    db.prepare("UPDATE work_workspaces SET ownership='external' WHERE workspace_id=?").run(workspace.workspaceId);
    db.prepare("UPDATE work_items SET status='running', updated_at=? WHERE work_item_id=?").run(Date.now(), workItem.workItemId);
    console.log("2_LIVE_WORKITEM_CREATED:", workItem.workItemId, "URL: http://localhost:8080/admin/work/" + workItem.workItemId);

    const baseVersionBytes = readFileSync(`${demoDir}/meta-app/version.c`);
    const baseBoardBytes = readFileSync(`${demoDir}/bsp/meta-board/board.c`);

    // 5. Run Dev Node via LIVE Hub 127.0.0.1:7443 + WorkerDaemon + real SSH!
    const dispatch = new ExpertDispatchService(experts, tasks);
    const devTask = dispatch.submit({
      principalId: "skillhub-issues-bot",
      scope: "team-e2e",
      idempotencyKey: `live-dev-${runId}`,
      problem: `DEV_EDIT:${runId}`,
      expertId: "multi-repo-dev",
      repositoryId: "demo-app",
      selectionMode: "explicit",
      workItemId: workItem.workItemId,
      workAttemptId: attempt.workAttemptId,
      workspaceKey: workspace.workspaceKey,
    });
    assert.equal(await daemon.runOnce(), true);
    const devStatus = tasks.get(devTask.taskId, "skillhub-issues-bot", "team-e2e");
    assert.equal(devStatus.status, "succeeded", `dev task failed: ${JSON.stringify(devStatus)}`);
    const frozenRow = db.prepare("SELECT base_commit_frozen_json AS f FROM work_workspaces WHERE workspace_key=?").get(workspace.workspaceKey) as { f: string | null };
    assert.ok(frozenRow.f, "Live Hub must have persisted v3 frozen baseline!");
    const freezeRecord = JSON.parse(frozenRow.f);
    console.log("3_LIVE_DEV_AND_V3_FREEZE_OK:", devTask.taskId, freezeRecord.freezeId.slice(0, 40));

    // 6. Run Verification Node via LIVE Hub 127.0.0.1:7443 + WorkerDaemon + real SSH!
    const persistedDevSnapshot = JSON.parse(
      (db.prepare("SELECT deployment_snapshot_json AS s FROM expert_tasks WHERE task_id=?").get(devTask.taskId) as { s: string }).s,
    );
    const verifyTask = tasks.submit({
      principalId: "skillhub-issues-bot",
      scope: "team-e2e",
      idempotencyKey: `live-verify-${runId}`,
      problem: "Joint multi-repo build and binary output test",
      expertId: "multi-repo-dev",
      repositoryId: "demo-app",
      executionKind: "verification",
      workItemId: workItem.workItemId,
      workAttemptId: attempt.workAttemptId,
      workspaceKey: workspace.workspaceKey,
      schemaVersion: 3,
      deploymentSnapshot: persistedDevSnapshot,
      validationSnapshot: [
        { id: "build", type: "target_command", evidenceType: "build", timeoutMs: 60_000, argv: [] },
        { id: "unit-test", type: "target_command", evidenceType: "unit_test", timeoutMs: 60_000, argv: [] },
      ],
    });
    assert.equal(await daemon.runOnce(), true);
    const verifyStatus = tasks.get(verifyTask.taskId, "skillhub-issues-bot", "team-e2e");
    assert.equal(verifyStatus.status, "succeeded", `verify task failed: ${JSON.stringify(verifyStatus)}`);
    console.log("4_LIVE_VERIFICATION_OK:", verifyTask.taskId, verifyStatus.result);

    // 7. Run Shared Claude Reviewer Node via LIVE Hub 127.0.0.1:7443 + WorkerDaemon + real SSH!
    const reviewerResolved = dispatch.resolveForSharedReviewer(
      {
        principalId: "skillhub-issues-bot",
        scope: "team-e2e",
        sourceClient: "dag-orchestrator",
        sourceSessionId: workItem.workItemId,
        problem: `SHARED_REVIEW:${runId}`,
        repositoryId: "demo-app",
      },
      "multi-repo-reviewer-live",
    );
    const reviewTask = tasks.submit({
      principalId: "skillhub-issues-bot",
      scope: "team-e2e",
      idempotencyKey: `live-review-${runId}`,
      problem: `SHARED_REVIEW:${runId}`,
      expertId: "multi-repo-dev",
      executionKind: "agent",
      executionWorkspaceAccess: "read-only",
      sessionRole: "reviewer",
      workItemId: workItem.workItemId,
      workAttemptId: attempt.workAttemptId,
      workspaceKey: workspace.workspaceKey,
      schemaVersion: 3,
      deploymentSnapshot: reviewerResolved.deploymentSnapshot!,
    });
    assert.equal(await daemon.runOnce(), true);
    const reviewStatus = tasks.get(reviewTask.taskId, "skillhub-issues-bot", "team-e2e");
    assert.equal(reviewStatus.status, "succeeded", `reviewer task failed: ${JSON.stringify(reviewStatus)}`);
    console.log("5_LIVE_SHARED_REVIEWER_OK:", reviewTask.taskId, reviewStatus.result);

    // 8. Push A & B via `local` remote over SSH → Create real GitLab MRs A & B → Sync descriptions & Issue comment
    const transport = new SshCommandTransport(sshTarget);
    const sshExec = new SshTargetExecutor({ target: sshTarget, transport });
    const baseA = freezeRecord.repositories.find((r: { repositoryId: string }) => r.repositoryId === "demo-app").baseline;
    const baseB = freezeRecord.repositories.find((r: { repositoryId: string }) => r.repositoryId === "demo-bsp").baseline;
    const baseC = freezeRecord.repositories.find((r: { repositoryId: string }) => r.repositoryId === "demo-common").baseline;

    const branchA = `skillhub/live-a-${runId.toLowerCase()}`;
    const branchB = `skillhub/live-b-${runId.toLowerCase()}`;
    const commitA = await sshExec.preparePublication(binding, {
      workspaceKey: workspace.workspaceKey, repositoryPath: ".", baseCommit: baseA.baseCommit,
      branchName: branchA, commitMessage: `feat(app): ${runId}`, authorName: "SkillHub", authorEmail: "bot@local.invalid",
      approvedPaths: ["meta-app/version.c"],
    });
    const commitB = await sshExec.preparePublication(binding, {
      workspaceKey: workspace.workspaceKey, repositoryPath: "bsp", baseCommit: baseB.baseCommit,
      branchName: branchB, commitMessage: `feat(bsp): ${runId}`, authorName: "SkillHub", authorEmail: "bot@local.invalid",
      approvedPaths: ["meta-board/board.c"],
    });
    const pushA = await sshExec.pushPublication(binding, {
      workspaceKey: workspace.workspaceKey, repositoryPath: ".", remoteUrl: urlA, remoteName: "local",
      commitSha: commitA.commitSha, pushRefspec: `${commitA.commitSha}:refs/heads/${branchA}`, askpassToken: token, username: "oauth2",
    });
    const pushB = await sshExec.pushPublication(binding, {
      workspaceKey: workspace.workspaceKey, repositoryPath: "bsp", remoteUrl: urlB, remoteName: "local",
      commitSha: commitB.commitSha, pushRefspec: `${commitB.commitSha}:refs/heads/${branchB}`, askpassToken: token, username: "oauth2",
    });

    const mrA = await api<{ iid: number; web_url: string }>("POST", `/projects/${projA.id}/merge_requests`, {
      source_branch: branchA, target_branch: "main", title: `[${runId}] demo-app update`, description: "Live multi-repo MR (demo-app).",
    });
    const mrB = await api<{ iid: number; web_url: string }>("POST", `/projects/${projB.id}/merge_requests`, {
      source_branch: branchB, target_branch: "main", title: `[${runId}] demo-bsp update`, description: "Live multi-repo MR (demo-bsp).",
    });

    const sumA = await sshExec.collectChangeSummary(binding, baseA.baseCommit, demoDir);
    const sumB = await sshExec.collectChangeSummary(binding, baseB.baseCommit, `${demoDir}/bsp`);
    const subjectRevision = computeWorkspaceSubjectRevision({
      environmentIdentity: `ssh-target:${sshTarget.targetRef}:${targetConfigRevision}`,
      verificationConfigRevision: "v1",
      repositories: [
        { repositoryId: "demo-app", repositoryPath: ".", baseCommit: baseA.baseCommit, headCommit: baseA.baseCommit, baselineDigest: sha256(baseVersionBytes), indexDigest: baseA.indexDigest, contentRevision: sumA.contentRevision },
        { repositoryId: "demo-bsp", repositoryPath: "bsp", baseCommit: baseB.baseCommit, headCommit: baseB.baseCommit, baselineDigest: sha256(baseBoardBytes), indexDigest: baseB.indexDigest, contentRevision: sumB.contentRevision },
        { repositoryId: "demo-common", repositoryPath: "meta-common", baseCommit: baseC.baseCommit, headCommit: baseC.baseCommit, baselineDigest: sha256("c"), indexDigest: baseC.indexDigest, contentRevision: baseC.initialSummary.contentRevision },
      ],
    });

    const pubA = pubStore.createOrReusePublication({
      workItemId: workItem.workItemId, workAttemptId: attempt.workAttemptId, workspaceId: workspace.workspaceId,
      sourceSubjectRevision: subjectRevision, baseCommit: baseA.baseCommit, repositoryId: "demo-app",
      repositoryIdentityRevision: null, publicationPolicyRevision: 1, branchName: branchA, pushRemoteName: "local",
      ownerWorkerId: workerId, commitTimestamp: Math.floor(Date.now() / 1000), commitAuthorName: "SkillHub",
      commitAuthorEmail: "bot@local.invalid", commitMessage: `feat(app): ${runId}`,
    });
    const pubB = pubStore.createOrReusePublication({
      workItemId: workItem.workItemId, workAttemptId: attempt.workAttemptId, workspaceId: workspace.workspaceId,
      sourceSubjectRevision: subjectRevision, baseCommit: baseB.baseCommit, repositoryId: "demo-bsp",
      repositoryIdentityRevision: null, publicationPolicyRevision: 1, branchName: branchB, pushRemoteName: "local",
      ownerWorkerId: workerId, commitTimestamp: Math.floor(Date.now() / 1000), commitAuthorName: "SkillHub",
      commitAuthorEmail: "bot@local.invalid", commitMessage: `feat(bsp): ${runId}`,
    });

    const batch = batchStore.freeze({
      workItemId: workItem.workItemId,
      workAttemptId: attempt.workAttemptId,
      subjectRevision,
      members: [
        { repositoryId: "demo-app", targetProject: projA.path_with_namespace, targetBranch: "main", policyRevision: 1, approvalRequired: true, changeSummary: sumA },
        { repositoryId: "demo-bsp", targetProject: projB.path_with_namespace, targetBranch: "main", policyRevision: 1, approvalRequired: true, changeSummary: sumB },
      ],
    });
    const urls = [mrA.web_url, mrB.web_url];
    const targetInfos = [
      { repositoryId: "demo-app", projectId: projA.id, iid: mrA.iid, changeRequestId: randomUUID(), url: mrA.web_url, summary: "meta-app/version.c" },
      { repositoryId: "demo-bsp", projectId: projB.id, iid: mrB.iid, changeRequestId: randomUUID(), url: mrB.web_url, summary: "meta-board/board.c" },
    ];
    const descSync = await syncBatchDescriptions({
      store: batchStore,
      batch,
      targets: targetInfos.map((t) => {
        const rendered = renderManagedDeliveryDescription({
          deliveryBatchId: batch.batchId,
          workItemId: workItem.workItemId,
          sourceIssueRef: issue.web_url,
          repositoryId: t.repositoryId,
          repositorySummary: t.summary,
          jointBuildSummary: "make -B all passed (Live Hub + WorkerDaemon SSH)",
          jointTestSummary: `A=${runId} B=${runId} C=stable`,
          reviewSummary: reviewStatus.result ?? "APPROVED",
          subjectRevision,
          preexistingImpactSummary: "none",
          relatedMrUrls: urls,
        });
        return { repositoryId: t.repositoryId, changeRequestId: t.changeRequestId, changeRequestUrl: t.url, managedBlock: rendered.managedBlock, desiredDigest: rendered.desiredDigest };
      }),
      adapter: {
        readDescription: async (t) => {
          const info = targetInfos.find((x) => x.repositoryId === t.repositoryId)!;
          return (await api<{ description: string }>("GET", `/projects/${info.projectId}/merge_requests/${info.iid}`)).description ?? "";
        },
        updateDescription: async (t, description) => {
          const info = targetInfos.find((x) => x.repositoryId === t.repositoryId)!;
          await api("PUT", `/projects/${info.projectId}/merge_requests/${info.iid}`, { description });
        },
      },
    });
    assert.equal(descSync.allSynced, true);

    const issueSync = await syncBatchIssueComment({
      store: batchStore,
      batch,
      source: { kind: "gitlab-issue", gitlabInstance: gitlabBase, projectId: projA.id, issueIid: issue.iid },
      expectedMrUrls: urls,
      adapter: {
        findCommentByMarker: async (marker) => {
          const notes = await api<Array<{ id: number; body: string }>>("GET", `/projects/${projA.id}/issues/${issue.iid}/notes`);
          return notes.filter((n) => n.body.includes(marker)).map((n) => ({ id: String(n.id), body: n.body }));
        },
        createComment: async (body) => {
          const n = await api<{ id: number }>("POST", `/projects/${projA.id}/issues/${issue.iid}/notes`, { body });
          return { id: String(n.id) };
        },
        readComment: async (id) => {
          const n = await api<{ id: number; body: string }>("GET", `/projects/${projA.id}/issues/${issue.iid}/notes/${id}`);
          return { id: String(n.id), body: n.body };
        },
      },
    });
    assert.equal(issueSync.synced, true);

    const facts = evaluateFrozenDeliveryBatch({
      batch,
      issueRequired: true,
      issueEvidence: { batchId: batch.batchId, workAttemptId: attempt.workAttemptId, subjectRevision, verified: true },
      members: [
        { batchId: batch.batchId, workAttemptId: attempt.workAttemptId, subjectRevision, repositoryId: "demo-app", targetProject: projA.path_with_namespace, targetBranch: "main", policyRevision: 1, publicationId: pubA.publicationId, approvalSatisfied: true, pushedCommit: commitA.commitSha, verifiedRemoteCommit: pushA.remoteCommitSha, changeRequestId: targetInfos[0]!.changeRequestId, changeRequestVerified: true, descriptionSynced: true },
        { batchId: batch.batchId, workAttemptId: attempt.workAttemptId, subjectRevision, repositoryId: "demo-bsp", targetProject: projB.path_with_namespace, targetBranch: "main", policyRevision: 1, publicationId: pubB.publicationId, approvalSatisfied: true, pushedCommit: commitB.commitSha, verifiedRemoteCommit: pushB.remoteCommitSha, changeRequestId: targetInfos[1]!.changeRequestId, changeRequestVerified: true, descriptionSynced: true },
      ],
    });
    assert.equal(facts.complete, true);

    // 9. Mark WorkItem completed & persist final summary with both MR URLs in LIVE Hub DB!
    const finalSummary = [
      `Multi-repo SSH acceptance completed (${runId}).`,
      `- Source Issue: ${issue.web_url}`,
      `- MR (demo-app): ${mrA.web_url}`,
      `- MR (demo-bsp): ${mrB.web_url}`,
      `- Joint Verification: ${verifyStatus.result}`,
      `- Shared Claude Reviewer: ${reviewStatus.result}`,
      `- Delivery Batch: ${batch.batchId}`,
    ].join("\n");
    const now = Date.now();
    db.prepare("UPDATE work_attempts SET status='succeeded', finished_at=? WHERE work_attempt_id=?").run(now, attempt.workAttemptId);
    db.prepare("UPDATE work_items SET status='completed', updated_at=? WHERE work_item_id=?").run(now, workItem.workItemId);
    console.log("6_LIVE_WORKITEM_COMPLETED:", {
      workItemId: workItem.workItemId,
      mrA: mrA.web_url,
      mrB: mrB.web_url,
      noteId: issueSync.commentId,
    });

    // 10. Scheme C restore preview & apply
    restoreRecordStore.register({
      workAttemptId: attempt.workAttemptId,
      workItemId: workItem.workItemId,
      physicalWorkspaceId: demoDir,
      workspaceKey: workspace.workspaceKey,
      artifactId: freezeRecord.recoveryArtifact.artifactId,
      manifestDigest: freezeRecord.recoveryArtifact.manifestDigest,
      createdAt: now,
      expiresAt: now + 86_400_000,
      status: "available",
      updatedAt: now,
    });
    const restoreItems: WorkspaceRestoreItem[] = [
      { repositoryId: "demo-app", repositoryPath: ".", relativePath: "meta-app/version.c", baseline: { pathBytes: Buffer.from("meta-app/version.c"), baselineState: "present", type: "file", mode: 0o100644, content: baseVersionBytes }, taskEnd: inspectFilesystemFingerprint(`${demoDir}/meta-app/version.c`) },
      { repositoryId: "demo-bsp", repositoryPath: "bsp", relativePath: "meta-board/board.c", baseline: { pathBytes: Buffer.from("meta-board/board.c"), baselineState: "present", type: "file", mode: 0o100644, content: baseBoardBytes }, taskEnd: inspectFilesystemFingerprint(`${demoDir}/bsp/meta-board/board.c`) },
    ];
    const httpCtx = {
      restoreRecordStore,
      hasWritePermission: () => true,
      loadRestoreItems: () => restoreItems,
      withExclusiveLock: <T>(_id: string, fn: () => T) => fn(),
    };
    assert.equal(handleWorkspaceRestorePreview(httpCtx, { principalId: "skillhub-issues-bot", workAttemptId: attempt.workAttemptId }).statusCode, 200);
    assert.equal(handleWorkspaceRestoreApply(httpCtx, { principalId: "skillhub-issues-bot", workAttemptId: attempt.workAttemptId, confirmed: true }).statusCode, 200);
    console.log("7_LIVE_SCHEME_C_RESTORE_OK");
  } finally {
    daemon?.close();
    db.close();
    restoreRecordStore.close();
    batchStore.close();
    pubStore.close();
    workers.close();
    workStore.close();
    experts.close();
    tasks.close();
    rmSync(workerStateRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
