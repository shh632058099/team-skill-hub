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
 * Capture a complete read-only snapshot including HEAD, Git index tree,
 * tracked changes, and untracked file content digests.
 * Pre-existing uncommitted modifications are allowed and become part of the baseline.
 */
export async function captureReadOnlySnapshot(
  executor: SshTargetExecutor,
  transport: RemoteCommandTransport,
  binding: WorkspaceExecutionBinding,
  repoRealPath: string,
): Promise<ReadOnlyWorkspaceSnapshot> {
  const headRes = await transport.exec({ cwd: repoRealPath, argv: ["git", "rev-parse", "HEAD"] });
  if (headRes.exitCode !== 0) {
    throw new Error(`READ_ONLY_SNAPSHOT_FAILED: git rev-parse HEAD failed (${headRes.stderr.trim()})`);
  }
  const headSha = headRes.stdout.trim();

  const indexRes = await transport.exec({ cwd: repoRealPath, argv: ["git", "write-tree"] });
  if (indexRes.exitCode !== 0) {
    throw new Error(`READ_ONLY_SNAPSHOT_FAILED: git write-tree failed (${indexRes.stderr.trim()})`);
  }
  const indexTreeSha = indexRes.stdout.trim();

  const changeSummary = await executor.collectChangeSummary(binding, headSha);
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
export function assertReadOnlyUnchanged(
  before: ReadOnlyWorkspaceSnapshot,
  after: ReadOnlyWorkspaceSnapshot,
): void {
  if (
    before.headSha.toLowerCase() !== after.headSha.toLowerCase() ||
    before.indexTreeSha.toLowerCase() !== after.indexTreeSha.toLowerCase() ||
    before.changeSummary.contentRevision.toLowerCase() !== after.changeSummary.contentRevision.toLowerCase() ||
    before.digest !== after.digest
  ) {
    throw new Error("READ_ONLY_WORKSPACE_MODIFIED");
  }
}
