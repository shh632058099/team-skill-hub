import assert from "node:assert/strict";
import test from "node:test";
import { auditKnowledgeIntegrity } from "../src/knowledge-integrity.js";
import type { KnowledgeDocument, KnowledgeMemoryScopeContext } from "../src/types.js";

function document(path: string, metadata: KnowledgeDocument["metadata"] = {}): KnowledgeDocument {
  return {
    key: `rd:${path}`,
    repositoryId: "rd",
    revision: "r1",
    relativePath: path,
    title: path,
    content: "content",
    chunkCount: 1,
    chunkSizeChars: 1400,
    chunkOverlapChars: 180,
    metadata,
  };
}

const scope: KnowledgeMemoryScopeContext = { teamIds: ["team-a"], repositoryIds: ["rd"] };
const now = new Date("2026-12-19T00:00:00.000Z");

test("Knowledge integrity audit detects missing, self-referential and cyclic supersedes links", () => {
  const findings = auditKnowledgeIntegrity(
    [
      document("missing.md", { supersedes: "not-found.md" }),
      document("self.md", { supersedes: "self.md" }),
      document("cycle-a.md", { supersedes: "cycle-b.md" }),
      document("cycle-b.md", { supersedes: "cycle-a.md" }),
    ],
    { memoryScopeContext: scope },
    now,
  );
  assert.ok(findings.some((item) => item.kind === "missing_supersedes_target" && item.path === "missing.md"));
  assert.ok(findings.some((item) => item.kind === "self_supersedes" && item.path === "self.md"));
  assert.equal(findings.filter((item) => item.kind === "supersedes_cycle").length, 2);
});

test("Knowledge integrity audit reports active superseded targets and declared conflicts without mutating documents", () => {
  const source = document("current.md", {
    status: "active",
    supersedes: "legacy.md",
    conflictsWith: ["other.md", "missing-conflict.md"],
  });
  const legacy = document("legacy.md", { status: "active" });
  const other = document("other.md", { status: "active" });
  const before = structuredClone([source, legacy, other]);
  const findings = auditKnowledgeIntegrity([source, legacy, other], { memoryScopeContext: scope }, now);
  assert.ok(findings.some((item) => item.kind === "active_superseded_target" && item.path === "legacy.md"));
  assert.ok(findings.some((item) => item.kind === "declared_conflict" && item.path === "current.md"));
  assert.ok(findings.some((item) => item.kind === "missing_conflict_target" && item.path === "current.md"));
  assert.deepEqual([source, legacy, other], before);
});

test("Knowledge integrity audit distinguishes missing applicability context from mismatch and match", () => {
  const documents = [
    document("unknown.md", { applicability: { product: ["controller"], branch: ["release/*"] } }),
    document("mismatch.md", { applicability: { product: ["other-product"] } }),
    document("match.md", { applicability: { product: ["controller"] } }),
  ];
  const findings = auditKnowledgeIntegrity(
    documents,
    {
      applicabilityContext: { product: "controller" },
      memoryScopeContext: scope,
    },
    now,
  );
  assert.ok(findings.some((item) => item.kind === "applicability_unknown" && item.path === "unknown.md"));
  assert.ok(!findings.some((item) => item.kind === "applicability_unknown" && item.path === "match.md"));
  assert.ok(findings.some((item) => item.kind === "applicability_conflict" && item.path === "mismatch.md"));
});

test("Knowledge integrity audit does not call missing Expert/WorkItem context a scope mismatch", () => {
  const documents = [
    document("wrong-team.md", { memoryScope: { kind: "team", id: "team-b" } }),
    document("expert-scope.md", { memoryScope: { kind: "expert", id: "expert-ota" } }),
    document("work-scope.md", { memoryScope: { kind: "work", id: "work-123" } }),
  ];
  const findings = auditKnowledgeIntegrity(documents, { memoryScopeContext: scope }, now);
  assert.deepEqual(
    findings.filter((item) => item.kind === "scope_mismatch").map((item) => item.path),
    ["wrong-team.md"],
  );
});

test("Knowledge integrity audit reports scope mismatch, expiry and review overdue deterministically", () => {
  const documents = [
    document("wrong-scope.md", { memoryScope: { kind: "team", id: "team-b" } }),
    document("expired.md", { validUntil: "2026-01-01" }),
    document("review.md", { updatedAt: "2026-01-01", reviewCycleDays: 30 }),
  ];
  const findings = auditKnowledgeIntegrity(documents, { memoryScopeContext: scope }, now);
  assert.ok(findings.some((item) => item.kind === "scope_mismatch" && item.path === "wrong-scope.md"));
  assert.ok(findings.some((item) => item.kind === "expired" && item.path === "expired.md"));
  assert.ok(findings.some((item) => item.kind === "review_overdue" && item.path === "review.md"));
  assert.deepEqual(findings, auditKnowledgeIntegrity(documents, { memoryScopeContext: scope }, now));
});
