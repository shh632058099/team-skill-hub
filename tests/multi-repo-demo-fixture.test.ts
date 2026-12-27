import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("§7.1 demo fixture builds cleanly, rejects baseline/missing-A/missing-B, and passes when A+B match run-id", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "multi-repo-demo-"));
  try {
    const runId = "RUN-VERIFY-001";
    const out = execFileSync(
      "python3",
      ["scripts/e2e/prepare-multi-repo-demo.py", "--output-dir", root, "--run-id", runId],
      { encoding: "utf8" },
    );
    const meta = JSON.parse(out) as { workspacePath: string; remoteName: string };
    const demo = meta.workspacePath;
    assert.equal(meta.remoteName, "local");

    // Verify unignored nested vendor/ appears as bare directory in parent untracked list
    const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
      cwd: demo,
      encoding: "utf8",
    }).trim();
    assert.ok(untracked.split(/\r?\n/).includes("vendor/"), `expected vendor/ in untracked: ${untracked}`);

    // 1. Baseline compiles and fails assertion
    execFileSync("make", ["-B", "all"], { cwd: demo, stdio: "pipe" });
    assert.throws(() => execFileSync("bash", ["tests/check-output.sh"], { cwd: demo, stdio: "pipe" }));

    // 2. Missing-B (only A updated) fails assertion
    writeFileSync(path.join(demo, "meta-app", "version.c"), `const char *app_version(void) { return "${runId}"; }\n`);
    execFileSync("make", ["-B", "all"], { cwd: demo, stdio: "pipe" });
    assert.throws(() => execFileSync("bash", ["tests/check-output.sh"], { cwd: demo, stdio: "pipe" }));

    // 3. Missing-A (only B updated) fails assertion
    writeFileSync(path.join(demo, "meta-app", "version.c"), `const char *app_version(void) { return "BASE"; }\n`);
    writeFileSync(path.join(demo, "bsp", "meta-board", "board.c"), `const char *board_version(void) { return "${runId}"; }\n`);
    execFileSync("make", ["-B", "all"], { cwd: demo, stdio: "pipe" });
    assert.throws(() => execFileSync("bash", ["tests/check-output.sh"], { cwd: demo, stdio: "pipe" }));

    // 4. Both A and B updated passes assertion and keeps C=stable
    writeFileSync(path.join(demo, "meta-app", "version.c"), `const char *app_version(void) { return "${runId}"; }\n`);
    execFileSync("make", ["-B", "all"], { cwd: demo, stdio: "pipe" });
    const passed = execFileSync("bash", ["tests/check-output.sh"], { cwd: demo, encoding: "utf8" });
    assert.ok(passed.includes(`ACTUAL=A=${runId} B=${runId} C=stable`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
