import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DagExternalOutcomeUnknownError,
  WorkDagScheduler,
  type WorkDagExecutionContext,
} from "../src/expert-platform/work-dag-engine.js";
import {
  ExternalActionRegistry,
  assertExternalActionExecutionContractBinding,
  externalActionCapabilityDescriptor,
  createExternalActionDagAdapters,
} from "../src/expert-platform/work-dag-external-adapters.js";
import {
  withExternalActionCapabilities,
  workflowOnlyDagPolicyContext,
} from "../src/expert-platform/work-dag-policy-context.js";
import { validateDagProposal } from "../src/expert-platform/work-dag-policy.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import {
  createCapabilityDescriptor,
  createExecutionContractSnapshot,
} from "../src/expert-platform/capability-provider.js";
import { stableDigest } from "../src/expert-platform/work-dag.js";

function externalWorkflow(store: WorkOrchestrationStore) {
  const base = store.getWorkflow("investigation").definition;
  store.putWorkflow("external-only", 1, {
    ...structuredClone(base),
    validation: { requiredEvidence: [], required: [] },
    review: { required: false },
    completion: { require: ["no_unresolved_blocker"] },
    publication: { required: false, mode: "work_branch", approvalRequired: false },
    graph: { mode: "dynamic-dag" },
  } as typeof base);
  return store.getWorkflow("external-only");
}

test("validator rejects an external action capability that is not registered in pinned policy context", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-external-policy-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const workflow = externalWorkflow(store);
    const policy = workflowOnlyDagPolicyContext(workflow.workflowId, workflow.version, workflow.definition);
    const result = validateDagProposal(
      {
        nodes: [
          {
            id: "ticket",
            kind: "external_action",
            capability: "ticket.create",
            subject: null,
            resource: "external:tickets",
            mutates: true,
            requirements: [],
          },
        ],
        edges: [],
      },
      workflow.definition,
      [],
      { policyContext: policy },
    );
    assert.ok(result.codes.includes("PLAN_EXECUTOR_CAPABILITY_UNAVAILABLE"));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trusted external-action mutation metadata cannot be understated by the planner", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-external-mutation-policy-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const workflow = externalWorkflow(store);
    const registry = new ExternalActionRegistry();
    registry.register({
      capability: "deploy.start",
      mutates: true,
      resourcePrefix: "external:prod",
      execute: async () => ({ status: "succeeded" }),
    });
    const basePolicy = workflowOnlyDagPolicyContext(workflow.workflowId, workflow.version, workflow.definition);
    const policy = withExternalActionCapabilities(basePolicy, registry.listPolicies());
    const result = validateDagProposal(
      {
        nodes: [
          {
            id: "deploy-a",
            kind: "external_action",
            capability: "deploy.start",
            subject: null,
            resource: "external:prod:a",
            mutates: false,
            requirements: [],
          },
        ],
        edges: [],
      },
      workflow.definition,
      [],
      { policyContext: policy },
    );
    assert.equal(result.accepted, false);
    assert.ok(result.codes.includes("PLAN_EXECUTOR_BEHAVIOR_MISMATCH"));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trusted mutating external actions on the same resource cannot run unordered", () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-external-mutation-conflict-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    const workflow = externalWorkflow(store);
    const registry = new ExternalActionRegistry();
    registry.register({
      capability: "deploy.start",
      mutates: true,
      resourcePrefix: "external:prod",
      execute: async () => ({ status: "succeeded" }),
    });
    const basePolicy = workflowOnlyDagPolicyContext(workflow.workflowId, workflow.version, workflow.definition);
    const policy = withExternalActionCapabilities(basePolicy, registry.listPolicies());
    const result = validateDagProposal(
      {
        nodes: ["a", "b"].map((id) => ({
          id,
          kind: "external_action" as const,
          capability: "deploy.start",
          subject: null,
          resource: "external:prod",
          mutates: true,
          requirements: [],
        })),
        edges: [],
      },
      workflow.definition,
      [],
      { policyContext: policy },
    );
    assert.equal(result.accepted, false);
    assert.ok(result.codes.includes("PLAN_PARALLEL_WRITE_CONFLICT"));
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registered external action executes through normal DAG claim and reconciliation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-external-run-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    externalWorkflow(store);
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "external-action",
      sourceType: "mcp",
      title: "Create ticket",
      description: "create external ticket",
      workflowId: "external-only",
    });
    store.ensureRequirementSnapshot(work.workItemId);
    const registry = new ExternalActionRegistry();
    let reconciled = false;
    registry.register({
      capability: "ticket.create",
      mutates: true,
      outputs: { facts: { "ticket.created": "boolean" }, artifacts: ["external_ticket"] },
      correlationRef: (context) => "ticket:" + context.execution.idempotencyKey,
      execute: async (context) => ({
        kind: "deferred",
        externalRef: "ticket:" + context.execution.idempotencyKey,
      }),
      reconcile: async () => {
        reconciled = true;
        return {
          status: "succeeded",
          summary: "TICKET-1",
          facts: [{ key: "ticket.created", value: true }],
          artifacts: [
            {
              artifactId: "ticket:TICKET-1",
              type: "external_ticket",
              ref: "TICKET-1",
              subjectRevision: null,
            },
          ],
        };
      },
    });
    const provider = registry.resolveProvider("ticket.create");
    assert.equal(provider.descriptor().providerClass, "plugin");
    assert.equal(provider.descriptor().sideEffectClass, "external_mutation");
    assert.equal(provider.descriptor().idempotency, "reconcile_before_retry");

    const basePolicy = workflowOnlyDagPolicyContext("external-only", 1, store.getWorkflow("external-only").definition);
    const policy = withExternalActionCapabilities(basePolicy, registry.listPolicies());
    const current = store.getWorkInternal(work.workItemId);
    store.bindRequirementPolicyContext(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      current.currentRequirementRevision,
      policy,
      5,
    );
    const input = store.getDagPlannerInput(work.workItemId);
    const proposal = store.submitDagProposal({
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
            id: "ticket",
            kind: "external_action",
            capability: "ticket.create",
            subject: null,
            resource: "external:tickets",
            mutates: true,
            requirements: [],
          },
        ],
        edges: [],
      },
      policyContext: policy,
    });
    assert.equal(proposal.status, "accepted");

    const scheduler = new WorkDagScheduler(store, createExternalActionDagAdapters(registry, store));
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 10), true);
    const pendingExecution = store.listDagExecutions(work.workItemId)[0]!;
    assert.equal(pendingExecution.state, "running");
    assert.equal(await scheduler.reconcileOne(work.workItemId, "alice", "team", "hub", 11), true);
    assert.equal(reconciled, true);
    const execution = store.listDagExecutions(work.workItemId)[0]!;
    assert.equal(execution.state, "succeeded");
    assert.equal(
      store.listDagFacts(work.workItemId).some((item) => item.key === "ticket.created"),
      true,
    );
    assert.equal(
      store.listDagArtifacts(work.workItemId).some((item) => item.type === "external_ticket"),
      true,
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("correlated external action without handler reconciliation becomes outcome-unknown after lease expiry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-external-unreconcilable-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    externalWorkflow(store);
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "external-unreconcilable",
      sourceType: "mcp",
      title: "Deploy",
      description: "deploy with opaque external result",
      workflowId: "external-only",
    });
    store.ensureRequirementSnapshot(work.workItemId);
    const registry = new ExternalActionRegistry();
    registry.register({
      capability: "deploy.start",
      mutates: true,
      correlationRef: (context) => "deploy:" + context.execution.idempotencyKey,
      execute: async (context) => ({
        kind: "deferred",
        externalRef: "deploy:" + context.execution.idempotencyKey,
      }),
    });
    const basePolicy = workflowOnlyDagPolicyContext("external-only", 1, store.getWorkflow("external-only").definition);
    const policy = withExternalActionCapabilities(basePolicy, registry.listPolicies());
    const current = store.getWorkInternal(work.workItemId);
    store.bindRequirementPolicyContext(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      current.currentRequirementRevision,
      policy,
      90,
    );
    const input = store.getDagPlannerInput(work.workItemId);
    const proposal = store.submitDagProposal({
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
            id: "deploy",
            kind: "external_action",
            capability: "deploy.start",
            subject: null,
            resource: "external:prod",
            mutates: true,
            requirements: [],
          },
        ],
        edges: [],
      },
      policyContext: policy,
    });
    assert.equal(proposal.status, "accepted");

    const scheduler = new WorkDagScheduler(store, createExternalActionDagAdapters(registry, store), 1000);
    const startedAt = Date.now();
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "owner-1", startedAt), true);
    let execution = store.listDagExecutions(work.workItemId)[0]!;
    assert.equal(execution.state, "running");
    assert.equal(execution.externalRef, "deploy:" + execution.idempotencyKey);
    assert.equal(await scheduler.recoverOne(work.workItemId, "alice", "team", "owner-2", startedAt + 999), false);
    assert.equal(await scheduler.recoverOne(work.workItemId, "alice", "team", "owner-2", startedAt + 1001), true);
    execution = store.listDagExecutions(work.workItemId)[0]!;
    assert.equal(execution.state, "external_outcome_unknown");
    assert.equal(execution.externalRef, "deploy:" + execution.idempotencyKey);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unknown non-idempotent external action outcome blocks dependent mutation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-external-unknown-"));
  try {
    const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
    externalWorkflow(store);
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "external-unknown",
      sourceType: "mcp",
      title: "Deploy",
      description: "deploy then mutate",
      workflowId: "external-only",
    });
    store.ensureRequirementSnapshot(work.workItemId);
    const registry = new ExternalActionRegistry();
    registry.register({
      capability: "deploy.start",
      mutates: true,
      correlationRef: (context) => "deploy:" + context.execution.idempotencyKey,
      execute: async () => {
        throw new DagExternalOutcomeUnknownError("deploy:unknown");
      },
    });
    const basePolicy = workflowOnlyDagPolicyContext("external-only", 1, store.getWorkflow("external-only").definition);
    const policy = withExternalActionCapabilities(basePolicy, registry.listPolicies());
    const current = store.getWorkInternal(work.workItemId);
    store.bindRequirementPolicyContext(
      work.workItemId,
      "alice",
      "team",
      current.stateRevision,
      current.currentRequirementRevision,
      policy,
      15,
    );
    const input = store.getDagPlannerInput(work.workItemId);
    const proposal = store.submitDagProposal({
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
            id: "deploy",
            kind: "external_action",
            capability: "deploy.start",
            subject: null,
            resource: "external:prod",
            mutates: true,
            requirements: [],
          },
          {
            id: "after",
            kind: "wait",
            capability: "after_deploy",
            subject: null,
            resource: null,
            mutates: false,
            requirements: [],
          },
        ],
        edges: [{ from: "deploy", to: "after" }],
      },
      policyContext: policy,
    });
    assert.equal(proposal.status, "accepted");

    const scheduler = new WorkDagScheduler(store, [...createExternalActionDagAdapters(registry, store)]);
    assert.equal(await scheduler.runOne(work.workItemId, "alice", "team", "hub", 20), true);
    const execution = store.listDagExecutions(work.workItemId).find((item) => item.nodeId === "deploy")!;
    assert.equal(execution.state, "external_outcome_unknown");
    assert.deepEqual(store.evaluateDagCompletion(work.workItemId).readyNodeIds, []);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("external-action plugin preserves explicit external_outcome_unknown results for reconciliation", async () => {
  const registry = new ExternalActionRegistry();
  registry.register({
    capability: "deploy.explicit-unknown",
    mutates: true,
    execute: async () => ({ status: "external_outcome_unknown", summary: "remote outcome is uncertain" }),
    reconcile: async () => ({ status: "external_outcome_unknown", summary: "still uncertain" }),
  });
  const provider = registry.resolveProvider("deploy.explicit-unknown");
  const signal = new AbortController().signal;
  const context = {
    work: { workItemId: "work-1", activeWorkAttemptId: "attempt-1" },
    node: { mutates: true, resource: "external:prod" },
    execution: {
      nodeExecutionId: "execution-1",
      subjectRevision: null,
      resourceIdentity: "external:prod",
      startEnvironment: null,
    },
    dagRevision: 1,
    signal,
  } as unknown as WorkDagExecutionContext;
  const providerContext = {
    workItemId: "work-1",
    attemptId: "attempt-1",
    nodeExecutionId: "execution-1",
    dagRevision: 1,
    subjectRevision: null,
    resourceIdentity: "external:prod",
    environmentIdentity: null,
    policyContextDigest: "policy-digest",
  };
  const result = await provider.execute(context, providerContext, signal);
  assert.equal(result.status, "external_outcome_unknown");
  assert.equal(result.output, undefined);
  assert.ok(provider.reconcile);
  const reconciled = await provider.reconcile(context, providerContext);
  assert.equal(reconciled?.status, "external_outcome_unknown");
  assert.equal(reconciled?.output, undefined);
});

test("external-action dispatch rejects provider policy and output contract drift under the same IDs and versions", () => {
  const capability = externalActionCapabilityDescriptor();
  const original = new ExternalActionRegistry();
  original.register({
    capability: "ticket.create",
    mutates: false,
    resourcePrefix: "external:tenant-a",
    outputs: { facts: { "ticket.created": "boolean" } },
    execute: async () => ({ status: "succeeded" }),
  });
  const originalPolicy = original.getPolicy("ticket.create");
  const originalProvider = original.resolveProvider("ticket.create").descriptor();
  assert.ok(originalPolicy);
  const outputContract = {
    facts: originalPolicy.outputs?.facts ?? {},
    artifacts: originalPolicy.outputs?.artifacts ?? [],
  };
  const contract = createExecutionContractSnapshot({
    id: "external-action.ticket-create",
    version: 1,
    capability,
    provider: originalProvider,
    method: {},
    inputSchemaRef: capability.inputSchemaRef,
    inputDigest: stableDigest({
      capability: originalPolicy.capability,
      mutates: originalPolicy.mutates,
      resourcePrefix: originalPolicy.resourcePrefix ?? null,
    }),
    outputContractDigest: stableDigest(outputContract),
    resourceIdentity: "external:tenant-a",
    timeoutMs: 3_600_000,
  });
  assert.doesNotThrow(() =>
    assertExternalActionExecutionContractBinding({
      contract,
      capability,
      provider: originalProvider,
      policy: originalPolicy,
      resourceIdentity: "external:tenant-a",
    }),
  );

  const changedPrefix = new ExternalActionRegistry();
  changedPrefix.register({
    capability: "ticket.create",
    mutates: false,
    resourcePrefix: "external:tenant",
    outputs: { facts: { "ticket.created": "boolean" } },
    execute: async () => ({ status: "succeeded" }),
  });
  assert.throws(
    () =>
      assertExternalActionExecutionContractBinding({
        contract,
        capability,
        provider: changedPrefix.resolveProvider("ticket.create").descriptor(),
        policy: changedPrefix.getPolicy("ticket.create")!,
        resourceIdentity: "external:tenant-a",
      }),
    /EXTERNAL_ACTION_EXECUTION_CONTRACT_MISMATCH/,
  );

  const changedOutput = new ExternalActionRegistry();
  changedOutput.register({
    capability: "ticket.create",
    mutates: false,
    resourcePrefix: "external:tenant-a",
    outputs: { facts: { "ticket.created": "string" } },
    execute: async () => ({ status: "succeeded" }),
  });
  assert.throws(
    () =>
      assertExternalActionExecutionContractBinding({
        contract,
        capability,
        provider: changedOutput.resolveProvider("ticket.create").descriptor(),
        policy: changedOutput.getPolicy("ticket.create")!,
        resourceIdentity: "external:tenant-a",
      }),
    /EXTERNAL_ACTION_EXECUTION_CONTRACT_MISMATCH/,
  );

  const changedCapability = createCapabilityDescriptor({
    id: capability.id,
    version: capability.version,
    inputSchemaRef: capability.inputSchemaRef,
    resourceKinds: ["workspace"],
  });
  assert.throws(
    () =>
      assertExternalActionExecutionContractBinding({
        contract,
        capability: changedCapability,
        provider: originalProvider,
        policy: originalPolicy,
        resourceIdentity: "external:tenant-a",
      }),
    /EXTERNAL_ACTION_EXECUTION_CONTRACT_MISMATCH/,
  );
});
