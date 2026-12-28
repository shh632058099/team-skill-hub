import type { DatabaseSync } from "node:sqlite";

export interface WorkspacePhysicalLeaseRecord {
  physicalWorkspaceId: string;
  workItemId: string;
  workerId: string;
  fencing: number;
  leaseUntil: number;
}

function validateNonEmptyId(value: string): boolean {
  return typeof value === "string" && value.length > 0 && !/[\x00-\x1f\x7f]/.test(value);
}

/**
 * Shared physical workspace lease store (spec §3.2).
 * Supports canonical physical identity aliases across SSH/Docker backends,
 * monotonic fencing tokens across releases/recoveries, safe release, and
 * dead-process-confirmed recovery takeover.
 */
export class WorkspacePhysicalLeaseStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS workspace_physical_leases (
      physical_workspace_id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL,
      worker_id TEXT NOT NULL,
      fencing INTEGER NOT NULL,
      lease_until INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_physical_lease_fences (
      physical_workspace_id TEXT PRIMARY KEY,
      last_fencing INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_physical_lease_aliases (
      alias_key TEXT PRIMARY KEY,
      physical_workspace_id TEXT NOT NULL
    );`);
  }

  registerAlias(aliasKey: string, physicalWorkspaceId: string): void {
    if (!validateNonEmptyId(aliasKey) || !validateNonEmptyId(physicalWorkspaceId)) {
      throw new Error("INVALID_WORKSPACE_LEASE");
    }
    const existing = this.db
      .prepare("SELECT physical_workspace_id FROM workspace_physical_lease_aliases WHERE alias_key=?")
      .get(aliasKey) as { physical_workspace_id: string } | undefined;
    if (existing && existing.physical_workspace_id !== physicalWorkspaceId) {
      throw new Error("WORKSPACE_LEASE_ALIAS_CONFLICT");
    }
    this.db
      .prepare(
        `INSERT INTO workspace_physical_lease_aliases(alias_key, physical_workspace_id)
         VALUES(?, ?) ON CONFLICT(alias_key) DO NOTHING`,
      )
      .run(aliasKey, physicalWorkspaceId);
  }

  resolvePhysicalWorkspaceId(idOrAlias: string): string {
    if (!validateNonEmptyId(idOrAlias)) throw new Error("INVALID_WORKSPACE_LEASE");
    const row = this.db
      .prepare("SELECT physical_workspace_id FROM workspace_physical_lease_aliases WHERE alias_key=?")
      .get(idOrAlias) as { physical_workspace_id: string } | undefined;
    return row ? String(row.physical_workspace_id) : idOrAlias;
  }

  get(idOrAlias: string): WorkspacePhysicalLeaseRecord | null {
    const physicalWorkspaceId = this.resolvePhysicalWorkspaceId(idOrAlias);
    const row = this.db
      .prepare("SELECT * FROM workspace_physical_leases WHERE physical_workspace_id=?")
      .get(physicalWorkspaceId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      physicalWorkspaceId: String(row.physical_workspace_id),
      workItemId: String(row.work_item_id),
      workerId: String(row.worker_id),
      fencing: Number(row.fencing),
      leaseUntil: Number(row.lease_until),
    };
  }

  assertHeld(input: {
    physicalWorkspaceId: string;
    workItemId: string;
    workerId: string;
    fencing: number;
    now: number;
  }): WorkspacePhysicalLeaseRecord {
    if (
      !validateNonEmptyId(input.physicalWorkspaceId) ||
      !validateNonEmptyId(input.workItemId) ||
      !validateNonEmptyId(input.workerId) ||
      !Number.isSafeInteger(input.fencing) ||
      input.fencing < 1 ||
      !Number.isSafeInteger(input.now) ||
      input.now < 0
    ) {
      throw new Error("INVALID_WORKSPACE_LEASE");
    }
    const physicalWorkspaceId = this.resolvePhysicalWorkspaceId(input.physicalWorkspaceId);
    const current = this.get(physicalWorkspaceId);
    if (
      !current ||
      current.workItemId !== input.workItemId ||
      current.workerId !== input.workerId ||
      current.fencing !== input.fencing ||
      current.leaseUntil <= input.now
    ) {
      throw new Error("WORKSPACE_LEASE_STALE");
    }
    return current;
  }

  renew(input: {
    physicalWorkspaceId: string;
    workItemId: string;
    workerId: string;
    fencing: number;
    now: number;
    durationMs: number;
  }): { fencing: number; leaseUntil: number } {
    if (
      !validateNonEmptyId(input.physicalWorkspaceId) ||
      !validateNonEmptyId(input.workItemId) ||
      !validateNonEmptyId(input.workerId) ||
      !Number.isSafeInteger(input.fencing) ||
      input.fencing < 1 ||
      !Number.isSafeInteger(input.now) ||
      input.now < 0 ||
      !Number.isSafeInteger(input.durationMs) ||
      input.durationMs < 1 ||
      !Number.isSafeInteger(input.now + input.durationMs)
    ) {
      throw new Error("INVALID_WORKSPACE_LEASE");
    }
    const physicalWorkspaceId = this.resolvePhysicalWorkspaceId(input.physicalWorkspaceId);
    const leaseUntil = input.now + input.durationMs;
    const result = this.db
      .prepare(
        `UPDATE workspace_physical_leases SET lease_until=MAX(lease_until,?)
         WHERE physical_workspace_id=? AND work_item_id=? AND worker_id=? AND fencing=? AND lease_until>?`,
      )
      .run(leaseUntil, physicalWorkspaceId, input.workItemId, input.workerId, input.fencing, input.now);
    if (result.changes !== 1) throw new Error("WORKSPACE_LEASE_STALE");
    const row = this.db
      .prepare("SELECT lease_until FROM workspace_physical_leases WHERE physical_workspace_id=?")
      .get(physicalWorkspaceId) as { lease_until: number };
    return { fencing: input.fencing, leaseUntil: Number(row.lease_until) };
  }

  acquire(input: {
    physicalWorkspaceId: string;
    workItemId: string;
    workerId: string;
    now: number;
    durationMs: number;
  }): { fencing: number; leaseUntil: number } {
    if (
      !validateNonEmptyId(input.physicalWorkspaceId) ||
      !validateNonEmptyId(input.workItemId) ||
      !validateNonEmptyId(input.workerId) ||
      !Number.isSafeInteger(input.now) ||
      input.now < 0 ||
      !Number.isSafeInteger(input.durationMs) ||
      input.durationMs < 1 ||
      !Number.isSafeInteger(input.now + input.durationMs)
    ) {
      throw new Error("INVALID_WORKSPACE_LEASE");
    }
    const physicalWorkspaceId = this.resolvePhysicalWorkspaceId(input.physicalWorkspaceId);
    const leaseUntil = input.now + input.durationMs;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT fencing, lease_until FROM workspace_physical_leases WHERE physical_workspace_id=?")
        .get(physicalWorkspaceId) as { fencing: number; lease_until: number } | undefined;
      if (existing) {
        if (Number(existing.lease_until) <= input.now) {
          throw new Error("WORKSPACE_LEASE_RECOVERY_REQUIRED");
        }
        throw new Error("WORKSPACE_LEASE_BUSY");
      }
      const fenceRow = this.db
        .prepare("SELECT last_fencing FROM workspace_physical_lease_fences WHERE physical_workspace_id=?")
        .get(physicalWorkspaceId) as { last_fencing: number } | undefined;
      const nextFencing = (fenceRow ? Number(fenceRow.last_fencing) : 0) + 1;
      this.db
        .prepare(
          `INSERT INTO workspace_physical_leases(physical_workspace_id, work_item_id, worker_id, fencing, lease_until)
           VALUES(?, ?, ?, ?, ?)`,
        )
        .run(physicalWorkspaceId, input.workItemId, input.workerId, nextFencing, leaseUntil);
      this.db
        .prepare(
          `INSERT INTO workspace_physical_lease_fences(physical_workspace_id, last_fencing)
           VALUES(?, ?)
           ON CONFLICT(physical_workspace_id) DO UPDATE SET last_fencing=MAX(last_fencing, excluded.last_fencing)`,
        )
        .run(physicalWorkspaceId, nextFencing);
      this.db.exec("COMMIT");
      return { fencing: nextFencing, leaseUntil };
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Recover an expired lease ONLY after confirming the previous holder process has exited (spec §3.2).
   */
  recover(input: {
    physicalWorkspaceId: string;
    workItemId: string;
    workerId: string;
    now: number;
    durationMs: number;
    previousHolderDead: boolean;
  }): { fencing: number; leaseUntil: number; previousFencing: number } {
    if (
      !validateNonEmptyId(input.physicalWorkspaceId) ||
      !validateNonEmptyId(input.workItemId) ||
      !validateNonEmptyId(input.workerId) ||
      !Number.isSafeInteger(input.now) ||
      input.now < 0 ||
      !Number.isSafeInteger(input.durationMs) ||
      input.durationMs < 1 ||
      !Number.isSafeInteger(input.now + input.durationMs)
    ) {
      throw new Error("INVALID_WORKSPACE_LEASE");
    }
    if (input.previousHolderDead !== true) {
      throw new Error("WORKSPACE_LEASE_PREVIOUS_HOLDER_ALIVE");
    }
    const physicalWorkspaceId = this.resolvePhysicalWorkspaceId(input.physicalWorkspaceId);
    const leaseUntil = input.now + input.durationMs;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT fencing, lease_until FROM workspace_physical_leases WHERE physical_workspace_id=?")
        .get(physicalWorkspaceId) as { fencing: number; lease_until: number } | undefined;
      if (!existing) {
        throw new Error("WORKSPACE_LEASE_NOT_FOUND");
      }
      if (Number(existing.lease_until) > input.now) {
        throw new Error("WORKSPACE_LEASE_BUSY");
      }
      const previousFencing = Number(existing.fencing);
      const fenceRow = this.db
        .prepare("SELECT last_fencing FROM workspace_physical_lease_fences WHERE physical_workspace_id=?")
        .get(physicalWorkspaceId) as { last_fencing: number } | undefined;
      const nextFencing = Math.max(previousFencing, fenceRow ? Number(fenceRow.last_fencing) : 0) + 1;
      this.db
        .prepare(
          `UPDATE workspace_physical_leases
           SET work_item_id=?, worker_id=?, fencing=?, lease_until=?
           WHERE physical_workspace_id=? AND fencing=?`,
        )
        .run(input.workItemId, input.workerId, nextFencing, leaseUntil, physicalWorkspaceId, previousFencing);
      this.db
        .prepare(
          `INSERT INTO workspace_physical_lease_fences(physical_workspace_id, last_fencing)
           VALUES(?, ?)
           ON CONFLICT(physical_workspace_id) DO UPDATE SET last_fencing=MAX(last_fencing, excluded.last_fencing)`,
        )
        .run(physicalWorkspaceId, nextFencing);
      this.db.exec("COMMIT");
      return { fencing: nextFencing, leaseUntil, previousFencing };
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Release an active lease safely, preserving the monotonic fencing high-water mark.
   */
  release(input: {
    physicalWorkspaceId: string;
    workItemId: string;
    workerId: string;
    fencing: number;
  }): void {
    if (
      !validateNonEmptyId(input.physicalWorkspaceId) ||
      !validateNonEmptyId(input.workItemId) ||
      !validateNonEmptyId(input.workerId) ||
      !Number.isSafeInteger(input.fencing) ||
      input.fencing < 1
    ) {
      throw new Error("INVALID_WORKSPACE_LEASE");
    }
    const physicalWorkspaceId = this.resolvePhysicalWorkspaceId(input.physicalWorkspaceId);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db
        .prepare(
          `DELETE FROM workspace_physical_leases
           WHERE physical_workspace_id=? AND work_item_id=? AND worker_id=? AND fencing=?`,
        )
        .run(physicalWorkspaceId, input.workItemId, input.workerId, input.fencing);
      if (result.changes !== 1) {
        throw new Error("WORKSPACE_LEASE_STALE");
      }
      this.db
        .prepare(
          `INSERT INTO workspace_physical_lease_fences(physical_workspace_id, last_fencing)
           VALUES(?, ?)
           ON CONFLICT(physical_workspace_id) DO UPDATE SET last_fencing=MAX(last_fencing, excluded.last_fencing)`,
        )
        .run(physicalWorkspaceId, input.fencing);
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
