import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Claim } from "./task-store.js";
import type { RemoteRunRecord } from "./execution-backend.js";
import { createDockerAgentExecutor, type DockerAgentExecutorOptions } from "./docker-agent-executor.js";
import { SshTargetExecutor, buildTargetEnvVars } from "./ssh-target-executor.js";
import {
  computeSshTargetConfigRevision,
  sshTargetCapabilitySummary,
  type SshTargetCapabilitySummary,
  type SshTargetConfig,
  type WorkspaceExecutionBinding,
} from "./ssh-target-config.js";
import { buildSshVerificationEvidence, resolveWorkerTargetCommand } from "./ssh-verification-adapter.js";
import { assertReadOnlyUnchanged, captureReadOnlySnapshot } from "./ssh-read-only-guard.js";
import { SshCommandTransport, shellQuote } from "./remote-command-transport.js";
import { sanitizeVerificationOutputTail, type VerificationEvidenceResult } from "./verification-policy.js";
import { buildClaudeArgs } from "./claude-runtime.js";
import { JsonlReader } from "./jsonl-reader.js";
import { classifyModelFailureEvent, mapExecutionActivity, StreamResultCollector } from "./execution-activity.js";
import { ExpertWorkerClient } from "./grpc-transport.js";
import { runRemoteWorkerOnce, type RemoteWorkerClient } from "./remote-worker.js";
import type { ExpertWorkerRuntimeConfig } from "./worker-runtime-config.js";
import { removeWorkspaceDirectory } from "./workspace-cleanup.js";
import {
  restoreWorkspaceItems,
  previewWorkspaceRestore,
  verifyRepositoryStatesInLock,
  type WorkspaceRestoreLogEntry,
} from "./workspace-restore-engine.js";
import { loadExpectedRepoStatesFromArtifact, loadRestoreItemsFromStores } from "./workspace-restore-http.js";
import { WorkspaceRecoveryArtifactStore } from "./workspace-recovery-artifact-store.js";
import { decodeWorkspaceRecoveryArtifactUpload } from "./workspace-recovery-upload-codec.js";
import { assertWorkspaceCleanupAllowed } from "./workspace-ownership-guard.js";
import {
  prepareGitPublication,
  pushGitPublication,
  type PrepareGitPublicationInput,
  type PreparedGitPublication,
  type PushGitPublicationInput,
  type PushGitPublicationResult,
} from "./git-publication-executor.js";
import {
  changeRequestProviderIdForRepositoryUrl,
  createGitChangeRequestProvider,
} from "./git-change-request-provider.js";
import type { ChangeRequestProvider } from "./change-request-provider.js";
import { assertWorkspaceProcessIdentity, supportsSingleUidWorkspace } from "./workspace-process-identity.js";
import { encodeWorkspaceRecoveryArtifactUpload } from "./workspace-recovery-upload-codec.js";
import { assertCompositeSubjectStable, computeWorkspaceSubjectRevision } from "./workspace-subject-revision.js";
import { validateWorkspaceDelta } from "./workspace-delta-guard.js";
import { captureRawWorkspaceIndex } from "./workspace-index-delta.js";
import {
  WorkspaceCheckpointStore,
  type WorkspacePathFingerprint,
  type WorkspaceRepositoryCheckpointState,
} from "./workspace-checkpoint-store.js";
import { WorkspacePhysicalLeaseStore } from "./workspace-physical-lease.js";
import {
  buildSshUnshareSandboxCommand,
  SSH_UNSHARE_SANDBOX_PROBE_SCRIPT,
  verifySshRoleWriteBoundary,
  type SshUnshareSandboxSpec,
  type WorkspaceExecutionRole,
} from "./workspace-role-isolation.js";
import type { WorkspaceChangeSummary } from "./workspace-change-summary.js";
import {
  cleanupExecutionEnvironmentImages,
  cleanupOrphanedExecutionEnvironmentImages,
} from "./execution-environment-installer.js";

interface ClosableRemoteWorkerClient extends RemoteWorkerClient {
  close(): void;
}

export interface ExpertWorkerRuntimeDependencies {
  createClient?: (config: ExpertWorkerRuntimeConfig) => ClosableRemoteWorkerClient;
  createExecutor?: (options: DockerAgentExecutorOptions) => ReturnType<typeof createDockerAgentExecutor>;
  createSshExecutor?: (binding: WorkspaceExecutionBinding & { kind: "ssh-target" }) => SshTargetExecutor;
  createSshRestoreTransport?: (target: SshTargetConfig) => Pick<SshCommandTransport, "exec">;
  preparePublication?: (input: PrepareGitPublicationInput) => Promise<PreparedGitPublication>;
  pushPublication?: (input: PushGitPublicationInput) => Promise<PushGitPublicationResult>;
  createChangeRequestProvider?: (
    repositoryUrl: string,
    credentials: ExpertWorkerRuntimeConfig["gitCredentialConfigs"],
  ) => ChangeRequestProvider;
  workerIdentity?: { uid: number; gid: number };
  cleanupExecutionEnvironment?: (workspaceKey: string) => Promise<void>;
  cleanupOrphanedExecutionEnvironment?: (input: {
    repositoryRoot: string;
    ownerWorkerId: string;
    now?: number;
    ttlMs?: number;
  }) => Promise<string[]>;
  verifySshRoleIsolation?: (input: {
    role: WorkspaceExecutionRole;
    target: SshTargetConfig | undefined;
    workspacePath: string;
  }) => Promise<void>;
  physicalLeaseStore?: WorkspacePhysicalLeaseStore;
  checkpointStore?: WorkspaceCheckpointStore;
}

export function workspacePermissionModelsForWorkerIdentity(identity: {
  uid: number;
  gid: number;
}): Array<"shared-gid-v1" | "single-uid-v2"> {
  return supportsSingleUidWorkspace(identity) ? ["shared-gid-v1", "single-uid-v2"] : ["shared-gid-v1"];
}

function recoveryJournalPath(repositoryRoot: string): string {
  return path.join(repositoryRoot, "ssh-recovery-records.json");
}

function readRecoveryRecords(repositoryRoot: string): RemoteRunRecord[] {
  const file = recoveryJournalPath(repositoryRoot);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as RemoteRunRecord[]) : [];
  } catch {
    return [];
  }
}

function writeRecoveryRecords(repositoryRoot: string, records: RemoteRunRecord[]): void {
  mkdirSync(repositoryRoot, { recursive: true });
  const file = recoveryJournalPath(repositoryRoot);
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(records, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

function upsertRecoveryRecord(repositoryRoot: string, record: RemoteRunRecord): void {
  const records = readRecoveryRecords(repositoryRoot);
  const idx = records.findIndex(
    (item) =>
      item.targetRef === record.targetRef && item.workspaceKey === record.workspaceKey && item.runId === record.runId,
  );
  if (idx >= 0) records[idx] = record;
  else records.push(record);
  writeRecoveryRecords(repositoryRoot, records);
}

function removeRecoveryRecord(repositoryRoot: string, targetRef: string, workspaceKey: string, runId: string): void {
  const records = readRecoveryRecords(repositoryRoot);
  const next = records.filter(
    (item) => !(item.targetRef === targetRef && item.workspaceKey === workspaceKey && item.runId === runId),
  );
  if (next.length !== records.length) {
    writeRecoveryRecords(repositoryRoot, next);
  }
}

export function resolveSshTargetExecutor(
  config: ExpertWorkerRuntimeConfig,
  binding: WorkspaceExecutionBinding & { kind: "ssh-target" },
): SshTargetExecutor {
  const target = (config.sshTargets ?? []).find((item) => item.targetRef === binding.targetRef);
  if (!target) {
    throw new Error(`SSH_TARGET_NOT_CONFIGURED: ${binding.targetRef}`);
  }
  const actualRevision = computeSshTargetConfigRevision(target);
  if (actualRevision !== binding.targetConfigRevision) {
    throw new Error("EXECUTION_BINDING_CONFIG_REVISION_MISMATCH");
  }
  return new SshTargetExecutor({
    target,
    onRegisterRunRecord: (record) => upsertRecoveryRecord(config.repositoryRoot, record),
    onUpdateRunRecord: (record) => upsertRecoveryRecord(config.repositoryRoot, record),
  });
}

export function createExpertWorkerRuntime(
  config: ExpertWorkerRuntimeConfig,
  dependencies: ExpertWorkerRuntimeDependencies = {},
): { runOnce(): Promise<boolean>; close(): void } {
  const workerIdentity = dependencies.workerIdentity ?? {
    uid: typeof process.getuid === "function" ? process.getuid() : 0,
    gid: typeof process.getgid === "function" ? process.getgid() : 0,
  };
  const multiRepoIsolationReady =
    config.enableMultiRepoExecution === true &&
    (config.multiRepoIsolationEnforced === true || Boolean(dependencies.verifySshRoleIsolation));
  let ownedPhysicalLeaseDb: DatabaseSync | null = null;
  let ownedCheckpointStore: WorkspaceCheckpointStore | null = null;
  let physicalLeaseStore = dependencies.physicalLeaseStore;
  let checkpointStore = dependencies.checkpointStore;
  const canonicalWorkspacePath = (rawPath: string): string => {
    try {
      return existsSync(rawPath) ? realpathSync(rawPath) : path.posix.normalize(rawPath);
    } catch {
      return path.posix.normalize(rawPath);
    }
  };
  if (config.enableMultiRepoExecution === true && (!physicalLeaseStore || !checkpointStore)) {
    const stateRoot = path.join(config.sharedTempRoot || config.repositoryRoot, "worker-state");
    try {
      mkdirSync(stateRoot, { recursive: true, mode: 0o750 });
      if (!physicalLeaseStore) {
        const leaseDbPath = config.physicalLeaseDbPath ?? path.join(stateRoot, "physical-leases.sqlite");
        mkdirSync(path.dirname(leaseDbPath), { recursive: true, mode: 0o750 });
        ownedPhysicalLeaseDb = new DatabaseSync(leaseDbPath);
        physicalLeaseStore = new WorkspacePhysicalLeaseStore(ownedPhysicalLeaseDb);
      }
      if (!checkpointStore) {
        const cpDbPath = config.checkpointDbPath ?? path.join(stateRoot, "checkpoints.sqlite");
        mkdirSync(path.dirname(cpDbPath), { recursive: true, mode: 0o750 });
        ownedCheckpointStore = new WorkspaceCheckpointStore(cpDbPath);
        checkpointStore = ownedCheckpointStore;
      }
    } catch {
      /* In read-only test harnesses without writable temp dirs, fall back to injected stores only. */
    }
  }
  if (physicalLeaseStore && config.multiRepoWorkspacePath && config.sshTargets?.length) {
    const canonicalDockerPath = canonicalWorkspacePath(config.multiRepoWorkspacePath);
    for (const target of config.sshTargets) {
      if (canonicalWorkspacePath(target.workspacePath) === canonicalDockerPath) {
        try {
          physicalLeaseStore.registerAlias(
            `docker:${canonicalDockerPath}`,
            `ssh:${target.targetRef}:${canonicalWorkspacePath(target.workspacePath)}`,
          );
        } catch {
          /* ignore duplicate alias registration */
        }
      }
    }
  }
  const supportedWorkspacePermissionModels = workspacePermissionModelsForWorkerIdentity(workerIdentity);
  const environmentGc =
    dependencies.cleanupOrphanedExecutionEnvironment ??
    (dependencies.createClient
      ? null
      : (input: { repositoryRoot: string; ownerWorkerId: string; now?: number; ttlMs?: number }) =>
          cleanupOrphanedExecutionEnvironmentImages(input));
  const environmentGcIntervalMs = 10 * 60 * 1000;
  let lastEnvironmentGcAt = 0;
  let sshTargetsSynced = false;
  const syncSshTargetsIfNeeded = async () => {
    if (sshTargetsSynced || !config.sshTargets?.length || !client.syncTargetCapabilities) return;
    sshTargetsSynced = true;
    const summaries: SshTargetCapabilitySummary[] = [];
    for (const target of config.sshTargets) {
      const binding: WorkspaceExecutionBinding = {
        workspaceKey: "__probe__",
        ownerWorkerId: config.workerId,
        kind: "ssh-target",
        targetRef: target.targetRef,
        targetConfigRevision: computeSshTargetConfigRevision(target),
      };
      try {
        const exec = new SshTargetExecutor({
          target,
          onRegisterRunRecord: (record) => upsertRecoveryRecord(config.repositoryRoot, record),
          onUpdateRunRecord: (record) => upsertRecoveryRecord(config.repositoryRoot, record),
        });
        const leftovers = readRecoveryRecords(config.repositoryRoot).filter(
          (rec) => rec.targetRef === target.targetRef && rec.status !== "cleaned",
        );
        let recoveryBlockedReason: string | undefined;
        for (const rec of leftovers) {
          const stopped = await exec.inspectAndCancelRemoteRun(rec.workspaceKey, rec.runId);
          if (stopped.confirmedStopped) {
            await exec.cleanupWorkspace({
              binding: {
                workspaceKey: rec.workspaceKey,
                ownerWorkerId: config.workerId,
                kind: "ssh-target",
                targetRef: rec.targetRef,
                targetConfigRevision: computeSshTargetConfigRevision(target),
              },
              scope: "run",
              runId: rec.runId,
              managedTempDir: rec.managedTempDir,
              removeWorkspace: false,
            });
            removeRecoveryRecord(config.repositoryRoot, rec.targetRef, rec.workspaceKey, rec.runId);
          } else {
            recoveryBlockedReason = `RECOVERY_REQUIRED: unconfirmed remote run ${rec.runId}`;
            break;
          }
        }
        if (recoveryBlockedReason) {
          summaries.push(
            sshTargetCapabilitySummary(target, {
              clis: [],
              status: "unreachable",
              errorCode: "RECOVERY_REQUIRED",
              blockedReason: recoveryBlockedReason,
            }),
          );
          continue;
        }
        if (target.editablePaths !== undefined && !multiRepoIsolationReady) {
          summaries.push(
            sshTargetCapabilitySummary(target, {
              clis: [],
              status: "misconfigured",
              errorCode: config.enableMultiRepoExecution
                ? "MULTI_REPO_ISOLATION_UNAVAILABLE"
                : "MULTI_REPO_EXECUTION_NOT_SUPPORTED",
              blockedReason: "Multi-repository isolation and baseline support are not yet available on this worker",
            }),
          );
          continue;
        }
        const probe = await exec.preflight(binding);
        summaries.push(
          sshTargetCapabilitySummary(target, {
            clis: probe.clis,
            status: probe.ok ? "ready" : "unreachable",
            ...(probe.errorCode ? { errorCode: probe.errorCode } : {}),
            ...(probe.message ? { blockedReason: probe.message } : {}),
          }),
        );
      } catch (err) {
        summaries.push(
          sshTargetCapabilitySummary(target, {
            clis: [],
            status: "unreachable",
            errorCode: "SSH_PROBE_FAILED",
            blockedReason: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    }
    try {
      await client.syncTargetCapabilities(config.workerId, summaries);
    } catch {
      sshTargetsSynced = false;
    }
  };
  const tls =
    config.tlsCaPath && config.tlsCertPath && config.tlsKeyPath
      ? {
          ca: readFileSync(config.tlsCaPath),
          cert: readFileSync(config.tlsCertPath),
          key: readFileSync(config.tlsKeyPath),
        }
      : undefined;
  const client =
    dependencies.createClient?.(config) ??
    new ExpertWorkerClient(
      config.hubAddress,
      {
        workerId: config.workerId,
        credential: config.workerCredential,
      },
      {
        ...(tls ? { tls } : {}),
        supportedBackend: config.executorBackend,
        supportedRuntimeProfiles: config.supportedRuntimeProfiles ?? [],
        supportedWorkspacePermissionModels,
        // Advertise v3 only when multi-repository isolation is explicitly enforced.
        supportedTaskSchemaVersions: multiRepoIsolationReady ? [1, 2, 3] : [1, 2],
        ...(config.sshTargets?.length ? { supportedTargetRefs: config.sshTargets.map((t) => t.targetRef) } : {}),
      },
    );
  let modelAttemptSequenceOffset = 0;
  const onActivity: NonNullable<DockerAgentExecutorOptions["onActivity"]> = async (
    claim,
    stage,
    sequence,
    tool,
    count,
    details,
  ) => {
    const activity =
      stage === "tool.activity"
        ? {
            sequence: sequence + modelAttemptSequenceOffset,
            ...(tool ? { tool } : {}),
            ...(count === undefined ? {} : { count }),
          }
        : { sequence: sequence + modelAttemptSequenceOffset };
    await client.reportTaskStage?.(claim, stage, details ?? "", activity);
  };

  const onStage: NonNullable<DockerAgentExecutorOptions["onStage"]> = async (claim, stage, details) => {
    const authoritative =
      stage === "workspace.ready" ||
      stage === "environment.install.requested" ||
      stage === "environment.snapshot.created";
    if (authoritative) {
      if (!client.reportTaskStage) throw new Error("AUTHORITATIVE_STAGE_REPORT_UNAVAILABLE");
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await client.reportTaskStage(claim, stage, details);
          return;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError instanceof Error ? lastError : new Error("AUTHORITATIVE_STAGE_REPORT_FAILED");
    }
    try {
      await client.reportTaskStage?.(claim, stage, details);
    } catch {
      /* Best effort; failed environment-release reports are recovered by the Hub lease TTL. */
    }
  };

  const executorOptions: DockerAgentExecutorOptions = {
    image: config.dockerImage,
    ...(config.executorBackend ? { backend: config.executorBackend } : {}),
    ...(config.executorBackend === "claude"
      ? { claudeModel: config.claudeModel ?? "sonnet", claudeMaxTurns: config.claudeMaxTurns ?? 100 }
      : {}),
    sourcePath: config.sourcePath,
    repositoryRoot: config.repositoryRoot,
    sharedTempRoot: config.sharedTempRoot,
    gitCredentialConfigs: config.gitCredentialConfigs,
    network: config.dockerNetwork,
    seccompProfile: config.dockerSeccompProfile,
    envNames: config.modelEnvNames,
    modelCredentialEnvNames: config.modelCredentialEnvNames,
    ...(config.mcpCredentialFiles ? { mcpCredentialFiles: config.mcpCredentialFiles } : {}),
    ...(config.mcpDefaultUrl ? { mcpDefaultUrl: config.mcpDefaultUrl } : {}),
    ...(config.codexAuthFilePath ? { authFilePath: config.codexAuthFilePath } : {}),
    ...(config.codexConfigFilePath ? { configFilePath: config.codexConfigFilePath } : {}),
    timeoutMs: config.taskTimeoutMs,
    workerIdentity,
    verificationTmpfsMb: config.verificationTmpfsMb ?? 1024,
    ...(config.taskIdleTimeoutMs !== undefined ? { idleTimeoutMs: config.taskIdleTimeoutMs } : {}),
    ...(config.enableMultiRepoExecution === true
      ? {
          ...(physicalLeaseStore ? { physicalLeaseStore } : {}),
          ...(checkpointStore ? { checkpointStore } : {}),
          workerId: config.workerId,
          resolveMultiRepoIsolation: (claim: Claim) => {
            const auth = claim.deploymentSnapshot?.workspaceAuthorization;
            if (!auth || !config.multiRepoWorkspacePath) return undefined;
            const role: WorkspaceExecutionRole =
              claim.executionKind === "verification"
                ? "build"
                : claim.executionWorkspaceAccess === "read-only"
                  ? "reviewer"
                  : "developer";
            const editablePaths = [
              ...new Set(
                auth.repositories.flatMap((repo) =>
                  repo.editablePaths.map((p) => (repo.repositoryPath === "." ? p : `${repo.repositoryPath}/${p}`)),
                ),
              ),
            ];
            const nestedRepositoryPaths = [
              ...new Set([
                ...(config.multiRepoNestedRepoPaths ?? []),
                ...auth.repositories.map((r) => r.repositoryPath).filter((p) => p !== "."),
              ]),
            ];
            const upperRepoCandidate = path.join(path.dirname(config.multiRepoWorkspacePath), ".repo");
            return {
              workspacePath: config.multiRepoWorkspacePath,
              role,
              editablePaths,
              writableBuildOutputPaths: config.multiRepoBuildDirs ?? ["build"],
              nestedRepositoryPaths,
              ...(existsSync(upperRepoCandidate) ? { upperRepoDirPath: upperRepoCandidate } : {}),
            };
          },
          onMultiRepoFreeze: (async ({ claim, workspacePath, repositories }) => {
            if (
              !client.uploadWorkspaceRecoveryArtifact ||
              !client.freezeWorkspaceBase ||
              !claim.workspaceKey ||
              !claim.workItemId ||
              !claim.workAttemptId
            ) {
              throw new Error("WORKSPACE_FREEZE_PREREQUISITES_MISSING");
            }
            const uploadRepos = repositories.map((repo) => {
              const repoRoot = repo.repositoryIdentity;
              const entries: import("./workspace-recovery-artifact-store.js").WorkspaceRecoveryEntryInput[] = [];
              const dirtyMap = repo.initialDirtyDigests ?? {};
              for (const [relPath, digestVal] of Object.entries(dirtyMap)) {
                const pathBytes = Buffer.from(relPath, "utf8");
                if (digestVal === "DELETED") {
                  entries.push({ pathBytes, baselineState: "absent" });
                  continue;
                }
                const fullPath = path.resolve(repoRoot, relPath);
                if (digestVal.startsWith("120000:")) {
                  entries.push({
                    pathBytes,
                    baselineState: "present",
                    type: "symlink",
                    mode: 0o120000,
                    linkTargetBytes: readlinkSync(fullPath, { encoding: "buffer" }),
                  });
                } else {
                  entries.push({
                    pathBytes,
                    baselineState: "present",
                    type: "file",
                    mode: lstatSync(fullPath).mode & 0o177777,
                    content: readFileSync(fullPath),
                  });
                }
              }
              const indexRel = execFileSync("git", ["-c", "safe.directory=*", "rev-parse", "--git-path", "index"], {
                cwd: repoRoot,
                encoding: "utf8",
              }).trim();
              return {
                repositoryId: repo.repositoryId,
                repositoryPath: repo.repositoryPath,
                baseCommit: repo.baseCommit,
                branch: repo.branch,
                detached: repo.detached,
                indexBytes: readFileSync(path.resolve(repoRoot, indexRel)),
                entries,
              };
            });
            const payload = encodeWorkspaceRecoveryArtifactUpload({
              physicalWorkspaceId: workspacePath,
              workItemId: claim.workItemId,
              workAttemptId: claim.workAttemptId,
              workspaceKey: claim.workspaceKey,
              repositories: uploadRepos,
            });
            const uploadId = `${claim.runId}:${claim.fencing}`;
            const chunkSize = 512 * 1024;
            const chunks: Buffer[] = [];
            for (let off = 0; off < payload.length; off += chunkSize) {
              chunks.push(payload.subarray(off, Math.min(off + chunkSize, payload.length)));
            }
            await client.uploadWorkspaceRecoveryArtifact({
              workerId: config.workerId,
              uploadId,
              manifestDigest: createHash("sha256").update(payload).digest("hex"),
              totalBytes: payload.length,
              chunks,
            });
            const response = await client.freezeWorkspaceBase({
              workerId: config.workerId,
              workspaceKey: claim.workspaceKey,
              runId: claim.runId,
              fencing: claim.fencing,
              repositoryIdentity: repositories[0]?.repositoryIdentity ?? workspacePath,
              baseCommit: repositories[0]?.baseCommit ?? "0".repeat(40),
              branch: repositories[0]?.branch ?? "HEAD",
              detached: repositories[0]?.detached ?? false,
              initialSummaryJson: "{}",
              freezeSchemaVersion: 1,
              recoveryUploadId: uploadId,
              observedRepositoriesJson: JSON.stringify(repositories),
            });
            const record = (response as { freeze_record_json?: string } | null)?.freeze_record_json;
            if (!record) throw new Error("WORKSPACE_BASELINE_RECORD_INVALID");
            return JSON.parse(record) as NonNullable<Claim["workspaceBaseline"]>;
          }) satisfies NonNullable<DockerAgentExecutorOptions["onMultiRepoFreeze"]>,
        }
      : {}),
    onActivity,
    onStage,
  };
  const executor = dependencies.createExecutor?.(executorOptions) ?? createDockerAgentExecutor(executorOptions);

  const preparePublication = dependencies.preparePublication ?? prepareGitPublication;
  const pushPublication = dependencies.pushPublication ?? pushGitPublication;
  const createChangeRequestProvider = dependencies.createChangeRequestProvider ?? createGitChangeRequestProvider;

  const resolveHttpsPushAuth = (credentialRef?: string): { askpassToken?: string; username?: string } => {
    if (!credentialRef) return {};
    const cred = config.gitCredentialConfigs[credentialRef];
    if (!cred || cred.type !== "https-token") return {};
    const token = process.env[cred.tokenEnv]?.trim();
    if (!token) return {};
    return { askpassToken: token, username: cred.username ?? "oauth2" };
  };

  const runPublicationOperation = async (): Promise<boolean> => {
    if (!client.claimPublicationOperation || !client.completePublicationOperation) return false;
    const claim = await client.claimPublicationOperation(config.workerId);
    if (!claim) return false;
    const renewTimer =
      client.renewOperationLease && claim.targetRef && claim.targetFencing
        ? setInterval(() => {
            void client
              .renewOperationLease?.({
                workerId: config.workerId,
                operationKind: "publication",
                operationId: claim.publicationId,
                operationFencing: claim.fencing,
                targetRef: claim.targetRef,
                targetFencing: claim.targetFencing,
              })
              .catch(() => {});
          }, 10_000)
        : undefined;
    renewTimer?.unref();
    try {
      const snapshot = claim.executionSnapshot;
      if (!snapshot) throw new Error("PUBLICATION_EXECUTION_SNAPSHOT_MISSING");

      if (snapshot.executionEnvironment?.kind === "ssh-target") {
        const binding = snapshot.executionEnvironment;
        const sshExecutor = dependencies.createSshExecutor?.(binding) ?? resolveSshTargetExecutor(config, binding);
        const auth = resolveHttpsPushAuth(snapshot.credentialRef);

        if (claim.operation === "prepare") {
          const isSubRepo = Boolean(snapshot.repositoryPath && snapshot.repositoryPath !== ".");
          const effectiveSummary = isSubRepo
            ? await sshExecutor.collectChangeSummary(
                binding,
                claim.baseCommit,
                path.posix.resolve(snapshot.workspacePath, snapshot.repositoryPath!),
              )
            : snapshot.approvedChangeSummary;
          const approvedPaths = [
            ...effectiveSummary.changedFiles,
            ...effectiveSummary.addedFiles,
            ...effectiveSummary.deletedFiles,
          ];
          const prepared = await sshExecutor.preparePublication(binding, {
            workspaceKey: binding.workspaceKey,
            repositoryPath: snapshot.repositoryPath ?? ".",
            baseCommit: claim.baseCommit,
            branchName: claim.branchName,
            commitMessage: claim.commitMessage,
            authorName: claim.commitAuthorName,
            authorEmail: claim.commitAuthorEmail,
            commitTimestamp: claim.commitTimestamp,
            approvedPaths,
            expectedSummary: effectiveSummary,
            ...(snapshot.initialDirtyDigests && !isSubRepo
              ? { initialDirtyDigests: snapshot.initialDirtyDigests }
              : {}),
          });
          await client.completePublicationOperation(claim, {
            success: true,
            commitSha: prepared.commitSha,
            treeSha: prepared.treeSha,
            artifactRef: "publication:" + claim.publicationId,
            pushRefspec: prepared.commitSha + ":refs/heads/" + claim.branchName,
          });
          return true;
        }

        if (claim.operation === "reconcile") {
          if (!claim.commitSha) throw new Error("PUBLICATION_ARTIFACT_NOT_PREPARED");
          const targetRef = "refs/heads/" + claim.branchName;
          const reconciled = await sshExecutor.reconcilePublication(binding, {
            workspaceKey: binding.workspaceKey,
            repositoryPath: snapshot.repositoryPath ?? ".",
            remoteUrl: snapshot.repositoryUrl,
            remoteName: snapshot.allowedPushRemote || "origin",
            targetRef,
            expectedCommitSha: claim.commitSha,
            ...auth,
          });
          if (reconciled.state === "matched") {
            await client.completePublicationOperation(claim, {
              success: true,
              remoteCommitSha: reconciled.remoteCommitSha ?? claim.commitSha,
              remoteRef: targetRef,
            });
          } else if (reconciled.state === "missing") {
            await client.completePublicationOperation(claim, {
              success: true,
              remoteRef: targetRef,
            });
          } else if (reconciled.state === "conflict") {
            await client.completePublicationOperation(claim, {
              success: true,
              remoteCommitSha: reconciled.remoteCommitSha ?? "conflict",
              remoteRef: targetRef,
            });
          } else {
            await client.completePublicationOperation(claim, {
              success: false,
              errorCode: reconciled.errorCode ?? "REMOTE_UNREACHABLE",
            });
          }
          return true;
        }

        if (!claim.commitSha || !claim.pushRefspec) throw new Error("PUBLICATION_ARTIFACT_NOT_PREPARED");
        const pushed = await sshExecutor.pushPublication(binding, {
          workspaceKey: binding.workspaceKey,
          repositoryPath: snapshot.repositoryPath ?? ".",
          remoteUrl: snapshot.repositoryUrl,
          remoteName: snapshot.allowedPushRemote || "origin",
          commitSha: claim.commitSha,
          pushRefspec: claim.pushRefspec,
          ...auth,
        });
        await client.completePublicationOperation(claim, {
          success: true,
          remoteCommitSha: pushed.remoteCommitSha,
          remoteRef: pushed.remoteRef,
        });
        return true;
      }

      assertWorkspaceProcessIdentity(
        {
          permissionModel: snapshot.workspacePermissionModel,
          ownerUid: snapshot.workspaceOwnerUid,
          ownerGid: snapshot.workspaceOwnerGid,
        },
        workerIdentity,
      );
      if (claim.operation === "prepare") {
        const prepared = await preparePublication({
          workspacePath: snapshot.workspacePath,
          ...(snapshot.repositoryPath ? { repositoryPath: snapshot.repositoryPath } : {}),
          sourceSubjectRevision: claim.sourceSubjectRevision,
          expectedContentRevision: snapshot.expectedContentRevision,
          ...(snapshot.expectedSubjectRevision
            ? { expectedSubjectRevision: snapshot.expectedSubjectRevision }
            : snapshot.approvedChangeSummary.compositeSubjectRevision
              ? { expectedSubjectRevision: snapshot.approvedChangeSummary.compositeSubjectRevision }
              : {}),
          approvedChangeSummary: snapshot.approvedChangeSummary,
          ...(snapshot.initialDirtyDigests ? { initialDirtyDigests: snapshot.initialDirtyDigests } : {}),
          baseCommit: claim.baseCommit,
          repositoryUrl: snapshot.repositoryUrl,
          remoteName: snapshot.allowedPushRemote,
          branchName: claim.branchName,
          branchPrefix: snapshot.branchPrefix,
          defaultBranch: snapshot.defaultBranch,
          protectedBranches: snapshot.protectedBranches,
          commitMetadata: {
            authorName: claim.commitAuthorName,
            authorEmail: claim.commitAuthorEmail,
            message: claim.commitMessage,
            timestamp: claim.commitTimestamp,
          },
        });
        await client.completePublicationOperation(claim, {
          success: true,
          commitSha: prepared.commitSha,
          treeSha: prepared.treeSha,
          artifactRef: "publication:" + claim.publicationId,
          pushRefspec: prepared.commitSha + ":refs/heads/" + claim.branchName,
        });
        return true;
      }
      if (!claim.commitSha || !claim.pushRefspec) throw new Error("PUBLICATION_ARTIFACT_NOT_PREPARED");
      const pushed = await pushPublication({
        workspacePath: snapshot.repositoryPath
          ? path.resolve(snapshot.workspacePath, snapshot.repositoryPath)
          : snapshot.workspacePath,
        repositoryUrl: snapshot.repositoryUrl,
        branchName: claim.branchName,
        branchPrefix: snapshot.branchPrefix,
        defaultBranch: snapshot.defaultBranch,
        protectedBranches: snapshot.protectedBranches,
        commitSha: claim.commitSha,
        allowedPushRemote: snapshot.allowedPushRemote,
        ...(snapshot.credentialRef ? { credentialRef: snapshot.credentialRef } : {}),
        credentials: config.gitCredentialConfigs,
      });
      await client.completePublicationOperation(claim, {
        success: true,
        remoteCommitSha: pushed.remoteCommitSha,
        remoteRef: pushed.remoteRef,
      });
      return true;
    } catch (error) {
      const raw = error instanceof Error ? error.message : "PUBLICATION_OPERATION_FAILED";
      const errorCode = /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : "PUBLICATION_OPERATION_FAILED";
      await client.completePublicationOperation(claim, { success: false, errorCode });
      return true;
    } finally {
      if (renewTimer) clearInterval(renewTimer);
    }
  };

  const runChangeRequestOperation = async (): Promise<boolean> => {
    if (!client.claimChangeRequestOperation || !client.completeChangeRequestOperation) return false;
    const claim = await client.claimChangeRequestOperation(config.workerId);
    if (!claim) return false;
    try {
      let providerId: "github" | "gitlab";
      try {
        providerId = changeRequestProviderIdForRepositoryUrl(claim.repositoryUrl);
      } catch {
        throw new Error("CHANGE_REQUEST_PROVIDER_NOT_SUPPORTED_ON_WORKER");
      }
      if (providerId !== "github") throw new Error("CHANGE_REQUEST_PROVIDER_NOT_SUPPORTED_ON_WORKER");
      const provider = createChangeRequestProvider(claim.repositoryUrl, config.gitCredentialConfigs);
      const result = await provider.create({
        repositoryIdentity: claim.repositoryIdentity,
        headBranch: claim.headBranch,
        headCommit: claim.headCommit,
        baseBranch: claim.baseBranch,
        title: claim.title,
        body: claim.body,
        idempotencyKey: claim.idempotencyKey,
        credentialGrantRef: claim.credentialGrantRef,
      });
      await client.completeChangeRequestOperation(claim, { success: true, ...result });
      return true;
    } catch (error) {
      const raw = error instanceof Error ? error.message : "CHANGE_REQUEST_CREATE_FAILED";
      const errorCode = /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : "CHANGE_REQUEST_CREATE_FAILED";
      await client.completeChangeRequestOperation(claim, { success: false, errorCode });
      return true;
    }
  };

  const hubHttpOrigins = (() => {
    const origins: string[] = [];
    const explicit = process.env.EXPERT_HUB_HTTP_URL?.trim();
    if (explicit) {
      try {
        origins.push(new URL(explicit).origin);
      } catch {
        /* ignore invalid explicit url */
      }
    }
    if (config.mcpDefaultUrl) {
      try {
        const parsed = new URL(config.mcpDefaultUrl);
        if (!origins.includes(parsed.origin)) origins.push(parsed.origin);
        const hubHost = config.hubAddress.split(":")[0]?.trim();
        if (hubHost && hubHost !== parsed.hostname) {
          const fallback = `${parsed.protocol}//${hubHost}${parsed.port ? `:${parsed.port}` : ""}`;
          if (!origins.includes(fallback)) origins.push(fallback);
        }
      } catch {
        /* ignore invalid mcpDefaultUrl */
      }
    }
    return origins;
  })();

  let resolvedHubHttpOrigin: string | null = hubHttpOrigins[0] ?? null;

  const claimRemoteRestoreViaTransport = async () => {
    if ("claimRemoteRestore" in client && client.claimRemoteRestore) {
      return client.claimRemoteRestore(config.workerId);
    }
    if (hubHttpOrigins.length === 0 || !config.workerCredential) return null;
    const candidates = resolvedHubHttpOrigin
      ? [resolvedHubHttpOrigin, ...hubHttpOrigins.filter((o) => o !== resolvedHubHttpOrigin)]
      : hubHttpOrigins;
    for (const origin of candidates) {
      try {
        const resp = await fetch(`${origin}/api/workers/remote-restore/claim`, {
          method: "POST",
          headers: {
            "x-expert-worker-id": config.workerId,
            authorization: `Bearer ${config.workerCredential}`,
          },
          signal: AbortSignal.timeout(5_000),
        });
        if (!resp.ok) continue;
        resolvedHubHttpOrigin = origin;
        const body = (await resp.json()) as {
          hasRequest?: boolean;
          request?: import("./remote-worker.js").RemoteRestoreLease;
        };
        return body.hasRequest && body.request ? body.request : null;
      } catch {
        /* try next candidate origin */
      }
    }
    return null;
  };

  const postRestore = async (
    endpoint: "progress" | "complete",
    claim: import("./remote-worker.js").RemoteRestoreLease,
    body: object,
  ) => {
    const origin = resolvedHubHttpOrigin ?? hubHttpOrigins[0];
    if (!origin || !config.workerCredential) throw new Error("WORKSPACE_RESTORE_TRANSPORT_UNAVAILABLE");
    const response = await fetch(`${origin}/api/workers/remote-restore/${endpoint}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-expert-worker-id": config.workerId,
        authorization: `Bearer ${config.workerCredential}`,
      },
      body: JSON.stringify({ requestId: claim.requestId, fencing: claim.fencing, ...body }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`WORKSPACE_RESTORE_${endpoint.toUpperCase()}_NOT_ACKNOWLEDGED`);
  };

  const runRemoteRestoreOperation = async (): Promise<boolean> => {
    const claim = await claimRemoteRestoreViaTransport();
    if (!claim) return false;
    const now = Date.now();
    const restoredLogs: WorkspaceRestoreLogEntry[] = [];
    let completing = false;
    const complete = async (result: import("./remote-worker.js").RemoteRestoreCompletionResult) => {
      completing = true;
      if ("completeRemoteRestore" in client && client.completeRemoteRestore)
        await client.completeRemoteRestore(claim, result);
      else await postRestore("complete", claim, result);
    };
    const persist = async (entry: WorkspaceRestoreLogEntry) => {
      if ("reportRemoteRestoreProgress" in client && client.reportRemoteRestoreProgress)
        await client.reportRemoteRestoreProgress(claim, entry);
      else if (!("completeRemoteRestore" in client && client.completeRemoteRestore))
        await postRestore("progress", claim, { entry });
      restoredLogs.push(entry);
    };
    let heldFencing: number | null = null;
    let leasePhysicalId = canonicalWorkspacePath(claim.physicalWorkspaceId);
    let tempArtifactDir: string | null = null;
    try {
      if (!physicalLeaseStore) {
        throw new Error("WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE");
      }
      if (!checkpointStore) {
        throw new Error("WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED");
      }
      if (!claim.recoveryArtifactBase64) {
        throw new Error("WORKSPACE_RECOVERY_MISSING");
      }
      let sshTarget: SshTargetConfig | undefined;
      if (claim.targetRef) {
        sshTarget = config.sshTargets?.find((t) => t.targetRef === claim.targetRef);
        if (!sshTarget) {
          throw new Error("SSH_TARGET_NOT_FOUND");
        }
        leasePhysicalId = `ssh:${claim.targetRef}:${path.posix.normalize(claim.physicalWorkspaceId)}`;
      } else if (
        config.multiRepoWorkspacePath &&
        canonicalWorkspacePath(claim.physicalWorkspaceId) === canonicalWorkspacePath(config.multiRepoWorkspacePath)
      ) {
        leasePhysicalId = `docker:${canonicalWorkspacePath(claim.physicalWorkspaceId)}`;
      } else {
        throw new Error("WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE");
      }
      const lease = physicalLeaseStore.acquire({
        physicalWorkspaceId: leasePhysicalId,
        workItemId: claim.workItemId,
        workerId: config.workerId,
        now,
        durationMs: 60_000,
      });
      heldFencing = lease.fencing;
      const isolation = {
        kind: "fenced-physical-lease" as const,
        physicalWorkspaceId: leasePhysicalId,
        fencing: lease.fencing,
        assertHeld: () => {
          physicalLeaseStore!.assertHeld({
            physicalWorkspaceId: leasePhysicalId,
            workItemId: claim.workItemId,
            workerId: config.workerId,
            fencing: lease.fencing,
            now: Date.now(),
          });
        },
      };
      tempArtifactDir = mkdtempSync(path.join(os.tmpdir(), "skillhub-remote-restore-"));
      const tempArtifactStore = new WorkspaceRecoveryArtifactStore(tempArtifactDir);
      const rawBuf = Buffer.from(claim.recoveryArtifactBase64, "base64");
      const decoded = decodeWorkspaceRecoveryArtifactUpload(rawBuf);
      if (
        decoded.workAttemptId !== claim.workAttemptId ||
        decoded.workItemId !== claim.workItemId ||
        decoded.physicalWorkspaceId !== claim.physicalWorkspaceId
      ) {
        throw new Error("WORKSPACE_RECOVERY_ARTIFACT_INVALID");
      }
      const verifiedRef = tempArtifactStore.create(decoded);
      const record = {
        workAttemptId: claim.workAttemptId,
        workItemId: claim.workItemId,
        physicalWorkspaceId: claim.physicalWorkspaceId,
        workspaceKey: claim.workAttemptId,
        artifactId: verifiedRef.artifactId,
        manifestDigest: verifiedRef.manifestDigest,
        createdAt: now,
        expiresAt: now + 60_000,
        status: "available" as const,
        updatedAt: now,
      };
      if (sshTarget) {
        const transport = dependencies.createSshRestoreTransport?.(sshTarget) ?? new SshCommandTransport(sshTarget);
        const checkpoint = checkpointStore.get(claim.workAttemptId);
        if (!checkpoint || checkpoint.physicalWorkspaceId !== leasePhysicalId)
          throw new Error("WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED");
        const root = await transport.exec({
          argv: ["realpath", "-e", "--", sshTarget.workspacePath],
          timeoutMs: 15_000,
        });
        if (root.exitCode !== 0 || root.stdout.trim() !== claim.physicalWorkspaceId)
          throw new Error("WORKSPACE_RESTORE_PATH_MISMATCH");
        const cpByRepo = new Map(checkpoint.repositories.map((r) => [r.repositoryId, r]));
        const fpEq = (
          a: { state: string; mode?: number; sha256?: string; linkTarget?: string },
          b: { state: string; mode?: number; sha256?: string; linkTarget?: string },
        ) => {
          if (a.state !== b.state) return false;
          if (a.state === "absent") return true;
          if (a.state === "symlink") {
            if (a.linkTarget !== undefined && b.linkTarget !== undefined) return a.linkTarget === b.linkTarget;
            return Boolean(a.sha256 && b.sha256 && a.sha256 === b.sha256);
          }
          if (a.state === "directory") return ((a.mode ?? 0) & 0o777) === ((b.mode ?? 0) & 0o777);
          return a.sha256 === b.sha256 && ((a.mode ?? 0) & 0o777) === ((b.mode ?? 0) & 0o777);
        };
        const inspectRemoteFp = async (
          repoRoot: string,
          relPath: string,
        ): Promise<{
          state: "absent" | "file" | "symlink" | "directory";
          mode?: number;
          sha256?: string;
          linkTarget?: string;
        }> => {
          const full = path.posix.resolve(repoRoot, relPath);
          if (full !== repoRoot && !full.startsWith(`${repoRoot}/`)) throw new Error("WORKSPACE_RESTORE_PATH_ESCAPE");
          const py = `import os,sys,stat,hashlib,json
p=sys.argv[1]
if not os.path.lexists(p):
  print(json.dumps({"state":"absent"}))
else:
  st=os.lstat(p)
  if stat.S_ISLNK(st.st_mode):
    lt=os.readlink(os.fsencode(p))
    h=hashlib.sha256(b"symlink\\0"+lt).hexdigest()
    print(json.dumps({"state":"symlink","sha256":h}))
  elif stat.S_ISDIR(st.st_mode):
    print(json.dumps({"state":"directory","mode":stat.S_IMODE(st.st_mode)}))
  else:
    h=hashlib.sha256(open(p,"rb").read()).hexdigest()
    print(json.dumps({"state":"file","mode":stat.S_IMODE(st.st_mode),"sha256":h}))`;
          const res = await transport.exec({ argv: ["python3", "-c", py, full], timeoutMs: 15_000 });
          if (res.exitCode !== 0) throw new Error("WORKSPACE_RESTORE_REMOTE_INSPECT_FAILED");
          return JSON.parse(res.stdout.trim());
        };
        // Re-verify repo HEAD, branch/detached, and .git/index on the remote SSH target inside the lock
        for (const repo of decoded.repositories) {
          isolation.assertHeld();
          const repoRoot =
            repo.repositoryPath === "."
              ? claim.physicalWorkspaceId
              : path.posix.resolve(claim.physicalWorkspaceId, repo.repositoryPath);
          const expectedIdx = createHash("sha256").update(repo.indexBytes).digest("hex");
          const checkScript = `set -e
HEAD=$(git -c safe.directory='*' rev-parse HEAD)
BR=$(git -c safe.directory='*' symbolic-ref --short -q HEAD || true)
IDX=$(git -c safe.directory='*' rev-parse --git-path index)
IDX_HASH=$(python3 -c 'import hashlib,sys;print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$IDX")
printf '%s\\n%s\\n%s\\n' "$HEAD" "$BR" "$IDX_HASH"`;
          const checkRes = await transport.exec({
            cwd: repoRoot,
            argv: ["bash", "-c", checkScript],
            timeoutMs: 15_000,
          });
          if (checkRes.exitCode !== 0) throw new Error("WORKSPACE_RESTORE_CONFLICT");
          const [headLine = "", brLine = "", idxLine = ""] = checkRes.stdout.trim().split(/\r?\n/);
          if (
            headLine.toLowerCase() !== repo.baseCommit.toLowerCase() ||
            (repo.detached ? brLine !== "" : brLine !== repo.branch) ||
            idxLine.toLowerCase() !== expectedIdx.toLowerCase()
          ) {
            throw new Error("WORKSPACE_RESTORE_CONFLICT");
          }
        }
        type RemoteRestorePlanItem = {
          repositoryId: string;
          repositoryPath: string;
          repoRoot: string;
          relativePath: string;
          baseline: import("./workspace-recovery-artifact-store.js").WorkspaceRecoveryEntryInput;
          baselineFp: {
            state: "absent" | "file" | "symlink" | "directory";
            mode?: number;
            sha256?: string;
            linkTarget?: string;
          };
          taskEnd: {
            state: "absent" | "file" | "symlink" | "directory";
            mode?: number;
            sha256?: string;
            linkTarget?: string;
          };
          action: "already_restored" | "restore_modify" | "restore_recreate" | "restore_delete" | "conflict";
          reason?: string;
        };
        const planItems: RemoteRestorePlanItem[] = [];
        for (const repo of decoded.repositories) {
          const repoCp = cpByRepo.get(repo.repositoryId);
          if (!repoCp) throw new Error("WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED");
          const repoRoot =
            repo.repositoryPath === "."
              ? claim.physicalWorkspaceId
              : path.posix.resolve(claim.physicalWorkspaceId, repo.repositoryPath);
          const baselineByPath = new Map(repo.entries.map((e) => [e.pathBytes.toString("utf8"), e]));
          for (const [relPath, taskEnd] of Object.entries(repoCp.paths)) {
            isolation.assertHeld();
            let baseline = baselineByPath.get(relPath);
            if (!baseline) {
              const lsRes = await transport.exec({
                cwd: repoRoot,
                argv: ["git", "-c", "safe.directory=*", "ls-tree", "-z", repo.baseCommit, "--", relPath],
                timeoutMs: 15_000,
              });
              if (lsRes.exitCode !== 0) throw new Error("WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED");
              const pathBytes = Buffer.from(relPath, "utf8");
              if (!lsRes.stdout) {
                baseline = { pathBytes, baselineState: "absent" };
              } else {
                const modeStr = (lsRes.stdout.split("\0")[0] ?? "").split(" ")[0] ?? "";
                const showRes = await transport.exec({
                  cwd: repoRoot,
                  argv: [
                    "python3",
                    "-c",
                    "import subprocess,base64,sys;out=subprocess.check_output(['git','-c','safe.directory=*','show',sys.argv[1]]);print(base64.b64encode(out).decode())",
                    `${repo.baseCommit}:${relPath}`,
                  ],
                  timeoutMs: 15_000,
                });
                if (showRes.exitCode !== 0) throw new Error("WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED");
                const blob = Buffer.from(showRes.stdout.trim(), "base64");
                baseline =
                  modeStr === "120000"
                    ? { pathBytes, baselineState: "present", type: "symlink", mode: 0o120000, linkTargetBytes: blob }
                    : {
                        pathBytes,
                        baselineState: "present",
                        type: "file",
                        mode: modeStr === "100755" ? 0o100755 : 0o100644,
                        content: blob,
                      };
              }
            }
            const baselineFp: RemoteRestorePlanItem["baselineFp"] =
              baseline.baselineState === "absent"
                ? { state: "absent" }
                : baseline.type === "symlink"
                  ? {
                      state: "symlink",
                      sha256: createHash("sha256").update("symlink\0").update(baseline.linkTargetBytes).digest("hex"),
                    }
                  : baseline.type === "directory"
                    ? { state: "directory", mode: baseline.mode & 0o777 }
                    : {
                        state: "file",
                        mode: baseline.mode & 0o777,
                        sha256: createHash("sha256").update(baseline.content).digest("hex"),
                      };
            const currentFp = await inspectRemoteFp(repoRoot, relPath);
            let action: RemoteRestorePlanItem["action"];
            let reason: string | undefined;
            if (fpEq(currentFp, baselineFp)) {
              action = "already_restored";
            } else if (!fpEq(currentFp, taskEnd)) {
              action = "conflict";
              reason = "WORKSPACE_RESTORE_CONFLICT";
            } else if (baseline.baselineState === "absent") {
              action = "restore_delete";
            } else if (currentFp.state === "absent") {
              action = "restore_recreate";
            } else {
              action = "restore_modify";
            }
            planItems.push({
              repositoryId: repo.repositoryId,
              repositoryPath: repo.repositoryPath,
              repoRoot,
              relativePath: relPath,
              baseline,
              baselineFp,
              taskEnd,
              action,
              ...(reason ? { reason } : {}),
            });
          }
        }
        const previewEntries = planItems.map((p) => ({
          repositoryId: p.repositoryId,
          repositoryPath: p.repositoryPath,
          relativePath: p.relativePath,
          action: p.action,
          ...(p.reason ? { reason: p.reason } : {}),
        }));
        const conflicts = previewEntries.filter((e) => e.action === "conflict");
        if (claim.operation === "preview") {
          isolation.assertHeld();
          await complete({
            success: true,
            result: { preview: { items: previewEntries, conflicts, canApply: conflicts.length === 0 } },
          });
        } else {
          if (conflicts.length > 0) throw new Error("WORKSPACE_RESTORE_CONFLICT");
          for (const item of planItems) {
            isolation.assertHeld();
            if (item.action === "already_restored") {
              await persist({
                repositoryId: item.repositoryId,
                relativePath: item.relativePath,
                action: "already_restored",
                operator: claim.operator,
                restoredAt: now,
                status: "skipped_already_restored",
              });
              continue;
            }
            const cur = await inspectRemoteFp(item.repoRoot, item.relativePath);
            if (!fpEq(cur, item.taskEnd)) throw new Error("WORKSPACE_RESTORE_CONFLICT");
            const full = path.posix.resolve(item.repoRoot, item.relativePath);
            if (item.baseline.baselineState === "absent") {
              const rmRes = await transport.exec({ argv: ["rm", "-f", "--", full], timeoutMs: 15_000 });
              if (rmRes.exitCode !== 0) throw new Error("WORKSPACE_RESTORE_VERIFICATION_FAILED");
            } else if (item.baseline.type === "file") {
              const pyWrite = `import os,sys,base64
p,b64,mode=sys.argv[1],sys.argv[2],int(sys.argv[3])
os.makedirs(os.path.dirname(p),exist_ok=True)
if os.path.islink(p): os.unlink(p)
with open(p,'wb') as f: f.write(base64.b64decode(b64))
os.chmod(p,mode)`;
              const wrRes = await transport.exec({
                argv: [
                  "python3",
                  "-c",
                  pyWrite,
                  full,
                  item.baseline.content.toString("base64"),
                  String(item.baseline.mode & 0o777),
                ],
                timeoutMs: 15_000,
              });
              if (wrRes.exitCode !== 0) throw new Error("WORKSPACE_RESTORE_VERIFICATION_FAILED");
            } else if (item.baseline.type === "symlink") {
              const pyLink = `import os,sys,base64
p,tgt=sys.argv[1],base64.b64decode(sys.argv[2])
os.makedirs(os.path.dirname(p),exist_ok=True)
if os.path.lexists(p): os.unlink(p)
os.symlink(tgt,os.fsencode(p))`;
              const lnRes = await transport.exec({
                argv: ["python3", "-c", pyLink, full, item.baseline.linkTargetBytes.toString("base64")],
                timeoutMs: 15_000,
              });
              if (lnRes.exitCode !== 0) throw new Error("WORKSPACE_RESTORE_VERIFICATION_FAILED");
            }
            const after = await inspectRemoteFp(item.repoRoot, item.relativePath);
            isolation.assertHeld();
            if (!fpEq(after, item.baselineFp)) throw new Error("WORKSPACE_RESTORE_VERIFICATION_FAILED");
            await persist({
              repositoryId: item.repositoryId,
              relativePath: item.relativePath,
              action: item.action,
              operator: claim.operator,
              restoredAt: now,
              status: "restored",
            });
          }
          isolation.assertHeld();
          await complete({
            success: true,
            result: { restored: restoredLogs },
            restoredLogs,
          });
        }
        return true;
      }
      if (checkpointStore.get(claim.workAttemptId)?.physicalWorkspaceId !== leasePhysicalId) {
        throw new Error("WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED");
      }
      const items = loadRestoreItemsFromStores(tempArtifactStore, checkpointStore, record);
      const expectedRepos = loadExpectedRepoStatesFromArtifact(tempArtifactStore, record);
      if (claim.operation === "preview") {
        isolation.assertHeld();
        verifyRepositoryStatesInLock(claim.physicalWorkspaceId, expectedRepos);
        const preview = previewWorkspaceRestore({
          workspaceRoot: claim.physicalWorkspaceId,
          items,
          isolation,
        });
        await complete({ success: true, result: { preview } });
      } else {
        for (const entry of restoreWorkspaceItems({
          workspaceRoot: claim.physicalWorkspaceId,
          items,
          operator: claim.operator,
          now,
          isolation,
          expectedRepos,
        }))
          await persist(entry);
        isolation.assertHeld();
        await complete({ success: true, result: { restored: restoredLogs }, restoredLogs });
      }
      return true;
    } catch (error) {
      if (completing) throw error;
      const raw = error instanceof Error ? error.message : "WORKSPACE_RESTORE_REMOTE_FAILED";
      const errorCode = /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : "WORKSPACE_RESTORE_REMOTE_FAILED";
      await complete({
        success: false,
        errorCode,
        ...(restoredLogs.length > 0 ? { restoredLogs } : {}),
      });
      return true;
    } finally {
      if (tempArtifactDir) {
        try {
          rmSync(tempArtifactDir, { recursive: true, force: true });
        } catch {
          /* best-effort cleanup */
        }
      }
      if (heldFencing !== null && physicalLeaseStore) {
        try {
          physicalLeaseStore.release({
            physicalWorkspaceId: leasePhysicalId,
            workItemId: claim.workItemId,
            workerId: config.workerId,
            fencing: heldFencing,
          });
        } catch {
          /* best-effort release */
        }
      }
    }
  };

  return {
    runOnce: async () => {
      const now = Date.now();
      await syncSshTargetsIfNeeded();
      if (environmentGc && now - lastEnvironmentGcAt >= environmentGcIntervalMs) {
        lastEnvironmentGcAt = now;
        try {
          await environmentGc({
            repositoryRoot: config.repositoryRoot,
            ownerWorkerId: config.workerId,
            now,
          });
        } catch {
          /* Best effort: terminal cleanup remains authoritative and GC retries on a later interval. */
        }
      }
      if (await runPublicationOperation()) return true;
      if (await runChangeRequestOperation()) return true;
      if (await runRemoteRestoreOperation()) return true;
      if (client.claimWorkspaceCleanup && client.completeWorkspaceCleanup) {
        const cleanup = await client.claimWorkspaceCleanup(config.workerId);
        if (cleanup) {
          const cleanupRenew =
            client.renewOperationLease && cleanup.targetRef && cleanup.targetFencing
              ? setInterval(() => {
                  void client
                    .renewOperationLease?.({
                      workerId: config.workerId,
                      operationKind: "workspace_cleanup",
                      operationId: cleanup.workspaceId,
                      operationFencing: cleanup.fencing,
                      targetRef: cleanup.targetRef!,
                      targetFencing: cleanup.targetFencing!,
                      scope: cleanup.scope ?? "workspace",
                      ...(cleanup.runId ? { runId: cleanup.runId } : {}),
                    })
                    .catch(() => {});
                }, 10_000)
              : undefined;
          cleanupRenew?.unref();
          try {
            if (cleanup.executionEnvironment?.kind === "ssh-target") {
              const binding = cleanup.executionEnvironment;
              const sshExecutor =
                dependencies.createSshExecutor?.(binding) ?? resolveSshTargetExecutor(config, binding);
              await sshExecutor.cleanupWorkspace({
                binding,
                scope: cleanup.scope ?? "workspace",
                ...(cleanup.runId ? { runId: cleanup.runId } : {}),
                removeWorkspace: false,
              });
              await client.completeWorkspaceCleanup(cleanup, true);
              return true;
            }
            if (cleanup.removeWorkspace) {
              assertWorkspaceProcessIdentity(
                {
                  permissionModel: cleanup.permissionModel,
                  ownerUid: cleanup.ownerUid,
                  ownerGid: cleanup.ownerGid,
                },
                workerIdentity,
              );
            }
            const workerGroupId =
              typeof process.getgid === "function" && process.getgid() > 0 ? process.getgid() : 10001;
            await (dependencies.cleanupExecutionEnvironment ?? cleanupExecutionEnvironmentImages)(cleanup.workspaceKey);
            if (cleanup.removeWorkspace) {
              const targetRealPath = path.resolve(config.repositoryRoot, cleanup.workspaceKey);
              assertWorkspaceCleanupAllowed({
                ownership: "platform-managed",
                action: "remove_source",
                targetRealPath,
                workspaceRealPath: targetRealPath,
              });
              await removeWorkspaceDirectory(config.repositoryRoot, cleanup.workspaceKey, {
                image: config.dockerImage,
                workerGroupId,
                permissionModel: cleanup.permissionModel,
                workerUid: workerIdentity.uid,
              });
            }
            await client.completeWorkspaceCleanup(cleanup, true);
          } catch (error) {
            const raw = error instanceof Error ? error.message : "WORKSPACE_CLEANUP_FAILED";
            const code = /^[A-Z][A-Z0-9_]{0,79}$/.test(raw) ? raw : "WORKSPACE_CLEANUP_FAILED";
            await client.completeWorkspaceCleanup(cleanup, false, code);
          } finally {
            if (cleanupRenew) clearInterval(cleanupRenew);
          }
          return true;
        }
      }
      return runRemoteWorkerOnce(
        client,
        config.workerId,
        config.capability,
        async (claim, signal, modelAttempt = 1) => {
          modelAttemptSequenceOffset = (modelAttempt - 1) * 1_000_000;
          const multiRepoAuth = claim.deploymentSnapshot?.workspaceAuthorization;
          const isMultiRepoTask = multiRepoAuth !== undefined;
          if (isMultiRepoTask && !config.enableMultiRepoExecution) {
            throw new Error("MULTI_REPO_EXECUTION_NOT_SUPPORTED");
          }
          if (Boolean(isMultiRepoTask) && !multiRepoIsolationReady) {
            throw new Error("MULTI_REPO_ISOLATION_UNAVAILABLE");
          }
          if (claim.executionEnvironment?.kind === "ssh-target") {
            if (claim.executionKind === "verification" && (claim.validationSnapshot?.length ?? 0) === 0) {
              throw new Error("VERIFICATION_POLICY_REQUIRED");
            }
            const binding = claim.executionEnvironment;
            const target = (config.sshTargets ?? []).find((item) => item.targetRef === binding.targetRef);
            if (!target && !dependencies.createSshExecutor) {
              throw new Error(`SSH_TARGET_NOT_CONFIGURED: ${binding.targetRef}`);
            }
            if (target?.editablePaths !== undefined && !multiRepoIsolationReady) {
              throw new Error(
                config.enableMultiRepoExecution
                  ? "MULTI_REPO_ISOLATION_UNAVAILABLE"
                  : "MULTI_REPO_EXECUTION_NOT_SUPPORTED",
              );
            }
            const role: WorkspaceExecutionRole =
              claim.executionKind === "verification"
                ? "build"
                : claim.executionWorkspaceAccess === "read-only"
                  ? "reviewer"
                  : "developer";
            let activeMountSandbox: SshUnshareSandboxSpec | null = null;
            if (isMultiRepoTask || target?.editablePaths !== undefined) {
              if (dependencies.verifySshRoleIsolation) {
                await dependencies.verifySshRoleIsolation({
                  role,
                  target,
                  workspacePath: target?.workspacePath ?? "",
                });
              } else if (target) {
                const probeTarget = target.roleUsers?.[role] ? { ...target, user: target.roleUsers[role]! } : target;
                const probeTransport = new SshCommandTransport(probeTarget);
                const probePaths = new Set<string>([
                  `${target.workspacePath}/.git`,
                  `${path.posix.dirname(target.workspacePath)}/.repo`,
                ]);
                if (role === "developer") {
                  probePaths.add(target.workspacePath);
                }
                const editableAbsPaths = new Set<string>();
                const readOnlyOverlayPaths = new Set<string>([
                  `${target.workspacePath}/.git`,
                  `${path.posix.dirname(target.workspacePath)}/.repo`,
                ]);
                if (multiRepoAuth?.repositories?.length) {
                  for (const authRepo of multiRepoAuth.repositories) {
                    const repoAbs =
                      authRepo.repositoryPath === "."
                        ? target.workspacePath
                        : path.posix.join(target.workspacePath, authRepo.repositoryPath);
                    probePaths.add(`${repoAbs}/.git`);
                    readOnlyOverlayPaths.add(`${repoAbs}/.git`);
                    for (const editable of authRepo.editablePaths) {
                      editableAbsPaths.add(
                        editable === "." ? repoAbs : path.posix.join(repoAbs, editable),
                      );
                    }
                  }
                } else {
                  for (const editable of target.editablePaths ?? []) {
                    editableAbsPaths.add(path.posix.join(target.workspacePath, editable));
                  }
                }

                const sandboxMode = target.sandboxMode ?? "auto";
                if (sandboxMode !== "os-account") {
                  const unshareProbe = await probeTransport.exec({
                    argv: ["bash", "-c", SSH_UNSHARE_SANDBOX_PROBE_SCRIPT],
                    timeoutMs: 10_000,
                  });
                  if (unshareProbe.exitCode === 0) {
                    activeMountSandbox = {
                      role,
                      workspacePath: target.workspacePath,
                      editableAbsPaths: [...editableAbsPaths],
                      writableBuildDirs: [
                        ...(target.buildDir ? [target.buildDir] : []),
                        ...(target.sharedCacheDir ? [target.sharedCacheDir] : []),
                      ],
                      readOnlyOverlayPaths: [...readOnlyOverlayPaths],
                    };
                  } else if (sandboxMode === "unshare") {
                    throw new Error("MULTI_REPO_ISOLATION_UNAVAILABLE");
                  }
                }

                const enforceReadOnlyLayerProbes =
                  (role === "build" || role === "reviewer") &&
                  (Boolean(activeMountSandbox) ||
                    config.strictSshRoleReadOnlyProbes === true ||
                    Boolean(target.roleUsers?.[role]));
                if (enforceReadOnlyLayerProbes) {
                  for (const editableAbs of editableAbsPaths) {
                    probePaths.add(editableAbs);
                  }
                }
                await verifySshRoleWriteBoundary({
                  role,
                  unauthorizedProbePaths: [...probePaths],
                  execProbe: async (probePath) => {
                    if (activeMountSandbox) {
                      const quoted = `'${probePath.replace(/'/g, `'\\''`)}'`;
                      const wrapped = buildSshUnshareSandboxCommand(
                        activeMountSandbox,
                        `if test -w ${quoted}; then exit 0; else exit 42; fi`,
                      );
                      const res = await probeTransport.exec({ argv: ["bash", "-c", wrapped], timeoutMs: 10_000 });
                      if (res.exitCode !== 0 && res.exitCode !== 42) {
                        throw new Error("MULTI_REPO_ISOLATION_UNAVAILABLE");
                      }
                      return { writable: res.exitCode === 0 };
                    }
                    const res = await probeTransport.exec({ argv: ["test", "-w", probePath], timeoutMs: 10_000 });
                    return { writable: res.exitCode === 0 };
                  },
                });
              } else {
                throw new Error("MULTI_REPO_ISOLATION_UNAVAILABLE");
              }
            }
            const sshExecutor = dependencies.createSshExecutor?.(binding) ?? resolveSshTargetExecutor(config, binding);
            if (typeof (sshExecutor as { setMountSandbox?: (s: SshUnshareSandboxSpec | null) => void }).setMountSandbox === "function") {
              (sshExecutor as { setMountSandbox: (s: SshUnshareSandboxSpec | null) => void }).setMountSandbox(activeMountSandbox);
            }
            const resolvedRemoteWorkspacePath = target?.workspacePath
              ? ((await sshExecutor.resolveCanonicalWorkspacePath?.().catch(() => null)) ??
                canonicalWorkspacePath(target.workspacePath))
              : null;
            const physicalWorkspaceId = resolvedRemoteWorkspacePath
              ? `ssh:${binding.targetRef}:${resolvedRemoteWorkspacePath}`
              : `ssh:${binding.targetRef}`;
            if (
              physicalLeaseStore &&
              target?.workspacePath &&
              resolvedRemoteWorkspacePath &&
              resolvedRemoteWorkspacePath !== canonicalWorkspacePath(target.workspacePath)
            ) {
              try {
                physicalLeaseStore.registerAlias(
                  `ssh:${binding.targetRef}:${canonicalWorkspacePath(target.workspacePath)}`,
                  physicalWorkspaceId,
                );
              } catch {
                /* ignore duplicate alias */
              }
            }
            let physicalLeaseFencing: number | null = null;
            let sshCancelUnconfirmed = false;
            if ((isMultiRepoTask || target?.editablePaths !== undefined) && physicalLeaseStore) {
              const acquired = physicalLeaseStore.acquire({
                physicalWorkspaceId,
                workItemId: claim.workItemId ?? claim.taskId,
                workerId: config.workerId,
                now: Date.now(),
                durationMs: Math.max(config.taskTimeoutMs, 60_000),
              });
              physicalLeaseFencing = acquired.fencing;
            }
            try {
              const base = await sshExecutor.prepareWorkspace(binding, claim.runId);
              if (Boolean(base.repositories !== undefined) && !multiRepoIsolationReady) {
                throw new Error(
                  config.enableMultiRepoExecution
                    ? "MULTI_REPO_ISOLATION_UNAVAILABLE"
                    : "MULTI_REPO_EXECUTION_NOT_SUPPORTED",
                );
              }
              if (isMultiRepoTask && (!base.repositories || base.repositories.length === 0)) {
                throw new Error("WORKSPACE_BASELINE_REPOSITORIES_MISSING");
              }
              if (claim.workspaceKey) {
                const workspacePermissionModel = claim.workspacePermissionModel ?? "shared-gid-v1";
                const workspaceOwnerUid = claim.workspaceOwnerUid ?? workerIdentity.uid;
                const workspaceOwnerGid = claim.workspaceOwnerGid ?? workerIdentity.gid;
                await onStage(
                  claim,
                  "workspace.ready",
                  JSON.stringify({
                    workspaceKey: claim.workspaceKey,
                    path: base.workspacePath,
                    commitSha: base.baseCommit,
                    permissionModel: workspacePermissionModel,
                    ...(workspacePermissionModel === "single-uid-v2"
                      ? { ownerUid: workspaceOwnerUid, ownerGid: workspaceOwnerGid }
                      : { ownerUid: null, ownerGid: null }),
                  }),
                );
              }
              if (
                isMultiRepoTask &&
                claim.workspaceKey &&
                !claim.baseCommit &&
                claim.executionKind === "agent" &&
                claim.executionWorkspaceAccess !== "read-only"
              ) {
                if (
                  !client.uploadWorkspaceRecoveryArtifact ||
                  !client.freezeWorkspaceBase ||
                  !target ||
                  !claim.workItemId ||
                  !claim.workAttemptId
                ) {
                  throw new Error("WORKSPACE_FREEZE_PREREQUISITES_MISSING");
                }
                const transport = new SshCommandTransport(target);
                const repoAuthList = multiRepoAuth!.repositories;
                const uploadRepos = [];
                const observedBaselines = [];
                for (const authRepo of repoAuthList) {
                  const observed = base.repositories!.find((r) => r.repositoryPath === authRepo.repositoryPath);
                  if (!observed) throw new Error("WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH");
                  if (!observed.rawIndexDigest) throw new Error("WORKSPACE_BASELINE_INDEX_DRIFT");
                  const indexBytes = await captureRawWorkspaceIndex(
                    transport,
                    observed.repositoryIdentity,
                    observed.rawIndexDigest,
                  );
                  const entries = [];
                  for (const [relPath, digestVal] of Object.entries(observed.initialDirtyDigests ?? {})) {
                    if (digestVal === "DELETED") {
                      entries.push({ pathBytes: Buffer.from(relPath, "utf8"), baselineState: "absent" as const });
                    } else {
                      const fRes = await transport.exec({
                        argv: ["base64", "-w0", `${observed.repositoryIdentity}/${relPath}`],
                      });
                      if (fRes.exitCode !== 0) throw new Error("WORKSPACE_RECOVERY_FILE_CAPTURE_FAILED");
                      const content = Buffer.from(fRes.stdout.trim(), "base64");
                      const mode = digestVal.startsWith("100755:") ? 0o100755 : 0o100644;
                      entries.push({
                        pathBytes: Buffer.from(relPath, "utf8"),
                        baselineState: "present" as const,
                        type: "file" as const,
                        mode,
                        content,
                      });
                    }
                  }
                  uploadRepos.push({
                    repositoryId: authRepo.repository.id,
                    repositoryPath: authRepo.repositoryPath,
                    baseCommit: observed.baseCommit,
                    branch: observed.branch,
                    detached: observed.detached,
                    indexBytes,
                    entries,
                  });
                  observedBaselines.push(observed);
                }
                const payload = encodeWorkspaceRecoveryArtifactUpload({
                  physicalWorkspaceId: base.workspacePath,
                  workItemId: claim.workItemId,
                  workAttemptId: claim.workAttemptId,
                  workspaceKey: claim.workspaceKey,
                  repositories: uploadRepos,
                });
                const uploadId = `${claim.runId}:${claim.fencing}`;
                const chunkSize = 512 * 1024;
                const chunks: Buffer[] = [];
                for (let off = 0; off < payload.length; off += chunkSize) {
                  chunks.push(payload.subarray(off, Math.min(off + chunkSize, payload.length)));
                }
                await client.uploadWorkspaceRecoveryArtifact({
                  workerId: config.workerId,
                  uploadId,
                  manifestDigest: createHash("sha256").update(payload).digest("hex"),
                  totalBytes: payload.length,
                  chunks,
                });
                // Multi-repo freeze is mandatory: never catch-and-ignore failures,
                // and consume the server's authoritative frozen baseline record (Spec §3.4).
                const freezeResp = await client.freezeWorkspaceBase({
                  workerId: config.workerId,
                  workspaceKey: claim.workspaceKey,
                  runId: claim.runId,
                  fencing: claim.fencing,
                  ...(claim.targetRef ? { targetRef: claim.targetRef } : {}),
                  ...(claim.targetFencing ? { targetFencing: claim.targetFencing } : {}),
                  targetConfigRevision: binding.targetConfigRevision,
                  repositoryIdentity: base.repositoryIdentity,
                  baseCommit: base.baseCommit,
                  branch: base.branch,
                  detached: base.detached,
                  initialSummaryJson: "{}",
                  freezeSchemaVersion: 1,
                  recoveryUploadId: uploadId,
                  observedRepositoriesJson: JSON.stringify(observedBaselines),
                });
                const freezeObj =
                  freezeResp && typeof freezeResp === "object"
                    ? (freezeResp as { repositoriesJson?: string; repositories_json?: string })
                    : null;
                const rawAuthRepos = freezeObj?.repositoriesJson || freezeObj?.repositories_json;
                if (rawAuthRepos) {
                  try {
                    const authoritative = JSON.parse(rawAuthRepos);
                    if (Array.isArray(authoritative) && authoritative.length > 0) {
                      base.repositories = authoritative;
                    }
                  } catch {
                    /* keep validated observedBaselines */
                  }
                }
              } else if (client.freezeWorkspaceBase && claim.workspaceKey) {
                try {
                  await client.freezeWorkspaceBase({
                    workerId: config.workerId,
                    workspaceKey: claim.workspaceKey,
                    runId: claim.runId,
                    fencing: claim.fencing,
                    ...(claim.targetRef ? { targetRef: claim.targetRef } : {}),
                    ...(claim.targetFencing ? { targetFencing: claim.targetFencing } : {}),
                    repositoryIdentity: base.repositoryIdentity,
                    baseCommit: base.baseCommit,
                    branch: base.branch,
                    detached: base.detached,
                    initialSummaryJson: JSON.stringify({
                      ...base.initialSummary,
                      ...(base.initialDirtyDigests && Object.keys(base.initialDirtyDigests).length
                        ? { initialDirtyDigests: base.initialDirtyDigests }
                        : {}),
                    }),
                    ...(base.repositories ? { repositoriesJson: JSON.stringify(base.repositories) } : {}),
                  });
                } catch {
                  // Preserve the legacy single-repository behavior until its freeze contract is migrated.
                }
              }
              const envVars = buildTargetEnvVars(
                target ?? {
                  targetRef: binding.targetRef,
                  host: "remote",
                  port: 22,
                  user: "worker",
                  privateKeyPath: "/dev/null",
                  knownHostsPath: "/dev/null",
                  workspacePath: base.workspacePath,
                  repositoryPath: ".",
                  stateDir: "/tmp/team-skill-hub-remote",
                  commands: [],
                  allowRoot: false,
                },
                claim.runId,
                binding.workspaceKey,
              );

              const checkpointAttemptKey =
                claim.workAttemptId || claim.workspaceKey || claim.workItemId || claim.taskId;
              const buildMultiRepoAggregatedSummary = (
                perRepo: ReadonlyArray<{
                  repositoryId: string;
                  repositoryPath: string;
                  baseCommit: string;
                  indexDigest: string;
                  baselineDigest: string;
                  summary: WorkspaceChangeSummary;
                }>,
              ): WorkspaceChangeSummary => {
                const changedFiles: string[] = [];
                const addedFiles: string[] = [];
                const deletedFiles: string[] = [];
                let insertions = 0;
                let deletions = 0;
                const prefixPath = (repoPath: string, file: string) =>
                  repoPath === "." ? file : `${repoPath.replace(/\/+$/, "")}/${file}`;
                for (const item of perRepo) {
                  for (const f of item.summary.changedFiles) changedFiles.push(prefixPath(item.repositoryPath, f));
                  for (const f of item.summary.addedFiles) addedFiles.push(prefixPath(item.repositoryPath, f));
                  for (const f of item.summary.deletedFiles) deletedFiles.push(prefixPath(item.repositoryPath, f));
                  insertions += item.summary.diffStat.insertions;
                  deletions += item.summary.diffStat.deletions;
                }
                const sortPaths = (items: string[]) => [...new Set(items)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
                const sortedChanged = sortPaths(changedFiles);
                const sortedAdded = sortPaths(addedFiles);
                const sortedDeleted = sortPaths(deletedFiles);
                // Unified composite subject revision shared across implement, build, test, review, and publication (Spec §4.1).
                const compositeSubject = computeWorkspaceSubjectRevision({
                  environmentIdentity: `ssh-target:${binding.targetRef}:${binding.targetConfigRevision}`,
                  verificationConfigRevision: "multi-repo-v1",
                  repositories: perRepo.map((item) => ({
                    repositoryId: item.repositoryId,
                    repositoryPath: item.repositoryPath,
                    baseCommit: item.baseCommit,
                    headCommit: item.baseCommit,
                    baselineDigest: item.baselineDigest,
                    indexDigest: item.indexDigest,
                    contentRevision: item.summary.contentRevision,
                  })),
                });
                const contentRevision = compositeSubject.slice("workspace:".length);
                return {
                  baseCommit: base.baseCommit.toLowerCase(),
                  changedFiles: sortedChanged,
                  addedFiles: sortedAdded,
                  deletedFiles: sortedDeleted,
                  diffStat: {
                    filesChanged: sortedChanged.length + sortedAdded.length + sortedDeleted.length,
                    insertions,
                    deletions,
                  },
                  contentRevision,
                };
              };
              const captureMultiRepoCheckpointStates = async (): Promise<{
                states: WorkspaceRepositoryCheckpointState[];
                aggregatedSummary: WorkspaceChangeSummary;
                deltaScopes: Array<{
                  repositoryId: string;
                  editablePaths: string[];
                  protectedPaths: string[];
                  changedPaths: string[];
                  stagedPaths: string[];
                  nestedRepositoryPaths: string[];
                }>;
              }> => {
                const states: WorkspaceRepositoryCheckpointState[] = [];
                const perRepoSummaries: Array<{
                  repositoryId: string;
                  repositoryPath: string;
                  baseCommit: string;
                  indexDigest: string;
                  baselineDigest: string;
                  summary: WorkspaceChangeSummary;
                }> = [];
                const deltaScopes = [];
                for (const authRepo of multiRepoAuth!.repositories) {
                  const observed = base.repositories!.find((r) => r.repositoryPath === authRepo.repositoryPath)!;
                  const repoSummary = await sshExecutor.collectChangeSummary(
                    binding,
                    observed.baseCommit,
                    observed.repositoryIdentity,
                  );
                  const allStagedPaths = await sshExecutor.collectStagedPaths(binding, observed.repositoryIdentity);
                  const preexistingDirtyKeys = new Set(Object.keys(observed.initialDirtyDigests ?? {}));
                  // Only staged paths not already present as untouched pre-existing dirty entries count as task staged delta.
                  const netStagedPaths = allStagedPaths.filter((p) => !preexistingDirtyKeys.has(p));
                  perRepoSummaries.push({
                    repositoryId: authRepo.repository.id,
                    repositoryPath: authRepo.repositoryPath,
                    baseCommit: observed.baseCommit,
                    indexDigest: observed.indexDigest,
                    baselineDigest: createHash("sha256")
                      .update(
                        JSON.stringify({
                          baseCommit: observed.baseCommit,
                          branch: observed.branch,
                          detached: observed.detached,
                        }),
                      )
                      .digest("hex"),
                    summary: repoSummary,
                  });
                  const presentChangedPaths = [...repoSummary.changedFiles, ...repoSummary.addedFiles];
                  const fileMetaMap = await sshExecutor.inspectRemotePaths(
                    binding,
                    observed.repositoryIdentity,
                    presentChangedPaths,
                  );
                  const pathsMap: Record<string, WorkspacePathFingerprint> = {};
                  for (const f of presentChangedPaths) {
                    const meta = fileMetaMap.get(f);
                    if (meta) {
                      pathsMap[f] =
                        meta.mode === "120000"
                          ? { state: "symlink", mode: 0o777, sha256: meta.digest }
                          : { state: "file", mode: meta.mode === "100755" ? 0o755 : 0o644, sha256: meta.digest };
                    }
                  }
                  for (const f of repoSummary.deletedFiles) {
                    pathsMap[f] = { state: "absent" };
                  }
                  states.push({
                    repositoryId: authRepo.repository.id,
                    repositoryPath: authRepo.repositoryPath,
                    repositoryIdentity: observed.repositoryIdentity,
                    headCommit: observed.baseCommit,
                    branch: observed.branch,
                    detached: observed.detached,
                    indexDigest: observed.indexDigest,
                    rawIndexDigest: observed.rawIndexDigest ?? observed.indexDigest,
                    paths: pathsMap,
                  });
                  const changedPaths = [
                    ...repoSummary.changedFiles,
                    ...repoSummary.addedFiles,
                    ...repoSummary.deletedFiles,
                  ];
                  const nested = base
                    .repositories!.filter(
                      (other) =>
                        other.repositoryPath !== authRepo.repositoryPath &&
                        (authRepo.repositoryPath === "." ||
                          other.repositoryPath.startsWith(`${authRepo.repositoryPath}/`)),
                    )
                    .map((other) =>
                      authRepo.repositoryPath === "."
                        ? other.repositoryPath
                        : other.repositoryPath.slice(authRepo.repositoryPath.length + 1),
                    );
                  deltaScopes.push({
                    repositoryId: authRepo.repository.id,
                    editablePaths: authRepo.editablePaths,
                    protectedPaths: Object.keys(observed.initialDirtyDigests ?? {}),
                    changedPaths,
                    stagedPaths: netStagedPaths,
                    nestedRepositoryPaths: nested,
                  });
                }
                return {
                  states,
                  aggregatedSummary: buildMultiRepoAggregatedSummary(perRepoSummaries),
                  deltaScopes,
                };
              };

              if (claim.executionKind === "verification" && target) {
                const multiRepoPreVerify =
                  isMultiRepoTask && base.repositories?.length ? await captureMultiRepoCheckpointStates() : null;
                if (multiRepoPreVerify && checkpointStore && checkpointStore.get(checkpointAttemptKey)) {
                  const resumeCheck = checkpointStore.verifyResume({
                    workAttemptId: checkpointAttemptKey,
                    current: multiRepoPreVerify.states,
                  });
                  if (!resumeCheck.comparison.matches) {
                    throw new Error("VERIFICATION_SUBJECT_DRIFT");
                  }
                }
                const summary = multiRepoPreVerify
                  ? multiRepoPreVerify.aggregatedSummary
                  : await sshExecutor.collectChangeSummary(binding, base.baseCommit);
                const computeVerificationSubject = async (): Promise<string> => {
                  if (!isMultiRepoTask || !base.repositories?.length) {
                    return summary.diffStat.filesChanged > 0 ? `workspace:${summary.contentRevision}` : base.baseCommit;
                  }
                  const current = await captureMultiRepoCheckpointStates();
                  return `workspace:${current.aggregatedSummary.contentRevision}`;
                };
                const expectedVerificationSubject = isMultiRepoTask
                  ? `workspace:${summary.contentRevision}`
                  : summary.diffStat.filesChanged > 0
                    ? `workspace:${summary.contentRevision}`
                    : base.baseCommit;
                // Spec §4.1: Multi-repo mode ALWAYS uses composite workspace:<sha256>, never falls back to single baseCommit.
                const subjectRevision = expectedVerificationSubject;
                const verificationResults: VerificationEvidenceResult[] = [];
                const steps = claim.validationSnapshot ?? [];
                const validationPolicyHash = createHash("sha256")
                  .update(JSON.stringify(steps))
                  .digest("hex")
                  .slice(0, 16);
                const verifierIdentity = `team-skill-hub-worker@1|policy:${validationPolicyHash}`;
                for (const step of steps) {
                  const stepStartSubject = await computeVerificationSubject();
                  if (isMultiRepoTask) {
                    assertCompositeSubjectStable({
                      expectedSubject: expectedVerificationSubject,
                      startSubject: stepStartSubject,
                      endSubject: stepStartSubject,
                    });
                  }
                  const resolved = resolveWorkerTargetCommand(target, step);
                  const execRes = await sshExecutor.exec(binding, {
                    cwd: resolved.cwd,
                    argv: resolved.argv,
                    env: envVars,
                    timeoutMs: resolved.timeoutMs,
                    signal,
                    runId: claim.runId,
                  });
                  const stepEndSubject = await computeVerificationSubject();
                  if (isMultiRepoTask) {
                    assertCompositeSubjectStable({
                      expectedSubject: expectedVerificationSubject,
                      startSubject: stepStartSubject,
                      endSubject: stepEndSubject,
                    });
                  } else if (stepEndSubject !== expectedVerificationSubject) {
                    throw new Error("VERIFICATION_SUBJECT_DRIFT");
                  }
                  const passed = execRes.exitCode === 0 && !execRes.timedOut && !execRes.cancelled;
                  const tail = sanitizeVerificationOutputTail(
                    [execRes.stdout, execRes.stderr].filter(Boolean).join("\n"),
                  );
                  verificationResults.push(
                    buildSshVerificationEvidence({
                      step,
                      status: passed ? "passed" : "failed",
                      exitCode: execRes.exitCode,
                      durationMs: execRes.durationMs,
                      errorCode: execRes.timedOut
                        ? "VERIFICATION_TIMEOUT"
                        : execRes.cancelled
                          ? "VERIFICATION_CANCELLED"
                          : passed
                            ? null
                            : "VERIFICATION_FAILED",
                      outputTail: tail,
                      binding,
                      subjectRevision,
                      verifierIdentity,
                    }),
                  );
                }
                const allPassed = verificationResults.every((r) => r.status === "passed");
                removeRecoveryRecord(config.repositoryRoot, binding.targetRef, binding.workspaceKey, claim.runId);
                return {
                  result: allPassed
                    ? `SSH verification passed (${verificationResults.length} step(s))`
                    : `SSH verification failed`,
                  source: {
                    repositoryUrl: base.repositoryIdentity,
                    repositoryBranch: base.branch,
                    commitSha: base.baseCommit,
                  },
                  verificationResults,
                  workspaceChangeSummary: summary,
                  ...(claim.runtimeSessionId ? { runtimeSessionId: claim.runtimeSessionId } : {}),
                };
              }

              const prepareRemoteClaudeSecrets = async (): Promise<{
                isolatedHome: string;
                envSetupCommand: string;
                cleanup: () => Promise<boolean>;
              }> => {
                const lines: string[] = [];
                const isolatedHome = `${envVars.SKILLHUB_TMP_DIR}/home`;
                lines.push(`mkdir -p ${shellQuote(isolatedHome)} && chmod 700 ${shellQuote(isolatedHome)}`);
                lines.push(`export HOME=${shellQuote(isolatedHome)}`);
                if (claim.modelConfig?.baseUrl) {
                  lines.push(
                    `export ANTHROPIC_BASE_URL=${shellQuote(claim.modelConfig.baseUrl.replace(/\/v1\/?$/, ""))}`,
                  );
                }
                const allowed = new Set(claim.modelConfig?.allowedEnvNames ?? config.modelEnvNames);
                const emitted = new Set<string>();
                const addSecretEnv = (name: string) => {
                  if (emitted.has(name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return;
                  const val = process.env[name];
                  if (val && val.trim()) {
                    lines.push(`export ${name}=${shellQuote(val)}`);
                    emitted.add(name);
                  }
                };
                for (const name of allowed) addSecretEnv(name);
                const credRef = claim.modelConfig?.credentialRef;
                if (credRef) {
                  const envName = config.modelCredentialEnvNames[credRef];
                  if (envName) addSecretEnv(envName);
                }
                // Write secrets strictly via stdin to a 0600 file on remote host (never in argv/ps)
                const secretEnvPath = await sshExecutor.writeIsolatedSecret(
                  binding,
                  claim.runId,
                  "model.env",
                  lines.join("\n") + "\n",
                );
                const baseSetup = target?.envSetupCommand ? `${target.envSetupCommand}; ` : "";
                const trapSetup = `trap 'rm -f ${shellQuote(secretEnvPath)}' EXIT; source ${shellQuote(secretEnvPath)}`;
                return {
                  isolatedHome,
                  envSetupCommand: `${baseSetup}${trapSetup}`,
                  cleanup: async () => {
                    try {
                      await sshExecutor.removeIsolatedFile(secretEnvPath);
                      return true;
                    } catch {
                      return false;
                    }
                  },
                };
              };

              const prepareRemoteMcp = async (claudeArgs: string[]): Promise<() => Promise<boolean>> => {
                const mcp = claim.deploymentSnapshot?.mcp;
                if (!mcp) return async () => true;
                const url = mcp.urlOverride ?? config.mcpDefaultUrl;
                const credFile = config.mcpCredentialFiles?.[mcp.credentialRef];
                if (!url || !credFile) return async () => true;
                let token = "";
                try {
                  token = readFileSync(credFile, "utf8").trim();
                } catch {
                  return async () => true;
                }
                if (!token) return async () => true;
                const mcpPayload = JSON.stringify({
                  mcpServers: {
                    skillhub: {
                      type: "http",
                      url,
                      headers: {
                        Authorization: `Bearer ${token}`,
                        ...(claim.collaborationToken
                          ? { "x-skill-hub-execution-token": claim.collaborationToken }
                          : {}),
                      },
                    },
                  },
                });
                const remoteMcpPath = await sshExecutor.writeIsolatedSecret(
                  binding,
                  claim.runId,
                  "mcp.json",
                  mcpPayload,
                );
                const mcpTools = (mcp.allowedTools ?? []).map((t) => `mcp__skillhub__${t}`).join(",");
                const toolIdx = claudeArgs.indexOf("--tools");
                if (toolIdx >= 0 && mcpTools) {
                  claudeArgs[toolIdx + 1] = `${claudeArgs[toolIdx + 1]},${mcpTools}`;
                }
                const sepIdx = claudeArgs.indexOf("--");
                if (sepIdx >= 0) {
                  claudeArgs.splice(sepIdx, 0, "--mcp-config", remoteMcpPath, "--strict-mcp-config");
                }
                return async () => {
                  try {
                    await sshExecutor.removeIsolatedFile(remoteMcpPath);
                    return true;
                  } catch {
                    return false;
                  }
                };
              };

              const runSshClaudeStreaming = async (
                claudeBin: string,
                claudeArgs: string[],
                envSetupCommand: string,
              ): Promise<{ result: string; runtimeSessionId?: string }> => {
                const collector = new StreamResultCollector("claude");
                let sequence = 0;
                let structuredErrorCode: string | undefined;
                const pendingActivities: Promise<void>[] = [];
                const reader = new JsonlReader(
                  (event) => {
                    collector.accept(event);
                    if (!structuredErrorCode) {
                      structuredErrorCode = classifyModelFailureEvent(event) ?? undefined;
                    }
                    for (const activity of mapExecutionActivity("claude", event)) {
                      const seq = ++sequence;
                      const p = onActivity(
                        claim,
                        activity.kind,
                        seq,
                        activity.tool,
                        activity.count,
                        activity.details,
                      ).catch(() => {});
                      pendingActivities.push(p);
                    }
                  },
                  undefined,
                  undefined,
                  { ignoreInvalidLines: true },
                );
                let streamParseError: unknown;
                const execRes = await sshExecutor.exec(binding, {
                  cwd: base.workspacePath,
                  argv: [claudeBin, ...claudeArgs],
                  env: envVars,
                  envSetupCommand,
                  timeoutMs: config.taskTimeoutMs,
                  signal,
                  runId: claim.runId,
                  onStdout: (chunk) => {
                    if (streamParseError) return;
                    try {
                      reader.push(Buffer.from(chunk, "utf8"));
                    } catch (err) {
                      streamParseError = err;
                    }
                  },
                });
                await Promise.allSettled(pendingActivities);
                if (execRes.timedOut) throw new Error("EXECUTOR_TIMEOUT");
                if (execRes.cancelled) throw new Error("EXECUTOR_CANCELLED");
                if (execRes.exitCode !== 0) {
                  throw new Error(structuredErrorCode ?? `CLAUDE_EXECUTION_FAILED: exit=${execRes.exitCode}`);
                }
                if (streamParseError) throw streamParseError;
                reader.finish();
                const parsedResult = collector.result();
                const observedSessionId = collector.sessionId();
                if (claim.runtimeSessionId && observedSessionId && claim.runtimeSessionId !== observedSessionId) {
                  throw new Error("RUNTIME_SESSION_MISMATCH");
                }
                return {
                  result: parsedResult,
                  ...(observedSessionId ? { runtimeSessionId: observedSessionId } : {}),
                };
              };

              const sessionRole: "developer" | "reviewer" =
                claim.sessionRole ?? (claim.executionWorkspaceAccess === "read-only" ? "reviewer" : "developer");
              const sessionGeneration = claim.sessionGeneration ?? 1;

              if (claim.executionWorkspaceAccess === "read-only" && target) {
                const transport = new SshCommandTransport(target);
                const repoPaths =
                  isMultiRepoTask && base.repositories?.length
                    ? base.repositories.map((r) => r.repositoryIdentity)
                    : [base.repositoryPath];
                const beforeSnapshots = [];
                for (const rp of repoPaths) {
                  beforeSnapshots.push(await captureReadOnlySnapshot(sshExecutor, transport, binding, rp));
                }
                const claudeBin = target.cliPaths?.claude ?? "claude";
                const model = claim.modelConfig?.model ?? config.claudeModel ?? "sonnet";
                // Reviewer ALWAYS runs without session persistence and never touches developer checkpoints (T24)
                const claudeArgs = buildClaudeArgs(
                  claim.problem,
                  model,
                  true,
                  config.claudeMaxTurns ?? 100,
                  "read-only",
                );
                let cleanupMcp: () => Promise<boolean> = async () => true;
                let claudeSecretsCleanup: () => Promise<boolean> = async () => true;
                let cancelUnconfirmed = false;
                try {
                  cleanupMcp = await prepareRemoteMcp(claudeArgs);
                  const claudeSecrets = await prepareRemoteClaudeSecrets();
                  claudeSecretsCleanup = claudeSecrets.cleanup;
                  const streamed = await runSshClaudeStreaming(claudeBin, claudeArgs, claudeSecrets.envSetupCommand);
                  const afterSnapshots = [];
                  const perRepoReviewSummaries: Array<{
                    repositoryId: string;
                    repositoryPath: string;
                    baseCommit: string;
                    indexDigest: string;
                    baselineDigest: string;
                    summary: WorkspaceChangeSummary;
                  }> = [];
                  for (let i = 0; i < repoPaths.length; i++) {
                    const afterSnap = await captureReadOnlySnapshot(sshExecutor, transport, binding, repoPaths[i]!);
                    assertReadOnlyUnchanged(beforeSnapshots[i]!, afterSnap);
                    afterSnapshots.push(afterSnap);
                    if (isMultiRepoTask && base.repositories?.[i] && multiRepoAuth) {
                      const observed = base.repositories[i]!;
                      const authRepo = multiRepoAuth.repositories.find(
                        (r) => r.repositoryPath === observed.repositoryPath,
                      );
                      if (authRepo) {
                        perRepoReviewSummaries.push({
                          repositoryId: authRepo.repository.id,
                          repositoryPath: observed.repositoryPath,
                          baseCommit: observed.baseCommit,
                          indexDigest: observed.indexDigest,
                          baselineDigest: createHash("sha256")
                            .update(
                              JSON.stringify({
                                baseCommit: observed.baseCommit,
                                branch: observed.branch,
                                detached: observed.detached,
                              }),
                            )
                            .digest("hex"),
                          summary: afterSnap.changeSummary,
                        });
                      }
                    }
                  }
                  const reviewSummary =
                    isMultiRepoTask && perRepoReviewSummaries.length > 0
                      ? buildMultiRepoAggregatedSummary(perRepoReviewSummaries)
                      : afterSnapshots[0]!.changeSummary;
                  return {
                    result: streamed.result,
                    source: {
                      repositoryUrl: base.repositoryIdentity,
                      repositoryBranch: base.branch,
                      commitSha: base.baseCommit,
                    },
                    workspaceChangeSummary: reviewSummary,
                    ...(streamed.runtimeSessionId ? { runtimeSessionId: streamed.runtimeSessionId } : {}),
                  };
                } catch (err) {
                  if (err instanceof Error && err.message === "REMOTE_CANCEL_UNCONFIRMED") {
                    cancelUnconfirmed = true;
                    sshCancelUnconfirmed = true;
                  } else {
                    for (let i = 0; i < repoPaths.length; i++) {
                      const afterSnap = await captureReadOnlySnapshot(sshExecutor, transport, binding, repoPaths[i]!);
                      assertReadOnlyUnchanged(beforeSnapshots[i]!, afterSnap);
                    }
                  }
                  throw err;
                } finally {
                  const mcpCleaned = await cleanupMcp();
                  const secretsCleaned = await claudeSecretsCleanup();
                  if (!cancelUnconfirmed && mcpCleaned && secretsCleaned) {
                    removeRecoveryRecord(config.repositoryRoot, binding.targetRef, binding.workspaceKey, claim.runId);
                  }
                }
              }

              if (claim.executionKind === "agent" && target) {
                const claudeBin = target.cliPaths?.claude ?? "claude";
                const model = claim.modelConfig?.model ?? config.claudeModel ?? "sonnet";
                const shouldPersistSession = Boolean(claim.workspaceKey) && sessionRole === "developer";
                const isolatedHome = `${envVars.SKILLHUB_TMP_DIR}/home`;
                const claudeArgs = buildClaudeArgs(
                  claim.problem,
                  model,
                  true,
                  config.claudeMaxTurns ?? 100,
                  "workspace-write",
                  shouldPersistSession
                    ? { persist: true, ...(claim.runtimeSessionId ? { resumeId: claim.runtimeSessionId } : {}) }
                    : undefined,
                );
                let cleanupMcp: () => Promise<boolean> = async () => true;
                let claudeSecretsCleanup: () => Promise<boolean> = async () => true;
                let cancelUnconfirmed = false;
                try {
                  if (shouldPersistSession && claim.runtimeSessionId) {
                    await sshExecutor.restoreSessionCheckpoint(binding, {
                      role: "developer",
                      taskId: claim.taskId,
                      sessionGeneration,
                      expectedSessionId: claim.runtimeSessionId,
                      isolatedHome,
                    });
                  }
                  let preDevStates: WorkspaceRepositoryCheckpointState[] | null = null;
                  if (isMultiRepoTask && base.repositories?.length && checkpointStore) {
                    const preDev = await captureMultiRepoCheckpointStates();
                    preDevStates = preDev.states;
                    if (checkpointStore.get(checkpointAttemptKey)) {
                      const resumeCheck = checkpointStore.verifyResume({
                        workAttemptId: checkpointAttemptKey,
                        current: preDev.states,
                      });
                      if (!resumeCheck.comparison.matches) {
                        throw new Error("WORKSPACE_CHECKPOINT_DRIFT");
                      }
                    }
                  }
                  cleanupMcp = await prepareRemoteMcp(claudeArgs);
                  const claudeSecrets = await prepareRemoteClaudeSecrets();
                  claudeSecretsCleanup = claudeSecrets.cleanup;
                  const streamed = await runSshClaudeStreaming(claudeBin, claudeArgs, claudeSecrets.envSetupCommand);
                  if (shouldPersistSession && streamed.runtimeSessionId) {
                    await sshExecutor.saveSessionCheckpoint(binding, {
                      role: "developer",
                      taskId: claim.taskId,
                      sessionGeneration,
                      sessionId: streamed.runtimeSessionId,
                      runId: claim.runId,
                      isolatedHome,
                    });
                  }
                  let summary: WorkspaceChangeSummary;
                  if (isMultiRepoTask && base.repositories?.length) {
                    const captured = await captureMultiRepoCheckpointStates();
                    validateWorkspaceDelta(captured.deltaScopes, 500);
                    summary = captured.aggregatedSummary;
                    if (checkpointStore) {
                      checkpointStore.advance({
                        snapshot: {
                          physicalWorkspaceId,
                          workAttemptId: checkpointAttemptKey,
                          baselineId: base.baseCommit,
                          fencing: physicalLeaseFencing ?? 1,
                          repositories: captured.states,
                          capturedAt: Date.now(),
                        },
                        preWriteCurrent: preDevStates ?? captured.states,
                        ...(physicalLeaseStore && physicalLeaseFencing !== null
                          ? {
                              assertLeaseHeld: () => {
                                physicalLeaseStore!.assertHeld({
                                  physicalWorkspaceId,
                                  workItemId: claim.workItemId ?? claim.taskId,
                                  workerId: config.workerId,
                                  fencing: physicalLeaseFencing!,
                                  now: Date.now(),
                                });
                              },
                            }
                          : {}),
                      });
                    }
                  } else {
                    summary = await sshExecutor.collectChangeSummary(binding, base.baseCommit);
                  }
                  return {
                    result: streamed.result,
                    source: {
                      repositoryUrl: base.repositoryIdentity,
                      repositoryBranch: base.branch,
                      commitSha: base.baseCommit,
                    },
                    workspaceChangeSummary: summary,
                    ...(streamed.runtimeSessionId
                      ? { runtimeSessionId: streamed.runtimeSessionId }
                      : claim.runtimeSessionId
                        ? { runtimeSessionId: claim.runtimeSessionId }
                        : {}),
                  };
                } catch (err) {
                  if (err instanceof Error && err.message === "REMOTE_CANCEL_UNCONFIRMED") {
                    cancelUnconfirmed = true;
                    sshCancelUnconfirmed = true;
                  } else if (isMultiRepoTask && base.repositories?.length) {
                    // Spec §3.3.1: Also re-verify delta boundaries after failure/timeout/cancel.
                    const postErr = await captureMultiRepoCheckpointStates().catch(() => null);
                    if (postErr) {
                      validateWorkspaceDelta(postErr.deltaScopes, 500);
                    }
                  }
                  throw err;
                } finally {
                  const mcpCleaned = await cleanupMcp();
                  const secretsCleaned = await claudeSecretsCleanup();
                  if (!cancelUnconfirmed && mcpCleaned && secretsCleaned) {
                    removeRecoveryRecord(config.repositoryRoot, binding.targetRef, binding.workspaceKey, claim.runId);
                  }
                }
              }

              const summary = await sshExecutor.collectChangeSummary(binding, base.baseCommit);
              removeRecoveryRecord(config.repositoryRoot, binding.targetRef, binding.workspaceKey, claim.runId);
              return {
                result: `SSH target ${binding.targetRef} prepared at ${base.baseCommit}`,
                source: {
                  repositoryUrl: base.repositoryIdentity,
                  repositoryBranch: base.branch,
                  commitSha: base.baseCommit,
                },
                workspaceChangeSummary: summary,
                ...(claim.runtimeSessionId ? { runtimeSessionId: claim.runtimeSessionId } : {}),
              };
            } finally {
              // Spec §3.2: NEVER release the physical workspace lease when remote process stop is unconfirmed.
              if (!sshCancelUnconfirmed && physicalLeaseFencing !== null && physicalLeaseStore) {
                try {
                  physicalLeaseStore.release({
                    physicalWorkspaceId,
                    workItemId: claim.workItemId ?? claim.taskId,
                    workerId: config.workerId,
                    fencing: physicalLeaseFencing,
                  });
                } catch {
                  /* best-effort release on exit */
                }
              }
            }
          }
          return executor(claim, signal);
        },
        {
          heartbeatMs: config.heartbeatMs,
          expertId: config.expertId ?? config.capability,
        },
      );
    },
    close: () => {
      client.close();
      try {
        ownedCheckpointStore?.close();
      } catch {
        /* ignore close error */
      }
      try {
        ownedPhysicalLeaseDb?.close();
      } catch {
        /* ignore close error */
      }
    },
  };
}
