import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeWorkspaceChangeSummary, type WorkspaceChangeSummary } from "./workspace-change-summary.js";

export interface FrozenDeliveryMember {
  repositoryId: string;
  targetProject: string;
  targetBranch: string;
  policyRevision: number;
  changeSummary: WorkspaceChangeSummary;
  approvalRequired: boolean;
}
export interface FrozenDeliveryBatch {
  batchId: string;
  workItemId: string;
  workAttemptId: string;
  subjectRevision: string;
  members: FrozenDeliveryMember[];
}

export interface DeliveryMemberDescriptionSyncRecord {
  batchId: string;
  repositoryId: string;
  changeRequestId: string | null;
  changeRequestUrl: string | null;
  desiredDigest: string;
  appliedDigest: string | null;
  status: "pending" | "synced" | "conflict" | "failed";
  lastError: string | null;
  updatedAt: number;
}

export interface DeliveryIssueSyncRecord {
  batchId: string;
  commentKey: string;
  commentId: string | null;
  expectedUrls: string[];
  status: "pending" | "synced" | "exempt" | "blocked" | "failed";
  lastError: string | null;
  updatedAt: number;
}

/** Persistence primitive only: callers must derive inputs from independently verified review and authorization. */
export class WorkspaceDeliveryBatchStore {
  private readonly db: DatabaseSync;
  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`CREATE TABLE IF NOT EXISTS workspace_delivery_batches (
      batch_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, work_attempt_id TEXT NOT NULL UNIQUE,
      subject_revision TEXT NOT NULL, members_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_delivery_description_sync (
      batch_id TEXT NOT NULL,
      repository_id TEXT NOT NULL,
      change_request_id TEXT,
      change_request_url TEXT,
      desired_digest TEXT NOT NULL,
      applied_digest TEXT,
      status TEXT NOT NULL CHECK(status IN ('pending','synced','conflict','failed')),
      last_error TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(batch_id, repository_id)
    );
    CREATE TABLE IF NOT EXISTS workspace_delivery_issue_sync (
      batch_id TEXT PRIMARY KEY,
      comment_key TEXT NOT NULL,
      comment_id TEXT,
      expected_urls_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','synced','exempt','blocked','failed')),
      last_error TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_delivery_issue_sync_claims (
      batch_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      lease_until INTEGER NOT NULL
    );`);
  }
  close(): void {
    this.db.close();
  }

  upsertDescriptionSync(record: DeliveryMemberDescriptionSyncRecord): void {
    this.db
      .prepare(
        `INSERT INTO workspace_delivery_description_sync(batch_id,repository_id,change_request_id,change_request_url,desired_digest,applied_digest,status,last_error,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?)
         ON CONFLICT(batch_id,repository_id) DO UPDATE SET
           change_request_id=excluded.change_request_id,
           change_request_url=excluded.change_request_url,
           desired_digest=excluded.desired_digest,
           applied_digest=excluded.applied_digest,
           status=excluded.status,
           last_error=excluded.last_error,
           updated_at=excluded.updated_at`,
      )
      .run(
        record.batchId,
        record.repositoryId,
        record.changeRequestId,
        record.changeRequestUrl,
        record.desiredDigest,
        record.appliedDigest,
        record.status,
        record.lastError,
        record.updatedAt,
      );
  }

  listDescriptionSyncs(batchId: string): DeliveryMemberDescriptionSyncRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM workspace_delivery_description_sync WHERE batch_id=? ORDER BY repository_id")
      .all(batchId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      batchId: String(row.batch_id),
      repositoryId: String(row.repository_id),
      changeRequestId: row.change_request_id == null ? null : String(row.change_request_id),
      changeRequestUrl: row.change_request_url == null ? null : String(row.change_request_url),
      desiredDigest: String(row.desired_digest),
      appliedDigest: row.applied_digest == null ? null : String(row.applied_digest),
      status: String(row.status) as DeliveryMemberDescriptionSyncRecord["status"],
      lastError: row.last_error == null ? null : String(row.last_error),
      updatedAt: Number(row.updated_at),
    }));
  }

  upsertIssueSync(record: DeliveryIssueSyncRecord): void {
    this.db
      .prepare(
        `INSERT INTO workspace_delivery_issue_sync(batch_id,comment_key,comment_id,expected_urls_json,status,last_error,updated_at)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(batch_id) DO UPDATE SET
           comment_key=excluded.comment_key,
           comment_id=excluded.comment_id,
           expected_urls_json=excluded.expected_urls_json,
           status=excluded.status,
           last_error=excluded.last_error,
           updated_at=excluded.updated_at`,
      )
      .run(
        record.batchId,
        record.commentKey,
        record.commentId,
        JSON.stringify(record.expectedUrls),
        record.status,
        record.lastError,
        record.updatedAt,
      );
  }

  getIssueSync(batchId: string): DeliveryIssueSyncRecord | null {
    const row = this.db.prepare("SELECT * FROM workspace_delivery_issue_sync WHERE batch_id=?").get(batchId) as
      Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      batchId: String(row.batch_id),
      commentKey: String(row.comment_key),
      commentId: row.comment_id == null ? null : String(row.comment_id),
      expectedUrls: JSON.parse(String(row.expected_urls_json)) as string[],
      status: String(row.status) as DeliveryIssueSyncRecord["status"],
      lastError: row.last_error == null ? null : String(row.last_error),
      updatedAt: Number(row.updated_at),
    };
  }

  claimIssueSync(input: { batchId: string; ownerId: string; now?: number; leaseMs?: number }): boolean {
    const now = input.now ?? Date.now();
    const leaseMs = Math.max(1_000, input.leaseMs ?? 30_000);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT status FROM workspace_delivery_issue_sync WHERE batch_id=?")
        .get(input.batchId) as { status: string } | undefined;
      if (existing && (existing.status === "synced" || existing.status === "exempt")) {
        this.db.exec("COMMIT");
        return false;
      }
      const claim = this.db
        .prepare("SELECT owner_id, lease_until FROM workspace_delivery_issue_sync_claims WHERE batch_id=?")
        .get(input.batchId) as { owner_id: string; lease_until: number } | undefined;
      if (claim && claim.lease_until > now && claim.owner_id !== input.ownerId) {
        this.db.exec("COMMIT");
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO workspace_delivery_issue_sync_claims(batch_id, owner_id, lease_until)
           VALUES(?, ?, ?)
           ON CONFLICT(batch_id) DO UPDATE SET owner_id=excluded.owner_id, lease_until=excluded.lease_until`,
        )
        .run(input.batchId, input.ownerId, now + leaseMs);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  releaseIssueSyncClaim(batchId: string, ownerId: string): void {
    this.db
      .prepare("DELETE FROM workspace_delivery_issue_sync_claims WHERE batch_id=? AND owner_id=?")
      .run(batchId, ownerId);
  }

  ownsIssueSyncClaim(batchId: string, ownerId: string, now = Date.now()): boolean {
    const claim = this.db
      .prepare(
        "SELECT 1 AS owned FROM workspace_delivery_issue_sync_claims WHERE batch_id=? AND owner_id=? AND lease_until>?",
      )
      .get(batchId, ownerId, now) as { owned: number } | undefined;
    return Boolean(claim);
  }

  upsertIssueSyncIfClaimed(record: DeliveryIssueSyncRecord, ownerId: string, now = Date.now()): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const claim = this.db
        .prepare(
          "SELECT 1 AS owned FROM workspace_delivery_issue_sync_claims WHERE batch_id=? AND owner_id=? AND lease_until>?",
        )
        .get(record.batchId, ownerId, now) as { owned: number } | undefined;
      if (!claim) {
        this.db.exec("COMMIT");
        return false;
      }
      this.upsertIssueSync(record);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getLatestForWork(workItemId: string): FrozenDeliveryBatch | null {
    const row = this.db
      .prepare("SELECT * FROM workspace_delivery_batches WHERE work_item_id=? ORDER BY rowid DESC LIMIT 1")
      .get(workItemId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      batchId: String(row.batch_id),
      workItemId: String(row.work_item_id),
      workAttemptId: String(row.work_attempt_id),
      subjectRevision: String(row.subject_revision),
      members: JSON.parse(String(row.members_json)) as FrozenDeliveryMember[],
    };
  }

  listBatchesNeedingDescriptionSync(
    limit = 20,
    options?: { excludeBatchIds?: readonly string[]; requireCreatedChangeRequests?: boolean },
  ): FrozenDeliveryBatch[] {
    const exclude = (options?.excludeBatchIds ?? []).filter((id) => typeof id === "string" && id.length > 0);
    const hasCrTables = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_change_requests'").get() &&
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_publications'").get(),
    );
    const requireCrs = (options?.requireCreatedChangeRequests ?? true) && hasCrTables;
    const whereClauses = [
      "b.rowid IN (SELECT MAX(rowid) FROM workspace_delivery_batches GROUP BY work_item_id)",
      `(SELECT COUNT(*) FROM workspace_delivery_description_sync s WHERE s.batch_id = b.batch_id AND s.status = 'synced') < json_array_length(b.members_json)`,
    ];
    const params: Array<string | number> = [];
    if (requireCrs) {
      whereClauses.push(
        `(SELECT COUNT(DISTINCT p.repository_id)
          FROM work_publications p
          JOIN work_change_requests cr ON cr.publication_id = p.publication_id
          WHERE p.work_item_id = b.work_item_id
            AND p.work_attempt_id = b.work_attempt_id
            AND p.source_subject_revision = b.subject_revision
            AND cr.state = 'created'
            AND cr.url IS NOT NULL
            AND cr.url != '') >= json_array_length(b.members_json)`,
      );
    }
    if (exclude.length > 0) {
      whereClauses.push(`b.batch_id NOT IN (${exclude.map(() => "?").join(",")})`);
      params.push(...exclude);
    }
    params.push(Math.max(1, limit));
    const rows = this.db
      .prepare(
        `SELECT b.* FROM workspace_delivery_batches b
         WHERE ${whereClauses.join(" AND ")}
         ORDER BY COALESCE(
           (SELECT MIN(s.updated_at) FROM workspace_delivery_description_sync s WHERE s.batch_id = b.batch_id),
           0
         ) ASC, b.rowid ASC
         LIMIT ?`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      batchId: String(row.batch_id),
      workItemId: String(row.work_item_id),
      workAttemptId: String(row.work_attempt_id),
      subjectRevision: String(row.subject_revision),
      members: JSON.parse(String(row.members_json)) as FrozenDeliveryMember[],
    }));
  }

  get(workAttemptId: string): FrozenDeliveryBatch | null {
    const row = this.db
      .prepare("SELECT * FROM workspace_delivery_batches WHERE work_attempt_id=?")
      .get(workAttemptId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      batchId: String(row.batch_id),
      workItemId: String(row.work_item_id),
      workAttemptId: String(row.work_attempt_id),
      subjectRevision: String(row.subject_revision),
      members: JSON.parse(String(row.members_json)) as FrozenDeliveryMember[],
    };
  }

  freeze(input: Omit<FrozenDeliveryBatch, "batchId">): FrozenDeliveryBatch {
    const validText = (value: unknown): value is string =>
      typeof value === "string" &&
      value.length > 0 &&
      value.length <= 1000 &&
      value.trim() === value &&
      ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
    if (
      !validText(input.workItemId) ||
      !validText(input.workAttemptId) ||
      !/^workspace:[a-f0-9]{64}$/.test(input.subjectRevision) ||
      !Array.isArray(input.members) ||
      !input.members.length
    )
      throw new Error("INVALID_DELIVERY_BATCH");
    const seen = new Set<string>();
    const members = input.members
      .map((member) => {
        if (
          !member ||
          !validText(member.repositoryId) ||
          !validText(member.targetProject) ||
          !validText(member.targetBranch) ||
          !Number.isSafeInteger(member.policyRevision) ||
          member.policyRevision < 1 ||
          typeof member.approvalRequired !== "boolean" ||
          seen.has(member.repositoryId)
        )
          throw new Error("INVALID_DELIVERY_BATCH");
        let changeSummary: WorkspaceChangeSummary;
        try {
          changeSummary = normalizeWorkspaceChangeSummary(member.changeSummary);
        } catch {
          throw new Error("INVALID_DELIVERY_BATCH");
        }
        if (
          changeSummary.diffStat.filesChanged === 0 ||
          !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(changeSummary.baseCommit)
        )
          throw new Error("INVALID_DELIVERY_BATCH");
        seen.add(member.repositoryId);
        return {
          repositoryId: member.repositoryId,
          targetProject: member.targetProject,
          targetBranch: member.targetBranch,
          policyRevision: member.policyRevision,
          changeSummary,
          approvalRequired: member.approvalRequired,
        };
      })
      .sort((a, b) => (a.repositoryId < b.repositoryId ? -1 : a.repositoryId > b.repositoryId ? 1 : 0));
    const membersJson = JSON.stringify(members);
    this.db
      .prepare(
        "INSERT INTO workspace_delivery_batches(batch_id,work_item_id,work_attempt_id,subject_revision,members_json) VALUES(?,?,?,?,?) ON CONFLICT(work_attempt_id) DO NOTHING",
      )
      .run(randomUUID(), input.workItemId, input.workAttemptId, input.subjectRevision, membersJson);
    const stored = this.get(input.workAttemptId)!;
    if (
      stored.workItemId !== input.workItemId ||
      stored.subjectRevision !== input.subjectRevision ||
      JSON.stringify(stored.members) !== membersJson
    )
      throw new Error("DELIVERY_BATCH_CONFLICT");
    return stored;
  }
}
