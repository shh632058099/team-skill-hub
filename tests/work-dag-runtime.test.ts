import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import type { WorkDagReplanPolicyEntry } from "../src/expert-platform/work-dag-runtime-policy.js";
import {
  WorkDagPlannerCoordinator,
  WorkDagScheduler,
  type WorkDagExecutorAdapter,
} from "../src/expert-platform/work-dag-engine.js";
import { WorkDagPlannerOutputError, WorkDagSeedPlanner } from "../src/expert-platform/work-dag-planners.js";
import type { DagGraph } from "../src/expert-platform/work-dag.js";
import { WorkDagRuntime } from "../src/expert-platform/work-dag-runtime-service.js";
import {
  genericDagPolicyContext,
  workDagPolicyContextDigest,
  type WorkDagPolicyContext,
} from "../src/expert-platform/work-dag-policy-context.js";

const TRUSTED_VERIFIER_IDENTITY = "team-skill-hub-worker@1|policy:0123456789abcdef";
const TRUSTED_EXPERT_IDENTITY = "team-skill-hub";

type TestEnvironmentBinding = {
  revision: number;
  imageRef: string;
  imageDigest: string;
  identity: string;
  workerId: string;
};

function evidenceEnvironmentFields(binding: TestEnvironmentBinding) {
  return {
    environmentRevision: binding.revision,
    environmentImageRef: binding.imageRef,
    environmentImageDigest: binding.imageDigest,
    environmentIdentity: binding.identity,
  };
}

function prepareRuntimeEnvironment(
  store: WorkOrchestrationStore,
  workItemId: string,
  workerId: string,
  now = Date.now(),
): { attemptId: string; binding: TestEnvironmentBinding } {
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
        expertId: "test-expert",
        deploymentId: "test-deployment",
        deploymentConfigVersion: 1,
        createdBy: "a",
      },
      now,
    );
  }
  const workspace = store.ensureWorkspace(workItemId, attempt.workAttemptId, { resourceKey: "workspace" });
  if (workspace.ownerWorkerId !== workerId) {
    store.assignWorkspaceOwner(workspace.workspaceId, workerId, "/srv/work/" + workspace.workspaceKey, now + 1);
  }
  const environment = store.bindWorkspaceExecutionEnvironmentBase(
    workspace.workspaceId,
    workerId,
    "team-skill-hub-test:1",
    "sha256:" + "1".repeat(64),
    now + 2,
  );
  const imageRef = environment.imageRef ?? environment.baseImageRef;
  const imageDigest = environment.imageDigest ?? environment.baseImageDigest;
  if (!imageRef || !imageDigest) throw new Error("TEST_EXECUTION_ENVIRONMENT_NOT_BOUND");
  return {
    attemptId: attempt.workAttemptId,
    binding: {
      revision: environment.revision,
      imageRef,
      imageDigest,
      identity: environment.identity ?? `workspace:${environment.workspaceKey}|rev:0|image:${imageDigest}`,
      workerId,
    },
  };
}

function markLegacyRuntimeWork(dir: string, workItemId: string): void {
  const db = new DatabaseSync(join(dir, "runtime.db"));
  try {
    db.prepare("UPDATE work_items SET orchestration_engine='legacy-single-node' WHERE work_item_id=?").run(workItemId);
  } finally {
    db.close();
  }
}

function fixture(
  requiredEvidence: string[],
  maxReplans = 10,
  replanPolicy: WorkDagReplanPolicyEntry[] = [
    "always_after_agent_turn",
    "on_failure",
    "on_review_rework",
    "on_user_update",
    "on_blocker_resolution",
    "manual",
  ],
  changeMode?: "readonly" | "code_change" | "conditional_code_change",
) {
  const dir = mkdtempSync(join(tmpdir(), "dag-runtime-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  const work = store.createOrReuseWork({
    principalId: "a",
    scope: "s",
    idempotencyKey: requiredEvidence.join(",") || "no-required-evidence",
    sourceType: "mcp",
    title: "t",
    description: "do work",
    workspaceMutationAuthorization:
      changeMode === "code_change" || changeMode === "conditional_code_change" ? "allowed" : "forbidden",
    policy: {
      requiredEvidence,
      reviewRequired: false,
      conditionalOnWorkspaceChange: changeMode === "conditional_code_change",
      publication: { required: false, approvalRequired: false },
      dagRuntimePolicy: {
        maxReplans,
        replanPolicy,
      },
    },
  });
  store.ensureRequirementSnapshot(work.workItemId);
  if (requiredEvidence.some((type) => type !== "expert_result")) {
    const current = store.getWorkInternal(work.workItemId);
    store.setCurrentSubjectRevision(work.workItemId, "a", "s", current.stateRevision, "workspace:initial", 56);
  }
  return { dir, store, workId: work.workItemId };
}

async function drive(runtime: WorkDagRuntime, workId: string, max = 20) {
  for (let i = 0; i < max; i++) {
    const changed = await runtime.reconcileWork(workId, "a", "s", 100 + i);
    if (!changed) break;
  }
}

test("DAG runtime processes every default post-cutover WorkItem without a Workflow catalog", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-runtime-cutover-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  try {
    const work = store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "dag-cutover-default-work",
      sourceType: "mcp",
      title: "inspect",
      description: "inspect the repository",
    });
    assert.equal(work.orchestrationEngine, "dynamic-dag");
    store.ensureRequirementSnapshot(work.workItemId);
    const runtime = new WorkDagRuntime(
      store,
      new WorkDagPlannerCoordinator(store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(store, []),
    );

    assert.equal(await runtime.reconcileWork(work.workItemId, "a", "s", 100), true);
    assert.equal(store.getWorkInternal(work.workItemId).currentDagRevision, 1);
    assert.equal(store.listDagRevisions(work.workItemId).length, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function completeRuntimeAttempt(store: WorkOrchestrationStore, workId: string, now: number) {
  let attempt = store.getActiveAttempt(workId);
  if (!attempt) {
    const current = store.getWorkInternal(workId);
    attempt = store.createWorkAttempt(
      workId,
      "a",
      "s",
      current.stateRevision,
      {
        reason: "initial",
        expertId: "test-expert",
        deploymentId: "test-deployment",
        deploymentConfigVersion: 1,
        createdBy: "a",
      },
      now,
    );
  }
  const current = store.getWorkInternal(workId);
  store.finishWorkAttempt(
    workId,
    attempt.workAttemptId,
    "a",
    "s",
    current.stateRevision,
    "succeeded",
    "running",
    now + 1,
  );
}

test("runtime plans, executes and completes from durable requirements", async () => {
  const f = fixture(["expert_result"]);
  try {
    const adapter: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        completeRuntimeAttempt(f.store, f.workId, 100);
        return {
          status: "succeeded",
          evidence: [
            { type: "expert_result", passed: true, subjectRevision: null, verifierIdentity: TRUSTED_EXPERT_IDENTITY },
          ],
        };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, [adapter]),
    );
    await drive(runtime, f.workId);
    assert.equal(f.store.getWorkInternal(f.workId).status, "completed");
    assert.equal(f.store.listDagRevisions(f.workId).length, 1);
    assert.equal(f.store.listDagExecutions(f.workId)[0]?.state, "succeeded");
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("542174bb: build failure triggers repair, then build and unit tests pass on the changed subject", async () => {
  const f = fixture(["build", "unit_test"]);
  try {
    const verificationCalls: string[] = [];
    const verifiedSubjects: string[] = [];
    const verification: WorkDagExecutorAdapter = {
      kind: "verification",
      async execute(context) {
        verificationCalls.push(context.node.capability);
        const environment = prepareRuntimeEnvironment(f.store, f.workId, "worker");
        const subjectRevision = f.store.getWorkInternal(f.workId).currentSubjectRevision ?? "missing";
        verifiedSubjects.push(subjectRevision);
        const passed =
          context.node.capability !== "build" || verificationCalls.filter((item) => item === "build").length > 1;
        return {
          status: passed ? "succeeded" : "failed",
          ...(passed ? {} : { summary: "BUILD_FAILED" }),
          executionEnvironment: environment.binding,
          evidence: [
            {
              type: context.node.capability,
              passed,
              subjectRevision,
              resourceIdentity: "workspace",
              verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
              ...evidenceEnvironmentFields(environment.binding),
            },
          ],
        };
      },
    };
    const agent: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        const environment = prepareRuntimeEnvironment(f.store, f.workId, "worker");
        const current = f.store.getWorkInternal(f.workId);
        f.store.setCurrentSubjectRevision(f.workId, "a", "s", current.stateRevision, "workspace:after-repair", 160);
        return {
          status: "succeeded",
          executionEnvironment: environment.binding,
          facts: [
            { key: "agent.completed", value: true },
            { key: "workspace.changed", value: true },
          ],
        };
      },
    };
    const policyContextProvider = {
      resolve(_work: unknown, persistedContext: WorkDagPolicyContext | null) {
        assert.ok(persistedContext);
        const base = persistedContext;
        const policyContextWithoutDigest = {
          ...base,
          deployment: {
            deploymentId: "test-deployment",
            configVersion: 1,
            expertId: "test-expert",
            runtimeProfile: "test",
            digest: "test-deployment@1",
          },
        };
        return {
          ...policyContextWithoutDigest,
          digest: workDagPolicyContextDigest(policyContextWithoutDigest),
        };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner(), 30_000, policyContextProvider),
      new WorkDagScheduler(f.store, [agent, verification]),
    );
    await drive(runtime, f.workId);
    const activeAttempt = f.store.getActiveAttempt(f.workId);
    if (activeAttempt) {
      const activeWork = f.store.getWorkInternal(f.workId);
      f.store.finishWorkAttempt(
        f.workId,
        activeAttempt.workAttemptId,
        "a",
        "s",
        activeWork.stateRevision,
        "succeeded",
        "running",
        200,
      );
    }
    await drive(runtime, f.workId);
    const finalWork = f.store.getWorkInternal(f.workId);
    assert.equal(finalWork.status, "completed");
    assert.equal(finalWork.currentSubjectRevision, "workspace:after-repair");
    assert.deepEqual(verificationCalls, ["build", "build", "unit_test"]);
    assert.deepEqual(verifiedSubjects, ["workspace:initial", "workspace:after-repair", "workspace:after-repair"]);
    assert.equal(f.store.listAttempts(f.workId).length, 1, JSON.stringify(f.store.listAttempts(f.workId)));
    assert.ok(f.store.listDagRevisions(f.workId).length >= 3);
    assert.ok(
      f.store
        .listDagDecisions(f.workId)
        .some((item) => item.reasonCode === "verification_failure" && item.action === "plan.accepted"),
    );
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("accepted failure-conditioned branch runs before generic failure replanning", async () => {
  const f = fixture(["unit_test"], 5, ["manual"]);
  try {
    const input = f.store.getDagPlannerInput(f.workId);
    const graph: DagGraph = {
      nodes: [
        {
          id: "verify",
          kind: "verification",
          capability: "unit_test",
          subject: "workspace:initial",
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
        {
          id: "repair",
          kind: "agent",
          capability: "repair",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [
        {
          from: "verify",
          to: "repair",
          predicate: { kind: "node_result", nodeId: "verify", state: "failed" },
        },
      ],
    };
    const proposal = f.store.submitDagProposal(
      {
        workItemId: f.workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "test",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph,
      },
      100,
    );
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));

    let repairCalls = 0;
    const verification: WorkDagExecutorAdapter = {
      kind: "verification",
      capability: "unit_test",
      async execute() {
        const environment = prepareRuntimeEnvironment(f.store, f.workId, "worker");
        return {
          status: "failed",
          summary: "test failed",
          executionEnvironment: environment.binding,
          evidence: [
            {
              type: "unit_test",
              passed: false,
              subjectRevision: "workspace:initial",
              verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
              ...evidenceEnvironmentFields(environment.binding),
            },
          ],
        };
      },
    };
    const repair: WorkDagExecutorAdapter = {
      kind: "agent",
      capability: "repair",
      async execute() {
        repairCalls++;
        const environment = prepareRuntimeEnvironment(f.store, f.workId, "worker");
        return { status: "succeeded", summary: "repair ran", executionEnvironment: environment.binding };
      },
    };
    const planner = {
      identity: "unexpected",
      version: "1",
      async propose() {
        throw new Error("SHOULD_NOT_REPLAN");
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, planner),
      new WorkDagScheduler(f.store, [verification, repair]),
    );

    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 101), true);
    assert.deepEqual(f.store.evaluateDagCompletion(f.workId).readyNodeIds, ["repair"]);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 102), true);
    assert.equal(repairCalls, 1);
    assert.notEqual(f.store.getWorkInternal(f.workId).blockedReason, "DAG_REPLAN_NOT_ALLOWED");
    assert.equal(
      f.store.listDagExecutions(f.workId).find((execution) => execution.nodeId === "repair")?.state,
      "succeeded",
    );
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("failure-conditioned successor is preferred over an unrelated ready node", async () => {
  const f = fixture(["unit_test"], 5, ["manual"]);
  try {
    const input = f.store.getDagPlannerInput(f.workId);
    const graph: DagGraph = {
      nodes: [
        {
          id: "verify",
          kind: "verification",
          capability: "unit_test",
          subject: "workspace:initial",
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
        {
          id: "unrelated",
          kind: "agent",
          capability: "unrelated",
          subject: null,
          resource: "other",
          mutates: false,
          requirements: [],
        },
        {
          id: "repair",
          kind: "agent",
          capability: "repair",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [
        {
          from: "verify",
          to: "repair",
          predicate: { kind: "node_result", nodeId: "verify", state: "failed" },
        },
      ],
    };
    const proposal = f.store.submitDagProposal({
      workItemId: f.workId,
      principalId: "a",
      scope: "s",
      expectedWorkRevision: input.frozen.workRevision,
      expectedDagRevision: 0,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "test",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "initial",
      graph,
    });
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));

    let repairCalls = 0;
    let unrelatedCalls = 0;
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, {
        identity: "unexpected",
        version: "1",
        async propose() {
          throw new Error("SHOULD_NOT_REPLAN");
        },
      }),
      new WorkDagScheduler(f.store, [
        {
          kind: "verification",
          capability: "unit_test",
          async execute() {
            const environment = prepareRuntimeEnvironment(f.store, f.workId, "worker");
            return {
              status: "failed",
              summary: "test failed",
              executionEnvironment: environment.binding,
              evidence: [
                {
                  type: "unit_test",
                  passed: false,
                  subjectRevision: "workspace:initial",
                  verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
                  ...evidenceEnvironmentFields(environment.binding),
                },
              ],
            };
          },
        },
        {
          kind: "agent",
          capability: "unrelated",
          async execute() {
            unrelatedCalls++;
            return { status: "succeeded" };
          },
        },
        {
          kind: "agent",
          capability: "repair",
          async execute() {
            repairCalls++;
            const environment = prepareRuntimeEnvironment(f.store, f.workId, "worker");
            return { status: "succeeded", executionEnvironment: environment.binding };
          },
        },
      ]),
    );

    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 101), true);
    assert.deepEqual(f.store.evaluateDagCompletion(f.workId).readyNodeIds, ["unrelated", "repair"]);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 102), true);
    assert.equal(repairCalls, 1);
    assert.equal(unrelatedCalls, 0);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("executor failure is handled before an unrelated ready node", async () => {
  const f = fixture(["expert_result"]);
  try {
    const input = f.store.getDagPlannerInput(f.workId);
    const graph: DagGraph = {
      nodes: [
        {
          id: "crash",
          kind: "agent",
          capability: "crash",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
        {
          id: "unrelated",
          kind: "agent",
          capability: "unrelated",
          subject: null,
          resource: "other",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    assert.equal(
      f.store.submitDagProposal({
        workItemId: f.workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "test",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph,
      }).status,
      "accepted",
    );

    let unrelatedCalls = 0;
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, [
        {
          kind: "agent",
          capability: "crash",
          async execute() {
            return { status: "failed", summary: "EXECUTOR_CRASH" };
          },
        },
        {
          kind: "agent",
          capability: "unrelated",
          async execute() {
            unrelatedCalls++;
            return { status: "succeeded" };
          },
        },
      ]),
    );

    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 101), true);
    assert.equal(
      f.store.listDagExecutions(f.workId).find((execution) => execution.nodeId === "crash")?.state,
      "failed",
    );
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 102), true);
    assert.equal(unrelatedCalls, 0);
    assert.ok(
      f.store
        .listDagExecutions(f.workId)
        .some(
          (execution) => execution.nodeId === "crash" && execution.generation === 2 && execution.state === "pending",
        ),
    );
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("agent executor failure retries the same logical node generation before replanning", async () => {
  const f = fixture(["expert_result"]);
  try {
    let calls = 0;
    const adapter: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        calls++;
        return calls === 1
          ? { status: "failed", summary: "EXECUTOR_CRASH" }
          : {
              status: "succeeded",
              evidence: [
                {
                  type: "expert_result",
                  passed: true,
                  subjectRevision: null,
                  verifierIdentity: TRUSTED_EXPERT_IDENTITY,
                },
              ],
            };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, [adapter]),
    );
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 100), true);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 101), true);
    const revisionAfterFailure = f.store.getWorkInternal(f.workId).currentDagRevision;
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 102), true);
    let executions = f.store.listDagExecutions(f.workId);
    assert.deepEqual(
      executions.map((item) => [item.nodeId, item.generation, item.state]),
      [
        [executions[0]!.nodeId, 1, "failed"],
        [executions[0]!.nodeId, 2, "pending"],
      ],
    );
    assert.equal(f.store.getWorkInternal(f.workId).currentDagRevision, revisionAfterFailure);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 103), true);
    executions = f.store.listDagExecutions(f.workId);
    assert.equal(executions.at(-1)?.state, "succeeded");
    assert.equal(calls, 2);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("transient model failure uses durable backoff before retrying the same agent node", async () => {
  const f = fixture(["expert_result"]);
  try {
    let calls = 0;
    const adapter: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        calls++;
        return calls === 1
          ? { status: "failed", summary: "MODEL_REQUEST_FAILED" }
          : {
              status: "succeeded",
              evidence: [
                {
                  type: "expert_result",
                  passed: true,
                  subjectRevision: null,
                  verifierIdentity: TRUSTED_EXPERT_IDENTITY,
                },
              ],
            };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, [adapter]),
    );

    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 100), true);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 101), true);
    const failed = f.store.listDagExecutions(f.workId).at(-1)!;
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", failed.finishedAt! + 4_999), false);
    assert.equal(f.store.listDagExecutions(f.workId).length, 1);

    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", failed.finishedAt! + 5_000), true);
    let executions = f.store.listDagExecutions(f.workId);
    assert.deepEqual(
      executions.map((item) => [item.generation, item.state]),
      [
        [1, "failed"],
        [2, "pending"],
      ],
    );
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", failed.finishedAt! + 5_001), true);
    executions = f.store.listDagExecutions(f.workId);
    assert.equal(executions.at(-1)?.state, "succeeded");
    assert.equal(calls, 2);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("executor hard timeout blocks immediately instead of blindly retrying the agent node", async () => {
  const f = fixture(["expert_result"]);
  try {
    let calls = 0;
    const adapter: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        calls++;
        return { status: "failed", summary: "EXECUTOR_TIMEOUT" };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, [adapter]),
    );

    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 100), true);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 101), true);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 102), true);

    const work = f.store.getWorkInternal(f.workId);
    assert.equal(work.status, "blocked");
    assert.equal(work.blockedReason, "DAG_EXECUTOR_TIMEOUT");
    assert.match(work.blockedContext ?? "", /EXECUTOR_TIMEOUT/);
    assert.equal(calls, 1);
    assert.equal(f.store.listDagExecutions(f.workId).length, 1);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("review executor failure blocks after retry exhaustion instead of being replanned as review findings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-review-executor-failure-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  try {
    const work = store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "review-executor-failure",
      sourceType: "mcp",
      title: "review first",
      description: "review first; fix only real review findings",
      workspaceMutationAuthorization: "allowed",
      requirements: [
        {
          id: "user:initial-review",
          source: "user",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "review.accepted", equals: true },
        },
      ],
      policy: {
        requiredEvidence: ["build", "unit_test"],
        reviewRequired: true,
        conditionalOnWorkspaceChange: true,
        publication: { required: false, approvalRequired: false },
        dagRuntimePolicy: { maxReplans: 10, replanPolicy: ["on_failure", "on_review_rework"] },
      },
    });
    store.ensureRequirementSnapshot(work.workItemId);
    let currentWork = store.getWorkInternal(work.workItemId);
    const basePolicyContext = genericDagPolicyContext({
      workspaceMutationAuthorization: currentWork.workspaceMutationAuthorization,
      lifecyclePolicy: currentWork.lifecyclePolicy,
      dagRuntimePolicy: currentWork.dagRuntimePolicy,
    });
    const policyContextWithoutDigest = {
      ...basePolicyContext,
      deployment: {
        deploymentId: "review-deployment",
        configVersion: 1,
        expertId: "reviewer",
        runtimeProfile: "codex-readonly",
        digest: "review-deployment@1",
      },
    };
    const policyContext = {
      ...policyContextWithoutDigest,
      digest: workDagPolicyContextDigest(policyContextWithoutDigest),
    };
    store.bindRequirementPolicyContext(
      work.workItemId,
      "a",
      "s",
      currentWork.stateRevision,
      currentWork.currentRequirementRevision,
      policyContext,
      80,
    );
    currentWork = store.getWorkInternal(work.workItemId);
    const activeAttempt = store.createWorkAttempt(
      work.workItemId,
      "a",
      "s",
      currentWork.stateRevision,
      {
        reason: "initial",
        expertId: "reviewer",
        deploymentId: "review-deployment",
        deploymentConfigVersion: 1,
      },
      90,
    );
    assert.equal(store.getActiveAttempt(work.workItemId)?.workAttemptId, activeAttempt.workAttemptId);
    let calls = 0;
    const review: WorkDagExecutorAdapter = {
      kind: "review",
      async execute() {
        calls++;
        return { status: "failed", summary: "EXECUTION_FAILED" };
      },
    };
    const policyProvider = { resolve: () => policyContext };
    const runtime = new WorkDagRuntime(
      store,
      new WorkDagPlannerCoordinator(store, new WorkDagSeedPlanner(), 30_000, policyProvider),
      new WorkDagScheduler(store, [review]),
    );
    for (let i = 0; i < 8; i++) {
      await runtime.reconcileWork(work.workItemId, "a", "s", 100 + i);
      if (store.getWorkInternal(work.workItemId).status === "blocked") break;
    }
    const current = store.getWorkInternal(work.workItemId);
    assert.equal(calls, 3);
    assert.equal(current.status, "blocked");
    assert.equal(current.blockedReason, "DAG_EXECUTOR_FAILED");
    assert.equal(current.currentDagRevision, 1);
    assert.equal(current.activeWorkAttemptId, null);
    assert.equal(store.getActiveAttempt(work.workItemId), null);
    assert.equal(store.listAttempts(work.workItemId).at(-1)?.status, "failed");
    assert.equal(store.listDagRevisions(work.workItemId).length, 1);
    assert.equal(store.listDagProposals(work.workItemId).length, 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("b46e9c5d: deterministic workspace permission failure blocks once without retrying or duplicating its attempt", async () => {
  const f = fixture(["expert_result"]);
  try {
    let calls = 0;
    const adapter: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        calls++;
        prepareRuntimeEnvironment(f.store, f.workId, "worker");
        return { status: "failed", summary: "WORKER_CHECKOUT_PERMISSION_NOT_SHARED" };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, [adapter]),
    );

    await drive(runtime, f.workId, 10);
    const work = f.store.getWorkInternal(f.workId);
    assert.equal(work.status, "blocked");
    assert.equal(work.blockedReason, "WORKER_CHECKOUT_PERMISSION_NOT_SHARED");
    assert.match(work.blockedContext ?? "", /WORKER_CHECKOUT_PERMISSION_NOT_SHARED/);
    assert.equal(calls, 1);
    assert.equal(f.store.listDagExecutions(f.workId).length, 1);
    assert.equal(f.store.listAttempts(f.workId).length, 1);
    assert.equal(f.store.getActiveAttempt(f.workId), null);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("3838fdce: malformed agent outcome marker blocks without success or blind retry and preserves workspace subject", async () => {
  const f = fixture(["expert_result"]);
  try {
    let calls = 0;
    const adapter: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        calls++;
        const environment = prepareRuntimeEnvironment(f.store, f.workId, "worker");
        const current = f.store.getWorkInternal(f.workId);
        f.store.setCurrentSubjectRevision(
          f.workId,
          "a",
          "s",
          current.stateRevision,
          "workspace:partial-after-protocol-error",
          150,
        );
        return {
          status: "failed",
          summary: "AGENT_OUTCOME_PROTOCOL_INVALID: missing terminal outcome marker",
          executionEnvironment: environment.binding,
        };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, [adapter]),
    );

    await drive(runtime, f.workId, 10);
    const work = f.store.getWorkInternal(f.workId);
    const executions = f.store.listDagExecutions(f.workId);
    assert.equal(work.status, "blocked");
    assert.equal(work.currentSubjectRevision, "workspace:partial-after-protocol-error");
    assert.match(work.blockedContext ?? "", /AGENT_OUTCOME_PROTOCOL_INVALID/);
    assert.equal(calls, 1);
    assert.equal(executions.length, 1);
    assert.equal(executions[0]?.state, "failed");
    assert.equal(
      f.store.listDagFacts(f.workId).some((fact) => fact.key === "agent.completed"),
      false,
    );
    assert.equal(f.store.listAttempts(f.workId).length, 1);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

for (const deliveryFailure of [
  { kind: "publication" as const, capability: "prepare", code: "PUBLICATION_ARTIFACT_IDENTITY_MISMATCH" },
  { kind: "change_request" as const, capability: "create", code: "CHANGE_REQUEST_ARTIFACT_IDENTITY_MISMATCH" },
]) {
  test(deliveryFailure.code + " blocks once instead of replanning an identical delivery graph", async () => {
    const f = fixture([], 5, ["on_failure"]);
    try {
      let current = f.store.getWorkInternal(f.workId);
      f.store.setCurrentSubjectRevision(f.workId, "a", "s", current.stateRevision, "workspace:" + "a".repeat(64), 70);
      current = f.store.getWorkInternal(f.workId);
      const input = f.store.getDagPlannerInput(f.workId);
      const deliveryNode: DagGraph["nodes"][number] = {
        id: "delivery",
        kind: deliveryFailure.kind,
        capability: deliveryFailure.capability,
        subject: current.currentSubjectRevision,
        resource: "workspace",
        mutates: false,
        requirements: [],
      };
      const graph: DagGraph =
        deliveryFailure.kind === "change_request"
          ? {
              nodes: [
                {
                  id: "publication-prepare-history",
                  kind: "publication",
                  capability: "prepare",
                  subject: current.currentSubjectRevision,
                  resource: "workspace",
                  mutates: false,
                  requirements: [],
                },
                {
                  id: "publication-push-history",
                  kind: "publication",
                  capability: "push",
                  subject: current.currentSubjectRevision,
                  resource: "workspace",
                  mutates: false,
                  requirements: [],
                },
                deliveryNode,
              ],
              edges: [
                { from: "publication-prepare-history", to: "publication-push-history" },
                { from: "publication-push-history", to: "delivery" },
              ],
            }
          : { nodes: [deliveryNode], edges: [] };
      const proposal = f.store.submitDagProposal(
        {
          workItemId: f.workId,
          principalId: "a",
          scope: "s",
          expectedWorkRevision: input.frozen.workRevision,
          expectedDagRevision: 0,
          expectedRequirementRevision: input.frozen.requirementRevision,
          plannerIdentity: "initial-test",
          plannerVersion: "1",
          plannerInputDigest: input.digest,
          reasonCode: "initial",
          graph,
        },
        80,
      );
      assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));
      if (deliveryFailure.kind === "change_request") {
        for (const nodeId of ["publication-prepare-history", "publication-push-history"]) {
          let historical = f.store.claimDagNode(
            f.workId,
            "a",
            "s",
            nodeId,
            "history",
            f.store.getWorkInternal(f.workId).stateRevision,
            1,
            80,
            1_000,
          );
          historical = f.store.startDagNodeExecution(historical.nodeExecutionId, "history", historical.fence, 80);
          f.store.reconcileDagNodeResult(
            historical.nodeExecutionId,
            "history",
            historical.fence,
            { status: "succeeded" },
            80,
          );
        }
      }

      let calls = 0;
      const adapter: WorkDagExecutorAdapter = {
        kind: deliveryFailure.kind,
        capability: deliveryFailure.capability,
        async execute() {
          calls++;
          return { status: "failed", summary: deliveryFailure.code };
        },
      };
      const planner = {
        identity: "must-not-replan",
        version: "1",
        async propose() {
          throw new Error("SHOULD_NOT_REPLAN");
        },
      };
      const runtime = new WorkDagRuntime(
        f.store,
        new WorkDagPlannerCoordinator(f.store, planner),
        new WorkDagScheduler(f.store, [adapter]),
      );

      assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 81), true);
      assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 82), true);

      const work = f.store.getWorkInternal(f.workId);
      assert.equal(work.status, "blocked");
      assert.equal(work.blockedReason, "DAG_EXECUTOR_FAILED");
      assert.match(work.blockedContext ?? "", new RegExp(deliveryFailure.code));
      assert.equal(calls, 1);
      assert.equal(f.store.listDagRevisions(f.workId).length, 1);
      assert.equal(f.store.listDagProposals(f.workId).length, 1);
    } finally {
      f.store.close();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
}

test("deterministic publication stale failure blocks once instead of consuming re-plan budget", async () => {
  const f = fixture(["expert_result"]);
  try {
    let calls = 0;
    const adapter: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        calls++;
        return { status: "failed", summary: "PUBLICATION_SOURCE_STALE" };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, [adapter]),
    );
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 100), true);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 101), true);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 102), true);

    const work = f.store.getWorkInternal(f.workId);
    assert.equal(work.status, "blocked");
    assert.equal(work.blockedReason, "DAG_EXECUTOR_FAILED");
    assert.match(work.blockedContext ?? "", /PUBLICATION_SOURCE_STALE/);
    assert.equal(calls, 1);
    assert.equal(f.store.listDagRevisions(f.workId).length, 1);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("deterministic expert routing failure blocks once instead of burning retry and re-plan budgets", async () => {
  const f = fixture(["expert_result"]);
  try {
    let calls = 0;
    const adapter: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        calls++;
        return { status: "failed", summary: "EXPERT_UNAVAILABLE" };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, [adapter]),
    );
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 100), true);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 101), true);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 102), true);

    const work = f.store.getWorkInternal(f.workId);
    assert.equal(work.status, "blocked");
    assert.equal(work.blockedReason, "DAG_EXECUTOR_UNAVAILABLE");
    assert.match(work.blockedContext ?? "", /EXPERT_UNAVAILABLE/);
    assert.equal(calls, 1);
    assert.equal(f.store.listDagExecutions(f.workId).length, 1);
    assert.equal(f.store.listDagRevisions(f.workId).length, 1);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("d9af61b2: AGENT_BLOCKED:REMOTE_ACCESS refusal blocks immediately and never satisfies agent.completed", async () => {
  const f = fixture(["expert_result"]);
  try {
    let calls = 0;
    const adapter: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        calls++;
        return {
          status: "failed",
          summary: "AGENT_BLOCKED:REMOTE_ACCESS\nRemote repository access is unavailable.",
        };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, [adapter]),
    );
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 100), true);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 101), true);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 102), true);

    const work = f.store.getWorkInternal(f.workId);
    assert.equal(work.status, "blocked");
    assert.equal(work.blockedReason, "DAG_AGENT_BLOCKED");
    assert.match(work.blockedContext ?? "", /REMOTE_ACCESS/);
    assert.equal(calls, 1);
    assert.equal(f.store.listDagExecutions(f.workId).length, 1);
    assert.equal(
      f.store.listDagFacts(f.workId).some((fact) => fact.key === "agent.completed"),
      false,
    );
    assert.equal(
      f.store.listDagEvidence(f.workId).some((item) => item.type === "expert_result"),
      false,
    );
    assert.equal(f.store.listDagArtifacts(f.workId).length, 0);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("requirement update waits for an in-flight node instead of attempting to supersede it", async () => {
  const f = fixture(["expert_result"]);
  try {
    const adapter: WorkDagExecutorAdapter = {
      kind: "agent",
      correlationRef(ctx) {
        return "external:" + ctx.execution.idempotencyKey;
      },
      async execute(ctx) {
        return { kind: "deferred", externalRef: "external:" + ctx.execution.idempotencyKey };
      },
      async reconcile() {
        return null;
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, [adapter]),
    );
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 100), true);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 101), true);
    assert.equal(f.store.listDagExecutions(f.workId)[0]?.state, "running");
    let work = f.store.getWorkInternal(f.workId);
    const snapshot = f.store.getRequirementSnapshot(f.workId, work.currentRequirementRevision);
    f.store.updateRequirementSnapshot(
      f.workId,
      "a",
      "s",
      work.stateRevision,
      snapshot.revision,
      [
        {
          id: "user:ctest",
          source: "user",
          strength: "required",
          condition: { kind: "always" },
          satisfaction: { kind: "evidence", type: "ctest" },
        },
      ],
      "test",
      102,
    );
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 103), false);
    work = f.store.getWorkInternal(f.workId);
    assert.notEqual(work.status, "blocked");
    assert.equal(work.currentDagRevision, 1);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("requirement-update noop replan is consumed instead of repeating on every reconcile", async () => {
  const f = fixture(["expert_result"], 10, ["on_user_update"]);
  try {
    const input = f.store.getDagPlannerInput(f.workId);
    const graph: DagGraph = {
      nodes: [
        {
          id: "agent",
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
    f.store.submitDagProposal(
      {
        workItemId: f.workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "bootstrap",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph,
      },
      100,
    );

    const agent: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        return {
          status: "succeeded",
          evidence: [
            { type: "expert_result", passed: true, subjectRevision: null, verifierIdentity: TRUSTED_EXPERT_IDENTITY },
          ],
        };
      },
    };
    const reasons: string[] = [];
    const planner = {
      identity: "test",
      version: "1",
      async propose(_input: unknown, reason: string) {
        reasons.push(reason);
        return graph;
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, planner),
      new WorkDagScheduler(f.store, [agent]),
    );

    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 101), true);
    let work = f.store.getWorkInternal(f.workId);
    const snapshot = f.store.getRequirementSnapshot(f.workId, work.currentRequirementRevision);
    f.store.updateRequirementSnapshot(
      f.workId,
      "a",
      "s",
      work.stateRevision,
      snapshot.revision,
      [
        {
          id: "user:preference",
          source: "user",
          strength: "preferred",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "preference.noted", equals: true },
        },
      ],
      "test",
      110,
    );

    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 120), true);
    assert.deepEqual(reasons, ["user_update"]);
    assert.equal(f.store.listDagProposals(f.workId).at(-1)?.status, "noop");

    work = f.store.getWorkInternal(f.workId);
    const secondSnapshot = f.store.getRequirementSnapshot(f.workId, work.currentRequirementRevision);
    f.store.updateRequirementSnapshot(
      f.workId,
      "a",
      "s",
      work.stateRevision,
      secondSnapshot.revision,
      [
        ...secondSnapshot.requirements,
        {
          id: "user:second-preference",
          source: "user",
          strength: "preferred",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "second.preference.noted", equals: true },
        },
      ],
      "test",
      122,
    );

    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 123), true);
    assert.deepEqual(reasons, ["user_update", "user_update"]);
    assert.equal(f.store.listDagProposals(f.workId).at(-1)?.status, "noop");
    assert.equal(f.store.getWorkInternal(f.workId).currentDagRevision, 1);

    await runtime.reconcileWork(f.workId, "a", "s", 124);
    assert.deepEqual(reasons, ["user_update", "user_update"]);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("execution-contract drift survives process restart, retires the active Attempt and accepts a new policy revision", async () => {
  const f = fixture(["expert_result"], 10, ["on_user_update"]);
  let restartedStore: WorkOrchestrationStore | null = null;
  try {
    const graph: DagGraph = {
      nodes: [
        {
          id: "agent",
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
    const initial = f.store.getDagPlannerInput(f.workId);
    const accepted = f.store.submitDagProposal(
      {
        workItemId: f.workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: initial.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: initial.frozen.requirementRevision,
        plannerIdentity: "bootstrap",
        plannerVersion: "1",
        plannerInputDigest: initial.digest,
        reasonCode: "initial",
        graph,
      },
      100,
    );
    assert.equal(accepted.status, "accepted");
    const originalPolicyRevision = f.store.getDagRevision(f.workId, 1).policyRevision;

    let work = f.store.getWorkInternal(f.workId);
    const oldAttempt = f.store.createWorkAttempt(
      f.workId,
      "a",
      "s",
      work.stateRevision,
      {
        reason: "initial",
        expertId: "legacy-expert",
        deploymentId: "legacy-deployment",
        deploymentConfigVersion: 1,
      },
      101,
    );
    work = f.store.getWorkInternal(f.workId);
    const snapshot = f.store.getRequirementSnapshot(f.workId, work.currentRequirementRevision);
    f.store.updateRequirementSnapshot(
      f.workId,
      "a",
      "s",
      work.stateRevision,
      snapshot.revision,
      [
        ...snapshot.requirements,
        {
          id: "user:new-contract",
          source: "user",
          strength: "preferred",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "new.contract", equals: true },
        },
      ],
      "test",
      102,
    );

    const pinnedPolicyContextDigest = f.store.getRequirementSnapshot(
      f.workId,
      f.store.getWorkInternal(f.workId).currentRequirementRevision,
    ).policyContextDigest;
    f.store.close();
    restartedStore = new WorkOrchestrationStore(join(f.dir, "runtime.db"));
    const persistedWork = restartedStore.getWorkInternal(f.workId);
    assert.equal(
      restartedStore.getRequirementSnapshot(f.workId, persistedWork.currentRequirementRevision).policyContextDigest,
      pinnedPolicyContextDigest,
    );

    const planner = {
      identity: "test",
      version: "1",
      async propose() {
        return graph;
      },
    };
    const policyProvider = {
      resolve(
        _currentWork: ReturnType<WorkOrchestrationStore["getWorkInternal"]>,
        persistedContext: WorkDagPolicyContext | null,
      ) {
        assert.ok(persistedContext);
        const base = persistedContext;
        const policyContextWithoutDigest = {
          ...base,
          deployment: {
            deploymentId: "new-deployment",
            configVersion: 2,
            expertId: "new-expert",
            runtimeProfile: "codex-readonly",
            digest: "new-deployment@2",
          },
        };
        return {
          ...policyContextWithoutDigest,
          digest: workDagPolicyContextDigest(policyContextWithoutDigest),
        };
      },
    };
    const runtime = new WorkDagRuntime(
      restartedStore,
      new WorkDagPlannerCoordinator(restartedStore, planner, 30_000, policyProvider),
      new WorkDagScheduler(restartedStore, []),
    );

    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 110), true);
    work = restartedStore.getWorkInternal(f.workId);
    assert.equal(work.status, "queued");
    assert.equal(work.activeWorkAttemptId, null);
    assert.equal(restartedStore.getWorkAttempt(oldAttempt.workAttemptId).status, "cancelled");
    assert.ok(restartedStore.listDagProposals(f.workId).at(-1)?.decisionCodes.includes("PLAN_POLICY_CONTEXT_DRIFT"));

    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 120), true);
    work = restartedStore.getWorkInternal(f.workId);
    assert.equal(work.currentDagRevision, 2);
    assert.notEqual(restartedStore.getDagRevision(f.workId, 2).policyRevision, originalPolicyRevision);
    assert.equal(restartedStore.listDagProposals(f.workId).at(-1)?.status, "accepted");
    assert.equal(
      restartedStore.getRequirementSnapshot(f.workId, work.currentRequirementRevision).policyContext?.deployment
        ?.deploymentId,
      "new-deployment",
    );
  } finally {
    if (restartedStore) restartedStore.close();
    else f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("blocker resolution triggers one bounded re-plan and a noop proposal consumes the signal", async () => {
  const f = fixture(["expert_result"]);
  try {
    const initial = f.store.getDagPlannerInput(f.workId);
    const graph = {
      nodes: [
        {
          id: "agent",
          kind: "agent" as const,
          capability: "analysis",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    f.store.submitDagProposal(
      {
        workItemId: f.workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: initial.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: initial.frozen.requirementRevision,
        plannerIdentity: "bootstrap",
        plannerVersion: "1",
        plannerInputDigest: initial.digest,
        reasonCode: "initial",
        graph,
      },
      100,
    );
    let work = f.store.getWorkInternal(f.workId);
    f.store.blockWork(f.workId, "a", "s", work.stateRevision, "EXTERNAL_BLOCKER", "waiting", 110, {
      resumeCondition: "manual",
      blockedByType: "external",
    });
    work = f.store.getWorkInternal(f.workId);
    f.store.resumeBlockedWork(f.workId, "a", "s", work.stateRevision, "queued", 120);

    const reasons: string[] = [];
    const planner: any = {
      identity: "test",
      version: "1",
      async propose(_input: any, reason: string) {
        reasons.push(reason);
        return graph;
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, planner),
      new WorkDagScheduler(f.store, []),
    );
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 130), true);
    assert.deepEqual(reasons, ["blocker_resolution"]);
    assert.equal(f.store.listDagProposals(f.workId).at(-1)?.status, "noop");

    await runtime.reconcileWork(f.workId, "a", "s", 140);
    assert.deepEqual(reasons, ["blocker_resolution"]);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("resume continues the accepted plan when blocker-resolution replanning is disabled", async () => {
  const f = fixture(["expert_result"], 10, ["always_after_agent_turn", "on_failure", "on_user_update", "manual"]);
  try {
    const input = f.store.getDagPlannerInput(f.workId);
    const graph = {
      nodes: [
        {
          id: "agent",
          kind: "agent" as const,
          capability: "analysis",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    f.store.submitDagProposal(
      {
        workItemId: f.workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "bootstrap",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph,
      },
      100,
    );
    let work = f.store.getWorkInternal(f.workId);
    f.store.blockWork(f.workId, "a", "s", work.stateRevision, "EXTERNAL_BLOCKER", "waiting", 110, {
      resumeCondition: "manual",
      blockedByType: "external",
    });
    work = f.store.getWorkInternal(f.workId);
    f.store.resumeBlockedWork(f.workId, "a", "s", work.stateRevision, "queued", 120);

    const reasons: string[] = [];
    const planner: any = {
      identity: "test",
      version: "1",
      async propose(_input: unknown, reason: string) {
        reasons.push(reason);
        return graph;
      },
    };
    let calls = 0;
    const adapter: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        calls++;
        return {
          status: "succeeded",
          evidence: [
            {
              type: "expert_result",
              passed: true,
              subjectRevision: null,
              verifierIdentity: TRUSTED_EXPERT_IDENTITY,
            },
          ],
        };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, planner),
      new WorkDagScheduler(f.store, [adapter]),
    );
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 130), true);
    assert.equal(calls, 1);
    assert.deepEqual(reasons, []);
    assert.notEqual(f.store.getWorkInternal(f.workId).blockedReason, "DAG_REPLAN_NOT_ALLOWED");
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("manual re-plan request is durable, deduplicated while pending and consumed by runtime", async () => {
  const f = fixture(["expert_result"]);
  try {
    const initial = f.store.getDagPlannerInput(f.workId);
    const graph = {
      nodes: [
        {
          id: "agent",
          kind: "agent" as const,
          capability: "analysis",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    f.store.submitDagProposal(
      {
        workItemId: f.workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: initial.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: initial.frozen.requirementRevision,
        plannerIdentity: "bootstrap",
        plannerVersion: "1",
        plannerInputDigest: initial.digest,
        reasonCode: "initial",
        graph,
      },
      100,
    );
    const work = f.store.getWorkInternal(f.workId);
    const first = f.store.requestDagReplan(f.workId, "a", "s", work.stateRevision, "user requested a fresh plan", 110);
    const replay = f.store.requestDagReplan(f.workId, "a", "s", work.stateRevision, "retry", 111);
    assert.equal(replay.requestId, first.requestId);
    assert.equal(first.state, "pending");

    const reasons: string[] = [];
    let plannerCalls = 0;
    const planner: any = {
      identity: "test",
      version: "1",
      async propose(_input: any, reason: string) {
        reasons.push(reason);
        plannerCalls++;
        if (plannerCalls === 1) throw new Error("TEMPORARY_PLANNER_FAILURE");
        return graph;
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, planner),
      new WorkDagScheduler(f.store, []),
    );
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 120), true);
    assert.deepEqual(reasons, ["manual"]);
    let request = f.store.listDagReplanRequests(f.workId)[0]!;
    assert.equal(request.state, "pending");
    assert.equal(request.proposalId, null);

    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 130), true);
    assert.deepEqual(reasons, ["manual", "manual"]);
    request = f.store.listDagReplanRequests(f.workId)[0]!;
    assert.equal(request.state, "consumed");
    assert.ok(request.proposalId);
    assert.equal(f.store.listDagProposals(f.workId).at(-1)?.status, "noop");

    await runtime.reconcileWork(f.workId, "a", "s", 140);
    assert.deepEqual(reasons, ["manual", "manual"]);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("15273878: blocked Work at DAG revision zero consumes one manual re-plan and resumes", async () => {
  const f = fixture(["expert_result"]);
  try {
    let work = f.store.getWorkInternal(f.workId);
    f.store.blockWork(
      f.workId,
      "a",
      "s",
      work.stateRevision,
      "DAG_PLAN_REJECTED",
      JSON.stringify({ code: "PLAN_MISSING_REQUIRED_OBLIGATION_PATH" }),
      100,
      { resumeCondition: "manual", blockedByType: "dag_proposal" },
    );
    work = f.store.getWorkInternal(f.workId);
    const request = f.store.requestDagReplan(
      f.workId,
      "a",
      "s",
      work.stateRevision,
      "recover historical blocked work",
      110,
    );
    const graph: DagGraph = {
      nodes: [
        {
          id: "agent",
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
    const reasons: string[] = [];
    const planner: any = {
      identity: "test",
      version: "1",
      async propose(_input: unknown, reason: string) {
        reasons.push(reason);
        return graph;
      },
    };
    const agent: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        completeRuntimeAttempt(f.store, f.workId, 130);
        return {
          status: "succeeded",
          evidence: [
            {
              type: "expert_result",
              passed: true,
              subjectRevision: null,
              verifierIdentity: TRUSTED_EXPERT_IDENTITY,
            },
          ],
        };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, planner),
      new WorkDagScheduler(f.store, [agent]),
    );

    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 120), true);
    work = f.store.getWorkInternal(f.workId);
    const proposal = f.store.listDagProposals(f.workId).at(-1)!;
    const consumed = f.store.listDagReplanRequests(f.workId).find((item) => item.requestId === request.requestId)!;
    assert.equal(proposal.reasonCode, "manual");
    assert.equal(proposal.status, "accepted");
    assert.equal(work.currentDagRevision, 1);
    assert.equal(work.status, "queued");
    assert.equal(consumed.state, "consumed");
    assert.equal(consumed.proposalId, proposal.proposalId);
    assert.deepEqual(reasons, ["manual"]);
    assert.equal(f.store.listDagRevisions(f.workId).length, 1);
    assert.equal(
      f.store.listDagFacts(f.workId).some((fact) => fact.key === "blocker.resolved"),
      false,
    );

    for (let now = 130; now < 150; now++) {
      if (!(await runtime.reconcileWork(f.workId, "a", "s", now))) break;
    }
    assert.equal(f.store.getWorkInternal(f.workId).status, "completed");
    assert.equal(f.store.listDagRevisions(f.workId).length, 1);
    assert.equal(f.store.listDagExecutions(f.workId).length, 1);
    assert.equal(f.store.listDagReplanRequests(f.workId)[0]?.state, "consumed");
    assert.deepEqual(reasons, ["manual"]);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("15273878: restart after accepted manual plan resumes without a duplicate DAG revision", async () => {
  const f = fixture(["expert_result"]);
  try {
    let work = f.store.getWorkInternal(f.workId);
    f.store.blockWork(
      f.workId,
      "a",
      "s",
      work.stateRevision,
      "DAG_PLAN_REJECTED",
      JSON.stringify({ code: "PLAN_MISSING_REQUIRED_OBLIGATION_PATH" }),
      100,
      { resumeCondition: "manual", blockedByType: "dag_proposal" },
    );
    work = f.store.getWorkInternal(f.workId);
    const request = f.store.requestDagReplan(
      f.workId,
      "a",
      "s",
      work.stateRevision,
      "recover after process restart",
      110,
    );
    const graph: DagGraph = {
      nodes: [
        {
          id: "agent",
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
    const input = f.store.getDagPlannerInput(f.workId);
    const firstProposal = f.store.submitDagProposal(
      {
        workItemId: f.workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "test",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "manual",
        graph,
      },
      120,
    );
    assert.equal(firstProposal.status, "accepted");
    assert.equal(f.store.getWorkInternal(f.workId).status, "blocked");

    const reasons: string[] = [];
    const planner: any = {
      identity: "test",
      version: "1",
      async propose(_input: unknown, reason: string) {
        reasons.push(reason);
        return graph;
      },
    };
    const agent: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        completeRuntimeAttempt(f.store, f.workId, 140);
        return {
          status: "succeeded",
          evidence: [
            {
              type: "expert_result",
              passed: true,
              subjectRevision: null,
              verifierIdentity: TRUSTED_EXPERT_IDENTITY,
            },
          ],
        };
      },
    };
    const restartedRuntime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, planner),
      new WorkDagScheduler(f.store, [agent]),
    );

    assert.equal(await restartedRuntime.reconcileWork(f.workId, "a", "s", 130), true);
    work = f.store.getWorkInternal(f.workId);
    const retryProposal = f.store.listDagProposals(f.workId).at(-1)!;
    const consumed = f.store.listDagReplanRequests(f.workId).find((item) => item.requestId === request.requestId)!;
    assert.equal(retryProposal.status, "noop");
    assert.equal(work.currentDagRevision, 1);
    assert.equal(work.status, "queued");
    assert.equal(consumed.state, "consumed");
    assert.equal(consumed.proposalId, retryProposal.proposalId);
    assert.equal(f.store.listDagRevisions(f.workId).length, 1);
    assert.equal(f.store.listDagExecutions(f.workId).length, 1);
    assert.equal(
      f.store.listDagFacts(f.workId).some((fact) => fact.key === "blocker.resolved"),
      false,
    );
    assert.deepEqual(reasons, ["manual"]);

    for (let now = 140; now < 160; now++) {
      if (!(await restartedRuntime.reconcileWork(f.workId, "a", "s", now))) break;
    }
    assert.equal(f.store.getWorkInternal(f.workId).status, "completed");
    assert.equal(f.store.listDagRevisions(f.workId).length, 1);
    assert.equal(f.store.listDagExecutions(f.workId).length, 1);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("external outcome unknown blocks instead of replaying or completing", async () => {
  const f = fixture(["expert_result"]);
  try {
    const adapter: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        return { status: "external_outcome_unknown", externalRef: "op-1" };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, [adapter]),
    );
    await drive(runtime, f.workId);
    const work = f.store.getWorkInternal(f.workId);
    assert.equal(work.status, "blocked");
    assert.equal(work.blockedReason, "DAG_EXTERNAL_OUTCOME_UNKNOWN");
    assert.equal(f.store.listDagExecutions(f.workId).length, 1);
    assert.throws(
      () => runtime.requestRerun(f.workId, "a", "s", work.stateRevision, "retry", 199),
      /WORK_RERUN_UNSAFE_EXECUTION/,
    );
    const request = f.store.requestDagReplan(
      f.workId,
      "a",
      "s",
      work.stateRevision,
      "must not bypass unknown external outcome",
      200,
    );
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 210), false);
    assert.equal(f.store.getWorkInternal(f.workId).status, "blocked");
    assert.equal(
      f.store.listDagReplanRequests(f.workId).find((item) => item.requestId === request.requestId)?.state,
      "pending",
    );
    assert.equal(f.store.listDagProposals(f.workId).length, 1);
    assert.equal(f.store.listDagExecutions(f.workId).length, 1);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("runtime lets a safe independent branch progress before blocking on an unresolved external outcome", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-runtime-scoped-unknown-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  try {
    const work = store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "scoped-unknown-runtime",
      sourceType: "mcp",
      title: "scoped unknown",
      description: "run independent safe work",
      policy: {
        requiredEvidence: [],
        reviewRequired: false,
        publication: { required: false, approvalRequired: false },
      },
    });
    store.ensureRequirementSnapshot(work.workItemId);
    const graph: DagGraph = {
      nodes: [
        {
          id: "unknown",
          kind: "agent",
          capability: "unknown",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
        {
          id: "safe-read",
          kind: "agent",
          capability: "safe-read",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    const input = store.getDagPlannerInput(work.workItemId);
    assert.equal(
      store.submitDagProposal({
        workItemId: work.workItemId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: input.frozen.dagRevision,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "test",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph,
      }).status,
      "accepted",
    );
    let safeRuns = 0;
    const runtime = new WorkDagRuntime(
      store,
      new WorkDagPlannerCoordinator(store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(store, [
        {
          kind: "agent",
          capability: "unknown",
          async execute() {
            return { status: "external_outcome_unknown", externalRef: "op-unknown" };
          },
        },
        {
          kind: "agent",
          capability: "safe-read",
          async execute() {
            safeRuns++;
            return { status: "succeeded", summary: "safe branch done" };
          },
        },
      ]),
    );

    assert.equal(await runtime.reconcileWork(work.workItemId, "a", "s", 100), true);
    assert.equal(
      store.listDagExecutions(work.workItemId).find((item) => item.nodeId === "unknown")?.state,
      "external_outcome_unknown",
    );

    assert.equal(await runtime.reconcileWork(work.workItemId, "a", "s", 101), true);
    assert.equal(safeRuns, 1);
    assert.notEqual(store.getWorkInternal(work.workItemId).status, "blocked");

    assert.equal(await runtime.reconcileWork(work.workItemId, "a", "s", 102), true);
    const blocked = store.getWorkInternal(work.workItemId);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.blockedReason, "DAG_EXTERNAL_OUTCOME_UNKNOWN");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stale deadlock trigger is revalidated before invoking the planner", async () => {
  const f = fixture(["expert_result"]);
  try {
    let plannerCalls = 0;
    const planner: any = {
      identity: "deadlock-guard",
      version: "1",
      async propose() {
        plannerCalls++;
        return { nodes: [], edges: [] };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, planner),
      new WorkDagScheduler(f.store, []),
    );
    const original = f.store.evaluateDagCompletion.bind(f.store);
    (f.store as any).evaluateDagCompletion = () => ({
      ready: false,
      deadlocked: false,
      missing: ["ACTIVE_WORK_ATTEMPT:test"],
      readyNodeIds: [],
      runningNodeIds: [],
      waitingNodeIds: [],
    });
    const changed = await (runtime as any).replan(f.workId, "a", "s", "deadlock", 100);
    assert.equal(changed, true);
    assert.equal(plannerCalls, 0);
    (f.store as any).evaluateDagCompletion = original;
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("stale verification subject triggers subject_changed replan instead of repair", async () => {
  const f = fixture(["unit_test"]);
  try {
    const input = f.store.getDagPlannerInput(f.workId);
    const graph: DagGraph = {
      nodes: [
        {
          id: "verify-old",
          kind: "verification",
          capability: "unit_test",
          subject: "workspace:initial",
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    assert.equal(
      f.store.submitDagProposal({
        workItemId: f.workId,
        principalId: "a",
        scope: "s",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "bootstrap",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph,
      }).status,
      "accepted",
    );
    const reasons: string[] = [];
    const planner = {
      identity: "test",
      version: "1",
      async propose(_input: unknown, reasonCode: string) {
        reasons.push(reasonCode);
        return {
          nodes: [
            {
              id: "verify-new",
              kind: "verification" as const,
              capability: "unit_test",
              subject: "workspace:initial",
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
          ],
          edges: [],
        };
      },
    };
    const verification: WorkDagExecutorAdapter = {
      kind: "verification",
      capability: "unit_test",
      async execute() {
        return {
          status: "failed",
          summary: "STALE_VERIFICATION_SUBJECT",
          facts: [{ key: "workspace.changed", value: true }],
        };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, planner),
      new WorkDagScheduler(f.store, [verification]),
    );

    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 101), true);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 102), true);

    assert.deepEqual(reasons, ["subject_changed"]);
    assert.equal(f.store.getDagRevision(f.workId, 2).reasonCode, "subject_changed");
    assert.equal(f.store.getDagRevision(f.workId, 2).graph.nodes[0]?.capability, "unit_test");
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("dynamic waiting_review with a current review decision remains reconcilable", () => {
  const f = fixture([]);
  try {
    let work = f.store.getWorkInternal(f.workId);
    work = f.store.setCurrentSubjectRevision(f.workId, "a", "s", work.stateRevision, "workspace:reviewed", 100);
    work = f.store.transitionWork(f.workId, "a", "s", work.stateRevision, "waiting_review", 101);
    f.store.submitReviewDecision(
      f.workId,
      "a",
      "s",
      {
        expectedRevision: work.stateRevision,
        subjectRevision: "workspace:reviewed",
        decision: "accepted",
      },
      102,
    );

    const candidates = (f.store.listReconciliationWorkIds as any)(103, 100, "dynamic-dag") as string[];
    assert.equal(candidates.includes(f.workId), true);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("dynamic active reconciliation does not inspect legacy WorkItems", async () => {
  const f = fixture(["expert_result"]);
  try {
    const legacy = f.store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "legacy-candidate-not-inspected",
      sourceType: "mcp",
      title: "legacy",
      description: "legacy",
      policy: { requiredEvidence: ["expert_result"], reviewRequired: false },
    });
    markLegacyRuntimeWork(f.dir, legacy.workItemId);

    let legacyLookups = 0;
    const getWorkInternal = f.store.getWorkInternal.bind(f.store);
    (f.store as any).getWorkInternal = (workItemId: string) => {
      if (workItemId === legacy.workItemId) legacyLookups += 1;
      return getWorkInternal(workItemId);
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, []),
    );
    (runtime as any).reconcileWork = async () => false;

    await runtime.reconcileActive(100, 100);

    assert.equal(legacyLookups, 0);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("active reconciliation isolates one failing WorkItem and continues with later work", async () => {
  const f = fixture(["expert_result"]);
  try {
    const second = f.store.createOrReuseWork({
      principalId: "a",
      scope: "s",
      idempotencyKey: "reconcile-isolation-second",
      sourceType: "mcp",
      title: "second",
      description: "second work",
      policy: { requiredEvidence: ["expert_result"], reviewRequired: false },
    });
    f.store.ensureRequirementSnapshot(second.workItemId);

    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, []),
    );
    const candidates = f.store.listReconciliationWorkIds(100, 100);
    assert.equal(candidates.length >= 2, true);
    const poison = candidates[0]!;
    const survivor = candidates.find((id) => id !== poison)!;
    const visited: string[] = [];
    (runtime as any).reconcileWork = async (workItemId: string) => {
      visited.push(workItemId);
      if (workItemId === poison) throw new Error("DAG_RESULT_SUBJECT_MISMATCH");
      return true;
    };

    const processed = await runtime.reconcileActive(100, 100);

    assert.ok(visited.includes(poison));
    assert.ok(visited.includes(survivor));
    assert.ok(processed.includes(survivor));
    assert.ok(!processed.includes(poison));
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("validator rejection uses a safe seed fallback before blocking", async () => {
  const f = fixture(["expert_result"], 1, undefined, "readonly");
  try {
    const badPlanner: any = {
      identity: "bad",
      version: "1",
      async propose() {
        return {
          nodes: [
            {
              id: "write",
              kind: "agent",
              capability: "analysis",
              subject: null,
              resource: "workspace",
              mutates: true,
              requirements: [],
            },
          ],
          edges: [],
        };
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, badPlanner),
      new WorkDagScheduler(f.store, []),
    );
    await runtime.reconcileWork(f.workId, "a", "s", 100);
    const work = f.store.getWorkInternal(f.workId);
    assert.equal(work.status, "queued");
    assert.equal(work.blockedReason, null);
    const accepted = f.store.listDagProposals(f.workId).find((proposal) => proposal.status === "accepted");
    assert.equal(accepted?.plannerIdentity, "team-skill-hub-seed-fallback");
    const recovery = f.store
      .listEvents(f.workId, 0, 20)
      .events.find((event) => event.eventType === "dag.planner_recovered");
    assert.equal(recovery?.details?.mode, "seed_fallback");
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("explicit rerun reuses the same WorkItem and starts a fresh Planner retry budget without deleting history", async () => {
  const f = fixture(["expert_result"], 2);
  try {
    let plannerCalls = 0;
    const planner = {
      identity: "test-planner",
      version: "1",
      async propose() {
        plannerCalls += 1;
        throw new Error("PLANNER_OUTPUT_INVALID");
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, planner),
      new WorkDagScheduler(f.store, []),
    );

    await runtime.reconcileWork(f.workId, "a", "s", 100);
    await runtime.reconcileWork(f.workId, "a", "s", 101);
    assert.equal(plannerCalls, 2);
    assert.equal(f.store.getWorkInternal(f.workId).status, "blocked");
    const before = f.store.listDagDecisions(f.workId).filter((decision) => decision.action === "planner.failed");
    assert.equal(before.length, 2);

    const workBeforeRerun = f.store.getWorkInternal(f.workId);
    const request = runtime.requestRerun(
      f.workId,
      "a",
      "s",
      workBeforeRerun.stateRevision,
      "BST Router network recovered",
      102,
      {
        deploymentId: "ota-bst-router",
        actor: { kind: "human", id: "a", source: "admin_api" },
      },
    );
    const replanEvent = f.store
      .listEvents(f.workId, 0, 100)
      .events.find((event) => event.eventType === "dag.replan_requested");
    assert.ok(replanEvent);
    assert.equal(replanEvent.actorKind, "human");
    assert.equal(replanEvent.actorId, "a");
    assert.equal(replanEvent.actorSource, "admin_api");
    assert.equal(replanEvent.interventionKind, "manual_replan");
    assert.equal(replanEvent.interventionRef, request.requestId);
    assert.match(request.reason, /^rerun@\d+: BST Router network recovered$/);
    assert.equal(request.deploymentId, "ota-bst-router");
    assert.equal(f.store.getWorkInternal(f.workId).workItemId, f.workId);
    assert.equal(
      f.store.listDagDecisions(f.workId).filter((decision) => decision.action === "planner.failed").length,
      2,
    );
    assert.ok(f.store.listEvents(f.workId, 0, 100).events.some((event) => event.eventType === "work.rerun_requested"));

    await runtime.reconcileWork(f.workId, "a", "s", 103);
    assert.equal(plannerCalls, 3);
    assert.equal(
      f.store.listDagDecisions(f.workId).filter((decision) => decision.action === "planner.failed").length,
      3,
    );
    assert.equal(
      f.store.listDagReplanRequests(f.workId).find((item) => item.requestId === request.requestId)?.state,
      "pending",
    );
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("explicit rerun creates a fresh manual execution generation after automatic retries are exhausted", async () => {
  const f = fixture(["expert_result"]);
  try {
    const adapter: WorkDagExecutorAdapter = {
      kind: "agent",
      async execute() {
        return { status: "failed", summary: "TEST_RETRYABLE_FAILURE" };
      },
    };
    const seedPlanner = new WorkDagSeedPlanner();
    const unchangedOnManualRerun = {
      identity: "test-unchanged-rerun-planner",
      version: "1",
      async propose(
        input: Parameters<WorkDagSeedPlanner["propose"]>[0],
        reasonCode: Parameters<WorkDagSeedPlanner["propose"]>[1],
      ) {
        if (reasonCode === "manual" && input.currentGraph) return structuredClone(input.currentGraph);
        return seedPlanner.propose(input, reasonCode);
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, unchangedOnManualRerun),
      new WorkDagScheduler(f.store, [adapter]),
    );
    await drive(runtime, f.workId, 30);

    const blocked = f.store.getWorkInternal(f.workId);
    assert.equal(blocked.status, "blocked");
    const failedExecutions = f.store.listDagExecutions(f.workId).filter((execution) => execution.state === "failed");
    const lastFailure = failedExecutions.sort((a, b) => b.generation - a.generation)[0]!;
    assert.equal(lastFailure.generation, 3);

    const activeAttempt = f.store.getActiveAttempt(f.workId);
    if (activeAttempt) {
      const current = f.store.getWorkInternal(f.workId);
      f.store.finishWorkAttempt(
        f.workId,
        activeAttempt.workAttemptId,
        "a",
        "s",
        current.stateRevision,
        "failed",
        "blocked",
        400,
      );
    }

    const beforeRerun = f.store.getWorkInternal(f.workId);
    const request = runtime.requestRerun(
      f.workId,
      "a",
      "s",
      beforeRerun.stateRevision,
      "retry after executor repair",
      500,
    );
    assert.match(request.reason, /^rerun@\d+: retry after executor repair$/);
    assert.equal(await runtime.reconcileWork(f.workId, "a", "s", 501), true);

    const retried = f.store
      .listDagExecutions(f.workId)
      .filter((execution) => execution.nodeId === lastFailure.nodeId)
      .sort((a, b) => b.generation - a.generation)[0]!;
    assert.equal(retried.generation, 4);
    assert.equal(retried.state, "pending");
    assert.equal(
      f.store.listDagReplanRequests(f.workId).find((item) => item.requestId === request.requestId)?.state,
      "consumed",
    );
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("consuming the same DAG replan request twice is idempotent for the same proposal", async () => {
  const f = fixture(["expert_result"]);
  try {
    const work = f.store.getWorkInternal(f.workId);
    const request = f.store.requestDagReplan(f.workId, "a", "s", work.stateRevision, "manual replan", 100);
    const first = f.store.consumeDagReplanRequest(request.requestId, "proposal-1", 101);
    const duplicate = f.store.consumeDagReplanRequest(request.requestId, "proposal-1", 102);

    assert.equal(first.state, "consumed");
    assert.deepEqual(duplicate, first);
    assert.throws(
      () => f.store.consumeDagReplanRequest(request.requestId, "different-proposal", 103),
      /DAG_REPLAN_REQUEST_NOT_PENDING/,
    );
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("explicit rerun rejects an active orchestration lease and a pending replan request", async () => {
  const f = fixture(["expert_result"]);
  try {
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, []),
    );
    const current = f.store.getWorkInternal(f.workId);
    f.store.claimWorkForOrchestration(f.workId, "active-owner", 100, 10_000);
    assert.throws(
      () => runtime.requestRerun(f.workId, "a", "s", current.stateRevision, "try again", 101),
      /WORK_ORCHESTRATION_BUSY/,
    );
    assert.throws(
      () =>
        f.store.requestDagReplan(
          f.workId,
          "a",
          "s",
          current.stateRevision,
          `rerun@${current.stateRevision + 1}: race retry`,
          101,
        ),
      /WORK_ORCHESTRATION_BUSY/,
    );
    f.store.releaseWorkOrchestrationClaim(
      f.workId,
      "active-owner",
      f.store.getWorkInternal(f.workId).orchestrationEpoch,
      102,
    );

    const afterLease = f.store.getWorkInternal(f.workId);
    f.store.requestDagReplan(f.workId, "a", "s", afterLease.stateRevision, "existing manual replan", 103);
    assert.throws(
      () => runtime.requestRerun(f.workId, "a", "s", afterLease.stateRevision, "try again", 104),
      /WORK_RERUN_ALREADY_PENDING/,
    );
    assert.throws(
      () =>
        f.store.requestDagReplan(
          f.workId,
          "a",
          "s",
          afterLease.stateRevision,
          `rerun@${afterLease.stateRevision + 1}: race retry`,
          104,
        ),
      /WORK_RERUN_ALREADY_PENDING/,
    );
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("recovered Planner output failure stores bounded recovery provenance, never raw model output", async () => {
  const f = fixture(["expert_result"], 2);
  try {
    const output = '{"nodes":[],"edges":[],"token":"sensitive-token-value"}';
    const planner = {
      identity: "diagnostic-planner",
      version: "1",
      async propose() {
        throw new WorkDagPlannerOutputError("graph_shape", output);
      },
    };
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, planner),
      new WorkDagScheduler(f.store, []),
    );
    await runtime.reconcileWork(f.workId, "a", "s", 100);
    const detail = f.store.listDagFacts(f.workId).find((fact) => fact.key === "planner.failure_detail");
    assert.equal(detail, undefined, "recovered raw response must not be persisted as a failure fact");
    assert.equal(
      f.store.listDagFacts(f.workId).some((fact) => fact.key === "planner.failure"),
      false,
    );
    const recovery = f.store
      .listEvents(f.workId, 0, 20)
      .events.find((event) => event.eventType === "dag.planner_recovered");
    assert.ok(recovery);
    assert.equal(recovery?.details?.mode, "seed_fallback");
    assert.match(JSON.stringify(recovery?.details), /PLANNER_OUTPUT_GRAPH_SHAPE/);
    assert.doesNotMatch(JSON.stringify(recovery?.details), /sensitive-token-value/);
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("explicit rerun rejects a WorkItem with an active WorkAttempt", async () => {
  const f = fixture(["expert_result"]);
  try {
    const work = f.store.getWorkInternal(f.workId);
    f.store.createWorkAttempt(
      f.workId,
      "a",
      "s",
      work.stateRevision,
      {
        reason: "initial",
        expertId: "test-expert",
        deploymentId: "test-deployment",
        deploymentConfigVersion: 1,
      },
      100,
    );
    const runtime = new WorkDagRuntime(
      f.store,
      new WorkDagPlannerCoordinator(f.store, new WorkDagSeedPlanner()),
      new WorkDagScheduler(f.store, []),
    );
    const current = f.store.getWorkInternal(f.workId);
    assert.throws(
      () => runtime.requestRerun(f.workId, "a", "s", current.stateRevision, "try again", 101),
      /WORK_RERUN_ACTIVE_ATTEMPT/,
    );
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
