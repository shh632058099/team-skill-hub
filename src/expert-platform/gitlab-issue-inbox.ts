import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface GitLabIssueInboxEventInput {
  fingerprint: string;
  instanceUrl: string;
  projectId: number;
  issueId: number;
  issueIid: number;
  action: string;
  updatedAt: string;
  payload: unknown;
}

export interface GitLabIssueInboxEvent extends GitLabIssueInboxEventInput {
  eventId: string;
  status: "queued" | "processing" | "retryable" | "succeeded" | "failed";
  attempts: number;
  receivedAt: number;
  nextAttemptAt: number;
  lastError: string | null;
}

export interface InboxEnqueueResult {
  inserted: boolean;
  eventId: string;
}

export class GitLabIssueInbox {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS gitlab_issue_webhook_inbox (
        event_id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL UNIQUE,
        instance_url TEXT NOT NULL,
        project_id INTEGER NOT NULL,
        issue_id INTEGER NOT NULL,
        issue_iid INTEGER NOT NULL,
        action TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('queued','processing','retryable','succeeded','failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        received_at INTEGER NOT NULL,
        next_attempt_at INTEGER NOT NULL,
        last_error TEXT,
        processed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_gitlab_issue_inbox_ready
        ON gitlab_issue_webhook_inbox(status,next_attempt_at,received_at);
      CREATE INDEX IF NOT EXISTS idx_gitlab_issue_inbox_issue
        ON gitlab_issue_webhook_inbox(instance_url,project_id,issue_id,received_at DESC);
    `);
    // A process restart makes any in-flight delivery eligible for retry.
    this.db
      .prepare("UPDATE gitlab_issue_webhook_inbox SET status='retryable', next_attempt_at=0 WHERE status='processing'")
      .run();
  }

  enqueue(event: GitLabIssueInboxEventInput, receivedAt: number): InboxEnqueueResult {
    const eventId = randomUUID();
    const result = this.db
      .prepare(
        `
      INSERT OR IGNORE INTO gitlab_issue_webhook_inbox (
        event_id,fingerprint,instance_url,project_id,issue_id,issue_iid,action,updated_at,payload_json,status,attempts,received_at,next_attempt_at
      ) VALUES (?,?,?,?,?,?,?,?,?,'queued',0,?,?)
    `,
      )
      .run(
        eventId,
        event.fingerprint,
        event.instanceUrl,
        event.projectId,
        event.issueId,
        event.issueIid,
        event.action,
        event.updatedAt,
        JSON.stringify(event.payload),
        receivedAt,
        receivedAt,
      );
    if (Number(result.changes) > 0) return { inserted: true, eventId };
    const existing = this.db
      .prepare("SELECT event_id FROM gitlab_issue_webhook_inbox WHERE fingerprint=?")
      .get(event.fingerprint) as { event_id: string } | undefined;
    if (!existing) throw new Error("GITLAB_ISSUE_INBOX_DEDUPE_LOOKUP_FAILED");
    return { inserted: false, eventId: existing.event_id };
  }

  claimNext(now: number): GitLabIssueInboxEvent | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          `
        SELECT * FROM gitlab_issue_webhook_inbox
        WHERE status IN ('queued','retryable') AND next_attempt_at<=?
        ORDER BY received_at,event_id LIMIT 1
      `,
        )
        .get(now) as Record<string, unknown> | undefined;
      if (!row) {
        this.db.exec("COMMIT");
        return null;
      }
      this.db
        .prepare(`UPDATE gitlab_issue_webhook_inbox SET status='processing',attempts=attempts+1 WHERE event_id=?`)
        .run(String(row.event_id));
      this.db.exec("COMMIT");
      return this.toEvent({ ...row, status: "processing", attempts: Number(row.attempts) + 1 });
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  markSucceeded(eventId: string, now: number): void {
    this.db
      .prepare(
        "UPDATE gitlab_issue_webhook_inbox SET status='succeeded',processed_at=?,last_error=NULL WHERE event_id=? AND status='processing'",
      )
      .run(now, eventId);
  }

  markRetryable(eventId: string, error: string, retryAt: number, now: number): void {
    this.db
      .prepare(
        "UPDATE gitlab_issue_webhook_inbox SET status='retryable',last_error=?,next_attempt_at=?,processed_at=? WHERE event_id=? AND status='processing'",
      )
      .run(error.slice(0, 2000), retryAt, now, eventId);
  }

  markFailed(eventId: string, error: string, now: number): void {
    this.db
      .prepare(
        "UPDATE gitlab_issue_webhook_inbox SET status='failed',last_error=?,processed_at=? WHERE event_id=? AND status='processing'",
      )
      .run(error.slice(0, 2000), now, eventId);
  }

  markIgnored(eventId: string, reason: string, now: number): void {
    this.db
      .prepare(
        "UPDATE gitlab_issue_webhook_inbox SET status='succeeded',last_error=?,processed_at=? WHERE event_id=? AND status='processing'",
      )
      .run(`ignored:${reason}`.slice(0, 2000), now, eventId);
  }

  getStats(): {
    received: number;
    queued: number;
    processing: number;
    retrying: number;
    succeeded: number;
    ignored: number;
    failed: number;
  } {
    const rows = this.db
      .prepare("SELECT status,COUNT(*) AS count FROM gitlab_issue_webhook_inbox GROUP BY status")
      .all() as Array<{ status: string; count: number }>;
    const counts = new Map(rows.map((row) => [row.status, Number(row.count)]));
    const ignored = Number(
      this.db
        .prepare(
          "SELECT COUNT(*) AS count FROM gitlab_issue_webhook_inbox WHERE status='succeeded' AND last_error LIKE 'ignored:%'",
        )
        .get()?.count ?? 0,
    );
    return {
      received: rows.reduce((sum, row) => sum + Number(row.count), 0),
      queued: counts.get("queued") ?? 0,
      processing: counts.get("processing") ?? 0,
      retrying: counts.get("retryable") ?? 0,
      succeeded: (counts.get("succeeded") ?? 0) - ignored,
      ignored,
      failed: counts.get("failed") ?? 0,
    };
  }

  listRecent(limit = 100): Array<Omit<GitLabIssueInboxEvent, "payload" | "fingerprint">> {
    const bounded = Math.max(1, Math.min(Math.trunc(limit), 500));
    const rows = this.db
      .prepare(
        `
      SELECT event_id,instance_url,project_id,issue_id,issue_iid,action,updated_at,status,attempts,received_at,next_attempt_at,last_error
      FROM gitlab_issue_webhook_inbox ORDER BY received_at DESC,event_id DESC LIMIT ?
    `,
      )
      .all(bounded) as Record<string, unknown>[];
    return rows.map((row) => ({
      eventId: String(row.event_id),
      instanceUrl: String(row.instance_url),
      projectId: Number(row.project_id),
      issueId: Number(row.issue_id),
      issueIid: Number(row.issue_iid),
      action: String(row.action),
      updatedAt: String(row.updated_at),
      status: String(row.status) as GitLabIssueInboxEvent["status"],
      attempts: Number(row.attempts),
      receivedAt: Number(row.received_at),
      nextAttemptAt: Number(row.next_attempt_at),
      lastError: row.last_error === null ? null : String(row.last_error),
    }));
  }

  close(): void {
    this.db.close();
  }

  private toEvent(row: Record<string, unknown>): GitLabIssueInboxEvent {
    return {
      eventId: String(row.event_id),
      fingerprint: String(row.fingerprint),
      instanceUrl: String(row.instance_url),
      projectId: Number(row.project_id),
      issueId: Number(row.issue_id),
      issueIid: Number(row.issue_iid),
      action: String(row.action),
      updatedAt: String(row.updated_at),
      payload: JSON.parse(String(row.payload_json)) as unknown,
      status: String(row.status) as GitLabIssueInboxEvent["status"],
      attempts: Number(row.attempts),
      receivedAt: Number(row.received_at),
      nextAttemptAt: Number(row.next_attempt_at),
      lastError: row.last_error === null ? null : String(row.last_error),
    };
  }
}
