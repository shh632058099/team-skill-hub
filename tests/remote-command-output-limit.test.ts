import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SshCommandTransport } from "../src/expert-platform/remote-command-transport.js";
import type { SshTargetConfig } from "../src/expert-platform/ssh-target-config.js";

test("SSH transport terminates a process whose stdout exceeds its requested limit", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ssh-output-limit-"));
  const previousPath = process.env.PATH;
  try {
    const ssh = path.join(root, "ssh");
    writeFileSync(ssh, "#!/bin/sh\nprintf '0123456789abcdef'\n");
    chmodSync(ssh, 0o700);
    process.env.PATH = `${root}:${previousPath ?? ""}`;
    const target = { host: "localhost", port: 22, user: "worker", privateKeyPath: "/key", knownHostsPath: "/known" } as SshTargetConfig;
    const transport = new SshCommandTransport(target);
    const result = await transport.exec({ argv: ["true"], maxStdoutBytes: 8 } as Parameters<typeof transport.exec>[0] & { maxStdoutBytes: number });
    assert.equal(result.exitCode, null);
    assert.ok(Buffer.byteLength(result.stdout) <= 8);
    writeFileSync(ssh, "#!/bin/sh\nprintf '0123456789abcdef' >&2\n");
    const stderrResult = await transport.exec({ argv: ["true"], maxStderrBytes: 8 });
    assert.equal(stderrResult.exitCode, null);
    assert.ok(Buffer.byteLength(stderrResult.stderr) <= 8);
    writeFileSync(ssh, "#!/bin/sh\nprintf '\\303\\251\\303\\251'\n");
    const utf8 = await transport.exec({ argv: ["true"], maxStdoutBytes: 4 });
    assert.equal(utf8.exitCode, 0);
    assert.equal(utf8.stdout, "éé");
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  }
});
