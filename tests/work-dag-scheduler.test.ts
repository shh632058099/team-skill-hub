import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import type { DagGraph } from "../src/expert-platform/work-dag.js";

const TRUSTED_VERIFIER_IDENTITY = "team-skill-hub-worker@1|policy:0123456789abcdef";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "work-dag-scheduler-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  const base = store.getWorkflow("investigation").definition;
  store.putWorkflow("dynamic-verify", 1, {
    ...structuredClone(base),
    validation: { requiredEvidence: ["ctest"], required: [] },
    completion: { require: ["required_evidence_passed", "no_unresolved_blocker"] },
    graph: { mode: "dynamic-dag" },
  });
  const work = store.createOrReuseWork({
    principalId: "a",
    scope: "s",
    idempotencyKey: "k",
    sourceType: "mcp",
    title: "t",
    description: "d",
    workflowId: "dynamic-verify",
  });
  store.ensureRequirementSnapshot(work.workItemId);
  const current = store.getWorkInternal(work.workItemId);
  store.setCurrentSubjectRevision(work.workItemId, "a", "s", current.stateRevision, "workspace:base", 1);
  const graph: DagGraph = {
    nodes: [
      {
        id: "verify",
        kind: "verification",
        capability: "ctest",
        subject: "workspace:base",
        resource: "workspace",
        mutates: false,
        requirements: [],
      },
    ],
    edges: [],
  };
  const input = store.getDagPlannerInput(work.workItemId);
  store.submitDagProposal({
    workItemId: work.workItemId,
    principalId: "a",
    scope: "s",
    expectedWorkRevision: input.frozen.workRevision,
    expectedDagRevision: 0,
    expectedRequirementRevision: input.frozen.requirementRevision,
    plannerIdentity: "p",
    plannerVersion: "1",
    plannerInputDigest: input.digest,
    reasonCode: "initial",
    graph,
  });
  const beforeAttempt = store.getWorkInternal(work.workItemId);
  store.createWorkAttempt(
    work.workItemId,
    "a",
    "s",
    beforeAttempt.stateRevision,
    { reason: "initial", expertId: "expert", deploymentId: "deployment", deploymentConfigVersion: 1, createdBy: "a" },
    1,
  );
  const attempt = store.listAttempts(work.workItemId).at(-1)!;
  const workspace = store.ensureWorkspace(work.workItemId, attempt.workAttemptId, { resourceKey: "workspace" });
  const workspacePath = mkdtempSync(join(dir, "workspace-"));
  store.assignWorkspaceOwner(workspace.workspaceId, "worker", workspacePath, 2);
  const environment = store.bindWorkspaceExecutionEnvironmentBase(
    workspace.workspaceId,
    "worker",
    "team-skill-hub-expert-codex:0.1.1",
    "sha256:" + "1".repeat(64),
    3,
  );
  const environmentBinding = {
    revision: environment.revision,
    imageRef: environment.baseImageRef!,
    imageDigest: environment.baseImageDigest!,
    identity: "workspace:" + environment.workspaceKey + "|rev:0|image:" + environment.baseImageDigest,
    workerId: "worker",
  };
  return {
    dir,
    store,
    workId: work.workItemId,
    attemptId: attempt.workAttemptId,
    workspaceId: workspace.workspaceId,
    environmentBinding,
  };
}

test("completion is requirement-driven and CAS-bound to plan/requirements/subject", () => {
  const { dir, store, workId, attemptId, environmentBinding } = setup();
  try {
    let work = store.getWorkInternal(workId);
    let claim = store.claimDagNode(workId, "a", "s", "verify", "worker", work.stateRevision, 1, 100, 1000);
    claim = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 101);
    store.reconcileDagNodeResult(
      claim.nodeExecutionId,
      "worker",
      claim.fence,
      {
        status: "succeeded",
        executionEnvironment: environmentBinding,
        evidence: [
          {
            type: "ctest",
            passed: true,
            subjectRevision: claim.subjectRevision,
            verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
            environmentRevision: environmentBinding.revision,
            environmentImageRef: environmentBinding.imageRef,
            environmentImageDigest: environmentBinding.imageDigest,
            environmentIdentity: environmentBinding.identity,
          },
        ],
      },
      102,
    );
    const beforeAttemptFinish = store.evaluateDagCompletion(workId);
    assert.equal(beforeAttemptFinish.ready, false);
    assert.ok(beforeAttemptFinish.missing.some((item) => item.startsWith("ACTIVE_WORK_ATTEMPT:")));
    work = store.getWorkInternal(workId);
    store.finishWorkAttempt(workId, attemptId, "a", "s", work.stateRevision, "succeeded", "running", 103);
    const evaluation = store.evaluateDagCompletion(workId);
    assert.equal(evaluation.ready, true);
    assert.equal(evaluation.deadlocked, false);
    work = store.getWorkInternal(workId);
    const completed = store.completeDagWork(
      workId,
      "a",
      "s",
      work.stateRevision,
      1,
      work.currentRequirementRevision,
      work.currentSubjectRevision,
      104,
      evaluation.environmentDigest,
    );
    assert.equal(completed.status, "completed");
    assert.throws(
      () => store.claimDagNode(workId, "a", "s", "verify", "worker", completed.stateRevision, 1, 104, 1000),
      /DAG_NODE_NOT_READY|WORK_ALREADY_TERMINAL/,
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed execution blocks completion; retry creates a new generation without a DAG revision", () => {
  const { dir, store, workId, attemptId, environmentBinding } = setup();
  try {
    let work = store.getWorkInternal(workId);
    let claim = store.claimDagNode(workId, "a", "s", "verify", "worker", work.stateRevision, 1, 100, 1000);
    claim = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 101);
    store.reconcileDagNodeResult(
      claim.nodeExecutionId,
      "worker",
      claim.fence,
      { status: "failed", summary: "ctest failed" },
      102,
    );
    let evaluation = store.evaluateDagCompletion(workId);
    assert.equal(evaluation.ready, false);
    assert.equal(evaluation.deadlocked, true);
    assert.ok(evaluation.missing.some((item) => item.includes("NODE_FAILED")));
    const retry = store.retryDagNode(workId, "verify", "verification_failure", 103);
    assert.equal(retry.generation, 2);
    assert.notEqual(retry.idempotencyKey, claim.idempotencyKey);
    assert.equal(store.getWorkInternal(workId).currentDagRevision, 1);

    work = store.getWorkInternal(workId);
    let retryClaim = store.claimDagNode(workId, "a", "s", "verify", "worker", work.stateRevision, 1, 104, 1000);
    retryClaim = store.startDagNodeExecution(retryClaim.nodeExecutionId, "worker", retryClaim.fence, 105);
    store.reconcileDagNodeResult(
      retryClaim.nodeExecutionId,
      "worker",
      retryClaim.fence,
      {
        status: "succeeded",
        executionEnvironment: environmentBinding,
        evidence: [
          {
            type: "ctest",
            passed: true,
            subjectRevision: retryClaim.subjectRevision,
            verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
            environmentRevision: environmentBinding.revision,
            environmentImageRef: environmentBinding.imageRef,
            environmentImageDigest: environmentBinding.imageDigest,
            environmentIdentity: environmentBinding.identity,
          },
        ],
      },
      106,
    );
    work = store.getWorkInternal(workId);
    store.finishWorkAttempt(workId, attemptId, "a", "s", work.stateRevision, "succeeded", "running", 107);
    evaluation = store.evaluateDagCompletion(workId);
    assert.equal(evaluation.ready, true);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a running execution cannot be superseded by re-plan", () => {
  const { dir, store, workId } = setup();
  try {
    let work = store.getWorkInternal(workId);
    let claim = store.claimDagNode(workId, "a", "s", "verify", "worker", work.stateRevision, 1, 100, 1000);
    claim = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 101);
    const input = store.getDagPlannerInput(workId);
    const replacement: DagGraph = {
      nodes: [
        {
          id: "replacement",
          kind: "verification",
          capability: "ctest",
          subject: "workspace:base",
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    const result = store.submitDagProposal(
      {
        workItemId: workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 1,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "new_information",
        graph: replacement,
      },
      102,
    );
    assert.equal(result.status, "rejected");
    assert.ok(result.decisionCodes.includes("PLAN_RUNNING_NODE_SUPERSESSION"));
    assert.equal(store.getWorkInternal(workId).currentDagRevision, 1);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("work cancellation fences all uncompleted DAG executions", () => {
  const { dir, store, workId } = setup();
  try {
    let work = store.getWorkInternal(workId);
    work = store.transitionWork(workId, "a", "s", work.stateRevision, "cancelled", 100);
    store.cancelDagExecutions(workId, 101);
    assert.deepEqual(
      store.listDagExecutions(workId).map((e) => e.state),
      ["cancelled"],
    );
    const evaluation = store.evaluateDagCompletion(workId);
    assert.equal(evaluation.ready, false);
    assert.ok(evaluation.missing.includes("WORK_CANCELLED"));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unpersisted live environment revisions cannot be attached to DAG evidence", () => {
  const { dir, store, workId, environmentBinding } = setup();
  try {
    const work = store.getWorkInternal(workId);
    let claim = store.claimDagNode(workId, "a", "s", "verify", "worker", work.stateRevision, 1, 100, 1000);
    claim = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 101);
    const liveDigest = "sha256:" + "2".repeat(64);
    assert.throws(
      () =>
        store.reconcileDagNodeResult(
          claim.nodeExecutionId,
          "worker",
          claim.fence,
          {
            status: "succeeded",
            executionEnvironment: environmentBinding,
            evidence: [
              {
                type: "ctest",
                passed: true,
                subjectRevision: claim.subjectRevision,
                verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
                environmentRevision: 1,
                environmentImageRef: "team-skill-hub-env:live-only",
                environmentImageDigest: liveDigest,
                environmentIdentity:
                  "workspace:" +
                  environmentBinding.identity.split("|rev:", 1)[0]!.slice("workspace:".length) +
                  "|rev:1|image:" +
                  liveDigest,
              },
            ],
          },
          102,
        ),
      /DAG_RESULT_EVIDENCE_ENVIRONMENT_UNPERSISTED/,
    );
    assert.equal(store.listDagEvidence(workId).length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed environment materialization blocks dependent verification dispatch", () => {
  const { dir, store, workId, workspaceId } = setup();
  try {
    store.acquireWorkspaceExecutionEnvironmentMutation(workspaceId, "worker", "run-install", 1, 0, 104, 1000);
    store.releaseWorkspaceExecutionEnvironmentMutation(
      workspaceId,
      "worker",
      "run-install",
      1,
      0,
      105,
      "APT_INSTALL_FAILED",
    );
    const context = store.getDagContext(workId) as any;
    assert.equal(context.resourceEnvironments.workspace.mutationFailure.errorCode, "APT_INSTALL_FAILED");
    const work = store.getWorkInternal(workId);
    assert.throws(
      () => store.claimDagNode(workId, "a", "s", "verify", "worker", work.stateRevision, 1, 106, 1000),
      /DAG_NODE_NOT_READY/,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("environment changes after completion evaluation invalidate the completion CAS", () => {
  const { dir, store, workId, attemptId, workspaceId, environmentBinding } = setup();
  try {
    let work = store.getWorkInternal(workId);
    let claim = store.claimDagNode(workId, "a", "s", "verify", "worker", work.stateRevision, 1, 100, 1000);
    claim = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 101);
    store.reconcileDagNodeResult(
      claim.nodeExecutionId,
      "worker",
      claim.fence,
      {
        status: "succeeded",
        executionEnvironment: environmentBinding,
        evidence: [
          {
            type: "ctest",
            passed: true,
            subjectRevision: claim.subjectRevision,
            verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
            environmentRevision: environmentBinding.revision,
            environmentImageRef: environmentBinding.imageRef,
            environmentImageDigest: environmentBinding.imageDigest,
            environmentIdentity: environmentBinding.identity,
          },
        ],
      },
      102,
    );
    work = store.getWorkInternal(workId);
    store.finishWorkAttempt(workId, attemptId, "a", "s", work.stateRevision, "succeeded", "running", 103);
    const evaluation = store.evaluateDagCompletion(workId);
    assert.equal(evaluation.ready, true);
    const plannerDigestBeforeEnvironmentChange = store.getDagPlannerInput(workId).digest;
    store.advanceWorkspaceExecutionEnvironment(
      workspaceId,
      "worker",
      0,
      {
        baseImageRef: environmentBinding.imageRef,
        baseImageDigest: environmentBinding.imageDigest,
        imageRef: "team-skill-hub-env:race-r1",
        imageDigest: "sha256:" + "3".repeat(64),
        packages: ["libssl-dev"],
      },
      104,
    );
    assert.notEqual(store.getDagPlannerInput(workId).digest, plannerDigestBeforeEnvironmentChange);
    work = store.getWorkInternal(workId);
    assert.throws(
      () =>
        store.completeDagWork(
          workId,
          "a",
          "s",
          work.stateRevision,
          1,
          work.currentRequirementRevision,
          work.currentSubjectRevision,
          105,
          evaluation.environmentDigest,
        ),
      /STALE_DAG_COMPLETION/,
    );
    assert.equal(store.evaluateDagCompletion(workId).ready, false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("environment and evidence provenance survive a WorkOrchestrationStore restart", () => {
  const { dir, store, workId, environmentBinding } = setup();
  let reopened: WorkOrchestrationStore | undefined;
  let originalClosed = false;
  try {
    const work = store.getWorkInternal(workId);
    let claim = store.claimDagNode(workId, "a", "s", "verify", "worker", work.stateRevision, 1, 100, 1000);
    claim = store.startDagNodeExecution(claim.nodeExecutionId, "worker", claim.fence, 101);
    store.reconcileDagNodeResult(
      claim.nodeExecutionId,
      "worker",
      claim.fence,
      {
        status: "succeeded",
        executionEnvironment: environmentBinding,
        evidence: [
          {
            type: "ctest",
            passed: true,
            subjectRevision: claim.subjectRevision,
            verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
            environmentRevision: environmentBinding.revision,
            environmentImageRef: environmentBinding.imageRef,
            environmentImageDigest: environmentBinding.imageDigest,
            environmentIdentity: environmentBinding.identity,
          },
        ],
      },
      102,
    );
    store.close();
    originalClosed = true;
    reopened = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const context = reopened.getDagContext(workId) as any;
    const evidence = context.evidence.find((item: any) => item.type === "ctest");
    assert.equal(evidence?.stale, false);
    assert.equal(context.resourceEnvironments.workspace.revision, 0);
    assert.equal(context.resourceEnvironments.workspace.identity, environmentBinding.identity);
  } finally {
    reopened?.close();
    if (!originalClosed) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a new WorkItem starts with a clean execution environment instead of inheriting another WorkItem's image", () => {
  const { dir, store, workId, workspaceId } = setup();
  try {
    const firstEnvironment = store.getWorkspaceExecutionEnvironment(workspaceId);
    assert.equal(firstEnvironment.revision, 0);
    assert.ok(firstEnvironment.baseImageDigest);

    const second = store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "another-work-item",
      sourceType: "mcp",
      title: "another",
      description: "separate environment",
      workflowId: "dynamic-verify",
    });
    store.ensureRequirementSnapshot(second.workItemId);
    const current = store.getWorkInternal(second.workItemId);
    const attempt = store.createWorkAttempt(
      second.workItemId,
      "a",
      "s",
      current.stateRevision,
      { reason: "initial", expertId: "expert", deploymentId: "deployment", deploymentConfigVersion: 1 },
      200,
    );
    const workspace = store.ensureWorkspace(
      second.workItemId,
      attempt.workAttemptId,
      { resourceKey: "workspace" },
      201,
    );
    assert.notEqual(workspace.workspaceId, workspaceId);
    const environment = store.getWorkspaceExecutionEnvironment(workspace.workspaceId);
    assert.equal(environment.revision, 0);
    assert.equal(environment.baseImageRef, null);
    assert.equal(environment.baseImageDigest, null);
    assert.equal(environment.imageRef, null);
    assert.equal(environment.imageDigest, null);
    assert.equal(environment.identity, null);
    assert.deepEqual(environment.packages, []);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
