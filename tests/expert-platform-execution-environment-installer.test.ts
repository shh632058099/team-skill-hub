import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cleanupExecutionEnvironmentImages,
  cleanupOrphanedExecutionEnvironmentImages,
  EXECUTION_ENVIRONMENT_INSTALL_TIMEOUT_MS,
  installPackagesAndSnapshot,
  requestExecutionEnvironmentInstall,
  startExecutionEnvironmentInstallerBroker,
  validateExecutionEnvironmentPackages,
} from "../src/expert-platform/execution-environment-installer.js";

test("execution environment installer accepts exact Debian package names and rejects command/source injection", () => {
  assert.ok(EXECUTION_ENVIRONMENT_INSTALL_TIMEOUT_MS >= 10 * 60_000);
  assert.deepEqual(validateExecutionEnvironmentPackages(["libssl-dev", "gcc-12:amd64"]), [
    "libssl-dev",
    "gcc-12:amd64",
  ]);
  for (const unsafe of [
    "-o",
    "--allow-unauthenticated",
    "pkg=1.2",
    "../pkg",
    "/tmp/pkg.deb",
    "https://example.test/pkg.deb",
    "deb [trusted=yes] https://evil.invalid stable main",
    "libssl-dev;id",
    "libssl-dev$(id)",
  ]) {
    assert.throws(() => validateExecutionEnvironmentPackages([unsafe]), /INVALID_EXECUTION_ENVIRONMENT_PACKAGE/);
  }
});

test("snapshot is materialized from a clean builder instead of the live task container", async () => {
  const calls: string[][] = [];
  await installPackagesAndSnapshot(
    {
      containerName: "expert-secret-task",
      workspaceKey: "work-secret-a1",
      baseImageRef: "team-skill-hub-expert-claude:0.1.1",
      baseImageDigest: "sha256:" + "1".repeat(64),
      sourceImageRef: "team-skill-hub-env:old-r1",
      sourceImageDigest: "sha256:" + "9".repeat(64),
      builderNetwork: "expert-egress",
      expectedRevision: 1,
      packages: ["jq"],
    } as any,
    {
      dockerCommand: async (args) => {
        calls.push([...args]);
        if (args[0] === "image" && args[1] === "inspect") {
          return {
            code: 0,
            stdout: JSON.stringify({
              User: "expert",
              Env: ["PATH=/usr/local/bin:/usr/bin"],
              Entrypoint: ["/usr/local/bin/expert-claude-entrypoint"],
              WorkingDir: "/workspace",
            }),
            stderr: "",
          };
        }
        if (args[0] === "import") return { code: 0, stdout: "sha256:" + "6".repeat(64), stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
      onSnapshot: async () => undefined,
    },
  );

  const sourceDigest = "sha256:" + "9".repeat(64);
  const builderRun = calls.find((args) => args[0] === "run" && args.includes(sourceDigest));
  assert.ok(builderRun, "a clean builder must be started from the immutable current environment digest");
  assert.equal(builderRun.includes("team-skill-hub-env:old-r1"), false);
  assert.ok(builderRun.includes("--network"));
  assert.ok(builderRun.includes("expert-egress"));
  assert.equal(
    builderRun.some((arg) => arg === "--env" || arg.startsWith("--env=")),
    false,
  );
  assert.equal(
    builderRun.some((arg) => arg === "--mount" || arg.startsWith("--volume")),
    false,
  );
  assert.equal(
    builderRun.includes("no-new-privileges"),
    false,
    "apt/dpkg sandboxing hangs under Docker no-new-privileges; the clean builder is Worker-controlled and runs no Agent code",
  );
  assert.equal(
    calls.some((args) => args[0] === "export" && args.includes("expert-secret-task")),
    false,
    "the live task rootfs must never be persisted",
  );
});

test("installer mutates the live container, snapshots it, and advances only after snapshot callback succeeds", async () => {
  const calls: string[][] = [];
  const snapshots: any[] = [];
  const result = await installPackagesAndSnapshot(
    {
      containerName: "expert-123",
      workspaceKey: "work-123-a1",
      baseImageRef: "team-skill-hub-expert-claude:0.1.1",
      baseImageDigest: "sha256:" + "1".repeat(64),
      expectedRevision: 1,
      workItemId: "11111111-1111-4111-8111-111111111111",
      ownerWorkerId: "worker-a",
      createdAt: 123456789,
      packages: ["libssl-dev", "pkg-config"],
    },
    {
      dockerCommand: async (args) => {
        calls.push([...args]);
        if (args[0] === "image" && args[1] === "inspect") {
          return {
            code: 0,
            stdout:
              JSON.stringify({
                User: "expert",
                Env: ["PATH=/usr/local/bin:/usr/bin", "NODE_VERSION=24.21.0"],
                Entrypoint: ["/usr/local/bin/expert-claude-entrypoint"],
                Cmd: ["--version"],
                WorkingDir: "/workspace",
                Labels: { "base.label": "safe" },
              }) + "\n",
            stderr: "",
          };
        }
        if (args[0] === "import") return { code: 0, stdout: "sha256:" + "2".repeat(64) + "\n", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
      onSnapshot: async (snapshot) => {
        snapshots.push(snapshot);
      },
    },
  );

  assert.deepEqual(calls[0], [
    "exec",
    "--user",
    "0",
    "expert-123",
    "timeout",
    "--signal=TERM",
    "--kill-after=5s",
    "60s",
    "apt-get",
    "-o",
    "Acquire::Check-Valid-Until=false",
    "-o",
    "Acquire::Retries=2",
    "-o",
    "Acquire::http::Timeout=20",
    "-o",
    "Acquire::https::Timeout=20",
    "update",
    "-qq",
  ]);
  assert.deepEqual(calls[1], [
    "exec",
    "--user",
    "0",
    "expert-123",
    "timeout",
    "--signal=TERM",
    "--kill-after=5s",
    "300s",
    "apt-get",
    "-o",
    "Acquire::Check-Valid-Until=false",
    "-o",
    "Acquire::Retries=2",
    "-o",
    "Acquire::http::Timeout=20",
    "-o",
    "Acquire::https::Timeout=20",
    "install",
    "-y",
    "--no-install-recommends",
    "libssl-dev",
    "pkg-config",
  ]);
  assert.deepEqual(calls[2]?.slice(0, 4), ["image", "inspect", "--format", "{{json .Config}}"]);
  assert.equal(
    calls.some((args) => args[0] === "commit"),
    false,
  );
  const builderRun = calls.find((args) => args[0] === "run" && args.includes("sha256:" + "1".repeat(64)));
  assert.ok(builderRun);
  const builderNameIndex = builderRun.indexOf("--name");
  assert.ok(builderNameIndex >= 0);
  const builderName = builderRun[builderNameIndex + 1]!;
  assert.match(builderName, /^skillhub-env-builder-/);
  assert.equal(
    calls.some((args) => args[0] === "pause" && args[1] === "expert-123"),
    false,
  );
  assert.equal(
    calls.some((args) => args[0] === "export" && args.includes("expert-123")),
    false,
  );
  assert.ok(calls.some((args) => args[0] === "pause" && args[1] === builderName));
  assert.ok(calls.some((args) => args[0] === "export" && args.includes(builderName)));
  assert.ok(calls.some((args) => args[0] === "unpause" && args[1] === builderName));
  const imported = calls.find((args) => args[0] === "import");
  assert.ok(imported);
  assert.ok(imported.includes("ENV PATH=/usr/local/bin:/usr/bin"));
  assert.ok(imported.includes('ENTRYPOINT ["/usr/local/bin/expert-claude-entrypoint"]'));
  assert.ok(imported.includes('CMD ["--version"]'));
  assert.ok(imported.includes("USER expert"));
  assert.ok(imported.includes("WORKDIR /workspace"));
  assert.ok(imported.includes('LABEL base.label="safe"'));
  assert.ok(imported.includes("LABEL team-skill-hub.execution-environment=1"));
  assert.ok(imported.includes('LABEL team-skill-hub.work-item-id="11111111-1111-4111-8111-111111111111"'));
  assert.ok(imported.includes('LABEL team-skill-hub.owner-worker-id="worker-a"'));
  assert.ok(imported.includes("LABEL team-skill-hub.created-at=123456789"));
  assert.equal(
    imported.some((arg) => arg.includes("secret-value")),
    false,
  );
  assert.equal(result.revision, 2);
  assert.equal(result.imageDigest, "sha256:" + "2".repeat(64));
  assert.equal(result.identity, "workspace:work-123-a1|rev:2|image:sha256:" + "2".repeat(64));
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].expectedRevision, 1);
  assert.deepEqual(snapshots[0].packages, ["libssl-dev", "pkg-config"]);
});

test("installer retries a bounded apt update for both live task and clean builder", async () => {
  const updateAttempts = new Map<string, number>();
  const updateCalls: string[][] = [];
  const result = await installPackagesAndSnapshot(
    {
      containerName: "expert-retry",
      workspaceKey: "work-retry-a1",
      baseImageRef: "team-skill-hub-expert-claude:0.1.1",
      baseImageDigest: "sha256:" + "1".repeat(64),
      expectedRevision: 0,
      packages: ["tree"],
    },
    {
      dockerCommand: async (args) => {
        if (args[0] === "exec" && args.includes("update")) {
          updateCalls.push([...args]);
          const container = args[3]!;
          const attempt = (updateAttempts.get(container) ?? 0) + 1;
          updateAttempts.set(container, attempt);
          if (attempt === 1) return { code: 124, stdout: "", stderr: "timeout" };
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "image" && args[1] === "inspect") {
          return {
            code: 0,
            stdout: JSON.stringify({
              User: "expert",
              Env: ["PATH=/usr/local/bin:/usr/bin"],
              Entrypoint: ["/usr/local/bin/expert-claude-entrypoint"],
              WorkingDir: "/workspace",
            }),
            stderr: "",
          };
        }
        if (args[0] === "import") {
          return { code: 0, stdout: "sha256:" + "2".repeat(64), stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      onSnapshot: async () => undefined,
    },
  );

  assert.equal(result.revision, 1);
  assert.equal(updateAttempts.get("expert-retry"), 2);
  const builderEntry = [...updateAttempts.entries()].find(([container]) =>
    container.startsWith("skillhub-env-builder-"),
  );
  assert.ok(builderEntry);
  assert.equal(builderEntry[1], 2);
  assert.equal(updateCalls.length, 4);
  for (const args of updateCalls) {
    assert.deepEqual(args.slice(4, 8), ["timeout", "--signal=TERM", "--kill-after=5s", "60s"]);
    assert.ok(args.includes("Acquire::Check-Valid-Until=false"));
    assert.ok(args.includes("Acquire::Retries=2"));
    assert.ok(args.includes("Acquire::http::Timeout=20"));
    assert.ok(args.includes("Acquire::https::Timeout=20"));
  }
});

test("failed install never snapshots or advances environment", async () => {
  const calls: string[][] = [];
  await assert.rejects(
    () =>
      installPackagesAndSnapshot(
        {
          containerName: "expert-123",
          workspaceKey: "work-123-a1",
          baseImageRef: "base",
          baseImageDigest: "sha256:" + "1".repeat(64),
          expectedRevision: 0,
          packages: ["libssl-dev"],
        },
        {
          dockerCommand: async (args) => {
            calls.push([...args]);
            return args.includes("install")
              ? { code: 100, stdout: "", stderr: "install failed" }
              : { code: 0, stdout: "", stderr: "" };
          },
          onSnapshot: async () => {
            assert.fail("snapshot callback must not run");
          },
        },
      ),
    /EXECUTION_ENVIRONMENT_INSTALL_FAILED/,
  );
  assert.equal(
    calls.some((args) => args[0] === "export" || args[0] === "import"),
    false,
  );
});

test("snapshot fails closed when base image config contains unsupported runtime metadata", async () => {
  await assert.rejects(
    () =>
      installPackagesAndSnapshot(
        {
          containerName: "expert-123",
          workspaceKey: "work-123-a1",
          baseImageRef: "base",
          baseImageDigest: "sha256:" + "1".repeat(64),
          expectedRevision: 0,
          packages: ["jq"],
        },
        {
          dockerCommand: async (args) => {
            if (args[0] === "image" && args[1] === "inspect") {
              return {
                code: 0,
                stdout: JSON.stringify({ Healthcheck: { Test: ["CMD", "curl", "localhost"] } }),
                stderr: "",
              };
            }
            return { code: 0, stdout: "", stderr: "" };
          },
          onSnapshot: async () => undefined,
        },
      ),
    /EXECUTION_ENVIRONMENT_BASE_CONFIG_UNSUPPORTED/,
  );
});

test("execution environment cleanup removes only images labelled for the workspace", async () => {
  const calls: string[][] = [];
  await cleanupExecutionEnvironmentImages("work-123-a1", async (args) => {
    calls.push([...args]);
    if (args[0] === "image" && args[1] === "ls") {
      return {
        code: 0,
        stdout: "team-skill-hub-env:a-r1\nteam-skill-hub-env:a-r2\n",
        stderr: "",
      };
    }
    return { code: 0, stdout: "", stderr: "" };
  });
  assert.deepEqual(calls[0], [
    "image",
    "ls",
    "--filter",
    "label=team-skill-hub.execution-environment=1",
    "--filter",
    "label=team-skill-hub.workspace-key=work-123-a1",
    "--format",
    "{{.Repository}}:{{.Tag}}",
  ]);
  assert.deepEqual(calls.slice(1), [
    ["image", "rm", "-f", "team-skill-hub-env:a-r1"],
    ["image", "rm", "-f", "team-skill-hub-env:a-r2"],
  ]);
});

test("orphan GC removes only old images owned by this Worker whose workspace is gone", async () => {
  const root = "/srv/expert-repositories";
  const calls: string[][] = [];
  const removed = await cleanupOrphanedExecutionEnvironmentImages(
    {
      repositoryRoot: root,
      ownerWorkerId: "worker-a",
      now: 200_000,
      ttlMs: 100_000,
      workspaceExists: (workspacePath) => workspacePath.endsWith("/work-live-a1"),
    },
    async (args) => {
      calls.push([...args]);
      if (args[0] === "image" && args[1] === "ls") {
        return {
          code: 0,
          stdout: [
            "team-skill-hub-env:old-r1\twork-gone-a1\t50000",
            "team-skill-hub-env:live-r1\twork-live-a1\t50000",
            "team-skill-hub-env:recent-r1\twork-recent-a1\t150001",
          ].join("\n"),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  );
  assert.deepEqual(removed, ["team-skill-hub-env:old-r1"]);
  assert.deepEqual(calls[0], [
    "image",
    "ls",
    "--filter",
    "label=team-skill-hub.execution-environment=1",
    "--filter",
    "label=team-skill-hub.owner-worker-id=worker-a",
    "--format",
    '{{.Repository}}:{{.Tag}}\t{{.Label "team-skill-hub.workspace-key"}}\t{{.Label "team-skill-hub.created-at"}}',
  ]);
  assert.deepEqual(calls.slice(1), [["image", "rm", "-f", "team-skill-hub-env:old-r1"]]);
});

test("installer broker refreshes its Hub mutation lease while package materialization is still running", async () => {
  let requested = 0;
  const broker = await startExecutionEnvironmentInstallerBroker({
    containerName: "expert-slow-run",
    workspaceKey: "work-slow-a1",
    baseImageRef: "team-skill-hub-expert-claude:0.1.1",
    baseImageDigest: "sha256:" + "1".repeat(64),
    initialRevision: 0,
    leaseRefreshMs: 5,
    onInstallRequested: async () => {
      requested++;
    },
    dockerCommand: async (args) => {
      await new Promise((resolve) => setTimeout(resolve, 8));
      if (args[0] === "image" && args[1] === "inspect") {
        return {
          code: 0,
          stdout: JSON.stringify({
            User: "expert",
            Env: ["PATH=/usr/local/bin:/usr/bin"],
            Entrypoint: ["/usr/local/bin/expert-claude-entrypoint"],
            WorkingDir: "/workspace",
          }),
          stderr: "",
        };
      }
      if (args[0] === "import") return { code: 0, stdout: "sha256:" + "7".repeat(64), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    onSnapshot: async () => undefined,
  });
  try {
    const result = await requestExecutionEnvironmentInstall(broker.socketPath, ["jq"]);
    assert.equal(result.revision, 1);
    assert.ok(requested >= 2, "a long install must renew its environment mutation lease");
  } finally {
    await broker.close();
  }
});

test("per-run installer broker binds requests to one container and rejects requests after close", async () => {
  const calls: string[][] = [];
  const snapshots: any[] = [];
  const lifecycle: string[] = [];
  const broker = await startExecutionEnvironmentInstallerBroker({
    containerName: "expert-run-a",
    workspaceKey: "work-123-a1",
    baseImageRef: "team-skill-hub-expert-claude:0.1.1",
    baseImageDigest: "sha256:" + "1".repeat(64),
    initialRevision: 1,
    initialImageRef: "team-skill-hub-env:old-r1",
    initialImageDigest: "sha256:" + "9".repeat(64),
    initialIdentity: "workspace:work-123-a1|rev:1|image:sha256:" + "9".repeat(64),
    onInstallRequested: async () => {
      lifecycle.push("requested");
    },
    onInstallFailed: async () => {
      lifecycle.push("failed");
    },
    dockerCommand: async (args) => {
      calls.push([...args]);
      lifecycle.push("docker:" + String(args[1] ?? args[0]));
      if (args[0] === "image" && args[1] === "inspect") {
        return {
          code: 0,
          stdout: JSON.stringify({
            User: "expert",
            Env: ["PATH=/usr/local/bin:/usr/bin"],
            Entrypoint: ["/usr/local/bin/expert-claude-entrypoint"],
            Cmd: ["--version"],
            WorkingDir: "/workspace",
          }),
          stderr: "",
        };
      }
      if (args[0] === "import") return { code: 0, stdout: "sha256:" + "4".repeat(64), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    onSnapshot: async (snapshot) => {
      lifecycle.push("snapshot");
      snapshots.push(snapshot);
    },
  });
  try {
    const result = await requestExecutionEnvironmentInstall(broker.socketPath, ["jq"]);
    assert.equal(result.revision, 2);
    assert.equal(
      calls.some((args) => args[0] === "exec" && args[3] === "expert-run-a"),
      true,
    );
    assert.equal(snapshots.length, 1);
    assert.equal(
      calls.some((args) => args[0] === "image" && args[1] === "rm" && args[3] === "team-skill-hub-env:old-r1"),
      false,
      "older revisions must remain available while already-dispatched tasks may still reference them",
    );
    assert.equal(broker.current().revision, 2);
    assert.equal(broker.current().identity, result.identity);
    assert.equal(lifecycle[0], "requested");
    assert.ok(lifecycle.indexOf("requested") < lifecycle.findIndex((item) => item.startsWith("docker:")));
    assert.equal(lifecycle.includes("failed"), false);
  } finally {
    const socketPath = broker.socketPath;
    await broker.close();
    await assert.rejects(() => requestExecutionEnvironmentInstall(socketPath, ["jq"]));
  }
});
