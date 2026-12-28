import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildAgentDockerArgs } from "../../src/expert-platform/agent-container-executor.js";
import { pushGitPublication } from "../../src/expert-platform/git-publication-executor.js";
import { SshCommandTransport } from "../../src/expert-platform/remote-command-transport.js";
import { captureReadOnlySnapshot } from "../../src/expert-platform/ssh-read-only-guard.js";
import {
  computeSshTargetConfigRevision,
  type SshTargetConfig,
} from "../../src/expert-platform/ssh-target-config.js";
import { SshTargetExecutor } from "../../src/expert-platform/ssh-target-executor.js";
import { buildVerificationDockerArgs } from "../../src/expert-platform/verification-runner.js";
import {
  compareWorkspaceCheckpoint,
  WorkspaceCheckpointStore,
} from "../../src/expert-platform/workspace-checkpoint-store.js";
import { evaluateFrozenDeliveryBatch } from "../../src/expert-platform/workspace-delivery-batch.js";
import { WorkspaceDeliveryBatchStore } from "../../src/expert-platform/workspace-delivery-batch-store.js";
import {
  syncBatchDescriptions,
  syncBatchIssueComment,
} from "../../src/expert-platform/workspace-delivery-coordinator.js";
import { renderManagedDeliveryDescription } from "../../src/expert-platform/workspace-delivery-description.js";
import { WorkspacePhysicalLeaseStore } from "../../src/expert-platform/workspace-physical-lease.js";
import { WorkspaceRecoveryArtifactStore } from "../../src/expert-platform/workspace-recovery-artifact-store.js";
import { inspectFilesystemFingerprint } from "../../src/expert-platform/workspace-restore-engine.js";
import {
  handleWorkspaceRestoreApply,
  handleWorkspaceRestorePreview,
  loadRestoreItemsFromStores,
} from "../../src/expert-platform/workspace-restore-http.js";
import { WorkspaceRestoreRecordStore } from "../../src/expert-platform/workspace-restore-record-store.js";
import {
  buildMultiRepoDockerMounts,
  verifySshRoleWriteBoundary,
} from "../../src/expert-platform/workspace-role-isolation.js";
import {
  assertCompositeSubjectStable,
  computeWorkspaceSubjectRevision,
} from "../../src/expert-platform/workspace-subject-revision.js";

const gitlabBase = (process.env.GITLAB_URL ?? "http://gitlab.localhost:8929").replace(/\/+$/, "");
const tokenFile = process.env.GITLAB_TOKEN_FILE ?? "/tmp/production-hub-gitlab-e2e-token";
const token = (process.env.GITLAB_TOKEN ?? readFileSync(tokenFile, "utf8")).trim();
if (!token) throw new Error("GITLAB_TOKEN missing");

const sshPort = Number(process.env.SSH_TARGET_PORT ?? "22233");
const sshUser = process.env.SSH_TARGET_USER ?? "skillhub_ssh_test";
const sshKeyPath = process.env.SSH_KEY_PATH ?? "/var/tmp/team-skill-hub-live-e2e/ssh/id_ed25519";
const sshKnownHostsPath = process.env.SSH_KNOWN_HOSTS_PATH ?? "/var/tmp/team-skill-hub-live-e2e/ssh/known_hosts";
const dockerImage = process.env.DOCKER_ACCEPTANCE_IMAGE ?? "team-skill-hub-expert-claude:0.1.1";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

async function api<T = Record<string, unknown>>(method: string, route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${gitlabBase}/api/v4${route}`, {
    method,
    headers: {
      "PRIVATE-TOKEN": token,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GITLAB_API_${res.status} ${method} ${route}: ${text.slice(0, 300)}`);
  return text ? (JSON.parse(text) as T) : ({} as T);
}

interface GitLabProject {
  id: number;
  name: string;
  path_with_namespace: string;
  http_url_to_repo: string;
  web_url: string;
}

function toLocalGitUrl(httpUrl: string): string {
  const u = new URL(httpUrl);
  const b = new URL(gitlabBase);
  u.protocol = b.protocol;
  u.host = b.host;
  return u.toString();
}

function makeAskpass(dir: string): { env: NodeJS.ProcessEnv } {
  const askpass = path.join(dir, "askpass.sh");
  writeFileSync(
    askpass,
    `#!/bin/sh\ncase "$1" in\n  *sername*) printf '%s\\n' "oauth2" ;;\n  *) printf '%s\\n' "$GITLAB_ACCEPT_TOKEN" ;;\nesac\n`,
    { mode: 0o700 },
  );
  chmodSync(askpass, 0o700);
  return {
    env: {
      ...process.env,
      GIT_ASKPASS: askpass,
      GIT_TERMINAL_PROMPT: "0",
      GITLAB_ACCEPT_TOKEN: token,
      GIT_AUTHOR_NAME: "SkillHub Acceptance",
      GIT_AUTHOR_EMAIL: "acceptance@example.invalid",
      GIT_COMMITTER_NAME: "SkillHub Acceptance",
      GIT_COMMITTER_EMAIL: "acceptance@example.invalid",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "*",
      GIT_OPTIONAL_LOCKS: "0",
    },
  };
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

function computeMultiRepoSubject(demo: string, envIdentity: string, configRev: string, heads: { a: string; b: string; c: string }, env: NodeJS.ProcessEnv): string {
  const repoSnap = (id: string, rel: string, baseCommit: string) => {
    const cwd = rel === "." ? demo : path.join(demo, rel);
    const indexDigest = sha256(git(cwd, ["ls-files", "--stage", "-z"], env));
    const status = git(cwd, ["diff", "HEAD", "--"], env);
    return {
      repositoryId: id,
      repositoryPath: rel,
      baseCommit,
      headCommit: git(cwd, ["rev-parse", "HEAD"], env),
      baselineDigest: sha256(`${id}:${baseCommit}`),
      indexDigest,
      contentRevision: sha256(`${indexDigest}:${status}`),
    };
  };
  return computeWorkspaceSubjectRevision({
    environmentIdentity: envIdentity,
    verificationConfigRevision: configRev,
    repositories: [
      repoSnap("demo-app", ".", heads.a),
      repoSnap("demo-bsp", "bsp", heads.b),
      repoSnap("demo-common", "meta-common", heads.c),
    ],
  });
}

function setRolePermissionsForSsh(demo: string, upperRepo: string): void {
  // Root owns workspace root, read-only source, vendor, .git, and .repo (0755/0644)
  execFileSync("chown", ["-R", "root:root", demo, upperRepo]);
  execFileSync("chmod", ["-R", "a+rX,go-w", demo, upperRepo]);
  // Only authorized layers + build output are owned by skillhub_ssh_test (excluding nested .git)
  for (const writable of [
    path.join(demo, "meta-app"),
    path.join(demo, "bsp", "meta-board"),
    path.join(demo, "meta-common"),
    path.join(demo, "build"),
  ]) {
    mkdirSync(writable, { recursive: true });
    execFileSync("chown", ["-R", `${sshUser}:${sshUser}`, writable]);
  }
  // Re-lock meta-common/.git to root read-only
  execFileSync("chown", ["-R", "root:root", path.join(demo, "meta-common", ".git")]);
  execFileSync("chmod", ["-R", "a+rX,go-w", path.join(demo, "meta-common", ".git")]);
}

async function runSingleEntry(opts: {
  mode: "ssh" | "docker";
  runId: string;
  demo: string;
  upperRepo: string;
  heads: { a: string; b: string; c: string };
  projects: { a: GitLabProject; b: GitLabProject; c: GitLabProject };
  env: NodeJS.ProcessEnv;
  leaseStore: WorkspacePhysicalLeaseStore;
  batchStore: WorkspaceDeliveryBatchStore;
  checkpointStore: WorkspaceCheckpointStore;
  artifactStore: WorkspaceRecoveryArtifactStore;
  restoreRecordStore: WorkspaceRestoreRecordStore;
  sshTarget: SshTargetConfig;
}) {
  const { mode, runId, demo, upperRepo, heads, projects, env, leaseStore, batchStore, checkpointStore, artifactStore, restoreRecordStore, sshTarget } = opts;
  const workItemId = `wi-${mode}-${runId}`;
  const workAttemptId = `att-${mode}-${runId}`;
  const alias = mode === "ssh" ? `ssh:${sshTarget.targetRef}:${demo}` : `docker:${demo}`;
  const otherAlias = mode === "ssh" ? `docker:${demo}` : `ssh:${sshTarget.targetRef}:${demo}`;

  // 1. Create live GitLab Issue on Project A with triggerLabel=skillhub-run
  const issue = await api<{ iid: number; web_url: string }>("POST", `/projects/${projects.a.id}/issues`, {
    title: `[spec7-${mode}] ${runId}`,
    description: `Update meta-app/version.c and bsp/meta-board/board.c to ${runId} so build/demo prints A=${runId} B=${runId} C=stable`,
    labels: "skillhub-run",
  });

  // 2. Acquire shared physical lease via this entry's alias; verify other entry is blocked
  const lease = leaseStore.acquire({
    physicalWorkspaceId: alias,
    workItemId,
    workerId: `worker-${mode}`,
    now: Date.now(),
    durationMs: 120_000,
  });
  let crossEntryBlocked = false;
  try {
    leaseStore.acquire({
      physicalWorkspaceId: otherAlias,
      workItemId: `wi-concurrent-${runId}`,
      workerId: `worker-other`,
      now: Date.now(),
      durationMs: 60_000,
    });
  } catch (err) {
    crossEntryBlocked = err instanceof Error && err.message === "WORKSPACE_LEASE_BUSY";
  }
  assert.equal(crossEntryBlocked, true, "Cross-entry concurrent acquire MUST fail with WORKSPACE_LEASE_BUSY");

  try {
    // 3. Write tests/expected-run-id before baseline freeze
    const expectedRunIdPath = path.join(demo, "tests", "expected-run-id");
    writeFileSync(expectedRunIdPath, `${runId}\n`, { mode: 0o644 });
    execFileSync("chown", ["root:root", expectedRunIdPath]);

    // Capture baselines for Scheme C recovery before any mutation
    const versionFile = path.join(demo, "meta-app", "version.c");
    const boardFile = path.join(demo, "bsp", "meta-board", "board.c");
    const preexistingFile = path.join(demo, "meta-app", "preexisting.txt");
    const baseVersionBytes = readFileSync(versionFile);
    const baseBoardBytes = readFileSync(boardFile);
    const basePreexistingBytes = readFileSync(preexistingFile);
    const baseIndexA = readFileSync(path.join(demo, ".git", "index"));
    const baseIndexB = readFileSync(path.join(demo, "bsp", ".git", "index"));
    const baseStageDigestA = sha256(git(demo, ["ls-files", "--stage", "-z"], env));
    const baseStageDigestB = sha256(git(path.join(demo, "bsp"), ["ls-files", "--stage", "-z"], env));

    const artifactRef = artifactStore.create({
      physicalWorkspaceId: demo,
      workItemId,
      workAttemptId,
      workspaceKey: `ws-${workAttemptId}`,
      repositories: [
        {
          repositoryId: "demo-app",
          repositoryPath: ".",
          baseCommit: heads.a,
          branch: "main",
          detached: false,
          indexBytes: baseIndexA,
          entries: [
            {
              pathBytes: Buffer.from("meta-app/version.c"),
              baselineState: "present",
              type: "file",
              mode: 0o100644,
              content: baseVersionBytes,
            },
          ],
        },
        {
          repositoryId: "demo-bsp",
          repositoryPath: "bsp",
          baseCommit: heads.b,
          branch: "main",
          detached: false,
          indexBytes: baseIndexB,
          entries: [
            {
              pathBytes: Buffer.from("meta-board/board.c"),
              baselineState: "present",
              type: "file",
              mode: 0o100644,
              content: baseBoardBytes,
            },
          ],
        },
      ],
    });
    restoreRecordStore.register({
      workAttemptId,
      workItemId,
      physicalWorkspaceId: demo,
      workspaceKey: `ws-${workAttemptId}`,
      artifactId: artifactRef.artifactId,
      manifestDigest: artifactRef.manifestDigest,
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      status: "available",
      updatedAt: Date.now(),
    });

    let buildTestOut = "";
    let roleIsolationEvidence: Record<string, boolean> = {};

    if (mode === "ssh") {
      const transport = new SshCommandTransport(sshTarget);
      // Pre-flight SSH write-boundary check on unauthorized paths
      await verifySshRoleWriteBoundary({
        role: "developer",
        unauthorizedProbePaths: [
          `${demo}/.git`,
          `${upperRepo}`,
          `${demo}/vendor`,
          `${demo}/Makefile`,
          `${demo}/main.c`,
          `${demo}/meta-common/.git`,
        ],
        execProbe: async (probePath) => {
          const res = await transport.exec({ argv: ["test", "-w", probePath], timeoutMs: 10_000 });
          return { writable: res.exitCode === 0 };
        },
      });
      // Confirm actual write attempt to vendor fails over SSH
      const blockedVendor = await transport.exec({
        argv: ["sh", "-c", `touch '${demo}/vendor/blocked.tmp' 2>&1`],
        timeoutMs: 10_000,
      });
      assert.notEqual(blockedVendor.exitCode, 0, "SSH write to vendor MUST fail");
      roleIsolationEvidence = { sshUnauthorizedWriteBlocked: true };

      // Developer edit via SSH in authorized layers only
      const editRes = await transport.exec({
        argv: [
          "sh",
          "-c",
          `printf 'const char *app_version(void) {\\n    return "${runId}";\\n}\\n' > '${versionFile}' && ` +
            `printf 'const char *board_version(void) {\\n    return "${runId}";\\n}\\n' > '${boardFile}'`,
        ],
        timeoutMs: 10_000,
      });
      assert.equal(editRes.exitCode, 0, `SSH edit failed: ${editRes.stderr}`);

      // Composite subject before build/test
      const subjectBefore = computeMultiRepoSubject(demo, `ssh:${sshTarget.targetRef}`, `cfg:${runId}`, heads, env);

      // Build & Test over SSH
      const buildRes = await transport.exec({ cwd: demo, argv: ["make", "-B", "all"], timeoutMs: 30_000 });
      assert.equal(buildRes.exitCode, 0, `SSH build failed: ${buildRes.stderr}`);
      const testRes = await transport.exec({ cwd: demo, argv: ["bash", "tests/check-output.sh"], timeoutMs: 30_000 });
      assert.equal(testRes.exitCode, 0, `SSH test failed: ${testRes.stdout} ${testRes.stderr}`);
      assert.ok(testRes.stdout.includes(`ACTUAL=A=${runId} B=${runId} C=stable`));
      buildTestOut = testRes.stdout.trim();

      const subjectAfter = computeMultiRepoSubject(demo, `ssh:${sshTarget.targetRef}`, `cfg:${runId}`, heads, env);
      assertCompositeSubjectStable({ expectedSubject: subjectBefore, startSubject: subjectBefore, endSubject: subjectAfter });

      // Read-only review snapshot over SSH (no index.lock created)
      const sshExec = new SshTargetExecutor({ target: sshTarget });
      const sshBinding = {
        kind: "ssh-target" as const,
        targetRef: sshTarget.targetRef,
        workspaceKey: `ws-${workAttemptId}`,
        ownerWorkerId: `worker-${mode}`,
        targetConfigRevision: computeSshTargetConfigRevision(sshTarget),
      };
      for (const repoDir of [demo, path.join(demo, "bsp"), path.join(demo, "meta-common")]) {
        const roBefore = await captureReadOnlySnapshot(sshExec, transport, sshBinding, repoDir);
        const roAfter = await captureReadOnlySnapshot(sshExec, transport, sshBinding, repoDir);
        assert.equal(roBefore.digest, roAfter.digest);
      }
      assert.equal(existsSync(path.join(demo, ".git", "index.lock")), false);
      assert.equal(existsSync(path.join(demo, "bsp", ".git", "index.lock")), false);
    } else {
      // Docker Entry: REAL Docker containers with role-enforced mounts (buildMultiRepoDockerMounts)
      const devMountArgs = buildMultiRepoDockerMounts({
        role: "developer",
        workspacePath: demo,
        editablePaths: ["meta-app", "bsp/meta-board", "meta-common"],
        nestedRepositoryPaths: ["vendor"],
        upperRepoDirPath: upperRepo,
        writableBuildOutputPaths: ["build"],
      });
      // Developer container: unauthorized writes fail with EROFS, authorized edits succeed
      const devOut = execFileSync(
        "docker",
        [
          "run",
          "--rm",
          "--network",
          "none",
          "--user",
          "1001:1002",
          ...devMountArgs,
          "--workdir",
          "/workspace",
          "--entrypoint",
          "/bin/sh",
          dockerImage,
          "-c",
          `set -e
           if touch /workspace/Makefile 2>/dev/null; then echo ERR_MAKEFILE; exit 1; fi
           if touch /workspace/vendor/x 2>/dev/null; then echo ERR_VENDOR; exit 1; fi
           if touch /workspace/.git/x 2>/dev/null; then echo ERR_GIT; exit 1; fi
           if touch /workspace/meta-common/.git/x 2>/dev/null; then echo ERR_COMMON_GIT; exit 1; fi
           printf 'const char *app_version(void) {\\n    return "${runId}";\\n}\\n' > /workspace/meta-app/version.c
           printf 'const char *board_version(void) {\\n    return "${runId}";\\n}\\n' > /workspace/bsp/meta-board/board.c
           echo DOCKER_DEV_ISOLATION_OK`,
        ],
        { encoding: "utf8" },
      );
      assert.ok(devOut.includes("DOCKER_DEV_ISOLATION_OK"));

      const subjectBefore = computeMultiRepoSubject(demo, `docker:${dockerImage}`, `cfg:${runId}`, heads, env);

      // Build & Test containers using buildVerificationDockerArgs (read-only source, writable build/)
      const buildArgs = buildVerificationDockerArgs(
        demo,
        {
          id: "build",
          type: "build",
          evidenceType: "build",
          argv: [
            "/bin/sh",
            "-c",
            "if touch /workspace/meta-app/ro-probe 2>/dev/null; then echo ERR_BUILD_WRITABLE_SRC; exit 1; fi && make -B all && bash tests/check-output.sh",
          ],
          timeoutMs: 30_000,
        },
        {
          image: dockerImage,
          containerNamePrefix: `spec7-ver-${Date.now()}`,
          runAsUid: 1001,
          runAsGid: 1002,
          multiRepoIsolation: {
            role: "developer", // downgraded to build by verification-runner
            workspacePath: demo,
            editablePaths: ["meta-app", "bsp/meta-board", "meta-common"],
            writableBuildOutputPaths: ["build"],
          },
        },
      );
      const verOut = execFileSync("docker", buildArgs, { encoding: "utf8" });
      assert.ok(verOut.includes(`ACTUAL=A=${runId} B=${runId} C=stable`), `Docker build/test output: ${verOut}`);
      buildTestOut = verOut.trim();

      const subjectAfter = computeMultiRepoSubject(demo, `docker:${dockerImage}`, `cfg:${runId}`, heads, env);
      assertCompositeSubjectStable({ expectedSubject: subjectBefore, startSubject: subjectBefore, endSubject: subjectAfter });

      // Reviewer container using buildAgentDockerArgs with role="reviewer" (strictly read-only)
      const revArgs = buildAgentDockerArgs({
        image: dockerImage,
        sourcePath: demo,
        workspaceAccess: "read-only",
        network: "bridge",
        runAsUid: 1001,
        runAsGid: 1002,
        envNames: [],
        commandArgs: [
          "/bin/sh",
          "-c",
          `set -e
           if touch /workspace/meta-app/rev-probe 2>/dev/null; then echo ERR_REV_SRC; exit 1; fi
           if touch /workspace/build/rev-probe 2>/dev/null; then echo ERR_REV_BUILD; exit 1; fi
           git -c safe.directory=/workspace -C /workspace ls-files --stage -z | sha256sum >/dev/null
           echo DOCKER_REVIEWER_RO_OK`,
        ],
        multiRepoIsolation: {
          role: "reviewer",
          workspacePath: demo,
          editablePaths: ["meta-app", "bsp/meta-board"],
          writableBuildOutputPaths: ["build"],
        },
      });
      // Override entrypoint to /bin/sh for shell check
      const imgIdx = revArgs.indexOf(dockerImage);
      const revDockerArgs = [...revArgs.slice(0, imgIdx), "--entrypoint", "/bin/sh", dockerImage, ...revArgs.slice(imgIdx + 2)];
      const revOut = execFileSync("docker", revDockerArgs, { encoding: "utf8" });
      assert.ok(revOut.includes("DOCKER_REVIEWER_RO_OK"));
      assert.equal(existsSync(path.join(demo, ".git", "index.lock")), false);
      roleIsolationEvidence = {
        dockerDeveloperRoBoundary: true,
        dockerBuildRoSourceBoundary: true,
        dockerReviewerStrictRo: true,
      };
    }

    // 4. Persist trusted checkpoint (and verify P1-2 drift detection against synthetic external edit)
    const compositeSubject = computeMultiRepoSubject(
      demo,
      mode === "ssh" ? `ssh:${sshTarget.targetRef}` : `docker:${dockerImage}`,
      `cfg:${runId}`,
      heads,
      env,
    );
    const taskEndA = inspectFilesystemFingerprint(versionFile);
    const taskEndB = inspectFilesystemFingerprint(boardFile);
    const checkpointSnap = {
      physicalWorkspaceId: demo,
      workAttemptId,
      baselineId: `base-${workAttemptId}`,
      fencing: lease.fencing,
      capturedAt: Date.now(),
      repositories: [
        {
          repositoryId: "demo-app",
          repositoryPath: ".",
          repositoryIdentity: demo,
          headCommit: heads.a,
          branch: "main",
          detached: false,
          indexDigest: sha256(baseIndexA),
          rawIndexDigest: sha256(baseIndexA),
          paths: { "meta-app/version.c": taskEndA },
        },
        {
          repositoryId: "demo-bsp",
          repositoryPath: "bsp",
          repositoryIdentity: path.join(demo, "bsp"),
          headCommit: heads.b,
          branch: "main",
          detached: false,
          indexDigest: sha256(baseIndexB),
          rawIndexDigest: sha256(baseIndexB),
          paths: { "meta-board/board.c": taskEndB },
        },
      ],
    };
    checkpointStore.save(checkpointSnap);
    const driftedRepos = structuredClone(checkpointSnap.repositories);
    driftedRepos[1]!.paths["meta-board/board.c"] = { state: "file", mode: 0o644, sha256: "f".repeat(64) };
    assert.equal(compareWorkspaceCheckpoint(checkpointSnap, driftedRepos).matches, false);

    // 5. Freeze delivery batch for [demo-app, demo-bsp] only (demo-common unchanged -> 0 MR)
    const batch = batchStore.freeze({
      workItemId,
      workAttemptId,
      subjectRevision: compositeSubject,
      members: [
        {
          repositoryId: "demo-app",
          targetProject: projects.a.path_with_namespace,
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: false,
          changeSummary: {
            baseCommit: heads.a,
            changedFiles: ["meta-app/version.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
            contentRevision: sha256(readFileSync(versionFile)),
          },
        },
        {
          repositoryId: "demo-bsp",
          targetProject: projects.b.path_with_namespace,
          targetBranch: "main",
          policyRevision: 1,
          approvalRequired: false,
          changeSummary: {
            baseCommit: heads.b,
            changedFiles: ["meta-board/board.c"],
            addedFiles: [],
            deletedFiles: [],
            diffStat: { filesChanged: 1, insertions: 1, deletions: 1 },
            contentRevision: sha256(readFileSync(boardFile)),
          },
        },
      ],
    });

    // 6. Commit into temporary GIT_INDEX_FILE (user HEAD & index untouched) and push via remote='local'
    process.env.GITLAB_ACCEPT_TOKEN = token;
    const pushCreds = {
      GITLAB_ACCEPT_TOKEN: {
        type: "http-token" as const,
        tokenEnv: "GITLAB_ACCEPT_TOKEN",
        username: "oauth2",
      },
    };
    const commitAndPush = async (repoDir: string, baseCommit: string, relFile: string, branchName: string, expectedUrl: string) => {
      const tmpIdx = path.join(path.dirname(demo), `tmp-idx-${mode}-${path.basename(repoDir)}-${Date.now()}`);
      const tmpEnv = { ...env, GIT_INDEX_FILE: tmpIdx };
      try {
        git(repoDir, ["read-tree", baseCommit], tmpEnv);
        git(repoDir, ["add", "--", relFile], tmpEnv);
        const treeSha = git(repoDir, ["write-tree"], tmpEnv);
        const commitSha = git(repoDir, ["commit-tree", treeSha, "-p", baseCommit, "-m", `${runId}: update ${relFile}`], tmpEnv);
        git(repoDir, ["update-ref", `refs/heads/${branchName}`, commitSha], tmpEnv);
        const pushed = await pushGitPublication({
          workspacePath: repoDir,
          repositoryUrl: expectedUrl,
          branchName,
          branchPrefix: "skillhub/",
          defaultBranch: "main",
          protectedBranches: ["main"],
          commitSha,
          allowedPushRemote: "local",
          credentialRef: "GITLAB_ACCEPT_TOKEN",
          credentials: pushCreds,
        });
        assert.equal(pushed.remoteCommitSha, commitSha);
        return { commitSha, branchName };
      } finally {
        rmSync(tmpIdx, { force: true });
      }
    };
    const branchA = `skillhub/spec7-${mode}/${runId.toLowerCase()}-app`;
    const branchB = `skillhub/spec7-${mode}/${runId.toLowerCase()}-bsp`;
    const pushA = await commitAndPush(demo, heads.a, "meta-app/version.c", branchA, toLocalGitUrl(projects.a.http_url_to_repo));
    const pushB = await commitAndPush(path.join(demo, "bsp"), heads.b, "meta-board/board.c", branchB, toLocalGitUrl(projects.b.http_url_to_repo));

    // Verify user HEAD and Git index entries remained completely untouched
    assert.equal(git(demo, ["rev-parse", "HEAD"], env), heads.a);
    assert.equal(sha256(git(demo, ["ls-files", "--stage", "-z"], env)), baseStageDigestA);
    assert.equal(sha256(git(path.join(demo, "bsp"), ["ls-files", "--stage", "-z"], env)), baseStageDigestB);

    // 7. Create 2 real GitLab MRs (A and B)
    const mrA = await api<{ iid: number; web_url: string; description: string }>("POST", `/projects/${projects.a.id}/merge_requests`, {
      source_branch: branchA,
      target_branch: "main",
      title: `[spec7-${mode}] ${runId} demo-app`,
      description: `User note: preserve me (${mode})`,
    });
    const mrB = await api<{ iid: number; web_url: string; description: string }>("POST", `/projects/${projects.b.id}/merge_requests`, {
      source_branch: branchB,
      target_branch: "main",
      title: `[spec7-${mode}] ${runId} demo-bsp`,
      description: `User note: preserve me (${mode})`,
    });

    // 8. Sync cross-linked MR descriptions + readback verification
    const buildBlock = (repoId: string, otherUrl: string) =>
      renderManagedDeliveryDescription({
        deliveryBatchId: batch.batchId,
        workItemId,
        sourceIssueRef: issue.web_url,
        repositoryId: repoId,
        repositorySummary: `Updated ${repoId} to ${runId}`,
        subjectRevision: compositeSubject,
        jointBuildSummary: `${mode}: make -B all PASSED`,
        jointTestSummary: `${mode}: ${buildTestOut.replace(/\n/g, " | ")}`,
        reviewSummary: `${mode}: shared read-only review PASSED (zero index.lock)`,
        relatedMrUrls: [otherUrl],
      });
    const blockA = buildBlock("demo-app", mrB.web_url);
    const blockB = buildBlock("demo-bsp", mrA.web_url);
    const descResult = await syncBatchDescriptions({
      store: batchStore,
      batch,
      targets: [
        { repositoryId: "demo-app", changeRequestId: `${projects.a.id}!${mrA.iid}`, changeRequestUrl: mrA.web_url, managedBlock: blockA.managedBlock, desiredDigest: blockA.desiredDigest },
        { repositoryId: "demo-bsp", changeRequestId: `${projects.b.id}!${mrB.iid}`, changeRequestUrl: mrB.web_url, managedBlock: blockB.managedBlock, desiredDigest: blockB.desiredDigest },
      ],
      adapter: {
        readDescription: async (t) => {
          const projId = t.repositoryId === "demo-app" ? projects.a.id : projects.b.id;
          const iid = t.repositoryId === "demo-app" ? mrA.iid : mrB.iid;
          const m = await api<{ description: string }>("GET", `/projects/${projId}/merge_requests/${iid}`);
          return m.description ?? "";
        },
        updateDescription: async (t, description) => {
          const projId = t.repositoryId === "demo-app" ? projects.a.id : projects.b.id;
          const iid = t.repositoryId === "demo-app" ? mrA.iid : mrB.iid;
          await api("PUT", `/projects/${projId}/merge_requests/${iid}`, { description });
        },
      },
    });
    assert.equal(descResult.allSynced, true);

    // 9. Sync source GitLab Issue comment with readback + P0-1 idempotency check (re-run produces 0 duplicates)
    const issueAdapter = {
      findCommentByMarker: async (marker: string) => {
        const notes = await api<Array<{ id: number; body: string }>>("GET", `/projects/${projects.a.id}/issues/${issue.iid}/notes`);
        return notes.filter((n) => n.body.includes(marker)).map((n) => ({ id: String(n.id), body: n.body }));
      },
      createComment: async (body: string) => {
        const created = await api<{ id: number; body: string }>("POST", `/projects/${projects.a.id}/issues/${issue.iid}/notes`, { body });
        return { id: String(created.id) };
      },
      readComment: async (id: string) => {
        const notes = await api<Array<{ id: number; body: string }>>("GET", `/projects/${projects.a.id}/issues/${issue.iid}/notes`);
        const found = notes.find((n) => String(n.id) === id);
        if (!found) throw new Error("NOTE_NOT_FOUND");
        return { id: String(found.id), body: found.body };
      },
    };
    const issueSync1 = await syncBatchIssueComment({
      store: batchStore,
      batch,
      source: { kind: "gitlab-issue", gitlabInstance: gitlabBase, projectId: projects.a.id, issueIid: issue.iid },
      expectedMrUrls: [mrA.web_url, mrB.web_url],
      adapter: issueAdapter,
    });
    assert.equal(issueSync1.status, "synced");
    // Re-sync (simulating restart / lost response recovery) -> MUST reuse same comment ID
    const issueSync2 = await syncBatchIssueComment({
      store: batchStore,
      batch,
      source: { kind: "gitlab-issue", gitlabInstance: gitlabBase, projectId: projects.a.id, issueIid: issue.iid },
      expectedMrUrls: [mrA.web_url, mrB.web_url],
      adapter: issueAdapter,
    });
    assert.equal(issueSync2.commentId, issueSync1.commentId);

    // 10. Four-stage completion gate evaluation (spec §4.2.3 & P0-3)
    const facts = evaluateFrozenDeliveryBatch({
      batch,
      issueRequired: true,
      issueEvidence: { batchId: batch.batchId, workAttemptId, subjectRevision: compositeSubject, verified: true },
      members: [
        {
          batchId: batch.batchId,
          workAttemptId,
          subjectRevision: compositeSubject,
          repositoryId: "demo-app",
          targetProject: projects.a.path_with_namespace,
          targetBranch: "main",
          policyRevision: 1,
          publicationId: `pub-a-${runId}`,
          approvalSatisfied: true,
          pushedCommit: pushA.commitSha,
          verifiedRemoteCommit: pushA.commitSha,
          changeRequestId: `${projects.a.id}!${mrA.iid}`,
          changeRequestVerified: true,
          descriptionSynced: true,
        },
        {
          batchId: batch.batchId,
          workAttemptId,
          subjectRevision: compositeSubject,
          repositoryId: "demo-bsp",
          targetProject: projects.b.path_with_namespace,
          targetBranch: "main",
          policyRevision: 1,
          publicationId: `pub-b-${runId}`,
          approvalSatisfied: true,
          pushedCommit: pushB.commitSha,
          verifiedRemoteCommit: pushB.commitSha,
          changeRequestId: `${projects.b.id}!${mrB.iid}`,
          changeRequestVerified: true,
          descriptionSynced: true,
        },
      ],
    });
    assert.deepEqual(facts, {
      publicationSucceeded: true,
      changeRequestCreated: true,
      descriptionSynced: true,
      issueSynced: true,
      complete: true,
    });

    // 11. Scheme C retention check (workspace edits STILL present after delivery)
    assert.ok(readFileSync(versionFile, "utf8").includes(runId));
    assert.ok(readFileSync(boardFile, "utf8").includes(runId));

    // 12. Scheme C manual restore preview + apply using real stores & fenced physical lease
    const fencedIsolation = {
      kind: "fenced-physical-lease" as const,
      physicalWorkspaceId: demo,
      fencing: lease.fencing,
      assertHeld: () => {
        leaseStore.assertHeld({
          physicalWorkspaceId: alias,
          workItemId,
          workerId: `worker-${mode}`,
          fencing: lease.fencing,
          now: Date.now(),
        });
      },
    };
    const httpCtx = {
      restoreRecordStore,
      hasWritePermission: () => true,
      loadRestoreItems: (rec: Parameters<typeof loadRestoreItemsFromStores>[2]) =>
        loadRestoreItemsFromStores(artifactStore, checkpointStore, rec),
      acquirePreviewIsolation: () => fencedIsolation,
      withExclusiveLock: <T>(_id: string, action: (iso?: typeof fencedIsolation) => T) => action(fencedIsolation),
    };
    const previewRes = handleWorkspaceRestorePreview(httpCtx, { principalId: "admin", workAttemptId });
    assert.equal(previewRes.statusCode, 200);
    const applyRes = handleWorkspaceRestoreApply(httpCtx, { principalId: "admin", workAttemptId, confirmed: true });
    assert.equal(applyRes.statusCode, 200);

    // Verify restored byte-for-byte + pre-existing dirty file untouched + MRs still opened
    assert.equal(Buffer.compare(readFileSync(versionFile), baseVersionBytes), 0);
    assert.equal(Buffer.compare(readFileSync(boardFile), baseBoardBytes), 0);
    assert.equal(Buffer.compare(readFileSync(preexistingFile), basePreexistingBytes), 0);
    // Re-apply ownership for next round
    setRolePermissionsForSsh(demo, upperRepo);

    const mrACheck = await api<{ state: string }>("GET", `/projects/${projects.a.id}/merge_requests/${mrA.iid}`);
    const mrBCheck = await api<{ state: string }>("GET", `/projects/${projects.b.id}/merge_requests/${mrB.iid}`);
    assert.equal(mrACheck.state, "opened");
    assert.equal(mrBCheck.state, "opened");

    return {
      mode,
      runId,
      workItemId,
      workAttemptId,
      leaseFencing: lease.fencing,
      crossEntryBlocked,
      roleIsolationEvidence,
      issueUrl: issue.web_url,
      issueIid: issue.iid,
      deliveryCommentId: issueSync1.commentId,
      compositeSubject,
      buildTestOut,
      batchId: batch.batchId,
      fourStageFacts: facts,
      mrA: { iid: mrA.iid, url: mrA.web_url, commit: pushA.commitSha, state: mrACheck.state },
      mrB: { iid: mrB.iid, url: mrB.web_url, commit: pushB.commitSha, state: mrBCheck.state },
      demoCommonMrs: 0,
      restoreStatus: restoreRecordStore.get(workAttemptId)?.status,
    };
  } finally {
    leaseStore.release({
      physicalWorkspaceId: alias,
      workItemId,
      workerId: `worker-${mode}`,
      fencing: lease.fencing,
    });
  }
}

async function main() {
  const ts = Date.now();
  const root = `/var/tmp/skillhub-spec7-dual-${ts}`;
  mkdirSync(root, { recursive: true, mode: 0o755 });
  const { env } = makeAskpass(root);

  const leaseDb = new DatabaseSync(path.join(root, "leases.sqlite"));
  const leaseStore = new WorkspacePhysicalLeaseStore(leaseDb);
  const batchStore = new WorkspaceDeliveryBatchStore(path.join(root, "batches.sqlite"));
  const checkpointStore = new WorkspaceCheckpointStore(path.join(root, "checkpoints.sqlite"));
  const artifactStore = new WorkspaceRecoveryArtifactStore(path.join(root, "recovery-artifacts"));
  const restoreRecordStore = new WorkspaceRestoreRecordStore(path.join(root, "restore-records.sqlite"));

  try {
    const version = await api<{ version: string; revision: string }>("GET", "/version");
    const bot = await api<{ username: string }>("GET", "/user");
    const getProj = async (name: string) =>
      api<GitLabProject>("GET", `/projects/${encodeURIComponent(`${bot.username}/${name}`)}`);
    const projA = await getProj("mr-e2e-demo-app");
    const projB = await getProj("mr-e2e-demo-bsp");
    const projC = await getProj("mr-e2e-demo-common");
    const projD = await getProj("mr-e2e-demo-vendor");

    // Prepare single shared physical workspace + upper .repo directory
    const fixtureMeta = JSON.parse(
      execFileSync("python3", ["scripts/e2e/prepare-multi-repo-demo.py", "--output-dir", path.join(root, "fx"), "--run-id", `INIT-${ts}`], {
        encoding: "utf8",
      }),
    ) as { workspacePath: string };
    const demo = fixtureMeta.workspacePath;
    const upperRepo = path.join(path.dirname(demo), ".repo");
    mkdirSync(upperRepo, { recursive: true });
    writeFileSync(path.join(upperRepo, "manifest.xml"), "<manifest/>\n");

    // Sync local remotes with live GitLab CE 11.11.8
    const bindMain = (dir: string, url: string) => {
      git(dir, ["remote", "set-url", "local", url], env);
      git(dir, ["fetch", "local", "main"], env);
      git(dir, ["reset", "--hard", "FETCH_HEAD"], env);
      return git(dir, ["rev-parse", "HEAD"], env);
    };
    const heads = {
      a: bindMain(demo, toLocalGitUrl(projA.http_url_to_repo)),
      b: bindMain(path.join(demo, "bsp"), toLocalGitUrl(projB.http_url_to_repo)),
      c: bindMain(path.join(demo, "meta-common"), toLocalGitUrl(projC.http_url_to_repo)),
    };
    bindMain(path.join(demo, "vendor"), toLocalGitUrl(projD.http_url_to_repo));

    // Add a pre-existing dirty file in meta-app to verify byte-for-byte preservation
    writeFileSync(path.join(demo, "meta-app", "preexisting.txt"), "user-preexisting-dirty-data\n", { mode: 0o644 });
    setRolePermissionsForSsh(demo, upperRepo);

    const sshTarget: SshTargetConfig = {
      targetRef: "yocto-demo-ssh-live",
      host: "127.0.0.1",
      port: sshPort,
      user: sshUser,
      privateKeyPath: sshKeyPath,
      knownHostsPath: sshKnownHostsPath,
      workspacePath: demo,
      repositoryPath: ".",
      editablePaths: ["meta-app", "bsp/meta-board", "meta-common"],
      stateDir: path.join(root, "ssh-state"),
      commands: [],
      allowRoot: false,
    };

    // Register BOTH SSH and Docker aliases to the SAME physical workspace ID
    leaseStore.registerAlias(`ssh:${sshTarget.targetRef}:${demo}`, `physical:${demo}`);
    leaseStore.registerAlias(`docker:${demo}`, `physical:${demo}`);

    // Round 1: SSH Entry
    const sshReport = await runSingleEntry({
      mode: "ssh",
      runId: `SPEC7-SSH-${ts}`,
      demo,
      upperRepo,
      heads,
      projects: { a: projA, b: projB, c: projC },
      env,
      leaseStore,
      batchStore,
      checkpointStore,
      artifactStore,
      restoreRecordStore,
      sshTarget,
    });

    // Round 2: Docker Entry on the EXACT SAME physical workspace after Scheme C restore
    const dockerReport = await runSingleEntry({
      mode: "docker",
      runId: `SPEC7-DOCKER-${ts}`,
      demo,
      upperRepo,
      heads,
      projects: { a: projA, b: projB, c: projC },
      env,
      leaseStore,
      batchStore,
      checkpointStore,
      artifactStore,
      restoreRecordStore,
      sshTarget,
    });

    console.log(
      JSON.stringify(
        {
          gitlab: { url: gitlabBase, version: version.version, revision: version.revision },
          physicalWorkspace: demo,
          round1_ssh: sshReport,
          round2_docker: dockerReport,
        },
        null,
        2,
      ),
    );
  } finally {
    restoreRecordStore.close();
    checkpointStore.close();
    batchStore.close();
    leaseDb.close();
  }
}

main().catch((err) => {
  console.error("SPEC7_DUAL_ACCEPTANCE_FAILED:", err);
  process.exit(1);
});
