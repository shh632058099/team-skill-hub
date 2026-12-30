import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { WorkspaceRestoreLogEntry } from "./workspace-restore-engine.js";

export interface WorkspaceRemoteRestoreRequest {
  requestId: string;
  workAttemptId: string;
  workItemId: string;
  ownerWorkerId: string;
  physicalWorkspaceId: string;
  targetRef: string | null;
  operation: "preview" | "apply";
  operator: string;
  status: "pending" | "claimed" | "completed" | "failed";
  fencing: number;
  leaseUntil: number | null;
  resultJson: string | null;
  errorCode: string | null;
  createdAt: number;
  updatedAt: number;
}

export type WorkspaceRestoreRecordStatus =
  "available" | "partially_restored" | "restored" | "expired" | "manual_review_required";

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
    );
    CREATE TABLE IF NOT EXISTS workspace_remote_restore_progress (
      request_id TEXT NOT NULL, repository_id TEXT NOT NULL, relative_path TEXT NOT NULL,
      PRIMARY KEY(request_id, repository_id, relative_path)
    );
    CREATE TABLE IF NOT EXISTS workspace_remote_restore_requests (
      request_id TEXT PRIMARY KEY,
      work_attempt_id TEXT NOT NULL,
      work_item_id TEXT NOT NULL,
      owner_worker_id TEXT NOT NULL,
      physical_workspace_id TEXT NOT NULL,
      target_ref TEXT,
      operation TEXT NOT NULL CHECK(operation IN ('preview','apply')),
      operator TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','claimed','completed','failed')),
      fencing INTEGER NOT NULL DEFAULT 0,
      lease_until INTEGER,
      result_json TEXT,
      error_code TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );`);
    const cols = (
      this.db.prepare("PRAGMA table_info(workspace_remote_restore_requests)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!cols.includes("fencing")) {
      this.db.exec("ALTER TABLE workspace_remote_restore_requests ADD COLUMN fencing INTEGER NOT NULL DEFAULT 0");
    }
    if (!cols.includes("lease_until")) {
      this.db.exec("ALTER TABLE workspace_remote_restore_requests ADD COLUMN lease_until INTEGER");
    }
    if (!cols.includes("target_ref")) {
      this.db.exec("ALTER TABLE workspace_remote_restore_requests ADD COLUMN target_ref TEXT");
    }
  }

  enqueueRemoteRequest(input: {
    workAttemptId: string;
    workItemId: string;
    ownerWorkerId: string;
    physicalWorkspaceId: string;
    targetRef?: string | null;
    operation: "preview" | "apply";
    operator: string;
    now?: number;
  }): WorkspaceRemoteRestoreRequest {
    const now = input.now ?? Date.now();
    const requestId = randomUUID();
    this.db
      .prepare(
        `INSERT INTO workspace_remote_restore_requests(
           request_id, work_attempt_id, work_item_id, owner_worker_id, physical_workspace_id, target_ref,
           operation, operator, status, result_json, error_code, created_at, updated_at
         ) VALUES(?,?,?,?,?,?,?,?,'pending',NULL,NULL,?,?)`,
      )
      .run(
        requestId,
        input.workAttemptId,
        input.workItemId,
        input.ownerWorkerId,
        input.physicalWorkspaceId,
        input.targetRef ?? null,
        input.operation,
        input.operator,
        now,
        now,
      );
    return this.getRemoteRequest(requestId)!;
  }

  getRemoteRequest(requestId: string): WorkspaceRemoteRestoreRequest | null {
    const row = this.db.prepare("SELECT * FROM workspace_remote_restore_requests WHERE request_id=?").get(requestId) as
      Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      requestId: String(row.request_id),
      workAttemptId: String(row.work_attempt_id),
      workItemId: String(row.work_item_id),
      ownerWorkerId: String(row.owner_worker_id),
      physicalWorkspaceId: String(row.physical_workspace_id),
      targetRef: row.target_ref == null ? null : String(row.target_ref),
      operation: String(row.operation) as "preview" | "apply",
      operator: String(row.operator),
      status: String(row.status) as WorkspaceRemoteRestoreRequest["status"],
      fencing: Number(row.fencing ?? 0),
      leaseUntil: row.lease_until == null ? null : Number(row.lease_until),
      resultJson: row.result_json == null ? null : String(row.result_json),
      errorCode: row.error_code == null ? null : String(row.error_code),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  claimRemoteRequest(workerId: string, now = Date.now(), leaseMs = 60_000): WorkspaceRemoteRestoreRequest | null {
    const duration = Math.max(1_000, leaseMs);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          `SELECT request_id FROM workspace_remote_restore_requests
           WHERE owner_worker_id=?
             AND (status='pending' OR (status='claimed' AND (lease_until IS NULL OR lease_until <= ?)))
           ORDER BY created_at ASC LIMIT 1`,
        )
        .get(workerId, now) as { request_id: string } | undefined;
      if (!row) {
        this.db.exec("COMMIT");
        return null;
      }
      this.db
        .prepare(
          `UPDATE workspace_remote_restore_requests
           SET status='claimed', fencing=fencing+1, lease_until=?, updated_at=?
           WHERE request_id=?`,
        )
        .run(now + duration, now, row.request_id);
      this.db.exec("COMMIT");
      return this.getRemoteRequest(row.request_id);
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private appendRemoteEntry(request: WorkspaceRemoteRestoreRequest, entry: WorkspaceRestoreLogEntry): void {
    const inserted = this.db
      .prepare("INSERT OR IGNORE INTO workspace_remote_restore_progress VALUES(?,?,?)")
      .run(request.requestId, entry.repositoryId, entry.relativePath);
    if (inserted.changes) this.appendLogs(request.workAttemptId, [{ ...entry, operator: request.operator }]);
  }

  recordRemoteProgress(input: {
    requestId: string;
    workerId: string;
    fencing: number;
    entry: WorkspaceRestoreLogEntry;
    now?: number;
  }): void {
    const now = input.now ?? Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const request = this.getRemoteRequest(input.requestId);
      if (
        !request ||
        request.ownerWorkerId !== input.workerId ||
        request.operation !== "apply" ||
        request.fencing !== input.fencing ||
        request.status !== "claimed" ||
        (request.leaseUntil ?? 0) <= now
      ) {
        throw new Error("WORKSPACE_REMOTE_RESTORE_STALE_FENCING");
      }
      this.appendRemoteEntry(request, input.entry);
      this.setStatus(request.workAttemptId, "partially_restored", now);
      this.db
        .prepare("UPDATE workspace_remote_restore_requests SET lease_until=?,updated_at=? WHERE request_id=?")
        .run(now + 60_000, now, request.requestId);
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  completeRemoteRequest(input: {
    requestId: string;
    workerId: string;
    fencing: number;
    success: boolean;
    result?: unknown;
    errorCode?: string;
    restoredLogs?: readonly WorkspaceRestoreLogEntry[];
    now?: number;
  }): WorkspaceRemoteRestoreRequest {
    const now = input.now ?? Date.now();
    if (!Number.isSafeInteger(input.fencing) || input.fencing < 1) {
      throw new Error("WORKSPACE_REMOTE_RESTORE_FENCING_REQUIRED");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getRemoteRequest(input.requestId);
      if (!existing || existing.ownerWorkerId !== input.workerId) {
        throw new Error("WORKSPACE_REMOTE_RESTORE_NOT_FOUND");
      }
      if (existing.fencing !== input.fencing) {
        throw new Error("WORKSPACE_REMOTE_RESTORE_STALE_FENCING");
      }
      if (existing.status === "completed" || existing.status === "failed") {
        // Idempotent replay for the same fencing token
        this.db.exec("COMMIT");
        return existing;
      }
      if (existing.status !== "claimed" || existing.leaseUntil === null || existing.leaseUntil <= now) {
        throw new Error("WORKSPACE_REMOTE_RESTORE_LEASE_EXPIRED");
      }
      if (input.restoredLogs && input.restoredLogs.length > 0) {
        for (const entry of input.restoredLogs) this.appendRemoteEntry(existing, entry);
      }
      if (existing.operation === "apply") {
        if (input.success) {
          this.setStatus(existing.workAttemptId, "restored", now);
        } else if (input.restoredLogs && input.restoredLogs.length > 0) {
          this.setStatus(existing.workAttemptId, "partially_restored", now);
        }
      }
      this.db
        .prepare(
          `UPDATE workspace_remote_restore_requests
           SET status=?, lease_until=NULL, result_json=?, error_code=?, updated_at=?
           WHERE request_id=?`,
        )
        .run(
          input.success ? "completed" : "failed",
          input.result === undefined ? null : JSON.stringify(input.result),
          input.success ? null : (input.errorCode ?? "WORKSPACE_RESTORE_REMOTE_FAILED"),
          now,
          input.requestId,
        );
      const updated = this.getRemoteRequest(input.requestId)!;
      this.db.exec("COMMIT");
      return updated;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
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
