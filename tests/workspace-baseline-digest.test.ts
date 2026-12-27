import assert from "node:assert/strict";
import { test } from "node:test";
import { computeWorkspaceBaselineDigest } from "../src/expert-platform/workspace-baseline-digest.js";

const base = {
  repositoryPath: ".",
  repositoryIdentity: "/workspace",
  baseCommit: "a".repeat(40),
  branch: "main",
  detached: false,
  initialSummary: {
    baseCommit: "a".repeat(40),
    changedFiles: ["src/a"],
    addedFiles: [],
    deletedFiles: [],
    diffStat: { filesChanged: 1, insertions: 1, deletions: 0 },
    contentRevision: "b".repeat(64),
  },
  initialDirtyDigests: { "src/a": `100644:${"c".repeat(64)}` },
  indexDigest: "d".repeat(64),
  stagedPaths: ["src/a"],
  editablePaths: ["src"],
};

test("baseline digest rejects noncanonical editable scope instead of silently normalizing it", () => {
  assert.throws(() => computeWorkspaceBaselineDigest({ ...base, editablePaths: ["src/"] }), /INVALID_WORKSPACE_BASELINE/);
});

test("baseline digest binds dirty content, index and scope and rejects incomplete captures", () => {
  const digest = computeWorkspaceBaselineDigest(base);
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.notEqual(
    computeWorkspaceBaselineDigest({ ...base, initialDirtyDigests: { "src/a": `100644:${"e".repeat(64)}` } }),
    digest,
  );
  assert.notEqual(computeWorkspaceBaselineDigest({ ...base, indexDigest: "e".repeat(64) }), digest);
  assert.notEqual(computeWorkspaceBaselineDigest({ ...base, rawIndexDigest: "f".repeat(64) }), digest);
  assert.throws(() => computeWorkspaceBaselineDigest({ ...base, rawIndexDigest: "invalid" }), /INVALID_WORKSPACE_BASELINE/);
  assert.notEqual(computeWorkspaceBaselineDigest({ ...base, editablePaths: ["src/sub"] }), digest);
  assert.throws(
    () => computeWorkspaceBaselineDigest({ ...base, initialDirtyDigests: {} }),
    /INVALID_WORKSPACE_BASELINE/,
  );
  assert.throws(
    () => computeWorkspaceBaselineDigest({ ...base, initialDirtyDigests: { "src/a": "UNREADABLE" } }),
    /INVALID_WORKSPACE_BASELINE/,
  );
  assert.throws(
    () => computeWorkspaceBaselineDigest({ ...base, stagedPaths: ["../outside"] }),
    /INVALID_WORKSPACE_BASELINE/,
  );
  assert.throws(() => computeWorkspaceBaselineDigest({ ...base, editablePaths: [] }), /INVALID_WORKSPACE_BASELINE/);
  assert.throws(() => computeWorkspaceBaselineDigest({ ...base, repositoryPath: "../outside" }), /INVALID_WORKSPACE_BASELINE/);
  assert.throws(() => computeWorkspaceBaselineDigest({ ...base, repositoryPath: "./" }), /INVALID_WORKSPACE_BASELINE/);
  assert.throws(() => computeWorkspaceBaselineDigest({ ...base, branch: "" }), /INVALID_WORKSPACE_BASELINE/);
  assert.throws(() => computeWorkspaceBaselineDigest({ ...base, detached: undefined as never }), /INVALID_WORKSPACE_BASELINE/);
  assert.throws(
    () => computeWorkspaceBaselineDigest({
      ...base, baseCommit: "a".repeat(41), initialSummary: { ...base.initialSummary, baseCommit: "a".repeat(41) },
    }),
    /INVALID_WORKSPACE_BASELINE/,
  );
});
