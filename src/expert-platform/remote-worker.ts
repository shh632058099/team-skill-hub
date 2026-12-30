import type { Claim } from "./task-store.js";
import type { ExecutionEnvironmentBinding, VerificationEvidenceResult } from "./verification-policy.js";
import type { WorkspaceChangeSummary } from "./workspace-change-summary.js";
import { agentFailureReason, type AgentExecutionOutcome } from "./agent-execution-outcome.js";
import { safeExecutorFailureCode } from "./executor-failure.js";
import {
  executorFailureDiagnostic,
  isTransientExecutorFailure,
  type ExecutorFailureDiagnostic,
} from "./executor-diagnostic.js";
import type { PublicationOperationLease, PublicationOperationResult } from "./work-publication-store.js";
import type { ChangeRequestOperationLease, ChangeRequestOperationResult } from "./work-change-request-store.js";
import type { SshTargetCapabilitySummary, WorkspaceExecutionBinding } from "./ssh-target-config.js";

export type WorkerExecutionResult = {
  result: string;
  source?: { repositoryUrl?: string; repositoryBranch?: string; commitSha?: string };
  verificationResults?: VerificationEvidenceResult[];
  workspaceChangeSummary?: WorkspaceChangeSummary;
  runtimeSessionId?: string;
  executionEnvironment?: ExecutionEnvironmentBinding;
  executionOutcome?: AgentExecutionOutcome;
};

export type WorkspaceCleanupLease = {
  workspaceId: string;
  workspaceKey: string;
  ownerWorkerId: string;
  permissionModel: "shared-gid-v1" | "single-uid-v2";
  ownerUid: number | null;
  ownerGid: number | null;
  fencing: number;
  removeWorkspace: boolean;
  executionEnvironment?: WorkspaceExecutionBinding | null;
  scope?: "workspace" | "run";
  runId?: string | null;
  targetRef?: string | null;
  targetFencing?: number | null;
  targetLeaseUntil?: number | null;
  leaseUntil?: number | null;
};

export interface RemoteRestoreLease {
  requestId: string;
  workAttemptId: string;
  workItemId: string;
  physicalWorkspaceId: string;
  targetRef?: string;
  operation: "preview" | "apply";
  operator: string;
  fencing: number;
  artifactId: string;
  manifestDigest: string;
  recoveryArtifactBase64?: string;
}

export interface RemoteRestoreCompletionResult {
  success: boolean;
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
}

export interface RemoteWorkerClient {
  syncTargetCapabilities?(workerId: string, targets: SshTargetCapabilitySummary[]): Promise<unknown>;
  uploadWorkspaceRecoveryArtifact?(request: {
    workerId: string;
    uploadId: string;
    manifestDigest: string;
    totalBytes: number;
    chunks: Buffer[];
  }): Promise<unknown>;
  freezeWorkspaceBase?(request: {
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
  }): Promise<unknown>;
  renewOperationLease?(request: {
    workerId: string;
    operationKind: "task" | "publication" | "workspace_cleanup";
    operationId: string;
    operationFencing: number;
    targetRef?: string;
    targetFencing?: number;
    scope?: "workspace" | "run";
    runId?: string;
  }): Promise<unknown>;
  claimPublicationOperation?(workerId: string): Promise<PublicationOperationLease | null>;
  completePublicationOperation?(claim: PublicationOperationLease, result: PublicationOperationResult): Promise<unknown>;
  claimChangeRequestOperation?(workerId: string): Promise<ChangeRequestOperationLease | null>;
  completeChangeRequestOperation?(
    claim: ChangeRequestOperationLease,
    result: ChangeRequestOperationResult,
  ): Promise<unknown>;
  claimWorkspaceCleanup?(workerId: string): Promise<WorkspaceCleanupLease | null>;
  completeWorkspaceCleanup?(claim: WorkspaceCleanupLease, success: boolean, errorCode?: string): Promise<unknown>;
  claimRemoteRestore?(workerId: string): Promise<RemoteRestoreLease | null>;
  reportRemoteRestoreProgress?(
    claim: RemoteRestoreLease,
    entry: import("./workspace-restore-engine.js").WorkspaceRestoreLogEntry,
  ): Promise<unknown>;
  completeRemoteRestore?(claim: RemoteRestoreLease, result: RemoteRestoreCompletionResult): Promise<unknown>;
  claimTask(workerId: string, expertId: string, capability: string): Promise<Claim | null>;
  renewLease(claim: Claim): Promise<unknown>;
  completeTask(
    claim: Claim,
    result: string,
    source?: WorkerExecutionResult["source"],
    verificationResults?: VerificationEvidenceResult[],
    workspaceChangeSummary?: WorkspaceChangeSummary,
    runtimeSessionId?: string,
    executionEnvironment?: ExecutionEnvironmentBinding,
  ): Promise<unknown>;
  failTask(claim: Claim, reason: string, diagnostic?: ExecutorFailureDiagnostic): Promise<unknown>;
  reportTaskStage?(claim: Claim, stage: string, details?: string): Promise<unknown>;
}
export interface RemoteWorkerOptions {
  heartbeatMs?: number;
  expertId?: string;
  modelRetryDelaysMs?: readonly number[];
  completionRetryDelaysMs?: readonly number[];
}

type HubRpcFailure = {
  grpcCode?: number;
  reasonCode?: string;
};

function hubRpcFailure(error: unknown): HubRpcFailure {
  const candidate =
    error && typeof error === "object"
      ? (error as {
          code?: unknown;
          details?: unknown;
          message?: unknown;
          metadata?: { get?: (key: string) => unknown[] };
        })
      : {};
  const message = typeof candidate.message === "string" ? candidate.message : "";
  const parsed = /^(\d+)\s+[A-Z_]+:?\s*(.*)$/.exec(message);
  const grpcCode = typeof candidate.code === "number" ? candidate.code : parsed ? Number(parsed[1]) : undefined;
  const metadataGet =
    typeof candidate.metadata?.get === "function" ? candidate.metadata.get.bind(candidate.metadata) : undefined;
  const metadataReason = String(metadataGet?.("x-expert-error-code")?.[0] ?? "");
  const details = typeof candidate.details === "string" ? candidate.details : (parsed?.[2] ?? "");
  const reasonCandidate = metadataReason || details;
  const reasonCode = /^[A-Z][A-Z0-9_]{1,79}$/.test(reasonCandidate) ? reasonCandidate : undefined;
  return { ...(grpcCode === undefined ? {} : { grpcCode }), ...(reasonCode ? { reasonCode } : {}) };
}

function isTransientCompletionFailure(error: unknown): boolean {
  const code = hubRpcFailure(error).grpcCode;
  return code !== undefined && [4, 8, 10, 13, 14].includes(code);
}

async function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(done, delayMs);
    function done() {
      signal.removeEventListener("abort", aborted);
      resolve();
    }
    function aborted() {
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      reject(new Error("EXECUTOR_CANCELLED"));
    }
    signal.addEventListener("abort", aborted, { once: true });
  });
}

export async function runRemoteWorkerOnce(
  client: RemoteWorkerClient,
  workerId: string,
  capability: string,
  executor: (claim: Claim, signal: AbortSignal, modelAttempt?: number) => Promise<string | WorkerExecutionResult>,
  options: RemoteWorkerOptions = {},
): Promise<boolean> {
  const heartbeatMs = options.heartbeatMs ?? 10_000;
  if (!workerId.trim() || !capability.trim() || !Number.isFinite(heartbeatMs) || heartbeatMs <= 0) {
    throw new Error("INVALID_WORKER");
  }
  const expertId = options.expertId?.trim() || capability;
  const claim = await client.claimTask(workerId, expertId, capability);
  if (!claim) return false;

  const stage = async (name: string, details = "") => {
    if (!client.reportTaskStage) return;
    try {
      await client.reportTaskStage(claim, name, details);
    } catch {
      /* Diagnostics are best-effort and must not turn success into failure. */
    }
  };
  const controller = new AbortController();
  let leaseLost: Error | undefined;
  let cancellationRequested = false;
  let heartbeatInFlight = false;
  const heartbeat = setInterval(() => {
    if (heartbeatInFlight) return;
    heartbeatInFlight = true;
    const renewPromise =
      claim.targetRef && claim.targetFencing && client.renewOperationLease
        ? client.renewOperationLease({
            workerId,
            operationKind: "task",
            operationId: claim.taskId,
            operationFencing: claim.fencing,
            targetRef: claim.targetRef,
            targetFencing: claim.targetFencing,
            runId: claim.runId,
          })
        : client.renewLease(claim);
    void renewPromise
      .then((response) => {
        if (
          response &&
          typeof response === "object" &&
          "cancellation_requested" in response &&
          response.cancellation_requested === true
        ) {
          cancellationRequested = true;
          controller.abort();
        }
      })
      .catch(() => {
        if (!leaseLost) {
          leaseLost = new Error("WORKER_LEASE_LOST");
          controller.abort();
        }
      })
      .finally(() => {
        heartbeatInFlight = false;
      });
  }, heartbeatMs);

  try {
    let execution: string | WorkerExecutionResult;
    try {
      await stage("execution.started");
      const retryDelays = options.modelRetryDelaysMs ?? [1_000, 3_000];
      for (let attempt = 1; ; attempt++) {
        try {
          execution = await executor(claim, controller.signal, attempt);
          break;
        } catch (error) {
          if (leaseLost) throw leaseLost;
          if (
            cancellationRequested &&
            error instanceof Error &&
            (error.message === "EXECUTOR_CANCELLED" || error.message === "CODEX_CANCELLED")
          ) {
            await stage("execution.failed", "TASK_CANCELLED");
            await client.failTask(claim, "TASK_CANCELLED");
            return true;
          }
          const retryIndex = attempt - 1;
          if (isTransientExecutorFailure(error) && retryIndex < retryDelays.length) {
            const diagnostic = executorFailureDiagnostic(error);
            const code =
              diagnostic?.errorCode ??
              (error instanceof Error ? error.message.trim().split(/[:\s]/, 1)[0] : undefined) ??
              "MODEL_REQUEST_FAILED";
            const retryDiagnostic: ExecutorFailureDiagnostic = {
              ...(diagnostic ?? { errorCode: code, backend: "generic" as const }),
              retryable: true,
              retryAttempt: attempt,
              maxAttempts: retryDelays.length + 1,
            };
            await stage("model.retry", JSON.stringify(retryDiagnostic));
            await waitForRetry(retryDelays[retryIndex] ?? 0, controller.signal);
            continue;
          }

          const message = error instanceof Error ? error.message : "UNKNOWN_ERROR";
          const errorCode = message.split(/[:\s]/, 1)[0] ?? "UNKNOWN_ERROR";
          const safeExecutorCode = safeExecutorFailureCode(message);
          const forwardedCode = safeExecutorCode ?? "EXECUTION_FAILED";
          const diagnostic = executorFailureDiagnostic(error);
          const finalDiagnostic = diagnostic
            ? {
                ...diagnostic,
                retryable: isTransientExecutorFailure(error),
                retryAttempt: attempt,
                maxAttempts: retryDelays.length + 1,
              }
            : undefined;
          await stage("execution.failed", forwardedCode);
          console.error(
            JSON.stringify({
              event: "expert_worker.execution_failed",
              taskId: claim.taskId,
              expertId,
              errorCode: /^[A-Z0-9_]{1,80}$/.test(errorCode) ? errorCode : "UNCLASSIFIED",
            }),
          );
          await client.failTask(claim, forwardedCode, finalDiagnostic);
          return true;
        }
      }
      await stage("execution.completed");
    } catch (error) {
      if (leaseLost) throw leaseLost;
      throw error;
    }
    if (leaseLost) throw leaseLost;
    if (cancellationRequested) {
      await client.failTask(claim, "TASK_CANCELLED");
      return true;
    }
    const result = typeof execution === "string" ? execution : execution.result;
    const source = typeof execution === "string" ? undefined : execution.source;
    const verificationResults = typeof execution === "string" ? undefined : execution.verificationResults;
    const workspaceChangeSummary = typeof execution === "string" ? undefined : execution.workspaceChangeSummary;
    const runtimeSessionId = typeof execution === "string" ? undefined : execution.runtimeSessionId;
    const executionEnvironment = typeof execution === "string" ? undefined : execution.executionEnvironment;
    const executionOutcome = typeof execution === "string" ? undefined : execution.executionOutcome;
    if (executionOutcome && executionOutcome.status !== "succeeded") {
      await client.failTask(claim, agentFailureReason(result, executionOutcome));
      return true;
    }
    const completionRetryDelays = options.completionRetryDelaysMs ?? [250, 1_000, 3_000];
    for (let attempt = 1; ; attempt++) {
      try {
        await client.completeTask(
          claim,
          result,
          source,
          verificationResults,
          workspaceChangeSummary,
          runtimeSessionId,
          executionEnvironment,
        );
        return true;
      } catch (error) {
        const failure = hubRpcFailure(error);
        if (failure.grpcCode === 9 && failure.reasonCode === "STALE_ATTEMPT") throw error;
        if (failure.grpcCode === 9 && failure.reasonCode) {
          await stage("completion.failed", failure.reasonCode);
          await client.failTask(claim, failure.reasonCode);
          return true;
        }
        const retryIndex = attempt - 1;
        if (!isTransientCompletionFailure(error) || retryIndex >= completionRetryDelays.length) throw error;
        await stage(
          "completion.retry",
          JSON.stringify({
            ...(failure.grpcCode === undefined ? {} : { grpcCode: failure.grpcCode }),
            ...(failure.reasonCode ? { reasonCode: failure.reasonCode } : {}),
            retryAttempt: attempt,
            maxAttempts: completionRetryDelays.length + 1,
          }),
        );
        await waitForRetry(completionRetryDelays[retryIndex] ?? 0, controller.signal);
      }
    }
  } finally {
    clearInterval(heartbeat);
  }
}
