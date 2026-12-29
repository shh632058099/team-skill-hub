import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createDockerAgentExecutor } from "../src/expert-platform/docker-agent-executor.js";
import type { SshTargetConfig } from "../src/expert-platform/ssh-target-config.js";
import type { SshTargetExecutor } from "../src/expert-platform/ssh-target-executor.js";
import type { Claim } from "../src/expert-platform/task-store.js";
import { createExpertWorkerRuntime } from "../src/expert-platform/worker-daemon.js";
import { WorkspacePhysicalLeaseStore } from "../src/expert-platform/workspace-physical-lease.js";
import { verifySshRoleWriteBoundary } from "../src/expert-platform/workspace-role-isolation.js";

test("worker runtime verifies SSH role isolation and acquires/releases physical lease when isolation is wired", async () => {
  const leaseDb = new DatabaseSync(":memory:");
  const physicalLeaseStore = new WorkspacePhysicalLeaseStore(leaseDb);
  const target: SshTargetConfig = {
    targetRef: "yocto-demo",
    host: "127.0.0.1",
    port: 22,
    user: "builder",
    privateKeyPath: "/key",
    knownHostsPath: "/known_hosts",
    workspacePath: "/srv/demo",
    repositoryPath: ".",
    editablePaths: ["meta-app"],
    stateDir: "/tmp/state",
    commands: [],
    allowRoot: false,
  };

  let isolationVerified = false;
  let leaseSeenDuringExec = false;
  let failed = "";

  const runtime = createExpertWorkerRuntime(
    {
      hubAddress: "hub:7443",
      workerId: "worker-ssh-1",
      workerCredential: "cred",
      capability: "dev",
      sourcePath: "/source",
      repositoryRoot: "/tmp/worker-wiring-test",
      sharedTempRoot: "/tmp/worker-wiring-test/tmp",
      gitCredentialConfigs: {},
      dockerImage: "worker",
      dockerNetwork: "egress",
      dockerSeccompProfile: "default",
      modelEnvNames: [],
      modelCredentialEnvNames: {},
      heartbeatMs: 1000,
      pollMs: 50,
      taskTimeoutMs: 60_000,
      sshTargets: [target],
      enableMultiRepoExecution: true,
    },
    {
      physicalLeaseStore,
      verifySshRoleIsolation: async ({ role }) => {
        await verifySshRoleWriteBoundary({
          role,
          unauthorizedProbePaths: ["/srv/demo/.git", "/srv/demo/vendor"],
          execProbe: async () => ({ writable: false }),
        });
        isolationVerified = true;
      },
      createClient: () => ({
        claimTask: async () => ({
          workerId: "worker-ssh-1",
          taskId: "task-1",
          workItemId: "wi-1",
          runId: "run-1",
          fencing: 1,
          problem: "develop",
          executionWorkspaceAccess: "read-write",
          executionEnvironment: {
            kind: "ssh-target",
            targetRef: "yocto-demo",
            workspaceKey: "ws-1",
            ownerWorkerId: "worker-ssh-1",
            targetConfigRevision: "rev-1",
          },
          deploymentSnapshot: {
            deploymentId: "dep",
            configVersion: 1,
            runtimeProfile: "claude-workspace-write",
            repository: null,
            executor: {
              backend: "claude",
              modelConfig: {
                providerId: "router",
                model: "model",
                baseUrl: "https://router.example/v1",
                wireApi: "anthropic-messages",
                allowedEnvNames: [],
              },
            },
            workspaceAuthorization: {
              version: 1,
              deploymentId: "dep",
              configVersion: 1,
              repositories: [
                {
                  repository: { id: "repo-a", url: "https://gitlab.example/a.git", branch: "main" },
                  repositoryPath: ".",
                  editablePaths: ["meta-app"],
                },
              ],
              verificationSteps: [],
            },
          },
        }),
        renewLease: async () => undefined,
        completeTask: async () => undefined,
        failTask: async (_c, err) => {
          failed = String(err);
        },
        close: () => undefined,
      }),
      createSshExecutor: () =>
        ({
          prepareWorkspace: async () => {
            leaseSeenDuringExec = physicalLeaseStore.get("ssh:yocto-demo:/srv/demo") !== null;
            throw new Error("STOP_AFTER_LEASE_CHECK");
          },
        }) as unknown as SshTargetExecutor,
    },
  );

  try {
    await runtime.runOnce();
    assert.equal(isolationVerified, true);
    assert.equal(leaseSeenDuringExec, true);
    assert.equal(failed, "EXECUTION_FAILED");
    // Physical lease is released in finally even on error
    assert.equal(physicalLeaseStore.get("ssh:yocto-demo:/srv/demo"), null);
  } finally {
    runtime.close();
    leaseDb.close();
  }
});

test("Docker agent executor uses role-enforced multiRepoIsolation mounts when configured", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "docker-multi-iso-"));
  try {
    const ws = path.join(root, "demo");
    mkdirSync(path.join(ws, "meta-app"), { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: ws });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: ws });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: ws });
    writeFileSync(path.join(ws, "meta-app/app.c"), "int a = 1;\n");
    execFileSync("git", ["add", "meta-app/app.c"], { cwd: ws });
    execFileSync("git", ["commit", "-m", "init"], { cwd: ws });
    let capturedArgs: readonly string[] = [];

    const execute = createDockerAgentExecutor({
      backend: "codex",
      image: "expert-image",
      sourcePath: ws,
      network: "expert-network",
      envNames: [],
      timeoutMs: 1000,
      multiRepoIsolation: {
        role: "developer",
        workspacePath: ws,
        editablePaths: ["meta-app"],
      },
      runProcess: async (proc) => {
        capturedArgs = proc.args;
        return "done";
      },
    });

    const modelConfig = {
      providerId: "router",
      model: "test",
      baseUrl: "https://example.test",
      wireApi: "responses" as const,
      allowedEnvNames: [],
    };
    const multiRepoClaim = {
      workerId: "worker-1",
      taskId: "task-1",
      runId: "run-1",
      fencing: 1,
      problem: "Update meta-app",
      executionWorkspaceAccess: "read-write",
      modelConfig,
      deploymentSnapshot: {
        deploymentId: "dep",
        configVersion: 1,
        runtimeProfile: "codex-workspace-write",
        repository: null,
        executor: { backend: "codex", modelConfig },
        workspaceAuthorization: {
          version: 1,
          deploymentId: "dep",
          configVersion: 1,
          repositories: [
            {
              repository: { id: "repo-a", url: "https://example.test/a", branch: "main" },
              repositoryPath: ".",
              editablePaths: ["meta-app"],
            },
          ],
          verificationSteps: [],
        },
      },
    } as Claim;

    const result = await execute(multiRepoClaim, new AbortController().signal);
    assert.equal(typeof result === "string" ? result : result.result, "done");
    assert.ok(typeof result === "object" && result.workspaceChangeSummary?.contentRevision);
    assert.ok(capturedArgs.includes(`type=bind,src=${ws},dst=/workspace,readonly`));
    assert.ok(capturedArgs.includes(`type=bind,src=${path.join(ws, "meta-app")},dst=/workspace/meta-app`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
