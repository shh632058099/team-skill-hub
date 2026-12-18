import assert from "node:assert/strict";
import { test } from "node:test";
import {
  normalizeVerificationPolicy,
  selectVerificationPolicySteps,
} from "../src/expert-platform/verification-policy.js";

test("verification policy records CTest method independently from unit-test evidence", () => {
  const [step] = normalizeVerificationPolicy([
    {
      id: "unit",
      type: "command",
      argv: ["ctest", "--test-dir", "build"],
      timeoutMs: 30_000,
      evidenceType: "unit_test",
    },
  ]);
  assert.equal(step?.evidenceType, "unit_test");
  assert.deepEqual(step?.method, { framework: "ctest" });
});

test("verification policy accepts an explicit trusted framework method", () => {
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
  assert.deepEqual(step?.method, { framework: "ctest" });
});

test("verification policy rejects malformed or unsupported method metadata", () => {
  assert.throws(
    () =>
      normalizeVerificationPolicy([
        {
          id: "unit",
          type: "command",
          argv: ["ctest"],
          timeoutMs: 30_000,
          evidenceType: "unit_test",
          method: { framework: "../ctest" },
        },
      ]),
    /INVALID_VERIFICATION_POLICY/,
  );
  assert.throws(
    () =>
      normalizeVerificationPolicy([
        {
          id: "unit",
          type: "command",
          argv: ["ctest"],
          timeoutMs: 30_000,
          evidenceType: "unit_test",
          method: { framework: "ctest", arbitrary: "shell" },
        },
      ]),
    /INVALID_VERIFICATION_POLICY/,
  );
});

test("non-CTest commands do not acquire a CTest method by substring matching", () => {
  const [step] = normalizeVerificationPolicy([
    { id: "unit", type: "command", argv: ["sh", "-lc", "echo ctest"], timeoutMs: 30_000, evidenceType: "unit_test" },
  ]);
  assert.equal(step?.method, undefined);
});

test("explicit CTest requirement selects only CTest provider steps while generic tests keep configured choices", () => {
  const steps = normalizeVerificationPolicy([
    { id: "ctest", type: "command", argv: ["ctest"], timeoutMs: 30_000, evidenceType: "unit_test" },
    {
      id: "pytest",
      type: "command",
      argv: ["pytest"],
      timeoutMs: 30_000,
      evidenceType: "unit_test",
      method: { framework: "pytest" },
    },
  ]);
  const explicit = selectVerificationPolicySteps(steps, "unit_test", { framework: "ctest" });
  assert.deepEqual(
    explicit.map((step) => step.id),
    ["ctest"],
  );
  const generic = selectVerificationPolicySteps(steps, "unit_test");
  assert.deepEqual(
    generic.map((step) => step.id),
    ["ctest", "pytest"],
  );
});

test("explicit method requirement fails closed when no configured step matches", () => {
  const steps = normalizeVerificationPolicy([
    {
      id: "pytest",
      type: "command",
      argv: ["pytest"],
      timeoutMs: 30_000,
      evidenceType: "unit_test",
      method: { framework: "pytest" },
    },
  ]);
  assert.throws(
    () => selectVerificationPolicySteps(steps, "unit_test", { framework: "ctest" }),
    /VERIFICATION_METHOD_NOT_CONFIGURED/,
  );
});
