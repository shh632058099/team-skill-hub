import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface WorkspacePathFingerprint {
  state: "absent" | "file" | "symlink" | "directory";
  mode?: number;
  sha256?: string;
}

export interface WorkspaceRepositoryCheckpointState {
  repositoryId: string;
  repositoryPath: string;
  repositoryIdentity: string;
  headCommit: string;
  branch: string;
  detached: boolean;
  indexDigest: string;
  rawIndexDigest: string;
  paths: Record<string, WorkspacePathFingerprint>;
}

export interface WorkspaceCheckpointSnapshot {
  physicalWorkspaceId: string;
  workAttemptId: string;
  baselineId: string;
  fencing: number;
  repositories: WorkspaceRepositoryCheckpointState[];
  capturedAt: number;
}

export interface WorkspaceCheckpointDriftItem {
  repositoryId: string;
  reason:
    | "repository_missing"
    | "repository_added"
    | "repository_identity_changed"
    | "head_changed"
    | "branch_changed"
    | "index_changed"
    | "path_added"
    | "path_deleted"
    | "path_modified";
  path?: string;
}

export interface WorkspaceCheckpointComparison {
  matches: boolean;
  drifts: WorkspaceCheckpointDriftItem[];
}

function fingerprintEqual(a: WorkspacePathFingerprint | undefined, b: WorkspacePathFingerprint | undefined): boolean {
  if (!a || !b) return false;
  return a.state === b.state && a.mode === b.mode && a.sha256 === b.sha256;
}

/**
 * Compare the last trusted checkpoint against the freshly inspected current state after
 * re-acquiring the exclusive workspace lock (spec §3.5).
 */
export function compareWorkspaceCheckpoint(
  checkpoint: WorkspaceCheckpointSnapshot,
  current: readonly WorkspaceRepositoryCheckpointState[],
): WorkspaceCheckpointComparison {
  const drifts: WorkspaceCheckpointDriftItem[] = [];
  const expectedMap = new Map(checkpoint.repositories.map((repo) => [repo.repositoryId, repo]));
  const currentMap = new Map(current.map((repo) => [repo.repositoryId, repo]));
  if (expectedMap.size !== checkpoint.repositories.length || currentMap.size !== current.length ||
      new Set(checkpoint.repositories.map((repo) => repo.repositoryPath)).size !== checkpoint.repositories.length ||
      new Set(current.map((repo) => repo.repositoryPath)).size !== current.length) {
    throw new Error("INVALID_WORKSPACE_CHECKPOINT");
  }

  for (const [repoId, expected] of expectedMap) {
    const actual = currentMap.get(repoId);
    if (!actual) {
      drifts.push({ repositoryId: repoId, reason: "repository_missing" });
      continue;
    }
    if (expected.repositoryIdentity !== actual.repositoryIdentity || expected.repositoryPath !== actual.repositoryPath) {
      drifts.push({ repositoryId: repoId, reason: "repository_identity_changed" });
    }
    if (expected.headCommit.toLowerCase() !== actual.headCommit.toLowerCase()) {
      drifts.push({ repositoryId: repoId, reason: "head_changed" });
    }
    if (expected.branch !== actual.branch || expected.detached !== actual.detached) {
      drifts.push({ repositoryId: repoId, reason: "branch_changed" });
    }
    if (
      expected.indexDigest.toLowerCase() !== actual.indexDigest.toLowerCase() ||
      expected.rawIndexDigest.toLowerCase() !== actual.rawIndexDigest.toLowerCase()
    ) {
      drifts.push({ repositoryId: repoId, reason: "index_changed" });
    }
    const allPaths = new Set([...Object.keys(expected.paths), ...Object.keys(actual.paths)]);
    for (const relPath of [...allPaths].sort()) {
      const expFp = expected.paths[relPath];
      const actFp = actual.paths[relPath];
      if (!expFp && actFp) {
        if (actFp.state !== "absent") drifts.push({ repositoryId: repoId, reason: "path_added", path: relPath });
      } else if (expFp && !actFp) {
        if (expFp.state !== "absent") drifts.push({ repositoryId: repoId, reason: "path_deleted", path: relPath });
      } else if (expFp && actFp && !fingerprintEqual(expFp, actFp)) {
        if (expFp.state === "absent" && actFp.state !== "absent") {
          drifts.push({ repositoryId: repoId, reason: "path_added", path: relPath });
        } else if (expFp.state !== "absent" && actFp.state === "absent") {
          drifts.push({ repositoryId: repoId, reason: "path_deleted", path: relPath });
        } else {
          drifts.push({ repositoryId: repoId, reason: "path_modified", path: relPath });
        }
      }
    }
  }

  for (const repoId of currentMap.keys()) {
    if (!expectedMap.has(repoId)) {
      drifts.push({ repositoryId: repoId, reason: "repository_added" });
    }
  }

  return { matches: drifts.length === 0, drifts };
}

export class WorkspaceCheckpointStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`CREATE TABLE IF NOT EXISTS workspace_checkpoints (
      work_attempt_id TEXT PRIMARY KEY,
      physical_workspace_id TEXT NOT NULL,
      baseline_id TEXT NOT NULL,
      fencing INTEGER NOT NULL,
      repositories_json TEXT NOT NULL,
      captured_at INTEGER NOT NULL
    )`);
  }

  close(): void {
    this.db.close();
  }

  get(workAttemptId: string): WorkspaceCheckpointSnapshot | null {
    const row = this.db
      .prepare("SELECT * FROM workspace_checkpoints WHERE work_attempt_id=?")
      .get(workAttemptId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      workAttemptId: String(row.work_attempt_id),
      physicalWorkspaceId: String(row.physical_workspace_id),
      baselineId: String(row.baseline_id),
      fencing: Number(row.fencing),
      repositories: JSON.parse(String(row.repositories_json)) as WorkspaceRepositoryCheckpointState[],
      capturedAt: Number(row.captured_at),
    };
  }

  save(snapshot: WorkspaceCheckpointSnapshot): void {
    if (
      !snapshot.workAttemptId ||
      !snapshot.physicalWorkspaceId ||
      !snapshot.baselineId ||
      !Number.isSafeInteger(snapshot.fencing) ||
      snapshot.fencing < 1 ||
      !Array.isArray(snapshot.repositories) ||
      !snapshot.repositories.length ||
      new Set(snapshot.repositories.map((repository) => repository.repositoryId)).size !== snapshot.repositories.length ||
      new Set(snapshot.repositories.map((repository) => repository.repositoryPath)).size !== snapshot.repositories.length
    ) {
      throw new Error("INVALID_WORKSPACE_CHECKPOINT");
    }
    const serialized = JSON.stringify(snapshot.repositories);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.get(snapshot.workAttemptId);
      if (existing) {
        if (
          existing.physicalWorkspaceId !== snapshot.physicalWorkspaceId ||
          existing.baselineId !== snapshot.baselineId
        ) {
          throw new Error("WORKSPACE_CHECKPOINT_IDENTITY_CONFLICT");
        }
        if (snapshot.fencing < existing.fencing) {
          throw new Error("WORKSPACE_CHECKPOINT_STALE_FENCE");
        }
        // A new fence alone does not prove the previous holder stopped or that
        // the workspace still matches. Preserve the trusted snapshot until a
        // fenced, drift-checked checkpoint advancement protocol exists.
        if (JSON.stringify(existing.repositories) !== serialized) {
          throw new Error("WORKSPACE_CHECKPOINT_CONFLICT");
        }
      }
      this.db
        .prepare(
          `INSERT INTO workspace_checkpoints(work_attempt_id,physical_workspace_id,baseline_id,fencing,repositories_json,captured_at)
           VALUES(?,?,?,?,?,?)
           ON CONFLICT(work_attempt_id) DO UPDATE SET
             fencing=excluded.fencing,
             repositories_json=excluded.repositories_json,
             captured_at=excluded.captured_at`,
        )
        .run(
          snapshot.workAttemptId,
          snapshot.physicalWorkspaceId,
          snapshot.baselineId,
          snapshot.fencing,
          serialized,
          snapshot.capturedAt,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Verify a freshly inspected workspace state against the last trusted checkpoint before resuming
   * after lock reacquisition or worker restart (spec §3.5).
   * Fails closed if no trusted checkpoint exists (e.g. crash before checkpointing).
   */
  verifyResume(input: {
    workAttemptId: string;
    current: readonly WorkspaceRepositoryCheckpointState[];
  }): { checkpoint: WorkspaceCheckpointSnapshot; comparison: WorkspaceCheckpointComparison } {
    const checkpoint = this.get(input.workAttemptId);
    if (!checkpoint) {
      throw new Error("WORKSPACE_CHECKPOINT_MISSING");
    }
    const comparison = compareWorkspaceCheckpoint(checkpoint, input.current);
    return { checkpoint, comparison };
  }

  /**
   * Advance the trusted checkpoint after a write step finishes, verifying:
   * 1. Active lease / fencing ownership (optional assertLeaseHeld callback + monotonic fencing).
   * 2. The pre-write workspace state matched the previously persisted trusted checkpoint (no external drift).
   * 3. Identity immutability (physicalWorkspaceId, baselineId).
   */
  advance(input: {
    snapshot: WorkspaceCheckpointSnapshot;
    preWriteCurrent: readonly WorkspaceRepositoryCheckpointState[];
    assertLeaseHeld?: () => void;
  }): void {
    input.assertLeaseHeld?.();
    const { snapshot, preWriteCurrent } = input;
    if (
      !snapshot.workAttemptId ||
      !snapshot.physicalWorkspaceId ||
      !snapshot.baselineId ||
      !Number.isSafeInteger(snapshot.fencing) ||
      snapshot.fencing < 1 ||
      !Array.isArray(snapshot.repositories) ||
      !snapshot.repositories.length ||
      new Set(snapshot.repositories.map((repository) => repository.repositoryId)).size !== snapshot.repositories.length ||
      new Set(snapshot.repositories.map((repository) => repository.repositoryPath)).size !== snapshot.repositories.length
    ) {
      throw new Error("INVALID_WORKSPACE_CHECKPOINT");
    }
    const serialized = JSON.stringify(snapshot.repositories);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.get(snapshot.workAttemptId);
      if (existing) {
        if (
          existing.physicalWorkspaceId !== snapshot.physicalWorkspaceId ||
          existing.baselineId !== snapshot.baselineId
        ) {
          throw new Error("WORKSPACE_CHECKPOINT_IDENTITY_CONFLICT");
        }
        if (snapshot.fencing < existing.fencing) {
          throw new Error("WORKSPACE_CHECKPOINT_STALE_FENCE");
        }
        const driftCheck = compareWorkspaceCheckpoint(existing, preWriteCurrent);
        if (!driftCheck.matches) {
          throw new Error("WORKSPACE_CHECKPOINT_DRIFT");
        }
      }
      this.db
        .prepare(
          `INSERT INTO workspace_checkpoints(work_attempt_id,physical_workspace_id,baseline_id,fencing,repositories_json,captured_at)
           VALUES(?,?,?,?,?,?)
           ON CONFLICT(work_attempt_id) DO UPDATE SET
             fencing=excluded.fencing,
             repositories_json=excluded.repositories_json,
             captured_at=excluded.captured_at`,
        )
        .run(
          snapshot.workAttemptId,
          snapshot.physicalWorkspaceId,
          snapshot.baselineId,
          snapshot.fencing,
          serialized,
          snapshot.capturedAt,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
