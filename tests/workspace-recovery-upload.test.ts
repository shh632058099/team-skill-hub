import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WorkspaceRecoveryUpload } from "../src/expert-platform/workspace-recovery-upload.js";

test("bounded upload accepts ordered chunks only after exact length and digest verification", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    const bytes = Buffer.from("recovery data");
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: bytes.length, digest: createHash("sha256").update(bytes).digest("hex"), maxBytes: 1024 });
    upload.append(0, bytes.subarray(0, 4));
    upload.append(1, bytes.subarray(4));
    assert.deepEqual(upload.finish(), bytes);
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("upload permits a validated empty payload without chunks", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 0, digest: createHash("sha256").update("").digest("hex"), maxBytes: 10 });
    assert.deepEqual(upload.finish(), Buffer.alloc(0));
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("upload rejects chunks exceeding the declared remaining total", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: "0".repeat(64), maxBytes: 10 });
    assert.throws(() => upload.append(0, Buffer.from("xy")), /INVALID_RECOVERY_UPLOAD/);
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("upload rejects digest objects even when their string conversion resembles a digest", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    const digest = { toString: () => "0".repeat(64) } as unknown as string;
    assert.throws(() => new WorkspaceRecoveryUpload(root, { totalBytes: 0, digest, maxBytes: 10 }), /INVALID_RECOVERY_UPLOAD/);
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("upload rejects invalid digest types with a validation error", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    assert.throws(() => new WorkspaceRecoveryUpload(root, { totalBytes: 0, digest: null as unknown as string, maxBytes: 10 }), /INVALID_RECOVERY_UPLOAD/);
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("upload finish rejects truncated input and removes staging", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 2, digest: "0".repeat(64), maxBytes: 10 });
    upload.append(0, Buffer.from("x"));
    assert.throws(() => upload.finish(), /INVALID_RECOVERY_UPLOAD/);
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("upload rejects a symlinked staging root", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    const target = path.join(root, "target");
    mkdirSync(target);
    const link = path.join(root, "link");
    symlinkSync(target, link);
    assert.throws(() => new WorkspaceRecoveryUpload(link, { totalBytes: 1, digest: "0".repeat(64), maxBytes: 10 }), /INVALID_RECOVERY_UPLOAD_ROOT/);
    assert.deepEqual(readdirSync(target), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("upload rejects a staging root accessible to other users", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    chmodSync(root, 0o755);
    assert.throws(() => new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: "0".repeat(64), maxBytes: 10 }), /INVALID_RECOVERY_UPLOAD_ROOT/);
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("out of order chunk aborts and removes staging", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: "0".repeat(64), maxBytes: 10 });
    assert.throws(() => upload.append(1, Buffer.from("x")), /INVALID_RECOVERY_UPLOAD/);
    assert.deepEqual(readdirSync(root), []);
    assert.throws(() => upload.append(0, Buffer.from("x")), /INVALID_RECOVERY_UPLOAD/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("empty chunk aborts upload instead of allowing unbounded messages", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: "0".repeat(64), maxBytes: 10 });
    assert.throws(() => upload.append(0, Buffer.alloc(0)), /INVALID_RECOVERY_UPLOAD/);
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("aborting after successful finish never removes a replacement directory", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: createHash("sha256").update("x").digest("hex"), maxBytes: 10 });
    const directory = readdirSync(root)[0]!;
    upload.append(0, Buffer.from("x"));
    upload.finish();
    mkdirSync(path.join(root, directory));
    upload.abort();
    assert.deepEqual(readdirSync(root), [directory]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("upload rejects a chunk larger than one MiB and cleans staging", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 1024 * 1024 + 1, digest: "0".repeat(64), maxBytes: 2 * 1024 * 1024 });
    assert.throws(() => upload.append(0, Buffer.alloc(1024 * 1024 + 1)), /INVALID_RECOVERY_UPLOAD/);
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("upload rejects an overlarge configured total limit before staging", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    assert.throws(() => new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: "0".repeat(64), maxBytes: Number.MAX_SAFE_INTEGER }), /INVALID_RECOVERY_UPLOAD/);
    assert.deepEqual(readdirSync(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("upload snapshots its declared digest and length", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    const options = { totalBytes: 1, digest: createHash("sha256").update("x").digest("hex"), maxBytes: 10 };
    const upload = new WorkspaceRecoveryUpload(root, options);
    options.digest = "0".repeat(64);
    upload.append(0, Buffer.from("x"));
    assert.deepEqual(upload.finish(), Buffer.from("x"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("failed digest verification cleans staging and cannot be reused", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "recovery-upload-"));
  try {
    const upload = new WorkspaceRecoveryUpload(root, { totalBytes: 1, digest: "0".repeat(64), maxBytes: 10 });
    upload.append(0, Buffer.from("x"));
    assert.throws(() => upload.finish(), /INVALID_RECOVERY_UPLOAD/);
    assert.deepEqual(readdirSync(root), []);
    assert.throws(() => upload.append(1, Buffer.from("x")), /INVALID_RECOVERY_UPLOAD/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
