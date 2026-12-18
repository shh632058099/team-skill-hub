import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createCapabilityDescriptor,
  createCapabilityProviderDescriptor,
  createExecutionContractSnapshot,
} from "../src/expert-platform/capability-provider.js";

const capability = createCapabilityDescriptor({
  id: "verification.test",
  version: 1,
  inputSchemaRef: "schema:verification-test@1",
  resourceKinds: ["git_repository", "workspace"],
});

const provider = createCapabilityProviderDescriptor({
  id: "builtin.cmake-ctest",
  providerClass: "config",
  version: "1.0.0",
  executionTarget: "worker",
  capabilities: ["verification.test"],
  permissions: ["workspace.read", "workspace.execute"],
  sideEffectClass: "workspace_mutation",
  idempotency: "idempotent",
});

function contract(overrides: Record<string, unknown> = {}) {
  return createExecutionContractSnapshot({
    id: "repo-a.ctest",
    version: 1,
    capability,
    provider,
    method: { framework: "ctest", invocation: "cmake-build-then-ctest" },
    inputSchemaRef: "schema:verification-test@1",
    inputDigest: "sha256:" + "1".repeat(64),
    outputContractDigest: "sha256:" + "2".repeat(64),
    resourceIdentity: "repo:repo-a",
    timeoutMs: 120_000,
    ...overrides,
  });
}

test("normalizes capability and provider descriptors deterministically", () => {
  const first = createCapabilityDescriptor({
    id: "verification.test",
    version: 1,
    inputSchemaRef: "schema:verification-test@1",
    resourceKinds: ["workspace", "git_repository", "workspace"],
  });
  assert.deepEqual(first.resourceKinds, ["git_repository", "workspace"]);
  assert.equal(first.digest, capability.digest);

  const second = createCapabilityProviderDescriptor({
    id: "builtin.cmake-ctest",
    providerClass: "config",
    version: "1.0.0",
    executionTarget: "worker",
    capabilities: ["verification.test", "verification.test"],
    permissions: ["workspace.execute", "workspace.read", "workspace.read"],
    sideEffectClass: "workspace_mutation",
    idempotency: "idempotent",
  });
  assert.deepEqual(second.capabilities, ["verification.test"]);
  assert.deepEqual(second.permissions, ["workspace.execute", "workspace.read"]);
  assert.equal(second.digest, provider.digest);
});

test("execution contract digest is stable across equivalent method key order", () => {
  const first = contract();
  const second = contract({ method: { invocation: "cmake-build-then-ctest", framework: "ctest" } });
  assert.equal(first.digest, second.digest);
  assert.equal(first.method.framework, "ctest");
});

test("execution contract digest changes when provider, method, permission, or output contract changes", () => {
  const baseline = contract();
  const changedProvider = createCapabilityProviderDescriptor({
    ...provider,
    version: "1.0.1",
  });
  assert.notEqual(contract({ provider: changedProvider }).digest, baseline.digest);
  assert.notEqual(contract({ method: { framework: "pytest" } }).digest, baseline.digest);
  assert.notEqual(contract({ permissions: ["workspace.read"] }).digest, baseline.digest);
  assert.notEqual(contract({ outputContractDigest: "sha256:" + "3".repeat(64) }).digest, baseline.digest);
  const changedCapability = createCapabilityDescriptor({
    ...capability,
    resourceKinds: ["workspace"],
  });
  assert.notEqual(contract({ capability: changedCapability }).digest, baseline.digest);
});

test("rejects invalid capability and provider identifiers, versions, and execution targets", () => {
  assert.throws(
    () => createCapabilityDescriptor({ id: "../shell", version: 1, inputSchemaRef: "schema:test", resourceKinds: [] }),
    /CAPABILITY_DESCRIPTOR_INVALID/,
  );
  assert.throws(
    () =>
      createCapabilityDescriptor({
        id: "verification.test",
        version: 0,
        inputSchemaRef: "schema:test",
        resourceKinds: [],
      }),
    /CAPABILITY_DESCRIPTOR_INVALID/,
  );
  assert.throws(
    () => createCapabilityProviderDescriptor({ ...provider, id: "../provider" }),
    /CAPABILITY_PROVIDER_DESCRIPTOR_INVALID/,
  );
  assert.throws(
    () => createCapabilityProviderDescriptor({ ...provider, executionTarget: "anywhere" as never }),
    /CAPABILITY_PROVIDER_DESCRIPTOR_INVALID/,
  );
});

test("does not retain runtime secrets in descriptors or execution contract snapshots", () => {
  const descriptor = createCapabilityProviderDescriptor({
    ...provider,
    permissions: ["workspace.read"],
    runtimeCredential: "must-not-be-retained",
  } as never);
  const snapshot = contract({
    runtimeCredential: "must-not-be-retained",
    input: { token: "must-not-be-retained" },
  } as never);
  const serialized = JSON.stringify({ descriptor, snapshot });
  assert.equal(serialized.includes("must-not-be-retained"), false);
  assert.equal("runtimeCredential" in descriptor, false);
  assert.equal("runtimeCredential" in snapshot, false);
  assert.equal("input" in snapshot, false);
});

test("descriptors and execution contract snapshots are immutable", () => {
  const descriptor = createCapabilityDescriptor({
    id: "verification.test",
    version: 1,
    inputSchemaRef: "schema:verification-test@1",
    resourceKinds: ["workspace"],
  });
  assert.throws(() => descriptor.resourceKinds.push("git_repository"), TypeError);
  assert.throws(() => Object.assign(descriptor, { version: 2 }), TypeError);
  const snapshot = contract();
  assert.throws(() => Object.assign(snapshot.method, { framework: "pytest" }), TypeError);
  assert.throws(() => snapshot.permissions.push("admin"), TypeError);
});

test("execution contract rejects tampered capability or provider descriptor snapshots", () => {
  const valid = contract();
  assert.throws(
    () =>
      createExecutionContractSnapshot({
        id: valid.id,
        version: valid.version,
        capability: { ...capability, version: 7 },
        provider,
        method: valid.method,
        inputSchemaRef: valid.inputSchemaRef,
        inputDigest: valid.inputDigest,
        outputContractDigest: valid.outputContractDigest,
        resourceIdentity: valid.resourceIdentity,
        timeoutMs: valid.timeoutMs,
      }),
    /EXECUTION_CONTRACT_DESCRIPTOR_TAMPERED/,
  );
  assert.throws(
    () =>
      createExecutionContractSnapshot({
        id: valid.id,
        version: valid.version,
        capability,
        provider: { ...provider, version: "9.9.9" },
        method: valid.method,
        inputSchemaRef: valid.inputSchemaRef,
        inputDigest: valid.inputDigest,
        outputContractDigest: valid.outputContractDigest,
        resourceIdentity: valid.resourceIdentity,
        timeoutMs: valid.timeoutMs,
      }),
    /EXECUTION_CONTRACT_DESCRIPTOR_TAMPERED/,
  );
});
