import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import {
  compareWorkspaceCheckpoint,
  type WorkspaceCheckpointStore,
  type WorkspaceRepositoryCheckpointState,
} from "./workspace-checkpoint-store.js";
import { inspectFilesystemFingerprint } from "./workspace-restore-engine.js";
import type { WorkspaceRepositoryBaseInfo } from "./execution-backend.js";
import type { Claim } from "./task-store.js";
import type { ExecutionEnvironmentBinding } from "./verification-policy.js";
import type { ExpertModelConfig } from "./expert-store.js";
import { resolveExpertModelCredentialEnvName } from "./model-credential-resolver.js";
import {
  ensureSingleUidWorkspaceOwnerAccess,
  grantExecutionContainerAccess,
  prepareRepositoryWorkspace,
  prepareRuntimeStateDirectory,
  type GitCredentialConfig,
} from "./repository-workspace.js";
import { buildCodexArgs } from "./codex-runtime.js";
import { parseAgentExecutionResult, requiresAgentOutcomeProtocol } from "./agent-execution-outcome.js";
import { parseClaudeResult, buildClaudeArgs } from "./claude-runtime.js";
import { buildAgentDockerArgs } from "./agent-container-executor.js";
import type { MultiRepoDockerMountInput } from "./workspace-role-isolation.js";
import { assertCompositeSubjectStable, computeWorkspaceSubjectRevision } from "./workspace-subject-revision.js";
import { validateWorkspaceDelta } from "./workspace-delta-guard.js";
import { runAgentProcess, type AgentProcessOptions } from "./agent-process.js";
import { ExecutorFailureError } from "./executor-diagnostic.js";
import { safeExecutorFailureCode } from "./executor-failure.js";
import type { ExecutionActivity } from "./execution-activity.js";
import { runVerificationPolicy } from "./verification-runner.js";
import { assertRuntimeProfileBackend } from "./runtime-profile-policy.js";
import { computeWorkspaceChangeSummary, type WorkspaceChangeSummary } from "./workspace-change-summary.js";
import { assertWorkspaceProcessIdentity, supportsSingleUidWorkspace } from "./workspace-process-identity.js";
import {
  EXECUTION_ENVIRONMENT_INSTALL_TIMEOUT_MS,
  startExecutionEnvironmentInstallerBroker,
  type DockerCommandResult,
  type ExecutionEnvironmentInstallerBroker,
} from "./execution-environment-installer.js";

const EXECUTION_ENVIRONMENT_GUIDANCE = [
  "Team Skill Hub execution environment:",
  "If a required Debian/Ubuntu system package is missing, use skillhub-install-package <package> [...] with exact package names.",
  "Do not run sudo or apt directly; do not run apt-get directly.",
  "Do not pass package-manager flags, URLs, local package paths, repository changes, or shell expressions to the installer.",
  "After the installer succeeds, continue the current Task; the dependency is also persisted for later Tasks on the same WorkItem resource.",
].join("\n");

function withExecutionEnvironmentGuidance(problem: string, enabled: boolean): string {
  return enabled ? EXECUTION_ENVIRONMENT_GUIDANCE + "\n\n" + problem : problem;
}

export interface DockerAgentExecutorOptions {
  image: string;
  backend?: "codex" | "claude";
  claudeModel?: string;
  claudeMaxTurns?: number;
  sourcePath: string;
  repositoryRoot?: string;
  sharedTempRoot?: string;
  gitCredentialConfigs?: Readonly<Record<string, GitCredentialConfig>>;
  network: string;
  seccompProfile?: "default" | "unconfined";
  envNames: readonly string[];
  modelCredentialEnvNames?: Readonly<Record<string, string>>;
  mcpCredentialFiles?: Readonly<Record<string, string>>;
  mcpDefaultUrl?: string;
  authFilePath?: string;
  configFilePath?: string;
  timeoutMs: number;
  idleTimeoutMs?: number;
  multiRepoIsolation?: MultiRepoDockerMountInput;
  resolveMultiRepoIsolation?: (claim: Claim) => MultiRepoDockerMountInput | undefined;
  physicalLeaseStore?: import("./workspace-physical-lease.js").WorkspacePhysicalLeaseStore;
  workerId?: string;
  checkpointStore?: WorkspaceCheckpointStore;
  onMultiRepoFreeze?: (input: {
    claim: Claim;
    workspacePath: string;
    repositories: Array<WorkspaceRepositoryBaseInfo & { repositoryId: string }>;
  }) => Promise<NonNullable<Claim["workspaceBaseline"]>>;
  verificationTmpfsMb?: number;
  maxOutputBytes?: number;
  onStage?: (claim: Claim, stage: string, details?: string) => Promise<void>;
  onActivity?: (
    claim: Claim,
    stage: string,
    sequence: number,
    tool?: string,
    count?: number,
    details?: string,
  ) => Promise<void>;
  runProcess?: (options: AgentProcessOptions) => Promise<string>;
  runVerificationPolicy?: typeof runVerificationPolicy;
  prepareRepositoryWorkspace?: typeof prepareRepositoryWorkspace;
  workerIdentity?: { uid: number; gid: number };
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function buildExpertCodexConfig(
  config: ExpertModelConfig,
  options: DockerAgentExecutorOptions,
): { content: string; envNames: string[] } {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(config.providerId) || config.wireApi !== "responses")
    throw new Error("INVALID_EXPERT_MODEL_CONFIG");
  const envKey = resolveExpertModelCredentialEnvName(config, {
    allowedEnvNames: options.envNames,
    credentialEnvNames: options.modelCredentialEnvNames,
  });
  const content = [
    `model = ${tomlString(config.model)}`,
    `model_provider = ${tomlString(config.providerId)}`,
    "",
    `[model_providers.${config.providerId}]`,
    `name = ${tomlString(config.providerId)}`,
    `base_url = ${tomlString(config.baseUrl)}`,
    `wire_api = ${tomlString(config.wireApi)}`,
    ...(envKey ? [`env_key = ${tomlString(envKey)}`] : []),
    "requires_openai_auth = false",
    "supports_websockets = false",
    "",
  ].join("\n");
  const envNames = [
    ...new Set([
      ...config.allowedEnvNames,
      ...options.envNames.filter((name) => /^(?:HTTP|HTTPS|ALL|NO)_PROXY$|^(?:http|https|all|no)_proxy$/.test(name)),
    ]),
  ];
  return { content, envNames };
}

function validMcpToolName(tool: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(tool);
}

function validateMcpEndpoint(raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("WORKER_MCP_URL_INVALID");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname)
  )
    throw new Error("WORKER_MCP_URL_INVALID");
}

function mergeNoProxyHost(current: string | undefined, host: string): string {
  const values = (current ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!values.some((value) => value.toLowerCase() === host.toLowerCase())) values.push(host);
  return values.join(",");
}

function readMcpWorkerKey(file: string | undefined): string {
  if (!file) throw new Error("WORKER_MCP_CREDENTIAL_NOT_CONFIGURED");
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0)
    throw new Error("WORKER_MCP_CREDENTIAL_UNSAFE");
  const key = readFileSync(file, "utf8").trim();
  if (!/^skh_[A-Za-z0-9_-]{32,}$/.test(key)) throw new Error("WORKER_MCP_CREDENTIAL_INVALID");
  return key;
}

async function dockerCommand(
  args: readonly string[],
  timeoutMs = 2_000,
  maxOutputBytes = 256,
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", [...args], { stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    let outputOverflow = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("DOCKER_COMMAND_TIMEOUT"));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      const part = chunk.toString("utf8");
      if (stdout.length + part.length > maxOutputBytes) outputOverflow = true;
      stdout += part.slice(0, Math.max(0, maxOutputBytes - stdout.length));
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (outputOverflow) reject(new Error("DOCKER_COMMAND_OUTPUT_OVERFLOW"));
      else resolve({ code, stdout: stdout.trim() });
    });
  });
}

async function inspectDockerImageId(image: string): Promise<string> {
  const inspected = await dockerCommand(["image", "inspect", "-f", "{{.Id}}", image], 5_000, 512);
  if (inspected.code !== 0 || !/^sha256:[a-f0-9]{64}$/.test(inspected.stdout)) {
    throw new Error("EXECUTION_ENVIRONMENT_IMAGE_UNAVAILABLE");
  }
  return inspected.stdout;
}

function resolveClaimExecutionEnvironment(
  claim: Claim,
  baseImage: string,
): {
  revision: number;
  image: string;
  imageDigest: string | null;
  identity: string | null;
} {
  const revision = claim.environmentRevision ?? 0;
  const hasAny =
    claim.environmentImage != null || claim.environmentImageDigest != null || claim.environmentIdentity != null;
  if (revision === 0) {
    if (hasAny) throw new Error("INVALID_EXECUTION_ENVIRONMENT");
    return { revision: 0, image: baseImage, imageDigest: null, identity: null };
  }
  if (
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    !claim.environmentImage ||
    !claim.environmentImageDigest ||
    !/^sha256:[a-f0-9]{64}$/.test(claim.environmentImageDigest) ||
    !claim.environmentIdentity
  ) {
    throw new Error("INVALID_EXECUTION_ENVIRONMENT");
  }
  return {
    revision,
    image: claim.environmentImage,
    imageDigest: claim.environmentImageDigest,
    identity: claim.environmentIdentity,
  };
}

async function stopDockerContainer(name: string): Promise<void> {
  // Cancellation can arrive while `docker run` is still creating the container.
  // Retry briefly so the create request cannot win a race against a one-shot stop.
  const deadline = Date.now() + 5_000;
  do {
    try {
      const inspect = await dockerCommand(["inspect", "-f", "{{.State.Status}}", name], 1_000);
      if (inspect.code === 0) {
        const removed = await dockerCommand(["rm", "-f", name], 2_000);
        if (removed.code === 0) return;
      }
    } catch {
      /* retry until the bounded deadline, then process-group kill is fallback */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error("DOCKER_STOP_FAILED");
}

/** Remove only containers for earlier fenced attempts of a task already claimed by this Worker.
 * Never remove the same or a newer fencing value; only managed, labeled containers
 * on the same Docker daemon are eligible. Reclaim runs before launching the new attempt.
 */
export async function cleanupSupersededTaskContainers(claim: Pick<Claim, "taskId" | "fencing">): Promise<number> {
  if (!/^[a-f0-9-]{36}$/.test(claim.taskId) || !Number.isSafeInteger(claim.fencing) || claim.fencing < 1) {
    return 0; // legacy/mocked task IDs never trigger Docker container removal
  }
  const listing = await dockerCommand(
    [
      "ps",
      "-aq",
      "--filter",
      "label=team-skill-hub.expert-managed=1",
      "--filter",
      `label=team-skill-hub.task-id=${claim.taskId}`,
    ],
    3_000,
    64 * 1024,
  );
  if (listing.code !== 0) throw new Error("DOCKER_RECLAIM_LIST_FAILED");
  // Fail closed on truncated Docker output rather than acting on partial container IDs.
  const ids = listing.stdout.split(/\s+/).filter(Boolean);
  let removed = 0;
  for (const id of ids) {
    if (!/^[a-f0-9]{12,64}$/.test(id)) throw new Error("DOCKER_RECLAIM_INVALID_CONTAINER_ID");
    const inspected = await dockerCommand(
      ["inspect", "-f", '{{index .Config.Labels "team-skill-hub.fencing"}}', id],
      2_000,
    );
    if (inspected.code !== 0) continue; // container already vanished
    const fence = Number(inspected.stdout);
    if (!Number.isSafeInteger(fence) || fence < 1 || fence >= claim.fencing) continue;
    const result = await dockerCommand(["rm", "-f", id], 5_000);
    if (result.code !== 0) throw new Error("DOCKER_RECLAIM_REMOVE_FAILED");
    removed++;
  }
  return removed;
}

export function classifyPermissionDeniedFailure(message: string): { code: string; message: string } | null {
  const text = message.trim();
  if (!text) return null;
  if (/\bWORKSPACE_MUTATION_NOT_AUTHORIZED\b/.test(text)) {
    return { code: "WORKSPACE_MUTATION_NOT_AUTHORIZED", message: text };
  }
  if (/\bWORKSPACE_WRITE_PERMISSION_DENIED\b/.test(text)) {
    return { code: "WORKSPACE_WRITE_PERMISSION_DENIED", message: text };
  }
  if (/\bEROFS\b|read-only file system|cannot write[^.\n]{0,80}read-only|workspace is mounted read-only/i.test(text)) {
    return { code: "WORKSPACE_WRITE_PERMISSION_DENIED", message: text };
  }
  if (/\b(?:AGENT_BLOCKED|AGENT_FAILED):PERMISSION_DENIED\b|\bPERMISSION_DENIED\b/.test(text)) {
    return { code: "PERMISSION_DENIED", message: text };
  }
  return null;
}

export function createDockerAgentExecutor(options: DockerAgentExecutorOptions) {
  const runProcess = options.runProcess ?? runAgentProcess;
  return async (
    claim: Claim,
    signal: AbortSignal,
  ): Promise<
    | string
    | {
        result: string;
        source?: { repositoryUrl?: string; repositoryBranch?: string; commitSha: string };
        verificationResults?: import("./verification-policy.js").VerificationEvidenceResult[];
        workspaceChangeSummary?: WorkspaceChangeSummary;
        executionEnvironment?: ExecutionEnvironmentBinding;
        executionOutcome?: import("./agent-execution-outcome.js").AgentExecutionOutcome;
      }
  > => {
    // Single-repository Docker mounts cannot enforce per-repository write
    // boundaries; require an explicit role-enforced multiRepoIsolation mount config.
    const multiRepoIsolation = options.multiRepoIsolation ?? options.resolveMultiRepoIsolation?.(claim);
    if (claim.deploymentSnapshot?.workspaceAuthorization !== undefined && !multiRepoIsolation) {
      throw new Error("MULTI_REPO_ISOLATION_UNAVAILABLE");
    }
    if (multiRepoIsolation && !existsSync(multiRepoIsolation.workspacePath)) {
      throw new Error("MULTI_REPO_WORKSPACE_NOT_FOUND");
    }
    const canonicalDockerWorkspace = multiRepoIsolation ? realpathSync(multiRepoIsolation.workspacePath) : null;
    const physicalWorkspaceId = canonicalDockerWorkspace ? `docker:${canonicalDockerWorkspace}` : null;
    let physicalLeaseFencing: number | null = null;
    if (physicalWorkspaceId && options.physicalLeaseStore) {
      const acquired = options.physicalLeaseStore.acquire({
        physicalWorkspaceId,
        workItemId: claim.workItemId ?? claim.taskId,
        workerId: options.workerId ?? claim.workerId,
        now: Date.now(),
        durationMs: Math.max(options.timeoutMs ?? 120_000, 60_000),
      });
      physicalLeaseFencing = acquired.fencing;
    }
    const assertLeaseHeld = () => {
      if (!physicalWorkspaceId || physicalLeaseFencing === null || !options.physicalLeaseStore) {
        throw new Error("WORKSPACE_RESTORE_ISOLATION_UNAVAILABLE");
      }
      options.physicalLeaseStore.assertHeld({
        physicalWorkspaceId,
        workItemId: claim.workItemId ?? claim.taskId,
        workerId: options.workerId ?? claim.workerId,
        fencing: physicalLeaseFencing,
        now: Date.now(),
      });
    };
    const collectDockerMultiRepoState = async (baselineByRepo?: ReadonlyMap<string, WorkspaceRepositoryBaseInfo>) => {
      if (!multiRepoIsolation || !claim.deploymentSnapshot?.workspaceAuthorization) return null;
      const authRepos = claim.deploymentSnapshot.workspaceAuthorization.repositories;
      const changedFiles: string[] = [];
      const addedFiles: string[] = [];
      const deletedFiles: string[] = [];
      let insertions = 0;
      let deletions = 0;
      const repoEntries: Array<{
        repositoryId: string;
        repositoryPath: string;
        repositoryIdentity: string;
        baseCommit: string;
        branch: string;
        detached: boolean;
        indexDigest: string;
        rawIndexDigest: string;
        stagedPaths: string[];
        editablePaths: string[];
        initialDirtyDigests?: Record<string, string>;
        initialSummary: WorkspaceChangeSummary;
        summary: WorkspaceChangeSummary;
      }> = [];
      const states: WorkspaceRepositoryCheckpointState[] = [];
      const repositorySummaries: Record<string, WorkspaceChangeSummary> = {};
      const subjectRepos = [];
      const deltaScopes = [];
      const prefixPath = (repoPath: string, file: string) =>
        repoPath === "." ? file : `${repoPath.replace(/\/+$/, "")}/${file}`;
      for (const authRepo of authRepos) {
        const repoRoot =
          authRepo.repositoryPath === "."
            ? canonicalDockerWorkspace!
            : path.resolve(canonicalDockerWorkspace!, authRepo.repositoryPath);
        const baseCommit = execFileSync("git", ["-c", "safe.directory=*", "rev-parse", "HEAD"], {
          cwd: repoRoot,
          encoding: "utf8",
        }).trim();
        let branchRaw = "";
        try {
          branchRaw = execFileSync("git", ["-c", "safe.directory=*", "symbolic-ref", "--quiet", "--short", "HEAD"], {
            cwd: repoRoot,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          }).trim();
        } catch (branchErr) {
          const status = (branchErr as { status?: number | null })?.status;
          if (status !== 1) throw branchErr;
          branchRaw = "";
        }
        const indexDigest = createHash("sha256")
          .update(
            execFileSync("git", ["-c", "safe.directory=*", "ls-files", "--stage", "-z"], {
              cwd: repoRoot,
              env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
            }),
          )
          .digest("hex");
        const indexRel = execFileSync("git", ["-c", "safe.directory=*", "rev-parse", "--git-path", "index"], {
          cwd: repoRoot,
          encoding: "utf8",
          env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
        }).trim();
        const indexBytes = readFileSync(path.resolve(repoRoot, indexRel));
        const rawIndexDigest = createHash("sha256").update(indexBytes).digest("hex");
        const stagedRaw = execFileSync("git", ["-c", "safe.directory=*", "diff", "--cached", "--name-only", "-z"], {
          cwd: repoRoot,
          encoding: "utf8",
          env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
        });
        const allStagedPaths = stagedRaw.split("\0").filter((p) => p.length > 0);
        const repoSummary = await computeWorkspaceChangeSummary(repoRoot, baseCommit);
        const currentDirtyDigests: Record<string, string> = Object.create(null);
        const paths: WorkspaceRepositoryCheckpointState["paths"] = Object.create(null);
        for (const rel of new Set([
          ...repoSummary.changedFiles,
          ...repoSummary.addedFiles,
          ...repoSummary.deletedFiles,
          ...allStagedPaths,
        ])) {
          const full = path.resolve(repoRoot, rel);
          // Never traverse a replaced parent directory to fingerprint a file outside the repository.
          if (existsSync(path.dirname(full)) && realpathSync(path.dirname(full)) !== path.dirname(full)) {
            throw new Error("WORKSPACE_RESTORE_PATH_ESCAPE");
          }
          const fingerprint = inspectFilesystemFingerprint(full);
          paths[rel] = fingerprint;
          if (fingerprint.state === "absent") currentDirtyDigests[rel] = "DELETED";
          else if (fingerprint.state === "symlink") currentDirtyDigests[rel] = `120000:${fingerprint.sha256}`;
          else if (fingerprint.state === "file") {
            currentDirtyDigests[rel] = `${fingerprint.mode! & 0o111 ? "100755" : "100644"}:${fingerprint.sha256}`;
          } else throw new Error("UNSUPPORTED_WORKSPACE_CHANGE_TYPE");
        }
        const baseline = baselineByRepo?.get(authRepo.repository.id);
        if (
          baselineByRepo &&
          (!baseline ||
            baseline.repositoryPath !== authRepo.repositoryPath ||
            baseline.repositoryIdentity !== repoRoot ||
            baseline.baseCommit !== baseCommit ||
            baseline.branch !== (branchRaw || "HEAD") ||
            baseline.detached !== !branchRaw ||
            baseline.indexDigest !== indexDigest ||
            baseline.rawIndexDigest !== rawIndexDigest)
        ) {
          throw new Error("WORKSPACE_BASELINE_INDEX_DRIFT");
        }
        states.push({
          repositoryId: authRepo.repository.id,
          repositoryPath: authRepo.repositoryPath,
          repositoryIdentity: repoRoot,
          headCommit: baseCommit,
          branch: branchRaw || "HEAD",
          detached: !branchRaw,
          indexDigest,
          rawIndexDigest,
          paths,
        });
        const baselineDirty = baselineByRepo?.get(authRepo.repository.id)?.initialDirtyDigests;
        const protectedPaths = Object.keys(baselineDirty ?? {});
        if (protectedPaths.some((rel) => baselineDirty![rel] !== currentDirtyDigests[rel])) {
          throw new Error("WORKSPACE_PROTECTED_PATH_CHANGED");
        }
        const netRepoSummary = protectedPaths.length
          ? await computeWorkspaceChangeSummary(repoRoot, baseCommit, new Set(protectedPaths))
          : repoSummary;
        const netStagedPaths = baselineByRepo ? [] : allStagedPaths;
        for (const f of netRepoSummary.changedFiles) changedFiles.push(prefixPath(authRepo.repositoryPath, f));
        for (const f of netRepoSummary.addedFiles) addedFiles.push(prefixPath(authRepo.repositoryPath, f));
        for (const f of netRepoSummary.deletedFiles) deletedFiles.push(prefixPath(authRepo.repositoryPath, f));
        insertions += netRepoSummary.diffStat.insertions;
        deletions += netRepoSummary.diffStat.deletions;
        repositorySummaries[authRepo.repository.id] = netRepoSummary;
        repoEntries.push({
          repositoryId: authRepo.repository.id,
          repositoryPath: authRepo.repositoryPath,
          repositoryIdentity: repoRoot,
          baseCommit,
          branch: branchRaw || "HEAD",
          detached: !branchRaw,
          indexDigest,
          rawIndexDigest,
          stagedPaths: allStagedPaths,
          editablePaths: [...authRepo.editablePaths],
          ...(Object.keys(currentDirtyDigests).length > 0 ? { initialDirtyDigests: currentDirtyDigests } : {}),
          initialSummary: repoSummary,
          summary: netRepoSummary,
        });
        subjectRepos.push({
          repositoryId: authRepo.repository.id,
          repositoryPath: authRepo.repositoryPath,
          baseCommit,
          headCommit: baseCommit,
          baselineDigest: createHash("sha256")
            .update(JSON.stringify({ baseCommit, branch: branchRaw || "HEAD", detached: !branchRaw }))
            .digest("hex"),
          indexDigest,
          contentRevision: repoSummary.contentRevision,
        });
        deltaScopes.push({
          repositoryId: authRepo.repository.id,
          editablePaths: authRepo.editablePaths,
          protectedPaths,
          changedPaths: [...netRepoSummary.changedFiles, ...netRepoSummary.addedFiles, ...netRepoSummary.deletedFiles],
          stagedPaths: netStagedPaths,
          nestedRepositoryPaths: authRepos
            .filter(
              (other) =>
                other.repositoryPath !== authRepo.repositoryPath &&
                (authRepo.repositoryPath === "." || other.repositoryPath.startsWith(`${authRepo.repositoryPath}/`)),
            )
            .map((other) =>
              authRepo.repositoryPath === "."
                ? other.repositoryPath
                : other.repositoryPath.slice(authRepo.repositoryPath.length + 1),
            ),
        });
      }
      const sortPaths = (items: string[]) => [...new Set(items)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const sortedChanged = sortPaths(changedFiles);
      const sortedAdded = sortPaths(addedFiles);
      const sortedDeleted = sortPaths(deletedFiles);
      const workspaceAuthorization = claim.deploymentSnapshot?.workspaceAuthorization;
      const frozenVerificationSteps = workspaceAuthorization?.verificationSteps ?? [];
      const compositeSubject = computeWorkspaceSubjectRevision({
        environmentIdentity: `docker:${canonicalDockerWorkspace}`,
        verificationConfigRevision: createHash("sha256")
          .update(
            JSON.stringify({
              deploymentId: workspaceAuthorization?.deploymentId ?? claim.deploymentSnapshot?.deploymentId ?? "",
              configVersion: workspaceAuthorization?.configVersion ?? claim.deploymentSnapshot?.configVersion ?? 0,
              verificationSteps: frozenVerificationSteps,
            }),
          )
          .digest("hex")
          .slice(0, 16),
        repositories: subjectRepos,
      });
      const singleRepoContentRevision =
        repoEntries.length === 1
          ? repoEntries[0]!.summary.contentRevision
          : compositeSubject.slice("workspace:".length);
      const aggregatedSummary: WorkspaceChangeSummary = {
        baseCommit: (repoEntries[0]?.baseCommit ?? "0".repeat(40)).toLowerCase(),
        changedFiles: sortedChanged,
        addedFiles: sortedAdded,
        deletedFiles: sortedDeleted,
        diffStat: {
          filesChanged: sortedChanged.length + sortedAdded.length + sortedDeleted.length,
          insertions,
          deletions,
        },
        contentRevision: singleRepoContentRevision,
        compositeSubjectRevision: compositeSubject,
        repositorySummaries,
      };
      return { repoEntries, states, aggregatedSummary, compositeSubject, deltaScopes };
    };
    try {
      const backend = options.backend ?? "claude";
      if (backend !== "codex" && backend !== "claude") throw new Error("INVALID_EXECUTOR_BACKEND");
      const inheritedEnvironment = resolveClaimExecutionEnvironment(claim, options.image);
      const inspectEnvironmentImage = options.runProcess === undefined && options.runVerificationPolicy === undefined;
      const actualStartImageDigest =
        (inspectEnvironmentImage
          ? await inspectDockerImageId(inheritedEnvironment.image)
          : inheritedEnvironment.imageDigest
        )?.toLowerCase() ?? null;
      if (
        inheritedEnvironment.imageDigest &&
        actualStartImageDigest !== inheritedEnvironment.imageDigest.toLowerCase()
      ) {
        throw new Error("EXECUTION_ENVIRONMENT_IMAGE_MISMATCH");
      }
      const executionEnvironment =
        claim.workspaceKey && actualStartImageDigest
          ? {
              revision: inheritedEnvironment.revision,
              imageRef: inheritedEnvironment.image,
              imageDigest: actualStartImageDigest,
              identity:
                "workspace:" +
                claim.workspaceKey +
                "|rev:" +
                String(inheritedEnvironment.revision) +
                "|image:" +
                actualStartImageDigest,
            }
          : undefined;
      if (inheritedEnvironment.identity && executionEnvironment?.identity !== inheritedEnvironment.identity) {
        throw new Error("EXECUTION_ENVIRONMENT_IDENTITY_MISMATCH");
      }
      let runtimePolicy: {
        workspaceAccess: "read-only" | "read-write";
        agentPermissions: "read-only" | "workspace-write";
      } = { workspaceAccess: "read-only", agentPermissions: "read-only" };
      const runtimeProfile = claim.deploymentSnapshot?.runtimeProfile;
      if (runtimeProfile) {
        try {
          runtimePolicy = assertRuntimeProfileBackend(runtimeProfile, backend);
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "UNKNOWN_RUNTIME_PROFILE") throw error;
        }
      }
      const requestedWorkspaceAccess = claim.executionWorkspaceAccess ?? runtimePolicy.workspaceAccess;
      if (requestedWorkspaceAccess === "read-write" && runtimePolicy.workspaceAccess !== "read-write") {
        throw new Error("RUNTIME_PROFILE_MISMATCH");
      }
      const workspaceAccess = requestedWorkspaceAccess;
      const agentPermissions = workspaceAccess === "read-only" ? "read-only" : runtimePolicy.agentPermissions;
      const workerUid = options.workerIdentity?.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
      const workerGid = options.workerIdentity?.gid ?? (typeof process.getgid === "function" ? process.getgid() : 0);
      const currentIdentitySupportsV2 = supportsSingleUidWorkspace({ uid: workerUid, gid: workerGid });
      if (claim.workspacePermissionModel === "single-uid-v2") {
        const hasOwnerUid = claim.workspaceOwnerUid !== null && claim.workspaceOwnerUid !== undefined;
        const hasOwnerGid = claim.workspaceOwnerGid !== null && claim.workspaceOwnerGid !== undefined;
        if (hasOwnerUid !== hasOwnerGid) throw new Error("WORKSPACE_IDENTITY_MISMATCH");
        if (hasOwnerUid) {
          assertWorkspaceProcessIdentity(
            {
              permissionModel: claim.workspacePermissionModel,
              ownerUid: claim.workspaceOwnerUid,
              ownerGid: claim.workspaceOwnerGid,
            },
            { uid: workerUid, gid: workerGid },
          );
        } else if (!currentIdentitySupportsV2) {
          throw new Error("WORKSPACE_IDENTITY_MISMATCH");
        }
      }
      const workspacePermissionModel = claim.workspacePermissionModel ?? "shared-gid-v1";
      const workspaceOwnerUid = workspacePermissionModel === "single-uid-v2" ? workerUid : null;
      const workspaceOwnerGid = workspacePermissionModel === "single-uid-v2" ? workerGid : null;
      if (claim.deploymentSnapshot && claim.deploymentSnapshot.executor.backend !== backend)
        throw new Error("EXPERT_BACKEND_UNSUPPORTED");
      if (
        claim.deploymentSnapshot &&
        (!claim.modelConfig ||
          JSON.stringify(claim.modelConfig) !== JSON.stringify(claim.deploymentSnapshot.executor.modelConfig))
      )
        throw new Error("INVALID_DEPLOYMENT_SNAPSHOT");
      const streaming =
        !options.runProcess && (Boolean(claim.workspaceKey) || process.env.EXPERT_ACTIVITY_STREAM_ENABLED !== "0");
      const runtimeSession = claim.workspaceKey
        ? { persist: true, ...(claim.runtimeSessionId ? { resumeId: claim.runtimeSessionId } : {}) }
        : undefined;
      const executionProblem = withExecutionEnvironmentGuidance(
        claim.problem,
        Boolean(claim.workspaceKey) && claim.executionKind !== "verification",
      );
      let commandArgs =
        backend === "claude"
          ? buildClaudeArgs(
              executionProblem,
              claim.deploymentSnapshot?.executor.modelConfig.model ?? options.claudeModel ?? "sonnet",
              streaming,
              options.claudeMaxTurns ?? 100,
              agentPermissions,
              runtimeSession,
            )
          : buildCodexArgs(executionProblem, agentPermissions, runtimeSession);
      // URL-backed repository IDs are the new source-repository contract. If the
      // Hub cannot resolve their URL/branch, fail the task instead of analyzing the
      // worker's unrelated default sourcePath. Legacy IDs retain compatibility.
      if (claim.repositoryId?.startsWith("repo-") && (!claim.repositoryUrl || !claim.repositoryBranch)) {
        throw new Error("SOURCE_REPOSITORY_UNAVAILABLE");
      }
      const report = async (stage: string, details = "") => {
        try {
          await options.onStage?.(claim, stage, details);
        } catch {
          /* Observability must not block task execution. */
        }
      };
      await report("repository.started");
      let preparedRepository: Awaited<ReturnType<typeof prepareRepositoryWorkspace>> | undefined;
      try {
        const prepareWorkspace = options.prepareRepositoryWorkspace ?? prepareRepositoryWorkspace;
        preparedRepository =
          !multiRepoIsolation && claim.repositoryUrl && claim.repositoryBranch && claim.repositoryId
            ? await prepareWorkspace({
                id: claim.repositoryId,
                url: claim.repositoryUrl,
                branch: claim.repositoryBranch,
                workspaceAccess,
                workspacePermissionModel,
                ...(workspacePermissionModel === "single-uid-v2" ? { workspaceOwnerUid: workerUid } : {}),
                ...(claim.repositoryGitProxyUrl ? { gitProxyUrl: claim.repositoryGitProxyUrl } : {}),
                root: options.repositoryRoot ?? `${options.sourcePath.replace(/\/[^/]+$/, "")}/expert-repositories`,
                ...(claim.workspaceKey ? { workspaceKey: claim.workspaceKey } : {}),
                ...(claim.repositoryCredentialRef ? { credentialRef: claim.repositoryCredentialRef } : {}),
                credentials: options.gitCredentialConfigs,
              })
            : undefined;
      } catch (error) {
        await report("repository.failed", "REPOSITORY_PREPARATION_FAILED");
        throw error;
      }
      await report("repository.completed");
      if (workspaceAccess === "read-write" && !preparedRepository && !multiRepoIsolation) {
        throw new Error("WORKSPACE_WRITE_REPOSITORY_REQUIRED");
      }
      let frozenBaseline = claim.workspaceBaseline;
      const getFrozenRepositories = (record: NonNullable<Claim["workspaceBaseline"]>) => {
        const auth = claim.deploymentSnapshot?.workspaceAuthorization;
        if (
          record.version !== 1 ||
          !record.freezeId ||
          record.workAttemptId !== claim.workAttemptId ||
          record.workItemId !== claim.workItemId ||
          record.workspaceKey !== claim.workspaceKey ||
          !auth ||
          record.authorization?.deploymentId !== auth.deploymentId ||
          record.authorization.configVersion !== auth.configVersion ||
          record.repositories?.length !== auth.repositories.length
        ) {
          throw new Error("WORKSPACE_BASELINE_RECORD_INVALID");
        }
        return new Map(record.repositories.map((entry) => [entry.repositoryId, entry.baseline]));
      };
      const observed = multiRepoIsolation
        ? await collectDockerMultiRepoState(frozenBaseline ? getFrozenRepositories(frozenBaseline) : undefined)
        : null;
      const dockerMultiRepoInitial = observed;
      let dockerBaselineByRepo = frozenBaseline
        ? getFrozenRepositories(frozenBaseline)
        : new Map<string, WorkspaceRepositoryBaseInfo>(
            observed?.repoEntries.map((entry) => [entry.repositoryId, entry]),
          );
      const trackedDockerWrite = Boolean(observed && workspaceAccess === "read-write" && claim.workspaceKey);
      if (observed && claim.workspaceKey) {
        assertLeaseHeld();
        if (!options.checkpointStore || !claim.workAttemptId || !claim.workItemId) {
          throw new Error("WORKSPACE_FREEZE_PREREQUISITES_MISSING");
        }
        const checkpoint = options.checkpointStore.get(claim.workAttemptId);
        if (frozenBaseline) {
          if (!checkpoint) throw new Error("WORKSPACE_CHECKPOINT_MISSING");
          if (
            checkpoint.physicalWorkspaceId !== physicalWorkspaceId ||
            checkpoint.baselineId !== frozenBaseline.freezeId ||
            !compareWorkspaceCheckpoint(checkpoint, observed.states).matches
          ) {
            throw new Error("WORKSPACE_CHECKPOINT_DRIFT");
          }
        } else if (checkpoint || claim.baseCommit || !trackedDockerWrite) {
          throw new Error("WORKSPACE_BASELINE_RECORD_INVALID");
        }
      }
      if (preparedRepository && claim.workspaceKey) {
        if (!options.onStage) throw new Error("WORKSPACE_REPORT_UNAVAILABLE");
        await options.onStage(
          claim,
          "workspace.ready",
          JSON.stringify({
            workspaceKey: claim.workspaceKey,
            path: preparedRepository.path,
            commitSha: preparedRepository.commitSha,
            permissionModel: workspacePermissionModel,
            ...(workspacePermissionModel === "single-uid-v2"
              ? { ownerUid: workspaceOwnerUid, ownerGid: workspaceOwnerGid }
              : {}),
          }),
        );
      } else if (dockerMultiRepoInitial && claim.workspaceKey && canonicalDockerWorkspace) {
        if (!options.onStage) throw new Error("WORKSPACE_REPORT_UNAVAILABLE");
        await options.onStage(
          claim,
          "workspace.ready",
          JSON.stringify({
            workspaceKey: claim.workspaceKey,
            path: canonicalDockerWorkspace,
            commitSha: dockerMultiRepoInitial.aggregatedSummary.baseCommit,
            permissionModel: workspacePermissionModel,
            ...(workspacePermissionModel === "single-uid-v2"
              ? { ownerUid: workspaceOwnerUid, ownerGid: workspaceOwnerGid }
              : {}),
          }),
        );
        if (trackedDockerWrite && !frozenBaseline) {
          if (!options.onMultiRepoFreeze || claim.executionKind !== "agent") {
            throw new Error("WORKSPACE_FREEZE_PREREQUISITES_MISSING");
          }
          assertLeaseHeld();
          frozenBaseline = await options.onMultiRepoFreeze({
            claim,
            workspacePath: canonicalDockerWorkspace,
            repositories: dockerMultiRepoInitial.repoEntries,
          });
          dockerBaselineByRepo = getFrozenRepositories(frozenBaseline);
          const verified = await collectDockerMultiRepoState(dockerBaselineByRepo);
          if (
            !verified ||
            !compareWorkspaceCheckpoint(
              {
                physicalWorkspaceId: physicalWorkspaceId!,
                workAttemptId: claim.workAttemptId!,
                baselineId: frozenBaseline.freezeId,
                fencing: physicalLeaseFencing!,
                repositories: dockerMultiRepoInitial.states,
                capturedAt: Date.now(),
              },
              verified.states,
            ).matches
          )
            throw new Error("WORKSPACE_CHECKPOINT_DRIFT");
        }
      }
      if (executionEnvironment?.revision === 0 && claim.workspaceKey) {
        if (!options.onStage) throw new Error("WORKSPACE_REPORT_UNAVAILABLE");
        await options.onStage(
          claim,
          "environment.base.verified",
          JSON.stringify({
            workspaceKey: claim.workspaceKey,
            imageRef: executionEnvironment.imageRef,
            imageDigest: executionEnvironment.imageDigest,
          }),
        );
      }
      const sourcePath = preparedRepository?.path ?? multiRepoIsolation?.workspacePath ?? options.sourcePath;
      if (claim.executionKind === "verification") {
        const verificationDir = preparedRepository?.path ?? multiRepoIsolation?.workspacePath;
        if (!verificationDir) throw new Error("VERIFICATION_WORKSPACE_UNAVAILABLE");
        if ((claim.validationSnapshot?.length ?? 0) === 0) throw new Error("VERIFICATION_POLICY_REQUIRED");
        const workerGroupId = typeof process.getgid === "function" && process.getgid() > 0 ? process.getgid() : 10001;
        let workspaceChangeSummary: WorkspaceChangeSummary | undefined;
        let startCompositeSubject: string | null = null;
        if (dockerMultiRepoInitial) {
          workspaceChangeSummary = dockerMultiRepoInitial.aggregatedSummary;
          startCompositeSubject = dockerMultiRepoInitial.compositeSubject;
        } else if (claim.workspaceKey && preparedRepository) {
          workspaceChangeSummary = await computeWorkspaceChangeSummary(
            preparedRepository.path,
            preparedRepository.commitSha,
          );
          if (workspaceAccess === "read-write" && workspacePermissionModel === "shared-gid-v1") {
            grantExecutionContainerAccess(preparedRepository.path, "read-only");
          }
        }
        const verificationRunner = options.runVerificationPolicy ?? runVerificationPolicy;
        if (dockerMultiRepoInitial && claim.workspaceKey) assertLeaseHeld();
        const rawVerification = await verificationRunner(verificationDir, claim.validationSnapshot ?? [], signal, {
          image: inheritedEnvironment.image,
          containerNamePrefix: `task-${createHash("sha256").update(`${claim.taskId}:${claim.runId}`).digest("hex").slice(0, 20)}`,
          ...(workspacePermissionModel === "single-uid-v2"
            ? { runAsUid: workerUid, runAsGid: workerGid }
            : { primaryGroupId: workerGroupId, supplementalGroupId: workerGroupId }),
          tmpfsSizeMb: options.verificationTmpfsMb ?? 1024,
          ...(multiRepoIsolation ? { multiRepoIsolation } : {}),
        });
        if (dockerMultiRepoInitial && startCompositeSubject) {
          if (claim.workspaceKey) assertLeaseHeld();
          const afterMultiRepo = await collectDockerMultiRepoState(dockerBaselineByRepo);
          if (!afterMultiRepo) throw new Error("VERIFICATION_SUBJECT_DRIFT");
          assertCompositeSubjectStable({
            expectedSubject: startCompositeSubject,
            startSubject: startCompositeSubject,
            endSubject: afterMultiRepo.compositeSubject,
          });
        }
        const validationPolicyHash = createHash("sha256")
          .update(JSON.stringify(claim.validationSnapshot ?? []))
          .digest("hex")
          .slice(0, 16);
        const verificationEnvironmentIdentity =
          executionEnvironment?.identity ??
          inheritedEnvironment.identity ??
          [
            `worker:${claim.workerId}`,
            `backend:${backend}`,
            `profile:${runtimeProfile ?? "legacy"}`,
            `image:${inheritedEnvironment.image}`,
          ].join("|");
        const verifierIdentity = `team-skill-hub-worker@1|policy:${validationPolicyHash}`;
        const fallbackCommit =
          preparedRepository?.commitSha ??
          dockerMultiRepoInitial?.aggregatedSummary.baseCommit ??
          claim.baseCommit ??
          "0".repeat(40);
        const verificationSubject = dockerMultiRepoInitial
          ? dockerMultiRepoInitial.compositeSubject
          : workspaceChangeSummary && workspaceChangeSummary.diffStat.filesChanged > 0
            ? `workspace:${workspaceChangeSummary.contentRevision}`
            : preparedRepository!.commitSha;
        const verificationResults = rawVerification.map((verification) => ({
          ...verification,
          subjectRevision: verificationSubject,
          environmentIdentity: verificationEnvironmentIdentity,
          ...(executionEnvironment
            ? {
                environmentRevision: executionEnvironment.revision,
                environmentImageRef: executionEnvironment.imageRef,
                environmentImageDigest: executionEnvironment.imageDigest,
              }
            : {}),
          verifierIdentity,
        }));
        return {
          result: "Verification completed",
          source: {
            repositoryUrl: claim.repositoryUrl,
            repositoryBranch: claim.repositoryBranch,
            commitSha: fallbackCommit,
          },
          verificationResults,
          ...(workspaceChangeSummary ? { workspaceChangeSummary } : {}),
          ...(executionEnvironment ? { executionEnvironment } : {}),
        };
      }
      let runtimeStatePath: string | undefined;
      let runtimeStateTarget: "/home/expert/.codex" | "/home/expert/.claude" | undefined;
      if (preparedRepository && claim.workspaceKey) {
        runtimeStatePath = path.join(path.dirname(preparedRepository.path), ".runtime-session", backend);
        const workerGroupId = typeof process.getgid === "function" && process.getgid() > 0 ? process.getgid() : 10001;
        if (workspacePermissionModel === "single-uid-v2") {
          mkdirSync(path.dirname(runtimeStatePath), { recursive: true });
          mkdirSync(runtimeStatePath, { recursive: true, mode: 0o700 });
        } else {
          prepareRuntimeStateDirectory(runtimeStatePath, workerGroupId);
        }
        runtimeStateTarget = backend === "claude" ? "/home/expert/.claude" : "/home/expert/.codex";
      }
      let generatedConfigDir: string | undefined;
      let configFilePath = options.configFilePath;
      let envNames = options.envNames;
      if (claim.modelConfig && backend === "codex" && claim.modelConfig.wireApi !== "responses") {
        throw new Error("EXPERT_MODEL_PROTOCOL_MISMATCH");
      }
      if (claim.modelConfig && backend === "claude" && claim.modelConfig.wireApi !== "anthropic-messages") {
        throw new Error("EXPERT_MODEL_PROTOCOL_MISMATCH");
      }
      if (backend === "claude" && claim.modelConfig) {
        commandArgs = buildClaudeArgs(
          executionProblem,
          claim.modelConfig.model,
          streaming,
          options.claudeMaxTurns ?? 100,
          agentPermissions,
          runtimeSession,
        );
      }
      let claudeChildEnv: NodeJS.ProcessEnv | undefined;
      if (claim.modelConfig && backend === "claude") {
        const model = claim.modelConfig;
        const source = resolveExpertModelCredentialEnvName(model, {
          allowedEnvNames: options.envNames,
          credentialEnvNames: options.modelCredentialEnvNames,
          fallbackEnvNames: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
          environment: process.env,
          requireValue: true,
        });
        if (!source) throw new Error("EXPERT_MODEL_CREDENTIAL_NOT_CONFIGURED");
        const target = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"].includes(source)
          ? source
          : "ANTHROPIC_API_KEY";
        claudeChildEnv = {
          ...process.env,
          ANTHROPIC_BASE_URL: model.baseUrl,
          [target]: process.env[source],
        };
        envNames = [
          ...new Set([
            ...model.allowedEnvNames,
            ...options.envNames.filter((name) =>
              /^(?:HTTP|HTTPS|ALL|NO)_PROXY$|^(?:http|https|all|no)_proxy$/.test(name),
            ),
            target,
            "ANTHROPIC_BASE_URL",
          ]),
        ];
      }
      if (claim.modelConfig && backend === "codex") {
        const generated = buildExpertCodexConfig(claim.modelConfig, options);
        generatedConfigDir = mkdtempSync(path.join(options.sharedTempRoot ?? os.tmpdir(), ".expert-codex-config-"));
        configFilePath = path.join(generatedConfigDir, "config.toml");
        writeFileSync(configFilePath, generated.content, { mode: 0o644, flag: "wx" });
        // Creation mode is filtered by the worker launcher's umask; enforce readability explicitly.
        chmodSync(configFilePath, 0o644);
        envNames = generated.envNames;
      }
      let mcpConfigFilePath: string | undefined;
      let mcpChildEnv: NodeJS.ProcessEnv | undefined;
      let mcpProxyBypassEnv: NodeJS.ProcessEnv | undefined;
      let installerBroker: ExecutionEnvironmentInstallerBroker | undefined;
      try {
        const mcp = claim.deploymentSnapshot?.mcp;
        if (mcp) {
          let url: string | undefined;
          let token: string | undefined;
          try {
            url = mcp.urlOverride ?? options.mcpDefaultUrl;
            if (!url) throw new Error("WORKER_MCP_URL_NOT_CONFIGURED");
            validateMcpEndpoint(url);
            const mcpHost = new URL(url).hostname;
            mcpProxyBypassEnv = {
              NO_PROXY: mergeNoProxyHost(process.env.NO_PROXY ?? process.env.no_proxy, mcpHost),
              no_proxy: mergeNoProxyHost(process.env.no_proxy ?? process.env.NO_PROXY, mcpHost),
            };
            envNames = [...new Set([...envNames, "NO_PROXY", "no_proxy"])];
            if (
              !Array.isArray(mcp.allowedTools) ||
              mcp.allowedTools.length === 0 ||
              mcp.allowedTools.some((tool) => !validMcpToolName(tool))
            )
              throw new Error("WORKER_MCP_TOOLS_INVALID");
            token = readMcpWorkerKey(options.mcpCredentialFiles?.[mcp.credentialRef]);
          } catch {
            if (mcp.required) throw new Error("WORKER_MCP_UNAVAILABLE");
            await report("knowledge_lookup_unavailable");
          }
          if (url && token) {
            if (!generatedConfigDir)
              generatedConfigDir = mkdtempSync(path.join(options.sharedTempRoot ?? os.tmpdir(), ".expert-mcp-config-"));
            if (backend === "codex") {
              if (!configFilePath) {
                configFilePath = path.join(generatedConfigDir, "config.toml");
                writeFileSync(configFilePath, "", { mode: 0o644, flag: "wx" });
                chmodSync(configFilePath, 0o644);
              }
              appendFileSync(
                configFilePath,
                [
                  "",
                  "[mcp_servers.skillhub]",
                  `url = ${tomlString(url)}`,
                  'bearer_token_env_var = "SKILLHUB_EXPERT_MCP_API_KEY"',
                  ...(claim.collaborationToken
                    ? [`http_headers = { "x-skill-hub-execution-token" = ${tomlString(claim.collaborationToken)} }`]
                    : []),
                  `enabled_tools = ${JSON.stringify(mcp.allowedTools)}`,
                  `required = ${mcp.required === true}`,
                  'default_tools_approval_mode = "approve"',
                  ...mcp.allowedTools.flatMap((tool) => [
                    "",
                    `[mcp_servers.skillhub.tools.${tool}]`,
                    'approval_mode = "approve"',
                  ]),
                  "",
                ].join("\n"),
              );
              envNames = [...new Set([...envNames, "SKILLHUB_EXPERT_MCP_API_KEY"])];
              mcpChildEnv = { SKILLHUB_EXPERT_MCP_API_KEY: token };
            } else {
              mcpConfigFilePath = path.join(generatedConfigDir, "mcp.json");
              writeFileSync(
                mcpConfigFilePath,
                JSON.stringify({
                  mcpServers: {
                    skillhub: {
                      type: "http",
                      url,
                      headers: {
                        Authorization: "Bearer " + token,
                        ...(claim.collaborationToken
                          ? { "x-skill-hub-execution-token": claim.collaborationToken }
                          : {}),
                      },
                    },
                  },
                }),
                { mode: 0o644, flag: "wx" },
              );
              // Worker runs with umask 0077; the task container still needs to read this non-secret wrapper file.
              chmodSync(mcpConfigFilePath, 0o644);
              const mcpToolNames = mcp.allowedTools.map((tool) => `mcp__skillhub__${tool}`).join(",");
              const toolIndex = commandArgs.indexOf("--tools");
              if (toolIndex < 0) throw new Error("CLAUDE_TOOL_ALLOWLIST_MISSING");
              commandArgs[toolIndex + 1] += "," + mcpToolNames;
              const separator = commandArgs.indexOf("--");
              if (separator < 0) throw new Error("CLAUDE_ARGUMENT_SEPARATOR_MISSING");
              commandArgs.splice(separator, 0, "--mcp-config", "/run/expert-mcp.json", "--strict-mcp-config");
            }
            await report("mcp.configured");
          }
        }
        const containerName = `expert-${createHash("sha256").update(`${claim.taskId}:${claim.runId}:${claim.fencing}`).digest("hex").slice(0, 24)}`;
        if (!options.runProcess && claim.workspaceKey) {
          const baseImageDigest = await inspectDockerImageId(options.image);
          if (inheritedEnvironment.revision > 0) {
            const localEnvironmentDigest = await inspectDockerImageId(inheritedEnvironment.image);
            if (localEnvironmentDigest !== inheritedEnvironment.imageDigest) {
              throw new Error("EXECUTION_ENVIRONMENT_IMAGE_MISMATCH");
            }
          }
          const installerDockerCommand = async (dockerArgs: string[]): Promise<DockerCommandResult> => {
            const result = await dockerCommand(dockerArgs, EXECUTION_ENVIRONMENT_INSTALL_TIMEOUT_MS, 128 * 1024);
            return { code: result.code ?? 1, stdout: result.stdout, stderr: "" };
          };
          if (!options.onStage) throw new Error("EXECUTION_ENVIRONMENT_REPORT_UNAVAILABLE");
          installerBroker = await startExecutionEnvironmentInstallerBroker({
            containerName,
            workspaceKey: claim.workspaceKey,
            workItemId: claim.workItemId ?? undefined,
            ownerWorkerId: claim.workerId,
            baseImageRef: options.image,
            baseImageDigest,
            builderNetwork: options.network,
            initialRevision: inheritedEnvironment.revision,
            initialImageRef: inheritedEnvironment.revision > 0 ? inheritedEnvironment.image : null,
            initialImageDigest: inheritedEnvironment.imageDigest,
            initialIdentity: inheritedEnvironment.identity,
            onInstallRequested: async (request) => {
              await options.onStage!(
                claim,
                "environment.install.requested",
                JSON.stringify({ expectedRevision: request.expectedRevision, workspaceKey: request.workspaceKey }),
              );
            },
            onInstallFailed: async (request) => {
              await options.onStage!(
                claim,
                "environment.install.failed",
                JSON.stringify({
                  expectedRevision: request.expectedRevision,
                  workspaceKey: request.workspaceKey,
                  errorCode: request.errorCode,
                }),
              );
            },
            dockerCommand: installerDockerCommand,
            onSnapshot: async (snapshot) => {
              await options.onStage!(claim, "environment.snapshot.created", JSON.stringify(snapshot));
            },
          });
        }

        const workerGroupId = typeof process.getgid === "function" && process.getgid() > 0 ? process.getgid() : 10001;
        const args = buildAgentDockerArgs({
          image: inheritedEnvironment.image,
          containerName,
          ...(/^[a-f0-9-]{36}$/.test(claim.taskId) && /^[a-f0-9-]{36}$/.test(claim.runId)
            ? { taskLabels: { taskId: claim.taskId, runId: claim.runId, fencing: claim.fencing } }
            : {}),
          sourcePath,
          workspaceAccess,
          ...(multiRepoIsolation
            ? {
                multiRepoIsolation: {
                  ...multiRepoIsolation,
                  role: workspaceAccess === "read-only" ? "reviewer" : multiRepoIsolation.role,
                },
              }
            : {}),
          network: options.network,
          seccompProfile: options.seccompProfile,
          ...(workspacePermissionModel === "single-uid-v2"
            ? {
                runAsUid: workerUid,
                runAsGid: workerGid,
                ...(preparedRepository ? { gitMetadataPath: path.join(preparedRepository.path, ".git") } : {}),
              }
            : { primaryGroupId: workerGroupId, supplementalGroupId: workerGroupId }),
          envNames,
          authFilePath: options.authFilePath,
          configFilePath,
          mcpConfigFilePath,
          commandArgs,
          runtimeStatePath,
          runtimeStateTarget,
          ...(installerBroker
            ? {
                installerSocketDirPath: installerBroker.socketDirPath,
                installerHelperPath: installerBroker.helperPath,
              }
            : {}),
        });
        if (backend === "claude") {
          // Docker entrypoint is the Claude CLI for Claude-specific images.
          // Disable Codex-only env and auth injection; allow only explicitly configured env.
          const codeHomeIndex = args.findIndex((value) => value === "CODEX_HOME=/home/expert/.codex");
          if (codeHomeIndex >= 0) args[codeHomeIndex] = "CLAUDE_CONFIG_DIR=/home/expert/.claude";
        }
        await report("container.started");
        if (!options.runProcess) await cleanupSupersededTaskContainers(claim);
        await report(`${backend}.started`);
        let result: string;
        let executionOutcome: import("./agent-execution-outcome.js").AgentExecutionOutcome | undefined;
        let sourceSequence = 0;
        let lastActivityAt = 0;
        let pendingActivity = Promise.resolve();
        let inflight = 0;
        const activityCounts = new Map<string, { activity: ExecutionActivity; count: number }>();
        const flushActivity = () => {
          for (const [key, entry] of activityCounts) {
            activityCounts.delete(key);
            const { activity, count } = entry;
            if (!options.onActivity || inflight >= 100) continue;
            const sequence = ++sourceSequence;
            inflight++;
            pendingActivity = pendingActivity
              .then(() =>
                options.onActivity!(
                  claim,
                  activity.kind,
                  sequence,
                  activity.tool,
                  activity.kind === "tool.activity" ? count : undefined,
                  activity.details,
                ),
              )
              .catch(() => {
                /* progress transport is best effort */
              })
              .then(() => {
                inflight--;
              });
          }
        };
        let runtimeSessionId = claim.runtimeSessionId ?? undefined;
        try {
          if (dockerMultiRepoInitial && claim.workspaceKey) assertLeaseHeld();
          const rawResult = await runProcess({
            executable: "docker",
            args,
            timeoutMs: options.timeoutMs,
            ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
            maxOutputBytes: options.maxOutputBytes ?? (streaming ? 64 * 1024 * 1024 : undefined),
            signal,
            onAbort: () => stopDockerContainer(containerName),
            onRuntimeSessionId: (sessionId) => {
              if (runtimeSessionId && runtimeSessionId !== sessionId) throw new Error("RUNTIME_SESSION_MISMATCH");
              runtimeSessionId = sessionId;
            },
            ...(claudeChildEnv || mcpChildEnv || mcpProxyBypassEnv
              ? {
                  env: {
                    ...(claudeChildEnv ?? process.env),
                    ...(mcpChildEnv ?? {}),
                    ...(mcpProxyBypassEnv ?? {}),
                  },
                }
              : {}),
            ...(streaming
              ? {
                  streamingBackend: backend,
                  onActivity: (activity: ExecutionActivity) => {
                    const key = JSON.stringify([activity.kind, activity.tool ?? "", activity.details ?? ""]);
                    const current = activityCounts.get(key);
                    activityCounts.set(key, {
                      activity,
                      count: Math.min(100, (current?.count ?? 0) + (activity.count ?? 1)),
                    });
                    if (Date.now() - lastActivityAt >= 2000) {
                      lastActivityAt = Date.now();
                      flushActivity();
                    }
                  },
                }
              : backend === "claude" && !options.runProcess
                ? { parseResult: parseClaudeResult }
                : {}),
          });
          if (requiresAgentOutcomeProtocol(claim.problem)) {
            try {
              const parsed = parseAgentExecutionResult(rawResult);
              result = parsed.result;
              executionOutcome = parsed.executionOutcome;
              if (parsed.executionOutcome.protocolWarning) {
                await report("agent.protocol_warning", parsed.executionOutcome.protocolWarning);
              }
            } catch (error) {
              if (error instanceof Error && error.message === "AGENT_OUTCOME_PROTOCOL_INVALID") {
                throw new ExecutorFailureError("AGENT_OUTCOME_PROTOCOL_INVALID", {
                  errorCode: "AGENT_OUTCOME_PROTOCOL_INVALID",
                  backend,
                  message: "Agent final response did not contain a valid Team Skill Hub outcome marker",
                });
              }
              throw error;
            }
          } else {
            result = rawResult;
          }
        } catch (error) {
          const rawMessage = error instanceof Error ? error.message : String(error ?? "");
          const permissionDenied = workspaceAccess === "read-only" ? classifyPermissionDeniedFailure(rawMessage) : null;
          const code = permissionDenied
            ? permissionDenied.code
            : error instanceof Error
              ? (safeExecutorFailureCode(error.message) ?? "EXECUTION_FAILED")
              : "EXECUTION_FAILED";
          await report(`${backend}.failed`, code);
          await report("container.failed", code);
          if (permissionDenied) {
            throw new ExecutorFailureError(permissionDenied.code, {
              errorCode: permissionDenied.code,
              backend,
              message: permissionDenied.message,
            });
          }
          throw error;
        }
        if (streaming) {
          flushActivity();
          // Briefly drain already accepted activity; never block final task completion on Hub progress.
          let drainTimer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              pendingActivity,
              new Promise<void>((resolve) => {
                drainTimer = setTimeout(resolve, 500);
              }),
            ]);
          } finally {
            if (drainTimer) clearTimeout(drainTimer);
          }
        }
        await report(`${backend}.completed`);
        let workspaceChangeSummary: WorkspaceChangeSummary | undefined;
        if (workspaceAccess === "read-write" && preparedRepository) {
          if (workspacePermissionModel === "single-uid-v2") {
            ensureSingleUidWorkspaceOwnerAccess(preparedRepository.path, workerUid);
          }
          workspaceChangeSummary = await computeWorkspaceChangeSummary(
            preparedRepository.path,
            preparedRepository.commitSha,
          );
          if (workspacePermissionModel === "shared-gid-v1") {
            grantExecutionContainerAccess(preparedRepository.path, "read-only");
          }
        }
        let verificationResults: import("./verification-policy.js").VerificationEvidenceResult[] | undefined;
        if ((claim.validationSnapshot?.length ?? 0) > 0) {
          const verificationWorkspacePath = preparedRepository?.path ?? multiRepoIsolation?.workspacePath;
          if (!verificationWorkspacePath) throw new Error("VERIFICATION_WORKSPACE_UNAVAILABLE");
          const currentEnvironment = installerBroker?.current();
          const verificationImage = currentEnvironment?.imageRef ?? inheritedEnvironment.image;
          const verificationEnvironment =
            currentEnvironment?.imageRef && currentEnvironment.imageDigest && currentEnvironment.identity
              ? {
                  revision: currentEnvironment.revision,
                  imageRef: currentEnvironment.imageRef,
                  imageDigest: currentEnvironment.imageDigest,
                  identity: currentEnvironment.identity,
                }
              : executionEnvironment;
          if (inspectEnvironmentImage && verificationEnvironment?.imageDigest) {
            const localImageDigest = await inspectDockerImageId(verificationImage);
            if (localImageDigest !== verificationEnvironment.imageDigest) {
              throw new Error("EXECUTION_ENVIRONMENT_IMAGE_MISMATCH");
            }
          }
          const verificationRunner = options.runVerificationPolicy ?? runVerificationPolicy;
          const rawVerification = await verificationRunner(
            verificationWorkspacePath,
            claim.validationSnapshot ?? [],
            signal,
            {
              image: verificationImage,
              containerNamePrefix: `task-${createHash("sha256").update(`${claim.taskId}:${claim.runId}`).digest("hex").slice(0, 20)}`,
              ...(multiRepoIsolation ? { multiRepoIsolation } : {}),
              ...(workspacePermissionModel === "single-uid-v2"
                ? { runAsUid: workerUid, runAsGid: workerGid }
                : { primaryGroupId: workerGroupId, supplementalGroupId: workerGroupId }),
              tmpfsSizeMb: options.verificationTmpfsMb ?? 1024,
            },
          );
          const validationPolicyHash = createHash("sha256")
            .update(JSON.stringify(claim.validationSnapshot ?? []))
            .digest("hex")
            .slice(0, 16);
          const verificationEnvironmentIdentity =
            verificationEnvironment?.identity ??
            [
              `worker:${claim.workerId}`,
              `backend:${backend}`,
              `profile:${runtimeProfile ?? "legacy"}`,
              `image:${verificationImage}`,
            ].join("|");
          const verifierIdentity = `team-skill-hub-worker@1|policy:${validationPolicyHash}`;
          verificationResults = rawVerification.map((verification) => ({
            ...verification,
            subjectRevision: workspaceChangeSummary
              ? `workspace:${workspaceChangeSummary.contentRevision}`
              : preparedRepository
                ? preparedRepository.commitSha
                : `workspace:${createHash("sha256").update(`${verificationWorkspacePath}|${validationPolicyHash}`).digest("hex")}`,
            environmentIdentity: verificationEnvironmentIdentity,
            ...(verificationEnvironment
              ? {
                  environmentRevision: verificationEnvironment.revision,
                  environmentImageRef: verificationEnvironment.imageRef,
                  environmentImageDigest: verificationEnvironment.imageDigest,
                }
              : {}),
            verifierIdentity,
          }));
        }
        await report("container.completed");
        if (!preparedRepository && dockerMultiRepoInitial) {
          const postMultiRepo = await collectDockerMultiRepoState(dockerBaselineByRepo);
          if (postMultiRepo) {
            if (workspaceAccess === "read-write") {
              validateWorkspaceDelta(postMultiRepo.deltaScopes, 500);
              if (trackedDockerWrite) {
                options.checkpointStore!.advance({
                  snapshot: {
                    physicalWorkspaceId: physicalWorkspaceId!,
                    workAttemptId: claim.workAttemptId!,
                    baselineId: frozenBaseline!.freezeId,
                    fencing: physicalLeaseFencing!,
                    repositories: postMultiRepo.states,
                    capturedAt: Date.now(),
                  },
                  preWriteCurrent: dockerMultiRepoInitial.states,
                  assertLeaseHeld,
                });
              }
            } else {
              assertCompositeSubjectStable({
                expectedSubject: dockerMultiRepoInitial.compositeSubject,
                startSubject: dockerMultiRepoInitial.compositeSubject,
                endSubject: postMultiRepo.compositeSubject,
              });
            }
            workspaceChangeSummary = postMultiRepo.aggregatedSummary;
          }
          return {
            result,
            source: {
              repositoryUrl: claim.repositoryUrl,
              repositoryBranch: claim.repositoryBranch,
              commitSha: dockerMultiRepoInitial.aggregatedSummary.baseCommit,
            },
            ...(verificationResults ? { verificationResults } : {}),
            ...(workspaceChangeSummary ? { workspaceChangeSummary } : {}),
            ...(runtimeSessionId ? { runtimeSessionId } : {}),
            ...(executionEnvironment ? { executionEnvironment } : {}),
            ...(executionOutcome ? { executionOutcome } : {}),
          };
        }
        return preparedRepository
          ? {
              result,
              source: {
                repositoryUrl: claim.repositoryUrl,
                repositoryBranch: claim.repositoryBranch,
                commitSha: preparedRepository.commitSha,
              },
              ...(verificationResults ? { verificationResults } : {}),
              ...(workspaceChangeSummary ? { workspaceChangeSummary } : {}),
              ...(runtimeSessionId ? { runtimeSessionId } : {}),
              ...(executionEnvironment ? { executionEnvironment } : {}),
              ...(executionOutcome ? { executionOutcome } : {}),
            }
          : executionOutcome
            ? { result, executionOutcome }
            : result;
      } finally {
        if (installerBroker) await installerBroker.close();
        if (generatedConfigDir) rmSync(generatedConfigDir, { recursive: true, force: true });
      }
    } finally {
      if (physicalWorkspaceId && physicalLeaseFencing !== null && options.physicalLeaseStore) {
        try {
          options.physicalLeaseStore.release({
            physicalWorkspaceId,
            workItemId: claim.workItemId ?? claim.taskId,
            workerId: options.workerId ?? claim.workerId,
            fencing: physicalLeaseFencing,
          });
        } catch {
          /* best-effort physical lease release */
        }
      }
    }
  };
}
