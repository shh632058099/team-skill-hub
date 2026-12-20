import assert from "node:assert/strict";
import test from "node:test";
import { buildKnowledgeMemoryScopeContext } from "../src/knowledge-scope.js";
import type { Principal, ProjectConfig } from "../src/types.js";

const principal: Principal = { id: "user-1", tenantId: "team-a", roles: ["developer"] };
const projects: ProjectConfig[] = [
  {
    id: "project-ota",
    name: "OTA",
    repositoryPatterns: ["ota-*"],
    owners: [],
    preferredSkillRepositories: [],
    preferredKnowledgeRepositories: [],
    tools: [],
    environments: [],
    aliases: ["ota"],
  },
  {
    id: "project-secret",
    name: "Secret",
    repositoryPatterns: ["secret-*"],
    owners: [],
    preferredSkillRepositories: [],
    preferredKnowledgeRepositories: [],
    tools: [],
    environments: [],
    aliases: ["secret"],
  },
];

test("memory scope context derives team, repository and project identities only from authorized inputs", () => {
  const result = buildKnowledgeMemoryScopeContext(principal, ["ota-fw", "common-docs"], projects);
  assert.deepEqual(result, {
    repositoryIds: ["ota-fw", "common-docs"],
    projectIds: ["project-ota"],
    teamIds: ["team-a"],
  });
});

test("expert and WorkItem scopes require a trusted internal execution context", () => {
  const withoutTrustedContext = buildKnowledgeMemoryScopeContext(principal, ["ota-fw"], projects);
  assert.equal(withoutTrustedContext.expertIds, undefined);
  assert.equal(withoutTrustedContext.workItemIds, undefined);

  const trusted = buildKnowledgeMemoryScopeContext(principal, ["ota-fw"], projects, {
    expertIds: ["expert-ota"],
    workItemIds: ["work-123"],
  });
  assert.deepEqual(trusted.expertIds, ["expert-ota"]);
  assert.deepEqual(trusted.workItemIds, ["work-123"]);
});

test("untrusted expert, WorkItem, project and team identifiers are never accepted from caller-controlled data", () => {
  const result = buildKnowledgeMemoryScopeContext(principal, ["ota-fw"], projects);
  assert.equal(result.projectIds?.includes("project-secret"), false);
  assert.equal(result.teamIds?.includes("another-team"), false);
  assert.equal(result.repositoryIds?.includes("secret-repo"), false);
  assert.equal(result.expertIds, undefined);
  assert.equal(result.workItemIds, undefined);
});
