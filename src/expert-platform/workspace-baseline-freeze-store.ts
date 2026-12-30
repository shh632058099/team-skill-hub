import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WorkspaceRepositoryBaseInfo } from "./execution-backend.js";
import { authorizeWorkspaceBaselines } from "./workspace-baseline-authorization.js";
import {
  assertWorkspaceFreezeFence,
  withWorkspaceFreezeFence,
  type WorkspaceFreezeAuthorization,
  type WorkspaceFreezeFence,
} from "./workspace-freeze-fence.js";
import type { WorkspaceAuthorizationSnapshot } from "./workspace-authorization-snapshot.js";
import type {
  WorkspaceRecoveryArtifactRef,
  WorkspaceRecoveryArtifactStore,
} from "./workspace-recovery-artifact-store.js";

export interface WorkspaceBaselineFreezeRecord {
  version: 1;
  freezeId: string;
  taskId: string;
  runId: string;
  taskFencing: number;
  workItemId: string;
  workAttemptId: string;
  workspaceKey: string;
  targetRef: string;
  targetFencing: number;
  targetConfigRevision: string;
  authorization: WorkspaceFreezeAuthorization;
  recoveryArtifact: WorkspaceRecoveryArtifactRef;
  repositories: Array<{ repositoryId: string; baseline: WorkspaceRepositoryBaseInfo; baselineDigest: string }>;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

type WorkspaceBaselineFreezeInput = {
  fence: WorkspaceFreezeFence;
  snapshot: WorkspaceAuthorizationSnapshot;
  baselines: readonly WorkspaceRepositoryBaseInfo[];
  workspaceRoot: string;
  recoveryArtifact?: { store: WorkspaceRecoveryArtifactStore; reference: WorkspaceRecoveryArtifactRef };
};

export function freezeWorkspaceBaseline(
  db: DatabaseSync,
  input: WorkspaceBaselineFreezeInput,
): { alreadyFrozen: boolean; record: WorkspaceBaselineFreezeRecord } {
  return withWorkspaceFreezeFence(db, input.fence, () => buildWorkspaceBaselineFreezeRecord(db, input));
}

export function buildWorkspaceBaselineFreezeRecord(
  db: DatabaseSync,
  input: WorkspaceBaselineFreezeInput,
): { alreadyFrozen: boolean; record: WorkspaceBaselineFreezeRecord } {
  if (!db.isTransaction) throw new Error("WORKSPACE_FREEZE_TRANSACTION_REQUIRED");
  assertWorkspaceFreezeFence(db, input.fence);
  if (!input.recoveryArtifact) throw new Error("WORKSPACE_RECOVERY_ARTIFACT_REQUIRED");
  const verifiedArtifact = input.recoveryArtifact.store.verify(input.recoveryArtifact.reference.artifactId);
  let artifactContents;
  try {
    artifactContents = input.recoveryArtifact.store.inspect(
      verifiedArtifact.artifactId,
      verifiedArtifact.manifestDigest,
    );
  } catch {
    throw new Error("WORKSPACE_RECOVERY_ARTIFACT_INVALID");
  }
  if (
    verifiedArtifact.artifactId !== input.recoveryArtifact.reference.artifactId ||
    verifiedArtifact.version !== input.recoveryArtifact.reference.version ||
    verifiedArtifact.createdAt !== input.recoveryArtifact.reference.createdAt ||
    verifiedArtifact.byteLength !== input.recoveryArtifact.reference.byteLength ||
    verifiedArtifact.manifestDigest !== input.recoveryArtifact.reference.manifestDigest ||
    artifactContents.physicalWorkspaceId !== input.workspaceRoot ||
    artifactContents.workItemId !== input.fence.workItemId ||
    artifactContents.workAttemptId !== input.fence.workAttemptId ||
    artifactContents.workspaceKey !== input.fence.workspaceKey ||
    artifactContents.repositories.length !== input.snapshot.repositories.length ||
    artifactContents.repositories.some((repository, index) => {
      const baseline = input.baselines.find((item) => item.repositoryPath === repository.repositoryPath);
      return (
        repository.repositoryId !== input.snapshot.repositories[index]?.repository.id ||
        repository.repositoryPath !== input.snapshot.repositories[index]?.repositoryPath ||
        !baseline ||
        repository.baseCommit.toLowerCase() !== baseline.baseCommit.toLowerCase() ||
        repository.branch !== baseline.branch ||
        repository.detached !== baseline.detached ||
        !baseline.rawIndexDigest ||
        !/^[a-f0-9]{64}$/i.test(baseline.rawIndexDigest) ||
        createHash("sha256").update(repository.indexBytes).digest("hex") !== baseline.rawIndexDigest.toLowerCase() ||
        (() => {
          if (
            repository.entries.some(
              (entry) => !Buffer.from(entry.pathBytes.toString("utf8"), "utf8").equals(entry.pathBytes),
            )
          )
            return true;
          const recovered = Object.fromEntries(
            repository.entries
              .filter((entry) => entry.type === "file" || entry.type === "symlink")
              .map((entry) => {
                const relativePath = entry.pathBytes.toString("utf8");
                const bytes = entry.type === "file" ? entry.content : entry.linkTargetBytes;
                return [
                  relativePath,
                  `${entry.type === "symlink" ? "120000" : entry.mode & 0o111 ? "100755" : "100644"}:${createHash("sha256").update(bytes).digest("hex")}`,
                ];
              }),
          );
          const expected = baseline.initialDirtyDigests ?? {};
          const absent = new Set(
            repository.entries
              .filter((entry) => entry.baselineState === "absent")
              .map((entry) => entry.pathBytes.toString("base64")),
          );
          const deleted = Object.entries(expected)
            .filter(([, value]) => value === "DELETED")
            .map(([file]) => Buffer.from(file, "utf8").toString("base64"));
          return (
            absent.size !== deleted.length ||
            deleted.some((file) => !absent.has(file)) ||
            Object.keys(recovered).length !==
              Object.keys(expected).filter((file) => expected[file] !== "DELETED").length ||
            Object.entries(expected).some(([file, value]) => value !== "DELETED" && recovered[file] !== value)
          );
        })()
      );
    })
  ) {
    throw new Error("WORKSPACE_RECOVERY_ARTIFACT_INVALID");
  }
  const envKind = input.fence.environmentKind ?? "ssh-target";
  if (
    input.snapshot.deploymentId !== input.fence.deploymentId ||
    input.snapshot.configVersion !== input.fence.deploymentConfigVersion
  )
    throw new Error("WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH");
  if (
    envKind === "ssh-target" &&
    (input.fence.targetConfigRevision !== input.fence.targetConfigRevision.toLowerCase() ||
      !/^[a-f0-9]{16}$/.test(input.fence.targetConfigRevision))
  )
    throw new Error("WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH");
  const authorized = authorizeWorkspaceBaselines(input.snapshot, input.baselines, input.workspaceRoot);
  const authorization: WorkspaceFreezeAuthorization = {
    deploymentId: input.snapshot.deploymentId,
    configVersion: input.snapshot.configVersion,
    repositories: input.snapshot.repositories.map(({ repository, repositoryPath, editablePaths }) => ({
      repositoryId: repository.id,
      sourceUrl: repository.url,
      branch: repository.branch,
      ...(repository.credentialRef ? { credentialRef: repository.credentialRef } : {}),
      ...(repository.publicationPolicy ? { publicationPolicy: structuredClone(repository.publicationPolicy) } : {}),
      ...(repository.verificationPolicy ? { verificationPolicy: structuredClone(repository.verificationPolicy) } : {}),
      repositoryPath,
      editablePaths: [...editablePaths],
    })),
    verificationSteps: structuredClone(input.snapshot.verificationSteps),
  };
  const identity = {
    version: 1 as const,
    taskId: input.fence.taskId,
    runId: input.fence.runId,
    taskFencing: input.fence.taskFencing,
    workItemId: input.fence.workItemId,
    workAttemptId: input.fence.workAttemptId,
    workspaceKey: input.fence.workspaceKey,
    targetRef: input.fence.targetRef,
    targetFencing: input.fence.targetFencing,
    targetConfigRevision: input.fence.targetConfigRevision,
    authorization,
    recoveryArtifact: verifiedArtifact,
    repositories: authorized,
  };
  const canonical = canonicalJson(identity);
  const digest = createHash("sha256").update(canonical).digest("hex");
  const proposed: WorkspaceBaselineFreezeRecord = {
    ...identity,
    freezeId: `${input.fence.workAttemptId}:${digest}`,
  };
  {
    const taskSnapshot = db
      .prepare(
        `SELECT schema_version,deployment_id,deployment_config_version,deployment_snapshot_json,work_attempt_id,work_item_id
      FROM expert_tasks WHERE task_id=?`,
      )
      .get(input.fence.taskId) as
      | {
          schema_version: number;
          deployment_id: string | null;
          deployment_config_version: number | null;
          deployment_snapshot_json: string | null;
          work_attempt_id: string | null;
          work_item_id: string | null;
        }
      | undefined;
    if (
      !taskSnapshot ||
      taskSnapshot.schema_version !== 3 ||
      taskSnapshot.deployment_id !== input.snapshot.deploymentId ||
      Number(taskSnapshot.deployment_config_version) !== input.snapshot.configVersion ||
      taskSnapshot.work_attempt_id !== input.fence.workAttemptId ||
      taskSnapshot.work_item_id !== input.fence.workItemId ||
      !taskSnapshot.deployment_snapshot_json
    )
      throw new Error("WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH");
    let pinnedSnapshot: unknown;
    try {
      pinnedSnapshot = JSON.parse(taskSnapshot.deployment_snapshot_json);
    } catch {
      throw new Error("WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH");
    }
    const pinned = pinnedSnapshot as {
      deploymentId?: unknown;
      configVersion?: unknown;
      workspaceAuthorization?: unknown;
      executor?: { environment?: { kind?: unknown; targetRef?: unknown } };
    } | null;
    const pinnedEnvKind = pinned?.executor?.environment?.kind;
    const envMatches =
      envKind === "ssh-target"
        ? pinnedEnvKind === "ssh-target" && pinned?.executor?.environment?.targetRef === input.fence.targetRef
        : pinnedEnvKind === undefined || pinnedEnvKind === "ephemeral-docker" || pinnedEnvKind === "docker";
    if (
      !pinned ||
      typeof pinned !== "object" ||
      pinned.deploymentId !== input.snapshot.deploymentId ||
      Number(pinned.configVersion) !== input.snapshot.configVersion ||
      canonicalJson(pinned.workspaceAuthorization) !== canonicalJson(input.snapshot) ||
      !envMatches
    )
      throw new Error("WORKSPACE_BASELINE_AUTHORIZATION_MISMATCH");
    const workspace = db
      .prepare("SELECT base_commit_frozen_json FROM work_workspaces WHERE workspace_key=?")
      .get(input.fence.workspaceKey) as { base_commit_frozen_json: string | null } | undefined;
    if (!workspace) throw new Error("WORKSPACE_NOT_FOUND");
    if (workspace.base_commit_frozen_json) {
      let existing: unknown;
      try {
        existing = JSON.parse(workspace.base_commit_frozen_json);
      } catch {
        throw new Error("WORKSPACE_BASELINE_RECORD_INVALID");
      }
      if (
        !existing ||
        typeof existing !== "object" ||
        (existing as { freezeId?: unknown }).freezeId !== proposed.freezeId ||
        canonicalJson(existing) !== canonicalJson(proposed)
      )
        throw new Error("WORKSPACE_BASE_CONFLICT");
      return { alreadyFrozen: true, record: existing as WorkspaceBaselineFreezeRecord };
    }
    const result = db
      .prepare(
        `UPDATE work_workspaces SET base_commit_frozen_json=?,base_commit=?,branch=?,last_used_at=?
      WHERE workspace_key=? AND base_commit_frozen_json IS NULL`,
      )
      .run(
        JSON.stringify(proposed),
        authorized[0]!.baseline.baseCommit,
        authorized[0]!.baseline.branch,
        input.fence.now,
        input.fence.workspaceKey,
      );
    if (result.changes !== 1) throw new Error("WORKSPACE_BASE_CONFLICT");
    return { alreadyFrozen: false, record: proposed };
  }
}
