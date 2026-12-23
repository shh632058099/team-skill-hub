import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ExpertStore, type ExpertSourceRepository } from "../src/expert-platform/expert-store.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkDagScheduler } from "../src/expert-platform/work-dag-engine.js";
import { WorkDagPolicyContextResolver } from "../src/expert-platform/work-dag-policy-context.js";
import { createExpertTaskDagAdapters } from "../src/expert-platform/work-dag-expert-adapters.js";
import { evaluatePredicate, type DagGraph } from "../src/expert-platform/work-dag.js";

function fixture(
  sharedReviewerExpertId?: string,
  reviewerRuntimeProfile: "codex-readonly" | "codex-workspace-write" = "codex-readonly",
) {
  const dir = mkdtempSync(join(tmpdir(), "dag-review-adapter-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const works = new WorkOrchestrationStore(file);
  experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
  if (sharedReviewerExpertId) {
    experts.putDefinition({
      id: sharedReviewerExpertId,
      displayName: "Reviewer",
      capabilities: ["review"],
      keywords: ["review"],
      active: true,
    });
  }
  experts.putDeployment({
    id: "ota-ro",
    expertId: "ota",
    repositoryIds: ["repo", "repo-b"],
    repositories: [
      { id: "repo", url: "https://example.test/repo.git", branch: "main" },
      { id: "repo-b", url: "https://example.test/repo-b.git", branch: "main" },
    ],
    principals: ["alice"],
    runtimeProfile: "codex-readonly",
    active: true,
    executor: {
      backend: "codex",
      modelConfig: {
        providerId: "router",
        model: "test",
        baseUrl: "https://router.example/v1",
        wireApi: "responses",
        allowedEnvNames: ["OPENAI_API_KEY"],
      },
    },
  });
  if (sharedReviewerExpertId) {
    experts.putDeployment({
      id: "reviewer-ro",
      expertId: sharedReviewerExpertId,
      repositoryIds: ["repo", "repo-b"],
      repositories: [
        { id: "repo", url: "https://example.test/repo.git", branch: "main" },
        { id: "repo-b", url: "https://example.test/repo-b.git", branch: "main" },
      ],
      principals: ["alice"],
      runtimeProfile: reviewerRuntimeProfile,
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "review",
          baseUrl: "https://router.example/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
  }
  if (sharedReviewerExpertId) {
    works.putSharedReviewerConfig({ enabled: true, deploymentId: "reviewer-ro", maxReworkAttempts: 2 });
  }
  const work = works.createOrReuseWork({
    principalId: "alice",
    scope: "team",
    idempotencyKey: "w",
    sourceType: "mcp",
    title: "t",
    description: "review me",
    policy: { requiredEvidence: [], reviewRequired: true },
    expertId: "ota",
    deploymentId: "ota-ro",
    repositoryId: "repo",
  });
  works.ensureRequirementSnapshot(work.workItemId);
  const dispatch = new ExpertDispatchService(experts, tasks);
  const resolved = dispatch.resolve({
    principalId: "alice",
    scope: "team",
    problem: "review me",
    expertId: "ota",
    selectionMode: "explicit",
    repositoryId: "repo",
    deploymentId: "ota-ro",
    requiredWorkspaceAccess: "read-only",
  });
  let current = works.getWorkInternal(work.workItemId);
  const initialRequirementSnapshot = works.getRequirementSnapshot(work.workItemId, current.currentRequirementRevision);
  const policyContext = new WorkDagPolicyContextResolver(works, dispatch, experts, tasks).resolve(
    current,
    initialRequirementSnapshot.policyContext ?? null,
  );
  const boundPolicy = works.bindRequirementPolicyContext(
    work.workItemId,
    current.principalId,
    current.scope,
    current.stateRevision,
    initialRequirementSnapshot.revision,
    policyContext,
    9,
  );
  current = boundPolicy.work;
  const attempt = works.createWorkAttempt(
    work.workItemId,
    "alice",
    "team",
    current.stateRevision,
    {
      reason: "initial",
      expertId: resolved.expertId,
      deploymentId: resolved.deploymentId,
      deploymentConfigVersion: resolved.deploymentConfigVersion,
      dispatchBinding: resolved as unknown as Record<string, unknown>,
    },
    10,
  );
  works.ensureWorkspace(
    work.workItemId,
    attempt.workAttemptId,
    { repositoryUrl: "https://example.test/repo.git", branch: "main" },
    11,
  );
  if (sharedReviewerExpertId) {
    const workspace = works.getWorkspace(works.getWorkAttempt(attempt.workAttemptId).workspaceId!);
    works.assignWorkspaceOwner(workspace.workspaceId, "worker-1", "/tmp/dag-review-workspace", 11, "a".repeat(40));
  }
  current = works.getWorkInternal(work.workItemId);
  works.setCurrentSubjectRevision(work.workItemId, "alice", "team", current.stateRevision, "subject-v1", 12);
  return { dir, experts, tasks, works, dispatch, workId: work.workItemId, attemptId: attempt.workAttemptId };
}

function installReview(
  works: WorkOrchestrationStore,
  workId: string,
  subject = "subject-v1",
  resource = "workspace",
  nodeId = "review",
  includePrimaryReview = false,
) {
  const reviewNode: DagGraph["nodes"][number] = {
    id: nodeId,
    kind: "review",
    capability: "review",
    subject,
    resource,
    mutates: false,
    requirements: [],
  };
  const primaryReviewNode: DagGraph["nodes"][number] | null =
    includePrimaryReview && nodeId !== "review"
      ? {
          id: "review",
          kind: "review",
          capability: "review",
          subject: "subject-v1",
          resource: "workspace",
          mutates: false,
          requirements: [],
        }
      : null;
  const graph: DagGraph = {
    nodes: primaryReviewNode ? [reviewNode, primaryReviewNode] : [reviewNode],
    edges: primaryReviewNode ? [{ from: nodeId, to: "review" }] : [],
  };
  const input = works.getDagPlannerInput(workId);
  const policyContext = works.getRequirementSnapshot(workId, input.frozen.requirementRevision).policyContext;
  if (!policyContext) throw new Error("TEST_POLICY_CONTEXT_NOT_BOUND");
  const proposal = works.submitDagProposal(
    {
      workItemId: workId,
      principalId: "alice",
      scope: "team",
      expectedWorkRevision: input.frozen.workRevision,
      expectedDagRevision: input.frozen.dagRevision,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "p",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "review",
      policyContext,
      graph,
    },
    20,
  );
  assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));
}

function agentReviewResult(decision: "accepted" | "rework", reason: string): string {
  return JSON.stringify({
    decision,
    reason,
    summary: "Review completed against the current subject.",
    requirementCoverage: [{ requirement: "Current requirements", status: "passed" }],
  });
}

test("shared Reviewer deployment dispatches a read-only review task", async () => {
  const f = fixture("reviewer");
  try {
    installReview(f.works, f.workId);
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 30), true);
    const execution = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")!;
    const task = f.tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey);
    assert.ok(task, JSON.stringify({ execution, tasks: f.tasks.listByWorkAttempt(f.attemptId, "alice", "team") }));
    assert.equal(task.deploymentSnapshot?.runtimeProfile, "codex-readonly");
    assert.equal(task.executionWorkspaceAccess, "read-only");
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("agent review prompt uses the current RequirementSnapshot authority", async () => {
  const f = fixture("reviewer");
  try {
    const before = f.works.getWorkInternal(f.workId);
    const snapshot = f.works.getRequirementSnapshot(f.workId, before.currentRequirementRevision);
    const updated = f.works.updateRequirementSnapshot(
      f.workId,
      "alice",
      "team",
      before.stateRevision,
      snapshot.revision,
      [
        {
          id: "user:snapshot-specialist",
          source: "user",
          strength: "preferred",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "snapshot-specialist", equals: true },
        },
      ],
      "test",
      15,
    );
    assert.equal(updated.snapshot.revision, 3);

    installReview(f.works, f.workId);
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 30), true);
    const claim = f.tasks.claim("worker-1", 31, 1000, "reviewer", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.match(claim.problem, /RequirementSnapshot revision: 3/);
    assert.match(claim.problem, /snapshot-specialist/);
    assert.match(claim.problem, /Original request:\s*review me/);
    assert.match(claim.problem, /Do not return rework because.*MR\/PR.*downstream/i);
    assert.match(claim.problem, /Review only blockers in the current reviewed subject/i);
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("250a69b1: clean workspace Review output normalizes to the base commit before no-change completion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-initial-review-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const works = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDefinition({
      id: "reviewer",
      displayName: "Reviewer",
      capabilities: ["review"],
      keywords: ["review"],
      active: true,
    });
    const repository: ExpertSourceRepository = {
      id: "repo",
      url: "https://example.test/repo.git",
      branch: "main",
      publicationPolicy: {
        version: 1,
        permissions: ["prepare-commit", "push-work-branch", "create-change-request"],
        branchPrefix: "work/",
        protectedBranches: ["main"],
        allowedPushRemote: "origin" as const,
        allowForcePush: false,
        allowDeleteRef: false,
      },
    };
    experts.putDeployment({
      id: "ota-write",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [repository],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "write",
          baseUrl: "https://router.example/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
    experts.putDeployment({
      id: "reviewer-ro",
      expertId: "reviewer",
      repositoryIds: ["repo"],
      repositories: [repository],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "review",
          baseUrl: "https://router.example/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
    works.putSharedReviewerConfig({ enabled: true, deploymentId: "reviewer-ro", maxReworkAttempts: 2 });
    const work = works.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "conditional-review",
      sourceType: "mcp",
      title: "review first",
      description: "review first, fix only if a blocking issue exists, then verify",
      workspaceMutationAuthorization: "allowed",
      policy: {
        requiredEvidence: ["build", "unit_test"],
        reviewRequired: true,
        conditionalOnWorkspaceChange: true,
        publication: { required: false, approvalRequired: false },
        dagRuntimePolicy: {
          maxReplans: 10,
          replanPolicy: ["on_failure", "on_review_rework", "always_after_agent_turn"],
        },
      },
      expertId: "ota",
      deploymentId: "ota-write",
      repositoryId: "repo",
    });
    works.ensureRequirementSnapshot(work.workItemId);
    const dispatch = new ExpertDispatchService(experts, tasks);
    const currentBeforePlan = works.getWorkInternal(work.workItemId);
    const snapshotBeforePlan = works.getRequirementSnapshot(
      work.workItemId,
      currentBeforePlan.currentRequirementRevision,
    );
    const policyContext = new WorkDagPolicyContextResolver(works, dispatch, experts, tasks).resolve(
      currentBeforePlan,
      snapshotBeforePlan.policyContext ?? null,
    );
    const requirementSnapshot = works.getRequirementSnapshot(
      work.workItemId,
      currentBeforePlan.currentRequirementRevision,
    );
    works.bindRequirementPolicyContext(
      work.workItemId,
      "alice",
      "team",
      currentBeforePlan.stateRevision,
      requirementSnapshot.revision,
      policyContext,
      15,
    );
    const input = works.getDagPlannerInput(work.workItemId);
    assert.equal(
      works.submitDagProposal({
        workItemId: work.workItemId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "seed",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        policyContext,
        graph: {
          nodes: [
            {
              id: "review-initial",
              kind: "review",
              capability: "review",
              subject: null,
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
          ],
          edges: [],
        },
      }).status,
      "accepted",
    );

    const scheduler = new WorkDagScheduler(works, createExpertTaskDagAdapters(works, tasks, dispatch));
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 20), true);
    const attempt = works.getActiveAttempt(work.workItemId)!;
    assert.equal(attempt.deploymentId, "ota-write");
    assert.equal(attempt.taskId, null);
    const execution = works.listDagExecutions(work.workItemId)[0]!;
    const reviewTask = tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey)!;
    assert.ok(reviewTask);
    assert.equal(reviewTask.expertId, "reviewer");
    assert.equal(reviewTask.requiredWorkerId, null);
    assert.equal(works.getAttemptByTask(reviewTask.taskId)?.workAttemptId, attempt.workAttemptId);

    const claim = tasks.claim("worker-1", 21, 1000, "reviewer", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.match(claim.problem, /Do not query, wait on, submit, cancel, update, or otherwise control this WorkItem/i);
    assert.match(claim.problem, /Skill\/Knowledge lookup/i);
    tasks.complete(
      claim,
      agentReviewResult("accepted", "no blocking findings"),
      22,
      {
        repositoryUrl: "https://example.test/repo.git",
        repositoryBranch: "main",
        commitSha: "a".repeat(40),
      },
      [],
      {
        baseCommit: "a".repeat(40),
        changedFiles: [],
        addedFiles: [],
        deletedFiles: [],
        diffStat: { filesChanged: 0, insertions: 0, deletions: 0 },
        contentRevision: "c".repeat(64),
      },
    );
    assert.equal(await scheduler.reconcileOne(work.workItemId, "alice", "team", "hub", 23), true);
    const current = works.getWorkInternal(work.workItemId);
    assert.equal(current.currentSubjectRevision, "a".repeat(40));
    assert.equal(works.getActiveAttempt(work.workItemId), null);
    assert.equal(works.getWorkAttempt(attempt.workAttemptId).status, "succeeded");
    assert.equal(works.getDagContext(work.workItemId).facts["review.accepted"], true);
    assert.equal(works.getDagContext(work.workItemId).facts["workspace.changed"], false);

    experts.putDeployment({
      id: "ota-ro",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [repository],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
      executor: {
        backend: "codex",
        modelConfig: {
          providerId: "router",
          model: "review",
          baseUrl: "https://router.example/v1",
          wireApi: "responses",
          allowedEnvNames: ["OPENAI_API_KEY"],
        },
      },
    });
    const autoWork = works.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "conditional-auto-review",
      sourceType: "mcp",
      title: "auto review first",
      description: "review first, fix only if needed, then verify",
      workspaceMutationAuthorization: "allowed",
      policy: {
        requiredEvidence: ["build", "unit_test"],
        reviewRequired: true,
        conditionalOnWorkspaceChange: true,
        publication: { required: false, approvalRequired: false },
        dagRuntimePolicy: {
          maxReplans: 10,
          replanPolicy: ["on_failure", "on_review_rework", "always_after_agent_turn"],
        },
      },
      expertId: "ota",
      deploymentId: "ota-write",
      repositoryId: "repo",
    });
    works.ensureRequirementSnapshot(autoWork.workItemId);
    const autoInput = works.getDagPlannerInput(autoWork.workItemId);
    assert.equal(
      works.submitDagProposal({
        workItemId: autoWork.workItemId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: autoInput.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: autoInput.frozen.requirementRevision,
        plannerIdentity: "seed",
        plannerVersion: "1",
        plannerInputDigest: autoInput.digest,
        reasonCode: "initial",
        graph: {
          nodes: [
            {
              id: "review-auto",
              kind: "review",
              capability: "review",
              subject: null,
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
          ],
          edges: [],
        },
      }).status,
      "accepted",
    );
    assert.equal(await scheduler.runOne(autoWork.workItemId, "alice", "team", "hub", 30), true);
    const autoAttempt = works.getActiveAttempt(autoWork.workItemId)!;
    assert.equal(autoAttempt.expertId, "ota");
    assert.equal(autoAttempt.deploymentId, "ota-write");
    const autoExecution = works.listDagExecutions(autoWork.workItemId)[0]!;
    const autoReviewTask = tasks.getByIdempotency("alice", "team", "dag:" + autoExecution.idempotencyKey)!;
    assert.equal(autoReviewTask.expertId, "reviewer");
    assert.equal(autoReviewTask.deploymentId, "reviewer-ro");
  } finally {
    works.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("human review node waits durably, accepts decision and finishes candidate Attempt", async () => {
  const f = fixture();
  try {
    installReview(f.works, f.workId);
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 30), true);
    let work = f.works.getWorkInternal(f.workId);
    assert.equal(work.status, "waiting_review");
    assert.equal(work.activeWorkAttemptId, null);
    assert.equal(f.works.getWorkAttempt(f.attemptId).status, "succeeded");

    f.works.submitReviewDecision(
      f.workId,
      "alice",
      "team",
      {
        expectedRevision: work.stateRevision,
        subjectRevision: "subject-v1",
        decision: "accepted",
        actorPrincipalId: "alice",
      },
      40,
    );
    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", 41), true);
    work = f.works.getWorkInternal(f.workId);
    assert.equal(work.status, "running");
    assert.equal(f.works.listDagExecutions(f.workId)[0]?.state, "succeeded");
    assert.equal(f.works.getDagContext(f.workId).facts["review.accepted"], true);
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("review acceptance from an older Requirement Semantics Digest is stale on the same subject", async () => {
  const f = fixture();
  try {
    installReview(f.works, f.workId);
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    const now = Date.now();
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", now), true);
    let work = f.works.getWorkInternal(f.workId);
    f.works.submitReviewDecision(
      f.workId,
      "alice",
      "team",
      {
        expectedRevision: work.stateRevision,
        subjectRevision: "subject-v1",
        decision: "accepted",
        actorPrincipalId: "alice",
      },
      now + 1,
    );
    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", now + 2), true);
    const before = f.works.getDagContext(f.workId);
    assert.equal(
      evaluatePredicate({ kind: "fact", key: "review.accepted", equals: true }, before, [], "repo:repo"),
      true,
    );

    work = f.works.getWorkInternal(f.workId);
    const snapshot = f.works.getRequirementSnapshot(f.workId, work.currentRequirementRevision);
    f.works.updateRequirementSnapshot(
      f.workId,
      "alice",
      "team",
      work.stateRevision,
      snapshot.revision,
      [
        ...snapshot.requirements,
        {
          id: "user:review-acceptance-v2",
          source: "user",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "review.accepted", equals: true },
          resource: "repo:repo",
        },
      ],
      "test-requirement-v2",
      now + 3,
    );

    const after = f.works.getDagContext(f.workId);
    assert.equal(
      evaluatePredicate({ kind: "fact", key: "review.accepted", equals: true }, after, [], "repo:repo"),
      "unknown",
    );
    assert.equal(after.factRecords?.find((item) => item.key === "review.accepted")?.stale, true);
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a newer rejected DAG review supersedes an older accepted Fact for the same subject", async () => {
  const f = fixture();
  try {
    const input = f.works.getDagPlannerInput(f.workId);
    const policyContext = f.works.getRequirementSnapshot(f.workId, input.frozen.requirementRevision).policyContext!;
    const proposal = f.works.submitDagProposal({
      workItemId: f.workId,
      principalId: "alice",
      scope: "team",
      expectedWorkRevision: input.frozen.workRevision,
      expectedDagRevision: input.frozen.dagRevision,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "p",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "review",
      policyContext,
      graph: {
        nodes: ["review", "review-again"].map((id) => ({
          id,
          kind: "review" as const,
          capability: "review",
          subject: "subject-v1",
          resource: "workspace",
          mutates: false,
          requirements: [],
        })),
        edges: [],
      },
    });
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    const now = Date.now();
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", now), true);

    let work = f.works.getWorkInternal(f.workId);
    f.works.submitReviewDecision(
      f.workId,
      "alice",
      "team",
      {
        expectedRevision: work.stateRevision,
        subjectRevision: "subject-v1",
        decision: "accepted",
        actorPrincipalId: "alice",
      },
      now + 1,
    );
    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", now + 2), true);
    assert.equal(
      evaluatePredicate({ kind: "fact", key: "review.accepted", equals: true }, f.works.getDagContext(f.workId)),
      true,
    );

    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", now + 3), true);
    work = f.works.getWorkInternal(f.workId);
    f.works.submitReviewDecision(
      f.workId,
      "alice",
      "team",
      {
        expectedRevision: work.stateRevision,
        subjectRevision: "subject-v1",
        decision: "rejected",
        actorPrincipalId: "alice",
      },
      now + 4,
    );
    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", now + 5), true);

    const context = f.works.getDagContext(f.workId);
    assert.equal(evaluatePredicate({ kind: "fact", key: "review.accepted", equals: true }, context), false);
    assert.equal(context.factRecords?.filter((item) => item.key === "review.accepted").at(-1)?.value, false);
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("shared Reviewer deployment dispatches a read-only reviewer task without Workflow lookup", async () => {
  const f = fixture("reviewer");
  try {
    installReview(f.works, f.workId);
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 30), true);
    const execution = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")!;
    const reviewTask = f.tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey)!;
    assert.ok(reviewTask);
    assert.equal(reviewTask.expertId, "reviewer");
    assert.equal(reviewTask.executionKind, "agent");
    assert.equal(reviewTask.requiredWorkerId, "worker-1");
    assert.deepEqual(reviewTask.validationSnapshot, []);
    assert.equal(f.works.getActiveAttempt(f.workId)?.workAttemptId, f.attemptId);

    const claim = f.tasks.claim("worker-1", 31, 1000, "reviewer", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    f.tasks.complete(
      claim,
      JSON.stringify({
        decision: "accepted",
        reason: "looks good",
        summary: "Review passed",
        requirementCoverage: [{ requirement: "No additional requirements", status: "passed" }],
      }),
      32,
    );
    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", 33), true);
    const reviewExecutionState = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review");
    assert.equal(reviewExecutionState?.state, "succeeded", JSON.stringify(reviewExecutionState));
    assert.equal(f.works.getWorkAttempt(f.attemptId).status, "succeeded");
    assert.equal(f.works.getActiveAttempt(f.workId), null);
    const decision = f.works.listReviewDecisions(f.workId).at(-1)!;
    assert.equal(decision.decision, "accepted");
    assert.equal(decision.actorPrincipalId, "agent:reviewer");
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("review inherits Agent environment changes and rework Agent inherits Review-installed packages", async () => {
  const f = fixture("reviewer");
  try {
    const workspace = f.works.getWorkspaceForResource(f.attemptId, "workspace")!;
    const agentEnvironment = f.works.advanceWorkspaceExecutionEnvironment(
      workspace.workspaceId,
      "worker-1",
      0,
      {
        baseImageRef: "team-skill-hub-expert-codex:0.1.1",
        baseImageDigest: "sha256:" + "1".repeat(64),
        imageRef: "team-skill-hub-env:review-r1",
        imageDigest: "sha256:" + "2".repeat(64),
        packages: ["libssl-dev"],
      },
      20,
    );

    installReview(f.works, f.workId);
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 30), true);
    const execution = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")!;
    const reviewTask = f.tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey)!;
    assert.equal(reviewTask.environmentRevision, agentEnvironment.revision);
    assert.equal(reviewTask.environmentImage, agentEnvironment.imageRef);
    assert.equal(reviewTask.environmentIdentity, agentEnvironment.identity);

    const reviewClaim = f.tasks.claim("worker-1", 31, 1000, "reviewer", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.equal(reviewClaim.environmentRevision, agentEnvironment.revision);
    assert.equal(reviewClaim.environmentImage, agentEnvironment.imageRef);

    const reviewEnvironment = f.works.advanceWorkspaceExecutionEnvironment(
      workspace.workspaceId,
      "worker-1",
      agentEnvironment.revision,
      {
        baseImageRef: agentEnvironment.baseImageRef!,
        baseImageDigest: agentEnvironment.baseImageDigest!,
        imageRef: "team-skill-hub-env:review-r2",
        imageDigest: "sha256:" + "3".repeat(64),
        packages: ["clang-tidy"],
      },
      32,
    );
    assert.deepEqual(reviewEnvironment.packages, ["libssl-dev", "clang-tidy"]);

    f.tasks.complete(reviewClaim, agentReviewResult("rework", "fix review issue"), 33);
    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", 34), true);
    assert.equal(f.works.getWorkInternal(f.workId).status, "rework");

    const nextInput = f.works.getDagPlannerInput(f.workId);
    const nextGraph: DagGraph = {
      nodes: [
        {
          id: "agent-rework-env",
          kind: "agent",
          capability: "analysis",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    const proposal = f.works.submitDagProposal(
      {
        workItemId: f.workId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: nextInput.frozen.workRevision,
        expectedDagRevision: nextInput.frozen.dagRevision,
        expectedRequirementRevision: nextInput.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: nextInput.digest,
        reasonCode: "review_rework",
        graph: nextGraph,
      },
      40,
    );
    assert.equal(proposal.status, "accepted");
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 41), true);

    const reworkClaim = f.tasks.claim("worker-1", 42, 1000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.equal(reworkClaim.environmentRevision, reviewEnvironment.revision);
    assert.equal(reworkClaim.environmentImage, reviewEnvironment.imageRef);
    assert.equal(reworkClaim.environmentImageDigest, reviewEnvironment.imageDigest);
    assert.equal(reworkClaim.environmentIdentity, reviewEnvironment.identity);
    assert.equal(reworkClaim.workspaceKey, workspace.workspaceKey);
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("agent review result is rejected when the reviewed subject changes before reconciliation", async () => {
  const f = fixture("reviewer");
  try {
    installReview(f.works, f.workId);
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 30), true);
    const execution = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")!;
    assert.ok(f.tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey));
    const claim = f.tasks.claim("worker-1", 31, 1000, "reviewer", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    f.tasks.complete(claim, agentReviewResult("accepted", "looks good"), 32);
    const current = f.works.getWorkInternal(f.workId);
    f.works.setCurrentSubjectRevision(f.workId, "alice", "team", current.stateRevision, "subject-v2", 33);

    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", 34), true);
    const reviewed = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")!;
    assert.equal(reviewed.state, "failed");
    assert.equal(reviewed.result?.summary, "STALE_REVIEW_SUBJECT");
    assert.equal(f.works.listReviewDecisions(f.workId).length, 0);
    assert.equal(f.works.getWorkInternal(f.workId).currentSubjectRevision, "subject-v2");
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("stale succeeded agent review is rerun before it can authorize a newer subject", async () => {
  const f = fixture("reviewer");
  try {
    installReview(f.works, f.workId);
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 30), true);
    const firstExecution = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")!;
    const reviewTask = f.tasks.getByIdempotency("alice", "team", "dag:" + firstExecution.idempotencyKey)!;
    const firstClaim = f.tasks.claim("worker-1", 31, 1000, "reviewer", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    f.tasks.complete(firstClaim, agentReviewResult("accepted", "old subject is fine"), 32);

    let current = f.works.getWorkInternal(f.workId);
    f.works.setCurrentSubjectRevision(f.workId, "alice", "team", current.stateRevision, "subject-v2", 33);
    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", 34), true);
    assert.equal(
      f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")?.result?.summary,
      "STALE_REVIEW_SUBJECT",
    );
    assert.equal(f.tasks.get(reviewTask.taskId, "alice", "team").status, "succeeded");

    installReview(f.works, f.workId, "subject-v2", "workspace", "review-v2");
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 40), true);

    const rerun = f.tasks.get(reviewTask.taskId, "alice", "team");
    assert.equal(rerun.status, "queued");
    assert.equal(rerun.continuationCount, 1);
    const secondClaim = f.tasks.claim("worker-1", 41, 1000, "reviewer", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.match(secondClaim.problem, /dag:review-v2/);
    f.tasks.complete(secondClaim, agentReviewResult("accepted", "new subject is fine"), 42);
    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", 43), true);
    assert.equal(f.works.getDagContext(f.workId).facts["review.accepted"], true);
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("d0f67abf: repository preparation failure reuses the same WorkAttempt review task on DAG retry (WORK_ATTEMPT_REVIEW_TASK_CONFLICT)", async () => {
  const f = fixture("reviewer");
  try {
    installReview(f.works, f.workId);
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 30), true);
    const firstExecution = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")!;
    const firstTask = f.tasks.getByIdempotency("alice", "team", "dag:" + firstExecution.idempotencyKey)!;
    const firstClaim = f.tasks.claim("worker-1", 31, 1000, "reviewer", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    f.tasks.fail(firstClaim, "REPOSITORY_PREPARATION_FAILED", 32);
    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", 33), true);
    assert.equal(f.works.getActiveAttempt(f.workId)?.reviewTaskId, firstTask.taskId);

    f.works.retryDagNode(f.workId, "review", "executor_failure:EXECUTION_FAILED", 34);
    const retryExecution = f.works
      .listDagExecutions(f.workId)
      .find((item) => item.nodeId === "review" && item.generation === 2)!;
    assert.equal(retryExecution.state, "pending");
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 36), true);
    const owned = f.tasks.get(firstTask.taskId, "alice", "team");
    assert.equal(owned.status, "queued");
    assert.equal(owned.executionRef, retryExecution.idempotencyKey);
    assert.equal(owned.workspaceKey, firstTask.workspaceKey);
    assert.equal(f.works.getActiveAttempt(f.workId)?.reviewTaskId, firstTask.taskId);
    assert.equal(
      f.tasks.listByWorkAttempt(f.attemptId, "alice", "team").filter((task) => task.executionKind === "agent").length,
      1,
    );
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("agent review task is not reused across repository resources in one WorkAttempt", async () => {
  const f = fixture("reviewer");
  try {
    installReview(f.works, f.workId);
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 30), true);
    const firstExecution = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")!;
    const firstTask = f.tasks.getByIdempotency("alice", "team", "dag:" + firstExecution.idempotencyKey)!;
    const firstClaim = f.tasks.claim("worker-1", 31, 1000, "reviewer", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    f.tasks.fail(firstClaim, "review crashed", 32);
    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", 33), true);
    assert.equal(f.works.getActiveAttempt(f.workId)?.reviewTaskId, firstTask.taskId);

    f.works.setDagResourceSubject(f.workId, "repo:repo-b", "subject-b", 34);
    const workspaceB = f.works.ensureWorkspace(
      f.workId,
      f.attemptId,
      {
        resourceKey: "repo:repo-b",
        repositoryId: "repo-b",
        repositoryUrl: "https://example.test/repo-b.git",
        branch: "main",
      },
      35,
    );
    f.works.assignWorkspaceOwner(workspaceB.workspaceId, "worker-2", "/tmp/dag-review-repo-b", 36, "b".repeat(40), {
      permissionModel: "single-uid-v2",
      ownerUid: 999,
      ownerGid: 988,
    });
    installReview(f.works, f.workId, "subject-b", "repo:repo-b", "review-b", true);

    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 40), true);
    const secondExecution = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review-b")!;
    const secondTask = f.tasks.getByIdempotency("alice", "team", "dag:" + secondExecution.idempotencyKey);
    assert.ok(secondTask);
    assert.notEqual(secondTask.taskId, firstTask.taskId);
    assert.equal(secondTask.repositoryId, "repo-b");
    assert.equal(secondTask.workspaceKey, workspaceB.workspaceKey);
    assert.equal(secondTask.requiredWorkerId, "worker-2");
    assert.equal((secondTask as any).workspacePermissionModel, "single-uid-v2");
    assert.equal((secondTask as any).workspaceOwnerUid, 999);
    assert.equal((secondTask as any).workspaceOwnerGid, 988);
    assert.equal(secondExecution.state, "running");
    assert.equal(f.works.getActiveAttempt(f.workId)?.reviewTaskId, firstTask.taskId);
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("repo-scoped agent review stays valid when another repository subject changes", async () => {
  const f = fixture("reviewer");
  try {
    f.works.setDagResourceSubject(f.workId, "repo:repo-b", "subject-b1", 24);
    f.works.setDagResourceSubject(f.workId, "repo:repo", "subject-v1", 25);
    const compositeBeforeReview = f.works.getWorkInternal(f.workId).currentSubjectRevision;
    const resourceWorkspace = f.works.ensureWorkspace(
      f.workId,
      f.attemptId,
      {
        resourceKey: "repo:repo",
        repositoryId: "repo",
        repositoryUrl: "https://example.test/repo.git",
        branch: "main",
      },
      26,
    );
    f.works.assignWorkspaceOwner(
      resourceWorkspace.workspaceId,
      "worker-2",
      "/tmp/dag-review-repo-workspace",
      27,
      "b".repeat(40),
    );
    installReview(f.works, f.workId, "subject-v1", "repo:repo");
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 30), true);
    const execution = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")!;
    const reviewTask = f.tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey)!;
    assert.equal(reviewTask.requiredWorkerId, "worker-2");
    assert.equal(reviewTask.repositoryId, "repo");
    const claim = f.tasks.claim("worker-2", 31, 1000, "reviewer", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    f.tasks.complete(claim, agentReviewResult("accepted", "repo looks good"), 32);
    f.works.setDagResourceSubject(f.workId, "repo:repo-b", "subject-b2", 33);
    const compositeAfterOtherRepoChange = f.works.getWorkInternal(f.workId).currentSubjectRevision;
    assert.notEqual(compositeAfterOtherRepoChange, compositeBeforeReview);
    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", 34), true);
    const current = f.works.getWorkInternal(f.workId);
    const reviewExecution = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")!;
    assert.equal(reviewExecution.state, "succeeded");
    assert.notEqual(reviewExecution.result?.summary, "STALE_REVIEW_SUBJECT");
    assert.equal(f.works.listDagResourceSubjects(f.workId)["repo:repo"], "subject-v1");
    assert.equal(current.currentSubjectRevision, compositeAfterOtherRepoChange);
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("invalid reviewer output retries as continuation of the same review task", async () => {
  const f = fixture("reviewer");
  try {
    installReview(f.works, f.workId);
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    await scheduler.runOne(f.workId, "alice", "team", "hub", 30);
    const execution = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")!;
    const reviewTask = f.tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey)!;
    const claim = f.tasks.claim("worker-1", 31, 1000, "reviewer", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    f.tasks.complete(claim, "not-json", 32);
    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", 33), true);
    assert.equal(f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")?.state, "failed");

    const current = f.works.getWorkInternal(f.workId);
    const snapshot = f.works.getRequirementSnapshot(f.workId, current.currentRequirementRevision);
    f.works.updateRequirementSnapshot(
      f.workId,
      "alice",
      "team",
      current.stateRevision,
      snapshot.revision,
      [
        {
          id: "user:review-snapshot-v2",
          source: "user",
          strength: "preferred",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "review-snapshot-v2", equals: true },
        },
      ],
      "test",
      34,
    );

    const revalidationInput = f.works.getDagPlannerInput(f.workId);
    const currentGraph = f.works.getDagRevision(f.workId, revalidationInput.frozen.dagRevision).graph;
    const revalidation = f.works.submitDagProposal(
      {
        workItemId: f.workId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: revalidationInput.frozen.workRevision,
        expectedDagRevision: revalidationInput.frozen.dagRevision,
        expectedRequirementRevision: revalidationInput.frozen.requirementRevision,
        plannerIdentity: "test",
        plannerVersion: "1",
        plannerInputDigest: revalidationInput.digest,
        reasonCode: "user_update",
        graph: currentGraph,
      },
      35,
    );
    assert.equal(revalidation.status, "noop");
    const retry = f.works.retryDagNode(f.workId, "review", "executor_failure", 36);
    assert.equal(retry.generation, 2);
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 37), true);
    const continued = f.tasks.get(reviewTask.taskId, "alice", "team");
    assert.equal(continued.status, "queued");
    assert.equal(continued.taskId, reviewTask.taskId);
    assert.equal(f.works.getActiveAttempt(f.workId)?.reviewTaskId, reviewTask.taskId);
    const retryClaim = f.tasks.claim("worker-1", 38, 1000, "reviewer", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.match(retryClaim.problem, /RequirementSnapshot revision: 3/);
    assert.match(retryClaim.problem, /review-snapshot-v2/);
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("reviewer task failure is retried on the same WorkAttempt without a second reviewTask link", async () => {
  const f = fixture("reviewer");
  try {
    installReview(f.works, f.workId);
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    await scheduler.runOne(f.workId, "alice", "team", "hub", 30);
    const firstExecution = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")!;
    const reviewTask = f.tasks.getByIdempotency("alice", "team", "dag:" + firstExecution.idempotencyKey)!;
    const claim = f.tasks.claim("worker-1", 31, 1000, "reviewer", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    f.tasks.fail(claim, "review crashed", 32);
    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", 33), true);
    assert.equal(f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")?.state, "failed");
    assert.equal(f.works.getActiveAttempt(f.workId)?.reviewTaskId, reviewTask.taskId);

    const input = f.works.getDagPlannerInput(f.workId);
    const graph: DagGraph = {
      nodes: [
        {
          id: "review-retry",
          kind: "review",
          capability: "review",
          subject: "subject-v1",
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    const proposal = f.works.submitDagProposal(
      {
        workItemId: f.workId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: input.frozen.dagRevision,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "failure",
        graph,
      },
      40,
    );
    assert.equal(proposal.status, "accepted");
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 41), true);
    const retried = f.tasks.get(reviewTask.taskId, "alice", "team");
    assert.equal(retried.status, "queued");
    assert.equal(f.works.getActiveAttempt(f.workId)?.reviewTaskId, reviewTask.taskId);
    const retryExecution = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review-retry")!;
    assert.equal(f.tasks.getByIdempotency("alice", "team", "dag:" + retryExecution.idempotencyKey), null);
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("review rework creates a new review_rework WorkAttempt on the next Agent node", async () => {
  const f = fixture();
  try {
    installReview(f.works, f.workId);
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    await scheduler.runOne(f.workId, "alice", "team", "hub", 30);
    let work = f.works.getWorkInternal(f.workId);
    f.works.submitReviewDecision(
      f.workId,
      "alice",
      "team",
      {
        expectedRevision: work.stateRevision,
        subjectRevision: "subject-v1",
        decision: "rework",
        reason: "fix review issue",
        actorPrincipalId: "alice",
      },
      40,
    );
    assert.equal(await scheduler.reconcileOne(f.workId, "alice", "team", "hub", 41), true);
    work = f.works.getWorkInternal(f.workId);
    assert.equal(work.status, "rework");
    assert.equal(f.works.listDagExecutions(f.workId)[0]?.state, "failed");

    const nextInput = f.works.getDagPlannerInput(f.workId);
    const nextGraph: DagGraph = {
      nodes: [
        {
          id: "agent-rework",
          kind: "agent",
          capability: "analysis",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    const proposal = f.works.submitDagProposal(
      {
        workItemId: f.workId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: nextInput.frozen.workRevision,
        expectedDagRevision: nextInput.frozen.dagRevision,
        expectedRequirementRevision: nextInput.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: nextInput.digest,
        reasonCode: "review_rework",
        graph: nextGraph,
      },
      50,
    );
    assert.equal(proposal.status, "accepted");
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 51), true);
    const latest = f.works.listAttempts(f.workId).at(-1)!;
    assert.equal(latest.reason, "review_rework");
    assert.equal(latest.parentWorkAttemptId, f.attemptId);
    assert.equal(latest.whatShouldChange, "fix review issue");
    const parentWorkspace = f.works.getWorkspaceForResource(f.attemptId, "workspace");
    const reworkWorkspace = f.works.getWorkspaceForResource(latest.workAttemptId, "workspace");
    assert.equal(reworkWorkspace?.workspaceId, parentWorkspace?.workspaceId);
    assert.equal(reworkWorkspace?.workspaceKey, parentWorkspace?.workspaceKey);
    const repairClaim = f.tasks.claim("worker", 52, 1000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.match(repairClaim.problem, /fix review issue/);
    assert.equal(repairClaim.workspaceKey, parentWorkspace?.workspaceKey);
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("global shared Reviewer inherits WorkItem principal, repository, and read-only workspace without per-user/repo allowlists", async () => {
  const f = fixture();
  try {
    f.experts.putDefinition({
      id: "global-reviewer",
      displayName: "Global Reviewer",
      capabilities: ["review"],
      keywords: ["review"],
      active: true,
    });
    const modelConfig = {
      providerId: "test-router",
      model: "reviewer-model",
      baseUrl: "https://example.com/v1",
      wireApi: "responses" as const,
      allowedEnvNames: ["OPENAI_API_KEY"],
    };
    f.experts.putDeployment({
      id: "global-auto-reviewer",
      expertId: "global-reviewer",
      principals: [],
      repositoryIds: [],
      runtimeProfile: "codex-readonly",
      executor: { backend: "codex", modelConfig },
      active: true,
    });
    f.works.putSharedReviewerConfig({
      enabled: true,
      deploymentId: "global-auto-reviewer",
      maxReworkAttempts: 3,
    });
    installReview(f.works, f.workId);
    const scheduler = new WorkDagScheduler(f.works, createExpertTaskDagAdapters(f.works, f.tasks, f.dispatch));
    assert.equal(await scheduler.runOne(f.workId, "alice", "team", "hub", 30), true);
    const execution = f.works.listDagExecutions(f.workId).find((item) => item.nodeId === "review")!;
    const reviewTask = f.tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey)!;
    assert.equal(reviewTask.expertId, "global-reviewer");
    assert.equal(reviewTask.deploymentId, "global-auto-reviewer");
    assert.equal(reviewTask.repositoryId, "repo");
    assert.equal(reviewTask.sourceClient, "work_dag_shared_review");
    const ws = f.works.getWorkspaceForResource(f.attemptId, "workspace")!;
    assert.equal(reviewTask.workspaceKey, ws.workspaceKey);
    assert.equal(reviewTask.deploymentSnapshot?.runtimeProfile, "codex-readonly");
    assert.equal(reviewTask.deploymentSnapshot?.repository?.id, "repo");

    // Non-read-only shared Reviewer deployment fails closed.
    f.experts.putDeployment({
      id: "global-write-reviewer",
      expertId: "global-reviewer",
      principals: [],
      repositoryIds: ["other-repo"],
      runtimeProfile: "codex-write",
      executor: { backend: "codex", modelConfig },
      active: true,
    });
    assert.throws(
      () =>
        f.dispatch.resolveForSharedReviewer(
          { principalId: "alice", scope: "team", problem: "review", repositoryId: "repo" },
          "global-write-reviewer",
          { id: "repo", url: "https://example.com/repo.git", branch: "main" },
        ),
      /RUNTIME_PROFILE_MISMATCH/,
    );
    // Inactive shared Reviewer deployment fails closed.
    f.experts.putDeployment({
      id: "global-inactive-reviewer",
      expertId: "global-reviewer",
      principals: [],
      repositoryIds: [],
      runtimeProfile: "codex-readonly",
      executor: { backend: "codex", modelConfig },
      active: false,
    });
    assert.throws(
      () =>
        f.dispatch.resolveForSharedReviewer(
          { principalId: "alice", scope: "team", problem: "review", repositoryId: "repo" },
          "global-inactive-reviewer",
          { id: "repo", url: "https://example.com/repo.git", branch: "main" },
        ),
      /DEPLOYMENT_FORBIDDEN/,
    );

    // Pinned shared Reviewer task can be claimed by its owner Worker regardless of Worker EXPERT_ID.
    f.tasks.requireWorker(reviewTask.taskId, "worker-owner-1");
    const wrongWorker = f.tasks.claim("worker-other-2", Date.now(), 60_000, "thread_pool", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    });
    assert.equal(wrongWorker, null);
    const ownerWorker = f.tasks.claim("worker-owner-1", Date.now(), 60_000, "thread_pool", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    });
    assert.equal(ownerWorker?.taskId, reviewTask.taskId);
    assert.equal(ownerWorker?.workerId, "worker-owner-1");
  } finally {
    f.works.close();
    f.tasks.close();
    f.experts.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
