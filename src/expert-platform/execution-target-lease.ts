import { DatabaseSync } from "node:sqlite";
import { isValidSshTargetRef } from "./ssh-target-config.js";

export interface ExecutionTargetLease {
  targetRef: string;
  workItemId: string;
  workerId: string;
  fencing: number;
  leaseUntil: number;
}

export interface ExecutionTargetLeaseRow {
  target_ref: string;
  work_item_id: string | null;
  worker_id: string | null;
  fencing: number;
  lease_until: number | null;
  quarantined: number;
  quarantine_reason: string | null;
  updated_at: number;
}

export interface ExecutionTargetStatus {
  targetRef: string;
  workItemId: string | null;
  workerId: string | null;
  fencing: number;
  leaseUntil: number | null;
  quarantined: boolean;
  quarantineReason: string | null;
  updatedAt: number;
}

export class ExecutionTargetLeaseStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS execution_target_leases (
        target_ref TEXT PRIMARY KEY,
        work_item_id TEXT,
        worker_id TEXT,
        fencing INTEGER NOT NULL DEFAULT 0,
        lease_until INTEGER,
        quarantined INTEGER NOT NULL DEFAULT 0 CHECK (quarantined IN (0, 1)),
        quarantine_reason TEXT,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  getStatus(targetRef: string): ExecutionTargetStatus | null {
    const row = this.db
      .prepare("SELECT * FROM execution_target_leases WHERE target_ref = ?")
      .get(targetRef) as ExecutionTargetLeaseRow | undefined;
    if (!row) return null;
    return {
      targetRef: row.target_ref,
      workItemId: row.work_item_id,
      workerId: row.worker_id,
      fencing: Number(row.fencing),
      leaseUntil: row.lease_until == null ? null : Number(row.lease_until),
      quarantined: row.quarantined === 1,
      quarantineReason: row.quarantine_reason,
      updatedAt: Number(row.updated_at),
    };
  }

  acquire(input: {
    targetRef: string;
    workItemId: string;
    workerId: string;
    now?: number;
    leaseDurationMs?: number;
  }): ExecutionTargetLease {
    const now = input.now ?? Date.now();
    const leaseDurationMs = input.leaseDurationMs ?? 30_000;
    if (!isValidSshTargetRef(input.targetRef) || !input.workItemId.trim() || !input.workerId.trim()) {
      throw new Error("INVALID_TARGET_LEASE_REQUEST");
    }
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new Error("INVALID_TARGET_LEASE_DURATION");
    }

    const existing = this.db
      .prepare("SELECT * FROM execution_target_leases WHERE target_ref = ?")
      .get(input.targetRef) as ExecutionTargetLeaseRow | undefined;

    if (!existing) {
      const leaseUntil = now + leaseDurationMs;
      this.db
        .prepare(
          `INSERT INTO execution_target_leases (target_ref, work_item_id, worker_id, fencing, lease_until, quarantined, quarantine_reason, updated_at)
           VALUES (?, ?, ?, 1, ?, 0, NULL, ?)`,
        )
        .run(input.targetRef, input.workItemId, input.workerId, leaseUntil, now);
      return {
        targetRef: input.targetRef,
        workItemId: input.workItemId,
        workerId: input.workerId,
        fencing: 1,
        leaseUntil,
      };
    }

    if (existing.quarantined === 1) {
      throw new Error(`TARGET_QUARANTINED: ${existing.quarantine_reason ?? "recovery required"}`);
    }

    const leaseUntil = existing.lease_until == null ? null : Number(existing.lease_until);
    if (existing.work_item_id !== null && leaseUntil !== null) {
      if (existing.work_item_id === input.workItemId && existing.worker_id === input.workerId && leaseUntil > now) {
        const nextLeaseUntil = Math.max(leaseUntil, now + leaseDurationMs);
        this.db
          .prepare("UPDATE execution_target_leases SET lease_until = ?, updated_at = ? WHERE target_ref = ?")
          .run(nextLeaseUntil, now, input.targetRef);
        return {
          targetRef: input.targetRef,
          workItemId: input.workItemId,
          workerId: input.workerId,
          fencing: Number(existing.fencing),
          leaseUntil: nextLeaseUntil,
        };
      }
      if (leaseUntil <= now) {
        throw new Error("TARGET_LEASE_RECOVERY_REQUIRED");
      }
      throw new Error("TARGET_LEASE_BUSY");
    }

    const nextFencing = Number(existing.fencing) + 1;
    const nextLeaseUntil = now + leaseDurationMs;
    this.db
      .prepare(
        `UPDATE execution_target_leases
         SET work_item_id = ?, worker_id = ?, fencing = ?, lease_until = ?, updated_at = ?
         WHERE target_ref = ? AND fencing = ?`,
      )
      .run(input.workItemId, input.workerId, nextFencing, nextLeaseUntil, now, input.targetRef, existing.fencing);
    return {
      targetRef: input.targetRef,
      workItemId: input.workItemId,
      workerId: input.workerId,
      fencing: nextFencing,
      leaseUntil: nextLeaseUntil,
    };
  }

  renew(input: {
    targetRef: string;
    workItemId?: string;
    workerId: string;
    fencing: number;
    now?: number;
    leaseDurationMs?: number;
  }): ExecutionTargetLease {
    const now = input.now ?? Date.now();
    const leaseDurationMs = input.leaseDurationMs ?? 30_000;
    const existing = this.db
      .prepare("SELECT * FROM execution_target_leases WHERE target_ref = ?")
      .get(input.targetRef) as ExecutionTargetLeaseRow | undefined;
    if (!existing) throw new Error("TARGET_LEASE_NOT_FOUND");
    if (existing.quarantined === 1) {
      throw new Error(`TARGET_QUARANTINED: ${existing.quarantine_reason ?? "recovery required"}`);
    }
    if (Number(existing.fencing) !== input.fencing || existing.worker_id !== input.workerId) {
      throw new Error("TARGET_LEASE_FENCING_MISMATCH");
    }
    if (input.workItemId !== undefined && existing.work_item_id !== input.workItemId) {
      throw new Error("TARGET_LEASE_OWNER_MISMATCH");
    }
    const leaseUntil = existing.lease_until == null ? null : Number(existing.lease_until);
    if (leaseUntil === null || leaseUntil <= now) {
      throw new Error("TARGET_LEASE_EXPIRED");
    }
    const nextLeaseUntil = now + leaseDurationMs;
    this.db
      .prepare("UPDATE execution_target_leases SET lease_until = ?, updated_at = ? WHERE target_ref = ? AND fencing = ?")
      .run(nextLeaseUntil, now, input.targetRef, input.fencing);
    return {
      targetRef: input.targetRef,
      workItemId: existing.work_item_id ?? "",
      workerId: input.workerId,
      fencing: input.fencing,
      leaseUntil: nextLeaseUntil,
    };
  }

  verifyActive(input: {
    targetRef: string;
    workerId: string;
    fencing: number;
    workItemId?: string;
    now?: number;
  }): ExecutionTargetLease {
    const now = input.now ?? Date.now();
    const existing = this.db
      .prepare("SELECT * FROM execution_target_leases WHERE target_ref = ?")
      .get(input.targetRef) as ExecutionTargetLeaseRow | undefined;
    if (!existing) throw new Error("TARGET_LEASE_NOT_FOUND");
    if (existing.quarantined === 1) throw new Error("TARGET_QUARANTINED");
    if (Number(existing.fencing) !== input.fencing || existing.worker_id !== input.workerId) {
      throw new Error("TARGET_LEASE_FENCING_MISMATCH");
    }
    if (input.workItemId !== undefined && existing.work_item_id !== input.workItemId) {
      throw new Error("TARGET_LEASE_OWNER_MISMATCH");
    }
    const leaseUntil = existing.lease_until == null ? null : Number(existing.lease_until);
    if (leaseUntil === null || leaseUntil <= now) {
      throw new Error("TARGET_LEASE_EXPIRED");
    }
    return {
      targetRef: input.targetRef,
      workItemId: existing.work_item_id ?? "",
      workerId: input.workerId,
      fencing: input.fencing,
      leaseUntil,
    };
  }

  release(input: {
    targetRef: string;
    workerId: string;
    fencing: number;
    workItemId?: string;
    now?: number;
  }): void {
    const now = input.now ?? Date.now();
    const existing = this.db
      .prepare("SELECT * FROM execution_target_leases WHERE target_ref = ?")
      .get(input.targetRef) as ExecutionTargetLeaseRow | undefined;
    if (!existing) return;
    if (Number(existing.fencing) !== input.fencing || existing.worker_id !== input.workerId) {
      throw new Error("TARGET_LEASE_FENCING_MISMATCH");
    }
    if (input.workItemId !== undefined && existing.work_item_id !== input.workItemId) {
      throw new Error("TARGET_LEASE_OWNER_MISMATCH");
    }
    this.db
      .prepare(
        `UPDATE execution_target_leases
         SET work_item_id = NULL, worker_id = NULL, lease_until = NULL, updated_at = ?
         WHERE target_ref = ? AND fencing = ?`,
      )
      .run(now, input.targetRef, input.fencing);
  }

  quarantine(targetRef: string, reason: string, now = Date.now()): void {
    const existing = this.db
      .prepare("SELECT 1 FROM execution_target_leases WHERE target_ref = ?")
      .get(targetRef);
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO execution_target_leases (target_ref, work_item_id, worker_id, fencing, lease_until, quarantined, quarantine_reason, updated_at)
           VALUES (?, NULL, NULL, 0, NULL, 1, ?, ?)`,
        )
        .run(targetRef, reason.slice(0, 500), now);
      return;
    }
    this.db
      .prepare(
        "UPDATE execution_target_leases SET quarantined = 1, quarantine_reason = ?, updated_at = ? WHERE target_ref = ?",
      )
      .run(reason.slice(0, 500), now, targetRef);
  }

  clearQuarantine(targetRef: string, now = Date.now()): void {
    this.db
      .prepare(
        `UPDATE execution_target_leases
         SET quarantined = 0, quarantine_reason = NULL, work_item_id = NULL, worker_id = NULL, lease_until = NULL, updated_at = ?
         WHERE target_ref = ?`,
      )
      .run(now, targetRef);
  }
}
