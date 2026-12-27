import type {
  WorkspaceRecoveryArtifactInput,
  WorkspaceRecoveryEntryInput,
  WorkspaceRecoveryRepositoryInput,
} from "./workspace-recovery-artifact-store.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function decodeStrictBase64(value: unknown, allowEmpty = true): Buffer {
  if (typeof value !== "string") throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
  if (!value) {
    if (!allowEmpty) throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
    return Buffer.alloc(0);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
  }
  const buffer = Buffer.from(value, "base64");
  if (buffer.toString("base64") !== value) {
    throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
  }
  return buffer;
}

function requireNonEmptyString(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
  return value;
}

export function encodeWorkspaceRecoveryArtifactUpload(input: WorkspaceRecoveryArtifactInput): Buffer {
  const payload = {
    version: 1,
    physicalWorkspaceId: input.physicalWorkspaceId,
    workItemId: input.workItemId,
    workAttemptId: input.workAttemptId,
    workspaceKey: input.workspaceKey,
    repositories: input.repositories.map((repo) => ({
      repositoryId: repo.repositoryId,
      repositoryPath: repo.repositoryPath,
      baseCommit: repo.baseCommit,
      branch: repo.branch,
      detached: repo.detached,
      indexBytesBase64: repo.indexBytes.toString("base64"),
      entries: repo.entries.map((entry) => {
        if (entry.baselineState === "absent") {
          return { pathBytesBase64: entry.pathBytes.toString("base64"), baselineState: "absent" };
        }
        if (entry.type === "file") {
          return {
            pathBytesBase64: entry.pathBytes.toString("base64"),
            baselineState: "present",
            type: "file",
            mode: entry.mode,
            contentBase64: entry.content.toString("base64"),
          };
        }
        if (entry.type === "symlink") {
          return {
            pathBytesBase64: entry.pathBytes.toString("base64"),
            baselineState: "present",
            type: "symlink",
            mode: entry.mode,
            linkTargetBytesBase64: entry.linkTargetBytes.toString("base64"),
          };
        }
        return {
          pathBytesBase64: entry.pathBytes.toString("base64"),
          baselineState: "present",
          type: "directory",
          mode: entry.mode,
        };
      }),
    })),
  };
  return Buffer.from(JSON.stringify(payload), "utf8");
}

export function decodeWorkspaceRecoveryArtifactUpload(bytes: Buffer): WorkspaceRecoveryArtifactInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
  }
  if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.repositories)) {
    throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
  }
  const repositories: WorkspaceRecoveryRepositoryInput[] = parsed.repositories.map((repo) => {
    if (!isPlainObject(repo) || typeof repo.detached !== "boolean" || typeof repo.branch !== "string" || !Array.isArray(repo.entries)) {
      throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
    }
    const entries: WorkspaceRecoveryEntryInput[] = repo.entries.map((entry) => {
      if (!isPlainObject(entry)) throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
      const pathBytes = decodeStrictBase64(entry.pathBytesBase64, false);
      if (entry.baselineState === "absent") {
        if ("type" in entry || "mode" in entry || "contentBase64" in entry || "linkTargetBytesBase64" in entry) {
          throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
        }
        return { pathBytes, baselineState: "absent" };
      }
      if (entry.baselineState !== undefined && entry.baselineState !== "present") {
        throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
      }
      if (typeof entry.mode !== "number" || !Number.isSafeInteger(entry.mode)) {
        throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
      }
      if (entry.type === "file") {
        if ("linkTargetBytesBase64" in entry) throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
        return {
          pathBytes,
          baselineState: "present",
          type: "file",
          mode: entry.mode,
          content: decodeStrictBase64(entry.contentBase64, true),
        };
      }
      if (entry.type === "symlink") {
        if ("contentBase64" in entry) throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
        return {
          pathBytes,
          baselineState: "present",
          type: "symlink",
          mode: entry.mode,
          linkTargetBytes: decodeStrictBase64(entry.linkTargetBytesBase64, false),
        };
      }
      if (entry.type === "directory") {
        if ("contentBase64" in entry || "linkTargetBytesBase64" in entry) {
          throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
        }
        return { pathBytes, baselineState: "present", type: "directory", mode: entry.mode };
      }
      throw new Error("INVALID_RECOVERY_UPLOAD_PAYLOAD");
    });
    return {
      repositoryId: requireNonEmptyString(repo.repositoryId),
      repositoryPath: requireNonEmptyString(repo.repositoryPath),
      baseCommit: requireNonEmptyString(repo.baseCommit),
      branch: repo.branch,
      detached: repo.detached,
      indexBytes: decodeStrictBase64(repo.indexBytesBase64, true),
      entries,
    };
  });
  return {
    physicalWorkspaceId: requireNonEmptyString(parsed.physicalWorkspaceId),
    workItemId: requireNonEmptyString(parsed.workItemId),
    workAttemptId: requireNonEmptyString(parsed.workAttemptId),
    workspaceKey: requireNonEmptyString(parsed.workspaceKey),
    repositories,
  };
}
