import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeVerificationPolicy, type VerificationPolicyStep } from "./verification-policy.js";
import { resolveRuntimeProfilePolicy } from "./runtime-profile-policy.js";
import { normalizeEditablePaths } from "./workspace-editable-paths.js";
import { normalizeExpertExecutionEnvironment, type ExpertExecutionEnvironmentConfig } from "./ssh-target-config.js";

export interface ExpertModelConfig {
  providerId: string;
  model: string;
  baseUrl: string;
  wireApi: "responses" | "anthropic-messages";
  credentialRef?: string;
  allowedEnvNames: string[];
}

export interface ExpertMcpProfile {
  id: string;
  url: string;
  credentialRef: string;
  allowedTools: string[];
  required: boolean;
}

export interface ExpertDefinition {
  id: string;
  displayName: string;
  capabilities: string[];
  keywords: string[];
  active: boolean;
  modelConfig?: ExpertModelConfig;
}

function hasForbiddenGitRefChar(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127 || "\\ ~^:?*[]".includes(character)) return true;
  }
  return false;
}

export interface RepositoryPublicationPolicy {
  version: number;
  permissions: Array<"prepare-commit" | "push-work-branch" | "create-change-request">;
  branchPrefix: string;
  protectedBranches: string[];
  allowedPushRemote?: string;
  credentialRef?: string;
  allowForcePush: false;
  allowDeleteRef: false;
}

export interface RepositoryVerificationPolicy {
  version: number;
  required: VerificationPolicyStep[];
}

export type GitRepositoryProvider = "github" | "gitlab";

export interface ExpertSourceRepository {
  id: string;
  url: string;
  branch: string;
  provider?: GitRepositoryProvider;
  credentialRef?: string;
  gitProxyUrl?: string;
  publicationPolicy?: RepositoryPublicationPolicy;
  verificationPolicy?: RepositoryVerificationPolicy;
}

export interface WorkspaceRepositoryAuthorization {
  repositoryId: string;
  repositoryPath: string;
  editablePaths: string[];
}

export interface ExpertDeploymentRecord {
  id: string;
  expertId: string;
  repositoryIds: string[];
  repositories?: ExpertSourceRepository[];
  workspaceRepositories?: WorkspaceRepositoryAuthorization[];
  principals: string[];
  runtimeProfile: string;
  workspaceMutationAuthorization?: "allowed" | "forbidden";
  active: boolean;
  executor?: {
    backend: "claude" | "codex";
    modelConfig: ExpertModelConfig;
    environment?: ExpertExecutionEnvironmentConfig;
  };
  mcp?: {
    profileRef?: string;
    urlOverride?: string;
    credentialRef?: string;
    allowedTools?: string[];
    required?: boolean;
  };
  configVersion?: number;
}

type DefinitionRow = {
  id: string;
  display_name: string;
  capabilities_json: string;
  keywords_json: string;
  active: number;
  model_config_json?: string;
};

type DeploymentRow = {
  id: string;
  expert_id: string;
  repository_ids_json: string;
  repositories_json?: string;
  workspace_repositories_json?: string;
  principals_json: string;
  runtime_profile: string;
  workspace_mutation_authorization?: string | null;
  active: number;
  executor_json?: string;
  mcp_json?: string;
  config_version?: number;
};

function stringArray(value: string): string[] {
  const parsed = JSON.parse(value) as unknown;
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new Error("EXPERT_RECORD_INVALID");
  }
  return parsed;
}

function normalizeWorkspaceRepositories(
  value: unknown,
  repositories: ExpertSourceRepository[],
): WorkspaceRepositoryAuthorization[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("INVALID_EXPERT_DEPLOYMENT");
  const ids = new Set<string>();
  const roots = new Set<string>();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("INVALID_EXPERT_DEPLOYMENT");
    const item = entry as Record<string, unknown>;
    if (
      Object.keys(item).some((key) => !["repositoryId", "repositoryPath", "editablePaths"].includes(key)) ||
      typeof item.repositoryId !== "string" ||
      repositories.filter((repository) => repository.id === item.repositoryId).length !== 1 ||
      typeof item.repositoryPath !== "string"
    )
      throw new Error("INVALID_EXPERT_DEPLOYMENT");
    let root: string;
    let editablePaths: string[];
    try {
      const hasControl = (value: string) =>
        [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
      if (
        hasControl(item.repositoryPath) ||
        !Array.isArray(item.editablePaths) ||
        item.editablePaths.some((entry: unknown) => typeof entry !== "string" || hasControl(entry))
      ) {
        throw new Error("INVALID_EDITABLE_PATH");
      }
      root = normalizeEditablePaths([item.repositoryPath])[0]!.replace(/\/$/, "") || ".";
      editablePaths = normalizeEditablePaths(item.editablePaths);
    } catch {
      throw new Error("INVALID_EXPERT_DEPLOYMENT");
    }
    if (ids.has(item.repositoryId) || roots.has(root)) throw new Error("INVALID_EXPERT_DEPLOYMENT");
    ids.add(item.repositoryId);
    roots.add(root);
    return { repositoryId: item.repositoryId, repositoryPath: root, editablePaths };
  });
}

function isValidModelConfig(config: ExpertModelConfig): boolean {
  if (!config.providerId.trim() || config.providerId.length > 100 || !config.model.trim() || config.model.length > 200)
    return false;
  if (
    !(["responses", "anthropic-messages"] as string[]).includes(config.wireApi) ||
    !Array.isArray(config.allowedEnvNames) ||
    config.allowedEnvNames.length === 0
  )
    return false;
  if (
    config.allowedEnvNames.some(
      (name) =>
        !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name) ||
        /^(PATH|HOME|CODEX_HOME|LD_PRELOAD|LD_LIBRARY_PATH|NODE_OPTIONS|BASH_ENV|ENV|IFS|SHELLOPTS)$/.test(name) ||
        name.startsWith("DOCKER_"),
    )
  )
    return false;
  if (config.credentialRef !== undefined && (!config.credentialRef.trim() || config.credentialRef.length > 100))
    return false;
  try {
    const url = new URL(config.baseUrl);
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return false;
  } catch {
    return false;
  }
  return config.baseUrl.length <= 2048;
}

function parseModelConfig(value: string | undefined): ExpertModelConfig | undefined {
  if (!value || value === "null") return undefined;
  const parsed = JSON.parse(value) as ExpertModelConfig;
  if (!isValidModelConfig(parsed)) throw new Error("EXPERT_RECORD_INVALID");
  return parsed;
}

function validMcpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      raw.length <= 2048
    );
  } catch {
    return false;
  }
}

function validMcpToolName(tool: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(tool);
}

export class ExpertStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS expert_definitions (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        capabilities_json TEXT NOT NULL,
        keywords_json TEXT NOT NULL,
        active INTEGER NOT NULL CHECK (active IN (0,1)),
        model_config_json TEXT NOT NULL DEFAULT 'null'
      );
      CREATE TABLE IF NOT EXISTS expert_deployments (
        id TEXT PRIMARY KEY,
        expert_id TEXT NOT NULL REFERENCES expert_definitions(id),
        repository_ids_json TEXT NOT NULL,
        repositories_json TEXT NOT NULL DEFAULT '[]',
        principals_json TEXT NOT NULL,
        runtime_profile TEXT NOT NULL,
        active INTEGER NOT NULL CHECK (active IN (0,1)),
        workspace_mutation_authorization TEXT
      );
    `);
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS expert_mcp_profiles (id TEXT PRIMARY KEY, url TEXT NOT NULL, credential_ref TEXT NOT NULL, allowed_tools_json TEXT NOT NULL, required INTEGER NOT NULL CHECK(required IN (0,1)))`,
    );
    const definitionColumns = this.db.prepare("PRAGMA table_info(expert_definitions)").all() as Array<{ name: string }>;
    if (!definitionColumns.some((column) => column.name === "model_config_json")) {
      this.db.exec("ALTER TABLE expert_definitions ADD COLUMN model_config_json TEXT NOT NULL DEFAULT 'null'");
    }
    const deploymentColumns = this.db.prepare("PRAGMA table_info(expert_deployments)").all() as Array<{ name: string }>;
    if (!deploymentColumns.some((column) => column.name === "repositories_json")) {
      this.db.exec("ALTER TABLE expert_deployments ADD COLUMN repositories_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!deploymentColumns.some((column) => column.name === "workspace_repositories_json"))
      this.db.exec(
        "ALTER TABLE expert_deployments ADD COLUMN workspace_repositories_json TEXT NOT NULL DEFAULT 'null'",
      );
    if (!deploymentColumns.some((column) => column.name === "executor_json"))
      this.db.exec("ALTER TABLE expert_deployments ADD COLUMN executor_json TEXT NOT NULL DEFAULT 'null'");
    if (!deploymentColumns.some((column) => column.name === "mcp_json"))
      this.db.exec("ALTER TABLE expert_deployments ADD COLUMN mcp_json TEXT NOT NULL DEFAULT 'null'");
    if (!deploymentColumns.some((column) => column.name === "config_version"))
      this.db.exec("ALTER TABLE expert_deployments ADD COLUMN config_version INTEGER NOT NULL DEFAULT 1");
    if (!deploymentColumns.some((column) => column.name === "workspace_mutation_authorization"))
      this.db.exec("ALTER TABLE expert_deployments ADD COLUMN workspace_mutation_authorization TEXT");
  }

  putMcpProfile(profile: ExpertMcpProfile): void {
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(profile.id) ||
      !validMcpUrl(profile.url) ||
      !profile.credentialRef?.trim() ||
      !Array.isArray(profile.allowedTools) ||
      profile.allowedTools.length === 0 ||
      profile.allowedTools.some((tool) => !validMcpToolName(tool)) ||
      typeof profile.required !== "boolean"
    )
      throw new Error("INVALID_EXPERT_MCP_PROFILE");
    this.db
      .prepare(
        `INSERT INTO expert_mcp_profiles (id,url,credential_ref,allowed_tools_json,required)
      VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET url=excluded.url,
      credential_ref=excluded.credential_ref,allowed_tools_json=excluded.allowed_tools_json,
      required=excluded.required`,
      )
      .run(
        profile.id,
        profile.url,
        profile.credentialRef,
        JSON.stringify([...new Set(profile.allowedTools)]),
        profile.required ? 1 : 0,
      );
  }

  getMcpProfile(id: string): ExpertMcpProfile {
    const row = this.db.prepare("SELECT * FROM expert_mcp_profiles WHERE id=?").get(id) as
      { id: string; url: string; credential_ref: string; allowed_tools_json: string; required: number } | undefined;
    if (!row) throw new Error("EXPERT_MCP_PROFILE_NOT_FOUND");
    return {
      id: row.id,
      url: row.url,
      credentialRef: row.credential_ref,
      allowedTools: stringArray(row.allowed_tools_json),
      required: row.required === 1,
    };
  }

  listMcpProfiles(): ExpertMcpProfile[] {
    const rows = this.db.prepare("SELECT id FROM expert_mcp_profiles ORDER BY id").all() as Array<{ id: string }>;
    return rows.map((row) => this.getMcpProfile(row.id));
  }

  putDefinition(definition: ExpertDefinition): void {
    if (
      !definition.id.trim() ||
      !definition.displayName.trim() ||
      definition.capabilities.length === 0 ||
      definition.capabilities.some((item) => !item.trim()) ||
      definition.keywords.some((item) => !item.trim()) ||
      (definition.modelConfig !== undefined && !isValidModelConfig(definition.modelConfig))
    ) {
      throw new Error("INVALID_EXPERT");
    }
    this.db
      .prepare(
        `
      INSERT INTO expert_definitions(id,display_name,capabilities_json,keywords_json,active,model_config_json)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        display_name=excluded.display_name,
        capabilities_json=excluded.capabilities_json,
        keywords_json=excluded.keywords_json,
        active=excluded.active,
        model_config_json=excluded.model_config_json
    `,
      )
      .run(
        definition.id,
        definition.displayName,
        JSON.stringify([...new Set(definition.capabilities)]),
        JSON.stringify([...new Set(definition.keywords)]),
        definition.active ? 1 : 0,
        JSON.stringify(definition.modelConfig ?? null),
      );
  }

  private validPublicationPolicy(policy: RepositoryPublicationPolicy | undefined): boolean {
    if (!policy) return true;
    if (!Number.isSafeInteger(policy.version) || policy.version < 1) return false;
    if (
      !Array.isArray(policy.permissions) ||
      policy.permissions.length === 0 ||
      policy.permissions.some(
        (permission) => !["prepare-commit", "push-work-branch", "create-change-request"].includes(permission),
      )
    )
      return false;
    if (
      !policy.branchPrefix ||
      policy.branchPrefix.length > 160 ||
      policy.branchPrefix.startsWith("/") ||
      policy.branchPrefix.startsWith("refs/") ||
      policy.branchPrefix.includes("..") ||
      hasForbiddenGitRefChar(policy.branchPrefix) ||
      !policy.branchPrefix.endsWith("/")
    )
      return false;
    if (
      !Array.isArray(policy.protectedBranches) ||
      policy.protectedBranches.some(
        (branch) =>
          !branch ||
          branch.length > 200 ||
          branch.startsWith("/") ||
          branch.startsWith("refs/") ||
          branch.endsWith("/") ||
          branch.includes("..") ||
          hasForbiddenGitRefChar(branch),
      )
    )
      return false;
    if (
      (policy.allowedPushRemote !== undefined &&
        (typeof policy.allowedPushRemote !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(policy.allowedPushRemote) ||
          policy.allowedPushRemote.includes(".."))) ||
      policy.allowForcePush !== false ||
      policy.allowDeleteRef !== false
    )
      return false;
    if (policy.credentialRef !== undefined && (!policy.credentialRef.trim() || policy.credentialRef.length > 200))
      return false;
    return true;
  }

  private validVerificationPolicy(policy: RepositoryVerificationPolicy | undefined): boolean {
    if (!policy) return true;
    if (!Number.isSafeInteger(policy.version) || policy.version < 1) return false;
    try {
      const required = normalizeVerificationPolicy(policy.required);
      return (
        required.length > 0 &&
        required.every((step) => ["build", "unit_test", "integration_test"].includes(step.evidenceType))
      );
    } catch {
      return false;
    }
  }

  putDeployment(deployment: ExpertDeploymentRecord): void {
    if (
      !deployment.id.trim() ||
      !deployment.expertId.trim() ||
      ((deployment.repositories ?? []).length === 0 &&
        deployment.repositoryIds.length === 0 &&
        resolveRuntimeProfilePolicy(deployment.runtimeProfile)?.workspaceAccess !== "read-only") ||
      deployment.repositoryIds.some((item) => !item.trim()) ||
      (deployment.repositories ?? []).some(
        (repo) =>
          !repo.id.trim() ||
          !repo.url.trim() ||
          !repo.branch.trim() ||
          (repo.provider !== undefined && repo.provider !== "github" && repo.provider !== "gitlab") ||
          !this.validPublicationPolicy(repo.publicationPolicy) ||
          !this.validVerificationPolicy(repo.verificationPolicy),
      ) ||
      deployment.principals.some((item) => !item.trim()) ||
      !deployment.runtimeProfile.trim() ||
      (deployment.workspaceMutationAuthorization !== undefined &&
        deployment.workspaceMutationAuthorization !== "allowed" &&
        deployment.workspaceMutationAuthorization !== "forbidden") ||
      (deployment.workspaceRepositories !== undefined && deployment.executor === undefined) ||
      (deployment.executor !== undefined &&
        (!deployment.executor.modelConfig ||
          !isValidModelConfig(deployment.executor.modelConfig) ||
          !["claude", "codex"].includes(deployment.executor.backend) ||
          (deployment.executor.backend === "claude" ? "anthropic-messages" : "responses") !==
            deployment.executor.modelConfig.wireApi ||
          !(() => {
            try {
              normalizeExpertExecutionEnvironment(deployment.executor.environment);
              return true;
            } catch {
              return false;
            }
          })())) ||
      (deployment.mcp !== undefined &&
        ((deployment.mcp.profileRef !== undefined && !deployment.mcp.profileRef.trim()) ||
          (deployment.mcp.credentialRef !== undefined && !deployment.mcp.credentialRef.trim()) ||
          (deployment.mcp.allowedTools !== undefined &&
            (!Array.isArray(deployment.mcp.allowedTools) ||
              deployment.mcp.allowedTools.length === 0 ||
              deployment.mcp.allowedTools.some((tool) => !validMcpToolName(tool)))) ||
          (deployment.mcp.urlOverride !== undefined && !validMcpUrl(deployment.mcp.urlOverride))))
    ) {
      throw new Error("INVALID_EXPERT_DEPLOYMENT");
    }
    const workspaceRepositories =
      deployment.workspaceRepositories === undefined
        ? undefined
        : normalizeWorkspaceRepositories(deployment.workspaceRepositories, deployment.repositories ?? []);
    if (!this.db.prepare("SELECT 1 FROM expert_definitions WHERE id=?").get(deployment.expertId)) {
      throw new Error("EXPERT_NOT_FOUND");
    }
    this.db
      .prepare(
        `
      INSERT INTO expert_deployments(id,expert_id,repository_ids_json,repositories_json,principals_json,runtime_profile,active,executor_json,mcp_json,workspace_repositories_json,config_version,workspace_mutation_authorization)
      VALUES(?,?,?,?,?,?,?,?,?,?,1,?)
      ON CONFLICT(id) DO UPDATE SET
        expert_id=excluded.expert_id,
        repository_ids_json=excluded.repository_ids_json,
        repositories_json=excluded.repositories_json,
        principals_json=excluded.principals_json,
        runtime_profile=excluded.runtime_profile,
        active=excluded.active,
        executor_json=excluded.executor_json,
        mcp_json=excluded.mcp_json,
        workspace_repositories_json=excluded.workspace_repositories_json,
        workspace_mutation_authorization=excluded.workspace_mutation_authorization,
        config_version=expert_deployments.config_version+1
    `,
      )
      .run(
        deployment.id,
        deployment.expertId,
        JSON.stringify([
          ...new Set([...deployment.repositoryIds, ...(deployment.repositories ?? []).map((repo) => repo.id)]),
        ]),
        JSON.stringify(deployment.repositories ?? []),
        JSON.stringify([...new Set(deployment.principals)]),
        deployment.runtimeProfile,
        deployment.active ? 1 : 0,
        JSON.stringify(deployment.executor ?? null),
        JSON.stringify(deployment.mcp ?? null),
        JSON.stringify(workspaceRepositories ?? null),
        deployment.workspaceMutationAuthorization ?? null,
      );
  }

  listDefinitions(): ExpertDefinition[] {
    const rows = this.db.prepare("SELECT * FROM expert_definitions ORDER BY id").all() as DefinitionRow[];
    return rows.map((row) => ({
      id: row.id,
      displayName: row.display_name,
      capabilities: stringArray(row.capabilities_json),
      keywords: stringArray(row.keywords_json),
      active: row.active === 1,
      ...(parseModelConfig(row.model_config_json) ? { modelConfig: parseModelConfig(row.model_config_json)! } : {}),
    }));
  }

  getDefinition(id: string): ExpertDefinition {
    const row = this.db.prepare("SELECT * FROM expert_definitions WHERE id=?").get(id) as DefinitionRow | undefined;
    if (!row) throw new Error("EXPERT_NOT_FOUND");
    return {
      id: row.id,
      displayName: row.display_name,
      capabilities: stringArray(row.capabilities_json),
      keywords: stringArray(row.keywords_json),
      active: row.active === 1,
      ...(parseModelConfig(row.model_config_json) ? { modelConfig: parseModelConfig(row.model_config_json)! } : {}),
    };
  }

  getDeployment(id: string): ExpertDeploymentRecord {
    const row = this.db.prepare("SELECT * FROM expert_deployments WHERE id=?").get(id) as DeploymentRow | undefined;
    if (!row) throw new Error("EXPERT_DEPLOYMENT_NOT_FOUND");
    return {
      id: row.id,
      expertId: row.expert_id,
      repositoryIds: stringArray(row.repository_ids_json),
      repositories: row.repositories_json ? (JSON.parse(row.repositories_json) as ExpertSourceRepository[]) : [],
      ...(row.workspace_repositories_json && row.workspace_repositories_json !== "null"
        ? {
            workspaceRepositories: normalizeWorkspaceRepositories(
              JSON.parse(row.workspace_repositories_json),
              row.repositories_json ? (JSON.parse(row.repositories_json) as ExpertSourceRepository[]) : [],
            ),
          }
        : {}),
      principals: stringArray(row.principals_json),
      runtimeProfile: row.runtime_profile,
      ...(row.workspace_mutation_authorization === "allowed" || row.workspace_mutation_authorization === "forbidden"
        ? { workspaceMutationAuthorization: row.workspace_mutation_authorization }
        : {}),
      active: row.active === 1,
      ...(row.executor_json && row.executor_json !== "null"
        ? { executor: JSON.parse(row.executor_json) as NonNullable<ExpertDeploymentRecord["executor"]> }
        : {}),
      ...(row.mcp_json && row.mcp_json !== "null"
        ? { mcp: JSON.parse(row.mcp_json) as NonNullable<ExpertDeploymentRecord["mcp"]> }
        : {}),
      ...(row.config_version !== undefined &&
      ((row.executor_json && row.executor_json !== "null") ||
        (row.workspace_repositories_json && row.workspace_repositories_json !== "null"))
        ? { configVersion: row.config_version }
        : {}),
    };
  }

  listDeployments(): ExpertDeploymentRecord[] {
    const rows = this.db.prepare("SELECT * FROM expert_deployments ORDER BY id").all() as DeploymentRow[];
    return rows.map((row) => ({
      id: row.id,
      expertId: row.expert_id,
      repositoryIds: stringArray(row.repository_ids_json),
      repositories: row.repositories_json ? (JSON.parse(row.repositories_json) as ExpertSourceRepository[]) : [],
      ...(row.workspace_repositories_json && row.workspace_repositories_json !== "null"
        ? {
            workspaceRepositories: normalizeWorkspaceRepositories(
              JSON.parse(row.workspace_repositories_json),
              row.repositories_json ? (JSON.parse(row.repositories_json) as ExpertSourceRepository[]) : [],
            ),
          }
        : {}),
      principals: stringArray(row.principals_json),
      runtimeProfile: row.runtime_profile,
      ...(row.workspace_mutation_authorization === "allowed" || row.workspace_mutation_authorization === "forbidden"
        ? { workspaceMutationAuthorization: row.workspace_mutation_authorization }
        : {}),
      active: row.active === 1,
      ...(row.executor_json && row.executor_json !== "null"
        ? { executor: JSON.parse(row.executor_json) as NonNullable<ExpertDeploymentRecord["executor"]> }
        : {}),
      ...(row.mcp_json && row.mcp_json !== "null"
        ? { mcp: JSON.parse(row.mcp_json) as NonNullable<ExpertDeploymentRecord["mcp"]> }
        : {}),
      ...(row.config_version !== undefined &&
      ((row.executor_json && row.executor_json !== "null") ||
        (row.workspace_repositories_json && row.workspace_repositories_json !== "null"))
        ? { configVersion: row.config_version }
        : {}),
    }));
  }

  updateDeploymentPrincipals(id: string, principals: string[]): ExpertDeploymentRecord {
    if (principals.some((item) => !item.trim())) throw new Error("INVALID_EXPERT_DEPLOYMENT");
    const result = this.db
      .prepare("UPDATE expert_deployments SET principals_json=?, config_version=config_version+1 WHERE id=?")
      .run(JSON.stringify([...new Set(principals)]), id);
    if (result.changes === 0) throw new Error("EXPERT_DEPLOYMENT_NOT_FOUND");
    return this.getDeployment(id);
  }

  deleteDeployment(id: string): void {
    const result = this.db.prepare("DELETE FROM expert_deployments WHERE id=?").run(id);
    if (result.changes === 0) throw new Error("EXPERT_DEPLOYMENT_NOT_FOUND");
  }

  deleteDefinition(id: string): void {
    if (!this.db.prepare("SELECT 1 FROM expert_definitions WHERE id=?").get(id)) {
      throw new Error("EXPERT_NOT_FOUND");
    }
    if (this.db.prepare("SELECT 1 FROM expert_deployments WHERE expert_id=? LIMIT 1").get(id)) {
      throw new Error("EXPERT_IN_USE");
    }
    this.db.prepare("DELETE FROM expert_definitions WHERE id=?").run(id);
  }

  close(): void {
    this.db.close();
  }
}
