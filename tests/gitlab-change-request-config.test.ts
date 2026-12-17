import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ExpertStore, type RepositoryPublicationPolicy } from "../src/expert-platform/expert-store.js";
import { GitLabChangeRequestExecutor } from "../src/expert-platform/gitlab-change-request-executor.js";
import { WorkChangeRequestStore } from "../src/expert-platform/work-change-request-store.js";
import { loadGitLabChangeRequestConfig } from "../src/expert-platform/gitlab-change-request-config.js";

const publicationPolicy: RepositoryPublicationPolicy = {
  version: 1,
  permissions: ["prepare-commit", "push-work-branch", "create-change-request"],
  branchPrefix: "tsh/",
  protectedBranches: ["main"],
  allowedPushRemote: "origin" as const,
  allowForcePush: false as const,
  allowDeleteRef: false as const,
};

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gitlab-change-request-config-"));
  const store = new ExpertStore(path.join(dir, "experts.sqlite"));
  store.putDefinition({
    id: "ota",
    displayName: "OTA",
    capabilities: ["ota"],
    keywords: ["ota"],
    active: true,
  });
  return {
    dir,
    store,
    close() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function putDeployment(
  store: ExpertStore,
  input: {
    id: string;
    active?: boolean;
    repositories: Array<{ id: string; url: string; publication?: boolean }>;
  },
) {
  store.putDeployment({
    id: input.id,
    expertId: "ota",
    repositoryIds: input.repositories.map((repository) => repository.id),
    repositories: input.repositories.map((repository) => ({
      id: repository.id,
      url: repository.url,
      branch: "main",
      ...(repository.publication === false ? {} : { publicationPolicy }),
    })),
    principals: ["alice"],
    runtimeProfile: "codex",
    active: input.active ?? true,
  });
}

test("GitLab MR config derives an allowed origin from active publication repositories without Issue integration", async () => {
  const f = fixture();
  try {
    putDeployment(f.store, {
      id: "ota-default",
      repositories: [{ id: "ota-repo", url: "https://gitlab.example.test/firmware/ota.git" }],
    });

    const config = loadGitLabChangeRequestConfig(f.store, { GITLAB_TOKEN: "hub-api-token" });

    assert.equal(config.enabled, true);
    assert.equal(config.instanceOrigin, "https://gitlab.example.test");
    assert.equal(config.apiToken, "hub-api-token");
    assert.deepEqual(config.warnings, []);

    const changeRequests = new WorkChangeRequestStore(path.join(f.dir, "work.sqlite"));
    try {
      const record = changeRequests.createOrReuse(
        {
          workItemId: "work-1",
          workAttemptId: "attempt-1",
          publicationId: "publication-1",
          ownerWorkerId: "worker-1",
          repositoryIdentity: "ota-repo@1",
          repositoryUrl: "https://gitlab.example.test/firmware/ota.git",
          headBranch: "tsh/work-1",
          headCommit: "c".repeat(40),
          baseBranch: "main",
          title: "Implement feature",
          body: "Created by Team Skill Hub",
          idempotencyKey: "publication:publication-1",
          credentialGrantRef: "worker-git-push-credential",
        },
        1000,
      );
      const calls: string[] = [];
      const executor = new GitLabChangeRequestExecutor(changeRequests, {
        instanceOrigin: config.instanceOrigin,
        apiToken: config.apiToken,
        fetchImpl: async (url) => {
          calls.push(String(url));
          return new Response(
            JSON.stringify({
              iid: 23,
              web_url: "https://gitlab.example.test/firmware/ota/-/merge_requests/23",
              state: "opened",
              sha: "c".repeat(40),
              source_branch: "tsh/work-1",
              target_branch: "main",
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        },
      });

      assert.equal(await executor.runOnce(), true);
      assert.equal(calls.length, 1);
      assert.match(calls[0]!, /^https:\/\/gitlab\.example\.test\/api\/v4\/projects\//);
      assert.equal(changeRequests.get(record.changeRequestId).state, "created");
    } finally {
      changeRequests.close();
    }
  } finally {
    f.close();
  }
});

test("GitLab MR config ignores inactive deployments and repositories without MR permission", () => {
  const f = fixture();
  try {
    putDeployment(f.store, {
      id: "inactive",
      active: false,
      repositories: [{ id: "inactive-repo", url: "https://gitlab.example.test/team/inactive.git" }],
    });
    putDeployment(f.store, {
      id: "branch-only",
      repositories: [
        {
          id: "branch-only-repo",
          url: "https://gitlab.example.test/team/branch-only.git",
          publication: false,
        },
      ],
    });
    putDeployment(f.store, {
      id: "github-only",
      repositories: [{ id: "github-repo", url: "https://github.com/firmware/ota.git" }],
    });

    const config = loadGitLabChangeRequestConfig(f.store, { GITLAB_TOKEN: "hub-api-token" });

    assert.equal(config.enabled, false);
    assert.equal(config.instanceOrigin, "");
    assert.ok(config.warnings.includes("gitlab_change_request_repository_missing"));
  } finally {
    f.close();
  }
});

test("GitLab MR config fails closed when publication repositories span multiple GitLab origins", () => {
  const f = fixture();
  try {
    putDeployment(f.store, {
      id: "ota-default",
      repositories: [
        { id: "repo-a", url: "https://gitlab-a.example.test/team/a.git" },
        { id: "repo-b", url: "https://gitlab-b.example.test/team/b.git" },
      ],
    });

    const config = loadGitLabChangeRequestConfig(f.store, { GITLAB_TOKEN: "hub-api-token" });

    assert.equal(config.enabled, false);
    assert.equal(config.instanceOrigin, "");
    assert.ok(config.warnings.includes("multiple_gitlab_instance_origins"));
  } finally {
    f.close();
  }
});

test("GitLab MR config requires a Hub API token and does not require webhook or Issue settings", () => {
  const f = fixture();
  try {
    putDeployment(f.store, {
      id: "ota-default",
      repositories: [{ id: "ota-repo", url: "https://gitlab.example.test/firmware/ota.git" }],
    });

    const missingToken = loadGitLabChangeRequestConfig(f.store, {});
    assert.equal(missingToken.enabled, false);
    assert.ok(missingToken.warnings.includes("api_token_missing"));

    const configured = loadGitLabChangeRequestConfig(f.store, {
      GITLAB_TOKEN: "hub-api-token",
      GITLAB_ISSUE_WEBHOOK_TOKEN: "",
      GITLAB_ISSUE_PROJECT_MAPPINGS: "{invalid-json",
    });
    assert.equal(configured.enabled, true);
    assert.equal(configured.instanceOrigin, "https://gitlab.example.test");
  } finally {
    f.close();
  }
});

test("GitLab MR config fails closed when an enabled Issue integration targets another origin", () => {
  const f = fixture();
  try {
    putDeployment(f.store, {
      id: "ota-default",
      repositories: [{ id: "ota-repo", url: "https://gitlab-mr.example.test/firmware/ota.git" }],
    });

    const config = loadGitLabChangeRequestConfig(
      f.store,
      { GITLAB_TOKEN: "shared-hub-api-token" },
      "https://gitlab-issues.example.test",
    );

    assert.equal(config.enabled, false);
    assert.equal(config.instanceOrigin, "");
    assert.ok(config.warnings.includes("issue_mr_origin_mismatch"));
  } finally {
    f.close();
  }
});

test("GitLab MR config permits the shared token when enabled Issue and MR integrations use the same origin", () => {
  const f = fixture();
  try {
    putDeployment(f.store, {
      id: "ota-default",
      repositories: [{ id: "ota-repo", url: "https://gitlab.example.test/firmware/ota.git" }],
    });

    const config = loadGitLabChangeRequestConfig(
      f.store,
      { GITLAB_TOKEN: "shared-hub-api-token" },
      "https://gitlab.example.test",
    );

    assert.equal(config.enabled, true);
    assert.equal(config.instanceOrigin, "https://gitlab.example.test");
  } finally {
    f.close();
  }
});
