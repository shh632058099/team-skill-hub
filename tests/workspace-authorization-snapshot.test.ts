import assert from "node:assert/strict";
import { test } from "node:test";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { ExpertDispatchService } from "../src/expert-platform/expert-dispatch-service.js";
import { createWorkspaceAuthorizationSnapshot } from "../src/expert-platform/workspace-authorization-snapshot.js";

test("authorization snapshot pins repository policies and rejects conflicting verification steps", () => {
  const store = new ExpertStore(":memory:");
  try {
    store.putDefinition({ id: "dev", displayName: "Dev", capabilities: ["dev"], keywords: [], active: true });
    const step = { id: "build", type: "command", argv: ["make"], timeoutMs: 1000, evidenceType: "build" };
    const deployment = {
      id: "multi",
      expertId: "dev",
      repositoryIds: ["a", "b"],
      principals: ["alice"],
      runtimeProfile: "runtime-v2",
      active: true,
      executor: {
        backend: "claude" as const,
        modelConfig: {
          providerId: "router",
          model: "test-model",
          baseUrl: "https://example.org/v1",
          wireApi: "anthropic-messages" as const,
          allowedEnvNames: ["ANTHROPIC_API_KEY"],
        },
      },
      repositories: [
        {
          id: "a",
          url: "https://example.org/a.git",
          branch: "main",
          verificationPolicy: { version: 1, required: [step] },
        },
        {
          id: "b",
          url: "https://example.org/b.git",
          branch: "main",
          verificationPolicy: { version: 1, required: [step] },
        },
      ],
      workspaceRepositories: [
        { repositoryId: "a", repositoryPath: ".", editablePaths: ["src"] },
        { repositoryId: "b", repositoryPath: "b", editablePaths: ["."] },
      ],
    };
    store.putDeployment(deployment);
    const record = store.getDeployment("multi");
    const snapshot = createWorkspaceAuthorizationSnapshot(record);
    assert.equal(snapshot.configVersion, 1);
    assert.equal(snapshot.verificationSteps.length, 1);
    record.repositories![0]!.branch = "changed";
    record.workspaceRepositories![0]!.editablePaths[0] = "other";
    assert.equal(snapshot.repositories[0]!.repository.branch, "main");
    assert.deepEqual(snapshot.repositories[0]!.editablePaths, ["src"]);
    const invalid = store.getDeployment("multi");
    invalid.workspaceRepositories![1]!.repositoryPath = "./";
    assert.throws(() => createWorkspaceAuthorizationSnapshot(invalid), /INVALID_WORKSPACE_AUTHORIZATION/);
    for (const editablePaths of [["src/"], ["src", "src"], ["../outside"], ["src\u0001bad"]]) {
      const malformed = store.getDeployment("multi");
      malformed.workspaceRepositories![0]!.editablePaths = editablePaths;
      assert.throws(() => createWorkspaceAuthorizationSnapshot(malformed), /INVALID_WORKSPACE_AUTHORIZATION/);
    }
    const changed = structuredClone(deployment);
    changed.repositories[1]!.verificationPolicy.required = [{ ...step, argv: ["other"] }];
    store.putDeployment(changed);
    assert.throws(
      () => createWorkspaceAuthorizationSnapshot(store.getDeployment("multi")),
      /VERIFICATION_POLICY_CONFLICT/,
    );
    const tasks = new ExpertTaskStore(":memory:");
    try {
      const dispatch = new ExpertDispatchService(store, tasks);
      assert.throws(() => dispatch.resolve({ principalId: "alice", scope: "test", problem: "dev", expertId: "dev", repositoryId: "a", selectionMode: "explicit" }), /VERIFICATION_POLICY_CONFLICT/);
    } finally { tasks.close(); }
  } finally {
    store.close();
  }
});
