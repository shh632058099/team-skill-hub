import { createHash, type Hash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import path from "node:path";

/** Experimental staging primitive only. Not safe for production integration: ancestor races, aggregate quotas,
 * crash cleanup, authenticated claims, and durable artifact promotion are not implemented. */
export class WorkspaceRecoveryUpload {
  private readonly directory: string;
  private readonly file: string;
  private readonly fd: number;
  private readonly hash: Hash = createHash("sha256");
  private sequence = 0;
  private received = 0;
  private closed = false;
  private readonly options: { totalBytes: number; digest: string; maxBytes: number };

  constructor(root: string, options: { totalBytes: number; digest: string; maxBytes: number }) {
    if (!Number.isSafeInteger(options.totalBytes) || options.totalBytes < 0 || !Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1 || options.maxBytes > 64 * 1024 * 1024 || options.totalBytes > options.maxBytes || typeof options.digest !== "string" || !/^[a-f0-9]{64}$/.test(options.digest)) throw new Error("INVALID_RECOVERY_UPLOAD");
    if (!path.isAbsolute(root) || path.normalize(root) !== root) throw new Error("INVALID_RECOVERY_UPLOAD_ROOT");
    let current = path.parse(root).root;
    for (const component of root.slice(current.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, component);
      const info = lstatSync(current);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("INVALID_RECOVERY_UPLOAD_ROOT");
    }
    const rootInfo = lstatSync(root);
    if ((rootInfo.mode & 0o077) !== 0 || (typeof process.geteuid === "function" && rootInfo.uid !== process.geteuid())) throw new Error("INVALID_RECOVERY_UPLOAD_ROOT");
    this.options = { ...options };
    this.directory = mkdtempSync(path.join(root, ".upload-"));
    this.file = path.join(this.directory, "data");
    try { this.fd = openSync(this.file, "wx", 0o600); }
    catch (error) { rmSync(this.directory, { recursive: true, force: true }); throw error; }
  }

  append(sequence: number, bytes: Buffer): void {
    if (this.closed || sequence !== this.sequence || !Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > 1024 * 1024 || this.received + bytes.length > this.options.totalBytes) {
      this.abort();
      throw new Error("INVALID_RECOVERY_UPLOAD");
    }
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const written = writeSync(this.fd, bytes, offset, bytes.length - offset);
        if (written <= 0) throw new Error("RECOVERY_UPLOAD_WRITE_FAILED");
        offset += written;
      }
      this.hash.update(bytes);
      this.received += bytes.length;
      this.sequence++;
    } catch (error) {
      this.abort();
      throw error;
    }
  }

  finish(): Buffer {
    if (this.closed || this.received !== this.options.totalBytes || this.hash.digest("hex") !== this.options.digest) {
      this.abort();
      throw new Error("INVALID_RECOVERY_UPLOAD");
    }
    this.closed = true;
    try {
      closeSync(this.fd);
      let fd: number;
      try { fd = openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW); }
      catch { throw new Error("INVALID_RECOVERY_UPLOAD"); }
      try {
        const info = fstatSync(fd);
        if (!info.isFile() || (info.mode & 0o777) !== 0o600 || info.size !== this.options.totalBytes) throw new Error("INVALID_RECOVERY_UPLOAD");
        const bytes = Buffer.alloc(this.options.totalBytes + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const count = readSync(fd, bytes, offset, bytes.length - offset, null);
          if (count === 0) break;
          offset += count;
        }
        if (offset !== this.options.totalBytes || createHash("sha256").update(bytes.subarray(0, offset)).digest("hex") !== this.options.digest) throw new Error("INVALID_RECOVERY_UPLOAD");
        return bytes.subarray(0, offset);
      } finally { closeSync(fd); }
    } finally { rmSync(this.directory, { recursive: true, force: true }); }
  }

  abort(): void {
    if (this.closed) return;
    this.closed = true;
    try { closeSync(this.fd); }
    finally { rmSync(this.directory, { recursive: true, force: true }); }
  }
}
