import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeVerificationPolicy } from "../src/expert-platform/verification-policy.js";
import {
  assertVerificationExecutionContractBinding,
  createVerificationCapabilityDescriptor,
  createVerificationExecutionContract,
  createVerificationProviderRegistration,
} from "../src/expert-platform/config-verification-provider.js";
import { createCapabilityProviderDescriptor } from "../src/expert-platform/capability-provider.js";

const outputContractDigest = "sha256:" + "a".repeat(64);

test("CTest verification step becomes a semantic test capability with CTest method", () => {
  const [step] = normalizeVerificationPolicy([
    {
      id: "unit",
      type: "command",
      argv: ["ctest", "--test-dir", "build"],
      timeoutMs: 30_000,
      evidenceType: "unit_test",
    },
  ]);
  const contract = createVerificationExecutionContract(step!, "repo:repo-a", "git_repository", outputContractDigest);
  assert.equal(contract.capabilityId, "verification.test");
  assert.equal(contract.providerId, "builtin.verification.ctest.test");
  assert.deepEqual(contract.method, { framework: "ctest" });
  assert.equal(contract.resourceIdentity, "repo:repo-a");
  assert.equal(contract.timeoutMs, 30_000);
});

test("build verification step maps to the build capability and retains step identity", () => {
  const [step] = normalizeVerificationPolicy([
    { id: "build", type: "command", argv: ["cmake", "--build", "build"], timeoutMs: 90_000, evidenceType: "build" },
  ]);
  const contract = createVerificationExecutionContract(step!, "repo:repo-a", "git_repository", outputContractDigest);
  assert.equal(contract.capabilityId, "verification.build");
  assert.equal(contract.providerId, "builtin.verification.command.build");
  assert.match(contract.id, /^verification\.build\.build\.[a-f0-9]{16}$/);
  assert.equal(contract.timeoutMs, 90_000);
});

test("explicit method metadata overrides shell-wrapped command inference", () => {
  const [step] = normalizeVerificationPolicy([
    {
      id: "unit",
      type: "command",
      argv: ["sh", "-lc", "ctest --test-dir build"],
      timeoutMs: 30_000,
      evidenceType: "unit_test",
      method: { framework: "ctest" },
    },
  ]);
  const contract = createVerificationExecutionContract(step!, "repo:repo-a", "git_repository", outputContractDigest);
  assert.equal(contract.method.framework, "ctest");
});

test("unsupported evidence category cannot be converted into a verification capability", () => {
  const [step] = normalizeVerificationPolicy([
    { id: "report", type: "command", argv: ["generate-report"], timeoutMs: 30_000, evidenceType: "report" },
  ]);
  assert.throws(
    () => createVerificationExecutionContract(step!, "repo:repo-a", "git_repository", outputContractDigest),
    /VERIFICATION_CAPABILITY_UNSUPPORTED/,
  );
});

test("contract input and output digests are required and immutable", () => {
  const [step] = normalizeVerificationPolicy([
    { id: "unit", type: "command", argv: ["ctest"], timeoutMs: 30_000, evidenceType: "unit_test" },
  ]);
  assert.throws(
    () => createVerificationExecutionContract(step!, "repo:repo-a", "git_repository", "bad"),
    /EXECUTION_CONTRACT_SNAPSHOT_INVALID/,
  );
  const contract = createVerificationExecutionContract(step!, "repo:repo-a", "git_repository", outputContractDigest);
  assert.throws(() => Object.assign(contract, { providerId: "forged" }), TypeError);
});

test("verification dispatch rejects provider or capability descriptor drift even when IDs and versions match", () => {
  const [step] = normalizeVerificationPolicy([
    {
      id: "unit",
      type: "command",
      argv: ["ctest", "--test-dir", "build"],
      timeoutMs: 30_000,
      evidenceType: "unit_test",
    },
  ]);
  const resourceIdentity = "repo:repo-a";
  const capability = createVerificationCapabilityDescriptor(step!.evidenceType, "git_repository");
  const registration = createVerificationProviderRegistration(step!, "git_repository");
  const contract = createVerificationExecutionContract(step!, resourceIdentity, "git_repository", outputContractDigest);
  assert.doesNotThrow(() =>
    assertVerificationExecutionContractBinding({
      contract,
      step: step!,
      resourceIdentity,
      outputContractDigest,
      capability,
      provider: registration.descriptor,
    }),
  );

  const driftedProvider = createCapabilityProviderDescriptor({
    ...registration.descriptor,
    permissions: [...registration.descriptor.permissions, "workspace.admin"],
  });
  assert.throws(
    () =>
      assertVerificationExecutionContractBinding({
        contract,
        step: step!,
        resourceIdentity,
        outputContractDigest,
        capability,
        provider: driftedProvider,
      }),
    /VERIFICATION_EXECUTION_CONTRACT_MISMATCH/,
  );

  const driftedCapability = createVerificationCapabilityDescriptor(step!.evidenceType, "workspace");
  assert.throws(
    () =>
      assertVerificationExecutionContractBinding({
        contract,
        step: step!,
        resourceIdentity,
        outputContractDigest,
        capability: driftedCapability,
        provider: registration.descriptor,
      }),
    /VERIFICATION_EXECUTION_CONTRACT_MISMATCH/,
  );
});
