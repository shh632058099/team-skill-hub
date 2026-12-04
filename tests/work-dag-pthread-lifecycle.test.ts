import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkOrchestrationStore, type WorkflowDefinition } from "../src/expert-platform/work-orchestration-store.js";
import {
  WorkDagPlannerCoordinator,
  WorkDagScheduler,
  type WorkDagExecutorAdapter,
} from "../src/expert-platform/work-dag-engine.js";
import { WorkDagSeedPlanner } from "../src/expert-platform/work-dag-planners.js";
import { WorkDagRuntime } from "../src/expert-platform/work-dag-runtime-service.js";
import {
  workflowOnlyDagPolicyContext,
  workDagPolicyContextDigest,
  workDagPolicyContextRef,
  type WorkDagPolicyContext,
} from "../src/expert-platform/work-dag-policy-context.js";

const TRUSTED_VERIFIER_IDENTITY = "team-skill-hub-worker@1|policy:0123456789abcdef";
const BASE_COMMIT = "b".repeat(40);
const FIXED_SUBJECT = "workspace:after-pthread-fix";
const REQUEST =
  "Review the pthread implementation for multithreading safety and C++ compatibility. " +
  "Only change code when the review finds an actionable defect. Run the relevant unit tests " +
  "and create a merge request if code changes. If no actionable defects are found, report the " +
  "review and explain whether an MR is warranted.";

function fixture(repositoryId?: string) {
  const dir = mkdtempSync(join(tmpdir(), "dag-pthread-lifecycle-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  const base = store.getWorkflow("investigation").definition;
  store.putWorkflow("pthread-review", 1, {
    ...structuredClone(base),
    change: { mode: "conditional_code_change", delivery: "merge_request" },
    validation: { requiredEvidence: ["build", "unit_test"], required: [] },
    review: { required: true },
    publication: { required: true, mode: "work_branch", approvalRequired: false },
    completion: {
      require: [
        "latest_work_attempt_succeeded",
        "required_evidence_passed",
        "no_unresolved_blocker",
        "review_accepted",
        "publication_succeeded",
        "change_request_created",
      ],
    },
    planning: {
      maxReplans: 8,
      replanPolicy: ["always_after_agent_turn", "on_failure", "on_review_rework", "manual"],
    },
    graph: { mode: "dynamic-dag" },
  } satisfies WorkflowDefinition);
  const work = store.createOrReuseWork({
    principalId: "a",
    scope: "s",
    idempotencyKey: "pthread-review-" + dir,
    sourceType: "mcp",
    title: "Review pthread implementation",
    description: REQUEST,
    workflowId: "pthread-review",
    ...(repositoryId ? { repositoryId } : {}),
  });
  store.ensureRequirementSnapshot(work.workItemId, 50);
  const current = store.getWorkInternal(work.workItemId);
  store.setCurrentSubjectRevision(work.workItemId, "a", "s", current.stateRevision, BASE_COMMIT, 51);
  return { dir, store, workId: work.workItemId };
}

function deploymentPolicyContext(
  workflow: ReturnType<WorkOrchestrationStore["getWorkflow"]>,
  configVersion: number,
): WorkDagPolicyContext {
  const base = workflowOnlyDagPolicyContext(workflow.workflowId, workflow.version, workflow.definition);
  const candidate: WorkDagPolicyContext = {
    ...base,
    deployment: {
      deploymentId: "pthread-review-deployment",
      configVersion,
      expertId: "pthread-review-expert",
      runtimeProfile: "test",
      digest: "pthread-review-deployment-config-v" + configVersion,
    },
  };
  return { ...candidate, digest: workDagPolicyContextDigest(candidate) };
}

function autoRoutedRepositoryPolicyContext(
  workflow: ReturnType<WorkOrchestrationStore["getWorkflow"]>,
  repositoryId = "pthread-auto-repo",
): WorkDagPolicyContext {
  const base = workflowOnlyDagPolicyContext(workflow.workflowId, workflow.version, workflow.definition);
  const candidate: WorkDagPolicyContext = {
    ...base,
    repository: {
      repositoryId,
      policyDigest: "pthread-auto-repository-policy",
      verificationCapabilities: ["build", "unit_test"],
      requiredEvidence: ["build", "unit_test"],
      publicationPermissions: [],
    },
    deployment: {
      deploymentId: "pthread-auto-deployment",
      configVersion: 1,
      expertId: "pthread-review-expert",
      runtimeProfile: "test",
      digest: "pthread-auto-deployment-config-v1",
    },
  };
  return { ...candidate, digest: workDagPolicyContextDigest(candidate) };
}

function prepareRuntimeEnvironment(
  store: WorkOrchestrationStore,
  workItemId: string,
  now: number,
): { binding: { revision: number; imageRef: string; imageDigest: string; identity: string; workerId: string } } {
  let attempt = store.getActiveAttempt(workItemId);
  if (!attempt) {
    const work = store.getWorkInternal(workItemId);
    attempt = store.createWorkAttempt(
      workItemId,
      "a",
      "s",
      work.stateRevision,
      {
        reason: "initial",
        expertId: "pthread-review-expert",
        deploymentId: "pthread-review-deployment",
        deploymentConfigVersion: 1,
        createdBy: "a",
      },
      now,
    );
  }
  const workspace = store.ensureWorkspace(workItemId, attempt.workAttemptId, { resourceKey: "workspace" });
  if (workspace.ownerWorkerId !== "worker") {
    store.assignWorkspaceOwner(workspace.workspaceId, "worker", "/srv/work/" + workspace.workspaceKey, now + 1);
  }
  const environment = store.bindWorkspaceExecutionEnvironmentBase(
    workspace.workspaceId,
    "worker",
    "team-skill-hub-test:1",
    "sha256:" + "1".repeat(64),
    now + 2,
  );
  const imageRef = environment.imageRef ?? environment.baseImageRef;
  const imageDigest = environment.imageDigest ?? environment.baseImageDigest;
  if (!imageRef || !imageDigest) throw new Error("TEST_EXECUTION_ENVIRONMENT_NOT_BOUND");
  return {
    binding: {
      revision: environment.revision,
      imageRef,
      imageDigest,
      identity: environment.identity ?? `workspace:${environment.workspaceKey}|rev:0|image:${imageDigest}`,
      workerId: "worker",
    },
  };
}

function evidenceEnvironmentFields(binding: {
  revision: number;
  imageRef: string;
  imageDigest: string;
  identity: string;
}) {
  return {
    environmentRevision: binding.revision,
    environmentImageRef: binding.imageRef,
    environmentImageDigest: binding.imageDigest,
    environmentIdentity: binding.identity,
  };
}

async function drive(runtime: WorkDagRuntime, workItemId: string, max = 80, start = 100): Promise<void> {
  for (let index = 0; index < max; index++) {
    const changed = await runtime.reconcileWork(workItemId, "a", "s", start + index * 10);
    if (!changed) return;
  }
  throw new Error("PTHREAD_DAG_DID_NOT_SETTLE");
}

function adapters(store: WorkOrchestrationStore, workItemId: string, mode: "findings" | "no_findings") {
  let reviewCalls = 0;
  let agentCalls = 0;
  const verificationCalls: string[] = [];
  const publicationCalls: string[] = [];
  let changeRequestCalls = 0;

  const review: WorkDagExecutorAdapter = {
    kind: "review",
    async execute(context) {
      reviewCalls++;
      const environment = prepareRuntimeEnvironment(store, workItemId, context.execution.startedAt ?? 100);
      let current = store.getWorkInternal(workItemId);
      if (current.status !== "waiting_review") {
        current = store.transitionWork(workItemId, "a", "s", current.stateRevision, "waiting_review");
      }
      if (mode === "findings" && reviewCalls === 1) {
        const attempt = store.getActiveAttempt(workItemId);
        if (!attempt) throw new Error("PTHREAD_REVIEW_ATTEMPT_MISSING");
        store.requestRework(
          workItemId,
          "a",
          "s",
          current.stateRevision,
          {
            reason: "review_rework",
            originWorkAttemptId: attempt.workAttemptId,
            reviewContext: "A concurrency defect was found in the pthread lifecycle.",
            whatShouldChange: "Fix the confirmed thread-safety issue before verification.",
            createdBy: "a",
          },
          (context.execution.startedAt ?? 100) + 3,
        );
        return {
          status: "failed",
          summary: "REVIEW_REWORK: confirmed pthread concurrency defect",
          executionEnvironment: environment.binding,
          facts: [
            { key: "review.accepted", value: false },
            { key: "review.rework", value: true },
            { key: "workspace.changed", value: false },
          ],
        };
      }
      current = store.getWorkInternal(workItemId);
      if (current.status === "waiting_review") {
        store.transitionWork(workItemId, "a", "s", current.stateRevision, "running");
      }
      return {
        status: "succeeded",
        summary: mode === "no_findings" ? "No actionable pthread defects found" : "Pthread repair accepted",
        executionEnvironment: environment.binding,
        facts: [
          { key: "review.accepted", value: true },
          ...(mode === "no_findings" ? [{ key: "workspace.changed", value: false }] : []),
        ],
      };
    },
  };

  const agent: WorkDagExecutorAdapter = {
    kind: "agent",
    async execute(context) {
      agentCalls++;
      const environment = prepareRuntimeEnvironment(store, workItemId, context.execution.startedAt ?? 100);
      let current = store.getWorkInternal(workItemId);
      if (current.status === "rework") {
        current = store.transitionWork(workItemId, "a", "s", current.stateRevision, "running");
      }
      current = store.getWorkInternal(workItemId);
      store.setCurrentSubjectRevision(
        workItemId,
        "a",
        "s",
        current.stateRevision,
        FIXED_SUBJECT,
        (context.execution.startedAt ?? 100) + 3,
      );
      return {
        status: "succeeded",
        summary: "Applied the confirmed pthread fix",
        executionEnvironment: environment.binding,
        facts: [
          { key: "agent.completed", value: true },
          { key: "workspace.changed", value: true },
        ],
      };
    },
  };

  const verification: WorkDagExecutorAdapter = {
    kind: "verification",
    async execute(context) {
      verificationCalls.push(context.node.capability);
      const environment = prepareRuntimeEnvironment(store, workItemId, context.execution.startedAt ?? 100);
      const subjectRevision = store.getWorkInternal(workItemId).currentSubjectRevision;
      if (!subjectRevision) throw new Error("PTHREAD_VERIFICATION_SUBJECT_MISSING");
      return {
        status: "succeeded",
        summary: context.node.capability + " passed on the repaired subject",
        executionEnvironment: environment.binding,
        facts: [{ key: "verification.completed", value: true }],
        evidence: [
          {
            type: context.node.capability,
            passed: true,
            subjectRevision,
            resourceIdentity: "workspace",
            verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
            ...evidenceEnvironmentFields(environment.binding),
          },
        ],
      };
    },
  };

  const publication: WorkDagExecutorAdapter = {
    kind: "publication",
    async execute(context) {
      publicationCalls.push(context.node.capability);
      const subjectRevision = store.getWorkInternal(workItemId).currentSubjectRevision;
      if (!subjectRevision) throw new Error("PTHREAD_PUBLICATION_SUBJECT_MISSING");
      if (context.node.capability === "prepare") {
        return {
          status: "succeeded",
          summary: "Prepared immutable publication commit",
          facts: [{ key: "publication.prepared", value: true }],
          artifacts: [
            {
              artifactId: "git-commit:" + context.execution.nodeExecutionId,
              type: "git_commit",
              ref: "c".repeat(40),
              subjectRevision,
              resourceIdentity: "workspace",
            },
          ],
        };
      }
      return {
        status: "succeeded",
        summary: "Published the repaired commit",
        facts: [{ key: "publication.succeeded", value: true }],
        evidence: [
          {
            type: "publication",
            passed: true,
            subjectRevision,
            resourceIdentity: "workspace",
            verifierIdentity: "team-skill-hub-publication",
          },
        ],
      };
    },
  };

  const changeRequest: WorkDagExecutorAdapter = {
    kind: "change_request",
    capability: "create",
    async execute(context) {
      changeRequestCalls++;
      const subjectRevision = store.getWorkInternal(workItemId).currentSubjectRevision;
      if (!subjectRevision) throw new Error("PTHREAD_CHANGE_REQUEST_SUBJECT_MISSING");
      return {
        status: "succeeded",
        summary: "Created the pthread merge request",
        facts: [{ key: "change_request.created", value: true }],
        artifacts: [
          {
            artifactId: "change-request:" + context.execution.nodeExecutionId,
            type: "change_request",
            ref: "https://github.com/example/pthread/pull/1",
            subjectRevision,
            resourceIdentity: "workspace",
          },
        ],
      };
    },
  };

  return {
    adapters: [review, agent, verification, publication, changeRequest],
    stats: () => ({
      reviewCalls,
      agentCalls,
      verificationCalls: [...verificationCalls],
      publicationCalls: [...publicationCalls],
      changeRequestCalls,
    }),
  };
}

test("15273878 / e157ea06: pthread review findings trigger repair, changed-subject verification and conditional MR delivery", async () => {
  const f = fixture();
  try {
    const snapshot = f.store.getRequirementSnapshot(f.workId, 1);
    assert.equal(snapshot.unresolved.length, 0);
    assert.ok(
      snapshot.requirements.some((item) => item.id === "user:intent:publication" && item.condition.kind === "fact"),
    );
    assert.ok(
      snapshot.requirements.some((item) => item.id === "user:intent:change_request" && item.condition.kind === "fact"),
    );

    const execution = adapters(f.store, f.workId, "findings");
    let policyResolutions = 0;
    let registryVersion = 1;
    const policyContextProvider = {
      resolve(_work: unknown, workflow: ReturnType<WorkOrchestrationStore["getWorkflow"]>) {
        policyResolutions++;
        return deploymentPolicyContext(workflow, registryVersion);
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner(), 30_000, policyContextProvider),
      new WorkDagScheduler(f.store, execution.adapters),
    );
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 100), true);
    const initialRevision = f.store.listDagRevisions(f.workId)[0]!;
    assert.deepEqual(
      initialRevision.graph.nodes.map((node) => node.kind),
      ["review"],
    );
    const pinnedRequirementRevision = f.store.getWorkInternal(f.workId).currentRequirementRevision;
    const pinnedPolicy = f.store.getRequirementSnapshot(f.workId, pinnedRequirementRevision).policyContext!;
    assert.equal(pinnedPolicy.deployment?.configVersion, 1);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 110), true);
    const afterReview = f.store.getWorkInternal(f.workId);
    const reviewExecution = f.store.listDagExecutions(f.workId)[0]!;
    assert.equal(
      afterReview.status,
      "rework",
      JSON.stringify({ status: afterReview.status, result: reviewExecution.result }),
    );
    assert.equal(reviewExecution.state, "failed");
    assert.equal(reviewExecution.result?.summary, "REVIEW_REWORK: confirmed pthread concurrency defect");
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 120), true);
    const afterReplanWork = f.store.getWorkInternal(f.workId);
    const afterReplanSnapshot = f.store.getRequirementSnapshot(f.workId, afterReplanWork.currentRequirementRevision);
    assert.equal(afterReplanWork.currentRequirementRevision, pinnedRequirementRevision);
    assert.equal(afterReplanSnapshot.policyContextDigest, pinnedPolicy.digest);
    assert.equal(afterReplanSnapshot.policyContext?.deployment?.configVersion, 1);
    assert.ok(policyResolutions >= 2);
    const repairRevision = f.store.listDagRevisions(f.workId).at(-1)!;
    assert.ok(
      repairRevision.graph.nodes.some((node) => node.kind === "agent"),
      JSON.stringify({
        revision: repairRevision,
        proposals: f.store.listDagProposals(f.workId).map((proposal) => ({
          reasonCode: proposal.reasonCode,
          status: proposal.status,
          decisionCodes: proposal.decisionCodes,
        })),
        work: f.store.getWorkInternal(f.workId),
        snapshot: (() => {
          const current = f.store.getWorkInternal(f.workId);
          const snapshot = f.store.getRequirementSnapshot(f.workId, current.currentRequirementRevision);
          const workflow = f.store.getWorkflow(current.workflowId, current.workflowVersion);
          const resolved = workflowOnlyDagPolicyContext(workflow.workflowId, workflow.version, workflow.definition);
          return {
            requirementRevision: current.currentRequirementRevision,
            policyContextDigest: snapshot.policyContextDigest,
            policyContextRef: snapshot.policyContextRef,
            pinnedDigest: snapshot.policyContext?.digest ?? null,
            pinnedRef: snapshot.policyContext ? workDagPolicyContextRef(snapshot.policyContext) : null,
            resolvedDigest: resolved.digest,
            resolvedRef: workDagPolicyContextRef(resolved),
          };
        })(),
      }),
    );
    await drive(runtime, f.workId, 80, 130);

    const work = f.store.getWorkInternal(f.workId);
    const stats = execution.stats();
    const revisions = f.store.listDagRevisions(f.workId);
    const executions = f.store.listDagExecutions(f.workId);
    const artifacts = f.store.listDagArtifacts(f.workId);
    assert.equal(work.status, "completed");
    assert.equal(
      work.currentSubjectRevision,
      FIXED_SUBJECT,
      JSON.stringify({ stats, revisions: revisions.map((item) => item.graph.nodes.map((node) => node.kind)) }),
    );
    assert.equal(stats.reviewCalls, 2);
    assert.equal(stats.agentCalls, 1);
    assert.deepEqual(stats.verificationCalls.sort(), ["build", "unit_test"]);
    assert.deepEqual(stats.publicationCalls, ["prepare", "push"]);
    assert.equal(stats.changeRequestCalls, 1);
    assert.ok(revisions.some((revision) => revision.graph.nodes.some((node) => node.kind === "review")));
    assert.ok(revisions.some((revision) => revision.graph.nodes.some((node) => node.kind === "agent" && node.mutates)));
    assert.ok(revisions.some((revision) => revision.graph.nodes.some((node) => node.kind === "verification")));
    assert.ok(revisions.some((revision) => revision.graph.nodes.some((node) => node.kind === "publication")));
    assert.ok(revisions.some((revision) => revision.graph.nodes.some((node) => node.kind === "change_request")));
    assert.ok(
      executions
        .filter((item) => item.nodeId.includes("verification"))
        .every((item) => item.subjectRevision === FIXED_SUBJECT),
    );
    assert.ok(
      executions
        .filter((item) => item.nodeId.includes("publication") || item.nodeId.includes("change_request"))
        .every((item) => item.subjectRevision === FIXED_SUBJECT),
    );
    assert.ok(artifacts.some((item) => item.type === "git_commit" && item.subjectRevision === FIXED_SUBJECT));
    assert.ok(artifacts.some((item) => item.type === "change_request" && item.subjectRevision === FIXED_SUBJECT));
    const failedExecutions = executions.filter((item) => item.state === "failed");
    assert.equal(failedExecutions.length, 1);
    assert.equal(failedExecutions[0]?.nodeId, "review:r1:1");
    assert.equal(executions.filter((item) => item.state === "succeeded").length, executions.length - 1);
    assert.equal(f.store.listAttempts(f.workId).length, 1);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("explicit and auto-routed repository mismatch is rejected when policy context is pinned", () => {
  const f = fixture("explicit-repo");
  try {
    const current = f.store.getWorkInternal(f.workId);
    const workflow = f.store.getWorkflow(current.workflowId, current.workflowVersion);
    const mismatchedPolicy = autoRoutedRepositoryPolicyContext(workflow, "routed-repo");

    assert.throws(
      () =>
        f.store.bindRequirementPolicyContext(
          f.workId,
          "a",
          "s",
          current.stateRevision,
          current.currentRequirementRevision,
          mismatchedPolicy,
          60,
        ),
      /DAG_PRIMARY_RESOURCE_MISMATCH/,
    );
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("auto-routed repository identity lets accepted no-change review complete without deadlock", async () => {
  const f = fixture();
  try {
    const execution = adapters(f.store, f.workId, "no_findings");
    const repositoryId = "pthread-auto-repo";
    const policyContextProvider = {
      resolve(_work: unknown, workflow: ReturnType<WorkOrchestrationStore["getWorkflow"]>) {
        return autoRoutedRepositoryPolicyContext(workflow, repositoryId);
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner(), 30_000, policyContextProvider),
      new WorkDagScheduler(f.store, execution.adapters),
    );

    await drive(runtime, f.workId);

    const work = f.store.getWorkInternal(f.workId);
    const snapshot = f.store.getRequirementSnapshot(f.workId, work.currentRequirementRevision);
    const context = f.store.getDagContext(f.workId);
    const stats = execution.stats();
    const revisions = f.store.listDagRevisions(f.workId);

    assert.equal(work.repositoryId, null);
    assert.equal(snapshot.policyContext?.repository?.repositoryId, repositoryId);
    assert.equal(context.primaryResource, "repo:" + repositoryId);
    assert.ok(context.resourceEnvironments?.["repo:" + repositoryId]);
    assert.equal(
      work.status,
      "completed",
      JSON.stringify({
        work,
        evaluation: f.store.evaluateDagCompletion(f.workId),
        revisions: revisions.map((revision) => ({
          revision: revision.revision,
          reasonCode: revision.reasonCode,
          nodes: revision.graph.nodes.map((node) => ({
            id: node.id,
            kind: node.kind,
            capability: node.capability,
            resource: node.resource,
            mutates: node.mutates,
          })),
        })),
      }),
    );
    assert.equal(revisions.length, 1);
    assert.equal(stats.reviewCalls, 1);
    assert.equal(stats.agentCalls, 0);
    assert.deepEqual(stats.verificationCalls, []);
    assert.deepEqual(stats.publicationCalls, []);
    assert.equal(stats.changeRequestCalls, 0);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("15273878: pthread review with no findings completes without mutation, verification or MR", async () => {
  const f = fixture();
  try {
    const execution = adapters(f.store, f.workId, "no_findings");
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, execution.adapters),
    );
    await drive(runtime, f.workId);

    const work = f.store.getWorkInternal(f.workId);
    const stats = execution.stats();
    const revisions = f.store.listDagRevisions(f.workId);
    const executions = f.store.listDagExecutions(f.workId);
    assert.equal(work.status, "completed");
    assert.equal(work.currentSubjectRevision, BASE_COMMIT);
    assert.equal(stats.reviewCalls, 1);
    assert.equal(stats.agentCalls, 0);
    assert.deepEqual(stats.verificationCalls, []);
    assert.deepEqual(stats.publicationCalls, []);
    assert.equal(stats.changeRequestCalls, 0);
    assert.equal(revisions.length, 1);
    assert.deepEqual(
      executions.map((item) => item.nodeId),
      ["review:r1:1"],
    );
    assert.equal(
      executions.every((item) => item.state === "succeeded"),
      true,
    );
    assert.equal(f.store.listDagArtifacts(f.workId).length, 0);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
