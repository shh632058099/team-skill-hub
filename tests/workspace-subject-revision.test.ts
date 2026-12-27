import assert from "node:assert/strict";
import { test } from "node:test";
import { computeWorkspaceSubjectRevision } from "../src/expert-platform/workspace-subject-revision.js";

const snapshot = {
  environmentIdentity: "target-config:123",
  verificationConfigRevision: "policy:1",
  repositories: [
    {
      repositoryId: "b",
      repositoryPath: "bsp",
      baseCommit: "b".repeat(40),
      headCommit: "b".repeat(40),
      baselineDigest: "5".repeat(64),
      indexDigest: "1".repeat(64),
      contentRevision: "2".repeat(64),
    },
    {
      repositoryId: "a",
      repositoryPath: ".",
      baseCommit: "a".repeat(40),
      headCommit: "a".repeat(40),
      baselineDigest: "6".repeat(64),
      indexDigest: "3".repeat(64),
      contentRevision: "4".repeat(64),
    },
  ],
};

test("composite workspace revision is stable across repository ordering, including zero task changes", () => {
  const revision = computeWorkspaceSubjectRevision(snapshot);
  assert.match(revision, /^workspace:[a-f0-9]{64}$/);
  assert.equal(
    computeWorkspaceSubjectRevision({ ...snapshot, repositories: [...snapshot.repositories].reverse() }),
    revision,
  );
});

test("composite revision includes environment, verification, each repository baseline, index and content", () => {
  const revision = computeWorkspaceSubjectRevision(snapshot);
  assert.notEqual(computeWorkspaceSubjectRevision({ ...snapshot, environmentIdentity: "target-config:456" }), revision);
  assert.notEqual(computeWorkspaceSubjectRevision({ ...snapshot, verificationConfigRevision: "policy:2" }), revision);
  for (const field of ["baseCommit", "headCommit", "baselineDigest", "indexDigest", "contentRevision"] as const) {
    const repositories = snapshot.repositories.map((repo, i) =>
      i === 1 ? { ...repo, [field]: "f".repeat(repo[field].length) } : repo,
    );
    assert.notEqual(computeWorkspaceSubjectRevision({ ...snapshot, repositories }), revision);
  }
});

test("composite revision rejects control characters in environment and verification identities", () => {
  for (const field of ["environmentIdentity", "verificationConfigRevision"] as const) {
    assert.throws(() => computeWorkspaceSubjectRevision({ ...snapshot, [field]: "invalid\u0000identity" }), /INVALID_WORKSPACE_SUBJECT/);
  }
});

test("composite revision rejects control characters in repository identity and paths", () => {
  for (const field of ["repositoryId", "repositoryPath"] as const) {
    assert.throws(() => computeWorkspaceSubjectRevision({ ...snapshot, repositories: [{ ...snapshot.repositories[0]!, [field]: "bad\npath" }] }), /INVALID_WORKSPACE_SUBJECT/);
  }
});

test("composite revision rejects empty, duplicate or malformed repository identities", () => {
  assert.throws(() => computeWorkspaceSubjectRevision({ ...snapshot, repositories: [] }), /INVALID_WORKSPACE_SUBJECT/);
  for (const field of ["baseCommit", "headCommit"] as const) {
    assert.throws(
      () => computeWorkspaceSubjectRevision({
        ...snapshot, repositories: [{ ...snapshot.repositories[0]!, [field]: "a".repeat(41) }],
      }),
      /INVALID_WORKSPACE_SUBJECT/,
    );
  }
  assert.throws(
    () =>
      computeWorkspaceSubjectRevision({
        ...snapshot,
        repositories: [snapshot.repositories[0]!, snapshot.repositories[0]!],
      }),
    /INVALID_WORKSPACE_SUBJECT/,
  );
  assert.throws(
    () =>
      computeWorkspaceSubjectRevision({
        ...snapshot,
        repositories: [{ ...snapshot.repositories[0]!, repositoryPath: "../escape" }],
      }),
    /INVALID_WORKSPACE_SUBJECT/,
  );
});
