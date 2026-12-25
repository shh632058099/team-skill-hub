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
} from "./execution-backend.js";
import {
  type RemoteCommandTransport,
  SshCommandTransport,
  shellQuote,
} from "./remote-command-transport.js";
import {
  type SshTargetConfig,
  type WorkspaceExecutionBinding,
  computeSshTargetConfigRevision,
} from "./ssh-target-config.js";
import {
  normalizeWorkspaceChangeSummary,
  type WorkspaceChangeSummary,
} from "./workspace-change-summary.js";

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
  return path.posix.join(
    target.stateDir,
    "sessions",
    workspaceKey,
    role,
    taskId,
    `gen-${sessionGeneration}`,
  );
}

export class SshTargetExecutor implements ExecutionBackend {
  private readonly target: SshTargetConfig;
  private readonly transport: RemoteCommandTransport;
  private readonly configRevision: string;
  private readonly onRegisterRunRecord?: (record: RemoteRunRecord) => void | Promise<void>;
  private readonly onUpdateRunRecord?: (record: RemoteRunRecord) => void | Promise<void>;

  constructor(options: SshTargetExecutorOptions) {
    this.target = options.target;
    this.transport = options.transport ?? new SshCommandTransport(options.target);
    this.configRevision = computeSshTargetConfigRevision(options.target);
    this.onRegisterRunRecord = options.onRegisterRunRecord;
    this.onUpdateRunRecord = options.onUpdateRunRecord;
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
      return { ok: false, uid, clis: [], errorCode: "SSH_ROOT_FORBIDDEN", message: "Refusing root user without allowRoot=true" };
    }

    const toolRes = await this.transport.exec({
      argv: ["bash", "-c", "for t in git flock setsid; do command -v \"$t\" >/dev/null || { echo \"MISSING:$t\"; exit 1; }; done"],
    });
    if (toolRes.exitCode !== 0) {
      return { ok: false, uid, clis: [], errorCode: "SSH_MISSING_REQUIRED_TOOL", message: toolRes.stdout.trim() || toolRes.stderr.trim() };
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
          "printf '%s\\n%s\\n%s\\n' \"$HEAD\" \"$BRANCH\" \"$ORIGIN\"",
        ].join(" && "),
      ],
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

  async exec(binding: WorkspaceExecutionBinding, req: ExecutionCommandRequest): Promise<ExecutionCommandResult> {
    this.assertBinding(binding);
    const lock = this.lockPath();
    const lockDir = path.posix.dirname(lock);
    const innerCmd = `cd ${shellQuote(req.cwd)} && exec ${req.argv.map(shellQuote).join(" ")}`;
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

  async collectChangeSummary(binding: WorkspaceExecutionBinding, baseCommit?: string): Promise<WorkspaceChangeSummary> {
    this.assertBinding(binding);
    const { repoRealPath } = await this.resolveAndVerifyPaths();
    let effectiveBase = baseCommit;
    if (!effectiveBase) {
      const headRes = await this.transport.exec({
        cwd: repoRealPath,
        argv: ["git", "rev-parse", "HEAD"],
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
    const trackedRes = await this.transport.exec({
      cwd: repoRealPath,
      argv: ["git", "diff", "--name-status", "-z", "--no-renames", baseCommit, "--"],
    });
    if (trackedRes.exitCode !== 0) {
      throw new Error(`WORKSPACE_GIT_FAILED: ${trackedRes.stderr.trim()}`);
    }
    const untrackedRes = await this.transport.exec({
      cwd: repoRealPath,
      argv: ["git", "ls-files", "--others", "--exclude-standard", "-z"],
    });
    if (untrackedRes.exitCode !== 0) {
      throw new Error(`WORKSPACE_GIT_FAILED: ${untrackedRes.stderr.trim()}`);
    }
    const numstatRes = await this.transport.exec({
      cwd: repoRealPath,
      argv: ["git", "diff", "--numstat", "-z", "--no-renames", baseCommit, "--"],
    });
    if (numstatRes.exitCode !== 0) {
      throw new Error(`WORKSPACE_GIT_FAILED: ${numstatRes.stderr.trim()}`);
    }

    const tracked = parseNameStatus(trackedRes.stdout);
    const untracked = untrackedRes.stdout.split("\0").filter(Boolean).map(validateRelativePath);
    const byPath = new Map<string, "A" | "M" | "D">();
    for (const item of tracked) {
      const fp = validateRelativePath(item.path);
      if (item.status === "D") byPath.set(fp, "D");
      else if (item.status === "A") byPath.set(fp, "A");
      else byPath.set(fp, "M");
    }
    for (const fp of untracked) byPath.set(fp, "A");
    if (byPath.size > 500) throw new Error("WORKSPACE_CHANGE_LIMIT");

    const entries: ChangeEntry[] = [];
    let untrackedInsertions = 0;
    const untrackedSet = new Set(untracked);

    for (const [fp, status] of [...byPath.entries()].sort(([a], [b]) => compareWorkspacePath(a, b))) {
      if (status === "D") {
        entries.push({ path: fp, status });
        continue;
      }
      const inspected = await this.inspectRemoteFile(repoRealPath, fp);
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
  async preparePublication(
    binding: WorkspaceExecutionBinding,
    req: PublicationPrepareRequest,
  ): Promise<PublicationPrepareResult> {
    this.assertBinding(binding);
    const { repoRealPath } = await this.resolveAndVerifyPaths();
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
    const scriptParts = [
      `set -e`,
      `mkdir -p ${shellQuote(path.posix.dirname(tempIndex))}`,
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
    const { repoRealPath } = await this.resolveAndVerifyPaths();
    // Never force-push or delete refs
    if (req.pushRefspec.startsWith("+") || req.pushRefspec.startsWith(":")) {
      throw new Error("PUBLICATION_FORBIDDEN_REFSPEC");
    }
    const remoteRef = req.pushRefspec.includes(":")
      ? req.pushRefspec.split(":")[1]!
      : req.pushRefspec;

    let askpassPath: string | undefined;
    try {
      const env: Record<string, string> = {};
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

      const pushRes = await this.transport.exec({
        cwd: repoRealPath,
        argv: ["git", "push", "origin", req.pushRefspec],
        env,
        timeoutMs: req.timeoutMs ?? 60_000,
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
          targetRef: remoteRef,
          expectedCommitSha: req.commitSha,
          askpassToken: req.askpassToken,
          username: req.username,
        });
        if (reconciled.state === "matched") {
          return {
            alreadyPushed: true,
            remoteCommitSha: req.commitSha,
            remoteRef,
          };
        }
        throw new Error(`PUBLICATION_PUSH_FAILED: ${pushRes.stderr.trim()}`);
      }
      return {
        alreadyPushed: false,
        remoteCommitSha: req.commitSha,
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
    const { repoRealPath } = await this.resolveAndVerifyPaths();
    let askpassPath: string | undefined;
    try {
      const env: Record<string, string> = {};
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
        argv: ["git", "ls-remote", "--refs", "origin", req.targetRef],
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
      const line = res.stdout.trim().split(/\r?\n/).find(Boolean);
      if (!line) {
        return {
          state: "missing",
          remoteCommitSha: null,
          remoteRef: req.targetRef,
        };
      }
      const remoteSha = line.split(/\s+/)[0] ?? "";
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
    if (req.scope === "run") {
      if (!req.runId) throw new Error("INVALID_RUN_CLEANUP_REQUEST");
      const targetDir = req.managedTempDir
        ? path.posix.resolve(req.managedTempDir)
        : this.runTempDir(req.binding.workspaceKey, req.runId);
      // Strict safety boundary: must reside strictly inside managedRoot/runs
      const allowedPrefix = `${path.posix.join(managedRoot, "runs")}/`;
      if (!targetDir.startsWith(allowedPrefix)) {
        throw new Error("CLEANUP_PATH_OUTSIDE_MANAGED_ROOT");
      }
      await this.transport.exec({ argv: ["rm", "-rf", "--", targetDir] });
      return;
    }

    // Workspace-scope cleanup: ONLY remove platform session/temp dirs for this workspaceKey
    const wsRunDir = path.posix.join(managedRoot, "runs", req.binding.workspaceKey);
    const wsSessionDir = path.posix.join(path.posix.resolve(this.target.stateDir), "sessions", req.binding.workspaceKey);
    await this.transport.exec({ argv: ["rm", "-rf", "--", wsRunDir, wsSessionDir] });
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
