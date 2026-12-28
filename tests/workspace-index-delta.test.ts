import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { compareWorkspaceIndexes, captureWorkspaceIndex, captureRawWorkspaceIndex } from "../src/expert-platform/workspace-index-delta.js";
import type { RemoteCommandTransport } from "../src/expert-platform/remote-command-transport.js";

const record = (mode: string, oid: string, path: string) => `${mode} ${oid} 0\t${path}\0`;
const a = "a".repeat(40),
  b = "b".repeat(40);
test("remote index capture decodes exact bytes and fails closed on command or encoding errors", async () => {
  const bytes = Buffer.from(record("100644", a, "layer/a"));
  const transport: RemoteCommandTransport = {
    exec: async () => ({
      exitCode: 0,
      stdout: bytes.toString("base64"),
      stderr: "",
      timedOut: false,
      cancelled: false,
      durationMs: 1,
    }),
    writeSecretFile: async () => {},
    removeFile: async () => {},
  };
  assert.deepEqual(await captureWorkspaceIndex(transport, "/repo"), bytes);
  const bad = {
    ...transport,
    exec: async () => ({
      exitCode: 0,
      stdout: "invalid!",
      stderr: "",
      timedOut: false,
      cancelled: false,
      durationMs: 1,
    }),
  };
  await assert.rejects(() => captureWorkspaceIndex(bad, "/repo"), /WORKSPACE_INDEX_CAPTURE_FAILED/);
  const failed = { ...transport, exec: async () => ({ exitCode: 1, stdout: "", stderr: "git failed", timedOut: false, cancelled: false, durationMs: 1 }) };
  await assert.rejects(() => captureWorkspaceIndex(failed, "/repo"), /WORKSPACE_INDEX_CAPTURE_FAILED/);
  for (const failure of [{ timedOut: true, cancelled: false }, { timedOut: false, cancelled: true }]) {
    const interrupted = {
      ...transport,
      exec: async (request: Parameters<RemoteCommandTransport["exec"]>[0]) => {
        assert.equal(request.timeoutMs, 30_000);
        return { exitCode: 0, stdout: bytes.toString("base64"), stderr: "", ...failure, durationMs: 1 };
      },
    };
    await assert.rejects(() => captureWorkspaceIndex(interrupted, "/repo"), /WORKSPACE_INDEX_CAPTURE_FAILED/);
  }
});

test("raw index capture rejects a truncated Git index header", async () => {
  const transport: RemoteCommandTransport = {
    exec: async () => ({ exitCode: 0, stdout: Buffer.from("DI").toString("base64"), stderr: "", timedOut: false, cancelled: false, durationMs: 1 }),
    writeSecretFile: async () => {},
    removeFile: async () => {},
  };
  await assert.rejects(() => captureRawWorkspaceIndex(transport, "/repo"), /WORKSPACE_RAW_INDEX_CAPTURE_FAILED/);
});

test("recovery index capture rejects drift from the observed baseline", async () => {
  const header = Buffer.alloc(12);
  header.write("DIRC");
  header.writeUInt32BE(2, 4);
  const bytes = Buffer.concat([header, createHash("sha1").update(header).digest()]);
  const transport: RemoteCommandTransport = {
    exec: async () => ({ exitCode: 0, stdout: bytes.toString("base64"), stderr: "", timedOut: false, cancelled: false, durationMs: 1 }),
    writeSecretFile: async () => {}, removeFile: async () => {},
  };
  const observed = createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual(await captureRawWorkspaceIndex(transport, "/repo", observed), bytes);
  await assert.rejects(() => captureRawWorkspaceIndex(transport, "/repo", "f".repeat(64)), /WORKSPACE_BASELINE_INDEX_DRIFT/);
});

test("index delta compares exact entries without treating preexisting staged paths as new", () => {
  const before = record("100644", a, "layer/old") + record("100644", a, "layer/changed");
  const after =
    record("100644", a, "layer/old") + record("100755", b, "layer/changed") + record("100644", a, "layer/new");
  const bytes = (value: string) => Buffer.from(value);
  assert.deepEqual(compareWorkspaceIndexes(bytes(before), bytes(after)), ["layer/changed", "layer/new"]);
  assert.deepEqual(compareWorkspaceIndexes(bytes(before), bytes(before)), []);
  assert.throws(
    () => compareWorkspaceIndexes(bytes(before), bytes(`100644 ${a} 1\tlayer/conflict\0`)),
    /INVALID_WORKSPACE_INDEX/,
  );
  assert.throws(
    () => compareWorkspaceIndexes(bytes(before), bytes(record("100644", a, "../outside"))),
    /INVALID_WORKSPACE_INDEX/,
  );
  assert.throws(() => compareWorkspaceIndexes(bytes(before), Buffer.from([255, 0])), /INVALID_WORKSPACE_INDEX/);
});
