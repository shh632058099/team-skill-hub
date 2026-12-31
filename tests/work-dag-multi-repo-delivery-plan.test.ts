import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkDagSeedPlanner } from "../src/expert-platform/work-dag-planners.js";
import type { WorkDagPlannerContext } from "../src/expert-platform/work-dag-engine.js";
import { validateDagProposal } from "../src/expert-platform/work-dag-policy.js";

function multiRepoPlannerContext(subject: string): WorkDagPlannerContext {
  const repoPolicy = (id: string) => ({
    repository: {
      repositoryId: id,
      identity: `${id}@1`,
      url: `http://gitlab.localhost:8929/ns/${id}.git`,
      defaultBranch: "master",
      publicationEnabled: true,
      changeRequestEnabled: true,
      policyDigest: "repo-policy",
      verificationCapabilities: ["build", "unit_test"],
      publicationPermissions: ["prepare-commit", "push-work-branch", "create-change-request"],
      verificationSteps: [],
    },
    deployment: {
      deploymentId: "dep-mr",
      expertId: "exp-mr",
      configVersion: 1,
      workspaceAccess: "read-write" as const,
      backend: "claude" as const,
      runtimeProfile: "default",
      digest: "dep-digest",
    },
    executorCapabilities: {
      agent: ["analysis", "code_change", "repair"],
      verification: ["build", "unit_test"],
      review: ["review"],
      approval: ["publish_work_branch", "work_completion"],
      publication: ["prepare", "push"],
      change_request: ["create"],
      wait: ["*"],
      external_action: [],
    },
  });

  return {
    work: {
      workItemId: "w-mr",
      title: "multi-repo change",
      status: "running",
      workspaceMutationAuthorization: "allowed",
      currentSubjectRevision: subject,
      repositoryId: "mr-e2e-demo-app",
      activeWorkAttemptId: "att-1",
      sourceEventResource: null,
    },
    requirementSnapshot: {
      workItemId: "w-mr",
      revision: 1,
      resolverIdentity: "builtin-intent-resolver",
      resolverVersion: "typed-v2",
      originalRequest: "update A and B",
      originalRequestDigest: "intent",
      requirements: [],
      unresolved: [],
      policyObligations: [],
      policyContextRef: "dynamic@1|organization:default@1|mr-e2e-demo-app|dep-mr",
      policyContextDigest: "policy-context",
      policyRef: "dynamic@1",
      policyDigest: "policy",
      effectiveDigest: "effective",
      createdAt: 1,
    },
    policyContext: {
      organization: {
        ref: "organization:default@1",
        digest: "org",
        allowedNodeKinds: [
          "agent",
          "verification",
          "review",
          "approval",
          "publication",
          "change_request",
          "wait",
          "external_action",
        ],
      },
      repository: repoPolicy("mr-e2e-demo-app").repository,
      deployment: repoPolicy("mr-e2e-demo-app").deployment,
      executorCapabilities: repoPolicy("mr-e2e-demo-app").executorCapabilities,
      resourcePolicies: {
        "repo:mr-e2e-demo-app": repoPolicy("mr-e2e-demo-app"),
        "repo:mr-e2e-demo-bsp": repoPolicy("mr-e2e-demo-bsp"),
      },
      limits: { maxReplans: 12, maxReworks: 2, maxTurnsPerRun: 20 },
      usage: { replansUsed: 0, reworksUsed: 0, continuationTurns: 0 },
      digest: "policy-context",
    },
    frozen: {
      workRevision: 2,
      dagRevision: 1,
      requirementRevision: 1,
      policyIdentity: "p",
      deploymentIdentity: "dep-mr@1",
      subjectRevision: subject,
      factsDigest: "f",
      evidenceDigest: "e",
      executionDigest: "x",
      environmentDigest: "env",
    },
    frozenDigest: "d",
    digest: "d",
    currentGraph: null,
    obligations: [
      { id: "build", condition: { kind: "always" }, satisfaction: { kind: "evidence", type: "build" } },
      { id: "unit", condition: { kind: "always" }, satisfaction: { kind: "evidence", type: "unit_test" } },
      {
        id: "review",
        condition: { kind: "always" },
        satisfaction: { kind: "fact", key: "review.accepted", equals: true },
      },
      {
        id: "publish",
        condition: { kind: "always" },
        satisfaction: { kind: "fact", key: "publication.succeeded", equals: true },
      },
      {
        id: "cr",
        condition: { kind: "always" },
        satisfaction: { kind: "fact", key: "change_request.created", equals: true },
      },
    ] as any,
    runtime: { subject, facts: {}, evidence: [], artifacts: [], blockers: [], cancelled: false },
    executions: [],
    facts: [],
    evidence: [],
    artifacts: [],
  };
}

test("WorkDagSeedPlanner emits per-repo prepare, push, and change_request nodes for multi-repo delivery", async () => {
  const subject = `workspace:${"a".repeat(64)}`;
  const ctx = multiRepoPlannerContext(subject);
  ctx.runtime = { ...ctx.runtime, facts: { ...ctx.runtime.facts, "workspace.changed_repositories": "mr-e2e-demo-app,mr-e2e-demo-bsp" } };
  const planner = new WorkDagSeedPlanner();
  const graph = await planner.propose(ctx, "replan");

  const prepares = graph.nodes.filter((n) => n.kind === "publication" && n.capability === "prepare");
  const pushes = graph.nodes.filter((n) => n.kind === "publication" && n.capability === "push");
  const crs = graph.nodes.filter((n) => n.kind === "change_request" && n.capability === "create");

  assert.deepEqual(
    prepares.map((n) => n.resource).sort(),
    ["repo:mr-e2e-demo-app", "repo:mr-e2e-demo-bsp"],
  );
  assert.deepEqual(
    pushes.map((n) => n.resource).sort(),
    ["repo:mr-e2e-demo-app", "repo:mr-e2e-demo-bsp"],
  );
  assert.deepEqual(
    crs.map((n) => n.resource).sort(),
    ["repo:mr-e2e-demo-app", "repo:mr-e2e-demo-bsp"],
  );

  for (const node of [...prepares, ...pushes, ...crs]) {
    assert.equal(node.subject, subject);
  }

  // Every push depends on its matching prepare; every CR depends on its matching push.
  for (const repo of ["repo:mr-e2e-demo-app", "repo:mr-e2e-demo-bsp"]) {
    const prep = prepares.find((n) => n.resource === repo)!;
    const push = pushes.find((n) => n.resource === repo)!;
    const cr = crs.find((n) => n.resource === repo)!;
    assert.ok(graph.edges.some((e) => e.from === prep.id && e.to === push.id));
    assert.ok(graph.edges.some((e) => e.from === push.id && e.to === cr.id));
  }

  const validation = validateDagProposal(graph, ctx.obligations, {
    runtime: ctx.runtime,
    executions: [],
    policyContext: ctx.policyContext,
    outstandingOnly: true,
    reasonCode: "replan",
  });
  assert.equal(validation.accepted, true, `Expected valid DAG, got: ${JSON.stringify(validation)}`);
});

test("WorkDagSeedPlanner refuses delivery without a valid nonempty changed repository set", async () => {
  const planner = new WorkDagSeedPlanner();
  for (const fact of [undefined, "", "mr-e2e-demo-app,unknown"]) {
    const ctx = multiRepoPlannerContext(`workspace:${"c".repeat(64)}`);
    if (fact !== undefined) ctx.runtime = { ...ctx.runtime, facts: { ...ctx.runtime.facts, "workspace.changed_repositories": fact } };
    await assert.rejects(() => planner.propose(ctx, "replan"), /WORKSPACE_CHANGED_REPOSITORIES_INVALID/);
  }
});

test("WorkDagSeedPlanner excludes unchanged repositories when workspace.changed_repositories is recorded", async () => {
  const subject = `workspace:${"b".repeat(64)}`;
  const ctx = multiRepoPlannerContext(subject);
  const commonPolicy = {
    ...ctx.policyContext.resourcePolicies!["repo:mr-e2e-demo-app"]!,
    repository: {
      ...ctx.policyContext.resourcePolicies!["repo:mr-e2e-demo-app"]!.repository,
      repositoryId: "mr-e2e-demo-common",
      identity: "mr-e2e-demo-common@1",
      url: "http://gitlab.localhost:8929/ns/mr-e2e-demo-common.git",
    },
  };
  ctx.policyContext.resourcePolicies!["repo:mr-e2e-demo-common"] = commonPolicy;
  const filteredCtx: WorkDagPlannerContext = {
    ...ctx,
    runtime: {
      ...ctx.runtime,
      facts: {
        ...ctx.runtime.facts,
        "workspace.changed_repositories": "mr-e2e-demo-app,mr-e2e-demo-bsp",
      },
    },
  };

  const planner = new WorkDagSeedPlanner();
  const graph = await planner.propose(filteredCtx, "replan");

  const deliveryResources = new Set(
    graph.nodes
      .filter((n) => n.kind === "publication" || n.kind === "change_request")
      .map((n) => n.resource),
  );
  assert.deepEqual([...deliveryResources].sort(), ["repo:mr-e2e-demo-app", "repo:mr-e2e-demo-bsp"]);
});

test("validateDagProposal rejects multi-repo prepare node that does not depend on all review nodes", async () => {
  const subject = `workspace:${"d".repeat(64)}`;
  const ctx = multiRepoPlannerContext(subject);
  ctx.runtime = {
    ...ctx.runtime,
    facts: { ...ctx.runtime.facts, "workspace.changed_repositories": "mr-e2e-demo-app,mr-e2e-demo-bsp" },
  };
  const planner = new WorkDagSeedPlanner();
  const baseGraph = await planner.propose(ctx, "replan");
  const baseReview = baseGraph.nodes.find((n) => n.kind === "review")!;
  assert.ok(baseReview);

  // Split into two parallel per-repo review nodes where prepare-bsp only depends on review-bsp
  const reviewApp = { ...baseReview, id: "review-app", resource: "workspace" };
  const reviewBsp = { ...baseReview, id: "review-bsp", resource: "repo:mr-e2e-demo-bsp" };
  const nonReviewNodes = baseGraph.nodes.filter((n) => n.id !== baseReview.id);
  const incomingToReview = baseGraph.edges.filter((e) => e.to === baseReview.id);
  const otherEdges = baseGraph.edges.filter((e) => e.from !== baseReview.id && e.to !== baseReview.id);
  const prepares = nonReviewNodes.filter((n) => n.kind === "publication" && n.capability === "prepare");
  const prepApp = prepares.find((n) => n.resource === "repo:mr-e2e-demo-app")!;
  const prepBsp = prepares.find((n) => n.resource === "repo:mr-e2e-demo-bsp")!;

  const partialBarrierGraph = {
    ...baseGraph,
    nodes: [...nonReviewNodes, reviewApp, reviewBsp],
    edges: [
      ...otherEdges,
      ...incomingToReview.map((e) => ({ from: e.from, to: reviewApp.id })),
      ...incomingToReview.map((e) => ({ from: e.from, to: reviewBsp.id })),
      { from: reviewApp.id, to: prepApp.id },
      { from: reviewBsp.id, to: prepBsp.id },
    ],
  };

  const invalidResult = validateDagProposal(partialBarrierGraph, ctx.obligations, {
    runtime: ctx.runtime,
    executions: [],
    policyContext: ctx.policyContext,
    outstandingOnly: true,
    reasonCode: "replan",
  });
  assert.equal(invalidResult.accepted, false);
  assert.ok(
    invalidResult.codes.includes("PLAN_PUBLICATION_WITHOUT_REVIEW"),
    `Expected PLAN_PUBLICATION_WITHOUT_REVIEW, got: ${JSON.stringify(invalidResult.codes)}`,
  );

  // Connecting ALL review nodes to ALL prepare nodes satisfies the joint review barrier.
  const fullBarrierGraph = {
    ...partialBarrierGraph,
    edges: [
      ...partialBarrierGraph.edges,
      { from: reviewApp.id, to: prepBsp.id },
      { from: reviewBsp.id, to: prepApp.id },
    ],
  };
  const validResult = validateDagProposal(fullBarrierGraph, ctx.obligations, {
    runtime: ctx.runtime,
    executions: [],
    policyContext: ctx.policyContext,
    outstandingOnly: true,
    reasonCode: "replan",
  });
  assert.equal(validResult.accepted, true, `Expected full barrier DAG valid, got: ${JSON.stringify(validResult)}`);
});
