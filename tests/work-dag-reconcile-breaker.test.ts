import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { WorkDagPlannerCoordinator, WorkDagScheduler } from "../src/expert-platform/work-dag-engine.js";
import { WorkDagSeedPlanner } from "../src/expert-platform/work-dag-planners.js";
import { WorkDagRuntime } from "../src/expert-platform/work-dag-runtime-service.js";

test("WorkDagRuntime.reconcileActive backs off and trips circuit breaker after repeated failures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dag-reconcile-breaker-"));
  const store = new WorkOrchestrationStore(join(dir, "runtime.db"));
  try {
    const work = store.createOrReuseWork({
      principalId: "alice",
      scope: "team",
      idempotencyKey: "breaker-test",
      sourceType: "test",
      title: "Circuit breaker test",
      description: "Verify repeated reconcile failures trip breaker",
    });
    const planner = new WorkDagPlannerCoordinator(store, new WorkDagSeedPlanner());
    const scheduler = new WorkDagScheduler(store, []);
    const runtime = new WorkDagRuntime(store, planner, scheduler);

    let calls = 0;
    runtime.reconcileWork = async () => {
      calls += 1;
      throw new Error("INVALID_WORK_REQUEST");
    };

    const baseNow = 1_000_000;
    // Failure 1 at t=0 -> nextRetryAt = +2000ms
    await runtime.reconcileActive(baseNow);
    assert.equal(calls, 1);

    // Within backoff window -> skipped
    await runtime.reconcileActive(baseNow + 1_000);
    assert.equal(calls, 1);

    // Failure 2 at +2000ms -> nextRetryAt = +4000ms
    await runtime.reconcileActive(baseNow + 2_000);
    assert.equal(calls, 2);

    // Failure 3 at +6000ms -> nextRetryAt = +8000ms
    await runtime.reconcileActive(baseNow + 6_000);
    assert.equal(calls, 3);

    // Failure 4 at +14000ms -> nextRetryAt = +16000ms
    await runtime.reconcileActive(baseNow + 14_000);
    assert.equal(calls, 4);

    // Failure 5 at +30000ms -> trips circuit breaker and blocks work item
    await runtime.reconcileActive(baseNow + 30_000);
    assert.equal(calls, 5);

    const blocked = store.getWork(work.workItemId, "alice", "team");
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.blockedReason, "DAG_RECONCILE_REPEATED_FAILURE");
    assert.match(blocked.blockedContext ?? "", /INVALID_WORK_REQUEST/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
