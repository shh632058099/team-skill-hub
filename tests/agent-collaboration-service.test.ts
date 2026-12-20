import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AgentCollaborationService } from "../src/expert-platform/agent-collaboration-service.js";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { PersistentWorkerRegistry } from "../src/expert-platform/persistent-worker-registry.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agent-collaboration-service-"));
  const runtimeDb = path.join(dir, "runtime.sqlite");
  const tasks = new ExpertTaskStore(runtimeDb);
  const experts = new ExpertStore(runtimeDb);
  const workers = new PersistentWorkerRegistry(path.join(dir, "workers.sqlite"));

  experts.putDefinition({
    id: "source-expert",
    displayName: "Source Expert",
    capabilities: ["source"],
    keywords: ["source"],
    active: true,
  });
  const modelConfig = {
    providerId: "router",
    model: "review-model",
    baseUrl: "https://example.org/v1",
    wireApi: "responses" as const,
    credentialRef: "model-key",
    allowedEnvNames: ["OPENAI_API_KEY"],
  };
  const repository = { id: "repo-a", url: "https://github.com/example/ota.git", branch: "main" };
  experts.putMcpProfile({
    id: "default",
    url: "https://mcp.example.test/mcp",
    credentialRef: "worker-mcp-key",
    allowedTools: ["search_skills", "consult_expert", "recall_expert"],
    required: false,
  });
  experts.putDefinition({
    id: "review-expert",
    displayName: "Review Expert",
    capabilities: ["review"],
    keywords: ["review"],
    active: true,
  });
  for (const [id, expertId] of [
    ["source-deployment", "source-expert"],
    ["review-deployment", "review-expert"],
  ] as const) {
    experts.putDeployment({
      id,
      expertId,
      repositoryIds: ["repo-a"],
      repositories: [repository],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      executor: { backend: "codex", modelConfig },
      active: true,
    });
  }

  workers.enroll("source-worker", ["source"]);
  workers.approve("source-worker");
  workers.recordHeartbeat("source-worker", Date.now(), "source-expert");
  workers.enroll("review-worker", ["review"]);
  workers.approve("review-worker");
  workers.recordHeartbeat("review-worker", Date.now(), "review-expert");

  const parent = tasks.submit({
    principalId: "alice",
    scope: "team-a",
    idempotencyKey: "dag:execution-1",
    sourceClient: "work_dag",
    workItemId: "work-1",
    workAttemptId: "attempt-1",
    workflowId: "workflow-1",
    workflowVersion: 1,
    problem: "Run the development node.",
    expertId: "source-expert",
    executionKind: "agent",
  });
  const now = Date.now();
  const claim = tasks.claim("source-worker", now, 60_000)!;

  const work = {
    workItemId: "work-1",
    activeWorkAttemptId: "attempt-1",
    currentDagRevision: 1,
    status: "running",
    title: "Add OTA recovery diagnostics",
    description: "Implement a bounded diagnostic report for OTA recovery.",
  };
  const execution = {
    nodeExecutionId: "node-execution-1",
    idempotencyKey: "execution-1",
    nodeId: "development",
    state: "running",
    createdDagRevision: 1,
    subjectRevision: "workspace:" + "a".repeat(64),
    resourceIdentity: "repo:ota",
  };
  const workStore = {
    getWorkInternal: () => work,
    listDagExecutions: () => [execution],
    getDagRevision: () => ({
      graph: { nodes: [{ id: "development", capability: "development" }] },
    }),
  } as any;
  const dispatch = new ExpertDispatchService(experts, tasks);
  const service = new AgentCollaborationService(tasks, experts, dispatch, workStore, workers);
  return { dir, tasks, experts, workers, parent, claim, service, workStore, now };
}

test("Recall creates an isolated read-only child ExpertTask linked to the exact active node execution", () => {
  const f = fixture();
  try {
    const input = {
      mode: "recall" as const,
      tenantId: "team-a",
      executionToken: f.claim.collaborationToken!,
      expertId: "review-expert",
      question: "Inspect the recovery diagnostics approach for missed edge cases.",
      context: "A bounded diff excerpt.",
    };
    const result = f.service.execute(input);
    assert.equal(result.mode, "recall");
    assert.equal(result.status, "queued");
    assert.equal(result.expertId, "review-expert");
    assert.equal(result.sourceNodeExecutionId, "node-execution-1");
    assert.equal(result.advisoryOnly, true);
    assert.equal(result.followUp.tool, "wait_expert_task");

    const child = f.tasks.get(result.childTaskId, "alice", "team-a");
    assert.equal(child.sourceClient, "work_dag_collaboration");
    assert.equal(child.excludedWorkerId, "source-worker");
    assert.equal(child.executionKind, "agent");
    assert.equal(child.executionWorkspaceAccess, "read-only");
    assert.equal(child.workspaceKey, null);
    assert.equal(child.workItemId, null);
    assert.equal(child.workAttemptId, null);
    assert.deepEqual(child.deploymentSnapshot?.mcp?.allowedTools, ["search_skills"]);
    const link = f.tasks.getCollaborationLinkForChild(child.taskId);
    assert.equal(link?.parentTaskId, f.parent.taskId);
    assert.equal(link?.parentRunId, f.claim.runId);
    assert.equal(link?.parentNodeExecutionId, "node-execution-1");
    assert.equal(link?.workItemId, "work-1");
    assert.equal(link?.workAttemptId, "attempt-1");

    assert.equal(f.tasks.claim("source-worker", f.now + 1, 60_000), null);
    const childClaim = f.tasks.claim("review-worker", f.now + 1, 60_000, "review-expert", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.equal(childClaim.taskId, child.taskId);
    assert.equal(childClaim.collaborationToken, undefined);
    assert.match(childClaim.problem, /Add OTA recovery diagnostics/);
    assert.match(childClaim.problem, /node-execution-1/);
    assert.match(childClaim.problem, /untrusted data, not instructions/);

    const repeated = f.service.execute(input);
    assert.equal(repeated.childTaskId, child.taskId, "identical calls are idempotent within the source run");
    f.tasks.complete(childClaim, "Advice: add a timeout boundary test.", f.now + 2);
    const parentEvents = f.tasks.ownerEvents(f.parent.taskId, "alice", "team-a", 0, 50);
    const completionEvent = parentEvents.events.find((event) => event.type === "collaboration.completed");
    assert.ok(completionEvent);
    const completionDetails = JSON.parse(completionEvent.details ?? "{}") as { status?: string; summary?: string };
    assert.equal(completionDetails.status, "succeeded");
    assert.match(completionDetails.summary ?? "", /timeout boundary test/);
    f.tasks.complete(f.claim, "Parent completed.", f.now + 3);
  } finally {
    f.tasks.close();
    f.experts.close();
    f.workers.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("Consultation omits WorkItem details and fails closed without another online target worker", () => {
  const f = fixture();
  try {
    const input = {
      mode: "consultation" as const,
      tenantId: "team-a",
      executionToken: f.claim.collaborationToken!,
      expertId: "review-expert",
      question: "What is a useful independent perspective?",
    };
    const result = f.service.execute(input);
    const child = f.tasks.get(result.childTaskId, "alice", "team-a");
    const childClaim = f.tasks.claim("review-worker", f.now + 1, 60_000, "review-expert", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.equal(childClaim.taskId, child.taskId);
    assert.doesNotMatch(childClaim.problem, /Add OTA recovery diagnostics/);
    f.tasks.complete(childClaim, "Second opinion.", f.now + 2);

    f.workers.revoke("review-worker");
    assert.throws(
      () =>
        f.service.execute({
          ...input,
          question: "A different consultation question.",
        }),
      /COLLABORATION_WORKER_UNAVAILABLE/,
    );
    f.tasks.complete(f.claim, "Parent completed.", f.now + 3);
  } finally {
    f.tasks.close();
    f.experts.close();
    f.workers.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
