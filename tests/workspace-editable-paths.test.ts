import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeEditablePaths, isEditableRepositoryPath, narrowEditablePaths } from "../src/expert-platform/workspace-editable-paths.js";

test("editable paths are normalized, deduplicated and boundary aware", () => {
  assert.deepEqual(normalizeEditablePaths(["bsp/meta", "meta-app", "bsp/./meta"]), ["bsp/meta", "meta-app"]);
  assert.deepEqual(normalizeEditablePaths(["layer/", "layer", "./"]), [".", "layer"]);
  assert.deepEqual(narrowEditablePaths(["layer/"], ["layer/sub"]), ["layer/sub"]);
  assert.equal(isEditableRepositoryPath("bsp/meta/recipe.bb", ["bsp/meta"]), true);
  assert.equal(isEditableRepositoryPath("bsp/metadata/recipe.bb", ["bsp/meta"]), false);
});

test("task paths may only narrow configured directory boundaries", () => {
  assert.deepEqual(narrowEditablePaths(["layer", "bsp/meta"], ["layer/sub", "bsp/meta"]), ["bsp/meta", "layer/sub"]);
  assert.deepEqual(narrowEditablePaths(["layer"], undefined), ["layer"]);
  assert.throws(() => narrowEditablePaths(["layer/sub"], ["layer"]), /EDITABLE_PATH_SCOPE_EXCEEDED/);
  assert.throws(() => narrowEditablePaths(["layer"], ["layer-extra"]), /EDITABLE_PATH_SCOPE_EXCEEDED/);
  assert.throws(() => narrowEditablePaths(["layer"], []), /INVALID_EDITABLE_PATH/);
});

test("editable paths reject absolute paths, parent traversal and empty inputs", () => {
  for (const input of [[], ["/etc"], ["a/../b"], [""], ["a\\..\\b"], ["a\nb"], ["a\u0001b"]]) {
    assert.throws(() => normalizeEditablePaths(input), /INVALID_EDITABLE_PATH/);
  }
});
