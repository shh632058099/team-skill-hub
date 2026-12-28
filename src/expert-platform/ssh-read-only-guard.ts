import { createHash } from "node:crypto";
import type { RemoteCommandTransport } from "./remote-command-transport.js";
import type { SshTargetExecutor } from "./ssh-target-executor.js";
import type { WorkspaceExecutionBinding } from "./ssh-target-config.js";
import type { WorkspaceChangeSummary } from "./workspace-change-summary.js";

export interface ReadOnlyWorkspaceSnapshot {
  headSha: string;
  indexTreeSha: string;
  changeSummary: WorkspaceChangeSummary;
  digest: string;
}

/**
 * Capture a complete read-only snapshot including HEAD, Git index entries,
 * tracked changes, and untracked file content digests.
 * Pre-existing uncommitted modifications are allowed and become part of the baseline.
 */
export async function captureReadOnlyIndexDigest(transport: RemoteCommandTransport, repoRealPath: string): Promise<string> {
  const unmerged = await transport.exec({
    cwd: repoRealPath,
    argv: ["git", "ls-files", "--unmerged", "-z"],
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" },
  });
  if (unmerged.exitCode !== 0 || unmerged.timedOut || unmerged.cancelled) {
    throw new Error(`READ_ONLY_SNAPSHOT_FAILED: git ls-files --unmerged failed (${unmerged.stderr.trim()})`);
  }
  if (unmerged.stdout.length > 0) throw new Error("READ_ONLY_SNAPSHOT_UNMERGED_INDEX");
  // Hash on the target so arbitrary filename bytes never pass through UTF-8 decoding.
  // pipefail prevents a failed Git command from being mistaken for an empty index.
  const indexRes = await transport.exec({
    cwd: repoRealPath,
    argv: ["bash", "-o", "pipefail", "-c", "git ls-files --stage -z | sha256sum"],
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" },
  });
  if (indexRes.exitCode !== 0 || indexRes.timedOut || indexRes.cancelled) {
    throw new Error(`READ_ONLY_SNAPSHOT_FAILED: git ls-files failed (${indexRes.stderr.trim()})`);
  }
  const match = /^([a-f0-9]{64})  -\r?\n$/i.exec(indexRes.stdout);
  if (!match) throw new Error("READ_ONLY_SNAPSHOT_FAILED: invalid index digest");
  return match[1]!;
}

export async function captureReadOnlySnapshot(
  executor: SshTargetExecutor,
  transport: RemoteCommandTransport,
  binding: WorkspaceExecutionBinding,
  repoRealPath: string,
): Promise<ReadOnlyWorkspaceSnapshot> {
  const headRes = await transport.exec({
    cwd: repoRealPath,
    argv: ["git", "rev-parse", "HEAD"],
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" },
  });
  if (headRes.exitCode !== 0 || headRes.timedOut || headRes.cancelled) {
    throw new Error(`READ_ONLY_SNAPSHOT_FAILED: git rev-parse HEAD failed (${headRes.stderr.trim()})`);
  }
  const headSha = headRes.stdout.trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(headSha)) throw new Error("READ_ONLY_SNAPSHOT_FAILED: invalid HEAD");
  const indexTreeSha = await captureReadOnlyIndexDigest(transport, repoRealPath);
  const changeSummary = await executor.collectChangeSummary(binding, headSha, repoRealPath);
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        headSha: headSha.toLowerCase(),
        indexTreeSha: indexTreeSha.toLowerCase(),
        contentRevision: changeSummary.contentRevision.toLowerCase(),
      }),
    )
    .digest("hex");

  return { headSha, indexTreeSha, changeSummary, digest };
}

/**
 * Compare before and after snapshots for a read-only operation (e.g. shared Reviewer).
 * Even if filenames and git status are identical, any change in HEAD, index tree,
 * or file content throws READ_ONLY_WORKSPACE_MODIFIED.
 */
export function assertReadOnlyUnchanged(before: ReadOnlyWorkspaceSnapshot, after: ReadOnlyWorkspaceSnapshot): void {
  if (
    before.headSha.toLowerCase() !== after.headSha.toLowerCase() ||
    before.indexTreeSha.toLowerCase() !== after.indexTreeSha.toLowerCase() ||
    before.changeSummary.contentRevision.toLowerCase() !== after.changeSummary.contentRevision.toLowerCase() ||
    before.digest !== after.digest
  ) {
    throw new Error("READ_ONLY_WORKSPACE_MODIFIED");
  }
}
