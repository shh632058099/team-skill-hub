import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkDagScheduler } from "../src/expert-platform/work-dag-engine.js";
import { stableDigest } from "../src/expert-platform/work-dag.js";
import { normalizeVerificationPolicy } from "../src/expert-platform/verification-policy.js";
import {
  createExpertTaskDagAdapters,
  effectiveDagNodeWorkspaceAccess,
  resolveReviewWorkspace,
} from "../src/expert-platform/work-dag-expert-adapters.js";
import { genericDagPolicyContext, workDagPolicyContextDigest } from "../src/expert-platform/work-dag-policy-context.js";
import { executorFailureDisposition, safeExecutorFailureCode } from "../src/expert-platform/executor-failure.js";

const TRUSTED_VERIFIER_IDENTITY = "team-skill-hub-worker@1|policy:0123456789abcdef";

function repositoryPolicyContext(
  _workStore: WorkOrchestrationStore,
  work: ReturnType<WorkOrchestrationStore["getWorkInternal"]>,
  evidenceTypes: string[] = ["unit_test"],
) {
  const base = genericDagPolicyContext({
    workspaceMutationAuthorization: work.workspaceMutationAuthorization,
    verificationSteps: work.policyContextSeed.verificationSteps,
    lifecyclePolicy: work.lifecyclePolicy,
    dagRuntimePolicy: work.dagRuntimePolicy,
  });
  const configuredSteps = evidenceTypes.map((evidenceType) => ({
    id: evidenceType === "unit_test" ? "unit" : evidenceType,
    type: "command",
    argv: evidenceType === "unit_test" ? ["ctest"] : ["true"],
    timeoutMs: 1000,
    evidenceType,
  }));
  const normalizedSteps = normalizeVerificationPolicy(configuredSteps);
  const context = {
    ...base,
    repository: {
      repositoryId: "repo",
      policyDigest: "repo-policy-v1",
      verificationCapabilities: [...new Set(["unit", ...evidenceTypes])].sort(),
      verificationMethods: normalizedSteps
        .filter((step) => step.method?.framework)
        .map((step) => ({ stepId: step.id, evidenceType: step.evidenceType, framework: step.method!.framework })),
      verificationStepContracts: normalizedSteps.map((step) => ({
        stepId: step.id,
        evidenceType: step.evidenceType,
        timeoutMs: step.timeoutMs,
        inputDigest: stableDigest(step),
        ...(step.method ? { method: { framework: step.method.framework } } : {}),
      })),
      requiredEvidence: [...evidenceTypes].sort(),
      publicationPermissions: [],
    },
    deployment: {
      deploymentId: "ota-ro",
      configVersion: 1,
      expertId: "ota",
      runtimeProfile: "codex-readonly",
      digest: "ota-ro@1",
    },
    executorCapabilities: {
      ...base.executorCapabilities,
      verification: [...new Set(["unit", ...evidenceTypes])].sort(),
    },
  };
  return { ...context, digest: workDagPolicyContextDigest(context) };
}

import type { DagGraph } from "../src/expert-platform/work-dag.js";

test("Planner mutation intent is capped by explicit WorkItem authorization", () => {
  assert.equal(
    effectiveDagNodeWorkspaceAccess({ workspaceMutationAuthorization: "forbidden" }, { mutates: true }),
    "read-only",
  );
  assert.equal(
    effectiveDagNodeWorkspaceAccess({ workspaceMutationAuthorization: "allowed" }, { mutates: true }),
    "read-write",
  );
  assert.equal(
    effectiveDagNodeWorkspaceAccess({ workspaceMutationAuthorization: "allowed" }, { mutates: false }),
    "read-only",
  );
});

test("250a69b1: clean workspace Agent output normalizes to the base commit before verification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-expert-adapter-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });

    experts.putDeployment({
      id: "ota-ro",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [
        {
          id: "repo",
          url: "https://example.test/repo.git",
          branch: "main",
          verificationPolicy: {
            version: 1,
            required: [
              { id: "build", type: "command", argv: ["true"], timeoutMs: 1000, evidenceType: "build" },
              { id: "unit", type: "command", argv: ["ctest"], timeoutMs: 1000, evidenceType: "unit_test" },
            ],
          },
        },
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
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "w",
      sourceType: "mcp",
      title: "t",
      description: "analyze ota",
      workspaceMutationAuthorization: "allowed",
      policy: {
        requiredEvidence: ["unit_test"],
        verificationSteps: [
          { id: "unit", type: "command", argv: ["ctest"], timeoutMs: 1000, evidenceType: "unit_test" },
        ],
        reviewRequired: false,
      },
      expertId: "ota",
      deploymentId: "ota-ro",
      repositoryId: "repo",
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
    const currentWork = workStore.getWorkInternal(work.workItemId);
    const policyContext = repositoryPolicyContext(workStore, currentWork);
    workStore.bindRequirementPolicyContext(
      work.workItemId,
      "alice",
      "team",
      currentWork.stateRevision,
      currentWork.currentRequirementRevision,
      policyContext,
      90,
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
        {
          id: "verify",
          kind: "verification",
          capability: "unit_test",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [{ from: "agent", to: "verify" }],
    };
    const input = workStore.getDagPlannerInput(work.workItemId);
    const proposal = workStore.submitDagProposal(
      {
        workItemId: work.workItemId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph,
      },
      100,
    );
    assert.equal(proposal.status, "accepted");

    const dispatch = new ExpertDispatchService(experts, tasks);
    const scheduler = new WorkDagScheduler(workStore, createExpertTaskDagAdapters(workStore, tasks, dispatch));
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 110), true);
    let execution = workStore.listDagExecutions(work.workItemId).find((item) => item.nodeId === "agent")!;
    let queued = tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey)!;
    assert.ok(queued);
    assert.equal(queued.executionKind, "agent");
    assert.deepEqual(queued.validationSnapshot, []);
    const attempt = workStore.getActiveAttempt(work.workItemId)!;
    assert.equal(attempt.taskId, queued.taskId);
    const agentClaim = tasks.claim("worker", 120, 1000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.match(
      agentClaim.problem,
      /Do not query, wait on, submit, cancel, update, or otherwise control this WorkItem/i,
    );
    assert.match(agentClaim.problem, /Skill\/Knowledge lookup/i);
    assert.match(agentClaim.problem, /Team Skill Hub checkout of the routed remote repository/i);
    assert.match(agentClaim.problem, /TEAM_SKILL_HUB_AGENT_OUTCOME_PROTOCOL=v1/);
    assert.match(agentClaim.problem, /Only judge success or blockage for this DAG node/i);
    assert.match(agentClaim.problem, /Downstream build, verification, review, publication, and change-request steps/i);
    assert.match(agentClaim.problem, /Node capability:\s*analysis/i);
    const sharedWorkspace = workStore.getWorkspaceForResource(attempt.workAttemptId, "workspace")!;
    assert.equal(
      workStore.getWorkspaceForResource(attempt.workAttemptId, "repo:repo")?.workspaceId,
      sharedWorkspace.workspaceId,
      "primary repository identity must resolve the persisted workspace alias",
    );
    workStore.assignWorkspaceOwner(
      sharedWorkspace.workspaceId,
      "worker",
      "/srv/work/" + sharedWorkspace.workspaceKey,
      120,
      "a".repeat(40),
    );
    const inheritedEnvironment = workStore.advanceWorkspaceExecutionEnvironment(
      sharedWorkspace.workspaceId,
      "worker",
      0,
      {
        baseImageRef: "team-skill-hub-expert-codex:0.1.1",
        baseImageDigest: "sha256:" + "1".repeat(64),
        imageRef: "team-skill-hub-env:dag-r1",
        imageDigest: "sha256:" + "2".repeat(64),
        packages: ["libssl-dev"],
      },
      120,
    );
    tasks.complete(
      agentClaim,
      'analysis complete\n<TEAM_SKILL_HUB_HANDOFF>{"decision":"Preserve the existing API."}</TEAM_SKILL_HUB_HANDOFF>',
      121,
      { repositoryUrl: "https://example.test/repo.git", repositoryBranch: "main", commitSha: "a".repeat(40) },
      [],
      {
        baseCommit: "a".repeat(40),
        changedFiles: [],
        addedFiles: [],
        deletedFiles: [],
        diffStat: { filesChanged: 0, insertions: 0, deletions: 0 },
        contentRevision: "c".repeat(64),
      },
      undefined,
      {
        revision: 0,
        imageRef: "team-skill-hub-expert-codex:0.1.1",
        imageDigest: "sha256:" + "1".repeat(64),
        identity: "workspace:" + sharedWorkspace.workspaceKey + "|rev:0|image:sha256:" + "1".repeat(64),
      },
    );
    assert.equal(await scheduler.reconcileOne(work.workItemId, "alice", "team", "hub", 122), true);
    const agentExecution = workStore.listDagExecutions(work.workItemId).find((item) => item.nodeId === "agent")!;
    assert.equal((agentExecution as any).startEnvironment?.revision, 0);
    assert.equal((agentExecution as any).startEnvironment?.imageDigest, "sha256:" + "1".repeat(64));
    assert.equal(agentExecution.result?.summary, "analysis complete");
    assert.deepEqual(agentExecution.result?.handoff, { decision: "Preserve the existing API." });
    assert.equal(
      workStore.listDagEvidence(work.workItemId).some((item) => item.type === "agent_handoff"),
      false,
    );
    assert.equal(workStore.getWorkInternal(work.workItemId).currentSubjectRevision, "a".repeat(40));
    assert.equal(
      workStore.listDagFacts(work.workItemId).some((fact) => fact.key === "workspace.changed" && fact.value === false),
      true,
    );

    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 130), true);
    execution = workStore.listDagExecutions(work.workItemId).find((item) => item.nodeId === "verify")!;
    const verification = tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey)!;
    assert.ok(verification, JSON.stringify(execution));
    assert.equal(verification.executionKind, "verification");
    assert.deepEqual(
      verification.validationSnapshot.map((step) => step.evidenceType),
      ["unit_test"],
    );
    assert.equal(verification.workAttemptId, attempt.workAttemptId);
    assert.equal((verification as any).environmentRevision, inheritedEnvironment.revision);
    assert.equal((verification as any).environmentImage, inheritedEnvironment.imageRef);
    assert.equal((verification as any).environmentImageDigest, inheritedEnvironment.imageDigest);
    assert.equal((verification as any).environmentIdentity, inheritedEnvironment.identity);
    assert.equal(workStore.getAttemptByTask(verification.taskId)?.workAttemptId, attempt.workAttemptId);
    const verifyClaim = tasks.claim("worker", 140, 1000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.equal(verifyClaim.executionKind, "verification");
    assert.equal((verifyClaim as any).environmentRevision, inheritedEnvironment.revision);
    assert.equal((verifyClaim as any).environmentImage, inheritedEnvironment.imageRef);
    assert.equal((verifyClaim as any).environmentIdentity, inheritedEnvironment.identity);
    const cleanWorkspaceRevision = "c".repeat(64);
    tasks.complete(
      verifyClaim,
      "Verification completed",
      141,
      { repositoryUrl: "https://example.test/repo.git", repositoryBranch: "main", commitSha: "a".repeat(40) },
      [
        {
          stepId: "unit",
          type: "command",
          evidenceType: "unit_test",
          status: "passed",
          exitCode: 0,
          durationMs: 1,
          errorCode: null,
          subjectRevision: "a".repeat(40),
          environmentRevision: inheritedEnvironment.revision,
          environmentImageRef: inheritedEnvironment.imageRef!,
          environmentImageDigest: inheritedEnvironment.imageDigest!,
          environmentIdentity: inheritedEnvironment.identity!,
          verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
        },
      ],
      {
        baseCommit: "a".repeat(40),
        changedFiles: [],
        addedFiles: [],
        deletedFiles: [],
        diffStat: { filesChanged: 0, insertions: 0, deletions: 0 },
        contentRevision: cleanWorkspaceRevision,
      },
      undefined,
      {
        revision: inheritedEnvironment.revision,
        imageRef: inheritedEnvironment.imageRef!,
        imageDigest: inheritedEnvironment.imageDigest!,
        identity: inheritedEnvironment.identity!,
      },
    );
    assert.equal(await scheduler.reconcileOne(work.workItemId, "alice", "team", "hub", 142), true);
    const unitEvidence = workStore.listDagEvidence(work.workItemId).find((item) => item.type === "unit_test");
    assert.equal(unitEvidence?.passed, true);
    assert.equal(unitEvidence?.subjectRevision, "a".repeat(40));
    assert.equal((unitEvidence as any)?.environmentRevision, inheritedEnvironment.revision);
    assert.equal((unitEvidence as any)?.environmentImageDigest, inheritedEnvironment.imageDigest);
    assert.equal((unitEvidence as any)?.environmentIdentity, inheritedEnvironment.identity);
    assert.equal(
      workStore.getDagContext(work.workItemId).evidence.find((item) => item.type === "unit_test")?.stale,
      false,
      "primary workspace alias must not make current environment-bound evidence stale",
    );
    const advancedEnvironment = workStore.advanceWorkspaceExecutionEnvironment(
      sharedWorkspace.workspaceId,
      "worker",
      inheritedEnvironment.revision,
      {
        baseImageRef: inheritedEnvironment.baseImageRef!,
        baseImageDigest: inheritedEnvironment.baseImageDigest!,
        imageRef: "team-skill-hub-env:dag-r2",
        imageDigest: "sha256:" + "3".repeat(64),
        packages: ["libssl-dev", "clang-tidy"],
      },
      143,
    );
    assert.equal(advancedEnvironment.revision, inheritedEnvironment.revision + 1);
    assert.equal(
      workStore.getDagContext(work.workItemId).evidence.find((item) => item.type === "unit_test")?.stale,
      true,
    );
    assert.equal(workStore.getWorkInternal(work.workItemId).currentSubjectRevision, "a".repeat(40));
    assert.equal(workStore.listAttempts(work.workItemId).length, 1);
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expert task dispatch recovers when crash happens after DAG correlation but before execute", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-expert-dispatch-recovery-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDeployment({
      id: "ota-ro",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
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
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "dispatch-recovery",
      sourceType: "mcp",
      title: "recover dispatch",
      description: "analyze ota",
      policy: {
        requiredEvidence: [],
        reviewRequired: false,
        publication: { required: false, approvalRequired: false },
      },
      expertId: "ota",
      deploymentId: "ota-ro",
      repositoryId: "repo",
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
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
    const input = workStore.getDagPlannerInput(work.workItemId);
    assert.equal(
      workStore.submitDagProposal({
        workItemId: work.workItemId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph,
      }).status,
      "accepted",
    );

    const adapters = createExpertTaskDagAdapters(workStore, tasks, new ExpertDispatchService(experts, tasks));
    const agent = adapters.find((adapter) => adapter.kind === "agent")!;
    const current = workStore.getWorkInternal(work.workItemId);
    let claimed = workStore.claimDagNode(
      work.workItemId,
      "alice",
      "team",
      "agent",
      "hub-1",
      current.stateRevision,
      current.currentDagRevision,
      100,
      10,
    );
    const claimedContext = {
      work: workStore.getWork(work.workItemId, "alice", "team"),
      node: graph.nodes[0]!,
      execution: claimed,
      dagRevision: current.currentDagRevision,
      signal: new AbortController().signal,
    };
    const ref = agent.correlationRef!(claimedContext);
    assert.ok(ref);
    assert.match(ref, /^expert-task-key:/);
    claimed = workStore.setDagExecutionExternalRef(claimed.nodeExecutionId, "hub-1", claimed.fence, ref, 101);
    workStore.startDagNodeExecution(claimed.nodeExecutionId, "hub-1", claimed.fence, 102);

    const execution = workStore.listDagExecutions(work.workItemId)[0]!;
    assert.equal(tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey), null);
    assert.equal(execution.boundRequirementRevision, 1);

    const afterStart = workStore.getWorkInternal(work.workItemId);
    const snapshot = workStore.getRequirementSnapshot(work.workItemId, afterStart.currentRequirementRevision);
    workStore.updateRequirementSnapshot(
      work.workItemId,
      "alice",
      "team",
      afterStart.stateRevision,
      snapshot.revision,
      [
        ...snapshot.requirements,
        {
          id: "user:recovery-new-context",
          source: "user",
          strength: "preferred",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "recovery.new.context", equals: true },
        },
      ],
      "test",
      110,
    );
    assert.equal(workStore.getWorkInternal(work.workItemId).currentRequirementRevision, 2);

    const restarted = new WorkDagScheduler(workStore, adapters, 10);
    assert.equal(await restarted.reconcileOne(work.workItemId, "alice", "team", "hub-2", 120), false);
    const recoveredTask = tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey);
    assert.ok(recoveredTask);
    assert.equal(recoveredTask.status, "queued");

    const workerClaim = tasks.claim("worker", 121, 1000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.match(workerClaim.problem, /RequirementSnapshot revision: 1/);
    assert.doesNotMatch(workerClaim.problem, /recovery-new-context/);
    tasks.complete(workerClaim, "recovered", 122);
    assert.equal(await restarted.reconcileOne(work.workItemId, "alice", "team", "hub-2", 123), true);
    assert.equal(workStore.listDagExecutions(work.workItemId)[0]?.state, "succeeded");
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verification subject drift refreshes the Work subject without poisoning DAG reconciliation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-verification-subject-drift-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDeployment({
      id: "ota-write",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [
        {
          id: "repo",
          url: "https://example.test/repo.git",
          branch: "main",
          verificationPolicy: {
            version: 1,
            required: [
              { id: "build", type: "command", argv: ["true"], timeoutMs: 1000, evidenceType: "build" },
              { id: "unit", type: "command", argv: ["ctest"], timeoutMs: 1000, evidenceType: "unit_test" },
            ],
          },
        },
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
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "verification-subject-drift",
      sourceType: "mcp",
      title: "verify",
      description: "verify ota",
      policy: {
        requiredEvidence: ["unit_test"],
        verificationSteps: [
          { id: "unit", type: "command", argv: ["ctest"], timeoutMs: 1000, evidenceType: "unit_test" },
        ],
        reviewRequired: false,
        publication: { required: false, approvalRequired: false },
      },
      expertId: "ota",
      deploymentId: "ota-write",
      repositoryId: "repo",
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
    const oldSubject = "workspace:" + "1".repeat(64);
    const newRevision = "2".repeat(64);
    workStore.setCurrentSubjectRevision(
      work.workItemId,
      "alice",
      "team",
      workStore.getWorkInternal(work.workItemId).stateRevision,
      oldSubject,
      10,
    );
    const graph: DagGraph = {
      nodes: [
        {
          id: "verify",
          kind: "verification",
          capability: "unit_test",
          subject: oldSubject,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [],
    };
    const input = workStore.getDagPlannerInput(work.workItemId);
    assert.equal(
      workStore.submitDagProposal({
        workItemId: work.workItemId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph,
      }).status,
      "accepted",
    );

    const scheduler = new WorkDagScheduler(
      workStore,
      createExpertTaskDagAdapters(workStore, tasks, new ExpertDispatchService(experts, tasks)),
    );
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 20), true);
    const execution = workStore.listDagExecutions(work.workItemId).find((item) => item.nodeId === "verify")!;
    const task = tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey)!;
    const attempt = workStore.getActiveAttempt(work.workItemId)!;
    const workspace = workStore.getWorkspaceForResource(attempt.workAttemptId, "workspace")!;
    workStore.assignWorkspaceOwner(
      workspace.workspaceId,
      "worker",
      "/srv/work/" + workspace.workspaceKey,
      21,
      "a".repeat(40),
    );
    const claim = tasks.claim("worker", 22, 1000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    tasks.complete(
      claim,
      "Verification completed",
      23,
      { repositoryUrl: "https://example.test/repo.git", repositoryBranch: "main", commitSha: "a".repeat(40) },
      [
        {
          stepId: "unit",
          type: "command",
          evidenceType: "unit_test",
          status: "passed",
          exitCode: 0,
          durationMs: 1,
          errorCode: null,
          subjectRevision: "workspace:" + newRevision,
          environmentIdentity: "env",
          verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
        },
      ],
      {
        baseCommit: "a".repeat(40),
        changedFiles: ["src/partial.c"],
        addedFiles: [],
        deletedFiles: [],
        diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
        contentRevision: newRevision,
      },
    );

    assert.equal(await scheduler.reconcileOne(work.workItemId, "alice", "team", "hub", 24), true);
    const reconciled = workStore.listDagExecutions(work.workItemId).find((item) => item.nodeId === "verify")!;
    assert.equal(reconciled.state, "failed");
    assert.equal(reconciled.result?.summary, "STALE_VERIFICATION_SUBJECT");
    assert.equal(workStore.getWorkInternal(work.workItemId).currentSubjectRevision, "workspace:" + newRevision);
    const changedFact = workStore.listDagFacts(work.workItemId).find((item) => item.key === "workspace.changed");
    assert.equal(changedFact?.value, true);
    assert.equal(changedFact?.subjectRevision, "workspace:" + newRevision);
    assert.equal(workStore.listDagEvidence(work.workItemId).length, 0);
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("current RequirementSnapshot drives automatic expert routing and agent task context", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-requirement-routing-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({
      id: "legacy",
      displayName: "Legacy",
      capabilities: ["legacy"],
      keywords: ["legacy"],
      active: true,
    });
    experts.putDefinition({
      id: "snapshot",
      displayName: "Snapshot",
      capabilities: ["snapshot-specialist"],
      keywords: ["snapshot-specialist"],
      active: true,
    });
    for (const expertId of ["legacy", "snapshot"]) {
      experts.putDeployment({
        id: expertId + "-ro",
        expertId,
        repositoryIds: ["repo"],
        repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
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
    }
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "requirement-routing",
      sourceType: "mcp",
      title: "route from current requirements",
      description: "legacy diagnosis",
      policy: {
        requiredEvidence: [],
        reviewRequired: false,
        publication: { required: false, approvalRequired: false },
        dagRuntimePolicy: { maxReplans: 10, replanPolicy: ["always_after_agent_turn", "on_user_update"] },
      },
      repositoryId: "repo",
    });
    const initial = workStore.ensureRequirementSnapshot(work.workItemId);
    let current = workStore.getWorkInternal(work.workItemId);
    const updated = workStore.updateRequirementSnapshot(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      initial.revision,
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
      20,
    );
    assert.equal(updated.snapshot.revision, 2);

    const input = workStore.getDagPlannerInput(work.workItemId);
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
    assert.equal(
      workStore.submitDagProposal({
        workItemId: work.workItemId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph,
      }).status,
      "accepted",
    );

    const scheduler = new WorkDagScheduler(
      workStore,
      createExpertTaskDagAdapters(workStore, tasks, new ExpertDispatchService(experts, tasks)),
    );
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 30), true);
    const attempt = workStore.getActiveAttempt(work.workItemId)!;
    assert.equal(attempt.expertId, "snapshot");

    const execution = workStore.listDagExecutions(work.workItemId)[0]!;
    const task = tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey)!;
    assert.equal(task.expertId, "snapshot");
    const claim = tasks.claim("worker", 31, 1000, "snapshot", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.match(claim.problem, /RequirementSnapshot revision: 2/);
    assert.match(claim.problem, /snapshot-specialist/);
    assert.match(claim.problem, /Original request:\s*legacy diagnosis/);
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RequirementSnapshot routing preserves original domain intent beside typed constraints", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-domain-routing-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDefinition({
      id: "other",
      displayName: "Other",
      capabilities: ["other"],
      keywords: ["other"],
      active: true,
    });
    for (const expertId of ["ota", "other"]) {
      experts.putDeployment({
        id: expertId + "-ro",
        expertId,
        repositoryIds: ["repo"],
        repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
        principals: ["alice"],
        runtimeProfile: "codex-readonly",
        active: true,
      });
    }

    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "domain-routing",
      sourceType: "mcp",
      title: "domain routing",
      description: "analyze ota behavior",
      policy: {
        requiredEvidence: [],
        reviewRequired: false,
        publication: { required: false, approvalRequired: false },
      },
      repositoryId: "repo",
    });
    const initial = workStore.ensureRequirementSnapshot(work.workItemId);
    const current = workStore.getWorkInternal(work.workItemId);
    workStore.updateRequirementSnapshot(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      initial.revision,
      [
        {
          id: "user:generic-constraint",
          source: "user",
          strength: "preferred",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "generic-constraint", equals: true },
        },
      ],
      "test",
      20,
    );

    const input = workStore.getDagPlannerInput(work.workItemId);
    assert.equal(
      workStore.submitDagProposal({
        workItemId: work.workItemId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph: {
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
        },
      }).status,
      "accepted",
    );

    const scheduler = new WorkDagScheduler(
      workStore,
      createExpertTaskDagAdapters(workStore, tasks, new ExpertDispatchService(experts, tasks)),
    );
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 30), true);
    assert.equal(workStore.getActiveAttempt(work.workItemId)?.expertId, "ota");
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parallel read-only agent nodes keep distinct ExpertTask execution identities", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-agent-identity-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDeployment({
      id: "ota-ro",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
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
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "parallel-agents",
      sourceType: "mcp",
      title: "parallel",
      description: "analyze two independent aspects",
      policy: {
        requiredEvidence: ["expert_result", "build", "unit_test"],
        reviewRequired: false,
        dagRuntimePolicy: { maxReplans: 10, replanPolicy: ["always_after_agent_turn", "on_failure"] },
      },
      expertId: "ota",
      deploymentId: "ota-ro",
      repositoryId: "repo",
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
    const graph: DagGraph = {
      nodes: ["left", "right"].map((id) => ({
        id,
        kind: "agent" as const,
        capability: "analysis",
        subject: null,
        resource: "workspace",
        mutates: false,
        requirements: [],
      })),
      edges: [],
    };
    const input = workStore.getDagPlannerInput(work.workItemId);
    assert.equal(
      workStore.submitDagProposal({
        workItemId: work.workItemId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph,
      }).status,
      "accepted",
    );

    const scheduler = new WorkDagScheduler(
      workStore,
      createExpertTaskDagAdapters(workStore, tasks, new ExpertDispatchService(experts, tasks)),
    );
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 10), true);
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 11), true);

    const executions = workStore.listDagExecutions(work.workItemId);
    const left = executions.find((item) => item.nodeId === "left")!;
    const right = executions.find((item) => item.nodeId === "right")!;
    const leftTask = tasks.getByIdempotency("alice", "team", "dag:" + left.idempotencyKey);
    const rightTask = tasks.getByIdempotency("alice", "team", "dag:" + right.idempotencyKey);
    assert.ok(leftTask);
    assert.ok(rightTask);
    assert.notEqual(leftTask.taskId, rightTask.taskId);
    assert.equal(workStore.getActiveAttempt(work.workItemId)?.taskId, leftTask.taskId);
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("terminal ExpertTask is not reused before its owning DAG execution is reconciled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-agent-result-ownership-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDeployment({
      id: "ota-ro",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
    });
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "result-ownership",
      sourceType: "mcp",
      title: "parallel ownership",
      description: "analyze ota",
      policy: {
        requiredEvidence: [],
        reviewRequired: false,
        publication: { required: false, approvalRequired: false },
      },
      expertId: "ota",
      deploymentId: "ota-ro",
      repositoryId: "repo",
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
    const bindingWork = workStore.getWorkInternal(work.workItemId);
    const policyContext = repositoryPolicyContext(workStore, bindingWork);
    workStore.bindRequirementPolicyContext(
      work.workItemId,
      "alice",
      "team",
      bindingWork.stateRevision,
      bindingWork.currentRequirementRevision,
      policyContext,
      9,
    );
    const graph: DagGraph = {
      nodes: ["a", "b"].map((id) => ({
        id,
        kind: "agent" as const,
        capability: "analysis",
        subject: null,
        resource: "workspace",
        mutates: false,
        requirements: [],
      })),
      edges: [],
    };
    const input = workStore.getDagPlannerInput(work.workItemId);
    assert.equal(
      workStore.submitDagProposal({
        workItemId: work.workItemId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "p",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph,
      }).status,
      "accepted",
    );

    const adapters = createExpertTaskDagAdapters(workStore, tasks, new ExpertDispatchService(experts, tasks));
    const scheduler = new WorkDagScheduler(workStore, adapters);
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 10), true);
    const aExecution = workStore.listDagExecutions(work.workItemId).find((item) => item.nodeId === "a")!;
    const aTask = tasks.getByIdempotency("alice", "team", "dag:" + aExecution.idempotencyKey)!;
    const aClaim = tasks.claim("worker", 11, 1000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    tasks.complete(aClaim, "result-a", 12);
    assert.equal(workStore.listDagExecutions(work.workItemId).find((item) => item.nodeId === "a")?.state, "running");

    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 13), true);
    const bExecution = workStore.listDagExecutions(work.workItemId).find((item) => item.nodeId === "b")!;
    const bTask = tasks.getByIdempotency("alice", "team", "dag:" + bExecution.idempotencyKey);
    assert.ok(bTask);
    assert.notEqual(bTask.taskId, aTask.taskId);
    assert.equal(tasks.get(aTask.taskId, "alice", "team").result, "result-a");

    const bClaim = tasks.claim("worker", 14, 1000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    tasks.complete(bClaim, "result-b", 15);
    assert.equal(await scheduler.reconcileOne(work.workItemId, "alice", "team", "hub", 16), true);
    const secondReconcile = await scheduler.reconcileOne(work.workItemId, "alice", "team", "hub", 17);
    assert.equal(
      secondReconcile,
      true,
      JSON.stringify({
        executions: workStore.listDagExecutions(work.workItemId).map((item) => ({
          nodeId: item.nodeId,
          state: item.state,
          externalRef: item.externalRef,
          result: item.result,
        })),
        aTask: tasks.get(aTask.taskId, "alice", "team"),
        bTask: tasks.get(bTask.taskId, "alice", "team"),
      }),
    );
    assert.equal(
      workStore.listDagExecutions(work.workItemId).find((item) => item.nodeId === "a")?.result?.summary,
      "result-a",
    );
    assert.equal(
      workStore.listDagExecutions(work.workItemId).find((item) => item.nodeId === "b")?.result?.summary,
      "result-b",
    );

    const nextInput = workStore.getDagPlannerInput(work.workItemId);
    const nextGraph: DagGraph = {
      nodes: ["c", "d"].map((id) => ({
        id,
        kind: "agent" as const,
        capability: "analysis",
        subject: null,
        resource: "workspace",
        mutates: false,
        requirements: [],
      })),
      edges: [],
    };
    const nextProposal = workStore.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team",
      expectedWorkRevision: nextInput.frozen.workRevision,
      expectedDagRevision: nextInput.frozen.dagRevision,
      expectedRequirementRevision: nextInput.frozen.requirementRevision,
      plannerIdentity: "p",
      plannerVersion: "1",
      plannerInputDigest: nextInput.digest,
      reasonCode: "agent_result",
      graph: nextGraph,
    });
    assert.equal(nextProposal.status, "accepted", JSON.stringify(nextProposal.decisionCodes));

    const current = workStore.getWorkInternal(work.workItemId);
    const cClaim = workStore.claimDagNode(
      work.workItemId,
      "alice",
      "team",
      "c",
      "hub-c",
      current.stateRevision,
      current.currentDagRevision,
      20,
      1000,
    );
    const afterCClaim = workStore.getWorkInternal(work.workItemId);
    const dClaim = workStore.claimDagNode(
      work.workItemId,
      "alice",
      "team",
      "d",
      "hub-d",
      afterCClaim.stateRevision,
      afterCClaim.currentDagRevision,
      21,
      1000,
    );
    const agent = adapters.find((adapter) => adapter.kind === "agent")!;
    const currentWork = workStore.getWork(work.workItemId, "alice", "team");
    const cRef = agent.correlationRef!({
      work: currentWork,
      node: nextGraph.nodes[0]!,
      execution: cClaim,
      dagRevision: current.currentDagRevision,
      signal: new AbortController().signal,
    });
    const dRef = agent.correlationRef!({
      work: currentWork,
      node: nextGraph.nodes[1]!,
      execution: dClaim,
      dagRevision: current.currentDagRevision,
      signal: new AbortController().signal,
    });
    assert.ok(cRef);
    assert.ok(dRef);
    assert.notEqual(cRef, dRef);
    assert.equal([cRef, dRef].filter((ref) => ref === "expert-task:" + aTask.taskId).length, 1);
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent dispatch after an abandoned Attempt creates a policy_replan Attempt on the requested deployment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-policy-replan-attempt-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({
      id: "new-expert",
      displayName: "New Expert",
      capabilities: ["analysis"],
      keywords: ["analysis"],
      active: true,
    });
    experts.putDeployment({
      id: "new-deployment",
      expertId: "new-expert",
      repositoryIds: ["repo-new"],
      repositories: [{ id: "repo-new", url: "https://example.test/new.git", branch: "main" }],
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
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "policy-replan-attempt",
      sourceType: "mcp",
      title: "analysis",
      description: "analysis",
      policy: {
        requiredEvidence: [],
        reviewRequired: false,
        publication: { required: false, approvalRequired: false },
      },
      expertId: "new-expert",
      deploymentId: "new-deployment",
      repositoryId: "repo-new",
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
    const input = workStore.getDagPlannerInput(work.workItemId);
    const proposal = workStore.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team",
      expectedWorkRevision: input.frozen.workRevision,
      expectedDagRevision: 0,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "p",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "initial",
      graph: {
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
      },
    });
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));

    let current = workStore.getWorkInternal(work.workItemId);
    const oldAttempt = workStore.createWorkAttempt(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      {
        reason: "initial",
        expertId: "legacy-expert",
        deploymentId: "legacy-deployment",
        deploymentConfigVersion: 1,
      },
      10,
    );
    const oldWorkspace = workStore.ensureWorkspace(work.workItemId, oldAttempt.workAttemptId, {
      resourceKey: "workspace",
      repositoryId: "repo-old",
      repositoryUrl: "https://example.test/old.git",
      branch: "main",
    });
    current = workStore.getWorkInternal(work.workItemId);
    workStore.finishWorkAttempt(
      work.workItemId,
      oldAttempt.workAttemptId,
      "alice",
      "team",
      current.stateRevision,
      "cancelled",
      "queued",
      11,
    );

    const scheduler = new WorkDagScheduler(
      workStore,
      createExpertTaskDagAdapters(workStore, tasks, new ExpertDispatchService(experts, tasks)),
    );
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 12), true);
    const attempts = workStore.listAttempts(work.workItemId);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1]?.reason, "policy_replan");
    assert.equal(attempts[1]?.parentWorkAttemptId, oldAttempt.workAttemptId);
    assert.equal(attempts[1]?.expertId, "new-expert");
    assert.equal(attempts[1]?.deploymentId, "new-deployment");
    assert.ok(attempts[1]?.workspaceId, "repository-changing policy replan must allocate a direct workspace");
    const newWorkspace = workStore.getWorkspace(attempts[1]!.workspaceId!);
    assert.equal(newWorkspace.repositoryId, "repo-new");
    assert.equal(newWorkspace.repositoryUrl, "https://example.test/new.git");
    assert.notEqual(newWorkspace.workspaceId, oldWorkspace.workspaceId);
    assert.match(newWorkspace.workspaceKey, /-a2$/);
    const execution = workStore.listDagExecutions(work.workItemId).find((item) => item.nodeId === "agent")!;
    const task = tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey)!;
    assert.equal(task.workAttemptId, attempts[1]!.workAttemptId);
    assert.equal(task.repositoryId, "repo-new");
    assert.equal(task.workspaceKey, newWorkspace.workspaceKey);
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("policy_replan on the same repository reuses the parent workspace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-policy-replan-same-repo-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({
      id: "new-expert",
      displayName: "New Expert",
      capabilities: ["analysis"],
      keywords: ["analysis"],
      active: true,
    });
    experts.putDeployment({
      id: "new-deployment",
      expertId: "new-expert",
      repositoryIds: ["repo-new"],
      repositories: [{ id: "repo-new", url: "https://example.test/new.git", branch: "main" }],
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
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "policy-replan-attempt",
      sourceType: "mcp",
      title: "analysis",
      description: "analysis",
      policy: {
        requiredEvidence: [],
        reviewRequired: false,
        publication: { required: false, approvalRequired: false },
      },
      expertId: "new-expert",
      deploymentId: "new-deployment",
      repositoryId: "repo-new",
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
    const input = workStore.getDagPlannerInput(work.workItemId);
    const proposal = workStore.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team",
      expectedWorkRevision: input.frozen.workRevision,
      expectedDagRevision: 0,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "p",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "initial",
      graph: {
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
      },
    });
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));

    let current = workStore.getWorkInternal(work.workItemId);
    const oldAttempt = workStore.createWorkAttempt(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      {
        reason: "initial",
        expertId: "legacy-expert",
        deploymentId: "legacy-deployment",
        deploymentConfigVersion: 1,
      },
      10,
    );
    const oldWorkspace = workStore.ensureWorkspace(work.workItemId, oldAttempt.workAttemptId, {
      resourceKey: "workspace",
      repositoryId: "repo-new",
      repositoryUrl: "https://example.test/new.git",
      branch: "main",
    });
    current = workStore.getWorkInternal(work.workItemId);
    workStore.finishWorkAttempt(
      work.workItemId,
      oldAttempt.workAttemptId,
      "alice",
      "team",
      current.stateRevision,
      "cancelled",
      "queued",
      11,
    );

    const scheduler = new WorkDagScheduler(
      workStore,
      createExpertTaskDagAdapters(workStore, tasks, new ExpertDispatchService(experts, tasks)),
    );
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 12), true);
    const attempts = workStore.listAttempts(work.workItemId);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1]?.reason, "policy_replan");
    assert.equal(attempts[1]?.parentWorkAttemptId, oldAttempt.workAttemptId);
    assert.equal(attempts[1]?.expertId, "new-expert");
    assert.equal(attempts[1]?.deploymentId, "new-deployment");
    const newWorkspace = workStore.getWorkspaceForResource(attempts[1]!.workAttemptId, "workspace");
    assert.equal(
      newWorkspace?.workspaceId,
      oldWorkspace.workspaceId,
      "same-repository policy replan must retain the parent workspace",
    );
    assert.equal(newWorkspace.repositoryId, "repo-new");
    assert.equal(newWorkspace.repositoryUrl, "https://example.test/new.git");
    assert.equal(newWorkspace.workspaceId, oldWorkspace.workspaceId);
    assert.equal(newWorkspace.workspaceKey, oldWorkspace.workspaceKey);
    const execution = workStore.listDagExecutions(work.workItemId).find((item) => item.nodeId === "agent")!;
    const task = tasks.getByIdempotency("alice", "team", "dag:" + execution.idempotencyKey)!;
    assert.equal(task.workAttemptId, attempts[1]!.workAttemptId);
    assert.equal(task.repositoryId, "repo-new");
    assert.equal(task.workspaceKey, oldWorkspace.workspaceKey);
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent adapter refuses a second DAG agent turn after the WorkAttempt turn budget is exhausted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-agent-turn-budget-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDeployment({
      id: "ota-ro",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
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
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "turn-budget",
      sourceType: "mcp",
      title: "two turns",
      description: "perform two analysis steps",
      policy: {
        lifecyclePolicy: { continuation: { maxTurnsPerRun: 1 } },
        requiredEvidence: [],
        reviewRequired: false,
        publication: { required: false, approvalRequired: false },
      },
      expertId: "ota",
      deploymentId: "ota-ro",
      repositoryId: "repo",
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
    const graph: DagGraph = {
      nodes: [
        {
          id: "agent-a",
          kind: "agent",
          capability: "analysis",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
        {
          id: "agent-b",
          kind: "agent",
          capability: "analysis",
          subject: null,
          resource: "workspace",
          mutates: false,
          requirements: [],
        },
      ],
      edges: [{ from: "agent-a", to: "agent-b" }],
    };
    const input = workStore.getDagPlannerInput(work.workItemId);
    const proposal = workStore.submitDagProposal({
      workItemId: work.workItemId,
      principalId: "alice",
      scope: "team",
      expectedWorkRevision: input.frozen.workRevision,
      expectedDagRevision: 0,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "p",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode: "initial",
      graph,
    });
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));
    const scheduler = new WorkDagScheduler(
      workStore,
      createExpertTaskDagAdapters(workStore, tasks, new ExpertDispatchService(experts, tasks)),
    );
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 10), true);
    const firstTaskClaim = tasks.claim("worker", 11, 1000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    tasks.complete(firstTaskClaim, "first done", 12, { commitSha: "a".repeat(40) });
    assert.equal(await scheduler.reconcileOne(work.workItemId, "alice", "team", "hub", 13), true);

    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 14), true);
    const second = workStore.listDagExecutions(work.workItemId).find((item) => item.nodeId === "agent-b")!;
    assert.equal(second.state, "failed");
    assert.equal(second.result?.summary, "WORK_CONTINUATION_LIMIT_REACHED");
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verification failure context reaches the repair continuation Worker prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-verification-repair-context-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDeployment({
      id: "ota-ro",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [
        {
          id: "repo",
          url: "https://example.test/repo.git",
          branch: "main",
          verificationPolicy: {
            version: 1,
            required: [
              { id: "build", type: "command", argv: ["true"], timeoutMs: 1000, evidenceType: "build" },
              { id: "unit", type: "command", argv: ["ctest"], timeoutMs: 1000, evidenceType: "unit_test" },
            ],
          },
        },
      ],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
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
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "repair-context",
      sourceType: "mcp",
      title: "repair",
      description: "fix the implementation",
      workspaceMutationAuthorization: "allowed",
      policy: {
        requiredEvidence: ["build", "unit_test"],
        reviewRequired: true,
        conditionalOnWorkspaceChange: true,
        publication: { required: false, approvalRequired: false },
        dagRuntimePolicy: { maxReplans: 10, replanPolicy: ["always_after_agent_turn", "on_failure"] },
      },
      expertId: "ota",
      deploymentId: "ota-ro",
      repositoryId: "repo",
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
    const dispatch = new ExpertDispatchService(experts, tasks);
    const bindingWork = workStore.getWorkInternal(work.workItemId);
    const policyContext = repositoryPolicyContext(workStore, bindingWork, ["build", "unit_test"]);
    workStore.bindRequirementPolicyContext(
      work.workItemId,
      "alice",
      "team",
      bindingWork.stateRevision,
      bindingWork.currentRequirementRevision,
      policyContext,
      9,
    );
    const scheduler = new WorkDagScheduler(workStore, createExpertTaskDagAdapters(workStore, tasks, dispatch));
    const install = (graph: DagGraph, reasonCode: string, now: number) => {
      const input = workStore.getDagPlannerInput(work.workItemId);
      const proposal = workStore.submitDagProposal(
        {
          workItemId: work.workItemId,
          principalId: "alice",
          scope: "team",
          expectedWorkRevision: input.frozen.workRevision,
          expectedDagRevision: input.frozen.dagRevision,
          expectedRequirementRevision: input.frozen.requirementRevision,
          plannerIdentity: "p",
          plannerVersion: "1",
          plannerInputDigest: input.digest,
          reasonCode,
          graph,
        },
        now,
      );
      assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));
    };

    install(
      {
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
      },
      "initial",
      10,
    );
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 11), true);
    const firstClaim = tasks.claim("worker", 12, 1000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
    })!;
    const firstAttempt = workStore.getActiveAttempt(work.workItemId)!;
    const workspace = workStore.getWorkspaceForResource(firstAttempt.workAttemptId, "workspace")!;
    workStore.assignWorkspaceOwner(
      workspace.workspaceId,
      "worker",
      "/srv/work/" + workspace.workspaceKey,
      12,
      "a".repeat(40),
    );
    const baseEnvironment = workStore.bindWorkspaceExecutionEnvironmentBase(
      workspace.workspaceId,
      "worker",
      "team-skill-hub-expert-codex:0.1.1",
      "sha256:" + "1".repeat(64),
      12,
    );
    const baseEnvironmentBinding = {
      revision: 0,
      imageRef: baseEnvironment.baseImageRef!,
      imageDigest: baseEnvironment.baseImageDigest!,
      identity: "workspace:" + workspace.workspaceKey + "|rev:0|image:" + baseEnvironment.baseImageDigest!,
    };
    tasks.complete(
      firstClaim,
      "implementation complete",
      13,
      { repositoryUrl: "https://example.test/repo.git", repositoryBranch: "main", commitSha: "a".repeat(40) },
      [],
      undefined,
      undefined,
      baseEnvironmentBinding,
    );
    assert.equal(await scheduler.reconcileOne(work.workItemId, "alice", "team", "hub", 14), true);

    install(
      {
        nodes: [
          {
            id: "verify",
            kind: "verification",
            capability: "unit_test",
            subject: "a".repeat(40),
            resource: "workspace",
            mutates: false,
            requirements: [],
          },
          {
            id: "build",
            kind: "verification",
            capability: "build",
            subject: "a".repeat(40),
            resource: "workspace",
            mutates: false,
            requirements: [],
          },
          {
            id: "review",
            kind: "review",
            capability: "review",
            subject: "a".repeat(40),
            resource: "workspace",
            mutates: false,
            requirements: [],
          },
        ],
        edges: [
          { from: "verify", to: "build" },
          { from: "build", to: "review" },
        ],
      },
      "agent_result",
      20,
    );
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 21), true);
    const verifyClaim = tasks.claim("worker", 22, 1000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
    });
    assert.ok(
      verifyClaim,
      JSON.stringify(
        workStore.listDagExecutions(work.workItemId).map((item) => ({
          nodeId: item.nodeId,
          state: item.state,
          result: item.result,
        })),
      ),
    );
    tasks.complete(
      verifyClaim,
      "verification task completed",
      23,
      { repositoryUrl: "https://example.test/repo.git", repositoryBranch: "main", commitSha: "a".repeat(40) },
      [
        {
          stepId: "unit",
          type: "command",
          evidenceType: "unit_test",
          status: "failed",
          exitCode: 127,
          durationMs: 1,
          errorCode: "VERIFICATION_EXIT_NONZERO",
          subjectRevision: "a".repeat(40),
          environmentRevision: baseEnvironmentBinding.revision,
          environmentImageRef: baseEnvironmentBinding.imageRef,
          environmentImageDigest: baseEnvironmentBinding.imageDigest,
          environmentIdentity: baseEnvironmentBinding.identity,
          verifierIdentity: TRUSTED_VERIFIER_IDENTITY,
        },
      ],
      undefined,
      undefined,
      baseEnvironmentBinding,
    );
    assert.equal(await scheduler.reconcileOne(work.workItemId, "alice", "team", "hub", 24), true);
    const failed = workStore.listDagExecutions(work.workItemId).find((item) => item.nodeId === "verify")!;
    assert.equal(failed.state, "failed");
    assert.equal(failed.result?.summary, "VERIFICATION_ENVIRONMENT:unit:VERIFICATION_EXIT_127");
    const failedEvidence = workStore.listDagEvidence(work.workItemId).find((item) => item.type === "unit_test");
    assert.ok(failedEvidence);
    assert.equal(failedEvidence.verificationStepId, "unit");
    assert.equal(failedEvidence.executionContractId, "verify:unit");
    assert.equal(failedEvidence.providerId, "builtin.verification.ctest.test");
    assert.equal(failedEvidence.providerVersion, "1.0.0");
    assert.match(failedEvidence.executionContractDigest ?? "", /^[a-f0-9]{64}$/);
    const reopenedStore = new WorkOrchestrationStore(file);
    try {
      const reopenedEvidence = reopenedStore.listDagEvidence(work.workItemId).find((item) => item.type === "unit_test");
      assert.equal(reopenedEvidence?.executionContractId, "verify:unit");
      assert.equal(reopenedEvidence?.providerId, "builtin.verification.ctest.test");
      assert.equal(reopenedEvidence?.executionContractDigest, failedEvidence.executionContractDigest);
      const acceptedRevision = reopenedStore.getDagRevision(work.workItemId, failed.createdDagRevision);
      assert.ok(acceptedRevision.outputContractSnapshot?.executionContracts?.["verify:unit"]);
    } finally {
      reopenedStore.close();
    }

    let currentWork = workStore.getWorkInternal(work.workItemId);
    const currentSnapshot = workStore.getRequirementSnapshot(work.workItemId, currentWork.currentRequirementRevision);
    workStore.updateRequirementSnapshot(
      work.workItemId,
      "alice",
      "team",
      currentWork.stateRevision,
      currentSnapshot.revision,
      [
        {
          id: "user:repair-snapshot-v2",
          source: "user",
          strength: "preferred",
          condition: { kind: "always" },
          satisfaction: { kind: "fact", key: "repair-snapshot-v2", equals: true },
        },
      ],
      "test",
      25,
    );

    install(
      {
        nodes: [
          {
            id: "repair",
            kind: "agent",
            capability: "repair",
            subject: null,
            resource: "workspace",
            mutates: true,
            requirements: [],
          },
          {
            id: "build-after-repair",
            kind: "verification",
            capability: "build",
            subject: "a".repeat(40),
            resource: "workspace",
            mutates: false,
            requirements: [],
          },
          {
            id: "unit-after-repair",
            kind: "verification",
            capability: "unit_test",
            subject: "a".repeat(40),
            resource: "workspace",
            mutates: false,
            requirements: [],
          },
          {
            id: "review-after-repair",
            kind: "review",
            capability: "review",
            subject: "a".repeat(40),
            resource: "workspace",
            mutates: false,
            requirements: [],
          },
        ],
        edges: [
          { from: "repair", to: "build-after-repair" },
          { from: "build-after-repair", to: "unit-after-repair" },
          { from: "unit-after-repair", to: "review-after-repair" },
        ],
      },
      "verification_failure",
      30,
    );
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 31), true);
    const repairClaim = tasks.claim("worker", 32, 1000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
    })!;
    assert.match(repairClaim.problem, /verify/);
    assert.match(repairClaim.problem, /VERIFICATION_ENVIRONMENT:unit:VERIFICATION_EXIT_127/);
    assert.match(repairClaim.problem, /RequirementSnapshot revision: 3/);
    assert.match(repairClaim.problem, /repair-snapshot-v2/);
    assert.match(
      repairClaim.problem,
      /Progress update protocol:[\s\S]*Before the first tool call[\s\S]*After each meaningful batch of tool calls[\s\S]*current focus[\s\S]*confirmed finding[\s\S]*next action/i,
    );
    assert.match(repairClaim.problem, /Do not expose hidden chain-of-thought/i);
    assert.match(
      repairClaim.problem,
      /Node completion criterion:[\s\S]*code edits required by this node[\s\S]*do not return blocked because build, test, review, publication, or MR\/PR execution is unavailable here/i,
    );
    assert.ok(
      repairClaim.problem.lastIndexOf("Node completion criterion:") >
        repairClaim.problem.lastIndexOf("RequirementSnapshot revision: 3"),
    );
    tasks.complete(
      repairClaim,
      "repair complete",
      33,
      { repositoryUrl: "https://example.test/repo.git", repositoryBranch: "main", commitSha: "a".repeat(40) },
      [],
      {
        baseCommit: "a".repeat(40),
        changedFiles: ["src/fix.ts"],
        addedFiles: [],
        deletedFiles: [],
        diffStat: { filesChanged: 1, insertions: 2, deletions: 1 },
        contentRevision: "b".repeat(64),
      },
      undefined,
      baseEnvironmentBinding,
    );
    assert.equal(await scheduler.reconcileOne(work.workItemId, "alice", "team", "hub", 34), true);
    assert.equal(workStore.getDagContext(work.workItemId).facts["workspace.changed"], true);
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Dynamic DAG final review resolves the inherited workspace on a policy replan", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-shared-reviewer-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    const modelConfig = {
      providerId: "router",
      model: "review-model",
      baseUrl: "https://router.example/v1",
      wireApi: "responses" as const,
      allowedEnvNames: ["OPENAI_API_KEY"],
    };
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDefinition({
      id: "shared-reviewer",
      displayName: "Shared Reviewer",
      capabilities: ["review"],
      keywords: [],
      active: true,
    });
    experts.putDeployment({
      id: "ota-ro",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
      active: true,
      executor: { backend: "codex", modelConfig },
    });
    experts.putDeployment({
      id: "shared-reviewer-ro",
      expertId: "shared-reviewer",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
      executor: { backend: "codex", modelConfig },
    });
    workStore.putSharedReviewerConfig({ enabled: true, deploymentId: "shared-reviewer-ro", maxReworkAttempts: 2 });
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "shared-reviewer-dag",
      sourceType: "mcp",
      title: "Change OTA",
      description: "Implement and verify the requested OTA change",
      workspaceMutationAuthorization: "allowed",
      policy: {
        requiredEvidence: ["expert_result", "build", "unit_test"],
        reviewRequired: true,
        conditionalOnWorkspaceChange: true,
        publication: { required: false, approvalRequired: false },
        dagRuntimePolicy: { maxReplans: 10, replanPolicy: ["always_after_agent_turn", "on_failure"] },
      },
      expertId: "ota",
      deploymentId: "ota-ro",
      repositoryId: "repo",
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
    const current = workStore.getWorkInternal(work.workItemId);
    const basePolicyContext = repositoryPolicyContext(workStore, current, []);
    const policyContext = {
      ...basePolicyContext,
      deployment: { ...basePolicyContext.deployment, runtimeProfile: "codex-workspace-write" },
    };
    policyContext.digest = workDagPolicyContextDigest(policyContext);
    workStore.bindRequirementPolicyContext(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      current.currentRequirementRevision,
      policyContext,
      9,
    );
    const dispatch = new ExpertDispatchService(experts, tasks);
    const scheduler = new WorkDagScheduler(workStore, createExpertTaskDagAdapters(workStore, tasks, dispatch));
    const plannerInput = workStore.getDagPlannerInput(work.workItemId);
    const proposal = workStore.submitDagProposal(
      {
        workItemId: work.workItemId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: plannerInput.frozen.workRevision,
        expectedDagRevision: plannerInput.frozen.dagRevision,
        expectedRequirementRevision: plannerInput.frozen.requirementRevision,
        plannerIdentity: "test",
        plannerVersion: "1",
        plannerInputDigest: plannerInput.digest,
        reasonCode: "initial",
        graph: {
          nodes: [
            {
              id: "implement",
              kind: "agent",
              capability: "analysis",
              subject: null,
              resource: "workspace",
              mutates: true,
              requirements: [],
            },
            {
              id: "final-review",
              kind: "review",
              capability: "review",
              subject: null,
              resource: "workspace",
              mutates: false,
              requirements: [],
            },
          ],
          edges: [{ from: "implement", to: "final-review" }],
        },
      },
      10,
    );
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));
    assert.equal(
      workStore.getDagRevision(work.workItemId, 1).graph.nodes.find((node) => node.id === "final-review")?.resource,
      "workspace",
    );
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 11), true);
    const implementation = tasks.claim("worker", 12, 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
    })!;
    const attempt = workStore.getActiveAttempt(work.workItemId);
    assert.ok(
      attempt,
      JSON.stringify({
        work: workStore.getWorkInternal(work.workItemId),
        executions: workStore.listDagExecutions(work.workItemId),
      }),
    );
    const workspace = workStore.getWorkspaceForResource(attempt!.workAttemptId, "workspace")!;
    workStore.assignWorkspaceOwner(
      workspace.workspaceId,
      "worker",
      "/srv/work/" + workspace.workspaceKey,
      12,
      "a".repeat(40),
    );
    tasks.complete(implementation, "implementation complete", 13, {
      repositoryUrl: "https://example.test/repo.git",
      repositoryBranch: "main",
      commitSha: "a".repeat(40),
    });
    assert.equal(await scheduler.reconcileOne(work.workItemId, "alice", "team", "hub", 14), true);
    const originalAttempt = workStore.getActiveAttempt(work.workItemId)!;
    const beforeReplan = workStore.getWorkInternal(work.workItemId);
    workStore.finishWorkAttempt(
      work.workItemId,
      originalAttempt.workAttemptId,
      "alice",
      "team",
      beforeReplan.stateRevision,
      "succeeded",
      "waiting_review",
      15,
    );
    const waitingForReview = workStore.getWorkInternal(work.workItemId);
    const policyReplanAttempt = workStore.createWorkAttempt(
      work.workItemId,
      "alice",
      "team",
      waitingForReview.stateRevision,
      {
        reason: "policy_replan",
        expertId: "ota",
        deploymentId: "ota-ro",
        deploymentConfigVersion: 1,
        parentWorkAttemptId: originalAttempt.workAttemptId,
      },
      16,
    );
    assert.equal(policyReplanAttempt.workspaceId, null);
    assert.equal(
      resolveReviewWorkspace(workStore, policyReplanAttempt, "workspace")?.workspaceId,
      workspace.workspaceId,
    );
    assert.equal(workStore.getActiveAttempt(work.workItemId)?.workAttemptId, policyReplanAttempt.workAttemptId);
    assert.equal(workStore.getActiveAttempt(work.workItemId)?.workspaceId, null);
    assert.equal(
      workStore.getWorkspaceForResource(policyReplanAttempt.workAttemptId, "workspace")?.workspaceId,
      workspace.workspaceId,
    );
    const activeDag = workStore.getDagRevision(
      work.workItemId,
      workStore.getWorkInternal(work.workItemId).currentDagRevision,
    );
    assert.equal(activeDag.graph.nodes.find((node) => node.id === "final-review")?.resource, "workspace");
    assert.deepEqual(workStore.evaluateDagCompletion(work.workItemId).readyNodeIds, ["final-review"]);
    const currentForReview = workStore.getWorkInternal(work.workItemId);
    const reviewNode = activeDag.graph.nodes.find((node) => node.id === "final-review")!;
    const reviewClaim = workStore.claimDagNode(
      work.workItemId,
      "alice",
      "team",
      "final-review",
      "review-test",
      currentForReview.stateRevision,
      currentForReview.currentDagRevision,
      17,
      30_000,
    );
    const runningReview = workStore.startDagNodeExecution(
      reviewClaim.nodeExecutionId,
      "review-test",
      reviewClaim.fence,
      18,
    );
    assert.equal(tasks.getByIdempotency("alice", "team", "dag:" + reviewClaim.idempotencyKey), null);
    assert.equal(workStore.getActiveAttempt(work.workItemId)?.workAttemptId, policyReplanAttempt.workAttemptId);
    assert.equal(workStore.getActiveAttempt(work.workItemId)?.workspaceId, null);
    const originalGetDagContext = workStore.getDagContext.bind(workStore);
    workStore.getDagContext = ((workItemId: string) => {
      const context = originalGetDagContext(workItemId);
      return {
        ...context,
        evidence: [
          ...context.evidence,
          {
            type: "unit_test",
            subject: currentForReview.currentSubjectRevision,
            passed: true,
            stale: false,
            sourceExecutionId: "verification-execution-123",
            contractVersion: "1",
          },
        ],
      };
    }) as WorkOrchestrationStore["getDagContext"];
    const reviewAdapter = createExpertTaskDagAdapters(workStore, tasks, dispatch).find(
      (adapter) => adapter.kind === "review",
    )!;
    const reviewResult = await reviewAdapter.execute({
      work: workStore.getWork(work.workItemId, "alice", "team"),
      node: reviewNode,
      execution: runningReview,
      dagRevision: currentForReview.currentDagRevision,
      signal: new AbortController().signal,
    });
    assert.ok("kind" in reviewResult && reviewResult.kind === "deferred");
    assert.match(reviewResult.externalRef, /^expert-task/);
    const reviewer = tasks.claim("worker", 19, 30_000, "shared-reviewer", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.ok(reviewer, JSON.stringify(workStore.listDagExecutions(work.workItemId)));
    const reviewerTask = tasks.get(reviewer.taskId, "alice", "team");
    assert.equal(reviewerTask.workAttemptId, policyReplanAttempt.workAttemptId);
    assert.equal(reviewerTask.workspaceKey, workspace.workspaceKey);
    assert.equal(reviewer.deploymentSnapshot?.deploymentId, "shared-reviewer-ro");
    assert.equal(reviewerTask.sourceClient, "work_dag_shared_review");
    assert.equal(reviewer.executionWorkspaceAccess, "read-only");
    assert.match(reviewer.problem, /Subject revision/);
    assert.match(reviewer.problem, /Execution summary/);
    assert.match(reviewer.problem, /Current verification evidence/);
    assert.match(reviewer.problem, /"type":"unit_test","status":"passed","source":"dynamic_dag"/);
    assert.match(reviewer.problem, /verification-execution-123/);
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mutating workspace node synchronizes existing primary repo resource subject to prevent split-brain", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-subject-sync-"));
  const file = join(dir, "runtime.db");
  const experts = new ExpertStore(file);
  const tasks = new ExpertTaskStore(file);
  const workStore = new WorkOrchestrationStore(file);
  try {
    const modelConfig = {
      providerId: "router",
      model: "test",
      baseUrl: "https://router.example/v1",
      wireApi: "responses" as const,
      allowedEnvNames: ["OPENAI_API_KEY"],
    };
    experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
    experts.putDeployment({
      id: "ota-rw",
      expertId: "ota",
      repositoryIds: ["repo"],
      repositories: [{ id: "repo", url: "https://example.test/repo.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
      active: true,
      executor: { backend: "codex", modelConfig },
    });
    const work = workStore.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "subject-sync",
      sourceType: "mcp",
      title: "Fix repo",
      description: "Inspect then edit via workspace alias",
      workspaceMutationAuthorization: "allowed",
      policy: {
        requiredEvidence: [],
        reviewRequired: false,
        publication: { required: false, approvalRequired: false },
      },
      expertId: "ota",
      deploymentId: "ota-rw",
      repositoryId: "repo",
    });
    workStore.ensureRequirementSnapshot(work.workItemId);
    const input = workStore.getDagPlannerInput(work.workItemId);
    const proposal = workStore.submitDagProposal(
      {
        workItemId: work.workItemId,
        principalId: "alice",
        scope: "team",
        expectedWorkRevision: input.frozen.workRevision,
        expectedDagRevision: 0,
        expectedRequirementRevision: input.frozen.requirementRevision,
        plannerIdentity: "test",
        plannerVersion: "1",
        plannerInputDigest: input.digest,
        reasonCode: "initial",
        graph: {
          nodes: [
            {
              id: "inspect",
              kind: "agent",
              capability: "analysis",
              subject: null,
              resource: "repo:repo",
              mutates: false,
              requirements: [],
            },
            {
              id: "edit",
              kind: "agent",
              capability: "code_change",
              subject: null,
              resource: "workspace",
              mutates: true,
              requirements: [],
            },
          ],
          edges: [{ from: "inspect", to: "edit" }],
        },
      },
      10,
    );
    assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));

    const dispatch = new ExpertDispatchService(experts, tasks);
    const scheduler = new WorkDagScheduler(workStore, createExpertTaskDagAdapters(workStore, tasks, dispatch));
    const baseCommit = "a".repeat(40);
    const contentRev = "b".repeat(64);

    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 11), true);
    const inspectClaim = tasks.claim("worker", 12, 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
    })!;
    tasks.complete(inspectClaim, "inspected", 13, {
      repositoryUrl: "https://example.test/repo.git",
      repositoryBranch: "main",
      commitSha: baseCommit,
    });
    assert.equal(await scheduler.reconcileOne(work.workItemId, "alice", "team", "hub", 14), true);
    assert.equal(workStore.listDagResourceSubjects(work.workItemId)["repo:repo"], baseCommit);

    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 15), true);
    const editClaim = tasks.claim("worker", 16, 30_000, "ota", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
    })!;
    tasks.complete(
      editClaim,
      "edited",
      17,
      { repositoryUrl: "https://example.test/repo.git", repositoryBranch: "main", commitSha: baseCommit },
      [],
      {
        baseCommit,
        changedFiles: ["src/a.c"],
        addedFiles: [],
        deletedFiles: [],
        diffStat: { filesChanged: 1, insertions: 2, deletions: 0 },
        contentRevision: contentRev,
      },
    );
    assert.equal(await scheduler.reconcileOne(work.workItemId, "alice", "team", "hub", 18), true);
    assert.equal(workStore.listDagResourceSubjects(work.workItemId)["repo:repo"], "workspace:" + contentRev);
    assert.equal(workStore.getDagContext(work.workItemId).resourceSubjects?.["repo:repo"], "workspace:" + contentRev);
  } finally {
    workStore.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("INVALID_CLAUDE_REQUEST is preserved as a non-retryable executor failure code", () => {
  for (const code of ["INVALID_CLAUDE_REQUEST", "INVALID_CLAUDE_MAX_TURNS", "INVALID_CODEX_REQUEST"]) {
    assert.equal(safeExecutorFailureCode(code), code);
    assert.equal(executorFailureDisposition(code), "non_retryable");
  }
});
