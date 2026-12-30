import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SkillHubApplicationService } from "../src/application.js";
import { LoggingEventSink } from "../src/events.js";
import { MemoryRegistryStore } from "../src/registry.js";
import { SearchRoutingStrategy, SqliteFtsSearchBackend } from "../src/search.js";
import { DevelopmentAuthenticationProvider, StaticRolePermissionProvider } from "../src/security.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkspaceRestoreRecordStore } from "../src/expert-platform/workspace-restore-record-store.js";
import { WorkspaceRecoveryArtifactStore } from "../src/expert-platform/workspace-recovery-artifact-store.js";
import { startServer } from "../src/server.js";

test("Hub-local restore preview and apply delegate visible frozen workspaces to their owning Worker", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "restore-server-owner-"));
  const dataDir = path.join(root, "data");
  const runtimeDb = path.join(root, "runtime", "expert-runtime.sqlite3");
  const workspacePath = path.join(root, "visible-workspace");
  mkdirSync(workspacePath, { recursive: true });
  const previousRuntimeDb = process.env.EXPERT_RUNTIME_DB;
  const previousRegistryDb = process.env.EXPERT_WORKER_REGISTRY_DB;
  const previousAuthMode = process.env.AUTH_MODE;
  const previousLoginRequired = process.env.ADMIN_LOGIN_REQUIRED;
  process.env.EXPERT_RUNTIME_DB = runtimeDb;
  process.env.EXPERT_WORKER_REGISTRY_DB = path.join(root, "runtime", "workers.sqlite");
  process.env.AUTH_MODE = "development";
  process.env.ADMIN_LOGIN_REQUIRED = "false";

  const config = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    defaultRoles: ["developer", "internal"],
    authentication: { mode: "development" as const, apiKeys: {} },
    repositories: [],
  };
  const search = new SqliteFtsSearchBackend();
  const service = new SkillHubApplicationService(
    config,
    [],
    new MemoryRegistryStore(),
    search,
    new SearchRoutingStrategy(search),
    new DevelopmentAuthenticationProvider(["developer", "internal"]),
    new StaticRolePermissionProvider(),
    [],
    new LoggingEventSink(),
  );
  const work = new WorkOrchestrationStore(runtimeDb);
  const runtimeSetupDb = new DatabaseSync(runtimeDb);
  const records = new WorkspaceRestoreRecordStore(
    path.join(path.dirname(runtimeDb), "workspace-restore-records.sqlite"),
  );
  const artifactStore = new WorkspaceRecoveryArtifactStore(
    path.join(path.dirname(runtimeDb), "workspace-recovery-artifacts"),
  );
  let app: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await service.initialize();
    const created = work.createOrReuseWork({
      principalId: "admin-http",
      scope: "default",
      idempotencyKey: "restore-visible-owner-test",
      sourceType: "test",
      title: "Restore owner route test",
      description: "Ensure mounted paths do not bypass the owner worker",
      workspaceMutationAuthorization: "allowed",
    });
    const workItemId = created.workItemId;
    const workspaceKey = "workspace-visible-owner";
    const now = Date.now();
    const attempt = work.createWorkAttempt(
      workItemId,
      "admin-http",
      "default",
      created.stateRevision,
      {
        expertId: "test-expert",
        deploymentId: "test-deployment",
        deploymentConfigVersion: 1,
        reason: "initial",
      },
      now,
    );
    runtimeSetupDb
      .prepare(
        "INSERT INTO work_workspaces(workspace_id, work_item_id, work_attempt_id, workspace_key, owner_worker_id, path, state, cleanup_policy, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, 'ready', 'retain', ?, ?)",
      )
      .run("ws-id", workItemId, attempt.workAttemptId, workspaceKey, "worker-frozen", workspacePath, now, now);
    work.setWorkspaceExecutionBinding({
      workspaceKey,
      ownerWorkerId: "worker-frozen",
      kind: "ephemeral-docker",
    });
    const attemptId = attempt.workAttemptId;
    const artifact = artifactStore.create({
      physicalWorkspaceId: workspacePath,
      workItemId,
      workAttemptId: attemptId,
      workspaceKey,
      repositories: [
        {
          repositoryId: "repo",
          repositoryPath: ".",
          baseCommit: "a".repeat(40),
          branch: "main",
          detached: false,
          indexBytes: Buffer.alloc(0),
          entries: [],
        },
      ],
    });
    records.register({
      workAttemptId: attemptId,
      workItemId,
      physicalWorkspaceId: workspacePath,
      workspaceKey,
      artifactId: artifact.artifactId,
      manifestDigest: artifact.manifestDigest,
      createdAt: now,
      expiresAt: now + 60_000,
      status: "available",
      updatedAt: now,
    });

    app = await startServer(config, service);
    const address = app.server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const preview = await fetch(
      `${base}/admin/api/work-items/${workItemId}/restore-preview?workAttemptId=${attemptId}`,
    );
    assert.equal(preview.status, 202);
    const previewBody = (await preview.json()) as { requestId: string; ownerWorkerId: string; operation: string };
    assert.equal(previewBody.ownerWorkerId, "worker-frozen");
    assert.equal(previewBody.operation, "preview");
    assert.equal(records.getRemoteRequest(previewBody.requestId)?.ownerWorkerId, "worker-frozen");

    runtimeSetupDb
      .prepare("UPDATE work_attempts SET status='failed',finished_at=? WHERE work_attempt_id=?")
      .run(now + 1, attemptId);
    const afterFirstAttempt = work.getWork(workItemId, "admin-http", "default");
    const newerAttempt = work.createWorkAttempt(
      workItemId,
      "admin-http",
      "default",
      afterFirstAttempt.stateRevision,
      { expertId: "test-expert", deploymentId: "test-deployment", deploymentConfigVersion: 1, reason: "human_rework" },
      now + 1,
    );
    runtimeSetupDb
      .prepare(
        "INSERT INTO work_workspaces(workspace_id, work_item_id, work_attempt_id, workspace_key, owner_worker_id, path, state, cleanup_policy, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, 'ready', 'retain', ?, ?)",
      )
      .run(
        "ws-newer",
        workItemId,
        newerAttempt.workAttemptId,
        "workspace-newer",
        "worker-frozen",
        workspacePath,
        now + 1,
        now + 1,
      );
    work.setWorkspaceExecutionBinding({
      workspaceKey: "workspace-newer",
      ownerWorkerId: "worker-frozen",
      kind: "ephemeral-docker",
    });

    const supersededApply = await fetch(`${base}/admin/api/work-items/${workItemId}/restore`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workAttemptId: attemptId, confirmed: true }),
    });
    assert.equal(supersededApply.status, 409);
    assert.equal(((await supersededApply.json()) as { error: string }).error, "WORKSPACE_RESTORE_SUPERSEDED");

    runtimeSetupDb.prepare("DELETE FROM work_workspaces WHERE workspace_key=?").run("workspace-newer");
    const apply = await fetch(`${base}/admin/api/work-items/${workItemId}/restore`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workAttemptId: attemptId, confirmed: true }),
    });
    assert.equal(apply.status, 202);
    const applyBody = (await apply.json()) as { requestId: string; ownerWorkerId: string; operation: string };
    assert.equal(applyBody.ownerWorkerId, "worker-frozen");
    assert.equal(applyBody.operation, "apply");
    assert.equal(records.getRemoteRequest(applyBody.requestId)?.ownerWorkerId, "worker-frozen");

    runtimeSetupDb
      .prepare("UPDATE work_workspaces SET execution_environment_json=NULL WHERE workspace_key=?")
      .run(workspaceKey);
    const missingBinding = await fetch(
      `${base}/admin/api/work-items/${workItemId}/restore-preview?workAttemptId=${attemptId}`,
    );
    assert.equal(missingBinding.status, 409);
    assert.equal(
      ((await missingBinding.json()) as { error: string }).error,
      "WORKSPACE_RESTORE_OWNER_BINDING_REQUIRED",
    );
  } finally {
    await app?.close();
    records.close();
    runtimeSetupDb.close();
    work.close();
    if (previousRuntimeDb === undefined) delete process.env.EXPERT_RUNTIME_DB;
    else process.env.EXPERT_RUNTIME_DB = previousRuntimeDb;
    if (previousRegistryDb === undefined) delete process.env.EXPERT_WORKER_REGISTRY_DB;
    else process.env.EXPERT_WORKER_REGISTRY_DB = previousRegistryDb;
    if (previousAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = previousAuthMode;
    if (previousLoginRequired === undefined) delete process.env.ADMIN_LOGIN_REQUIRED;
    else process.env.ADMIN_LOGIN_REQUIRED = previousLoginRequired;
    rmSync(root, { recursive: true, force: true });
  }
});
