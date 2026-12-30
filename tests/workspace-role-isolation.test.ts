import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildAgentDockerArgs } from "../src/expert-platform/agent-container-executor.js";
import { buildVerificationDockerArgs } from "../src/expert-platform/verification-runner.js";
import {
  buildMultiRepoDockerMounts,
  buildSshUnshareSandboxCommand,
  verifySshRoleWriteBoundary,
} from "../src/expert-platform/workspace-role-isolation.js";
import {
  assertCompositeSubjectStable,
  computeWorkspaceSubjectRevision,
} from "../src/expert-platform/workspace-subject-revision.js";

test("multi-repo Docker mounts enforce read-only workspace, writable layers, read-only .git/.repo and nested repos by role", () => {
  const container = mkdtempSync(path.join(os.tmpdir(), "role-iso-"));
  try {
    const upperRepo = path.join(container, ".repo");
    const ws = path.join(container, "demo");
    mkdirSync(upperRepo, { recursive: true });
    mkdirSync(path.join(ws, "meta-app"), { recursive: true });
    mkdirSync(path.join(ws, "bsp", "meta-board"), { recursive: true });
    mkdirSync(path.join(ws, "meta-common", ".git"), { recursive: true });
    mkdirSync(path.join(ws, "meta-app", "nested-vendor"), { recursive: true });
    mkdirSync(path.join(ws, "build"), { recursive: true });

    // Developer gets /workspace readonly + editablePaths rw + inner .git & nested repos readonly + build rw
    const devMounts = buildMultiRepoDockerMounts({
      role: "developer",
      workspacePath: ws,
      editablePaths: ["meta-app", "bsp/meta-board", "meta-common"],
      nestedRepositoryPaths: ["meta-app/nested-vendor"],
      upperRepoDirPath: upperRepo,
      writableBuildOutputPaths: ["build"],
    });
    assert.ok(devMounts.includes(`type=bind,src=${ws},dst=/workspace,readonly`));
    assert.ok(devMounts.includes(`type=bind,src=${upperRepo},dst=${upperRepo},readonly`));
    assert.ok(devMounts.includes(`type=bind,src=${path.join(ws, "meta-app")},dst=/workspace/meta-app`));
    assert.ok(devMounts.includes(`type=bind,src=${path.join(ws, "meta-common", ".git")},dst=/workspace/meta-common/.git,readonly`));
    assert.ok(devMounts.includes(`type=bind,src=${path.join(ws, "meta-app", "nested-vendor")},dst=/workspace/meta-app/nested-vendor,readonly`));
    assert.ok(devMounts.includes(`type=bind,src=${path.join(ws, "build")},dst=/workspace/build`));

    // Reviewer never receives writable source or build mounts
    const revArgs = buildAgentDockerArgs({
      image: "expert-img:latest",
      sourcePath: ws,
      workspaceAccess: "read-only",
      network: "expert-net",
      envNames: [],
      commandArgs: ["claude"],
      multiRepoIsolation: {
        role: "reviewer",
        workspacePath: ws,
        editablePaths: ["meta-app"],
        writableBuildOutputPaths: ["build"],
      },
    });
    assert.ok(revArgs.includes(`type=bind,src=${ws},dst=/workspace,readonly`));
    assert.equal(revArgs.includes(`type=bind,src=${path.join(ws, "meta-app")},dst=/workspace/meta-app`), false);
    assert.equal(revArgs.includes(`type=bind,src=${path.join(ws, "build")},dst=/workspace/build`), false);

    // Verification runner mounts /workspace readonly and only declared build output rw (never editable source)
    const verArgs = buildVerificationDockerArgs(
      ws,
      { id: "build", type: "build", evidenceType: "build", argv: ["make", "-B", "all"], timeoutMs: 10000 },
      {
        image: "expert-img:latest",
        containerNamePrefix: "ver",
        multiRepoIsolation: {
          role: "developer", // downgraded to build by verification-runner
          workspacePath: ws,
          editablePaths: ["meta-app"],
          writableBuildOutputPaths: ["build"],
        },
      },
    );
    assert.ok(verArgs.includes(`type=bind,src=${ws},dst=/workspace,readonly`));
    assert.ok(verArgs.includes(`type=bind,src=${path.join(ws, "build")},dst=/workspace/build`));
    assert.equal(verArgs.includes(`type=bind,src=${path.join(ws, "meta-app")},dst=/workspace/meta-app`), false);
  } finally {
    rmSync(container, { recursive: true, force: true });
  }
});

test("multi-repo Docker mounts reject symlink escapes and .git/.repo targets", () => {
  const container = mkdtempSync(path.join(os.tmpdir(), "role-escape-"));
  const outside = mkdtempSync(path.join(os.tmpdir(), "role-outside-"));
  try {
    const ws = path.join(container, "demo");
    mkdirSync(ws, { recursive: true });
    symlinkSync(outside, path.join(ws, "escape-layer"));

    assert.throws(
      () =>
        buildMultiRepoDockerMounts({
          role: "developer",
          workspacePath: ws,
          editablePaths: ["escape-layer"],
        }),
      /MULTI_REPO_MOUNT_SYMLINK_ESCAPE/,
    );
    assert.throws(
      () =>
        buildMultiRepoDockerMounts({
          role: "developer",
          workspacePath: ws,
          editablePaths: [".git"],
        }),
      /MULTI_REPO_MOUNT_FORBIDDEN_TARGET/,
    );
  } finally {
    rmSync(container, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("SSH role write-boundary verification fails closed if any unauthorized path is writable", async () => {
  await assert.rejects(
    () =>
      verifySshRoleWriteBoundary({
        role: "developer",
        unauthorizedProbePaths: ["/srv/demo/.git", "/srv/demo/vendor"],
        execProbe: async (p) => ({ writable: p.endsWith("/vendor") }),
      }),
    /MULTI_REPO_ISOLATION_UNAVAILABLE/,
  );

  await assert.doesNotReject(() =>
    verifySshRoleWriteBoundary({
      role: "reviewer",
      unauthorizedProbePaths: ["/srv/demo/.git", "/srv/demo/meta-app", "/srv/demo/vendor"],
      execProbe: async () => ({ writable: false }),
    }),
  );
});

test("composite verification subject rejects single-commit fallback and detects start/end drift", () => {
  const rev1 = computeWorkspaceSubjectRevision({
    environmentIdentity: "yocto-a2000",
    verificationConfigRevision: "v1",
    repositories: [
      {
        repositoryId: "repo-a",
        repositoryPath: ".",
        baseCommit: "a".repeat(40),
        headCommit: "a".repeat(40),
        baselineDigest: "1".repeat(64),
        indexDigest: "2".repeat(64),
        contentRevision: "3".repeat(64),
      },
    ],
  });
  const rev2 = computeWorkspaceSubjectRevision({
    environmentIdentity: "yocto-a2000",
    verificationConfigRevision: "v1",
    repositories: [
      {
        repositoryId: "repo-a",
        repositoryPath: ".",
        baseCommit: "a".repeat(40),
        headCommit: "a".repeat(40),
        baselineDigest: "1".repeat(64),
        indexDigest: "2".repeat(64),
        contentRevision: "4".repeat(64),
      },
    ],
  });

  assert.doesNotThrow(() =>
    assertCompositeSubjectStable({ expectedSubject: rev1, startSubject: rev1, endSubject: rev1 }),
  );
  assert.throws(
    () => assertCompositeSubjectStable({ expectedSubject: rev1, startSubject: rev1, endSubject: rev2 }),
    /STALE_VERIFICATION_SUBJECT/,
  );
  assert.throws(
    () =>
      assertCompositeSubjectStable({
        expectedSubject: "a".repeat(40),
        startSubject: "a".repeat(40),
        endSubject: "a".repeat(40),
      }),
    /INVALID_WORKSPACE_SUBJECT/,
  );
});

test("buildSshUnshareSandboxCommand enforces per-role ro/rw bind mounts, preserves non-root UID, and keeps .git/.repo read-only", () => {
  const devCmd = buildSshUnshareSandboxCommand(
    {
      role: "developer",
      workspacePath: "/home/dev/yocto/ws",
      editableAbsPaths: ["/home/dev/yocto/ws/meta-app", "/home/dev/yocto/ws/meta-common"],
      writableBuildDirs: ["/home/dev/yocto/ws/build"],
      readOnlyOverlayPaths: ["/home/dev/yocto/ws/meta-common/.git"],
    },
    "claude --print",
  );
  assert.match(devCmd, /unshare -r -m bash -c/);
  assert.match(devCmd, /unshare -U --map-user="\$1" --map-group="\$2"/);
  assert.match(devCmd, /remount,ro,bind.*\/home\/dev\/yocto\/ws/);
  assert.match(devCmd, /remount,rw,bind.*\/home\/dev\/yocto\/ws\/meta-app/);
  assert.match(devCmd, /remount,rw,bind.*\/home\/dev\/yocto\/ws\/build/);
  // .git overlay must appear AFTER rw bind mounts so standalone repo .git stays read-only
  const rwIdx = devCmd.search(/remount,rw,bind[^;\n]*\/home\/dev\/yocto\/ws\/meta-common(?!\/\.git)/);
  const gitRoIdx = devCmd.search(/remount,ro,bind[^;\n]*\/home\/dev\/yocto\/ws\/meta-common\/\.git/);
  assert.ok(rwIdx > 0 && gitRoIdx > rwIdx, ".git read-only overlay must be applied after editablePath rw bind");
  assert.match(devCmd, /remount,ro,bind.*\/home\/dev\/yocto\/\.repo/);

  // Build role mounts buildDir rw but NEVER mounts editable source rw
  const buildCmd = buildSshUnshareSandboxCommand(
    {
      role: "build",
      workspacePath: "/home/dev/yocto/ws",
      editableAbsPaths: ["/home/dev/yocto/ws/meta-app"],
      writableBuildDirs: ["/home/dev/yocto/ws/build"],
    },
    "make all",
  );
  assert.match(buildCmd, /remount,rw,bind.*\/home\/dev\/yocto\/ws\/build/);
  assert.doesNotMatch(buildCmd, /remount,rw,bind.*\/home\/dev\/yocto\/ws\/meta-app/);

  // Reviewer role mounts NEITHER editable source NOR buildDir rw
  const reviewerCmd = buildSshUnshareSandboxCommand(
    {
      role: "reviewer",
      workspacePath: "/home/dev/yocto/ws",
      editableAbsPaths: ["/home/dev/yocto/ws/meta-app"],
      writableBuildDirs: ["/home/dev/yocto/ws/build"],
    },
    "claude review",
  );
  assert.doesNotMatch(reviewerCmd, /remount,rw,bind/);
});
