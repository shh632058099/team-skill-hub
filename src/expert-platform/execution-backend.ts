import type { WorkspaceExecutionBinding } from "./ssh-target-config.js";
import type { WorkspaceChangeSummary } from "./workspace-change-summary.js";

export interface ExecutionCommandRequest {
  cwd: string;
  argv: string[];
  env?: Record<string, string>;
  envSetupCommand?: string;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  runId?: string;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface ExecutionCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
}

export interface WorkspaceRepositoryBaseInfo {
  repositoryPath: string;
  repositoryIdentity: string;
  baseCommit: string;
  branch: string;
  detached: boolean;
  initialSummary: WorkspaceChangeSummary;
  initialDirtyDigests?: Record<string, string>;
  indexDigest: string;
  rawIndexDigest?: string;
  stagedPaths: string[];
  editablePaths: string[];
}

export interface WorkspaceBaseInfo {
  workspacePath: string;
  repositoryPath: string;
  baseCommit: string;
  branch: string;
  detached: boolean;
  repositoryIdentity: string;
  initialSummary: WorkspaceChangeSummary;
  initialDirtyDigests?: Record<string, string>;
  repositories?: WorkspaceRepositoryBaseInfo[];
}

export interface RemoteRunRecord {
  targetRef: string;
  targetConfigRevision: string;
  workspaceKey: string;
  runId: string;
  fencing: number;
  targetFencing: number;
  managedTempDir: string;
  pgid?: number;
  processStartTime?: string;
  status: "active" | "stopping" | "stopped" | "cleanup_pending" | "cleaned";
  createdAt: number;
  updatedAt: number;
}

export interface PublicationPrepareRequest {
  workspaceKey: string;
  repositoryPath: string;
  baseCommit: string;
  branchName: string;
  commitMessage: string;
  authorName: string;
  authorEmail: string;
  commitTimestamp?: number;
  approvedPaths: string[];
  expectedSummary?: WorkspaceChangeSummary;
  initialDirtyDigests?: Record<string, string>;
}

export interface PublicationPrepareResult {
  commitSha: string;
  treeSha: string;
  changedPaths: string[];
}

export interface PublicationPushRequest {
  workspaceKey: string;
  repositoryPath: string;
  remoteUrl: string;
  remoteName?: string;
  commitSha: string;
  pushRefspec: string;
  askpassToken?: string;
  username?: string;
  timeoutMs?: number;
}

export interface PublicationPushResult {
  alreadyPushed: boolean;
  remoteCommitSha: string;
  remoteRef: string;
}

export interface PublicationReconcileRequest {
  workspaceKey: string;
  repositoryPath: string;
  remoteUrl: string;
  remoteName?: string;
  targetRef: string;
  expectedCommitSha: string;
  askpassToken?: string;
  username?: string;
  timeoutMs?: number;
}

export interface PublicationReconcileResult {
  state: "matched" | "missing" | "conflict" | "unknown";
  remoteCommitSha: string | null;
  remoteRef: string;
  errorCode?: string;
}

export interface ExecutionBackendCleanupRequest {
  binding: WorkspaceExecutionBinding;
  scope: "workspace" | "run";
  runId?: string;
  managedTempDir?: string;
  removeWorkspace: boolean;
}

export interface ExecutionBackend {
  preflight(binding: WorkspaceExecutionBinding): Promise<{
    ok: boolean;
    uid: number;
    clis: string[];
    errorCode?: string;
    message?: string;
  }>;
  prepareWorkspace(binding: WorkspaceExecutionBinding, runId: string): Promise<WorkspaceBaseInfo>;
  exec(binding: WorkspaceExecutionBinding, req: ExecutionCommandRequest): Promise<ExecutionCommandResult>;
  collectChangeSummary(binding: WorkspaceExecutionBinding): Promise<WorkspaceChangeSummary>;
  preparePublication(
    binding: WorkspaceExecutionBinding,
    req: PublicationPrepareRequest,
  ): Promise<PublicationPrepareResult>;
  pushPublication(
    binding: WorkspaceExecutionBinding,
    req: PublicationPushRequest,
  ): Promise<PublicationPushResult>;
  reconcilePublication(
    binding: WorkspaceExecutionBinding,
    req: PublicationReconcileRequest,
  ): Promise<PublicationReconcileResult>;
  cleanupWorkspace(req: ExecutionBackendCleanupRequest): Promise<void>;
}
