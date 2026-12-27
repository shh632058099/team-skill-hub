import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  DEFAULT_SSH_TARGET_COMMAND_TIMEOUTS_MS,
  computeSshTargetConfigRevision,
  normalizeExpertExecutionEnvironment,
  normalizeSshTargetCommands,
  parseSshTargetsFile,
  sshTargetCapabilitySummary,
  selectSshTargetVerificationSteps,
} from "../src/expert-platform/ssh-target-config.js";
import { ExecutionTargetLeaseStore } from "../src/expert-platform/execution-target-lease.js";
import { normalizeEditablePaths } from "../src/expert-platform/workspace-editable-paths.js";

test("editablePaths are normalized, versioned, and mutually exclusive with repositoryPath", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-target-editable-"));
  try {
    const base = {
      targetRef: "multi-repo",
      host: "10.0.0.20",
      user: "builder",
      privateKeyPath: "/etc/worker/id_ed25519",
      knownHostsPath: "/etc/worker/known_hosts",
      workspacePath: "/data/workspace/demo",
    };
    const writeTarget = (name: string, target: unknown) => {
      const file = path.join(dir, `${name}.json`);
      writeFileSync(file, JSON.stringify({ targets: [target] }));
      return parseSshTargetsFile(file)[0]!;
    };
    const normalized = writeTarget("normalized", { ...base, editablePaths: ["bsp/meta-board", "meta-app", "bsp/./meta-board"] });
    assert.deepEqual(normalized.editablePaths, ["bsp/meta-board", "meta-app"]);
    assert.equal(normalized.repositoryPath, ".");

    const reordered = writeTarget("reordered", { ...base, editablePaths: ["meta-app", "bsp/meta-board"] });
    assert.equal(computeSshTargetConfigRevision(normalized), computeSshTargetConfigRevision(reordered));
    const changed = writeTarget("changed", { ...base, editablePaths: ["meta-app"] });
    assert.notEqual(computeSshTargetConfigRevision(normalized), computeSshTargetConfigRevision(changed));

    assert.throws(() => writeTarget("empty", { ...base, editablePaths: [] }), /editablePaths/);
    assert.throws(() => writeTarget("absolute", { ...base, editablePaths: ["/etc"] }), /editablePaths/);
    assert.throws(() => writeTarget("escape", { ...base, editablePaths: ["../outside"] }), /editablePaths/);
    assert.throws(
      () => writeTarget("mixed", { ...base, repositoryPath: "repo", editablePaths: ["meta-app"] }),
      /mutually exclusive/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SSH target commands normalize argv-only with defaults for build, unitTest, integrationTest", () => {
  const normalized = normalizeSshTargetCommands({
    build: { argv: ["bash", "./build.sh"] },
    unitTest: { argv: ["ctest", "--test-dir", "build"] },
    integrationTest: { argv: ["bash", "./test.sh", "integration"] },
  });

  assert.equal(normalized.length, 3);
  assert.deepEqual(normalized[0], {
    key: "build",
    id: "build",
    evidenceType: "build",
    timeoutMs: DEFAULT_SSH_TARGET_COMMAND_TIMEOUTS_MS.build,
    argv: ["bash", "./build.sh"],
  });
  assert.deepEqual(normalized[1], {
    key: "unitTest",
    id: "unit-test",
    evidenceType: "unit_test",
    timeoutMs: DEFAULT_SSH_TARGET_COMMAND_TIMEOUTS_MS.unitTest,
    argv: ["ctest", "--test-dir", "build"],
    method: { framework: "ctest" },
  });
  assert.deepEqual(normalized[2], {
    key: "integrationTest",
    id: "integration-test",
    evidenceType: "integration_test",
    timeoutMs: DEFAULT_SSH_TARGET_COMMAND_TIMEOUTS_MS.integrationTest,
    argv: ["bash", "./test.sh", "integration"],
  });
});

test("SSH target commands allow explicit timeoutMs override and explicit method declaration", () => {
  const normalized = normalizeSshTargetCommands({
    build: { argv: ["bash", "./build.sh"], timeoutMs: 1_200_000 },
    unitTest: { argv: ["bash", "./test.sh", "unit"], method: { framework: "ctest" } },
  });
  assert.equal(normalized[0]?.timeoutMs, 1_200_000);
  assert.deepEqual(normalized[1]?.method, { framework: "ctest" });
});

test("SSH target commands reject empty argv, missing argv, invalid timeoutMs, and unknown stage keys", () => {
  assert.throws(() => normalizeSshTargetCommands({ build: { argv: [] } }), /commands\.build\.argv/);
  assert.throws(() => normalizeSshTargetCommands({ build: {} }), /commands\.build\.argv/);
  assert.throws(
    () => normalizeSshTargetCommands({ build: { argv: ["make"], timeoutMs: 50 } }),
    /commands\.build\.timeoutMs/,
  );
  assert.throws(
    () => normalizeSshTargetCommands({ build: { argv: ["make"], timeoutMs: 3_600_001 } }),
    /commands\.build\.timeoutMs/,
  );
  assert.throws(
    () => normalizeSshTargetCommands({ build: { argv: ["make"], timeoutMs: 1000.5 } }),
    /commands\.build\.timeoutMs/,
  );
  assert.throws(() => normalizeSshTargetCommands({ lint: { argv: ["npm", "run", "lint"] } }), /commands\.lint/);
});

test("explicit default timeoutMs produces the exact same targetConfigRevision", () => {
  const baseTarget = {
    targetRef: "a2000-dev",
    host: "10.0.0.10",
    port: 22,
    user: "builder",
    privateKeyPath: "/etc/worker/id_ed25519",
    knownHostsPath: "/etc/worker/known_hosts",
    workspacePath: "/data/workspace/a2000",
    commands: {
      build: { argv: ["bash", "./build.sh"] },
    },
  };
  const withExplicitDefault = {
    ...baseTarget,
    commands: {
      build: { argv: ["bash", "./build.sh"], timeoutMs: 600_000 },
    },
  };
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-target-cfg-"));
  try {
    const f1 = path.join(dir, "t1.json");
    const f2 = path.join(dir, "t2.json");
    writeFileSync(f1, JSON.stringify({ targets: [baseTarget] }));
    writeFileSync(f2, JSON.stringify({ targets: [withExplicitDefault] }));
    const [t1] = parseSshTargetsFile(f1);
    const [t2] = parseSshTargetsFile(f2);
    assert.ok(t1 && t2);
    assert.equal(computeSshTargetConfigRevision(t1), computeSshTargetConfigRevision(t2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing unitTest reports VERIFICATION_CAPABILITY_NOT_CONFIGURED with unit_test and commands.unitTest", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-target-cfg-"));
  try {
    const file = path.join(dir, "targets.json");
    writeFileSync(
      file,
      JSON.stringify({
        targets: [
          {
            targetRef: "build-only",
            host: "10.0.0.11",
            user: "builder",
            privateKeyPath: "/etc/worker/id_ed25519",
            knownHostsPath: "/etc/worker/known_hosts",
            workspacePath: "/data/workspace/app",
            commands: { build: { argv: ["bash", "./build.sh"] } },
          },
        ],
      }),
    );
    const [target] = parseSshTargetsFile(file);
    assert.ok(target);
    assert.throws(
      () => selectSshTargetVerificationSteps(target.commands, "unit_test"),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return (
          msg.includes("VERIFICATION_CAPABILITY_NOT_CONFIGURED") &&
          msg.includes("unit_test") &&
          msg.includes("commands.unitTest")
        );
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capability summary never leaks SSH credentials or raw command argv", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ssh-target-cfg-"));
  try {
    const file = path.join(dir, "targets.json");
    writeFileSync(
      file,
      JSON.stringify({
        targets: [
          {
            targetRef: "a2000-dev",
            host: "10.0.0.12",
            user: "secret-user",
            privateKeyPath: "/etc/worker/super-secret-key",
            knownHostsPath: "/etc/worker/known_hosts",
            workspacePath: "/data/workspace/a2000",
            repositoryPath: "middleware/ota",
            commands: {
              build: { argv: ["bash", "./secret-build.sh", "--token=xyz"] },
              unitTest: { argv: ["bash", "./test.sh"], method: { framework: "ctest" } },
            },
          },
        ],
      }),
    );
    const [target] = parseSshTargetsFile(file);
    assert.ok(target);
    const summary = sshTargetCapabilitySummary(target, { clis: ["claude"], status: "ready", updatedAt: 1000 });
    const serialized = JSON.stringify(summary);
    assert.ok(!serialized.includes("super-secret-key"));
    assert.ok(!serialized.includes("secret-build.sh"));
    assert.ok(!serialized.includes("--token=xyz"));
    assert.equal(summary.targetRef, "a2000-dev");
    assert.equal(summary.stages.length, 2);
    assert.deepEqual(summary.stages[1]?.method, { framework: "ctest" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("execution environment config defaults to ephemeral-docker and validates ssh-target targetRef", () => {
  assert.deepEqual(normalizeExpertExecutionEnvironment(undefined), { kind: "ephemeral-docker" });
  assert.deepEqual(normalizeExpertExecutionEnvironment({ kind: "ephemeral-docker" }), { kind: "ephemeral-docker" });
  assert.deepEqual(normalizeExpertExecutionEnvironment({ kind: "ssh-target", targetRef: "a2000-dev.1" }), {
    kind: "ssh-target",
    targetRef: "a2000-dev.1",
  });
  assert.throws(() => normalizeExpertExecutionEnvironment({ kind: "ssh-target", targetRef: "../bad" }));
  assert.throws(() => normalizeExpertExecutionEnvironment({ kind: "existing-container", targetRef: "x" }));
});

test("ExecutionTargetLease enforces single-owner fencing, parallel targets, and preserves max fencing after release", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "target-lease-"));
  const dbPath = path.join(dir, "leases.sqlite");
  const db = new DatabaseSync(dbPath);
  const store = new ExecutionTargetLeaseStore(db);
  try {
    const l1 = store.acquire({
      targetRef: "t1",
      workItemId: "w1",
      workerId: "worker-1",
      now: 1000,
      leaseDurationMs: 30_000,
    });
    assert.equal(l1.fencing, 1);

    // Same workItem & worker can reuse lease
    const l1Again = store.acquire({
      targetRef: "t1",
      workItemId: "w1",
      workerId: "worker-1",
      now: 2000,
      leaseDurationMs: 30_000,
    });
    assert.equal(l1Again.fencing, 1);

    // Different workItem is blocked while held
    assert.throws(
      () =>
        store.acquire({
          targetRef: "t1",
          workItemId: "w2",
          workerId: "worker-1",
          now: 2000,
          leaseDurationMs: 30_000,
        }),
      /TARGET_LEASE_BUSY/,
    );

    // Different target can proceed in parallel
    const lOther = store.acquire({
      targetRef: "t2",
      workItemId: "w2",
      workerId: "worker-1",
      now: 2000,
      leaseDurationMs: 30_000,
    });
    assert.equal(lOther.fencing, 1);

    // Stale fencing rejected on renew
    assert.throws(
      () => store.renew({ targetRef: "t1", workItemId: "w1", workerId: "worker-1", fencing: 99, now: 3000, leaseDurationMs: 30_000 }),
      /TARGET_LEASE_FENCING_MISMATCH/,
    );

    // Valid renew extends lease
    const renewed = store.renew({
      targetRef: "t1",
      workItemId: "w1",
      workerId: "worker-1",
      fencing: 1,
      now: 5000,
      leaseDurationMs: 30_000,
    });
    assert.equal(renewed.leaseUntil, 35_000);

    // Release preserves max fencing
    store.release({ targetRef: "t1", workItemId: "w1", workerId: "worker-1", fencing: 1 });
    const l2 = store.acquire({
      targetRef: "t1",
      workItemId: "w2",
      workerId: "worker-1",
      now: 6000,
      leaseDurationMs: 30_000,
    });
    assert.equal(l2.fencing, 2);

    // Expired lease cannot be stolen directly without recovery
    assert.throws(
      () =>
        store.acquire({
          targetRef: "t1",
          workItemId: "w3",
          workerId: "worker-2",
          now: 40_000,
          leaseDurationMs: 30_000,
        }),
      /TARGET_LEASE_RECOVERY_REQUIRED/,
    );

    // Explicit recovery allows release and new acquire with higher fencing
    store.quarantine("t1", "SSH_DISCONNECTED", 40_001);
    assert.throws(
      () =>
        store.acquire({
          targetRef: "t1",
          workItemId: "w3",
          workerId: "worker-2",
          now: 40_002,
          leaseDurationMs: 30_000,
        }),
      /TARGET_QUARANTINED/,
    );
    store.clearQuarantine("t1", 40_003);
    const l3 = store.acquire({
      targetRef: "t1",
      workItemId: "w3",
      workerId: "worker-2",
      now: 40_004,
      leaseDurationMs: 30_000,
    });
    assert.equal(l3.fencing, 3);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
