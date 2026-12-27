import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { WorkspacePhysicalLeaseStore } from "../src/expert-platform/workspace-physical-lease.js";

test("physical workspace lease excludes another target alias and fences reacquisition", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new WorkspacePhysicalLeaseStore(db);
    const first = store.acquire({ physicalWorkspaceId: "physical-1", workItemId: "work-a", workerId: "worker-a", now: 100, durationMs: 100 });
    assert.equal(first.fencing, 1);
    assert.throws(() => store.acquire({ physicalWorkspaceId: "physical-1", workItemId: "work-b", workerId: "worker-b", now: 101, durationMs: 100 }), /WORKSPACE_LEASE_BUSY/);
    assert.throws(() => store.acquire({ physicalWorkspaceId: "physical-1", workItemId: "work-b", workerId: "worker-b", now: 200, durationMs: 100 }), /WORKSPACE_LEASE_RECOVERY_REQUIRED/);
  } finally { db.close(); }
});
