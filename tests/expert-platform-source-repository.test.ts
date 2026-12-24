import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { normalizeSourceRepository } from "../src/expert-platform/source-repository.js";
import { loadGitCredentialConfigs, prepareRepositoryWorkspace } from "../src/expert-platform/repository-workspace.js";

function git(args: string[], cwd?: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

test("source repository configuration derives stable internal IDs and validates URLs/branches", () => {
  const first = normalizeSourceRepository({ url: "https://github.com/example/ota.git", branch: "main" });
  const second = normalizeSourceRepository({ url: "https://github.com/example/ota.git", branch: "main" });
  const otherBranch = normalizeSourceRepository({ url: "https://github.com/example/ota.git", branch: "release/1.0" });
  assert.match(first.id, /^repo-[a-f0-9]{20}$/);
  assert.equal(first.id, second.id);
  assert.notEqual(first.id, otherBranch.id);
  assert.throws(
    () => normalizeSourceRepository({ url: "file:///etc/passwd", branch: "main" }),
    /INVALID_SOURCE_REPOSITORY_URL/,
  );
  assert.throws(
    () => normalizeSourceRepository({ url: "https://127.0.0.1/repo.git", branch: "main" }),
    /INVALID_SOURCE_REPOSITORY_URL/,
  );
  assert.throws(
    () => normalizeSourceRepository({ url: "https://user:password@example.com/repo.git", branch: "main" }),
    /INVALID_SOURCE_REPOSITORY_URL/,
  );
  assert.equal(
    normalizeSourceRepository({
      url: "https://github.com/example/ota.git",
      branch: "main",
      credentialRef: "github-readonly",
    }).credentialRef,
    "github-readonly",
  );
  const localGitLab = normalizeSourceRepository({
    url: "http://gitlab.localhost:8929/root/project.git",
    branch: "main",
    credentialRef: "gitlab-e2e",
  });
  assert.equal(localGitLab.url, "http://gitlab.localhost:8929/root/project.git");
  assert.equal(localGitLab.credentialRef, "gitlab-e2e");
  assert.throws(
    () => normalizeSourceRepository({ url: "http://example.com/project.git", branch: "main" }),
    /INVALID_SOURCE_REPOSITORY_URL/,
  );
  assert.equal(
    normalizeSourceRepository({
      url: "https://github.com/example/ota.git",
      branch: "main",
      gitProxyUrl: "http://proxy.internal:7890",
    }).gitProxyUrl,
    "http://proxy.internal:7890",
  );
  assert.throws(
    () =>
      normalizeSourceRepository({
        url: "https://github.com/example/ota.git",
        branch: "main",
        gitProxyUrl: "http://user:pass@proxy.internal:7890",
      }),
    /INVALID_GIT_PROXY_URL/,
  );
  assert.throws(
    () =>
      normalizeSourceRepository({
        url: "https://github.com/example/ota.git",
        branch: "main",
        gitProxyUrl: "file:///tmp/proxy",
      }),
    /INVALID_GIT_PROXY_URL/,
  );
  assert.throws(
    () => normalizeSourceRepository({ url: "git@github.com:example/repo.git", branch: "-upload-pack=evil" }),
    /INVALID_SOURCE_REPOSITORY_BRANCH/,
  );
});

test("publication templates generate safe repository-specific permissions without handwritten JSON", () => {
  const base = { url: "https://github.com/example/repo.git", branch: "release/2026" };
  const review = normalizeSourceRepository({
    ...base,
    credentialRef: "git-writer",
    publicationTemplate: { preset: "change-request" },
  });
  assert.deepEqual(review.publicationPolicy, {
    version: 1,
    permissions: ["prepare-commit", "push-work-branch", "create-change-request"],
    branchPrefix: "tsh/",
    protectedBranches: ["main", "master", "release/2026"],
    allowedPushRemote: "origin",
    allowForcePush: false,
    allowDeleteRef: false,
  });
  assert.equal(review.credentialRef, "git-writer");
  const branchOnly = normalizeSourceRepository({
    ...base,
    publicationTemplate: { preset: "work-branch", branchPrefix: "expert/" },
  });
  assert.deepEqual(branchOnly.publicationPolicy?.permissions, ["prepare-commit", "push-work-branch"]);
  assert.equal(branchOnly.publicationPolicy?.branchPrefix, "expert/");
  assert.deepEqual(
    normalizeSourceRepository({
      ...base,
      publicationTemplate: { preset: "change-request" },
    }).publicationPolicy,
    review.publicationPolicy,
  );
  for (const branchPrefix of ["../escape/", "refs/heads/anything/", "a b/", "/absolute/", "missing-slash"]) {
    assert.throws(
      () => normalizeSourceRepository({ ...base, publicationTemplate: { preset: "change-request", branchPrefix } }),
      /INVALID_PUBLICATION_TEMPLATE/,
    );
  }
  assert.throws(
    () =>
      normalizeSourceRepository({
        ...base,
        publicationTemplate: { preset: "change-request" },
        publicationPolicy: review.publicationPolicy,
      }),
    /CONFLICTING_PUBLICATION_CONFIG/,
  );
});
test("CMake and CTest template emits isolated build/unit steps and never hides missing tests", () => {
  const base = { url: "https://github.com/example/repo.git", branch: "main" };
  const repo = normalizeSourceRepository({ ...base, verificationTemplate: { preset: "cmake-ctest" } });
  const steps = repo.verificationPolicy?.required ?? [];
  assert.equal(repo.verificationPolicy?.version, 1);
  assert.deepEqual(
    steps.map((step) => step.evidenceType),
    ["build", "unit_test"],
  );
  assert.ok(steps.every((step) => step.timeoutMs >= 600_000));
  assert.match(steps[0]?.argv[2] ?? "", /cmake -S \/workspace -B \/tmp\/build/);
  assert.match(steps[1]?.argv[2] ?? "", /--no-tests=error/);
  assert.match(steps[1]?.argv[2] ?? "", /cp -a \/workspace\/\. \/tmp\/src\//);
  assert.throws(
    () =>
      normalizeSourceRepository({
        ...base,
        verificationTemplate: { preset: "cmake-ctest" },
        verificationPolicy: repo.verificationPolicy,
      }),
    /CONFLICTING_VERIFICATION_CONFIG/,
  );
});

test("normalizeSourceRepository preserves explicit provider and rejects invalid values", () => {
  const custom = normalizeSourceRepository({
    url: "git@bstcd.stuffs.biz:middleware/ota/libota.git",
    branch: "main",
    provider: "gitlab",
  });
  assert.equal(custom.provider, "gitlab");
  assert.throws(
    () =>
      normalizeSourceRepository({
        url: "git@bstcd.stuffs.biz:middleware/ota/libota.git",
        branch: "main",
        provider: "bitbucket" as never,
      }),
    /INVALID_SOURCE_REPOSITORY_PROVIDER/,
  );
});
test("repository preparation skips automatic Git LFS smudge for code checkouts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "expert-repository-lfs-skip-"));
  let observed: NodeJS.ProcessEnv | undefined;
  try {
    await assert.rejects(
      prepareRepositoryWorkspace({
        id: "repo-lfs-skip",
        url: "https://example.test/repo.git",
        branch: "main",
        root: path.join(root, "workspaces"),
        runGit: async (_args, _cwd, env) => {
          observed = { ...env };
          throw new Error("STOP_AFTER_ENV_CAPTURE");
        },
      }),
      /STOP_AFTER_ENV_CAPTURE/,
    );
    assert.equal(observed?.GIT_LFS_SKIP_SMUDGE, "1");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("worker clones configured repositories and refreshes to the configured branch", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "expert-repository-workspace-"));
  try {
    const seed = path.join(root, "seed");
    const bare = path.join(root, "origin.git");
    const workspaceRoot = path.join(root, "workspaces");
    await mkdir(seed);
    git(["init", "-b", "main"], seed);
    git(["config", "user.email", "test@example.invalid"], seed);
    git(["config", "user.name", "Expert Test"], seed);
    await writeFile(path.join(seed, "README.md"), "version one\n");
    git(["add", "README.md"], seed);
    git(["commit", "-m", "initial"], seed);
    git(["init", "--bare", bare]);
    git(["remote", "add", "origin", bare], seed);
    git(["push", "-u", "origin", "main"], seed);

    const id = "repo-0123456789abcdefabcd";
    const input = { id, url: bare, branch: "main", root: workspaceRoot };
    const first = await prepareRepositoryWorkspace(input);
    assert.match(first.commitSha, /^[a-f0-9]{40}$/);
    assert.equal(git(["-C", first.path, "show", "HEAD:README.md"]), "version one");

    await writeFile(path.join(seed, "README.md"), "version two\n");
    git(["add", "README.md"], seed);
    git(["commit", "-m", "update"], seed);
    git(["push", "origin", "main"], seed);
    const second = await prepareRepositoryWorkspace(input);
    assert.equal(second.path, first.path);
    assert.notEqual(second.commitSha, first.commitSha);
    assert.equal(git(["-C", second.path, "show", "HEAD:README.md"]), "version two");
    // Fail closed if remote becomes unavailable. Never run analysis on cached HEAD.
    const unavailable = bare + ".offline";
    git(["init", "--bare", unavailable]);
    git(["remote", "set-url", "origin", unavailable], seed);
    await assert.rejects(prepareRepositoryWorkspace({ ...input, branch: "missing-branch" }), /GIT_OPERATION_FAILED/);
    assert.equal(git(["-C", second.path, "show", "HEAD:README.md"]), "version two");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("repository checkouts are isolated by workspaceKey and reused within one workspace", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "expert-workspace-key-"));
  try {
    const seed = path.join(root, "seed");
    const bare = path.join(root, "origin.git");
    const workspaceRoot = path.join(root, "workspaces");
    await mkdir(seed);
    git(["init", "-b", "main"], seed);
    git(["config", "user.email", "test@example.invalid"], seed);
    git(["config", "user.name", "Expert Test"], seed);
    await writeFile(path.join(seed, "README.md"), "workspace isolation\n");
    git(["add", "README.md"], seed);
    git(["commit", "-m", "initial"], seed);
    git(["init", "--bare", bare]);
    git(["remote", "add", "origin", bare], seed);
    git(["push", "-u", "origin", "main"], seed);

    const common = { id: "repo-workspace-key", url: bare, branch: "main", root: workspaceRoot };
    const first = await prepareRepositoryWorkspace({ ...common, workspaceKey: "work-11111111-a1" });
    assert.ok(existsSync(path.join(first.path, ".git", "team-skill-hub-workspace-ready")));
    const again = await prepareRepositoryWorkspace({ ...common, workspaceKey: "work-11111111-a1" });
    const second = await prepareRepositoryWorkspace({ ...common, workspaceKey: "work-11111111-a2" });

    assert.equal(again.path, first.path);
    assert.notEqual(second.path, first.path);
    assert.equal(first.path, path.join(workspaceRoot, "work-11111111-a1", common.id));
    assert.equal(second.path, path.join(workspaceRoot, "work-11111111-a2", common.id));
    await assert.rejects(prepareRepositoryWorkspace({ ...common, workspaceKey: "../escape" }), /INVALID_WORKSPACE_KEY/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("interrupted checkout cannot be misclassified as a ready WorkAttempt workspace", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "expert-incomplete-workspace-"));
  try {
    const seed = path.join(root, "seed");
    const bare = path.join(root, "origin.git");
    await mkdir(seed);
    git(["init", "-b", "main"], seed);
    git(["config", "user.email", "test@example.invalid"], seed);
    git(["config", "user.name", "Expert Test"], seed);
    await writeFile(path.join(seed, "README.md"), "source exists\\n");
    git(["add", "README.md"], seed);
    git(["commit", "-m", "initial"], seed);
    git(["init", "--bare", bare]);
    git(["remote", "add", "origin", bare], seed);
    git(["push", "-u", "origin", "main"], seed);
    const input = {
      id: "repo-interrupted",
      url: bare,
      branch: "main",
      root: path.join(root, "workspaces"),
      workspaceKey: "work-interrupted-a1",
      workspaceAccess: "read-write" as const,
    };
    await assert.rejects(
      prepareRepositoryWorkspace({
        ...input,
        runGit: async (args, cwd, env) => {
          if (args.includes("checkout")) throw new Error("GIT_OPERATION_FAILED:LFS_SMUDGE_INTERRUPTED");
          execFileSync("git", args, { cwd, env, stdio: ["ignore", "ignore", "pipe"] });
        },
      }),
      /LFS_SMUDGE_INTERRUPTED/,
    );
    const destination = path.join(input.root, input.workspaceKey, input.id);
    assert.ok(existsSync(path.join(destination, ".git")), "failed clone left Git metadata");
    assert.equal(existsSync(path.join(destination, "README.md")), false, "checkout did not complete");

    const recovered = await prepareRepositoryWorkspace(input);
    assert.equal(recovered.path, destination);
    assert.match(recovered.commitSha, /^[a-f0-9]{40}$/);
    assert.equal(readFileSync(path.join(destination, "README.md"), "utf8"), "source exists\\n");
    assert.equal(
      existsSync(path.join(destination, ".git", "team-skill-hub-workspace-ready")),
      true,
      "successful retry marks the workspace ready",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("081e73bb: public repositories clone anonymously when a pinned credential reference is stale", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "expert-public-anonymous-clone-"));
  try {
    const seed = path.join(root, "seed");
    const bare = path.join(root, "public-origin.git");
    await mkdir(seed);
    git(["init", "-b", "main"], seed);
    git(["config", "user.email", "test@example.invalid"], seed);
    git(["config", "user.name", "Expert Test"], seed);
    await writeFile(path.join(seed, "README.md"), "public anonymous checkout\n");
    git(["add", "README.md"], seed);
    git(["commit", "-m", "initial"], seed);
    git(["init", "--bare", bare]);
    git(["remote", "add", "origin", bare], seed);
    git(["push", "-u", "origin", "main"], seed);

    const result = await prepareRepositoryWorkspace({
      id: "repo-public-anonymous",
      url: bare,
      branch: "main",
      root: path.join(root, "workspaces"),
      credentialRef: "stale-public-readonly",
      credentials: {},
    });
    assert.match(result.commitSha, /^[a-f0-9]{40}$/);
    assert.equal(readFileSync(path.join(result.path, "README.md"), "utf8"), "public anonymous checkout\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("081e73bb: private repository without credentials blocks before Agent with SOURCE_REPOSITORY_CREDENTIAL_NOT_CONFIGURED", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "expert-private-credential-preflight-"));
  let cloneCalls = 0;
  let checkoutCalls = 0;
  try {
    await assert.rejects(
      prepareRepositoryWorkspace({
        id: "repo-private-preflight",
        url: "https://example.invalid/private.git",
        branch: "main",
        root: path.join(root, "workspaces"),
        credentialRef: "stale-private-readonly",
        credentials: {},
        runGit: async (args) => {
          if (args[0] === "clone") {
            cloneCalls++;
            throw new Error("GIT_OPERATION_FAILED:fatal: Authentication failed");
          }
          if (args.includes("checkout")) checkoutCalls++;
        },
      }),
      /SOURCE_REPOSITORY_CREDENTIAL_NOT_CONFIGURED/,
    );
    assert.equal(cloneCalls, 1, "the anonymous preflight must be attempted first");
    assert.equal(checkoutCalls, 0, "Agent checkout must not start after credential preflight fails");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("081e73bb: missing SSH credentials map public-key failures to SOURCE_REPOSITORY_CREDENTIAL_NOT_CONFIGURED", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "expert-private-ssh-credential-preflight-"));
  try {
    await assert.rejects(
      prepareRepositoryWorkspace({
        id: "repo-private-ssh-preflight",
        url: "git@example.invalid:private/repo.git",
        branch: "main",
        root: path.join(root, "workspaces"),
        credentialRef: "stale-private-ssh",
        credentials: {},
        runGit: async (args) => {
          if (args[0] === "clone") throw new Error("GIT_OPERATION_FAILED:Permission denied (publickey)");
        },
      }),
      /SOURCE_REPOSITORY_CREDENTIAL_NOT_CONFIGURED/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Git credential config supports SSH key paths and HTTPS token environment references", () => {
  assert.deepEqual(
    loadGitCredentialConfigs(
      JSON.stringify({
        "ota-ssh": "/etc/expert/keys/ota-readonly",
        "ota-https": { type: "https-token", tokenEnv: "EXPERT_GITHUB_READ_TOKEN" },
      }),
    ),
    {
      "ota-ssh": { type: "ssh-key", path: "/etc/expert/keys/ota-readonly" },
      "ota-https": { type: "https-token", tokenEnv: "EXPERT_GITHUB_READ_TOKEN" },
    },
  );
  assert.throws(
    () => loadGitCredentialConfigs(JSON.stringify({ bad: { type: "https-token", tokenEnv: "GITHUB-TOKEN" } })),
    /INVALID_EXPERT_GIT_CREDENTIALS_JSON/,
  );
});

test("HTTPS token credential requires HTTPS URL and token from configured environment variable", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "expert-repository-token-"));
  const oldToken = process.env.EXPERT_TEST_GIT_TOKEN;
  process.env.EXPERT_TEST_GIT_TOKEN = "test-token-value";
  try {
    const seed = path.join(root, "seed");
    await mkdir(seed);
    git(["init", "-b", "main"], seed);
    git(["config", "user.email", "test@example.invalid"], seed);
    git(["config", "user.name", "Expert Test"], seed);
    await writeFile(path.join(seed, "README.md"), "token test\n");
    git(["add", "README.md"], seed);
    git(["commit", "-m", "initial"], seed);
    const bare = path.join(root, "origin.git");
    git(["init", "--bare", bare]);
    git(["remote", "add", "origin", bare], seed);
    git(["push", "-u", "origin", "main"], seed);
    await assert.rejects(
      prepareRepositoryWorkspace({
        id: "repo-token-test",
        url: bare,
        branch: "main",
        root: path.join(root, "workspaces"),
        credentialRef: "https-token",
        credentials: { "https-token": { type: "https-token", tokenEnv: "EXPERT_TEST_GIT_TOKEN" } },
      }),
      /SOURCE_REPOSITORY_CREDENTIAL_TYPE_MISMATCH/,
    );
  } finally {
    if (oldToken === undefined) delete process.env.EXPERT_TEST_GIT_TOKEN;
    else process.env.EXPERT_TEST_GIT_TOKEN = oldToken;
    await rm(root, { recursive: true, force: true });
  }
});

test("HTTPS token credential supports HTTP only for .localhost self-hosted GitLab remotes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "expert-repository-local-http-"));
  const oldToken = process.env.EXPERT_TEST_GIT_TOKEN;
  process.env.EXPERT_TEST_GIT_TOKEN = "test-token-value";
  let capturedEnv: NodeJS.ProcessEnv | undefined;
  try {
    await assert.rejects(
      prepareRepositoryWorkspace({
        id: "repo-local-http",
        url: "http://gitlab.localhost:8929/root/project.git",
        branch: "main",
        root: path.join(root, "workspaces"),
        credentialRef: "https-token",
        credentials: { "https-token": { type: "https-token", tokenEnv: "EXPERT_TEST_GIT_TOKEN" } },
        runGit: async (_args, _cwd, env) => {
          capturedEnv = { ...env };
          throw new Error("STOP_AFTER_CREDENTIAL_SETUP");
        },
      }),
      /STOP_AFTER_CREDENTIAL_SETUP/,
    );
    assert.ok(capturedEnv?.GIT_ASKPASS);
    assert.equal(capturedEnv?.EXPERT_GIT_HTTP_TOKEN, "test-token-value");
    await assert.rejects(
      prepareRepositoryWorkspace({
        id: "repo-external-http",
        url: "http://example.com/project.git",
        branch: "main",
        root: path.join(root, "external"),
        credentialRef: "https-token",
        credentials: { "https-token": { type: "https-token", tokenEnv: "EXPERT_TEST_GIT_TOKEN" } },
      }),
      /SOURCE_REPOSITORY_CREDENTIAL_TYPE_MISMATCH/,
    );
  } finally {
    if (oldToken === undefined) delete process.env.EXPERT_TEST_GIT_TOKEN;
    else process.env.EXPERT_TEST_GIT_TOKEN = oldToken;
    await rm(root, { recursive: true, force: true });
  }
});

test("repository proxy is passed only to Git process configuration and is not persisted in the clone", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "expert-repository-proxy-"));
  try {
    const seed = path.join(root, "seed");
    const bare = path.join(root, "origin.git");
    await mkdir(seed);
    git(["init", "-b", "main"], seed);
    git(["config", "user.email", "test@example.invalid"], seed);
    git(["config", "user.name", "Expert Test"], seed);
    await writeFile(path.join(seed, "README.md"), "proxy test\n");
    git(["add", "README.md"], seed);
    git(["commit", "-m", "initial"], seed);
    git(["init", "--bare", bare]);
    git(["remote", "add", "origin", bare], seed);
    git(["push", "-u", "origin", "main"], seed);
    const result = await prepareRepositoryWorkspace({
      id: "repo-proxy-test",
      url: bare,
      branch: "main",
      root: path.join(root, "workspaces"),
      gitProxyUrl: "http://proxy.internal:7890",
    });
    assert.match(result.commitSha, /^[a-f0-9]{40}$/);
    assert.throws(() =>
      execFileSync("git", ["-C", result.path, "config", "--local", "--get", "http.proxy"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("re-preparing the same WorkAttempt workspace preserves uncommitted changes across continuation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "expert-workspace-continuation-"));
  try {
    const seed = path.join(root, "seed");
    const bare = path.join(root, "origin.git");
    const workspaceRoot = path.join(root, "workspaces");
    await mkdir(seed);
    git(["init", "-b", "main"], seed);
    git(["config", "user.email", "test@example.invalid"], seed);
    git(["config", "user.name", "Expert Test"], seed);
    await writeFile(path.join(seed, "README.md"), "base\n");
    git(["add", "README.md"], seed);
    git(["commit", "-m", "initial"], seed);
    git(["init", "--bare", bare]);
    git(["remote", "add", "origin", bare], seed);
    git(["push", "-u", "origin", "main"], seed);

    const input = {
      id: "repo-continuation",
      url: bare,
      branch: "main",
      root: workspaceRoot,
      workspaceKey: "work-continuation-a1",
      workspaceAccess: "read-write" as const,
    };
    const first = await prepareRepositoryWorkspace(input);
    await writeFile(path.join(first.path, "README.md"), "modified in attempt\n");
    await writeFile(path.join(first.path, "new.txt"), "new\n");

    await writeFile(path.join(seed, "README.md"), "new upstream\n");
    git(["add", "README.md"], seed);
    git(["commit", "-m", "upstream"], seed);
    git(["push", "origin", "main"], seed);

    const continued = await prepareRepositoryWorkspace(input);
    assert.equal(continued.path, first.path);
    assert.equal(continued.commitSha, first.commitSha, "WorkAttempt base revision must stay pinned");
    assert.equal(
      await import("node:fs/promises").then(({ readFile }) => readFile(path.join(first.path, "README.md"), "utf8")),
      "modified in attempt\n",
    );
    assert.equal(
      await import("node:fs/promises").then(({ readFile }) => readFile(path.join(first.path, "new.txt"), "utf8")),
      "new\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
