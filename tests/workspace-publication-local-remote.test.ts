import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pushGitPublication } from "../src/expert-platform/git-publication-executor.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

test("pushGitPublication supports authorized non-origin remote (local) and blocks wrong pushurl before pushing", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "pub-local-remote-"));
  const bareDir = path.join(root, "remote.git");
  const evilDir = path.join(root, "evil.git");
  const workDir = path.join(root, "work");
  try {
    git(root, ["init", "--bare", bareDir]);
    git(root, ["init", "--bare", evilDir]);
    git(root, ["init", workDir]);
    git(workDir, ["checkout", "-b", "main"]);
    git(workDir, ["remote", "add", "local", bareDir]);
    writeFileSync(path.join(workDir, "a.c"), "int a = 1;\n");
    git(workDir, ["add", "a.c"]);
    git(workDir, ["commit", "-m", "init"]);
    const commitSha = git(workDir, ["rev-parse", "HEAD"]);
    git(workDir, ["update-ref", "refs/heads/skillhub/demo", commitSha]);

    // Invalid remote name rejected
    await assert.rejects(
      () =>
        pushGitPublication({
          workspacePath: workDir,
          repositoryUrl: bareDir,
          branchName: "skillhub/demo",
          branchPrefix: "skillhub/",
          defaultBranch: "main",
          protectedBranches: ["main"],
          commitSha,
          allowedPushRemote: "../evil",
        }),
      /PUBLICATION_NOT_ALLOWED/,
    );

    // Wrong pushurl rejected with zero pushes
    git(workDir, ["remote", "set-url", "--push", "local", evilDir]);
    await assert.rejects(
      () =>
        pushGitPublication({
          workspacePath: workDir,
          repositoryUrl: bareDir,
          branchName: "skillhub/demo",
          branchPrefix: "skillhub/",
          defaultBranch: "main",
          protectedBranches: ["main"],
          commitSha,
          allowedPushRemote: "local",
        }),
      /PUBLICATION_REPOSITORY_MISMATCH/,
    );
    assert.equal(git(bareDir, ["for-each-ref"]), "");
    assert.equal(git(evilDir, ["for-each-ref"]), "");

    // Restore matching pushurl: push succeeds via `local` with no `origin`
    git(workDir, ["remote", "set-url", "--push", "local", bareDir]);
    const pushed = await pushGitPublication({
      workspacePath: workDir,
      repositoryUrl: bareDir,
      branchName: "skillhub/demo",
      branchPrefix: "skillhub/",
      defaultBranch: "main",
      protectedBranches: ["main"],
      commitSha,
      allowedPushRemote: "local",
    });
    assert.equal(pushed.status, "pushed");
    assert.equal(pushed.remoteCommitSha, commitSha);
    assert.equal(git(bareDir, ["rev-parse", "refs/heads/skillhub/demo"]), commitSha);

    // Idempotent retry sees already_pushed
    const retried = await pushGitPublication({
      workspacePath: workDir,
      repositoryUrl: bareDir,
      branchName: "skillhub/demo",
      branchPrefix: "skillhub/",
      defaultBranch: "main",
      protectedBranches: ["main"],
      commitSha,
      allowedPushRemote: "local",
    });
    assert.equal(retried.status, "already_pushed");

    // Auto-resolution when allowedPushRemote is omitted or "auto"
    const autoBranch = "skillhub/demo-auto";
    git(workDir, ["update-ref", `refs/heads/${autoBranch}`, commitSha]);
    const autoPushed = await pushGitPublication({
      workspacePath: workDir,
      repositoryUrl: bareDir,
      branchName: autoBranch,
      branchPrefix: "skillhub/",
      defaultBranch: "main",
      protectedBranches: ["main"],
      commitSha,
    });
    assert.equal(autoPushed.status, "pushed");
    assert.equal(git(bareDir, ["rev-parse", `refs/heads/${autoBranch}`]), commitSha);

    const autoExplicit = await pushGitPublication({
      workspacePath: workDir,
      repositoryUrl: bareDir,
      branchName: autoBranch,
      branchPrefix: "skillhub/",
      defaultBranch: "main",
      protectedBranches: ["main"],
      commitSha,
      allowedPushRemote: "auto",
    });
    assert.equal(autoExplicit.status, "already_pushed");

    // Ambiguous remotes pointing to the same authorized URL must fail closed
    git(workDir, ["remote", "add", "mirror", bareDir]);
    await assert.rejects(
      () =>
        pushGitPublication({
          workspacePath: workDir,
          repositoryUrl: bareDir,
          branchName: autoBranch,
          branchPrefix: "skillhub/",
          defaultBranch: "main",
          protectedBranches: ["main"],
          commitSha,
          allowedPushRemote: "auto",
        }),
      /PUBLICATION_REPOSITORY_MISMATCH/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
