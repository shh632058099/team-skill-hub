import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { runRemoteWorkerOnce } from "../src/expert-platform/remote-worker.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { PersistentWorkerRegistry } from "../src/expert-platform/persistent-worker-registry.js";
import {
  ExpertWorkerClient,
  requestWorkerBootstrap,
  startExpertWorkerGrpcServer,
} from "../src/expert-platform/grpc-transport.js";

test("bootstrap registration waits for approval and returns a one-time credential after activation", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-grpc-bootstrap-"));
  const tasks = new ExpertTaskStore(path.join(dir, "tasks.sqlite"));
  const workers = new PersistentWorkerRegistry(path.join(dir, "workers.sqlite"));
  const server = await startExpertWorkerGrpcServer(tasks, workers, "127.0.0.1:0", {
    bootstrapToken: "bootstrap-test-token",
    bootstrapAllowedCapabilities: ["ota"],
  });
  try {
    await assert.rejects(
      () => requestWorkerBootstrap(server.address, "wrong-token", "ota-worker-01", ["ota"], `ewc_${"z".repeat(43)}`),
      /WORKER_BOOTSTRAP_UNAUTHENTICATED/,
    );
    const proposedCredential = `ewc_${"a".repeat(43)}`;
    const pending = await requestWorkerBootstrap(
      server.address,
      "bootstrap-test-token",
      "ota-worker-01",
      ["ota"],
      proposedCredential,
    );
    assert.equal(pending.status, "pending");
    assert.equal(pending.credential, "");
    assert.equal(workers.get("ota-worker-01").status, "pending");

    workers.approve("ota-worker-01");
    const active = await requestWorkerBootstrap(
      server.address,
      "bootstrap-test-token",
      "ota-worker-01",
      ["ota"],
      proposedCredential,
    );
    assert.equal(active.status, "active");
    assert.match(active.credential ?? "", /^ewc_[A-Za-z0-9_-]+$/);
    assert.equal(active.credential, proposedCredential);
    assert.equal(workers.authenticate("ota-worker-01", active.credential ?? ""), true);
    const retry = await requestWorkerBootstrap(
      server.address,
      "bootstrap-test-token",
      "ota-worker-01",
      ["ota"],
      proposedCredential,
    );
    assert.equal(retry.credential, proposedCredential);
    await assert.rejects(
      () =>
        requestWorkerBootstrap(
          server.address,
          "bootstrap-test-token",
          "ota-worker-01",
          ["ota"],
          `ewc_${"b".repeat(43)}`,
        ),
      /WORKER_CREDENTIAL_ALREADY_ISSUED/,
    );
    await assert.rejects(
      () =>
        requestWorkerBootstrap(
          server.address,
          "bootstrap-test-token",
          "ota-worker-02",
          ["admin"],
          `ewc_${"c".repeat(43)}`,
        ),
      /WORKER_CAPABILITY_NOT_ALLOWED/,
    );
  } finally {
    await server.close();
    tasks.close();
    workers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bootstrap can auto-activate only capabilities in its explicit allowlist", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-grpc-bootstrap-"));
  const tasks = new ExpertTaskStore(path.join(dir, "tasks.sqlite"));
  const workers = new PersistentWorkerRegistry(path.join(dir, "workers.sqlite"));
  const server = await startExpertWorkerGrpcServer(tasks, workers, "127.0.0.1:0", {
    bootstrapToken: "bootstrap-test-token",
    bootstrapAutoApprove: true,
    bootstrapAllowedCapabilities: ["ota"],
  });
  try {
    const response = await requestWorkerBootstrap(
      server.address,
      "bootstrap-test-token",
      "ota-worker-02",
      ["ota"],
      `ewc_${"d".repeat(43)}`,
    );
    assert.equal(response.status, "active");
    assert.equal(response.credential, `ewc_${"d".repeat(43)}`);
    assert.equal(workers.isAuthorized("ota-worker-02", "ota"), true);
  } finally {
    await server.close();
    tasks.close();
    workers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gRPC worker identity is bound to metadata credential", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-grpc-auth-"));
  const tasks = new ExpertTaskStore(path.join(dir, "tasks.sqlite"));
  const workers = new PersistentWorkerRegistry(path.join(dir, "workers.sqlite"));
  workers.enroll("worker-1", ["ota"]);
  workers.approve("worker-1");
  const token = workers.issueCredential("worker-1");
  tasks.submit({ principalId: "alice", scope: "org", idempotencyKey: "auth", problem: "OTA failure", expertId: "ota" });
  const server = await startExpertWorkerGrpcServer(tasks, workers, "127.0.0.1:0");
  try {
    const valid = new ExpertWorkerClient(server.address, { workerId: "worker-1", credential: token });
    assert.ok(await valid.claimTask("worker-1", "ota"));
    valid.close();

    const forged = new ExpertWorkerClient(server.address, { workerId: "worker-1", credential: token + "x" });
    await assert.rejects(() => forged.claimTask("worker-1", "ota"), /WORKER_UNAUTHENTICATED/);
    forged.close();
  } finally {
    await server.close();
    tasks.close();
    workers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gRPC completion validation exposes safe structured reason code without arbitrary hint", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-grpc-completion-error-"));
  const tasks = new ExpertTaskStore(path.join(dir, "tasks.sqlite"));
  const workers = new PersistentWorkerRegistry(path.join(dir, "workers.sqlite"));
  workers.enroll("worker-1", ["ota"]);
  workers.approve("worker-1");
  const token = workers.issueCredential("worker-1");
  tasks.submit({
    principalId: "alice",
    scope: "org",
    idempotencyKey: "completion-error",
    problem: "Inspect OTA failure",
    expertId: "ota",
  });
  const server = await startExpertWorkerGrpcServer(tasks, workers, "127.0.0.1:0");
  const client = new ExpertWorkerClient(server.address, { workerId: "worker-1", credential: token });
  try {
    const claim = await client.claimTask("worker-1", "ota");
    assert.ok(claim);
    await assert.rejects(
      () =>
        client.completeTask(claim!, "result", undefined, undefined, {
          baseCommit: "a".repeat(40),
          changedFiles: [],
          addedFiles: ["examples/basic.c", "REVIEW.md"],
          deletedFiles: [],
          diffStat: { filesChanged: 2, insertions: 2, deletions: 0 },
          contentRevision: "b".repeat(64),
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /INVALID_WORKSPACE_CHANGE_SUMMARY/);
        const serviceError = error as Error & { metadata?: { get(key: string): unknown[] } };
        assert.equal(serviceError.metadata?.get("x-expert-error-code")[0], "INVALID_WORKSPACE_CHANGE_SUMMARY");
        assert.deepEqual(serviceError.metadata?.get("x-expert-error-hint-bin") ?? [], []);
        return true;
      },
    );
  } finally {
    client.close();
    await server.close();
    tasks.close();
    workers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real gRPC completion rejection terminally fails the claimed task without lease replay", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-grpc-completion-terminal-"));
  const tasks = new ExpertTaskStore(path.join(dir, "tasks.sqlite"));
  const workers = new PersistentWorkerRegistry(path.join(dir, "workers.sqlite"));
  workers.enroll("worker-1", ["ota"]);
  workers.approve("worker-1");
  const token = workers.issueCredential("worker-1");
  const task = tasks.submit({
    principalId: "alice",
    scope: "org",
    idempotencyKey: "completion-terminal",
    problem: "Inspect OTA failure",
    expertId: "ota",
  });
  const server = await startExpertWorkerGrpcServer(tasks, workers, "127.0.0.1:0");
  const client = new ExpertWorkerClient(server.address, { workerId: "worker-1", credential: token });
  try {
    assert.equal(
      await runRemoteWorkerOnce(
        client,
        "worker-1",
        "ota",
        async () => ({
          result: "result",
          workspaceChangeSummary: {
            baseCommit: "a".repeat(40),
            changedFiles: [],
            addedFiles: ["examples/basic.c", "REVIEW.md"],
            deletedFiles: [],
            diffStat: { filesChanged: 2, insertions: 2, deletions: 0 },
            contentRevision: "b".repeat(64),
          },
        }),
        { completionRetryDelaysMs: [] },
      ),
      true,
    );
    const stored = tasks.get(task.taskId, "alice", "org");
    assert.equal(stored.status, "failed");
    assert.equal(stored.result, "INVALID_WORKSPACE_CHANGE_SUMMARY");
  } finally {
    client.close();
    await server.close();
    tasks.close();
    workers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("idle ClaimTask polling updates worker heartbeat even when no task is available", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-grpc-heartbeat-"));
  const tasks = new ExpertTaskStore(path.join(dir, "tasks.sqlite"));
  const workers = new PersistentWorkerRegistry(path.join(dir, "workers.sqlite"));
  workers.enroll("idle-worker", ["ota"]);
  workers.approve("idle-worker");
  const token = workers.issueCredential("idle-worker");
  const server = await startExpertWorkerGrpcServer(tasks, workers, "127.0.0.1:0");
  try {
    assert.equal(workers.get("idle-worker").connectionStatus, "not_connected");
    const client = new ExpertWorkerClient(server.address, { workerId: "idle-worker", credential: token });
    assert.equal(await client.claimTask("idle-worker", "ota"), null);
    const worker = workers.get("idle-worker");
    assert.equal(worker.connectionStatus, "online");
    assert.ok(typeof worker.lastSeenAt === "number");
    client.close();
  } finally {
    await server.close();
    tasks.close();
    workers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("credential identity must match request worker id and revocation takes effect immediately", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-grpc-auth-"));
  const tasks = new ExpertTaskStore(path.join(dir, "tasks.sqlite"));
  const workers = new PersistentWorkerRegistry(path.join(dir, "workers.sqlite"));
  workers.enroll("worker-1", ["ota"]);
  workers.approve("worker-1");
  const token = workers.issueCredential("worker-1");
  workers.enroll("worker-2", ["ota"]);
  workers.approve("worker-2");
  const server = await startExpertWorkerGrpcServer(tasks, workers, "127.0.0.1:0");
  try {
    const client = new ExpertWorkerClient(server.address, { workerId: "worker-1", credential: token });
    await assert.rejects(() => client.claimTask("worker-2", "ota"), /WORKER_IDENTITY_MISMATCH/);
    workers.revoke("worker-1");
    await assert.rejects(() => client.claimTask("worker-1", "ota"), /WORKER_UNAUTHENTICATED/);
    client.close();
  } finally {
    await server.close();
    tasks.close();
    workers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("worker claim includes the configured repository URL and branch without exposing credential material", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "expert-grpc-repository-"));
  const db = path.join(dir, "runtime.sqlite");
  const tasks = new ExpertTaskStore(db);
  const experts = new ExpertStore(db);
  const workers = new PersistentWorkerRegistry(path.join(dir, "workers.sqlite"));
  const repository = {
    id: "repo-0123456789abcdefabcd",
    url: "git@github.com:example/ota.git",
    branch: "release/1.0",
    credentialRef: "ota-readonly",
    gitProxyUrl: "http://proxy.internal:7890",
  };
  experts.putDefinition({
    id: "ota",
    displayName: "OTA",
    capabilities: ["ota"],
    keywords: [],
    active: true,
    modelConfig: {
      providerId: "bst",
      model: "gpt-5.6-luna",
      baseUrl: "https://route.briancs.shop/v1",
      wireApi: "responses",
      allowedEnvNames: ["OPENAI_API_KEY"],
    },
  });
  experts.putDeployment({
    id: "ota-default",
    expertId: "ota",
    repositoryIds: [repository.id],
    repositories: [repository],
    principals: ["alice"],
    runtimeProfile: "codex-readonly",
    active: true,
  });
  workers.enroll("worker-1", ["ota"]);
  workers.approve("worker-1");
  const token = workers.issueCredential("worker-1");
  tasks.submit({
    principalId: "alice",
    scope: "org",
    idempotencyKey: "repo-claim",
    problem: "OTA issue",
    expertId: "ota",
    repositoryId: repository.id,
  });
  const server = await startExpertWorkerGrpcServer(tasks, workers, "127.0.0.1:0", { experts });
  try {
    const client = new ExpertWorkerClient(server.address, { workerId: "worker-1", credential: token });
    const claim = await client.claimTask("worker-1", "ota");
    assert.equal(claim?.repositoryId, repository.id);
    assert.equal(claim?.repositoryUrl, repository.url);
    assert.equal(claim?.repositoryBranch, repository.branch);
    assert.equal(claim?.repositoryCredentialRef, repository.credentialRef);
    assert.equal(claim?.repositoryGitProxyUrl, repository.gitProxyUrl);
    assert.deepEqual(claim?.modelConfig, {
      providerId: "bst",
      model: "gpt-5.6-luna",
      baseUrl: "https://route.briancs.shop/v1",
      wireApi: "responses",
      allowedEnvNames: ["OPENAI_API_KEY"],
    });
    client.close();
  } finally {
    await server.close();
    tasks.close();
    experts.close();
    workers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
