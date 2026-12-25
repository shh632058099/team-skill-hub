import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ExpertTaskStore, type DeploymentTaskSnapshot } from "../src/expert-platform/task-store.js";
import { PersistentWorkerRegistry } from "../src/expert-platform/persistent-worker-registry.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { ExpertWorkerClient, startExpertWorkerGrpcServer } from "../src/expert-platform/grpc-transport.js";

function makeSnapshot(
  deploymentId: string,
  environment?: { kind: "ephemeral-docker" } | { kind: "ssh-target"; targetRef: string },
): DeploymentTaskSnapshot {
  return {
    deploymentId,
    configVersion: 1,
    runtimeProfile: "claude-workspace-write",
    repository: {
      id: `repo-${deploymentId}`,
      url: `https://gitlab.example/${deploymentId}.git`,
      branch: "main",
    },
    executor: {
      backend: "claude",
      modelConfig: {
        providerId: "test",
        model: "claude-sonnet-4",
        baseUrl: "https://api.example/v1",
        wireApi: "anthropic-messages",
        allowedEnvNames: ["ANTHROPIC_API_KEY"],
      },
      ...(environment ? { environment } : {}),
    },
  };
}

test("multi-project Yocto routing: one expert, multiple Workers isolate targets without head-of-line blocking and auto-bind lease over gRPC", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-routing-"));
  const tasks = new ExpertTaskStore(path.join(dir, "tasks.db"));
  const workers = new PersistentWorkerRegistry(path.join(dir, "workers.db"));
  const workStore = new WorkOrchestrationStore(path.join(dir, "work.db"));

  for (const id of ["docker-worker", "yocto-worker-a", "yocto-worker-b"]) {
    workers.enroll(id, ["yocto"]);
    workers.approve(id);
  }
  const credDocker = workers.issueCredential("docker-worker");
  const credA = workers.issueCredential("yocto-worker-a");
  const credB = workers.issueCredential("yocto-worker-b");

  const server = await startExpertWorkerGrpcServer(tasks, workers, "127.0.0.1:0", { workStore });

  const clientDocker = new ExpertWorkerClient(
    server.address,
    { workerId: "docker-worker", credential: credDocker },
    { supportedBackend: "claude", supportedRuntimeProfiles: ["claude-workspace-write"] },
  );
  const clientA = new ExpertWorkerClient(
    server.address,
    { workerId: "yocto-worker-a", credential: credA },
    {
      supportedBackend: "claude",
      supportedRuntimeProfiles: ["claude-workspace-write"],
      supportedTargetRefs: ["yocto-project-a"],
    },
  );
  const clientB = new ExpertWorkerClient(
    server.address,
    { workerId: "yocto-worker-b", credential: credB },
    {
      supportedBackend: "claude",
      supportedRuntimeProfiles: ["claude-workspace-write"],
      supportedTargetRefs: ["yocto-project-b"],
    },
  );

  try {
    // Sync independent target capabilities
    await clientA.syncTargetCapabilities("yocto-worker-a", [
      {
        targetRef: "yocto-project-a",
        targetConfigRevision: "rev-a-001",
        status: "ready",
        clis: ["claude"],
        stages: [{ id: "build", evidenceType: "build", timeoutMs: 600_000 }],
        updatedAt: Date.now(),
      },
    ]);
    await clientB.syncTargetCapabilities("yocto-worker-b", [
      {
        targetRef: "yocto-project-b",
        targetConfigRevision: "rev-b-001",
        status: "ready",
        clis: ["claude"],
        stages: [{ id: "build", evidenceType: "build", timeoutMs: 600_000 }],
        updatedAt: Date.now(),
      },
    ]);

    // Create WorkItems + Workspaces for project-a and project-b
    const createWorkWithWorkspace = (key: string, deploymentId: string) => {
      const work = workStore.createOrReuseWork({
        principalId: "user-1",
        scope: "team-yocto",
        idempotencyKey: key,
        sourceType: "gitlab_issue",
        title: `Build ${deploymentId}`,
        description: "Verify target routing",
        workspaceMutationAuthorization: "allowed",
      });
      workStore.ensureRequirementSnapshot(work.workItemId);
      const attempt = workStore.createWorkAttempt(work.workItemId, "user-1", "team-yocto", work.stateRevision, {
        reason: "initial",
        expertId: "yocto",
        deploymentId,
        deploymentConfigVersion: 1,
      });
      const ws = workStore.ensureWorkspace(work.workItemId, attempt.workAttemptId, {
        repositoryId: `repo-${deploymentId}`,
        repositoryUrl: `https://gitlab.example/${deploymentId}.git`,
        branch: "main",
        cleanupPolicy: "retain",
      });
      return { work, attempt, ws };
    };

    const projA = createWorkWithWorkspace("k-proj-a", "project-a-yocto");
    const projB = createWorkWithWorkspace("k-proj-b", "project-b-yocto");

    // Enqueue project-a FIRST, project-b SECOND, and docker task THIRD (tests head-of-line skipping!)
    tasks.submit({
      principalId: "user-1",
      scope: "team-yocto",
      idempotencyKey: "task-proj-a",
      sourceClient: "work_dag",
      problem: "build project A",
      expertId: "yocto",
      repositoryId: "repo-project-a-yocto",
      schemaVersion: 2,
      workItemId: projA.work.workItemId,
      workAttemptId: projA.attempt.workAttemptId,
      workspaceKey: projA.ws.workspaceKey,
      deploymentSnapshot: makeSnapshot("project-a-yocto", { kind: "ssh-target", targetRef: "yocto-project-a" }),
    });
    tasks.submit({
      principalId: "user-1",
      scope: "team-yocto",
      idempotencyKey: "task-proj-b",
      sourceClient: "work_dag",
      problem: "build project B",
      expertId: "yocto",
      repositoryId: "repo-project-b-yocto",
      schemaVersion: 2,
      workItemId: projB.work.workItemId,
      workAttemptId: projB.attempt.workAttemptId,
      workspaceKey: projB.ws.workspaceKey,
      deploymentSnapshot: makeSnapshot("project-b-yocto", { kind: "ssh-target", targetRef: "yocto-project-b" }),
    });
    tasks.submit({
      principalId: "user-1",
      scope: "team-yocto",
      idempotencyKey: "task-docker",
      sourceClient: "work_dag",
      problem: "build docker task",
      expertId: "yocto",
      repositoryId: "repo-default-docker",
      schemaVersion: 2,
      deploymentSnapshot: makeSnapshot("default-docker", { kind: "ephemeral-docker" }),
    });

    // Docker worker skips BOTH SSH tasks and claims the Docker task!
    const dockerClaim = await clientDocker.claimTask("docker-worker", "yocto", "yocto");
    assert.ok(dockerClaim);
    assert.equal(dockerClaim.deploymentSnapshot?.deploymentId, "default-docker");
    assert.equal(dockerClaim.executionEnvironment, undefined);

    // Worker B skips project-a (at head of queue!) and claims project-b!
    const claimB = await clientB.claimTask("yocto-worker-b", "yocto", "yocto");
    assert.ok(claimB);
    assert.equal(claimB.deploymentSnapshot?.deploymentId, "project-b-yocto");
    assert.equal(claimB.targetRef, "yocto-project-b");
    assert.equal(claimB.targetFencing, 1);
    assert.ok((claimB.targetLeaseUntil ?? 0) > Date.now());
    assert.deepEqual(claimB.executionEnvironment, {
      workspaceKey: projB.ws.workspaceKey,
      ownerWorkerId: "yocto-worker-b",
      kind: "ssh-target",
      targetRef: "yocto-project-b",
      targetConfigRevision: "rev-b-001",
    });

    // Worker A claims project-a IN PARALLEL!
    const claimA = await clientA.claimTask("yocto-worker-a", "yocto", "yocto");
    assert.ok(claimA);
    assert.equal(claimA.deploymentSnapshot?.deploymentId, "project-a-yocto");
    assert.equal(claimA.targetRef, "yocto-project-a");
    assert.equal(claimA.targetFencing, 1);
    assert.ok((claimA.targetLeaseUntil ?? 0) > Date.now());
    assert.deepEqual(claimA.executionEnvironment, {
      workspaceKey: projA.ws.workspaceKey,
      ownerWorkerId: "yocto-worker-a",
      kind: "ssh-target",
      targetRef: "yocto-project-a",
      targetConfigRevision: "rev-a-001",
    });

    // Confirm both bindings persisted durably in work_workspaces!
    assert.deepEqual(workStore.getWorkspaceExecutionBinding(projA.ws.workspaceKey), claimA.executionEnvironment);
    assert.deepEqual(workStore.getWorkspaceExecutionBinding(projB.ws.workspaceKey), claimB.executionEnvironment);
  } finally {
    clientDocker.close();
    clientA.close();
    clientB.close();
    await server.close();
    workStore.close();
    workers.close();
    tasks.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
