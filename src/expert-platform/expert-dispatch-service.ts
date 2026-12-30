import type { ExpertStore } from "./expert-store.js";
import { routeExpert } from "./router.js";
import type { DeploymentTaskSnapshot, ExpertTaskFeedbackInput, ExpertTaskStore, TaskRecord } from "./task-store.js";
import type { TaskExecutionKind } from "./task-store.js";
import type { VerificationPolicyStep } from "./verification-policy.js";
import { resolveRuntimeProfilePolicy } from "./runtime-profile-policy.js";
import { createWorkspaceAuthorizationSnapshot } from "./workspace-authorization-snapshot.js";
import type { WorkspaceAuthorizationSnapshot } from "./workspace-authorization-snapshot.js";

export interface DispatchInput {
  principalId: string;
  scope: string;
  idempotencyKey: string;
  sourceSessionId?: string;
  sourceClient?: string;
  sourceRequestId?: string;
  problem: string;
  expertId?: string;
  selectionMode?: "explicit" | "auto";
  repositoryId?: string;
  deploymentId?: string;
  workItemId?: string;
  workAttemptId?: string;
  workspaceKey?: string;
  workspacePermissionModel?: "shared-gid-v1" | "single-uid-v2";
  workspaceOwnerUid?: number;
  workspaceOwnerGid?: number;
  environmentRevision?: number;
  environmentImage?: string;
  environmentImageDigest?: string;
  environmentIdentity?: string;
  validationSnapshot?: VerificationPolicyStep[];
  executionKind?: TaskExecutionKind;
  executionWorkspaceAccess?: "read-only" | "read-write";
  requiredRuntimeProfile?: string;
  requiredWorkspaceAccess?: "read-only" | "read-write";
  preferredBackend?: "claude" | "codex";
  excludedWorkerId?: string;
}

export interface AvailableExpert {
  expertId: string;
  displayName: string;
  capabilities: string[];
  keywords: string[];
  repositoryIds: string[];
}

export interface ResolvedDispatch {
  expertId: string;
  selectionMode: "explicit" | "auto";
  repositoryId?: string;
  deploymentId: string;
  deploymentConfigVersion: number;
  runtimeProfile?: string;
  deploymentSnapshot?: DeploymentTaskSnapshot;
  workspaceAuthorization?: WorkspaceAuthorizationSnapshot;
}

export function resolveSkillHubAllowedHosts(host: string, env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const configured = (env.SKILL_HUB_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return host === "0.0.0.0"
    ? [...new Set(["localhost", "127.0.0.1", "[::1]", ...configured])]
    : configured.length > 0
      ? configured
      : undefined;
}

function deploymentRuntimePolicy(runtimeProfile: string) {
  try {
    return resolveRuntimeProfilePolicy(runtimeProfile);
  } catch {
    return null;
  }
}

function satisfiesWorkspaceAccess(actual: "read-only" | "read-write", required: "read-only" | "read-write"): boolean {
  return required === "read-only" || actual === "read-write";
}

export class ExpertDispatchService {
  private readonly allowedMcpHosts: ReadonlySet<string> | undefined;

  constructor(
    private readonly experts: ExpertStore,
    private readonly tasks: ExpertTaskStore,
    allowedMcpHosts: readonly string[] | undefined = resolveSkillHubAllowedHosts(process.env.HOST ?? "127.0.0.1"),
  ) {
    this.allowedMcpHosts = allowedMcpHosts
      ? new Set(allowedMcpHosts.map((host) => host.trim().toLowerCase()).filter(Boolean))
      : undefined;
  }

  listAvailable(principalId: string): AvailableExpert[] {
    if (!principalId.trim()) throw new Error("INVALID_REQUEST");
    const available = new Map<string, AvailableExpert>();

    for (const deployment of this.experts.listDeployments()) {
      if (!deployment.active || !deployment.principals.includes(principalId)) continue;
      const definition = this.experts.getDefinition(deployment.expertId);
      if (!definition.active) continue;

      const current = available.get(definition.id) ?? {
        expertId: definition.id,
        displayName: definition.displayName,
        capabilities: definition.capabilities,
        keywords: definition.keywords,
        repositoryIds: [],
      };
      current.repositoryIds = [...new Set([...current.repositoryIds, ...deployment.repositoryIds])].sort();
      available.set(definition.id, current);
    }

    return [...available.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  assertExpertAvailable(principalId: string, expertId: string): void {
    if (!principalId.trim() || !expertId.trim()) throw new Error("INVALID_REQUEST");

    const definition = this.experts.getDefinition(expertId);
    if (!definition.active) throw new Error("EXPERT_NOT_FOUND");

    const activeDeployments = this.experts
      .listDeployments()
      .filter((deployment) => deployment.expertId === expertId && deployment.active);
    if (activeDeployments.length === 0) throw new Error("EXPERT_NOT_FOUND");
    if (!activeDeployments.some((deployment) => deployment.principals.includes(principalId))) {
      throw new Error("EXPERT_FORBIDDEN");
    }
  }

  resolveForSharedReviewer(
    input: Omit<
      DispatchInput,
      "idempotencyKey" | "expertId" | "deploymentId" | "selectionMode" | "requiredWorkspaceAccess"
    >,
    deploymentId: string,
    inheritedRepository?: DeploymentTaskSnapshot["repository"],
  ): ResolvedDispatch {
    const normalizedDeploymentId = deploymentId.trim();
    const deployment = this.experts.listDeployments().find((item) => item.id === normalizedDeploymentId && item.active);
    if (!deployment) throw new Error("DEPLOYMENT_FORBIDDEN");
    if (deployment.workspaceRepositories !== undefined) {
      const workspaceAuthorization = createWorkspaceAuthorizationSnapshot(deployment);
      const definition = this.experts.getDefinition(deployment.expertId);
      if (!definition.active) throw new Error("EXPERT_UNAVAILABLE");
      const runtimePolicy = deploymentRuntimePolicy(deployment.runtimeProfile);
      if (!runtimePolicy || runtimePolicy.workspaceAccess !== "read-only") {
        throw new Error("RUNTIME_PROFILE_MISMATCH");
      }
      const effectiveMcp = this.resolveEffectiveMcp(deployment);
      const deploymentSnapshot: DeploymentTaskSnapshot | undefined = deployment.executor
        ? {
            deploymentId: deployment.id,
            configVersion: deployment.configVersion ?? 1,
            runtimeProfile: deployment.runtimeProfile,
            repository: null,
            executor: structuredClone(deployment.executor),
            workspaceAuthorization,
            ...(effectiveMcp ? { mcp: effectiveMcp } : {}),
          }
        : undefined;
      return {
        expertId: definition.id,
        selectionMode: "explicit",
        deploymentId: deployment.id,
        deploymentConfigVersion: deployment.configVersion ?? 1,
        runtimeProfile: deployment.runtimeProfile,
        workspaceAuthorization,
        ...(deploymentSnapshot ? { deploymentSnapshot } : {}),
      };
    }
    const definition = this.experts.getDefinition(deployment.expertId);
    if (!definition.active) throw new Error("EXPERT_UNAVAILABLE");
    const runtimePolicy = deploymentRuntimePolicy(deployment.runtimeProfile);
    if (!runtimePolicy || runtimePolicy.workspaceAccess !== "read-only") {
      throw new Error("RUNTIME_PROFILE_MISMATCH");
    }
    const effectiveMcp = this.resolveEffectiveMcp(deployment);
    const repositoryId = input.repositoryId ?? inheritedRepository?.id;
    const inheritedSource = inheritedRepository
      ? { ...inheritedRepository }
      : repositoryId
        ? (deployment.repositories ?? []).find((repository) => repository.id === repositoryId)
        : undefined;
    if (deployment.executor && !inheritedSource) throw new Error("SOURCE_REPOSITORY_UNAVAILABLE");
    const deploymentSnapshot: DeploymentTaskSnapshot | undefined =
      deployment.executor && inheritedSource
        ? {
            deploymentId: deployment.id,
            configVersion: deployment.configVersion ?? 1,
            runtimeProfile: deployment.runtimeProfile,
            repository: { ...inheritedSource },
            executor: structuredClone(deployment.executor),
            ...(effectiveMcp ? { mcp: effectiveMcp } : {}),
          }
        : undefined;
    return {
      expertId: definition.id,
      selectionMode: "explicit",
      ...(repositoryId ? { repositoryId } : {}),
      deploymentId: deployment.id,
      deploymentConfigVersion: deployment.configVersion ?? 1,
      runtimeProfile: deployment.runtimeProfile,
      ...(deploymentSnapshot ? { deploymentSnapshot } : {}),
    };
  }

  private resolveEffectiveMcp(
    selected: ReturnType<ExpertStore["listDeployments"]>[number],
  ): DeploymentTaskSnapshot["mcp"] {
    const configuredMcp = selected.mcp;
    const profileId = configuredMcp?.profileRef ?? "default";
    let profile;
    try {
      profile = this.experts.getMcpProfile(profileId);
    } catch (error) {
      if (configuredMcp || (error instanceof Error && error.message !== "EXPERT_MCP_PROFILE_NOT_FOUND")) throw error;
    }
    let effectiveMcp: DeploymentTaskSnapshot["mcp"];
    if (profile) {
      if (
        configuredMcp?.allowedTools &&
        configuredMcp.allowedTools.some((tool) => !profile!.allowedTools.includes(tool))
      ) {
        throw new Error("MCP_PROFILE_TOOL_NOT_ALLOWED");
      }
      effectiveMcp = {
        profileRef: profile.id,
        urlOverride: configuredMcp?.urlOverride ?? profile.url,
        credentialRef: configuredMcp?.credentialRef ?? profile.credentialRef,
        allowedTools: configuredMcp?.allowedTools ?? profile.allowedTools,
        required: configuredMcp?.required ?? profile.required,
      };
    } else if (configuredMcp?.credentialRef && configuredMcp.allowedTools) {
      effectiveMcp = {
        ...configuredMcp,
        credentialRef: configuredMcp.credentialRef,
        allowedTools: configuredMcp.allowedTools,
        required: configuredMcp.required ?? false,
      };
    }
    if (effectiveMcp?.required) {
      const endpoint = effectiveMcp.urlOverride;
      if (!endpoint) throw new Error("WORKER_MCP_URL_NOT_CONFIGURED");
      const host = new URL(endpoint).hostname.toLowerCase();
      if (this.allowedMcpHosts && !this.allowedMcpHosts.has(host)) {
        throw new Error(`WORKER_MCP_HOST_NOT_ALLOWED:${host}`);
      }
    }
    return effectiveMcp;
  }

  resolveForDeployment(
    input: Omit<
      DispatchInput,
      "idempotencyKey" | "expertId" | "deploymentId" | "selectionMode" | "requiredWorkspaceAccess"
    >,
    deploymentId: string,
  ): ResolvedDispatch {
    const normalizedDeploymentId = deploymentId.trim();
    const deployment = this.experts.listDeployments().find((item) => item.id === normalizedDeploymentId && item.active);
    if (!deployment) throw new Error("DEPLOYMENT_FORBIDDEN");
    const runtimePolicy = deploymentRuntimePolicy(deployment.runtimeProfile);
    if (!runtimePolicy || runtimePolicy.workspaceAccess !== "read-only") {
      throw new Error("RUNTIME_PROFILE_MISMATCH");
    }
    return this.resolve({
      ...input,
      expertId: deployment.expertId,
      deploymentId: deployment.id,
      selectionMode: "explicit",
      requiredWorkspaceAccess: "read-only",
    });
  }

  resolve(input: Omit<DispatchInput, "idempotencyKey"> & { idempotencyKey?: string }): ResolvedDispatch {
    const deployments = this.experts.listDeployments();
    const candidates = deployments.flatMap((deployment) => {
      if (!deployment.active) return [];
      const definition = this.experts.getDefinition(deployment.expertId);
      if (!definition.active) return [];
      return [
        {
          id: definition.id,
          capabilities: definition.capabilities,
          keywords: definition.keywords,
          repositories: deployment.repositoryIds,
          principals: deployment.principals,
          active: true,
        },
      ];
    });

    const route = routeExpert(candidates, {
      principal: input.principalId,
      problem: input.problem,
      expertId: input.expertId,
      selectionMode: input.selectionMode,
      repositoryId: input.repositoryId,
    });
    const requiredRuntimeProfile = input.requiredRuntimeProfile?.trim() || undefined;
    const requiredWorkspaceAccess = input.requiredWorkspaceAccess;
    const preferredBackend = input.preferredBackend;
    if (requiredRuntimeProfile && requiredWorkspaceAccess) {
      const policy = deploymentRuntimePolicy(requiredRuntimeProfile);
      if (!policy || !satisfiesWorkspaceAccess(policy.workspaceAccess, requiredWorkspaceAccess))
        throw new Error("RUNTIME_PROFILE_MISMATCH");
    }

    const expertDeployments = deployments.filter(
      (deployment) =>
        deployment.active &&
        deployment.expertId === route.expertId &&
        deployment.principals.includes(input.principalId),
    );
    const explicitDeployment = input.deploymentId
      ? expertDeployments.find((deployment) => deployment.id === input.deploymentId)
      : undefined;
    if (input.deploymentId && !explicitDeployment) throw new Error("DEPLOYMENT_FORBIDDEN");

    if (explicitDeployment && requiredRuntimeProfile && explicitDeployment.runtimeProfile !== requiredRuntimeProfile) {
      throw new Error("RUNTIME_PROFILE_MISMATCH");
    }
    if (explicitDeployment && requiredWorkspaceAccess) {
      const policy = deploymentRuntimePolicy(explicitDeployment.runtimeProfile);
      if (!policy || !satisfiesWorkspaceAccess(policy.workspaceAccess, requiredWorkspaceAccess)) {
        throw new Error("RUNTIME_PROFILE_MISMATCH");
      }
    }

    let runtimeEligible = input.deploymentId ? (explicitDeployment ? [explicitDeployment] : []) : expertDeployments;
    if (requiredRuntimeProfile) {
      runtimeEligible = runtimeEligible.filter((deployment) => deployment.runtimeProfile === requiredRuntimeProfile);
    } else if (requiredWorkspaceAccess) {
      runtimeEligible = runtimeEligible.filter((deployment) =>
        (() => {
          const policy = deploymentRuntimePolicy(deployment.runtimeProfile);
          return policy ? satisfiesWorkspaceAccess(policy.workspaceAccess, requiredWorkspaceAccess) : false;
        })(),
      );
    }
    if (runtimeEligible.length === 0) {
      if (requiredRuntimeProfile || requiredWorkspaceAccess) throw new Error("RUNTIME_PROFILE_UNAVAILABLE");
      throw new Error(input.deploymentId ? "DEPLOYMENT_FORBIDDEN" : "DEPLOYMENT_REQUIRED");
    }

    let narrowed = runtimeEligible;
    if (!input.deploymentId && preferredBackend && narrowed.length > 1) {
      const preferred = narrowed.filter((deployment) => {
        const policy = deploymentRuntimePolicy(deployment.runtimeProfile);
        return deployment.executor?.backend === preferredBackend || policy?.backend === preferredBackend;
      });
      if (preferred.length > 0) narrowed = preferred;
    }
    if (!input.deploymentId && requiredWorkspaceAccess && narrowed.length > 1) {
      const exact = narrowed.filter(
        (deployment) => deploymentRuntimePolicy(deployment.runtimeProfile)?.workspaceAccess === requiredWorkspaceAccess,
      );
      if (exact.length > 0) narrowed = exact;
    }

    const singleMultiRepoDeployment =
      !input.repositoryId &&
      narrowed.length === 1 &&
      Array.isArray(narrowed[0]!.workspaceRepositories) &&
      narrowed[0]!.workspaceRepositories.length > 0
        ? narrowed[0]!
        : undefined;
    const availableRepositoryIds = [
      ...new Set(
        runtimeEligible.flatMap((deployment) => deployment.repositories ?? []).map((repository) => repository.id),
      ),
    ].sort();
    if (!input.repositoryId && !singleMultiRepoDeployment && availableRepositoryIds.length > 1) {
      throw new Error("REPOSITORY_REQUIRED");
    }
    const configuredRepositoryId =
      input.repositoryId ??
      (singleMultiRepoDeployment
        ? (singleMultiRepoDeployment.workspaceRepositories!.find((entry) => entry.repositoryPath === ".")
            ?.repositoryId ??
          singleMultiRepoDeployment.workspaceRepositories![0]?.repositoryId ??
          singleMultiRepoDeployment.repositories?.[0]?.id)
        : availableRepositoryIds[0]);
    let eligible = (singleMultiRepoDeployment ? [singleMultiRepoDeployment] : runtimeEligible).filter(
      (deployment) => !configuredRepositoryId || deployment.repositoryIds.includes(configuredRepositoryId),
    );
    if (configuredRepositoryId && eligible.length === 0) throw new Error("REPOSITORY_FORBIDDEN");

    if (!input.deploymentId && preferredBackend && eligible.length > 1) {
      const preferred = eligible.filter((deployment) => {
        const policy = deploymentRuntimePolicy(deployment.runtimeProfile);
        return deployment.executor?.backend === preferredBackend || policy?.backend === preferredBackend;
      });
      if (preferred.length > 0) eligible = preferred;
    }
    if (!input.deploymentId && requiredWorkspaceAccess && eligible.length > 1) {
      const exact = eligible.filter(
        (deployment) => deploymentRuntimePolicy(deployment.runtimeProfile)?.workspaceAccess === requiredWorkspaceAccess,
      );
      if (exact.length > 0) eligible = exact;
    }

    const selected = input.deploymentId
      ? eligible.find((deployment) => deployment.id === input.deploymentId)
      : eligible.length === 1
        ? eligible[0]
        : undefined;
    if (!selected) throw new Error(input.deploymentId ? "DEPLOYMENT_FORBIDDEN" : "DEPLOYMENT_REQUIRED");
    // Never let an older single-repository task snapshot silently discard workspace authorization.
    const workspaceAuthorization = selected.workspaceRepositories !== undefined
      ? createWorkspaceAuthorizationSnapshot(selected)
      : undefined;
    const source = (selected.repositories ?? []).find((repository) => repository.id === configuredRepositoryId);
    if (selected.executor && !source) throw new Error("SOURCE_REPOSITORY_UNAVAILABLE");
    const effectiveMcp = this.resolveEffectiveMcp(selected);
    const deploymentSnapshot: DeploymentTaskSnapshot | undefined =
      selected.executor && source
        ? {
            deploymentId: selected.id,
            configVersion: selected.configVersion ?? 1,
            runtimeProfile: selected.runtimeProfile,
            repository: { ...source },
            executor: structuredClone(selected.executor),
            ...(effectiveMcp ? { mcp: effectiveMcp } : {}),
          }
        : undefined;
    return {
      expertId: route.expertId,
      selectionMode: route.selectionMode,
      ...(configuredRepositoryId ? { repositoryId: configuredRepositoryId } : {}),
      deploymentId: selected.id,
      deploymentConfigVersion: selected.configVersion ?? 1,
      runtimeProfile: selected.runtimeProfile,
      ...(deploymentSnapshot ? { deploymentSnapshot } : {}),
      ...(workspaceAuthorization ? { workspaceAuthorization } : {}),
    };
  }
  submit(input: DispatchInput): TaskRecord {
    // Resolve an already-active auto delegation before attempting to route a
    // rephrased problem. Router availability/scoring must not defeat idempotency.
    const autoSourceRequestSlot = JSON.stringify(["auto", input.repositoryId ?? null]);
    if ((input.selectionMode ?? "auto") === "auto" && input.sourceRequestId) {
      const existing = this.tasks.findActiveSourceRequest({ ...input, sourceRequestSlot: autoSourceRequestSlot });
      if (existing) return existing;
    }
    const resolved = this.resolve(input);
    return this.submitResolved(input, resolved);
  }

  submitResolved(input: DispatchInput, resolved: ResolvedDispatch): TaskRecord {
    const autoSourceRequestSlot = JSON.stringify(["auto", input.repositoryId ?? null]);
    let effectiveResolved = resolved;
    if (resolved.deploymentSnapshot?.mcp) {
      const currentTools = resolved.deploymentSnapshot.mcp.allowedTools;
      let nextTools = currentTools;
      if (input.sourceClient === "work_dag_collaboration") {
        nextTools = currentTools.filter((tool) => tool !== "consult_expert" && tool !== "recall_expert");
      } else if (input.sourceClient === "work_dag_shared_review" || input.sourceClient === "work_dag_review") {
        nextTools = [
          ...new Set([
            ...currentTools.filter((tool) => tool !== "consult_expert" && tool !== "recall_expert"),
            "submit_review_result",
          ]),
        ];
      } else if (input.sourceClient === "work_dag") {
        nextTools = [...new Set([...currentTools, "submit_agent_outcome"])];
      }
      if (nextTools !== currentTools) {
        effectiveResolved = {
          ...resolved,
          deploymentSnapshot: {
            ...resolved.deploymentSnapshot,
            mcp: {
              ...resolved.deploymentSnapshot.mcp,
              allowedTools: nextTools,
            },
          },
        };
      }
    }
    return this.tasks.submit({
      principalId: input.principalId,
      scope: input.scope,
      idempotencyKey: input.idempotencyKey,
      sourceSessionId: input.sourceSessionId,
      sourceClient: input.sourceClient,
      sourceRequestId: input.sourceRequestId,
      workItemId: input.workItemId,
      workAttemptId: input.workAttemptId,
      workspaceKey: input.workspaceKey,
      workspacePermissionModel: input.workspacePermissionModel,
      workspaceOwnerUid: input.workspaceOwnerUid,
      workspaceOwnerGid: input.workspaceOwnerGid,
      environmentRevision: input.environmentRevision,
      environmentImage: input.environmentImage,
      environmentImageDigest: input.environmentImageDigest,
      environmentIdentity: input.environmentIdentity,
      validationSnapshot: input.validationSnapshot,
      executionKind: input.executionKind,
      executionWorkspaceAccess: input.executionWorkspaceAccess,
      excludedWorkerId: input.excludedWorkerId,
      problem: input.problem,
      expertId: effectiveResolved.expertId,
      repositoryId: effectiveResolved.repositoryId,
      selectionMode: effectiveResolved.selectionMode,
      deploymentId: effectiveResolved.deploymentId,
      sourceRequestSlot:
        resolved.selectionMode === "auto"
          ? autoSourceRequestSlot
          : JSON.stringify([resolved.expertId, resolved.repositoryId ?? null, resolved.deploymentId]),
      schemaVersion: effectiveResolved.workspaceAuthorization ? 3 : effectiveResolved.deploymentSnapshot ? 2 : 1,
      ...(effectiveResolved.deploymentSnapshot ? {
        deploymentSnapshot: {
          ...effectiveResolved.deploymentSnapshot,
          ...(effectiveResolved.workspaceAuthorization ? { workspaceAuthorization: effectiveResolved.workspaceAuthorization } : {}),
        },
      } : {}),
    });
  }

  getResult(taskId: string, principalId: string, scope: string) {
    const task = this.tasks.get(taskId, principalId, scope);
    if (task.status !== "succeeded") throw new Error("TASK_NOT_READY");
    return { task, feedback: this.tasks.getFeedback(taskId, principalId, scope) };
  }

  submitFeedback(taskId: string, principalId: string, scope: string, input: ExpertTaskFeedbackInput) {
    return this.tasks.submitFeedback(taskId, principalId, scope, input);
  }
}
