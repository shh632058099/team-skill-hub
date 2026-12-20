import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { createControlDagAdapters } from "../src/expert-platform/work-dag-control-adapters.js";
import { WorkDagPlannerCoordinator, WorkDagScheduler } from "../src/expert-platform/work-dag-engine.js";
import { WorkDagSeedPlanner } from "../src/expert-platform/work-dag-planners.js";
import { WorkDagRuntime } from "../src/expert-platform/work-dag-runtime-service.js";
import { validateGraph, type DagGraph } from "../src/expert-platform/work-dag.js";
import { currentChangeRequestForContext } from "../src/expert-platform/work-dag-delivery-adapters.js";
import type { WorkPublicationRecord, WorkPublicationStore } from "../src/expert-platform/work-publication-store.js";
import type {
  WorkChangeRequestRecord,
  WorkChangeRequestStore,
} from "../src/expert-platform/work-change-request-store.js";
import type {
  GitLabMergeRequestStatus,
  GitLabPipelineStatus,
} from "../src/expert-platform/git-change-request-provider.js";

function setup(graph: DagGraph, now = 100, withSource = false, repositoryId?: string) {
  const dir = mkdtempSync(join(tmpdir(), "typed-waits-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  if (repositoryId) {
    const base = store.getWorkflow("investigation").definition;
    store.putWorkflow("typed-wait-merge", 1, {
      ...structuredClone(base),
      validation: { requiredEvidence: [], required: [] },
      review: { required: false },
      publication: { required: false, mode: "work_branch", approvalRequired: false },
      completion: { require: ["no_unresolved_blocker"] },
      graph: { mode: "dynamic-dag" },
    });
  }
  const input = {
    principalId: "a",
    scope: "s",
    idempotencyKey: "typed-" + Math.random().toString(16).slice(2),
    sourceType: withSource ? "gitlab" : "mcp",
    ...(withSource ? { sourceScope: "group/project", sourceRef: "issue/12" } : {}),
    title: "typed wait",
    description: "wait safely",
    workflowId: repositoryId ? "typed-wait-merge" : "investigation",
    ...(repositoryId ? { repositoryId } : {}),
  };
  const work = store.createOrReuseWork(input, now);
  store.ensureRequirementSnapshot(work.workItemId, now);
  if (repositoryId) {
    const current = store.getWorkInternal(work.workItemId);
    store.setCurrentSubjectRevision(work.workItemId, "a", "s", current.stateRevision, "revision-1", now + 1);
  }
  const plannerInput = store.getDagPlannerInput(work.workItemId);
  const proposal = store.submitDagProposal(
    {
      workItemId: work.workItemId,
      principalId: "a",
      scope: "s",
      expectedWorkRevision: plannerInput.frozen.workRevision,
      expectedDagRevision: plannerInput.frozen.dagRevision,
      expectedRequirementRevision: plannerInput.frozen.requirementRevision,
      plannerIdentity: "test",
      plannerVersion: "1",
      plannerInputDigest: plannerInput.digest,
      reasonCode: "initial",
      graph,
    },
    now,
  );
  assert.equal(proposal.status, "accepted", proposal.decisionCodes.join(","));
  return { dir, store, workItemId: work.workItemId };
}

function addAttempt(store: WorkOrchestrationStore, workItemId: string, now: number) {
  const work = store.getWorkInternal(workItemId);
  return store.createWorkAttempt(
    workItemId,
    "a",
    "s",
    work.stateRevision,
    {
      reason: "initial",
      expertId: "test",
      deploymentId: "test-deployment",
      deploymentConfigVersion: 1,
    },
    now,
  );
}

function startNode(store: WorkOrchestrationStore, workItemId: string, nodeId: string, now: number) {
  const work = store.getWorkInternal(workItemId);
  const claim = store.claimDagNode(
    workItemId,
    "a",
    "s",
    nodeId,
    "worker",
    work.stateRevision,
    work.currentDagRevision,
    now,
    10_000,
  );
  return store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, now + 1);
}

test("graph validation rejects malformed or open-ended typed wait conditions", () => {
  const malformed = {
    nodes: [waitNode({ kind: "source_state", state: "active", injected: "unexpected" } as any)],
    edges: [],
  } as DagGraph;
  assert.throws(() => validateGraph(malformed), /DAG_INVALID_WAIT_CONDITION/);
});

test("environment mutation wait accepts only a same-resource mutating Agent target", () => {
  const graph: DagGraph = {
    nodes: [
      {
        ...waitNode(),
        id: "env-wait",
        capability: "environment_mutation_finished:install",
        resource: "workspace",
        subject: "revision-1",
      },
      {
        id: "install",
        kind: "agent",
        capability: "install-deps",
        subject: "revision-1",
        resource: "workspace",
        mutates: true,
        requirements: [],
      },
    ],
    edges: [],
  };
  assert.doesNotThrow(() => validateGraph(graph));
  assert.throws(
    () =>
      validateGraph({
        ...graph,
        nodes: graph.nodes.map((node) => (node.id === "install" ? { ...node, resource: "repo:other" } : node)),
      }),
    /DAG_INVALID_WAIT_CONDITION/,
  );
});

function waitNode(waitCondition?: DagGraph["nodes"][number]["waitCondition"], timeoutMs?: number) {
  return {
    id: "wait",
    kind: "wait" as const,
    capability: "external_callback",
    subject: null,
    resource: null,
    mutates: false,
    requirements: [],
    ...(waitCondition ? { waitCondition } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
  };
}

async function startWaitAdapter(
  store: WorkOrchestrationStore,
  workItemId: string,
  now: number,
  options?: {
    publications?: Pick<WorkPublicationStore, "listPublications">;
    requests?: Pick<WorkChangeRequestStore, "getByPublication">;
    readChangeRequestStatus?: (record: WorkChangeRequestRecord) => Promise<GitLabMergeRequestStatus>;
    readPipelineStatus?: (publication: WorkPublicationRecord) => Promise<GitLabPipelineStatus | null>;
  },
) {
  const node = store.getDagRevision(workItemId, 1).graph.nodes.find((item) => item.id === "wait")!;
  const execution = startNode(store, workItemId, "wait", now);
  const context = {
    work: store.getWork(workItemId, "a", "s"),
    node,
    execution,
    dagRevision: 1,
    signal: new AbortController().signal,
  } as any;
  const adapter = createControlDagAdapters(
    store,
    options?.publications,
    options?.requests,
    options?.readChangeRequestStatus,
    options?.readPipelineStatus,
  ).find((item) => item.kind === "wait")!;
  await adapter.execute(context);
  return { adapter, context, execution };
}
function pipelineWaitGraph(): DagGraph {
  return {
    nodes: [
      {
        id: "prepare",
        kind: "publication",
        capability: "prepare",
        subject: "revision-1",
        resource: "workspace",
        mutates: false,
        requirements: [],
      },
      {
        id: "push",
        kind: "publication",
        capability: "push",
        subject: "revision-1",
        resource: "workspace",
        mutates: false,
        requirements: [],
      },
      {
        id: "wait",
        kind: "wait",
        capability: "pipeline_succeeded",
        subject: "revision-1",
        resource: "workspace",
        mutates: false,
        requirements: [],
      },
    ],
    edges: [
      { from: "prepare", to: "push" },
      { from: "push", to: "wait" },
    ],
  };
}

function changeRequestWaitGraph(timeoutMs?: number): DagGraph {
  return {
    nodes: [
      {
        id: "prepare",
        kind: "publication",
        capability: "prepare",
        subject: "revision-1",
        resource: "workspace",
        mutates: false,
        requirements: [],
      },
      {
        id: "push",
        kind: "publication",
        capability: "push",
        subject: "revision-1",
        resource: "workspace",
        mutates: false,
        requirements: [],
      },
      {
        id: "create-mr",
        kind: "change_request",
        capability: "create",
        subject: "revision-1",
        resource: "workspace",
        mutates: false,
        requirements: [],
      },
      {
        id: "wait",
        kind: "wait",
        capability: "change_request_merged",
        subject: "revision-1",
        resource: "workspace",
        mutates: false,
        requirements: [],
        ...(timeoutMs ? { timeoutMs } : {}),
      },
    ],
    edges: [
      { from: "prepare", to: "push" },
      { from: "push", to: "create-mr" },
      { from: "create-mr", to: "wait" },
    ],
  };
}

function changeRequestWaitRecords(workItemId: string, workAttemptId: string) {
  const publication = {
    publicationId: "publication-1",
    workItemId,
    workAttemptId,
    workspaceId: "workspace-1",
    state: "pushed",
    sourceSubjectRevision: "revision-1",
    baseCommit: "b".repeat(40),
    repositoryId: "repo-1",
    repositoryIdentityRevision: 1,
    publicationPolicyRevision: 1,
    branchName: "tsh/work-a1",
    commitSha: "c".repeat(40),
    treeSha: "d".repeat(40),
    artifactRef: "artifact-1",
    pushRemoteName: "origin",
    pushRefspec: "refs/heads/tsh/work-a1",
    ownerWorkerId: "worker-1",
    commitTimestamp: 1,
    commitAuthorName: "TSH",
    commitAuthorEmail: "tsh@example.invalid",
    commitMessage: "change",
    executionSnapshot: {
      repositoryUrl: "https://gitlab.example.test/group/project.git",
      defaultBranch: "main",
      branchPrefix: "tsh/",
      protectedBranches: ["main"],
      allowedPushRemote: "origin",
      credentialRef: "hub-gitlab-token",
      expectedContentRevision: "revision-1",
      approvedChangeSummary: {},
    },
    preparedAt: 1,
    approvedAt: 2,
    pushedAt: 3,
    lastErrorCode: null,
    lastErrorContext: null,
    retryCount: 0,
    nextAttemptAt: null,
    createdAt: 1,
    updatedAt: 3,
  } as unknown as WorkPublicationRecord;
  const snapshot = publication.executionSnapshot!;
  const request = {
    changeRequestId: "change-request-1",
    workItemId,
    workAttemptId,
    publicationId: publication.publicationId,
    ownerWorkerId: publication.ownerWorkerId,
    repositoryIdentity: "repo-1@1",
    repositoryUrl: snapshot.repositoryUrl,
    headBranch: publication.branchName,
    headCommit: publication.commitSha,
    baseBranch: snapshot.defaultBranch,
    title: "Implement feature",
    body: "Generated by Team Skill Hub",
    idempotencyKey: "publication:" + publication.publicationId,
    credentialGrantRef: snapshot.credentialRef,
    state: "created",
    provider: "gitlab",
    externalId: "23",
    url: "https://gitlab.example.test/group/project/-/merge_requests/23",
    retryCount: 0,
    nextAttemptAt: null,
    lastErrorCode: null,
    operationFencing: 1,
    createdAt: 4,
    updatedAt: 5,
  } as unknown as WorkChangeRequestRecord;
  return { publication, request };
}

async function startChangeRequestMergedWait(
  now = 100,
  options?: {
    publications?: WorkPublicationRecord[];
    request?: WorkChangeRequestRecord | null;
    reader?: (record: WorkChangeRequestRecord) => Promise<GitLabMergeRequestStatus>;
    timeoutMs?: number;
  },
) {
  const fixture = setup(changeRequestWaitGraph(options?.timeoutMs), now, false, "repo-1");
  const attempt = addAttempt(fixture.store, fixture.workItemId, now + 2);
  for (const [index, nodeId] of ["prepare", "push", "create-mr"].entries()) {
    const predecessor = startNode(fixture.store, fixture.workItemId, nodeId, now + 3 + index * 2);
    fixture.store.reconcileDagNodeResult(
      predecessor.nodeExecutionId,
      "worker",
      predecessor.fence,
      { status: "succeeded", summary: nodeId + " completed" },
      now + 4 + index * 2,
    );
  }
  const { publication, request } = changeRequestWaitRecords(fixture.workItemId, attempt.workAttemptId);
  const publications = { listPublications: () => options?.publications ?? [publication] };
  const requests = {
    getByPublication: (publicationId: string) =>
      publicationId === publication.publicationId ? (options?.request === undefined ? request : options.request) : null,
  };
  const started = await startWaitAdapter(fixture.store, fixture.workItemId, now + 10, {
    publications,
    requests,
    readChangeRequestStatus: options?.reader,
  });
  return { ...fixture, ...started, attempt, publication, request, publications, requests };
}

test("environment mutation wait resolves only after the referenced Agent advances its persisted environment", async () => {
  const condition = { kind: "environment_mutation_finished" as const, nodeId: "install" };
  const target = {
    id: "install",
    kind: "agent" as const,
    capability: "install-deps",
    subject: "revision-1",
    resource: "workspace",
    mutates: true,
    requirements: [],
  };
  const graph: DagGraph = { nodes: [target], edges: [] };
  const targetExecution = {
    nodeExecutionId: "node-exec",
    nodeId: "install",
    createdDagRevision: 1,
    generation: 1,
    state: "succeeded",
    startedAt: 20,
    createdAt: 20,
    startEnvironment: {
      revision: 4,
      imageRef: "env:4",
      imageDigest: "sha256:" + "4".repeat(64),
      identity: "workspace:w|rev:4|image:sha256:" + "4".repeat(64),
      workerId: "worker",
    },
  };
  const workspace: {
    workspaceId: string;
    workspaceKey: string;
    workItemId: string;
    workAttemptId: string;
    resourceKey: string;
    ownerWorkerId: string;
    environmentRevision: number;
    environmentUpdatedAt: number | null;
    environmentFailureRevision: number | null;
    environmentFailureCode: string | null;
    environmentFailureAt: number | null;
  } = {
    workspaceId: "workspace-id",
    workspaceKey: "w",
    workItemId: "work-1",
    workAttemptId: "attempt-1",
    resourceKey: "workspace",
    ownerWorkerId: "worker",
    environmentRevision: 4,
    environmentUpdatedAt: 19,
    environmentFailureRevision: null,
    environmentFailureCode: null,
    environmentFailureAt: null,
  };
  const wait: any = {
    waitId: "wait-1",
    state: "waiting",
    condition,
    capability: "environment_mutation_finished:install",
    expiresAt: null,
  };
  let attemptStartedAt = 30;
  const fakeStore: any = {
    getWorkInternal: () => ({ workItemId: "work-1", currentDagRevision: 1, activeWorkAttemptId: "attempt-1" }),
    getDagRevision: () => ({ graph }),
    listDagExecutions: () => [targetExecution],
    getActiveAttempt: () => ({ workAttemptId: "attempt-1", status: "active", startedAt: attemptStartedAt }),
    listAttempts: () => [],
    getWorkspaceForResource: () => workspace,
    getDagWaitByExecution: () => wait,
    resolveDagWaitCondition: (_id: string, payload: unknown) => {
      Object.assign(wait, { state: "signaled", signalPayload: payload, signalDigest: "digest" });
      return wait;
    },
  };
  const adapter = createControlDagAdapters(fakeStore).find((item) => item.kind === "wait")!;
  const context: any = {
    work: { workItemId: "work-1", activeWorkAttemptId: "attempt-1" },
    node: { ...waitNode(condition), subject: "revision-1", resource: "workspace" },
    execution: { nodeExecutionId: "wait-exec" },
    dagRevision: 1,
  };
  workspace.environmentRevision = 5;
  workspace.environmentUpdatedAt = 25;
  assert.equal(await adapter.reconcile!(context), null);
  attemptStartedAt = 15;
  workspace.environmentRevision = 4;
  workspace.environmentUpdatedAt = 19;
  assert.equal(await adapter.reconcile!(context), null);
  workspace.environmentRevision = 5;
  workspace.environmentUpdatedAt = 25;
  const result = await adapter.reconcile!(context);
  assert.equal(result?.status, "succeeded");
  assert.equal(result?.summary, "Workspace environment mutation finished");
  assert.equal(wait.state, "signaled");
  assert.equal(
    (result?.facts ?? []).some((fact) => fact.key === "wait.environment_revision" && fact.value === 5),
    true,
  );
  Object.assign(wait, { state: "waiting", signalPayload: null });
  workspace.environmentFailureRevision = 5;
  workspace.environmentFailureCode = "PACKAGE_INSTALL_FAILED";
  workspace.environmentFailureAt = 26;
  const failed = await adapter.reconcile!(context);
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.summary, "PACKAGE_INSTALL_FAILED");
});

test("pipeline success wait binds provider proof to the current publication and attempt", async () => {
  const graph = pipelineWaitGraph();
  assert.doesNotThrow(() => validateGraph(graph));
  const invalid = structuredClone(graph);
  invalid.nodes.find((node) => node.id === "push")!.resource = "repo:other";
  assert.throws(() => validateGraph(invalid), /DAG_INVALID_WAIT_CONDITION/);

  const fixture = setup(graph, 100, false, "repo-1");
  try {
    const attempt = addAttempt(fixture.store, fixture.workItemId, 102);
    for (const [index, nodeId] of ["prepare", "push"].entries()) {
      const predecessor = startNode(fixture.store, fixture.workItemId, nodeId, 103 + index * 2);
      fixture.store.reconcileDagNodeResult(
        predecessor.nodeExecutionId,
        "worker",
        predecessor.fence,
        { status: "succeeded", summary: nodeId + " completed" },
        104 + index * 2,
      );
    }
    const { publication } = changeRequestWaitRecords(fixture.workItemId, attempt.workAttemptId);
    let reads = 0;
    const started = await startWaitAdapter(fixture.store, fixture.workItemId, 110, {
      publications: { listPublications: () => [publication] },
      readPipelineStatus: async () => {
        reads += 1;
        return {
          id: 91,
          sha: publication.commitSha!,
          ref: publication.branchName,
          status: "success",
          createdAt: "2026-12-19T12:00:00.000Z",
        };
      },
    });
    const waiting = fixture.store.getDagWaitByExecution(started.execution.nodeExecutionId)!;
    assert.throws(
      () => fixture.store.signalDagWait(waiting.correlationKey, { status: "success" }, "forged-pipeline", 111),
      /DAG_WAIT_CONDITION_NOT_MET/,
    );
    assert.equal((await started.adapter.reconcile!(started.context))?.status, "succeeded");
    assert.equal(reads, 1);
    const resolved = fixture.store.getDagWaitByExecution(started.execution.nodeExecutionId)!;
    assert.equal(resolved.state, "signaled");
    assert.deepEqual(resolved.signalPayload, {
      kind: "pipeline_succeeded",
      publicationId: publication.publicationId,
      workAttemptId: attempt.workAttemptId,
      pipelineId: 91,
      commitSha: publication.commitSha,
      ref: publication.branchName,
    });
  } finally {
    fixture.store.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("store rejects malformed typed wait conditions at its persistence boundary", () => {
  const { dir, store, workItemId } = setup({
    nodes: [
      waitNode(),
      {
        id: "work",
        kind: "agent",
        capability: "analysis",
        subject: null,
        resource: null,
        mutates: false,
        requirements: [],
      },
    ],
    edges: [],
  });
  try {
    addAttempt(store, workItemId, 101);
    const execution = startNode(store, workItemId, "wait", 102);
    assert.throws(
      () =>
        store.ensureDagWait(execution.nodeExecutionId, "external_callback", "malformed-condition", null, 103, {
          kind: "source_state",
          state: "unexpected",
        } as any),
      /INVALID_DAG_WAIT_CONDITION/,
    );
    assert.equal(store.getDagWaitByExecution(execution.nodeExecutionId), null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deadline fences late signals and emits wait.escalated exactly once", async () => {
  const { dir, store, workItemId } = setup(
    {
      nodes: [
        waitNode(undefined, 50),
        {
          id: "work",
          kind: "agent",
          capability: "analysis",
          subject: null,
          resource: null,
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    },
    100,
  );
  try {
    addAttempt(store, workItemId, 101);
    const execution = startNode(store, workItemId, "wait", 102);
    const wait = store.ensureDagWait(execution.nodeExecutionId, "external_callback", "deadline:wait", 150, 103);
    const late = store.signalDagWait(wait.correlationKey, { ok: true }, "late-event", 151);
    assert.equal(late.state, "expired");
    assert.equal(store.expireDagWait(wait.waitId, 152).state, "expired");
    const events = store.listEvents(workItemId, 0, 100).events.filter((event) => event.eventType === "wait.escalated");
    assert.equal(events.length, 1);
    assert.equal(events[0]?.details?.reasonCode, "WAIT_EXPIRED");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("typed wait deadline is persisted even when an external signal arrives after expiry", () => {
  const condition = { kind: "source_state" as const, state: "terminal" as const };
  const { dir, store, workItemId } = setup(
    {
      nodes: [
        waitNode(condition),
        {
          id: "work",
          kind: "agent",
          capability: "analysis",
          subject: null,
          resource: null,
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    },
    100,
    true,
  );
  try {
    addAttempt(store, workItemId, 101);
    const execution = startNode(store, workItemId, "wait", 102);
    const wait = store.ensureDagWait(execution.nodeExecutionId, "source_state", "typed-deadline", 150, 103, condition);
    assert.equal(store.signalDagWait(wait.correlationKey, { state: "terminal" }, "late-typed", 151).state, "expired");
    assert.equal(store.expireDagWait(wait.waitId, 152).state, "expired");
    assert.equal(
      store.listEvents(workItemId, 0, 100).events.filter((event) => event.eventType === "wait.escalated").length,
      1,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("source-state wait uses only exact durable WorkItem source observations; external signals cannot bypass it", async () => {
  const condition = { kind: "source_state" as const, state: "terminal" as const };
  const { dir, store, workItemId } = setup(
    {
      nodes: [
        waitNode(condition),
        {
          id: "work",
          kind: "agent",
          capability: "analysis",
          subject: null,
          resource: null,
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    },
    100,
    true,
  );
  try {
    addAttempt(store, workItemId, 101);
    const { adapter, context, execution } = await startWaitAdapter(store, workItemId, 102);
    const wait = store.getDagWaitByExecution(execution.nodeExecutionId)!;
    assert.throws(
      () => store.signalDagWait(wait.correlationKey, { state: "terminal" }, "forged", 104),
      /DAG_WAIT_CONDITION_NOT_MET/,
    );
    assert.equal(store.getDagWaitByExecution(execution.nodeExecutionId)?.state, "waiting");
    assert.equal(await adapter.reconcile!(context), null);
    const work = store.getWorkInternal(workItemId);
    store.recordSourceObservation(
      {
        workItemId,
        sourceType: work.sourceType!,
        sourceScope: work.sourceScope!,
        sourceRef: work.sourceRef!,
        state: "terminal",
        fingerprint: "source-terminal-1",
        observedAt: 105,
      },
      105,
    );
    assert.equal((await adapter.reconcile!(context))?.status, "succeeded");
    assert.equal(store.getDagWaitByExecution(execution.nodeExecutionId)?.state, "signaled");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("node-success wait is bound to a distinct current DAG node and resolves only after success", async () => {
  const condition = { kind: "node_succeeded" as const, nodeId: "child" };
  const graph: DagGraph = {
    nodes: [
      waitNode(condition),
      {
        id: "child",
        kind: "agent",
        capability: "analysis",
        subject: null,
        resource: null,
        mutates: false,
        requirements: [],
      },
    ],
    edges: [],
  };
  const { dir, store, workItemId } = setup(graph);
  try {
    addAttempt(store, workItemId, 101);
    const { adapter, context, execution } = await startWaitAdapter(store, workItemId, 102);
    assert.equal(await adapter.reconcile!(context), null);
    const child = startNode(store, workItemId, "child", 105);
    store.reconcileDagNodeResult(
      child.nodeExecutionId,
      "worker",
      child.fence,
      { status: "succeeded", summary: "child complete" },
      107,
    );
    assert.equal((await adapter.reconcile!(context))?.status, "succeeded");
    assert.equal(store.getDagWaitByExecution(execution.nodeExecutionId)?.state, "signaled");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approval-recorded wait observes an existing current-subject approval and never grants one", async () => {
  const condition = { kind: "approval_recorded" as const, approvalScope: "work_completion" as const };
  const { dir, store, workItemId } = setup({
    nodes: [
      waitNode(condition),
      {
        id: "work",
        kind: "agent",
        capability: "analysis",
        subject: null,
        resource: null,
        mutates: false,
        requirements: [],
      },
    ],
    edges: [],
  });
  try {
    let work = store.getWorkInternal(workItemId);
    store.setCurrentSubjectRevision(workItemId, "a", "s", work.stateRevision, "workspace:revision-1", 101);
    const completedAttempt = addAttempt(store, workItemId, 102);
    work = store.getWorkInternal(workItemId);
    store.finishWorkAttempt(
      workItemId,
      completedAttempt.workAttemptId,
      "a",
      "s",
      work.stateRevision,
      "succeeded",
      "running",
      103,
    );
    addAttempt(store, workItemId, 104);
    work = store.getWorkInternal(workItemId);
    store.recordApproval(
      workItemId,
      "a",
      "s",
      {
        expectedRevision: work.stateRevision,
        actor: "reviewer",
        role: "reviewer",
        approvalScope: "work_completion",
        subjectType: "workspace_revision",
        subjectRevision: "workspace:revision-1",
        decision: "approved",
      },
      105,
    );
    const { adapter, context, execution } = await startWaitAdapter(store, workItemId, 106);
    assert.equal((await adapter.reconcile!(context))?.status, "succeeded");
    assert.equal(store.getDagWaitByExecution(execution.nodeExecutionId)?.state, "signaled");
    assert.equal(store.listApprovals(workItemId).length, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expired wait without an explicit failure successor blocks for review instead of generic replan", async () => {
  const now = Date.now();
  const { dir, store, workItemId } = setup(
    {
      nodes: [
        waitNode(undefined, 1),
        {
          id: "work",
          kind: "agent",
          capability: "analysis",
          subject: null,
          resource: null,
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    },
    now,
  );
  try {
    addAttempt(store, workItemId, now + 1);
    const runtime = new WorkDagRuntime(
      store,
      new WorkDagPlannerCoordinator(store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(store, createControlDagAdapters(store)),
    );
    assert.equal(await runtime.reconcileWork(workItemId, "a", "s", now + 2), true);
    const execution = store.listDagExecutions(workItemId).find((item) => item.nodeId === "wait")!;
    assert.equal(store.getDagWaitByExecution(execution.nodeExecutionId)?.state, "waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(await runtime.reconcileWork(workItemId, "a", "s", Date.now() + 1), true);
    assert.equal(store.getDagWaitByExecution(execution.nodeExecutionId)?.state, "expired");
    assert.equal(await runtime.reconcileWork(workItemId, "a", "s", Date.now() + 2), true);
    assert.equal(store.getWorkInternal(workItemId).status, "blocked");
    const blocked = store.listEvents(workItemId, 0, 100).events.find((event) => event.eventType === "work.blocked");
    assert.equal(blocked?.details?.reason, "WAIT_EXPIRED");
    assert.equal(blocked?.details?.resumeCondition, "manual");
    assert.equal(blocked?.details?.blockedByType, "dag_wait");
    assert.equal(
      store.listDagProposals(workItemId).filter((proposal) => proposal.reasonCode === "new_information").length,
      0,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("node-success wait dependency participates in cycle validation", () => {
  const graph: DagGraph = {
    nodes: [
      waitNode({ kind: "node_succeeded", nodeId: "child" }),
      {
        id: "child",
        kind: "agent",
        capability: "analysis",
        subject: null,
        resource: null,
        mutates: false,
        requirements: [],
      },
    ],
    edges: [{ from: "wait", to: "child" }],
  };
  assert.throws(() => validateGraph(graph), /DAG_CYCLE/);
});

test("change-request-merged wait requires one direct predecessor on the exact same repository resource and subject", () => {
  const graph: DagGraph = {
    nodes: [
      {
        id: "mr",
        kind: "change_request",
        capability: "create",
        subject: "workspace:revision-1",
        resource: "repo:repo-1",
        mutates: false,
        requirements: [],
      },
      {
        id: "merged",
        kind: "wait",
        capability: "change_request_merged",
        subject: "workspace:revision-1",
        resource: "repo:repo-1",
        mutates: false,
        requirements: [],
      },
    ],
    edges: [{ from: "mr", to: "merged" }],
  };
  assert.doesNotThrow(() => validateGraph(graph));
});

test("change-request-merged wait rejects missing, mismatched or ambiguous predecessor and mutating wait", () => {
  const mr = {
    id: "mr",
    kind: "change_request" as const,
    capability: "create",
    subject: "workspace:revision-1",
    resource: "repo:repo-1",
    mutates: false,
    requirements: [],
  };
  const wait = {
    id: "merged",
    kind: "wait" as const,
    capability: "change_request_merged",
    subject: "workspace:revision-1",
    resource: "repo:repo-1",
    mutates: false,
    requirements: [],
    waitCondition: { kind: "change_request_merged" as const },
  };
  assert.throws(() => validateGraph({ nodes: [wait], edges: [] }), /DAG_INVALID_WAIT_CONDITION/);
  assert.throws(
    () =>
      validateGraph({
        nodes: [
          { ...mr, subject: null },
          { ...wait, subject: null },
        ],
        edges: [{ from: "mr", to: "merged" }],
      }),
    /DAG_INVALID_WAIT_CONDITION/,
  );
  assert.throws(
    () => validateGraph({ nodes: [mr, { ...wait, resource: "repo:repo-2" }], edges: [{ from: "mr", to: "merged" }] }),
    /DAG_INVALID_WAIT_CONDITION/,
  );
  assert.throws(
    () =>
      validateGraph({
        nodes: [mr, { ...wait, subject: "workspace:revision-2" }],
        edges: [{ from: "mr", to: "merged" }],
      }),
    /DAG_INVALID_WAIT_CONDITION/,
  );
  assert.throws(
    () => validateGraph({ nodes: [mr, { ...wait, mutates: true }], edges: [{ from: "mr", to: "merged" }] }),
    /DAG_INVALID_WAIT_CONDITION/,
  );
  assert.throws(
    () =>
      validateGraph({
        nodes: [mr, { ...mr, id: "mr-2" }, wait],
        edges: [
          { from: "mr", to: "merged" },
          { from: "mr-2", to: "merged" },
        ],
      }),
    /DAG_INVALID_WAIT_CONDITION/,
  );
  assert.throws(
    () =>
      validateGraph({
        nodes: [mr, wait],
        edges: [
          { from: "missing", to: "merged" },
          { from: "mr", to: "merged" },
        ],
      }),
    /DAG_INVALID_ENDPOINT/,
  );
});

test("change-request-merged wait participates in ordinary DAG cycle rejection", () => {
  const graph: DagGraph = {
    nodes: [
      {
        id: "mr",
        kind: "change_request",
        capability: "create",
        subject: "revision-1",
        resource: "repo:repo-1",
        mutates: false,
        requirements: [],
      },
      {
        id: "merged",
        kind: "wait",
        capability: "change_request_merged",
        subject: "revision-1",
        resource: "repo:repo-1",
        mutates: false,
        requirements: [],
        waitCondition: { kind: "change_request_merged" as const },
      },
    ],
    edges: [
      { from: "mr", to: "merged" },
      { from: "merged", to: "mr" },
    ],
  };
  assert.throws(() => validateGraph(graph), /DAG_CYCLE/);
});

test("change-request-merged wait resolves only from authoritative status bound to the current publication", async () => {
  const fixture = await startChangeRequestMergedWait(100, {
    reader: async () => ({ state: "merged", mergedAt: "2026-12-19T12:00:00.000Z" }),
  });
  try {
    const result = await fixture.adapter.reconcile!(fixture.context);
    assert.equal(result?.status, "succeeded");
    const wait = fixture.store.getDagWaitByExecution(fixture.execution.nodeExecutionId)!;
    assert.equal(wait.state, "signaled");
    assert.deepEqual(wait.signalPayload, {
      kind: "change_request_merged",
      changeRequestId: fixture.request.changeRequestId,
      externalId: fixture.request.externalId,
      mergedAt: "2026-12-19T12:00:00.000Z",
    });
    assert.deepEqual(result?.facts?.slice(0, 4), [
      { key: "wait.change_request_merged", value: true },
      { key: "wait.change_request_id", value: fixture.request.changeRequestId },
      { key: "wait.change_request_external_id", value: fixture.request.externalId },
      { key: "wait.change_request_merged_at", value: "2026-12-19T12:00:00.000Z" },
    ]);
    assert.equal(
      result?.facts?.some((fact) => fact.key === "wait.signal_digest"),
      true,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("change-request-merged wait keeps closed-unmerged, provider failures and missing provider pending", async () => {
  const closed = await startChangeRequestMergedWait(200, { reader: async () => ({ state: "closed", mergedAt: null }) });
  const failed = await startChangeRequestMergedWait(300, {
    reader: async () => {
      throw new Error("provider unavailable");
    },
  });
  const missing = await startChangeRequestMergedWait(400);
  try {
    assert.equal(await closed.adapter.reconcile!(closed.context), null);
    assert.equal(closed.store.getDagWaitByExecution(closed.execution.nodeExecutionId)?.state, "waiting");
    assert.equal(await failed.adapter.reconcile!(failed.context), null);
    assert.equal(failed.store.getDagWaitByExecution(failed.execution.nodeExecutionId)?.state, "waiting");
    assert.equal(await missing.adapter.reconcile!(missing.context), null);
    assert.equal(missing.store.getDagWaitByExecution(missing.execution.nodeExecutionId)?.state, "waiting");
  } finally {
    for (const fixture of [closed, failed, missing]) {
      fixture.store.close();
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  }
});

test("change-request-merged wait remains pending only until its durable deadline", async () => {
  const fixture = await startChangeRequestMergedWait(450, {
    timeoutMs: 1,
    reader: async () => {
      throw new Error("provider unavailable");
    },
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const result = await fixture.adapter.reconcile!(fixture.context);
    assert.equal(result?.status, "failed");
    assert.equal(result?.summary, "WAIT_EXPIRED");
    assert.equal(fixture.store.getDagWaitByExecution(fixture.execution.nodeExecutionId)?.state, "expired");
  } finally {
    fixture.store.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});
test("current change request resolution fails closed for stale attempts, wrong resource or subject, missing and ambiguous publications", async () => {
  const fixture = await startChangeRequestMergedWait(500, {
    reader: async () => ({ state: "opened", mergedAt: null }),
  });
  try {
    assert.equal(
      currentChangeRequestForContext(fixture.store, fixture.publications, fixture.requests, fixture.context)
        ?.changeRequestId,
      fixture.request.changeRequestId,
    );
    const stale = { ...fixture.publication, workAttemptId: "old-attempt" };
    assert.equal(
      currentChangeRequestForContext(
        fixture.store,
        { listPublications: () => [stale] },
        fixture.requests,
        fixture.context,
      ),
      null,
    );
    assert.equal(
      currentChangeRequestForContext(fixture.store, { listPublications: () => [] }, fixture.requests, fixture.context),
      null,
    );
    assert.equal(
      currentChangeRequestForContext(
        fixture.store,
        {
          listPublications: () => [fixture.publication, { ...fixture.publication, publicationId: "publication-2" }],
        },
        fixture.requests,
        fixture.context,
      ),
      null,
    );
    const wrongSubject = { ...fixture.context, node: { ...fixture.context.node, subject: "revision-2" } };
    assert.equal(
      currentChangeRequestForContext(fixture.store, fixture.publications, fixture.requests, wrongSubject),
      null,
    );
    const wrongResource = { ...fixture.context, node: { ...fixture.context.node, resource: "repo:repo-2" } };
    assert.equal(
      currentChangeRequestForContext(fixture.store, fixture.publications, fixture.requests, wrongResource),
      null,
    );
  } finally {
    fixture.store.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("change-request-merged polling is throttled per wait and a new adapter polls immediately; external signals cannot forge it", async () => {
  let reads = 0;
  const fixture = await startChangeRequestMergedWait(600, {
    reader: async () => {
      reads += 1;
      return { state: "opened", mergedAt: null };
    },
  });
  const originalNow = Date.now;
  let clock = 10_000;
  Date.now = () => clock;
  try {
    const wait = fixture.store.getDagWaitByExecution(fixture.execution.nodeExecutionId)!;
    assert.throws(
      () => fixture.store.signalDagWait(wait.correlationKey, { mergedAt: "2026-12-19T12:00:00.000Z" }, "forged", clock),
      /DAG_WAIT_CONDITION_NOT_MET/,
    );
    assert.equal(await fixture.adapter.reconcile!(fixture.context), null);
    assert.equal(await fixture.adapter.reconcile!(fixture.context), null);
    assert.equal(reads, 1);
    clock += 30_000;
    assert.equal(await fixture.adapter.reconcile!(fixture.context), null);
    assert.equal(reads, 2);
    const restarted = createControlDagAdapters(fixture.store, fixture.publications, fixture.requests, async () => {
      reads += 1;
      return { state: "opened", mergedAt: null };
    }).find((item) => item.kind === "wait")!;
    assert.equal(await restarted.reconcile!(fixture.context), null);
    assert.equal(reads, 3);
  } finally {
    Date.now = originalNow;
    fixture.store.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});
