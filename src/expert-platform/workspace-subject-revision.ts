import { createHash } from "node:crypto";
import path from "node:path";

export interface WorkspaceSubjectRepository {
  repositoryId: string;
  repositoryPath: string;
  baseCommit: string;
  headCommit: string;
  baselineDigest: string;
  indexDigest: string;
  contentRevision: string;
}

export interface WorkspaceSubjectSnapshot {
  environmentIdentity: string;
  verificationConfigRevision: string;
  repositories: readonly WorkspaceSubjectRepository[];
}

/** Compute a stable joint subject; include all build inputs, even repositories with no task changes. */
export function computeWorkspaceSubjectRevision(input: WorkspaceSubjectSnapshot): string {
  if (!input.environmentIdentity || !input.verificationConfigRevision ||
      /[\x00-\x1f\x7f]/.test(input.environmentIdentity) || /[\x00-\x1f\x7f]/.test(input.verificationConfigRevision) ||
      !input.repositories.length) {
    throw new Error("INVALID_WORKSPACE_SUBJECT");
  }
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  const repositories = input.repositories.map((repo) => {
    if (
      !repo.repositoryId ||
      !repo.repositoryPath ||
      /[\x00-\x1f\x7f]/.test(repo.repositoryId) ||
      /[\x00-\x1f\x7f]/.test(repo.repositoryPath) ||
      path.posix.isAbsolute(repo.repositoryPath) ||
      repo.repositoryPath.includes("\\") ||
      repo.repositoryPath.split("/").some((part) => part === ".." || part === "") ||
      (repo.repositoryPath !== "." && path.posix.normalize(repo.repositoryPath) !== repo.repositoryPath) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(repo.baseCommit) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(repo.headCommit) ||
      !/^[a-f0-9]{64}$/i.test(repo.baselineDigest) ||
      !/^[a-f0-9]{64}$/i.test(repo.indexDigest) ||
      !/^[a-f0-9]{64}$/i.test(repo.contentRevision) ||
      seenIds.has(repo.repositoryId) ||
      seenPaths.has(repo.repositoryPath)
    ) {
      throw new Error("INVALID_WORKSPACE_SUBJECT");
    }
    seenIds.add(repo.repositoryId);
    seenPaths.add(repo.repositoryPath);
    return {
      repositoryId: repo.repositoryId,
      repositoryPath: repo.repositoryPath,
      baseCommit: repo.baseCommit.toLowerCase(),
      headCommit: repo.headCommit.toLowerCase(),
      baselineDigest: repo.baselineDigest.toLowerCase(),
      indexDigest: repo.indexDigest.toLowerCase(),
      contentRevision: repo.contentRevision.toLowerCase(),
    };
  });
  repositories.sort((a, b) => (a.repositoryId < b.repositoryId ? -1 : a.repositoryId > b.repositoryId ? 1 : 0));
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        version: 2,
        environmentIdentity: input.environmentIdentity,
        verificationConfigRevision: input.verificationConfigRevision,
        repositories,
      }),
    )
    .digest("hex");
  return `workspace:${digest}`;
}

/**
 * Enforce spec §4.1 composite verification subject invariant:
 * - Always uses `workspace:<sha256>` (never falls back to a single baseCommit).
 * - Start and end snapshots must match the expected composite revision; any drift invalidates evidence.
 */
export function assertCompositeSubjectStable(input: {
  expectedSubject: string;
  startSubject: string;
  endSubject: string;
}): void {
  const isComposite = (value: string) => /^workspace:[a-f0-9]{64}$/i.test(value);
  if (!isComposite(input.expectedSubject) || !isComposite(input.startSubject) || !isComposite(input.endSubject)) {
    throw new Error("INVALID_WORKSPACE_SUBJECT");
  }
  if (input.startSubject !== input.expectedSubject || input.endSubject !== input.expectedSubject) {
    throw new Error("STALE_VERIFICATION_SUBJECT");
  }
}
