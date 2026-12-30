import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ExpertModelConfig,
  ExpertSourceRepository,
  RepositoryPublicationPolicy,
  RepositoryVerificationPolicy,
} from "./expert-store.js";
import {
  normalizeExecutionEnvironmentBinding,
  normalizeVerificationEvidenceResults,
  normalizeVerificationPolicy,
  type ExecutionEnvironmentBinding,
  type VerificationEvidenceResult,
  type VerificationPolicyStep,
} from "./verification-policy.js";
import { normalizeWorkspaceChangeSummary, type WorkspaceChangeSummary } from "./workspace-change-summary.js";
import { normalizeEditablePaths } from "./workspace-editable-paths.js";
import { sanitizeModelOutputPreview } from "./execution-activity.js";
import {
  evaluateSessionPressure,
  normalizeSessionObservation,
  normalizeSessionPolicy,
  normalizeSessionUsage,
  type RuntimeSessionGeneration,
  type SessionContextObservation,
  type SessionLifecyclePolicy,
} from "./session-lifecycle.js";
import { normalizeExecutorFailureDiagnostic, type ExecutorFailureDiagnostic } from "./executor-diagnostic.js";

type TaskStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type ExpertTaskFeedbackDisposition = "adopted" | "partially_adopted" | "not_adopted";
export type ExpertTaskFeedback = {
  taskId: string;
  disposition: ExpertTaskFeedbackDisposition;
  reason: string | null;
  needsRework: boolean | null;
  updatedAt: number;
};
export type ExpertTaskFeedbackInput = {
  disposition: ExpertTaskFeedbackDisposition;
  reason?: string;
  needsRework?: boolean;
};
export type DeploymentTaskSnapshot = {
  deploymentId: string;
  configVersion: number;
  runtimeProfile: string;
  repository: {
    id: string;
    url: string;
    branch: string;
    provider?: "github" | "gitlab";
    credentialRef?: string;
    gitProxyUrl?: string;
    publicationPolicy?: RepositoryPublicationPolicy;
    verificationPolicy?: RepositoryVerificationPolicy;
  } | null;
  executor: {
    backend: "claude" | "codex";
    modelConfig: ExpertModelConfig;
    environment?: ExpertExecutionEnvironmentConfig;
  };
  workspaceAuthorization?: {
    version: 1;
    deploymentId: string;
    configVersion: number;
    repositories: Array<{ repository: ExpertSourceRepository; repositoryPath: string; editablePaths: string[] }>;
    verificationSteps: VerificationPolicyStep[];
  };
  mcp?: {
    profileRef?: string;
    urlOverride?: string;
    credentialRef: string;
    allowedTools: string[];
    required: boolean;
  };
};

function isWorkspaceAuthorizationSnapshot(
  value: unknown,
  deploymentId: string,
  configVersion: number,
): value is NonNullable<DeploymentTaskSnapshot["workspaceAuthorization"]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const authorization = value as Record<string, unknown>;
  if (
    authorization.version !== 1 ||
    authorization.deploymentId !== deploymentId ||
    authorization.configVersion !== configVersion
  )
    return false;
  if (
    !Array.isArray(authorization.repositories) ||
    authorization.repositories.length === 0 ||
    !Array.isArray(authorization.verificationSteps)
  )
    return false;
  const ids = new Set<string>();
  const roots = new Set<string>();
  for (const entry of authorization.repositories) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const item = entry as Record<string, unknown>;
    const repository = item.repository;
    if (
      !repository ||
      typeof repository !== "object" ||
      Array.isArray(repository) ||
      !Array.isArray(item.editablePaths)
    )
      return false;
    const id = (repository as Record<string, unknown>).id;
    const root = item.repositoryPath;
    if (
      typeof id !== "string" ||
      !id.trim() ||
      typeof root !== "string" ||
      ids.has(id) ||
      roots.has(root) ||
      item.editablePaths.length === 0
    )
      return false;
    try {
      const scopes = item.editablePaths as string[];
      const normalizedRoots = normalizeEditablePaths([root]);
      const normalizedScopes = normalizeEditablePaths(scopes);
      const hasControl = (value: string) =>
        [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
      if (
        normalizedRoots[0] !== root ||
        normalizedScopes.length !== scopes.length ||
        normalizedScopes.some((scope, index) => scope !== scopes[index]) ||
        hasControl(root) ||
        scopes.some(hasControl)
      )
        return false;
    } catch {
      return false;
    }
    ids.add(id);
    roots.add(root);
  }
  return true;
}

export type TaskExecutionKind = "agent" | "verification";
export type TaskWorkspaceAccess = "read-only" | "read-write";
export type TaskWorkspacePermissionModel = "shared-gid-v1" | "single-uid-v2";

export type TaskExecutionEnvironmentOverride = {
  revision: number;
  image: string;
  imageDigest: string;
  identity: string;
};

function normalizeTaskExecutionEnvironmentOverride(
  value: TaskExecutionEnvironmentOverride | undefined,
): TaskExecutionEnvironmentOverride | null {
  if (!value) return null;
  const image = value.image.trim();
  const imageDigest = value.imageDigest.trim();
  const identity = value.identity.trim();
  if (
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    !image ||
    image.length > 500 ||
    /[\r\n\0]/.test(image) ||
    !/^sha256:[a-f0-9]{64}$/.test(imageDigest) ||
    !identity ||
    identity.length > 1000 ||
    /[\r\n\0]/.test(identity)
  ) {
    throw new Error("INVALID_EXECUTION_ENVIRONMENT");
  }
  return { revision: value.revision, image, imageDigest, identity };
}

export type Submission = {
  principalId: string;
  scope: string;
  idempotencyKey: string;
  sourceSessionId?: string;
  sourceClient?: string;
  sourceRequestId?: string;
  problem: string;
  expertId?: string;
  repositoryId?: string;
  selectionMode?: "explicit" | "auto";
  deploymentId?: string;
  sourceRequestSlot?: string;
  schemaVersion?: number;
  deploymentSnapshot?: DeploymentTaskSnapshot;
  workItemId?: string;
  workAttemptId?: string;
  workspaceKey?: string;
  workspacePermissionModel?: TaskWorkspacePermissionModel;
  workspaceOwnerUid?: number;
  workspaceOwnerGid?: number;
  environmentRevision?: number;
  environmentImage?: string;
  environmentImageDigest?: string;
  environmentIdentity?: string;
  validationSnapshot?: VerificationPolicyStep[];
  executionKind?: TaskExecutionKind;
  executionWorkspaceAccess?: TaskWorkspaceAccess;
  excludedWorkerId?: string;
};
export type TaskRecord = {
  taskId: string;
  idempotencyKey: string;
  status: TaskStatus;
  result: string | null;
  expertId: string;
  repositoryId: string | null;
  selectionMode: "explicit" | "auto";
  schemaVersion: number;
  executionKind: TaskExecutionKind;
  executionWorkspaceAccess: TaskWorkspaceAccess | null;
  excludedWorkerId?: string | null;
  deploymentId?: string | null;
  deploymentConfigVersion?: number | null;
  deploymentSnapshot?: DeploymentTaskSnapshot | null;
  sourceSessionId?: string | null;
  sourceClient?: string | null;
  sourceRequestId?: string | null;
  repositoryUrl?: string | null;
  repositoryBranch?: string | null;
  commitSha?: string | null;
  cancellationRequested?: boolean;
  workItemId: string | null;
  workAttemptId: string | null;
  workspaceKey: string | null;
  workspacePermissionModel: TaskWorkspacePermissionModel | null;
  workspaceOwnerUid: number | null;
  workspaceOwnerGid: number | null;
  environmentRevision: number | null;
  environmentImage: string | null;
  environmentImageDigest: string | null;
  environmentIdentity: string | null;
  executionEnvironment: (ExecutionEnvironmentBinding & { workerId: string }) | null;
  validationSnapshot: VerificationPolicyStep[];
  verificationResults: VerificationEvidenceResult[];
  workspaceChangeSummary: WorkspaceChangeSummary | null;
  requiredWorkerId: string | null;
  continuationCount: number;
  continuationReason: string | null;
  executionRef: string | null;
  executionReservationRef: string | null;
  runtimeSessionId: string | null;
  runId: string | null;
  structuredSubmission: TaskStructuredSubmission | null;
  /** True when this submission reused a task created by an earlier submission. */
  reusedExistingTask?: boolean;
  deduplicationReason?: "idempotency_key" | "same_source_request" | "same_active_session_task";
  /** Oldest queued/running task for this authenticated client session, including this task. */
  activeSessionTaskId?: string;
  activeSessionTaskStatus?: TaskStatus;
};
export type TaskSourceMetadata = { repositoryUrl?: string; repositoryBranch?: string; commitSha?: string };

export interface TaskStructuredSubmission {
  kind: "review_result" | "agent_outcome";
  runId: string;
  payload: Record<string, unknown>;
  submittedAt: number;
}

export type TaskRunTurnRecord = {
  taskId: string;
  runId: string;
  turnIndex: number;
  status: "running" | "succeeded" | "failed";
  startSequence: number | null;
  finishSequence: number | null;
  startedAt: number;
  finishedAt: number | null;
};

export type ExpertTaskCollaborationMode = "consultation" | "recall";

export interface ExpertTaskCollaborationContext {
  task: TaskRecord;
  principalId: string;
  scope: string;
  workerId: string;
  runId: string;
  fencing: number;
  callCount: number;
}

export interface ExpertTaskCollaborationLinkInput {
  parentTaskId: string;
  parentRunId: string;
  parentNodeExecutionId: string;
  workItemId: string;
  workAttemptId: string;
  childTaskId: string;
  mode: ExpertTaskCollaborationMode;
  expertId: string;
  requestDigest: string;
  now?: number;
}

import type { ExpertExecutionEnvironmentConfig, WorkspaceExecutionBinding } from "./ssh-target-config.js";

export type Claim = {
  taskId: string;
  runId: string;
  workerId: string;
  fencing: number;
  problem: string;
  workItemId?: string | null;
  workAttemptId?: string | null;
  executionKind?: TaskExecutionKind;
  executionWorkspaceAccess?: TaskWorkspaceAccess | null;
  repositoryId?: string | null;
  repositoryUrl?: string;
  repositoryBranch?: string;
  repositoryCredentialRef?: string;
  repositoryGitProxyUrl?: string;
  modelConfig?: ExpertModelConfig;
  deploymentSnapshot?: DeploymentTaskSnapshot;
  workspaceKey?: string | null;
  workspacePermissionModel?: TaskWorkspacePermissionModel | null;
  workspaceOwnerUid?: number | null;
  workspaceOwnerGid?: number | null;
  environmentRevision?: number | null;
  environmentImage?: string | null;
  environmentImageDigest?: string | null;
  environmentIdentity?: string | null;
  validationSnapshot?: VerificationPolicyStep[];
  runtimeSessionId?: string | null;
  collaborationToken?: string;
  executionEnvironment?: WorkspaceExecutionBinding | null;
  targetRef?: string | null;
  targetFencing?: number | null;
  targetLeaseUntil?: number | null;
  leaseUntil?: number | null;
  sessionGeneration?: number | null;
  sessionRole?: "developer" | "reviewer" | null;
  baseCommit?: string | null;
  workspaceBaseline?: import("./workspace-baseline-freeze-store.js").WorkspaceBaselineFreezeRecord;
};
type Row = Record<string, unknown>;
export class ExpertTaskStore {
  private readonly db: DatabaseSync;

  private readonly sessionPolicy: SessionLifecyclePolicy | undefined;

  constructor(file: string, sessionPolicy?: SessionLifecyclePolicy) {
    this.sessionPolicy = normalizeSessionPolicy(sessionPolicy);
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS expert_tasks (
        task_id TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        problem TEXT NOT NULL,
        execution_kind TEXT NOT NULL DEFAULT 'agent' CHECK (execution_kind IN ('agent','verification')),
        source_session_id TEXT,
        source_client TEXT,
        expert_id TEXT NOT NULL DEFAULT 'legacy',
        repository_id TEXT,
        selection_mode TEXT NOT NULL DEFAULT 'explicit' CHECK (selection_mode IN ('explicit','auto')),
        schema_version INTEGER NOT NULL DEFAULT 1,
        repository_url TEXT,
        repository_branch TEXT,
        commit_sha TEXT,
        cancellation_requested INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
        result TEXT,
        run_id TEXT,
        worker_id TEXT,
        excluded_worker_id TEXT,
        lease_until INTEGER,
        fencing INTEGER NOT NULL DEFAULT 0,
        UNIQUE(principal_id, scope, idempotency_key)
      );
      CREATE TABLE IF NOT EXISTS expert_task_feedback (
        task_id TEXT PRIMARY KEY REFERENCES expert_tasks(task_id),
        disposition TEXT NOT NULL CHECK (disposition IN ('adopted','partially_adopted','not_adopted')),
        reason TEXT,
        needs_rework INTEGER CHECK (needs_rework IN (0,1) OR needs_rework IS NULL),
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS expert_task_collaboration_capabilities (
        token_hash TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES expert_tasks(task_id),
        run_id TEXT NOT NULL,
        worker_id TEXT NOT NULL,
        fencing INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        call_count INTEGER NOT NULL DEFAULT 0,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_expert_task_collaboration_capabilities_task
        ON expert_task_collaboration_capabilities(task_id,run_id,revoked_at);
      CREATE TABLE IF NOT EXISTS expert_task_collaborations (
        collaboration_id TEXT PRIMARY KEY,
        parent_task_id TEXT NOT NULL REFERENCES expert_tasks(task_id),
        parent_run_id TEXT NOT NULL,
        parent_node_execution_id TEXT NOT NULL,
        work_item_id TEXT NOT NULL,
        work_attempt_id TEXT NOT NULL,
        child_task_id TEXT NOT NULL REFERENCES expert_tasks(task_id),
        mode TEXT NOT NULL CHECK(mode IN ('consultation','recall')),
        expert_id TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(parent_run_id,request_digest)
      );      CREATE TABLE IF NOT EXISTS expert_runs (
        run_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES expert_tasks(task_id),
        worker_id TEXT NOT NULL,
        fencing INTEGER NOT NULL,
        status TEXT NOT NULL,
        problem TEXT
      );
      CREATE TABLE IF NOT EXISTS expert_run_turns (
        run_id TEXT NOT NULL REFERENCES expert_runs(run_id),
        task_id TEXT NOT NULL REFERENCES expert_tasks(task_id),
        turn_index INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed')),
        start_sequence INTEGER,
        finish_sequence INTEGER,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        PRIMARY KEY(run_id,turn_index)
      );
      CREATE TABLE IF NOT EXISTS expert_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES expert_tasks(task_id),
        run_id TEXT,
        event_type TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    this.ensureEventColumn("details", "TEXT");
    this.ensureEventColumn("source_sequence", "INTEGER");
    this.ensureEventColumn("tool_code", "TEXT");
    this.ensureEventColumn("count", "INTEGER");
    this.ensureTaskColumn("expert_id", "TEXT NOT NULL DEFAULT 'legacy'");
    this.ensureTaskColumn(
      "execution_kind",
      "TEXT NOT NULL DEFAULT 'agent' CHECK (execution_kind IN ('agent','verification'))",
    );
    this.ensureTaskColumn(
      "execution_workspace_access",
      "TEXT CHECK (execution_workspace_access IN ('read-only','read-write') OR execution_workspace_access IS NULL)",
    );
    this.ensureTaskColumn("repository_id", "TEXT");
    this.ensureTaskColumn(
      "selection_mode",
      "TEXT NOT NULL DEFAULT 'explicit' CHECK (selection_mode IN ('explicit','auto'))",
    );
    this.ensureTaskColumn("schema_version", "INTEGER NOT NULL DEFAULT 1");
    this.ensureTaskColumn("repository_url", "TEXT");
    this.ensureTaskColumn("repository_branch", "TEXT");
    this.ensureTaskColumn("commit_sha", "TEXT");
    this.ensureTaskColumn("cancellation_requested", "INTEGER NOT NULL DEFAULT 0");
    this.ensureTaskColumn("source_session_id", "TEXT");
    this.ensureTaskColumn("source_client", "TEXT");
    this.ensureTaskColumn("excluded_worker_id", "TEXT");
    this.ensureTaskColumn("source_request_id", "TEXT");
    this.ensureTaskColumn("source_request_slot", "TEXT");
    this.ensureTaskColumn("deployment_id", "TEXT");
    this.ensureTaskColumn("deployment_config_version", "INTEGER");
    this.ensureTaskColumn("deployment_snapshot_json", "TEXT");
    this.ensureTaskColumn("created_at", "INTEGER");
    this.ensureTaskColumn("work_item_id", "TEXT");
    this.ensureTaskColumn("work_attempt_id", "TEXT");
    this.ensureTaskColumn("structured_submission_json", "TEXT");
    this.ensureTaskColumn("structured_submission_run_id", "TEXT");
    this.ensureTaskColumn("structured_submission_at", "INTEGER");
    this.dropTaskColumnIfExists("workflow_id");
    this.dropTaskColumnIfExists("workflow_version");
    this.ensureTaskColumn("workspace_key", "TEXT");
    const taskColumnsBeforeWorkspacePermission = new Set(
      (this.db.prepare("PRAGMA table_info(expert_tasks)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    const hadWorkspacePermissionModel = taskColumnsBeforeWorkspacePermission.has("workspace_permission_model");
    this.ensureTaskColumn(
      "workspace_permission_model",
      "TEXT CHECK (workspace_permission_model IN ('shared-gid-v1','single-uid-v2') OR workspace_permission_model IS NULL)",
    );
    if (!hadWorkspacePermissionModel) {
      this.db.exec(
        "UPDATE expert_tasks SET workspace_permission_model='shared-gid-v1' WHERE workspace_key IS NOT NULL AND workspace_permission_model IS NULL",
      );
    }
    this.ensureTaskColumn("workspace_owner_uid", "INTEGER");
    this.ensureTaskColumn("workspace_owner_gid", "INTEGER");
    this.ensureTaskColumn("environment_revision", "INTEGER");
    this.ensureTaskColumn("environment_image", "TEXT");
    this.ensureTaskColumn("environment_image_digest", "TEXT");
    this.ensureTaskColumn("environment_identity", "TEXT");
    this.ensureTaskColumn("execution_environment_revision", "INTEGER");
    this.ensureTaskColumn("execution_environment_image_ref", "TEXT");
    this.ensureTaskColumn("execution_environment_image_digest", "TEXT");
    this.ensureTaskColumn("execution_environment_identity", "TEXT");
    this.ensureTaskColumn("execution_environment_worker_id", "TEXT");
    this.ensureTaskColumn("validation_snapshot_json", "TEXT");
    this.ensureTaskColumn("verification_results_json", "TEXT");
    this.ensureTaskColumn("workspace_change_summary_json", "TEXT");
    this.ensureTaskColumn("required_worker_id", "TEXT");
    this.ensureTaskColumn("continuation_count", "INTEGER NOT NULL DEFAULT 0");
    this.ensureTaskColumn("continuation_reason", "TEXT");
    this.ensureTaskColumn("runtime_session_id", "TEXT");
    this.ensureTaskColumn("execution_problem", "TEXT");
    this.ensureTaskColumn("execution_ref", "TEXT");
    this.ensureTaskColumn("execution_reservation_ref", "TEXT");
    this.db.exec(
      "UPDATE expert_tasks SET execution_reservation_ref=execution_ref WHERE execution_reservation_ref IS NULL AND execution_ref IS NOT NULL",
    );
    this.ensureRunColumn("problem", "TEXT");
    this.ensureRunColumn("diagnostic_json", "TEXT");
    this.ensureRunColumn("session_generation", "INTEGER");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS expert_runtime_session_generations (
        task_id TEXT NOT NULL REFERENCES expert_tasks(task_id),
        generation INTEGER NOT NULL CHECK(generation>0),
        session_id TEXT,
        created_at INTEGER NOT NULL,
        retired_at INTEGER,
        observation_json TEXT,
        observation_run_id TEXT,
        PRIMARY KEY(task_id,generation),
        UNIQUE(task_id,session_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_session_active
        ON expert_runtime_session_generations(task_id) WHERE retired_at IS NULL;
      CREATE TABLE IF NOT EXISTS expert_runtime_usage_observations (
        run_id TEXT NOT NULL REFERENCES expert_runs(run_id),
        source_sequence INTEGER NOT NULL,
        usage_json TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        PRIMARY KEY(run_id,source_sequence)
      );
      INSERT OR IGNORE INTO expert_runtime_session_generations(task_id,generation,session_id,created_at)
        SELECT task_id,1,runtime_session_id,COALESCE(created_at,0)
        FROM expert_tasks AS task WHERE EXISTS (SELECT 1 FROM expert_runs WHERE task_id=task.task_id)
          AND NOT EXISTS(SELECT 1 FROM expert_runtime_session_generations WHERE task_id=task.task_id);
      UPDATE expert_runs SET session_generation=1
        WHERE session_generation IS NULL AND EXISTS (
          SELECT 1 FROM expert_runtime_session_generations s WHERE s.task_id=expert_runs.task_id AND s.generation=1
        );
    `);
    this.db.exec(
      `UPDATE expert_runs
       SET problem=(
         SELECT CASE
           WHEN task.continuation_reason IS NULL
             THEN COALESCE(task.execution_problem,task.problem)
           ELSE COALESCE(task.execution_problem,task.problem) || char(10) || char(10) || 'Continuation context:' || char(10) || task.continuation_reason
         END
         FROM expert_tasks AS task
         WHERE task.run_id=expert_runs.run_id AND task.status<>'queued'
       )
       WHERE problem IS NULL
         AND EXISTS (
           SELECT 1 FROM expert_tasks AS task
           WHERE task.run_id=expert_runs.run_id AND task.status<>'queued'
         )`,
    );
    // Older tasks already have a queued lifecycle event created at submission time.
    // Backfill from that event so the new history column remains useful after upgrade.
    this.db.exec(
      `UPDATE expert_tasks SET created_at=(SELECT MIN(created_at) FROM expert_events WHERE expert_events.task_id=expert_tasks.task_id) WHERE created_at IS NULL`,
    );
    // Enforce the per-task retention policy for databases upgraded from older versions.
    this.db.exec(`DELETE FROM expert_events WHERE event_id NOT IN (
      SELECT event_id FROM expert_events AS recent
      WHERE recent.task_id=expert_events.task_id ORDER BY event_id DESC LIMIT 1000
    )`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_expert_task_run ON expert_runs(task_id);
      CREATE INDEX IF NOT EXISTS idx_expert_run_turn_task ON expert_run_turns(task_id,run_id,turn_index);
      CREATE INDEX IF NOT EXISTS idx_expert_event_task ON expert_events(task_id,event_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_expert_event_run_seq ON expert_events(run_id,source_sequence) WHERE source_sequence IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_expert_task_status ON expert_tasks(status,expert_id);
      CREATE INDEX IF NOT EXISTS idx_expert_task_source_request ON expert_tasks(principal_id,scope,source_client,source_session_id,source_request_id,source_request_slot,status);
      CREATE INDEX IF NOT EXISTS idx_expert_task_created_at ON expert_tasks(created_at DESC);`);
  }

  findActiveSourceRequest(
    input: Pick<
      Submission,
      | "principalId"
      | "scope"
      | "sourceClient"
      | "sourceSessionId"
      | "sourceRequestId"
      | "repositoryId"
      | "sourceRequestSlot"
    >,
  ): TaskRecord | null {
    const sourceSessionId = input.sourceSessionId?.trim();
    const sourceClient = input.sourceClient?.trim();
    const sourceRequestId = input.sourceRequestId?.trim();
    if (!sourceSessionId || !sourceClient || !sourceRequestId || !/^srq_[a-f0-9]{64}$/.test(sourceRequestId))
      return null;
    const sourceRequestSlot = input.sourceRequestSlot ?? JSON.stringify(["auto", input.repositoryId ?? null]);
    const row = this.db
      .prepare(
        `SELECT * FROM expert_tasks
       WHERE principal_id=? AND scope=? AND source_client=? AND source_session_id=?
         AND source_request_id=? AND source_request_slot=?
         AND status IN ('queued','running') ORDER BY rowid LIMIT 1`,
      )
      .get(input.principalId, input.scope, sourceClient, sourceSessionId, sourceRequestId, sourceRequestSlot) as
      Row | undefined;
    if (!row) return null;
    const active = this.db
      .prepare(
        `SELECT task_id,status FROM expert_tasks
       WHERE principal_id=? AND scope=? AND source_client=? AND source_session_id=?
         AND status IN ('queued','running')
       ORDER BY CASE WHEN created_at IS NULL THEN 1 ELSE 0 END, created_at ASC, rowid ASC LIMIT 1`,
      )
      .get(input.principalId, input.scope, sourceClient, sourceSessionId) as
      { task_id: string; status: TaskStatus } | undefined;
    return {
      ...this.fromRow(row),
      reusedExistingTask: true,
      deduplicationReason: "same_source_request",
      ...(active ? { activeSessionTaskId: String(active.task_id), activeSessionTaskStatus: active.status } : {}),
    };
  }

  submit(input: Submission): TaskRecord {
    if (!input.problem.trim() || !input.principalId.trim() || !input.scope.trim() || !input.idempotencyKey.trim()) {
      throw new Error("INVALID_REQUEST");
    }
    const sourceSessionId = input.sourceSessionId?.trim() || null;
    const sourceClient = input.sourceClient?.trim() || null;
    const sourceRequestId = input.sourceRequestId?.trim() || null;
    if (sourceRequestId && (!/^srq_[a-f0-9]{64}$/.test(sourceRequestId) || !sourceSessionId || !sourceClient))
      throw new Error("INVALID_SOURCE_REQUEST_ID");
    if (
      (sourceSessionId && (sourceSessionId.length > 200 || !sourceClient || sourceClient.length > 200)) ||
      (!sourceSessionId && sourceClient && sourceClient.length > 200)
    )
      throw new Error("INVALID_REQUEST");
    const expertId = input.expertId?.trim() || "legacy";
    const repositoryId = input.repositoryId?.trim() || null;
    const selectionMode = input.selectionMode ?? "explicit";
    const schemaVersion = input.schemaVersion ?? (input.deploymentSnapshot ? 2 : 1);
    const executionKind = input.executionKind ?? "agent";
    const executionWorkspaceAccess = input.executionWorkspaceAccess ?? null;
    const snapshot = input.deploymentSnapshot;
    const sourceRequestSlot =
      input.sourceRequestSlot ??
      (selectionMode === "auto"
        ? JSON.stringify(["auto", repositoryId ?? null])
        : JSON.stringify([expertId, repositoryId, snapshot?.deploymentId ?? input.deploymentId ?? null]));
    if (
      snapshot &&
      (!snapshot.deploymentId ||
        !Number.isSafeInteger(snapshot.configVersion) ||
        snapshot.configVersion < 1 ||
        !snapshot.executor ||
        (schemaVersion === 2 && (!snapshot.repository || snapshot.repository.id !== repositoryId)) ||
        (schemaVersion === 3 && snapshot.repository !== null && snapshot.repository.id !== repositoryId) ||
        ![2, 3].includes(schemaVersion))
    )
      throw new Error("INVALID_DEPLOYMENT_SNAPSHOT");
    if (!snapshot && schemaVersion !== 1) throw new Error("INVALID_DEPLOYMENT_SNAPSHOT");
    if (
      schemaVersion === 3 &&
      (!snapshot ||
        !isWorkspaceAuthorizationSnapshot(
          snapshot.workspaceAuthorization,
          snapshot.deploymentId,
          snapshot.configVersion,
        ))
    )
      throw new Error("INVALID_DEPLOYMENT_SNAPSHOT");
    if (schemaVersion === 2 && snapshot?.workspaceAuthorization) throw new Error("INVALID_DEPLOYMENT_SNAPSHOT");
    if (
      (selectionMode !== "explicit" && selectionMode !== "auto") ||
      (executionKind !== "agent" && executionKind !== "verification") ||
      (executionWorkspaceAccess !== null &&
        executionWorkspaceAccess !== "read-only" &&
        executionWorkspaceAccess !== "read-write") ||
      !Number.isSafeInteger(schemaVersion) ||
      schemaVersion <= 0
    ) {
      throw new Error("INVALID_REQUEST");
    }
    const workLinkValues = [input.workItemId, input.workAttemptId];
    if (input.workspaceKey !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(input.workspaceKey)) {
      throw new Error("INVALID_WORKSPACE_KEY");
    }
    const workspacePermissionModel = input.workspacePermissionModel ?? null;
    const workspaceOwnerUid = input.workspaceOwnerUid ?? null;
    const workspaceOwnerGid = input.workspaceOwnerGid ?? null;
    const environmentRevision = input.environmentRevision ?? null;
    const environmentImage = input.environmentImage?.trim() || null;
    const environmentImageDigest = input.environmentImageDigest?.trim() || null;
    const environmentIdentity = input.environmentIdentity?.trim() || null;
    const hasEnvironment = [environmentRevision, environmentImage, environmentImageDigest, environmentIdentity].some(
      (value) => value !== null,
    );
    if (
      hasEnvironment &&
      (!input.workspaceKey ||
        !Number.isSafeInteger(environmentRevision) ||
        Number(environmentRevision) < 1 ||
        !environmentImage ||
        environmentImage.length > 500 ||
        /[\r\n\0]/.test(environmentImage) ||
        !environmentImageDigest ||
        !/^sha256:[a-f0-9]{64}$/.test(environmentImageDigest) ||
        !environmentIdentity ||
        environmentIdentity.length > 1000 ||
        /[\r\n\0]/.test(environmentIdentity))
    ) {
      throw new Error("INVALID_EXECUTION_ENVIRONMENT");
    }
    if (
      (workspacePermissionModel !== null &&
        workspacePermissionModel !== "shared-gid-v1" &&
        workspacePermissionModel !== "single-uid-v2") ||
      (workspacePermissionModel === null && (workspaceOwnerUid !== null || workspaceOwnerGid !== null)) ||
      (workspacePermissionModel === "shared-gid-v1" && (workspaceOwnerUid !== null || workspaceOwnerGid !== null)) ||
      (workspacePermissionModel === "single-uid-v2" &&
        (!Number.isSafeInteger(workspaceOwnerUid) ||
          !Number.isSafeInteger(workspaceOwnerGid) ||
          Number(workspaceOwnerUid) <= 0 ||
          Number(workspaceOwnerGid) <= 0)) ||
      (workspacePermissionModel !== null && !input.workspaceKey)
    ) {
      throw new Error("INVALID_WORKSPACE_IDENTITY");
    }
    if (snapshot?.executor.environment?.kind === "ssh-target" && !input.workItemId?.trim()) {
      throw new Error("SSH_TARGET_REQUIRES_WORK_ITEM");
    }
    const validationSnapshot = normalizeVerificationPolicy(input.validationSnapshot, {
      allowInternalTargetCommand: snapshot?.executor.environment?.kind === "ssh-target",
    });
    if (
      workLinkValues.some((value) => value !== undefined) &&
      (!input.workItemId?.trim() || !input.workAttemptId?.trim())
    ) {
      throw new Error("INVALID_WORK_LINK");
    }
    const digest = createHash("sha256")
      .update(
        JSON.stringify({
          problem: input.problem,
          expertId,
          repositoryId,
          selectionMode,
          schemaVersion,
          executionKind,
          executionWorkspaceAccess,
          workItemId: input.workItemId?.trim() || null,
          workAttemptId: input.workAttemptId?.trim() || null,
          workspaceKey: input.workspaceKey?.trim() || null,
          excludedWorkerId: input.excludedWorkerId?.trim() || null,
          workspacePermissionModel,
          workspaceOwnerUid,
          workspaceOwnerGid,
          environmentRevision,
          environmentImage,
          environmentImageDigest,
          environmentIdentity,
          validationSnapshot,
          ...(snapshot
            ? {
                deploymentId: snapshot.deploymentId,
                deploymentConfigVersion: snapshot.configVersion,
                deploymentSnapshot: snapshot,
              }
            : {}),
        }),
      )
      .digest("hex");
    const taskId = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const activeSessionTask = (): Pick<TaskRecord, "activeSessionTaskId" | "activeSessionTaskStatus"> => {
        if (!sourceSessionId) return {};
        const active = this.db
          .prepare(
            `SELECT task_id,status FROM expert_tasks
             WHERE principal_id=? AND scope=? AND source_client=? AND source_session_id=?
               AND status IN ('queued','running')
             ORDER BY CASE WHEN created_at IS NULL THEN 1 ELSE 0 END, created_at ASC, rowid ASC LIMIT 1`,
          )
          .get(input.principalId, input.scope, sourceClient, sourceSessionId) as
          { task_id: string; status: TaskStatus } | undefined;
        return active ? { activeSessionTaskId: String(active.task_id), activeSessionTaskStatus: active.status } : {};
      };
      const existing = this.db
        .prepare("SELECT * FROM expert_tasks WHERE principal_id=? AND scope=? AND idempotency_key=?")
        .get(input.principalId, input.scope, input.idempotencyKey) as Row | undefined;
      if (existing) {
        if (existing.request_digest !== digest) throw new Error("IDEMPOTENCY_CONFLICT");
        const record = this.fromRow(existing);
        const sessionTask = activeSessionTask();
        this.db.exec("COMMIT");
        return {
          ...record,
          reusedExistingTask: true,
          deduplicationReason: "idempotency_key",
          ...sessionTask,
        };
      }
      // A trusted source request ID identifies one native user turn. Reuse only
      // the same delegation slot while it is active; auto-routing is one slot,
      // while explicit expert/repository/deployment requests remain independent.
      if (sourceSessionId && sourceRequestId) {
        const duplicate = this.db
          .prepare(
            `SELECT * FROM expert_tasks
             WHERE principal_id=? AND scope=? AND source_client=? AND source_session_id=?
               AND source_request_id=? AND source_request_slot=?
               AND status IN ('queued','running') ORDER BY rowid LIMIT 1`,
          )
          .get(input.principalId, input.scope, sourceClient, sourceSessionId, sourceRequestId, sourceRequestSlot) as
          Row | undefined;
        if (duplicate) {
          const record = this.fromRow(duplicate);
          const sessionTask = activeSessionTask();
          this.db.exec("COMMIT");
          return { ...record, reusedExistingTask: true, deduplicationReason: "same_source_request", ...sessionTask };
        }
      }
      // Legacy fallback for clients without a trusted source request ID.
      if (sourceSessionId) {
        const duplicate = this.db
          .prepare(
            `SELECT * FROM expert_tasks
          WHERE principal_id=? AND scope=? AND source_client=? AND source_session_id=?
            AND expert_id=? AND repository_id IS ? AND problem=? AND request_digest=?
            AND status IN ('queued','running') ORDER BY rowid LIMIT 1`,
          )
          .get(
            input.principalId,
            input.scope,
            sourceClient,
            sourceSessionId,
            expertId,
            repositoryId,
            input.problem.trim(),
            digest,
          ) as Row | undefined;
        if (duplicate) {
          const record = this.fromRow(duplicate);
          const sessionTask = activeSessionTask();
          this.db.exec("COMMIT");
          return {
            ...record,
            reusedExistingTask: true,
            deduplicationReason: "same_active_session_task",
            ...sessionTask,
          };
        }
      }
      this.db
        .prepare(
          "INSERT INTO expert_tasks(task_id,principal_id,scope,idempotency_key,request_digest,problem,execution_kind,execution_workspace_access,expert_id,repository_id,selection_mode,schema_version,source_session_id,source_client,source_request_id,source_request_slot,deployment_id,deployment_config_version,deployment_snapshot_json,work_item_id,work_attempt_id,workspace_key,workspace_permission_model,workspace_owner_uid,workspace_owner_gid,validation_snapshot_json,created_at,status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'queued')",
        )
        .run(
          taskId,
          input.principalId,
          input.scope,
          input.idempotencyKey,
          digest,
          input.problem.trim(),
          executionKind,
          executionWorkspaceAccess,
          expertId,
          repositoryId,
          selectionMode,
          schemaVersion,
          sourceSessionId,
          sourceClient,
          sourceRequestId,
          sourceRequestId ? sourceRequestSlot : null,
          snapshot?.deploymentId ?? input.deploymentId ?? null,
          snapshot?.configVersion ?? null,
          snapshot ? JSON.stringify(snapshot) : null,
          input.workItemId?.trim() || null,
          input.workAttemptId?.trim() || null,
          input.workspaceKey?.trim() || null,
          workspacePermissionModel,
          workspaceOwnerUid,
          workspaceOwnerGid,
          JSON.stringify(validationSnapshot),
          Date.now(),
        );
      if (input.excludedWorkerId?.trim()) {
        this.db
          .prepare("UPDATE expert_tasks SET excluded_worker_id=? WHERE task_id=?")
          .run(input.excludedWorkerId.trim(), taskId);
      }
      if (hasEnvironment) {
        this.db
          .prepare(
            "UPDATE expert_tasks SET environment_revision=?,environment_image=?,environment_image_digest=?,environment_identity=? WHERE task_id=?",
          )
          .run(environmentRevision, environmentImage, environmentImageDigest, environmentIdentity, taskId);
      }
      this.event(taskId, null, "queued");
      const sessionTask = activeSessionTask();
      this.db.exec("COMMIT");
      return {
        taskId,
        idempotencyKey: input.idempotencyKey,
        status: "queued",
        result: null,
        expertId,
        repositoryId,
        selectionMode,
        schemaVersion,
        executionKind,
        executionWorkspaceAccess,
        ...(snapshot
          ? {
              deploymentId: snapshot.deploymentId,
              deploymentConfigVersion: snapshot.configVersion,
              deploymentSnapshot: snapshot,
            }
          : input.deploymentId
            ? { deploymentId: input.deploymentId }
            : {}),
        sourceSessionId,
        sourceClient,
        sourceRequestId,
        workItemId: input.workItemId?.trim() || null,
        workAttemptId: input.workAttemptId?.trim() || null,
        workspaceKey: input.workspaceKey?.trim() || null,
        excludedWorkerId: input.excludedWorkerId?.trim() || null,
        workspacePermissionModel,
        workspaceOwnerUid,
        workspaceOwnerGid,
        validationSnapshot,
        environmentRevision,
        environmentImage,
        environmentImageDigest,
        environmentIdentity,
        executionEnvironment: null,

        verificationResults: [],
        workspaceChangeSummary: null,
        requiredWorkerId: null,
        reusedExistingTask: false,
        continuationCount: 0,
        continuationReason: null,
        executionRef: null,
        executionReservationRef: null,
        runtimeSessionId: null,
        runId: null,
        structuredSubmission: null,
        ...sessionTask,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  claim(
    workerId: string,
    now = Date.now(),
    leaseMs = 30_000,
    expertId?: string,
    compatibility?: {
      backend?: "claude" | "codex";
      runtimeProfiles: string[];
      workspacePermissionModels?: string[];
      supportedTargetRefs?: string[];
      supportedTaskSchemaVersions?: number[];
    },
  ): Claim | null {
    if (!workerId || !Number.isFinite(now) || leaseMs <= 0) throw new Error("INVALID_REQUEST");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const profiles = compatibility?.runtimeProfiles ?? [];
      const advertisedSchemaVersions = compatibility?.supportedTaskSchemaVersions ?? [1, 2];
      const validSchemaAdvertisement =
        advertisedSchemaVersions.length > 0 &&
        advertisedSchemaVersions.every((version) => Number.isSafeInteger(version) && version >= 1 && version <= 3);
      const supportsV2 =
        validSchemaAdvertisement &&
        compatibility?.backend !== undefined &&
        ["claude", "codex"].includes(compatibility.backend) &&
        profiles.length > 0 &&
        profiles.every((profile) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(profile));
      const supportsV3 = supportsV2 && advertisedSchemaVersions.includes(3);
      const schemaV2Sql = `(t.schema_version = 2 AND
        json_extract(t.deployment_snapshot_json,'$.executor.backend') = ? AND
        json_extract(t.deployment_snapshot_json,'$.runtimeProfile') IN (${profiles.map(() => "?").join(",")}))`;
      const schemaV3Sql = supportsV3
        ? `(t.schema_version = 3 AND json_extract(t.deployment_snapshot_json,'$.executor.backend') = ? AND
            json_extract(t.deployment_snapshot_json,'$.runtimeProfile') IN (${profiles.map(() => "?").join(",")}) AND
            json_type(t.deployment_snapshot_json,'$.workspaceAuthorization')='object' AND
            json_extract(t.deployment_snapshot_json,'$.workspaceAuthorization.version')=1 AND
            json_extract(t.deployment_snapshot_json,'$.workspaceAuthorization.deploymentId')=json_extract(t.deployment_snapshot_json,'$.deploymentId') AND
            json_extract(t.deployment_snapshot_json,'$.workspaceAuthorization.configVersion')=json_extract(t.deployment_snapshot_json,'$.configVersion') AND
            json_type(t.deployment_snapshot_json,'$.workspaceAuthorization.repositories')='array' AND
            json_array_length(t.deployment_snapshot_json,'$.workspaceAuthorization.repositories') > 0 AND
            json_type(t.deployment_snapshot_json,'$.workspaceAuthorization.verificationSteps')='array')`
        : "0=1";
      const schemaCompatibilitySql = supportsV2
        ? `AND (t.schema_version = 1 OR ${schemaV2Sql} OR ${schemaV3Sql})`
        : "AND t.schema_version = 1";
      const supportsSingleUidV2 = compatibility?.workspacePermissionModels?.includes("single-uid-v2") === true;
      const workspaceCompatibilitySql = supportsSingleUidV2
        ? "AND (t.workspace_permission_model IS NULL OR t.workspace_permission_model IN ('shared-gid-v1','single-uid-v2'))"
        : "AND (t.workspace_permission_model IS NULL OR t.workspace_permission_model='shared-gid-v1')";
      const validTargetRefs = (compatibility?.supportedTargetRefs ?? []).filter((ref) =>
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(ref),
      );
      const hasLeaseTable = Boolean(
        this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_target_leases'").get(),
      );
      const leaseCheckSql = hasLeaseTable
        ? ` AND NOT EXISTS (
            SELECT 1 FROM execution_target_leases AS etl
            WHERE etl.target_ref = json_extract(t.deployment_snapshot_json,'$.executor.environment.targetRef')
              AND (
                etl.quarantined = 1
                OR (etl.work_item_id IS NOT NULL AND (
                  etl.work_item_id <> COALESCE(t.work_item_id, '')
                  OR etl.worker_id <> ?
                  OR etl.lease_until <= ?
                ))
              )
          )`
        : "";
      const sshTargetCompatibilitySql =
        validTargetRefs.length > 0
          ? `AND (COALESCE(json_extract(t.deployment_snapshot_json,'$.executor.environment.kind'),'ephemeral-docker') <> 'ssh-target' OR (json_extract(t.deployment_snapshot_json,'$.executor.environment.targetRef') IN (${validTargetRefs.map(() => "?").join(",")})${leaseCheckSql}))`
          : `AND COALESCE(json_extract(t.deployment_snapshot_json,'$.executor.environment.kind'),'ephemeral-docker') <> 'ssh-target'`;
      const compatibilitySql =
        schemaCompatibilitySql + "\n" + workspaceCompatibilitySql + "\n" + sshTargetCompatibilitySql;
      const compatibilityArgs = [
        ...(supportsV2 ? [compatibility!.backend!, ...profiles] : []),
        ...(supportsV3 ? [compatibility!.backend!, ...profiles] : []),
        ...validTargetRefs,
        ...(validTargetRefs.length > 0 && hasLeaseTable ? [workerId, now] : []),
      ];
      const row = expertId
        ? (this.db
            .prepare(
              `SELECT * FROM expert_tasks AS t
                WHERE (expert_id=? OR (t.source_client IN ('work_dag_shared_review','work_orchestrator_shared_review') AND t.required_worker_id=?))
                AND (status='queued' OR (status='running' AND lease_until < ?))
                AND (t.required_worker_id IS NULL OR t.required_worker_id=?)
                AND (t.excluded_worker_id IS NULL OR t.excluded_worker_id<>?)
                ${compatibilitySql}
                AND NOT EXISTS (SELECT 1 FROM expert_tasks AS earlier
                  WHERE t.source_session_id IS NOT NULL AND earlier.rowid < t.rowid
                    AND earlier.scope=t.scope AND earlier.principal_id=t.principal_id
                    AND earlier.source_client=t.source_client AND earlier.source_session_id=t.source_session_id
                    AND earlier.expert_id=t.expert_id AND earlier.status IN ('queued','running'))
                ORDER BY t.rowid LIMIT 1`,
            )
            .get(expertId, workerId, now, workerId, workerId, ...compatibilityArgs) as Row | undefined)
        : (this.db
            .prepare(
              `SELECT * FROM expert_tasks AS t WHERE (status='queued' OR (status='running' AND lease_until < ?))
                AND (t.required_worker_id IS NULL OR t.required_worker_id=?)
                AND (t.excluded_worker_id IS NULL OR t.excluded_worker_id<>?)
                ${compatibilitySql}
                AND NOT EXISTS (SELECT 1 FROM expert_tasks AS earlier
                  WHERE t.source_session_id IS NOT NULL AND earlier.rowid < t.rowid
                    AND earlier.scope=t.scope AND earlier.principal_id=t.principal_id
                    AND earlier.source_client=t.source_client AND earlier.source_session_id=t.source_session_id
                    AND earlier.expert_id=t.expert_id AND earlier.status IN ('queued','running'))
                ORDER BY t.rowid LIMIT 1`,
            )
            .get(now, workerId, workerId, ...compatibilityArgs) as Row | undefined);
      if (!row) {
        this.db.exec("COMMIT");
        return null;
      }
      const taskId = String(row.task_id);
      let workspacePermissionModel =
        row.workspace_permission_model == null
          ? null
          : (String(row.workspace_permission_model) as TaskWorkspacePermissionModel);
      if (row.workspace_key != null && workspacePermissionModel === null) {
        workspacePermissionModel = supportsSingleUidV2 ? "single-uid-v2" : "shared-gid-v1";
        this.db
          .prepare(
            "UPDATE expert_tasks SET workspace_permission_model=?,workspace_owner_uid=NULL,workspace_owner_gid=NULL WHERE task_id=? AND workspace_permission_model IS NULL",
          )
          .run(workspacePermissionModel, taskId);
      }
      // A task may be reclaimed only after its lease expires. Close the previous
      // run in the same transaction so run history cannot leave it looking active.
      if (row.status === "running" && row.run_id != null) {
        const expiredRunId = String(row.run_id);
        this.db
          .prepare("UPDATE expert_runs SET status='expired' WHERE run_id=? AND status='running'")
          .run(expiredRunId);
        this.event(taskId, expiredRunId, "lease_expired");
      }
      const runId = randomUUID();
      const fencing = Number(row.fencing) + 1;
      this.db
        .prepare(
          "UPDATE expert_task_collaboration_capabilities SET revoked_at=? WHERE task_id=? AND revoked_at IS NULL",
        )
        .run(now, taskId);
      const collaborationToken =
        ["work_dag", "work_dag_review", "work_dag_shared_review"].includes(String(row.source_client ?? "")) &&
        ["agent", "review"].includes(String(row.execution_kind ?? "")) &&
        row.work_item_id != null &&
        row.work_attempt_id != null &&
        String(row.idempotency_key).startsWith("dag:")
          ? "shc_" + randomBytes(32).toString("base64url")
          : undefined;
      if (collaborationToken) {
        this.db
          .prepare(
            "INSERT INTO expert_task_collaboration_capabilities(token_hash,task_id,run_id,worker_id,fencing,created_at) VALUES(?,?,?,?,?,?)",
          )
          .run(createHash("sha256").update(collaborationToken).digest("hex"), taskId, runId, workerId, fencing, now);
      }
      const executionProblem = row.execution_problem == null ? String(row.problem) : String(row.execution_problem);
      const claimProblem =
        row.continuation_reason == null
          ? executionProblem
          : executionProblem + "\n\nContinuation context:\n" + String(row.continuation_reason);
      this.db
        .prepare(
          "UPDATE expert_tasks SET status='running',run_id=?,worker_id=?,lease_until=?,fencing=? WHERE task_id=?",
        )
        .run(runId, workerId, now + leaseMs, fencing, taskId);
      this.db
        .prepare(
          "INSERT OR IGNORE INTO expert_runtime_session_generations(task_id,generation,session_id,created_at) VALUES(?,1,?,?)",
        )
        .run(taskId, row.runtime_session_id == null ? null : String(row.runtime_session_id), now);
      const sessionGeneration = this.db
        .prepare("SELECT generation FROM expert_runtime_session_generations WHERE task_id=? AND retired_at IS NULL")
        .get(taskId) as { generation: number };
      this.db
        .prepare(
          "INSERT INTO expert_runs(run_id,task_id,worker_id,fencing,status,problem,session_generation) VALUES (?,?,?,?,'running',?,?)",
        )
        .run(runId, taskId, workerId, fencing, claimProblem, sessionGeneration.generation);
      this.event(taskId, runId, "running");
      this.db.exec("COMMIT");
      return {
        taskId,
        runId,
        workerId,
        fencing,
        problem: claimProblem,
        workItemId: row.work_item_id == null ? null : String(row.work_item_id),
        workAttemptId: row.work_attempt_id == null ? null : String(row.work_attempt_id),
        executionKind: (row.execution_kind ?? "agent") as TaskExecutionKind,
        executionWorkspaceAccess:
          row.execution_workspace_access == null
            ? null
            : (String(row.execution_workspace_access) as TaskWorkspaceAccess),
        repositoryId: row.repository_id == null ? null : String(row.repository_id),
        workspaceKey: row.workspace_key == null ? null : String(row.workspace_key),
        workspacePermissionModel,
        workspaceOwnerUid: row.workspace_owner_uid == null ? null : Number(row.workspace_owner_uid),
        workspaceOwnerGid: row.workspace_owner_gid == null ? null : Number(row.workspace_owner_gid),
        environmentRevision: row.environment_revision == null ? null : Number(row.environment_revision),
        environmentImage: row.environment_image == null ? null : String(row.environment_image),
        environmentImageDigest: row.environment_image_digest == null ? null : String(row.environment_image_digest),
        environmentIdentity: row.environment_identity == null ? null : String(row.environment_identity),
        validationSnapshot: normalizeVerificationPolicy(
          row.validation_snapshot_json ? JSON.parse(String(row.validation_snapshot_json)) : [],
          { allowInternalTargetCommand: true },
        ),
        runtimeSessionId: row.runtime_session_id == null ? null : String(row.runtime_session_id),
        sessionGeneration: Number(sessionGeneration.generation),
        sessionRole:
          ["work_dag_review", "work_dag_shared_review"].includes(String(row.source_client ?? "")) ||
          String(row.execution_workspace_access ?? "") === "read-only"
            ? "reviewer"
            : "developer",
        ...(collaborationToken ? { collaborationToken } : {}),
        ...(row.deployment_snapshot_json
          ? { deploymentSnapshot: JSON.parse(String(row.deployment_snapshot_json)) as DeploymentTaskSnapshot }
          : {}),
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  selectWorkspacePermissionModel(
    taskId: string,
    workspaceKey: string,
    permissionModel: TaskWorkspacePermissionModel,
  ): TaskRecord {
    const key = workspaceKey.trim();
    if (
      !key ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(key) ||
      (permissionModel !== "shared-gid-v1" && permissionModel !== "single-uid-v2")
    ) {
      throw new Error("INVALID_WORKSPACE_IDENTITY");
    }
    const row = this.db.prepare("SELECT * FROM expert_tasks WHERE task_id=?").get(taskId) as Row | undefined;
    if (!row) throw new Error("TASK_NOT_FOUND");
    if (String(row.workspace_key ?? "") !== key) throw new Error("WORKSPACE_IDENTITY_CONFLICT");
    const currentModel = row.workspace_permission_model == null ? null : String(row.workspace_permission_model);
    if (currentModel !== null && currentModel !== permissionModel) throw new Error("WORKSPACE_IDENTITY_CONFLICT");
    if (currentModel === null) {
      this.db
        .prepare(
          "UPDATE expert_tasks SET workspace_permission_model=?,workspace_owner_uid=NULL,workspace_owner_gid=NULL WHERE task_id=?",
        )
        .run(permissionModel, taskId);
    }
    const updated = this.db.prepare("SELECT * FROM expert_tasks WHERE task_id=?").get(taskId) as Row;
    return this.fromRow(updated);
  }

  bindWorkspaceIdentity(
    taskId: string,
    workspaceKey: string,
    identity: { permissionModel: TaskWorkspacePermissionModel; ownerUid: number | null; ownerGid: number | null },
  ): TaskRecord {
    const key = workspaceKey.trim();
    const ownerUid = identity.ownerUid;
    const ownerGid = identity.ownerGid;
    if (
      !key ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(key) ||
      (identity.permissionModel === "single-uid-v2" &&
        (!Number.isSafeInteger(ownerUid) ||
          !Number.isSafeInteger(ownerGid) ||
          Number(ownerUid) <= 0 ||
          Number(ownerGid) <= 0)) ||
      (identity.permissionModel === "shared-gid-v1" && (ownerUid !== null || ownerGid !== null))
    ) {
      throw new Error("INVALID_WORKSPACE_IDENTITY");
    }
    const row = this.db.prepare("SELECT * FROM expert_tasks WHERE task_id=?").get(taskId) as Row | undefined;
    if (!row) throw new Error("TASK_NOT_FOUND");
    if (String(row.workspace_key ?? "") !== key) throw new Error("WORKSPACE_IDENTITY_CONFLICT");
    const currentModel = row.workspace_permission_model == null ? null : String(row.workspace_permission_model);
    const currentUid = row.workspace_owner_uid == null ? null : Number(row.workspace_owner_uid);
    const currentGid = row.workspace_owner_gid == null ? null : Number(row.workspace_owner_gid);
    if (currentModel !== null && currentModel !== identity.permissionModel) {
      throw new Error("WORKSPACE_IDENTITY_CONFLICT");
    }
    if ((currentUid === null) !== (currentGid === null)) throw new Error("WORKSPACE_IDENTITY_CONFLICT");
    if (currentUid !== null && (currentUid !== ownerUid || currentGid !== ownerGid)) {
      throw new Error("WORKSPACE_IDENTITY_CONFLICT");
    }
    this.db
      .prepare(
        "UPDATE expert_tasks SET workspace_permission_model=?,workspace_owner_uid=?,workspace_owner_gid=? WHERE task_id=?",
      )
      .run(identity.permissionModel, ownerUid, ownerGid, taskId);
    const updated = this.db.prepare("SELECT * FROM expert_tasks WHERE task_id=?").get(taskId) as Row;
    return this.fromRow(updated);
  }

  complete(
    claim: Claim,
    result: string,
    now = Date.now(),
    sourceMetadata?: TaskSourceMetadata,
    verificationResultsInput?: VerificationEvidenceResult[],
    workspaceChangeSummaryInput?: WorkspaceChangeSummary,
    runtimeSessionIdInput?: string,
    executionEnvironmentInput?: ExecutionEnvironmentBinding,
  ): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const source = sourceMetadata ?? parseSourceMetadata(result) ?? undefined;
      const verificationResults = normalizeVerificationEvidenceResults(verificationResultsInput);
      const workspaceChangeSummary =
        workspaceChangeSummaryInput === undefined ? null : normalizeWorkspaceChangeSummary(workspaceChangeSummaryInput);
      const runtimeSessionId =
        runtimeSessionIdInput === undefined
          ? null
          : /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(runtimeSessionIdInput.trim())
            ? runtimeSessionIdInput.trim()
            : (() => {
                throw new Error("INVALID_RUNTIME_SESSION_ID");
              })();
      const currentSession = this.db
        .prepare(
          "SELECT runtime_session_id,workspace_key,environment_revision,environment_image,environment_image_digest,environment_identity FROM expert_tasks WHERE task_id=? AND run_id=? AND worker_id=? AND fencing=? AND status='running'",
        )
        .get(claim.taskId, claim.runId, claim.workerId, claim.fencing) as Row | undefined;
      if (!currentSession) throw new Error("STALE_ATTEMPT");
      const workspaceKey = currentSession.workspace_key == null ? null : String(currentSession.workspace_key);
      const claimedEnvironmentRevision = workspaceKey ? Number(currentSession.environment_revision ?? 0) : null;
      const executionEnvironment = normalizeExecutionEnvironmentBinding(
        executionEnvironmentInput,
        workspaceKey ?? undefined,
      );
      if (executionEnvironment) {
        if (
          !workspaceKey ||
          claimedEnvironmentRevision === null ||
          executionEnvironment.revision !== claimedEnvironmentRevision
        ) {
          throw new Error("EXECUTION_ENVIRONMENT_START_MISMATCH");
        }
        if (
          currentSession.environment_identity != null &&
          (String(currentSession.environment_identity) !== executionEnvironment.identity ||
            String(currentSession.environment_image) !== executionEnvironment.imageRef ||
            String(currentSession.environment_image_digest) !== executionEnvironment.imageDigest)
        ) {
          throw new Error("EXECUTION_ENVIRONMENT_START_MISMATCH");
        }
      }
      for (const verification of verificationResults) {
        if (verification.environmentRevision === undefined) {
          if (executionEnvironment) throw new Error("VERIFICATION_ENVIRONMENT_BINDING_REQUIRED");
          continue;
        }
        if (!workspaceKey) throw new Error("VERIFICATION_ENVIRONMENT_WORKSPACE_MISMATCH");
        const binding = normalizeExecutionEnvironmentBinding(
          {
            revision: verification.environmentRevision,
            imageRef: verification.environmentImageRef,
            imageDigest: verification.environmentImageDigest,
            identity: verification.environmentIdentity,
          },
          workspaceKey,
        );
        if (
          !binding ||
          !executionEnvironment ||
          binding.revision < executionEnvironment.revision ||
          (binding.revision === executionEnvironment.revision &&
            (binding.imageRef !== executionEnvironment.imageRef ||
              binding.imageDigest !== executionEnvironment.imageDigest ||
              binding.identity !== executionEnvironment.identity))
        ) {
          throw new Error("VERIFICATION_ENVIRONMENT_REVISION_MISMATCH");
        }
      }
      if (
        runtimeSessionId &&
        currentSession.runtime_session_id != null &&
        String(currentSession.runtime_session_id) !== runtimeSessionId
      ) {
        throw new Error("RUNTIME_SESSION_MISMATCH");
      }
      if (runtimeSessionId) {
        const old = this.db
          .prepare(
            "SELECT 1 FROM expert_runtime_session_generations WHERE task_id=? AND session_id=? AND retired_at IS NOT NULL",
          )
          .get(claim.taskId, runtimeSessionId);
        if (old) throw new Error("RUNTIME_SESSION_MISMATCH");
        const updated = this.db
          .prepare(
            "UPDATE expert_runtime_session_generations SET session_id=COALESCE(session_id,?) WHERE task_id=? AND retired_at IS NULL AND (session_id IS NULL OR session_id=?) AND generation=(SELECT session_generation FROM expert_runs WHERE run_id=?)",
          )
          .run(runtimeSessionId, claim.taskId, runtimeSessionId, claim.runId);
        if (updated.changes !== 1) throw new Error("RUNTIME_SESSION_MISMATCH");
      }
      if (workspaceChangeSummary && (!source?.commitSha || workspaceChangeSummary.baseCommit !== source.commitSha)) {
        throw new Error("WORKSPACE_CHANGE_BASE_MISMATCH");
      }
      const taskSchemaRow = this.db
        .prepare("SELECT schema_version FROM expert_tasks WHERE task_id=?")
        .get(claim.taskId) as { schema_version: number } | undefined;
      const isMultiRepoSchema = Number(taskSchemaRow?.schema_version ?? 1) === 3;
      if (verificationResults.length > 0) {
        if (isMultiRepoSchema) {
          const compositeSubject = verificationResults[0]!.subjectRevision;
          if (
            !/^workspace:[a-f0-9]{64}$/.test(compositeSubject) ||
            verificationResults.some((item) => item.subjectRevision !== compositeSubject)
          ) {
            throw new Error("VERIFICATION_SUBJECT_MISMATCH");
          }
        } else {
          const expectedVerificationSubject =
            workspaceChangeSummary && workspaceChangeSummary.diffStat.filesChanged > 0
              ? `workspace:${workspaceChangeSummary.contentRevision}`
              : source?.commitSha;
          if (
            !expectedVerificationSubject ||
            verificationResults.some((item) => item.subjectRevision !== expectedVerificationSubject)
          ) {
            throw new Error("VERIFICATION_SUBJECT_MISMATCH");
          }
        }
      }
      const changed = this.db
        .prepare(
          "UPDATE expert_tasks SET status='succeeded',result=?,repository_url=COALESCE(?,repository_url),repository_branch=COALESCE(?,repository_branch),commit_sha=COALESCE(?,commit_sha),verification_results_json=?,workspace_change_summary_json=?,runtime_session_id=COALESCE(?,runtime_session_id),execution_environment_revision=?,execution_environment_image_ref=?,execution_environment_image_digest=?,execution_environment_identity=?,execution_environment_worker_id=?,lease_until=NULL WHERE task_id=? AND run_id=? AND worker_id=? AND fencing=? AND status='running' AND cancellation_requested=0 AND lease_until>=?",
        )
        .run(
          result,
          source?.repositoryUrl ?? null,
          source?.repositoryBranch ?? null,
          source?.commitSha ?? null,
          JSON.stringify(verificationResults),
          workspaceChangeSummary ? JSON.stringify(workspaceChangeSummary) : null,
          runtimeSessionId,
          executionEnvironment?.revision ?? null,
          executionEnvironment?.imageRef ?? null,
          executionEnvironment?.imageDigest ?? null,
          executionEnvironment?.identity ?? null,
          executionEnvironment ? claim.workerId : null,
          claim.taskId,
          claim.runId,
          claim.workerId,
          claim.fencing,
          now,
        );
      if (changed.changes !== 1) throw new Error("STALE_ATTEMPT");
      this.db.prepare("UPDATE expert_runs SET status='succeeded' WHERE run_id=?").run(claim.runId);
      this.closeActiveRunTurn(claim.runId, "succeeded", now);
      this.event(claim.taskId, claim.runId, "succeeded");
      this.recordCollaborationChildTerminalEvent(claim.taskId, "succeeded", result, now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  renew(claim: Claim, now = Date.now(), leaseMs = 30_000): boolean {
    if (!Number.isFinite(now) || !Number.isFinite(leaseMs) || leaseMs <= 0) {
      throw new Error("INVALID_REQUEST");
    }
    const changed = this.db
      .prepare(
        "UPDATE expert_tasks SET lease_until=? WHERE task_id=? AND run_id=? AND worker_id=? AND fencing=? AND status='running' AND lease_until>=?",
      )
      .run(now + leaseMs, claim.taskId, claim.runId, claim.workerId, claim.fencing, now);
    if (changed.changes !== 1) throw new Error("STALE_ATTEMPT");
    return this.cancellationRequested(claim);
  }

  fail(claim: Claim, reason: string, now = Date.now(), diagnostic?: ExecutorFailureDiagnostic): void {
    if (!reason.trim()) throw new Error("INVALID_REQUEST");
    const safeDiagnostic = diagnostic ? normalizeExecutorFailureDiagnostic(diagnostic, reason) : null;
    if (diagnostic && !safeDiagnostic) throw new Error("INVALID_EXECUTOR_DIAGNOSTIC");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db
        .prepare(
          "SELECT cancellation_requested FROM expert_tasks WHERE task_id=? AND run_id=? AND worker_id=? AND fencing=? AND status='running'",
        )
        .get(claim.taskId, claim.runId, claim.workerId, claim.fencing) as Row | undefined;
      const terminalStatus =
        reason === "TASK_CANCELLED" && Number(current?.cancellation_requested ?? 0) === 1 ? "cancelled" : "failed";
      const changed = this.db
        .prepare(
          "UPDATE expert_tasks SET status=?,result=?,lease_until=NULL WHERE task_id=? AND run_id=? AND worker_id=? AND fencing=? AND status='running' AND lease_until>=?",
        )
        .run(terminalStatus, reason, claim.taskId, claim.runId, claim.workerId, claim.fencing, now);
      if (changed.changes !== 1) throw new Error("STALE_ATTEMPT");
      this.db
        .prepare("UPDATE expert_runs SET status=?,diagnostic_json=? WHERE run_id=?")
        .run(terminalStatus, safeDiagnostic ? JSON.stringify(safeDiagnostic) : null, claim.runId);
      this.closeActiveRunTurn(claim.runId, "failed", now);
      this.event(claim.taskId, claim.runId, terminalStatus);
      this.recordCollaborationChildTerminalEvent(claim.taskId, terminalStatus, reason, now);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  reserveExecutionRef(taskId: string, executionRef: string, expectedReservationRef: string | null): TaskRecord | null {
    const normalizedExecutionRef = executionRef.trim();
    if (!normalizedExecutionRef) throw new Error("INVALID_EXECUTION_REF");
    const expected = expectedReservationRef?.trim() || null;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM expert_tasks WHERE task_id=?").get(taskId) as Row | undefined;
      if (!row) throw new Error("TASK_NOT_FOUND");
      const current = row.execution_reservation_ref == null ? null : String(row.execution_reservation_ref);
      if (current === normalizedExecutionRef) {
        this.db.exec("COMMIT");
        return this.fromRow(row);
      }
      if (current !== expected || (row.status !== "succeeded" && row.status !== "failed")) {
        this.db.exec("COMMIT");
        return null;
      }
      const changed =
        expected === null
          ? this.db
              .prepare(
                "UPDATE expert_tasks SET execution_reservation_ref=? WHERE task_id=? AND execution_reservation_ref IS NULL AND status IN ('succeeded','failed')",
              )
              .run(normalizedExecutionRef, taskId)
          : this.db
              .prepare(
                "UPDATE expert_tasks SET execution_reservation_ref=? WHERE task_id=? AND execution_reservation_ref=? AND status IN ('succeeded','failed')",
              )
              .run(normalizedExecutionRef, taskId, expected);
      if (changed.changes !== 1) {
        this.db.exec("COMMIT");
        return null;
      }
      const updated = this.db.prepare("SELECT * FROM expert_tasks WHERE task_id=?").get(taskId) as Row;
      this.db.exec("COMMIT");
      return this.fromRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  requeueForRetry(
    taskId: string,
    expectedWorkAttemptId: string,
    reason: string,
    now = Date.now(),
    problem?: string,
    executionRef?: string,
    environment?: TaskExecutionEnvironmentOverride,
  ): TaskRecord {
    const workAttemptId = expectedWorkAttemptId.trim();
    if (!workAttemptId || !reason.trim()) throw new Error("INVALID_REQUEST");
    const normalizedProblem = problem?.trim() || null;
    const normalizedExecutionRef = executionRef?.trim() || null;
    const normalizedEnvironment = normalizeTaskExecutionEnvironmentOverride(environment);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM expert_tasks WHERE task_id=?").get(taskId) as Row | undefined;
      if (!row) throw new Error("TASK_NOT_FOUND");
      if (row.work_attempt_id == null || String(row.work_attempt_id) !== workAttemptId) {
        throw new Error("STALE_WORK_ATTEMPT");
      }
      if (row.status !== "failed") throw new Error("TASK_RETRY_NOT_ALLOWED");
      if (
        normalizedEnvironment &&
        row.environment_revision != null &&
        Number(row.environment_revision) > normalizedEnvironment.revision
      ) {
        throw new Error("STALE_EXECUTION_ENVIRONMENT");
      }
      this.db
        .prepare(
          "UPDATE expert_tasks SET status='queued',result=NULL,run_id=NULL,worker_id=NULL,lease_until=NULL,cancellation_requested=0,execution_problem=COALESCE(?,execution_problem),execution_ref=COALESCE(?,execution_ref),execution_reservation_ref=COALESCE(?,execution_reservation_ref),environment_revision=COALESCE(?,environment_revision),environment_image=COALESCE(?,environment_image),environment_image_digest=COALESCE(?,environment_image_digest),environment_identity=COALESCE(?,environment_identity) WHERE task_id=? AND status='failed' AND work_attempt_id=?",
        )
        .run(
          normalizedProblem,
          normalizedExecutionRef,
          normalizedExecutionRef,
          normalizedEnvironment?.revision ?? null,
          normalizedEnvironment?.image ?? null,
          normalizedEnvironment?.imageDigest ?? null,
          normalizedEnvironment?.identity ?? null,
          taskId,
          workAttemptId,
        );
      this.event(taskId, null, "retry_queued");
      const updated = this.db.prepare("SELECT * FROM expert_tasks WHERE task_id=?").get(taskId) as Row;
      this.db.exec("COMMIT");
      return this.fromRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  scheduleContinuation(
    taskId: string,
    expectedRunId: string,
    reason: string,
    now = Date.now(),
    requiredWorkerId?: string,
    problem?: string,
    executionRef?: string,
    environment?: TaskExecutionEnvironmentOverride,
    executionWorkspaceAccess?: TaskWorkspaceAccess,
  ): TaskRecord {
    const runId = expectedRunId.trim();
    if (!runId || !reason.trim()) throw new Error("INVALID_REQUEST");
    const normalizedWorker = requiredWorkerId?.trim() || null;
    const normalizedProblem = problem?.trim() || null;
    const normalizedExecutionRef = executionRef?.trim() || null;
    const normalizedEnvironment = normalizeTaskExecutionEnvironmentOverride(environment);
    if (normalizedWorker && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(normalizedWorker)) {
      throw new Error("INVALID_WORKER");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM expert_tasks WHERE task_id=?").get(taskId) as Row | undefined;
      if (!row) throw new Error("TASK_NOT_FOUND");
      if (row.status !== "succeeded") throw new Error("TASK_CONTINUATION_NOT_ALLOWED");
      if (row.run_id == null || String(row.run_id) !== runId) throw new Error("STALE_RUN");
      if (
        normalizedEnvironment &&
        row.environment_revision != null &&
        Number(row.environment_revision) > normalizedEnvironment.revision
      ) {
        throw new Error("STALE_EXECUTION_ENVIRONMENT");
      }
      const changed = this.db
        .prepare(
          "UPDATE expert_tasks SET status='queued',result=NULL,worker_id=NULL,lease_until=NULL,cancellation_requested=0,continuation_count=continuation_count+1,continuation_reason=?,required_worker_id=?,execution_problem=COALESCE(?,execution_problem),execution_ref=COALESCE(?,execution_ref),execution_reservation_ref=COALESCE(?,execution_reservation_ref),execution_workspace_access=COALESCE(?,execution_workspace_access),environment_revision=COALESCE(?,environment_revision),environment_image=COALESCE(?,environment_image),environment_image_digest=COALESCE(?,environment_image_digest),environment_identity=COALESCE(?,environment_identity) WHERE task_id=? AND status='succeeded' AND run_id=?",
        )
        .run(
          reason.trim().slice(0, 200),
          normalizedWorker,
          normalizedProblem,
          normalizedExecutionRef,
          normalizedExecutionRef,
          executionWorkspaceAccess ?? null,
          normalizedEnvironment?.revision ?? null,
          normalizedEnvironment?.image ?? null,
          normalizedEnvironment?.imageDigest ?? null,
          normalizedEnvironment?.identity ?? null,
          taskId,
          runId,
        );
      if (changed.changes !== 1) throw new Error("TASK_CONTINUATION_NOT_ALLOWED");
      const generation = this.db
        .prepare("SELECT * FROM expert_runtime_session_generations WHERE task_id=? AND retired_at IS NULL")
        .get(taskId) as Row | undefined;
      const observation =
        generation?.observation_run_id === runId && generation.observation_json
          ? (JSON.parse(String(generation.observation_json)) as SessionContextObservation)
          : null;
      // Rotation is permitted only as part of an already-authorized continuation
      // with durable reconstruction context, never from a running or failed turn.
      if (
        generation?.session_id != null &&
        normalizedProblem &&
        this.sessionPolicy &&
        Number(generation.generation) <= this.sessionPolicy.maxRotations &&
        evaluateSessionPressure(observation, this.sessionPolicy) === "high"
      ) {
        this.db
          .prepare(
            "UPDATE expert_runtime_session_generations SET retired_at=? WHERE task_id=? AND generation=? AND retired_at IS NULL",
          )
          .run(now, taskId, Number(generation.generation));
        this.db
          .prepare("INSERT INTO expert_runtime_session_generations(task_id,generation,created_at) VALUES(?,?,?)")
          .run(taskId, Number(generation.generation) + 1, now);
        this.db.prepare("UPDATE expert_tasks SET runtime_session_id=NULL WHERE task_id=?").run(taskId);
        this.event(taskId, runId, "session.rotated");
      }
      this.event(taskId, runId, "continuation_queued");
      const updated = this.db.prepare("SELECT * FROM expert_tasks WHERE task_id=?").get(taskId) as Row;
      this.db.exec("COMMIT");
      return this.fromRow(updated);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Accept a trusted backend's explicit occupancy sample only, with active-claim fencing. */
  recordSessionContextObservation(claim: Claim, observation: SessionContextObservation, now = Date.now()): void {
    const normalized = normalizeSessionObservation(observation);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.assertActiveClaim(claim, now);
      const updated = this.db
        .prepare(
          "UPDATE expert_runtime_session_generations SET observation_json=?,observation_run_id=? WHERE task_id=? AND retired_at IS NULL AND generation=(SELECT session_generation FROM expert_runs WHERE run_id=?)",
        )
        .run(JSON.stringify(normalized), claim.runId, claim.taskId, claim.runId);
      if (updated.changes !== 1) throw new Error("STALE_ATTEMPT");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listRuntimeSessionGenerations(taskId: string, principalId: string, scope: string): RuntimeSessionGeneration[] {
    this.get(taskId, principalId, scope);
    return this.runtimeSessionGenerations(taskId);
  }

  listRuntimeUsageObservations(taskId: string, principalId: string, scope: string) {
    this.get(taskId, principalId, scope);
    return this.runtimeUsageObservations(taskId);
  }

  private runtimeUsageObservations(taskId: string) {
    const rows = this.db
      .prepare(
        "SELECT u.run_id,u.source_sequence,u.usage_json,u.observed_at FROM expert_runtime_usage_observations u JOIN expert_runs r ON r.run_id=u.run_id WHERE r.task_id=? ORDER BY r.rowid,u.source_sequence",
      )
      .all(taskId) as Row[];
    return rows.map((row) => ({
      runId: String(row.run_id),
      sourceSequence: Number(row.source_sequence),
      usage: normalizeSessionUsage(JSON.parse(String(row.usage_json)))!,
      observedAt: Number(row.observed_at),
    }));
  }

  private runtimeSessionGenerations(taskId: string): RuntimeSessionGeneration[] {
    const rows = this.db
      .prepare("SELECT * FROM expert_runtime_session_generations WHERE task_id=? ORDER BY generation")
      .all(taskId) as Row[];
    const runs = this.db
      .prepare("SELECT run_id,session_generation FROM expert_runs WHERE task_id=? ORDER BY rowid")
      .all(taskId) as Row[];
    return rows.map((row) => ({
      generation: Number(row.generation),
      sessionId: row.session_id == null ? null : String(row.session_id),
      status: row.retired_at == null ? "active" : "retired",
      runIds: runs.filter((run) => run.session_generation === row.generation).map((run) => String(run.run_id)),
      createdAt: Number(row.created_at),
      retiredAt: row.retired_at == null ? null : Number(row.retired_at),
      lastContextObservation: row.observation_json
        ? (JSON.parse(String(row.observation_json)) as SessionContextObservation)
        : null,
    }));
  }

  requireWorker(taskId: string, workerId: string): TaskRecord {
    const normalizedWorker = workerId.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(normalizedWorker)) throw new Error("INVALID_WORKER");
    const changed = this.db
      .prepare("UPDATE expert_tasks SET required_worker_id=? WHERE task_id=? AND status='queued'")
      .run(normalizedWorker, taskId);
    if (changed.changes !== 1) throw new Error("TASK_WORKER_AFFINITY_NOT_ALLOWED");
    const row = this.db.prepare("SELECT * FROM expert_tasks WHERE task_id=?").get(taskId) as Row;
    return this.fromRow(row);
  }

  runCount(taskId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM expert_runs WHERE task_id=?").get(taskId) as { n: number };
    return Number(row.n);
  }

  getByIdempotency(principalId: string, scope: string, idempotencyKey: string): TaskRecord | null {
    const key = idempotencyKey.trim();
    if (!principalId.trim() || !scope.trim() || !key) throw new Error("INVALID_REQUEST");
    const row = this.db
      .prepare("SELECT * FROM expert_tasks WHERE principal_id=? AND scope=? AND idempotency_key=?")
      .get(principalId, scope, key) as Row | undefined;
    return row ? this.fromRow(row) : null;
  }

  getWorkspaceKey(taskId: string): string | null {
    const row = this.db.prepare("SELECT workspace_key FROM expert_tasks WHERE task_id = ?").get(taskId) as
      { workspace_key: string | null } | undefined;
    return row?.workspace_key ?? null;
  }

  get(taskId: string, principalId: string, scope: string): TaskRecord {
    const row = this.db
      .prepare("SELECT * FROM expert_tasks WHERE task_id=? AND principal_id=? AND scope=?")
      .get(taskId, principalId, scope) as Row | undefined;
    if (!row) throw new Error("TASK_NOT_FOUND_OR_FORBIDDEN");
    return this.fromRow(row);
  }

  getFeedback(taskId: string, principalId: string, scope: string): ExpertTaskFeedback | null {
    this.get(taskId, principalId, scope);
    const row = this.db
      .prepare("SELECT task_id,disposition,reason,needs_rework,updated_at FROM expert_task_feedback WHERE task_id=?")
      .get(taskId) as Row | undefined;
    return row ? this.feedbackFromRow(row) : null;
  }

  submitFeedback(
    taskId: string,
    principalId: string,
    scope: string,
    input: ExpertTaskFeedbackInput,
    now = Date.now(),
  ): ExpertTaskFeedback {
    if (!["adopted", "partially_adopted", "not_adopted"].includes(input.disposition))
      throw new Error("INVALID_FEEDBACK_DISPOSITION");
    const reason = input.reason?.trim() || null;
    if (reason && reason.length > 4000) throw new Error("INVALID_FEEDBACK_REASON");
    if (input.needsRework !== undefined && typeof input.needsRework !== "boolean")
      throw new Error("INVALID_FEEDBACK_REWORK");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const task = this.db
        .prepare("SELECT status FROM expert_tasks WHERE task_id=? AND principal_id=? AND scope=?")
        .get(taskId, principalId, scope) as { status: string } | undefined;
      if (!task) throw new Error("TASK_NOT_FOUND_OR_FORBIDDEN");
      if (task.status !== "succeeded") throw new Error("TASK_FEEDBACK_NOT_ALLOWED");
      this.db
        .prepare(
          `INSERT INTO expert_task_feedback(task_id,disposition,reason,needs_rework,updated_at)
           VALUES(?,?,?,?,?)
           ON CONFLICT(task_id) DO UPDATE SET disposition=excluded.disposition,reason=excluded.reason,needs_rework=excluded.needs_rework,updated_at=excluded.updated_at`,
        )
        .run(
          taskId,
          input.disposition,
          reason,
          input.needsRework === undefined ? null : input.needsRework ? 1 : 0,
          now,
        );
      const row = this.db
        .prepare("SELECT task_id,disposition,reason,needs_rework,updated_at FROM expert_task_feedback WHERE task_id=?")
        .get(taskId) as Row;
      this.db.exec("COMMIT");
      return this.feedbackFromRow(row);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  cancel(taskId: string, principalId: string, scope: string): TaskRecord {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT status,run_id FROM expert_tasks WHERE task_id=? AND principal_id=? AND scope=?")
        .get(taskId, principalId, scope) as Row | undefined;
      if (!row) throw new Error("TASK_NOT_FOUND_OR_FORBIDDEN");
      if (row.status === "queued") {
        this.db.prepare("UPDATE expert_tasks SET status='cancelled' WHERE task_id=? AND status='queued'").run(taskId);
        this.event(taskId, null, "cancelled");
        this.recordCollaborationChildTerminalEvent(taskId, "cancelled", "Task cancelled");
      } else if (row.status === "running") {
        const changed = this.db
          .prepare(
            "UPDATE expert_tasks SET cancellation_requested=1 WHERE task_id=? AND status='running' AND cancellation_requested=0",
          )
          .run(taskId);
        if (changed.changes === 1)
          this.event(taskId, row.run_id == null ? null : String(row.run_id), "cancellation_requested");
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return this.get(taskId, principalId, scope);
  }

  /** Admin stop: queued tasks become cancelled; running tasks are signalled to their Worker. */
  adminStopTask(taskId: string): "cancelled" | "cancellation_requested" | "already_requested" {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT status,run_id,cancellation_requested FROM expert_tasks WHERE task_id=?")
        .get(taskId) as { status: string; run_id: string | null; cancellation_requested: number } | undefined;
      if (!row) throw new Error("TASK_NOT_FOUND");
      if (row.status !== "queued" && row.status !== "running") throw new Error("TASK_NOT_ACTIVE");
      let outcome: "cancelled" | "cancellation_requested" | "already_requested";
      if (row.status === "queued") {
        this.db.prepare("UPDATE expert_tasks SET status='cancelled' WHERE task_id=?").run(taskId);
        this.event(taskId, null, "cancelled");
        this.recordCollaborationChildTerminalEvent(taskId, "cancelled", "Task cancelled");
        outcome = "cancelled";
      } else if (row.cancellation_requested) {
        outcome = "already_requested";
      } else {
        this.db.prepare("UPDATE expert_tasks SET cancellation_requested=1 WHERE task_id=?").run(taskId);
        this.event(taskId, row.run_id, "cancellation_requested");
        outcome = "cancellation_requested";
      }
      this.db.exec("COMMIT");
      return outcome;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Admin hard-delete: only terminal tasks, including their event/run history. */
  adminDeleteTask(taskId: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT status FROM expert_tasks WHERE task_id=?").get(taskId) as
        { status: string } | undefined;
      if (!row) throw new Error("TASK_NOT_FOUND");
      if (!["succeeded", "failed", "cancelled"].includes(row.status)) throw new Error("TASK_NOT_TERMINAL");
      const activeCollaborations = this.db
        .prepare(
          "SELECT COUNT(*) AS count FROM expert_task_collaborations c JOIN expert_tasks child ON child.task_id=c.child_task_id WHERE c.parent_task_id=? AND child.status IN (?,?)",
        )
        .get(taskId, "queued", "running") as { count: number };
      if (Number(activeCollaborations.count) > 0) throw new Error("TASK_HAS_ACTIVE_COLLABORATION");
      const activeParentCollaborations = this.db
        .prepare(
          "SELECT COUNT(*) AS count FROM expert_task_collaborations c JOIN expert_tasks parent ON parent.task_id=c.parent_task_id WHERE c.child_task_id=? AND parent.status=?",
        )
        .get(taskId, "running") as { count: number };
      if (Number(activeParentCollaborations.count) > 0) throw new Error("TASK_HAS_ACTIVE_COLLABORATION");
      this.db.prepare("DELETE FROM expert_task_collaboration_capabilities WHERE task_id=?").run(taskId);
      this.db
        .prepare("DELETE FROM expert_task_collaborations WHERE parent_task_id=? OR child_task_id=?")
        .run(taskId, taskId);
      this.db.prepare("DELETE FROM expert_task_feedback WHERE task_id=?").run(taskId);
      this.db.prepare("DELETE FROM expert_events WHERE task_id=?").run(taskId);
      this.db
        .prepare(
          "DELETE FROM expert_runtime_usage_observations WHERE run_id IN (SELECT run_id FROM expert_runs WHERE task_id=?)",
        )
        .run(taskId);
      this.db.prepare("DELETE FROM expert_runs WHERE task_id=?").run(taskId);
      this.db.prepare("DELETE FROM expert_runtime_session_generations WHERE task_id=?").run(taskId);
      this.db.prepare("DELETE FROM expert_tasks WHERE task_id=?").run(taskId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  cancellationRequested(claim: Claim): boolean {
    const row = this.db
      .prepare(
        "SELECT cancellation_requested FROM expert_tasks WHERE task_id=? AND run_id=? AND worker_id=? AND fencing=? AND status='running'",
      )
      .get(claim.taskId, claim.runId, claim.workerId, claim.fencing) as Row | undefined;
    if (!row) throw new Error("STALE_ATTEMPT");
    return Number(row.cancellation_requested) === 1;
  }

  getCollaborationContext(token: string, tenantId: string, now = Date.now()): ExpertTaskCollaborationContext {
    if (!/^shc_[A-Za-z0-9_-]{43}$/.test(token) || !tenantId.trim() || !Number.isFinite(now)) {
      throw new Error("COLLABORATION_CONTEXT_INVALID");
    }
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const row = this.db
      .prepare(
        "SELECT t.*, c.run_id AS collaboration_run_id, c.worker_id AS collaboration_worker_id, c.fencing AS collaboration_fencing, c.call_count AS collaboration_call_count FROM expert_task_collaboration_capabilities c JOIN expert_tasks t ON t.task_id=c.task_id WHERE c.token_hash=? AND t.scope=? AND t.status='running' AND t.run_id=c.run_id AND t.worker_id=c.worker_id AND t.fencing=c.fencing AND t.lease_until>=? AND t.cancellation_requested=0 AND t.source_client='work_dag' AND t.execution_kind='agent' AND t.work_item_id IS NOT NULL AND t.work_attempt_id IS NOT NULL AND t.idempotency_key LIKE 'dag:%' AND c.revoked_at IS NULL",
      )
      .get(tokenHash, tenantId, now) as Row | undefined;
    if (!row) throw new Error("COLLABORATION_CONTEXT_INVALID");
    return {
      task: this.fromRow(row),
      principalId: String(row.principal_id),
      scope: String(row.scope),
      workerId: String(row.collaboration_worker_id),
      runId: String(row.collaboration_run_id),
      fencing: Number(row.collaboration_fencing),
      callCount: Number(row.collaboration_call_count),
    };
  }

  getExecutionSubmissionContext(token: string, now = Date.now()): ExpertTaskCollaborationContext {
    if (!/^shc_[A-Za-z0-9_-]{43}$/.test(token) || !Number.isFinite(now)) {
      throw new Error("EXECUTION_CONTEXT_INVALID");
    }
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const row = this.db
      .prepare(
        "SELECT t.*, c.run_id AS collaboration_run_id, c.worker_id AS collaboration_worker_id, c.fencing AS collaboration_fencing, c.call_count AS collaboration_call_count FROM expert_task_collaboration_capabilities c JOIN expert_tasks t ON t.task_id=c.task_id WHERE c.token_hash=? AND t.status='running' AND t.run_id=c.run_id AND t.worker_id=c.worker_id AND t.fencing=c.fencing AND t.lease_until>=? AND t.cancellation_requested=0 AND t.source_client IN ('work_dag','work_dag_review','work_dag_shared_review') AND t.execution_kind IN ('agent','review') AND t.work_item_id IS NOT NULL AND t.work_attempt_id IS NOT NULL AND t.idempotency_key LIKE 'dag:%' AND c.revoked_at IS NULL",
      )
      .get(tokenHash, now) as Row | undefined;
    if (!row) throw new Error("EXECUTION_CONTEXT_INVALID");
    return {
      task: this.fromRow(row),
      principalId: String(row.principal_id),
      scope: String(row.scope),
      workerId: String(row.collaboration_worker_id),
      runId: String(row.collaboration_run_id),
      fencing: Number(row.collaboration_fencing),
      callCount: Number(row.collaboration_call_count),
    };
  }

  recordStructuredSubmission(
    context: ExpertTaskCollaborationContext,
    submission: { kind: "review_result" | "agent_outcome"; payload: Record<string, unknown> },
    now = Date.now(),
  ): TaskStructuredSubmission {
    const record: TaskStructuredSubmission = {
      kind: submission.kind,
      runId: context.runId,
      payload: submission.payload,
      submittedAt: now,
    };
    const serialized = JSON.stringify(record);
    const updated = this.db
      .prepare(
        "UPDATE expert_tasks SET structured_submission_json=?,structured_submission_run_id=?,structured_submission_at=? WHERE task_id=? AND run_id=? AND worker_id=? AND fencing=? AND status='running'",
      )
      .run(serialized, context.runId, now, context.task.taskId, context.runId, context.workerId, context.fencing);
    if (Number(updated.changes) !== 1) throw new Error("STALE_ATTEMPT");
    return record;
  }

  hasProtocolWarning(taskId: string, runId: string | null, code = "AGENT_OUTCOME_PROTOCOL_MISSING"): boolean {
    if (!runId) return false;
    const row = this.db
      .prepare(
        "SELECT 1 FROM expert_events WHERE task_id=? AND run_id=? AND event_type='agent.protocol_warning' AND details=? LIMIT 1",
      )
      .get(taskId, runId, code);
    return Boolean(row);
  }

  reserveCollaborationContext(
    token: string,
    tenantId: string,
    maxCalls = 3,
    now = Date.now(),
  ): ExpertTaskCollaborationContext {
    if (
      !/^shc_[A-Za-z0-9_-]{43}$/.test(token) ||
      !tenantId.trim() ||
      !Number.isSafeInteger(maxCalls) ||
      maxCalls < 1 ||
      maxCalls > 10 ||
      !Number.isFinite(now)
    ) {
      throw new Error("COLLABORATION_CONTEXT_INVALID");
    }
    const tokenHash = createHash("sha256").update(token).digest("hex");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          "SELECT t.*, c.run_id AS collaboration_run_id, c.worker_id AS collaboration_worker_id, c.fencing AS collaboration_fencing, c.call_count AS collaboration_call_count FROM expert_task_collaboration_capabilities c JOIN expert_tasks t ON t.task_id=c.task_id WHERE c.token_hash=? AND t.scope=? AND t.status='running' AND t.run_id=c.run_id AND t.worker_id=c.worker_id AND t.fencing=c.fencing AND t.lease_until>=? AND t.cancellation_requested=0 AND t.source_client='work_dag' AND t.execution_kind='agent' AND t.work_item_id IS NOT NULL AND t.work_attempt_id IS NOT NULL AND t.idempotency_key LIKE 'dag:%' AND c.revoked_at IS NULL",
        )
        .get(tokenHash, tenantId, now) as Row | undefined;
      if (!row) throw new Error("COLLABORATION_CONTEXT_INVALID");
      const callCount = Number(row.collaboration_call_count);
      if (!Number.isSafeInteger(callCount) || callCount >= maxCalls) {
        throw new Error("COLLABORATION_BUDGET_EXCEEDED");
      }
      this.db
        .prepare(
          "UPDATE expert_task_collaboration_capabilities SET call_count=call_count+1 WHERE token_hash=? AND call_count=? AND revoked_at IS NULL",
        )
        .run(tokenHash, callCount);
      const context = {
        task: this.fromRow(row),
        principalId: String(row.principal_id),
        scope: String(row.scope),
        workerId: String(row.collaboration_worker_id),
        runId: String(row.collaboration_run_id),
        fencing: Number(row.collaboration_fencing),
        callCount: callCount + 1,
      };
      this.db.exec("COMMIT");
      return context;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  recordCollaborationLink(input: ExpertTaskCollaborationLinkInput): void {
    const values = [
      input.parentTaskId,
      input.parentRunId,
      input.parentNodeExecutionId,
      input.workItemId,
      input.workAttemptId,
      input.childTaskId,
      input.expertId,
      input.requestDigest,
    ];
    if (
      values.some((value) => !value.trim()) ||
      (input.mode !== "consultation" && input.mode !== "recall") ||
      !/^[a-f0-9]{64}$/.test(input.requestDigest)
    ) {
      throw new Error("INVALID_COLLABORATION_LINK");
    }
    const now = input.now ?? Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare(
          "SELECT child_task_id,mode,expert_id FROM expert_task_collaborations WHERE parent_run_id=? AND request_digest=?",
        )
        .get(input.parentRunId, input.requestDigest) as
        { child_task_id: string; mode: string; expert_id: string } | undefined;
      if (existing) {
        if (
          String(existing.child_task_id) !== input.childTaskId ||
          existing.mode !== input.mode ||
          existing.expert_id !== input.expertId
        ) {
          throw new Error("COLLABORATION_IDEMPOTENCY_CONFLICT");
        }
        this.db.exec("COMMIT");
        return;
      }
      const parent = this.db
        .prepare(
          "SELECT principal_id,scope,work_item_id,work_attempt_id,run_id,worker_id,status,source_client,execution_kind,idempotency_key FROM expert_tasks WHERE task_id=?",
        )
        .get(input.parentTaskId) as Row | undefined;
      const child = this.db
        .prepare(
          "SELECT principal_id,scope,source_client,excluded_worker_id,execution_kind,execution_workspace_access,work_item_id,work_attempt_id,workspace_key,status,result FROM expert_tasks WHERE task_id=?",
        )
        .get(input.childTaskId) as Row | undefined;
      if (
        !parent ||
        !child ||
        parent.status !== "running" ||
        parent.run_id !== input.parentRunId ||
        parent.source_client !== "work_dag" ||
        parent.execution_kind !== "agent" ||
        parent.worker_id == null ||
        !String(parent.idempotency_key).startsWith("dag:") ||
        parent.work_item_id !== input.workItemId ||
        parent.work_attempt_id !== input.workAttemptId ||
        child.principal_id !== parent.principal_id ||
        child.scope !== parent.scope ||
        child.source_client !== "work_dag_collaboration" ||
        child.excluded_worker_id !== parent.worker_id ||
        child.execution_kind !== "agent" ||
        child.execution_workspace_access !== "read-only" ||
        child.work_item_id != null ||
        child.work_attempt_id != null ||
        child.workspace_key != null
      ) {
        throw new Error("COLLABORATION_LINK_BINDING_INVALID");
      }
      this.db
        .prepare(
          "INSERT INTO expert_task_collaborations(collaboration_id,parent_task_id,parent_run_id,parent_node_execution_id,work_item_id,work_attempt_id,child_task_id,mode,expert_id,request_digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          randomUUID(),
          input.parentTaskId,
          input.parentRunId,
          input.parentNodeExecutionId,
          input.workItemId,
          input.workAttemptId,
          input.childTaskId,
          input.mode,
          input.expertId,
          input.requestDigest,
          now,
        );
      const details = JSON.stringify({
        childTaskId: input.childTaskId,
        sourceNodeExecutionId: input.parentNodeExecutionId,
        mode: input.mode,
        expertId: input.expertId,
      });
      this.db
        .prepare("INSERT INTO expert_events(task_id,run_id,event_type,details,created_at) VALUES(?,?,?,?,?)")
        .run(input.parentTaskId, input.parentRunId, "collaboration.requested", details, now);
      if (child.status === "succeeded" || child.status === "failed" || child.status === "cancelled") {
        this.recordCollaborationChildTerminalEvent(input.childTaskId, child.status, String(child.result ?? ""), now);
      }
      this.trimTaskEvents(input.parentTaskId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getCollaborationLinkForChild(childTaskId: string): {
    parentTaskId: string;
    parentRunId: string;
    parentNodeExecutionId: string;
    workItemId: string;
    workAttemptId: string;
    childTaskId: string;
    mode: ExpertTaskCollaborationMode;
    expertId: string;
  } | null {
    const row = this.db
      .prepare(
        "SELECT parent_task_id,parent_run_id,parent_node_execution_id,work_item_id,work_attempt_id,child_task_id,mode,expert_id FROM expert_task_collaborations WHERE child_task_id=?",
      )
      .get(childTaskId) as Row | undefined;
    return row
      ? {
          parentTaskId: String(row.parent_task_id),
          parentRunId: String(row.parent_run_id),
          parentNodeExecutionId: String(row.parent_node_execution_id),
          workItemId: String(row.work_item_id),
          workAttemptId: String(row.work_attempt_id),
          childTaskId: String(row.child_task_id),
          mode: row.mode as ExpertTaskCollaborationMode,
          expertId: String(row.expert_id),
        }
      : null;
  }

  listCollaborationsForWorkItem(workItemId: string): Array<{
    parentTaskId: string;
    parentRunId: string;
    parentNodeExecutionId: string;
    workAttemptId: string;
    childTaskId: string;
    childStatus: TaskStatus;
    mode: ExpertTaskCollaborationMode;
    expertId: string;
    createdAt: number;
  }> {
    return (
      this.db
        .prepare(
          "SELECT c.parent_task_id,c.parent_run_id,c.parent_node_execution_id,c.work_attempt_id,c.child_task_id,c.mode,c.expert_id,c.created_at,t.status AS child_status FROM expert_task_collaborations c JOIN expert_tasks t ON t.task_id=c.child_task_id WHERE c.work_item_id=? ORDER BY c.created_at,c.collaboration_id",
        )
        .all(workItemId) as Row[]
    ).map((row) => ({
      parentTaskId: String(row.parent_task_id),
      parentRunId: String(row.parent_run_id),
      parentNodeExecutionId: String(row.parent_node_execution_id),
      workAttemptId: String(row.work_attempt_id),
      childTaskId: String(row.child_task_id),
      childStatus: row.child_status as TaskStatus,
      mode: row.mode as ExpertTaskCollaborationMode,
      expertId: String(row.expert_id),
      createdAt: Number(row.created_at),
    }));
  }

  close(): void {
    this.db.close();
  }

  /** Admin-only: bounded, parameterized task index with no result-body disclosure. */
  adminTasks(
    query: { limit?: number; offset?: number; status?: string; expertId?: string; workerId?: string; q?: string } = {},
  ) {
    const limit = Number.isFinite(query.limit) ? Math.min(100, Math.max(1, Math.floor(query.limit!))) : 20;
    const offset = Number.isFinite(query.offset) ? Math.min(100000, Math.max(0, Math.floor(query.offset!))) : 0;
    const where: string[] = [];
    const args: string[] = [];
    if (query.status) {
      where.push("status=?");
      args.push(query.status);
    }
    if (query.expertId) {
      where.push("expert_id=?");
      args.push(query.expertId);
    }
    if (query.workerId) {
      where.push("worker_id=?");
      args.push(query.workerId);
    }
    if (query.q) {
      where.push("(task_id LIKE ? OR expert_id LIKE ? OR repository_id LIKE ?)");
      args.push(...Array(3).fill(`%${query.q.slice(0, 100).replace(/[%_]/g, "")}%`));
    }
    const clause = where.length ? " WHERE " + where.join(" AND ") : "";
    const total = Number(
      (this.db.prepare("SELECT count(*) n FROM expert_tasks" + clause).get(...args) as { n: number }).n,
    );
    const rows = this.db
      .prepare(
        `SELECT task_id,principal_id,scope,expert_id,repository_id,selection_mode,status,run_id,worker_id,fencing,repository_url,repository_branch,commit_sha,work_item_id,created_at
         FROM expert_tasks${clause}
         ORDER BY
           CASE
             WHEN work_item_id IS NULL THEN created_at
             ELSE (SELECT MAX(grouped.created_at) FROM expert_tasks grouped WHERE grouped.work_item_id=expert_tasks.work_item_id)
           END DESC,
           COALESCE(work_item_id,task_id),
           created_at DESC,
           rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset);
    return { total, limit, offset, tasks: rows };
  }

  latestRunDiagnostic(taskId: string, principalId: string, scope: string): ExecutorFailureDiagnostic | null {
    this.get(taskId, principalId, scope);
    const row = this.db
      .prepare("SELECT diagnostic_json FROM expert_runs WHERE task_id=? ORDER BY rowid DESC LIMIT 1")
      .get(taskId) as Row | undefined;
    if (!row || row.diagnostic_json == null) return null;
    return normalizeExecutorFailureDiagnostic(JSON.parse(String(row.diagnostic_json)));
  }

  adminTaskDetail(taskId: string, query: { limit?: number; offset?: number } = {}) {
    const limit = Number.isFinite(query.limit) ? Math.min(100, Math.max(1, Math.floor(query.limit!))) : 50;
    const offset = Number.isFinite(query.offset) ? Math.min(1000 - limit, Math.max(0, Math.floor(query.offset!))) : 0;
    const task = this.db
      .prepare(
        "SELECT task_id,principal_id,scope,source_client,source_session_id,problem,expert_id,repository_id,selection_mode,status,result,run_id,worker_id,fencing,repository_url,repository_branch,commit_sha,deployment_id,deployment_config_version,deployment_snapshot_json,created_at,cancellation_requested,work_item_id FROM expert_tasks WHERE task_id=?",
      )
      .get(taskId);
    if (!task) return null;
    const feedbackRow = this.db
      .prepare("SELECT task_id,disposition,reason,needs_rework,updated_at FROM expert_task_feedback WHERE task_id=?")
      .get(taskId) as Row | undefined;
    const runRows = this.db
      .prepare(
        "SELECT run_id,task_id,worker_id,fencing,status,problem,diagnostic_json,session_generation FROM expert_runs WHERE task_id=? ORDER BY rowid",
      )
      .all(taskId) as Row[];
    const runs = runRows.map((row) => ({
      run_id: row.run_id,
      task_id: row.task_id,
      worker_id: row.worker_id,
      fencing: row.fencing,
      status: row.status,
      problem: row.problem,
      session_generation: row.session_generation,
      diagnostic:
        row.diagnostic_json == null
          ? null
          : normalizeExecutorFailureDiagnostic(JSON.parse(String(row.diagnostic_json))),
    }));
    const total = Number(
      (this.db.prepare("SELECT count(*) AS n FROM expert_events WHERE task_id=?").get(taskId) as { n: number }).n,
    );
    const events = this.db
      .prepare(
        "SELECT event_id,task_id,run_id,event_type,details,created_at,tool_code,count FROM expert_events WHERE task_id=? ORDER BY event_id DESC LIMIT ? OFFSET ?",
      )
      .all(taskId, limit, offset);
    return {
      task,
      feedback: feedbackRow ? this.feedbackFromRow(feedbackRow) : null,
      runs,
      runtimeSessionGenerations: this.runtimeSessionGenerations(taskId),
      runtimeUsage: this.runtimeUsageObservations(taskId),
      events,
      eventsPage: { total, limit, offset, hasNewer: offset > 0, hasOlder: offset + events.length < total },
    };
  }

  adminFeedbackMetrics() {
    const rows = this.db
      .prepare(
        `SELECT t.expert_id,t.deployment_id,t.deployment_config_version,
          COUNT(*) AS successful,
          SUM(CASE WHEN f.task_id IS NOT NULL THEN 1 ELSE 0 END) AS reviewed,
          SUM(CASE WHEN f.task_id IS NULL THEN 1 ELSE 0 END) AS unreviewed,
          SUM(CASE WHEN f.disposition='adopted' THEN 1 ELSE 0 END) AS adopted,
          SUM(CASE WHEN f.disposition='partially_adopted' THEN 1 ELSE 0 END) AS partially_adopted,
          SUM(CASE WHEN f.disposition='not_adopted' THEN 1 ELSE 0 END) AS not_adopted,
          SUM(CASE WHEN f.needs_rework=1 THEN 1 ELSE 0 END) AS rework
         FROM expert_tasks t LEFT JOIN expert_task_feedback f ON f.task_id=t.task_id
         WHERE t.status='succeeded'
         GROUP BY t.expert_id,t.deployment_id,t.deployment_config_version
         ORDER BY t.expert_id,t.deployment_id,t.deployment_config_version`,
      )
      .all() as Row[];
    return rows.map((row) => {
      const reviewed = Number(row.reviewed ?? 0);
      const adopted = Number(row.adopted ?? 0);
      const partiallyAdopted = Number(row.partially_adopted ?? 0);
      return {
        expertId: String(row.expert_id ?? "legacy"),
        deploymentId: row.deployment_id == null ? "unknown" : String(row.deployment_id),
        deploymentConfigVersion:
          row.deployment_config_version == null ? "unknown" : Number(row.deployment_config_version),
        successful: Number(row.successful ?? 0),
        reviewed,
        unreviewed: Number(row.unreviewed ?? 0),
        adopted,
        partiallyAdopted,
        notAdopted: Number(row.not_adopted ?? 0),
        rework: Number(row.rework ?? 0),
        adoptionRate: reviewed === 0 ? null : (adopted + partiallyAdopted) / reviewed,
      };
    });
  }

  /** Existing status contract plus concise observed activity and session queue reason. */
  getStatusWithActivity(taskId: string, principalId: string, scope: string) {
    const task = this.get(taskId, principalId, scope);
    const last = this.db
      .prepare(`SELECT event_type,created_at FROM expert_events WHERE task_id=? ORDER BY event_id DESC LIMIT 1`)
      .get(taskId) as { event_type: string; created_at: number } | undefined;
    const current = this.db
      .prepare(
        `SELECT run_id,rowid,expert_id,source_client,source_session_id,principal_id,scope FROM expert_tasks WHERE task_id=?`,
      )
      .get(taskId) as Row;
    let queueReason: "session_predecessor" | "unknown" | null = null;
    if (task.status === "queued") {
      const earlier = this.db
        .prepare(
          `SELECT 1 FROM expert_tasks WHERE rowid<? AND scope=? AND principal_id=?
        AND expert_id=? AND source_client=? AND source_session_id=?
        AND status IN ('queued','running') LIMIT 1`,
        )
        .get(
          Number(current.rowid),
          String(current.scope),
          String(current.principal_id),
          String(current.expert_id),
          current.source_client == null ? null : String(current.source_client),
          current.source_session_id == null ? null : String(current.source_session_id),
        );
      queueReason = earlier && current.source_session_id ? "session_predecessor" : "unknown";
    }
    return {
      ...task,
      currentRunId: current.run_id ?? null,
      lastStage: last?.event_type ?? null,
      lastActivityAt: last?.created_at ?? null,
      queueReason,
    };
  }

  /** Authenticated owner-scoped, monotonic event cursor. */
  ownerEvents(taskId: string, principalId: string, scope: string, afterEventId = 0, limit = 50) {
    if (
      !Number.isSafeInteger(afterEventId) ||
      afterEventId < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new Error("INVALID_EVENT_CURSOR");
    const task = this.get(taskId, principalId, scope);
    const rows = this.db
      .prepare(
        `SELECT event_id,run_id,event_type,details,tool_code,count,created_at
      FROM expert_events WHERE task_id=? AND event_id>? ORDER BY event_id LIMIT ?`,
      )
      .all(taskId, afterEventId, limit + 1) as Row[];
    const selected = rows.slice(0, limit);
    return {
      taskId,
      status: task.status,
      terminal: ["succeeded", "failed", "cancelled"].includes(task.status),
      currentRunId: ((this.db.prepare("SELECT run_id FROM expert_tasks WHERE task_id=?").get(taskId) as Row | undefined)
        ?.run_id ?? null) as string | null,
      events: selected.map((row) => ({
        eventId: Number(row.event_id),
        runId: row.run_id == null ? null : String(row.run_id),
        type: String(row.event_type),
        details: row.details == null ? "" : String(row.details),
        tool: row.tool_code == null ? null : String(row.tool_code),
        count: row.count == null ? null : Number(row.count),
        timestampMs: Number(row.created_at),
      })),
      nextEventId: selected.length ? Number(selected[selected.length - 1]!.event_id) : afterEventId,
      hasMore: rows.length > limit,
    };
  }

  /** Authenticated owner-scoped activity stream across every ExpertTask linked to one WorkItem. */
  ownerWorkEvents(workItemId: string, principalId: string, scope: string, afterEventId = 0, limit = 50) {
    const work = workItemId.trim();
    if (
      !work ||
      !Number.isSafeInteger(afterEventId) ||
      afterEventId < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw new Error("INVALID_EVENT_CURSOR");
    const rows = this.db
      .prepare(
        `SELECT e.event_id,e.task_id,e.run_id,e.event_type,e.details,e.tool_code,e.count,e.created_at
         FROM expert_events AS e
         INNER JOIN expert_tasks AS t ON t.task_id=e.task_id
         WHERE t.work_item_id=? AND t.principal_id=? AND t.scope=? AND e.event_id>?
         ORDER BY e.event_id LIMIT ?`,
      )
      .all(work, principalId, scope, afterEventId, limit + 1) as Row[];
    const selected = rows.slice(0, limit);
    return {
      events: selected.map((row) => ({
        eventId: Number(row.event_id),
        taskId: String(row.task_id),
        runId: row.run_id == null ? null : String(row.run_id),
        type: String(row.event_type),
        details: row.details == null ? "" : String(row.details),
        tool: row.tool_code == null ? null : String(row.tool_code),
        count: row.count == null ? null : Number(row.count),
        timestampMs: Number(row.created_at),
      })),
      nextEventId: selected.length ? Number(selected[selected.length - 1]!.event_id) : afterEventId,
      hasMore: rows.length > limit,
    };
  }

  listByWorkAttempt(workAttemptId: string, principalId: string, scope: string): TaskRecord[] {
    const attempt = workAttemptId.trim();
    if (!attempt) throw new Error("INVALID_WORK_ATTEMPT");
    return (
      this.db
        .prepare("SELECT * FROM expert_tasks WHERE work_attempt_id=? AND principal_id=? AND scope=? ORDER BY rowid")
        .all(attempt, principalId, scope) as Row[]
    ).map((row) => this.fromRow(row));
  }

  reservedAgentTurnsForWorkAttempt(workAttemptId: string, principalId: string, scope: string): number {
    return this.listByWorkAttempt(workAttemptId, principalId, scope)
      .filter((task) => task.executionKind === "agent")
      .reduce((total, task) => {
        const observedTurns = this.listRunTurns(task.taskId, principalId, scope).length;
        const scheduledTurns = task.continuationCount + 1;
        const queuedRetryReservation = task.status === "queued" && observedTurns >= scheduledTurns ? 1 : 0;
        return total + Math.max(scheduledTurns, observedTurns + queuedRetryReservation);
      }, 0);
  }

  listRunTurns(taskId: string, principalId: string, scope: string): TaskRunTurnRecord[] {
    this.get(taskId, principalId, scope);
    return (
      this.db
        .prepare(
          "SELECT task_id,run_id,turn_index,status,start_sequence,finish_sequence,started_at,finished_at FROM expert_run_turns WHERE task_id=? ORDER BY rowid",
        )
        .all(taskId) as Row[]
    ).map((row) => ({
      taskId: String(row.task_id),
      runId: String(row.run_id),
      turnIndex: Number(row.turn_index),
      status: String(row.status) as TaskRunTurnRecord["status"],
      startSequence: row.start_sequence == null ? null : Number(row.start_sequence),
      finishSequence: row.finish_sequence == null ? null : Number(row.finish_sequence),
      startedAt: Number(row.started_at),
      finishedAt: row.finished_at == null ? null : Number(row.finished_at),
    }));
  }

  private updateRunTurnFromActivity(claim: Claim, stage: string, sourceSequence: number, now: number): void {
    if (stage === "model.started") {
      const active = this.db
        .prepare("SELECT 1 FROM expert_run_turns WHERE run_id=? AND status='running' LIMIT 1")
        .get(claim.runId);
      if (active) return;
      const next = this.db
        .prepare("SELECT COALESCE(MAX(turn_index),0)+1 AS n FROM expert_run_turns WHERE run_id=?")
        .get(claim.runId) as { n: number };
      this.db
        .prepare(
          "INSERT INTO expert_run_turns(run_id,task_id,turn_index,status,start_sequence,started_at) VALUES(?,?,?,'running',?,?)",
        )
        .run(claim.runId, claim.taskId, Number(next.n), sourceSequence, now);
      return;
    }
    if (stage === "model.completed" || stage === "model.failed") {
      this.db
        .prepare(
          "UPDATE expert_run_turns SET status=?,finish_sequence=?,finished_at=? WHERE run_id=? AND status='running'",
        )
        .run(stage === "model.completed" ? "succeeded" : "failed", sourceSequence, now, claim.runId);
    }
  }

  private closeActiveRunTurn(runId: string, status: "succeeded" | "failed", now: number): void {
    this.db
      .prepare(
        "UPDATE expert_run_turns SET status=?,finished_at=COALESCE(finished_at,?) WHERE run_id=? AND status='running'",
      )
      .run(status, now, runId);
  }

  /** Best-effort bounded activity recording; legacy lifecycle stages remain unchanged. */
  recordActivity(
    claim: Claim,
    stage: string,
    sourceSequence: number,
    toolCode = "",
    count = 0,
    now = Date.now(),
    details = "",
  ): void {
    const safeDetails =
      stage === "model.output"
        ? sanitizeModelOutputPreview(details)
        : stage === "model.failed"
          ? details.trim()
          : stage === "model.usage"
            ? (() => {
                try {
                  const value = normalizeSessionUsage(JSON.parse(details));
                  return value ? JSON.stringify(value) : "";
                } catch {
                  return "";
                }
              })()
            : "";
    if (
      !(
        [
          "model.started",
          "model.active",
          "model.output",
          "model.completed",
          "model.usage",
          "model.failed",
          "tool.activity",
        ] as string[]
      ).includes(stage) ||
      !Number.isSafeInteger(sourceSequence) ||
      sourceSequence < 1 ||
      !["", "Read", "Glob", "Grep", "other"].includes(toolCode) ||
      !Number.isInteger(count) ||
      count < 0 ||
      count > 100 ||
      (stage === "tool.activity" ? !toolCode || count < 1 : toolCode !== "" || count !== 0) ||
      (stage === "model.output"
        ? !safeDetails || safeDetails.length > 1600
        : stage === "model.failed"
          ? safeDetails !== "" && !/^[A-Z][A-Z0-9_]{0,79}$/.test(safeDetails)
          : stage === "model.usage"
            ? !safeDetails
            : details !== "")
    )
      throw new Error("INVALID_ACTIVITY_EVENT");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          `SELECT 1 FROM expert_tasks WHERE task_id=? AND run_id=? AND worker_id=?
        AND fencing=? AND status='running' AND lease_until>=?`,
        )
        .get(claim.taskId, claim.runId, claim.workerId, claim.fencing, now);
      if (!row) throw new Error("STALE_ATTEMPT");
      if (stage === "model.usage") {
        const priorUsage = this.db
          .prepare("SELECT usage_json FROM expert_runtime_usage_observations WHERE run_id=? AND source_sequence=?")
          .get(claim.runId, sourceSequence) as Row | undefined;
        if (priorUsage && priorUsage.usage_json !== safeDetails) throw new Error("PROGRESS_SEQUENCE_CONFLICT");
        // Keep the newest observed usage samples per run (tail-keep) so long
        // runs never freeze at sample 150.
        if (!priorUsage) {
          this.db
            .prepare(
              "INSERT INTO expert_runtime_usage_observations(run_id,source_sequence,usage_json,observed_at) VALUES(?,?,?,?)",
            )
            .run(claim.runId, sourceSequence, safeDetails, now);
          const count = this.db
            .prepare("SELECT COUNT(*) AS n FROM expert_runtime_usage_observations WHERE run_id=?")
            .get(claim.runId) as { n: number };
          if (count.n > 1_000) {
            this.db
              .prepare(
                `DELETE FROM expert_runtime_usage_observations
                 WHERE run_id=? AND source_sequence IN (
                   SELECT source_sequence FROM expert_runtime_usage_observations
                   WHERE run_id=? ORDER BY source_sequence ASC LIMIT ?
                 )`,
              )
              .run(claim.runId, claim.runId, count.n - 1_000);
          }
        }
      }
      const prior = this.db
        .prepare(`SELECT event_type,details,tool_code,count FROM expert_events WHERE run_id=? AND source_sequence=?`)
        .get(claim.runId, sourceSequence) as Row | undefined;
      if (prior) {
        if (
          prior.event_type !== stage ||
          String(prior.details ?? "") !== safeDetails ||
          (prior.tool_code ?? "") !== toolCode ||
          Number(prior.count ?? 0) !== count
        )
          throw new Error("PROGRESS_SEQUENCE_CONFLICT");
      } else {
        this.db
          .prepare(
            `INSERT INTO expert_events(task_id,run_id,event_type,details,source_sequence,tool_code,count,created_at)
          VALUES(?,?,?,?,?,?,?,?)`,
          )
          .run(claim.taskId, claim.runId, stage, safeDetails, sourceSequence, toolCode || null, count || null, now);
        const used = this.db
          .prepare(`SELECT count(*) AS n FROM expert_events WHERE run_id=? AND source_sequence IS NOT NULL`)
          .get(claim.runId) as { n: number };
        if (used.n > 1_000) {
          this.db
            .prepare(
              `DELETE FROM expert_events
               WHERE event_id IN (
                 SELECT event_id FROM expert_events
                 WHERE run_id=? AND source_sequence IS NOT NULL
                 ORDER BY event_id ASC LIMIT ?
               )`,
            )
            .run(claim.runId, used.n - 1_000);
        }
        this.updateRunTurnFromActivity(claim, stage, sourceSequence, now);
        this.trimTaskEvents(claim.taskId);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  assertActiveClaim(claim: Claim, now = Date.now()): void {
    const row = this.db
      .prepare(
        "SELECT 1 FROM expert_tasks WHERE task_id=? AND run_id=? AND worker_id=? AND fencing=? AND status='running' AND lease_until>=?",
      )
      .get(claim.taskId, claim.runId, claim.workerId, claim.fencing, now);
    if (!row) throw new Error("STALE_ATTEMPT");
  }

  /**
   * Read a bounded, sanitized progress view for the current task run.
   * Event details and model text are intentionally excluded.
   */
  getProgressObservation(
    taskId: string,
    principalId: string,
    scope: string,
  ): {
    status: TaskStatus;
    runId: string | null;
    leaseUntil: number | null;
    cancellationRequested: boolean;
    workItemId: string | null;
    workAttemptId: string | null;
    events: Array<{ type: string; timestampMs: number }>;
  } {
    const row = this.db
      .prepare(
        `SELECT status,run_id,lease_until,cancellation_requested,work_item_id,work_attempt_id
       FROM expert_tasks WHERE task_id=? AND principal_id=? AND scope=?`,
      )
      .get(taskId, principalId, scope) as Row | undefined;
    if (!row) throw new Error("TASK_NOT_FOUND_OR_FORBIDDEN");
    const runId = row.run_id == null ? null : String(row.run_id);
    const events =
      runId === null
        ? []
        : (
            this.db
              .prepare(
                `SELECT event_type,created_at FROM expert_events
       WHERE task_id=? AND run_id=? ORDER BY event_id DESC LIMIT 150`,
              )
              .all(taskId, runId) as Row[]
          )
            .reverse()
            .map((event) => ({
              type: String(event.event_type),
              timestampMs: Number(event.created_at),
            }));
    return {
      status: row.status as TaskStatus,
      runId,
      leaseUntil: row.lease_until == null ? null : Number(row.lease_until),
      cancellationRequested: Number(row.cancellation_requested ?? 0) === 1,
      workItemId: row.work_item_id == null ? null : String(row.work_item_id),
      workAttemptId: row.work_attempt_id == null ? null : String(row.work_attempt_id),
      events,
    };
  }

  hasMultiRepositoryTaskForWorkspace(workspaceKey: string): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM expert_tasks WHERE workspace_key=? AND schema_version=3 AND status IN ('queued','running') LIMIT 1`,
        )
        .get(workspaceKey),
    );
  }

  getActiveClaimTask(claim: Claim, now = Date.now()): TaskRecord {
    const row = this.db
      .prepare(
        "SELECT * FROM expert_tasks WHERE task_id=? AND run_id=? AND worker_id=? AND fencing=? AND status='running' AND lease_until>=?",
      )
      .get(claim.taskId, claim.runId, claim.workerId, claim.fencing, now) as Row | undefined;
    if (!row) throw new Error("STALE_ATTEMPT");
    return this.fromRow(row);
  }

  /** Accept stage metadata only for the active claimed attempt; no raw model output. */
  recordStage(claim: Claim, stage: string, details = "", now = Date.now()) {
    // Accept only structured stage names and bounded diagnostics. Never persist raw provider logs.
    if (
      !/^(repository|container|codex|claude|execution)\.(started|completed|failed)$/.test(stage) &&
      stage !== "model.retry" &&
      stage !== "agent.protocol_warning"
    )
      throw new Error("INVALID_STAGE_EVENT");
    let safeDetails = details;
    if (stage === "model.retry") {
      if (!details) throw new Error("INVALID_STAGE_EVENT");
      let parsed: ExecutorFailureDiagnostic | null = null;
      try {
        parsed = normalizeExecutorFailureDiagnostic(JSON.parse(details));
      } catch {
        parsed = null;
      }
      if (
        !parsed ||
        parsed.retryable !== true ||
        parsed.retryAttempt === undefined ||
        parsed.maxAttempts === undefined ||
        parsed.retryAttempt >= parsed.maxAttempts
      )
        throw new Error("INVALID_STAGE_EVENT");
      safeDetails = JSON.stringify(parsed);
    } else if (stage === "agent.protocol_warning") {
      if (details !== "AGENT_OUTCOME_PROTOCOL_MISSING") throw new Error("INVALID_STAGE_EVENT");
    } else if (details !== "" && !/^[A-Z][A-Z0-9_]{0,79}$/.test(details)) {
      throw new Error("INVALID_STAGE_EVENT");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          "SELECT 1 FROM expert_tasks WHERE task_id=? AND run_id=? AND worker_id=? AND fencing=? AND status='running' AND lease_until>=?",
        )
        .get(claim.taskId, claim.runId, claim.workerId, claim.fencing, now);
      if (!row) throw new Error("STALE_ATTEMPT");
      const count = Number(
        (
          this.db
            .prepare("SELECT count(*) n FROM expert_events WHERE task_id=? AND run_id=?")
            .get(claim.taskId, claim.runId) as { n: number }
        ).n,
      );
      if (count >= 200) throw new Error("EVENT_LIMIT_REACHED");
      this.db
        .prepare("INSERT INTO expert_events(task_id,run_id,event_type,details,created_at) VALUES(?,?,?,?,?)")
        .run(claim.taskId, claim.runId, stage, safeDetails, now);
      this.trimTaskEvents(claim.taskId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private ensureEventColumn(name: string, definition: string): void {
    const columns = this.db.prepare("PRAGMA table_info(expert_events)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === name))
      this.db.exec(`ALTER TABLE expert_events ADD COLUMN ${name} ${definition}`);
  }

  private ensureTaskColumn(name: string, definition: string): void {
    const columns = this.db.prepare("PRAGMA table_info(expert_tasks)").all() as Array<{ name: string }>;
    if (columns.some((column) => column.name === name)) return;
    this.db.exec(`ALTER TABLE expert_tasks ADD COLUMN ${name} ${definition}`);
  }

  private dropTaskColumnIfExists(name: string): void {
    const columns = this.db.prepare("PRAGMA table_info(expert_tasks)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === name)) return;
    this.db.exec(`ALTER TABLE expert_tasks DROP COLUMN ${name}`);
  }

  private ensureRunColumn(name: string, definition: string): void {
    const columns = this.db.prepare("PRAGMA table_info(expert_runs)").all() as Array<{ name: string }>;
    if (columns.some((column) => column.name === name)) return;
    this.db.exec(`ALTER TABLE expert_runs ADD COLUMN ${name} ${definition}`);
  }

  private trimTaskEvents(taskId: string): void {
    this.db
      .prepare(
        `DELETE FROM expert_events WHERE task_id=? AND event_id NOT IN (
      SELECT event_id FROM expert_events WHERE task_id=? ORDER BY event_id DESC LIMIT 1000
    )`,
      )
      .run(taskId, taskId);
  }

  private recordCollaborationChildTerminalEvent(
    childTaskId: string,
    status: "succeeded" | "failed" | "cancelled",
    result: string,
    now = Date.now(),
  ): void {
    const link = this.db
      .prepare(
        "SELECT parent_task_id,parent_run_id,child_task_id,mode,expert_id FROM expert_task_collaborations WHERE child_task_id=?",
      )
      .get(childTaskId) as Row | undefined;
    if (!link) return;
    const details = JSON.stringify({
      childTaskId: String(link.child_task_id),
      mode: String(link.mode),
      expertId: String(link.expert_id),
      status,
      advisoryOnly: true,
      summary: sanitizeModelOutputPreview(result).slice(0, 1000),
    });
    this.db
      .prepare("INSERT INTO expert_events(task_id,run_id,event_type,details,created_at) VALUES(?,?,?,?,?)")
      .run(String(link.parent_task_id), String(link.parent_run_id), "collaboration.completed", details, now);
    this.trimTaskEvents(String(link.parent_task_id));
  }

  private event(taskId: string, runId: string | null, kind: string): void {
    this.db
      .prepare("INSERT INTO expert_events(task_id,run_id,event_type,created_at) VALUES(?,?,?,?)")
      .run(taskId, runId, kind, Date.now());
    this.trimTaskEvents(taskId);
  }

  private feedbackFromRow(row: Row): ExpertTaskFeedback {
    return {
      taskId: String(row.task_id),
      disposition: row.disposition as ExpertTaskFeedbackDisposition,
      reason: row.reason == null ? null : String(row.reason),
      needsRework: row.needs_rework == null ? null : Number(row.needs_rework) === 1,
      updatedAt: Number(row.updated_at),
    };
  }

  private fromRow(row: Row): TaskRecord {
    return {
      taskId: String(row.task_id),
      idempotencyKey: String(row.idempotency_key),
      status: row.status as TaskStatus,
      result: row.result == null ? null : String(row.result),
      expertId: String(row.expert_id ?? "legacy"),
      repositoryId: row.repository_id == null ? null : String(row.repository_id),
      selectionMode: (row.selection_mode ?? "explicit") as "explicit" | "auto",
      schemaVersion: Number(row.schema_version ?? 1),
      executionKind: (row.execution_kind ?? "agent") as TaskExecutionKind,
      executionWorkspaceAccess:
        row.execution_workspace_access == null ? null : (String(row.execution_workspace_access) as TaskWorkspaceAccess),
      ...(row.deployment_id
        ? {
            deploymentId: String(row.deployment_id),
            ...(row.deployment_config_version != null
              ? { deploymentConfigVersion: Number(row.deployment_config_version) }
              : {}),
            deploymentSnapshot: row.deployment_snapshot_json
              ? (JSON.parse(String(row.deployment_snapshot_json)) as DeploymentTaskSnapshot)
              : null,
          }
        : {}),
      sourceSessionId: row.source_session_id == null ? null : String(row.source_session_id),
      sourceClient: row.source_client == null ? null : String(row.source_client),
      sourceRequestId: row.source_request_id == null ? null : String(row.source_request_id),
      repositoryUrl: row.repository_url == null ? null : String(row.repository_url),
      repositoryBranch: row.repository_branch == null ? null : String(row.repository_branch),
      commitSha: row.commit_sha == null ? null : String(row.commit_sha),
      cancellationRequested: Number(row.cancellation_requested ?? 0) === 1,
      workItemId: row.work_item_id == null ? null : String(row.work_item_id),
      workAttemptId: row.work_attempt_id == null ? null : String(row.work_attempt_id),
      workspaceKey: row.workspace_key == null ? null : String(row.workspace_key),
      workspacePermissionModel:
        row.workspace_permission_model == null
          ? null
          : (String(row.workspace_permission_model) as TaskWorkspacePermissionModel),
      workspaceOwnerUid: row.workspace_owner_uid == null ? null : Number(row.workspace_owner_uid),
      workspaceOwnerGid: row.workspace_owner_gid == null ? null : Number(row.workspace_owner_gid),
      environmentRevision: row.environment_revision == null ? null : Number(row.environment_revision),
      environmentImage: row.environment_image == null ? null : String(row.environment_image),
      environmentImageDigest: row.environment_image_digest == null ? null : String(row.environment_image_digest),
      environmentIdentity: row.environment_identity == null ? null : String(row.environment_identity),
      executionEnvironment:
        row.execution_environment_revision == null ||
        row.execution_environment_image_ref == null ||
        row.execution_environment_image_digest == null ||
        row.execution_environment_identity == null ||
        row.execution_environment_worker_id == null
          ? null
          : {
              revision: Number(row.execution_environment_revision),
              imageRef: String(row.execution_environment_image_ref),
              imageDigest: String(row.execution_environment_image_digest),
              identity: String(row.execution_environment_identity),
              workerId: String(row.execution_environment_worker_id),
            },
      validationSnapshot: normalizeVerificationPolicy(
        row.validation_snapshot_json ? JSON.parse(String(row.validation_snapshot_json)) : [],
        { allowInternalTargetCommand: true },
      ),
      verificationResults: normalizeVerificationEvidenceResults(
        row.verification_results_json ? JSON.parse(String(row.verification_results_json)) : [],
      ),
      workspaceChangeSummary: row.workspace_change_summary_json
        ? normalizeWorkspaceChangeSummary(JSON.parse(String(row.workspace_change_summary_json)))
        : null,
      requiredWorkerId: row.required_worker_id == null ? null : String(row.required_worker_id),
      excludedWorkerId: row.excluded_worker_id == null ? null : String(row.excluded_worker_id),
      continuationCount: Number(row.continuation_count ?? 0),
      continuationReason: row.continuation_reason == null ? null : String(row.continuation_reason),
      executionRef: row.execution_ref == null ? null : String(row.execution_ref),
      executionReservationRef: row.execution_reservation_ref == null ? null : String(row.execution_reservation_ref),
      runtimeSessionId: row.runtime_session_id == null ? null : String(row.runtime_session_id),
      runId: row.run_id == null ? null : String(row.run_id),
      structuredSubmission:
        row.structured_submission_json == null
          ? null
          : (JSON.parse(String(row.structured_submission_json)) as TaskStructuredSubmission),
    };
  }
}

function parseSourceMetadata(
  result: string,
): { repositoryUrl: string; repositoryBranch: string; commitSha: string } | null {
  const match = result.match(
    /^Source repository: (https?:\/\/[^\s]+)\r?\nBranch: ([^\r\n]+)\r?\nCommit: ([a-f0-9]{40})\r?\n/m,
  );
  if (!match) return null;
  return { repositoryUrl: match[1]!, repositoryBranch: match[2]!, commitSha: match[3]! };
}
