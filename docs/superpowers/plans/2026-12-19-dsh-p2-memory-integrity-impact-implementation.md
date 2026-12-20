# DSH P2 Memory Scope, Knowledge Integrity and Evidence Impact Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (\`- [ ]\`) syntax.

**Goal:** Complete the deterministic learning and impact-analysis gaps in the DSH adoption spec without weakening repository authorization, evidence validity or administrator review.

**Architecture:** Extend the existing Markdown Knowledge metadata and KnowledgeIndex read path with explicit, fail-closed memory scopes. Derive searchable scope identities only from authenticated Principal and trusted repository/project/expert runtime context; never from MCP caller input. Add deterministic consistency auditing for lifecycle, supersedes and applicability metadata, and enrich the existing read-only WorkItem analytics projection with bounded evidence/artifact impact details.

**Tech Stack:** TypeScript, Node.js test runner, SQLite FTS5, existing YAML frontmatter, Dynamic DAG read models.

**Spec:** docs/superpowers/specs/2026-12-18-dsh-studio-capability-adoption-design.md §6.8–6.9, §7.1, §8 P2, §10 Evidence and learning.

## Global Constraints

- Dynamic DAG remains the only WorkItem orchestration authority.
- Retrieval must be scoped, bounded and explainable.
- Never promote narrow work evidence into broader repository/expert/team scopes automatically.
- Evidence validity is decided from pinned contracts and digests, never an LLM opinion.
- Analytics is derived/read-only and never becomes an alternate lifecycle authority.
- Candidate approval remains required before publication.
- Missing identity or applicability context fails closed for scoped memory; legacy unscoped documents retain existing repository ACL behavior.
- Preserve current branch and unrelated dirty files; no commit, push, merge or deployment.

## Review Focus

- A document with a forged or unknown scope identity must never leak across tenant/repository/expert boundaries.
- Missing context for a constrained applicability field must not silently make scoped knowledge applicable.
- Supersedes cycles, missing targets and contradictory active records must be diagnosed deterministically without auto-mutating lifecycle state.
- Stale or unknown Evidence/Artifacts must never be displayed as current or satisfy completion.
- Large evidence sets must not produce unbounded analytics responses or expose raw artifact contents/secrets.

## Task 1: Explicit Knowledge memory scopes

**Files:**

- Modify: \`src/types.ts\`
- Modify: \`src/knowledge.ts\`
- Test: \`tests/knowledge.test.ts\`

**Interfaces:**

- Add \`KnowledgeMemoryScope\`: \`{ kind: "repository" | "project" | "expert" | "team" | "work"; id: string }\`.
- Add \`KnowledgeMemoryScopeContext\` with optional exact identity sets for repositoryIds, projectIds, expertIds, teamIds and workItemIds.
- Add optional \`memoryScope\` to \`KnowledgeLifecycleMetadata\`, parsed from Markdown frontmatter \`memory_scope: { kind, id }\`.
- Extend \`KnowledgeIndex.search\` with a trusted scope context argument. Legacy documents without \`memory_scope\` retain repository ACL behavior; explicitly scoped documents are returned only when the exact kind/id exists in the trusted context.

- [x] RED: test frontmatter parsing for each supported scope, malformed scope rejection, legacy compatibility, exact identity match and cross-scope denial.
- [ ] Run \`node --import tsx --test tests/knowledge.test.ts\`; confirm the new scope tests fail before implementation.
- [x] GREEN: implement typed metadata parsing and exact fail-closed scope filtering.
- [x] Run focused Knowledge tests (16/16) and TypeScript check.

## Task 2: Derive scope context from trusted runtime identity

**Files:**

- Modify: \`src/application.ts\`
- Modify: \`src/mcp.ts\` only if trusted execution identity is already available in the authenticated request context.
- Test: \`tests/application.test.ts\` or the existing closest Knowledge/MCP integration test.

**Interfaces:**

- Application derives team scope from authenticated \`Principal.tenantId\`.
- Repository scope is the already-authorized repository ID set.
- Project scope is derived only from configured ProjectConfig mappings whose repositoryPatterns resolve to repositories the principal can read.
- Expert and WorkItem scopes are included only when supplied by a trusted internal execution context; MCP tool arguments must not be able to set them.
- Search API remains backward compatible for existing callers.

- [x] RED: integration tests prove tenant/repository/project scopes are derived from trusted config and principal; forged MCP scope arguments cannot widen retrieval; absent expert/work identity excludes those scopes.
- [x] Run the targeted scope test and observe expected missing-module failure. and observe expected failure.
- [x] GREEN: wire trusted scope context through the application Knowledge search path.
- [x] Follow-up RED/GREEN: use the existing claim-generated `shc_` capability for root DAG Agent execution (already bound to task/run/worker/fencing/tenant/lease); MCP derives Expert/WorkItem IDs only after validating it for a `worker-mcp-readonly` principal. No new token table or migration.
- [x] Propagate the derived scope through `search_knowledge`, `discover`, `discover_scoped`, and `project_recommendations`; enforce it for `list_knowledge_sources` and direct `get_knowledge` loads. Missing, invalid, expired and non-worker contexts fail closed. Admin governance inventory and quality metrics retain complete visibility.
- [x] Run Knowledge scope, direct-load, MCP execution-scope, Knowledge workflow and integrity regressions; TypeScript check passed.

## Task 3: Deterministic Knowledge integrity and applicability audit

**Files:**

- Create: \`src/knowledge-integrity.ts\`
- Modify: \`src/knowledge.ts\` only for shared parsing/validation helpers if needed.
- Test: \`tests/knowledge-integrity.test.ts\`

**Interfaces:**

- Export \`auditKnowledgeIntegrity(documents, context, now)\` returning bounded, deterministically sorted findings.
- Finding kinds: \`missing_supersedes_target\`, \`self_supersedes\`, \`supersedes_cycle\`, \`active_superseded_target\`, \`scope_mismatch\`, \`applicability_unknown\`, \`applicability_conflict\`, \`expired\`, \`review_overdue\`.
- Audit is diagnostic only; it never edits Knowledge metadata or changes publication status.
- Applicability evaluation must distinguish match / mismatch / unknown. A document that constrains a field absent from context is unknown and excluded from retrieval rather than treated as a match. Contradictions are reported only from explicit human-curated `conflicts_with` metadata; the platform does not infer semantic contradiction from prose.

- [x] RED: tests for supersedes target missing/self/cycle, conflicting active entries, expired/review-overdue items, scope mismatch and missing applicability context.
- [x] Run the new test and observe expected missing-module failure.
- [x] GREEN: implement deterministic graph and applicability audit; reuse lifecycle parsing and exact scope matching. Added the authenticated `/admin/api/knowledge/integrity-audit` read-only endpoint.
- [x] Run Knowledge integrity (4/4), Knowledge (16/16), scope (3/3), workflow integration (3/3), and admin endpoint E2E (1/1).

## Task 4: Evidence and Artifact impact details

**Files:**

- Modify: \`src/expert-platform/work-runtime-analytics.ts\`
- Modify: \`src/server.ts\` only if the existing admin analytics response needs explicit bounded serialization.
- Test: \`tests/work-runtime-analytics.test.ts\`
- Test: \`tests/admin-work-runtime-analytics-e2e.test.ts\`

**Interfaces:**

- Extend the existing \`impact\` projection with bounded detail arrays for facts/evidence/artifacts: stable record identity, type/key, stale classification, source execution/node identity where available, and a short safe reason/status.
- Preserve current aggregate counts and existing endpoint shape additively.
- Never include raw payload, prompt, stdout/stderr, artifact URL or artifact content.
- Cap each detail collection at 100 and report total/truncated counts; unknown remains unknown.

- [x] RED: tests assert exact source identity, current/stale/unknown classifications, truncation, privacy and unchanged aggregate counts.
- [x] Run focused analytics tests and observe expected missing impact detail failure.
- [x] GREEN: implement bounded impact detail projection and endpoint mapping. Each category is capped at 100 entries with total/truncated counts; values, prompts and artifact refs are omitted.
- [x] Run analytics tests (3/3) and admin E2E (1/1); targeted TypeScript check passed.

## Task 5: Full regression and spec reconciliation

- [x] Run Prettier, ESLint, TypeScript and the full Node test suite.
- [x] Review the implementation against spec §6.8–6.9, §7.1, §8 P2 and §10.
- [x] Update this plan and the umbrella adoption plan with implemented/deferred boundaries.
- [x] Record all provider-dependent and UI items still deferred; do not claim full Spec completion.

## Final implementation status (2026-12-19)

- Memory scopes: repository/project/team are derived from authenticated authorization/configuration; expert/work scopes require trusted internal execution context. Invalid/malformed scoped frontmatter fails closed, including malformed YAML. Unknown constrained applicability is excluded from retrieval.
- Integrity audit: deterministic supersedes missing/self/cycle and active-target checks; explicit conflicts_with and missing conflict-target checks; scope mismatch, applicability unknown/mismatch, expiry and review-overdue findings. Read-only admin API: /admin/api/knowledge/integrity-audit. No automatic semantic conflict inference or metadata mutation.
- Evidence impact: bounded details for facts/evidence/artifacts, max 100 per category, stable identities and source execution/node links, current/stale/unknown plus safe reason; totals/truncation preserved; no raw values or artifact refs. Existing admin runtime analytics endpoint remains the only presentation surface.
- Session migration follow-up: verified legacy runtime_session_id and historical Runs backfill into generation 1, with idempotent reopen. No historical per-run session identity can be reconstructed beyond the legacy single-session field.
- Final verification: Prettier passed; ESLint 0 errors / 704 repository warnings; TypeScript passed; full suite 1,422 passed / 0 failed / 0 skipped; git diff --check passed.
- Deferred: provider-specific context occupancy/compaction (no reliable CLI capability); human intervention/automation-rate analytics until durable actor attribution is written at all intervention paths; P3 Workbench/Running Tray/dashboard/artifact-center UI; provider-specific MR/pipeline/worker/environment waits; live CLI acceptance and deployment.

## Trusted Expert/WorkItem Knowledge Scope follow-up (2026-12-19)

- Root DAG Agent claims already receive a random `shc_` capability from the existing claim transaction. It is stored hashed and bound to the active ExpertTask, Run, Worker, Fencing and lease; validation also requires the matching tenant and active uncancelled `work_dag` Agent task. This was already true for root claims, not only child collaboration.
- MCP now resolves the capability only for `worker-mcp-readonly` principals and derives `expertIds` / `workItemIds` from the validated task record. No caller-supplied IDs, new token type, schema migration or lifecycle change.
- Scope is passed to Knowledge search/discovery/recommendation paths and enforced for source listings and direct document loads. Admin governance inventory and content-quality metrics continue to include scoped documents.
- Tests cover valid/missing/invalid token, non-worker principal, discovery entrypoints, source listing, direct-load enforcement, and administrator inventory. Integrity audit reports `scope_mismatch` only when that scope kind has an authoritative identity context; absent Expert/WorkItem context remains unknown instead of a false mismatch. Full suite: 1,431 passed / 0 failed / 0 skipped; Prettier passed; ESLint 0 errors / 706 warnings; TypeScript passed; `git diff --check` passed.
