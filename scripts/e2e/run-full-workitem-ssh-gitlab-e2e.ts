import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ExpertWorkerClient,
  startExpertWorkerGrpcServer,
} from "../../src/expert-platform/grpc-transport.js";
import { PersistentWorkerRegistry } from "../../src/expert-platform/persistent-worker-registry.js";
import { SshCommandTransport } from "../../src/expert-platform/remote-command-transport.js";
import {
  assertReadOnlyUnchanged,
  captureReadOnlySnapshot,
} from "../../src/expert-platform/ssh-read-only-guard.js";
import {
  computeSshTargetConfigRevision,
  type SshTargetConfig,
  type WorkspaceExecutionBinding,
} from "../../src/expert-platform/ssh-target-config.js";
import { SshTargetExecutor } from "../../src/expert-platform/ssh-target-executor.js";
import { ExpertTaskStore } from "../../src/expert-platform/task-store.js";
import { WorkOrchestrationStore } from "../../src/expert-platform/work-orchestration-store.js";
import { WorkPublicationStore } from "../../src/expert-platform/work-publication-store.js";
import type { WorkspaceAuthorizationSnapshot } from "../../src/expert-platform/workspace-authorization-snapshot.js";
import {
  compareWorkspaceCheckpoint,
  WorkspaceCheckpointStore,
} from "../../src/expert-platform/workspace-checkpoint-store.js";
import { evaluateFrozenDeliveryBatch } from "../../src/expert-platform/workspace-delivery-batch.js";
import { WorkspaceDeliveryBatchStore } from "../../src/expert-platform/workspace-delivery-batch-store.js";
import {
  syncBatchDescriptions,
  syncBatchIssueComment,
} from "../../src/expert-platform/workspace-delivery-coordinator.js";
import { renderManagedDeliveryDescription } from "../../src/expert-platform/workspace-delivery-description.js";
import { WorkspaceRecoveryArtifactStore } from "../../src/expert-platform/workspace-recovery-artifact-store.js";
import { encodeWorkspaceRecoveryArtifactUpload } from "../../src/expert-platform/workspace-recovery-upload-codec.js";
import {
  applyWorkspaceRestore,
  inspectFilesystemFingerprint,
  previewWorkspaceRestore,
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
const sshPort = Number(process.env.SSH_PORT ?? "22231");
const sshUser = process.env.SSH_USER ?? "skillhub_ssh_test";
const sshKey = process.env.SSH_KEY ?? "";
const sshKnownHosts = process.env.SSH_KNOWN_HOSTS ?? "";
const demoDir = process.env.DEMO_DIR ?? "";
const stateDir = process.env.SSH_STATE_DIR ?? "/var/tmp/team-skill-hub-full-e2e";

if (!sshKey || !sshKnownHosts || !demoDir) {
  throw new Error("SSH_KEY, SSH_KNOWN_HOSTS, and DEMO_DIR are required");
}

const runId = process.env.ACCEPTANCE_RUN_ID ?? `WI-SSH-${Date.now()}`;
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
}

async function getProject(fullPath: string): Promise<GitLabProject> {
  return api<GitLabProject>("GET", `/projects/${encodeURIComponent(fullPath)}`);
}

function toLocalGitUrl(httpUrl: string): string {
  const u = new URL(httpUrl);
  const b = new URL(gitlabBase);
  u.protocol = b.protocol;
  u.host = b.host;
  return u.toString();
}

async function main() {
  const root = mkdtempSync(path.join(os.tmpdir(), "full-wi-ssh-gl-"));
  const dbPath = path.join(root, "runtime.db");
  const recoveryRoot = path.join(root, "recovery");
  const uploadRoot = path.join(root, "uploads");
  mkdirSync(uploadRoot, { mode: 0o700 });

  const tasks = new ExpertTaskStore(dbPath);
  const workStore = new WorkOrchestrationStore(dbPath);
  const workers = new PersistentWorkerRegistry(dbPath);
  const pubStore = new WorkPublicationStore(dbPath);
  const batchStore = new WorkspaceDeliveryBatchStore(dbPath);
  const checkpointStore = new WorkspaceCheckpointStore(dbPath);
  const restoreRecordStore = new WorkspaceRestoreRecordStore(dbPath);
  const recoveryArtifactStore = new WorkspaceRecoveryArtifactStore(recoveryRoot);

  const workerId = "worker-mr-ssh-e2e";
  workers.enroll(workerId, ["dev"]);
  workers.approve(workerId);
  const workerCredential = workers.issueCredential(workerId);

  const server = await startExpertWorkerGrpcServer(tasks, workers, "127.0.0.1:0", {
    workStore,
    recoveryArtifactStore,
    recoveryUploadRoot: uploadRoot,
  });
  const client = new ExpertWorkerClient(server.address, { workerId, credential: workerCredential });
  const db = new DatabaseSync(dbPath);

  try {
    const bot = await api<{ id: number; username: string }>("GET", "/user");
    const projA = await getProject(`${bot.username}/mr-e2e-demo-app`);
    const projB = await getProject(`${bot.username}/mr-e2e-demo-bsp`);
    const projC = await getProject(`${bot.username}/mr-e2e-demo-common`);
    const projD = await getProject(`${bot.username}/mr-e2e-demo-vendor`);

    const urlA = toLocalGitUrl(projA.http_url_to_repo);
    const urlB = toLocalGitUrl(projB.http_url_to_repo);
    const urlC = toLocalGitUrl(projC.http_url_to_repo);
    const urlD = toLocalGitUrl(projD.http_url_to_repo);

    // 1. Real GitLab Issue created on Project A
    const issue = await api<{ iid: number; web_url: string }>("POST", `/projects/${projA.id}/issues`, {
      title: `[WorkItem E2E] ${runId}`,
      description: `Update meta-app/version.c and bsp/meta-board/board.c to ${runId}; keep meta-common stable and vendor untouched.`,
      labels: "skillhub-run",
    });
    console.log("1_ISSUE_CREATED:", issue.iid, issue.web_url);

    // 2. Real WorkItem + WorkAttempt + External Workspace + Target Lease
    const workItem = workStore.createOrReuseWork({
      principalId: "gitlab-e2e-bot",
      scope: "team",
      idempotencyKey: `wi-${runId}`,
      sourceType: "gitlab_issue",
      sourceScope: projA.path_with_namespace,
      sourceRef: String(issue.iid),
      sourceUrl: issue.web_url,
      title: `Multi-repo SSH E2E ${runId}`,
      description: `Issue ${issue.web_url}`,
    });
    const attempt = workStore.createWorkAttempt(workItem.workItemId, "gitlab-e2e-bot", "team", workItem.stateRevision, {
      reason: "initial",
      expertId: "dev",
      deploymentId: "dep-mr-ssh",
      deploymentConfigVersion: 1,
    });
    const workspace = workStore.ensureWorkspace(workItem.workItemId, attempt.workAttemptId, {});
    const target: SshTargetConfig = {
      targetRef: "mr-ssh-live",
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
      commands: [],
      allowRoot: false,
    };
    const targetConfigRevision = computeSshTargetConfigRevision(target);
    const binding: WorkspaceExecutionBinding = {
      workspaceKey: workspace.workspaceKey,
      ownerWorkerId: workerId,
      kind: "ssh-target",
      targetRef: target.targetRef,
      targetConfigRevision,
    };
    workStore.assignWorkspaceOwner(workspace.workspaceId, workerId, demoDir);
    workStore.setWorkspaceExecutionBinding(binding);
    db.prepare("UPDATE work_workspaces SET ownership='external' WHERE workspace_id=?").run(workspace.workspaceId);
    const lease = workStore.getExecutionTargetLeaseStore().acquire({
      targetRef: target.targetRef,
      workItemId: workItem.workItemId,
      workerId,
      leaseMs: 120_000,
    });
    console.log("2_WORKITEM_CREATED:", workItem.workItemId, "ATTEMPT:", attempt.workAttemptId, "WS:", workspace.workspaceKey);

    // 3. Submit schema-v3 task with WorkspaceAuthorizationSnapshot + claim via gRPC/TaskStore
    const authorization: WorkspaceAuthorizationSnapshot = {
      version: 1,
      deploymentId: "dep-mr-ssh",
      configVersion: 1,
      verificationSteps: [],
      repositories: [
        { repository: { id: "demo-app", url: urlA, branch: "main" }, repositoryPath: ".", editablePaths: ["meta-app"] },
        { repository: { id: "demo-bsp", url: urlB, branch: "main" }, repositoryPath: "bsp", editablePaths: ["meta-board"] },
        { repository: { id: "demo-common", url: urlC, branch: "main" }, repositoryPath: "meta-common", editablePaths: ["."] },
      ],
    };
    const task = tasks.submit({
      principalId: "gitlab-e2e-bot",
      scope: "team",
      idempotencyKey: `task-${runId}`,
      problem: `Modify A & B for ${runId}`,
      expertId: "dev",
      workItemId: workItem.workItemId,
      workAttemptId: attempt.workAttemptId,
      workspaceKey: workspace.workspaceKey,
      schemaVersion: 3,
      deploymentSnapshot: {
        deploymentId: "dep-mr-ssh",
        configVersion: 1,
        runtimeProfile: "dev-rw",
        repository: null,
        executor: {
          backend: "claude",
          environment: { kind: "ssh-target", targetRef: target.targetRef },
          modelConfig: {
            providerId: "router",
            model: "test",
            baseUrl: "https://example.test/v1",
            wireApi: "anthropic-messages",
            allowedEnvNames: [],
          },
        },
        workspaceAuthorization: authorization,
      },
    });
    const claim = tasks.claim(workerId, Date.now(), 120_000, "dev", {
      backend: "claude",
      runtimeProfiles: ["dev-rw"],
      supportedTargetRefs: [target.targetRef],
      supportedTaskSchemaVersions: [1, 2, 3],
    });
    assert.ok(claim && claim.taskId === task.taskId);
    // Mark WorkItem running for freeze fence
    db.prepare("UPDATE work_items SET status='running' WHERE work_item_id=?").run(workItem.workItemId);
    console.log("3_TASK_CLAIMED:", task.taskId, "RUN:", claim.runId, "FENCING:", claim.fencing);

    // 4. Real SSH prepare on remote multi-repo workspace (unignored vendor/ present!)
    const transport = new SshCommandTransport(target);
    const executor = new SshTargetExecutor({ target, transport });
    const base = await executor.prepareWorkspace(binding, claim.runId);
    assert.equal(base.repositories?.length, 3);
    console.log("4_SSH_PREPARED:", base.repositories!.map((r) => `${r.repositoryPath}@${r.baseCommit.slice(0, 8)}`).join(", "));

    // Capture raw index & baseline bytes from remote via SSH
    const readRemoteBase64 = async (absPath: string): Promise<Buffer> => {
      const r = await transport.exec({ argv: ["base64", "-w0", absPath] });
      assert.equal(r.exitCode, 0, r.stderr);
      return Buffer.from(r.stdout.trim(), "base64");
    };
    const baseVersionBytes = await readRemoteBase64(`${demoDir}/meta-app/version.c`);
    const baseBoardBytes = await readRemoteBase64(`${demoDir}/bsp/meta-board/board.c`);
    const rawIdxA = await readRemoteBase64(`${demoDir}/.git/index`);
    const rawIdxB = await readRemoteBase64(`${demoDir}/bsp/.git/index`);
    const rawIdxC = await readRemoteBase64(`${demoDir}/meta-common/.git/index`);

    // 5. Real gRPC streaming UploadWorkspaceRecoveryArtifact + FreezeWorkspaceBase(freezeSchemaVersion=1)
    const uploadPayload = encodeWorkspaceRecoveryArtifactUpload({
      physicalWorkspaceId: demoDir,
      workItemId: workItem.workItemId,
      workAttemptId: attempt.workAttemptId,
      workspaceKey: workspace.workspaceKey,
      repositories: [
        { repositoryId: "demo-app", repositoryPath: ".", baseCommit: base.repositories![0]!.baseCommit, branch: "main", detached: false, indexBytes: rawIdxA, entries: [] },
        { repositoryId: "demo-bsp", repositoryPath: "bsp", baseCommit: base.repositories![1]!.baseCommit, branch: "main", detached: false, indexBytes: rawIdxB, entries: [] },
        { repositoryId: "demo-common", repositoryPath: "meta-common", baseCommit: base.repositories![2]!.baseCommit, branch: "main", detached: false, indexBytes: rawIdxC, entries: [] },
      ],
    });
    const uploadId = `upload-${runId}`;
    const uploaded = await client.uploadWorkspaceRecoveryArtifact({
      workerId,
      uploadId,
      manifestDigest: sha256(uploadPayload),
      totalBytes: uploadPayload.length,
      chunks: [uploadPayload],
    });
    const observedBaselines = base.repositories!.map((r, idx) => ({
      ...r,
      rawIndexDigest: sha256([rawIdxA, rawIdxB, rawIdxC][idx]!),
      initialDirtyDigests: {},
    }));
    const frozenRes = await client.freezeWorkspaceBase({
      workerId,
      workspaceKey: workspace.workspaceKey,
      runId: claim.runId,
      fencing: claim.fencing,
      targetRef: target.targetRef,
      targetFencing: lease.fencing,
      targetConfigRevision,
      repositoryIdentity: demoDir,
      baseCommit: base.baseCommit,
      branch: base.branch,
      detached: base.detached,
      initialSummaryJson: "{}",
      freezeSchemaVersion: 1,
      recoveryUploadId: uploadId,
      observedRepositoriesJson: JSON.stringify(observedBaselines),
    });
    assert.equal(frozenRes.already_frozen, false);
    assert.equal(frozenRes.freeze_schema_version, 1);
    const freezeRecord = JSON.parse(frozenRes.freeze_record_json ?? "{}");
    assert.equal(freezeRecord.workItemId, workItem.workItemId);
    console.log("5_GRPC_FROZEN_V3:", freezeRecord.freezeId.slice(0, 40), "ARTIFACT:", uploaded.artifact_id.slice(0, 16));

    // Register restore metadata (Scheme C)
    restoreRecordStore.register({
      workAttemptId: attempt.workAttemptId,
      workItemId: workItem.workItemId,
      physicalWorkspaceId: demoDir,
      workspaceKey: workspace.workspaceKey,
      artifactId: uploaded.artifact_id,
      manifestDigest: uploaded.manifest_digest,
      createdAt: Date.now(),
      expiresAt: Date.now() + 86_400_000,
      status: "available",
      updatedAt: Date.now(),
    });

    // 6. Modify A and B over real SSH (leave C and D untouched)
    const editRes = await transport.exec({
      cwd: demoDir,
      argv: [
        "bash",
        "-c",
        `printf "const char *app_version(void) { return \\"${runId}\\"; }\\n" > meta-app/version.c && printf "const char *board_version(void) { return \\"${runId}\\"; }\\n" > bsp/meta-board/board.c`,
      ],
    });
    assert.equal(editRes.exitCode, 0, editRes.stderr);

    // 7. Remote Build + Binary Output Test + Read-Only Review Snapshot Guards on A & B
    const buildRes = await executor.exec(binding, { cwd: demoDir, argv: ["make", "-B", "all"], env: {}, timeoutMs: 60_000 });
    assert.equal(buildRes.exitCode, 0, buildRes.stderr);
    const testRes = await executor.exec(binding, { cwd: demoDir, argv: ["bash", "tests/check-output.sh"], env: {}, timeoutMs: 60_000 });
    assert.equal(testRes.exitCode, 0, testRes.stderr);
    assert.ok(testRes.stdout.includes(`ACTUAL=A=${runId} B=${runId} C=stable`));
    const snapA1 = await captureReadOnlySnapshot(executor, transport, binding, demoDir);
    const snapA2 = await captureReadOnlySnapshot(executor, transport, binding, demoDir);
    assert.doesNotThrow(() => assertReadOnlyUnchanged(snapA1, snapA2));
    const snapB1 = await captureReadOnlySnapshot(executor, transport, binding, `${demoDir}/bsp`);
    const snapB2 = await captureReadOnlySnapshot(executor, transport, binding, `${demoDir}/bsp`);
    assert.doesNotThrow(() => assertReadOnlyUnchanged(snapB1, snapB2));
    console.log("6_BUILD_TEST_REVIEW_OK:", testRes.stdout.trim().replace(/\n/g, " | "));

    // 8. Save checkpoint & verify clean
    const cp = {
      physicalWorkspaceId: demoDir,
      workAttemptId: attempt.workAttemptId,
      baselineId: freezeRecord.freezeId,
      fencing: 1,
      capturedAt: Date.now(),
      repositories: [
        {
          repositoryId: "demo-app",
          repositoryPath: ".",
          repositoryIdentity: demoDir,
          headCommit: base.repositories![0]!.baseCommit,
          branch: "main",
          detached: false,
          indexDigest: base.repositories![0]!.indexDigest,
          rawIndexDigest: sha256(rawIdxA),
          paths: { "meta-app/version.c": inspectFilesystemFingerprint(`${demoDir}/meta-app/version.c`) },
        },
      ],
    };
    checkpointStore.save(cp);
    assert.equal(compareWorkspaceCheckpoint(checkpointStore.get(attempt.workAttemptId)!, cp.repositories).matches, true);

    // 9. Temp-index commit + push via remote 'local' to REAL GitLab CE 11.11.8
    const branchA = `skillhub/wi-a-${runId.toLowerCase()}`;
    const branchB = `skillhub/wi-b-${runId.toLowerCase()}`;
    const commitA = await executor.preparePublication(binding, {
      workspaceKey: workspace.workspaceKey,
      repositoryPath: ".",
      baseCommit: base.repositories![0]!.baseCommit,
      branchName: branchA,
      commitMessage: `feat(app): ${runId}`,
      authorName: "SkillHub Bot",
      authorEmail: "bot@local.invalid",
      approvedPaths: ["meta-app/version.c"],
    });
    const commitB = await executor.preparePublication(binding, {
      workspaceKey: workspace.workspaceKey,
      repositoryPath: "bsp",
      baseCommit: base.repositories![1]!.baseCommit,
      branchName: branchB,
      commitMessage: `feat(bsp): ${runId}`,
      authorName: "SkillHub Bot",
      authorEmail: "bot@local.invalid",
      approvedPaths: ["meta-board/board.c"],
    });
    const pushA = await executor.pushPublication(binding, {
      workspaceKey: workspace.workspaceKey,
      repositoryPath: ".",
      remoteUrl: urlA,
      remoteName: "local",
      commitSha: commitA.commitSha,
      pushRefspec: `${commitA.commitSha}:refs/heads/${branchA}`,
      askpassToken: token,
      username: "oauth2",
    });
    const pushB = await executor.pushPublication(binding, {
      workspaceKey: workspace.workspaceKey,
      repositoryPath: "bsp",
      remoteUrl: urlB,
      remoteName: "local",
      commitSha: commitB.commitSha,
      pushRefspec: `${commitB.commitSha}:refs/heads/${branchB}`,
      askpassToken: token,
      username: "oauth2",
    });
    const subjectRevision = computeWorkspaceSubjectRevision({
      environmentIdentity: "wsl2-real-ssh-gitlab-11.11.8",
      verificationConfigRevision: "v1",
      repositories: [
        { repositoryId: "demo-app", repositoryPath: ".", baseCommit: base.repositories![0]!.baseCommit, headCommit: base.repositories![0]!.baseCommit, baselineDigest: sha256(baseVersionBytes), indexDigest: base.repositories![0]!.indexDigest, contentRevision: snapA1.changeSummary.contentRevision },
        { repositoryId: "demo-bsp", repositoryPath: "bsp", baseCommit: base.repositories![1]!.baseCommit, headCommit: base.repositories![1]!.baseCommit, baselineDigest: sha256(baseBoardBytes), indexDigest: base.repositories![1]!.indexDigest, contentRevision: snapB1.changeSummary.contentRevision },
        { repositoryId: "demo-common", repositoryPath: "meta-common", baseCommit: base.repositories![2]!.baseCommit, headCommit: base.repositories![2]!.baseCommit, baselineDigest: sha256(rawIdxC), indexDigest: base.repositories![2]!.indexDigest, contentRevision: sha256(rawIdxC) },
      ],
    });
    const pubA = pubStore.createOrReusePublication({
      workItemId: workItem.workItemId, workAttemptId: attempt.workAttemptId, workspaceId: workspace.workspaceId,
      sourceSubjectRevision: subjectRevision, baseCommit: base.repositories![0]!.baseCommit, repositoryId: "demo-app",
      repositoryIdentityRevision: null, publicationPolicyRevision: 1, branchName: branchA, pushRemoteName: "local",
      ownerWorkerId: workerId, commitTimestamp: Math.floor(Date.now() / 1000), commitAuthorName: "SkillHub",
      commitAuthorEmail: "bot@local.invalid", commitMessage: `feat(app): ${runId}`,
    });
    const pubB = pubStore.createOrReusePublication({
      workItemId: workItem.workItemId, workAttemptId: attempt.workAttemptId, workspaceId: workspace.workspaceId,
      sourceSubjectRevision: subjectRevision, baseCommit: base.repositories![1]!.baseCommit, repositoryId: "demo-bsp",
      repositoryIdentityRevision: null, publicationPolicyRevision: 1, branchName: branchB, pushRemoteName: "local",
      ownerWorkerId: workerId, commitTimestamp: Math.floor(Date.now() / 1000), commitAuthorName: "SkillHub",
      commitAuthorEmail: "bot@local.invalid", commitMessage: `feat(bsp): ${runId}`,
    });
    console.log("7_COMMIT_AND_PUSH_OK:", { A: commitA.commitSha.slice(0, 12), B: commitB.commitSha.slice(0, 12), urlC: urlC.length > 0, urlD: urlD.length > 0 });

    // 10. Create REAL GitLab MRs A & B + Managed Description Sync + Issue Delivery Comment
    const mrA = await api<{ iid: number; web_url: string }>("POST", `/projects/${projA.id}/merge_requests`, {
      source_branch: branchA, target_branch: "main", title: `[${runId}] app update`, description: "User note A.",
    });
    const mrB = await api<{ iid: number; web_url: string }>("POST", `/projects/${projB.id}/merge_requests`, {
      source_branch: branchB, target_branch: "main", title: `[${runId}] bsp update`, description: "User note B.",
    });
    const batch = batchStore.freeze({
      workItemId: workItem.workItemId,
      workAttemptId: attempt.workAttemptId,
      subjectRevision,
      members: [
        { repositoryId: "demo-app", targetProject: projA.path_with_namespace, targetBranch: "main", policyRevision: 1, approvalRequired: true, changeSummary: snapA1.changeSummary },
        { repositoryId: "demo-bsp", targetProject: projB.path_with_namespace, targetBranch: "main", policyRevision: 1, approvalRequired: true, changeSummary: snapB1.changeSummary },
      ],
    });
    const urls = [mrA.web_url, mrB.web_url];
    const descTargets = [
      { repositoryId: "demo-app", projectId: projA.id, iid: mrA.iid, changeRequestId: `cr-${projA.id}-${mrA.iid}`, url: mrA.web_url, summary: "meta-app/version.c" },
      { repositoryId: "demo-bsp", projectId: projB.id, iid: mrB.iid, changeRequestId: `cr-${projB.id}-${mrB.iid}`, url: mrB.web_url, summary: "meta-board/board.c" },
    ];
    const descSync = await syncBatchDescriptions({
      store: batchStore,
      batch,
      targets: descTargets.map((t) => {
        const rendered = renderManagedDeliveryDescription({
          deliveryBatchId: batch.batchId,
          workItemId: workItem.workItemId,
          sourceIssueRef: issue.web_url,
          repositoryId: t.repositoryId,
          repositorySummary: t.summary,
          jointBuildSummary: "make -B all passed (real SSH)",
          jointTestSummary: `A=${runId} B=${runId} C=stable`,
          reviewSummary: "read-only snapshot guards passed on A & B",
          subjectRevision,
          preexistingImpactSummary: "none",
          relatedMrUrls: urls,
        });
        return { repositoryId: t.repositoryId, changeRequestId: t.changeRequestId, changeRequestUrl: t.url, managedBlock: rendered.managedBlock, desiredDigest: rendered.desiredDigest };
      }),
      adapter: {
        readDescription: async (t) => {
          const info = descTargets.find((x) => x.repositoryId === t.repositoryId)!;
          return (await api<{ description: string }>("GET", `/projects/${info.projectId}/merge_requests/${info.iid}`)).description ?? "";
        },
        updateDescription: async (t, description) => {
          const info = descTargets.find((x) => x.repositoryId === t.repositoryId)!;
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
        { batchId: batch.batchId, workAttemptId: attempt.workAttemptId, subjectRevision, repositoryId: "demo-app", targetProject: projA.path_with_namespace, targetBranch: "main", policyRevision: 1, publicationId: pubA.publicationId, approvalSatisfied: true, pushedCommit: commitA.commitSha, verifiedRemoteCommit: pushA.remoteCommitSha, changeRequestId: `cr-${projA.id}-${mrA.iid}`, changeRequestVerified: true, descriptionSynced: true },
        { batchId: batch.batchId, workAttemptId: attempt.workAttemptId, subjectRevision, repositoryId: "demo-bsp", targetProject: projB.path_with_namespace, targetBranch: "main", policyRevision: 1, publicationId: pubB.publicationId, approvalSatisfied: true, pushedCommit: commitB.commitSha, verifiedRemoteCommit: pushB.remoteCommitSha, changeRequestId: `cr-${projB.id}-${mrB.iid}`, changeRequestVerified: true, descriptionSynced: true },
      ],
    });
    assert.equal(facts.complete, true);
    console.log("8_MRS_AND_ISSUE_DELIVERED:", { mrA: mrA.web_url, mrB: mrB.web_url, noteId: issueSync.commentId, facts });

    // 11. Scheme C HTTP preview + apply restore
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
    console.log("9_SCHEME_C_HTTP_RESTORE_OK");
  } finally {
    client.close();
    await server.close();
    db.close();
    restoreRecordStore.close();
    checkpointStore.close();
    batchStore.close();
    pubStore.close();
    workStore.close();
    tasks.close();
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
