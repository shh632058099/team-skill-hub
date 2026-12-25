import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { WorkerRegistration, WorkerStatus } from "./worker-registry.js";
import type { SshTargetCapabilitySummary } from "./ssh-target-config.js";

type Row = {
  id: string;
  capabilities_json: string;
  status: WorkerStatus;
  last_seen_at?: number | null;
  last_expert_id?: string | null;
  target_capabilities_json?: string | null;
  supported_backend?: string | null;
  supported_runtime_profiles_json?: string | null;
};

export class PersistentWorkerRegistry {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS expert_workers (
        id TEXT PRIMARY KEY,
        capabilities_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending','active','revoked')),
        credential_hash TEXT,
        last_seen_at INTEGER,
        last_expert_id TEXT
      );
    `);
    const columns = this.db.prepare("PRAGMA table_info(expert_workers)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "last_seen_at")) {
      this.db.exec("ALTER TABLE expert_workers ADD COLUMN last_seen_at INTEGER");
    }
    if (!columns.some((column) => column.name === "last_expert_id")) {
      this.db.exec("ALTER TABLE expert_workers ADD COLUMN last_expert_id TEXT");
    }
    if (!columns.some((column) => column.name === "target_capabilities_json")) {
      this.db.exec("ALTER TABLE expert_workers ADD COLUMN target_capabilities_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!columns.some((column) => column.name === "supported_backend")) {
      this.db.exec("ALTER TABLE expert_workers ADD COLUMN supported_backend TEXT");
    }
    if (!columns.some((column) => column.name === "supported_runtime_profiles_json")) {
      this.db.exec("ALTER TABLE expert_workers ADD COLUMN supported_runtime_profiles_json TEXT");
    }
  }

  enroll(id: string, capabilities: string[]): WorkerRegistration {
    if (!id.trim() || capabilities.length === 0 || capabilities.some((capability) => !capability.trim())) {
      throw new Error("INVALID_WORKER");
    }
    if (this.db.prepare("SELECT 1 FROM expert_workers WHERE id=?").get(id)) {
      throw new Error("WORKER_ALREADY_EXISTS");
    }
    const unique = [...new Set(capabilities)];
    this.db
      .prepare("INSERT INTO expert_workers(id,capabilities_json,status) VALUES(?,?,'pending')")
      .run(id, JSON.stringify(unique));
    return { id, capabilities: unique, status: "pending" };
  }

  approve(id: string): void {
    const worker = this.get(id);
    if (worker.status === "revoked") throw new Error("WORKER_REVOKED");
    this.db.prepare("UPDATE expert_workers SET status='active' WHERE id=?").run(id);
  }

  revoke(id: string): void {
    this.get(id);
    this.db.prepare("UPDATE expert_workers SET status='revoked' WHERE id=?").run(id);
  }

  delete(id: string): void {
    const worker = this.get(id);
    if (worker.status === "active") throw new Error("WORKER_ACTIVE");
    const result = this.db.prepare("DELETE FROM expert_workers WHERE id=?").run(id);
    if (result.changes === 0) throw new Error("WORKER_NOT_FOUND");
  }

  list(now = Date.now(), heartbeatTimeoutMs = 45_000): WorkerRegistration[] {
    const rows = this.db.prepare("SELECT id FROM expert_workers ORDER BY id").all() as Array<{ id: string }>;
    return rows.map((row) => this.get(row.id, now, heartbeatTimeoutMs));
  }

  get(id: string, now = Date.now(), heartbeatTimeoutMs = 45_000): WorkerRegistration {
    if (!Number.isFinite(now) || !Number.isFinite(heartbeatTimeoutMs) || heartbeatTimeoutMs <= 0) {
      throw new Error("INVALID_WORKER_PRESENCE_WINDOW");
    }
    const row = this.db
      .prepare(
        "SELECT id,capabilities_json,status,last_seen_at,last_expert_id,target_capabilities_json,supported_backend,supported_runtime_profiles_json FROM expert_workers WHERE id=?",
      )
      .get(id) as Row | undefined;
    if (!row) throw new Error("WORKER_NOT_FOUND");
    const capabilities = JSON.parse(row.capabilities_json) as unknown;
    if (!Array.isArray(capabilities) || capabilities.some((value) => typeof value !== "string")) {
      throw new Error("WORKER_RECORD_INVALID");
    }
    const targetCapabilities = row.target_capabilities_json
      ? (JSON.parse(row.target_capabilities_json) as SshTargetCapabilitySummary[])
      : [];
    const parsedProfiles = row.supported_runtime_profiles_json
      ? (JSON.parse(row.supported_runtime_profiles_json) as unknown)
      : [];
    const supportedRuntimeProfiles = Array.isArray(parsedProfiles)
      ? parsedProfiles.filter((value): value is string => typeof value === "string")
      : [];
    const lastSeenAt = row.last_seen_at == null ? null : Number(row.last_seen_at);
    const connectionStatus =
      lastSeenAt == null ? "not_connected" : now - lastSeenAt <= heartbeatTimeoutMs ? "online" : "heartbeat_lost";
    return {
      id: row.id,
      capabilities,
      status: row.status,
      connectionStatus,
      lastSeenAt,
      ...(row.last_expert_id ? { lastExpertId: String(row.last_expert_id) } : {}),
      ...(targetCapabilities.length > 0 ? { targetCapabilities } : {}),
      ...(row.supported_backend ? { supportedBackend: String(row.supported_backend) } : {}),
      ...(supportedRuntimeProfiles.length > 0 ? { supportedRuntimeProfiles } : {}),
    };
  }

  syncTargetCapabilities(id: string, targets: SshTargetCapabilitySummary[], now = Date.now()): void {
    const worker = this.get(id);
    if (worker.status !== "active") throw new Error("WORKER_NOT_ACTIVE");
    const sanitized: SshTargetCapabilitySummary[] = targets.map((t) => ({
      targetRef: t.targetRef,
      targetConfigRevision: t.targetConfigRevision,
      status: t.status,
      clis: [...new Set(t.clis)].sort(),
      stages: t.stages.map((s) => ({
        id: s.id,
        evidenceType: s.evidenceType,
        timeoutMs: s.timeoutMs,
        ...(s.method ? { method: { framework: s.method.framework } } : {}),
      })),
      updatedAt: t.updatedAt ?? now,
      ...(t.errorCode ? { errorCode: t.errorCode } : {}),
      ...(t.blockedReason ? { blockedReason: t.blockedReason } : {}),
    }));
    const seen = new Set<string>();
    for (const t of sanitized) {
      if (seen.has(t.targetRef)) throw new Error(`TARGET_REF_DUPLICATE: ${t.targetRef}`);
      seen.add(t.targetRef);
    }
    this.db
      .prepare("UPDATE expert_workers SET target_capabilities_json=?, last_seen_at=? WHERE id=? AND status='active'")
      .run(JSON.stringify(sanitized), Math.trunc(now), id);
  }

  recordWorkerRuntimeCapabilities(id: string, backend?: string, runtimeProfiles?: string[]): void {
    const normalizedBackend = backend === "claude" || backend === "codex" ? backend : null;
    const normalizedProfiles =
      runtimeProfiles && runtimeProfiles.length > 0
        ? [...new Set(runtimeProfiles.map((p) => p.trim()).filter(Boolean))].sort()
        : null;
    if (!normalizedBackend && !normalizedProfiles) return;
    this.db
      .prepare(
        "UPDATE expert_workers SET supported_backend=COALESCE(?,supported_backend), supported_runtime_profiles_json=COALESCE(?,supported_runtime_profiles_json) WHERE id=? AND status='active'",
      )
      .run(normalizedBackend, normalizedProfiles ? JSON.stringify(normalizedProfiles) : null, id);
  }

  findTargetOwner(
    targetRef: string,
    now = Date.now(),
    heartbeatTimeoutMs = 45_000,
  ):
    | {
        status: "ready";
        workerId: string;
        target: SshTargetCapabilitySummary;
        connectionStatus: string;
        workerBackend?: string | null;
        supportedRuntimeProfiles?: string[];
      }
    | { status: "conflict"; workerIds: string[] }
    | { status: "not_synced" }
    | { status: "offline"; workerId: string; target: SshTargetCapabilitySummary }
    | { status: "unreachable"; workerId: string; target: SshTargetCapabilitySummary } {
    const workers = this.list(now, heartbeatTimeoutMs).filter((w) => w.status === "active");
    const owners: Array<{ worker: WorkerRegistration; target: SshTargetCapabilitySummary }> = [];
    for (const worker of workers) {
      const target = (worker.targetCapabilities ?? []).find((t) => t.targetRef === targetRef);
      if (target) owners.push({ worker, target });
    }
    if (owners.length === 0) return { status: "not_synced" };
    if (owners.length > 1) return { status: "conflict", workerIds: owners.map((o) => o.worker.id) };
    const { worker, target } = owners[0]!;
    if (worker.connectionStatus !== "online") {
      return { status: "offline", workerId: worker.id, target };
    }
    if (target.status !== "ready") {
      return { status: "unreachable", workerId: worker.id, target };
    }
    return {
      status: "ready",
      workerId: worker.id,
      target,
      connectionStatus: worker.connectionStatus,
      workerBackend: worker.supportedBackend ?? null,
      supportedRuntimeProfiles: worker.supportedRuntimeProfiles ?? [],
    };
  }

  recordHeartbeat(id: string, now = Date.now(), expertId?: string): void {
    if (!Number.isFinite(now) || now < 0) throw new Error("INVALID_WORKER_HEARTBEAT_TIME");
    const result = this.db
      .prepare(
        "UPDATE expert_workers SET last_seen_at=?,last_expert_id=COALESCE(?,last_expert_id) WHERE id=? AND status='active'",
      )
      .run(Math.trunc(now), expertId?.trim() || null, id);
    if (result.changes === 0) {
      const worker = this.get(id);
      if (worker.status !== "active") throw new Error("WORKER_NOT_ACTIVE");
    }
  }

  isAuthorized(id: string, capability: string): boolean {
    try {
      const worker = this.get(id);
      return worker.status === "active" && worker.capabilities.includes(capability);
    } catch (error) {
      if (error instanceof Error && error.message === "WORKER_NOT_FOUND") return false;
      throw error;
    }
  }

  bootstrapRegister(
    id: string,
    capabilities: string[],
    proposedCredential: string,
    autoApprove: boolean,
    allowedCapabilities: readonly string[],
  ): { worker: WorkerRegistration; credential?: string } {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id) ||
      capabilities.length === 0 ||
      capabilities.length > 100 ||
      capabilities.some((capability) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(capability)) ||
      !/^ewc_[A-Za-z0-9_-]{43}$/.test(proposedCredential)
    ) {
      throw new Error("INVALID_WORKER");
    }
    const unique = [...new Set(capabilities)];
    if (unique.length !== capabilities.length) throw new Error("INVALID_WORKER");
    if (allowedCapabilities.length > 0 && unique.some((capability) => !allowedCapabilities.includes(capability))) {
      throw new Error("WORKER_CAPABILITY_NOT_ALLOWED");
    }

    const existing = this.db
      .prepare("SELECT id,capabilities_json,status,credential_hash FROM expert_workers WHERE id=?")
      .get(id) as (Row & { credential_hash: string | null }) | undefined;

    if (!existing) {
      const status: WorkerStatus = autoApprove ? "active" : "pending";
      this.db
        .prepare("INSERT INTO expert_workers(id,capabilities_json,status) VALUES(?,?,?)")
        .run(id, JSON.stringify(unique), status);
      const worker = { id, capabilities: unique, status };
      return status === "active"
        ? { worker, credential: this.storeProposedCredential(id, proposedCredential) }
        : { worker };
    }

    const stored = JSON.parse(existing.capabilities_json) as unknown;
    if (
      !Array.isArray(stored) ||
      stored.length !== unique.length ||
      unique.some((capability) => !stored.includes(capability))
    ) {
      throw new Error("WORKER_CONFIGURATION_MISMATCH");
    }
    if (existing.status === "revoked") throw new Error("WORKER_REVOKED");
    const worker = { id: existing.id, capabilities: unique, status: existing.status };
    if (existing.status !== "active") return { worker };

    const proposedHash = this.hashCredential(proposedCredential);
    if (existing.credential_hash) {
      if (existing.credential_hash !== proposedHash) throw new Error("WORKER_CREDENTIAL_ALREADY_ISSUED");
      return { worker, credential: proposedCredential };
    }
    return { worker, credential: this.storeProposedCredential(id, proposedCredential) };
  }

  private storeProposedCredential(id: string, token: string): string {
    const digest = this.hashCredential(token);
    const result = this.db
      .prepare("UPDATE expert_workers SET credential_hash=? WHERE id=? AND status='active' AND credential_hash IS NULL")
      .run(digest, id);
    if (result.changes === 0) {
      if (this.authenticate(id, token)) return token;
      throw new Error("WORKER_CREDENTIAL_ALREADY_ISSUED");
    }
    if (!this.authenticate(id, token)) throw new Error("WORKER_CREDENTIAL_ISSUE_FAILED");
    return token;
  }
  issueCredential(id: string): string {
    const worker = this.get(id);
    if (worker.status !== "active") throw new Error("WORKER_NOT_ACTIVE");
    const token = `ewc_${randomBytes(32).toString("base64url")}`;
    const digest = this.hashCredential(token);
    this.db.prepare("UPDATE expert_workers SET credential_hash=? WHERE id=?").run(digest, id);
    return token;
  }
  authenticate(id: string, token: string): boolean {
    if (!id.trim() || !token.trim()) return false;
    const row = this.db.prepare("SELECT status,credential_hash FROM expert_workers WHERE id=?").get(id) as
      { status: WorkerStatus; credential_hash: string | null } | undefined;
    if (!row || row.status !== "active" || !row.credential_hash) return false;
    const supplied = Buffer.from(this.hashCredential(token), "hex");
    const expected = Buffer.from(row.credential_hash, "hex");
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }

  private hashCredential(token: string): string {
    return createHash("sha256").update(token, "utf8").digest("hex");
  }

  close(): void {
    this.db.close();
  }
}

export function createWorkerAvailabilityProbe(
  dbPath: string,
  heartbeatTimeoutMs = 45_000,
): (workerId: string, now: number) => boolean {
  if (!dbPath.trim() || !Number.isFinite(heartbeatTimeoutMs) || heartbeatTimeoutMs <= 0) {
    throw new Error("INVALID_WORKER_PRESENCE_WINDOW");
  }
  return (workerId: string, now: number): boolean => {
    const registry = new PersistentWorkerRegistry(dbPath);
    try {
      const worker = registry.get(workerId, now, heartbeatTimeoutMs);
      return worker.status === "active" && worker.connectionStatus === "online";
    } catch (error) {
      if (error instanceof Error && error.message === "WORKER_NOT_FOUND") return false;
      throw error;
    } finally {
      registry.close();
    }
  };
}
