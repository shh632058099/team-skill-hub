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
    const row = this.db
      .prepare("SELECT * FROM workspace_delivery_issue_sync WHERE batch_id=?")
      .get(batchId) as Record<string, unknown> | undefined;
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
      !/[\x00-\x1f\x7f]/.test(value);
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
        if (changeSummary.diffStat.filesChanged === 0 ||
            !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(changeSummary.baseCommit))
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
