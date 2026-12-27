import type { DatabaseSync } from "node:sqlite";

/** Experimental primitive only. Caller must supply a server-authorized physical identity and enforce process isolation. */
export class WorkspacePhysicalLeaseStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS workspace_physical_leases (
      physical_workspace_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, worker_id TEXT NOT NULL,
      fencing INTEGER NOT NULL, lease_until INTEGER NOT NULL
    )`);
  }

  acquire(input: { physicalWorkspaceId: string; workItemId: string; workerId: string; now: number; durationMs: number }): { fencing: number; leaseUntil: number } {
    if ([input.physicalWorkspaceId, input.workItemId, input.workerId].some((value) => typeof value !== "string" || !value || /[\x00-\x1f\x7f]/.test(value)) ||
        !Number.isSafeInteger(input.now) || input.now < 0 || !Number.isSafeInteger(input.durationMs) || input.durationMs < 1 || !Number.isSafeInteger(input.now + input.durationMs)) throw new Error("INVALID_WORKSPACE_LEASE");
    const inserted = this.db.prepare(`INSERT INTO workspace_physical_leases (physical_workspace_id,work_item_id,worker_id,fencing,lease_until)
      VALUES (?,?,?,1,?) ON CONFLICT(physical_workspace_id) DO NOTHING`).run(input.physicalWorkspaceId, input.workItemId, input.workerId, input.now + input.durationMs);
    if (inserted.changes === 1) return { fencing: 1, leaseUntil: input.now + input.durationMs };
    const row = this.db.prepare("SELECT lease_until FROM workspace_physical_leases WHERE physical_workspace_id=?").get(input.physicalWorkspaceId);
    if (!row) throw new Error("WORKSPACE_LEASE_CONFLICT");
    if (Number(row.lease_until) <= input.now) throw new Error("WORKSPACE_LEASE_RECOVERY_REQUIRED");
    throw new Error("WORKSPACE_LEASE_BUSY");
  }
}
