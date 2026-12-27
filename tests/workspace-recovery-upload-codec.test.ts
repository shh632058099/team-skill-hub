import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodeWorkspaceRecoveryArtifactUpload,
  encodeWorkspaceRecoveryArtifactUpload,
} from "../src/expert-platform/workspace-recovery-upload-codec.js";

test("recovery upload codec round-trips files, symlinks, directories, tombstones, and raw non-UTF-8 paths", () => {
  const rawPath = Buffer.from([0x73, 0x72, 0x63, 0x2f, 0xff, 0xfe]);
  const rawTarget = Buffer.from([0x2e, 0x2e, 0x2f, 0x80]);
  const input = {
    physicalWorkspaceId: "/srv/demo",
    workItemId: "wi-1",
    workAttemptId: "att-1",
    workspaceKey: "ws-1",
    repositories: [
      {
        repositoryId: "repo-a",
        repositoryPath: ".",
        baseCommit: "a".repeat(40),
        branch: "main",
        detached: false,
        indexBytes: Buffer.from([0x44, 0x49, 0x52, 0x43, 0x00, 0x01]),
        entries: [
          { pathBytes: rawPath, baselineState: "present" as const, type: "file" as const, mode: 0o100644, content: Buffer.from("hello") },
          { pathBytes: Buffer.from("link"), baselineState: "present" as const, type: "symlink" as const, mode: 0o120000, linkTargetBytes: rawTarget },
          { pathBytes: Buffer.from("dir"), baselineState: "present" as const, type: "directory" as const, mode: 0o040755 },
          { pathBytes: Buffer.from("gone.c"), baselineState: "absent" as const },
        ],
      },
    ],
  };

  const encoded = encodeWorkspaceRecoveryArtifactUpload(input);
  const decoded = decodeWorkspaceRecoveryArtifactUpload(encoded);
  assert.deepEqual(decoded, input);
});

test("recovery upload codec rejects malformed versions, invalid base64, and contradictory entry fields", () => {
  assert.throws(() => decodeWorkspaceRecoveryArtifactUpload(Buffer.from("not-json")), /INVALID_RECOVERY_UPLOAD_PAYLOAD/);
  assert.throws(() => decodeWorkspaceRecoveryArtifactUpload(Buffer.from(JSON.stringify({ version: 2, repositories: [] }))), /INVALID_RECOVERY_UPLOAD_PAYLOAD/);

  const badBase64 = {
    version: 1,
    physicalWorkspaceId: "/srv/demo",
    workItemId: "wi-1",
    workAttemptId: "att-1",
    workspaceKey: "ws-1",
    repositories: [
      {
        repositoryId: "repo-a",
        repositoryPath: ".",
        baseCommit: "a".repeat(40),
        branch: "main",
        detached: false,
        indexBytesBase64: "not!base64",
        entries: [],
      },
    ],
  };
  assert.throws(() => decodeWorkspaceRecoveryArtifactUpload(Buffer.from(JSON.stringify(badBase64))), /INVALID_RECOVERY_UPLOAD_PAYLOAD/);

  const contradictoryAbsent = {
    ...badBase64,
    repositories: [
      {
        ...badBase64.repositories[0]!,
        indexBytesBase64: "",
        entries: [{ pathBytesBase64: Buffer.from("a").toString("base64"), baselineState: "absent", type: "file" }],
      },
    ],
  };
  assert.throws(() => decodeWorkspaceRecoveryArtifactUpload(Buffer.from(JSON.stringify(contradictoryAbsent))), /INVALID_RECOVERY_UPLOAD_PAYLOAD/);

  const contradictoryFile = {
    ...badBase64,
    repositories: [
      {
        ...badBase64.repositories[0]!,
        indexBytesBase64: "",
        entries: [
          {
            pathBytesBase64: Buffer.from("a").toString("base64"),
            baselineState: "present",
            type: "file",
            mode: 0o100644,
            contentBase64: "",
            linkTargetBytesBase64: Buffer.from("x").toString("base64"),
          },
        ],
      },
    ],
  };
  assert.throws(() => decodeWorkspaceRecoveryArtifactUpload(Buffer.from(JSON.stringify(contradictoryFile))), /INVALID_RECOVERY_UPLOAD_PAYLOAD/);
});
