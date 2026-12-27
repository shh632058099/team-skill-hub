import assert from "node:assert/strict";
import { test } from "node:test";
import { authorizeWorkspaceBaselines } from "../src/expert-platform/workspace-baseline-authorization.js";
import type { WorkspaceAuthorizationSnapshot } from "../src/expert-platform/workspace-authorization-snapshot.js";

const snapshot: WorkspaceAuthorizationSnapshot = {
  version: 1, deploymentId: "deployment", configVersion: 1, verificationSteps: [],
  repositories: [
    { repository: { id: "a", url: "https://example.org/a", branch: "main" }, repositoryPath: ".", editablePaths: ["src"] },
    { repository: { id: "b", url: "https://example.org/b", branch: "main" }, repositoryPath: "b", editablePaths: ["."] },
  ],
};
const base = (repositoryPath: string, repositoryIdentity: string, editablePaths: string[]) => ({
  repositoryPath, repositoryIdentity, editablePaths, baseCommit: "a".repeat(40), branch: "main", detached: false,
  initialSummary: { baseCommit: "a".repeat(40), changedFiles: [], addedFiles: [], deletedFiles: [],
    diffStat: { filesChanged: 0, insertions: 0, deletions: 0 }, contentRevision: "b".repeat(64) },
  indexDigest: "c".repeat(64), stagedPaths: [],
});

test("baseline set matches every authorized repository and detaches captured data", () => {
  const a = base(".", "/workspace", ["src"]);
  const b = base("b", "/workspace/b", ["."]);
  const result = authorizeWorkspaceBaselines(snapshot, [b, a], "/workspace");
  assert.deepEqual(result.map((item) => item.repositoryId), ["a", "b"]);
  a.editablePaths[0] = "changed";
  assert.deepEqual(result[0]!.baseline.editablePaths, ["src"]);
  assert.match(result[0]!.baselineDigest, /^[a-f0-9]{64}$/);
  assert.throws(() => authorizeWorkspaceBaselines(snapshot, [b], "/workspace"), /WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH/);
  assert.throws(() => authorizeWorkspaceBaselines(snapshot, [b, b], "/workspace"), /WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH/);
  assert.throws(() => authorizeWorkspaceBaselines(snapshot, [base(".", "/workspace", ["src"]), { ...b, repositoryIdentity: "/elsewhere" }], "/workspace"), /WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH/);
  assert.throws(() => authorizeWorkspaceBaselines(snapshot, [base(".", "/workspace", ["src"]), b], "relative"), /WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH/);
  assert.throws(() => authorizeWorkspaceBaselines(snapshot, [base(".", "/workspace", ["."]), b], "/workspace"), /WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH/);
  assert.throws(() => authorizeWorkspaceBaselines(snapshot, [base(".", "/workspace", ["src"]), { ...b, repositoryIdentity: "/workspace" }], "/workspace"), /WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH/);
  const duplicateRoot = structuredClone(snapshot);
  duplicateRoot.repositories[1]!.repositoryPath = ".";
  assert.throws(() => authorizeWorkspaceBaselines(duplicateRoot, [base(".", "/workspace", ["src"]), b], "/workspace"), /WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH/);
});
