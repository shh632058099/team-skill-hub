import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  RemoteCommandTransport,
  TransportExecRequest,
  TransportExecResult,
} from "../src/expert-platform/remote-command-transport.js";
import {
  matchAuthorizedRepositoryScopes,
  resolveWorkspaceRepositoryScopes,
} from "../src/expert-platform/workspace-repository-set.js";

class ScopeTransport implements RemoteCommandTransport {
  async exec(request: TransportExecRequest): Promise<TransportExecResult> {
    const output = (stdout: string, exitCode = 0): TransportExecResult => ({
      exitCode,
      stdout,
      stderr: exitCode ? "missing" : "",
      durationMs: 1,
      timedOut: false,
      cancelled: false,
    });
    if (request.argv[0] === "test" && request.argv[1] === "-d") {
      return request.argv[2]?.includes("regular-file") ? output("", 1) : output("");
    }
    if (request.argv[0] === "realpath") {
      const requested = request.argv.at(-1)!;
      if (requested.includes("missing")) return output("", 1);
      if (requested.includes("escape")) return output("/outside/escape\n");
      return output(requested + "\n");
    }
    if (request.argv[0] === "git" && request.argv[1] === "rev-parse") {
      const cwd = request.cwd!;
      if (cwd.includes("no-git")) return output("", 1);
      if (cwd.includes("/bsp/meta-board")) return output("/ws/demo/bsp\n");
      if (cwd.includes("/bsp/other")) return output("/ws/demo/bsp\n");
      if (cwd.includes("/meta-app")) return output("/ws/demo\n");
      if (cwd.includes("/meta-common")) return output("/ws/demo/meta-common\n");
      return output("/outside/repo\n");
    }
    throw new Error("unexpected command");
  }
  async writeSecretFile(): Promise<void> {}
  async removeFile(): Promise<void> {}
}

test("repository scopes group authorized paths by Git root and keep nested repositories separate", async () => {
  const scopes = await resolveWorkspaceRepositoryScopes(new ScopeTransport(), "/ws/demo", [
    "meta-app",
    "bsp/meta-board",
    "bsp/other",
    "meta-common",
  ]);
  assert.deepEqual(scopes, [
    { repositoryPath: ".", repositoryRoot: "/ws/demo", editablePaths: ["meta-app"] },
    { repositoryPath: "bsp", repositoryRoot: "/ws/demo/bsp", editablePaths: ["meta-board", "other"] },
    { repositoryPath: "meta-common", repositoryRoot: "/ws/demo/meta-common", editablePaths: ["."] },
  ]);
});

test("repository discovery rejects a noncanonical workspace root", async () => {
  await assert.rejects(() => resolveWorkspaceRepositoryScopes(new ScopeTransport(), "/ws/../ws/demo", ["meta-app"]), /INVALID_WORKSPACE_REPOSITORY_SCOPE/);
});

test("repository discovery rejects interrupted or malformed remote path results", async () => {
  for (const result of [
    { stdout: "/ws/demo/meta-app\n", timedOut: true, cancelled: false },
    { stdout: "/ws/demo/meta-app\n", timedOut: false, cancelled: true },
    { stdout: "\n", timedOut: false, cancelled: false },
    { stdout: "relative/path\n", timedOut: false, cancelled: false },
    { stdout: " /ws/demo/meta-app\n", timedOut: false, cancelled: false },
    { stdout: "/ws/demo/meta-app\nextra\n", timedOut: false, cancelled: false },
  ]) {
    const base = new ScopeTransport();
    const transport: RemoteCommandTransport = {
      exec: async (request) => request.argv[0] === "realpath"
        ? { exitCode: 0, stderr: "", durationMs: 1, ...result }
        : base.exec(request),
      writeSecretFile: async () => {}, removeFile: async () => {},
    };
    await assert.rejects(() => resolveWorkspaceRepositoryScopes(transport, "/ws/demo", ["meta-app"]));
  }
  for (const stdout of [" /ws/demo\n", "relative\n", "/ws/demo\nextra\n", "\n"]) {
    const base = new ScopeTransport();
    const transport: RemoteCommandTransport = {
      exec: async (request) => {
        const result = await base.exec(request);
        return request.argv[0] === "git" ? { ...result, stdout } : result;
      },
      writeSecretFile: async () => {}, removeFile: async () => {},
    };
    await assert.rejects(() => resolveWorkspaceRepositoryScopes(transport, "/ws/demo", ["meta-app"]));
  }
  for (const command of ["test", "git"]) {
    for (const failure of [{ timedOut: true, cancelled: false }, { timedOut: false, cancelled: true }]) {
      const base = new ScopeTransport();
      const transport: RemoteCommandTransport = {
        exec: async (request) => {
          const result = await base.exec(request);
          return request.argv[0] === command ? { ...result, ...failure } : result;
        },
        writeSecretFile: async () => {}, removeFile: async () => {},
      };
      await assert.rejects(() => resolveWorkspaceRepositoryScopes(transport, "/ws/demo", ["meta-app"]));
    }
  }
});

test("observed repository scopes must exactly match server authorization", () => {
  const authorized = [
    { repositoryId: "a", repositoryPath: ".", editablePaths: ["meta-app"] },
    { repositoryId: "b", repositoryPath: "bsp", editablePaths: ["meta-board"] },
  ];
  const observed = [
    { repositoryPath: ".", repositoryRoot: "/ws/demo", editablePaths: ["meta-app"] },
    { repositoryPath: "bsp", repositoryRoot: "/ws/demo/bsp", editablePaths: ["meta-board"] },
  ];
  assert.deepEqual(
    matchAuthorizedRepositoryScopes(authorized, observed, "/ws/demo").map((entry) => entry.repositoryId),
    ["a", "b"],
  );
  assert.throws(() => matchAuthorizedRepositoryScopes([{ ...authorized[0]!, repositoryId: "a\u0000b" }, authorized[1]!], observed, "/ws/demo"), /WORKSPACE_REPOSITORY_SCOPE_MISMATCH/);
  assert.throws(
    () => matchAuthorizedRepositoryScopes(authorized, observed.slice(0, 1), "/ws/demo"),
    /WORKSPACE_REPOSITORY_SCOPE_MISMATCH/,
  );
  assert.throws(
    () =>
      matchAuthorizedRepositoryScopes(
        authorized,
        [observed[0]!, { ...observed[1]!, editablePaths: ["."] }],
        "/ws/demo",
      ),
    /WORKSPACE_REPOSITORY_SCOPE_MISMATCH/,
  );
  assert.throws(
    () => matchAuthorizedRepositoryScopes(authorized, [observed[0]!, observed[0]!], "/ws/demo"),
    /WORKSPACE_REPOSITORY_SCOPE_MISMATCH/,
  );
  assert.throws(
    () =>
      matchAuthorizedRepositoryScopes(
        authorized,
        [observed[0]!, { ...observed[1]!, repositoryRoot: "/ws/demo" }],
        "/ws/demo",
      ),
    /WORKSPACE_REPOSITORY_SCOPE_MISMATCH/,
  );
  assert.throws(
    () =>
      matchAuthorizedRepositoryScopes(
        authorized,
        [observed[0]!, { ...observed[1]!, repositoryRoot: "/outside/bsp" }],
        "/ws/demo",
      ),
    /WORKSPACE_REPOSITORY_SCOPE_MISMATCH/,
  );
});

test("repository scopes reject missing, escaping, and non-Git editable paths", async () => {
  const transport = new ScopeTransport();
  await assert.rejects(
    resolveWorkspaceRepositoryScopes(transport, "/ws/demo", ["missing"]),
    /REMOTE_EDITABLE_PATH_MISSING/,
  );
  await assert.rejects(
    resolveWorkspaceRepositoryScopes(transport, "/ws/demo", ["escape"]),
    /REMOTE_EDITABLE_PATH_ESCAPES_WORKSPACE/,
  );
  await assert.rejects(
    resolveWorkspaceRepositoryScopes(transport, "/ws/demo", ["no-git"]),
    /REMOTE_EDITABLE_PATH_NOT_IN_GIT_REPOSITORY/,
  );
  await assert.rejects(
    resolveWorkspaceRepositoryScopes(transport, "/ws/demo", ["../outside"]),
    /INVALID_EDITABLE_PATH/,
  );
  await assert.rejects(
    resolveWorkspaceRepositoryScopes(transport, "/ws/demo", ["regular-file"]),
    /REMOTE_EDITABLE_PATH_NOT_DIRECTORY/,
  );
});
