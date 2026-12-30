import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Claim } from "../src/expert-platform/task-store.js";
import type { WorkspaceRestoreLogEntry } from "../src/expert-platform/workspace-restore-engine.js";
import type { RemoteRestoreLease, RemoteRestoreCompletionResult } from "../src/expert-platform/remote-worker.js";
import { createDockerAgentExecutor } from "../src/expert-platform/docker-agent-executor.js";
import { WorkspaceCheckpointStore } from "../src/expert-platform/workspace-checkpoint-store.js";
import { createExpertWorkerRuntime } from "../src/expert-platform/worker-daemon.js";
import { WorkOrchestrator } from "../src/expert-platform/work-orchestrator.js";
import type {
  PublicationOperationLease,
  PublicationOperationResult,
} from "../src/expert-platform/work-publication-store.js";
import { computeWorkspaceChangeSummary } from "../src/expert-platform/workspace-change-summary.js";
import { WorkspaceDeliveryBatchStore } from "../src/expert-platform/workspace-delivery-batch-store.js";

test("Docker Worker checkpoints successive writes and restores through its own queue", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "docker-checkpoint-"));
  const workspace = path.join(root, "workspace");
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" }).trim();
  const checkpoints = new WorkspaceCheckpointStore(":memory:");
  let daemon: ReturnType<typeof createExpertWorkerRuntime> | undefined;
  try {
    execFileSync("git", ["init", "-b", "main", workspace]);
    const source = path.join(workspace, "a.c");
    const added = path.join(workspace, "b.c");
    const dirty = path.join(workspace, "dirty.c");
    writeFileSync(source, "base\n");
    writeFileSync(dirty, "clean\n");
    git("add", "a.c", "dirty.c");
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
    writeFileSync(dirty, "user\n");
    chmodSync(dirty, 0o600);
    const modelConfig = {
      providerId: "router",
      model: "test",
      baseUrl: "https://example.invalid",
      wireApi: "responses",
      allowedEnvNames: [],
    };
    const deployment = {
      deploymentId: "dep",
      configVersion: 1,
      runtimeProfile: "codex-workspace-write",
      repository: null,
      executor: { backend: "codex", modelConfig, environment: { kind: "ephemeral-docker" } },
      workspaceAuthorization: {
        version: 1,
        deploymentId: "dep",
        configVersion: 1,
        verificationSteps: [],
        repositories: [
          {
            repository: { id: "repo", url: "https://example.invalid/repo.git", branch: "main" },
            repositoryPath: ".",
            editablePaths: ["."],
          },
        ],
      },
    };
    const authorization = deployment.workspaceAuthorization;
    const claim = (id: string) =>
      ({
        taskId: id,
        runId: id,
        fencing: 1,
        workerId: "worker",
        workItemId: "work",
        workAttemptId: "attempt",
        workspaceKey: "key",
        executionKind: "agent",
        executionWorkspaceAccess: "read-write",
        problem: "edit",
        modelConfig,
        deploymentSnapshot: deployment,
      }) as unknown as Claim;
    let nextTask: Claim | null = claim("first");
    let nextRestore: RemoteRestoreLease | null = null;
    let recovery = "";
    let frozen: Claim["workspaceBaseline"];
    let freezes = 0;
    let runs = 0;
    const failures: unknown[] = [];
    const results: RemoteRestoreCompletionResult[] = [];
    const progress: WorkspaceRestoreLogEntry[] = [];
    let loseCompletion = true;
    daemon = createExpertWorkerRuntime(
      {
        hubAddress: "127.0.0.1:50051",
        workerId: "worker",
        workerCredential: "fixture",
        capability: "dev",
        sourcePath: workspace,
        repositoryRoot: root,
        sharedTempRoot: root,
        gitCredentialConfigs: {},
        dockerImage: "unused",
        dockerNetwork: "expert-network",
        dockerSeccompProfile: "default",
        modelEnvNames: [],
        modelCredentialEnvNames: {},
        heartbeatMs: 5000,
        pollMs: 1000,
        taskTimeoutMs: 10000,
        enableMultiRepoExecution: true,
        multiRepoIsolationEnforced: true,
        multiRepoWorkspacePath: workspace,
      },
      {
        checkpointStore: checkpoints,
        createExecutor: (options) =>
          createDockerAgentExecutor({
            ...options,
            backend: "codex",
            multiRepoIsolation: { role: "developer", workspacePath: workspace, editablePaths: ["a.c", "dirty.c"] },
            runProcess: async () => {
              if (++runs === 1) writeFileSync(source, "task\n");
              else writeFileSync(added, "task addition\n");
              return "edited";
            },
          }),
        createClient: () => ({
          registerWorker: async () => ({}),
          heartbeat: async () => ({}),
          renewLease: async () => ({}),
          close: () => {},
          claimTask: async () => {
            const task = nextTask;
            nextTask = null;
            return task;
          },
          reportTaskStage: async () => ({}),
          completeTask: async () => ({}),
          failTask: async (_claim, error) => {
            failures.push(error);
          },
          uploadWorkspaceRecoveryArtifact: async ({ chunks }) => {
            recovery = Buffer.concat(chunks).toString("base64");
          },
          freezeWorkspaceBase: async ({ observedRepositoriesJson }) => {
            freezes++;
            frozen = {
              version: 1,
              freezeId: "attempt:frozen",
              workAttemptId: "attempt",
              workItemId: "work",
              workspaceKey: "key",
              authorization: { deploymentId: "dep", configVersion: 1 },
              repositories: JSON.parse(observedRepositoriesJson!).map((baseline: { repositoryPath: string }) => ({
                repositoryId: authorization.repositories[0]!.repository.id,
                baseline,
              })),
            } as Claim["workspaceBaseline"];
            return { freeze_record_json: JSON.stringify(frozen) };
          },
          claimRemoteRestore: async () => {
            const restore = nextRestore;
            nextRestore = null;
            return restore;
          },
          reportRemoteRestoreProgress: async (_claim, entry) => {
            progress.push(entry);
          },
          completeRemoteRestore: async (claimed, result) => {
            if (claimed.operation === "apply" && loseCompletion) {
              loseCompletion = false;
              throw new Error("completion response lost");
            }
            results.push(result);
          },
        }),
      },
    );
    await daemon.runOnce();
    assert.deepEqual(failures, []);
    const first = checkpoints.get("attempt");
    assert.ok(first, "successful Docker write must persist a trusted checkpoint");
    assert.equal(first.baselineId, "attempt:frozen");
    assert.equal(first.repositories[0]?.paths["a.c"]?.state, "file");
    nextTask = { ...claim("second"), workspaceBaseline: frozen };
    await daemon.runOnce();
    assert.deepEqual(failures, []);
    assert.equal(freezes, 1);
    assert.deepEqual(Object.keys(checkpoints.get("attempt")!.repositories[0]!.paths).sort(), ["a.c", "b.c", "dirty.c"]);

    const restore: RemoteRestoreLease = {
      requestId: "restore",
      workAttemptId: "attempt",
      workItemId: "work",
      physicalWorkspaceId: workspace,
      operation: "preview",
      operator: "operator",
      fencing: 1,
      artifactId: "fixture",
      manifestDigest: "fixture",
      recoveryArtifactBase64: recovery,
    };
    nextRestore = restore;
    await daemon.runOnce();
    assert.equal(results[0]?.success, true, JSON.stringify(results[0]));
    nextRestore = { ...restore, operation: "apply" };
    await assert.rejects(daemon.runOnce(), /completion response lost/);
    assert.ok(progress.some((entry) => entry.relativePath === "a.c" && entry.status === "restored"));
    assert.equal(results.length, 1, "lost success ack must not be converted into a failed completion");
    progress.length = 0;
    nextRestore = { ...restore, operation: "apply", fencing: 2 };
    await daemon.runOnce();
    assert.ok(progress.length > 0 && progress.every((entry) => entry.status === "skipped_already_restored"));
    assert.equal(results[1]?.success, true, JSON.stringify(results[1]));
    assert.equal(readFileSync(source, "utf8"), "base\n");
    assert.throws(() => readFileSync(added), { code: "ENOENT" });
    assert.equal(readFileSync(dirty, "utf8"), "user\n");
    assert.equal(statSync(dirty).mode & 0o777, 0o600);
  } finally {
    daemon?.close();
    checkpoints.close();
    rmSync(root, { recursive: true, force: true });
  }
});

const subject = `workspace:${"c".repeat(64)}`;
const digest = "d".repeat(64);
const base = "a".repeat(40);
const revision = {
  baseCommit: base,
  changedFiles: ["a.c"],
  addedFiles: [],
  deletedFiles: [],
  contentRevision: digest,
  diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
};

test("publication freezes the reviewed composite subject and carries the selected repo baseline", () => {
  const batches = new WorkspaceDeliveryBatchStore(":memory:");
  const workspace = {
    workspaceId: "ws",
    workspaceKey: "key",
    path: "/fixture",
    ownerWorkerId: "worker",
    baseCommit: base,
  };
  const repo = {
    id: "repo",
    url: "https://gitlab.invalid/group/repo.git",
    branch: "main",
    publicationPolicy: {
      version: 1,
      permissions: ["prepare-commit", "push-work-branch"],
      branchPrefix: "skillhub/",
      protectedBranches: [],
      allowedPushRemote: "local",
    },
  };
  const binding = {
    expertId: "expert",
    deploymentId: "dep",
    deploymentConfigVersion: 1,
    workspaceAuthorization: { repositories: [{ repository: repo, repositoryPath: "bsp", editablePaths: ["."] }] },
  };
  const dirty = { "user.c": `100644:${"e".repeat(64)}` };
  const stores = {
    getWork: () => ({ title: "Fixture", orchestrationEngine: "dynamic-dag" }),
    listAttempts: () => [{ sequence: 1, workspaceId: "ws", workAttemptId: "attempt", dispatchBinding: binding }],
    getDagContext: () => ({ facts: { "review.accepted": true } }),
    listReviewDecisions: () => [],
    getWorkspace: () => workspace,
    getWorkspaceExecutionBinding: () => null,
    getWorkspaceBaseFreeze: () => ({
      repositories: [{ repositoryId: "repo", baseline: { baseCommit: base, initialDirtyDigests: dirty } }],
    }),
  };
  const reviewed = {
    executionKind: "agent",
    status: "succeeded",
    workspaceKey: "key",
    schemaVersion: 3,
    workspaceChangeSummary: {
      ...revision,
      changedFiles: ["bsp/a.c"],
      compositeSubjectRevision: subject,
      repositorySummaries: { repo: revision },
    },
  };
  const tasks = {
    listByWorkAttempt: () => [
      reviewed,
      {
        ...reviewed,
        workspaceChangeSummary: {
          ...reviewed.workspaceChangeSummary,
          compositeSubjectRevision: `workspace:${"f".repeat(64)}`,
          repositorySummaries: { repo: { ...revision, contentRevision: "f".repeat(64) } },
        },
      },
    ],
  };
  const publications = { listPublications: () => [], createOrReusePublication: (request: unknown) => request };
  const orchestrator = new WorkOrchestrator(
    stores as never,
    tasks as never,
    {} as never,
    () => true,
    publications as never,
    undefined,
    batches,
  );
  try {
    const result = orchestrator.ensurePublication("work", "p", "scope", 1, {
      resourceKey: "repo:repo",
      repositoryId: "repo",
      subjectRevision: subject,
    });
    assert.deepEqual(
      batches.get("attempt")?.members.map((m) => m.changeSummary.changedFiles),
      [["a.c"]],
    );
    assert.equal(result.executionSnapshot?.expectedContentRevision, digest);
    assert.deepEqual(result.executionSnapshot?.initialDirtyDigests, dirty);
  } finally {
    batches.close();
  }
});

for (const [name, remoteName] of [
  ["root", "origin"],
  ["bsp", "local"],
] as const) {
  test(`Docker Worker prepares and pushes ${name} without changing HEAD or index`, async () => {
    const temp = mkdtempSync(path.join(os.tmpdir(), "docker-publication-"));
    const workspace = path.join(temp, "workspace");
    const repo = name === "root" ? workspace : path.join(workspace, name);
    const remote = path.join(temp, "remote.git");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    let daemon: ReturnType<typeof createExpertWorkerRuntime> | undefined;
    try {
      git(temp, "init", "--bare", remote);
      git(temp, "init", "-b", "main", workspace);
      if (repo !== workspace) git(workspace, "init", "-b", "main", name);
      writeFileSync(path.join(repo, "a.c"), "int a = 1;\n");
      git(repo, "add", "a.c");
      git(repo, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
      git(repo, "remote", "add", remoteName, remote);
      const baseCommit = git(repo, "rev-parse", "HEAD");
      const index = readFileSync(path.join(repo, ".git", "index"));
      writeFileSync(path.join(repo, "a.c"), "int a = 2;\n");
      const approvedChangeSummary = await computeWorkspaceChangeSummary(repo, baseCommit);
      const branchName = "skillhub/work";
      const claim: PublicationOperationLease = {
        publicationId: "pub",
        ownerWorkerId: "worker",
        operation: "prepare",
        fencing: 1,
        workspaceId: "ws",
        branchName,
        sourceSubjectRevision: subject,
        baseCommit,
        commitSha: null,
        treeSha: null,
        artifactRef: null,
        pushRefspec: null,
        commitTimestamp: 1_800_000_000_000,
        commitAuthorName: "Fixture",
        commitAuthorEmail: "test@example.invalid",
        commitMessage: "Edit",
        executionSnapshot: {
          workspacePath: workspace,
          repositoryPath: name === "root" ? "." : name,
          repositoryUrl: remote,
          defaultBranch: "main",
          branchPrefix: "skillhub/",
          protectedBranches: ["main"],
          allowedPushRemote: remoteName,
          expectedContentRevision: approvedChangeSummary.contentRevision,
          approvedChangeSummary: { ...approvedChangeSummary, compositeSubjectRevision: subject },
        },
      };
      const results: PublicationOperationResult[] = [];
      daemon = createExpertWorkerRuntime(
        {
          hubAddress: "127.0.0.1:50051",
          workerId: "worker",
          workerCredential: "fixture",
          capability: "dev",
          sourcePath: workspace,
          repositoryRoot: temp,
          sharedTempRoot: temp,
          gitCredentialConfigs: {},
          dockerImage: "unused",
          dockerNetwork: "none",
          dockerSeccompProfile: "default",
          modelEnvNames: [],
          modelCredentialEnvNames: {},
          heartbeatMs: 5000,
          pollMs: 1000,
          taskTimeoutMs: 10000,
        },
        {
          createClient: () => ({
            registerWorker: async () => ({}),
            claimTask: async () => null,
            heartbeat: async () => ({}),
            renewLease: async () => ({}),
            completeTask: async () => ({}),
            failTask: async () => ({}),
            close: () => {},
            claimPublicationOperation: async () => claim,
            completePublicationOperation: async (_claim, result) => {
              results.push(result);
            },
          }),
        },
      );
      await daemon.runOnce();
      const prepared = results[0];
      assert.ok(prepared?.success && prepared.commitSha && prepared.pushRefspec, JSON.stringify(prepared));
      assert.equal(git(repo, "symbolic-ref", "--short", "HEAD"), "main");
      assert.equal(git(repo, "rev-parse", "HEAD"), baseCommit);
      assert.deepEqual(readFileSync(path.join(repo, ".git", "index")), index);
      assert.equal(git(repo, "diff-tree", "--no-commit-id", "--name-only", "-r", prepared.commitSha), "a.c");
      assert.equal(git(repo, "show", `${prepared.commitSha}:a.c`), "int a = 2;");
      Object.assign(claim, { operation: "push", commitSha: prepared.commitSha, pushRefspec: prepared.pushRefspec });
      await daemon.runOnce();
      assert.ok(results[1]?.success, JSON.stringify(results[1]));
      assert.equal(git(remote, "rev-parse", `refs/heads/${branchName}`), prepared.commitSha);
    } finally {
      daemon?.close();
      rmSync(temp, { recursive: true, force: true });
    }
  });
}
