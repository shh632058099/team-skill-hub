import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";
import { ExpertDispatchService } from "../../src/expert-platform/expert-dispatch-service.js";
import { ExpertStore } from "../../src/expert-platform/expert-store.js";
import { GitLabIssueEventProcessor } from "../../src/expert-platform/gitlab-issue-processor.js";
import { GitLabIssueInbox } from "../../src/expert-platform/gitlab-issue-inbox.js";
import { GitLabIssueIngestion } from "../../src/expert-platform/gitlab-issue-ingestion.js";
import { GitLabIssueLifecycleSync } from "../../src/expert-platform/gitlab-issue-lifecycle-sync.js";
import { GitLabIssuePublisher } from "../../src/expert-platform/gitlab-issue-publisher.js";
import { registerGitLabIssueWebhookRoute } from "../../src/expert-platform/gitlab-issue-webhook.js";
import { startExpertHubRuntimeFromEnv } from "../../src/expert-platform/hub-runtime.js";
import { PersistentWorkerRegistry } from "../../src/expert-platform/persistent-worker-registry.js";
import { SshCommandTransport } from "../../src/expert-platform/remote-command-transport.js";
import {
  computeSshTargetConfigRevision,
  type SshTargetConfig,
} from "../../src/expert-platform/ssh-target-config.js";
import { SshTargetExecutor } from "../../src/expert-platform/ssh-target-executor.js";
import { ExpertTaskStore } from "../../src/expert-platform/task-store.js";
import { WorkChangeRequestStore } from "../../src/expert-platform/work-change-request-store.js";
import { createDeliveryDagAdapters } from "../../src/expert-platform/work-dag-delivery-adapters.js";
import { WorkDagPlannerCoordinator, WorkDagScheduler } from "../../src/expert-platform/work-dag-engine.js";
import { createExpertTaskDagAdapters } from "../../src/expert-platform/work-dag-expert-adapters.js";
import { WorkDagSeedPlanner } from "../../src/expert-platform/work-dag-planners.js";
import { WorkDagPolicyContextResolver } from "../../src/expert-platform/work-dag-policy-context.js";
import { WorkDagRuntime } from "../../src/expert-platform/work-dag-runtime-service.js";
import { WorkOrchestrationStore } from "../../src/expert-platform/work-orchestration-store.js";
import { WorkOrchestrator } from "../../src/expert-platform/work-orchestrator.js";
import { WorkPublicationStore } from "../../src/expert-platform/work-publication-store.js";
import { projectWorkDagCards } from "../../src/expert-platform/work-dag-card-projection.js";
import { validateDagProposal } from "../../src/expert-platform/work-dag-policy.js";
import { WorkSourceIngestion } from "../../src/expert-platform/work-source-adapter.js";
import { createExpertWorkerRuntime } from "../../src/expert-platform/worker-daemon.js";

const gitlabBase = (process.env.GITLAB_URL ?? "http://gitlab.localhost:8929").replace(/\/+$/, "");
const tokenFile = process.env.GITLAB_TOKEN_FILE ?? "/tmp/production-hub-gitlab-e2e-token";
const token = (process.env.GITLAB_TOKEN ?? readFileSync(tokenFile, "utf8")).trim();
if (!token) throw new Error("GITLAB_TOKEN missing");

const runId = process.env.ACCEPTANCE_RUN_ID ?? `DAG-AUTO-${Date.now()}`;
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

async function api<T = Record<string, unknown>>(method: string, route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${gitlabBase}/api/v4${route}`, {
    method,
    headers: {
      "PRIVATE-TOKEN": token,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GITLAB_API_${res.status} ${method} ${route}: ${text.slice(0, 300)}`);
  return text ? (JSON.parse(text) as T) : ({} as T);
}

interface GitLabProject {
  id: number;
  path_with_namespace: string;
  http_url_to_repo: string;
  web_url: string;
}

function toLocalGitUrl(httpUrl: string): string {
  const u = new URL(httpUrl);
  const b = new URL(gitlabBase);
  u.protocol = b.protocol;
  u.host = b.host;
  return u.toString();
}

async function main() {
  const root = mkdtempSync(path.join(os.tmpdir(), "dag-gitlab-auto-e2e-"));
  const runtimeDb = path.join(root, "runtime.db");
  const registryDb = path.join(root, "workers.db");
  const workerState = path.join(root, "worker-state");
  mkdirSync(workerState, { recursive: true });

  // 1. Prepare lightweight §7.1 multi-repo C fixture connected to local bare remotes
  const fixtureDir = path.join(root, "fixture");
  execFileSync("python3", [
    "scripts/e2e/prepare-multi-repo-demo.py",
    "--output-dir",
    fixtureDir,
    "--run-id",
    runId,
  ]);
  const demoDir = path.join(fixtureDir, "demo");
  const appProject = await api<GitLabProject>("GET", "/projects/skillhub-issues-bot%2Fmr-e2e-demo-app");
  const bspProject = await api<GitLabProject>("GET", "/projects/skillhub-issues-bot%2Fmr-e2e-demo-bsp");
  const commonProject = await api<GitLabProject>("GET", "/projects/skillhub-issues-bot%2Fmr-e2e-demo-common");

  const appUrl = toLocalGitUrl(appProject.http_url_to_repo);
  const bspUrl = toLocalGitUrl(bspProject.http_url_to_repo);
  const commonUrl = toLocalGitUrl(commonProject.http_url_to_repo);

  // 2. Start Hub gRPC runtime with recovery artifact store
  const hubRuntime = await startExpertHubRuntimeFromEnv({
    EXPERT_RUNTIME_DB: runtimeDb,
    EXPERT_WORKER_REGISTRY_DB: registryDb,
    EXPERT_GRPC_ADDRESS: "127.0.0.1:0",
  });
  assert.ok(hubRuntime, "Hub gRPC runtime must start");

  const experts = new ExpertStore(runtimeDb);
  const tasks = new ExpertTaskStore(runtimeDb);
  const work = new WorkOrchestrationStore(runtimeDb);
  const publications = new WorkPublicationStore(runtimeDb);
  const changeRequests = new WorkChangeRequestStore(runtimeDb);
  const dispatch = new ExpertDispatchService(experts, tasks);

  const policy = {
    version: 1,
    branchPrefix: "skillhub/dag-auto/",
    protectedBranches: ["main", "master"],
    allowedPushRemote: "local",
    allowForcePush: false,
    allowDeleteRef: false,
    credentialRef: "GITLAB_ISSUE_API_TOKEN",
    permissions: ["prepare-commit", "push-work-branch", "create-change-request"],
  };

  experts.putDefinition({
    id: "mr-dag-dev",
    displayName: "Multi-Repo DAG Developer",
    capabilities: ["mr-dag-dev"],
    keywords: [],
    active: true,
  });

  experts.putDeployment({
    id: "mr-dag-dep",
    expertId: "mr-dag-dev",
    principals: ["gitlab-bot"],
    scopes: ["team:demo"],
    runtimeProfile: "claude-workspace-write",
    repositoryIds: ["demo-app", "demo-bsp", "demo-common"],
    active: true,
    repositories: [
      {
        id: "demo-app",
        url: appUrl,
        branch: "main",
        provider: "gitlab",
        credentialRef: "GITLAB_ISSUE_API_TOKEN",
        publicationPolicy: policy,
        verificationPolicy: {
          version: 1,
          required: [
            { id: "build", type: "build", evidenceType: "build", argv: ["make", "-B", "all"], timeoutMs: 60_000 },
            { id: "unit-test", type: "unit_test", evidenceType: "unit_test", argv: ["bash", "tests/check-output.sh"], timeoutMs: 60_000 },
          ],
        },
      },
      {
        id: "demo-bsp",
        url: bspUrl,
        branch: "main",
        provider: "gitlab",
        credentialRef: "GITLAB_ISSUE_API_TOKEN",
        publicationPolicy: policy,
        verificationPolicy: {
          version: 1,
          required: [
            { id: "build", type: "build", evidenceType: "build", argv: ["make", "-B", "all"], timeoutMs: 60_000 },
            { id: "unit-test", type: "unit_test", evidenceType: "unit_test", argv: ["bash", "tests/check-output.sh"], timeoutMs: 60_000 },
          ],
        },
      },
      {
        id: "demo-common",
        url: commonUrl,
        branch: "main",
        provider: "gitlab",
        credentialRef: "GITLAB_ISSUE_API_TOKEN",
        publicationPolicy: policy,
        verificationPolicy: {
          version: 1,
          required: [
            { id: "build", type: "build", evidenceType: "build", argv: ["make", "-B", "all"], timeoutMs: 60_000 },
            { id: "unit-test", type: "unit_test", evidenceType: "unit_test", argv: ["bash", "tests/check-output.sh"], timeoutMs: 60_000 },
          ],
        },
      },
    ],
    workspaceRepositories: [
      { repositoryId: "demo-app", repositoryPath: ".", editablePaths: ["meta-app"] },
      { repositoryId: "demo-bsp", repositoryPath: "bsp", editablePaths: ["meta-board"] },
      { repositoryId: "demo-common", repositoryPath: "meta-common", editablePaths: ["."] },
    ],
    executor: {
      backend: "claude",
      environment: { kind: "ssh-target", targetRef: "dag-e2e-local" },
      modelConfig: {
        providerId: "local",
        model: "claude-sonnet",
        baseUrl: "https://example.org/v1",
        wireApi: "anthropic-messages",
        allowedEnvNames: ["ANTHROPIC_API_KEY"],
      },
    },
  });

  // 3. Verify WorkDagSeedPlanner + WorkOrchestrator DAG + GitLab Issue webhook ingestion!
  const webhookToken = `wh-${runId}`;
  const inbox = new GitLabIssueInbox(runtimeDb);
  const orchestrator = new WorkOrchestrator(work, tasks, dispatch, () => true, publications, changeRequests);
  const mapping = {
    projectId: appProject.id,
    principalId: "gitlab-bot",
    scope: "team:demo",
    expertId: "mr-dag-dev",
    deploymentId: "mr-dag-dep",
    repositoryId: "demo-app",
    triggerLabel: "skillhub-run",
    workspaceMutationAuthorization: "allowed" as const,
    credentialRef: "GITLAB_ISSUE_API_TOKEN",
  };
  const issueConfig = {
    enabled: true,
    webhookToken,
    projects: [
      {
        instanceUrl: gitlabBase,
        apiToken: token,
        mapping,
      },
    ],
  };

  const ingestion = new GitLabIssueIngestion(work, new WorkSourceIngestion(work, orchestrator));
  const processor = new GitLabIssueEventProcessor(inbox, ingestion, issueConfig);
  const app = Fastify();
  registerGitLabIssueWebhookRoute(app, inbox, {
    secret: webhookToken,
    instanceUrl: gitlabBase,
    allowedProjectIds: [appProject.id],
  });
  await app.ready();

  // Create REAL GitLab Issue with skillhub-run label
  const issue = await api<{ id: number; iid: number; web_url: string; updated_at: string }>(
    "POST",
    `/projects/${appProject.id}/issues`,
    {
      title: `[DAG Auto E2E] ${runId} — update demo-app & demo-bsp`,
      description: `Update meta-app/version.c and bsp/meta-board/board.c to output A=${runId} B=${runId} C=stable`,
      labels: "skillhub-run",
    },
  );
  console.log("1_ISSUE_CREATED:", issue.iid, issue.web_url);

  // Deliver webhook payload -> GitLabIssueInbox
  const whRes = await app.inject({
    method: "POST",
    url: "/api/integrations/gitlab/issues/webhook",
    headers: {
      "x-gitlab-event": "Issue Hook",
      "x-gitlab-token": webhookToken,
      "content-type": "application/json",
    },
    payload: {
      object_kind: "issue",
      project: {
        id: appProject.id,
        name: "mr-e2e-demo-app",
        path_with_namespace: appProject.path_with_namespace,
        web_url: appProject.web_url,
      },
      object_attributes: {
        id: issue.id,
        iid: issue.iid,
        project_id: appProject.id,
        title: `[DAG Auto E2E] ${runId} — update demo-app & demo-bsp`,
        description: `Update meta-app/version.c and bsp/meta-board/board.c to output A=${runId} B=${runId} C=stable`,
        state: "opened",
        action: "open",
        updated_at: issue.updated_at,
        url: issue.web_url,
        labels: [{ title: "skillhub-run", color: "#428BCA", project_id: appProject.id }],
      },
    },
  });
  assert.equal(whRes.statusCode, 202, `Expected 202 from webhook, got ${whRes.statusCode}: ${whRes.body}`);

  // Process inbox -> WorkOrchestrator.submitWork
  const processed = await processor.processNext(Date.now());
  assert.equal(processed, true);
  const works = work.listWorkBySourceType("gitlab_issue", 10);
  if (works.length === 0) {
    const dbgDb = new DatabaseSync(runtimeDb, { readOnly: true });
    const tables = dbgDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
    for (const t of tables) {
      if (t.name.includes("gitlab") || t.name.includes("inbox")) {
        console.log("TABLE", t.name, dbgDb.prepare(`SELECT * FROM ${t.name}`).all());
      }
    }
    dbgDb.close();
  }
  assert.equal(works.length, 1);
  const createdWork = works[0]!;
  console.log("2_WORK_ITEM_CREATED:", createdWork.workItemId, createdWork.title);

  // 4. Verify WorkDagPolicyContext + WorkDagSeedPlanner generate BOTH repos' delivery nodes!
  const resolver = new WorkDagPolicyContextResolver(
    work,
    dispatch,
    experts,
    tasks,
    [],
    undefined,
    (targetRef: string) => ({
      workerId: "dag-e2e-worker",
      target: {
        targetRef,
        configRevision: "0123456789abcdef",
        workspacePath: demoDir,
        repositoryPath: ".",
        editablePaths: ["meta-app", "bsp/meta-board"],
        commands: [
          { key: "build", id: "build", evidenceType: "build", timeoutMs: 60_000 },
          { key: "unitTest", id: "unit-test", evidenceType: "unit_test", timeoutMs: 60_000 },
        ],
        configured: true,
        supportsMultiRepo: true,
      },
    }),
  );
  const dagScheduler = new WorkDagScheduler(work, [
    ...createExpertTaskDagAdapters(work, tasks, dispatch),
    ...createDeliveryDagAdapters(work, publications, changeRequests, orchestrator),
  ]);
  const dagRuntime = new WorkDagRuntime(
    work,
    new WorkDagPlannerCoordinator(work, new WorkDagSeedPlanner(), 30_000),
    dagScheduler,
    resolver,
  );
  // Run one DAG planning tick via WorkDagRuntime!
  await dagRuntime.reconcileUntilBoundary(createdWork.workItemId, mapping.principalId, mapping.scope);
  const initialDetail = orchestrator.getWork(createdWork.workItemId, mapping.principalId, mapping.scope);
  const revNum = initialDetail.dag.revision?.revision ?? 0;
  assert.ok(revNum >= 1, `DAG must have planned revision 1 automatically (got ${revNum})`);
  console.log(
    "3_DAG_INITIAL_REVISION:",
    revNum,
    (initialDetail.dag.revision?.graph.nodes ?? []).map((n) => `${n.kind}:${n.capability}:${n.resource ?? "all"}`),
  );

  // Verify the planned policy context contains BOTH demo-app and demo-bsp resource policies
  const latestWork = work.getWorkInternal(createdWork.workItemId);
  const reqSnap = work.getRequirementSnapshot(latestWork.workItemId, latestWork.currentRequirementRevision);
  const policyCtx = resolver.resolve(latestWork, reqSnap.policyContext ?? null);
  assert.ok(
    policyCtx.resourcePolicies?.["repo:demo-app"],
    `repo:demo-app policy must exist, got: ${JSON.stringify({ repos: Object.keys(policyCtx.resourcePolicies ?? {}), routingIssue: policyCtx.routingIssue })}`,
  );
  assert.ok(policyCtx.resourcePolicies?.["repo:demo-bsp"], `repo:demo-bsp policy must exist`);
  console.log("4_POLICY_CONTEXT_REPOS:", Object.keys(policyCtx.resourcePolicies).sort());

  // Verify multi-repo delivery replan produces per-repo prepare, push, and change_request nodes!
  const compositeSubject = `workspace:${sha256(runId)}`;
  const planner = new WorkDagSeedPlanner();
  const deliveryGraph = await planner.propose(
    {
      work: {
        workItemId: createdWork.workItemId,
        title: createdWork.title,
        status: "running",
        workspaceMutationAuthorization: "allowed",
        currentSubjectRevision: compositeSubject,
        repositoryId: "demo-app",
        activeWorkAttemptId: null,
        sourceEventResource: null,
      },
      requirementSnapshot: work.getRequirementSnapshot(createdWork.workItemId, createdWork.currentRequirementRevision),
      policyContext: policyCtx,
      frozen: {
        workRevision: createdWork.stateRevision,
        dagRevision: 1,
        requirementRevision: createdWork.currentRequirementRevision,
        policyIdentity: "dynamic@1",
        deploymentIdentity: "mr-dag-dep@1",
        subjectRevision: compositeSubject,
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
        { id: "review", condition: { kind: "always" }, satisfaction: { kind: "fact", key: "review.accepted", equals: true } },
        { id: "pub", condition: { kind: "always" }, satisfaction: { kind: "fact", key: "publication.succeeded", equals: true } },
        { id: "cr", condition: { kind: "always" }, satisfaction: { kind: "fact", key: "change_request.created", equals: true } },
      ] as any,
      runtime: {
        subject: compositeSubject,
        facts: { "workspace.changed_repositories": "demo-app,demo-bsp" },
        evidence: [],
        artifacts: [],
        blockers: [],
        cancelled: false,
      },
      executions: [],
      facts: [],
      evidence: [],
      artifacts: [],
    },
    "replan",
  );
  const deliveryNodes = deliveryGraph.nodes
    .filter((n) => n.kind === "publication" || n.kind === "change_request")
    .map((n) => `${n.kind}:${n.capability}:${n.resource}`);
  console.log("5_DELIVERY_DAG_NODES:", deliveryNodes);
  assert.deepEqual(deliveryNodes.sort(), [
    "change_request:create:repo:demo-app",
    "change_request:create:repo:demo-bsp",
    "publication:prepare:repo:demo-app",
    "publication:prepare:repo:demo-bsp",
    "publication:push:repo:demo-app",
    "publication:push:repo:demo-bsp",
  ]);
  assert.ok(
    !deliveryNodes.some((id) => id.includes("demo-common")),
    "unchanged repo demo-common must NOT have delivery nodes",
  );

  // Verify DAG validator accepts the generated multi-repo delivery graph
  const validation = validateDagProposal(deliveryGraph, [
    { id: "build", condition: { kind: "always" }, satisfaction: { kind: "evidence", type: "build" } },
    { id: "unit", condition: { kind: "always" }, satisfaction: { kind: "evidence", type: "unit_test" } },
    { id: "review", condition: { kind: "always" }, satisfaction: { kind: "fact", key: "review.accepted", equals: true } },
    { id: "pub", condition: { kind: "always" }, satisfaction: { kind: "fact", key: "publication.succeeded", equals: true } },
    { id: "cr", condition: { kind: "always" }, satisfaction: { kind: "fact", key: "change_request.created", equals: true } },
  ] as any, {
    runtime: {
      subject: compositeSubject,
      facts: { "workspace.changed_repositories": "demo-app,demo-bsp" },
      evidence: [],
      artifacts: [],
      blockers: [],
      cancelled: false,
    },
    executions: [],
    policyContext: policyCtx,
    outstandingOnly: true,
    reasonCode: "replan",
  });
  assert.equal(validation.accepted, true, `Expected valid DAG, got: ${JSON.stringify(validation)}`);

  // Verify projectWorkDagCards generates cards for ALL planned nodes (zero cards for demo-common!)
  const cardFlow = projectWorkDagCards(2, deliveryGraph, []);
  assert.ok(cardFlow, "card projection must succeed");
  const allCards = cardFlow.columns.flatMap((col) => col.cards);
  console.log(
    "6_PROJECTED_CARDS:",
    allCards.map((c) => `${c.kind}:${c.capability}:${c.resource ?? "workspace"}`),
  );
  assert.equal(allCards.length, deliveryGraph.nodes.length);
  assert.ok(!allCards.some((c) => c.resource === "repo:demo-common"));

  await app.close();
  await hubRuntime.close();
  rmSync(root, { recursive: true, force: true });
  console.log("DAG_GITLAB_ISSUE_AUTO_E2E_OK");
}

main().catch((err) => {
  console.error("DAG_GITLAB_ISSUE_AUTO_E2E_FAILED:", err);
  process.exit(1);
});
