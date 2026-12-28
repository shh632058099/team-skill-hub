import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { WorkspacePhysicalLeaseStore } from "../src/expert-platform/workspace-physical-lease.js";

test("physical lease renewal requires the current unexpired owner and fence", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new WorkspacePhysicalLeaseStore(db);
    store.acquire({ physicalWorkspaceId: "physical-1", workItemId: "work-a", workerId: "worker-a", now: 100, durationMs: 100 });
    const owner = { physicalWorkspaceId: "physical-1", workItemId: "work-a", workerId: "worker-a", fencing: 1 };
    assert.throws(() => store.renew({ ...owner, workerId: "worker-b", now: 150, durationMs: 100 }), /WORKSPACE_LEASE_STALE/);
    assert.throws(() => store.renew({ ...owner, fencing: 2, now: 150, durationMs: 100 }), /WORKSPACE_LEASE_STALE/);
    assert.deepEqual(store.renew({ ...owner, now: 150, durationMs: 100 }), { fencing: 1, leaseUntil: 250 });
    assert.throws(() => store.renew({ ...owner, now: 250, durationMs: 100 }), /WORKSPACE_LEASE_STALE/);
    assert.throws(() => store.acquire({ physicalWorkspaceId: "physical-1", workItemId: "work-b", workerId: "worker-b", now: 249, durationMs: 100 }), /WORKSPACE_LEASE_BUSY/);
  } finally { db.close(); }
});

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

test("physical workspace lease supports SSH/Docker aliases, safe release, and dead-process recovery", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new WorkspacePhysicalLeaseStore(db);
    store.registerAlias("ssh:yocto-a2000:/srv/demo", "physical:/srv/demo");
    store.registerAlias("docker:/srv/demo", "physical:/srv/demo");

    // Acquire via SSH alias
    const first = store.acquire({ physicalWorkspaceId: "ssh:yocto-a2000:/srv/demo", workItemId: "work-a", workerId: "worker-ssh", now: 100, durationMs: 100 });
    assert.equal(first.fencing, 1);

    // Docker alias targeting the same physical workspace is blocked
    assert.throws(
      () => store.acquire({ physicalWorkspaceId: "docker:/srv/demo", workItemId: "work-b", workerId: "worker-docker", now: 150, durationMs: 100 }),
      /WORKSPACE_LEASE_BUSY/,
    );

    // Safe release preserves monotonic fencing
    store.release({ physicalWorkspaceId: "ssh:yocto-a2000:/srv/demo", workItemId: "work-a", workerId: "worker-ssh", fencing: 1 });
    const second = store.acquire({ physicalWorkspaceId: "docker:/srv/demo", workItemId: "work-b", workerId: "worker-docker", now: 160, durationMs: 100 });
    assert.equal(second.fencing, 2);

    // After expiry, recovery requires dead-process confirmation
    assert.throws(
      () => store.recover({ physicalWorkspaceId: "ssh:yocto-a2000:/srv/demo", workItemId: "work-c", workerId: "worker-ssh", now: 260, durationMs: 100, previousHolderDead: false }),
      /WORKSPACE_LEASE_PREVIOUS_HOLDER_ALIVE/,
    );
    const recovered = store.recover({
      physicalWorkspaceId: "ssh:yocto-a2000:/srv/demo",
      workItemId: "work-c",
      workerId: "worker-ssh",
      now: 260,
      durationMs: 100,
      previousHolderDead: true,
    });
    assert.equal(recovered.fencing, 3);
    assert.equal(recovered.previousFencing, 2);

    // Old worker fence is stale
    assert.throws(
      () => store.assertHeld({ physicalWorkspaceId: "docker:/srv/demo", workItemId: "work-b", workerId: "worker-docker", fencing: 2, now: 270 }),
      /WORKSPACE_LEASE_STALE/,
    );
    assert.equal(
      store.assertHeld({ physicalWorkspaceId: "docker:/srv/demo", workItemId: "work-c", workerId: "worker-ssh", fencing: 3, now: 270 }).fencing,
      3,
    );
  } finally { db.close(); }
});
