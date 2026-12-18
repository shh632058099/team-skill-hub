import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GitLabIssueApiError, type GitLabIssueApi } from "./gitlab-issue-api.js";
import type { WorkAttemptRecord, WorkItemRecord, WorkStatus } from "./work-orchestration-store.js";

export interface GitLabIssuePublishResult {
  summary: string;
  verification?: Array<{ name: string; status: string; summary?: string }>;
  reviewOutcome?: string;
  workItemUrl?: string;
  mergeRequests?: string[];
}

export interface GitLabIssueOutboxRecord {
  eventId: string;
  eventKey: string;
  workItemId: string;
  projectId: number;
  issueIid: number;
  issueId: number;
  kind: "note" | "status";
  marker: string | null;
  body: string | null;
  label: string | null;
  status: "queued" | "processing" | "retryable" | "succeeded" | "failed";
  attempts: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

interface OutboxInput {
  eventKey: string;
  workItemId: string;
  projectId: number;
  issueIid: number;
  issueId: number;
  kind: "note" | "status";
  marker?: string;
  body?: string;
  label?: string;
}

type OutboxRow = Record<string, unknown>;

class GitLabIssuePublishOutbox {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS gitlab_issue_publish_outbox (
        event_id TEXT PRIMARY KEY,
        event_key TEXT NOT NULL UNIQUE,
        work_item_id TEXT NOT NULL,
        project_id INTEGER NOT NULL,
        issue_iid INTEGER NOT NULL,
        issue_id INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('note','status')),
        marker TEXT,
        body TEXT,
        label TEXT,
        status TEXT NOT NULL CHECK(status IN ('queued','processing','retryable','succeeded','failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_gitlab_issue_publish_outbox_status
        ON gitlab_issue_publish_outbox(status,updated_at,event_id);
    `);
    this.db
      .prepare("UPDATE gitlab_issue_publish_outbox SET status='retryable',updated_at=? WHERE status='processing'")
      .run(Date.now());
  }

  enqueue(input: OutboxInput, now: number): GitLabIssueOutboxRecord {
    this.db
      .prepare(
        `
      INSERT OR IGNORE INTO gitlab_issue_publish_outbox
        (event_id,event_key,work_item_id,project_id,issue_iid,issue_id,kind,marker,body,label,status,attempts,last_error,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,'queued',0,NULL,?,?)
    `,
      )
      .run(
        randomUUID(),
        input.eventKey,
        input.workItemId,
        input.projectId,
        input.issueIid,
        input.issueId,
        input.kind,
        input.marker ?? null,
        input.body ?? null,
        input.label ?? null,
        now,
        now,
      );
    const row = this.db.prepare("SELECT * FROM gitlab_issue_publish_outbox WHERE event_key=?").get(input.eventKey) as
      OutboxRow | undefined;
    if (!row) throw new Error("GITLAB_ISSUE_PUBLISH_OUTBOX_LOOKUP_FAILED");
    const record = this.fromRow(row);
    if (
      record.workItemId !== input.workItemId ||
      record.projectId !== input.projectId ||
      record.issueIid !== input.issueIid ||
      record.issueId !== input.issueId ||
      record.kind !== input.kind ||
      record.marker !== (input.marker ?? null) ||
      record.body !== (input.body ?? null) ||
      record.label !== (input.label ?? null)
    )
      throw new Error("GITLAB_ISSUE_PUBLISH_IDEMPOTENCY_CONFLICT");
    return record;
  }

  claim(eventId: string, now: number): GitLabIssueOutboxRecord | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT * FROM gitlab_issue_publish_outbox WHERE event_id=?").get(eventId) as
        OutboxRow | undefined;
      if (!row || !["queued", "retryable"].includes(String(row.status))) {
        this.db.exec("COMMIT");
        return null;
      }
      this.db
        .prepare(
          "UPDATE gitlab_issue_publish_outbox SET status='processing',attempts=attempts+1,updated_at=? WHERE event_id=?",
        )
        .run(now, eventId);
      this.db.exec("COMMIT");
      return this.fromRow({ ...row, status: "processing", attempts: Number(row.attempts) + 1, updated_at: now });
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  mark(eventId: string, status: GitLabIssueOutboxRecord["status"], error: string | null, now: number): void {
    this.db
      .prepare(
        "UPDATE gitlab_issue_publish_outbox SET status=?,last_error=?,updated_at=? WHERE event_id=? AND status='processing'",
      )
      .run(status, error?.slice(0, 2000) ?? null, now, eventId);
  }

  retry(eventId: string, now: number): GitLabIssueOutboxRecord | null {
    const changed = this.db
      .prepare(
        "UPDATE gitlab_issue_publish_outbox SET status='retryable',last_error=NULL,updated_at=? WHERE event_id=? AND status IN ('failed','retryable')",
      )
      .run(now, eventId);
    if (Number(changed.changes) !== 1) return null;
    const row = this.db.prepare("SELECT * FROM gitlab_issue_publish_outbox WHERE event_id=?").get(eventId) as
      OutboxRow | undefined;
    return row ? this.fromRow(row) : null;
  }

  list(limit = 100): GitLabIssueOutboxRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM gitlab_issue_publish_outbox ORDER BY created_at DESC,event_id DESC LIMIT ?")
        .all(limit) as OutboxRow[]
    ).map((row) => this.fromRow(row));
  }

  getStats(): { queued: number; processing: number; retrying: number; succeeded: number; failed: number } {
    const rows = this.db
      .prepare("SELECT status,COUNT(*) AS count FROM gitlab_issue_publish_outbox GROUP BY status")
      .all() as Array<{ status: string; count: number }>;
    const counts = new Map(rows.map((row) => [row.status, Number(row.count)]));
    return {
      queued: counts.get("queued") ?? 0,
      processing: counts.get("processing") ?? 0,
      retrying: counts.get("retryable") ?? 0,
      succeeded: counts.get("succeeded") ?? 0,
      failed: counts.get("failed") ?? 0,
    };
  }

  close(): void {
    this.db.close();
  }

  private fromRow(row: OutboxRow): GitLabIssueOutboxRecord {
    return {
      eventId: String(row.event_id),
      eventKey: String(row.event_key),
      workItemId: String(row.work_item_id),
      projectId: Number(row.project_id),
      issueIid: Number(row.issue_iid),
      issueId: Number(row.issue_id),
      kind: String(row.kind) as GitLabIssueOutboxRecord["kind"],
      marker: row.marker == null ? null : String(row.marker),
      body: row.body == null ? null : String(row.body),
      label: row.label == null ? null : String(row.label),
      status: String(row.status) as GitLabIssueOutboxRecord["status"],
      attempts: Number(row.attempts),
      lastError: row.last_error == null ? null : String(row.last_error),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }
}

const STATUS_LABEL: Record<WorkStatus, string> = {
  queued: "skillhub-queued",
  running: "skillhub-running",
  blocked: "skillhub-blocked",
  waiting_review: "skillhub-review",
  rework: "skillhub-running",
  completed: "skillhub-completed",
  failed: "skillhub-failed",
  cancelled: "skillhub-cancelled",
};
const MANAGED_STATUS_LABELS = new Set(Object.values(STATUS_LABEL));

function issueCoordinates(
  work: WorkItemRecord,
  api: GitLabIssueApi,
): { projectId: number; issueIid: number; issueId: number } {
  if (!work.sourceScope || !work.sourceRef || !work.sourceUrl || work.sourceType !== "gitlab_issue") {
    throw new Error("GITLAB_ISSUE_PUBLISH_SOURCE_MISMATCH");
  }
  const scope = /^(.+)\/(\d+)$/.exec(work.sourceScope);
  let sourceUrl: URL;
  try {
    sourceUrl = new URL(work.sourceUrl);
  } catch {
    throw new Error("GITLAB_ISSUE_PUBLISH_SOURCE_MISMATCH");
  }
  const issueMatch = /\/issues\/(\d+)\/?$/.exec(sourceUrl.pathname);
  const projectId = Number(scope?.[2]);
  const issueIid = Number(issueMatch?.[1]);
  if (
    !scope ||
    scope[1] !== api.origin ||
    // GitLab webhook URLs may use a browser-facing host alias (for example,
    // localhost) while the configured API origin is the canonical service host.
    // The URL is only used to extract the Issue IID; all API requests use the
    // trusted origin from sourceScope/configuration above.
    !Number.isSafeInteger(projectId) ||
    projectId <= 0 ||
    !Number.isSafeInteger(issueIid) ||
    issueIid <= 0 ||
    !/^\d+$/.test(work.sourceRef)
  )
    throw new Error("GITLAB_ISSUE_PUBLISH_SOURCE_MISMATCH");
  return { projectId, issueIid, issueId: Number(work.sourceRef) };
}

function eventMarker(eventKey: string): string {
  return `<!-- skillhub:event:${createHash("sha256").update(eventKey).digest("hex")} -->`;
}

function formatResult(work: WorkItemRecord, result: GitLabIssuePublishResult): string {
  const lines = [
    "## SkillHub execution result",
    "",
    `- WorkItem: \`${work.workItemId}\``,
    `- State: **${work.status}**`,
    ...(result.workItemUrl ? [`- WorkItem details: ${result.workItemUrl}`] : []),
    "",
    result.summary,
  ];
  if (result.verification?.length) {
    lines.push(
      "",
      "### Verification",
      ...result.verification.map(
        (item) => `- ${item.name}: **${item.status}**${item.summary ? ` — ${item.summary}` : ""}`,
      ),
    );
  }
  if (result.reviewOutcome) lines.push("", `### Review`, result.reviewOutcome);
  if (result.mergeRequests?.length)
    lines.push("", "### Merge Requests", ...result.mergeRequests.map((url) => `- ${url}`));
  return lines.join("\n");
}

export class GitLabIssuePublisher {
  private readonly outbox: GitLabIssuePublishOutbox;

  constructor(
    private readonly api: GitLabIssueApi,
    outboxFile: string,
  ) {
    this.outbox = new GitLabIssuePublishOutbox(outboxFile);
  }

  async publishStarted(work: WorkItemRecord, attempt: WorkAttemptRecord): Promise<void> {
    const eventKey = `started:${work.workItemId}:${attempt.workAttemptId}`;
    await this.publishNote(
      work,
      eventKey,
      `## SkillHub execution started\n\nWorkItem \`${work.workItemId}\` attempt ${attempt.sequence} has started.`,
    );
    await this.publishStatus(work, "running");
  }

  async publishStatus(work: WorkItemRecord, status: WorkStatus): Promise<void> {
    const label = STATUS_LABEL[status];
    const eventKey = `status:${work.workItemId}:${work.stateRevision}:${status}`;
    const coordinates = issueCoordinates(work, this.api);
    const event = this.outbox.enqueue(
      { ...coordinates, eventKey, workItemId: work.workItemId, kind: "status", label },
      Date.now(),
    );
    await this.deliver(event);
  }

  async publishResult(work: WorkItemRecord, result: GitLabIssuePublishResult): Promise<void> {
    const note = formatResult(work, result);
    const eventKey = `result:${work.workItemId}:${work.stateRevision}:${createHash("sha256").update(note).digest("hex")}`;
    await this.publishNote(work, eventKey, note);
    await this.publishStatus(work, work.status);
  }

  listOutbox(limit = 100): GitLabIssueOutboxRecord[] {
    return this.outbox.list(limit);
  }

  getOutboxStats(): { queued: number; processing: number; retrying: number; succeeded: number; failed: number } {
    return this.outbox.getStats();
  }

  async retryOutboxEvent(eventId: string): Promise<boolean> {
    const event = this.outbox.retry(eventId, Date.now());
    if (!event) return false;
    await this.deliver(event);
    return true;
  }
  close(): void {
    this.outbox.close();
  }

  private async publishNote(work: WorkItemRecord, eventKey: string, body: string): Promise<void> {
    const coordinates = issueCoordinates(work, this.api);
    const marker = eventMarker(eventKey);
    const event = this.outbox.enqueue(
      { ...coordinates, eventKey, workItemId: work.workItemId, kind: "note", marker, body },
      Date.now(),
    );
    await this.deliver(event);
  }

  private async deliver(event: GitLabIssueOutboxRecord): Promise<void> {
    if (event.status === "succeeded") return;
    const claimed = this.outbox.claim(event.eventId, Date.now());
    if (!claimed) return;
    try {
      const issue = await this.api.getIssue(claimed.projectId, claimed.issueIid);
      if (issue.project_id !== claimed.projectId || issue.id !== claimed.issueId || issue.iid !== claimed.issueIid) {
        throw new GitLabIssueApiError(
          "permanent",
          null,
          "GitLab Issue identity does not match the configured WorkItem source",
        );
      }
      if (claimed.kind === "note") {
        const notes = await this.api.listNotes(claimed.projectId, claimed.issueIid);
        if (!notes.some((note) => note.body.includes(claimed.marker!))) {
          await this.api.createNote(claimed.projectId, claimed.issueIid, `${claimed.body}\n\n${claimed.marker}`);
        }
      } else {
        // Keep the configured trigger label (commonly skillhub-run) and any other
        // non-status labels; only replace labels owned by the lifecycle publisher.
        const current = issue.labels.filter((label) => !MANAGED_STATUS_LABELS.has(label));
        const next = [...current, claimed.label!];
        if (next.length !== issue.labels.length || next.some((label) => !issue.labels.includes(label))) {
          await this.api.updateLabels(claimed.projectId, claimed.issueIid, next);
        }
      }
      this.outbox.mark(claimed.eventId, "succeeded", null, Date.now());
    } catch (error) {
      const retryable = error instanceof GitLabIssueApiError ? error.kind === "retryable" : true;
      this.outbox.mark(
        claimed.eventId,
        retryable ? "retryable" : "failed",
        error instanceof Error ? error.message : "unknown error",
        Date.now(),
      );
      throw error;
    }
  }
}
