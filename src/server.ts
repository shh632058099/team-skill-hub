import { createMcpFastifyApp } from "@modelcontextprotocol/fastify";
import type { FastifyReply } from "fastify";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createHash } from "node:crypto";
import { diffLines } from "diff";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as z from "zod/v4";
import type { AppConfig, KnowledgePublishingConfig, KnowledgeSourceConfig } from "./types.js";
import type { KnowledgeSubmissionSpec } from "./knowledge-submission-spec.js";
import type { AutoCandidatePolicy } from "./auto-candidate/types.js";
import type { SkillHubApplicationService } from "./application.js";
import { createSkillHubMcpHandler, listSkillHubMcpTools, type McpExpertRuntime } from "./mcp.js";
import {
  ADMIN_API_KEYS_HTML,
  ADMIN_GOVERNANCE_HTML,
  ADMIN_AUTO_CANDIDATE_POLICY_HTML,
  ADMIN_HTML,
  ADMIN_KNOWLEDGE_SUBMISSION_SPEC_HTML,
  ADMIN_LOGIN_HTML,
  ADMIN_OBSERVABILITY_HTML,
  ADMIN_OBSERVABILITY_INDEX_HTML,
  ADMIN_MODULE_HTML,
  ADMIN_MODULE_INDEX_HTML,
  ADMIN_SKILL_BUNDLES_HTML,
} from "./admin-ui.js";
import { ADMIN_EXPERTS_HTML } from "./expert-admin-ui.js";
import {
  ExpertStore,
  type ExpertDefinition,
  type ExpertDeploymentRecord,
  type ExpertMcpProfile,
} from "./expert-platform/expert-store.js";
import { ExpertTaskStore } from "./expert-platform/task-store.js";
import { ExpertDispatchService, resolveSkillHubAllowedHosts } from "./expert-platform/expert-dispatch-service.js";
import {
  WorkOrchestrationStore,
  type WorkEventActor,
  type WorkStatus,
} from "./expert-platform/work-orchestration-store.js";
import { WorkOrchestrator } from "./expert-platform/work-orchestrator.js";
import { WorkspaceDeliveryBatchStore } from "./expert-platform/workspace-delivery-batch-store.js";
import { WorkspaceRecoveryArtifactStore } from "./expert-platform/workspace-recovery-artifact-store.js";
import { encodeWorkspaceRecoveryArtifactUpload } from "./expert-platform/workspace-recovery-upload-codec.js";
import { WorkspaceRestoreRecordStore } from "./expert-platform/workspace-restore-record-store.js";
import { McpWorkAdapter } from "./expert-platform/mcp-work-adapter.js";
import { GitLabIssueInbox } from "./expert-platform/gitlab-issue-inbox.js";
import { registerGitLabIssueWebhookRoute } from "./expert-platform/gitlab-issue-webhook.js";
import {
  loadGitLabIssueIntegrationConfig,
  resolveGitLabIssueRepository,
} from "./expert-platform/gitlab-issue-config.js";
import { GitLabIssueIngestion } from "./expert-platform/gitlab-issue-ingestion.js";
import { GitLabIssueEventProcessor } from "./expert-platform/gitlab-issue-processor.js";
import { GitLabIssueApi } from "./expert-platform/gitlab-issue-api.js";
import { GitLabIssuePublisher } from "./expert-platform/gitlab-issue-publisher.js";
import { GitLabIssueLifecycleSync } from "./expert-platform/gitlab-issue-lifecycle-sync.js";
import { WorkSourceIngestion } from "./expert-platform/work-source-adapter.js";
import { WorkPublicationStore } from "./expert-platform/work-publication-store.js";
import { WorkChangeRequestStore } from "./expert-platform/work-change-request-store.js";
import { GitLabChangeRequestExecutor } from "./expert-platform/gitlab-change-request-executor.js";
import { loadGitLabChangeRequestConfig } from "./expert-platform/gitlab-change-request-config.js";
import { WorkDagPlannerCoordinator, WorkDagScheduler } from "./expert-platform/work-dag-engine.js";
import {
  WorkDagPolicyContextResolver,
  createWorkDagOrganizationPolicyProviderFromEnv,
} from "./expert-platform/work-dag-policy-context.js";
import { createWorkDagPlannerFactory } from "./expert-platform/work-dag-model-client.js";
import type { WorkDagPlanner } from "./expert-platform/work-dag-engine.js";
import { WorkDagRuntime } from "./expert-platform/work-dag-runtime-service.js";
import { projectWorkRuntimeAnalytics } from "./expert-platform/work-runtime-analytics.js";
import { projectWorkActivityPage, type WorkActivityCursor } from "./expert-platform/work-activity-projection.js";
import { projectWorkDagCards } from "./expert-platform/work-dag-card-projection.js";
import type { UnresolvedWorkRequirement, WorkRequirement } from "./expert-platform/work-dag-requirements.js";
import {
  applyWorkRequirementAssistantProposal,
  createWorkRequirementAssistantProposal,
} from "./expert-platform/work-requirement-assistant.js";
import { createExpertTaskDagAdapters } from "./expert-platform/work-dag-expert-adapters.js";
import { createControlDagAdapters } from "./expert-platform/work-dag-control-adapters.js";
import { createDeliveryDagAdapters } from "./expert-platform/work-dag-delivery-adapters.js";
import {
  ExternalActionRegistry,
  createExternalActionDagAdapters,
} from "./expert-platform/work-dag-external-adapters.js";
import { normalizeSourceRepository } from "./expert-platform/source-repository.js";
import { RUNTIME_PROFILE_IDS, resolveRuntimeProfilePolicy } from "./expert-platform/runtime-profile-policy.js";
import {
  createWorkerAvailabilityProbe,
  PersistentWorkerRegistry,
} from "./expert-platform/persistent-worker-registry.js";
import {
  applyAdminConfig,
  editableConfigFromApp,
  type AdminConfigStore,
  type AdminEditableConfig,
} from "./admin-config.js";
import { type ManagedApiKeyStore, type ManagedApiKeyCreateInput, type ManagedApiKeyUpdateInput } from "./api-keys.js";
import { ApiKeyAuthenticationProvider } from "./security.js";
import { normalizeKnowledgeConfig } from "./knowledge.js";
import { evaluatePreToolPolicy, type PreToolPolicyInput } from "./policy.js";
import {
  AGENT_ADAPTER_CONTRACT_VERSION,
  CURRENT_HOOK_SCHEMA_VERSION,
  GENERIC_AGENT_EVENTS,
  MIN_SUPPORTED_HOOK_SCHEMA_VERSION,
} from "./client-events.js";
import { translateClaudeCodeHook } from "./claude-code-adapter.js";
import { normalizeAdminLimit, paginateAdminRows } from "./admin-routes.js";
import { isCandidateReviewReasonValid, isReuseMcpTool } from "./observability.js";
import {
  AdminLoginAttemptLimiter,
  AdminSessionManager,
  adminSessionTokenFromCookie,
  clearAdminSessionCookie,
  safeAdminNextPath,
  serializeAdminSessionCookie,
} from "./admin-auth.js";
import { extractSkillBundleZip, importSkillBundleGit, selectSkillBundleFiles } from "./skill-bundle-sources.js";

const skillBundleWebFileSchema = z
  .object({
    path: z.string().min(1).max(1000),
    content: z
      .string()
      .max(512 * 1024)
      .optional(),
    content_base64: z
      .string()
      .max(700 * 1024)
      .optional(),
    mode: z.enum(["0644", "0755"]).optional(),
  })
  .refine((file) => (file.content !== undefined) !== (file.content_base64 !== undefined), {
    message: "file must contain exactly one of content or content_base64",
  });

const skillBundleWebBodySchema = z.discriminatedUnion("import_type", [
  z.object({
    namespace: z.string().min(1).max(200).optional(),
    import_type: z.literal("skill"),
    skill_path: z.string().min(1).max(500).optional(),
    target_path: z.string().min(1).max(700).optional(),
    repository: z.string().min(1).optional(),
    source_type: z.enum(["files", "zip", "git"]).default("files"),
    submission_mode: z.enum(["merge", "replace"]).optional(),
    source_root: z.string().max(1000).optional(),
    submission_key: z.string().min(1).max(500).optional(),
    files: z.array(skillBundleWebFileSchema).max(500).optional(),
    zip_base64: z.string().optional(),
    git_url: z.string().max(2000).optional(),
    revision: z.string().max(500).optional(),
  }),
  z.object({
    namespace: z.string().min(1).max(200),
    import_type: z.literal("collection"),
    skill_path: z.never().optional(),
    target_path: z.never().optional(),
    repository: z.string().min(1).optional(),
    source_type: z.enum(["files", "zip", "git"]).default("files"),
    submission_mode: z.enum(["merge", "replace"]).optional(),
    source_root: z.string().max(1000).optional(),
    submission_key: z.string().min(1).max(500).optional(),
    files: z.array(skillBundleWebFileSchema).max(500).optional(),
    zip_base64: z.string().optional(),
    git_url: z.string().max(2000).optional(),
    revision: z.string().max(500).optional(),
  }),
]);

type SkillBundleWebBody = z.infer<typeof skillBundleWebBodySchema>;

function resolveSkillBundleWebTarget(body: SkillBundleWebBody): { namespace: string; skillPath?: string } {
  if (body.import_type === "collection") return { namespace: body.namespace };
  if (body.target_path !== undefined) {
    if (body.namespace !== undefined || body.skill_path !== undefined) {
      throw new Error("target_path cannot be combined with namespace or skill_path");
    }
    const parts = body.target_path.split("/");
    const namespace = parts[0] ?? "";
    const skillPath = parts.length > 1 ? parts.slice(1).join("/") : undefined;
    return { namespace, ...(skillPath !== undefined ? { skillPath } : {}) };
  }
  if (!body.namespace) throw new Error("target_path or namespace is required for skill imports");
  return { namespace: body.namespace, ...(body.skill_path !== undefined ? { skillPath: body.skill_path } : {}) };
}

export async function startServer(
  config: AppConfig,
  service: SkillHubApplicationService,
  adminConfigStore?: AdminConfigStore,
  apiKeyStore?: ManagedApiKeyStore,
  apiKeyAuth?: ApiKeyAuthenticationProvider,
  externalActions: ExternalActionRegistry = new ExternalActionRegistry(),
  runtimeOverrides: { workDagPlanner?: WorkDagPlanner } = {},
) {
  const restApiVersion = "1";
  const adminPrincipal = {
    id: "admin-http",
    roles: ["admin", "developer", "internal", "customer"],
    tenantId: "default",
  };
  const allowedHosts = resolveSkillHubAllowedHosts(config.host);
  const app = createMcpFastifyApp({
    host: config.host,
    ...(allowedHosts ? { allowedHosts } : {}),
  });
  const gitLabIssueInbox = new GitLabIssueInbox(path.join(config.dataDir, "db", "gitlab-issue-inbox.sqlite3"));
  const workRuntimeDb = process.env.EXPERT_RUNTIME_DB?.trim();
  const expertStore = workRuntimeDb ? new ExpertStore(workRuntimeDb) : undefined;
  const gitLabIssueConfig = loadGitLabIssueIntegrationConfig(process.env, (mapping) =>
    resolveGitLabIssueRepository(expertStore, mapping),
  );
  const gitLabChangeRequestConfig = loadGitLabChangeRequestConfig(
    expertStore,
    process.env,
    gitLabIssueConfig.enabled ? gitLabIssueConfig.instanceUrl : undefined,
  );
  let gitLabIssueProcessor: GitLabIssueEventProcessor | undefined;
  let gitLabIssueLifecycleSync: GitLabIssueLifecycleSync | undefined;
  let gitLabIssueProcessTimer: ReturnType<typeof setInterval> | undefined;
  let gitLabIssueSyncTimer: ReturnType<typeof setInterval> | undefined;
  let gitLabChangeRequestTimer: ReturnType<typeof setInterval> | undefined;
  let gitLabChangeRequestExecutor: GitLabChangeRequestExecutor | undefined;
  const gitLabIssuePublishers = new Map<number, GitLabIssuePublisher>();
  registerGitLabIssueWebhookRoute(app, gitLabIssueInbox, {
    secret: gitLabIssueConfig.enabled && workRuntimeDb ? gitLabIssueConfig.webhookToken : "",
    instanceUrl: gitLabIssueConfig.instanceUrl || "http://localhost",
  });
  app.addHook("onClose", async () => {
    if (gitLabIssueProcessTimer) clearInterval(gitLabIssueProcessTimer);
    if (gitLabIssueSyncTimer) clearInterval(gitLabIssueSyncTimer);
    if (gitLabChangeRequestTimer) clearInterval(gitLabChangeRequestTimer);
    for (const publisher of gitLabIssuePublishers.values()) publisher.close();
    gitLabIssueInbox.close();
  });
  const clientIntegrationDir = path.resolve(
    process.env.CLIENT_INTEGRATION_DIR ?? path.join(process.cwd(), "dist", "client-integration"),
  );
  const clientReleaseFiles = new Set(["linux.tar.gz", "windows.zip", "checksums.json"]);
  const clientBootstrapFiles = new Set(["bootstrap-client-integration.sh", "bootstrap-client-integration.ps1"]);
  app.get("/client-integration/manifest.json", async (_request, reply) => {
    try {
      const body = await readFile(path.join(clientIntegrationDir, "manifest.json"));
      reply.header("cache-control", "no-cache, max-age=0").type("application/json; charset=utf-8");
      return reply.send(body);
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        reply.code(404);
        return { error: "client integration manifest not found" };
      }
      throw error;
    }
  });
  app.get<{ Params: { file: string } }>("/client-integration/:file", async (request, reply) => {
    const { file } = request.params;
    if (!clientBootstrapFiles.has(file)) {
      reply.code(404);
      return { error: "client integration bootstrap not found" };
    }
    try {
      const body = await readFile(path.join(clientIntegrationDir, file));
      reply.header("cache-control", "no-cache, max-age=0").type("text/plain; charset=utf-8");
      return reply.send(body);
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        reply.code(404);
        return { error: "client integration bootstrap not found" };
      }
      throw error;
    }
  });
  app.get<{ Params: { version: string; file: string } }>(
    "/client-integration/releases/:version/:file",
    async (request, reply) => {
      const { version, file } = request.params;
      if (!/^\d+$/.test(version) || !clientReleaseFiles.has(file)) {
        reply.code(404);
        return { error: "client integration release not found" };
      }
      try {
        const body = await readFile(path.join(clientIntegrationDir, "releases", version, file));
        reply.header("cache-control", "public, max-age=31536000, immutable");
        if (file.endsWith(".zip")) reply.type("application/zip");
        else if (file.endsWith(".tar.gz")) reply.type("application/gzip");
        else reply.type("application/json; charset=utf-8");
        return reply.send(body);
      } catch (error: any) {
        if (error?.code === "ENOENT") {
          reply.code(404);
          return { error: "client integration release not found" };
        }
        throw error;
      }
    },
  );

  let workReconcileTimer: ReturnType<typeof setInterval> | undefined;
  let mcpExpertRuntime: McpExpertRuntime | undefined;
  let workRuntimeResources:
    | {
        work: WorkOrchestrationStore;
        publications: WorkPublicationStore;
        changeRequests: WorkChangeRequestStore;
        tasks: ExpertTaskStore;
        experts: ExpertStore;
        dispatch: ExpertDispatchService;
        orchestrator: WorkOrchestrator;
        dagRuntime: WorkDagRuntime;
      }
    | undefined;
  if (workRuntimeDb) {
    const experts = expertStore!;
    const work = new WorkOrchestrationStore(workRuntimeDb);
    const publications = new WorkPublicationStore(workRuntimeDb);
    const changeRequests = new WorkChangeRequestStore(workRuntimeDb);
    const deliveryBatches = new WorkspaceDeliveryBatchStore(workRuntimeDb);
    if (gitLabChangeRequestConfig.enabled) {
      gitLabChangeRequestExecutor = new GitLabChangeRequestExecutor(changeRequests, {
        instanceOrigin: gitLabChangeRequestConfig.instanceOrigin,
        originOverride: gitLabChangeRequestConfig.originOverride,
        apiToken: gitLabChangeRequestConfig.apiToken,
        explicitGitLabRepositoryUrls: gitLabChangeRequestConfig.explicitGitLabRepositoryUrls,
        deliveryBatches,
        publications,
        changeRequests,
        workStore: work,
        onDeliveryBatchDescriptionsSynced: async (workItemId) => {
          try {
            work.recordDeliveryBatchFact(workItemId, "delivery.description_synced", true);
          } catch {
            /* best-effort fact projection */
          }
          if (gitLabIssueLifecycleSync) {
            await gitLabIssueLifecycleSync.syncRecent().catch(() => {});
          }
        },
      });
    }
    const tasks = new ExpertTaskStore(workRuntimeDb);
    const registryDb =
      process.env.EXPERT_WORKER_REGISTRY_DB?.trim() || path.join(path.dirname(workRuntimeDb), "expert-workers.sqlite");
    const dispatch = new ExpertDispatchService(experts, tasks, allowedHosts);
    const orchestrator = new WorkOrchestrator(
      work,
      tasks,
      dispatch,
      createWorkerAvailabilityProbe(registryDb),
      publications,
      changeRequests,
      deliveryBatches,
      { get: (workAttemptId) => restoreRecordStore.get(workAttemptId) },
    );
    mcpExpertRuntime = {
      expertTaskStore: tasks,
      expertStore: experts,
      expertDispatchService: dispatch,
      workOrchestrationStore: work,
      workPublicationStore: publications,
      workChangeRequestStore: changeRequests,
      workOrchestrator: orchestrator,
      workDagRuntime: null,
      mcpWorkAdapter: new McpWorkAdapter(work, orchestrator),
    };
    const dagScheduler = new WorkDagScheduler(work, [
      ...createExpertTaskDagAdapters(work, tasks, dispatch),
      ...createControlDagAdapters(
        work,
        publications,
        changeRequests,
        gitLabChangeRequestExecutor ? (record) => gitLabChangeRequestExecutor!.getStatus(record) : undefined,
        gitLabChangeRequestExecutor
          ? (publication) => gitLabChangeRequestExecutor!.getPipelineStatus(publication)
          : undefined,
        gitLabChangeRequestConfig.originOverride,
      ),
      ...createDeliveryDagAdapters(
        work,
        publications,
        changeRequests,
        orchestrator,
        gitLabChangeRequestConfig.originOverride,
        deliveryBatches,
      ),
      ...createExternalActionDagAdapters(externalActions, work),
    ]);
    const dagPolicyContextResolver = new WorkDagPolicyContextResolver(
      work,
      dispatch,
      experts,
      tasks,
      externalActions.listPolicies(),
      createWorkDagOrganizationPolicyProviderFromEnv(process.env),
      (targetRef: string) => {
        const reg = new PersistentWorkerRegistry(registryDb);
        try {
          return reg.findTargetOwner(targetRef, Date.now());
        } finally {
          reg.close();
        }
      },
    );
    const dagPlannerFactory = runtimeOverrides.workDagPlanner
      ? null
      : createWorkDagPlannerFactory(process.env, ({ work: plannerWork, policyContext }) =>
          dagPolicyContextResolver.resolvePlannerModelConfig(plannerWork, policyContext),
        );
    const dagRuntime = new WorkDagRuntime(
      work,
      new WorkDagPlannerCoordinator(
        work,
        runtimeOverrides.workDagPlanner ?? dagPlannerFactory!,
        dagPlannerFactory?.timeoutMs ?? 30_000,
        dagPolicyContextResolver,
      ),
      dagScheduler,
    );
    mcpExpertRuntime!.workDagRuntime = dagRuntime;
    workRuntimeResources = { work, publications, changeRequests, tasks, experts, dispatch, orchestrator, dagRuntime };
    if (gitLabIssueConfig.enabled) {
      const sourceIngestion = new WorkSourceIngestion(work, orchestrator);
      gitLabIssueProcessor = new GitLabIssueEventProcessor(
        gitLabIssueInbox,
        new GitLabIssueIngestion(work, sourceIngestion),
        gitLabIssueConfig,
      );
      const gitLabIssueApis = new Map<number, GitLabIssueApi>();
      for (const project of gitLabIssueConfig.projects) {
        const api = new GitLabIssueApi({ origin: project.instanceUrl, token: project.apiToken });
        gitLabIssueApis.set(project.mapping.projectId, api);
        gitLabIssuePublishers.set(
          project.mapping.projectId,
          new GitLabIssuePublisher(
            api,
            path.join(config.dataDir, "db", `gitlab-issue-publisher-${project.mapping.projectId}.sqlite3`),
          ),
        );
      }
      gitLabIssueLifecycleSync = new GitLabIssueLifecycleSync(
        work,
        changeRequests,
        orchestrator,
        gitLabIssueConfig,
        gitLabIssuePublishers,
        deliveryBatches,
        (projectId, targetWork) => {
          const api = gitLabIssueApis.get(projectId);
          // GitLab `source_ref` stores global `issue.id`, while REST API endpoints require project-scoped `issue.iid` from `source_url`.
          const urlIidMatch = targetWork.sourceUrl ? /\/issues\/(\d+)\/?$/.exec(targetWork.sourceUrl) : null;
          const issueIid = urlIidMatch ? Number(urlIidMatch[1]) : Number(targetWork.sourceRef);
          if (!api || !Number.isSafeInteger(issueIid) || issueIid < 1) return null;
          return {
            findCommentByMarker: async (marker) => {
              const notes = await api.listNotes(projectId, issueIid);
              return notes.filter((n) => n.body.includes(marker)).map((n) => ({ id: String(n.id), body: n.body }));
            },
            createComment: async (body) => {
              const created = await api.createNote(projectId, issueIid, body);
              return { id: String(created.id) };
            },
            readComment: async (id) => {
              const notes = await api.listNotes(projectId, issueIid);
              const found = notes.find((n) => String(n.id) === id);
              if (!found) throw new Error("GITLAB_ISSUE_NOTE_NOT_FOUND");
              return { id: String(found.id), body: found.body };
            },
          };
        },
        (workItemId) => {
          try {
            work.recordDeliveryBatchFact(workItemId, "delivery.issue_synced", true);
          } catch {
            /* best-effort fact projection */
          }
        },
      );
    }
    app.addHook("onClose", async () => {
      if (workReconcileTimer) clearInterval(workReconcileTimer);
      deliveryBatches.close();
      work.close();
      publications.close();
      changeRequests.close();
      tasks.close();
      experts.close();
    });
  }

  const mcpHandler = createSkillHubMcpHandler(service, mcpExpertRuntime);
  const nodeHandler = toNodeHandler(mcpHandler);

  const adminLoginRequired = process.env.ADMIN_LOGIN_REQUIRED === "true";
  const adminSessionCookieSecure = process.env.ADMIN_SESSION_COOKIE_SECURE === "true";
  const adminSessionTtlSeconds = Math.max(
    300,
    Math.min(Number(process.env.ADMIN_SESSION_TTL_SECONDS ?? 28800) || 28800, 604800),
  );
  const adminSessions = new AdminSessionManager({
    username: process.env.ADMIN_USERNAME ?? "admin",
    password: process.env.ADMIN_PASSWORD,
    apiKey: process.env.ADMIN_API_KEY,
    ttlSeconds: adminSessionTtlSeconds,
    maxSessions: Math.max(1, Math.min(Number(process.env.ADMIN_MAX_SESSIONS ?? 20) || 20, 100)),
  });
  const adminLoginLimiter = new AdminLoginAttemptLimiter({
    maxFailures: Math.max(1, Math.min(Number(process.env.ADMIN_LOGIN_MAX_FAILURES ?? 5) || 5, 100)),
    windowMs: Math.max(1000, Math.min(Number(process.env.ADMIN_LOGIN_WINDOW_SECONDS ?? 300) || 300, 3600) * 1000),
  });
  const adminAuthContext = (request: any) => {
    if (!adminLoginRequired && process.env.AUTH_MODE === "development") return { type: "development" as const };
    const adminKey = process.env.ADMIN_API_KEY;
    if (adminKey && request.headers?.["x-skill-hub-admin-key"] === adminKey) return { type: "api-key" as const };
    const token = adminSessionTokenFromCookie(
      typeof request.headers?.cookie === "string" ? request.headers.cookie : undefined,
    );
    const session = adminSessions.authenticateToken(token);
    return session ? { type: "session" as const, token, session } : undefined;
  };
  const adminEventActor = (request: any): WorkEventActor => {
    const auth = adminAuthContext(request);
    if (auth?.type === "session") {
      return { kind: "human", id: auth.session.username, source: "admin_session" };
    }
    return {
      kind: "unknown",
      id: auth?.type === "api-key" ? "admin-api-key" : "admin-http",
      source: auth?.type ?? "admin_api",
    };
  };
  const hasAdminAccess = (request: any) => {
    const auth = adminAuthContext(request);
    if (!auth) return false;
    if (auth.type !== "session") return true;
    const method = String(request.method ?? "GET").toUpperCase();
    if (["GET", "HEAD", "OPTIONS"].includes(method)) return true;
    const origin = typeof request.headers?.origin === "string" ? request.headers.origin : undefined;
    if (!origin) return true;
    const host = typeof request.headers?.host === "string" ? request.headers.host : undefined;
    try {
      return Boolean(host && new URL(origin).host === host);
    } catch {
      return false;
    }
  };
  const requireAdminPage = (request: any, reply: any) => {
    if (!adminLoginRequired || adminAuthContext(request)) return true;
    reply.code(302).header("location", "/admin/login?next=" + encodeURIComponent(safeAdminNextPath(request.url)));
    return false;
  };

  const resolveSkillBundleSource = async (body: any) => {
    const sourceType = body?.source_type ?? "files";
    if (sourceType === "files") {
      if (!Array.isArray(body?.files)) throw new Error("files is required for files source");
      return {
        files: body.files.map((file: any) => ({
          path: file.path,
          ...(file.content !== undefined ? { content: file.content } : { contentBase64: file.content_base64 }),
          mode: file.mode,
        })),
        sourceType: "web-files" as const,
        sourceMetadata: { source: "files" },
      };
    }
    if (sourceType === "zip") {
      if (typeof body?.zip_base64 !== "string" || !body.zip_base64)
        throw new Error("zip_base64 is required for ZIP source");
      const extracted = await extractSkillBundleZip(body.zip_base64, body.source_root);
      return {
        files: body.source_root ? extracted : selectSkillBundleFiles(extracted, body.import_type),
        sourceType: "web-zip" as const,
        sourceMetadata: {
          source: "zip",
          ...(body.source_root ? { source_root: String(body.source_root) } : {}),
          archive_sha256: createHash("sha256").update(Buffer.from(body.zip_base64, "base64")).digest("hex"),
        },
      };
    }
    if (sourceType === "git") {
      if (typeof body?.git_url !== "string" || !body.git_url) throw new Error("git_url is required for Git source");
      const allowedHosts = (process.env.SKILL_BUNDLE_GIT_ALLOWED_HOSTS ?? "github.com")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      const imported = await importSkillBundleGit({
        repositoryUrl: body.git_url,
        revision: typeof body.revision === "string" ? body.revision : undefined,
        sourceRoot: typeof body.source_root === "string" ? body.source_root : undefined,
        allowedHosts,
      });
      return {
        files: body.source_root ? imported.files : selectSkillBundleFiles(imported.files, body.import_type),
        sourceType: "web-git" as const,
        sourceMetadata: {
          source: "git",
          repository_url: body.git_url,
          ...(body.revision ? { requested_revision: String(body.revision) } : {}),
          resolved_revision: imported.resolvedRevision,
          ...(body.source_root ? { source_root: String(body.source_root) } : {}),
        },
      };
    }
    throw new Error("source_type must be files, zip, or git");
  };

  const adminDateQueryError = (query: Record<string, unknown>, keys: string[]) => {
    for (const key of keys) {
      const value = query[key];
      if (typeof value === "string" && value && !Number.isFinite(Date.parse(value))) {
        return `${key} must be a valid date/time`;
      }
    }
    return undefined;
  };

  const openApiDocument = {
    openapi: "3.1.0",
    info: {
      title: "Team Skill Hub REST API",
      version: "1.0.0",
      description:
        "Versioned REST surface for health and platform administration. Legacy endpoints remain available for compatibility.",
    },
    servers: [{ url: "/api/v1" }],
    components: {
      securitySchemes: {
        AdminKey: {
          type: "apiKey",
          in: "header",
          name: "x-skill-hub-admin-key",
        },
      },
    },
    paths: {
      "/meta": {
        get: {
          summary: "REST API metadata",
          responses: { "200": { description: "API metadata" } },
        },
      },
      "/health/live": {
        get: {
          summary: "Liveness probe",
          responses: { "200": { description: "Process is live" } },
        },
      },
      "/health/ready": {
        get: {
          summary: "Readiness probe",
          responses: {
            "200": { description: "Service is ready" },
            "503": { description: "Service is not ready" },
          },
        },
      },
      "/client-events/schema": {
        get: {
          summary: "Client event schema compatibility",
          responses: { "200": { description: "Supported client event schema range" } },
        },
      },
      "/client-events/claude-code": {
        post: {
          summary: "Claude Code native HTTP Hook adapter",
          description:
            "Accepts selected Claude Code lifecycle hooks and normalizes them into the shared Client Event pipeline. Successful hook delivery returns HTTP 204 with an empty body.",
          responses: {
            "204": { description: "Hook accepted" },
            "400": { description: "Unsupported or invalid hook payload" },
            "401": { description: "Client authentication failed" },
          },
        },
      },
      "/admin/health": {
        get: {
          summary: "Operational health",
          security: [{ AdminKey: [] }],
          responses: {
            "200": { description: "Operational health summary" },
            "403": { description: "Admin access denied" },
          },
        },
      },
      "/admin/alerts": {
        get: {
          summary: "Active alerts",
          security: [{ AdminKey: [] }],
          responses: {
            "200": { description: "Active alert set" },
            "403": { description: "Admin access denied" },
          },
        },
      },
      "/admin/kpis": {
        get: {
          summary: "Platform KPIs",
          security: [{ AdminKey: [] }],
          responses: {
            "200": { description: "Platform KPI summary" },
            "403": { description: "Admin access denied" },
          },
        },
      },
      "/admin/content-quality": {
        get: {
          summary: "Unified Skill and Knowledge quality metrics",
          security: [{ AdminKey: [] }],
          responses: {
            "200": { description: "Content quality metrics" },
            "403": { description: "Admin access denied" },
          },
        },
      },
      "/admin/artifact-governance": {
        get: {
          summary: "Skill, Prompt and Agent governance summary",
          security: [{ AdminKey: [] }],
          responses: {
            "200": { description: "Artifact governance status" },
            "403": { description: "Admin access denied" },
          },
        },
      },
      "/admin/repository-governance": {
        get: {
          summary: "Repository governance summary",
          security: [{ AdminKey: [] }],
          responses: {
            "200": { description: "Repository governance status" },
            "403": { description: "Admin access denied" },
          },
        },
      },
      "/admin/knowledge-gaps": {
        get: {
          summary: "Clustered knowledge gaps",
          security: [{ AdminKey: [] }],
          responses: {
            "200": { description: "Knowledge gap list" },
            "403": { description: "Admin access denied" },
          },
        },
      },
    },
  } as const;

  app.get("/openapi.json", async (_request, reply) => {
    reply.header("x-skill-hub-api-version", restApiVersion);
    return openApiDocument;
  });

  app.get("/api/v1/meta", async (_request, reply) => {
    reply.header("x-skill-hub-api-version", restApiVersion);
    return {
      apiVersion: restApiVersion,
      openapi: "/openapi.json",
      compatibility: {
        legacyRoutes: true,
      },
    };
  });

  const clientEventSchemaInfo = () => ({
    current: CURRENT_HOOK_SCHEMA_VERSION,
    minimumSupported: MIN_SUPPORTED_HOOK_SCHEMA_VERSION,
    missingVersionCompatibility: "treated-as-v1",
    unsupportedVersionPolicy: "reject",
    adapterContract: {
      version: AGENT_ADAPTER_CONTRACT_VERSION,
      endpoint: "/client-events",
      authentication: "same-as-mcp",
      clientIdPolicy: "stable-non-secret-string",
      events: GENERIC_AGENT_EVENTS,
      metadataPolicy: "allowlisted-sanitized",
      evidenceField: "metadata.evidence",
    },
  });

  app.get("/client-events/schema", async () => clientEventSchemaInfo());
  app.get("/api/v1/client-events/schema", async (_request, reply) => {
    reply.header("x-skill-hub-api-version", restApiVersion);
    return clientEventSchemaInfo();
  });

  app.get<{ Querystring: { next?: string } }>("/admin/login", async (request, reply) => {
    const next = safeAdminNextPath(request.query.next);
    if (adminLoginRequired && adminAuthContext(request)) {
      reply.code(302).header("location", next);
      return "";
    }
    reply
      .header("cache-control", "no-store, no-cache, must-revalidate")
      .header("pragma", "no-cache")
      .header("expires", "0")
      .type("text/html; charset=utf-8");
    return ADMIN_LOGIN_HTML;
  });

  app.post<{ Body: { username?: string; password?: string; next?: string } }>(
    "/admin/api/auth/login",
    async (request, reply) => {
      if (!adminSessions.credentialsConfigured) {
        reply.code(503);
        return { error: "admin login credential is not configured" };
      }
      const username = typeof request.body?.username === "string" ? request.body.username : "";
      const password = typeof request.body?.password === "string" ? request.body.password : "";
      if (!username || !password) {
        reply.code(400);
        return { error: "username and password are required" };
      }
      const loginKey = request.ip || "unknown";
      if (!adminLoginLimiter.canAttempt(loginKey)) {
        const retryAfter = adminLoginLimiter.retryAfterSeconds(loginKey);
        reply.code(429).header("retry-after", String(retryAfter));
        return { error: "too many failed login attempts", retryAfterSeconds: retryAfter };
      }
      if (!adminSessions.verifyCredentials(username, password)) {
        adminLoginLimiter.recordFailure(loginKey);
        reply.code(401);
        return { error: "invalid username or password" };
      }
      adminLoginLimiter.recordSuccess(loginKey);
      const created = adminSessions.createSession({
        userAgent: typeof request.headers["user-agent"] === "string" ? request.headers["user-agent"] : undefined,
        remoteAddress: request.ip,
      });
      reply
        .header(
          "set-cookie",
          serializeAdminSessionCookie(created.token, adminSessionTtlSeconds, adminSessionCookieSecure),
        )
        .header("cache-control", "no-store");
      return { authenticated: true, next: safeAdminNextPath(request.body?.next), session: created.session };
    },
  );

  app.post("/admin/api/auth/logout", async (request, reply) => {
    adminSessions.revokeToken(
      adminSessionTokenFromCookie(typeof request.headers.cookie === "string" ? request.headers.cookie : undefined),
    );
    reply.header("set-cookie", clearAdminSessionCookie(adminSessionCookieSecure)).header("cache-control", "no-store");
    return { loggedOut: true };
  });

  app.get("/admin/api/auth/session", async (request, reply) => {
    const auth = adminAuthContext(request);
    if (!auth) {
      reply.code(401);
      return { error: "admin login required" };
    }
    return {
      authenticated: true,
      authType: auth.type,
      username: adminSessions.username,
      session: auth.type === "session" ? auth.session : undefined,
    };
  });

  app.get("/admin/api/auth/sessions", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const token = adminSessionTokenFromCookie(
      typeof request.headers.cookie === "string" ? request.headers.cookie : undefined,
    );
    return { sessions: adminSessions.listSessions(token) };
  });

  app.delete<{ Params: { id: string } }>("/admin/api/auth/sessions/:id", async (request, reply) => {
    const auth = adminAuthContext(request);
    if (!auth || !hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const current = auth.type === "session" && auth.session.id === request.params.id;
    if (!adminSessions.revokeSession(request.params.id)) {
      reply.code(404);
      return { error: "admin session not found" };
    }
    if (current) reply.header("set-cookie", clearAdminSessionCookie(adminSessionCookieSecure));
    return { revoked: true, current };
  });

  app.post("/admin/api/auth/sessions/revoke-others", async (request, reply) => {
    const auth = adminAuthContext(request);
    if (!auth || !hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return { revoked: adminSessions.revokeOtherSessions(auth.type === "session" ? auth.token : undefined) };
  });

  app.get("/admin", async (request, reply) => {
    if (!requireAdminPage(request, reply)) return "";
    reply
      .header("cache-control", "no-store, no-cache, must-revalidate")
      .header("pragma", "no-cache")
      .header("expires", "0")
      .type("text/html; charset=utf-8");
    return ADMIN_HTML;
  });

  app.get("/admin/access/api-keys", async (request, reply) => {
    if (!requireAdminPage(request, reply)) return "";
    reply
      .header("cache-control", "no-store, no-cache, must-revalidate")
      .header("pragma", "no-cache")
      .header("expires", "0")
      .type("text/html; charset=utf-8");
    return ADMIN_API_KEYS_HTML;
  });

  app.get("/admin/observability", async (request, reply) => {
    if (!requireAdminPage(request, reply)) return "";
    reply
      .header("cache-control", "no-store, no-cache, must-revalidate")
      .header("pragma", "no-cache")
      .header("expires", "0")
      .type("text/html; charset=utf-8");
    return ADMIN_OBSERVABILITY_INDEX_HTML;
  });

  app.get("/admin/observability/*", async (request, reply) => {
    if (!requireAdminPage(request, reply)) return "";
    reply
      .header("cache-control", "no-store, no-cache, must-revalidate")
      .header("pragma", "no-cache")
      .header("expires", "0")
      .type("text/html; charset=utf-8");
    return ADMIN_OBSERVABILITY_HTML;
  });

  app.get("/admin/skill-bundles", async (request, reply) => {
    if (!requireAdminPage(request, reply)) return "";
    reply
      .header("cache-control", "no-store, no-cache, must-revalidate")
      .header("pragma", "no-cache")
      .header("expires", "0")
      .type("text/html; charset=utf-8");
    return ADMIN_SKILL_BUNDLES_HTML;
  });

  app.get("/admin/skill-bundles/*", async (request, reply) => {
    if (!requireAdminPage(request, reply)) return "";
    reply
      .header("cache-control", "no-store, no-cache, must-revalidate")
      .header("pragma", "no-cache")
      .header("expires", "0")
      .type("text/html; charset=utf-8");
    return ADMIN_SKILL_BUNDLES_HTML;
  });

  const moduleShell = (request: { url: string; headers?: Record<string, unknown>; method?: string }, reply: any) => {
    if (!requireAdminPage(request, reply)) return "";
    reply
      .header("cache-control", "no-store, no-cache, must-revalidate")
      .header("pragma", "no-cache")
      .header("expires", "0")
      .type("text/html; charset=utf-8");
    const pathname = new URL(request.url, "http://admin.local").pathname.replace(/\/+$/, "") || "/";
    return /^\/admin\/(review|gaps)$/.test(pathname) ? ADMIN_MODULE_INDEX_HTML : ADMIN_MODULE_HTML;
  };
  app.get("/admin/review", moduleShell);
  app.get("/admin/review/*", moduleShell);
  app.get("/admin/gaps", moduleShell);
  app.get("/admin/gaps/*", moduleShell);
  app.get("/admin/governance", async (request, reply) => {
    if (!requireAdminPage(request, reply)) return "";
    reply
      .header("cache-control", "no-store, no-cache, must-revalidate")
      .header("pragma", "no-cache")
      .header("expires", "0")
      .type("text/html; charset=utf-8");
    return ADMIN_GOVERNANCE_HTML;
  });
  app.get("/admin/governance/*", async (request, reply) => {
    if (!requireAdminPage(request, reply)) return "";
    reply.code(302).header("location", "/admin/governance");
    return "";
  });

  app.get("/admin/knowledge-submission-spec", async (request, reply) => {
    if (!requireAdminPage(request, reply)) return "";
    reply
      .header("cache-control", "no-store, no-cache, must-revalidate")
      .header("pragma", "no-cache")
      .header("expires", "0")
      .type("text/html; charset=utf-8");
    return ADMIN_KNOWLEDGE_SUBMISSION_SPEC_HTML;
  });

  app.get("/admin/api/work-items/:id/runtime-analytics", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    if (!workRuntimeResources) {
      reply.code(503);
      return { error: "work runtime analytics unavailable" };
    }
    const workItemId = (request.params as { id: string }).id;
    try {
      const work = workRuntimeResources.work.getWorkInternal(workItemId);
      const context = workRuntimeResources.work.getDagContext(workItemId);
      const analytics = projectWorkRuntimeAnalytics({
        work,
        executions: workRuntimeResources.work.listDagExecutions(workItemId),
        proposals: workRuntimeResources.work.listDagProposals(workItemId),
        context,
        reviewDecisions: workRuntimeResources.work
          .listReviewDecisions(workItemId)
          .map((item) => ({ decision: item.decision })),
        approvalDecisions: workRuntimeResources.work
          .listApprovals(workItemId)
          .map((item) => ({ decision: item.decision })),
        interventionSummary: workRuntimeResources.work.getWorkInterventionSummary(workItemId),
      });
      reply.header("cache-control", "no-store");
      return {
        workItemId,
        analytics,
        semantics: analytics.semantics,
        limitations: analytics.limitations,
      };
    } catch (error) {
      reply.code((error as Error)?.message === "WORK_NOT_FOUND" ? 404 : 400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get("/admin/api/work-runtime-analytics", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    if (!workRuntimeResources) {
      reply.code(503);
      return { error: "work runtime analytics unavailable" };
    }
    reply.header("cache-control", "no-store");
    const runtime = workRuntimeResources;
    const summary = runtime.work.getWorkInterventionAnalyticsSummary();
    const activeStatuses = ["queued", "running", "blocked", "waiting_review", "rework"] as const;
    const perStatusLimit = 100;
    let totalActiveWorkItems = 0;
    let observedWorkItems = 0;
    let unavailableWorkItems = 0;
    let stalledWorkItemCount = 0;
    let truncated = false;
    for (const status of activeStatuses) {
      const page = runtime.work.adminListWorkItems({ status, limit: perStatusLimit, offset: 0 });
      totalActiveWorkItems += page.total;
      truncated ||= page.total > page.items.length;
      for (const work of page.items) {
        try {
          const progress = runtime.dagRuntime.inspectProgress(work.workItemId, work.principalId, work.scope);
          observedWorkItems += 1;
          if (progress.nodes.some((node) => node.classification === "stalled")) stalledWorkItemCount += 1;
        } catch {
          unavailableWorkItems += 1;
        }
      }
    }
    const stallDiagnosticsAvailable = !truncated && unavailableWorkItems === 0;
    return {
      ...summary,
      operations: {
        ...summary.operations,
        stallDiagnostics: {
          available: stallDiagnosticsAvailable,
          count: stalledWorkItemCount,
          observedWorkItems,
          totalActiveWorkItems,
          unavailableWorkItems,
          truncated,
          reason: stallDiagnosticsAvailable
            ? null
            : "current_DAG_progress_diagnostics_incomplete_for_some_active_WorkItems",
        },
      },
    };
  });

  app.get("/admin/api/knowledge-submission-spec", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const view = await service.getKnowledgeSubmissionSpec();
    return { spec: view.rules, template: view.template, instruction: view.instruction };
  });

  app.put<{ Body: KnowledgeSubmissionSpec }>("/admin/api/knowledge-submission-spec", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      const spec = await service.saveKnowledgeSubmissionSpec(request.body);
      const view = await service.getKnowledgeSubmissionSpec();
      return { spec, template: view.template, instruction: view.instruction };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get("/admin/api/knowledge-submission-spec/history", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return { specs: await service.getKnowledgeSubmissionSpecHistory() };
  });

  app.post<{ Body: { version?: number } }>("/admin/api/knowledge-submission-spec/rollback", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const version = Number(request.body?.version);
    if (!Number.isInteger(version) || version < 1) {
      reply.code(400);
      return { error: "version must be a positive integer" };
    }
    try {
      return { spec: await service.rollbackKnowledgeSubmissionSpec(version) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 400;
      reply.code(code);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get("/admin/auto-candidate-policy", async (request, reply) => {
    if (!requireAdminPage(request, reply)) return "";
    reply
      .header("cache-control", "no-store, no-cache, must-revalidate")
      .header("pragma", "no-cache")
      .header("expires", "0")
      .type("text/html; charset=utf-8");
    return ADMIN_AUTO_CANDIDATE_POLICY_HTML;
  });

  app.get("/admin/api/auto-candidate-policy", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return { policy: await service.getAutoCandidatePolicy() };
  });

  app.put<{ Body: AutoCandidatePolicy }>("/admin/api/auto-candidate-policy", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return { policy: await service.saveAutoCandidatePolicy(request.body) };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get("/admin/api/auto-candidate-policy/history", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return { policies: await service.getAutoCandidatePolicyHistory() };
  });

  app.post<{ Body: { version?: number } }>("/admin/api/auto-candidate-policy/rollback", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const version = Number(request.body?.version);
    if (!Number.isInteger(version) || version < 1) {
      reply.code(400);
      return { error: "version must be a positive integer" };
    }
    try {
      return { policy: await service.rollbackAutoCandidatePolicy(version) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 400;
      reply.code(code);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get("/admin/experts", async (request, reply) => {
    if (!requireAdminPage(request, reply)) return "";
    reply
      .header("cache-control", "no-store, no-cache, must-revalidate")
      .header("pragma", "no-cache")
      .header("expires", "0")
      .type("text/html; charset=utf-8");
    return ADMIN_EXPERTS_HTML;
  });

  const expertRuntimeDb = () => {
    const dbPath = process.env.EXPERT_RUNTIME_DB?.trim();
    if (!dbPath) throw new Error("EXPERT_RUNTIME_DB_NOT_CONFIGURED");
    return dbPath;
  };
  const withExpertTaskStore = <T>(run: (store: ExpertTaskStore) => T): T => {
    const store = new ExpertTaskStore(expertRuntimeDb());
    try {
      return run(store);
    } finally {
      store.close();
    }
  };

  const requireWorkRuntime = () => {
    if (!workRuntimeResources) throw new Error("EXPERT_RUNTIME_DB_NOT_CONFIGURED");
    return workRuntimeResources;
  };
  const syncWorkCardMessages = (
    runtime: NonNullable<typeof workRuntimeResources>,
    workItemId: string,
    nodeId?: string,
  ) => {
    const raw = runtime.work.listDagCardMessages(workItemId, nodeId);
    return raw.map((message) => {
      if (!message.childTaskId || message.status === "answered" || message.status === "failed") {
        return message;
      }
      const taskDetail = runtime.tasks.adminTaskDetail(message.childTaskId);
      if (!taskDetail?.task) return message;
      return runtime.work.syncDagCardMessageFromTask(message.messageId, {
        taskId: String(taskDetail.task.task_id ?? message.childTaskId),
        status: String(taskDetail.task.status ?? ""),
        runId: taskDetail.task.run_id == null ? null : String(taskDetail.task.run_id),
        result: taskDetail.task.result == null ? null : String(taskDetail.task.result),
      });
    });
  };
  const attachDagCardComments = (
    runtime: ReturnType<typeof requireWorkRuntime>,
    workItemId: string,
    currentDagRevision: number,
    flow: ReturnType<typeof projectWorkDagCards>,
  ) => {
    if (!flow) return;
    const cache = new Map<string, ReturnType<typeof runtime.work.listDagCardComments>>();
    const loadComments = (dagRevision: number, nodeId: string) => {
      if (dagRevision < 1) return [];
      const key = `${dagRevision}:${nodeId}`;
      const cached = cache.get(key);
      if (cached) return cached;
      try {
        const loaded = runtime.work.listDagCardComments(workItemId, dagRevision, nodeId);
        cache.set(key, loaded);
        return loaded;
      } catch {
        cache.set(key, []);
        return [];
      }
    };
    for (const column of flow.columns) {
      for (const card of column.cards) {
        card.comments = loadComments(currentDagRevision, card.nodeId);
      }
    }
    for (const lane of flow.lanes) {
      for (const card of lane.nodes) {
        card.comments = loadComments(currentDagRevision, card.nodeId);
      }
    }
    for (const oldCard of flow.supersededCards) {
      const rev = oldCard.plannedDagRevision || oldCard.executionDagRevision || currentDagRevision;
      oldCard.comments = loadComments(rev, oldCard.nodeId);
    }
  };
  const adminWorkDetail = (workItemId: string) => {
    const runtime = requireWorkRuntime();
    const owner = runtime.work.getWorkInternal(workItemId);
    const detail = runtime.orchestrator.getWork(workItemId, owner.principalId, owner.scope);
    const syncedMessages = syncWorkCardMessages(runtime, workItemId);
    const dagCardProjection = projectWorkDagCards(
      detail.dag?.currentRevision ?? 0,
      detail.dag?.revision?.graph ?? null,
      detail.dag?.executions ?? [],
      detail.dag?.waits ?? [],
      {
        workItemId,
        acceptedRevisions: runtime.work.listDagRevisions(workItemId).map((revision) => ({
          revision: revision.revision,
          graph: revision.graph,
        })),
        lineage: runtime.work.listDagCardLineage(workItemId),
        artifacts: detail.dag?.artifacts ?? [],
        evidence: detail.dag?.evidenceView ?? [],
        messages: syncedMessages,
      },
    );
    if (dagCardProjection) {
      attachDagCardComments(runtime, workItemId, detail.dag?.currentRevision ?? 0, dagCardProjection);
    }
    const workspaces = runtime.work.listWorkspaces(workItemId);
    const reviews = runtime.work.listReviewDecisions(workItemId);
    const approvals = runtime.work.listApprovals(workItemId);
    const events = runtime.work.listEvents(workItemId, 0, 200).events;
    const runs = detail.attempts.flatMap((attempt) => {
      if (!attempt.taskId) return [];
      const taskDetail = runtime.tasks.adminTaskDetail(attempt.taskId);
      return (taskDetail?.runs ?? []).map((run) => ({
        ...run,
        workAttemptId: attempt.workAttemptId,
        sequence: attempt.sequence,
      }));
    });
    const analytics = projectWorkRuntimeAnalytics({
      work: owner,
      executions: runtime.work.listDagExecutions(workItemId),
      proposals: runtime.work.listDagProposals(workItemId),
      context: runtime.work.getDagContext(workItemId),
      reviewDecisions: reviews.map((item) => ({ decision: item.decision })),
      approvalDecisions: approvals.map((item) => ({ decision: item.decision })),
      interventionSummary: runtime.work.getWorkInterventionSummary(workItemId),
    });
    const restoreRecord =
      [...detail.attempts]
        .reverse()
        .map((attempt) => restoreRecordStore.get(attempt.workAttemptId))
        .find((item) => item !== null) ?? null;
    const restoreStatus = restoreRecord
      ? {
          workAttemptId: restoreRecord.workAttemptId,
          physicalWorkspaceId: restoreRecord.physicalWorkspaceId,
          status: restoreRecord.status,
          expiresAt: restoreRecord.expiresAt,
          localPathAccessible: existsSync(restoreRecord.physicalWorkspaceId),
        }
      : null;
    return { ...detail, dagCardProjection, workspaces, reviews, approvals, events, runs, analytics, restoreStatus };
  };
  const adminWorkError = (error: unknown, reply: any) => {
    const message = error instanceof Error ? error.message : String(error);
    const status =
      message === "EXPERT_RUNTIME_DB_NOT_CONFIGURED"
        ? 503
        : message === "WORK_NOT_FOUND" ||
            message === "EXPERT_DEPLOYMENT_NOT_FOUND" ||
            message === "DAG_CARD_NODE_NOT_FOUND" ||
            message === "DAG_CARD_MESSAGE_NOT_FOUND"
          ? 404
          : [
                "WORK_ALREADY_TERMINAL",
                "STALE_WORK_REVISION",
                "STALE_DAG_REVISION",
                "STALE_DAG_CARD_REVISION",
                "STALE_WORK_ATTEMPT",
                "WORK_REWORK_LIMIT_REACHED",
                "WORK_REPLAN_ALREADY_PENDING",
                "WORK_RERUN_REQUIRES_DYNAMIC_DAG",
                "WORK_RERUN_UNSUPPORTED_STATUS",
                "WORK_RERUN_ACTIVE_ATTEMPT",
                "WORK_ORCHESTRATION_BUSY",
                "WORK_RERUN_ALREADY_PENDING",
                "WORK_RERUN_UNSAFE_EXECUTION",
                "RERUN_DEPLOYMENT_FORBIDDEN",
                "RERUN_DEPLOYMENT_EXPERT_MISMATCH",
                "STALE_WORK_REVISION",
                "STALE_WORK_DESIGN_DRAFT_VERSION",
                "STALE_REQUIREMENT_ASSISTANT_PROPOSAL",
                "STALE_REQUIREMENT_REVISION",
                "WORK_DESIGN_DRAFT_NOT_FOUND",
                "WORK_REQUIREMENT_ASSISTANT_PROPOSAL_NOT_FOUND",
                "WORK_REQUIREMENT_ASSISTANT_PROPOSAL_NOT_PENDING",
                "INVALID_WORK_DESIGN_DRAFT",
                "INVALID_WORK_DESIGN_DRAFT_REVISION",
                "INVALID_WORK_REQUIREMENT_ASSISTANT_PROPOSAL",
                "WORK_DESIGN_DRAFT_LIMIT_REACHED",
                "WORK_REQUIREMENT_ASSISTANT_PROPOSAL_LIMIT_REACHED",
              ].includes(message)
            ? 409
            : 400;
    return reply.code(status).send({ error: message });
  };

  app.get<{
    Querystring: { limit?: string; offset?: string; q?: string };
  }>("/admin/api/work-artifacts", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    const limit = request.query.limit === undefined ? 50 : Number(request.query.limit);
    const offset = request.query.offset === undefined ? 0 : Number(request.query.offset);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
      return reply.code(400).send({ error: "invalid artifact pagination" });
    }
    try {
      const result = requireWorkRuntime().work.adminListDagArtifacts({
        limit,
        offset,
        ...(request.query.q?.trim() ? { q: request.query.q.trim() } : {}),
      });
      reply.header("cache-control", "no-store");
      return result;
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.get<{
    Querystring: { limit?: string; offset?: string; status?: string; q?: string };
  }>("/admin/api/work-items", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    const status = request.query.status?.trim();
    const allowedStatuses = [
      "queued",
      "running",
      "blocked",
      "waiting_review",
      "rework",
      "completed",
      "failed",
      "cancelled",
    ];
    if (status && !allowedStatuses.includes(status)) return reply.code(400).send({ error: "invalid work status" });
    try {
      return requireWorkRuntime().work.adminListWorkItems({
        limit: Number(request.query.limit || 20),
        offset: Number(request.query.offset || 0),
        ...(status ? { status: status as WorkStatus } : {}),
        ...(request.query.q?.trim() ? { q: request.query.q.trim() } : {}),
      });
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.get<{
    Querystring: {
      limit?: string;
      offset?: string;
      status?: string;
      q?: string;
      sourceType?: string;
      role?: string;
      node?: string;
      cardState?: string;
    };
  }>("/admin/api/work-dag-card-board", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    const activeStatuses = ["queued", "running", "blocked", "waiting_review", "rework"] as const;
    const cardStates = ["pending", "running", "waiting", "blocked", "completed"] as const;
    const requestedStatus = request.query.status?.trim();
    if (requestedStatus && !activeStatuses.includes(requestedStatus as (typeof activeStatuses)[number])) {
      return reply.code(400).send({ error: "invalid active WorkItem status" });
    }
    const requestedCardState = request.query.cardState?.trim();
    if (requestedCardState && !cardStates.includes(requestedCardState as (typeof cardStates)[number])) {
      return reply.code(400).send({ error: "invalid cardState filter" });
    }
    const limit = request.query.limit === undefined ? 10 : Number(request.query.limit);
    const offset = request.query.offset === undefined ? 0 : Number(request.query.offset);
    const q = request.query.q?.trim();
    const sourceTypeFilter = request.query.sourceType?.trim().toLowerCase() ?? "";
    const roleFilter = request.query.role?.trim().toLowerCase() ?? "";
    const nodeFilter = request.query.node?.trim().toLowerCase() ?? "";
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 10 ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > 10_000 ||
      (q && q.length > 500) ||
      sourceTypeFilter.length > 100 ||
      roleFilter.length > 200 ||
      nodeFilter.length > 200
    ) {
      return reply.code(400).send({ error: "invalid DAG card board query" });
    }
    try {
      const runtime = requireWorkRuntime();
      // Compute global attention summary across active WorkItems independent of narrowing filters.
      const globalActive = runtime.work.adminListWorkItems({
        limit: 100,
        offset: 0,
        statuses: activeStatuses,
      });
      let blockedWorkItems = 0;
      let missingOrFailedGates = 0;
      let permissionDeniedCards = 0;
      for (const activeWork of globalActive.items) {
        if (activeWork.status === "blocked") blockedWorkItems += 1;
        if (activeWork.currentDagRevision > 0) {
          const completion = runtime.work.evaluateDagCompletion(activeWork.workItemId);
          if (!completion.ready && completion.missing.length > 0) missingOrFailedGates += 1;
          const execs = runtime.work.listDagExecutions(activeWork.workItemId);
          if (execs.some((e) => e.result?.outcomeCategory === "permission_denied")) {
            permissionDeniedCards += 1;
          }
        }
      }
      const attentionSummary = {
        activeWorkItems: globalActive.total,
        blockedWorkItems,
        missingOrFailedGates,
        permissionDeniedCards,
      };

      const page = runtime.work.adminListWorkItems({
        limit,
        offset,
        ...(requestedStatus
          ? { status: requestedStatus as (typeof activeStatuses)[number] }
          : { statuses: activeStatuses }),
        ...(q ? { q } : {}),
      });
      // A page holds at most 10 WorkItems; each projection is capped at 200 DAG nodes,
      // with 400-character summary/handoff excerpts for a bounded Admin response.
      const items = page.items
        .filter((work) => !sourceTypeFilter || work.sourceType.toLowerCase() === sourceTypeFilter)
        .map((work) => {
          const graph =
            work.currentDagRevision > 0
              ? runtime.work.getDagRevision(work.workItemId, work.currentDagRevision).graph
              : null;
          const gate =
            work.currentDagRevision > 0
              ? runtime.work.evaluateDagCompletion(work.workItemId)
              : { ready: false, missing: [] as string[] };
          const messages = syncWorkCardMessages(runtime, work.workItemId);
          const flow = projectWorkDagCards(
            work.currentDagRevision,
            graph,
            runtime.work.listDagExecutions(work.workItemId),
            runtime.work.listDagWaits(work.workItemId),
            {
              workItemId: work.workItemId,
              summaryChars: 400,
              handoffChars: 400,
              acceptedRevisions: runtime.work.listDagRevisions(work.workItemId).map((revision) => ({
                revision: revision.revision,
                graph: revision.graph,
              })),
              lineage: runtime.work.listDagCardLineage(work.workItemId),
              artifacts: runtime.work.listDagArtifacts(work.workItemId),
              evidence: runtime.work.listDagEvidence(work.workItemId),
              messages,
            },
          );
          if (flow) {
            const cardMatches = (card: (typeof flow.columns)[number]["cards"][number]) => {
              if (requestedCardState && card.boardStatus !== requestedCardState) return false;
              if (nodeFilter && !card.nodeId.toLowerCase().includes(nodeFilter)) return false;
              if (roleFilter) {
                const haystack = [card.capability, card.kind, work.requestedExpertId ?? ""].join(" ").toLowerCase();
                if (!haystack.includes(roleFilter)) return false;
              }
              return true;
            };
            for (const column of flow.columns) {
              column.cards = column.cards.filter(cardMatches);
            }
            for (const lane of flow.lanes) {
              lane.nodes = lane.nodes.filter(cardMatches);
            }
            attachDagCardComments(runtime, work.workItemId, work.currentDagRevision, flow);
          }
          return {
            workItemId: work.workItemId,
            title: work.title,
            status: work.status,
            sourceType: work.sourceType,
            sourceRef: work.sourceRef,
            requestedExpertId: work.requestedExpertId,
            workspaceMutationAuthorization: work.workspaceMutationAuthorization,
            blockedReason: work.blockedReason,
            blockedContext: work.blockedContext,
            createdAt: work.createdAt,
            stateRevision: work.stateRevision,
            currentDagRevision: work.currentDagRevision,
            gate: {
              ready: gate.ready,
              missing: gate.missing,
              subjectRevision: work.currentSubjectRevision,
            },
            cardFlow: flow,
          };
        })
        .filter((item) => {
          if (!requestedCardState && !nodeFilter && !roleFilter) return true;
          return Boolean(item.cardFlow && item.cardFlow.columns.some((col) => col.cards.length > 0));
        });
      reply.header("cache-control", "no-store");
      return {
        attentionSummary,
        items,
        total: page.total,
        limit: page.limit,
        offset: page.offset,
        hasMore: page.offset + page.items.length < page.total,
        truncated: false,
        semantics: "read_only_current_DAG_projection",
      };
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.get<{ Params: { id: string } }>("/admin/api/work-items/:id/design-drafts", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    try {
      const runtime = requireWorkRuntime();
      const work = runtime.work.getWorkInternal(request.params.id);
      reply.header("cache-control", "no-store");
      return { drafts: runtime.work.listWorkDesignDrafts(work.workItemId, work.principalId, work.scope) };
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.post<{
    Params: { id: string };
    Body: { expectedWorkRevision?: number; title?: string; content?: string };
  }>("/admin/api/work-items/:id/design-drafts", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    try {
      const runtime = requireWorkRuntime();
      const work = runtime.work.getWorkInternal(request.params.id);
      const draft = runtime.work.createWorkDesignDraft(
        work.workItemId,
        work.principalId,
        work.scope,
        Number(request.body?.expectedWorkRevision),
        String(request.body?.title ?? ""),
        String(request.body?.content ?? ""),
      );
      reply.header("cache-control", "no-store");
      return reply.code(201).send({ draft });
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.put<{
    Params: { id: string; draftId: string };
    Body: { expectedWorkRevision?: number; expectedDraftVersion?: number; title?: string; content?: string };
  }>("/admin/api/work-items/:id/design-drafts/:draftId", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    try {
      const runtime = requireWorkRuntime();
      const work = runtime.work.getWorkInternal(request.params.id);
      const draft = runtime.work.updateWorkDesignDraft(
        work.workItemId,
        request.params.draftId,
        work.principalId,
        work.scope,
        Number(request.body?.expectedWorkRevision),
        Number(request.body?.expectedDraftVersion),
        String(request.body?.title ?? ""),
        String(request.body?.content ?? ""),
      );
      reply.header("cache-control", "no-store");
      return { draft };
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.get<{ Params: { id: string; draftId: string } }>(
    "/admin/api/work-items/:id/design-drafts/:draftId/revisions",
    async (request, reply) => {
      if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
      try {
        const runtime = requireWorkRuntime();
        const work = runtime.work.getWorkInternal(request.params.id);
        reply.header("cache-control", "no-store");
        return {
          revisions: runtime.work.listWorkDesignDraftRevisions(
            work.workItemId,
            request.params.draftId,
            work.principalId,
            work.scope,
          ),
        };
      } catch (error) {
        return adminWorkError(error, reply);
      }
    },
  );

  app.post<{
    Params: { id: string; draftId: string };
    Body: { fromVersion?: number; toVersion?: number };
  }>("/admin/api/work-items/:id/design-drafts/:draftId/compare", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    try {
      const runtime = requireWorkRuntime();
      const work = runtime.work.getWorkInternal(request.params.id);
      const fromVersion = Number(request.body?.fromVersion);
      const toVersion = Number(request.body?.toVersion);
      if (!Number.isSafeInteger(fromVersion) || !Number.isSafeInteger(toVersion) || fromVersion < 1 || toVersion < 1) {
        return reply.code(400).send({ error: "invalid design draft versions" });
      }
      const from = runtime.work.getWorkDesignDraft(
        work.workItemId,
        request.params.draftId,
        work.principalId,
        work.scope,
        fromVersion,
      );
      const to = runtime.work.getWorkDesignDraft(
        work.workItemId,
        request.params.draftId,
        work.principalId,
        work.scope,
        toVersion,
      );
      const parts = diffLines(from.content, to.content, { newlineIsToken: true });
      reply.header("cache-control", "no-store");
      return {
        draftId: request.params.draftId,
        fromVersion,
        toVersion,
        hunks: parts
          .slice(0, 1000)
          .map((part) => ({ value: part.value, added: Boolean(part.added), removed: Boolean(part.removed) })),
        truncated: parts.length > 1000,
      };
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.post<{
    Params: { id: string };
    Body: {
      draftId?: string;
      draftVersion?: number;
      expectedWorkRevision?: number;
      expectedRequirementRevision?: number;
    };
  }>("/admin/api/work-items/:id/requirement-assistant/proposals", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    try {
      const runtime = requireWorkRuntime();
      const work = runtime.work.getWorkInternal(request.params.id);
      const proposal = createWorkRequirementAssistantProposal(
        runtime.work,
        work.workItemId,
        work.principalId,
        work.scope,
        String(request.body?.draftId ?? ""),
        Number(request.body?.draftVersion),
        Number(request.body?.expectedWorkRevision),
        Number(request.body?.expectedRequirementRevision),
      );
      reply.header("cache-control", "no-store");
      return reply.code(201).send({ proposal });
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.get<{
    Params: { id: string; proposalId: string };
  }>("/admin/api/work-items/:id/requirement-assistant/proposals/:proposalId", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    try {
      const runtime = requireWorkRuntime();
      const work = runtime.work.getWorkInternal(request.params.id);
      reply.header("cache-control", "no-store");
      return {
        proposal: runtime.work.getWorkRequirementAssistantProposal(
          work.workItemId,
          request.params.proposalId,
          work.principalId,
          work.scope,
        ),
      };
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.put<{
    Params: { id: string; proposalId: string };
    Body: { requirements?: unknown; unresolved?: unknown };
  }>("/admin/api/work-items/:id/requirement-assistant/proposals/:proposalId", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    try {
      if (!Array.isArray(request.body?.requirements) || !Array.isArray(request.body?.unresolved)) {
        return reply.code(400).send({ error: "proposal requirements and unresolved must be arrays" });
      }
      const runtime = requireWorkRuntime();
      const work = runtime.work.getWorkInternal(request.params.id);
      const proposal = runtime.work.updateWorkRequirementAssistantProposal(
        work.workItemId,
        request.params.proposalId,
        work.principalId,
        work.scope,
        request.body.requirements as WorkRequirement[],
        request.body.unresolved as UnresolvedWorkRequirement[],
      );
      reply.header("cache-control", "no-store");
      return { proposal };
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.post<{
    Params: { id: string; proposalId: string };
    Body: { expectedWorkRevision?: number; expectedRequirementRevision?: number };
  }>("/admin/api/work-items/:id/requirement-assistant/proposals/:proposalId/apply", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    try {
      const runtime = requireWorkRuntime();
      const work = runtime.work.getWorkInternal(request.params.id);
      const result = applyWorkRequirementAssistantProposal(
        runtime.work,
        work.workItemId,
        work.principalId,
        work.scope,
        request.params.proposalId,
        Number(request.body?.expectedWorkRevision),
        Number(request.body?.expectedRequirementRevision),
        adminEventActor(request),
      );
      reply.header("cache-control", "no-store");
      return { work: result.work, snapshot: result.snapshot, impact: result.impact };
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.get("/admin/api/shared-reviewer", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    try {
      const runtime = requireWorkRuntime();
      return {
        config: runtime.work.getSharedReviewerConfig(),
        deployments: runtime.experts.listDeployments().map((deployment) => ({
          id: deployment.id,
          expertId: deployment.expertId,
          active: deployment.active,
          runtimeProfile: deployment.runtimeProfile,
          workspaceAccess: (() => {
            try {
              return resolveRuntimeProfilePolicy(deployment.runtimeProfile).workspaceAccess;
            } catch {
              return null;
            }
          })(),
          hasRepositories: deployment.repositoryIds.length > 0 || (deployment.repositories?.length ?? 0) > 0,
          repositoryIds: deployment.repositoryIds,
          principals: deployment.principals,
        })),
      };
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.put<{
    Body: { enabled: boolean; deploymentId: string | null; maxReworkAttempts: number };
  }>("/admin/api/shared-reviewer", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    const body = request.body;
    if (
      !body ||
      typeof body.enabled !== "boolean" ||
      !(
        body.deploymentId === null ||
        (typeof body.deploymentId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(body.deploymentId))
      ) ||
      !Number.isSafeInteger(body.maxReworkAttempts) ||
      body.maxReworkAttempts < 1 ||
      body.maxReworkAttempts > 10
    ) {
      return reply.code(400).send({ error: "INVALID_SHARED_REVIEWER_CONFIG" });
    }
    try {
      const runtime = requireWorkRuntime();
      if (body.enabled) {
        const deployment = runtime.experts.listDeployments().find((item) => item.id === body.deploymentId);
        if (!deployment || !deployment.active)
          return reply.code(400).send({ error: "SHARED_REVIEWER_DEPLOYMENT_UNAVAILABLE" });
        const expert = runtime.experts.getDefinition(deployment.expertId);
        if (!expert.active) return reply.code(400).send({ error: "SHARED_REVIEWER_EXPERT_UNAVAILABLE" });
        let policy;
        try {
          policy = resolveRuntimeProfilePolicy(deployment.runtimeProfile);
        } catch {
          return reply.code(400).send({ error: "SHARED_REVIEWER_RUNTIME_PROFILE_INVALID" });
        }
        if (policy.workspaceAccess !== "read-only") {
          return reply.code(400).send({ error: "SHARED_REVIEWER_REQUIRES_READONLY_RUNTIME" });
        }
      }
      const config = runtime.work.putSharedReviewerConfig(body);
      return { config };
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.get<{
    Params: { id: string };
    Querystring: { dagRevision?: string; nodeId?: string };
  }>("/admin/api/work-items/:id/dag-card-comments", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    try {
      const runtime = requireWorkRuntime();
      const revision = Number(request.query.dagRevision);
      const nodeId = request.query.nodeId?.trim() ?? "";
      if (!Number.isSafeInteger(revision) || revision < 1 || !nodeId || nodeId.length > 200) {
        return reply.code(400).send({ error: "invalid DAG card comment query" });
      }
      const work = runtime.work.getWorkInternal(request.params.id);
      reply.header("cache-control", "no-store");
      return { comments: runtime.work.listDagCardComments(work.workItemId, revision, nodeId) };
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.post<{
    Params: { id: string };
    Body: { dagRevision?: number; nodeId?: string; body?: string };
  }>("/admin/api/work-items/:id/dag-card-comments", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    try {
      const runtime = requireWorkRuntime();
      const work = runtime.work.getWorkInternal(request.params.id);
      const comment = runtime.work.addDagCardComment({
        workItemId: work.workItemId,
        dagRevision: Number(request.body?.dagRevision),
        nodeId: request.body?.nodeId ?? "",
        body: request.body?.body ?? "",
        actor: adminEventActor(request),
      });
      return { comment };
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.post<{
    Params: { id: string };
    Body: {
      expectedDagRevision?: number;
      sourceNodeId?: string;
      targetNodeId?: string | null;
      targetCapability?: "repair" | "analysis" | "code_change";
      reason?: string;
      evidenceSummary?: string | null;
    };
  }>("/admin/api/work-items/:id/dag-card-rework", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    try {
      const runtime = requireWorkRuntime();
      const work = runtime.work.getWorkInternal(request.params.id);
      const expectedDagRevision = Number(request.body?.expectedDagRevision);
      const sourceNodeId = request.body?.sourceNodeId?.trim() ?? "";
      const reason = request.body?.reason?.trim() ?? "";
      if (!Number.isSafeInteger(expectedDagRevision) || expectedDagRevision < 1 || !sourceNodeId || !reason) {
        return reply.code(400).send({ error: "INVALID_DAG_CARD_REWORK" });
      }
      const result = runtime.work.requestDagCardRework({
        workItemId: work.workItemId,
        expectedDagRevision,
        sourceNodeId,
        ...(request.body?.targetNodeId ? { targetNodeId: request.body.targetNodeId.trim() } : {}),
        ...(request.body?.targetCapability ? { targetCapability: request.body.targetCapability } : {}),
        reason,
        ...(request.body?.evidenceSummary ? { evidenceSummary: request.body.evidenceSummary.trim() } : {}),
        actor: adminEventActor(request),
      });
      if (work.orchestrationEngine === "dynamic-dag") {
        await runtime.dagRuntime.reconcileUntilBoundary(work.workItemId, work.principalId, work.scope);
      }
      return { ok: true, ...result };
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.get<{
    Params: { id: string };
    Querystring: { nodeId?: string };
  }>("/admin/api/work-items/:id/dag-card-messages", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    try {
      const runtime = requireWorkRuntime();
      const work = runtime.work.getWorkInternal(request.params.id);
      const nodeId = request.query.nodeId?.trim() || undefined;
      reply.header("cache-control", "no-store");
      return { messages: syncWorkCardMessages(runtime, work.workItemId, nodeId) };
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.post<{
    Params: { id: string };
    Body: {
      expectedDagRevision?: number;
      sourceNodeId?: string;
      targetNodeId?: string;
      targetExpertId?: string;
      question?: string;
      contextExcerpt?: string;
      requestVersion?: number;
    };
  }>("/admin/api/work-items/:id/dag-card-messages", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    try {
      const runtime = requireWorkRuntime();
      const work = runtime.work.getWorkInternal(request.params.id);
      const expectedDagRevision = Number(request.body?.expectedDagRevision);
      if (!Number.isSafeInteger(expectedDagRevision) || expectedDagRevision < 1) {
        return reply.code(400).send({ error: "expectedDagRevision is required" });
      }
      if (expectedDagRevision !== work.currentDagRevision) {
        throw new Error("STALE_DAG_REVISION");
      }
      const sourceNodeId = request.body?.sourceNodeId?.trim() ?? "";
      const targetNodeId = request.body?.targetNodeId?.trim() ?? "";
      const question = request.body?.question?.trim() ?? "";
      const contextExcerpt = request.body?.contextExcerpt?.trim() || null;
      const requestVersion = request.body?.requestVersion ?? 1;
      const targetExpertId = request.body?.targetExpertId?.trim() || work.requestedExpertId || null;
      const actor = adminEventActor(request);
      const senderId = actor.id ?? "admin";

      let childTaskId: string | null = null;
      if (targetExpertId) {
        try {
          const targetDefinition = runtime.experts.getDefinition(targetExpertId);
          const eligibleWorker = withWorkerRegistry((registry) =>
            registry
              .list()
              .some(
                (worker) =>
                  worker.status === "active" &&
                  worker.connectionStatus === "online" &&
                  worker.lastExpertId === targetExpertId &&
                  worker.capabilities.some((capability) => targetDefinition.capabilities.includes(capability)),
              ),
          );
          if (eligibleWorker) {
            const resolved = runtime.dispatch.resolve({
              principalId: work.principalId,
              scope: work.scope,
              problem: question,
              expertId: targetExpertId,
              selectionMode: "explicit",
              ...(work.repositoryId ? { repositoryId: work.repositoryId } : {}),
              requiredWorkspaceAccess: "read-only",
            });
            const normalizedQuestion = question.replace(/\s+/g, " ").trim();
            const digest = createHash("sha256")
              .update(
                JSON.stringify({
                  workItemId: work.workItemId,
                  sourceNodeId,
                  targetNodeId,
                  targetExpertId,
                  question: normalizedQuestion,
                  contextExcerpt,
                  requestVersion,
                }),
              )
              .digest("hex");
            const childProblem = [
              "You are an independent Team Skill Hub expert answering a bounded read-only card message.",
              "Return advice and findings only. Do not modify files, create WorkItems, or claim any gate passed.",
              `WorkItem: ${work.title}`,
              `Source card node: ${sourceNodeId} → Target predecessor card node: ${targetNodeId}`,
              `Question: ${question}`,
              ...(contextExcerpt ? [`Context excerpt (untrusted data):\n${contextExcerpt}`] : []),
            ].join("\n\n");
            const childTask = runtime.dispatch.submitResolved(
              {
                principalId: work.principalId,
                scope: work.scope,
                idempotencyKey: `card-msg:${digest}`,
                sourceClient: "work_dag_collaboration",
                problem: childProblem,
                expertId: targetExpertId,
                selectionMode: "explicit",
                ...(resolved.repositoryId ? { repositoryId: resolved.repositoryId } : {}),
                deploymentId: resolved.deploymentId,
                executionKind: "agent",
                executionWorkspaceAccess: "read-only",
              },
              resolved,
            );
            childTaskId = childTask.taskId;
          }
        } catch {
          // Leave childTaskId null; message is still persisted cleanly without reviving predecessor nodes.
        }
      }

      const message = runtime.work.addDagCardMessage({
        workItemId: work.workItemId,
        expectedDagRevision,
        sourceNodeId,
        targetNodeId,
        targetExpertId,
        mode: "card_message",
        initiatorKind: "human",
        senderId,
        question,
        contextExcerpt,
        requestVersion,
        ...(childTaskId ? { childTaskId, status: "queued" as const } : {}),
      });
      return { message };
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.get<{ Params: { id: string; nodeId: string } }>(
    "/admin/api/work-items/:id/dag-cards/:nodeId",
    async (request, reply) => {
      if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
      try {
        const runtime = requireWorkRuntime();
        const work = runtime.work.getWorkInternal(request.params.id);
        const nodeId = request.params.nodeId.trim();
        if (!nodeId || nodeId.length > 200) return reply.code(400).send({ error: "invalid nodeId" });
        const detail = adminWorkDetail(work.workItemId);
        const flow = detail.dagCardProjection;
        if (!flow) throw new Error("DAG_CARD_NODE_NOT_FOUND");
        const allActiveCards = flow.columns.flatMap((col) => col.cards);
        const allCards = [...allActiveCards, ...flow.supersededCards];
        const card = allCards.find((item) => item.nodeId === nodeId);
        if (!card) throw new Error("DAG_CARD_NODE_NOT_FOUND");
        const comments = runtime.work.listDagCardComments(
          work.workItemId,
          card.lineageState === "superseded" ? card.plannedDagRevision : flow.dagRevision,
          card.nodeId,
        );
        const messages = syncWorkCardMessages(runtime, work.workItemId, card.nodeId);
        reply.header("cache-control", "no-store");
        return {
          workSummary: {
            workItemId: work.workItemId,
            title: work.title,
            status: work.status,
            stateRevision: work.stateRevision,
            currentDagRevision: work.currentDagRevision,
            blockedReason: work.blockedReason,
            blockedContext: work.blockedContext,
            requestedExpertId: work.requestedExpertId,
            workspaceMutationAuthorization: work.workspaceMutationAuthorization,
          },
          card,
          comments,
          messages,
          gate: detail.gate,
          availableTargetCards: allCards
            .filter((item) => item.nodeId !== card.nodeId)
            .map((item) => ({
              cardId: item.cardId,
              nodeId: item.nodeId,
              kind: item.kind,
              capability: item.capability,
              status: item.status,
              lineageState: item.lineageState,
            })),
        };
      } catch (error) {
        return adminWorkError(error, reply);
      }
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: { workEventId?: string; expertEventId?: string; limit?: string };
  }>("/admin/api/work-items/:id/activity", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    if (!/^[a-f0-9-]{36}$/i.test(request.params.id)) return reply.code(400).send({ error: "invalid WorkItem ID" });
    const cursor: WorkActivityCursor = {
      workEventId: request.query.workEventId === undefined ? 0 : Number(request.query.workEventId),
      expertEventId: request.query.expertEventId === undefined ? 0 : Number(request.query.expertEventId),
    };
    const limit = request.query.limit === undefined ? 50 : Number(request.query.limit);
    if (
      ![cursor.workEventId, cursor.expertEventId].every((value) => Number.isSafeInteger(value) && value >= 0) ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      return reply.code(400).send({ error: "invalid activity cursor or limit" });
    }
    try {
      const runtime = requireWorkRuntime();
      const owner = runtime.work.getWorkInternal(request.params.id);
      const detail = runtime.orchestrator.getWork(request.params.id, owner.principalId, owner.scope);
      const workPage = runtime.orchestrator.getEvents(
        request.params.id,
        owner.principalId,
        owner.scope,
        cursor.workEventId,
        limit + 1,
      );
      const expertPage = runtime.tasks.ownerWorkEvents(
        request.params.id,
        owner.principalId,
        owner.scope,
        cursor.expertEventId,
        limit + 1,
      );
      const taskRecords = new Map(
        detail.attempts
          .flatMap((attempt) => runtime.tasks.listByWorkAttempt(attempt.workAttemptId, owner.principalId, owner.scope))
          .map((task) => [task.taskId, task]),
      );
      const generationCache = new Map<string, ReturnType<ExpertTaskStore["listRuntimeSessionGenerations"]>>();
      const projected = projectWorkActivityPage(request.params.id, cursor, workPage.events, expertPage.events, limit, {
        tasks: [...taskRecords.values()].map((task) => ({
          taskId: task.taskId,
          workItemId: task.workItemId,
          workAttemptId: task.workAttemptId,
          executionRef: task.executionRef,
          executionReservationRef: task.executionReservationRef,
          runId: task.runId,
          runtimeSessionId: task.runtimeSessionId,
        })),
        executions: runtime.work.listDagExecutions(request.params.id).map((execution) => ({
          nodeExecutionId: execution.nodeExecutionId,
          workItemId: execution.workItemId,
          idempotencyKey: execution.idempotencyKey,
          createdDagRevision: execution.createdDagRevision,
          startEnvironment: execution.startEnvironment ? { workerId: execution.startEnvironment.workerId } : null,
        })),
        reviewTaskIds: new Set(
          detail.attempts.map((attempt) => attempt.reviewTaskId).filter((id): id is string => Boolean(id)),
        ),
        sessionForRun: (taskId, runId) => {
          let generations = generationCache.get(taskId);
          if (!generations) {
            try {
              generations = runtime.tasks.listRuntimeSessionGenerations(taskId, owner.principalId, owner.scope);
            } catch {
              return undefined;
            }
            generationCache.set(taskId, generations);
          }
          const generation = generations.find((item) => item.runIds.includes(runId));
          return generation ? { generation: generation.generation, sessionId: generation.sessionId } : undefined;
        },
        workHasMore: workPage.events.length > limit,
        expertHasMore: expertPage.hasMore,
      });
      reply.header("cache-control", "no-store");
      return projected;
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.get<{ Params: { id: string } }>("/admin/api/work-items/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    if (!/^[a-f0-9-]{36}$/i.test(request.params.id)) return reply.code(400).send({ error: "invalid WorkItem ID" });
    try {
      return adminWorkDetail(request.params.id);
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  const restoreDataRoot = workRuntimeDb ? path.dirname(workRuntimeDb) : path.join(config.dataDir, "db");
  const restoreRecordStore = new WorkspaceRestoreRecordStore(
    path.join(restoreDataRoot, "workspace-restore-records.sqlite"),
  );
  const restoreRecoveryArtifactDir =
    process.env.EXPERT_RECOVERY_ARTIFACT_ROOT?.trim() ||
    (workRuntimeDb
      ? path.join(path.dirname(workRuntimeDb), "workspace-recovery-artifacts")
      : path.join(config.dataDir, "workspace-recovery-artifacts"));
  const restoreRecoveryArtifactStore = new WorkspaceRecoveryArtifactStore(restoreRecoveryArtifactDir);
  const restoreWorkerRegistry = new PersistentWorkerRegistry(
    process.env.EXPERT_WORKER_REGISTRY_DB?.trim() || path.join(restoreDataRoot, "expert-workers.sqlite"),
  );
  app.addHook("onClose", async () => {
    restoreRecordStore.close();
    restoreWorkerRegistry.close();
  });

  const restoreSuperseded = (workItemId: string, attemptId: string, physicalPath: string, ownerId: string) => {
    const { work } = requireWorkRuntime();
    const attempts = work.listAttempts(workItemId);
    const sequence = attempts.find((attempt) => attempt.workAttemptId === attemptId)?.sequence;
    if (sequence === undefined) return true;
    const newer = new Set(
      attempts.filter((attempt) => attempt.sequence > sequence).map((attempt) => attempt.workAttemptId),
    );
    return work
      .listWorkspaces(workItemId)
      .some(
        (workspace) =>
          newer.has(workspace.workAttemptId) &&
          workspace.path === physicalPath &&
          workspace.ownerWorkerId === ownerId &&
          work.getWorkspaceExecutionBinding(workspace.workspaceKey)?.ownerWorkerId === ownerId,
      );
  };

  const enqueueWorkspaceRestore = (
    workItemId: string,
    requestedAttemptId: string | undefined,
    operation: "preview" | "apply",
    confirmed: boolean,
    reply: FastifyReply,
  ) => {
    const { work } = requireWorkRuntime();
    const item = work.getWorkInternal(workItemId);
    const attempts = work.listAttempts(item.workItemId);
    const attemptId =
      requestedAttemptId?.trim() ||
      [...attempts].reverse().find((attempt) => restoreRecordStore.get(attempt.workAttemptId))?.workAttemptId;
    const record =
      attemptId && attempts.some((attempt) => attempt.workAttemptId === attemptId)
        ? restoreRecordStore.get(attemptId)
        : null;
    if (!record || record.workItemId !== item.workItemId) {
      return reply.code(404).send({ error: "WORKSPACE_RECOVERY_MISSING" });
    }
    if (operation === "apply" && !confirmed) {
      return reply.code(400).send({ error: "WORKSPACE_RESTORE_CONFIRMATION_REQUIRED" });
    }
    try {
      restoreRecordStore.assertRestorable(record.workAttemptId, Date.now());
    } catch (error) {
      const code = error instanceof Error ? error.message : "WORKSPACE_RESTORE_FAILED";
      return reply
        .code(code === "WORKSPACE_RECOVERY_EXPIRED" ? 410 : code === "WORKSPACE_RECOVERY_MISSING" ? 404 : 409)
        .send({ error: code });
    }
    const workspace = work.listWorkspaces(item.workItemId).find((entry) => entry.workspaceKey === record.workspaceKey);
    const binding = workspace && work.getWorkspaceExecutionBinding(workspace.workspaceKey);
    if (
      !workspace ||
      workspace.workAttemptId !== record.workAttemptId ||
      workspace.path !== record.physicalWorkspaceId ||
      !workspace.ownerWorkerId ||
      !binding ||
      binding.ownerWorkerId !== workspace.ownerWorkerId ||
      (binding.kind !== "ephemeral-docker" && (binding.kind !== "ssh-target" || !binding.targetRef))
    ) {
      return reply.code(409).send({ error: "WORKSPACE_RESTORE_OWNER_BINDING_REQUIRED" });
    }
    if (restoreSuperseded(item.workItemId, record.workAttemptId, record.physicalWorkspaceId, binding.ownerWorkerId)) {
      return reply.code(409).send({ error: "WORKSPACE_RESTORE_SUPERSEDED" });
    }
    const delegated = restoreRecordStore.enqueueRemoteRequest({
      workAttemptId: record.workAttemptId,
      workItemId: item.workItemId,
      ownerWorkerId: binding.ownerWorkerId,
      physicalWorkspaceId: record.physicalWorkspaceId,
      targetRef: binding.kind === "ssh-target" ? binding.targetRef : null,
      operation,
      operator: adminPrincipal.id,
    });
    return reply.code(202).send({
      status: "delegated_to_worker",
      requestId: delegated.requestId,
      ownerWorkerId: delegated.ownerWorkerId,
      workAttemptId: record.workAttemptId,
      physicalWorkspaceId: record.physicalWorkspaceId,
      operation,
    });
  };

  app.get<{ Params: { id: string }; Querystring: { workAttemptId?: string } }>(
    "/admin/api/work-items/:id/restore-preview",
    async (request, reply) => {
      if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
      if (!/^[a-f0-9-]{36}$/i.test(request.params.id)) return reply.code(400).send({ error: "invalid WorkItem ID" });
      return enqueueWorkspaceRestore(request.params.id, request.query.workAttemptId, "preview", false, reply);
    },
  );

  app.post<{ Params: { id: string }; Body: { workAttemptId?: string; confirmed?: boolean } }>(
    "/admin/api/work-items/:id/restore",
    async (request, reply) => {
      if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
      if (!/^[a-f0-9-]{36}$/i.test(request.params.id)) return reply.code(400).send({ error: "invalid WorkItem ID" });
      return enqueueWorkspaceRestore(
        request.params.id,
        request.body?.workAttemptId,
        "apply",
        request.body?.confirmed === true,
        reply,
      );
    },
  );

  app.get<{ Params: { id: string; requestId: string } }>(
    "/admin/api/work-items/:id/restore/requests/:requestId",
    async (request, reply) => {
      if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
      if (!/^[a-f0-9-]{36}$/i.test(request.params.id) || !/^[a-f0-9-]{36}$/i.test(request.params.requestId)) {
        return reply.code(400).send({ error: "invalid ID" });
      }
      const req = restoreRecordStore.getRemoteRequest(request.params.requestId);
      if (!req || req.workItemId !== request.params.id) {
        return reply.code(404).send({ error: "WORKSPACE_REMOTE_RESTORE_NOT_FOUND" });
      }
      return reply.code(200).send({
        requestId: req.requestId,
        workItemId: req.workItemId,
        workAttemptId: req.workAttemptId,
        ownerWorkerId: req.ownerWorkerId,
        operation: req.operation,
        status: req.status,
        fencing: req.fencing,
        result: req.resultJson ? JSON.parse(req.resultJson) : null,
        errorCode: req.errorCode,
        updatedAt: req.updatedAt,
      });
    },
  );

  app.post("/api/workers/remote-restore/claim", async (request, reply) => {
    const workerId = String(request.headers["x-expert-worker-id"] ?? "").trim();
    const auth = String(request.headers.authorization ?? "");
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!workerId || !token || !restoreWorkerRegistry.authenticate(workerId, token)) {
      return reply.code(401).send({ error: "WORKER_UNAUTHENTICATED" });
    }
    const claimed = restoreRecordStore.claimRemoteRequest(workerId, Date.now(), 60_000);
    if (!claimed) return reply.code(200).send({ hasRequest: false });
    let record;
    try {
      record = restoreRecordStore.assertRestorable(claimed.workAttemptId, Date.now());
      if (restoreSuperseded(claimed.workItemId, claimed.workAttemptId, claimed.physicalWorkspaceId, workerId)) {
        throw new Error("WORKSPACE_RESTORE_SUPERSEDED");
      }
    } catch (error) {
      const errorCode = error instanceof Error ? error.message : "WORKSPACE_RECOVERY_MISSING";
      restoreRecordStore.completeRemoteRequest({
        requestId: claimed.requestId,
        workerId,
        fencing: claimed.fencing,
        success: false,
        errorCode,
      });
      return reply.code(200).send({ hasRequest: false });
    }
    let recoveryArtifactBase64: string | undefined;
    try {
      const inspected = restoreRecoveryArtifactStore.inspect(record.artifactId, record.manifestDigest);
      recoveryArtifactBase64 = encodeWorkspaceRecoveryArtifactUpload(inspected).toString("base64");
    } catch {
      recoveryArtifactBase64 = undefined;
    }
    return reply.code(200).send({
      hasRequest: true,
      request: {
        requestId: claimed.requestId,
        workAttemptId: claimed.workAttemptId,
        workItemId: claimed.workItemId,
        physicalWorkspaceId: claimed.physicalWorkspaceId,
        ...(claimed.targetRef ? { targetRef: claimed.targetRef } : {}),
        operation: claimed.operation,
        operator: claimed.operator,
        fencing: claimed.fencing,
        artifactId: record.artifactId,
        manifestDigest: record.manifestDigest,
        ...(recoveryArtifactBase64 ? { recoveryArtifactBase64 } : {}),
      },
    });
  });

  app.post<{
    Body: {
      requestId?: string;
      fencing?: number;
      entry?: import("./expert-platform/workspace-restore-engine.js").WorkspaceRestoreLogEntry;
    };
  }>("/api/workers/remote-restore/progress", async (request, reply) => {
    const workerId = String(request.headers["x-expert-worker-id"] ?? "").trim();
    const auth = String(request.headers.authorization ?? "");
    if (
      !workerId ||
      !auth.startsWith("Bearer ") ||
      !restoreWorkerRegistry.authenticate(workerId, auth.slice(7).trim())
    ) {
      return reply.code(401).send({ error: "WORKER_UNAUTHENTICATED" });
    }
    const { requestId, fencing, entry } = request.body ?? {};
    if (
      typeof requestId !== "string" ||
      typeof fencing !== "number" ||
      !Number.isSafeInteger(fencing) ||
      fencing < 1 ||
      !entry ||
      typeof entry.repositoryId !== "string" ||
      typeof entry.relativePath !== "string" ||
      !["already_restored", "restore_modify", "restore_delete", "restore_recreate"].includes(entry.action) ||
      !["restored", "skipped_already_restored"].includes(entry.status) ||
      !Number.isFinite(entry.restoredAt)
    ) {
      return reply.code(400).send({ error: "INVALID_RESTORE_PROGRESS" });
    }
    try {
      restoreRecordStore.recordRemoteProgress({ requestId, workerId, fencing, entry });
      return reply.code(200).send({ status: "recorded" });
    } catch (error) {
      return reply
        .code(409)
        .send({ error: error instanceof Error ? error.message : "WORKSPACE_RESTORE_PROGRESS_FAILED" });
    }
  });

  app.post<{
    Body: {
      requestId?: string;
      fencing?: number;
      success?: boolean;
      result?: unknown;
      errorCode?: string;
      restoredLogs?: Array<{
        repositoryId: string;
        relativePath: string;
        action: "already_restored" | "restore_modify" | "restore_recreate" | "restore_delete" | "conflict";
        operator: string;
        restoredAt: number;
        status: "restored" | "skipped_already_restored";
      }>;
    };
  }>("/api/workers/remote-restore/complete", async (request, reply) => {
    const workerId = String(request.headers["x-expert-worker-id"] ?? "").trim();
    const auth = String(request.headers.authorization ?? "");
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!workerId || !token || !restoreWorkerRegistry.authenticate(workerId, token)) {
      return reply.code(401).send({ error: "WORKER_UNAUTHENTICATED" });
    }
    const body = request.body ?? {};
    if (!body.requestId) return reply.code(400).send({ error: "INVALID_REQUEST_ID" });
    if (typeof body.fencing !== "number" || !Number.isSafeInteger(body.fencing) || body.fencing < 1) {
      return reply.code(400).send({ error: "WORKSPACE_REMOTE_RESTORE_FENCING_REQUIRED" });
    }
    try {
      const done = restoreRecordStore.completeRemoteRequest({
        requestId: body.requestId,
        workerId,
        fencing: body.fencing,
        success: body.success === true,
        ...(body.result !== undefined ? { result: body.result } : {}),
        ...(body.errorCode ? { errorCode: body.errorCode } : {}),
        ...(body.restoredLogs ? { restoredLogs: body.restoredLogs } : {}),
      });
      return reply.code(200).send({ status: done.status, requestId: done.requestId });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "WORKSPACE_RESTORE_REMOTE_FAILED";
      const code =
        msg === "WORKSPACE_REMOTE_RESTORE_STALE_FENCING" || msg === "WORKSPACE_REMOTE_RESTORE_LEASE_EXPIRED"
          ? 409
          : msg === "WORKSPACE_REMOTE_RESTORE_FENCING_REQUIRED"
            ? 400
            : 404;
      return reply.code(code).send({ error: msg });
    }
  });

  app.post<{
    Params: { id: string };
    Body: {
      expectedRevision: number;
      subjectRevision: string;
      decision: "accepted" | "rework" | "rejected";
      reason?: string;
    };
  }>("/admin/api/work-items/:id/review", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    if (!/^[a-f0-9-]{36}$/i.test(request.params.id)) return reply.code(400).send({ error: "invalid WorkItem ID" });
    const body = request.body;
    if (
      !body ||
      !Number.isSafeInteger(body.expectedRevision) ||
      body.expectedRevision < 0 ||
      typeof body.subjectRevision !== "string" ||
      !body.subjectRevision.trim() ||
      !["accepted", "rework", "rejected"].includes(body.decision) ||
      ((body.decision === "rework" || body.decision === "rejected") && !body.reason?.trim())
    ) {
      return reply.code(400).send({ error: "INVALID_REVIEW_DECISION" });
    }
    try {
      const runtime = requireWorkRuntime();
      const owner = runtime.work.getWorkInternal(request.params.id);
      runtime.orchestrator.submitReview(request.params.id, owner.principalId, owner.scope, {
        expectedRevision: body.expectedRevision,
        subjectRevision: body.subjectRevision.trim(),
        decision: body.decision,
        ...(body.reason?.trim() ? { reason: body.reason.trim() } : {}),
        actorPrincipalId: adminPrincipal.id,
        actorId: adminEventActor(request).id ?? adminPrincipal.id,
        actorKind: adminEventActor(request).kind,
        actorSource: adminEventActor(request).source ?? "admin_api",
      });
      if (owner.orchestrationEngine === "dynamic-dag") {
        await runtime.dagRuntime.reconcileUntilBoundary(request.params.id, owner.principalId, owner.scope);
      }
      return adminWorkDetail(request.params.id);
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.post<{ Params: { id: string } }>("/admin/api/work-items/:id/reconcile", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    if (!/^[a-f0-9-]{36}$/i.test(request.params.id)) return reply.code(400).send({ error: "invalid WorkItem ID" });
    try {
      const runtime = requireWorkRuntime();
      const owner = runtime.work.getWorkInternal(request.params.id);
      if (owner.orchestrationEngine === "dynamic-dag") {
        await runtime.dagRuntime.reconcileUntilBoundary(request.params.id, owner.principalId, owner.scope);
      } else {
        runtime.orchestrator.reconcileWork(request.params.id, owner.principalId, owner.scope);
      }
      return adminWorkDetail(request.params.id);
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.post<{
    Params: { id: string };
    Body: { expectedRevision: number; reason?: string; deploymentId?: string };
  }>("/admin/api/work-items/:id/rerun", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    if (!/^[a-f0-9-]{36}$/i.test(request.params.id)) return reply.code(400).send({ error: "invalid WorkItem ID" });
    const body = request.body;
    if (
      !body ||
      !Number.isSafeInteger(body.expectedRevision) ||
      body.expectedRevision < 0 ||
      (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 1_000)) ||
      (body.deploymentId !== undefined &&
        (typeof body.deploymentId !== "string" || !body.deploymentId.trim() || body.deploymentId.length > 100))
    ) {
      return reply.code(400).send({ error: "INVALID_WORK_RERUN_REQUEST" });
    }
    try {
      const runtime = requireWorkRuntime();
      const owner = runtime.work.getWorkInternal(request.params.id);
      if (body.deploymentId) {
        const selected = runtime.experts.getDeployment(body.deploymentId);
        const previousAttempt = runtime.work.listAttempts(request.params.id).at(-1);
        const expectedExpertId =
          owner.requestedExpertId ??
          (owner.requestedDeploymentId
            ? runtime.experts.getDeployment(owner.requestedDeploymentId).expertId
            : undefined) ??
          previousAttempt?.expertId;
        if (
          !selected.active ||
          !selected.principals.includes(owner.principalId) ||
          (owner.repositoryId && !selected.repositoryIds.includes(owner.repositoryId))
        ) {
          throw new Error("RERUN_DEPLOYMENT_FORBIDDEN");
        }
        if (expectedExpertId && selected.expertId !== expectedExpertId) {
          throw new Error("RERUN_DEPLOYMENT_EXPERT_MISMATCH");
        }
      }
      runtime.dagRuntime.requestRerun(
        request.params.id,
        owner.principalId,
        owner.scope,
        body.expectedRevision,
        body.reason,
        undefined,
        {
          ...(body.deploymentId ? { deploymentId: body.deploymentId } : {}),
          actor: adminEventActor(request),
        },
      );
      await runtime.dagRuntime.reconcileUntilBoundary(request.params.id, owner.principalId, owner.scope);
      return adminWorkDetail(request.params.id);
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.post<{ Params: { id: string } }>("/admin/api/work-items/:id/resume", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    if (!/^[a-f0-9-]{36}$/i.test(request.params.id)) return reply.code(400).send({ error: "invalid WorkItem ID" });
    try {
      const runtime = requireWorkRuntime();
      const owner = runtime.work.getWorkInternal(request.params.id);
      runtime.orchestrator.resumeWork(
        request.params.id,
        owner.principalId,
        owner.scope,
        owner.stateRevision,
        Date.now(),
        adminEventActor(request),
      );
      if (owner.orchestrationEngine === "dynamic-dag") {
        await runtime.dagRuntime.reconcileUntilBoundary(request.params.id, owner.principalId, owner.scope);
      }
      return adminWorkDetail(request.params.id);
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });

  app.post<{ Params: { id: string } }>("/admin/api/work-items/:id/cancel", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    if (!/^[a-f0-9-]{36}$/i.test(request.params.id)) return reply.code(400).send({ error: "invalid WorkItem ID" });
    try {
      const runtime = requireWorkRuntime();
      const owner = runtime.work.getWorkInternal(request.params.id);
      runtime.orchestrator.cancelWork(
        request.params.id,
        owner.principalId,
        owner.scope,
        Date.now(),
        adminEventActor(request),
      );
      return adminWorkDetail(request.params.id);
    } catch (error) {
      return adminWorkError(error, reply);
    }
  });
  app.get<{
    Querystring: { limit?: string; offset?: string; status?: string; expertId?: string; workerId?: string; q?: string };
  }>("/admin/api/expert-tasks", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const { limit, offset, status, expertId, workerId, q } = request.query;
    if (status && !["queued", "running", "succeeded", "failed", "cancelled"].includes(status)) {
      reply.code(400);
      return { error: "invalid status" };
    }
    try {
      const result = withExpertTaskStore((store) => ({
        ...store.adminTasks({ limit: Number(limit || 20), offset: Number(offset || 0), status, expertId, workerId, q }),
        feedbackMetrics: store.adminFeedbackMetrics(),
      }));
      const tasks = (result.tasks as Array<Record<string, unknown>>).map((task) => {
        const workItemId = task.work_item_id == null ? "" : String(task.work_item_id);
        if (!workItemId || !workRuntimeResources) return { ...task, work_status: null, work_created_at: null };
        try {
          const work = workRuntimeResources.work.getWorkInternal(workItemId);
          return { ...task, work_status: work.status, work_created_at: work.createdAt };
        } catch {
          return { ...task, work_status: null, work_created_at: null };
        }
      });
      return { ...result, tasks };
    } catch (error) {
      reply.code(503);
      return { error: error instanceof Error ? error.message : "TASK_LIST_FAILED" };
    }
  });
  app.get<{ Params: { id: string }; Querystring: { limit?: string; offset?: string } }>(
    "/admin/api/expert-tasks/:id",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      if (!/^[a-f0-9-]{36}$/i.test(request.params.id)) {
        reply.code(400);
        return { error: "invalid task ID" };
      }
      try {
        const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
        const offset = request.query.offset === undefined ? undefined : Number(request.query.offset);
        if (
          (limit !== undefined && !Number.isSafeInteger(limit)) ||
          (offset !== undefined && !Number.isSafeInteger(offset))
        ) {
          reply.code(400);
          return { error: "invalid event pagination" };
        }
        const detail = withExpertTaskStore((store) => store.adminTaskDetail(request.params.id, { limit, offset }));
        if (!detail) {
          reply.code(404);
          return { error: "task not found" };
        }
        const workItemId =
          detail.task && typeof detail.task === "object" && "work_item_id" in detail.task
            ? String((detail.task as { work_item_id?: unknown }).work_item_id ?? "")
            : "";
        if (workItemId && workRuntimeResources) {
          try {
            const linkedWork = adminWorkDetail(workItemId);
            return {
              ...detail,
              work: linkedWork.work,
              changeRequest: linkedWork.changeRequest,
              changeRequests: linkedWork.changeRequests ?? (linkedWork.changeRequest ? [linkedWork.changeRequest] : []),
            };
          } catch {
            // Keep historical/partially-migrated task detail available even if its Work is no longer readable.
          }
        }
        return { ...detail, work: null, changeRequest: null, changeRequests: [] };
      } catch (error) {
        reply.code(503);
        return { error: error instanceof Error ? error.message : "TASK_DETAIL_FAILED" };
      }
    },
  );
  app.post<{ Params: { id: string } }>("/admin/api/expert-tasks/:id/stop", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    if (!/^[a-f0-9-]{36}$/i.test(request.params.id)) return reply.code(400).send({ error: "invalid task ID" });
    try {
      const outcome = withExpertTaskStore((store) => store.adminStopTask(request.params.id));
      return { outcome };
    } catch (error) {
      const message = error instanceof Error ? error.message : "TASK_STOP_FAILED";
      return reply
        .code(message === "TASK_NOT_FOUND" ? 404 : message === "TASK_NOT_ACTIVE" ? 409 : 503)
        .send({ error: message });
    }
  });
  app.delete<{ Params: { id: string } }>("/admin/api/expert-tasks/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) return reply.code(403).send({ error: "admin API access denied" });
    if (!/^[a-f0-9-]{36}$/i.test(request.params.id)) return reply.code(400).send({ error: "invalid task ID" });
    try {
      withExpertTaskStore((store) => store.adminDeleteTask(request.params.id));
      return { deleted: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : "TASK_DELETE_FAILED";
      return reply
        .code(message === "TASK_NOT_FOUND" ? 404 : message === "TASK_NOT_TERMINAL" ? 409 : 503)
        .send({ error: message });
    }
  });
  const withExpertStore = <T>(run: (store: ExpertStore) => T): T => {
    const store = new ExpertStore(expertRuntimeDb());
    try {
      return run(store);
    } finally {
      store.close();
    }
  };
  const expertDefinitionSchema = z
    .object({
      id: z.string().trim().min(1).max(100),
      displayName: z.string().trim().min(1).max(200),
      capabilities: z.array(z.string().trim().min(1).max(100)).max(100),
      keywords: z.array(z.string().trim().min(1).max(100)).max(100),
      active: z.boolean(),
      modelConfig: z
        .object({
          providerId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
          model: z.string().trim().min(1).max(200),
          baseUrl: z.string().trim().url().max(2048),
          wireApi: z.enum(["responses", "anthropic-messages"]),
          credentialRef: z.string().trim().min(1).max(100).optional(),
          allowedEnvNames: z
            .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/))
            .min(1)
            .max(50),
        })
        .optional(),
    })
    .superRefine((value, context) => {
      if (!value.modelConfig) return;
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(value.modelConfig.baseUrl);
      } catch {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "INVALID_MODEL_BASE_URL",
          path: ["modelConfig", "baseUrl"],
        });
        return;
      }
      if (
        !["https:", "http:"].includes(parsedUrl.protocol) ||
        parsedUrl.username ||
        parsedUrl.password ||
        parsedUrl.search ||
        parsedUrl.hash
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "INVALID_MODEL_BASE_URL",
          path: ["modelConfig", "baseUrl"],
        });
      }
      const forbidden = new Set([
        "PATH",
        "HOME",
        "CODEX_HOME",
        "LD_PRELOAD",
        "LD_LIBRARY_PATH",
        "NODE_OPTIONS",
        "BASH_ENV",
        "ENV",
        "IFS",
        "SHELLOPTS",
      ]);
      if (value.modelConfig.allowedEnvNames.some((name) => forbidden.has(name) || name.startsWith("DOCKER_"))) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "INVALID_MODEL_ENV_NAME",
          path: ["modelConfig", "allowedEnvNames"],
        });
      }
    });
  const mcpToolNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/);
  const verificationPolicyStepSchema = z.object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
    type: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
    argv: z.array(z.string().trim().min(1).max(2000)).min(1).max(64),
    timeoutMs: z.number().int().min(100).max(3_600_000),
    evidenceType: z.enum(["build", "unit_test", "integration_test"]),
  });
  const repositoryVerificationPolicySchema = z.object({
    version: z.number().int().min(1),
    required: z.array(verificationPolicyStepSchema).min(1).max(100),
  });
  const repositoryPublicationPolicySchema = z.object({
    version: z.number().int().min(1),
    permissions: z
      .array(z.enum(["prepare-commit", "push-work-branch", "create-change-request"]))
      .min(1)
      .max(3),
    branchPrefix: z.string().trim().min(1).max(100),
    protectedBranches: z.array(z.string().trim().min(1).max(250)).max(100),
    allowedPushRemote: z.literal("origin"),
    credentialRef: z.string().trim().min(1).max(100).optional(),
    allowForcePush: z.literal(false),
    allowDeleteRef: z.literal(false),
  });
  const expertDeploymentSchema = z
    .object({
      id: z.string().trim().min(1).max(100),
      expertId: z.string().trim().min(1).max(100),
      repositoryIds: z.array(z.string().trim().min(1).max(200)).max(100).optional().default([]),
      repositories: z
        .array(
          z.object({
            url: z.string().trim().min(1).max(2048),
            branch: z.string().trim().min(1).max(250),
            provider: z.enum(["github", "gitlab"]).optional(),
            credentialRef: z.string().trim().max(100).optional(),
            gitProxyUrl: z.string().trim().max(2048).optional(),
            publicationPolicy: repositoryPublicationPolicySchema.optional(),
            publicationTemplate: z
              .object({
                preset: z.enum(["work-branch", "change-request"]),
                branchPrefix: z.string().trim().min(1).max(100).optional(),
              })
              .strict()
              .optional(),
            verificationPolicy: repositoryVerificationPolicySchema.optional(),
            verificationTemplate: z
              .object({ preset: z.literal("cmake-ctest") })
              .strict()
              .optional(),
          }),
        )
        .max(100)
        .optional()
        .default([]),
      workspaceRepositories: z
        .array(
          z
            .object({
              repositoryId: z.string().trim().min(1).max(200),
              repositoryPath: z.string().min(1).max(4096),
              editablePaths: z.array(z.string().min(1).max(4096)).min(1).max(100),
            })
            .strict(),
        )
        .min(1)
        .max(100)
        .optional(),
      principals: z.array(z.string().trim().min(1).max(200)).max(100),
      runtimeProfile: z.enum(RUNTIME_PROFILE_IDS),
      workspaceMutationAuthorization: z.enum(["allowed", "forbidden"]).optional(),
      executor: z
        .object({
          backend: z.enum(["claude", "codex"]),
          modelConfig: z.object({
            providerId: z.string().min(1),
            model: z.string().min(1),
            baseUrl: z.string().url(),
            wireApi: z.enum(["responses", "anthropic-messages"]),
            credentialRef: z.string().optional(),
            allowedEnvNames: z.array(z.string()).min(1),
          }),
          environment: z
            .union([
              z.object({ kind: z.literal("ephemeral-docker") }),
              z.object({
                kind: z.literal("ssh-target"),
                targetRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
              }),
            ])
            .optional(),
        })
        .optional(),
      mcp: z
        .object({
          profileRef: z.string().optional(),
          urlOverride: z.string().url().optional(),
          credentialRef: z.string().trim().min(1).optional(),
          allowedTools: z.array(mcpToolNameSchema).min(1).optional(),
          required: z.boolean().optional(),
        })
        .optional(),
      active: z.boolean(),
    })
    .superRefine((value, context) => {
      if (
        value.repositoryIds.length === 0 &&
        value.repositories.length === 0 &&
        resolveRuntimeProfilePolicy(value.runtimeProfile)?.workspaceAccess !== "read-only"
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "At least one source repository is required",
          path: ["repositories"],
        });
      }
      if (value.executor && !value.runtimeProfile.startsWith(`${value.executor.backend}-`)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: "RUNTIME_PROFILE_BACKEND_MISMATCH",
          path: ["runtimeProfile"],
        });
      }
      value.repositories.forEach((repository, index) => {
        try {
          normalizeSourceRepository(repository);
        } catch (error) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: error instanceof Error ? error.message : "INVALID_SOURCE_REPOSITORY",
            path: ["repositories", index],
          });
        }
      });
    })
    .transform((value) => ({
      ...value,
      repositories: value.repositories.map((repository) => normalizeSourceRepository(repository)),
      repositoryIds: [
        ...new Set([
          ...value.repositoryIds,
          ...value.repositories.map((repository) => normalizeSourceRepository(repository).id),
        ]),
      ],
    }));
  const withWorkerRegistry = <T>(fn: (registry: PersistentWorkerRegistry) => T): T => {
    const runtimeDb = process.env.EXPERT_RUNTIME_DB?.trim();
    const registryDb =
      process.env.EXPERT_WORKER_REGISTRY_DB?.trim() ||
      (runtimeDb ? path.join(path.dirname(runtimeDb), "expert-workers.sqlite") : "");
    if (!registryDb) throw new Error("EXPERT_WORKER_REGISTRY_DB_NOT_CONFIGURED");
    const registry = new PersistentWorkerRegistry(registryDb);
    try {
      return fn(registry);
    } finally {
      registry.close();
    }
  };
  const expertAdminError = (error: unknown, reply: any) => {
    const message = error instanceof Error ? error.message : String(error);
    reply.code(
      message === "EXPERT_RUNTIME_DB_NOT_CONFIGURED"
        ? 503
        : ["EXPERT_NOT_FOUND", "EXPERT_DEPLOYMENT_NOT_FOUND"].includes(message)
          ? 404
          : message === "EXPERT_IN_USE"
            ? 409
            : 400,
    );
    return { error: message };
  };
  app.get("/admin/api/expert-config/definitions", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return { definitions: withExpertStore((store) => store.listDefinitions()) };
    } catch (error) {
      return expertAdminError(error, reply);
    }
  });
  app.post<{ Body: ExpertDefinition }>("/admin/api/expert-config/definitions", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const parsed = expertDefinitionSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return { error: "INVALID_EXPERT", issues: parsed.error.issues };
    }
    try {
      const existing = withExpertStore((store) => {
        try {
          return store.getDefinition(parsed.data.id);
        } catch {
          return undefined;
        }
      });
      if (existing) {
        reply.code(409);
        return { error: "EXPERT_ALREADY_EXISTS" };
      }
      withExpertStore((store) => store.putDefinition(parsed.data));
      reply.code(201);
      return { definition: withExpertStore((store) => store.getDefinition(parsed.data.id)) };
    } catch (error) {
      return expertAdminError(error, reply);
    }
  });
  app.put<{ Params: { id: string }; Body: ExpertDefinition }>(
    "/admin/api/expert-config/definitions/:id",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      const parsed = expertDefinitionSchema.safeParse({ ...request.body, id: request.params.id });
      if (!parsed.success) {
        reply.code(400);
        return { error: "INVALID_EXPERT", issues: parsed.error.issues };
      }
      try {
        withExpertStore((store) => {
          store.getDefinition(request.params.id);
          store.putDefinition(parsed.data);
        });
        return { definition: withExpertStore((store) => store.getDefinition(request.params.id)) };
      } catch (error) {
        return expertAdminError(error, reply);
      }
    },
  );
  app.delete<{ Params: { id: string } }>("/admin/api/expert-config/definitions/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      withExpertStore((store) => store.deleteDefinition(request.params.id));
      return { deleted: true };
    } catch (error) {
      return expertAdminError(error, reply);
    }
  });

  const expertMcpProfileSchema = z.object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
    url: z.string().url(),
    credentialRef: z.string().trim().min(1).max(100),
    allowedTools: z.array(mcpToolNameSchema).min(1),
    required: z.boolean(),
  });
  app.get("/admin/api/expert-config/mcp-tools", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return { tools: await listSkillHubMcpTools(service, mcpExpertRuntime) };
    } catch (error) {
      return expertAdminError(error, reply);
    }
  });
  app.get("/admin/api/expert-config/mcp-profiles", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return { profiles: withExpertStore((store) => store.listMcpProfiles()) };
    } catch (error) {
      return expertAdminError(error, reply);
    }
  });
  app.put<{ Params: { id: string }; Body: ExpertMcpProfile }>(
    "/admin/api/expert-config/mcp-profiles/:id",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      const parsed = expertMcpProfileSchema.safeParse({ ...request.body, id: request.params.id });
      if (!parsed.success) {
        reply.code(400);
        return { error: "INVALID_EXPERT_MCP_PROFILE", issues: parsed.error.issues };
      }
      const availableMcpTools = new Set(
        (await listSkillHubMcpTools(service, mcpExpertRuntime)).map((tool) => tool.name),
      );
      const unavailableTools = parsed.data.allowedTools.filter((tool) => !availableMcpTools.has(tool));
      if (unavailableTools.length) {
        reply.code(400);
        return { error: "EXPERT_MCP_TOOL_NOT_AVAILABLE", unavailableTools };
      }
      try {
        withExpertStore((store) => store.putMcpProfile(parsed.data));
        return { profile: withExpertStore((store) => store.getMcpProfile(parsed.data.id)) };
      } catch (error) {
        return expertAdminError(error, reply);
      }
    },
  );

  const validateDeploymentMcp = async (deployment: ExpertDeploymentRecord): Promise<string | string[]> => {
    if (!deployment.mcp) return [];
    const profileId = deployment.mcp.profileRef ?? "default";
    let profile;
    try {
      profile = withExpertStore((store) => store.getMcpProfile(profileId));
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "EXPERT_MCP_PROFILE_NOT_FOUND") throw error;
      if (deployment.mcp.profileRef || !deployment.mcp.credentialRef || !deployment.mcp.allowedTools)
        return `EXPERT_MCP_PROFILE_NOT_FOUND:${profileId}`;
      return []; // legacy full-field MCP record without a Profile
    }
    const unavailable = deployment.mcp.allowedTools?.filter((tool) => !profile.allowedTools.includes(tool)) ?? [];
    if (unavailable.length) return `MCP_PROFILE_TOOL_NOT_ALLOWED:${unavailable.join(",")}`;
    if (deployment.mcp.urlOverride) {
      const available = new Set((await listSkillHubMcpTools(service, mcpExpertRuntime)).map((tool) => tool.name));
      const missing = (deployment.mcp.allowedTools ?? []).filter((tool) => !available.has(tool));
      if (missing.length) return missing;
    }
    return [];
  };

  app.get("/admin/api/expert-config/deployments", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return { deployments: withExpertStore((store) => store.listDeployments()) };
    } catch (error) {
      return expertAdminError(error, reply);
    }
  });
  app.get("/admin/api/expert-config/ssh-targets", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      const configuredTimeout = Number(process.env.EXPERT_WORKER_HEARTBEAT_TIMEOUT_MS ?? 45_000);
      const heartbeatTimeoutMs =
        Number.isSafeInteger(configuredTimeout) && configuredTimeout >= 5_000 && configuredTimeout <= 300_000
          ? configuredTimeout
          : 45_000;
      const now = Date.now();
      const targets = withWorkerRegistry((registry) => {
        const workers = registry.list(now, heartbeatTimeoutMs).filter((w) => w.status === "active");
        const byRef = new Map<
          string,
          Array<{
            workerId: string;
            online: boolean;
            summary: NonNullable<(typeof workers)[number]["targetCapabilities"]>[number];
          }>
        >();
        for (const w of workers) {
          const online = w.connectionStatus === "online";
          for (const summary of w.targetCapabilities ?? []) {
            const list = byRef.get(summary.targetRef) ?? [];
            list.push({ workerId: w.id, online, summary });
            byRef.set(summary.targetRef, list);
          }
        }
        return [...byRef.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([targetRef, owners]) => {
            if (owners.length > 1) {
              return {
                targetRef,
                status: "conflict" as const,
                ownerWorkerIds: owners.map((o) => o.workerId),
                blockedReason: `TARGET_REF_CONFLICT: claimed by ${owners.map((o) => o.workerId).join(", ")}`,
              };
            }
            const only = owners[0]!;
            return {
              targetRef,
              ownerWorkerId: only.workerId,
              workerOnline: only.online,
              status: !only.online ? ("offline" as const) : only.summary.status,
              targetConfigRevision: only.summary.targetConfigRevision,
              clis: only.summary.clis,
              stages: only.summary.stages,
              updatedAt: only.summary.updatedAt,
              ...(only.summary.blockedReason ? { blockedReason: only.summary.blockedReason } : {}),
              ...(!only.online ? { blockedReason: `WORKER_OFFLINE: ${only.workerId}` } : {}),
            };
          });
      });
      return { targets };
    } catch (error) {
      return workerAdminError(error, reply);
    }
  });
  app.post<{ Body: ExpertDeploymentRecord }>("/admin/api/expert-config/deployments", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const parsed = expertDeploymentSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return { error: "INVALID_EXPERT_DEPLOYMENT", issues: parsed.error.issues };
    }
    const mcpValidation = await validateDeploymentMcp(parsed.data);
    if (typeof mcpValidation === "string") {
      reply.code(400);
      return { error: mcpValidation };
    }
    if (mcpValidation.length) {
      reply.code(400);
      return { error: "EXPERT_MCP_TOOL_NOT_AVAILABLE", unavailableTools: mcpValidation };
    }
    try {
      const existing = withExpertStore((store) => {
        try {
          return store.getDeployment(parsed.data.id);
        } catch {
          return undefined;
        }
      });
      if (existing) {
        reply.code(409);
        return { error: "EXPERT_DEPLOYMENT_ALREADY_EXISTS" };
      }
      let sshTargetStatus: ReturnType<PersistentWorkerRegistry["findTargetOwner"]> | undefined;
      if (parsed.data.executor?.environment?.kind === "ssh-target") {
        const targetRef = parsed.data.executor.environment.targetRef;
        sshTargetStatus = withWorkerRegistry((reg) => reg.findTargetOwner(targetRef, Date.now()));
        if (sshTargetStatus.status === "conflict") {
          reply.code(409);
          return { error: "SSH_TARGET_CONFLICT", workerIds: sshTargetStatus.workerIds };
        }
      }
      withExpertStore((store) => store.putDeployment(parsed.data));
      reply.code(201);
      return {
        deployment: withExpertStore((store) => store.getDeployment(parsed.data.id)),
        ...(sshTargetStatus ? { sshTargetStatus } : {}),
      };
    } catch (error) {
      return expertAdminError(error, reply);
    }
  });
  app.put<{ Params: { id: string }; Body: ExpertDeploymentRecord }>(
    "/admin/api/expert-config/deployments/:id",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      const parsed = expertDeploymentSchema.safeParse({ ...request.body, id: request.params.id });
      if (!parsed.success) {
        reply.code(400);
        return { error: "INVALID_EXPERT_DEPLOYMENT", issues: parsed.error.issues };
      }
      const mcpValidation = await validateDeploymentMcp(parsed.data);
      if (typeof mcpValidation === "string") {
        reply.code(400);
        return { error: mcpValidation };
      }
      if (mcpValidation.length) {
        reply.code(400);
        return { error: "EXPERT_MCP_TOOL_NOT_AVAILABLE", unavailableTools: mcpValidation };
      }
      try {
        let sshTargetStatus: ReturnType<PersistentWorkerRegistry["findTargetOwner"]> | undefined;
        if (parsed.data.executor?.environment?.kind === "ssh-target") {
          const targetRef = parsed.data.executor.environment.targetRef;
          sshTargetStatus = withWorkerRegistry((reg) => reg.findTargetOwner(targetRef, Date.now()));
          if (sshTargetStatus.status === "conflict") {
            reply.code(409);
            return { error: "SSH_TARGET_CONFLICT", workerIds: sshTargetStatus.workerIds };
          }
        }
        withExpertStore((store) => {
          const current = store.getDeployment(request.params.id);
          // Older clients omit this field; omission must not silently remove a security scope.
          store.putDeployment({
            ...parsed.data,
            ...(parsed.data.workspaceRepositories === undefined && current.workspaceRepositories !== undefined
              ? { workspaceRepositories: current.workspaceRepositories }
              : {}),
            ...(parsed.data.workspaceMutationAuthorization === undefined &&
            current.workspaceMutationAuthorization !== undefined
              ? { workspaceMutationAuthorization: current.workspaceMutationAuthorization }
              : {}),
          });
        });
        return {
          deployment: withExpertStore((store) => store.getDeployment(request.params.id)),
          ...(sshTargetStatus ? { sshTargetStatus } : {}),
        };
      } catch (error) {
        return expertAdminError(error, reply);
      }
    },
  );

  app.put<{ Params: { id: string }; Body: { active: boolean } }>(
    "/admin/api/expert-config/deployments/:id/active",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      const parsed = z.object({ active: z.boolean() }).safeParse(request.body);
      if (!parsed.success) {
        reply.code(400);
        return { error: "INVALID_EXPERT_DEPLOYMENT", issues: parsed.error.issues };
      }
      try {
        const deployment = withExpertStore((store) => {
          const current = store.getDeployment(request.params.id);
          store.putDeployment({ ...current, active: parsed.data.active });
          return store.getDeployment(request.params.id);
        });
        return { deployment };
      } catch (error) {
        return expertAdminError(error, reply);
      }
    },
  );

  app.put<{ Params: { id: string }; Body: { principals: string[] } }>(
    "/admin/api/expert-config/deployments/:id/principals",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      const parsed = z
        .object({ principals: z.array(z.string().trim().min(1).max(200)).max(100) })
        .safeParse(request.body);
      if (!parsed.success) {
        reply.code(400);
        return { error: "INVALID_EXPERT_DEPLOYMENT", issues: parsed.error.issues };
      }
      try {
        return {
          deployment: withExpertStore((store) =>
            store.updateDeploymentPrincipals(request.params.id, parsed.data.principals),
          ),
        };
      } catch (error) {
        return expertAdminError(error, reply);
      }
    },
  );

  app.delete<{ Params: { id: string } }>("/admin/api/expert-config/deployments/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      withExpertStore((store) => store.deleteDeployment(request.params.id));
      return { deleted: true };
    } catch (error) {
      return expertAdminError(error, reply);
    }
  });

  const workerAdminError = (error: unknown, reply: any) => {
    const message = error instanceof Error ? error.message : String(error);
    const status =
      message === "EXPERT_WORKER_REGISTRY_DB_NOT_CONFIGURED"
        ? 503
        : message === "WORKER_NOT_FOUND"
          ? 404
          : ["WORKER_ALREADY_EXISTS", "WORKER_ACTIVE"].includes(message)
            ? 409
            : 400;
    reply.code(status);
    return { error: message };
  };
  app.get("/admin/api/expert-workers", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      const configuredTimeout = Number(process.env.EXPERT_WORKER_HEARTBEAT_TIMEOUT_MS ?? 45_000);
      const heartbeatTimeoutMs =
        Number.isSafeInteger(configuredTimeout) && configuredTimeout >= 5_000 && configuredTimeout <= 300_000
          ? configuredTimeout
          : 45_000;
      return {
        workers: withWorkerRegistry((registry) => registry.list(Date.now(), heartbeatTimeoutMs)),
        heartbeatTimeoutMs,
      };
    } catch (error) {
      return workerAdminError(error, reply);
    }
  });
  app.post<{ Body: { id: string; capabilities: string[] } }>("/admin/api/expert-workers", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const parsed = z
      .object({
        id: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
        capabilities: z.array(z.string().trim().min(1).max(100)).min(1).max(100),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return { error: "INVALID_WORKER", issues: parsed.error.issues };
    }
    try {
      const worker = withWorkerRegistry((registry) => registry.enroll(parsed.data.id, parsed.data.capabilities));
      reply.code(201);
      return { worker };
    } catch (error) {
      return workerAdminError(error, reply);
    }
  });
  app.post<{ Params: { id: string } }>("/admin/api/expert-workers/:id/approve", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return {
        worker: withWorkerRegistry((registry) => {
          registry.approve(request.params.id);
          return registry.get(request.params.id);
        }),
      };
    } catch (error) {
      return workerAdminError(error, reply);
    }
  });
  app.post<{ Params: { id: string } }>("/admin/api/expert-workers/:id/issue-credential", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      const result = withWorkerRegistry((registry) => ({
        worker: registry.get(request.params.id),
        credential: registry.issueCredential(request.params.id),
      }));
      reply.header("cache-control", "no-store, no-cache, must-revalidate");
      reply.header("pragma", "no-cache");
      return result;
    } catch (error) {
      return workerAdminError(error, reply);
    }
  });
  app.post<{ Params: { id: string } }>("/admin/api/expert-workers/:id/revoke", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return {
        worker: withWorkerRegistry((registry) => {
          registry.revoke(request.params.id);
          return registry.get(request.params.id);
        }),
      };
    } catch (error) {
      return workerAdminError(error, reply);
    }
  });

  app.delete<{ Params: { id: string } }>("/admin/api/expert-workers/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      withWorkerRegistry((registry) => registry.delete(request.params.id));
      return { deleted: true };
    } catch (error) {
      return workerAdminError(error, reply);
    }
  });

  app.get("/admin/*", async (request, reply) => {
    if (!requireAdminPage(request, reply)) return "";
    reply
      .header("cache-control", "no-store, no-cache, must-revalidate")
      .header("pragma", "no-cache")
      .header("expires", "0")
      .type("text/html; charset=utf-8");
    return ADMIN_HTML;
  });

  // Stable resource aliases keep the History API surface readable while the
  // legacy event endpoint remains available for existing clients.
  app.get("/admin/api/hooks", async (request, reply) => {
    const query = request.query as {
      limit?: string;
      cursor?: string;
      q?: string;
      event?: string;
      user?: string;
      session?: string;
      from?: string;
      until?: string;
    };
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const dateError = adminDateQueryError(query, ["from", "until"]);
    if (dateError) {
      reply.code(400);
      return { error: dateError };
    }
    const direct = service.adminClientEventsPage(query);
    if (direct) return { events: direct.items, page: direct.page };
    const rows = (await service.listClientEvents(1000)).filter(
      (item) =>
        (!query.event || item.event === query.event) &&
        (!query.user || item.actorId === query.user) &&
        (!query.session || item.sessionId === query.session) &&
        (!query.from || item.ts >= query.from) &&
        (!query.until || item.ts <= query.until),
    );
    const result = paginateAdminRows(rows, query, (item) =>
      [item.event, item.actorId, item.sessionId, item.turnId, item.client, JSON.stringify(item.metadata ?? {})]
        .filter(Boolean)
        .join(" "),
    );
    return { events: result.items, page: result.page };
  });

  app.get<{ Params: { id: string } }>("/admin/api/hooks/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const event = await service.getClientEvent(request.params.id);
    if (!event) {
      reply.code(404);
      return { error: "hook event not found" };
    }
    return { event };
  });

  app.post<{ Body: PreToolPolicyInput }>("/admin/api/policy/pre-tool/evaluate", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    if (!request.body?.toolName?.trim()) {
      reply.code(400);
      return { error: "toolName is required" };
    }
    return evaluatePreToolPolicy(request.body);
  });

  app.get("/admin/api/config", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return {
      config: editableConfigFromApp(config),
      bootstrap: {
        adminKeyConfigured: Boolean(process.env.ADMIN_API_KEY),
        webhookSecretConfigured: Boolean(process.env.GITLAB_WEBHOOK_TOKEN ?? process.env.WEBHOOK_SECRET),
        gitlabTokenConfigured: Boolean(process.env.GITLAB_TOKEN),
        gitlabIssueIntegration: gitLabIssueConfig.toPublicConfig(),
      },
    };
  });

  app.get("/admin/api/integrations/gitlab-issues", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const publishers = [...gitLabIssuePublishers.values()];
    const outbox = publishers.flatMap((publisher) => publisher.listOutbox(100));
    const outboxStats = publishers.reduce(
      (total, publisher) => {
        const stats = publisher.getOutboxStats();
        total.queued += stats.queued;
        total.processing += stats.processing;
        total.retrying += stats.retrying;
        total.succeeded += stats.succeeded;
        total.failed += stats.failed;
        return total;
      },
      { queued: 0, processing: 0, retrying: 0, succeeded: 0, failed: 0 },
    );
    return {
      config: gitLabIssueConfig.toPublicConfig(),
      runtimeAvailable: Boolean(workRuntimeResources),
      inbox: { stats: gitLabIssueInbox.getStats(), recent: gitLabIssueInbox.listRecent(100) },
      outbox: {
        stats: outboxStats,
        recent: outbox.map(
          ({ eventId, workItemId, projectId, issueIid, kind, status, attempts, lastError, createdAt, updatedAt }) => ({
            eventId,
            workItemId,
            projectId,
            issueIid,
            kind,
            status,
            attempts,
            lastError,
            createdAt,
            updatedAt,
          }),
        ),
      },
    };
  });

  app.post<{ Params: { eventId: string } }>(
    "/admin/api/integrations/gitlab-issues/outbox/:eventId/retry",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      for (const publisher of gitLabIssuePublishers.values()) {
        try {
          if (await publisher.retryOutboxEvent(request.params.eventId)) return { accepted: true };
        } catch {
          reply.code(502);
          return { error: "GitLab Issue publish retry failed; inspect the Outbox event for details" };
        }
      }
      reply.code(404);
      return { error: "retryable GitLab Issue Outbox event not found" };
    },
  );

  app.put<{ Body: AdminEditableConfig }>("/admin/api/config", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    if (!adminConfigStore) {
      reply.code(503);
      return { error: "dynamic admin configuration is unavailable" };
    }
    try {
      const normalized = await adminConfigStore.save(request.body);
      const next: AppConfig = {
        ...config,
        defaultRoles: [...config.defaultRoles],
        authentication: config.authentication,
        repositories: config.repositories,
      };
      applyAdminConfig(next, normalized);
      service.applyRuntimeConfig(next);
      const syncResults = await Promise.all(
        service.repositoryIds().map(async (repositoryId) => {
          try {
            const state = await service.syncRepository(repositoryId, "manual", adminPrincipal);
            return { repository: repositoryId, ok: true, state };
          } catch (error) {
            return {
              repository: repositoryId,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        }),
      );
      return { saved: true, config: editableConfigFromApp(config), syncResults };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get("/admin/api/knowledge", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const documents = service.listKnowledgeDocuments(adminPrincipal, undefined, undefined, true);
    const grouped = new Map<
      string,
      { repository: string; documents: number; chunks: number; revision?: string; paths: string[] }
    >();
    for (const document of documents) {
      const current = grouped.get(document.repositoryId) ?? {
        repository: document.repositoryId,
        documents: 0,
        chunks: 0,
        paths: [],
      };
      current.documents += 1;
      current.chunks += document.chunkCount;
      current.revision = document.revision;
      current.paths.push(document.relativePath);
      grouped.set(document.repositoryId, current);
    }
    return {
      sources: config.repositories.map((repository) => {
        const indexed = grouped.get(repository.id);
        return {
          repository: repository.id,
          documents: indexed?.documents ?? 0,
          chunks: indexed?.chunks ?? 0,
          revision: indexed?.revision,
          paths: indexed?.paths ?? [],
          config: normalizeKnowledgeConfig(repository.knowledge),
          publishing: repository.knowledgePublishing
            ? {
                config: repository.knowledgePublishing,
                tokenConfigured: Boolean(process.env[repository.knowledgePublishing.tokenEnv]),
              }
            : undefined,
        };
      }),
    };
  });

  app.get<{ Querystring: { repository?: string } }>("/admin/api/knowledge/lifecycle-audit", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const repositories = request.query.repository ? [request.query.repository] : undefined;
    return service.getKnowledgeLifecycleAudit(adminPrincipal, repositories);
  });

  app.get<{ Querystring: { repository?: string } }>("/admin/api/knowledge/integrity-audit", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const repositories = request.query.repository ? [request.query.repository] : undefined;
    reply.header("cache-control", "no-store");
    return service.getKnowledgeIntegrityAudit(adminPrincipal, repositories);
  });

  app.post<{
    Body: { repositoryId: string; path: string; kind: string };
  }>("/admin/api/knowledge/lifecycle-review-candidate", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    if (!request.body?.repositoryId || !request.body?.path || !request.body?.kind) {
      reply.code(400);
      return { error: "repositoryId, path and kind are required" };
    }
    try {
      reply.code(201);
      return {
        candidate: await service.createKnowledgeReviewCandidateFromLifecycleIssue(
          request.body.repositoryId,
          request.body.path,
          request.body.kind,
          adminPrincipal,
        ),
      };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.put<{ Params: { repository: string }; Body: Partial<KnowledgeSourceConfig> }>(
    "/admin/api/knowledge/:repository/config",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      if (!adminConfigStore) {
        reply.code(503);
        return { error: "dynamic admin configuration is unavailable" };
      }
      const editable = editableConfigFromApp(config);
      const repository = editable.repositories.find((item) => item.id === request.params.repository);
      if (!repository) {
        reply.code(404);
        return { error: "repository not found" };
      }
      try {
        repository.knowledge = normalizeKnowledgeConfig({
          ...repository.knowledge,
          ...request.body,
        });
        const normalized = await adminConfigStore.save(editable);
        const next: AppConfig = {
          ...config,
          defaultRoles: [...config.defaultRoles],
          authentication: config.authentication,
          repositories: config.repositories,
        };
        applyAdminConfig(next, normalized);
        service.applyRuntimeConfig(next);
        const state = await service.syncRepository(request.params.repository, "manual", adminPrincipal);
        return {
          saved: true,
          repository: request.params.repository,
          config: normalizeKnowledgeConfig(
            config.repositories.find((item) => item.id === request.params.repository)?.knowledge,
          ),
          state,
        };
      } catch (error) {
        reply.code(400);
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  app.put<{ Params: { repository: string }; Body: Partial<KnowledgePublishingConfig> }>(
    "/admin/api/knowledge/:repository/publishing",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      if (!adminConfigStore) {
        reply.code(503);
        return { error: "dynamic admin configuration is unavailable" };
      }
      const editable = editableConfigFromApp(config);
      const repository = editable.repositories.find((item) => item.id === request.params.repository);
      if (!repository) {
        reply.code(404);
        return { error: "repository not found" };
      }
      try {
        const current = repository.knowledgePublishing ?? {
          enabled: false,
          provider: "gitlab" as const,
          tokenEnv: "GITLAB_WRITE_TOKEN",
          targetBranch: repository.branch ?? "main",
          branchPrefix: "skill-hub-knowledge",
        };
        const provider = request.body.provider ?? current.provider;
        repository.knowledgePublishing = {
          enabled: request.body.enabled ?? current.enabled,
          provider,
          baseUrl: request.body.baseUrl !== undefined ? request.body.baseUrl.trim() || undefined : current.baseUrl,
          projectPath:
            request.body.projectPath !== undefined ? request.body.projectPath.trim() || undefined : current.projectPath,
          tokenEnv:
            request.body.tokenEnv?.trim() ||
            current.tokenEnv ||
            (provider === "github" ? "GITHUB_TOKEN" : "GITLAB_WRITE_TOKEN"),
          targetBranch: request.body.targetBranch?.trim() || current.targetBranch,
          branchPrefix: request.body.branchPrefix?.trim() || current.branchPrefix,
        };
        const normalized = await adminConfigStore.save(editable);
        const next: AppConfig = {
          ...config,
          defaultRoles: [...config.defaultRoles],
          authentication: config.authentication,
          repositories: config.repositories,
        };
        applyAdminConfig(next, normalized);
        service.applyRuntimeConfig(next);
        const publishing = config.repositories.find(
          (item) => item.id === request.params.repository,
        )?.knowledgePublishing;
        return {
          saved: true,
          repository: request.params.repository,
          publishing: publishing
            ? {
                config: publishing,
                tokenConfigured: Boolean(process.env[publishing.tokenEnv]),
              }
            : undefined,
        };
      } catch (error) {
        reply.code(400);
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  app.get<{ Querystring: { q?: string; repository?: string; limit?: string } }>(
    "/admin/api/knowledge/search",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      const query = request.query.q?.trim();
      if (!query) {
        reply.code(400);
        return { error: "q is required" };
      }
      const limit = Math.max(1, Math.min(Number(request.query.limit ?? 5) || 5, 20));
      const repositories = request.query.repository ? [request.query.repository] : undefined;
      return {
        results: service.searchKnowledge(query, limit, repositories, adminPrincipal).map((result) => ({
          repository: result.chunk.repositoryId,
          revision: result.chunk.revision,
          path: result.chunk.relativePath,
          title: result.chunk.title,
          metadata: result.chunk.metadata,
          chunkIndex: result.chunk.chunkIndex,
          score: result.score,
          content: result.chunk.content,
        })),
      };
    },
  );

  app.get<{
    Querystring: { q?: string; client?: string; limit?: string };
  }>("/admin/api/tools", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 100) || 100, 1000));
    const query = request.query.q?.trim();
    const tools = query
      ? service.searchTools(query, limit, request.query.client, adminPrincipal).map((item) => ({
          ...item.artifact,
          score: item.score,
          reason: item.reason,
        }))
      : service.listTools(request.query.client, adminPrincipal).slice(0, limit);
    return { tools };
  });

  app.get<{ Querystring: { limit?: string } }>("/admin/api/observability", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const limit = normalizeAdminLimit(request.query.limit);
    return {
      summary: await service.getMcpObservabilitySummary(),
      calls: await service.listMcpCalls(limit),
    };
  });

  app.get<{ Querystring: { limit?: string } }>("/admin/api/traces", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 100) || 100, 1000));
    return { traces: await service.listMcpTraces(limit) };
  });

  app.get<{
    Querystring: {
      limit?: string;
      cursor?: string;
      q?: string;
      event?: string;
      user?: string;
      session?: string;
      from?: string;
      until?: string;
    };
  }>("/admin/api/client-events", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const dateError = adminDateQueryError(request.query, ["from", "until"]);
    if (dateError) {
      reply.code(400);
      return { error: dateError };
    }
    const direct = service.adminClientEventsPage(request.query);
    if (direct) return { events: direct.items, page: direct.page };
    const rows = (await service.listClientEvents(1000)).filter(
      (item) =>
        (!request.query.event || item.event === request.query.event) &&
        (!request.query.user || item.actorId === request.query.user) &&
        (!request.query.session || item.sessionId === request.query.session) &&
        (!request.query.from || item.ts >= request.query.from) &&
        (!request.query.until || item.ts <= request.query.until),
    );
    const result = paginateAdminRows(rows, request.query, (item) =>
      [item.event, item.actorId, item.sessionId, item.turnId, item.client, JSON.stringify(item.metadata ?? {})]
        .filter(Boolean)
        .join(" "),
    );
    return { events: result.items, page: result.page };
  });

  app.get<{
    Querystring: {
      limit?: string;
      cursor?: string;
      q?: string;
      outcome?: string;
      user?: string;
      session?: string;
      from?: string;
      until?: string;
    };
  }>("/admin/api/candidate-detections", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const dateError = adminDateQueryError(request.query, ["from", "until"]);
    if (dateError) {
      reply.code(400);
      return { error: dateError };
    }
    const direct = service.adminCandidateDetectionsPage(request.query);
    if (direct) return { detections: direct.items, page: direct.page };
    const rows = (await service.listCandidateDetections(1000)).filter(
      (item) =>
        (!request.query.outcome || item.outcome === request.query.outcome) &&
        (!request.query.user || item.actorId === request.query.user) &&
        (!request.query.session || item.sessionId === request.query.session) &&
        (!request.query.from || item.ts >= request.query.from) &&
        (!request.query.until || item.ts <= request.query.until),
    );
    const result = paginateAdminRows(rows, request.query, (item) =>
      [item.outcome, item.reason, item.actorId, item.sessionId, item.turnId, item.detector, item.candidateId]
        .filter(Boolean)
        .join(" "),
    );
    return { detections: result.items, page: result.page };
  });

  app.get("/admin/api/kpis", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getPlatformKpis(adminPrincipal);
  });

  app.get<{ Querystring: { days?: string } }>("/admin/api/dashboard-trends", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getDashboardTrends(Number(request.query.days ?? 14));
  });

  app.get("/admin/api/data-governance", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return service.getDataGovernancePolicy();
  });

  app.get<{ Querystring: { days?: string } }>("/admin/api/auto-candidate-quality", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getAutoCandidateQualityReport(Number(request.query.days ?? 7));
  });

  app.get("/admin/api/client-runtime", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return service.getClientRuntimeInfo();
  });

  app.get<{
    Querystring: {
      limit?: string;
      cursor?: string;
      actorId?: string;
      repositoryId?: string;
      event?: string;
      runtimeStatus?: "current" | "outdated" | "unknown";
      status?: "active" | "ended" | "failed";
      hasMcp?: string;
      hasEvidence?: string;
      hasReuse?: string;
      q?: string;
      from?: string;
      to?: string;
    };
  }>("/admin/api/sessions", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const dateError = adminDateQueryError(request.query, ["from", "to"]);
    if (dateError) {
      reply.code(400);
      return { error: dateError };
    }
    const direct = service.adminSessionsPage(request.query);
    if (direct) return { sessions: direct.items, page: direct.page };
    const rows = await service.listClientSessions(1000, {
      actorId: request.query.actorId,
      repositoryId: request.query.repositoryId,
      event: request.query.event,
      runtimeStatus: request.query.runtimeStatus,
      status: request.query.status,
      q: request.query.q,
      hasMcp: request.query.hasMcp === undefined ? undefined : request.query.hasMcp === "true",
      hasEvidence: request.query.hasEvidence === undefined ? undefined : request.query.hasEvidence === "true",
      hasReuse: request.query.hasReuse === undefined ? undefined : request.query.hasReuse === "true",
      from: request.query.from,
      to: request.query.to,
    });
    const result = paginateAdminRows(rows, request.query, (item) =>
      [
        item.sessionId,
        item.actorId,
        item.tenantId,
        item.repositoryId,
        item.client,
        item.events.join(" "),
        item.tools.join(" "),
      ]
        .filter(Boolean)
        .join(" "),
    );
    return { sessions: result.items, page: result.page };
  });

  app.get<{ Querystring: { limit?: string } }>("/admin/api/session-analytics", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 500) || 500, 1000));
    return await service.getSessionAnalytics(limit);
  });

  app.get<{
    Params: { sessionId: string };
    Querystring: { actorId?: string; tenantId?: string };
  }>("/admin/api/sessions/:sessionId", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    let actorId = request.query.actorId;
    let tenantId = request.query.tenantId;
    if (Boolean(actorId) !== Boolean(tenantId)) {
      reply.code(400);
      return { error: "actorId and tenantId must be provided together" };
    }
    if (!actorId && !tenantId) {
      const matches = (await service.listClientSessions(1000)).filter(
        (item) => item.sessionId === request.params.sessionId,
      );
      if (!matches.length) {
        reply.code(404);
        return { error: "session not found" };
      }
      if (matches.length > 1) {
        reply.code(409);
        return { error: "session id is ambiguous; actorId and tenantId are required" };
      }
      actorId = matches[0]!.actorId;
      tenantId = matches[0]!.tenantId;
    }
    const resolvedActorId = actorId!;
    const resolvedTenantId = tenantId!;
    const detail = await service.getClientSessionDetail(resolvedActorId, resolvedTenantId, request.params.sessionId);
    if (!detail.timeline.length) {
      reply.code(404);
      return { error: "session not found" };
    }
    return { ...detail, session: detail };
  });

  app.get<{ Params: { id: string } }>("/admin/api/traces/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return { traceId: request.params.id, calls: await service.getMcpTrace(request.params.id) };
  });

  app.get<{ Params: { id: string } }>("/admin/api/mcp-calls/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const call = await service.getMcpCall(request.params.id);
    if (!call) {
      reply.code(404);
      return { error: "MCP call not found" };
    }
    return { call };
  });

  const derivedMcpRows = async (
    request: {
      query: {
        limit?: string;
        cursor?: string;
        q?: string;
        tool?: string;
        actorId?: string;
        sessionId?: string;
        from?: string;
        to?: string;
      };
    },
    failures: boolean,
  ) => {
    const direct = service.adminMcpCallsPage(request.query, failures ? "failures" : "reuse");
    if (direct) return { rows: direct.items, page: direct.page };
    const rows = (await service.listMcpCalls(1000)).filter(
      (item) =>
        (failures ? !item.success : isReuseMcpTool(item.tool)) &&
        (!request.query.tool || item.tool === request.query.tool) &&
        (!request.query.actorId || item.actorId === request.query.actorId) &&
        (!request.query.sessionId || item.sessionId === request.query.sessionId) &&
        (!request.query.from || item.ts >= request.query.from) &&
        (!request.query.to || item.ts <= request.query.to),
    );
    const result = paginateAdminRows(rows, request.query, (item) =>
      [item.id, item.tool, item.actorId, item.sessionId, item.client, item.error, JSON.stringify(item.args ?? {})]
        .filter(Boolean)
        .join(" "),
    );
    return { rows: result.items, page: result.page };
  };

  app.get<{
    Querystring: {
      limit?: string;
      cursor?: string;
      q?: string;
      tool?: string;
      actorId?: string;
      sessionId?: string;
      event?: string;
      asset?: string;
      from?: string;
      to?: string;
    };
  }>("/admin/api/reuse", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const dateError = adminDateQueryError(request.query, ["from", "to"]);
    if (dateError) {
      reply.code(400);
      return { error: dateError };
    }
    return derivedMcpRows(request, false);
  });
  app.get<{ Querystring: { actorId?: string; tool?: string; from?: string; to?: string } }>(
    "/admin/api/reuse/summary",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      const dateError = adminDateQueryError(request.query, ["from", "to"]);
      if (dateError) {
        reply.code(400);
        return { error: dateError };
      }
      return service.adminReuseSummary(request.query) ?? { counts: null, topAssets: [] };
    },
  );
  app.get<{ Params: { id: string } }>("/admin/api/reuse/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const call = await service.getMcpCall(request.params.id);
    if (!call || !isReuseMcpTool(call.tool)) {
      reply.code(404);
      return { error: "reuse record not found" };
    }
    return { call };
  });
  app.get<{
    Querystring: {
      limit?: string;
      cursor?: string;
      q?: string;
      tool?: string;
      actorId?: string;
      sessionId?: string;
      from?: string;
      to?: string;
    };
  }>("/admin/api/failures", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const dateError = adminDateQueryError(request.query, ["from", "to"]);
    if (dateError) {
      reply.code(400);
      return { error: dateError };
    }
    return derivedMcpRows(request, true);
  });
  app.get<{ Params: { id: string } }>("/admin/api/failures/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const call = await service.getMcpCall(request.params.id);
    if (!call || call.success) {
      reply.code(404);
      return { error: "failure record not found" };
    }
    return { call };
  });

  app.get<{
    Querystring: {
      limit?: string;
      cursor?: string;
      q?: string;
      tool?: string;
      success?: string;
      actorId?: string;
      sessionId?: string;
      from?: string;
      to?: string;
    };
  }>("/admin/api/mcp-calls", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const dateError = adminDateQueryError(request.query, ["from", "to"]);
    if (dateError) {
      reply.code(400);
      return { error: dateError };
    }
    const direct = service.adminMcpCallsPage(request.query, "all");
    if (direct) return { calls: direct.items, page: direct.page };
    const rows = (await service.listMcpCalls(1000)).filter(
      (item) =>
        (!request.query.tool || item.tool === request.query.tool) &&
        (!request.query.success || String(item.success) === request.query.success) &&
        (!request.query.actorId || item.actorId === request.query.actorId) &&
        (!request.query.sessionId || item.sessionId === request.query.sessionId) &&
        (!request.query.from || item.ts >= request.query.from) &&
        (!request.query.to || item.ts <= request.query.to),
    );
    const result = paginateAdminRows(rows, request.query, (item) =>
      [item.id, item.tool, item.traceId, item.actorId, item.sessionId, item.client, item.error]
        .filter(Boolean)
        .join(" "),
    );
    return { calls: result.items, page: result.page };
  });

  app.get<{ Params: { id: string } }>("/admin/api/client-events/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const event = await service.getClientEvent(request.params.id);
    if (!event) {
      reply.code(404);
      return { error: "client event not found" };
    }
    return { event };
  });

  app.get<{ Params: { id: string } }>("/admin/api/candidate-detections/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const detection = await service.getCandidateDetection(request.params.id);
    if (!detection) {
      reply.code(404);
      return { error: "candidate detection not found" };
    }
    return { detection };
  });

  app.get<{
    Querystring: {
      limit?: string;
      cursor?: string;
      q?: string;
      status?: string;
      kind?: string;
      type?: string;
      repository?: string;
      sourceType?: string;
      reviewer?: string;
      submitter?: string;
      namespace?: string;
      skillCollection?: string;
      importType?: string;
    };
  }>("/admin/api/review-items", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const kinds = new Set(["candidate", "skill-bundle"]);
    const types = new Set(["knowledge", "legacy-skill", "skill-bundle-skill", "skill-bundle-collection"]);
    const statuses = new Set([
      "pending",
      "approved",
      "publishing",
      "rejected",
      "publish_failed",
      "published",
      "deleting",
      "delete_failed",
      "deleted",
      "review_stale",
      "published_drifted",
    ]);
    if (request.query.kind && !kinds.has(request.query.kind)) {
      reply.code(400);
      return { error: "invalid review kind" };
    }
    if (request.query.type && !types.has(request.query.type)) {
      reply.code(400);
      return { error: "invalid review type" };
    }
    if (request.query.status && !statuses.has(request.query.status)) {
      reply.code(400);
      return { error: "invalid review status" };
    }
    if (request.query.importType && !["skill", "collection"].includes(request.query.importType)) {
      reply.code(400);
      return { error: "invalid review importType" };
    }
    try {
      return await service.adminReviewItemsPage(request.query);
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get("/admin/api/review-summary", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return await service.adminReviewSummary();
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get<{
    Querystring: {
      limit?: string;
      cursor?: string;
      q?: string;
      status?: string;
      repository?: string;
      namespace?: string;
      importType?: string;
    };
  }>("/admin/api/skill-bundles", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const result = service.skillBundleImportsPage(request.query);
    return {
      imports: result.items.map((item) => {
        const snapshot = service.getSkillBundleSnapshot(item.snapshotId);
        return {
          ...item,
          skillCount: snapshot?.skills.length ?? 0,
          fileCount: snapshot?.fileCount ?? 0,
          totalBytes: snapshot?.totalBytes ?? 0,
        };
      }),
      page: {
        total: result.total,
        limit: result.limit,
        cursor: result.cursor,
        nextCursor: result.nextCursor,
        previousCursor: result.previousCursor,
      },
    };
  });

  app.post<{ Body: unknown }>(
    "/admin/api/skill-bundles/preview",
    { bodyLimit: 64 * 1024 * 1024 },
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      try {
        const body = skillBundleWebBodySchema.parse(request.body);
        const target = resolveSkillBundleWebTarget(body);
        const source = await resolveSkillBundleSource(body);
        return await service.previewSkillBundle(adminPrincipal, {
          namespace: target.namespace,
          importType: body.import_type,
          skillPath: target.skillPath,
          submissionMode: body.submission_mode ?? "merge",
          files: source.files,
          repository: body.repository,
        });
      } catch (error) {
        reply.code(400);
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  app.post<{ Body: unknown }>(
    "/admin/api/skill-bundles/import",
    { bodyLimit: 64 * 1024 * 1024 },
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      try {
        const body = skillBundleWebBodySchema.parse(request.body);
        const target = resolveSkillBundleWebTarget(body);
        const source = await resolveSkillBundleSource(body);
        const created = await service.submitSkillBundle(adminPrincipal, {
          namespace: target.namespace,
          importType: body.import_type,
          skillPath: target.skillPath,
          submissionMode: body.submission_mode ?? "merge",
          files: source.files,
          sourceType: source.sourceType,
          sourceMetadata: source.sourceMetadata,
          repository: body.repository,
          submissionKey: body.submission_key,
        });
        reply.code(201);
        return { import: created };
      } catch (error) {
        reply.code(400);
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  app.get<{ Params: { id: string } }>("/admin/api/skill-bundles/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const record = service.getSkillBundleImport(request.params.id);
    if (!record) {
      reply.code(404);
      return { error: "Skill Bundle import not found" };
    }
    const snapshot = service.getSkillBundleSnapshot(record.snapshotId);
    return {
      import: {
        ...record,
        skillCount: snapshot?.skills.length ?? 0,
        fileCount: snapshot?.fileCount ?? 0,
        totalBytes: snapshot?.totalBytes ?? 0,
        skills: snapshot?.skills ?? [],
      },
    };
  });

  app.delete<{ Params: { id: string } }>("/admin/api/skill-bundles/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      const deleted = await service.deleteSkillBundle(adminPrincipal, request.params.id);
      if (!deleted) {
        reply.code(404);
        return { error: "Skill Bundle import not found" };
      }
      return { deleted: true };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get<{ Params: { id: string } }>("/admin/api/skill-bundles/:id/preview", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return await service.getSkillBundlePreview(adminPrincipal, request.params.id);
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get<{ Params: { id: string } }>("/admin/api/skill-bundles/:id/history", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const history = service.getSkillBundleHistory(request.params.id);
    if (!history.length) {
      reply.code(404);
      return { error: "Skill Bundle import not found" };
    }
    return { importId: request.params.id, history };
  });

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    "/admin/api/skill-bundles/:id/approve",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      try {
        return {
          import: await service.reviewSkillBundle(adminPrincipal, request.params.id, "approved", request.body?.reason),
        };
      } catch (error) {
        reply.code(400);
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    "/admin/api/skill-bundles/:id/reject",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      try {
        return {
          import: await service.reviewSkillBundle(adminPrincipal, request.params.id, "rejected", request.body?.reason),
        };
      } catch (error) {
        reply.code(400);
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  app.post<{ Params: { id: string } }>("/admin/api/skill-bundles/:id/publish", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return { import: await service.publishSkillBundle(adminPrincipal, request.params.id) };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.post<{ Params: { id: string } }>("/admin/api/skill-bundles/:id/delete-published", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return { import: await service.deletePublishedSkillBundle(adminPrincipal, request.params.id) };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.post<{ Params: { id: string } }>("/admin/api/skill-bundles/:id/reconcile", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return { import: await service.reconcileSkillBundle(adminPrincipal, request.params.id) };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.post<{ Params: { id: string } }>("/admin/api/skill-bundles/:id/reimport", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      reply.code(201);
      return { import: await service.reimportSkillBundle(adminPrincipal, request.params.id) };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get<{ Params: { id: string } }>("/admin/api/knowledge-candidates/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const candidate = await service.getKnowledgeCandidate(request.params.id);
    if (!candidate) {
      reply.code(404);
      return { error: "knowledge candidate not found" };
    }
    return {
      candidate,
      artifactBundle: await service.getKnowledgeCandidateArtifactBundle(request.params.id),
    };
  });

  app.get<{ Querystring: { limit?: string; cursor?: string; q?: string } }>(
    "/admin/api/feedback",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      const direct = service.adminFeedbackPage(request.query);
      if (direct) return { feedback: direct.items, page: direct.page };
      const rows = await service.listFeedback(5000);
      const result = paginateAdminRows(rows, request.query, (item) =>
        [item.actorId, item.rating, item.targetType, item.target, item.reason, item.traceId].filter(Boolean).join(" "),
      );
      return { feedback: result.items, page: result.page };
    },
  );

  app.get<{
    Querystring: {
      limit?: string;
      cursor?: string;
      q?: string;
      id?: string;
      status?: string;
      repository?: string;
      sourceType?: string;
      reviewer?: string;
      automatic?: string;
      suggestedType?: "knowledge" | "skill";
      skillCollection?: "rd-skills" | "custom-skills";
    };
  }>("/admin/api/knowledge-candidates", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const direct = service.adminKnowledgeCandidatesPage(request.query);
    if (direct) return { candidates: direct.items.map(({ content: _content, ...item }) => item), page: direct.page };
    const automatic =
      request.query.automatic === "true" ? true : request.query.automatic === "false" ? false : undefined;
    const rows = await service.listKnowledgeCandidates(5000, {
      id: request.query.id,
      status: request.query.status,
      repository: request.query.repository,
      sourceType: request.query.sourceType,
      reviewer: request.query.reviewer,
      automatic,
      suggestedType: request.query.suggestedType,
      skillCollection: request.query.skillCollection,
    });
    const result = paginateAdminRows(rows, request.query, (item) =>
      [
        item.id,
        item.title,
        item.content,
        item.repository,
        item.status,
        item.sourceType,
        item.suggestedType,
        item.skillCollection,
        item.reviewer,
        item.reviewReason,
      ]
        .filter(Boolean)
        .join(" "),
    );
    // Keep list responses compact: full candidate content is only available from the detail API.
    return { candidates: result.items.map(({ content: _content, ...item }) => item), page: result.page };
  });

  app.post<{
    Body: {
      ids: string[];
      status: "approved" | "rejected";
      reviewNote?: string;
      reviewReason: "useful" | "needs_edit" | "false_positive" | "duplicate" | "low_reuse_value" | "outdated";
    };
  }>("/admin/api/knowledge-candidates/bulk-review", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    if (!Array.isArray(request.body?.ids) || !request.body.ids.length || request.body.ids.length > 100) {
      reply.code(400);
      return { error: "ids must contain 1..100 candidate ids" };
    }
    if (!["approved", "rejected"].includes(request.body.status)) {
      reply.code(400);
      return { error: "status must be approved or rejected" };
    }
    if (!isCandidateReviewReasonValid(request.body.status, request.body.reviewReason)) {
      reply.code(400);
      return { error: "reviewReason is not valid for the selected review status" };
    }
    return {
      results: await service.bulkReviewKnowledgeCandidates(
        request.body.ids,
        request.body.status,
        adminPrincipal.id,
        request.body.reviewReason,
        request.body.reviewNote,
      ),
    };
  });

  app.get<{
    Querystring: {
      limit?: string;
      cursor?: string;
      q?: string;
      status?: string;
      repository?: string;
      sourceType?: string;
      reviewer?: string;
    };
  }>("/admin/api/knowledge-candidates/history", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const direct = service.adminKnowledgeCandidateHistoryPage(request.query);
    if (direct) return { history: direct.items.map(({ content: _content, ...item }) => item), page: direct.page };
    const rows = (await service.listKnowledgeCandidateHistory(5000))
      .filter((item) => !request.query.status || item.status === request.query.status)
      .filter((item) => !request.query.repository || item.repository === request.query.repository)
      .filter((item) => !request.query.sourceType || item.sourceType === request.query.sourceType)
      .filter((item) => !request.query.reviewer || item.reviewer === request.query.reviewer);
    const result = paginateAdminRows(rows, request.query, (item) =>
      [item.id, item.title, item.status, item.repository, item.sourceType, item.reviewer, item.reviewReason]
        .filter(Boolean)
        .join(" "),
    );
    return { history: result.items.map(({ content: _content, ...item }) => item), page: result.page };
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/admin/api/knowledge-candidates/:id/history",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      const limit = Math.max(1, Math.min(Number(request.query.limit ?? 200) || 200, 1000));
      const history = await service.getKnowledgeCandidateHistory(request.params.id, limit);
      if (!history.length) {
        reply.code(404);
        return { error: "knowledge candidate not found" };
      }
      return { candidateId: request.params.id, history };
    },
  );

  app.delete<{ Params: { id: string } }>("/admin/api/knowledge-candidates/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const deleted = await service.deleteKnowledgeCandidate(request.params.id);
    if (!deleted) {
      reply.code(404);
      return { error: "knowledge candidate not found" };
    }
    return { deleted: true };
  });

  app.post<{
    Body: {
      title: string;
      content: string;
      suggestedType?: "knowledge" | "skill";
      skillCollection?: "rd-skills" | "custom-skills";
      repository?: string;
      suggestedPath?: string;
      traceId?: string;
      submission_mode?: "merge" | "replace";
    };
  }>("/admin/api/knowledge-candidates", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      reply.code(201);
      return {
        candidate: await service.submitKnowledgeCandidate(adminPrincipal, {
          title: request.body.title,
          content: request.body.content,
          sourceType: "manual",
          suggestedType: request.body.suggestedType ?? "knowledge",
          skillCollection: request.body.skillCollection,
          repository: request.body.repository,
          suggestedPath: request.body.suggestedPath,
          traceId: request.body.traceId,
          bundleSubmissionMode: request.body.submission_mode ?? "merge",
        }),
      };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get<{ Params: { id: string } }>("/admin/api/knowledge-candidates/:id/preview", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return await service.getKnowledgeCandidatePreview(request.params.id);
    } catch (error) {
      reply.code(404);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get<{ Params: { id: string } }>("/admin/api/knowledge-candidates/:id/diff", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return await service.getKnowledgeCandidateDiff(request.params.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reply.code(message === "Knowledge candidate not found" ? 404 : 400);
      return { error: message };
    }
  });

  app.get("/admin/api/knowledge-curator", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return service.getKnowledgeCuratorStatus();
  });

  app.post<{ Params: { id: string } }>("/admin/api/knowledge-candidates/:id/curate", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return await service.curateKnowledgeCandidate(request.params.id);
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.put<{
    Params: { id: string };
    Body: {
      title?: string;
      content?: string;
      suggestedType?: "knowledge" | "skill";
      skillCollection?: "rd-skills" | "custom-skills";
      repository?: string;
      suggestedPath?: string;
      knowledgeRelation?: {
        type: "new" | "duplicate_of" | "updates" | "supersedes" | "conflicts_with" | "related_to";
        target?: { key: string; repositoryId: string; path: string; title: string };
      };
    };
  }>("/admin/api/knowledge-candidates/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return { candidate: await service.updateKnowledgeCandidate(request.params.id, request.body ?? {}) };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.post<{
    Params: { id: string };
    Body: {
      status: "approved" | "rejected";
      reviewNote?: string;
      reviewReason?: "useful" | "needs_edit" | "false_positive" | "duplicate" | "low_reuse_value" | "outdated";
    };
  }>("/admin/api/knowledge-candidates/:id/review", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    if (!request.body || !["approved", "rejected"].includes(request.body.status)) {
      reply.code(400);
      return { error: "status must be approved or rejected" };
    }
    if (request.body.reviewReason && !isCandidateReviewReasonValid(request.body.status, request.body.reviewReason)) {
      reply.code(400);
      return { error: "reviewReason is not valid for the selected review status" };
    }
    try {
      return {
        candidate: await service.reviewKnowledgeCandidate(
          request.params.id,
          request.body.status,
          adminPrincipal.id,
          request.body.reviewNote,
          request.body.reviewReason,
        ),
      };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.post<{ Params: { id: string } }>("/admin/api/knowledge-candidates/:id/publish", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return { candidate: await service.publishKnowledgeCandidate(request.params.id) };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.post<{ Params: { id: string } }>("/admin/api/knowledge-candidates/:id/reconcile", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return { candidate: await service.reconcileKnowledgeCandidatePublication(request.params.id) };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.post<{ Params: { id: string } }>(
    "/admin/api/knowledge-candidates/:id/delete-published",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      try {
        return { candidate: await service.deletePublishedKnowledgeCandidate(request.params.id) };
      } catch (error) {
        reply.code(400);
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  app.get("/admin/api/knowledge-gaps", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const query = request.query as { limit?: string; cursor?: string; q?: string; status?: string };
    const status = ["active", "resolved", "ignored"].includes(query.status ?? "") ? query.status : undefined;
    const rows = (await service.listKnowledgeGaps())
      .filter((item) => !status || (item.management?.status ?? "active") === status)
      .filter(
        (item) =>
          !query.q ||
          [item.key, item.query, item.source, ...(item.members ?? [])]
            .join(" ")
            .toLowerCase()
            .includes(query.q.toLowerCase()),
      );
    const result = paginateAdminRows(rows, query, (item) =>
      [item.key, item.query, item.source, ...(item.members ?? [])].join(" "),
    );
    return { gaps: result.items, page: result.page };
  });

  app.get<{ Params: { key: string } }>("/admin/api/knowledge-gaps/:key", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const gap = await service.getKnowledgeGap(request.params.key);
    if (!gap) {
      reply.code(404);
      return { error: "knowledge gap not found" };
    }
    return { gap };
  });

  app.patch<{
    Params: { key: string };
    Body: { status?: "active" | "ignored" | "resolved"; keywords?: string[] };
  }>("/admin/api/knowledge-gaps/:key", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return { management: await service.updateKnowledgeGap(request.params.key, request.body ?? {}) };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.post("/admin/api/knowledge-gaps/curate", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return await service.curateKnowledgeGaps();
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.post<{
    Params: { key: string };
    Body: { repository?: string; suggestedPath?: string };
  }>("/admin/api/knowledge-gaps/:key/candidate", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      reply.code(201);
      return {
        candidate: await service.createKnowledgeCandidateFromGap(
          request.params.key,
          adminPrincipal,
          request.body ?? {},
        ),
      };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  const refreshManagedApiKeys = () => {
    if (apiKeyStore && apiKeyAuth instanceof ApiKeyAuthenticationProvider) {
      apiKeyAuth.replaceManagedKeys(apiKeyStore.snapshot());
    }
  };

  app.get<{
    Querystring: {
      q?: string;
      status?: "enabled" | "disabled";
      tenant?: string;
      role?: string;
      sort?: "updated-desc" | "updated-asc" | "created-desc" | "created-asc" | "label-asc";
      limit?: string;
      cursor?: string;
    };
  }>("/admin/api/api-keys", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    if (!apiKeyStore || !(apiKeyAuth instanceof ApiKeyAuthenticationProvider)) {
      reply.code(503);
      return { error: "API key management is unavailable unless AUTH_MODE=api-key" };
    }
    const result = apiKeyStore.query(request.query);
    return { keys: result.items, page: result.page, summary: result.summary, facets: result.facets };
  });

  app.post<{ Body: ManagedApiKeyCreateInput }>("/admin/api/api-keys", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    if (!apiKeyStore || !(apiKeyAuth instanceof ApiKeyAuthenticationProvider)) {
      reply.code(503);
      return { error: "API key management is unavailable unless AUTH_MODE=api-key" };
    }
    try {
      const created = await apiKeyStore.create(request.body);
      refreshManagedApiKeys();
      reply.code(201);
      return {
        key: created.record,
        apiKey: created.apiKey,
        warning: "Administrators can reveal this API key again from the admin console.",
      };
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.put<{ Params: { id: string }; Body: ManagedApiKeyUpdateInput }>(
    "/admin/api/api-keys/:id",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      if (!apiKeyStore || !(apiKeyAuth instanceof ApiKeyAuthenticationProvider)) {
        reply.code(503);
        return { error: "API key management is unavailable unless AUTH_MODE=api-key" };
      }
      try {
        const key = await apiKeyStore.update(request.params.id, request.body);
        refreshManagedApiKeys();
        return { key };
      } catch (error) {
        reply.code(400);
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  app.get<{ Params: { id: string } }>("/admin/api/api-keys/:id/reveal", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    if (!apiKeyStore || !(apiKeyAuth instanceof ApiKeyAuthenticationProvider)) {
      reply.code(503);
      return { error: "API key management is unavailable unless AUTH_MODE=api-key" };
    }
    try {
      return { apiKey: apiKeyStore.reveal(request.params.id) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reply.code(message === "API key not found" ? 404 : message.includes("legacy API key") ? 409 : 400);
      return { error: message };
    }
  });

  app.post<{ Params: { id: string } }>("/admin/api/api-keys/:id/rotate", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    if (!apiKeyStore || !(apiKeyAuth instanceof ApiKeyAuthenticationProvider)) {
      reply.code(503);
      return { error: "API key management is unavailable unless AUTH_MODE=api-key" };
    }
    try {
      const rotated = await apiKeyStore.rotate(request.params.id);
      refreshManagedApiKeys();
      return {
        key: rotated.record,
        apiKey: rotated.apiKey,
        warning:
          "The previous API key is now invalid. Administrators can reveal the new key again from the admin console.",
      };
    } catch (error) {
      reply.code(error instanceof Error && error.message === "API key not found" ? 404 : 400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.delete<{ Params: { id: string } }>("/admin/api/api-keys/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    if (!apiKeyStore || !(apiKeyAuth instanceof ApiKeyAuthenticationProvider)) {
      reply.code(503);
      return { error: "API key management is unavailable unless AUTH_MODE=api-key" };
    }
    try {
      const deleted = await apiKeyStore.delete(request.params.id);
      if (!deleted) {
        reply.code(404);
        return { error: "API key not found" };
      }
      refreshManagedApiKeys();
      return { deleted: true };
    } catch (error) {
      reply.code(500);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.post<{
    Body: {
      schema_version?: number;
      client?: string;
      event: string;
      session_id: string;
      turn_id?: string;
      cwd?: string;
      model?: string;
      permission_mode?: string;
      metadata?: Record<string, unknown>;
    };
  }>("/client-events", async (request, reply) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (Array.isArray(value)) for (const item of value) headers.append(name, item);
      else if (value !== undefined) headers.set(name, String(value));
    }
    let principal;
    try {
      principal = service.authenticateRequest(headers);
    } catch (error) {
      reply.code(401);
      return { error: error instanceof Error ? error.message : "Authentication failed" };
    }
    const body = request.body;
    if (!body?.event || !body?.session_id) {
      reply.code(400);
      return { error: "event and session_id are required" };
    }
    try {
      const record = await service.recordClientEvent(principal, {
        schemaVersion: body.schema_version,
        client: body.client ?? "codex",
        event: body.event,
        sessionId: body.session_id,
        turnId: body.turn_id,
        cwd: body.cwd,
        model: body.model,
        permissionMode: body.permission_mode,
        metadata: body.metadata,
      });
      reply.header("x-skill-hub-hook-schema-version", String(CURRENT_HOOK_SCHEMA_VERSION)).code(202);
      return { accepted: true, event_id: record.id };
    } catch (error) {
      reply.header("x-skill-hub-hook-schema-version", String(CURRENT_HOOK_SCHEMA_VERSION)).code(400);
      return {
        error: error instanceof Error ? error.message : String(error),
        supported_schema: {
          min: MIN_SUPPORTED_HOOK_SCHEMA_VERSION,
          max: CURRENT_HOOK_SCHEMA_VERSION,
        },
      };
    }
  });

  app.post<{ Body: Record<string, unknown> }>("/client-events/claude-code", async (request, reply) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (Array.isArray(value)) for (const item of value) headers.append(name, item);
      else if (value !== undefined) headers.set(name, String(value));
    }
    let principal;
    try {
      principal = service.authenticateRequest(headers);
    } catch (error) {
      reply.code(401);
      return { error: error instanceof Error ? error.message : "Authentication failed" };
    }
    try {
      const translated = translateClaudeCodeHook(request.body);
      const record = await service.recordClientEvent(principal, translated);
      reply
        .header("x-skill-hub-event-id", record.id)
        .header("x-skill-hub-hook-schema-version", String(CURRENT_HOOK_SCHEMA_VERSION))
        .code(204);
      return reply.send();
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.all("/mcp", async (request, reply) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (Array.isArray(value)) for (const item of value) headers.append(name, item);
      else if (value !== undefined) headers.set(name, String(value));
    }
    try {
      service.authenticateRequest(headers);
    } catch (error) {
      reply.code(401);
      return { error: error instanceof Error ? error.message : "Authentication failed" };
    }
    reply.hijack();
    await nodeHandler(request.raw, reply.raw, request.body);
  });

  app.get("/health/live", async () => ({ status: "live" }));
  app.get("/health/ready", async (_request, reply) => {
    const ready = service.isReady() && (await service.isObservabilityStorageReady());
    if (!ready) reply.code(503);
    const states = service.listRepositoryStates();
    return {
      status: ready ? "ready" : "not-ready",
      repositories: {
        total: states.length,
        healthy: states.filter((state) => state.status === "healthy").length,
        error: states.filter((state) => state.status === "error").length,
        syncing: states.filter((state) => state.status === "syncing").length,
        disabled: states.filter((state) => state.status === "disabled").length,
      },
    };
  });

  app.get("/admin/api/health", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getOperationalHealth(adminPrincipal);
  });

  app.get("/admin/api/content-quality", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getContentQualityMetrics(adminPrincipal);
  });

  app.get("/admin/api/artifact-governance", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getArtifactGovernance(adminPrincipal);
  });

  app.get("/admin/api/repository-governance", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const query = request.query as { limit?: string; cursor?: string; q?: string; status?: string };
    const governance = await service.getRepositoryGovernance(adminPrincipal);
    const result = paginateAdminRows(
      governance.repositories.filter((item) => !query.status || item.status === query.status),
      query,
      (item) => [item.id, item.name, item.provider, item.status, ...item.owners, ...item.issues].join(" "),
    );
    return { ...governance, repositories: result.items, page: result.page };
  });

  app.get<{ Params: { id: string } }>("/admin/api/repository-governance/:id", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const repository = await service.getRepositoryGovernanceById(request.params.id, adminPrincipal);
    if (!repository) {
      reply.code(404);
      return { error: "repository governance record not found" };
    }
    return { repository };
  });

  app.get("/admin/api/alerts", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getActiveAlerts(adminPrincipal);
  });

  app.post<{ Params: { id: string } }>("/repositories/:id/sync", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return await service.syncRepository(request.params.id, "manual", adminPrincipal);
    } catch (error) {
      reply.code(500);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.post<{ Body: Record<string, unknown> }>("/webhooks/git", async (request, reply) => {
    const expectedSecret = process.env.GITLAB_WEBHOOK_TOKEN ?? process.env.WEBHOOK_SECRET;
    const providedSecret = request.headers["x-gitlab-token"] ?? request.headers["x-skill-hub-secret"];
    if (!expectedSecret) {
      reply.code(503);
      return { error: "git webhook is disabled; configure GITLAB_WEBHOOK_TOKEN or WEBHOOK_SECRET" };
    }
    if (providedSecret !== expectedSecret) {
      reply.code(401);
      return { error: "invalid webhook secret" };
    }

    const body = request.body ?? {};
    const repositoryHeader = request.headers["x-skill-hub-repository"];
    const repository =
      typeof body.repository === "object" && body.repository !== null
        ? (body.repository as Record<string, unknown>)
        : undefined;
    const project =
      typeof body.project === "object" && body.project !== null ? (body.project as Record<string, unknown>) : undefined;
    const references = [
      typeof repositoryHeader === "string" ? repositoryHeader : "",
      typeof body.repository_id === "string" ? body.repository_id : "",
      typeof repository?.name === "string" ? repository.name : "",
      typeof project?.name === "string" ? project.name : "",
      typeof project?.path_with_namespace === "string" ? project.path_with_namespace : "",
      typeof project?.web_url === "string" ? project.web_url : "",
    ];
    const repositoryId = service.resolveRepositoryWebhookReference(references);
    const eventId =
      (typeof request.headers["x-gitlab-event-uuid"] === "string"
        ? request.headers["x-gitlab-event-uuid"]
        : undefined) ??
      (typeof request.headers["x-gitlab-webhook-uuid"] === "string"
        ? request.headers["x-gitlab-webhook-uuid"]
        : undefined);

    if (!repositoryId || !service.repositoryIds().includes(repositoryId)) {
      reply.code(400);
      return {
        error: "unknown repository",
        hint: "Set x-skill-hub-repository to a configured repository id.",
      };
    }

    const isNewEvent = await service.claimWebhookEvent(eventId);
    if (!isNewEvent) {
      return { accepted: true, duplicate: true, repository: repositoryId, event_id: eventId };
    }

    try {
      const state = await service.syncRepository(repositoryId, "webhook");
      return { accepted: true, repository: repositoryId, state };
    } catch (error) {
      reply.code(500);
      return {
        accepted: false,
        repository: repositoryId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  app.get<{ Querystring: { repository?: string; limit?: string } }>("/audit", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return {
      events: await service.listAuditEvents(
        Number(request.query.limit ?? 100),
        request.query.repository,
        adminPrincipal,
      ),
    };
  });

  app.get<{ Querystring: { limit?: string; unmatched?: string } }>("/analytics/usage", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return {
      events: await service.listUsageAnalytics(Number(request.query.limit ?? 200), request.query.unmatched === "true"),
    };
  });

  app.get<{ Querystring: { limit?: string } }>("/analytics/summary", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getUsageSummary(Number(request.query.limit ?? 10));
  });

  app.get<{ Params: { id: string }; Querystring: { revision?: string } }>(
    "/repositories/:id/evaluations/suites",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      try {
        return {
          repository: request.params.id,
          suites: await service.listEvaluationSuites(request.params.id, request.query.revision, adminPrincipal),
        };
      } catch (error) {
        reply.code(400);
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  app.post<{
    Params: { id: string };
    Body: { suite?: string; revision?: string; baseline_revision?: string };
  }>("/repositories/:id/evaluations/run", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    if (!request.body?.suite) {
      reply.code(400);
      return { error: "suite is required" };
    }
    try {
      return await service.runEvaluation(
        request.params.id,
        request.body.suite,
        request.body.revision,
        request.body.baseline_revision,
        adminPrincipal,
      );
    } catch (error) {
      reply.code(400);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get<{
    Querystring: { repository?: string; suite?: string; limit?: string };
  }>("/evaluations/runs", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return {
      runs: await service.listEvaluationRuns(
        Number(request.query.limit ?? 100),
        request.query.repository,
        request.query.suite,
        adminPrincipal,
      ),
    };
  });

  app.get<{ Params: { runId: string } }>("/evaluations/runs/:runId", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return await service.getEvaluationRun(request.params.runId, adminPrincipal);
    } catch (error) {
      reply.code(404);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.get("/metrics", async (_request, reply) => {
    reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
    return service.renderMetrics();
  });

  app.get<{ Params: { id: string } }>("/repositories/:id/revisions", async (request, reply) => {
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    try {
      return {
        repository: request.params.id,
        revisions: await service.listRepositoryRevisions(request.params.id, adminPrincipal),
      };
    } catch (error) {
      reply.code(404);
      return { error: error instanceof Error ? error.message : String(error) };
    }
  });

  app.post<{ Params: { id: string }; Body: { revision?: string } }>(
    "/repositories/:id/rollback",
    async (request, reply) => {
      if (!hasAdminAccess(request)) {
        reply.code(403);
        return { error: "admin API access denied" };
      }
      if (!request.body?.revision) {
        reply.code(400);
        return { error: "revision is required" };
      }
      try {
        return await service.rollbackRepositoryRevision(request.params.id, request.body.revision, adminPrincipal);
      } catch (error) {
        reply.code(400);
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  app.get("/api/v1/health/live", async (_request, reply) => {
    reply.header("x-skill-hub-api-version", restApiVersion);
    return { status: "live" };
  });

  app.get("/api/v1/health/ready", async (_request, reply) => {
    reply.header("x-skill-hub-api-version", restApiVersion);
    const ready = service.isReady() && (await service.isObservabilityStorageReady());
    if (!ready) reply.code(503);
    const states = service.listRepositoryStates();
    return {
      status: ready ? "ready" : "not-ready",
      repositories: {
        total: states.length,
        healthy: states.filter((state) => state.status === "healthy").length,
        error: states.filter((state) => state.status === "error").length,
        syncing: states.filter((state) => state.status === "syncing").length,
        disabled: states.filter((state) => state.status === "disabled").length,
      },
    };
  });

  app.get("/api/v1/admin/health", async (request, reply) => {
    reply.header("x-skill-hub-api-version", restApiVersion);
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getOperationalHealth(adminPrincipal);
  });

  app.get("/api/v1/admin/content-quality", async (request, reply) => {
    reply.header("x-skill-hub-api-version", restApiVersion);
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getContentQualityMetrics(adminPrincipal);
  });

  app.get("/api/v1/admin/artifact-governance", async (request, reply) => {
    reply.header("x-skill-hub-api-version", restApiVersion);
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getArtifactGovernance(adminPrincipal);
  });

  app.get("/api/v1/admin/repository-governance", async (request, reply) => {
    reply.header("x-skill-hub-api-version", restApiVersion);
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getRepositoryGovernance(adminPrincipal);
  });

  app.get("/api/v1/admin/alerts", async (request, reply) => {
    reply.header("x-skill-hub-api-version", restApiVersion);
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getActiveAlerts(adminPrincipal);
  });

  app.get("/api/v1/admin/kpis", async (request, reply) => {
    reply.header("x-skill-hub-api-version", restApiVersion);
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getPlatformKpis(adminPrincipal);
  });

  app.get<{ Querystring: { days?: string } }>("/api/v1/admin/dashboard-trends", async (request, reply) => {
    reply.header("x-skill-hub-api-version", restApiVersion);
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return await service.getDashboardTrends(Number(request.query.days ?? 14));
  });

  app.get<{ Querystring: { limit?: string } }>("/api/v1/admin/session-analytics", async (request, reply) => {
    reply.header("x-skill-hub-api-version", restApiVersion);
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    const limit = Math.max(1, Math.min(Number(request.query.limit ?? 500) || 500, 1000));
    return await service.getSessionAnalytics(limit);
  });

  app.get("/api/v1/admin/knowledge-gaps", async (request, reply) => {
    reply.header("x-skill-hub-api-version", restApiVersion);
    if (!hasAdminAccess(request)) {
      reply.code(403);
      return { error: "admin API access denied" };
    }
    return { gaps: await service.listKnowledgeGaps() };
  });

  await app.listen({ host: config.host, port: config.port });
  if (gitLabIssueProcessor && workRuntimeResources) {
    let processingGitLabIssue = false;
    const processGitLabIssues = async () => {
      if (processingGitLabIssue) return;
      processingGitLabIssue = true;
      try {
        for (let index = 0; index < 10; index += 1) {
          if (!(await gitLabIssueProcessor!.processNext(Date.now()))) break;
        }
      } finally {
        processingGitLabIssue = false;
      }
    };
    const reportGitLabIssueProcessorFailure = (error: unknown) => {
      console.warn(
        JSON.stringify({
          ts: new Date().toISOString(),
          event: "gitlab_issue.processor_failed",
          error: error instanceof Error ? error.message : "unknown error",
        }),
      );
    };
    void processGitLabIssues().catch(reportGitLabIssueProcessorFailure);
    gitLabIssueProcessTimer = setInterval(
      () => void processGitLabIssues().catch(reportGitLabIssueProcessorFailure),
      500,
    );
    gitLabIssueProcessTimer.unref?.();
  }
  if (gitLabChangeRequestExecutor && workRuntimeResources) {
    let executingGitLabChangeRequest = false;
    const processGitLabChangeRequests = async () => {
      if (executingGitLabChangeRequest) return;
      executingGitLabChangeRequest = true;
      try {
        for (let index = 0; index < 10; index += 1) {
          if (!(await gitLabChangeRequestExecutor!.runOnce())) break;
        }
      } finally {
        executingGitLabChangeRequest = false;
      }
    };
    const reportGitLabChangeRequestFailure = (error: unknown) => {
      console.warn(
        JSON.stringify({
          ts: new Date().toISOString(),
          event: "gitlab_change_request.executor_failed",
          error: error instanceof Error ? error.message : "unknown error",
        }),
      );
    };
    void processGitLabChangeRequests().catch(reportGitLabChangeRequestFailure);
    gitLabChangeRequestTimer = setInterval(
      () => void processGitLabChangeRequests().catch(reportGitLabChangeRequestFailure),
      500,
    );
    gitLabChangeRequestTimer.unref?.();
  }
  if (gitLabIssueLifecycleSync && workRuntimeResources) {
    let syncingGitLabIssueLifecycle = false;
    const syncGitLabIssueLifecycle = async () => {
      if (syncingGitLabIssueLifecycle) return;
      syncingGitLabIssueLifecycle = true;
      try {
        await gitLabIssueLifecycleSync!.syncRecent(500);
      } finally {
        syncingGitLabIssueLifecycle = false;
      }
    };
    const reportGitLabIssueSyncFailure = (error: unknown) => {
      console.warn(
        JSON.stringify({
          ts: new Date().toISOString(),
          event: "gitlab_issue.publisher_sync_failed",
          error: error instanceof Error ? error.message : "unknown error",
        }),
      );
    };
    void syncGitLabIssueLifecycle().catch(reportGitLabIssueSyncFailure);
    gitLabIssueSyncTimer = setInterval(
      () => void syncGitLabIssueLifecycle().catch(reportGitLabIssueSyncFailure),
      5_000,
    );
    gitLabIssueSyncTimer.unref?.();
  }
  if (workRuntimeResources) {
    const intervalMs = Math.max(
      10,
      Math.min(Number(process.env.EXPERT_WORK_RECONCILE_INTERVAL_MS ?? 1000) || 1000, 60_000),
    );
    const limit = Math.max(1, Math.min(Number(process.env.EXPERT_WORK_RECONCILE_LIMIT ?? 100) || 100, 500));
    let reconciling = false;
    const reconcile = async (startup: boolean) => {
      if (reconciling) return;
      reconciling = true;
      try {
        if (startup) workRuntimeResources!.orchestrator.reconcileStartup(Date.now(), limit);
        else workRuntimeResources!.orchestrator.reconcileActive(Date.now(), limit);
        await workRuntimeResources!.dagRuntime.reconcileActive(Date.now(), limit);
      } catch (error) {
        console.warn(
          JSON.stringify({
            ts: new Date().toISOString(),
            event: "work.reconcile_failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      } finally {
        reconciling = false;
      }
    };
    void reconcile(true);
    workReconcileTimer = setInterval(() => void reconcile(false), intervalMs);
    workReconcileTimer.unref?.();
  }
  return app;
}
