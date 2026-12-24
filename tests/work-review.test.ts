import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAgentReviewResult } from "../src/expert-platform/work-review.js";

test("structured Reviewer result preserves findings and requirement coverage", () => {
  const parsed = parseAgentReviewResult(
    JSON.stringify({
      decision: "rework",
      summary: "One compatibility issue remains",
      findings: [
        {
          severity: "high",
          category: "regression",
          file: "src/crc32.c",
          line: 42,
          description: "Null input is not guarded",
          evidence: "The function dereferences data",
          suggestion: "Validate the pointer",
        },
      ],
      requirementCoverage: [
        { requirement: "Keep API compatibility", status: "passed", evidence: "Existing symbol remains" },
      ],
    }),
  );
  assert.equal(parsed.decision, "rework");
  assert.match(parsed.reason ?? "", /One compatibility issue remains/);
  assert.match(parsed.reason ?? "", /src\/crc32.c:42/);
  assert.match(parsed.reason ?? "", /Keep API compatibility/);
});

test("Reviewer result rejects malformed findings and unknown decision values", () => {
  assert.throws(() => parseAgentReviewResult(JSON.stringify({ decision: "approved" })), /AGENT_REVIEW_RESULT_INVALID/);
  assert.throws(
    () => parseAgentReviewResult(JSON.stringify({ decision: "rework", findings: [{ severity: "urgent" }] })),
    /AGENT_REVIEW_RESULT_INVALID/,
  );
  assert.throws(
    () => parseAgentReviewResult(JSON.stringify({ decision: "accepted", unexpected: true })),
    /AGENT_REVIEW_RESULT_INVALID/,
  );
});

test("accepted cannot override critical findings or incomplete requirement coverage", () => {
  const critical = parseAgentReviewResult(
    JSON.stringify({
      decision: "accepted",
      summary: "Review complete",
      findings: [{ severity: "critical", category: "security", description: "Authorization can be bypassed" }],
    }),
  );
  assert.equal(critical.decision, "rework");
  const incomplete = parseAgentReviewResult(
    JSON.stringify({
      decision: "accepted",
      summary: "Review complete",
      requirementCoverage: [{ requirement: "All requested behaviors", status: "partial" }],
    }),
  );
  assert.equal(incomplete.decision, "rework");
});

test("shared Reviewer requires a summary and explicit requirement coverage", () => {
  assert.throws(
    () =>
      parseAgentReviewResult(JSON.stringify({ decision: "accepted", summary: "Looks good" }), {
        requireRequirementCoverage: true,
      }),
    /AGENT_REVIEW_RESULT_INVALID/,
  );
  assert.throws(
    () =>
      parseAgentReviewResult(
        JSON.stringify({
          decision: "accepted",
          requirementCoverage: [{ requirement: "Original request", status: "passed" }],
        }),
        { requireRequirementCoverage: true },
      ),
    /AGENT_REVIEW_RESULT_INVALID/,
  );
  assert.equal(
    parseAgentReviewResult(
      JSON.stringify({
        decision: "accepted",
        summary: "Reviewed",
        requirementCoverage: [{ requirement: "Original request", status: "passed" }],
      }),
      { requireRequirementCoverage: true },
    ).decision,
    "accepted",
  );
});

test("downstream delivery requirements are retained as deferred instead of forcing Reviewer rework", () => {
  const parsed = parseAgentReviewResult(
    JSON.stringify({
      decision: "accepted",
      summary: "The code change and verification evidence are sound.",
      findings: [],
      requirementCoverage: [
        { requirement: "Add the CRC32 known-vector test", status: "passed", evidence: "Assertion is present." },
        {
          requirement: "Create a merge request for the change",
          status: "unknown",
          evidence:
            "Merge request creation is a downstream delivery responsibility and was not evaluated as a blocker in this review.",
        },
      ],
    }),
    {
      requireRequirementCoverage: true,
      downstreamRequirementTexts: ["Create a merge request for the change."],
    },
  );

  assert.equal(parsed.decision, "accepted");
  assert.equal(parsed.requirementCoverage[1]?.status, "deferred");
});

test("unknown review-scope requirements still prevent acceptance", () => {
  const parsed = parseAgentReviewResult(
    JSON.stringify({
      decision: "accepted",
      summary: "Review complete.",
      findings: [],
      requirementCoverage: [{ requirement: "Verify the CRC32 output for the required vector", status: "unknown" }],
    }),
    { requireRequirementCoverage: true, downstreamRequirementTexts: ["Create a merge request for the change."] },
  );

  assert.equal(parsed.decision, "rework");
  assert.equal(parsed.requirementCoverage[0]?.status, "unknown");
});

test("Reviewer cannot self-defer an in-scope requirement", () => {
  const parsed = parseAgentReviewResult(
    JSON.stringify({
      decision: "accepted",
      summary: "Review complete.",
      findings: [],
      requirementCoverage: [{ requirement: "Verify CRC32 output", status: "deferred" }],
    }),
    { requireRequirementCoverage: true, downstreamRequirementTexts: ["Create a merge request for the change."] },
  );

  assert.equal(parsed.decision, "rework");
  assert.equal(parsed.requirementCoverage[0]?.status, "unknown");
});

test("parseAgentReviewResult accepts prose wrapped json fence", () => {
  const raw = [
    "I reviewed the branch diff and ran the relevant checks.",
    "",
    "```json",
    JSON.stringify(
      {
        decision: "accepted",
        summary: "Implementation satisfies the requested change.",
        findings: [],
        requirementCoverage: [
          {
            requirement: "Keep existing API behavior",
            status: "passed",
            evidence: "Existing signature and tests remain intact.",
          },
        ],
      },
      null,
      2,
    ),
    "```",
    "",
    "No further action is needed.",
  ].join("\n");

  const parsed = parseAgentReviewResult(raw, { requireRequirementCoverage: true });
  assert.equal(parsed.decision, "accepted");
  assert.equal(parsed.summary, "Implementation satisfies the requested change.");
  assert.equal(parsed.requirementCoverage.length, 1);
});

test("parseAgentReviewResult falls back to first-brace-to-last-brace JSON window", () => {
  const raw = [
    "Review complete. Structured result follows:",
    JSON.stringify({
      decision: "rework",
      summary: "Missing null check",
      findings: [
        {
          severity: "high",
          category: "correctness",
          description: "Input pointer can be null",
        },
      ],
      requirementCoverage: [{ requirement: "Handle null input", status: "missing" }],
    }),
    "Please address the finding above.",
  ].join("\n");

  const parsed = parseAgentReviewResult(raw, { requireRequirementCoverage: true });
  assert.equal(parsed.decision, "rework");
  assert.equal(parsed.summary, "Missing null check");
  assert.equal(parsed.findings.length, 1);
});

test("parseAgentReviewResult prefers later json fence over earlier code snippet fence", () => {
  const raw = [
    "Checked this snippet:",
    "```ts",
    "if (!input) { return null; }",
    "```",
    "",
    "Final review result:",
    "```json",
    JSON.stringify({
      decision: "accepted",
      summary: "Guard is present and tests pass.",
      findings: [],
      requirementCoverage: [{ requirement: "Guard null input", status: "passed" }],
    }),
    "```",
  ].join("\n");

  const parsed = parseAgentReviewResult(raw, { requireRequirementCoverage: true });
  assert.equal(parsed.decision, "accepted");
  assert.equal(parsed.summary, "Guard is present and tests pass.");
});

test("parseAgentReviewResult still rejects unparseable prose without valid JSON", () => {
  assert.throws(() => parseAgentReviewResult("Just prose with no JSON object."), /AGENT_REVIEW_RESULT_INVALID/);
  assert.throws(() => parseAgentReviewResult("```json\n{invalid}\n```"), /AGENT_REVIEW_RESULT_INVALID/);
});

test("paraphrased downstream delivery requirement with deferred stays accepted", () => {
  const parsed = parseAgentReviewResult(
    JSON.stringify({
      decision: "accepted",
      summary: "Implementation and tests are complete.",
      findings: [],
      requirementCoverage: [
        { requirement: "Add CRC32 known-vector test", status: "passed" },
        {
          requirement: "创建独立分支并创建 MR/PR 到目标分支（publication / change_request）",
          status: "deferred",
          evidence: "Handled by downstream publication and change_request nodes.",
        },
      ],
    }),
    {
      requireRequirementCoverage: true,
      downstreamRequirementTexts: ["然后创建 MR/PR 到合适的目标分支"],
      downstreamKinds: ["publication", "change_request"],
    },
  );

  assert.equal(parsed.decision, "accepted");
  assert.equal(parsed.requirementCoverage[1]?.status, "deferred");
});

test("in-scope or negated delivery requirement cannot self-defer even when downstream kinds exist", () => {
  const inScope = parseAgentReviewResult(
    JSON.stringify({
      decision: "accepted",
      summary: "Review complete.",
      findings: [],
      requirementCoverage: [{ requirement: "Verify CRC32 output", status: "deferred" }],
    }),
    {
      requireRequirementCoverage: true,
      downstreamRequirementTexts: ["然后创建 MR/PR 到合适的目标分支"],
      downstreamKinds: ["publication", "change_request"],
    },
  );
  assert.equal(inScope.decision, "rework");
  assert.equal(inScope.requirementCoverage[0]?.status, "unknown");

  const negated = parseAgentReviewResult(
    JSON.stringify({
      decision: "accepted",
      summary: "Review complete.",
      findings: [],
      requirementCoverage: [{ requirement: "Do not create a merge request", status: "deferred" }],
    }),
    {
      requireRequirementCoverage: true,
      downstreamKinds: ["publication", "change_request"],
    },
  );
  assert.equal(negated.decision, "rework");
  assert.equal(negated.requirementCoverage[0]?.status, "unknown");
});

test("parseAgentReviewResult trims trailing whitespace introduced by 4000-char reason slice", () => {
  const summary = "a".repeat(3999) + "   tail";
  // Use summary + findings so each field stays within boundedText limits while joined details exceed 4000 chars.
  const parsed = parseAgentReviewResult(
    JSON.stringify({
      decision: "rework",
      summary: "s".repeat(3999),
      reason: "r".repeat(100),
      findings: [],
      requirementCoverage: [],
    }),
  );
  assert.ok(parsed.reason);
  assert.equal(parsed.reason!.length <= 4000, true);
  assert.equal(parsed.reason, parsed.reason!.trim());
  assert.equal(summary.length > 4000, true);
});
