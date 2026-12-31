import { createHash } from "node:crypto";
import path from "node:path";
import type {
  ExecutionBackend,
  ExecutionBackendCleanupRequest,
  ExecutionCommandRequest,
  ExecutionCommandResult,
  PublicationPrepareRequest,
  PublicationPrepareResult,
  PublicationPushRequest,
  PublicationPushResult,
  PublicationReconcileRequest,
  PublicationReconcileResult,
  RemoteRunRecord,
  WorkspaceBaseInfo,
  WorkspaceRepositoryBaseInfo,
} from "./execution-backend.js";
import { type RemoteCommandTransport, SshCommandTransport, shellQuote } from "./remote-command-transport.js";
import {
  type SshTargetConfig,
  type WorkspaceExecutionBinding,
  computeSshTargetConfigRevision,
} from "./ssh-target-config.js";
import { normalizeWorkspaceChangeSummary, type WorkspaceChangeSummary } from "./workspace-change-summary.js";
import { resolveWorkspaceRepositoryScopes } from "./workspace-repository-set.js";
import {
  buildSshUnshareSandboxCommand,
  type SshUnshareSandboxSpec,
} from "./workspace-role-isolation.js";
import { captureReadOnlyIndexDigest } from "./ssh-read-only-guard.js";
import { captureRawWorkspaceIndex } from "./workspace-index-delta.js";
import { verifyPublicationRemote } from "./workspace-publication-remote.js";

export interface SshTargetExecutorOptions {
  target: SshTargetConfig;
  transport?: RemoteCommandTransport;
  /** Optional persistence hook called BEFORE any remote secret is written. */
  onRegisterRunRecord?: (record: RemoteRunRecord) => void | Promise<void>;
  /** Optional hook called when a run record changes state. */
  onUpdateRunRecord?: (record: RemoteRunRecord) => void | Promise<void>;
}

type ChangeEntry = {
  path: string;
  status: "A" | "M" | "D";
  mode?: "100644" | "100755" | "120000";
  digest?: string;
};

function compareWorkspacePath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function validateRelativePath(filePath: string): string {
  if (
    !filePath ||
    filePath.length > 1024 ||
    filePath.includes("\0") ||
    path.isAbsolute(filePath) ||
    filePath.split(/[\\/]/).includes("..")
  ) {
    throw new Error("INVALID_WORKSPACE_CHANGE_PATH");
  }
  return filePath.replaceAll("\\", "/");
}

function parseNameStatus(raw: string): Array<{ status: string; path: string }> {
  const tokens = raw.split("\0").filter(Boolean);
  const result: Array<{ status: string; path: string }> = [];
  for (let index = 0; index < tokens.length; index += 2) {
    const status = tokens[index];
    const filePath = tokens[index + 1];
    if (!status || filePath === undefined) throw new Error("WORKSPACE_GIT_OUTPUT_INVALID");
    result.push({ status: status[0]!, path: filePath });
  }
  return result;
}

function parseNumStat(raw: string): { insertions: number; deletions: number } {
  let insertions = 0;
  let deletions = 0;
  for (const record of raw.split("\0").filter(Boolean)) {
    const first = record.indexOf("\t");
    const second = first < 0 ? -1 : record.indexOf("\t", first + 1);
    if (first < 0 || second < 0) throw new Error("WORKSPACE_GIT_OUTPUT_INVALID");
    const added = record.slice(0, first);
    const removed = record.slice(first + 1, second);
    if (added !== "-") insertions += Number(added) || 0;
    if (removed !== "-") deletions += Number(removed) || 0;
  }
  return { insertions, deletions };
}

export function buildTargetEnvVars(
  target: SshTargetConfig,
  runId: string,
  workspaceKey: string,
): Record<string, string> {
  const repoAbs = path.posix.resolve(target.workspacePath, target.repositoryPath);
  const runTmpDir = path.posix.join(target.tmpDir ?? target.stateDir, "runs", workspaceKey, runId);
  const env: Record<string, string> = {
    SKILLHUB_WORKSPACE: target.workspacePath,
    SKILLHUB_REPOSITORY: repoAbs,
    SKILLHUB_TMP_DIR: runTmpDir,
  };
  if (target.buildDir) {
    env.SKILLHUB_BUILD_DIR = target.buildDir;
  }
  if (target.sharedCacheDir) {
    env.SKILLHUB_SHARED_CACHE_DIR = target.sharedCacheDir;
  }
  return env;
}

export function buildSessionCheckpointDir(
  target: SshTargetConfig,
  workspaceKey: string,
  role: "developer" | "reviewer",
  taskId: string,
  sessionGeneration: number,
): string {
  return path.posix.join(target.stateDir, "sessions", workspaceKey, role, taskId, `gen-${sessionGeneration}`);
}

export class SshTargetExecutor implements ExecutionBackend {
  private readonly target: SshTargetConfig;
  private readonly transport: RemoteCommandTransport;
  private readonly configRevision: string;
  private readonly onRegisterRunRecord?: (record: RemoteRunRecord) => void | Promise<void>;
  private readonly onUpdateRunRecord?: (record: RemoteRunRecord) => void | Promise<void>;
  private mountSandbox: SshUnshareSandboxSpec | null = null;

  constructor(options: SshTargetExecutorOptions) {
    this.target = options.target;
    this.transport = options.transport ?? new SshCommandTransport(options.target);
    this.configRevision = computeSshTargetConfigRevision(options.target);
    this.onRegisterRunRecord = options.onRegisterRunRecord;
    this.onUpdateRunRecord = options.onUpdateRunRecord;
  }

  setMountSandbox(spec: SshUnshareSandboxSpec | null): void {
    this.mountSandbox = spec;
  }

  private assertBinding(binding: WorkspaceExecutionBinding): void {
    if (binding.kind !== "ssh-target") {
      throw new Error("EXECUTION_BINDING_KIND_MISMATCH");
    }
    if (binding.targetRef !== this.target.targetRef) {
      throw new Error("EXECUTION_BINDING_TARGET_MISMATCH");
    }
    if (binding.targetConfigRevision !== this.configRevision) {
      throw new Error("EXECUTION_BINDING_CONFIG_REVISION_MISMATCH");
    }
  }

  private lockPath(): string {
    return path.posix.join(this.target.stateDir, "locks", `${this.target.targetRef}.lock`);
  }

  private runTempDir(workspaceKey: string, runId: string): string {
    return path.posix.join(this.target.tmpDir ?? this.target.stateDir, "runs", workspaceKey, runId);
  }

  private runMetaPath(workspaceKey: string, runId: string): string {
    return path.posix.join(this.runTempDir(workspaceKey, runId), "run.meta");
  }

  async resolveCanonicalWorkspacePath(): Promise<string> {
    const { workspaceRealPath } = await this.resolveAndVerifyPaths();
    return workspaceRealPath;
  }

  private async resolveAndVerifyPaths(): Promise<{ workspaceRealPath: string; repoRealPath: string }> {
    const rawRepoPath = path.posix.resolve(this.target.workspacePath, this.target.repositoryPath);
    const script = [
      `WS=$(realpath -e -- ${shellQuote(this.target.workspacePath)})`,
      `REPO=$(realpath -e -- ${shellQuote(rawRepoPath)})`,
      `printf '%s\\n%s\\n' "$WS" "$REPO"`,
    ].join(" && ");
    const res = await this.transport.exec({ argv: ["bash", "-c", script] });
    if (res.exitCode !== 0) {
      throw new Error(`REMOTE_PATH_MISSING: ${res.stderr.trim()}`);
    }
    const lines = res.stdout.trim().split(/\r?\n/);
    const workspaceRealPath = lines[0]?.trim() ?? "";
    const repoRealPath = lines[1]?.trim() ?? "";
    if (!workspaceRealPath || !repoRealPath) {
      throw new Error("REMOTE_PATH_RESOLUTION_FAILED");
    }
    const prefix = workspaceRealPath.endsWith("/") ? workspaceRealPath : `${workspaceRealPath}/`;
    if (repoRealPath !== workspaceRealPath && !repoRealPath.startsWith(prefix)) {
      throw new Error("REMOTE_REPOSITORY_PATH_ESCAPES_WORKSPACE");
    }
    if (this.target.editablePaths) {
      await resolveWorkspaceRepositoryScopes(this.transport, workspaceRealPath, this.target.editablePaths);
    }
    return { workspaceRealPath, repoRealPath };
  }

  async preflight(binding: WorkspaceExecutionBinding): Promise<{
    ok: boolean;
    uid: number;
    clis: string[];
    errorCode?: string;
    message?: string;
  }> {
    this.assertBinding(binding);
    const uidRes = await this.transport.exec({ argv: ["id", "-u"] });
    if (uidRes.exitCode !== 0) {
      return { ok: false, uid: -1, clis: [], errorCode: "SSH_UNREACHABLE", message: uidRes.stderr.trim() };
    }
    const uid = Number(uidRes.stdout.trim());
    if (!Number.isSafeInteger(uid) || uid < 0) {
      return { ok: false, uid: -1, clis: [], errorCode: "SSH_UID_INVALID" };
    }
    if (uid === 0 && !this.target.allowRoot) {
      return {
        ok: false,
        uid,
        clis: [],
        errorCode: "SSH_ROOT_FORBIDDEN",
        message: "Refusing root user without allowRoot=true",
      };
    }

    const toolRes = await this.transport.exec({
      argv: [
        "bash",
        "-c",
        'for t in git flock setsid; do command -v "$t" >/dev/null || { echo "MISSING:$t"; exit 1; }; done',
      ],
    });
    if (toolRes.exitCode !== 0) {
      return {
        ok: false,
        uid,
        clis: [],
        errorCode: "SSH_MISSING_REQUIRED_TOOL",
        message: toolRes.stdout.trim() || toolRes.stderr.trim(),
      };
    }

    try {
      await this.resolveAndVerifyPaths();
    } catch (err) {
      return {
        ok: false,
        uid,
        clis: [],
        errorCode: err instanceof Error ? err.message.split(":", 1)[0] : "REMOTE_PATH_INVALID",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    const clis: string[] = [];
    for (const cli of ["claude", "codex"]) {
      const configured = this.target.cliPaths?.[cli];
      const checkCmd = configured ? `test -x ${shellQuote(configured)}` : `command -v ${shellQuote(cli)} >/dev/null`;
      const cliRes = await this.transport.exec({ argv: ["bash", "-c", checkCmd] });
      if (cliRes.exitCode === 0) clis.push(cli);
    }

    return { ok: true, uid, clis };
  }

  async prepareWorkspace(binding: WorkspaceExecutionBinding, runId: string): Promise<WorkspaceBaseInfo> {
    this.assertBinding(binding);
    const { workspaceRealPath, repoRealPath } = await this.resolveAndVerifyPaths();
    const managedTempDir = this.runTempDir(binding.workspaceKey, runId);

    // Register minimal recovery record BEFORE writing any secret or creating remote temp files
    const now = Date.now();
    await this.onRegisterRunRecord?.({
      targetRef: this.target.targetRef,
      targetConfigRevision: this.configRevision,
      workspaceKey: binding.workspaceKey,
      runId,
      fencing: 0,
      targetFencing: 0,
      managedTempDir,
      status: "active",
      createdAt: now,
      updatedAt: now,
    });

    if (this.target.editablePaths) {
      const repositories = await this.collectWorkspaceRepositoryBases(workspaceRealPath);
      const primary = repositories[0];
      if (!primary) throw new Error("WORKSPACE_REPOSITORIES_EMPTY");
      return {
        workspacePath: workspaceRealPath,
        repositoryPath: path.posix.resolve(workspaceRealPath, primary.repositoryPath),
        baseCommit: primary.baseCommit,
        branch: primary.branch,
        detached: primary.detached,
        repositoryIdentity: primary.repositoryIdentity,
        initialSummary: primary.initialSummary,
        ...(primary.initialDirtyDigests ? { initialDirtyDigests: primary.initialDirtyDigests } : {}),
        repositories,
      };
    }

    // Read current HEAD, branch/detached state, and remote origin URL without switching branches or creating worktrees
    const gitRes = await this.transport.exec({
      cwd: repoRealPath,
      argv: [
        "bash",
        "-c",
        [
          "HEAD=$(git rev-parse HEAD)",
          "BRANCH=$(git symbolic-ref --short -q HEAD || true)",
          "ORIGIN=$(git remote get-url origin 2>/dev/null || true)",
          'printf \'%s\\n%s\\n%s\\n\' "$HEAD" "$BRANCH" "$ORIGIN"',
        ].join(" && "),
      ],
      env: {
        GIT_OPTIONAL_LOCKS: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "*",
      },
    });
    if (gitRes.exitCode !== 0) {
      throw new Error(`REMOTE_GIT_INSPECT_FAILED: ${gitRes.stderr.trim()}`);
    }
    const lines = gitRes.stdout.split(/\r?\n/);
    const baseCommit = (lines[0] ?? "").trim();
    const rawBranch = (lines[1] ?? "").trim();
    const repositoryIdentity = (lines[2] ?? "").trim() || repoRealPath;
    if (!/^[a-f0-9]{40,64}$/i.test(baseCommit)) {
      throw new Error("REMOTE_INVALID_HEAD_COMMIT");
    }
    const detached = rawBranch.length === 0;
    const branch = detached ? "HEAD" : rawBranch;

    const initialSummary = await this.collectChangeSummaryWithBase(repoRealPath, baseCommit);
    const initialDirtyDigests: Record<string, string> = {};
    for (const fp of initialSummary.deletedFiles) {
      initialDirtyDigests[fp] = "DELETED";
    }
    for (const fp of [...initialSummary.changedFiles, ...initialSummary.addedFiles]) {
      try {
        const inspected = await this.inspectRemoteFile(repoRealPath, fp);
        initialDirtyDigests[fp] = `${inspected.mode}:${inspected.digest}`;
      } catch {
        initialDirtyDigests[fp] = "UNREADABLE";
      }
    }

    return {
      workspacePath: workspaceRealPath,
      repositoryPath: repoRealPath,
      baseCommit,
      branch,
      detached,
      repositoryIdentity,
      initialSummary,
      ...(Object.keys(initialDirtyDigests).length > 0 ? { initialDirtyDigests } : {}),
    };
  }

  private async collectWorkspaceRepositoryBases(workspaceRealPath: string): Promise<WorkspaceRepositoryBaseInfo[]> {
    const scopes = await resolveWorkspaceRepositoryScopes(
      this.transport,
      workspaceRealPath,
      this.target.editablePaths ?? [],
    );
    const repositories: WorkspaceRepositoryBaseInfo[] = [];
    for (const scope of scopes) {
      const state = await this.transport.exec({
        cwd: scope.repositoryRoot,
        argv: [
          "bash",
          "-c",
          'HEAD=$(git rev-parse HEAD) && BRANCH=$(git symbolic-ref --short -q HEAD || true) && printf \'%s\\n%s\\n\' "$HEAD" "$BRANCH"',
        ],
        env: {
          GIT_OPTIONAL_LOCKS: "0",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "safe.directory",
          GIT_CONFIG_VALUE_0: "*",
        },
      });
      if (state.exitCode !== 0 || state.timedOut || state.cancelled)
        throw new Error(`REMOTE_GIT_INSPECT_FAILED: ${state.stderr.trim()}`);
      const [headLine = "", branchLine = ""] = state.stdout.split(/\r?\n/);
      const baseCommit = headLine.trim();
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseCommit)) throw new Error("REMOTE_INVALID_HEAD_COMMIT");
      const branch = branchLine.trim();
      const detached = branch === "";
      const indexDigest = await captureReadOnlyIndexDigest(this.transport, scope.repositoryRoot);
      const rawIndexDigest = createHash("sha256")
        .update(await captureRawWorkspaceIndex(this.transport, scope.repositoryRoot))
        .digest("hex");
      const staged = await this.transport.exec({
        cwd: scope.repositoryRoot,
        argv: ["git", "diff", "--cached", "--name-only", "-z", "--no-renames", baseCommit, "--"],
        env: {
          GIT_OPTIONAL_LOCKS: "0",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "safe.directory",
          GIT_CONFIG_VALUE_0: "*",
        },
      });
      if (staged.exitCode !== 0 || staged.timedOut || staged.cancelled) throw new Error("WORKSPACE_GIT_FAILED");
      const stagedPaths = staged.stdout
        .split("\0")
        .filter(Boolean)
        .map(validateRelativePath)
        .sort(compareWorkspacePath);
      const initialSummary = await this.collectChangeSummaryWithBase(scope.repositoryRoot, baseCommit);
      const initialDirtyDigests: Record<string, string> = {};
      for (const relativePath of initialSummary.deletedFiles) initialDirtyDigests[relativePath] = "DELETED";
      for (const relativePath of [...initialSummary.changedFiles, ...initialSummary.addedFiles]) {
        try {
          const inspected = await this.inspectRemoteFile(scope.repositoryRoot, relativePath);
          initialDirtyDigests[relativePath] = `${inspected.mode}:${inspected.digest}`;
        } catch {
          throw new Error("WORKSPACE_BASELINE_UNREADABLE");
        }
      }
      repositories.push({
        repositoryPath: scope.repositoryPath,
        repositoryIdentity: scope.repositoryRoot,
        baseCommit,
        branch: detached ? "HEAD" : branch,
        detached,
        initialSummary,
        indexDigest,
        rawIndexDigest,
        stagedPaths,
        ...(Object.keys(initialDirtyDigests).length ? { initialDirtyDigests } : {}),
        editablePaths: scope.editablePaths,
      });
    }
    return repositories;
  }

  async exec(binding: WorkspaceExecutionBinding, req: ExecutionCommandRequest): Promise<ExecutionCommandResult> {
    this.assertBinding(binding);
    const lock = this.lockPath();
    const lockDir = path.posix.dirname(lock);
    const baseInnerCmd = `cd ${shellQuote(req.cwd)} && exec ${req.argv.map(shellQuote).join(" ")}`;
    const innerCmd = this.mountSandbox
      ? buildSshUnshareSandboxCommand(this.mountSandbox, baseInnerCmd)
      : baseInnerCmd;
    let sessionScript = innerCmd;
    if (req.runId) {
      const metaPath = this.runMetaPath(binding.workspaceKey, req.runId);
      const metaDir = path.posix.dirname(metaPath);
      sessionScript =
        `mkdir -p ${shellQuote(metaDir)} && chmod 700 ${shellQuote(metaDir)} && ` +
        `printf '%s\\n%s\\n' "$(ps -o pgid= -p $$ | tr -d ' ')" "$(ps -o lstart= -p $$ | sed 's/^ *//;s/ *$//')" > ${shellQuote(metaPath)} && ` +
        `chmod 600 ${shellQuote(metaPath)} && ` +
        innerCmd;
    }
    const wrappedArgv = [
      "bash",
      "-c",
      `mkdir -p ${shellQuote(lockDir)} && exec flock -x ${shellQuote(lock)} setsid bash -c ${shellQuote(sessionScript)}`,
    ];
    const res = await this.transport.exec({
      cwd: req.cwd,
      argv: wrappedArgv,
      env: req.env,
      envSetupCommand: req.envSetupCommand ?? this.target.envSetupCommand,
      stdin: req.stdin,
      timeoutMs: req.timeoutMs,
      signal: req.signal,
      onStdout: req.onStdout,
      onStderr: req.onStderr,
    });
    if ((res.timedOut || res.cancelled) && req.runId) {
      const stopped = await this.inspectAndCancelRemoteRun(binding.workspaceKey, req.runId);
      if (!stopped.confirmedStopped) {
        throw new Error("REMOTE_CANCEL_UNCONFIRMED");
      }
    }
    return res;
  }

  async writeIsolatedSecret(
    binding: WorkspaceExecutionBinding,
    runId: string,
    relativeName: string,
    content: string,
  ): Promise<string> {
    this.assertBinding(binding);
    if (!/^[A-Za-z0-9._-]+$/.test(relativeName)) {
      throw new Error("INVALID_SECRET_FILENAME");
    }
    const managedTempDir = this.runTempDir(binding.workspaceKey, runId);
    const secretPath = path.posix.join(managedTempDir, "secrets", relativeName);
    await this.transport.writeSecretFile(secretPath, content);
    return secretPath;
  }

  async removeIsolatedFile(remotePath: string): Promise<void> {
    await this.transport.removeFile(remotePath);
  }

  async collectChangeSummary(
    binding: WorkspaceExecutionBinding,
    baseCommit?: string,
    targetRepoPath?: string,
  ): Promise<WorkspaceChangeSummary> {
    this.assertBinding(binding);
    const { repoRealPath: defaultRepoPath } = await this.resolveAndVerifyPaths();
    const repoRealPath = targetRepoPath ?? defaultRepoPath;
    let effectiveBase = baseCommit;
    const safeGitEnv = {
      GIT_OPTIONAL_LOCKS: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "*",
    };
    if (!effectiveBase) {
      const headRes = await this.transport.exec({
        cwd: repoRealPath,
        argv: ["git", "rev-parse", "HEAD"],
        env: safeGitEnv,
      });
      if (headRes.exitCode !== 0) {
        throw new Error(`REMOTE_GIT_HEAD_FAILED: ${headRes.stderr.trim()}`);
      }
      effectiveBase = headRes.stdout.trim();
    }
    return await this.collectChangeSummaryWithBase(repoRealPath, effectiveBase);
  }

  async collectChangeSummaryWithBase(repoRealPath: string, baseCommit: string): Promise<WorkspaceChangeSummary> {
    if (!/^[a-f0-9]{40,64}$/i.test(baseCommit)) {
      throw new Error("INVALID_BASE_COMMIT");
    }
    const safeGitEnv = {
      GIT_OPTIONAL_LOCKS: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "*",
    };
    const trackedRes = await this.transport.exec({
      cwd: repoRealPath,
      argv: ["git", "diff", "--name-status", "-z", "--no-renames", baseCommit, "--"],
      env: safeGitEnv,
    });
    if (trackedRes.exitCode !== 0) {
      throw new Error(`WORKSPACE_GIT_FAILED: ${trackedRes.stderr.trim()}`);
    }
    const untrackedRes = await this.transport.exec({
      cwd: repoRealPath,
      argv: ["git", "ls-files", "--others", "--exclude-standard", "-z"],
      env: safeGitEnv,
    });
    if (untrackedRes.exitCode !== 0) {
      throw new Error(`WORKSPACE_GIT_FAILED: ${untrackedRes.stderr.trim()}`);
    }
    const numstatRes = await this.transport.exec({
      cwd: repoRealPath,
      argv: ["git", "diff", "--numstat", "-z", "--no-renames", baseCommit, "--"],
      env: safeGitEnv,
    });
    if (numstatRes.exitCode !== 0) {
      throw new Error(`WORKSPACE_GIT_FAILED: ${numstatRes.stderr.trim()}`);
    }

    const tracked = parseNameStatus(trackedRes.stdout);
    const nestedRepositories: string[] = [];
    if (this.target.editablePaths) {
      const repositoryIdentity = await this.transport.exec({
        cwd: repoRealPath,
        argv: ["git", "rev-parse", "--show-toplevel"],
        env: safeGitEnv,
      });
      if (repositoryIdentity.exitCode !== 0) throw new Error("REMOTE_EDITABLE_PATH_NOT_IN_GIT_REPOSITORY");
      const declaredRoot = path.posix.resolve(repositoryIdentity.stdout.trim());
      if (declaredRoot !== repoRealPath) {
        throw new Error("REMOTE_EDITABLE_PATH_MUST_BE_GIT_ROOT");
      }
    }
    const untracked: string[] = [];
    for (const item of untrackedRes.stdout.split("\0").filter(Boolean)) {
      const relative = validateRelativePath(item);
      if (item.endsWith("/")) {
        const nestedPath = path.posix.resolve(repoRealPath, relative);
        const nested = await this.transport.exec({
          cwd: nestedPath,
          argv: ["git", "rev-parse", "--show-toplevel"],
          env: safeGitEnv,
        });
        if (nested.exitCode === 0) {
          const nestedRealPath = path.posix.resolve(nested.stdout.trim());
          if (nestedRealPath === nestedPath) {
            nestedRepositories.push(relative);
            continue;
          }
        }
      }
      untracked.push(relative);
    }
    const byPath = new Map<string, "A" | "M" | "D">();
    for (const item of tracked) {
      const fp = validateRelativePath(item.path);
      if (item.status === "D") byPath.set(fp, "D");
      else if (item.status === "A") byPath.set(fp, "A");
      else byPath.set(fp, "M");
    }
    for (const fp of untracked) byPath.set(fp, "A");
    for (const fp of [...byPath.keys()]) {
      const owner = nestedRepositories.find((nested) => {
        const normalized = nested.replace(/\/+$/, "");
        return fp === normalized || fp.startsWith(normalized + "/");
      });
      if (owner) byPath.delete(fp);
    }
    if (byPath.size > 500) throw new Error("WORKSPACE_CHANGE_LIMIT");

    const entries: ChangeEntry[] = [];
    let untrackedInsertions = 0;
    const untrackedSet = new Set(untracked);
    const sortedEntries = [...byPath.entries()].sort(([a], [b]) => compareWorkspacePath(a, b));
    const filesToInspect = sortedEntries.filter(([, status]) => status !== "D").map(([fp]) => fp);
    const inspectedMap = await this.inspectRemoteFilesBatch(repoRealPath, filesToInspect);

    for (const [fp, status] of sortedEntries) {
      if (status === "D") {
        entries.push({ path: fp, status });
        continue;
      }
      const inspected = inspectedMap.get(fp);
      if (!inspected) throw new Error("UNSUPPORTED_WORKSPACE_CHANGE_TYPE");
      entries.push({ path: fp, status, mode: inspected.mode, digest: inspected.digest });
      if (untrackedSet.has(fp)) untrackedInsertions += inspected.lines;
    }

    const trackedStat = parseNumStat(numstatRes.stdout);
    const changedFiles = entries.filter((e) => e.status === "M").map((e) => e.path);
    const addedFiles = entries.filter((e) => e.status === "A").map((e) => e.path);
    const deletedFiles = entries.filter((e) => e.status === "D").map((e) => e.path);
    const contentRevision = createHash("sha256")
      .update(JSON.stringify({ version: 1, baseCommit: baseCommit.toLowerCase(), entries }))
      .digest("hex");

    return normalizeWorkspaceChangeSummary({
      baseCommit: baseCommit.toLowerCase(),
      changedFiles,
      addedFiles,
      deletedFiles,
      diffStat: {
        filesChanged: entries.length,
        insertions: trackedStat.insertions + untrackedInsertions,
        deletions: trackedStat.deletions,
      },
      contentRevision,
    });
  }

  async collectStagedPaths(
    binding: WorkspaceExecutionBinding & { kind: "ssh-target" },
    repoPathOverride?: string,
  ): Promise<string[]> {
    const repoRealPath = repoPathOverride
      ? path.posix.resolve(repoPathOverride)
      : path.posix.resolve(this.target.workspacePath, this.target.repositoryPath ?? ".");
    const safeGitEnv = {
      GIT_OPTIONAL_LOCKS: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "*",
    };
    const res = await this.transport.exec({
      cwd: repoRealPath,
      argv: ["git", "diff", "--cached", "--name-only", "-z"],
      env: safeGitEnv,
    });
    if (res.exitCode !== 0) {
      throw new Error(`WORKSPACE_GIT_FAILED: ${res.stderr.trim()}`);
    }
    return res.stdout
      .split("\0")
      .filter(Boolean)
      .map((item) => validateRelativePath(item));
  }

  async inspectRemotePaths(
    _binding: WorkspaceExecutionBinding & { kind: "ssh-target" },
    repoPathOverride: string | undefined,
    relativePaths: readonly string[],
  ): Promise<Map<string, { mode: ChangeEntry["mode"]; digest: string; lines: number }>> {
    const repoRealPath = repoPathOverride
      ? path.posix.resolve(repoPathOverride)
      : path.posix.resolve(this.target.workspacePath, this.target.repositoryPath ?? ".");
    return this.inspectRemoteFilesBatch(repoRealPath, relativePaths);
  }

  private async inspectRemoteFilesBatch(
    repoRealPath: string,
    relativePaths: readonly string[],
  ): Promise<Map<string, { mode: ChangeEntry["mode"]; digest: string; lines: number }>> {
    const result = new Map<string, { mode: ChangeEntry["mode"]; digest: string; lines: number }>();
    if (relativePaths.length === 0) return result;
    const prefix = repoRealPath.endsWith("/") ? repoRealPath : `${repoRealPath}/`;
    const absPaths: string[] = [];
    for (const relativePath of relativePaths) {
      const abs = path.posix.resolve(repoRealPath, relativePath);
      if (!abs.startsWith(prefix)) throw new Error("INVALID_WORKSPACE_CHANGE_PATH");
      absPaths.push(abs);
    }
    if (relativePaths.length === 1) {
      result.set(relativePaths[0]!, await this.inspectRemoteFile(repoRealPath, relativePaths[0]!));
      return result;
    }
    // Batch all file inspections into a single remote bash call (Spec §3.4(4) / P2-1).
    const chunkSize = 100;
    for (let offset = 0; offset < relativePaths.length; offset += chunkSize) {
      const sliceRel = relativePaths.slice(offset, offset + chunkSize);
      const sliceAbs = absPaths.slice(offset, offset + chunkSize);
      const script = [
        `set -e`,
        `for P in "$@"; do`,
        `  if [ -L "$P" ]; then`,
        `    T=$(readlink -- "$P" | base64 -w0 2>/dev/null || readlink -- "$P" | base64 | tr -d '\\n')`,
        `    printf 'SYMLINK:%s\\n' "$T"`,
        `  elif [ -f "$P" ]; then`,
        `    if [ -x "$P" ]; then MODE=100755; else MODE=100644; fi`,
        `    DIGEST=$(sha256sum -- "$P" | awk '{print $1}')`,
        `    BYTES=$(wc -c < "$P" | tr -d ' ')`,
        `    LINES=$(wc -l < "$P" | tr -d ' ')`,
        `    printf 'FILE:%s:%s:%s:%s\\n' "$MODE" "$DIGEST" "$BYTES" "$LINES"`,
        `  else`,
        `    printf 'UNSUPPORTED\\n'`,
        `    exit 2`,
        `  fi`,
        `done`,
      ].join("\n");
      const res = await this.transport.exec({ argv: ["bash", "-c", script, "--", ...sliceAbs] });
      if (res.exitCode !== 0) {
        throw new Error("UNSUPPORTED_WORKSPACE_CHANGE_TYPE");
      }
      const lines = res.stdout.replace(/\r?\n$/, "").split("\n");
      if (lines.length !== sliceRel.length) {
        throw new Error("UNSUPPORTED_WORKSPACE_CHANGE_TYPE");
      }
      for (let i = 0; i < sliceRel.length; i++) {
        const line = lines[i]!;
        if (line.startsWith("SYMLINK:")) {
          const target = Buffer.from(line.slice("SYMLINK:".length), "base64").toString("utf8");
          result.set(sliceRel[i]!, {
            mode: "120000",
            digest: createHash("sha256").update("symlink\0").update(target, "utf8").digest("hex"),
            lines: 1,
          });
        } else {
          const parts = line.split(":");
          if (parts[0] !== "FILE" || parts.length < 5) throw new Error("UNSUPPORTED_WORKSPACE_CHANGE_TYPE");
          const mode = parts[1] === "100755" ? "100755" : "100644";
          const digest = parts[2]!;
          const bytes = Number(parts[3]);
          const lineCount = Number(parts[4]);
          result.set(sliceRel[i]!, { mode, digest, lines: bytes > 0 ? Math.max(lineCount, 1) : 0 });
        }
      }
    }
    return result;
  }

  private async inspectRemoteFile(
    repoRealPath: string,
    relativePath: string,
  ): Promise<{ mode: ChangeEntry["mode"]; digest: string; lines: number }> {
    const abs = path.posix.resolve(repoRealPath, relativePath);
    const prefix = repoRealPath.endsWith("/") ? repoRealPath : `${repoRealPath}/`;
    if (!abs.startsWith(prefix)) throw new Error("INVALID_WORKSPACE_CHANGE_PATH");

    const script = [
      `P=${shellQuote(abs)}`,
      `if [ -L "$P" ]; then`,
      `  echo "SYMLINK"`,
      `  readlink -- "$P"`,
      `elif [ -f "$P" ]; then`,
      `  if [ -x "$P" ]; then MODE=100755; else MODE=100644; fi`,
      `  DIGEST=$(sha256sum -- "$P" | awk '{print $1}')`,
      `  BYTES=$(wc -c < "$P" | tr -d ' ')`,
      `  LINES=$(wc -l < "$P" | tr -d ' ')`,
      `  echo "FILE:$MODE:$DIGEST:$BYTES:$LINES"`,
      `else`,
      `  echo "UNSUPPORTED"`,
      `  exit 2`,
      `fi`,
    ].join("\n");

    const res = await this.transport.exec({ argv: ["bash", "-c", script] });
    if (res.exitCode !== 0) {
      throw new Error("UNSUPPORTED_WORKSPACE_CHANGE_TYPE");
    }
    if (res.stdout.startsWith("SYMLINK\n")) {
      const target = res.stdout.slice("SYMLINK\n".length).replace(/\r?\n$/, "");
      return {
        mode: "120000",
        digest: createHash("sha256").update("symlink\0").update(target, "utf8").digest("hex"),
        lines: 1,
      };
    }
    const match = /^FILE:(100644|100755):([a-f0-9]{64}):(\d+):(\d+)/.exec(res.stdout.trim());
    if (!match) throw new Error("REMOTE_FILE_INSPECT_INVALID");
    return {
      mode: match[1] as "100644" | "100755",
      digest: match[2]!,
      lines: Number(match[4]),
    };
  }

  /**
   * Prepare a publication commit using a temporary GIT_INDEX_FILE from baseCommit.
   * Never modifies the user's HEAD, branch, or Git index.
   */
  private resolvePublicationRepoPath(
    workspaceRealPath: string,
    defaultRepoPath: string,
    repositoryPath?: string,
  ): string {
    if (!repositoryPath || repositoryPath === ".") return defaultRepoPath;
    validateRelativePath(repositoryPath);
    const candidate = path.posix.resolve(workspaceRealPath, repositoryPath);
    if (candidate !== workspaceRealPath && !candidate.startsWith(`${workspaceRealPath}/`)) {
      throw new Error("REPOSITORY_PATH_ESCAPES_WORKSPACE");
    }
    return candidate;
  }

  async preparePublication(
    binding: WorkspaceExecutionBinding,
    req: PublicationPrepareRequest,
  ): Promise<PublicationPrepareResult> {
    this.assertBinding(binding);
    const { workspaceRealPath, repoRealPath: defaultRepoPath } = await this.resolveAndVerifyPaths();
    const repoRealPath = this.resolvePublicationRepoPath(workspaceRealPath, defaultRepoPath, req.repositoryPath);
    if (req.expectedSummary) {
      const current = await this.collectChangeSummaryWithBase(repoRealPath, req.baseCommit);
      if (current.contentRevision !== req.expectedSummary.contentRevision) {
        throw new Error("PUBLICATION_WORKSPACE_CONTENT_CHANGED");
      }
    }
    let effectivePaths = [...req.approvedPaths];
    if (req.initialDirtyDigests && Object.keys(req.initialDirtyDigests).length > 0) {
      effectivePaths = [];
      for (const relPath of req.approvedPaths) {
        validateRelativePath(relPath);
        const baselineDigest = req.initialDirtyDigests[relPath];
        if (!baselineDigest) {
          effectivePaths.push(relPath);
          continue;
        }
        let currentDigest = "DELETED";
        try {
          const inspected = await this.inspectRemoteFile(repoRealPath, relPath);
          currentDigest = `${inspected.mode}:${inspected.digest}`;
        } catch {
          currentDigest = "DELETED";
        }
        if (currentDigest === baselineDigest) {
          // Untouched pre-existing user edit — exclude from automated publication commit
          continue;
        }
        throw new Error("PUBLICATION_PREEXISTING_DIRTY_CONFLICT");
      }
      if (effectivePaths.length === 0) {
        throw new Error("PUBLICATION_NO_TASK_OWNED_CHANGES");
      }
    }
    const tempIndex = path.posix.join(
      this.target.tmpDir ?? this.target.stateDir,
      "indices",
      `${req.workspaceKey}-${Date.now()}.idx`,
    );
    const pubObjDir = path.posix.join(
      this.target.tmpDir ?? this.target.stateDir,
      "pub-objects",
      createHash("sha256").update(`${req.workspaceKey}:${repoRealPath}`).digest("hex").slice(0, 16),
    );
    const scriptParts = [
      `set -e`,
      `mkdir -p ${shellQuote(path.posix.dirname(tempIndex))}`,
      `ORIG_OBJ_DIR=$(cd "$(git rev-parse --git-path objects)" && pwd)`,
      `if [ ! -w "$ORIG_OBJ_DIR" ]; then mkdir -p ${shellQuote(pubObjDir)}; export GIT_ALTERNATE_OBJECT_DIRECTORIES="$ORIG_OBJ_DIR"; export GIT_OBJECT_DIRECTORY=${shellQuote(pubObjDir)}; fi`,
      `export GIT_INDEX_FILE=${shellQuote(tempIndex)}`,
      `trap 'rm -f ${shellQuote(tempIndex)}' EXIT`,
      `git read-tree ${shellQuote(req.baseCommit)}`,
    ];
    for (const relPath of effectivePaths) {
      validateRelativePath(relPath);
      scriptParts.push(`git add -A -- ${shellQuote(relPath)}`);
    }
    const timestamp = req.commitTimestamp ? String(Math.floor(req.commitTimestamp / 1000)) : "$(date +%s)";
    scriptParts.push(
      `TREE=$(git write-tree)`,
      `export GIT_AUTHOR_NAME=${shellQuote(req.authorName)}`,
      `export GIT_AUTHOR_EMAIL=${shellQuote(req.authorEmail)}`,
      `export GIT_COMMITTER_NAME=${shellQuote(req.authorName)}`,
      `export GIT_COMMITTER_EMAIL=${shellQuote(req.authorEmail)}`,
      `export GIT_AUTHOR_DATE=${timestamp}`,
      `export GIT_COMMITTER_DATE=${timestamp}`,
      `COMMIT=$(printf '%s' ${shellQuote(req.commitMessage)} | git commit-tree "$TREE" -p ${shellQuote(req.baseCommit)})`,
      `printf '%s\\n%s\\n' "$COMMIT" "$TREE"`,
    );
    const res = await this.transport.exec({
      cwd: repoRealPath,
      argv: ["bash", "-c", scriptParts.join("\n")],
      env: {
        GIT_OPTIONAL_LOCKS: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "*",
      },
    });
    if (res.exitCode !== 0) {
      throw new Error(`REMOTE_PUBLICATION_PREPARE_FAILED: ${res.stderr.trim()}`);
    }
    const lines = res.stdout.trim().split(/\r?\n/);
    const commitSha = lines[0]?.trim() ?? "";
    const treeSha = lines[1]?.trim() ?? "";
    if (!/^[a-f0-9]{40,64}$/i.test(commitSha) || !/^[a-f0-9]{40,64}$/i.test(treeSha)) {
      throw new Error("REMOTE_PUBLICATION_PREPARE_INVALID_OUTPUT");
    }
    return {
      commitSha,
      treeSha,
      changedPaths: [...effectivePaths],
    };
  }

  async pushPublication(
    binding: WorkspaceExecutionBinding,
    req: PublicationPushRequest,
  ): Promise<PublicationPushResult> {
    this.assertBinding(binding);
    const { workspaceRealPath, repoRealPath: defaultRepoPath } = await this.resolveAndVerifyPaths();
    const repoRealPath = this.resolvePublicationRepoPath(workspaceRealPath, defaultRepoPath, req.repositoryPath);
    const parts = req.pushRefspec.split(":");
    if (
      !/^[a-f0-9]{40,64}$/i.test(req.commitSha) ||
      parts.length !== 2 ||
      parts[0]?.toLowerCase() !== req.commitSha.toLowerCase() ||
      !/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(parts[1] ?? "") ||
      parts[1]!.includes("..") ||
      parts[1]!.includes("//") ||
      parts[1]!.endsWith("/") ||
      parts[1]!.endsWith(".lock")
    ) {
      throw new Error("PUBLICATION_FORBIDDEN_REFSPEC");
    }
    const remoteRef = parts[1]!;
    const remoteName = req.remoteName ?? "origin";
    await verifyPublicationRemote({
      remoteName,
      authorizedUrl: req.remoteUrl,
      run: async (args) => {
        const result = await this.transport.exec({
          cwd: repoRealPath,
          argv: ["git", ...args],
          env: {
            GIT_OPTIONAL_LOCKS: "0",
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "safe.directory",
            GIT_CONFIG_VALUE_0: "*",
          },
        });
        return { code: result.exitCode ?? 1, stdout: result.stdout };
      },
    });

    let askpassPath: string | undefined;
    try {
      const pubObjDir = path.posix.join(
        this.target.tmpDir ?? this.target.stateDir,
        "pub-objects",
        createHash("sha256").update(`${req.workspaceKey}:${repoRealPath}`).digest("hex").slice(0, 16),
      );
      const env: Record<string, string> = {
        GIT_OPTIONAL_LOCKS: "0",
        GIT_ALTERNATE_OBJECT_DIRECTORIES: pubObjDir,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "*",
      };
      if (req.askpassToken) {
        askpassPath = path.posix.join(
          this.target.tmpDir ?? this.target.stateDir,
          "askpass",
          `askpass-${Date.now()}-${Math.random().toString(16).slice(2)}.sh`,
        );
        const askpassScript = `#!/bin/sh\ncase "$1" in\n  *Username*) printf '%s\\n' ${shellQuote(req.username ?? "oauth2")} ;;\n  *) printf '%s\\n' ${shellQuote(req.askpassToken)} ;;\nesac\n`;
        await this.transport.writeSecretFile(askpassPath, askpassScript);
        await this.transport.exec({ argv: ["chmod", "700", askpassPath] });
        env.GIT_ASKPASS = askpassPath;
        env.GIT_TERMINAL_PROMPT = "0";
      }

      const existing = await this.reconcilePublication(binding, {
        workspaceKey: req.workspaceKey,
        repositoryPath: req.repositoryPath,
        remoteUrl: req.remoteUrl,
        ...(req.remoteName ? { remoteName: req.remoteName } : {}),
        targetRef: remoteRef,
        expectedCommitSha: req.commitSha,
        askpassToken: req.askpassToken,
        username: req.username,
        timeoutMs: req.timeoutMs,
      }).catch(() => {
        throw new Error("PUBLICATION_PUSH_OUTCOME_UNKNOWN");
      });
      if (existing.state === "matched")
        return { alreadyPushed: true, remoteCommitSha: existing.remoteCommitSha!, remoteRef };
      if (existing.state === "conflict") throw new Error("PUBLICATION_REF_CONFLICT");
      if (existing.state !== "missing") throw new Error("PUBLICATION_PUSH_OUTCOME_UNKNOWN");

      const pushRes = await this.transport
        .exec({
          cwd: repoRealPath,
          argv: ["git", "push", remoteName, req.pushRefspec],
          env,
          timeoutMs: req.timeoutMs ?? 60_000,
        })
        .catch(() => {
          throw new Error("PUBLICATION_PUSH_OUTCOME_UNKNOWN");
        });
      if (pushRes.timedOut || pushRes.cancelled) {
        throw new Error("PUBLICATION_PUSH_OUTCOME_UNKNOWN");
      }
      if (pushRes.exitCode !== 0) {
        // Check remote state before declaring hard failure
        const reconciled = await this.reconcilePublication(binding, {
          workspaceKey: req.workspaceKey,
          repositoryPath: req.repositoryPath,
          remoteUrl: req.remoteUrl,
          ...(req.remoteName ? { remoteName: req.remoteName } : {}),
          targetRef: remoteRef,
          expectedCommitSha: req.commitSha,
          askpassToken: req.askpassToken,
          username: req.username,
        }).catch(() => {
          throw new Error("PUBLICATION_PUSH_OUTCOME_UNKNOWN");
        });
        if (reconciled.state === "matched") {
          return {
            alreadyPushed: true,
            remoteCommitSha: req.commitSha,
            remoteRef,
          };
        }
        if (reconciled.state === "unknown") throw new Error("PUBLICATION_PUSH_OUTCOME_UNKNOWN");
        if (reconciled.state === "conflict") throw new Error("PUBLICATION_REF_CONFLICT");
        throw new Error("PUBLICATION_PUSH_FAILED");
      }
      const verified = await this.reconcilePublication(binding, {
        workspaceKey: req.workspaceKey,
        repositoryPath: req.repositoryPath,
        remoteUrl: req.remoteUrl,
        ...(req.remoteName ? { remoteName: req.remoteName } : {}),
        targetRef: remoteRef,
        expectedCommitSha: req.commitSha,
        askpassToken: req.askpassToken,
        username: req.username,
        timeoutMs: req.timeoutMs,
      }).catch(() => {
        throw new Error("PUBLICATION_PUSH_OUTCOME_UNKNOWN");
      });
      if (verified.state !== "matched") throw new Error("PUBLICATION_PUSH_OUTCOME_UNKNOWN");
      return {
        alreadyPushed: false,
        remoteCommitSha: verified.remoteCommitSha!,
        remoteRef,
      };
    } finally {
      if (askpassPath) {
        await this.transport.removeFile(askpassPath).catch(() => {});
      }
    }
  }

  async reconcilePublication(
    binding: WorkspaceExecutionBinding,
    req: PublicationReconcileRequest,
  ): Promise<PublicationReconcileResult> {
    this.assertBinding(binding);
    const { workspaceRealPath, repoRealPath: defaultRepoPath } = await this.resolveAndVerifyPaths();
    const repoRealPath = this.resolvePublicationRepoPath(workspaceRealPath, defaultRepoPath, req.repositoryPath);
    const remoteName = req.remoteName ?? "origin";
    await verifyPublicationRemote({
      remoteName,
      authorizedUrl: req.remoteUrl,
      run: async (args) => {
        const result = await this.transport.exec({
          cwd: repoRealPath,
          argv: ["git", ...args],
          env: {
            GIT_OPTIONAL_LOCKS: "0",
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "safe.directory",
            GIT_CONFIG_VALUE_0: "*",
          },
        });
        return { code: result.exitCode ?? 1, stdout: result.stdout };
      },
    });
    let askpassPath: string | undefined;
    try {
      const pubObjDir = path.posix.join(
        this.target.tmpDir ?? this.target.stateDir,
        "pub-objects",
        createHash("sha256").update(`${req.workspaceKey}:${repoRealPath}`).digest("hex").slice(0, 16),
      );
      const env: Record<string, string> = {
        GIT_OPTIONAL_LOCKS: "0",
        GIT_ALTERNATE_OBJECT_DIRECTORIES: pubObjDir,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "safe.directory",
        GIT_CONFIG_VALUE_0: "*",
      };
      if (req.askpassToken) {
        askpassPath = path.posix.join(
          this.target.tmpDir ?? this.target.stateDir,
          "askpass",
          `reconcile-${Date.now()}-${Math.random().toString(16).slice(2)}.sh`,
        );
        const askpassScript = `#!/bin/sh\ncase "$1" in\n  *Username*) printf '%s\\n' ${shellQuote(req.username ?? "oauth2")} ;;\n  *) printf '%s\\n' ${shellQuote(req.askpassToken)} ;;\nesac\n`;
        await this.transport.writeSecretFile(askpassPath, askpassScript);
        await this.transport.exec({ argv: ["chmod", "700", askpassPath] });
        env.GIT_ASKPASS = askpassPath;
        env.GIT_TERMINAL_PROMPT = "0";
      }
      const res = await this.transport.exec({
        cwd: repoRealPath,
        argv: ["git", "ls-remote", "--refs", remoteName, req.targetRef],
        env,
        timeoutMs: req.timeoutMs ?? 30_000,
      });
      if (res.timedOut || res.cancelled || res.exitCode !== 0) {
        return {
          state: "unknown",
          remoteCommitSha: null,
          remoteRef: req.targetRef,
          errorCode: "REMOTE_UNREACHABLE",
        };
      }
      const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
      if (lines.length === 0) {
        return {
          state: "missing",
          remoteCommitSha: null,
          remoteRef: req.targetRef,
        };
      }
      const fields = lines.length === 1 ? lines[0]!.split(/\s+/) : [];
      const remoteSha = fields[0] ?? "";
      if (!/^[a-f0-9]{40,64}$/i.test(remoteSha) || fields.length !== 2 || fields[1] !== req.targetRef) {
        return { state: "unknown", remoteCommitSha: null, remoteRef: req.targetRef, errorCode: "REMOTE_STATE_INVALID" };
      }
      if (remoteSha.toLowerCase() === req.expectedCommitSha.toLowerCase()) {
        return {
          state: "matched",
          remoteCommitSha: remoteSha,
          remoteRef: req.targetRef,
        };
      }
      return {
        state: "conflict",
        remoteCommitSha: remoteSha,
        remoteRef: req.targetRef,
        errorCode: "REMOTE_REF_SHA_CONFLICT",
      };
    } finally {
      if (askpassPath) {
        await this.transport.removeFile(askpassPath).catch(() => {});
      }
    }
  }

  /**
   * Cleanup ONLY platform-managed temporary directories.
   * NEVER deletes, resets, or clears workspacePath, repositoryPath, buildDir, sharedCacheDir, or user files,
   * regardless of the value of removeWorkspace.
   */
  async cleanupWorkspace(req: ExecutionBackendCleanupRequest): Promise<void> {
    this.assertBinding(req.binding);
    const managedRoot = path.posix.resolve(this.target.tmpDir ?? this.target.stateDir);
    const workspaceRoot = path.posix.resolve(this.target.workspacePath);
    const overlaps = (a: string, b: string) =>
      a === b || a === "/" || b === "/" || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
    if (overlaps(managedRoot, workspaceRoot) || overlaps(path.posix.resolve(this.target.stateDir), workspaceRoot)) {
      throw new Error("CLEANUP_PATH_OVERLAPS_WORKSPACE");
    }
    const realPaths = await this.transport.exec({
      argv: [
        "bash",
        "-c",
        `set -e; realpath -e -- ${shellQuote(workspaceRoot)}; realpath -m -- ${shellQuote(managedRoot)}; realpath -m -- ${shellQuote(this.target.stateDir)}`,
      ],
    });
    const [realWorkspace, realManaged, realState] = realPaths.stdout.trim().split("\n");
    if (realPaths.exitCode !== 0 || !realWorkspace || !realManaged || !realState)
      throw new Error("CLEANUP_PATH_UNRESOLVED");
    if (overlaps(realManaged, realWorkspace) || overlaps(realState, realWorkspace))
      throw new Error("CLEANUP_PATH_OVERLAPS_WORKSPACE");
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(req.binding.workspaceKey) ||
      (req.runId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(req.runId))
    ) {
      throw new Error("INVALID_RUN_CLEANUP_REQUEST");
    }
    if (req.scope === "run") {
      if (!req.runId) throw new Error("INVALID_RUN_CLEANUP_REQUEST");
      const targetDir = req.managedTempDir
        ? path.posix.resolve(req.managedTempDir)
        : this.runTempDir(req.binding.workspaceKey, req.runId);
      // A cleanup request may only name this exact task's generated directory.
      const expectedDir = this.runTempDir(req.binding.workspaceKey, req.runId);
      if (targetDir !== expectedDir) {
        throw new Error("CLEANUP_PATH_OUTSIDE_MANAGED_ROOT");
      }
      const realTarget = await this.transport.exec({ argv: ["realpath", "-m", "--", targetDir] });
      if (realTarget.exitCode !== 0 || !realTarget.stdout.trim()) throw new Error("CLEANUP_PATH_UNRESOLVED");
      if (overlaps(realTarget.stdout.trim(), realWorkspace)) throw new Error("CLEANUP_PATH_OVERLAPS_WORKSPACE");
      const removed = await this.transport.exec({ argv: ["rm", "-rf", "--", targetDir] });
      if (removed.exitCode !== 0) throw new Error("CLEANUP_FAILED");
      return;
    }

    // Workspace-scope cleanup: ONLY remove platform session/temp dirs for this workspaceKey
    const wsRunDir = path.posix.join(managedRoot, "runs", req.binding.workspaceKey);
    const wsSessionDir = path.posix.join(
      path.posix.resolve(this.target.stateDir),
      "sessions",
      req.binding.workspaceKey,
    );
    for (const targetDir of [wsRunDir, wsSessionDir]) {
      const realTarget = await this.transport.exec({ argv: ["realpath", "-m", "--", targetDir] });
      if (realTarget.exitCode !== 0 || !realTarget.stdout.trim()) throw new Error("CLEANUP_PATH_UNRESOLVED");
      if (overlaps(realTarget.stdout.trim(), realWorkspace)) throw new Error("CLEANUP_PATH_OVERLAPS_WORKSPACE");
    }
    const removed = await this.transport.exec({ argv: ["rm", "-rf", "--", wsRunDir, wsSessionDir] });
    if (removed.exitCode !== 0) throw new Error("CLEANUP_FAILED");
  }

  /**
   * Restore whitelisted Claude session files from the role/task/generation checkpoint
   * into an isolated HOME/.claude directory. Throws SSH_SESSION_CHECKPOINT_MISSING or
   * SSH_SESSION_CHECKPOINT_MISMATCH on missing or mismatched metadata.
   */
  async restoreSessionCheckpoint(
    binding: WorkspaceExecutionBinding,
    opts: {
      role: "developer" | "reviewer";
      taskId: string;
      sessionGeneration: number;
      expectedSessionId: string;
      isolatedHome: string;
    },
  ): Promise<{ checkpointDir: string; sessionId: string }> {
    this.assertBinding(binding);
    const checkpointDir = buildSessionCheckpointDir(
      this.target,
      binding.workspaceKey,
      opts.role,
      opts.taskId,
      opts.sessionGeneration,
    );
    const metaPath = path.posix.join(checkpointDir, "checkpoint.json");
    const readRes = await this.transport.exec({
      argv: [
        "bash",
        "-c",
        `if [ ! -f ${shellQuote(metaPath)} ]; then echo "MISSING"; exit 3; fi; cat -- ${shellQuote(metaPath)}`,
      ],
      timeoutMs: 15_000,
    });
    if (readRes.exitCode === 3 || readRes.stdout.trim() === "MISSING") {
      throw new Error("SSH_SESSION_CHECKPOINT_MISSING");
    }
    if (readRes.exitCode !== 0) {
      throw new Error("SSH_SESSION_CHECKPOINT_MISSING");
    }
    let meta: {
      version?: unknown;
      sessionId?: unknown;
      role?: unknown;
      taskId?: unknown;
      sessionGeneration?: unknown;
    };
    try {
      meta = JSON.parse(readRes.stdout) as typeof meta;
    } catch {
      throw new Error("SSH_SESSION_CHECKPOINT_MISMATCH");
    }
    if (
      meta.version !== 1 ||
      meta.sessionId !== opts.expectedSessionId ||
      meta.role !== opts.role ||
      meta.taskId !== opts.taskId ||
      meta.sessionGeneration !== opts.sessionGeneration
    ) {
      throw new Error("SSH_SESSION_CHECKPOINT_MISMATCH");
    }
    const srcClaude = path.posix.join(checkpointDir, "claude");
    const dstClaude = path.posix.join(opts.isolatedHome, ".claude");
    const copyScript = [
      `set -e`,
      `umask 077`,
      `SRC=${shellQuote(srcClaude)}`,
      `DST=${shellQuote(dstClaude)}`,
      `mkdir -p "$DST" && chmod 700 ${shellQuote(opts.isolatedHome)} "$DST"`,
      `if [ -d "$SRC" ]; then`,
      `  cd "$SRC"`,
      `  find . -type f ! -lname '*' \\( -path './projects/*.jsonl' -o -path './projects/*/sessions-index.json' -o -path './projects/*/*/sessions-index.json' -o -path './todos/*.json' -o -path './session-env/*' \\) | while IFS= read -r rel; do`,
      `    base=$(basename -- "$rel")`,
      `    case "$base" in`,
      `      .credentials*|*secret*|*token*|settings*.json|mcp*.json|*.key|*.pem|history.jsonl) continue ;;`,
      `    esac`,
      `    target="$DST/$rel"`,
      `    mkdir -p "$(dirname -- "$target")" && chmod 700 "$(dirname -- "$target")"`,
      `    cp -- "$rel" "$target" && chmod 600 "$target"`,
      `  done`,
      `fi`,
    ].join("\n");
    const copyRes = await this.transport.exec({ argv: ["bash", "-c", copyScript], timeoutMs: 30_000 });
    if (copyRes.exitCode !== 0) {
      throw new Error("SSH_SESSION_CHECKPOINT_RESTORE_FAILED");
    }
    return { checkpointDir, sessionId: opts.expectedSessionId };
  }

  /**
   * Atomically persist whitelisted Claude session files from an isolated HOME/.claude
   * directory into the role/task/generation checkpoint directory outside the repo.
   */
  async saveSessionCheckpoint(
    binding: WorkspaceExecutionBinding,
    opts: {
      role: "developer" | "reviewer";
      taskId: string;
      sessionGeneration: number;
      sessionId: string;
      runId: string;
      isolatedHome: string;
    },
  ): Promise<{ checkpointRef: string; checkpointDir: string }> {
    this.assertBinding(binding);
    const checkpointDir = buildSessionCheckpointDir(
      this.target,
      binding.workspaceKey,
      opts.role,
      opts.taskId,
      opts.sessionGeneration,
    );
    const safeRun = opts.runId.replace(/[^A-Za-z0-9._-]/g, "_");
    const stagingDir = `${checkpointDir}.stage-${safeRun}`;
    const srcClaude = path.posix.join(opts.isolatedHome, ".claude");
    const lock = this.lockPath();
    const metaJson = JSON.stringify({
      version: 1,
      sessionId: opts.sessionId,
      role: opts.role,
      taskId: opts.taskId,
      sessionGeneration: opts.sessionGeneration,
      runId: opts.runId,
      savedAt: Date.now(),
    });
    const saveScript = [
      `set -e`,
      `umask 077`,
      `SRC=${shellQuote(srcClaude)}`,
      `STAGE=${shellQuote(stagingDir)}`,
      `DEST=${shellQuote(checkpointDir)}`,
      `OLD="$DEST.old"`,
      `rm -rf -- "$STAGE"`,
      `mkdir -p "$STAGE/claude" "$(dirname -- "$DEST")"`,
      `chmod 700 "$STAGE" "$STAGE/claude" "$(dirname -- "$DEST")"`,
      `if [ -d "$SRC" ]; then`,
      `  cd "$SRC"`,
      `  find . -type f ! -lname '*' \\( -path './projects/*.jsonl' -o -path './projects/*/sessions-index.json' -o -path './projects/*/*/sessions-index.json' -o -path './todos/*.json' -o -path './session-env/*' \\) | while IFS= read -r rel; do`,
      `    base=$(basename -- "$rel")`,
      `    case "$base" in`,
      `      .credentials*|*secret*|*token*|settings*.json|mcp*.json|*.key|*.pem|history.jsonl) continue ;;`,
      `    esac`,
      `    target="$STAGE/claude/$rel"`,
      `    mkdir -p "$(dirname -- "$target")" && chmod 700 "$(dirname -- "$target")"`,
      `    cp -- "$rel" "$target" && chmod 600 "$target"`,
      `  done`,
      `fi`,
      `cat > "$STAGE/checkpoint.json" && chmod 600 "$STAGE/checkpoint.json"`,
      `mkdir -p ${shellQuote(path.posix.dirname(lock))}`,
      `flock -x ${shellQuote(lock)} bash -c ${shellQuote(
        `set -e; rm -rf -- ${shellQuote(checkpointDir + ".old")}; if [ -d ${shellQuote(checkpointDir)} ]; then mv -- ${shellQuote(checkpointDir)} ${shellQuote(checkpointDir + ".old")}; fi; mv -- ${shellQuote(stagingDir)} ${shellQuote(checkpointDir)}; rm -rf -- ${shellQuote(checkpointDir + ".old")}`,
      )}`,
    ].join("\n");
    const res = await this.transport.exec({
      argv: ["bash", "-c", saveScript],
      stdin: metaJson,
      timeoutMs: 30_000,
    });
    if (res.exitCode !== 0) {
      throw new Error("SSH_SESSION_CHECKPOINT_SAVE_FAILED");
    }
    return {
      checkpointRef: `ssh-checkpoint:${this.target.targetRef}:${opts.role}:${opts.taskId}:gen-${opts.sessionGeneration}:${opts.runId}`,
      checkpointDir,
    };
  }

  /**
   * Read the remote run.meta file and cancel the recorded process group on a second SSH connection.
   */
  async inspectAndCancelRemoteRun(
    workspaceKey: string,
    runId: string,
    graceMs = 3_000,
  ): Promise<{ confirmedStopped: boolean; record?: RemoteRunRecord }> {
    const metaPath = this.runMetaPath(workspaceKey, runId);
    const readRes = await this.transport.exec({
      argv: [
        "bash",
        "-c",
        `if [ ! -f ${shellQuote(metaPath)} ]; then echo "NO_META"; exit 0; fi; cat -- ${shellQuote(metaPath)}`,
      ],
      timeoutMs: 10_000,
    });
    if (readRes.timedOut || readRes.cancelled || readRes.exitCode !== 0) {
      return { confirmedStopped: false };
    }
    const trimmed = readRes.stdout.trim();
    if (!trimmed || trimmed === "NO_META") {
      return { confirmedStopped: true };
    }
    const lines = trimmed.split(/\r?\n/);
    const pgid = Number(lines[0]?.trim());
    const processStartTime = lines[1]?.trim() ?? "";
    if (!Number.isSafeInteger(pgid) || pgid <= 1 || !processStartTime) {
      return { confirmedStopped: false };
    }
    const now = Date.now();
    const record: RemoteRunRecord = {
      targetRef: this.target.targetRef,
      targetConfigRevision: this.configRevision,
      workspaceKey,
      runId,
      fencing: 0,
      targetFencing: 0,
      managedTempDir: this.runTempDir(workspaceKey, runId),
      pgid,
      processStartTime,
      status: "stopping",
      createdAt: now,
      updatedAt: now,
    };
    await this.onUpdateRunRecord?.(record);
    const cancelled = await this.cancelRemoteRun(record, graceMs);
    const finalRecord: RemoteRunRecord = {
      ...record,
      status: cancelled.confirmedStopped ? "stopped" : "stopping",
      updatedAt: Date.now(),
    };
    await this.onUpdateRunRecord?.(finalRecord);
    return { confirmedStopped: cancelled.confirmedStopped, record: finalRecord };
  }

  /**
   * Cancel a remote process group only after verifying PGID and start time match the run record.
   */
  async cancelRemoteRun(record: RemoteRunRecord, graceMs = 3_000): Promise<{ confirmedStopped: boolean }> {
    if (!record.pgid || !Number.isSafeInteger(record.pgid) || record.pgid <= 1 || !record.processStartTime) {
      return { confirmedStopped: false };
    }
    const pgid = String(record.pgid);
    const expectedStart = record.processStartTime;
    const script = [
      `ACTUAL=$(ps -o lstart= -p ${shellQuote(pgid)} 2>/dev/null | sed 's/^ *//;s/ *$//' || true)`,
      `if [ -z "$ACTUAL" ]; then echo "GONE"; exit 0; fi`,
      `if [ "$ACTUAL" != ${shellQuote(expectedStart)} ]; then echo "MISMATCH"; exit 2; fi`,
      `kill -TERM -${pgid} 2>/dev/null || true`,
      `sleep ${Math.max(1, Math.ceil(graceMs / 1000))}`,
      `if ps -p ${shellQuote(pgid)} >/dev/null 2>&1; then kill -KILL -${pgid} 2>/dev/null || true; fi`,
      `if ps -p ${shellQuote(pgid)} >/dev/null 2>&1; then echo "ALIVE"; exit 3; fi`,
      `echo "STOPPED"`,
    ].join("\n");
    const res = await this.transport.exec({ argv: ["bash", "-c", script], timeoutMs: graceMs + 10_000 });
    return { confirmedStopped: res.exitCode === 0 && /^(GONE|STOPPED)$/m.test(res.stdout) };
  }
}
