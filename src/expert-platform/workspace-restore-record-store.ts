import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { WorkspaceRestoreLogEntry } from "./workspace-restore-engine.js";

export type WorkspaceRestoreRecordStatus =
  | "available"
  | "partially_restored"
  | "restored"
  | "expired"
  | "manual_review_required";

export interface WorkspaceRestoreRecord {
  workAttemptId: string;
  workItemId: string;
  physicalWorkspaceId: string;
  workspaceKey: string;
  artifactId: string;
  manifestDigest: string;
  createdAt: number;
  expiresAt: number;
  status: WorkspaceRestoreRecordStatus;
  updatedAt: number;
}

export class WorkspaceRestoreRecordStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`CREATE TABLE IF NOT EXISTS workspace_restore_records (
      work_attempt_id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL,
      physical_workspace_id TEXT NOT NULL,
      workspace_key TEXT NOT NULL,
      artifact_id TEXT NOT NULL,
      manifest_digest TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('available','partially_restored','restored','expired','manual_review_required')),
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_restore_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_attempt_id TEXT NOT NULL,
      repository_id TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      action TEXT NOT NULL,
      operator TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('restored','skipped_already_restored')),
      restored_at INTEGER NOT NULL
    );`);
  }

  close(): void {
    this.db.close();
  }

  register(record: WorkspaceRestoreRecord): void {
    if (
      !record.workAttemptId ||
      !record.workItemId ||
      !record.physicalWorkspaceId ||
      !record.workspaceKey ||
      !record.artifactId ||
      !/^[a-f0-9]{64}$/i.test(record.manifestDigest) ||
      !Number.isSafeInteger(record.expiresAt) ||
      record.expiresAt <= record.createdAt
    ) {
      throw new Error("INVALID_WORKSPACE_RESTORE_RECORD");
    }
    this.db
      .prepare(
        `INSERT INTO workspace_restore_records(work_attempt_id,work_item_id,physical_workspace_id,workspace_key,artifact_id,manifest_digest,created_at,expires_at,status,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(work_attempt_id) DO NOTHING`,
      )
      .run(
        record.workAttemptId,
        record.workItemId,
        record.physicalWorkspaceId,
        record.workspaceKey,
        record.artifactId,
        record.manifestDigest,
        record.createdAt,
        record.expiresAt,
        record.status,
        record.updatedAt,
      );
    const stored = this.get(record.workAttemptId);
    if (!stored || stored.artifactId !== record.artifactId || stored.manifestDigest !== record.manifestDigest) {
      throw new Error("WORKSPACE_RESTORE_RECORD_CONFLICT");
    }
  }

  get(workAttemptId: string): WorkspaceRestoreRecord | null {
    const row = this.db
      .prepare("SELECT * FROM workspace_restore_records WHERE work_attempt_id=?")
      .get(workAttemptId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      workAttemptId: String(row.work_attempt_id),
      workItemId: String(row.work_item_id),
      physicalWorkspaceId: String(row.physical_workspace_id),
      workspaceKey: String(row.workspace_key),
      artifactId: String(row.artifact_id),
      manifestDigest: String(row.manifest_digest),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      status: String(row.status) as WorkspaceRestoreRecordStatus,
      updatedAt: Number(row.updated_at),
    };
  }

  assertRestorable(workAttemptId: string, now = Date.now()): WorkspaceRestoreRecord {
    const record = this.get(workAttemptId);
    if (!record) throw new Error("WORKSPACE_RECOVERY_MISSING");
    if (record.status === "manual_review_required") throw new Error("WORKSPACE_RESTORE_MANUAL_REVIEW_REQUIRED");
    if (record.status === "expired" || now >= record.expiresAt) {
      this.setStatus(workAttemptId, "expired", now);
      throw new Error("WORKSPACE_RECOVERY_EXPIRED");
    }
    return record;
  }

  setStatus(workAttemptId: string, status: WorkspaceRestoreRecordStatus, updatedAt = Date.now()): void {
    this.db
      .prepare("UPDATE workspace_restore_records SET status=?, updated_at=? WHERE work_attempt_id=?")
      .run(status, updatedAt, workAttemptId);
  }

  appendLogs(workAttemptId: string, entries: readonly WorkspaceRestoreLogEntry[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO workspace_restore_logs(work_attempt_id,repository_id,relative_path,action,operator,status,restored_at)
       VALUES(?,?,?,?,?,?,?)`,
    );
    for (const entry of entries) {
      stmt.run(
        workAttemptId,
        entry.repositoryId,
        entry.relativePath,
        entry.action,
        entry.operator,
        entry.status,
        entry.restoredAt,
      );
    }
  }

  listLogs(workAttemptId: string): WorkspaceRestoreLogEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM workspace_restore_logs WHERE work_attempt_id=? ORDER BY id ASC")
      .all(workAttemptId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      repositoryId: String(row.repository_id),
      relativePath: String(row.relative_path),
      action: String(row.action) as WorkspaceRestoreLogEntry["action"],
      operator: String(row.operator),
      status: String(row.status) as WorkspaceRestoreLogEntry["status"],
      restoredAt: Number(row.restored_at),
    }));
  }
}
