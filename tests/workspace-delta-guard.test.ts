import assert from "node:assert/strict";
import { test } from "node:test";
import { validateWorkspaceDelta } from "../src/expert-platform/workspace-delta-guard.js";

const base = {
  repositoryId: "repo",
  editablePaths: ["layer"],
  protectedPaths: ["layer/preexisting"],
  changedPaths: ["layer/new"],
  stagedPaths: [],
};

test("workspace delta rejects protected, outside, nested and staged changes", () => {
  assert.doesNotThrow(() => validateWorkspaceDelta([base], 10));
  assert.throws(
    () => validateWorkspaceDelta([{ ...base, changedPaths: ["layer/preexisting"] }], 10),
    /WORKSPACE_PROTECTED_PATH_CHANGED/,
  );
  assert.throws(
    () => validateWorkspaceDelta([{ ...base, changedPaths: ["other/file"] }], 10),
    /WORKSPACE_EDIT_SCOPE_VIOLATION/,
  );
  assert.throws(
    () =>
      validateWorkspaceDelta(
        [{ ...base, changedPaths: ["layer/nested/file"], nestedRepositoryPaths: ["layer/nested"] }],
        10,
      ),
    /WORKSPACE_EDIT_SCOPE_VIOLATION/,
  );
  assert.throws(
    () => validateWorkspaceDelta([{ ...base, stagedPaths: ["other/file"] }], 10),
    /WORKSPACE_EDIT_SCOPE_VIOLATION/,
  );
  assert.throws(
    () => validateWorkspaceDelta([base, { ...base, repositoryId: "repo2" }], 1),
    /WORKSPACE_CHANGE_LIMIT_EXCEEDED/,
  );
  assert.throws(
    () => validateWorkspaceDelta([{ ...base, changedPaths: ["layer/../other"] }], 10),
    /INVALID_WORKSPACE_DELTA/,
  );
  assert.throws(() => validateWorkspaceDelta([base, base], 10), /INVALID_WORKSPACE_DELTA/);
  assert.doesNotThrow(() =>
    validateWorkspaceDelta([{ ...base, changedPaths: ["layer/new"], stagedPaths: ["layer/new"] }], 1),
  );
});
