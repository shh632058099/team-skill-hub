import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkDagScheduler } from "../src/expert-platform/work-dag-engine.js";
import { createDeliveryDagAdapters } from "../src/expert-platform/work-dag-delivery-adapters.js";
import type { DagGraph } from "../src/expert-platform/work-dag.js";
import {
  workflowOnlyDagPolicyContext,
  workDagPolicyContextDigest,
  type WorkDagPolicyContext,
} from "../src/expert-platform/work-dag-policy-context.js";

function baseFixture(
  node: { kind: "publication" | "change_request"; capability: string },
  repositoryId: string = "repo",
) {
  const dir = mkdtempSync(join(tmpdir(), "dag-delivery-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  const base = store.getWorkflow("investigation").definition;
  store.putWorkflow("dynamic-delivery", 1, {
    ...structuredClone(base),
    validation: { requiredEvidence: [], required: [] },
    review: { required: false },
    publication: { required: false, mode: "work_branch", approvalRequired: false },
    completion: { require: ["no_unresolved_blocker"] },
    graph: { mode: "dynamic-dag" },
  });
  const work = store.createOrReuseWork({
    principalId: "a",
    scope: "s",
    idempotencyKey: node.capability,
    sourceType: "mcp",
    title: "t",
    description: "d",
    workflowId: "dynamic-delivery",
    repositoryId,
  });
  store.ensureRequirementSnapshot(work.workItemId);
  let current = store.getWorkInternal(work.workItemId);
  store.setCurrentSubjectRevision(work.workItemId, "a", "s", current.stateRevision, "workspace:" + "a".repeat(64), 10);
  const deliveryNode: DagGraph["nodes"][number] = {
    id: "delivery",
    kind: node.kind,
    capability: node.capability,
    subject: "workspace:" + "a".repeat(64),
    resource: "workspace",
    mutates: false,
    requirements: [],
  };
  const graph: DagGraph =
    node.kind === "publication" && node.capability === "push"
      ? {
          nodes: [
            {
              id: "prepare-history",
              kind: "publication",
              capability: "prepare",
              subject: "workspace:" + "a".repeat(64),
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
            deliveryNode,
          ],
          edges: [{ from: "prepare-history", to: "delivery" }],
        }
      : { nodes: [deliveryNode], edges: [] };
  const input = store.getDagPlannerInput(work.workItemId);
  const proposal = store.submitDagProposal(
    {
      workItemId: work.workItemId,
      principalId: "a",
      scope: "s",
      expectedWorkRevision: input.frozen.workRevision,
      expectedDagRevision: 0,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "p",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "delivery",
      graph,
    },
    20,
  );
  assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));
  if (node.kind === "publication" && node.capability === "push") {
    current = store.getWorkInternal(work.workItemId);
    let prepared = store.claimDagNode(
      work.workItemId,
      "a",
      "s",
      "prepare-history",
      "history",
      current.stateRevision,
      1,
      21,
      1000,
    );
    prepared = store.startDagNodeExecution(prepared.nodeExecutionId, "history", prepared.fence, 22);
    store.reconcileDagNodeResult(prepared.nodeExecutionId, "history", prepared.fence, { status: "succeeded" }, 23);
  }
  return { dir, store, workId: work.workItemId };
}

test("publication prepare node waits on existing publication worker and emits commit artifact", async () => {
  const f = baseFixture({ kind: "publication", capability: "prepare" });
  let state = "preparing";
  const publication: any = {
    publicationId: "pub",
    workItemId: f.workId,
    workAttemptId: "a1",
    workspaceId: "ws",
    state,
    sourceSubjectRevision: "workspace:" + "a".repeat(64),
    baseCommit: "b".repeat(40),
    repositoryId: "repo",
    repositoryIdentityRevision: 1,
    publicationPolicyRevision: 1,
    branchName: "work/x",
    commitSha: null,
    treeSha: null,
    artifactRef: null,
    pushRemoteName: "origin",
    pushRefspec: null,
    ownerWorkerId: "worker",
    commitTimestamp: 1,
    commitAuthorName: "TSH",
    commitAuthorEmail: "x@example.invalid",
    commitMessage: "m",
    executionSnapshot: null,
    preparedAt: null,
    approvedAt: null,
    pushedAt: null,
    lastErrorCode: null,
    lastErrorContext: null,
    retryCount: 0,
    nextAttemptAt: null,
    createdAt: 1,
    updatedAt: 1,
  };
  const publications: any = {
    listPublications: () => [
      {
        ...publication,
        state,
        commitSha: state === "prepared" ? "c".repeat(40) : null,
        treeSha: state === "prepared" ? "d".repeat(40) : null,
        artifactRef: state === "prepared" ? "artifact-1" : null,
        preparedAt: state === "prepared" ? 30 : null,
      },
    ],
    getPublication: () => publications.listPublications()[0],
    getPublicationArtifact: () =>
      state === "prepared"
        ? {
            artifactId: "artifact-1",
            kind: "git_commit",
            workItemId: f.workId,
            workAttemptId: "a1",
            publicationId: "pub",
            sourceSubjectRevision: publication.sourceSubjectRevision,
            repositoryId: "repo",
            baseCommit: publication.baseCommit,
            branchName: "work/x",
            commitSha: "c".repeat(40),
            treeSha: "d".repeat(40),
            publicationPolicyRevision: 1,
            createdAt: 30,
          }
        : null,
    transitionPublication: () => {
      throw new Error("unexpected");
    },
  };
  let ensureCalls = 0,
    evidenceCalls = 0;
  const gateway: any = {
    ensurePublication: () => {
      ensureCalls++;
      return publications.getPublication();
    },
    recordPreparedPublicationArtifact: () => {
      evidenceCalls++;
    },
    ensureChangeRequest: () => {
      throw new Error("unexpected");
    },
  };
  const scheduler = new WorkDagScheduler(f.store, createDeliveryDagAdapters(f.store, publications, undefined, gateway));
  assert.equal(await scheduler.runOne(f.workId, "a", "s", "hub", 25), true);
  assert.equal(ensureCalls, 0);
  assert.equal(await scheduler.reconcileOne(f.workId, "a", "s", "hub", 26), false);
  state = "prepared";
  assert.equal(await scheduler.reconcileOne(f.workId, "a", "s", "hub", 31), true);
  assert.equal(evidenceCalls, 1);
  assert.equal(f.store.listDagExecutions(f.workId)[0]?.state, "succeeded");
  assert.equal(f.store.listDagArtifacts(f.workId)[0]?.artifactId, "artifact-1");
  f.store.close();
  rmSync(f.dir, { recursive: true, force: true });
});

test("auto-routed workspace delivery resolves the pinned primary repository", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-delivery-auto-route-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  try {
    const base = store.getWorkflow("investigation").definition;
    store.putWorkflow("dynamic-delivery-auto", 1, {
      ...structuredClone(base),
      validation: { requiredEvidence: [], required: [] },
      review: { required: false },
      publication: { required: false, mode: "work_branch", approvalRequired: false },
      completion: { require: ["no_unresolved_blocker"] },
      graph: { mode: "dynamic-dag" },
    });
    const work = store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "auto-route-delivery",
      sourceType: "mcp",
      title: "t",
      description: "d",
      workflowId: "dynamic-delivery-auto",
    });
    store.ensureRequirementSnapshot(work.workItemId, 10);
    let current = store.getWorkInternal(work.workItemId);
    const workflow = store.getWorkflow(current.workflowId, current.workflowVersion);
    const policyBase = workflowOnlyDagPolicyContext(workflow.workflowId, workflow.version, workflow.definition);
    const candidate: WorkDagPolicyContext = {
      ...policyBase,
      repository: {
        repositoryId: "repo-auto",
        policyDigest: "repo-auto-policy",
        verificationCapabilities: [],
        requiredEvidence: [],
        publicationPermissions: ["prepare-commit", "push-work-branch", "create-change-request"],
      },
      deployment: {
        deploymentId: "auto-deployment",
        configVersion: 1,
        expertId: "auto-expert",
        runtimeProfile: "test",
        digest: "auto-deployment-v1",
      },
    };
    const policyContext = { ...candidate, digest: workDagPolicyContextDigest(candidate) };
    store.bindRequirementPolicyContext(
      work.workItemId,
      "a",
      "s",
      current.stateRevision,
      current.currentRequirementRevision,
      policyContext,
      11,
    );
    current = store.getWorkInternal(work.workItemId);
    store.setCurrentSubjectRevision(
      work.workItemId,
      "a",
      "s",
      current.stateRevision,
      "workspace:" + "a".repeat(64),
      12,
    );

    const graph: DagGraph = {
      nodes: [
        {
          id: "delivery",
          kind: "publication",
          capability: "prepare",
          subject: "workspace:" + "a".repeat(64),
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    const input = store.getDagPlannerInput(work.workItemId);
    const proposal = store.submitDagProposal(
      {
        workItemId: work.workItemId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "delivery",
        graph,
      },
      20,
    );
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));

    let observedTarget: any;
    const publications: any = {
      listPublications: () => [],
    };
    const gateway: any = {
      ensurePublication: (_workItemId: string, _principalId: string, _scope: string, _now: number, target: any) => {
        observedTarget = target;
        return {
          publicationId: "pub-auto",
          workItemId: work.workItemId,
          workAttemptId: "attempt-auto",
          repositoryId: "repo-auto",
          state: "preparing",
          sourceSubjectRevision: "workspace:" + "a".repeat(64),
          lastErrorCode: null,
        };
      },
      recordPreparedPublicationArtifact: () => {},
      ensureChangeRequest: () => {
        throw new Error("unexpected");
      },
    };
    const adapter = createDeliveryDagAdapters(store, publications, undefined, gateway).find(
      (item) => item.kind === "publication",
    )!;
    const context: any = {
      work: store.getWorkInternal(work.workItemId),
      node: graph.nodes[0],
      execution: {
        nodeExecutionId: "exec-auto",
        workItemId: work.workItemId,
        nodeId: "delivery",
        createdDagRevision: 1,
        generation: 1,
        state: "running",
        fence: 1,
        idempotencyKey: "delivery-auto",
        subjectRevision: "workspace:" + "a".repeat(64),
        resourceIdentity: "workspace",
        claimOwner: "hub",
        claimLeaseUntil: null,
        startedAt: 1,
        finishedAt: null,
        result: null,
        externalRef: null,
        createdAt: 1,
        updatedAt: 1,
      },
      dagRevision: 1,
      signal: new AbortController().signal,
    };

    await adapter.execute(context);
    assert.deepEqual(observedTarget, {
      resourceKey: "workspace",
      repositoryId: "repo-auto",
      subjectRevision: "workspace:" + "a".repeat(64),
    });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("auto-routed workspace change request resolves the pinned primary repository", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-delivery-auto-route-cr-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  try {
    const base = store.getWorkflow("investigation").definition;
    store.putWorkflow("dynamic-delivery-auto-cr", 1, {
      ...structuredClone(base),
      validation: { requiredEvidence: [], required: [] },
      review: { required: false },
      publication: { required: false, mode: "work_branch", approvalRequired: false },
      completion: { require: ["no_unresolved_blocker"] },
      graph: { mode: "dynamic-dag" },
    });
    const work = store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "auto-route-change-request",
      sourceType: "mcp",
      title: "t",
      description: "d",
      workflowId: "dynamic-delivery-auto-cr",
    });
    store.ensureRequirementSnapshot(work.workItemId, 10);
    let current = store.getWorkInternal(work.workItemId);
    const workflow = store.getWorkflow(current.workflowId, current.workflowVersion);
    const policyBase = workflowOnlyDagPolicyContext(workflow.workflowId, workflow.version, workflow.definition);
    const candidate: WorkDagPolicyContext = {
      ...policyBase,
      repository: {
        repositoryId: "repo-auto",
        policyDigest: "repo-auto-policy",
        verificationCapabilities: [],
        requiredEvidence: [],
        publicationPermissions: ["prepare-commit", "push-work-branch", "create-change-request"],
      },
      deployment: {
        deploymentId: "auto-deployment",
        configVersion: 1,
        expertId: "auto-expert",
        runtimeProfile: "test",
        digest: "auto-deployment-v1",
      },
    };
    const policyContext = { ...candidate, digest: workDagPolicyContextDigest(candidate) };
    store.bindRequirementPolicyContext(
      work.workItemId,
      "a",
      "s",
      current.stateRevision,
      current.currentRequirementRevision,
      policyContext,
      11,
    );
    current = store.getWorkInternal(work.workItemId);
    store.setCurrentSubjectRevision(
      work.workItemId,
      "a",
      "s",
      current.stateRevision,
      "workspace:" + "a".repeat(64),
      12,
    );

    let observedTarget: any;
    const publications: any = { listPublications: () => [] };
    const requests: any = { getByPublication: () => null };
    const gateway: any = {
      ensurePublication: () => {
        throw new Error("unexpected");
      },
      recordPreparedPublicationArtifact: () => {},
      ensureChangeRequest: (_workItemId: string, _principalId: string, _scope: string, _now: number, target: any) => {
        observedTarget = target;
        return {};
      },
    };
    const adapter = createDeliveryDagAdapters(store, publications, requests, gateway).find(
      (item) => item.kind === "change_request",
    )!;
    const subject = "workspace:" + "a".repeat(64);
    const context: any = {
      work: store.getWorkInternal(work.workItemId),
      node: {
        id: "cr-auto",
        kind: "change_request",
        capability: "create",
        subject,
        resource: "workspace",
        mutates: false,
        requirements: [],
      },
      execution: {
        nodeExecutionId: "exec-cr-auto",
        workItemId: work.workItemId,
        nodeId: "cr-auto",
        createdDagRevision: 1,
        generation: 1,
        state: "running",
        fence: 1,
        idempotencyKey: "cr-auto",
        subjectRevision: subject,
        resourceIdentity: "workspace",
        claimOwner: "hub",
        claimLeaseUntil: null,
        startedAt: 1,
        finishedAt: null,
        result: null,
        externalRef: null,
        createdAt: 1,
        updatedAt: 1,
      },
      dagRevision: 1,
      signal: new AbortController().signal,
    };

    await adapter.execute(context);
    assert.deepEqual(observedTarget, {
      resourceKey: "workspace",
      repositoryId: "repo-auto",
      subjectRevision: subject,
    });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delivery nodes bind publication lookup and gateway calls to their repository resource", async () => {
  const f = baseFixture({ kind: "publication", capability: "prepare" });
  try {
    f.store.setDagResourceSubject(f.workId, "repo:repo-b", "workspace:" + "b".repeat(64), 21);
    const publications: any = {
      listPublications: () => [
        {
          publicationId: "pub-a",
          workItemId: f.workId,
          workAttemptId: "a1",
          repositoryId: "repo-a",
          state: "preparing",
          sourceSubjectRevision: "workspace:" + "a".repeat(64),
          lastErrorCode: null,
        },
      ],
      getPublication: (id: string) => publications.listPublications().find((item: any) => item.publicationId === id),
    };
    let observedTarget: any;
    const gateway: any = {
      ensurePublication: (_workItemId: string, _principalId: string, _scope: string, _now: number, target: any) => {
        observedTarget = target;
        return {
          ...publications.getPublication("pub-a"),
          publicationId: "pub-b",
          repositoryId: "repo-b",
          sourceSubjectRevision: "workspace:" + "b".repeat(64),
        };
      },
      recordPreparedPublicationArtifact: () => {},
      ensureChangeRequest: () => {
        throw new Error("unexpected");
      },
    };
    const adapter = createDeliveryDagAdapters(f.store, publications, undefined, gateway).find(
      (item) => item.kind === "publication",
    )!;
    const work = f.store.getWorkInternal(f.workId);
    const context: any = {
      work,
      node: {
        id: "delivery-b",
        kind: "publication",
        capability: "prepare",
        subject: "workspace:" + "b".repeat(64),
        resource: "repo:repo-b",
        mutates: false,
        requirements: [],
      },
      execution: {
        nodeExecutionId: "exec-b",
        workItemId: f.workId,
        nodeId: "delivery-b",
        createdDagRevision: 1,
        generation: 1,
        state: "running",
        fence: 1,
        idempotencyKey: "delivery-b",
        subjectRevision: "workspace:" + "b".repeat(64),
        resourceIdentity: "repo:repo-b",
        claimOwner: "hub",
        claimLeaseUntil: null,
        startedAt: 1,
        finishedAt: null,
        result: null,
        externalRef: null,
        createdAt: 1,
        updatedAt: 1,
      },
      dagRevision: 1,
      signal: new AbortController().signal,
    };
    await adapter.execute(context);
    assert.deepEqual(observedTarget, {
      resourceKey: "repo:repo-b",
      repositoryId: "repo-b",
      subjectRevision: "workspace:" + "b".repeat(64),
    });
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("repo-b change-request retry never reuses repo-a publication or MR", async () => {
  const f = baseFixture({ kind: "publication", capability: "prepare" });
  try {
    const subjectA = "workspace:" + "a".repeat(64);
    const subjectB = "workspace:" + "b".repeat(64);
    f.store.setDagResourceSubject(f.workId, "repo:repo-b", subjectB, 21);
    const current = f.store.getWorkInternal(f.workId);
    const activeAttempt = f.store.createWorkAttempt(
      f.workId,
      "a",
      "s",
      current.stateRevision,
      { reason: "initial", expertId: "test", deploymentId: "test", deploymentConfigVersion: 1 },
      22,
    );
    const publicationA: any = {
      publicationId: "pub-a",
      workItemId: f.workId,
      workAttemptId: "attempt-a",
      repositoryId: "repo-a",
      repositoryIdentityRevision: 1,
      publicationPolicyRevision: 1,
      ownerWorkerId: "worker-a",
      branchName: "work/a",
      state: "pushed",
      sourceSubjectRevision: subjectA,
      commitSha: "a".repeat(40),
      executionSnapshot: {
        repositoryUrl: "https://github.com/example/repo-a.git",
        defaultBranch: "main",
        credentialRef: "credential-a",
      },
    };
    const publicationB: any = {
      publicationId: "pub-b",
      workItemId: f.workId,
      workAttemptId: activeAttempt.workAttemptId,
      repositoryId: "repo-b",
      repositoryIdentityRevision: 2,
      publicationPolicyRevision: 1,
      ownerWorkerId: "worker-b",
      branchName: "work/b",
      state: "pushed",
      sourceSubjectRevision: subjectB,
      commitSha: "b".repeat(40),
      executionSnapshot: {
        repositoryUrl: "https://github.com/example/repo-b.git",
        defaultBranch: "main",
        credentialRef: "credential-b",
      },
    };
    const requestA: any = {
      changeRequestId: "cr-a",
      workItemId: f.workId,
      workAttemptId: "attempt-a",
      publicationId: "pub-a",
      ownerWorkerId: "worker-a",
      repositoryIdentity: "repo-a@1",
      repositoryUrl: "https://github.com/example/repo-a.git",
      headBranch: "work/a",
      headCommit: "a".repeat(40),
      baseBranch: "main",
      title: "A",
      body: "A",
      idempotencyKey: "publication:pub-a",
      credentialGrantRef: "credential-a",
      state: "created",
      provider: "github",
      externalId: "11",
      url: "https://github.com/example/repo-a/pull/11",
      lastErrorCode: null,
    };
    const requestB: any = {
      changeRequestId: "cr-b",
      workItemId: f.workId,
      workAttemptId: activeAttempt.workAttemptId,
      publicationId: "pub-b",
      ownerWorkerId: "worker-b",
      repositoryIdentity: "repo-b@2",
      repositoryUrl: "https://github.com/example/repo-b.git",
      headBranch: "work/b",
      headCommit: "b".repeat(40),
      baseBranch: "main",
      title: "B",
      body: "B",
      idempotencyKey: "publication:pub-b",
      credentialGrantRef: "credential-b",
      state: "created",
      provider: "github",
      externalId: "22",
      url: "https://github.com/example/repo-b/pull/22",
      lastErrorCode: null,
    };
    let includePublicationB = false;
    const publications: any = {
      listPublications: () => (includePublicationB ? [publicationA, publicationB] : [publicationA]),
    };
    const requestLookups: string[] = [];
    const requests: any = {
      getByPublication: (publicationId: string) => {
        requestLookups.push(publicationId);
        return publicationId === "pub-b" ? requestB : requestA;
      },
    };
    let ensureTarget: any;
    const gateway: any = {
      ensurePublication: () => {
        throw new Error("unexpected");
      },
      recordPreparedPublicationArtifact: () => {},
      ensureChangeRequest: (_workItemId: string, _principalId: string, _scope: string, _now: number, target: any) => {
        ensureTarget = target;
        return requestB;
      },
    };
    const adapter = createDeliveryDagAdapters(f.store, publications, requests, gateway).find(
      (item) => item.kind === "change_request",
    )!;
    const work = f.store.getWorkInternal(f.workId);
    const context: any = {
      work,
      node: {
        id: "repo-b-change-request",
        kind: "change_request",
        capability: "create",
        subject: subjectB,
        resource: "repo:repo-b",
        mutates: false,
        requirements: [],
      },
      execution: {
        nodeExecutionId: "exec-repo-b-cr",
        workItemId: f.workId,
        nodeId: "repo-b-change-request",
        createdDagRevision: 1,
        generation: 1,
        state: "running",
        fence: 1,
        idempotencyKey: "repo-b-change-request",
        subjectRevision: subjectB,
        resourceIdentity: "repo:repo-b",
        claimOwner: "hub",
        claimLeaseUntil: null,
        startedAt: 1,
        finishedAt: null,
        result: null,
        externalRef: null,
        createdAt: 1,
        updatedAt: 1,
      },
      dagRevision: 1,
      signal: new AbortController().signal,
    };

    assert.equal(await adapter.reconcile!(context), null);
    assert.deepEqual(requestLookups, []);
    await adapter.execute(context);
    assert.deepEqual(ensureTarget, {
      resourceKey: "repo:repo-b",
      repositoryId: "repo-b",
      subjectRevision: subjectB,
    });

    includePublicationB = true;
    const result = await adapter.reconcile!(context);
    assert.equal(result?.status, "succeeded");
    assert.equal(result?.artifacts?.[0]?.artifactId, "change-request:github:22");
    assert.equal(result?.artifacts?.[0]?.resourceIdentity, "repo:repo-b");
    assert.deepEqual(requestLookups, ["pub-b"]);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("publication push and change request nodes consume their existing durable lifecycles", async () => {
  const push = baseFixture({ kind: "publication", capability: "push" });
  try {
    let pubState = "prepared";
    const publications: any = {
      listPublications: () => [
        {
          publicationId: "pub",
          workItemId: push.workId,
          workAttemptId: "a1",
          repositoryId: "repo",
          state: pubState,
          sourceSubjectRevision: "workspace:" + "a".repeat(64),
          commitSha: "c".repeat(40),
          artifactRef: "artifact-1",
          publicationPolicyRevision: 1,
          branchName: "work/x",
          lastErrorCode: null,
        },
      ],
      getPublication: () => publications.listPublications()[0],
      getPublicationArtifact: () => null,
      transitionPublication: (_id: string, next: string) => {
        pubState = next;
        return publications.getPublication();
      },
    };
    const gateway: any = {
      ensurePublication: () => publications.getPublication(),
      recordPreparedPublicationArtifact: () => {},
      ensureChangeRequest: () => {
        throw new Error("unexpected");
      },
    };
    const scheduler = new WorkDagScheduler(
      push.store,
      createDeliveryDagAdapters(push.store, publications, undefined, gateway),
    );
    assert.equal(await scheduler.runOne(push.workId, "a", "s", "hub", 25), true);
    assert.equal(pubState, "approved");
    pubState = "pushed";
    assert.equal(await scheduler.reconcileOne(push.workId, "a", "s", "hub", 30), true);
    assert.equal(push.store.getDagContext(push.workId).facts["publication.succeeded"], true);
  } finally {
    push.store.close();
    rmSync(push.dir, { recursive: true, force: true });
  }

  const cr = baseFixture({ kind: "publication", capability: "prepare" });
  try {
    const current = cr.store.getWorkInternal(cr.workId);
    const activeAttempt = cr.store.createWorkAttempt(
      cr.workId,
      "a",
      "s",
      current.stateRevision,
      { reason: "initial", expertId: "test", deploymentId: "test", deploymentConfigVersion: 1 },
      22,
    );
    let crState = "pending";
    const publication: any = {
      publicationId: "pub",
      workItemId: cr.workId,
      workAttemptId: activeAttempt.workAttemptId,
      repositoryId: "repo",
      repositoryIdentityRevision: 1,
      publicationPolicyRevision: 1,
      ownerWorkerId: "worker",
      branchName: "work/x",
      state: "pushed",
      sourceSubjectRevision: "workspace:" + "a".repeat(64),
      commitSha: "c".repeat(40),
      artifactRef: "artifact-1",
      executionSnapshot: {
        repositoryUrl: "https://github.com/example/project.git",
        defaultBranch: "main",
        credentialRef: "publish-ref",
      },
    };
    const publications: any = {
      listPublications: () => [publication],
    };
    let requestRecord: any = {
      changeRequestId: "cr",
      workItemId: cr.workId,
      workAttemptId: activeAttempt.workAttemptId,
      publicationId: "pub",
      ownerWorkerId: "worker",
      repositoryIdentity: "repo@1",
      repositoryUrl: "https://github.com/example/project.git",
      headBranch: "work/x",
      headCommit: "c".repeat(40),
      baseBranch: "main",
      title: "t",
      body: "d",
      idempotencyKey: "publication:pub",
      credentialGrantRef: "publish-ref",
      state: crState,
      provider: crState === "created" ? "github" : null,
      externalId: crState === "created" ? "1" : null,
      url: crState === "created" ? "https://github.com/example/project/pull/1" : null,
      lastErrorCode: null,
    };
    const requests: any = {
      getByPublication: () => requestRecord,
    };
    const gateway: any = {
      ensurePublication: () => {
        throw new Error("unexpected");
      },
      recordPreparedPublicationArtifact: () => {},
      ensureChangeRequest: () => requests.getByPublication(),
    };
    const adapter = createDeliveryDagAdapters(cr.store, publications, requests, gateway).find(
      (item) => item.kind === "change_request",
    )!;
    const work = cr.store.getWorkInternal(cr.workId);
    const context: any = {
      work,
      node: {
        id: "cr",
        kind: "change_request",
        capability: "create",
        subject: work.currentSubjectRevision,
        resource: "workspace",
        mutates: false,
        requirements: [],
      },
      execution: {
        nodeExecutionId: "exec-cr",
        workItemId: cr.workId,
        nodeId: "cr",
        createdDagRevision: 1,
        generation: 1,
        state: "running",
        fence: 1,
        idempotencyKey: "cr-key",
        subjectRevision: work.currentSubjectRevision,
        resourceIdentity: "workspace",
        claimOwner: "hub",
        claimLeaseUntil: null,
        startedAt: 1,
        finishedAt: null,
        result: null,
        externalRef: "change-request-key:" + cr.workId,
        createdAt: 1,
        updatedAt: 1,
      },
      dagRevision: 1,
      signal: new AbortController().signal,
    };
    const started = await adapter.execute(context);
    assert.equal("kind" in started && started.kind, "deferred");
    crState = "created";
    requestRecord = {
      ...requestRecord,
      state: crState,
      provider: "github",
      externalId: "1",
      url: "https://github.com/example/project/pull/1",
    };
    const result = await adapter.reconcile!(context);
    assert.equal(result?.status, "succeeded", JSON.stringify(result));
    assert.equal(result?.facts?.[0]?.key, "change_request.created");
    requestRecord = {
      ...requestRecord,
      provider: "gitlab",
      externalId: "1",
      url: "https://gitlab.com/example/project/-/merge_requests/1",
    };
    const wrongProvider = await adapter.reconcile!(context);
    assert.equal(wrongProvider?.status, "failed");
    assert.equal(wrongProvider?.summary, "CHANGE_REQUEST_PROVIDER_MISMATCH");
    requestRecord = {
      ...requestRecord,
      provider: "github",
      url: "https://github.com/other/project/pull/1",
    };
    const wrongTarget = await adapter.reconcile!(context);
    assert.equal(wrongTarget?.status, "failed");
    assert.equal(wrongTarget?.summary, "CHANGE_REQUEST_TARGET_MISMATCH");
    requestRecord = {
      ...requestRecord,
      url: "https://github.com/example/project/pull/1",
      headCommit: "d".repeat(40),
    };
    const wrongSource = await adapter.reconcile!(context);
    assert.equal(wrongSource?.status, "failed");
    assert.equal(wrongSource?.summary, "CHANGE_REQUEST_ARTIFACT_IDENTITY_MISMATCH");
  } finally {
    cr.store.close();
    rmSync(cr.dir, { recursive: true, force: true });
  }
});
