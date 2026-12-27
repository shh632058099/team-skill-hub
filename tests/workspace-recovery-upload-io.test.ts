import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WorkspaceRecoveryUpload } from "../src/expert-platform/workspace-recovery-upload.js";

test("upload staging creation failure removes the temporary directory", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-upload-io-"));
  const original = fs.openSync;
  try {
    fs.openSync = (() => { throw new Error("INJECTED_OPEN_FAILURE"); }) as typeof fs.openSync;
    syncBuiltinESMExports();
    assert.throws(() => new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: "0".repeat(64), maxBytes: 10 }), /INJECTED_OPEN_FAILURE/);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    fs.openSync = original;
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("changed staging bytes are rejected at finish", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-upload-io-"));
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881", maxBytes: 10 });
    upload.append(0, Buffer.from("x"));
    fs.writeFileSync(path.join(root, fs.readdirSync(root)[0]!, "data"), "y");
    assert.throws(() => upload.finish(), /INVALID_RECOVERY_UPLOAD/);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("finish rejects a symlink substituted for the staged file", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-upload-io-"));
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881", maxBytes: 10 });
    upload.append(0, Buffer.from("x"));
    const staged = path.join(root, fs.readdirSync(root)[0]!, "data");
    const other = path.join(root, "other");
    fs.writeFileSync(other, "x");
    fs.unlinkSync(staged);
    fs.symlinkSync(other, staged);
    assert.throws(() => upload.finish(), /INVALID_RECOVERY_UPLOAD/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("finish cleans staging when closing the upload descriptor reports failure", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-upload-io-"));
  const original = fs.closeSync;
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881", maxBytes: 10 });
    upload.append(0, Buffer.from("x"));
    fs.closeSync = (fd) => { original(fd); throw new Error("INJECTED_CLOSE_FAILURE"); };
    syncBuiltinESMExports();
    assert.throws(() => upload.finish(), /INJECTED_CLOSE_FAILURE/);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    fs.closeSync = original;
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("abort cleans staging when descriptor close reports failure", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-upload-io-"));
  const original = fs.closeSync;
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: "0".repeat(64), maxBytes: 10 });
    fs.closeSync = (fd) => { original(fd); throw new Error("INJECTED_CLOSE_FAILURE"); };
    syncBuiltinESMExports();
    assert.throws(() => upload.abort(), /INJECTED_CLOSE_FAILURE/);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    fs.closeSync = original;
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("finish rejects a staged file that grew after its size check", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-upload-io-"));
  const original = fs.fstatSync;
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881", maxBytes: 10 });
    upload.append(0, Buffer.from("x"));
    fs.fstatSync = ((fd: number) => {
      const result = original(fd);
      fs.appendFileSync(path.join(root, fs.readdirSync(root)[0]!, "data"), "extra");
      return result;
    }) as typeof fs.fstatSync;
    const originalRead = fs.readFileSync;
    let unboundedRead = false;
    fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => { unboundedRead = true; return originalRead(...args); }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    try {
      assert.throws(() => upload.finish(), /INVALID_RECOVERY_UPLOAD/);
      assert.equal(unboundedRead, false);
    } finally { fs.readFileSync = originalRead; syncBuiltinESMExports(); }
  } finally {
    fs.fstatSync = original;
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("zero-byte write is treated as a failure and cleans staging", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-upload-io-"));
  const original = fs.writeSync;
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: "0".repeat(64), maxBytes: 10 });
    fs.writeSync = (() => 0) as typeof fs.writeSync;
    syncBuiltinESMExports();
    assert.throws(() => upload.append(0, Buffer.from("x")), /RECOVERY_UPLOAD_WRITE_FAILED/);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    fs.writeSync = original;
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("upload write failure aborts and removes staging", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recovery-upload-io-"));
  const original = fs.writeSync;
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: "0".repeat(64), maxBytes: 10 });
    fs.writeSync = (() => { throw new Error("INJECTED_WRITE_FAILURE"); }) as typeof fs.writeSync;
    syncBuiltinESMExports();
    assert.throws(() => upload.append(0, Buffer.from("x")), /INJECTED_WRITE_FAILURE/);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    fs.writeSync = original;
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
