import assert from "node:assert/strict";
import { test } from "node:test";
import { createExpertWorkerRuntime } from "../src/expert-platform/worker-daemon.js";
import { computeSshTargetConfigRevision, type SshTargetConfig } from "../src/expert-platform/ssh-target-config.js";

test("daemon rejects a multi-repository authorization before Docker or SSH execution", async () => {
  let executed = false;
  let failed = "";
  const runtime = createExpertWorkerRuntime({
    hubAddress: "hub:7443", workerId: "worker-1", workerCredential: "credential", capability: "dev",
    sourcePath: "/source", repositoryRoot: "/tmp/test-worker", sharedTempRoot: "/tmp/test-worker/tmp",
    gitCredentialConfigs: {}, dockerImage: "worker", dockerNetwork: "egress", dockerSeccompProfile: "default",
    modelEnvNames: [], modelCredentialEnvNames: {}, heartbeatMs: 1000, pollMs: 50, taskTimeoutMs: 60_000,
  }, {
    createClient: () => ({
      claimTask: async () => ({ workerId: "worker-1", taskId: "task-1", runId: "run-1", fencing: 1, problem: "develop", deploymentSnapshot: {
        deploymentId: "dep", configVersion: 1, runtimeProfile: "dev-rw", repository: null,
        executor: { backend: "claude", modelConfig: { providerId: "router", model: "test", baseUrl: "https://example.test", wireApi: "anthropic-messages", allowedEnvNames: [] } },
        workspaceAuthorization: { version: 1, deploymentId: "dep", configVersion: 1, repositories: [{ repository: { id: "a", url: "https://example.test/a", branch: "main" }, repositoryPath: ".", editablePaths: ["src"] }], verificationSteps: [] },
      } }),
      renewLease: async () => undefined, completeTask: async () => undefined,
      failTask: async (_claim, error) => { failed = String(error); }, close: () => undefined,
    }),
    createExecutor: () => async () => { executed = true; return "unexpected"; },
  });
  try {
    assert.equal(await runtime.runOnce(), true);
    assert.equal(executed, false);
    assert.match(failed, /MULTI_REPO_EXECUTION_NOT_SUPPORTED/);
  } finally { runtime.close(); }
});

for (const access of [undefined, "read-only"] as const) test(`daemon blocks enabled multi-repository ${access ?? "write"} execution without an enforced isolation boundary`, async () => {
  let executed = false;
  let failed = "";
  const runtime = createExpertWorkerRuntime({
    hubAddress: "hub:7443", workerId: "worker-1", workerCredential: "credential", capability: "dev",
    sourcePath: "/source", repositoryRoot: "/tmp/test-worker", sharedTempRoot: "/tmp/test-worker/tmp",
    gitCredentialConfigs: {}, dockerImage: "worker", dockerNetwork: "egress", dockerSeccompProfile: "default",
    modelEnvNames: [], modelCredentialEnvNames: {}, heartbeatMs: 1000, pollMs: 50, taskTimeoutMs: 60_000,
    enableMultiRepoExecution: true,
  }, {
    createClient: () => ({
      claimTask: async () => ({ workerId: "worker-1", taskId: "task-1", runId: "run-1", fencing: 1, problem: "develop", executionWorkspaceAccess: access, deploymentSnapshot: {
        deploymentId: "dep", configVersion: 1, runtimeProfile: "dev-rw", repository: null,
        executor: { backend: "claude", modelConfig: { providerId: "router", model: "test", baseUrl: "https://example.test", wireApi: "anthropic-messages", allowedEnvNames: [] } },
        workspaceAuthorization: { version: 1, deploymentId: "dep", configVersion: 1, repositories: [{ repository: { id: "a", url: "https://example.test/a", branch: "main" }, repositoryPath: ".", editablePaths: ["src"] }], verificationSteps: [] },
      } }),
      renewLease: async () => undefined, completeTask: async () => undefined,
      failTask: async (_claim, error) => { failed = String(error); }, close: () => undefined,
    }),
    createExecutor: () => async () => { executed = true; return "unexpected"; },
  });
  try {
    assert.equal(await runtime.runOnce(), true);
    assert.equal(executed, false);
    assert.match(failed, /MULTI_REPO_ISOLATION_UNAVAILABLE/);
  } finally { runtime.close(); }
});

test("worker reports editable multi-repository target unavailable when isolation is not enforced", async () => {
  const target: SshTargetConfig = {
    targetRef: "multi", host: "host", port: 22, user: "builder", privateKeyPath: "/key", knownHostsPath: "/known-hosts",
    workspacePath: "/workspace", repositoryPath: ".", editablePaths: ["src"], stateDir: "/state", commands: [], allowRoot: false,
  };
  let summaries: { status: string; errorCode?: string }[] = [];
  const runtime = createExpertWorkerRuntime({
    hubAddress: "hub:7443", workerId: "worker-1", workerCredential: "credential", capability: "dev",
    sourcePath: "/source", repositoryRoot: "/tmp/test-worker", sharedTempRoot: "/tmp/test-worker/tmp",
    gitCredentialConfigs: {}, dockerImage: "worker", dockerNetwork: "egress", dockerSeccompProfile: "default",
    modelEnvNames: [], modelCredentialEnvNames: {}, heartbeatMs: 1000, pollMs: 50, taskTimeoutMs: 60_000,
    sshTargets: [target], enableMultiRepoExecution: true,
  }, {
    createClient: () => ({
      syncTargetCapabilities: async (_worker, values) => { summaries = values; },
      claimTask: async () => null, renewLease: async () => undefined,
      completeTask: async () => undefined, failTask: async () => undefined, close: () => undefined,
    }),
    createExecutor: () => async () => "unused",
  });
  try {
    await runtime.runOnce();
    assert.equal(summaries[0]?.status, "misconfigured");
    assert.equal(summaries[0]?.errorCode, "MULTI_REPO_ISOLATION_UNAVAILABLE");
  } finally { runtime.close(); }
});

for (const enabled of [false, true]) test(`daemon fails closed before preparing an unsupported multi-repository workspace (enabled=${enabled})`, async () => {
  const target: SshTargetConfig = {
    targetRef: "multi",
    host: "host",
    port: 22,
    user: "builder",
    privateKeyPath: "/key",
    knownHostsPath: "/known-hosts",
    workspacePath: "/workspace",
    repositoryPath: ".",
    editablePaths: ["app", "bsp/layer"],
    stateDir: "/state",
    commands: [],
    allowRoot: false,
  };
  let executorCreated = false;
  let failed = "";
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443", workerId: "worker-1", workerCredential: "credential", capability: "dev",
      sourcePath: "/source", repositoryRoot: "/tmp/test-worker", sharedTempRoot: "/tmp/test-worker/tmp",
      gitCredentialConfigs: {}, dockerImage: "worker", dockerNetwork: "egress", dockerSeccompProfile: "default",
      modelEnvNames: [], modelCredentialEnvNames: {}, heartbeatMs: 1000, pollMs: 50, taskTimeoutMs: 60_000,
      sshTargets: [target], enableMultiRepoExecution: enabled,
    },
    {
      createClient: () => ({
        claimTask: async () => ({
          workerId: "worker-1", taskId: "task-1", runId: "run-1", fencing: 1, problem: "develop",
          workspaceKey: "ws-1",
          executionEnvironment: {
            kind: "ssh-target", targetRef: "multi", targetConfigRevision: computeSshTargetConfigRevision(target),
            workspaceKey: "ws-1", ownerWorkerId: "worker-1",
          },
        }),
        renewLease: async () => undefined,
        completeTask: async () => { throw new Error("must not complete"); },
        failTask: async (_claim, error) => { failed = String(error); },
        close: () => undefined,
      }),
      createExecutor: () => async () => "unused",
      createSshExecutor: () => { executorCreated = true; throw new Error("must not create SSH executor"); },
    },
  );
  try {
    assert.equal(await runtime.runOnce(), true);
    assert.equal(executorCreated, false);
    assert.match(failed, enabled ? /MULTI_REPO_ISOLATION_UNAVAILABLE/ : /MULTI_REPO_EXECUTION_NOT_SUPPORTED/);
  } finally {
    runtime.close();
  }
});

for (const enabled of [false, true]) test(`daemon rejects multi-repository preparation returned by an injected executor (enabled=${enabled})`, async () => {
  let failed = "";
  let freezeCalled = false;
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443", workerId: "worker-1", workerCredential: "credential", capability: "dev",
      sourcePath: "/source", repositoryRoot: "/tmp/test-worker", sharedTempRoot: "/tmp/test-worker/tmp",
      gitCredentialConfigs: {}, dockerImage: "worker", dockerNetwork: "egress", dockerSeccompProfile: "default",
      modelEnvNames: [], modelCredentialEnvNames: {}, heartbeatMs: 1000, pollMs: 50, taskTimeoutMs: 60_000,
      enableMultiRepoExecution: enabled,
    },
    {
      createClient: () => ({
        claimTask: async () => ({
          workerId: "worker-1", taskId: "task-1", runId: "run-1", fencing: 1, problem: "develop",
          workspaceKey: "ws-1",
          executionEnvironment: {
            kind: "ssh-target", targetRef: "multi", targetConfigRevision: "revision",
            workspaceKey: "ws-1", ownerWorkerId: "worker-1",
          },
        }),
        renewLease: async () => undefined,
        freezeWorkspaceBase: async () => { freezeCalled = true; throw new Error("unfenced"); },
        completeTask: async () => { throw new Error("must not complete"); },
        failTask: async (_claim, error) => { failed = String(error); },
        close: () => undefined,
      }),
      createExecutor: () => async () => "unused",
      createSshExecutor: () => ({ prepareWorkspace: async () => ({ repositories: [] }) }) as never,
    },
  );
  try {
    assert.equal(await runtime.runOnce(), true);
    assert.equal(freezeCalled, false);
    assert.match(failed, enabled ? /MULTI_REPO_ISOLATION_UNAVAILABLE/ : /MULTI_REPO_EXECUTION_NOT_SUPPORTED/);
  } finally {
    runtime.close();
  }
});

test("SSH verification without a policy fails before preparing a workspace", async () => {
  let prepared = false;
  let completed = false;
  let failed = "";
  const runtime = createExpertWorkerRuntime({
    hubAddress: "hub:7443", workerId: "worker-1", workerCredential: "credential", capability: "test",
    sourcePath: "/source", repositoryRoot: "/tmp/test-worker", sharedTempRoot: "/tmp/test-worker/tmp",
    gitCredentialConfigs: {}, dockerImage: "worker", dockerNetwork: "egress", dockerSeccompProfile: "default",
    modelEnvNames: [], modelCredentialEnvNames: {}, heartbeatMs: 1000, pollMs: 50, taskTimeoutMs: 60_000,
  }, {
    createClient: () => ({
      claimTask: async () => ({
        workerId: "worker-1", taskId: "task-1", runId: "run-1", fencing: 1, problem: "verify",
        executionKind: "verification", validationSnapshot: [],
        executionEnvironment: { kind: "ssh-target", targetRef: "target", targetConfigRevision: "revision", workspaceKey: "ws", ownerWorkerId: "worker-1" },
      }),
      renewLease: async () => undefined,
      completeTask: async () => { completed = true; },
      failTask: async (_claim, error) => { failed = String(error); },
      close: () => undefined,
    }),
    createExecutor: () => async () => "unused",
    createSshExecutor: () => ({ prepareWorkspace: async () => { prepared = true; throw new Error("unexpected preparation"); } }) as never,
  });
  try {
    assert.equal(await runtime.runOnce(), true);
    assert.equal(completed, false);
    assert.equal(prepared, false);
    assert.match(failed, /VERIFICATION_POLICY_REQUIRED/);
  } finally { runtime.close(); }
});

test("daemon composes client, Docker executor and one worker iteration", async () => {
  const calls: string[] = [];
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443",
      workerId: "ota-worker-01",
      workerCredential: "ewc_test",
      capability: "ota",
      sourcePath: "/srv/ota",
      repositoryRoot: "/srv/expert-repositories",
      sharedTempRoot: "/srv/expert-repositories/ota-worker-01/.runtime-tmp",
      gitCredentialConfigs: {},
      dockerImage: "expert-worker",
      dockerNetwork: "expert-egress",
      dockerSeccompProfile: "default",
      modelEnvNames: ["OPENAI_API_KEY"],
      modelCredentialEnvNames: {},
      heartbeatMs: 1000,
      pollMs: 50,
      taskTimeoutMs: 60_000,
    },
    {
      createClient: () => ({
        claimTask: async () => {
          calls.push("claim");
          return null;
        },
        renewLease: async () => undefined,
        completeTask: async () => undefined,
        failTask: async () => undefined,
        close: () => calls.push("close"),
      }),
      createExecutor: () => async () => "unused",
    },
  );
  assert.equal(await runtime.runOnce(), false);
  runtime.close();
  assert.deepEqual(calls, ["claim", "close"]);
});

test("daemon runs orphan execution-environment GC on startup and rate-limits subsequent polls", async () => {
  const calls: string[] = [];
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443",
      workerId: "ota-worker-01",
      workerCredential: "ewc_test",
      capability: "ota",
      sourcePath: "/srv/ota",
      repositoryRoot: "/srv/expert-repositories",
      sharedTempRoot: "/srv/expert-repositories/.runtime-tmp",
      gitCredentialConfigs: {},
      dockerImage: "expert-worker",
      dockerNetwork: "expert-egress",
      dockerSeccompProfile: "default",
      modelEnvNames: [],
      modelCredentialEnvNames: {},
      heartbeatMs: 1000,
      pollMs: 50,
      taskTimeoutMs: 60_000,
    },
    {
      createClient: () => ({
        claimTask: async () => {
          calls.push("claim");
          return null;
        },
        renewLease: async () => undefined,
        completeTask: async () => undefined,
        failTask: async () => undefined,
        close: () => undefined,
      }),
      createExecutor: () => async () => "unused",
      cleanupOrphanedExecutionEnvironment: async (input) => {
        calls.push("gc:" + input.ownerWorkerId + ":" + input.repositoryRoot);
        return [];
      },
    },
  );
  assert.equal(await runtime.runOnce(), false);
  assert.equal(await runtime.runOnce(), false);
  assert.deepEqual(calls, ["gc:ota-worker-01:/srv/expert-repositories", "claim", "claim"]);
  runtime.close();
});

test("daemon forwards executor verification results when completing a task", async () => {
  const verification = [
    {
      stepId: "unit",
      type: "command",
      evidenceType: "unit_test",
      status: "passed" as const,
      exitCode: 0,
      durationMs: 10,
      errorCode: null,
      subjectRevision: "a".repeat(40),
      environmentIdentity: "worker:ota-worker-01",
      verifierIdentity: "team-skill-hub-worker",
    },
  ];
  let completedVerification: unknown;
  const summary = {
    baseCommit: "a".repeat(40),
    changedFiles: ["fixture.txt"],
    addedFiles: [],
    deletedFiles: [],
    diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
    contentRevision: "c".repeat(64),
  };
  let completedSummary: unknown;
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443",
      workerId: "ota-worker-01",
      workerCredential: "ewc_test",
      capability: "ota",
      sourcePath: "/srv/ota",
      repositoryRoot: "/srv/expert-repositories",
      sharedTempRoot: "/srv/expert-repositories/ota-worker-01/.runtime-tmp",
      gitCredentialConfigs: {},
      dockerImage: "expert-worker",
      dockerNetwork: "expert-egress",
      dockerSeccompProfile: "default",
      modelEnvNames: [],
      modelCredentialEnvNames: {},
      heartbeatMs: 1000,
      pollMs: 50,
      taskTimeoutMs: 60_000,
    },
    {
      createClient: () => ({
        claimTask: async () => ({
          workerId: "ota-worker-01",
          taskId: "task-1",
          runId: "run-1",
          fencing: 1,
          problem: "verify",
        }),
        renewLease: async () => undefined,
        completeTask: async (_claim, _result, _source, verificationResults, workspaceChangeSummary) => {
          completedVerification = verificationResults;
          completedSummary = workspaceChangeSummary;
        },
        failTask: async () => undefined,
        close: () => undefined,
      }),
      createExecutor: () => async () => ({
        result: "done",
        source: { commitSha: "a".repeat(40) },
        verificationResults: verification,
        workspaceChangeSummary: summary,
      }),
    },
  );

  assert.equal(await runtime.runOnce(), true);
  assert.deepEqual(completedVerification, verification);
  assert.deepEqual(completedSummary, summary);
  runtime.close();
});

test("daemon strips tool/count metadata from model activity before reporting to Hub", async () => {
  const reports: Array<{
    stage: string;
    details?: string;
    activity?: { sequence: number; tool?: string; count?: number };
  }> = [];
  let onActivity:
    | ((claim: any, stage: string, sequence: number, tool?: string, count?: number, details?: string) => Promise<void>)
    | undefined;
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443",
      workerId: "ota-worker-01",
      workerCredential: "ewc_test",
      capability: "ota",
      sourcePath: "/srv/ota",
      repositoryRoot: "/srv/expert-repositories",
      sharedTempRoot: "/srv/expert-repositories/ota-worker-01/.runtime-tmp",
      gitCredentialConfigs: {},
      dockerImage: "expert-worker",
      dockerNetwork: "expert-egress",
      dockerSeccompProfile: "default",
      modelEnvNames: [],
      modelCredentialEnvNames: {},
      heartbeatMs: 1000,
      pollMs: 50,
      taskTimeoutMs: 60_000,
    },
    {
      createClient: () => ({
        claimTask: async () => null,
        renewLease: async () => undefined,
        completeTask: async () => undefined,
        failTask: async () => undefined,
        reportTaskStage: async (
          _claim,
          stage,
          _details,
          activity?: { sequence: number; tool?: string; count?: number },
        ) => {
          reports.push({ stage, ...(_details ? { details: _details } : {}), ...(activity ? { activity } : {}) });
        },
        close: () => undefined,
      }),
      createExecutor: (options) => {
        onActivity = options.onActivity;
        return async () => "unused";
      },
    },
  );

  assert.equal(typeof onActivity, "function");
  const claim = { workerId: "ota-worker-01", taskId: "task-1", runId: "run-1", fencing: 1, problem: "x" };
  await onActivity!(claim, "model.started", 1, undefined, 1);
  await onActivity!(claim, "model.output", 2, undefined, 1, "Analyzing retry path");
  await onActivity!(claim, "tool.activity", 3, "Read", 3);
  await onActivity!(claim, "model.completed", 4, undefined, 1);
  assert.deepEqual(reports, [
    { stage: "model.started", activity: { sequence: 1 } },
    { stage: "model.output", details: "Analyzing retry path", activity: { sequence: 2 } },
    { stage: "tool.activity", activity: { sequence: 3, tool: "Read", count: 3 } },
    { stage: "model.completed", activity: { sequence: 4 } },
  ]);
  runtime.close();
});

test("daemon processes owner workspace cleanup before claiming another task", async () => {
  const { mkdtemp, mkdir, stat } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = await mkdtemp(path.join(os.tmpdir(), "worker-cleanup-"));
  const workspaceKey = "work-11111111-a1";
  await mkdir(path.join(root, workspaceKey));
  const calls: string[] = [];
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443",
      workerId: "ota-worker-01",
      workerCredential: "ewc_test",
      capability: "ota",
      sourcePath: "/srv/ota",
      repositoryRoot: root,
      sharedTempRoot: path.join(root, ".runtime-tmp"),
      gitCredentialConfigs: {},
      dockerImage: "expert-worker",
      dockerNetwork: "expert-egress",
      dockerSeccompProfile: "default",
      modelEnvNames: [],
      modelCredentialEnvNames: {},
      heartbeatMs: 1000,
      pollMs: 50,
      taskTimeoutMs: 60_000,
    },
    {
      createClient: () => ({
        claimWorkspaceCleanup: async () => {
          calls.push("cleanup-claim");
          return {
            workspaceId: "workspace-1",
            workspaceKey,
            ownerWorkerId: "ota-worker-01",
            permissionModel: "shared-gid-v1" as const,
            ownerUid: null,
            ownerGid: null,
            fencing: 1,
            removeWorkspace: true,
          };
        },
        completeWorkspaceCleanup: async (_claim, success) => {
          calls.push("cleanup-complete:" + String(success));
        },
        claimTask: async () => {
          calls.push("task-claim");
          return null;
        },
        renewLease: async () => undefined,
        completeTask: async () => undefined,
        failTask: async () => undefined,
        close: () => calls.push("close"),
      }),
      createExecutor: () => async () => "unused",
      cleanupExecutionEnvironment: async (key) => {
        calls.push("environment-cleanup:" + key);
      },
    },
  );

  assert.equal(await runtime.runOnce(), true);
  await assert.rejects(stat(path.join(root, workspaceKey)));

  assert.deepEqual(calls, ["cleanup-claim", "environment-cleanup:" + workspaceKey, "cleanup-complete:true"]);
  runtime.close();
});

test("daemon environment-only cleanup preserves a retained workspace directory", async () => {
  const { mkdtemp, mkdir, stat } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = await mkdtemp(path.join(os.tmpdir(), "worker-env-cleanup-"));
  const workspaceKey = "work-retained-a1";
  const target = path.join(root, workspaceKey);
  await mkdir(target);
  const calls: string[] = [];
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443",
      workerId: "ota-worker-01",
      workerCredential: "ewc_test",
      capability: "ota",
      sourcePath: "/srv/ota",
      repositoryRoot: root,
      sharedTempRoot: path.join(root, ".runtime-tmp"),
      gitCredentialConfigs: {},
      dockerImage: "expert-worker",
      dockerNetwork: "expert-egress",
      dockerSeccompProfile: "default",
      modelEnvNames: [],
      modelCredentialEnvNames: {},
      heartbeatMs: 1000,
      pollMs: 50,
      taskTimeoutMs: 60_000,
    },
    {
      createClient: () => ({
        claimWorkspaceCleanup: async () => ({
          workspaceId: "workspace-retained",
          workspaceKey,
          ownerWorkerId: "ota-worker-01",
          permissionModel: "single-uid-v2" as const,
          ownerUid: 12345,
          ownerGid: 12345,
          fencing: 1,
          removeWorkspace: false,
        }),
        completeWorkspaceCleanup: async (_claim, success) => {
          calls.push("complete:" + String(success));
        },
        claimTask: async () => null,
        renewLease: async () => undefined,
        completeTask: async () => undefined,
        failTask: async () => undefined,
        close: () => undefined,
      }),
      createExecutor: () => async () => "unused",
      workerIdentity: { uid: 999, gid: 988 },
      cleanupExecutionEnvironment: async (key) => {
        calls.push("environment:" + key);
      },
    },
  );

  assert.equal(await runtime.runOnce(), true);
  assert.ok(await stat(target));
  assert.deepEqual(calls, ["environment:" + workspaceKey, "complete:true"]);
  runtime.close();
});

test("daemon rejects v2 cleanup on Worker uid drift before deleting workspace", async () => {
  const { mkdtemp, mkdir, stat } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = await mkdtemp(path.join(os.tmpdir(), "worker-cleanup-identity-"));
  const workspaceKey = "work-v2-cleanup-a1";
  const target = path.join(root, workspaceKey);
  await mkdir(target);
  let completed: unknown;
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443",
      workerId: "ota-worker-01",
      workerCredential: "ewc_test",
      capability: "ota",
      sourcePath: "/srv/ota",
      repositoryRoot: root,
      sharedTempRoot: path.join(root, ".runtime-tmp"),
      gitCredentialConfigs: {},
      dockerImage: "expert-worker",
      dockerNetwork: "expert-egress",
      dockerSeccompProfile: "default",
      modelEnvNames: [],
      modelCredentialEnvNames: {},
      heartbeatMs: 1000,
      pollMs: 50,
      taskTimeoutMs: 60_000,
    },
    {
      workerIdentity: { uid: 1000, gid: 988 },
      createClient: () => ({
        claimWorkspaceCleanup: async () => ({
          workspaceId: "workspace-v2",
          workspaceKey,
          ownerWorkerId: "ota-worker-01",
          permissionModel: "single-uid-v2" as const,
          ownerUid: 999,
          ownerGid: 988,
          fencing: 1,
          removeWorkspace: true,
        }),
        completeWorkspaceCleanup: async (_claim, success, errorCode) => {
          completed = { success, errorCode };
        },
        claimTask: async () => null,
        renewLease: async () => undefined,
        completeTask: async () => undefined,
        failTask: async () => undefined,
        close: () => undefined,
      }),
      createExecutor: () => async () => "unused",
    },
  );

  assert.equal(await runtime.runOnce(), true);
  assert.ok(await stat(target), "identity mismatch must not touch the workspace");
  assert.deepEqual(completed, { success: false, errorCode: "WORKSPACE_IDENTITY_MISMATCH" });
  runtime.close();
});

test("workspace permission capability advertises v2 only for non-root Worker identity", async () => {
  const daemon = await import("../src/expert-platform/worker-daemon.js");
  const models = (daemon as any).workspacePermissionModelsForWorkerIdentity as
    ((identity: { uid: number; gid: number }) => string[]) | undefined;
  assert.equal(typeof models, "function");
  assert.deepEqual(models!({ uid: 999, gid: 988 }), ["shared-gid-v1", "single-uid-v2"]);
  assert.deepEqual(models!({ uid: 0, gid: 988 }), ["shared-gid-v1"]);
  assert.deepEqual(models!({ uid: 999, gid: 0 }), ["shared-gid-v1"]);
});

test("daemon forwards runtime configuration to Docker executor factory", () => {
  let seen: unknown;
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443",
      workerId: "ota-worker-01",
      workerCredential: "ewc_test",
      capability: "ota",
      sourcePath: "/srv/ota",
      repositoryRoot: "/srv/expert-repositories",
      sharedTempRoot: "/srv/expert-repositories/ota-worker-01/.runtime-tmp",
      gitCredentialConfigs: {},
      dockerImage: "expert-worker",
      dockerNetwork: "expert-egress",
      dockerSeccompProfile: "unconfined",
      codexAuthFilePath: "/etc/expert/auth.json",
      codexConfigFilePath: "/etc/expert/provider.toml",
      modelEnvNames: ["OPENAI_API_KEY", "HTTPS_PROXY"],
      modelCredentialEnvNames: { "ai-router-default": "OPENAI_API_KEY" },
      heartbeatMs: 1000,
      pollMs: 50,
      taskTimeoutMs: 90_000,
      verificationTmpfsMb: 2048,
    },
    {
      workerIdentity: { uid: 999, gid: 988 },
      createClient: () => ({
        claimTask: async () => null,
        renewLease: async () => undefined,
        completeTask: async () => undefined,
        failTask: async () => undefined,
        close: () => undefined,
      }),
      createExecutor: (options) => {
        seen = options;
        return async () => "unused";
      },
    },
  );
  assert.equal(typeof (seen as { onStage?: unknown })?.onStage, "function");
  const { onStage: _onStage, onActivity: _onActivity, ...configuration } = seen as Record<string, unknown>;
  assert.deepEqual(configuration, {
    image: "expert-worker",
    sourcePath: "/srv/ota",
    repositoryRoot: "/srv/expert-repositories",
    sharedTempRoot: "/srv/expert-repositories/ota-worker-01/.runtime-tmp",
    gitCredentialConfigs: {},
    network: "expert-egress",
    seccompProfile: "unconfined",
    envNames: ["OPENAI_API_KEY", "HTTPS_PROXY"],
    modelCredentialEnvNames: { "ai-router-default": "OPENAI_API_KEY" },
    authFilePath: "/etc/expert/auth.json",
    configFilePath: "/etc/expert/provider.toml",
    timeoutMs: 90_000,
    workerIdentity: { uid: 999, gid: 988 },
    verificationTmpfsMb: 2048,
  });
  runtime.close();
});

test("daemon treats environment install request as authoritative and retries transient reporting", async () => {
  let onStage: ((claim: any, stage: string, details?: string) => Promise<void>) | undefined;
  let attempts = 0;
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443",
      workerId: "ota-worker-01",
      workerCredential: "ewc_test",
      capability: "ota",
      sourcePath: "/srv/ota",
      repositoryRoot: "/srv/expert-repositories",
      sharedTempRoot: "/srv/expert-repositories/.runtime-tmp",
      gitCredentialConfigs: {},
      dockerImage: "expert-worker",
      dockerNetwork: "expert-egress",
      dockerSeccompProfile: "default",
      modelEnvNames: [],
      modelCredentialEnvNames: {},
      heartbeatMs: 1000,
      pollMs: 50,
      taskTimeoutMs: 60_000,
    },
    {
      createClient: () => ({
        claimTask: async () => null,
        renewLease: async () => undefined,
        completeTask: async () => undefined,
        failTask: async () => undefined,
        reportTaskStage: async () => {
          attempts++;
          if (attempts === 1) throw new Error("TRANSIENT_REPORT_FAILURE");
          return undefined;
        },
        close: () => undefined,
      }),
      createExecutor: (options) => {
        onStage = options.onStage;
        return async () => "unused";
      },
    },
  );
  assert.ok(onStage);
  await onStage!(
    { workerId: "ota-worker-01", taskId: "task-1", runId: "run-1", fencing: 1, problem: "x" } as any,
    "environment.install.requested",
    "{}",
  );
  assert.equal(attempts, 2);
  runtime.close();
});

test("daemon processes owner publication operation before claiming another task", async () => {
  const calls: string[] = [];
  const lease = {
    publicationId: "pub-1",
    ownerWorkerId: "ota-worker-01",
    operation: "prepare" as const,
    fencing: 3,
    workspaceId: "workspace-1",
    branchName: "skillhub/work/work1-a1",
    sourceSubjectRevision: "workspace:" + "a".repeat(64),
    baseCommit: "b".repeat(40),
    commitSha: null,
    treeSha: null,
    artifactRef: null,
    pushRefspec: null,
    commitTimestamp: 1_800_000_000_000,
    commitAuthorName: "Team Skill Hub",
    commitAuthorEmail: "team-skill-hub@local.invalid",
    commitMessage: "Fix\n",
    executionSnapshot: {
      workspacePath: "/srv/workspaces/work1",
      repositoryUrl: "/srv/remotes/ota.git",
      defaultBranch: "main",
      branchPrefix: "skillhub/work/",
      protectedBranches: ["main"],
      allowedPushRemote: "origin" as const,
      expectedContentRevision: "a".repeat(64),
      approvedChangeSummary: {
        baseCommit: "b".repeat(40),
        changedFiles: ["README.md"],
        addedFiles: [],
        deletedFiles: [],
        diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
        contentRevision: "a".repeat(64),
      },
    },
  };
  let completed: unknown;
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443",
      workerId: "ota-worker-01",
      workerCredential: "ewc_test",
      capability: "ota",
      sourcePath: "/srv/ota",
      repositoryRoot: "/srv/expert-repositories",
      sharedTempRoot: "/srv/expert-repositories/ota-worker-01/.runtime-tmp",
      gitCredentialConfigs: {},
      dockerImage: "expert-worker",
      dockerNetwork: "expert-egress",
      dockerSeccompProfile: "default",
      modelEnvNames: [],
      modelCredentialEnvNames: {},
      heartbeatMs: 1000,
      pollMs: 50,
      taskTimeoutMs: 60_000,
    },
    {
      createClient: () => ({
        claimPublicationOperation: async () => {
          calls.push("publication-claim");
          return lease;
        },
        completePublicationOperation: async (_claim: any, result: any) => {
          calls.push("publication-complete");
          completed = result;
        },
        claimTask: async () => {
          calls.push("task-claim");
          return null;
        },
        renewLease: async () => undefined,
        completeTask: async () => undefined,
        failTask: async () => undefined,
        close: () => undefined,
      }),
      createExecutor: () => async () => "unused",
      preparePublication: async (input: any) => {
        calls.push("publication-prepare:" + input.workspacePath);
        return { branchName: input.branchName, commitSha: "c".repeat(40), treeSha: "d".repeat(40) };
      },
    } as any,
  );

  assert.equal(await runtime.runOnce(), true);
  assert.deepEqual(calls, ["publication-claim", "publication-prepare:/srv/workspaces/work1", "publication-complete"]);
  assert.deepEqual(completed, {
    success: true,
    commitSha: "c".repeat(40),
    treeSha: "d".repeat(40),
    artifactRef: "publication:pub-1",
    pushRefspec: "c".repeat(40) + ":refs/heads/skillhub/work/work1-a1",
  });
  runtime.close();
});
test("daemon rejects v2 publication on Worker uid drift before git access", async () => {
  let prepared = false;
  let completed: unknown;
  const lease = {
    publicationId: "pub-v2-drift",
    ownerWorkerId: "ota-worker-01",
    operation: "prepare" as const,
    fencing: 1,
    workspaceId: "workspace-v2",
    branchName: "skillhub/work/v2",
    sourceSubjectRevision: "workspace:" + "a".repeat(64),
    baseCommit: "b".repeat(40),
    commitSha: null,
    treeSha: null,
    artifactRef: null,
    pushRefspec: null,
    commitTimestamp: 1_800_000_000_000,
    commitAuthorName: "Team Skill Hub",
    commitAuthorEmail: "team-skill-hub@local.invalid",
    commitMessage: "Fix\n",
    executionSnapshot: {
      workspacePath: "/srv/workspaces/work-v2",
      workspacePermissionModel: "single-uid-v2" as const,
      workspaceOwnerUid: 999,
      workspaceOwnerGid: 988,
      repositoryUrl: "/srv/remotes/ota.git",
      defaultBranch: "main",
      branchPrefix: "skillhub/work/",
      protectedBranches: ["main"],
      allowedPushRemote: "origin" as const,
      expectedContentRevision: "a".repeat(64),
      approvedChangeSummary: {
        baseCommit: "b".repeat(40),
        changedFiles: ["README.md"],
        addedFiles: [],
        deletedFiles: [],
        diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
        contentRevision: "a".repeat(64),
      },
    },
  };
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443",
      workerId: "ota-worker-01",
      workerCredential: "ewc_test",
      capability: "ota",
      sourcePath: "/srv/ota",
      repositoryRoot: "/srv/expert-repositories",
      sharedTempRoot: "/srv/expert-repositories/ota-worker-01/.runtime-tmp",
      gitCredentialConfigs: {},
      dockerImage: "expert-worker",
      dockerNetwork: "expert-egress",
      dockerSeccompProfile: "default",
      modelEnvNames: [],
      modelCredentialEnvNames: {},
      heartbeatMs: 1000,
      pollMs: 50,
      taskTimeoutMs: 60_000,
    },
    {
      workerIdentity: { uid: 1000, gid: 988 },
      createClient: () => ({
        claimPublicationOperation: async () => lease,
        completePublicationOperation: async (_claim: any, result: any) => {
          completed = result;
        },
        claimTask: async () => null,
        renewLease: async () => undefined,
        completeTask: async () => undefined,
        failTask: async () => undefined,
        close: () => undefined,
      }),
      createExecutor: () => async () => "unused",
      preparePublication: async () => {
        prepared = true;
        throw new Error("must not run");
      },
    } as any,
  );

  assert.equal(await runtime.runOnce(), true);
  assert.equal(prepared, false);
  assert.deepEqual(completed, { success: false, errorCode: "WORKSPACE_IDENTITY_MISMATCH" });
  runtime.close();
});

test("Worker refuses GitLab MR API operations even if Hub sends a legacy claim", async () => {
  let providerCalls = 0;
  let completed: unknown;
  const lease = {
    changeRequestId: "cr-gitlab",
    ownerWorkerId: "ota-worker-01",
    fencing: 2,
    repositoryIdentity: "repo-1@7",
    repositoryUrl: "https://gitlab.example.test/group/project.git",
    headBranch: "tsh/work-a1",
    headCommit: "c".repeat(40),
    baseBranch: "main",
    title: "Fix publication",
    body: "Generated by Team Skill Hub",
    idempotencyKey: "publication:pub-1",
    credentialGrantRef: "publish-token",
  };
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443",
      workerId: "ota-worker-01",
      workerCredential: "ewc_test",
      capability: "ota",
      sourcePath: "/srv/ota",
      repositoryRoot: "/srv/expert-repositories",
      sharedTempRoot: "/srv/expert-repositories/ota-worker-01/.runtime-tmp",
      gitCredentialConfigs: {},
      dockerImage: "expert-worker",
      dockerNetwork: "expert-egress",
      dockerSeccompProfile: "default",
      modelEnvNames: [],
      modelCredentialEnvNames: {},
      heartbeatMs: 1000,
      pollMs: 50,
      taskTimeoutMs: 60_000,
    },
    {
      createClient: () => ({
        claimPublicationOperation: async () => null,
        completePublicationOperation: async () => undefined,
        claimChangeRequestOperation: async () => lease,
        completeChangeRequestOperation: async (_claim: any, result: any) => {
          completed = result;
        },
        claimTask: async () => null,
        renewLease: async () => undefined,
        completeTask: async () => undefined,
        failTask: async () => undefined,
        close: () => undefined,
      }),
      createExecutor: () => async () => "unused",
      createChangeRequestProvider: () => {
        providerCalls += 1;
        throw new Error("GitLab REST provider must not be created in Worker");
      },
    } as any,
  );

  assert.equal(await runtime.runOnce(), true);
  assert.equal(providerCalls, 0);
  assert.deepEqual(completed, {
    success: false,
    errorCode: "CHANGE_REQUEST_PROVIDER_NOT_SUPPORTED_ON_WORKER",
  });
  runtime.close();
});

test("daemon creates a change request on the host before claiming another task", async () => {
  const calls: string[] = [];
  let completed: unknown;
  const lease = {
    changeRequestId: "cr-1",
    ownerWorkerId: "ota-worker-01",
    fencing: 2,
    repositoryIdentity: "repo-1@7",
    repositoryUrl: "https://github.com/example/project.git",
    headBranch: "tsh/work-a1",
    headCommit: "c".repeat(40),
    baseBranch: "main",
    title: "Fix publication",
    body: "Generated by Team Skill Hub",
    idempotencyKey: "publication:pub-1",
    credentialGrantRef: "publish-token",
  };
  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443",
      workerId: "ota-worker-01",
      workerCredential: "ewc_test",
      capability: "ota",
      sourcePath: "/srv/ota",
      repositoryRoot: "/srv/expert-repositories",
      sharedTempRoot: "/srv/expert-repositories/ota-worker-01/.runtime-tmp",
      gitCredentialConfigs: {},
      dockerImage: "expert-worker",
      dockerNetwork: "expert-egress",
      dockerSeccompProfile: "default",
      modelEnvNames: [],
      modelCredentialEnvNames: {},
      heartbeatMs: 1000,
      pollMs: 50,
      taskTimeoutMs: 60_000,
    },
    {
      createClient: () => ({
        claimPublicationOperation: async () => {
          calls.push("publication-claim");
          return null;
        },
        completePublicationOperation: async () => undefined,
        claimChangeRequestOperation: async () => {
          calls.push("change-request-claim");
          return lease;
        },
        completeChangeRequestOperation: async (_claim: any, result: any) => {
          calls.push("change-request-complete");
          completed = result;
        },
        claimTask: async () => {
          calls.push("task-claim");
          return null;
        },
        renewLease: async () => undefined,
        completeTask: async () => undefined,
        failTask: async () => undefined,
        close: () => undefined,
      }),
      createExecutor: () => async () => "unused",
      createChangeRequestProvider: () => ({
        create: async (input: any) => {
          calls.push("provider-create:" + input.headBranch);
          return {
            provider: "github",
            externalId: "17",
            url: "https://github.com/example/project/pull/17",
            headCommit: input.headCommit,
            baseBranch: input.baseBranch,
          };
        },
      }),
    } as any,
  );

  assert.equal(await runtime.runOnce(), true);
  assert.deepEqual(calls, [
    "publication-claim",
    "change-request-claim",
    "provider-create:tsh/work-a1",
    "change-request-complete",
  ]);
  assert.deepEqual(completed, {
    success: true,
    provider: "github",
    externalId: "17",
    url: "https://github.com/example/project/pull/17",
    headCommit: "c".repeat(40),
    baseBranch: "main",
  });
  runtime.close();
});
