import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export type WorkspaceRecoveryEntryInput =
  | { pathBytes: Buffer; baselineState: "absent"; type?: never; mode?: never }
  | { pathBytes: Buffer; baselineState?: "present"; type: "file"; mode: number; content: Buffer }
  | { pathBytes: Buffer; baselineState?: "present"; type: "symlink"; mode: number; linkTargetBytes: Buffer }
  | { pathBytes: Buffer; baselineState?: "present"; type: "directory"; mode: number };

export interface WorkspaceRecoveryRepositoryInput {
  repositoryId: string;
  repositoryPath: string;
  baseCommit: string;
  branch: string;
  detached: boolean;
  indexBytes: Buffer;
  entries: WorkspaceRecoveryEntryInput[];
}

export interface WorkspaceRecoveryArtifactInput {
  physicalWorkspaceId: string;
  workItemId: string;
  workAttemptId: string;
  workspaceKey: string;
  repositories: WorkspaceRecoveryRepositoryInput[];
}

export interface WorkspaceRecoveryArtifactRef {
  version: 1;
  artifactId: string;
  manifestDigest: string;
  createdAt: number;
  byteLength: number;
}

type StoredBlob = { file: string; digest: string; byteLength: number };
type StoredEntry = {
  pathBase64: string;
  baselineState?: "absent" | "present";
  type?: "file" | "symlink" | "directory";
  mode?: number;
  blob?: StoredBlob;
};
type StoredRepository = {
  repositoryId: string;
  repositoryPath: string;
  baseCommit: string;
  branch: string;
  detached: boolean;
  index: StoredBlob;
  entries: StoredEntry[];
};
type StoredManifest = {
  version: 1;
  createdAt?: number;
  physicalWorkspaceId: string;
  workItemId: string;
  workAttemptId: string;
  workspaceKey: string;
  repositories: StoredRepository[];
};

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SAFE_REPOSITORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const GIT_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function syncPath(file: string): void {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function validateInput(input: unknown): asserts input is WorkspaceRecoveryArtifactInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("INVALID_RECOVERY_ARTIFACT");
  const candidate = input as Partial<WorkspaceRecoveryArtifactInput>;
  if (typeof candidate.physicalWorkspaceId !== "string" || typeof candidate.workItemId !== "string" ||
      typeof candidate.workAttemptId !== "string" || typeof candidate.workspaceKey !== "string" ||
      candidate.physicalWorkspaceId.includes("\0") || !path.posix.isAbsolute(candidate.physicalWorkspaceId) ||
      path.posix.normalize(candidate.physicalWorkspaceId) !== candidate.physicalWorkspaceId ||
      [candidate.workItemId, candidate.workAttemptId, candidate.workspaceKey].some((id) => !SAFE_ID.test(id)) ||
      !Array.isArray(candidate.repositories) || candidate.repositories.length === 0) {
    throw new Error("INVALID_RECOVERY_ARTIFACT");
  }
  const repositoryIds = new Set<string>();
  const repositoryPaths = new Set<string>();
  for (const repository of candidate.repositories) {
    if (!repository || typeof repository !== "object" || Array.isArray(repository) ||
        typeof repository.repositoryId !== "string" || !SAFE_REPOSITORY_ID.test(repository.repositoryId) || repositoryIds.has(repository.repositoryId) ||
        !repository.repositoryPath || path.posix.isAbsolute(repository.repositoryPath) ||
        path.posix.normalize(repository.repositoryPath) !== repository.repositoryPath ||
        repository.repositoryPath.split("/").some((part) => !part || part === "..") ||
        repositoryPaths.has(repository.repositoryPath) || !GIT_OID.test(repository.baseCommit) ||
        !repository.branch || /[\0\r\n]/.test(repository.branch) || typeof repository.detached !== "boolean" ||
        !Buffer.isBuffer(repository.indexBytes) || !Array.isArray(repository.entries)) {
      throw new Error("INVALID_RECOVERY_ARTIFACT");
    }
    repositoryIds.add(repository.repositoryId);
    repositoryPaths.add(repository.repositoryPath);
    const paths = new Set<string>();
    if (repository.entries.some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry)))
      throw new Error("INVALID_RECOVERY_ARTIFACT");
    const nonDirectories = new Set(repository.entries
      .filter((entry) => entry.baselineState === "absent" || entry.type !== "directory")
      .filter((entry) => Buffer.isBuffer(entry.pathBytes))
      .map((entry) => entry.pathBytes.toString("base64")));
    for (const entry of repository.entries) {
      if (!Buffer.isBuffer(entry.pathBytes) || entry.pathBytes.length === 0 || entry.pathBytes.includes(0) ||
          entry.pathBytes[0] === 0x2f ||
          paths.has(entry.pathBytes.toString("base64"))) {
        throw new Error("INVALID_RECOVERY_ARTIFACT");
      }
      const parts = entry.pathBytes.toString("latin1").split("/");
      if (parts.some((part) => part === "" || part === "." || part === "..")) throw new Error("INVALID_RECOVERY_ARTIFACT");
      for (let i = 1; i < parts.length; i++) {
        if (nonDirectories.has(Buffer.from(parts.slice(0, i).join("/"), "latin1").toString("base64")))
          throw new Error("INVALID_RECOVERY_ARTIFACT");
      }
      paths.add(entry.pathBytes.toString("base64"));
      if (entry.baselineState === "absent") {
        if (entry.type !== undefined || entry.mode !== undefined || "content" in entry || "linkTargetBytes" in entry)
          throw new Error("INVALID_RECOVERY_ARTIFACT");
        continue;
      }
      if ((entry.baselineState !== undefined && entry.baselineState !== "present") ||
          !Number.isSafeInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o177777) throw new Error("INVALID_RECOVERY_ARTIFACT");
      if (entry.type === "file" && (!Buffer.isBuffer(entry.content) || "linkTargetBytes" in entry || (entry.mode & 0o170000) !== 0o100000))
        throw new Error("INVALID_RECOVERY_ARTIFACT");
      if (entry.type === "symlink" && (!Buffer.isBuffer(entry.linkTargetBytes) || entry.linkTargetBytes.length === 0 || entry.linkTargetBytes.includes(0) || "content" in entry || (entry.mode & 0o170000) !== 0o120000))
        throw new Error("INVALID_RECOVERY_ARTIFACT");
      if (entry.type === "directory" && ((entry as { content?: unknown }).content !== undefined || (entry as { linkTargetBytes?: unknown }).linkTargetBytes !== undefined || (entry.mode & 0o170000) !== 0o040000))
        throw new Error("INVALID_RECOVERY_ARTIFACT");
      if (entry.type !== "file" && entry.type !== "symlink" && entry.type !== "directory")
        throw new Error("INVALID_RECOVERY_ARTIFACT");
    }
  }
}

export class WorkspaceRecoveryArtifactStore {
  private readonly root: string;

  constructor(root: string) {
    if (!path.isAbsolute(root) || path.normalize(root) !== root || root === path.parse(root).root)
      throw new Error("INVALID_RECOVERY_ARTIFACT_ROOT");
    this.root = root;
    let current = path.parse(root).root;
    for (const component of root.slice(current.length).split(path.sep)) {
      const parent = current;
      current = path.join(current, component);
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const componentInfo = lstatSync(current);
      if (!componentInfo.isDirectory() || componentInfo.isSymbolicLink()) throw new Error("INVALID_RECOVERY_ARTIFACT_ROOT");
      syncPath(current);
      syncPath(parent);
    }
    const info = lstatSync(root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("INVALID_RECOVERY_ARTIFACT_ROOT");
    chmodSync(root, 0o700);
  }

  create(rawInput: unknown): WorkspaceRecoveryArtifactRef {
    validateInput(rawInput);
    const input = rawInput;
    const temp = mkdtempSync(path.join(this.root, ".recovery-tmp-"));
    chmodSync(temp, 0o700);
    try {
      const blobByDigest = new Map<string, StoredBlob>();
      const storeBlob = (bytes: Buffer): StoredBlob => {
        const hash = digest(bytes);
        const existing = blobByDigest.get(hash);
        if (existing) return existing;
        const blob: StoredBlob = { file: `blob-${hash}.bin`, digest: hash, byteLength: bytes.length };
        writeFileSync(path.join(temp, blob.file), bytes, { flag: "wx", mode: 0o600 });
        chmodSync(path.join(temp, blob.file), 0o600);
        syncPath(path.join(temp, blob.file));
        blobByDigest.set(hash, blob);
        return blob;
      };
      const repositories: StoredRepository[] = input.repositories.map((repository) => ({
        repositoryId: repository.repositoryId,
        repositoryPath: repository.repositoryPath,
        baseCommit: repository.baseCommit.toLowerCase(),
        branch: repository.branch,
        detached: repository.detached,
        index: storeBlob(repository.indexBytes),
        entries: [...repository.entries].sort((left, right) => Buffer.compare(left.pathBytes, right.pathBytes)).map((entry): StoredEntry => ({
          pathBase64: entry.pathBytes.toString("base64"),
          ...(entry.baselineState ? { baselineState: entry.baselineState } : {}),
          ...(entry.type !== undefined ? { type: entry.type, mode: entry.mode } : {}),
          ...(entry.type === "file" ? { blob: storeBlob(entry.content) } : {}),
          ...(entry.type === "symlink" ? { blob: storeBlob(entry.linkTargetBytes) } : {}),
        })),
      }));
      const manifest: StoredManifest = {
        version: 1,
        physicalWorkspaceId: input.physicalWorkspaceId,
        workItemId: input.workItemId,
        workAttemptId: input.workAttemptId,
        workspaceKey: input.workspaceKey,
        repositories,
      };
      const identityBytes = Buffer.from(JSON.stringify(manifest));
      const artifactId = digest(Buffer.concat([Buffer.from("workspace-recovery-v1\0"), identityBytes]));
      manifest.createdAt = Date.now();
      const manifestBytes = Buffer.from(JSON.stringify(manifest));
      const manifestDigest = digest(manifestBytes);
      const manifestPath = path.join(temp, "manifest.json");
      writeFileSync(manifestPath, manifestBytes, { flag: "wx", mode: 0o600 });
      chmodSync(manifestPath, 0o600);
      syncPath(manifestPath);
      syncPath(temp);
      const finalPath = path.join(this.root, artifactId);
      if (lstatSyncSafe(finalPath)) {
        const verified = this.verify(artifactId);
        for (const blob of blobByDigest.values()) syncPath(path.join(finalPath, blob.file));
        syncPath(path.join(finalPath, "manifest.json"));
        syncPath(finalPath);
        syncPath(this.root);
        rmSync(temp, { recursive: true, force: true });
        return verified;
      }
      renameSync(temp, finalPath);
      syncPath(this.root);
      const verified = this.verify(artifactId);
      if (verified.manifestDigest !== manifestDigest) throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH");
      return verified;
    } catch (error) {
      rmSync(temp, { recursive: true, force: true });
      throw error;
    }
  }

  inspect(artifactId: string, expectedManifestDigest?: string): WorkspaceRecoveryArtifactInput {
    const reference = this.verify(artifactId);
    if (expectedManifestDigest !== undefined && reference.manifestDigest !== expectedManifestDigest)
      throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH");
    const manifest = this.readManifest(artifactId, reference.manifestDigest);
    const directory = this.artifactPath(artifactId);
    return {
      physicalWorkspaceId: manifest.physicalWorkspaceId,
      workItemId: manifest.workItemId,
      workAttemptId: manifest.workAttemptId,
      workspaceKey: manifest.workspaceKey,
      repositories: manifest.repositories.map((repository) => ({
        repositoryId: repository.repositoryId,
        repositoryPath: repository.repositoryPath,
        baseCommit: repository.baseCommit,
        branch: repository.branch,
        detached: repository.detached,
        indexBytes: this.readVerifiedBlob(directory, repository.index),
        entries: repository.entries.map((entry) => {
          const pathBytes = Buffer.from(entry.pathBase64, "base64");
          if (entry.baselineState === "absent") return { pathBytes, baselineState: "absent" as const };
          const bytes = entry.blob ? this.readVerifiedBlob(directory, entry.blob) : undefined;
          const baselineState = entry.baselineState === "present" ? { baselineState: "present" as const } : {};
          if (entry.type === "file") return { pathBytes, ...baselineState, type: "file" as const, mode: entry.mode!, content: bytes! };
          if (entry.type === "symlink") return { pathBytes, ...baselineState, type: "symlink" as const, mode: entry.mode!, linkTargetBytes: bytes! };
          return { pathBytes, ...baselineState, type: "directory" as const, mode: entry.mode! };
        }),
      })),
    };
  }

  verify(artifactId: string): WorkspaceRecoveryArtifactRef {
    const directory = this.artifactPath(artifactId);
    const directoryInfo = lstatSync(directory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink() || (directoryInfo.mode & 0o777) !== 0o700)
      throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH");
    const manifestPath = path.join(directory, "manifest.json");
    const manifestInfo = lstatSync(manifestPath);
    if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink() || (manifestInfo.mode & 0o777) !== 0o600)
      throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH");
    const manifestBytes = readFileSync(manifestPath);
    const manifestDigest = digest(manifestBytes);
    let manifest: StoredManifest;
    try { manifest = JSON.parse(manifestBytes.toString("utf8")) as StoredManifest; }
    catch { throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH"); }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH");
    const { createdAt, ...identity } = manifest;
    const identityBytes = createdAt === undefined ? manifestBytes : Buffer.from(JSON.stringify(identity));
    if (digest(Buffer.concat([Buffer.from("workspace-recovery-v1\0"), identityBytes])) !== artifactId ||
        (createdAt !== undefined && (!Number.isSafeInteger(createdAt) || createdAt <= 0)) ||
        manifest.version !== 1 || !Array.isArray(manifest.repositories)) throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH");
    let byteLength = 0;
    const countedBlobs = new Set<string>();
    for (const repository of manifest.repositories) {
      const blobs = [repository.index, ...repository.entries.flatMap((entry) => entry.blob ? [entry.blob] : [])];
      for (const blob of blobs) {
        const blobPath = path.join(directory, blob.file);
        const info = lstatSync(blobPath);
        if (!/^blob-[a-f0-9]{64}\.bin$/.test(blob.file) || !info.isFile() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o600)
          throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH");
        const bytes = readFileSync(blobPath);
        if (bytes.length !== blob.byteLength || digest(bytes) !== blob.digest || blob.file !== `blob-${blob.digest}.bin`)
          throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH");
        if (!countedBlobs.has(blob.file)) {
          countedBlobs.add(blob.file);
          byteLength += bytes.length;
        }
      }
    }
    return { version: 1, artifactId, manifestDigest, createdAt: createdAt ?? 0, byteLength };
  }

  readEntry(artifactId: string, repositoryId: string, pathBytes: Buffer): { type: StoredEntry["type"]; mode: number; content?: Buffer; linkTargetBytes?: Buffer } {
    const reference = this.verify(artifactId);
    const manifest = this.readManifest(artifactId, reference.manifestDigest);
    const repository = manifest.repositories.find((item) => item.repositoryId === repositoryId);
    const entry = repository?.entries.find((item) => item.pathBase64 === pathBytes.toString("base64"));
    if (!entry || entry.baselineState === "absent") throw new Error("RECOVERY_ARTIFACT_ENTRY_NOT_FOUND");
    const bytes = entry.blob ? this.readVerifiedBlob(this.artifactPath(artifactId), entry.blob) : undefined;
    return {
      type: entry.type,
      mode: entry.mode!,
      ...(entry.type === "file" && bytes ? { content: bytes } : {}),
      ...(entry.type === "symlink" && bytes ? { linkTargetBytes: bytes } : {}),
    };
  }

  readRepositoryIndex(artifactId: string, repositoryId: string): Buffer {
    const reference = this.verify(artifactId);
    const repository = this.readManifest(artifactId, reference.manifestDigest).repositories.find((item) => item.repositoryId === repositoryId);
    if (!repository) throw new Error("RECOVERY_ARTIFACT_REPOSITORY_NOT_FOUND");
    return this.readVerifiedBlob(this.artifactPath(artifactId), repository.index);
  }


  private readManifest(artifactId: string, expectedDigest: string): StoredManifest {
    let fd: number;
    try { fd = openSync(path.join(this.artifactPath(artifactId), "manifest.json"), constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch { throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH"); }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || (info.mode & 0o777) !== 0o600) throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH");
      const bytes = readFileSync(fd);
      if (digest(bytes) !== expectedDigest) throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH");
      return JSON.parse(bytes.toString("utf8")) as StoredManifest;
    } finally { closeSync(fd); }
  }

  private readVerifiedBlob(directory: string, blob: StoredBlob): Buffer {
    if (!/^blob-[a-f0-9]{64}\.bin$/.test(blob.file) || blob.file !== `blob-${blob.digest}.bin`)
      throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH");
    let fd: number;
    try { fd = openSync(path.join(directory, blob.file), constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch { throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH"); }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || (info.mode & 0o777) !== 0o600) throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH");
      const bytes = readFileSync(fd);
      if (bytes.length !== blob.byteLength || digest(bytes) !== blob.digest) throw new Error("RECOVERY_ARTIFACT_INTEGRITY_MISMATCH");
      return bytes;
    } finally { closeSync(fd); }
  }

  private artifactPath(artifactId: string): string {
    if (!/^[a-f0-9]{64}$/.test(artifactId)) throw new Error("INVALID_RECOVERY_ARTIFACT_ID");
    const artifactPath = path.join(this.root, artifactId);
    if (path.dirname(artifactPath) !== this.root) throw new Error("INVALID_RECOVERY_ARTIFACT_ID");
    return artifactPath;
  }
}

function lstatSyncSafe(file: string) {
  try { return lstatSync(file); }
  catch { return null; }
}
