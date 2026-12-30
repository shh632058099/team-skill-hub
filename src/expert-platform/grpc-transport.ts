import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { existsSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Claim, DeploymentTaskSnapshot, ExpertTaskStore, TaskWorkspacePermissionModel } from "./task-store.js";
import { normalizeExecutorFailureDiagnostic, type ExecutorFailureDiagnostic } from "./executor-diagnostic.js";
import type { PersistentWorkerRegistry } from "./persistent-worker-registry.js";
import type { ExpertStore } from "./expert-store.js";
import type { WorkOrchestrationStore } from "./work-orchestration-store.js";
import type { SshTargetCapabilitySummary } from "./ssh-target-config.js";
import type {
  PublicationOperationLease,
  PublicationOperationResult,
  WorkPublicationStore,
} from "./work-publication-store.js";
import type {
  ChangeRequestOperationLease,
  ChangeRequestOperationResult,
  WorkChangeRequestStore,
} from "./work-change-request-store.js";
import {
  normalizeExecutionEnvironmentBinding,
  normalizeVerificationEvidenceResults,
  normalizeVerificationPolicy,
  type ExecutionEnvironmentBinding,
  type VerificationEvidenceResult,
} from "./verification-policy.js";
import { normalizeWorkspaceChangeSummary, type WorkspaceChangeSummary } from "./workspace-change-summary.js";
import type { WorkspaceRepositoryBaseInfo } from "./execution-backend.js";
import type {
  WorkspaceRecoveryArtifactRef,
  WorkspaceRecoveryArtifactStore,
} from "./workspace-recovery-artifact-store.js";
import type { WorkspaceRestoreRecordStore } from "./workspace-restore-record-store.js";
import { WorkspaceRecoveryUpload } from "./workspace-recovery-upload.js";
import { decodeWorkspaceRecoveryArtifactUpload } from "./workspace-recovery-upload-codec.js";

interface RegisterWorkerRequest {
  worker_id: string;
  capabilities: string[];
  proposed_credential: string;
}
interface RegisterWorkerResponse {
  status: string;
  credential?: string;
}
interface ClaimTaskRequest {
  worker_id: string;
  capability: string;
  expert_id: string;
  supported_backend?: string;
  supported_runtime_profiles?: string[];
  supported_workspace_permission_models?: string[];
  supported_target_refs?: string[];
  supported_task_schema_versions?: number[];
  supported_targets_json?: string;
}
interface SyncTargetCapabilitiesRequest {
  worker_id: string;
  targets_json: string;
  supported_backend?: string;
  supported_runtime_profiles?: string[];
}
interface RenewOperationLeaseRequest {
  worker_id: string;
  operation_kind: string;
  operation_id: string;
  operation_fencing: string;
  target_ref?: string;
  target_fencing?: string;
  scope?: string;
  run_id?: string;
}
interface RenewOperationLeaseResponse {
  cancellation_requested: boolean;
  operation_lease_until: string;
  target_lease_until: string;
}
interface UploadWorkspaceRecoveryArtifactRequest {
  worker_id: string;
  upload_id: string;
  sequence: string;
  chunk_bytes: Buffer;
  final_chunk: boolean;
  manifest_digest: string;
  total_bytes: string;
}
interface UploadWorkspaceRecoveryArtifactResponse {
  artifact_id: string;
  manifest_digest: string;
  created_at: string;
  byte_length: string;
  version: number;
}
interface FreezeWorkspaceBaseRequest {
  worker_id: string;
  workspace_key: string;
  run_id: string;
  fencing: string;
  target_ref?: string;
  target_fencing?: string;
  repository_identity: string;
  base_commit: string;
  branch: string;
  detached: boolean;
  initial_summary_json: string;
  repositories_json?: string;
  freeze_schema_version?: number;
  recovery_upload_id?: string;
  observed_repositories_json?: string;
  target_config_revision?: string;
}
interface FreezeWorkspaceBaseResponse {
  already_frozen: boolean;
  base_commit: string;
  branch: string;
  detached: boolean;
  initial_summary_json: string;
  repositories_json?: string;
  freeze_schema_version?: number;
  freeze_record_json?: string;
}
interface ClaimTaskResponse {
  has_task: boolean;
  task_id?: string;
  run_id?: string;
  fencing?: string;
  problem?: string;
  repository_id?: string;
  repository_url?: string;
  repository_branch?: string;
  repository_credential_ref?: string;
  repository_git_proxy_url?: string;
  model_config_json?: string;
  deployment_snapshot_json?: string;
  workspace_key?: string;
  validation_snapshot_json?: string;
  runtime_session_id?: string;
  execution_kind?: string;
  execution_workspace_access?: string;
  workspace_permission_model?: string;
  workspace_owner_uid?: number;
  workspace_owner_gid?: number;
  environment_revision?: string | number;
  environment_image?: string;
  environment_image_digest?: string;
  environment_identity?: string;
  work_item_id?: string;
  work_attempt_id?: string;
  collaboration_context_token?: string;
  execution_environment_json?: string;
  target_ref?: string;
  target_fencing?: string;
  target_lease_until?: string;
  lease_until?: string;
  session_generation?: string;
  session_role?: string;
  workspace_baseline_json?: string;
  base_commit?: string;
}
interface LeaseRequest {
  worker_id: string;
  task_id: string;
  run_id: string;
  fencing: string;
}
interface CompleteTaskRequest {
  claim?: LeaseRequest;
  result: string;
  repository_url?: string;
  repository_branch?: string;
  commit_sha?: string;
  verification_results_json?: string;
  workspace_change_summary_json?: string;
  runtime_session_id?: string;
  execution_environment_json?: string;
  target_ref?: string;
  target_fencing?: string;
}
interface FailTaskRequest {
  claim?: LeaseRequest;
  reason: string;
  diagnostic_json?: string;
  target_ref?: string;
  target_fencing?: string;
}
interface TaskStageRequest {
  claim?: LeaseRequest;
  stage: string;
  details: string;
  source_sequence?: string;
  tool_code?: string;
  count?: number;
}
interface Empty {}
interface LeaseResponse {
  cancellation_requested: boolean;
}

interface WorkspaceCleanupClaimRequest {
  worker_id: string;
}
interface WorkspaceCleanupClaimResponse {
  has_cleanup: boolean;
  workspace_id?: string;
  workspace_key?: string;
  fencing?: string;
  permission_model?: string;
  owner_uid?: number;
  owner_gid?: number;
  remove_workspace?: boolean;
  execution_environment_json?: string;
  scope?: string;
  run_id?: string;
  operation_id?: string;
  target_ref?: string;
  target_fencing?: string;
  target_lease_until?: string;
  lease_until?: string;
}
interface WorkspaceCleanupCompleteRequest {
  worker_id: string;
  workspace_id: string;
  workspace_key: string;
  fencing: string;
  success: boolean;
  error_code?: string;
  scope?: string;
  run_id?: string;
  target_ref?: string;
  target_fencing?: string;
}

interface PublicationOperationClaimRequest {
  worker_id: string;
}
interface PublicationOperationClaimResponse {
  has_operation: boolean;
  publication_id?: string;
  operation?: string;
  fencing?: string;
  workspace_id?: string;
  branch_name?: string;
  source_subject_revision?: string;
  base_commit?: string;
  commit_sha?: string;
  tree_sha?: string;
  artifact_ref?: string;
  push_refspec?: string;
  commit_timestamp?: string;
  commit_author_name?: string;
  commit_author_email?: string;
  commit_message?: string;
  execution_snapshot_json?: string;
  target_ref?: string;
  target_fencing?: string;
  target_lease_until?: string;
  lease_until?: string;
}
interface PublicationOperationCompleteRequest {
  worker_id: string;
  publication_id: string;
  operation: string;
  fencing: string;
  success: boolean;
  commit_sha?: string;
  tree_sha?: string;
  artifact_ref?: string;
  push_refspec?: string;
  error_code?: string;
  error_context?: string;
  remote_commit_sha?: string;
  remote_ref?: string;
  target_ref?: string;
  target_fencing?: string;
}
interface ChangeRequestOperationClaimRequest {
  worker_id: string;
}
interface ChangeRequestOperationClaimResponse {
  has_operation: boolean;
  change_request_id?: string;
  fencing?: string;
  repository_identity?: string;
  repository_url?: string;
  head_branch?: string;
  head_commit?: string;
  base_branch?: string;
  title?: string;
  body?: string;
  idempotency_key?: string;
  credential_grant_ref?: string;
}
interface ChangeRequestOperationCompleteRequest {
  worker_id: string;
  change_request_id: string;
  fencing: string;
  success: boolean;
  provider?: string;
  external_id?: string;
  url?: string;
  head_commit?: string;
  base_branch?: string;
  error_code?: string;
}

type UnaryHandler<Request, Response> = (
  call: grpc.ServerUnaryCall<Request, Response>,
  callback: grpc.sendUnaryData<Response>,
) => void;

interface WorkerServiceClient extends grpc.Client {
  RegisterWorker(
    request: RegisterWorkerRequest,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: RegisterWorkerResponse) => void,
  ): grpc.ClientUnaryCall;
  SyncTargetCapabilities(
    request: SyncTargetCapabilitiesRequest,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: Empty) => void,
  ): grpc.ClientUnaryCall;
  RenewOperationLease(
    request: RenewOperationLeaseRequest,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: RenewOperationLeaseResponse) => void,
  ): grpc.ClientUnaryCall;
  UploadWorkspaceRecoveryArtifact(
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: UploadWorkspaceRecoveryArtifactResponse) => void,
  ): grpc.ClientWritableStream<UploadWorkspaceRecoveryArtifactRequest>;
  FreezeWorkspaceBase(
    request: FreezeWorkspaceBaseRequest,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: FreezeWorkspaceBaseResponse) => void,
  ): grpc.ClientUnaryCall;
  ClaimTask(
    request: ClaimTaskRequest,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: ClaimTaskResponse) => void,
  ): grpc.ClientUnaryCall;
  RenewLease(
    request: LeaseRequest,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: LeaseResponse) => void,
  ): grpc.ClientUnaryCall;
  CompleteTask(
    request: CompleteTaskRequest,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: Empty) => void,
  ): grpc.ClientUnaryCall;
  ReportTaskStage(
    request: TaskStageRequest,
    metadata: grpc.Metadata,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: Empty) => void,
  ): grpc.ClientUnaryCall;
  FailTask(
    request: FailTaskRequest,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: Empty) => void,
  ): grpc.ClientUnaryCall;
  ClaimWorkspaceCleanup(
    request: WorkspaceCleanupClaimRequest,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: WorkspaceCleanupClaimResponse) => void,
  ): grpc.ClientUnaryCall;
  CompleteWorkspaceCleanup(
    request: WorkspaceCleanupCompleteRequest,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: Empty) => void,
  ): grpc.ClientUnaryCall;
  ClaimPublicationOperation(
    request: PublicationOperationClaimRequest,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: PublicationOperationClaimResponse) => void,
  ): grpc.ClientUnaryCall;
  CompletePublicationOperation(
    request: PublicationOperationCompleteRequest,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: Empty) => void,
  ): grpc.ClientUnaryCall;
  ClaimChangeRequestOperation(
    request: ChangeRequestOperationClaimRequest,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: ChangeRequestOperationClaimResponse) => void,
  ): grpc.ClientUnaryCall;
  CompleteChangeRequestOperation(
    request: ChangeRequestOperationCompleteRequest,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: Empty) => void,
  ): grpc.ClientUnaryCall;
}

type WorkerServiceClientConstructor = new (
  address: string,
  credentials: grpc.ChannelCredentials,
) => WorkerServiceClient;

interface WorkerProto {
  expert: {
    v1: {
      ExpertWorkerService: WorkerServiceClientConstructor & {
        service: grpc.ServiceDefinition<grpc.UntypedServiceImplementation>;
      };
    };
  };
}

function loadWorkerProto(): WorkerProto {
  const bundledProto = path.join(path.dirname(fileURLToPath(import.meta.url)), "proto/expert-worker.proto");
  const sourceTreeProto = path.resolve("src/expert-platform/proto/expert-worker.proto");
  const definition = protoLoader.loadSync(existsSync(bundledProto) ? bundledProto : sourceTreeProto, {
    defaults: true,
    keepCase: true,
    longs: String,
    oneofs: true,
  });
  return grpc.loadPackageDefinition(definition) as unknown as WorkerProto;
}

function toClaim(request: LeaseRequest): Claim {
  const fencing = Number(request.fencing);
  if (!request.worker_id || !request.task_id || !request.run_id || !Number.isSafeInteger(fencing) || fencing < 1) {
    throw new Error("INVALID_CLAIM");
  }
  return {
    workerId: request.worker_id,
    taskId: request.task_id,
    runId: request.run_id,
    fencing,
    problem: "",
  };
}

const WORKER_ERROR_HINTS: Record<string, string> = {
  WORKER_EXPERT_CAPABILITY_MISMATCH:
    "Expert 配置的 capabilities 不包含该 Worker 的 EXPERT_CAPABILITY；请对比 Admin 专家配置与 Worker instance 配置。",
  WORKER_FORBIDDEN: "Worker 未获授权使用当前 capability；请检查 Admin 中 Worker 的审批状态和注册 capabilities。",
  WORKER_IDENTITY_MISMATCH:
    "请求中的 Worker ID 与 credential 对应身份不一致；请检查 EXPERT_WORKER_ID 和该 instance 使用的 credential。",
  EXPERT_NOT_FOUND: "Worker 配置的 EXPERT_ID 在 Hub 中不存在；请核对 Worker instance 配置和 Admin 中的 Expert ID。",
  EXPERT_INACTIVE: "Worker 配置的 Expert 已停用；请在 Admin 中启用该 Expert，或改用已启用的 Expert。",
  WORKER_UNAUTHENTICATED: "Worker 身份认证失败；请检查审批/吊销状态以及该 instance 的 credential 文件。",
};

function grpcError(code: grpc.status, message: string): grpc.ServiceError {
  const metadata = new grpc.Metadata();
  if (/^[A-Z][A-Z0-9_]{1,79}$/.test(message)) {
    metadata.set("x-expert-error-code", message);
  }
  const hint = WORKER_ERROR_HINTS[message];
  if (hint) {
    metadata.set("x-expert-error-hint-bin", Buffer.from(hint, "utf8"));
  }
  return Object.assign(new Error(message), { code, details: message, metadata });
}

function requireAuthorized(workers: PersistentWorkerRegistry, workerId: string, capability: string): void {
  if (!workers.isAuthorized(workerId, capability)) {
    throw grpcError(grpc.status.PERMISSION_DENIED, "WORKER_FORBIDDEN");
  }
}

function authenticatedWorkerId(workers: PersistentWorkerRegistry, metadata: grpc.Metadata): string {
  const workerId = String(metadata.get("x-expert-worker-id")[0] ?? "");
  const authorization = String(metadata.get("authorization")[0] ?? "");
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!workerId || !token || !workers.authenticate(workerId, token)) {
    throw grpcError(grpc.status.UNAUTHENTICATED, "WORKER_UNAUTHENTICATED");
  }
  return workerId;
}

function requireIdentityMatch(authenticatedId: string, requestedId: string): void {
  if (authenticatedId !== requestedId) {
    throw grpcError(grpc.status.PERMISSION_DENIED, "WORKER_IDENTITY_MISMATCH");
  }
}

export interface GrpcTlsServerConfig {
  ca: Buffer;
  cert: Buffer;
  key: Buffer;
  requireClientCertificate?: boolean;
}

export interface GrpcTlsClientConfig {
  ca: Buffer;
  cert?: Buffer;
  key?: Buffer;
}

export interface GrpcServerOptions {
  tls?: GrpcTlsServerConfig;
  experts?: ExpertStore;
  bootstrapToken?: string;
  bootstrapAutoApprove?: boolean;
  bootstrapAllowedCapabilities?: readonly string[];
  workStore?: WorkOrchestrationStore;
  publicationStore?: WorkPublicationStore;
  changeRequestStore?: WorkChangeRequestStore;
  recoveryArtifactStore?: WorkspaceRecoveryArtifactStore;
  recoveryUploadRoot?: string;
  restoreRecordStore?: WorkspaceRestoreRecordStore;
  recoveryUploadMaxBytes?: number;
}

export interface GrpcClientOptions {
  tls?: GrpcTlsClientConfig;
  supportedBackend?: "claude" | "codex";
  supportedRuntimeProfiles?: string[];
  supportedWorkspacePermissionModels?: Array<"shared-gid-v1" | "single-uid-v2">;
  supportedTargetRefs?: string[];
  supportedTaskSchemaVersions?: number[];
  supportedTargetsJson?: string;
}

export async function startExpertWorkerGrpcServer(
  tasks: ExpertTaskStore,
  workers: PersistentWorkerRegistry,
  address: string,
  options: GrpcServerOptions = {},
): Promise<{ address: string; close(): Promise<void> }> {
  const proto = loadWorkerProto();
  const server = new grpc.Server();

  const registerWorker: UnaryHandler<RegisterWorkerRequest, RegisterWorkerResponse> = (call, callback) => {
    try {
      const configuredToken = options.bootstrapToken ?? "";
      const authorization = String(call.metadata.get("authorization")[0] ?? "");
      const suppliedToken = authorization.startsWith("Bootstrap ") ? authorization.slice(10) : "";
      const supplied = Buffer.from(suppliedToken);
      const expected = Buffer.from(configuredToken);
      if (!configuredToken || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        throw grpcError(grpc.status.UNAUTHENTICATED, "WORKER_BOOTSTRAP_UNAUTHENTICATED");
      }
      const result = workers.bootstrapRegister(
        call.request.worker_id,
        call.request.capabilities,
        call.request.proposed_credential,
        options.bootstrapAutoApprove ?? false,
        options.bootstrapAllowedCapabilities ?? [],
      );
      callback(null, {
        status: result.worker.status,
        ...(result.credential ? { credential: result.credential } : {}),
      });
    } catch (error) {
      const code =
        error instanceof Error && error.message === "WORKER_BOOTSTRAP_UNAUTHENTICATED"
          ? grpc.status.UNAUTHENTICATED
          : error instanceof Error && error.message === "WORKER_REVOKED"
            ? grpc.status.PERMISSION_DENIED
            : error instanceof Error && error.message === "WORKER_CREDENTIAL_ALREADY_ISSUED"
              ? grpc.status.ALREADY_EXISTS
              : error instanceof Error &&
                  ["INVALID_WORKER", "WORKER_CAPABILITY_NOT_ALLOWED", "WORKER_CONFIGURATION_MISMATCH"].includes(
                    error.message,
                  )
                ? grpc.status.INVALID_ARGUMENT
                : grpc.status.INTERNAL;
      callback(grpcError(code, error instanceof Error ? error.message : "WORKER_BOOTSTRAP_FAILED"), null);
    }
  };

  const claimTask: UnaryHandler<ClaimTaskRequest, ClaimTaskResponse> = (call, callback) => {
    try {
      const authenticatedId = authenticatedWorkerId(workers, call.metadata);
      requireIdentityMatch(authenticatedId, call.request.worker_id);
      requireAuthorized(workers, call.request.worker_id, call.request.capability);
      // ClaimTask is also the idle-worker heartbeat: the runtime polls even when no task is available.
      workers.recordHeartbeat(call.request.worker_id, Date.now(), call.request.expert_id);
      if (!call.request.expert_id) throw new Error("INVALID_REQUEST");
      let modelConfigJson = "";
      if (options.experts) {
        let definition;
        try {
          definition = options.experts.getDefinition(call.request.expert_id);
        } catch (error) {
          if (error instanceof Error && error.message === "EXPERT_NOT_FOUND") {
            throw grpcError(grpc.status.PERMISSION_DENIED, "EXPERT_NOT_FOUND");
          }
          throw error;
        }
        if (!definition.active) throw grpcError(grpc.status.PERMISSION_DENIED, "EXPERT_INACTIVE");
        modelConfigJson = definition.modelConfig ? JSON.stringify(definition.modelConfig) : "";
        if (!definition.capabilities.includes(call.request.capability)) {
          throw grpcError(grpc.status.PERMISSION_DENIED, "WORKER_EXPERT_CAPABILITY_MISMATCH");
        }
      }
      const advertisedWorkspacePermissionModels = call.request.supported_workspace_permission_models ?? [];
      if (advertisedWorkspacePermissionModels.some((model) => model !== "shared-gid-v1" && model !== "single-uid-v2")) {
        throw new Error("INVALID_WORKSPACE_PERMISSION_MODEL");
      }
      const supportedBackend =
        call.request.supported_backend === "claude" || call.request.supported_backend === "codex"
          ? (call.request.supported_backend as "claude" | "codex")
          : undefined;
      workers.recordWorkerRuntimeCapabilities(
        call.request.worker_id,
        supportedBackend,
        call.request.supported_runtime_profiles ?? [],
      );
      const supportedTargetRefs = call.request.supported_target_refs ?? [];
      const supportedTaskSchemaVersions = call.request.supported_task_schema_versions ?? [];
      if (supportedTaskSchemaVersions.some((version) => !Number.isSafeInteger(version) || version < 1 || version > 3))
        throw new Error("INVALID_TASK_SCHEMA_CAPABILITY");
      const compatibility =
        supportedBackend !== undefined ||
        advertisedWorkspacePermissionModels.length > 0 ||
        supportedTargetRefs.length > 0 ||
        supportedTaskSchemaVersions.length > 0
          ? {
              ...(supportedBackend ? { backend: supportedBackend } : {}),
              runtimeProfiles: call.request.supported_runtime_profiles ?? [],
              workspacePermissionModels: advertisedWorkspacePermissionModels,
              ...(supportedTargetRefs.length > 0 ? { supportedTargetRefs } : {}),
              ...(supportedTaskSchemaVersions.length > 0 ? { supportedTaskSchemaVersions } : {}),
            }
          : undefined;
      const claim = tasks.claim(call.request.worker_id, Date.now(), 30_000, call.request.expert_id, compatibility);
      callback(
        null,
        claim
          ? (() => {
              const repository =
                claim.deploymentSnapshot?.repository ??
                (claim.repositoryId && options.experts
                  ? options.experts
                      .listDeployments()
                      .flatMap((deployment) => deployment.repositories ?? [])
                      .find((item) => item.id === claim.repositoryId)
                  : undefined);
              let workspacePermissionModel = claim.workspacePermissionModel;
              let workspaceOwnerUid = claim.workspaceOwnerUid;
              let workspaceOwnerGid = claim.workspaceOwnerGid;
              if (!workspacePermissionModel && claim.workspaceKey && options.workStore) {
                const attempt = options.workStore.getAttemptByTask(claim.taskId);
                if (attempt?.workspaceId) {
                  const workspace = options.workStore.getWorkspace(attempt.workspaceId);
                  if (workspace.workspaceKey !== claim.workspaceKey) throw new Error("WORKSPACE_IDENTITY_CONFLICT");
                  if (workspace.state === "allocating") {
                    workspacePermissionModel = advertisedWorkspacePermissionModels.includes("single-uid-v2")
                      ? "single-uid-v2"
                      : "shared-gid-v1";
                    workspaceOwnerUid = null;
                    workspaceOwnerGid = null;
                    tasks.selectWorkspacePermissionModel(claim.taskId, claim.workspaceKey, workspacePermissionModel);
                  } else {
                    workspacePermissionModel = workspace.permissionModel;
                    workspaceOwnerUid = workspace.ownerUid;
                    workspaceOwnerGid = workspace.ownerGid;
                    if (workspacePermissionModel === "single-uid-v2") {
                      tasks.bindWorkspaceIdentity(claim.taskId, claim.workspaceKey, {
                        permissionModel: workspacePermissionModel,
                        ownerUid: workspaceOwnerUid,
                        ownerGid: workspaceOwnerGid,
                      });
                      if (!advertisedWorkspacePermissionModels.includes("single-uid-v2")) {
                        throw new Error("WORKSPACE_PERMISSION_MODEL_UNSUPPORTED");
                      }
                    } else {
                      tasks.selectWorkspacePermissionModel(claim.taskId, claim.workspaceKey, workspacePermissionModel);
                    }
                  }
                }
              }
              if (!workspacePermissionModel && claim.workspaceKey) {
                workspacePermissionModel = "shared-gid-v1";
                workspaceOwnerUid = null;
                workspaceOwnerGid = null;
                tasks.selectWorkspacePermissionModel(claim.taskId, claim.workspaceKey, workspacePermissionModel);
              }
              const workspaceBaseline =
                claim.workspaceKey &&
                claim.deploymentSnapshot?.workspaceAuthorization &&
                claim.deploymentSnapshot.executor.environment?.kind !== "ssh-target"
                  ? options.workStore?.getAuthorizedWorkspaceBaseline(claim.workspaceKey)
                  : null;
              return {
                has_task: true,
                ...(workspaceBaseline ? { workspace_baseline_json: JSON.stringify(workspaceBaseline) } : {}),
                task_id: claim.taskId,
                run_id: claim.runId,
                fencing: String(claim.fencing),
                problem: claim.problem,
                repository_id: claim.repositoryId ?? "",
                repository_url: repository?.url ?? "",
                repository_branch: repository?.branch ?? "",
                repository_credential_ref: repository?.credentialRef ?? "",
                repository_git_proxy_url: repository?.gitProxyUrl ?? "",
                model_config_json: claim.deploymentSnapshot
                  ? JSON.stringify(claim.deploymentSnapshot.executor.modelConfig)
                  : modelConfigJson,
                deployment_snapshot_json: claim.deploymentSnapshot ? JSON.stringify(claim.deploymentSnapshot) : "",
                workspace_key: claim.workspaceKey ?? "",
                validation_snapshot_json: JSON.stringify(claim.validationSnapshot ?? []),
                runtime_session_id: claim.runtimeSessionId ?? "",
                execution_kind: claim.executionKind ?? "agent",
                execution_workspace_access: claim.executionWorkspaceAccess ?? "",
                workspace_permission_model: workspacePermissionModel ?? "",
                workspace_owner_uid: workspaceOwnerUid ?? 0,
                workspace_owner_gid: workspaceOwnerGid ?? 0,
                environment_revision: claim.environmentRevision ?? 0,
                environment_image: claim.environmentImage ?? "",
                environment_image_digest: claim.environmentImageDigest ?? "",
                environment_identity: claim.environmentIdentity ?? "",
                work_item_id: claim.workItemId ?? "",
                work_attempt_id: claim.workAttemptId ?? "",
                collaboration_context_token: claim.collaborationToken ?? "",
                ...(() => {
                  const snapshotEnv = claim.deploymentSnapshot?.executor.environment;
                  let envBinding =
                    claim.executionEnvironment ??
                    (claim.workspaceKey && options.workStore
                      ? options.workStore.getWorkspaceExecutionBinding(claim.workspaceKey)
                      : null);
                  let targetRef = claim.targetRef ?? "";
                  let targetFencing = claim.targetFencing ?? 0;
                  let targetLeaseUntil = claim.targetLeaseUntil ?? 0;
                  if (!envBinding && snapshotEnv?.kind === "ssh-target" && claim.workspaceKey) {
                    const owner = workers.findTargetOwner(snapshotEnv.targetRef);
                    if (owner.status === "ready") {
                      envBinding = {
                        workspaceKey: claim.workspaceKey,
                        ownerWorkerId: claim.workerId,
                        kind: "ssh-target",
                        targetRef: snapshotEnv.targetRef,
                        targetConfigRevision: owner.target.targetConfigRevision,
                      };
                      if (options.workStore) {
                        try {
                          options.workStore.setWorkspaceExecutionBinding(envBinding);
                        } catch {
                          /* Workspace row may not exist yet for standalone tests. */
                        }
                      }
                    }
                  }
                  if (envBinding?.kind === "ssh-target") {
                    targetRef = envBinding.targetRef;
                    if (options.workStore && claim.workItemId && targetFencing === 0) {
                      const lease = options.workStore.getExecutionTargetLeaseStore().acquire({
                        targetRef: envBinding.targetRef,
                        workItemId: claim.workItemId,
                        workerId: claim.workerId,
                        leaseDurationMs: 30_000,
                      });
                      targetFencing = lease.fencing;
                      targetLeaseUntil = lease.leaseUntil;
                    }
                    if (options.workStore && claim.workspaceKey) {
                      try {
                        const ws = options.workStore.getWorkspaceByKey(claim.workspaceKey);
                        options.workStore.registerRunCleanup({
                          workspaceId: ws.workspaceId,
                          workspaceKey: claim.workspaceKey,
                          runId: claim.runId,
                          ownerWorkerId: claim.workerId,
                          operationKind: "task",
                          operationId: claim.taskId,
                          executionEnvironment: envBinding,
                        });
                      } catch {
                        /* Workspace row may not exist yet for standalone tests. */
                      }
                    }
                  }
                  return {
                    execution_environment_json: envBinding ? JSON.stringify(envBinding) : "",
                    target_ref: targetRef,
                    target_fencing: targetFencing > 0 ? String(targetFencing) : "0",
                    target_lease_until: targetLeaseUntil > 0 ? String(targetLeaseUntil) : "0",
                  };
                })(),
                lease_until: claim.leaseUntil ? String(claim.leaseUntil) : "0",
                session_generation: claim.sessionGeneration ? String(claim.sessionGeneration) : "0",
                session_role: claim.sessionRole ?? "",
                base_commit: claim.baseCommit ?? "",
              };
            })()
          : { has_task: false },
      );
    } catch (error) {
      callback(
        error instanceof Error && "code" in error
          ? (error as grpc.ServiceError)
          : grpcError(grpc.status.INTERNAL, "CLAIM_FAILED"),
        null,
      );
    }
  };

  const renewLease: UnaryHandler<LeaseRequest, Empty> = (call, callback) => {
    try {
      const authenticatedId = authenticatedWorkerId(workers, call.metadata);
      requireIdentityMatch(authenticatedId, call.request.worker_id);
      const claim = toClaim(call.request);
      const worker = workers.get(claim.workerId);
      if (worker.status !== "active") throw grpcError(grpc.status.PERMISSION_DENIED, "WORKER_FORBIDDEN");
      workers.recordHeartbeat(claim.workerId);
      const cancellationRequested = tasks.renew(claim);
      callback(null, { cancellation_requested: cancellationRequested });
    } catch (error) {
      callback(
        error instanceof Error && "code" in error
          ? (error as grpc.ServiceError)
          : grpcError(grpc.status.FAILED_PRECONDITION, error instanceof Error ? error.message : "LEASE_FAILED"),
        null,
      );
    }
  };

  const completeTask: UnaryHandler<CompleteTaskRequest, Empty> = (call, callback) => {
    try {
      const authenticatedId = authenticatedWorkerId(workers, call.metadata);
      if (!call.request.claim || !call.request.result.trim()) throw new Error("INVALID_REQUEST");
      requireIdentityMatch(authenticatedId, call.request.claim.worker_id);
      const claim = toClaim(call.request.claim);
      const worker = workers.get(claim.workerId);
      if (worker.status !== "active") throw grpcError(grpc.status.PERMISSION_DENIED, "WORKER_FORBIDDEN");
      const source = {
        ...(call.request.repository_url ? { repositoryUrl: call.request.repository_url } : {}),
        ...(call.request.repository_branch ? { repositoryBranch: call.request.repository_branch } : {}),
        ...(call.request.commit_sha ? { commitSha: call.request.commit_sha } : {}),
      };
      const verificationResults = call.request.verification_results_json
        ? normalizeVerificationEvidenceResults(JSON.parse(call.request.verification_results_json))
        : [];
      const workspaceChangeSummary = call.request.workspace_change_summary_json
        ? normalizeWorkspaceChangeSummary(JSON.parse(call.request.workspace_change_summary_json))
        : undefined;
      const executionEnvironment = call.request.execution_environment_json
        ? normalizeExecutionEnvironmentBinding(
            JSON.parse(call.request.execution_environment_json),
            claim.workspaceKey ?? undefined,
          )
        : undefined;
      const wsKeyForLease = tasks.getWorkspaceKey(claim.taskId);
      const envBindingForLease =
        wsKeyForLease && options.workStore ? options.workStore.getWorkspaceExecutionBinding(wsKeyForLease) : null;
      const requestedTargetRef = call.request.target_ref?.trim() || "";
      const verifiedTargetRef =
        requestedTargetRef || (envBindingForLease?.kind === "ssh-target" ? envBindingForLease.targetRef : "");
      const verifiedTargetFencing = Number(call.request.target_fencing ?? 0);
      if (verifiedTargetRef && options.workStore) {
        if (!Number.isSafeInteger(verifiedTargetFencing) || verifiedTargetFencing <= 0) {
          throw new Error("TARGET_LEASE_FENCING_MISMATCH");
        }
        options.workStore.getExecutionTargetLeaseStore().verifyActive({
          targetRef: verifiedTargetRef,
          workerId: claim.workerId,
          fencing: verifiedTargetFencing,
          now: Date.now(),
        });
      }
      tasks.complete(
        claim,
        call.request.result,
        Date.now(),
        Object.keys(source).length ? source : undefined,
        verificationResults,
        workspaceChangeSummary,
        call.request.runtime_session_id || undefined,
        executionEnvironment ?? undefined,
      );
      if (options.workStore) {
        if (wsKeyForLease && envBindingForLease?.kind === "ssh-target") {
          try {
            const ws = options.workStore.getWorkspaceByKey(wsKeyForLease);
            options.workStore.markRunCleanupStatus({
              workspaceId: ws.workspaceId,
              runId: claim.runId,
              status: "succeeded",
            });
          } catch {
            /* Best-effort run cleanup status update. */
          }
        }
        if (verifiedTargetRef && verifiedTargetFencing > 0) {
          try {
            options.workStore.getExecutionTargetLeaseStore().release({
              targetRef: verifiedTargetRef,
              workerId: claim.workerId,
              fencing: verifiedTargetFencing,
            });
          } catch {
            /* Best-effort lease release on task completion. */
          }
        }
      }
      callback(null, {});
    } catch (error) {
      callback(
        error instanceof Error && "code" in error
          ? (error as grpc.ServiceError)
          : grpcError(grpc.status.FAILED_PRECONDITION, error instanceof Error ? error.message : "COMPLETE_FAILED"),
        null,
      );
    }
  };

  const failTask: UnaryHandler<FailTaskRequest, Empty> = (call, callback) => {
    try {
      const authenticatedId = authenticatedWorkerId(workers, call.metadata);
      if (!call.request.claim || !call.request.reason.trim()) throw new Error("INVALID_REQUEST");
      requireIdentityMatch(authenticatedId, call.request.claim.worker_id);
      const claim = toClaim(call.request.claim);
      const worker = workers.get(claim.workerId);
      if (worker.status !== "active") throw grpcError(grpc.status.PERMISSION_DENIED, "WORKER_FORBIDDEN");
      let diagnostic: ExecutorFailureDiagnostic | undefined;
      if (call.request.diagnostic_json) {
        const parsed = normalizeExecutorFailureDiagnostic(
          JSON.parse(call.request.diagnostic_json),
          call.request.reason,
        );
        if (!parsed) throw new Error("INVALID_EXECUTOR_DIAGNOSTIC");
        diagnostic = parsed;
      }
      const wsKeyForLease = tasks.getWorkspaceKey(claim.taskId);
      const envBindingForLease =
        wsKeyForLease && options.workStore ? options.workStore.getWorkspaceExecutionBinding(wsKeyForLease) : null;
      const requestedTargetRef = call.request.target_ref?.trim() || "";
      const verifiedTargetRef =
        requestedTargetRef || (envBindingForLease?.kind === "ssh-target" ? envBindingForLease.targetRef : "");
      const verifiedTargetFencing = Number(call.request.target_fencing ?? 0);
      if (verifiedTargetRef && options.workStore) {
        if (!Number.isSafeInteger(verifiedTargetFencing) || verifiedTargetFencing <= 0) {
          throw new Error("TARGET_LEASE_FENCING_MISMATCH");
        }
        options.workStore.getExecutionTargetLeaseStore().verifyActive({
          targetRef: verifiedTargetRef,
          workerId: claim.workerId,
          fencing: verifiedTargetFencing,
          now: Date.now(),
        });
      }
      tasks.fail(claim, call.request.reason, Date.now(), diagnostic);
      if (options.workStore) {
        if (wsKeyForLease && envBindingForLease?.kind === "ssh-target") {
          try {
            const ws = options.workStore.getWorkspaceByKey(wsKeyForLease);
            options.workStore.markRunCleanupStatus({
              workspaceId: ws.workspaceId,
              runId: claim.runId,
              status: "pending",
              errorCode: call.request.reason,
            });
          } catch {
            /* Best-effort run cleanup status update. */
          }
        }
        if (verifiedTargetRef && verifiedTargetFencing > 0) {
          const isUnconfirmedCancel =
            call.request.reason.startsWith("REMOTE_CANCEL_UNCONFIRMED") ||
            diagnostic?.errorCode === "REMOTE_CANCEL_UNCONFIRMED";
          try {
            if (isUnconfirmedCancel) {
              options.workStore
                .getExecutionTargetLeaseStore()
                .quarantine(verifiedTargetRef, call.request.reason, Date.now());
            } else {
              options.workStore.getExecutionTargetLeaseStore().release({
                targetRef: verifiedTargetRef,
                workerId: claim.workerId,
                fencing: verifiedTargetFencing,
              });
            }
          } catch {
            /* Best-effort lease release/quarantine on task failure. */
          }
        }
      }
      callback(null, {});
    } catch (error) {
      callback(
        error instanceof Error && "code" in error
          ? (error as grpc.ServiceError)
          : grpcError(grpc.status.FAILED_PRECONDITION, error instanceof Error ? error.message : "FAIL_FAILED"),
        null,
      );
    }
  };

  const reportTaskStage: UnaryHandler<TaskStageRequest, Empty> = (call, callback) => {
    try {
      const authenticatedId = authenticatedWorkerId(workers, call.metadata);
      if (!call.request.claim) throw new Error("INVALID_REQUEST");
      requireIdentityMatch(authenticatedId, call.request.claim.worker_id);
      const claim = toClaim(call.request.claim);
      if (workers.get(claim.workerId).status !== "active") throw new Error("WORKER_FORBIDDEN");
      if (call.request.stage === "workspace.ready") {
        if (!options.workStore) throw new Error("WORKSPACE_REPORT_UNAVAILABLE");
        tasks.assertActiveClaim(claim);
        let report: {
          workspaceKey?: unknown;
          path?: unknown;
          commitSha?: unknown;
          permissionModel?: unknown;
          ownerUid?: unknown;
          ownerGid?: unknown;
        };
        try {
          report = JSON.parse(call.request.details || "{}") as {
            workspaceKey?: unknown;
            path?: unknown;
            commitSha?: unknown;
            permissionModel?: unknown;
            ownerUid?: unknown;
            ownerGid?: unknown;
          };
        } catch {
          throw new Error("INVALID_WORKSPACE_REPORT");
        }
        if (
          typeof report.workspaceKey !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(report.workspaceKey) ||
          typeof report.path !== "string" ||
          !path.isAbsolute(report.path) ||
          report.path === path.parse(report.path).root ||
          typeof report.commitSha !== "string" ||
          !/^[a-f0-9]{40,64}$/i.test(report.commitSha)
        ) {
          throw new Error("INVALID_WORKSPACE_REPORT");
        }
        const permissionModel =
          report.permissionModel === undefined
            ? "shared-gid-v1"
            : report.permissionModel === "shared-gid-v1" || report.permissionModel === "single-uid-v2"
              ? report.permissionModel
              : null;
        const ownerUid = report.ownerUid === undefined ? null : report.ownerUid;
        const ownerGid = report.ownerGid === undefined ? null : report.ownerGid;
        if (
          permissionModel === null ||
          (permissionModel === "shared-gid-v1" && (ownerUid !== null || ownerGid !== null)) ||
          (permissionModel === "single-uid-v2" &&
            (!Number.isSafeInteger(ownerUid) ||
              !Number.isSafeInteger(ownerGid) ||
              Number(ownerUid) <= 0 ||
              Number(ownerGid) <= 0))
        ) {
          throw new Error("INVALID_WORKSPACE_REPORT");
        }
        const identity = {
          permissionModel: permissionModel as TaskWorkspacePermissionModel,
          ownerUid: ownerUid === null ? null : Number(ownerUid),
          ownerGid: ownerGid === null ? null : Number(ownerGid),
        };
        const workspace = options.workStore.getWorkspaceForTask(claim.taskId);
        if (!workspace) throw new Error("WORKSPACE_NOT_FOUND");
        if (workspace.workspaceKey !== report.workspaceKey) throw new Error("WORKSPACE_IDENTITY_CONFLICT");
        tasks.bindWorkspaceIdentity(claim.taskId, report.workspaceKey, identity);
        options.workStore.assignWorkspaceOwner(
          workspace.workspaceId,
          claim.workerId,
          report.path,
          Date.now(),
          report.commitSha,
          identity,
        );
        callback(null, {});
        return;
      }
      if (call.request.stage === "environment.base.verified") {
        if (!options.workStore) throw new Error("EXECUTION_ENVIRONMENT_REPORT_UNAVAILABLE");
        const activeTask = tasks.getActiveClaimTask(claim);
        const workspaceKey = activeTask.workspaceKey;
        if (!workspaceKey) throw new Error("EXECUTION_ENVIRONMENT_REPORT_UNAVAILABLE");
        let report: { workspaceKey?: unknown; imageRef?: unknown; imageDigest?: unknown };
        try {
          report = JSON.parse(call.request.details || "{}") as typeof report;
        } catch {
          throw new Error("INVALID_EXECUTION_ENVIRONMENT_REPORT");
        }
        if (
          report.workspaceKey !== workspaceKey ||
          typeof report.imageRef !== "string" ||
          !report.imageRef.trim() ||
          typeof report.imageDigest !== "string" ||
          !/^sha256:[a-f0-9]{64}$/i.test(report.imageDigest)
        ) {
          throw new Error("INVALID_EXECUTION_ENVIRONMENT_REPORT");
        }
        const workspace = options.workStore.getWorkspaceByKey(workspaceKey);
        options.workStore.bindWorkspaceExecutionEnvironmentBase(
          workspace.workspaceId,
          claim.workerId,
          report.imageRef,
          report.imageDigest,
        );
        callback(null, {});
        return;
      }

      if (call.request.stage === "environment.install.requested") {
        if (!options.workStore) throw new Error("EXECUTION_ENVIRONMENT_REPORT_UNAVAILABLE");
        const activeTask = tasks.getActiveClaimTask(claim);
        const workspaceKey = activeTask.workspaceKey;
        if (!workspaceKey) throw new Error("EXECUTION_ENVIRONMENT_REPORT_UNAVAILABLE");
        let report: { expectedRevision?: unknown; workspaceKey?: unknown };
        try {
          report = JSON.parse(call.request.details || "{}") as typeof report;
        } catch {
          throw new Error("INVALID_EXECUTION_ENVIRONMENT_REPORT");
        }
        const expectedRevision = Number(report.expectedRevision);
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || report.workspaceKey !== workspaceKey) {
          throw new Error("INVALID_EXECUTION_ENVIRONMENT_REPORT");
        }
        const workspace = options.workStore.getWorkspaceByKey(workspaceKey);
        options.workStore.acquireWorkspaceExecutionEnvironmentMutation(
          workspace.workspaceId,
          claim.workerId,
          claim.runId,
          claim.fencing,
          expectedRevision,
        );
        callback(null, {});
        return;
      }

      if (call.request.stage === "environment.install.failed") {
        if (!options.workStore) throw new Error("EXECUTION_ENVIRONMENT_REPORT_UNAVAILABLE");
        const activeTask = tasks.getActiveClaimTask(claim);
        const workspaceKey = activeTask.workspaceKey;
        if (!workspaceKey) throw new Error("EXECUTION_ENVIRONMENT_REPORT_UNAVAILABLE");
        let report: { expectedRevision?: unknown; workspaceKey?: unknown; errorCode?: unknown };
        try {
          report = JSON.parse(call.request.details || "{}") as typeof report;
        } catch {
          throw new Error("INVALID_EXECUTION_ENVIRONMENT_REPORT");
        }
        const expectedRevision = Number(report.expectedRevision);
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || report.workspaceKey !== workspaceKey) {
          throw new Error("INVALID_EXECUTION_ENVIRONMENT_REPORT");
        }
        const workspace = options.workStore.getWorkspaceByKey(workspaceKey);
        options.workStore.releaseWorkspaceExecutionEnvironmentMutation(
          workspace.workspaceId,
          claim.workerId,
          claim.runId,
          claim.fencing,
          expectedRevision,
          Date.now(),
          typeof report.errorCode === "string" ? report.errorCode : "EXECUTION_ENVIRONMENT_INSTALL_FAILED",
        );
        callback(null, {});
        return;
      }

      if (call.request.stage === "environment.snapshot.created") {
        if (!options.workStore) throw new Error("EXECUTION_ENVIRONMENT_REPORT_UNAVAILABLE");
        const activeTask = tasks.getActiveClaimTask(claim);
        const workspaceKey = activeTask.workspaceKey;
        if (!workspaceKey) throw new Error("EXECUTION_ENVIRONMENT_REPORT_UNAVAILABLE");
        let report: {
          expectedRevision?: unknown;
          revision?: unknown;
          workspaceKey?: unknown;
          baseImageRef?: unknown;
          baseImageDigest?: unknown;
          imageRef?: unknown;
          imageDigest?: unknown;
          identity?: unknown;
          packages?: unknown;
        };
        try {
          report = JSON.parse(call.request.details || "{}") as typeof report;
        } catch {
          throw new Error("INVALID_EXECUTION_ENVIRONMENT_REPORT");
        }
        const expectedRevision = Number(report.expectedRevision);
        const revision = Number(report.revision);
        if (
          !Number.isSafeInteger(expectedRevision) ||
          expectedRevision < 0 ||
          revision !== expectedRevision + 1 ||
          report.workspaceKey !== workspaceKey ||
          typeof report.baseImageRef !== "string" ||
          !report.baseImageRef.trim() ||
          typeof report.baseImageDigest !== "string" ||
          !/^sha256:[a-f0-9]{64}$/.test(report.baseImageDigest) ||
          typeof report.imageRef !== "string" ||
          !report.imageRef.trim() ||
          typeof report.imageDigest !== "string" ||
          !/^sha256:[a-f0-9]{64}$/.test(report.imageDigest) ||
          !Array.isArray(report.packages) ||
          report.packages.some((item) => typeof item !== "string")
        ) {
          throw new Error("INVALID_EXECUTION_ENVIRONMENT_REPORT");
        }
        const expectedIdentity =
          "workspace:" + workspaceKey + "|rev:" + String(revision) + "|image:" + report.imageDigest;
        if (report.identity !== expectedIdentity) throw new Error("INVALID_EXECUTION_ENVIRONMENT_REPORT");
        const workspace = options.workStore.getWorkspaceByKey(workspaceKey);
        const environment = options.workStore.advanceWorkspaceExecutionEnvironment(
          workspace.workspaceId,
          claim.workerId,
          expectedRevision,
          {
            baseImageRef: report.baseImageRef,
            baseImageDigest: report.baseImageDigest,
            imageRef: report.imageRef,
            imageDigest: report.imageDigest,
            packages: report.packages as string[],
          },
          Date.now(),
          { runId: claim.runId, taskFencing: claim.fencing },
        );
        if (environment.revision !== revision || environment.identity !== expectedIdentity) {
          throw new Error("EXECUTION_ENVIRONMENT_STATE_CONFLICT");
        }
        callback(null, {});
        return;
      }

      if (call.request.source_sequence && call.request.source_sequence !== "0") {
        const sequence = Number(call.request.source_sequence);
        tasks.recordActivity(
          claim,
          call.request.stage,
          sequence,
          call.request.tool_code || "",
          call.request.count || 0,
          Date.now(),
          call.request.details || "",
        );
      } else tasks.recordStage(claim, call.request.stage, call.request.details || "");
      callback(null, {});
    } catch (error) {
      callback(
        grpcError(grpc.status.FAILED_PRECONDITION, error instanceof Error ? error.message : "STAGE_FAILED"),
        null,
      );
    }
  };

  const claimWorkspaceCleanup: UnaryHandler<WorkspaceCleanupClaimRequest, WorkspaceCleanupClaimResponse> = (
    call,
    callback,
  ) => {
    try {
      const authenticatedId = authenticatedWorkerId(workers, call.metadata);
      requireIdentityMatch(authenticatedId, call.request.worker_id);
      if (!options.workStore) throw new Error("WORKSPACE_CLEANUP_UNAVAILABLE");
      if (workers.get(authenticatedId).status !== "active") throw new Error("WORKER_FORBIDDEN");
      workers.recordHeartbeat(authenticatedId);
      const claim = options.workStore.claimWorkspaceCleanup(authenticatedId);
      let targetRef = "";
      let targetFencing = 0;
      let targetLeaseUntil = 0;
      if (claim?.executionEnvironment?.kind === "ssh-target") {
        targetRef = claim.executionEnvironment.targetRef;
        const ws = options.workStore.getWorkspace(claim.workspaceId);
        const lease = options.workStore.getExecutionTargetLeaseStore().acquire({
          targetRef,
          workItemId: ws.workItemId,
          workerId: authenticatedId,
          leaseDurationMs: 30_000,
        });
        targetFencing = lease.fencing;
        targetLeaseUntil = lease.leaseUntil;
      }
      callback(
        null,
        claim
          ? {
              has_cleanup: true,
              workspace_id: claim.workspaceId,
              workspace_key: claim.workspaceKey,
              fencing: String(claim.fencing),
              permission_model: claim.permissionModel,
              owner_uid: claim.ownerUid ?? 0,
              owner_gid: claim.ownerGid ?? 0,
              remove_workspace: claim.removeWorkspace,
              execution_environment_json: claim.executionEnvironment ? JSON.stringify(claim.executionEnvironment) : "",
              scope: claim.scope ?? "workspace",
              run_id: claim.runId ?? "",
              operation_id: claim.operationId ?? "",
              target_ref: targetRef,
              target_fencing: targetFencing > 0 ? String(targetFencing) : "0",
              target_lease_until: targetLeaseUntil > 0 ? String(targetLeaseUntil) : "0",
              lease_until: claim.leaseUntil ? String(claim.leaseUntil) : "0",
            }
          : { has_cleanup: false },
      );
    } catch (error) {
      callback(
        grpcError(
          grpc.status.FAILED_PRECONDITION,
          error instanceof Error ? error.message : "WORKSPACE_CLEANUP_CLAIM_FAILED",
        ),
        null,
      );
    }
  };

  const completeWorkspaceCleanup: UnaryHandler<WorkspaceCleanupCompleteRequest, Empty> = (call, callback) => {
    try {
      const authenticatedId = authenticatedWorkerId(workers, call.metadata);
      requireIdentityMatch(authenticatedId, call.request.worker_id);
      if (!options.workStore) throw new Error("WORKSPACE_CLEANUP_UNAVAILABLE");
      const fencing = Number(call.request.fencing);
      if (
        !call.request.workspace_id ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(call.request.workspace_key) ||
        !Number.isSafeInteger(fencing) ||
        fencing < 1
      ) {
        throw new Error("INVALID_WORKSPACE_CLEANUP");
      }
      const workspace = options.workStore.getWorkspace(call.request.workspace_id);
      if (workspace.workspaceKey !== call.request.workspace_key) throw new Error("WORKSPACE_IDENTITY_CONFLICT");
      const targetRef = call.request.target_ref?.trim() ?? "";
      const targetFencing = Number(call.request.target_fencing ?? 0);
      if (targetRef) {
        options.workStore.getExecutionTargetLeaseStore().verifyActive({
          targetRef,
          workerId: authenticatedId,
          fencing: targetFencing,
        });
      }
      const scope = call.request.scope === "run" ? "run" : "workspace";
      options.workStore.completeWorkspaceCleanup(
        call.request.workspace_id,
        authenticatedId,
        fencing,
        call.request.success,
        call.request.error_code || null,
        Date.now(),
        scope,
        call.request.run_id || undefined,
      );
      if (targetRef && targetFencing > 0) {
        try {
          options.workStore.getExecutionTargetLeaseStore().release({
            targetRef,
            workerId: authenticatedId,
            fencing: targetFencing,
          });
        } catch {
          /* Best-effort target lease release after cleanup completion. */
        }
      }
      callback(null, {});
    } catch (error) {
      callback(
        grpcError(
          grpc.status.FAILED_PRECONDITION,
          error instanceof Error ? error.message : "WORKSPACE_CLEANUP_COMPLETE_FAILED",
        ),
        null,
      );
    }
  };

  const claimPublicationOperation: UnaryHandler<PublicationOperationClaimRequest, PublicationOperationClaimResponse> = (
    call,
    callback,
  ) => {
    try {
      const authenticatedId = authenticatedWorkerId(workers, call.metadata);
      requireIdentityMatch(authenticatedId, call.request.worker_id);
      if (!options.publicationStore) throw new Error("PUBLICATION_STORE_UNAVAILABLE");
      if (workers.get(authenticatedId).status !== "active") throw new Error("WORKER_FORBIDDEN");
      workers.recordHeartbeat(authenticatedId);
      const claim = options.publicationStore.claimPublicationOperation(authenticatedId);
      let targetRef = "";
      let targetFencing = 0;
      let targetLeaseUntil = 0;
      if (claim?.executionSnapshot?.executionEnvironment?.kind === "ssh-target" && options.workStore) {
        const envBinding = claim.executionSnapshot.executionEnvironment;
        targetRef = envBinding.targetRef;
        const ws = options.workStore.getWorkspace(claim.workspaceId);
        const lease = options.workStore.getExecutionTargetLeaseStore().acquire({
          targetRef,
          workItemId: ws.workItemId,
          workerId: authenticatedId,
          leaseDurationMs: 30_000,
        });
        targetFencing = lease.fencing;
        targetLeaseUntil = lease.leaseUntil;
        try {
          options.workStore.registerRunCleanup({
            workspaceId: ws.workspaceId,
            workspaceKey: ws.workspaceKey,
            runId: `pub-${claim.publicationId}-${claim.fencing}`,
            ownerWorkerId: authenticatedId,
            operationKind: "publication",
            operationId: claim.publicationId,
            executionEnvironment: envBinding,
          });
        } catch {
          /* Best-effort publication run cleanup registration. */
        }
      }
      callback(
        null,
        claim
          ? {
              has_operation: true,
              publication_id: claim.publicationId,
              operation: claim.operation,
              fencing: String(claim.fencing),
              workspace_id: claim.workspaceId,
              branch_name: claim.branchName,
              source_subject_revision: claim.sourceSubjectRevision,
              base_commit: claim.baseCommit,
              commit_sha: claim.commitSha ?? "",
              tree_sha: claim.treeSha ?? "",
              artifact_ref: claim.artifactRef ?? "",
              push_refspec: claim.pushRefspec ?? "",
              commit_timestamp: String(claim.commitTimestamp),
              commit_author_name: claim.commitAuthorName,
              commit_author_email: claim.commitAuthorEmail,
              commit_message: claim.commitMessage,
              execution_snapshot_json: claim.executionSnapshot ? JSON.stringify(claim.executionSnapshot) : "",
              target_ref: targetRef,
              target_fencing: targetFencing > 0 ? String(targetFencing) : "0",
              target_lease_until: targetLeaseUntil > 0 ? String(targetLeaseUntil) : "0",
            }
          : { has_operation: false },
      );
    } catch (error) {
      callback(
        grpcError(
          grpc.status.FAILED_PRECONDITION,
          error instanceof Error ? error.message : "PUBLICATION_OPERATION_CLAIM_FAILED",
        ),
        null,
      );
    }
  };

  const completePublicationOperation: UnaryHandler<PublicationOperationCompleteRequest, Empty> = (call, callback) => {
    try {
      const authenticatedId = authenticatedWorkerId(workers, call.metadata);
      requireIdentityMatch(authenticatedId, call.request.worker_id);
      if (!options.publicationStore) throw new Error("PUBLICATION_STORE_UNAVAILABLE");
      const fencing = Number(call.request.fencing);
      if (
        !call.request.publication_id ||
        (call.request.operation !== "prepare" &&
          call.request.operation !== "push" &&
          call.request.operation !== "reconcile") ||
        !Number.isSafeInteger(fencing) ||
        fencing < 1
      ) {
        throw new Error("INVALID_PUBLICATION_OPERATION");
      }
      const targetRef = call.request.target_ref?.trim() ?? "";
      const targetFencing = Number(call.request.target_fencing ?? 0);
      if (targetRef && options.workStore) {
        options.workStore.getExecutionTargetLeaseStore().verifyActive({
          targetRef,
          workerId: authenticatedId,
          fencing: targetFencing,
        });
      }
      const publication = options.publicationStore.getPublication(call.request.publication_id);
      const claim: PublicationOperationLease = {
        publicationId: publication.publicationId,
        ownerWorkerId: authenticatedId,
        operation: call.request.operation,
        fencing,
        workspaceId: publication.workspaceId,
        branchName: publication.branchName,
        sourceSubjectRevision: publication.sourceSubjectRevision,
        baseCommit: publication.baseCommit,
        commitSha: publication.commitSha,
        treeSha: publication.treeSha,
        artifactRef: publication.artifactRef,
        pushRefspec: publication.pushRefspec,
        commitTimestamp: publication.commitTimestamp,
        commitAuthorName: publication.commitAuthorName,
        commitAuthorEmail: publication.commitAuthorEmail,
        commitMessage: publication.commitMessage,
        executionSnapshot: publication.executionSnapshot,
      };
      const result: PublicationOperationResult = call.request.success
        ? {
            success: true,
            ...(call.request.commit_sha ? { commitSha: call.request.commit_sha } : {}),
            ...(call.request.tree_sha ? { treeSha: call.request.tree_sha } : {}),
            ...(call.request.artifact_ref ? { artifactRef: call.request.artifact_ref } : {}),
            ...(call.request.push_refspec ? { pushRefspec: call.request.push_refspec } : {}),
            ...(call.request.remote_commit_sha ? { remoteCommitSha: call.request.remote_commit_sha } : {}),
            ...(call.request.remote_ref ? { remoteRef: call.request.remote_ref } : {}),
          }
        : {
            success: false,
            errorCode: call.request.error_code || "PUBLICATION_OPERATION_FAILED",
            ...(call.request.error_context ? { errorContext: call.request.error_context } : {}),
          };
      options.publicationStore.completePublicationOperation(claim, result);
      if (targetRef && targetFencing > 0 && options.workStore) {
        try {
          options.workStore.markRunCleanupStatus({
            workspaceId: publication.workspaceId,
            runId: `pub-${publication.publicationId}-${fencing}`,
            status: result.success ? "succeeded" : "pending",
            ...(result.success ? {} : { errorCode: result.errorCode }),
          });
        } catch {
          /* Best-effort publication run cleanup status update. */
        }
        try {
          options.workStore.getExecutionTargetLeaseStore().release({
            targetRef,
            workerId: authenticatedId,
            fencing: targetFencing,
          });
        } catch {
          /* Best-effort target lease release after publication completion. */
        }
      }
      callback(null, {});
    } catch (error) {
      callback(
        grpcError(
          grpc.status.FAILED_PRECONDITION,
          error instanceof Error ? error.message : "PUBLICATION_OPERATION_COMPLETE_FAILED",
        ),
        null,
      );
    }
  };

  const claimChangeRequestOperation: UnaryHandler<
    ChangeRequestOperationClaimRequest,
    ChangeRequestOperationClaimResponse
  > = (call, callback) => {
    try {
      const authenticatedId = authenticatedWorkerId(workers, call.metadata);
      requireIdentityMatch(authenticatedId, call.request.worker_id);
      if (!options.changeRequestStore) throw new Error("CHANGE_REQUEST_STORE_UNAVAILABLE");
      if (workers.get(authenticatedId).status !== "active") throw new Error("WORKER_FORBIDDEN");
      workers.recordHeartbeat(authenticatedId);
      const claim = options.changeRequestStore.claim(authenticatedId);
      callback(
        null,
        claim
          ? {
              has_operation: true,
              change_request_id: claim.changeRequestId,
              fencing: String(claim.fencing),
              repository_identity: claim.repositoryIdentity,
              repository_url: claim.repositoryUrl,
              head_branch: claim.headBranch,
              head_commit: claim.headCommit,
              base_branch: claim.baseBranch,
              title: claim.title,
              body: claim.body,
              idempotency_key: claim.idempotencyKey,
              credential_grant_ref: claim.credentialGrantRef,
            }
          : { has_operation: false },
      );
    } catch (error) {
      callback(
        grpcError(
          grpc.status.FAILED_PRECONDITION,
          error instanceof Error ? error.message : "CHANGE_REQUEST_OPERATION_CLAIM_FAILED",
        ),
        null,
      );
    }
  };

  const completeChangeRequestOperation: UnaryHandler<ChangeRequestOperationCompleteRequest, Empty> = (
    call,
    callback,
  ) => {
    try {
      const authenticatedId = authenticatedWorkerId(workers, call.metadata);
      requireIdentityMatch(authenticatedId, call.request.worker_id);
      if (!options.changeRequestStore) throw new Error("CHANGE_REQUEST_STORE_UNAVAILABLE");
      const fencing = Number(call.request.fencing);
      if (!call.request.change_request_id || !Number.isSafeInteger(fencing) || fencing < 1) {
        throw new Error("INVALID_CHANGE_REQUEST_OPERATION");
      }
      const current = options.changeRequestStore.get(call.request.change_request_id);
      const claim: ChangeRequestOperationLease = {
        changeRequestId: current.changeRequestId,
        ownerWorkerId: authenticatedId,
        claimantId: authenticatedId,
        fencing,
        repositoryIdentity: current.repositoryIdentity,
        repositoryUrl: current.repositoryUrl,
        headBranch: current.headBranch,
        headCommit: current.headCommit,
        baseBranch: current.baseBranch,
        title: current.title,
        body: current.body,
        idempotencyKey: current.idempotencyKey,
        credentialGrantRef: current.credentialGrantRef,
      };
      const result: ChangeRequestOperationResult = call.request.success
        ? {
            success: true,
            provider: call.request.provider ?? "",
            externalId: call.request.external_id ?? "",
            url: call.request.url ?? "",
            headCommit: call.request.head_commit ?? "",
            baseBranch: call.request.base_branch ?? "",
          }
        : {
            success: false,
            errorCode: call.request.error_code || "CHANGE_REQUEST_CREATE_FAILED",
          };
      options.changeRequestStore.complete(claim, result);
      callback(null, {});
    } catch (error) {
      callback(
        grpcError(
          grpc.status.FAILED_PRECONDITION,
          error instanceof Error ? error.message : "CHANGE_REQUEST_OPERATION_COMPLETE_FAILED",
        ),
        null,
      );
    }
  };

  const syncTargetCapabilities: UnaryHandler<SyncTargetCapabilitiesRequest, Empty> = (call, callback) => {
    try {
      const workerId = authenticatedWorkerId(workers, call.metadata);
      requireIdentityMatch(workerId, call.request.worker_id);
      let parsed: unknown;
      try {
        parsed = JSON.parse(call.request.targets_json || "[]");
      } catch {
        throw grpcError(grpc.status.INVALID_ARGUMENT, "INVALID_TARGETS_JSON");
      }
      if (!Array.isArray(parsed)) {
        throw grpcError(grpc.status.INVALID_ARGUMENT, "INVALID_TARGETS_JSON");
      }
      workers.syncTargetCapabilities(workerId, parsed as SshTargetCapabilitySummary[]);
      const syncBackend =
        call.request.supported_backend === "claude" || call.request.supported_backend === "codex"
          ? call.request.supported_backend
          : undefined;
      workers.recordWorkerRuntimeCapabilities(workerId, syncBackend, call.request.supported_runtime_profiles ?? []);
      callback(null, {});
    } catch (error) {
      if (error && typeof error === "object" && "code" in error) {
        callback(error as grpc.ServiceError, null);
        return;
      }
      const message = error instanceof Error ? error.message : "SYNC_TARGET_CAPABILITIES_FAILED";
      const code = message.startsWith("TARGET_REF_DUPLICATE")
        ? grpc.status.INVALID_ARGUMENT
        : message === "WORKER_NOT_ACTIVE"
          ? grpc.status.PERMISSION_DENIED
          : grpc.status.INTERNAL;
      callback(grpcError(code, message), null);
    }
  };

  const renewOperationLease: UnaryHandler<RenewOperationLeaseRequest, RenewOperationLeaseResponse> = (
    call,
    callback,
  ) => {
    try {
      const workerId = authenticatedWorkerId(workers, call.metadata);
      requireIdentityMatch(workerId, call.request.worker_id);
      const operationFencing = Number(call.request.operation_fencing);
      if (!Number.isSafeInteger(operationFencing) || operationFencing < 0) {
        throw grpcError(grpc.status.INVALID_ARGUMENT, "INVALID_OPERATION_FENCING");
      }
      const now = Date.now();
      let targetLeaseUntil = 0;
      const targetRef = call.request.target_ref?.trim() ?? "";
      if (targetRef) {
        if (!options.workStore) {
          throw grpcError(grpc.status.FAILED_PRECONDITION, "WORK_STORE_UNAVAILABLE");
        }
        const targetFencing = Number(call.request.target_fencing ?? 0);
        if (!Number.isSafeInteger(targetFencing) || targetFencing <= 0) {
          throw grpcError(grpc.status.INVALID_ARGUMENT, "INVALID_TARGET_FENCING");
        }
        const renewed = options.workStore.getExecutionTargetLeaseStore().renew({
          targetRef,
          workerId,
          fencing: targetFencing,
          now,
        });
        targetLeaseUntil = renewed.leaseUntil;
      }
      let cancellationRequested = false;
      let operationLeaseUntil = now + 30_000;
      if (call.request.operation_kind === "task") {
        cancellationRequested = tasks.renew({
          taskId: call.request.operation_id,
          runId: call.request.run_id || "",
          workerId,
          fencing: operationFencing,
          problem: "",
        });
      } else if (call.request.operation_kind === "publication" && options.publicationStore) {
        operationLeaseUntil = options.publicationStore.renewPublicationLease(
          call.request.operation_id,
          workerId,
          operationFencing,
          now,
        );
      } else if (call.request.operation_kind === "workspace_cleanup" && options.workStore) {
        operationLeaseUntil = options.workStore.renewWorkspaceCleanupLease(
          call.request.operation_id,
          workerId,
          operationFencing,
          call.request.scope === "run" ? "run" : "workspace",
          call.request.run_id || undefined,
          now,
        );
      }
      callback(null, {
        cancellation_requested: cancellationRequested,
        operation_lease_until: String(operationLeaseUntil),
        target_lease_until: String(targetLeaseUntil),
      });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error) {
        callback(error as grpc.ServiceError, null);
        return;
      }
      const message = error instanceof Error ? error.message : "RENEW_OPERATION_LEASE_FAILED";
      const code =
        message.includes("FENCING_MISMATCH") ||
        message.includes("OWNER_MISMATCH") ||
        message.includes("EXPIRED") ||
        message.includes("QUARANTINED") ||
        message.includes("STALE")
          ? grpc.status.FAILED_PRECONDITION
          : grpc.status.INTERNAL;
      callback(grpcError(code, message), null);
    }
  };

  const completedRecoveryUploads = new Map<
    string,
    { workerId: string; uploadDigest: string; ref: WorkspaceRecoveryArtifactRef }
  >();

  const uploadWorkspaceRecoveryArtifact = (
    call: grpc.ServerReadableStream<UploadWorkspaceRecoveryArtifactRequest, UploadWorkspaceRecoveryArtifactResponse>,
    callback: grpc.sendUnaryData<UploadWorkspaceRecoveryArtifactResponse>,
  ) => {
    let workerId: string;
    try {
      workerId = authenticatedWorkerId(workers, call.metadata);
    } catch (error) {
      callback(error as grpc.ServiceError, null);
      return;
    }
    const recoveryArtifactStore = options.recoveryArtifactStore;
    const recoveryUploadRoot = options.recoveryUploadRoot;
    if (!recoveryArtifactStore || !recoveryUploadRoot) {
      call.resume();
      callback(grpcError(grpc.status.FAILED_PRECONDITION, "RECOVERY_ARTIFACT_STORE_UNAVAILABLE"), null);
      return;
    }
    const maxBytes = options.recoveryUploadMaxBytes ?? 64 * 1024 * 1024;
    let upload: WorkspaceRecoveryUpload | null = null;
    let uploadId = "";
    let manifestDigest = "";
    let totalBytes = -1;
    let finalSeen = false;
    let failed = false;
    let replayRef: WorkspaceRecoveryArtifactRef | null = null;

    const fail = (code: grpc.status, message: string) => {
      if (failed) return;
      failed = true;
      upload?.abort();
      upload = null;
      callback(grpcError(code, message), null);
    };

    call.on("data", (chunk: UploadWorkspaceRecoveryArtifactRequest) => {
      if (failed) return;
      try {
        requireIdentityMatch(workerId, chunk.worker_id);
        if (finalSeen) {
          fail(grpc.status.FAILED_PRECONDITION, "INVALID_RECOVERY_UPLOAD");
          return;
        }
        const chunkUploadId = chunk.upload_id?.trim() ?? "";
        const chunkDigest = chunk.manifest_digest?.trim().toLowerCase() ?? "";
        const chunkTotal = Number(chunk.total_bytes);
        const sequence = Number(chunk.sequence);
        if (
          !chunkUploadId ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(chunkUploadId) ||
          !/^[a-f0-9]{64}$/.test(chunkDigest) ||
          !Number.isSafeInteger(chunkTotal) ||
          chunkTotal < 0 ||
          !Number.isSafeInteger(sequence) ||
          sequence < 0
        ) {
          fail(grpc.status.FAILED_PRECONDITION, "INVALID_RECOVERY_UPLOAD");
          return;
        }
        if (!upload && !replayRef) {
          uploadId = chunkUploadId;
          manifestDigest = chunkDigest;
          totalBytes = chunkTotal;
          const existing = completedRecoveryUploads.get(uploadId);
          if (existing) {
            if (existing.workerId !== workerId || existing.uploadDigest !== manifestDigest) {
              fail(grpc.status.FAILED_PRECONDITION, "RECOVERY_UPLOAD_CONFLICT");
              return;
            }
            replayRef = existing.ref;
          } else {
            upload = new WorkspaceRecoveryUpload(recoveryUploadRoot, {
              totalBytes,
              digest: manifestDigest,
              maxBytes,
            });
          }
        } else if (uploadId !== chunkUploadId || manifestDigest !== chunkDigest || totalBytes !== chunkTotal) {
          fail(grpc.status.FAILED_PRECONDITION, "INVALID_RECOVERY_UPLOAD");
          return;
        }
        if (!replayRef && upload) {
          const bytes = Buffer.isBuffer(chunk.chunk_bytes) ? chunk.chunk_bytes : Buffer.from(chunk.chunk_bytes ?? []);
          if (bytes.length > 0 || totalBytes > 0) {
            upload.append(sequence, bytes);
          }
        }
        if (chunk.final_chunk) {
          finalSeen = true;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "INVALID_RECOVERY_UPLOAD";
        fail(grpc.status.FAILED_PRECONDITION, message);
      }
    });

    call.on("error", () => {
      if (failed) return;
      failed = true;
      upload?.abort();
      upload = null;
    });

    call.on("end", () => {
      if (failed) return;
      try {
        if (!finalSeen || (!replayRef && !upload)) {
          fail(grpc.status.FAILED_PRECONDITION, "INVALID_RECOVERY_UPLOAD");
          return;
        }
        let ref: WorkspaceRecoveryArtifactRef;
        if (replayRef) {
          ref = replayRef;
        } else {
          const payloadBytes = upload!.finish();
          upload = null;
          const artifactInput = decodeWorkspaceRecoveryArtifactUpload(payloadBytes);
          ref = recoveryArtifactStore.create(artifactInput);
          completedRecoveryUploads.set(uploadId, { workerId, uploadDigest: manifestDigest, ref });
        }
        callback(null, {
          artifact_id: ref.artifactId,
          manifest_digest: ref.manifestDigest,
          created_at: String(ref.createdAt),
          byte_length: String(ref.byteLength),
          version: ref.version,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "INVALID_RECOVERY_UPLOAD";
        fail(grpc.status.FAILED_PRECONDITION, message);
      }
    });
  };

  const freezeWorkspaceBase: UnaryHandler<FreezeWorkspaceBaseRequest, FreezeWorkspaceBaseResponse> = (
    call,
    callback,
  ) => {
    try {
      const workerId = authenticatedWorkerId(workers, call.metadata);
      requireIdentityMatch(workerId, call.request.worker_id);
      if (!options.workStore) {
        throw grpcError(grpc.status.FAILED_PRECONDITION, "WORK_STORE_UNAVAILABLE");
      }
      const freezeSchemaVersion = Number(call.request.freeze_schema_version ?? 0);
      if (freezeSchemaVersion !== 0) {
        if (freezeSchemaVersion !== 1) {
          throw grpcError(grpc.status.FAILED_PRECONDITION, "UNSUPPORTED_FREEZE_SCHEMA_VERSION");
        }
        if (!options.recoveryArtifactStore) {
          throw grpcError(grpc.status.FAILED_PRECONDITION, "RECOVERY_ARTIFACT_STORE_UNAVAILABLE");
        }
        const uploadId = call.request.recovery_upload_id?.trim() ?? "";
        const completed = completedRecoveryUploads.get(uploadId);
        if (!uploadId || !completed || completed.workerId !== workerId) {
          throw grpcError(grpc.status.FAILED_PRECONDITION, "WORKSPACE_RECOVERY_ARTIFACT_REQUIRED");
        }
        let baselines: WorkspaceRepositoryBaseInfo[];
        try {
          const parsed = JSON.parse(call.request.observed_repositories_json ?? "");
          if (!Array.isArray(parsed) || parsed.length === 0) {
            throw new Error("INVALID_OBSERVED_REPOSITORIES");
          }
          baselines = parsed as WorkspaceRepositoryBaseInfo[];
        } catch {
          throw grpcError(grpc.status.FAILED_PRECONDITION, "INVALID_OBSERVED_REPOSITORIES");
        }
        const result = options.workStore.freezeAuthorizedWorkspaceBaseline({
          workerId,
          workspaceKey: call.request.workspace_key,
          runId: call.request.run_id,
          taskFencing: Number(call.request.fencing),
          targetRef: call.request.target_ref?.trim() ?? "",
          targetFencing: Number(call.request.target_fencing ?? 0),
          targetConfigRevision: call.request.target_config_revision?.trim() ?? "",
          baselines,
          recoveryArtifactStore: options.recoveryArtifactStore,
          recoveryArtifact: completed.ref,
          restoreRecordStore: options.restoreRecordStore,
        });
        if (options.restoreRecordStore && !result.alreadyFrozen) {
          const now = Date.now();
          try {
            const inspected = options.recoveryArtifactStore.inspect(
              completed.ref.artifactId,
              completed.ref.manifestDigest,
            );
            options.restoreRecordStore.register({
              workAttemptId: result.record.workAttemptId,
              workItemId: result.record.workItemId,
              physicalWorkspaceId: inspected.physicalWorkspaceId,
              workspaceKey: result.record.workspaceKey,
              artifactId: completed.ref.artifactId,
              manifestDigest: completed.ref.manifestDigest,
              createdAt: now,
              expiresAt: now + 7 * 24 * 3600_000,
              status: "available",
              updatedAt: now,
            });
          } catch {
            /* idempotent conflict or non-fatal restore metadata registration */
          }
        }
        const first = result.record.repositories[0]?.baseline;
        callback(null, {
          already_frozen: result.alreadyFrozen,
          base_commit: first?.baseCommit ?? "",
          branch: first?.branch ?? "",
          detached: first?.detached ?? false,
          initial_summary_json: first ? JSON.stringify(first.initialSummary) : "{}",
          repositories_json: JSON.stringify(result.record.repositories.map((item) => item.baseline)),
          freeze_schema_version: 1,
          freeze_record_json: JSON.stringify(result.record),
        });
        return;
      }
      const targetRef = call.request.target_ref?.trim() ?? "";
      if (targetRef) {
        const targetFencing = Number(call.request.target_fencing ?? 0);
        options.workStore.getExecutionTargetLeaseStore().verifyActive({
          targetRef,
          workerId,
          fencing: targetFencing,
        });
      }
      if (call.request.repositories_json || tasks.hasMultiRepositoryTaskForWorkspace(call.request.workspace_key)) {
        throw grpcError(grpc.status.FAILED_PRECONDITION, "MULTI_REPO_EXECUTION_NOT_SUPPORTED");
      }
      const result = options.workStore.freezeWorkspaceBase({
        workspaceKey: call.request.workspace_key,
        ownerWorkerId: workerId,
        runId: call.request.run_id,
        repositoryIdentity: call.request.repository_identity,
        baseCommit: call.request.base_commit,
        branch: call.request.branch,
        detached: call.request.detached === true,
        initialSummaryJson: call.request.initial_summary_json,
      });
      callback(null, {
        already_frozen: result.alreadyFrozen,
        base_commit: result.baseCommit,
        branch: result.branch,
        detached: result.detached,
        initial_summary_json: result.initialSummaryJson,
        repositories_json: result.repositoriesJson ?? "",
      });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error) {
        callback(error as grpc.ServiceError, null);
        return;
      }
      const message = error instanceof Error ? error.message : "FREEZE_WORKSPACE_BASE_FAILED";
      const code =
        message === "WORKSPACE_BASE_CONFLICT" ||
        message === "WORKSPACE_PRIOR_RESTORE_REQUIRED" ||
        message === "WORKSPACE_RESTORED_BASELINE_DRIFT" ||
        message === "MULTI_REPO_EXECUTION_NOT_SUPPORTED" ||
        message === "WORKSPACE_OWNER_MISMATCH" ||
        message.startsWith("WORKSPACE_FREEZE_") ||
        message.startsWith("WORKSPACE_BASELINE_") ||
        message.startsWith("WORKSPACE_RECOVERY_") ||
        message.startsWith("INVALID_WORKSPACE_") ||
        message.startsWith("TARGET_LEASE_") ||
        message.startsWith("TARGET_QUARANTINED")
          ? grpc.status.FAILED_PRECONDITION
          : message === "WORKSPACE_NOT_FOUND"
            ? grpc.status.NOT_FOUND
            : message === "INVALID_BASE_COMMIT"
              ? grpc.status.INVALID_ARGUMENT
              : grpc.status.INTERNAL;
      callback(grpcError(code, message), null);
    }
  };

  server.addService(proto.expert.v1.ExpertWorkerService.service, {
    RegisterWorker: registerWorker,
    SyncTargetCapabilities: syncTargetCapabilities,
    ClaimTask: claimTask,
    RenewLease: renewLease,
    RenewOperationLease: renewOperationLease,
    UploadWorkspaceRecoveryArtifact: uploadWorkspaceRecoveryArtifact,
    FreezeWorkspaceBase: freezeWorkspaceBase,
    CompleteTask: completeTask,
    FailTask: failTask,
    ReportTaskStage: reportTaskStage,
    ClaimWorkspaceCleanup: claimWorkspaceCleanup,
    CompleteWorkspaceCleanup: completeWorkspaceCleanup,
    ClaimPublicationOperation: claimPublicationOperation,
    CompletePublicationOperation: completePublicationOperation,
    ClaimChangeRequestOperation: claimChangeRequestOperation,
    CompleteChangeRequestOperation: completeChangeRequestOperation,
  });

  const serverCredentials = options.tls
    ? grpc.ServerCredentials.createSsl(
        options.tls.ca,
        [{ private_key: options.tls.key, cert_chain: options.tls.cert }],
        options.tls.requireClientCertificate ?? true,
      )
    : grpc.ServerCredentials.createInsecure();
  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync(address, serverCredentials, (error, boundPort) => {
      if (error) reject(error);
      else resolve(boundPort);
    });
  });
  const host = address.slice(0, address.lastIndexOf(":"));
  return {
    address: `${host}:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.tryShutdown((error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
  };
}

function unary<Response>(
  invoke: (callback: (error: grpc.ServiceError | null, response: Response) => void) => grpc.ClientUnaryCall,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    invoke((error, response) => {
      if (error) reject(error);
      else resolve(response);
    });
  });
}

function parseClaimModelConfig(value: string) {
  try {
    const config = JSON.parse(value) as {
      providerId?: unknown;
      model?: unknown;
      baseUrl?: unknown;
      wireApi?: unknown;
      credentialRef?: unknown;
      allowedEnvNames?: unknown;
    };
    if (
      typeof config.providerId !== "string" ||
      typeof config.model !== "string" ||
      typeof config.baseUrl !== "string" ||
      (config.wireApi !== "responses" && config.wireApi !== "anthropic-messages") ||
      !Array.isArray(config.allowedEnvNames) ||
      config.allowedEnvNames.some((name) => typeof name !== "string")
    )
      throw new Error();
    if (config.credentialRef !== undefined && typeof config.credentialRef !== "string") throw new Error();
    return config as import("./expert-store.js").ExpertModelConfig;
  } catch {
    throw new Error("INVALID_CLAIM_MODEL_CONFIG");
  }
}

function parseClaimDeploymentSnapshot(value: string): DeploymentTaskSnapshot {
  let result: DeploymentTaskSnapshot;
  try {
    result = JSON.parse(value) as DeploymentTaskSnapshot;
  } catch {
    throw new Error("INVALID_CLAIM_DEPLOYMENT_SNAPSHOT");
  }
  const hasValidMultiRepoAuth =
    result?.repository === null &&
    result.workspaceAuthorization?.version === 1 &&
    Array.isArray(result.workspaceAuthorization.repositories) &&
    result.workspaceAuthorization.repositories.length > 0;
  if (
    !result ||
    !result.deploymentId ||
    !Number.isSafeInteger(result.configVersion) ||
    (!result.repository && !hasValidMultiRepoAuth) ||
    !result.executor ||
    !["claude", "codex"].includes(result.executor.backend)
  )
    throw new Error("INVALID_CLAIM_DEPLOYMENT_SNAPSHOT");
  return result;
}

export async function requestWorkerBootstrap(
  address: string,
  bootstrapToken: string,
  workerId: string,
  capabilities: string[],
  proposedCredential: string,
  options: GrpcClientOptions = {},
): Promise<RegisterWorkerResponse> {
  const proto = loadWorkerProto();
  if ((options.tls?.cert && !options.tls.key) || (options.tls?.key && !options.tls.cert)) {
    throw new Error("INVALID_TLS_CLIENT_CONFIG");
  }
  const credentials = options.tls
    ? grpc.credentials.createSsl(options.tls.ca, options.tls.key, options.tls.cert)
    : grpc.credentials.createInsecure();
  const client = new proto.expert.v1.ExpertWorkerService(address, credentials);
  const metadata = new grpc.Metadata();
  metadata.set("authorization", `Bootstrap ${bootstrapToken}`);
  try {
    return await unary<RegisterWorkerResponse>((callback) =>
      client.RegisterWorker(
        { worker_id: workerId, capabilities, proposed_credential: proposedCredential },
        metadata,
        callback,
      ),
    );
  } finally {
    client.close();
  }
}

export class ExpertWorkerClient {
  private readonly client: WorkerServiceClient;
  private readonly metadata: grpc.Metadata;
  private readonly supportedBackend?: "claude" | "codex";
  private readonly supportedRuntimeProfiles: string[];
  private readonly supportedWorkspacePermissionModels: Array<"shared-gid-v1" | "single-uid-v2">;
  private readonly supportedTargetRefs: string[];
  private readonly supportedTaskSchemaVersions: number[];
  private readonly supportedTargetsJson: string;

  constructor(address: string, identity: { workerId: string; credential: string }, options: GrpcClientOptions = {}) {
    const proto = loadWorkerProto();
    if ((options.tls?.cert && !options.tls.key) || (options.tls?.key && !options.tls.cert)) {
      throw new Error("INVALID_TLS_CLIENT_CONFIG");
    }
    const credentials = options.tls
      ? grpc.credentials.createSsl(options.tls.ca, options.tls.key, options.tls.cert)
      : grpc.credentials.createInsecure();
    this.client = new proto.expert.v1.ExpertWorkerService(address, credentials);
    this.metadata = new grpc.Metadata();
    this.metadata.set("x-expert-worker-id", identity.workerId);
    this.metadata.set("authorization", `Bearer ${identity.credential}`);
    this.supportedBackend = options.supportedBackend;
    this.supportedRuntimeProfiles = options.supportedRuntimeProfiles ?? [];
    this.supportedWorkspacePermissionModels = options.supportedWorkspacePermissionModels ?? [];
    this.supportedTargetRefs = options.supportedTargetRefs ?? [];
    this.supportedTaskSchemaVersions = options.supportedTaskSchemaVersions ?? [1, 2];
    this.supportedTargetsJson = options.supportedTargetsJson ?? "";
  }

  syncTargetCapabilities(workerId: string, targets: SshTargetCapabilitySummary[]): Promise<Empty> {
    return unary((callback) =>
      this.client.SyncTargetCapabilities(
        {
          worker_id: workerId,
          targets_json: JSON.stringify(targets),
          supported_backend: this.supportedBackend,
          supported_runtime_profiles: this.supportedRuntimeProfiles,
        },
        this.metadata,
        callback,
      ),
    );
  }

  renewOperationLease(request: {
    workerId: string;
    operationKind: "task" | "publication" | "workspace_cleanup";
    operationId: string;
    operationFencing: number;
    targetRef?: string;
    targetFencing?: number;
    scope?: "workspace" | "run";
    runId?: string;
  }): Promise<RenewOperationLeaseResponse> {
    return unary((callback) =>
      this.client.RenewOperationLease(
        {
          worker_id: request.workerId,
          operation_kind: request.operationKind,
          operation_id: request.operationId,
          operation_fencing: String(request.operationFencing),
          target_ref: request.targetRef ?? "",
          target_fencing: request.targetFencing !== undefined ? String(request.targetFencing) : "0",
          scope: request.scope ?? "",
          run_id: request.runId ?? "",
        },
        this.metadata,
        callback,
      ),
    );
  }

  uploadWorkspaceRecoveryArtifact(request: {
    workerId: string;
    uploadId: string;
    manifestDigest: string;
    totalBytes: number;
    chunks: Buffer[];
  }): Promise<UploadWorkspaceRecoveryArtifactResponse> {
    return new Promise((resolve, reject) => {
      const stream = this.client.UploadWorkspaceRecoveryArtifact(this.metadata, (error, response) => {
        if (error) reject(error);
        else resolve(response);
      });
      const chunks = request.chunks.length > 0 ? request.chunks : [Buffer.alloc(0)];
      chunks.forEach((chunk, index) => {
        stream.write({
          worker_id: request.workerId,
          upload_id: request.uploadId,
          sequence: String(index),
          chunk_bytes: chunk,
          final_chunk: index === chunks.length - 1,
          manifest_digest: request.manifestDigest,
          total_bytes: String(request.totalBytes),
        });
      });
      stream.end();
    });
  }

  freezeWorkspaceBase(request: {
    workerId: string;
    workspaceKey: string;
    runId: string;
    fencing: number;
    targetRef?: string;
    targetFencing?: number;
    repositoryIdentity: string;
    baseCommit: string;
    branch: string;
    detached: boolean;
    initialSummaryJson: string;
    repositoriesJson?: string;
    freezeSchemaVersion?: number;
    recoveryUploadId?: string;
    observedRepositoriesJson?: string;
    targetConfigRevision?: string;
  }): Promise<FreezeWorkspaceBaseResponse> {
    return unary((callback) =>
      this.client.FreezeWorkspaceBase(
        {
          worker_id: request.workerId,
          workspace_key: request.workspaceKey,
          run_id: request.runId,
          fencing: String(request.fencing),
          target_ref: request.targetRef ?? "",
          target_fencing: request.targetFencing !== undefined ? String(request.targetFencing) : "0",
          repository_identity: request.repositoryIdentity,
          base_commit: request.baseCommit,
          branch: request.branch,
          detached: request.detached,
          initial_summary_json: request.initialSummaryJson,
          repositories_json: request.repositoriesJson ?? "",
          freeze_schema_version: request.freezeSchemaVersion ?? 0,
          recovery_upload_id: request.recoveryUploadId ?? "",
          observed_repositories_json: request.observedRepositoriesJson ?? "",
          target_config_revision: request.targetConfigRevision ?? "",
        },
        this.metadata,
        callback,
      ),
    );
  }

  async claimTask(workerId: string, expertId: string, capability = expertId): Promise<Claim | null> {
    const response = await unary<ClaimTaskResponse>((callback) =>
      this.client.ClaimTask(
        {
          worker_id: workerId,
          capability,
          expert_id: expertId,
          supported_backend: this.supportedBackend,
          supported_runtime_profiles: this.supportedRuntimeProfiles,
          supported_workspace_permission_models: this.supportedWorkspacePermissionModels,
          supported_target_refs: this.supportedTargetRefs,
          supported_task_schema_versions: this.supportedTaskSchemaVersions,
          supported_targets_json: this.supportedTargetsJson,
        },
        this.metadata,
        callback,
      ),
    );
    if (!response.has_task) return null;
    const fencing = Number(response.fencing);
    if (!response.task_id || !response.run_id || !response.problem || !Number.isSafeInteger(fencing)) {
      throw new Error("INVALID_CLAIM_RESPONSE");
    }
    return {
      workerId,
      taskId: response.task_id,
      runId: response.run_id,
      fencing,
      problem: response.problem,
      executionKind: response.execution_kind === "verification" ? "verification" : "agent",
      executionWorkspaceAccess:
        response.execution_workspace_access === "read-only" || response.execution_workspace_access === "read-write"
          ? response.execution_workspace_access
          : null,
      repositoryId: response.repository_id || null,
      ...(response.repository_url ? { repositoryUrl: response.repository_url } : {}),
      ...(response.repository_branch ? { repositoryBranch: response.repository_branch } : {}),
      ...(response.repository_credential_ref ? { repositoryCredentialRef: response.repository_credential_ref } : {}),
      ...(response.repository_git_proxy_url ? { repositoryGitProxyUrl: response.repository_git_proxy_url } : {}),
      ...(response.model_config_json ? { modelConfig: parseClaimModelConfig(response.model_config_json) } : {}),
      ...(response.deployment_snapshot_json
        ? { deploymentSnapshot: parseClaimDeploymentSnapshot(response.deployment_snapshot_json) }
        : {}),
      ...(response.workspace_key ? { workspaceKey: response.workspace_key } : {}),
      ...(response.work_item_id ? { workItemId: response.work_item_id } : {}),
      ...(response.work_attempt_id ? { workAttemptId: response.work_attempt_id } : {}),
      ...(response.collaboration_context_token ? { collaborationToken: response.collaboration_context_token } : {}),
      ...(Number(response.environment_revision) > 0 &&
      response.environment_image &&
      response.environment_image_digest &&
      response.environment_identity
        ? {
            environmentRevision: Number(response.environment_revision),
            environmentImage: response.environment_image,
            environmentImageDigest: response.environment_image_digest,
            environmentIdentity: response.environment_identity,
          }
        : {}),
      ...(response.workspace_permission_model === "shared-gid-v1"
        ? { workspacePermissionModel: "shared-gid-v1" as const, workspaceOwnerUid: null, workspaceOwnerGid: null }
        : response.workspace_permission_model === "single-uid-v2"
          ? (() => {
              const uid = Number(response.workspace_owner_uid);
              const gid = Number(response.workspace_owner_gid);
              if (uid === 0 && gid === 0) {
                return {
                  workspacePermissionModel: "single-uid-v2" as const,
                  workspaceOwnerUid: null,
                  workspaceOwnerGid: null,
                };
              }
              if (!Number.isSafeInteger(uid) || uid <= 0 || !Number.isSafeInteger(gid) || gid <= 0)
                throw new Error("INVALID_CLAIM_RESPONSE");
              return {
                workspacePermissionModel: "single-uid-v2" as const,
                workspaceOwnerUid: uid,
                workspaceOwnerGid: gid,
              };
            })()
          : {}),
      ...(response.validation_snapshot_json
        ? {
            validationSnapshot: normalizeVerificationPolicy(JSON.parse(response.validation_snapshot_json), {
              allowInternalTargetCommand: true,
            }),
          }
        : {}),
      ...(response.runtime_session_id ? { runtimeSessionId: response.runtime_session_id } : {}),
      ...(response.execution_environment_json
        ? { executionEnvironment: JSON.parse(response.execution_environment_json) }
        : {}),
      ...(response.target_ref ? { targetRef: response.target_ref } : {}),
      ...(response.target_fencing && Number(response.target_fencing) > 0
        ? { targetFencing: Number(response.target_fencing) }
        : {}),
      ...(response.target_lease_until && Number(response.target_lease_until) > 0
        ? { targetLeaseUntil: Number(response.target_lease_until) }
        : {}),
      ...(response.lease_until && Number(response.lease_until) > 0 ? { leaseUntil: Number(response.lease_until) } : {}),
      ...(response.session_generation && Number(response.session_generation) > 0
        ? { sessionGeneration: Number(response.session_generation) }
        : {}),
      ...(response.session_role === "developer" || response.session_role === "reviewer"
        ? { sessionRole: response.session_role }
        : {}),
      ...(response.base_commit ? { baseCommit: response.base_commit } : {}),
      ...(response.workspace_baseline_json ? { workspaceBaseline: JSON.parse(response.workspace_baseline_json) } : {}),
    };
  }

  async claimPublicationOperation(workerId: string): Promise<PublicationOperationLease | null> {
    const response = await unary<PublicationOperationClaimResponse>((callback) =>
      this.client.ClaimPublicationOperation({ worker_id: workerId }, this.metadata, callback),
    );
    if (!response.has_operation) return null;
    const fencing = Number(response.fencing);
    const commitTimestamp = Number(response.commit_timestamp);
    if (
      !response.publication_id ||
      (response.operation !== "prepare" && response.operation !== "push" && response.operation !== "reconcile") ||
      !response.workspace_id ||
      !response.branch_name ||
      !response.source_subject_revision ||
      !response.base_commit ||
      !Number.isSafeInteger(fencing) ||
      fencing < 1 ||
      !Number.isSafeInteger(commitTimestamp) ||
      commitTimestamp < 1
    ) {
      throw new Error("INVALID_PUBLICATION_OPERATION_RESPONSE");
    }
    let executionSnapshot: PublicationOperationLease["executionSnapshot"] = null;
    if (response.execution_snapshot_json) {
      try {
        executionSnapshot = JSON.parse(
          response.execution_snapshot_json,
        ) as PublicationOperationLease["executionSnapshot"];
      } catch {
        throw new Error("INVALID_PUBLICATION_OPERATION_RESPONSE");
      }
    }
    return {
      publicationId: response.publication_id,
      ownerWorkerId: workerId,
      operation: response.operation,
      fencing,
      workspaceId: response.workspace_id,
      branchName: response.branch_name,
      sourceSubjectRevision: response.source_subject_revision,
      baseCommit: response.base_commit,
      commitSha: response.commit_sha || null,
      treeSha: response.tree_sha || null,
      artifactRef: response.artifact_ref || null,
      pushRefspec: response.push_refspec || null,
      commitTimestamp,
      commitAuthorName: response.commit_author_name ?? "",
      commitAuthorEmail: response.commit_author_email ?? "",
      commitMessage: response.commit_message ?? "",
      executionSnapshot,
      ...(response.target_ref ? { targetRef: response.target_ref } : {}),
      ...(response.target_fencing && Number(response.target_fencing) > 0
        ? { targetFencing: Number(response.target_fencing) }
        : {}),
      ...(response.target_lease_until && Number(response.target_lease_until) > 0
        ? { targetLeaseUntil: Number(response.target_lease_until) }
        : {}),
    };
  }

  completePublicationOperation(claim: PublicationOperationLease, result: PublicationOperationResult): Promise<Empty> {
    return unary((callback) =>
      this.client.CompletePublicationOperation(
        {
          worker_id: claim.ownerWorkerId,
          publication_id: claim.publicationId,
          operation: claim.operation,
          fencing: String(claim.fencing),
          success: result.success,
          ...(result.success
            ? {
                commit_sha: result.commitSha ?? "",
                tree_sha: result.treeSha ?? "",
                artifact_ref: result.artifactRef ?? "",
                push_refspec: result.pushRefspec ?? "",
                remote_commit_sha: result.remoteCommitSha ?? "",
                remote_ref: result.remoteRef ?? "",
              }
            : {
                error_code: result.errorCode,
                error_context: result.errorContext ?? "",
              }),
          ...(claim.targetRef ? { target_ref: claim.targetRef } : {}),
          ...(claim.targetFencing ? { target_fencing: String(claim.targetFencing) } : {}),
        },
        this.metadata,
        callback,
      ),
    );
  }
  async claimChangeRequestOperation(workerId: string): Promise<ChangeRequestOperationLease | null> {
    const response = await unary<ChangeRequestOperationClaimResponse>((callback) =>
      this.client.ClaimChangeRequestOperation({ worker_id: workerId }, this.metadata, callback),
    );
    if (!response.has_operation) return null;
    const fencing = Number(response.fencing);
    if (
      !response.change_request_id ||
      !response.repository_identity ||
      !response.repository_url ||
      !response.head_branch ||
      !response.head_commit ||
      !response.base_branch ||
      !response.title ||
      !response.body ||
      !response.idempotency_key ||
      !response.credential_grant_ref ||
      !Number.isSafeInteger(fencing) ||
      fencing < 1
    ) {
      throw new Error("INVALID_CHANGE_REQUEST_OPERATION_RESPONSE");
    }
    return {
      changeRequestId: response.change_request_id,
      ownerWorkerId: workerId,
      claimantId: workerId,
      fencing,
      repositoryIdentity: response.repository_identity,
      repositoryUrl: response.repository_url,
      headBranch: response.head_branch,
      headCommit: response.head_commit,
      baseBranch: response.base_branch,
      title: response.title,
      body: response.body,
      idempotencyKey: response.idempotency_key,
      credentialGrantRef: response.credential_grant_ref,
    };
  }

  completeChangeRequestOperation(
    claim: ChangeRequestOperationLease,
    result: ChangeRequestOperationResult,
  ): Promise<Empty> {
    return unary((callback) =>
      this.client.CompleteChangeRequestOperation(
        {
          worker_id: claim.ownerWorkerId,
          change_request_id: claim.changeRequestId,
          fencing: String(claim.fencing),
          success: result.success,
          ...(result.success
            ? {
                provider: result.provider,
                external_id: result.externalId,
                url: result.url,
                head_commit: result.headCommit,
                base_branch: result.baseBranch,
              }
            : { error_code: result.errorCode }),
        },
        this.metadata,
        callback,
      ),
    );
  }

  async claimWorkspaceCleanup(workerId: string): Promise<import("./remote-worker.js").WorkspaceCleanupLease | null> {
    const response = await unary<WorkspaceCleanupClaimResponse>((callback) =>
      this.client.ClaimWorkspaceCleanup({ worker_id: workerId }, this.metadata, callback),
    );
    if (!response.has_cleanup) return null;
    const fencing = Number(response.fencing);
    if (!response.workspace_id || !response.workspace_key || !Number.isSafeInteger(fencing) || fencing < 1) {
      throw new Error("INVALID_WORKSPACE_CLEANUP_RESPONSE");
    }
    const permissionModel = response.permission_model || "shared-gid-v1";
    const ownerUid = Number(response.owner_uid);
    const ownerGid = Number(response.owner_gid);
    if (
      permissionModel !== "shared-gid-v1" &&
      (permissionModel !== "single-uid-v2" ||
        !Number.isSafeInteger(ownerUid) ||
        ownerUid <= 0 ||
        !Number.isSafeInteger(ownerGid) ||
        ownerGid <= 0)
    ) {
      throw new Error("INVALID_WORKSPACE_CLEANUP_RESPONSE");
    }
    return {
      workspaceId: response.workspace_id,
      workspaceKey: response.workspace_key,
      ownerWorkerId: workerId,
      permissionModel,
      ownerUid: permissionModel === "single-uid-v2" ? ownerUid : null,
      ownerGid: permissionModel === "single-uid-v2" ? ownerGid : null,
      removeWorkspace: response.remove_workspace !== false,
      fencing,
      ...(response.execution_environment_json
        ? { executionEnvironment: JSON.parse(response.execution_environment_json) }
        : {}),
      ...(response.scope === "run" || response.scope === "workspace" ? { scope: response.scope } : {}),
      ...(response.run_id ? { runId: response.run_id } : {}),
      ...(response.target_ref ? { targetRef: response.target_ref } : {}),
      ...(response.target_fencing && Number(response.target_fencing) > 0
        ? { targetFencing: Number(response.target_fencing) }
        : {}),
      ...(response.target_lease_until && Number(response.target_lease_until) > 0
        ? { targetLeaseUntil: Number(response.target_lease_until) }
        : {}),
      ...(response.lease_until && Number(response.lease_until) > 0 ? { leaseUntil: Number(response.lease_until) } : {}),
    };
  }

  completeWorkspaceCleanup(
    claim: import("./remote-worker.js").WorkspaceCleanupLease,
    success: boolean,
    errorCode = "",
  ): Promise<Empty> {
    return unary((callback) =>
      this.client.CompleteWorkspaceCleanup(
        {
          worker_id: claim.ownerWorkerId,
          workspace_id: claim.workspaceId,
          workspace_key: claim.workspaceKey,
          fencing: String(claim.fencing),
          success,
          error_code: errorCode,
          ...(claim.scope ? { scope: claim.scope } : {}),
          ...(claim.runId ? { run_id: claim.runId } : {}),
          ...(claim.targetRef ? { target_ref: claim.targetRef } : {}),
          ...(claim.targetFencing ? { target_fencing: String(claim.targetFencing) } : {}),
        },
        this.metadata,
        callback,
      ),
    );
  }

  renewLease(claim: Claim): Promise<LeaseResponse> {
    return unary((callback) => this.client.RenewLease(this.claimRequest(claim), this.metadata, callback));
  }

  completeTask(
    claim: Claim,
    result: string,
    source?: { repositoryUrl?: string; repositoryBranch?: string; commitSha?: string },
    verificationResults?: VerificationEvidenceResult[],
    workspaceChangeSummary?: WorkspaceChangeSummary,
    runtimeSessionId?: string,
    executionEnvironment?: ExecutionEnvironmentBinding,
  ): Promise<Empty> {
    return unary((callback) =>
      this.client.CompleteTask(
        {
          claim: this.claimRequest(claim),
          result,
          repository_url: source?.repositoryUrl ?? "",
          repository_branch: source?.repositoryBranch ?? "",
          commit_sha: source?.commitSha ?? "",
          verification_results_json: verificationResults?.length ? JSON.stringify(verificationResults) : "",
          workspace_change_summary_json: workspaceChangeSummary ? JSON.stringify(workspaceChangeSummary) : "",
          runtime_session_id: runtimeSessionId ?? "",
          execution_environment_json: executionEnvironment ? JSON.stringify(executionEnvironment) : "",
          ...(claim.targetRef ? { target_ref: claim.targetRef } : {}),
          ...(claim.targetFencing ? { target_fencing: String(claim.targetFencing) } : {}),
        },
        this.metadata,
        callback,
      ),
    );
  }

  reportTaskStage(
    claim: Claim,
    stage: string,
    details = "",
    activity?: { sequence: number; tool?: string; count?: number },
  ): Promise<Empty> {
    return unary((callback) =>
      this.client.ReportTaskStage(
        {
          claim: this.claimRequest(claim),
          stage,
          details,
          ...(activity
            ? { source_sequence: String(activity.sequence), tool_code: activity.tool ?? "", count: activity.count ?? 0 }
            : {}),
        },
        this.metadata,
        { deadline: Date.now() + 2_000 },
        callback,
      ),
    );
  }

  failTask(claim: Claim, reason: string, diagnostic?: ExecutorFailureDiagnostic): Promise<Empty> {
    return unary((callback) =>
      this.client.FailTask(
        {
          claim: this.claimRequest(claim),
          reason,
          diagnostic_json: diagnostic ? JSON.stringify(diagnostic) : "",
          ...(claim.targetRef ? { target_ref: claim.targetRef } : {}),
          ...(claim.targetFencing ? { target_fencing: String(claim.targetFencing) } : {}),
        },
        this.metadata,
        callback,
      ),
    );
  }

  close(): void {
    this.client.close();
  }

  private claimRequest(claim: Claim): LeaseRequest {
    return {
      worker_id: claim.workerId,
      task_id: claim.taskId,
      run_id: claim.runId,
      fencing: String(claim.fencing),
    };
  }
}
