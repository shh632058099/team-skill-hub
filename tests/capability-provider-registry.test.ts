import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createCapabilityDescriptor,
  createCapabilityProviderDescriptor,
  type CapabilityProvider,
} from "../src/expert-platform/capability-provider.js";
import { CapabilityProviderRegistry } from "../src/expert-platform/capability-provider-registry.js";

const capability = createCapabilityDescriptor({
  id: "verification.test",
  version: 1,
  inputSchemaRef: "schema:verification-test@1",
  resourceKinds: ["git_repository", "workspace"],
});

function provider(id: string, framework: string, version = "1.0.0") {
  return {
    descriptor: createCapabilityProviderDescriptor({
      id,
      providerClass: "config" as const,
      version,
      executionTarget: "worker" as const,
      capabilities: [capability.id],
      permissions: ["workspace.read", "workspace.execute"],
      sideEffectClass: "workspace_mutation" as const,
      idempotency: "idempotent" as const,
    }),
    method: { framework },
  };
}

const policy = {
  allowedProviderIds: ["builtin.ctest", "builtin.pytest"],
  allowedCapabilities: ["verification.test"],
  allowedPermissions: ["workspace.read", "workspace.execute"],
};

test("resolves a single trusted provider satisfying capability, resource and required method", () => {
  const registry = new CapabilityProviderRegistry([provider("builtin.ctest", "ctest")]);
  const result = registry.resolve({
    capability,
    resourceKind: "git_repository",
    requiredMethod: { framework: "ctest" },
    policy,
  });
  assert.equal(result.provider.id, "builtin.ctest");
  assert.equal(result.method.framework, "ctest");
});

test("fails closed when no provider implements the capability", () => {
  const registry = new CapabilityProviderRegistry([]);
  assert.throws(
    () => registry.resolve({ capability, resourceKind: "git_repository", policy }),
    /CAPABILITY_PROVIDER_NOT_FOUND/,
  );
});

test("rejects duplicate provider registrations", () => {
  const item = provider("builtin.ctest", "ctest");
  assert.throws(() => new CapabilityProviderRegistry([item, item]), /CAPABILITY_PROVIDER_DUPLICATE/);
});

test("filters providers that are disabled or not authorized by policy", () => {
  const registry = new CapabilityProviderRegistry([provider("builtin.ctest", "ctest")]);
  assert.throws(
    () =>
      registry.resolve({
        capability,
        resourceKind: "git_repository",
        policy: { ...policy, allowedProviderIds: [] },
      }),
    /CAPABILITY_PROVIDER_NOT_FOUND/,
  );
});

test("rejects incompatible method and resource constraints without substitution", () => {
  const registry = new CapabilityProviderRegistry([provider("builtin.pytest", "pytest")]);
  assert.throws(
    () =>
      registry.resolve({
        capability,
        resourceKind: "git_repository",
        requiredMethod: { framework: "ctest" },
        policy,
      }),
    /CAPABILITY_PROVIDER_NOT_FOUND/,
  );
  assert.throws(
    () =>
      registry.resolve({
        capability,
        resourceKind: "container_image",
        policy,
      }),
    /CAPABILITY_PROVIDER_NOT_FOUND/,
  );
});

test("rejects providers whose permissions exceed the policy grant", () => {
  const registry = new CapabilityProviderRegistry([provider("builtin.ctest", "ctest")]);
  assert.throws(
    () =>
      registry.resolve({
        capability,
        resourceKind: "git_repository",
        policy: { ...policy, allowedPermissions: ["workspace.read"] },
      }),
    /CAPABILITY_PROVIDER_NOT_FOUND/,
  );
});

test("rejects ambiguous eligible providers rather than relying on registration order", () => {
  const ctest = provider("builtin.ctest", "ctest");
  const ctest2 = provider("builtin.ctest-alt", "ctest");
  const first = new CapabilityProviderRegistry([ctest, ctest2]);
  const second = new CapabilityProviderRegistry([ctest2, ctest]);
  const input = {
    capability,
    resourceKind: "git_repository",
    requiredMethod: { framework: "ctest" },
    policy: { ...policy, allowedProviderIds: [...policy.allowedProviderIds, "builtin.ctest-alt"] },
  };
  assert.throws(() => first.resolve(input), /CAPABILITY_PROVIDER_AMBIGUOUS/);
  assert.throws(() => second.resolve(input), /CAPABILITY_PROVIDER_AMBIGUOUS/);
});

test("registry snapshot digest is independent of registration order and changes with provider version", () => {
  const ctest = provider("builtin.ctest", "ctest");
  const pytest = provider("builtin.pytest", "pytest");
  const first = new CapabilityProviderRegistry([ctest, pytest]);
  const second = new CapabilityProviderRegistry([pytest, ctest]);
  assert.equal(first.snapshot().digest, second.snapshot().digest);
  const changed = new CapabilityProviderRegistry([ctest, provider("builtin.pytest", "pytest", "1.0.1")]);
  assert.notEqual(first.snapshot().digest, changed.snapshot().digest);
});

test("registry rejects forged provider and capability descriptor digests", () => {
  const registered = provider("builtin.ctest", "ctest");
  assert.throws(
    () =>
      new CapabilityProviderRegistry([
        {
          ...registered,
          descriptor: { ...registered.descriptor, version: "9.9.9" },
        },
      ]),
    /CAPABILITY_PROVIDER_DESCRIPTOR_TAMPERED/,
  );

  const registry = new CapabilityProviderRegistry([registered]);
  assert.throws(
    () =>
      registry.resolve({
        capability: { ...capability, version: 9 },
        resourceKind: "git_repository",
        policy,
      }),
    /CAPABILITY_DESCRIPTOR_TAMPERED/,
  );
});

test("registry snapshot and resolved provider cannot mutate registered authority", () => {
  const registered = provider("builtin.ctest", "ctest");
  const registry = new CapabilityProviderRegistry([registered]);
  const snapshot = registry.snapshot();
  assert.throws(() => snapshot.providers.push(registered), TypeError);
  assert.throws(() => Object.assign(snapshot.providers[0]!.method, { framework: "pytest" }), TypeError);
  const resolved = registry.resolve({
    capability,
    resourceKind: "git_repository",
    requiredMethod: { framework: "ctest" },
    policy,
  });
  assert.throws(() => Object.assign(resolved.method, { framework: "pytest" }), TypeError);
  assert.equal(
    registry.resolve({ capability, resourceKind: "git_repository", requiredMethod: { framework: "ctest" }, policy })
      .method.framework,
    "ctest",
  );
});

test("trusted code-backed plugin registers, resolves and executes through the shared provider contract", async () => {
  const descriptor = createCapabilityProviderDescriptor({
    id: "builtin.plugin.test-auditor",
    providerClass: "plugin",
    version: "1.0.0",
    executionTarget: "hub",
    capabilities: ["verification.test"],
    permissions: ["workspace.read"],
    sideEffectClass: "read_only",
    idempotency: "idempotent",
  });
  const implementation: CapabilityProvider<unknown> = {
    descriptor: () => descriptor,
    validateInput: (input) => input,
    execute: async (input) => ({
      status: "succeeded",
      summary: "plugin executed",
      facts: [{ key: "plugin.input", value: input }],
    }),
  };
  const registry = new CapabilityProviderRegistry();
  assert.throws(() => registry.register({ descriptor, method: {} }), /CAPABILITY_PLUGIN_IMPLEMENTATION_REQUIRED/);
  registry.registerPlugin(implementation);
  const resolved = registry.resolve({
    capability,
    resourceKind: "git_repository",
    policy: {
      allowedProviderIds: [descriptor.id],
      allowedCapabilities: ["verification.test"],
      allowedPermissions: ["workspace.read"],
    },
  });
  assert.equal(resolved.provider.providerClass, "plugin");
  assert.equal(resolved.implementation, implementation);
  assert.equal(registry.getImplementation(descriptor.id, "1.0.0"), implementation);
  assert.equal(registry.getImplementation(descriptor.id, "2.0.0"), null);
  const input = await resolved.implementation!.validateInput(
    { sample: true },
    {
      workItemId: "work",
      attemptId: "attempt",
      nodeExecutionId: "node",
      dagRevision: 1,
      subjectRevision: null,
      resourceIdentity: "repo:repo-a",
      environmentIdentity: null,
      policyContextDigest: "policy",
    },
  );
  const result = await resolved.implementation!.execute(
    input,
    {
      workItemId: "work",
      attemptId: "attempt",
      nodeExecutionId: "node",
      dagRevision: 1,
      subjectRevision: null,
      resourceIdentity: "repo:repo-a",
      environmentIdentity: null,
      policyContextDigest: "policy",
    },
    new AbortController().signal,
  );
  assert.equal(result.status, "succeeded");
});

test("plugin registry rejects non-plugin and descriptor-mismatched implementations", () => {
  const configDescriptor = provider("builtin.config.provider", "ctest").descriptor;
  const configImplementation: CapabilityProvider<unknown> = {
    descriptor: () => configDescriptor,
    validateInput: (input) => input,
    execute: async () => ({ status: "succeeded" }),
  };
  const registry = new CapabilityProviderRegistry();
  assert.throws(() => registry.registerPlugin(configImplementation), /CAPABILITY_PLUGIN_CLASS_REQUIRED/);

  const pluginDescriptor = createCapabilityProviderDescriptor({
    id: "builtin.plugin.mismatch",
    providerClass: "plugin",
    version: "1.0.0",
    executionTarget: "hub",
    capabilities: ["verification.test"],
    permissions: ["workspace.read"],
    sideEffectClass: "read_only",
    idempotency: "idempotent",
  });
  const mismatched: CapabilityProvider<unknown> = {
    descriptor: () => ({ ...pluginDescriptor, version: "2.0.0" }),
    validateInput: (input) => input,
    execute: async () => ({ status: "succeeded" }),
  };
  assert.throws(
    () => registry.registerPlugin(mismatched),
    /CAPABILITY_PLUGIN_IMPLEMENTATION_MISMATCH|CAPABILITY_PROVIDER_DESCRIPTOR_TAMPERED/,
  );
});
