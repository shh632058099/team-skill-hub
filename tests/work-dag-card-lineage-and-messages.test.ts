import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentCollaborationService } from "../src/expert-platform/agent-collaboration-service.js";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { PersistentWorkerRegistry } from "../src/expert-platform/persistent-worker-registry.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { projectWorkDagCards } from "../src/expert-platform/work-dag-card-projection.js";
import type { DagGraph } from "../src/expert-platform/work-dag.js";

function acceptGraph(
  work: WorkOrchestrationStore,
  workItemId: string,
  expectedDagRevision: number,
  reasonCode: string,
  graph: DagGraph,
  now = Date.now(),
) {
  const input = work.getDagPlannerInput(workItemId);
  const proposal = work.submitDagProposal(
    {
      workItemId,
      principalId: "alice",
      scope: "team-a",
      expectedWorkRevision: input.frozen.workRevision,
      expectedDagRevision,
      expectedRequirementRevision: input.frozen.requirementRevision,
      plannerIdentity: "test-planner",
      plannerVersion: "1",
      plannerInputDigest: input.digest,
      reasonCode,
      graph,
    },
    now,
  );
  assert.equal(proposal.status, "accepted", JSON.stringify(proposal.decisionCodes));
  return proposal;
}

test("durable card lineage tracks pending, dispatched, retained, superseded, and rework cards with full structured handoffs and gate status", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dag-card-lineage-"));
  const db = path.join(dir, "runtime.sqlite");
  const work = new WorkOrchestrationStore(db);
  try {
    const item = work.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "lineage-1",
      sourceType: "mcp",
      title: "Fix CRC and verify",
      description: "Analyze, repair, and verify CRC",
      workspaceMutationAuthorization: "allowed",
    });
    work.ensureRequirementSnapshot(item.workItemId);

    const rev1Graph: DagGraph = {
      nodes: [
        {
          id: "arch",
          kind: "agent",
          capability: "design",
          resource: "workspace",
          subject: null,
          mutates: false,
          requirements: [],
        },
        {
          id: "impl",
          kind: "agent",
          capability: "code_change",
          resource: "workspace",
          subject: null,
          mutates: true,
          requirements: [],
        },
        {
          id: "review-1",
          kind: "review",
          capability: "review",
          resource: "workspace",
          subject: null,
          mutates: false,
          requirements: [],
        },
      ],
      edges: [
        { from: "arch", to: "impl" },
        { from: "impl", to: "review-1" },
      ],
    };
    acceptGraph(work, item.workItemId, 0, "initial", rev1Graph, 1000);

    // Durable lineage rows created for all 3 pending nodes
    const lineage1 = work.listDagCardLineage(item.workItemId);
    assert.equal(lineage1.length, 3);
    assert.ok(lineage1.every((entry) => entry.status === "active" && entry.originDagRevision === 1));

    // Complete "arch" with rich structured handoff + artifact + evidence
    const workNow = work.getWork(item.workItemId, "alice", "team-a");
    const claimedArch = work.claimDagNode(
      item.workItemId,
      "alice",
      "team-a",
      "arch",
      "sched",
      workNow.stateRevision,
      1,
      1100,
      30_000,
    );
    work.startDagNodeExecution(claimedArch.nodeExecutionId, "sched", claimedArch.fence, 1150);
    work.reconcileDagNodeResult(
      claimedArch.nodeExecutionId,
      "sched",
      claimedArch.fence,
      {
        status: "succeeded",
        summary: "Architecture notes complete",
        handoff: {
          decision: "Use lookup-table CRC32",
          impact: "2.4x faster OTA verification",
          assumptions: ["Little-endian ARM target"],
          unresolved: ["Confirm RAM budget for 1KB table"],
          risks: ["Flash footprint +1KB"],
          suggestedNextAction: "Implement table-driven CRC32 in src/crc.c",
        },
        artifacts: [
          { artifactId: "art-arch-1", type: "report", ref: "artifacts/crc-design.md", subjectRevision: "sha-1" },
        ],
        evidence: [
          { type: "expert_result", passed: true, subjectRevision: "sha-1", verifierIdentity: "team-skill-hub" },
        ],
      },
      1200,
    );

    // Add comment on arch at revision 1
    work.addDagCardComment({
      workItemId: item.workItemId,
      dagRevision: 1,
      nodeId: "arch",
      body: "Confirmed 1KB table fits in SRAM.",
      actor: { kind: "human", id: "alice", source: "admin_ui" },
      now: 1250,
    });

    // Replan to revision 2 (review_rework): retain "arch", supersede "impl" & "review-1", introduce "impl-rework"
    const rev2Graph: DagGraph = {
      nodes: [
        {
          id: "arch",
          kind: "agent",
          capability: "design",
          resource: "workspace",
          subject: null,
          mutates: false,
          requirements: [],
        },
        {
          id: "impl-rework",
          kind: "agent",
          capability: "code_change",
          resource: "workspace",
          subject: null,
          mutates: true,
          requirements: [],
        },
      ],
      edges: [{ from: "arch", to: "impl-rework" }],
    };
    acceptGraph(work, item.workItemId, 1, "review_rework", rev2Graph, 1500);

    const lineage2 = work.listDagCardLineage(item.workItemId);
    const archLineage = lineage2.find((l) => l.nodeId === "arch");
    const implLineage = lineage2.find((l) => l.nodeId === "impl");
    const reworkLineage = lineage2.find((l) => l.nodeId === "impl-rework");
    assert.equal(archLineage?.status, "retained");
    assert.equal(archLineage?.originDagRevision, 1);
    assert.equal(archLineage?.latestDagRevision, 2);
    assert.equal(implLineage?.status, "superseded");
    assert.equal(implLineage?.supersededAtRevision, 2);
    assert.equal(reworkLineage?.status, "active");
    assert.equal(reworkLineage?.originDagRevision, 2);
    assert.ok(reworkLineage?.reworkFromCardId, "rework node must link to originating card");
    assert.equal(reworkLineage?.causeFindingRef, "review_rework:r1");

    const flow = projectWorkDagCards(
      2,
      rev2Graph,
      work.listDagExecutions(item.workItemId),
      work.listDagWaits(item.workItemId),
      {
        workItemId: item.workItemId,
        acceptedRevisions: work
          .listDagRevisions(item.workItemId)
          .map((r) => ({ revision: r.revision, graph: r.graph })),
        lineage: lineage2,
        artifacts: work.listDagArtifacts(item.workItemId),
        evidence: work.listDagEvidence(item.workItemId),
      },
    );
    assert.ok(flow);
    const archCard = flow.columns.flatMap((c) => c.cards).find((c) => c.nodeId === "arch")!;
    assert.equal(archCard.cardId, `${item.workItemId}/1/arch`);
    assert.equal(archCard.lineageState, "retained");
    assert.equal(archCard.nodeExecutionId, claimedArch!.nodeExecutionId);
    assert.equal(archCard.executionHistory.length, 1);
    assert.equal(archCard.handoff?.decision, "Use lookup-table CRC32");
    assert.equal(archCard.handoff?.impact, "2.4x faster OTA verification");
    assert.deepEqual(archCard.handoff?.unresolved, ["Confirm RAM budget for 1KB table"]);
    assert.equal(archCard.handoff?.suggestedNextAction, "Implement table-driven CRC32 in src/crc.c");
    assert.equal(archCard.artifacts.length, 1);
    assert.equal(archCard.evidence.length, 1);
    assert.equal(archCard.gateStatus.state, "passed");

    const reworkCard = flow.columns.flatMap((c) => c.cards).find((c) => c.nodeId === "impl-rework")!;
    assert.equal(reworkCard.cardId, `${item.workItemId}/2/impl-rework`);
    assert.equal(reworkCard.lineageState, "active");
    assert.ok(reworkCard.reworkFromCardId);
    assert.equal(reworkCard.gateStatus.state, "not_started");

    assert.equal(flow.supersededCards.length, 2);
    const supersededImpl = flow.supersededCards.find((c) => c.nodeId === "impl");
    assert.equal(supersededImpl?.lineageState, "superseded");
    assert.equal(supersededImpl?.supersededAtRevision, 2);
  } finally {
    work.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-card linked messages from running node 4 to completed predecessor node 2 dispatch read-only child without reopening node 2 and appear on both cards", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dag-card-messages-"));
  const db = path.join(dir, "runtime.sqlite");
  const experts = new ExpertStore(db);
  const tasks = new ExpertTaskStore(db);
  const work = new WorkOrchestrationStore(db);
  const workers = new PersistentWorkerRegistry(db);
  try {
    experts.putDefinition({
      id: "architect",
      displayName: "Architect",
      capabilities: ["arch"],
      keywords: ["arch"],
      active: true,
    });
    experts.putDefinition({
      id: "developer",
      displayName: "Developer",
      capabilities: ["dev"],
      keywords: ["dev"],
      active: true,
    });
    experts.putDeployment({
      id: "arch-ro",
      expertId: "architect",
      repositoryIds: ["ota-repo"],
      repositories: [{ id: "ota-repo", url: "http://gitlab.example.test/firmware/ota.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-readonly",
      active: true,
    });
    experts.putDeployment({
      id: "dev-rw",
      expertId: "developer",
      repositoryIds: ["ota-repo"],
      repositories: [{ id: "ota-repo", url: "http://gitlab.example.test/firmware/ota.git", branch: "main" }],
      principals: ["alice"],
      runtimeProfile: "codex-workspace-write",
      active: true,
    });
    const now = Date.now();
    workers.enroll("worker-arch", ["arch"]);
    workers.approve("worker-arch");
    workers.recordHeartbeat("worker-arch", now, "architect");

    const item = work.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "msg-flow-1",
      sourceType: "mcp",
      title: "Implement feature with arch consult",
      description: "Node 2 designs, node 4 implements and consults node 2 architect",
      expertId: "developer",
      deploymentId: "dev-rw",
      repositoryId: "ota-repo",
      workspaceMutationAuthorization: "allowed",
    });
    work.ensureRequirementSnapshot(item.workItemId);
    const graph: DagGraph = {
      nodes: [
        {
          id: "node-2-arch",
          kind: "agent",
          capability: "design",
          resource: "workspace",
          subject: null,
          mutates: false,
          requirements: [],
        },
        {
          id: "node-4-impl",
          kind: "agent",
          capability: "code_change",
          resource: "workspace",
          subject: null,
          mutates: true,
          requirements: [],
        },
      ],
      edges: [{ from: "node-2-arch", to: "node-4-impl" }],
    };
    acceptGraph(work, item.workItemId, 0, "initial", graph, now);

    const refreshed = work.getWork(item.workItemId, "alice", "team-a");
    const attempt = work.createWorkAttempt(item.workItemId, "alice", "team-a", refreshed.stateRevision, {
      reason: "initial",
      expertId: "developer",
      deploymentId: "dev-rw",
      deploymentConfigVersion: 1,
    });

    // Complete node-2-arch first
    const workBefore2 = work.getWork(item.workItemId, "alice", "team-a");
    const exec2 = work.claimDagNode(
      item.workItemId,
      "alice",
      "team-a",
      "node-2-arch",
      "sched",
      workBefore2.stateRevision,
      1,
      now + 10,
      30_000,
    );
    work.startDagNodeExecution(exec2.nodeExecutionId, "sched", exec2.fence, now + 15);
    work.reconcileDagNodeResult(
      exec2.nodeExecutionId,
      "sched",
      exec2.fence,
      { status: "succeeded", summary: "Arch done" },
      now + 20,
    );

    // Start node-4-impl and bind an active ExpertTask with collaboration token
    const workBefore4 = work.getWork(item.workItemId, "alice", "team-a");
    const exec4 = work.claimDagNode(
      item.workItemId,
      "alice",
      "team-a",
      "node-4-impl",
      "sched",
      workBefore4.stateRevision,
      1,
      now + 30,
      30_000,
    );
    work.startDagNodeExecution(exec4.nodeExecutionId, "sched", exec4.fence, now + 35);
    work.setDagExecutionExternalRef(
      exec4.nodeExecutionId,
      "sched",
      exec4.fence,
      "expert-task-key:dag:" + exec4.idempotencyKey,
      now + 36,
    );
    const parentTask = tasks.submit({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "dag:" + exec4.idempotencyKey,
      sourceClient: "work_dag",
      problem: "Implement node 4",
      expertId: "developer",
      deploymentId: "dev-rw",
      repositoryId: "ota-repo",
      workItemId: item.workItemId,
      workAttemptId: attempt.workAttemptId,
    });
    const claimedParent = tasks.claim("worker-dev", now + 40, 30_000, "developer", {
      backend: "codex",
      runtimeProfiles: ["codex-workspace-write"],
    })!;
    assert.equal(claimedParent.taskId, parentTask.taskId);
    const executionToken = claimedParent.collaborationToken!;
    assert.ok(executionToken);

    const collab = new AgentCollaborationService(
      tasks,
      experts,
      new ExpertDispatchService(experts, tasks),
      work,
      workers,
    );
    const result = collab.execute({
      mode: "consultation",
      tenantId: "team-a",
      executionToken,
      expertId: "architect",
      question: "Should CRC table live in flash or SRAM?",
      context: "Current SRAM headroom is 4KB",
      targetNodeId: "node-2-arch",
    });
    assert.equal(result.advisoryOnly, true);
    assert.equal(result.targetNodeId, "node-2-arch");

    // Predecessor node-2-arch MUST NOT be reopened or rerun!
    const node2Execs = work.listDagExecutions(item.workItemId).filter((e) => e.nodeId === "node-2-arch");
    assert.equal(node2Execs.length, 1);
    assert.equal(node2Execs[0]!.state, "succeeded");
    assert.equal(node2Execs[0]!.generation, 1);

    // Message is visible on BOTH source card (node-4-impl) and target card (node-2-arch)
    const node4Msgs = work.listDagCardMessages(item.workItemId, "node-4-impl");
    const node2Msgs = work.listDagCardMessages(item.workItemId, "node-2-arch");
    assert.equal(node4Msgs.length, 1);
    assert.equal(node2Msgs.length, 1);
    assert.equal(node4Msgs[0]!.messageId, node2Msgs[0]!.messageId);
    assert.equal(node4Msgs[0]!.sourceCardId, `${item.workItemId}/1/node-4-impl`);
    assert.equal(node4Msgs[0]!.targetCardId, `${item.workItemId}/1/node-2-arch`);
    assert.equal(node4Msgs[0]!.childTaskId, result.childTaskId);
    assert.equal(node4Msgs[0]!.consumableByNodeExecutionId, exec4.nodeExecutionId);

    // Complete advisory child task and verify synced reply appears on both cards
    const claimedChild = tasks.claim("worker-arch", now + 50, 30_000, "architect", {
      backend: "codex",
      runtimeProfiles: ["codex-readonly"],
    })!;
    assert.equal(claimedChild.taskId, result.childTaskId);
    assert.equal(claimedChild.executionWorkspaceAccess, "read-only");
    tasks.complete(claimedChild, "Keep CRC table in const flash (.rodata); zero SRAM cost.", now + 60);
    const childTask = tasks.get(result.childTaskId, "alice", "team-a");
    work.syncDagCardMessageFromTask(node4Msgs[0]!.messageId, childTask, now + 65);

    const answeredOnTarget = work.listDagCardMessages(item.workItemId, "node-2-arch")[0]!;
    assert.equal(answeredOnTarget.status, "answered");
    assert.match(answeredOnTarget.replyText ?? "", /const flash/);

    // Human UI card message rejects stale revision, supports idempotency + new requestVersion, and never reopens node-2-arch
    assert.throws(
      () =>
        work.addDagCardMessage({
          workItemId: item.workItemId,
          expectedDagRevision: 99,
          sourceNodeId: "node-4-impl",
          targetNodeId: "node-2-arch",
          targetExpertId: "architect",
          initiatorKind: "human",
          senderId: "alice",
          question: "Double check endianness",
          now: now + 70,
        }),
      /STALE_DAG_REVISION/,
    );
    const humanMsg1 = work.addDagCardMessage({
      workItemId: item.workItemId,
      expectedDagRevision: 1,
      sourceNodeId: "node-4-impl",
      targetNodeId: "node-2-arch",
      targetExpertId: "architect",
      initiatorKind: "human",
      senderId: "alice",
      question: "Double check endianness",
      now: now + 75,
    });
    const humanMsg1Replay = work.addDagCardMessage({
      workItemId: item.workItemId,
      expectedDagRevision: 1,
      sourceNodeId: "node-4-impl",
      targetNodeId: "node-2-arch",
      targetExpertId: "architect",
      initiatorKind: "human",
      senderId: "alice",
      question: "  Double check endianness  ",
      now: now + 76,
    });
    assert.equal(humanMsg1Replay.messageId, humanMsg1.messageId);
    const humanMsg2 = work.addDagCardMessage({
      workItemId: item.workItemId,
      expectedDagRevision: 1,
      sourceNodeId: "node-4-impl",
      targetNodeId: "node-2-arch",
      targetExpertId: "architect",
      initiatorKind: "human",
      senderId: "alice",
      question: "Double check endianness",
      requestVersion: 2,
      now: now + 77,
    });
    assert.notEqual(humanMsg2.messageId, humanMsg1.messageId);
    assert.equal(work.listDagExecutions(item.workItemId).filter((e) => e.nodeId === "node-2-arch").length, 1);
  } finally {
    workers.close();
    work.close();
    tasks.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
