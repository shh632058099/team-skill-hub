import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { ExpertDispatchService } from "../../src/expert-platform/expert-dispatch-service.js";
import { ExpertStore } from "../../src/expert-platform/expert-store.js";
import { GitLabIssueInbox } from "../../src/expert-platform/gitlab-issue-inbox.js";
import { registerGitLabIssueWebhookRoute } from "../../src/expert-platform/gitlab-issue-webhook.js";
import { startExpertHubRuntimeFromEnv } from "../../src/expert-platform/hub-runtime.js";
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

const gitlabBase = (process.env.GITLAB_URL ?? "http://gitlab.localhost:8929").replace(/\/+$/, "");
const tokenFile = process.env.GITLAB_TOKEN_FILE ?? "/tmp/production-hub-gitlab-e2e-token";
const token = (process.env.GITLAB_TOKEN ?? readFileSync(tokenFile, "utf8")).trim();
if (!token) throw new Error("GITLAB_TOKEN missing");

const sshHost = process.env.SSH_HOST ?? "127.0.0.1";
const sshPort = Number(process.env.SSH_PORT ?? "22232");
const sshUser = process.env.SSH_USER ?? "skillhub_ssh_test";
const sshKey = process.env.SSH_KEY ?? "";
const sshKnownHosts = process.env.SSH_KNOWN_HOSTS ?? "";
const demoDir = process.env.DEMO_DIR ?? "";
const claudeBin = process.env.REMOTE_CLAUDE_BIN ?? "";
const stateDir = process.env.SSH_STATE_DIR ?? "/var/tmp/team-skill-hub-daemon-e2e";
const runId = process.env.ACCEPTANCE_RUN_ID ?? `DAEMON-E2E-${Date.now()}`;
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
  const root = mkdtempSync(path.join(os.tmpdir(), "daemon-webhook-e2e-"));
  const runtimeDb = path.join(root, "runtime.db");
  const registryDb = path.join(root, "workers.db");
  const repoRoot = path.join(root, "worker-state");
  mkdirSync(repoRoot, { recursive: true });

  // 1. Start real Hub gRPC runtime (with WorkspaceRecoveryArtifactStore + recoveryUploadRoot!)
  const hubRuntime = await startExpertHubRuntimeFromEnv({
    EXPERT_RUNTIME_DB: runtimeDb,
    EXPERT_WORKER_REGISTRY_DB: registryDb,
    EXPERT_GRPC_ADDRESS: "127.0.0.1:0",
  });
  assert.ok(hubRuntime, "Hub gRPC runtime must start");

  const tasks = new ExpertTaskStore(runtimeDb);
  const experts = new ExpertStore(runtimeDb);
  const workStore = new WorkOrchestrationStore(runtimeDb);
  const workers = new PersistentWorkerRegistry(registryDb);
  const inbox = new GitLabIssueInbox(runtimeDb);
  const batchStore = new WorkspaceDeliveryBatchStore(runtimeDb);
  const restoreRecordStore = new WorkspaceRestoreRecordStore(runtimeDb);
  const db = new DatabaseSync(runtimeDb);

  // Start real GitLab Webhook Fastify HTTP server
  const webhookSecret = "mr-e2e-webhook-secret-2026";
  const app = Fastify();
  registerGitLabIssueWebhookRoute(app, inbox, { secret: webhookSecret, instanceUrl: gitlabBase });
  const webhookUrl = await app.listen({ host: "127.0.0.1", port: 0 });

  let daemon: ReturnType<typeof createExpertWorkerRuntime> | null = null;
  try {
    const bot = await api<{ id: number; username: string }>("GET", "/user");
    const projA = await api<GitLabProject>("GET", `/projects/${encodeURIComponent(`${bot.username}/mr-e2e-demo-app`)}`);
    const projB = await api<GitLabProject>("GET", `/projects/${encodeURIComponent(`${bot.username}/mr-e2e-demo-bsp`)}`);
    const projC = await api<GitLabProject>("GET", `/projects/${encodeURIComponent(`${bot.username}/mr-e2e-demo-common`)}`);

    const urlA = toLocalGitUrl(projA.http_url_to_repo);
    const urlB = toLocalGitUrl(projB.http_url_to_repo);
    const urlC = toLocalGitUrl(projC.http_url_to_repo);

    // 2. Create real GitLab Issue on Project A & deliver real signed Webhook to Hub
    const issue = await api<{ id: number; iid: number; web_url: string; title: string; description: string }>(
      "POST",
      `/projects/${projA.id}/issues`,
      {
        title: `[Webhook+Daemon+Reviewer E2E] ${runId}`,
        description: `Update meta-app/version.c and bsp/meta-board/board.c to ${runId}`,
        labels: "skillhub-run",
      },
    );
    const webhookRes = await fetch(`${webhookUrl}/api/integrations/gitlab/issues/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitlab-event": "Issue Hook",
        "x-gitlab-token": webhookSecret,
      },
      body: JSON.stringify({
        object_kind: "issue",
        event_type: "issue",
        user: { username: bot.username, name: bot.username },
        project: { id: projA.id, path_with_namespace: projA.path_with_namespace, web_url: `${gitlabBase}/${projA.path_with_namespace}` },
        object_attributes: {
          id: issue.id,
          iid: issue.iid,
          project_id: projA.id,
          title: issue.title,
          description: issue.description,
          state: "opened",
          action: "open",
          url: `${gitlabBase}/${projA.path_with_namespace}/issues/${issue.iid}`,
          updated_at: new Date().toISOString(),
        },
        labels: [{ title: "skillhub-run" }],
      }),
    });
    assert.equal(webhookRes.status, 202, `expected webhook HTTP 202, got ${webhookRes.status}`);
    const queuedEvent = inbox.claimNext(Date.now());
    assert.ok(queuedEvent, "Webhook event must be durably enqueued in GitLabIssueInbox");
    console.log("1_WEBHOOK_ACCEPTED:", { issueIid: issue.iid, url: issue.web_url, inboxEventId: queuedEvent.id });

    // 3. Configure real Multi-Repo Developer Deployment + Shared Claude Reviewer Deployment
    experts.putDefinition({ id: "mr-dev", displayName: "Multi-Repo Dev", capabilities: ["mr-dev"], keywords: [], active: true });
    experts.putDefinition({ id: "mr-reviewer", displayName: "Shared Claude Reviewer", capabilities: ["mr-dev"], keywords: [], active: true });

    const sshTarget: SshTargetConfig = {
      targetRef: "mr-ssh-daemon",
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
      id: "dep-mr-dev",
      expertId: "mr-dev",
      principals: ["gitlab-e2e-bot"],
      scopes: ["team"],
      runtimeProfile: "runtime-v2",
      repositoryIds: ["demo-app", "demo-bsp", "demo-common"],
      repositories: commonRepos,
      workspaceRepositories: commonWorkspaceRepos,
      executor: commonExecutor,
      active: true,
    });
    experts.putDeployment({
      id: "dep-mr-reviewer",
      expertId: "mr-reviewer",
      principals: ["gitlab-e2e-bot"],
      scopes: ["team"],
      runtimeProfile: "codex-readonly",
      repositoryIds: ["demo-app", "demo-bsp", "demo-common"],
      repositories: commonRepos,
      workspaceRepositories: commonWorkspaceRepos,
      executor: commonExecutor,
      active: true,
    });

    // Enroll Worker + start real createExpertWorkerDaemon({ enableMultiRepoExecution: true })
    const workerId = "worker-mr-daemon-e2e";
    workers.enroll(workerId, ["mr-dev"]);
    workers.approve(workerId);
    const workerCredential = workers.issueCredential(workerId);

    daemon = createExpertWorkerRuntime({
      hubAddress: hubRuntime.address,
      workerId,
      workerCredential,
      capability: "mr-dev",
      executorBackend: "claude",
      supportedRuntimeProfiles: ["runtime-v2", "codex-readonly"],
      repositoryRoot: repoRoot,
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

    // 4. Create WorkItem + WorkAttempt + External Workspace bound to Worker
    const workItem = workStore.createOrReuseWork({
      principalId: "gitlab-e2e-bot",
      scope: "team",
      idempotencyKey: `wi-${runId}`,
      sourceType: "gitlab_issue",
      sourceScope: projA.path_with_namespace,
      sourceRef: String(issue.iid),
      sourceUrl: issue.web_url,
      title: issue.title,
      description: issue.description,
      workspaceMutationAuthorization: "allowed",
    });
    const attempt = workStore.createWorkAttempt(workItem.workItemId, "gitlab-e2e-bot", "team", workItem.stateRevision, {
      reason: "initial",
      expertId: "mr-dev",
      deploymentId: "dep-mr-dev",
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
    db.prepare("UPDATE work_items SET status='running' WHERE work_item_id=?").run(workItem.workItemId);

    const baseVersionBytes = readFileSync(`${demoDir}/meta-app/version.c`);
    const baseBoardBytes = readFileSync(`${demoDir}/bsp/meta-board/board.c`);

    // 5. Dispatch Developer Task (schema-v3) → run real WorkerDaemon iteration!
    const dispatch = new ExpertDispatchService(experts, tasks);
    const devTask = dispatch.submit({
      principalId: "gitlab-e2e-bot",
      scope: "team",
      idempotencyKey: `dev-${runId}`,
      problem: `DEV_EDIT:${runId}`,
      expertId: "mr-dev",
      repositoryId: "demo-app",
      selectionMode: "explicit",
      workItemId: workItem.workItemId,
      workAttemptId: attempt.workAttemptId,
      workspaceKey: workspace.workspaceKey,
    });
    assert.equal(devTask.schemaVersion, 3);
    const devRan = await daemon.runOnce();
    assert.equal(devRan, true);
    const devStatus = tasks.get(devTask.taskId, "gitlab-e2e-bot", "team");
    assert.equal(devStatus.status, "succeeded", `dev task failed: ${devStatus.errorMessage}`);
    const frozenRow = db.prepare("SELECT base_commit_frozen_json AS f FROM work_workspaces WHERE workspace_key=?").get(workspace.workspaceKey) as { f: string | null };
    assert.ok(frozenRow.f, "WorkerDaemon must have atomically frozen v3 baseline via gRPC!");
    const freezeRecord = JSON.parse(frozenRow.f);
    console.log("2_DAEMON_DEV_AND_V3_FREEZE_OK:", { taskId: devTask.taskId, freezeId: freezeRecord.freezeId.slice(0, 40) });

    const persistedDevSnapshot = JSON.parse(
      (db.prepare("SELECT deployment_snapshot_json AS s FROM expert_tasks WHERE task_id=?").get(devTask.taskId) as { s: string }).s,
    );
    // 6. Dispatch Verification Task (build + unit-test) → run real WorkerDaemon iteration!
    const verifyTask = tasks.submit({
      principalId: "gitlab-e2e-bot",
      scope: "team",
      idempotencyKey: `verify-${runId}`,
      problem: "Run joint build and unit-test",
      expertId: "mr-dev",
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
    const verifyRan = await daemon.runOnce();
    assert.equal(verifyRan, true);
    const verifyStatus = tasks.get(verifyTask.taskId, "gitlab-e2e-bot", "team");
    assert.equal(verifyStatus.status, "succeeded", `verify task failed: ${JSON.stringify(verifyStatus)}`);
    console.log("3_DAEMON_VERIFICATION_OK:", { taskId: verifyTask.taskId, result: verifyStatus.result });

    // 7. Dispatch Shared Claude Reviewer Task via resolveForSharedReviewer → run real WorkerDaemon iteration!
    const reviewerResolved = dispatch.resolveForSharedReviewer(
      {
        principalId: "gitlab-e2e-bot",
        scope: "team",
        sourceClient: "dag-orchestrator",
        sourceSessionId: workItem.workItemId,
        problem: `SHARED_REVIEW:${runId}`,
        repositoryId: "demo-app",
      },
      "dep-mr-reviewer",
    );
    const reviewTask = tasks.submit({
      principalId: "gitlab-e2e-bot",
      scope: "team",
      idempotencyKey: `review-${runId}`,
      problem: `SHARED_REVIEW:${runId}`,
      expertId: "mr-dev",
      executionKind: "agent",
      executionWorkspaceAccess: "read-only",
      sessionRole: "reviewer",
      workItemId: workItem.workItemId,
      workAttemptId: attempt.workAttemptId,
      workspaceKey: workspace.workspaceKey,
      schemaVersion: 3,
      deploymentSnapshot: reviewerResolved.deploymentSnapshot!,
    });
    const reviewRan = await daemon.runOnce();
    assert.equal(reviewRan, true);
    const reviewStatus = tasks.get(reviewTask.taskId, "gitlab-e2e-bot", "team");
    assert.equal(reviewStatus.status, "succeeded", `reviewer task failed: ${JSON.stringify(reviewStatus)}`);
    assert.ok(reviewStatus.result?.includes("APPROVED"), `unexpected review result: ${reviewStatus.result}`);
    console.log("4_DAEMON_SHARED_REVIEWER_OK:", { taskId: reviewTask.taskId, result: reviewStatus.result });

    // 8. Real SSH Temp-Index Commit & Push (`local`) → Real GitLab MRs A & B → Managed Desc Sync → Issue Comment
    const transport = new SshCommandTransport(sshTarget);
    const sshExec = new SshTargetExecutor({ target: sshTarget, transport });
    const baseA = freezeRecord.repositories.find((r: { repositoryId: string }) => r.repositoryId === "demo-app").baseline;
    const baseB = freezeRecord.repositories.find((r: { repositoryId: string }) => r.repositoryId === "demo-bsp").baseline;
    const baseC = freezeRecord.repositories.find((r: { repositoryId: string }) => r.repositoryId === "demo-common").baseline;

    const branchA = `skillhub/daemon-a-${runId.toLowerCase()}`;
    const branchB = `skillhub/daemon-b-${runId.toLowerCase()}`;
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
      source_branch: branchA, target_branch: "main", title: `[${runId}] app update`, description: "User note A.",
    });
    const mrB = await api<{ iid: number; web_url: string }>("POST", `/projects/${projB.id}/merge_requests`, {
      source_branch: branchB, target_branch: "main", title: `[${runId}] bsp update`, description: "User note B.",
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
      { repositoryId: "demo-app", projectId: projA.id, iid: mrA.iid, changeRequestId: `cr-${projA.id}-${mrA.iid}`, url: mrA.web_url, summary: "meta-app/version.c" },
      { repositoryId: "demo-bsp", projectId: projB.id, iid: mrB.iid, changeRequestId: `cr-${projB.id}-${mrB.iid}`, url: mrB.web_url, summary: "meta-board/board.c" },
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
          jointBuildSummary: "make -B all passed (WorkerDaemon SSH)",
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
        { batchId: batch.batchId, workAttemptId: attempt.workAttemptId, subjectRevision, repositoryId: "demo-app", targetProject: projA.path_with_namespace, targetBranch: "main", policyRevision: 1, publicationId: `pub-a-${runId}`, approvalSatisfied: true, pushedCommit: commitA.commitSha, verifiedRemoteCommit: pushA.remoteCommitSha, changeRequestId: `cr-${projA.id}-${mrA.iid}`, changeRequestVerified: true, descriptionSynced: true },
        { batchId: batch.batchId, workAttemptId: attempt.workAttemptId, subjectRevision, repositoryId: "demo-bsp", targetProject: projB.path_with_namespace, targetBranch: "main", policyRevision: 1, publicationId: `pub-b-${runId}`, approvalSatisfied: true, pushedCommit: commitB.commitSha, verifiedRemoteCommit: pushB.remoteCommitSha, changeRequestId: `cr-${projB.id}-${mrB.iid}`, changeRequestVerified: true, descriptionSynced: true },
      ],
    });
    assert.equal(facts.complete, true);
    console.log("5_DELIVERY_COMPLETE:", { mrA: mrA.web_url, mrB: mrB.web_url, noteId: issueSync.commentId, facts });

    // 9. Scheme C HTTP Restore
    restoreRecordStore.register({
      workAttemptId: attempt.workAttemptId,
      workItemId: workItem.workItemId,
      physicalWorkspaceId: demoDir,
      workspaceKey: workspace.workspaceKey,
      artifactId: freezeRecord.recoveryArtifact.artifactId,
      manifestDigest: freezeRecord.recoveryArtifact.manifestDigest,
      createdAt: Date.now(),
      expiresAt: Date.now() + 86_400_000,
      status: "available",
      updatedAt: Date.now(),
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
    assert.equal(handleWorkspaceRestorePreview(httpCtx, { principalId: "gitlab-e2e-bot", workAttemptId: attempt.workAttemptId }).statusCode, 200);
    assert.equal(handleWorkspaceRestoreApply(httpCtx, { principalId: "gitlab-e2e-bot", workAttemptId: attempt.workAttemptId, confirmed: true }).statusCode, 200);
    assert.deepEqual(readFileSync(`${demoDir}/meta-app/version.c`), baseVersionBytes);
    assert.deepEqual(readFileSync(`${demoDir}/bsp/meta-board/board.c`), baseBoardBytes);
    console.log("6_SCHEME_C_RESTORE_OK");
  } finally {
    daemon?.close();
    await app.close();
    db.close();
    restoreRecordStore.close();
    batchStore.close();
    inbox.close();
    workers.close();
    workStore.close();
    experts.close();
    tasks.close();
    await hubRuntime.close();
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
