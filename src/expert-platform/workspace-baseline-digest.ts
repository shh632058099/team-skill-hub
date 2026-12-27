import { createHash } from "node:crypto";
import type { WorkspaceRepositoryBaseInfo } from "./execution-backend.js";
import { normalizeWorkspaceChangeSummary } from "./workspace-change-summary.js";
import { isEditableRepositoryPath, normalizeEditablePaths } from "./workspace-editable-paths.js";

/** Bind a captured baseline; a digest is not a backup or proof of an atomic capture. */
export function computeWorkspaceBaselineDigest(base: WorkspaceRepositoryBaseInfo): string {
  const summary = normalizeWorkspaceChangeSummary(base.initialSummary);
  if (
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(base.baseCommit) ||
    summary.baseCommit !== base.baseCommit.toLowerCase() ||
    !/^[a-f0-9]{64}$/i.test(base.indexDigest) ||
    (base.rawIndexDigest !== undefined && !/^[a-f0-9]{64}$/i.test(base.rawIndexDigest)) ||
    typeof base.repositoryIdentity !== "string" ||
    !base.repositoryIdentity ||
    typeof base.repositoryPath !== "string" ||
    (base.repositoryPath !== "." && !isEditableRepositoryPath(base.repositoryPath, ["."])) ||
    typeof base.branch !== "string" || !base.branch ||
    typeof base.detached !== "boolean" ||
    [...base.repositoryIdentity, ...base.repositoryPath, ...base.branch].some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) ||
    !Array.isArray(base.stagedPaths) ||
    new Set(base.stagedPaths).size !== base.stagedPaths.length
  ) {
    throw new Error("INVALID_WORKSPACE_BASELINE");
  }
  let editablePaths: string[];
  try {
    editablePaths = normalizeEditablePaths(base.editablePaths);
  } catch {
    throw new Error("INVALID_WORKSPACE_BASELINE");
  }
  if (
    editablePaths.length !== base.editablePaths.length ||
    editablePaths.some((item, index) => item !== base.editablePaths[index]) ||
    base.stagedPaths.some(
      (p) =>
        typeof p !== "string" ||
        !p ||
        p.startsWith("/") ||
        p.includes("\\") ||
        [...p].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127) ||
        p.split("/").some((part) => !part || part === "." || part === ".."),
    )
  ) {
    throw new Error("INVALID_WORKSPACE_BASELINE");
  }
  const dirtyPaths = [...summary.changedFiles, ...summary.addedFiles, ...summary.deletedFiles].sort();
  const digests = base.initialDirtyDigests ?? {};
  if (
    Object.keys(digests).sort().join("\0") !== dirtyPaths.join("\0") ||
    summary.deletedFiles.some((p) => digests[p] !== "DELETED") ||
    [...summary.changedFiles, ...summary.addedFiles].some(
      (p) => !/^(100644|100755|120000):[a-f0-9]{64}$/i.test(digests[p] ?? ""),
    )
  ) {
    throw new Error("INVALID_WORKSPACE_BASELINE");
  }
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        repositoryPath: base.repositoryPath,
        repositoryIdentity: base.repositoryIdentity,
        baseCommit: base.baseCommit.toLowerCase(),
        branch: base.branch,
        detached: base.detached,
        indexDigest: base.indexDigest.toLowerCase(),
        ...(base.rawIndexDigest ? { rawIndexDigest: base.rawIndexDigest.toLowerCase() } : {}),
        stagedPaths: [...base.stagedPaths].sort(),
        initialSummary: summary,
        initialDirtyDigests: dirtyPaths.map((p) => [p, digests[p]]),
        editablePaths,
      }),
    )
    .digest("hex");
}
