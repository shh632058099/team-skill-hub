# DSH Human Intervention and Autonomous Completion Analytics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add durable, explicit actor attribution to WorkItem intervention events and calculate explainable per-WorkItem and aggregate autonomous-completion metrics.

**Architecture:** Extend the existing `work_events` ledger additively with actor identity, source, intervention kind and stable intervention reference. Instrument existing human/agent write paths at trusted application boundaries; legacy candidate events remain `unknown` rather than being guessed. Derive read-only per-WorkItem and aggregate metrics from the durable event ledger; Dynamic DAG remains the only lifecycle authority.

**Tech Stack:** TypeScript, Node.js test runner, SQLite, existing WorkOrchestrationStore, WorkActivityProjection and WorkRuntimeAnalytics.

**Spec:** `docs/superpowers/specs/2026-12-18-dsh-studio-capability-adoption-design.md` §5.4, §6.11, §7.1, §8 P1 and §10.

## Global Constraints

- Dynamic DAG remains the generic WorkItem orchestration authority.
- Actor kind must be recorded explicitly at trusted write paths; never infer it from display names or principal ID prefixes.
- Existing WorkItem lifecycle, approval, review, retry and publication policies remain unchanged.
- Unknown historical attribution remains unknown and must not be counted as autonomous completion.
- Analytics is derived/read-only and must never mutate WorkItem state or authorize actions.
- Human approval remains explicit and cannot be silently auto-cleared.
- Preserve existing dirty files and current branch; no commit, push, merge or deployment.

---

## Task 1: Durable actor and intervention event contract

**Files:**

- Modify: `src/expert-platform/work-orchestration-store.ts`
- Test: `tests/work-orchestration-store.test.ts`

**Interfaces:**

- Add `WorkEventActor` with explicit `kind`, `id` and `source`.
- Add `WorkInterventionKind`: `review_decision`, `approval_decision`, `manual_replan`, `resume`, `cancel`, `rework`.
- Add additive `work_events` columns: `actor_kind`, `actor_id`, `actor_source`, `intervention_kind`, `intervention_ref`.
- `WorkEventRecord` exposes those fields; absent legacy attribution is `unknown`.
- Backfill legacy intervention candidates as `unknown`, including review, approval, replan, resume, cancel, requirement update, verified evidence and legacy feedback rework; backfill approval rows idempotently using `intervention_ref`.

- [x] RED: tests verify event actor persistence, default unknown, migration backfill, and idempotent approval-event migration.
- [x] Observe the expected failure before production changes.
- [x] GREEN: add additive schema migration, typed event metadata and read mapping.
- [x] Run focused store tests and TypeScript.

## Task 2: Instrument trusted intervention write paths

**Files:**

- Modify: `src/expert-platform/work-orchestration-store.ts`
- Modify: `src/expert-platform/work-orchestrator.ts`
- Modify: `src/expert-platform/work-dag-runtime-service.ts`
- Modify: `src/expert-platform/work-dag-expert-adapters.ts`
- Modify: `src/server.ts`
- Modify: `src/mcp.ts`
- Test: `tests/work-orchestrator.test.ts`
- Test: `tests/work-dag-runtime.test.ts`
- Test: `tests/work-dag-expert-adapters.test.ts`

**Interfaces:**

- Human review/approval/rerun/resume/cancel, requirement updates, verified evidence submissions, explicit feedback rework and manual unknown-outcome resolution pass actor kind/id/source from authenticated application context.
- External wait signals are attributed as `external`; Agent reviewer paths pass `agent` explicitly from the trusted expert adapter.
- Internal/background paths without trustworthy actor context remain `unknown`; they do not acquire a human classification by inference.
- Existing method callers remain source-compatible through optional internal actor metadata.

- [x] RED: verify human and agent review events persist their explicit actor; approval/rerun/resume/cancel and other intervention events carry actor and intervention kind; uninstrumented legacy/internal events remain unknown.
- [x] Observe the expected failures.
- [x] GREEN: instrument the existing write paths without changing lifecycle decisions.
- [x] Run focused Work orchestration, DAG runtime, MCP E2E and activity projection tests.

## Task 3: Activity projection and per-WorkItem analytics

**Files:**

- Modify: `src/expert-platform/work-activity-projection.ts`
- Modify: `src/expert-platform/work-runtime-analytics.ts`
- Modify: `src/server.ts`
- Test: `tests/work-activity-projection.test.ts`
- Test: `tests/work-runtime-analytics.test.ts`
- Test: `tests/admin-work-runtime-analytics-e2e.test.ts`

**Interfaces:**

- Activity events expose persisted actor kind/id/source and intervention kind.
- Per-WorkItem analytics expose bounded intervention totals, actor breakdown, reason breakdown and safe details.
- Completion classification: `not_completed`, `autonomous`, `human_assisted`, or `unknown`.
- A completed WorkItem is `autonomous` only when no human intervention and no unattributed intervention exists. Unknown events never count as autonomous.

- [x] RED: tests prove explicit actor projection, bounded details, no false autonomous completion for legacy unknown events, and correct human/agent distinctions.
- [x] Observe expected failures.
- [x] GREEN: implement the read-only analytics projection and include persisted WorkEvents in both existing analytics response paths.
- [x] Run focused activity and analytics tests.

## Task 4: Aggregate completion-rate endpoint

**Files:**

- Modify: `src/expert-platform/work-orchestration-store.ts`
- Modify: `src/server.ts`
- Test: `tests/admin-work-runtime-analytics-e2e.test.ts`
- Test: `tests/work-orchestration-store.test.ts`

**Interfaces:**

- Add an efficient SQL-backed aggregate over completed WorkItems.
- Return completed, autonomous, human-assisted, unknown-only and partially attributed human-assisted counts; classified denominator; autonomous completion rate; full attribution coverage; classification coverage; and intervention counts by actor/kind.
- Human-assisted classification wins if any known human intervention exists; otherwise unknown-only completions are reported separately and excluded from the autonomous-rate denominator. Agent/system/external interventions do not imply human assistance.
- Add authenticated read-only `GET /admin/api/work-runtime-analytics`.

- [x] RED: tests prove aggregation, denominator, coverage, unknown exclusion, partial attribution and admin authentication.
- [x] Observe expected failures.
- [x] GREEN: implement bounded aggregate query and endpoint.
- [x] Run focused store and admin E2E tests.

## Task 5: Regression, review and reconciliation

- [x] Run Prettier, ESLint, TypeScript and full Node test suite.
- [x] Review all intervention write paths and migration idempotency.
- [x] Verify no lifecycle state or authorization behavior changed.
- [x] Update umbrella plan and this plan with exact metrics semantics and deferred boundaries.
- [x] Do not commit, push or deploy.

## Implementation notes

- Actor kinds: `human`, `agent`, `system`, `external`, `unknown`. Actor kind is set only by trusted application callsites: a validated admin browser session is `human`; admin API-key/development access and MCP Principal identity alone remain `unknown`; agent-review adapters use the trusted expert identity; source/wait signals are `external`.
- Intervention kinds now include review/approval decisions, manual re-plan, resume/cancel, feedback rework, requirement updates, evidence submissions, manual unknown-outcome resolution and external wait signals.
- Legacy candidate events are backfilled as `unknown`; old verified evidence is recognized from its durable source record, and old approvals are backfilled idempotently. Unattributed events are never treated as autonomous.
- Per-WorkItem summaries use full-history SQL counts and cap only the detail list at 100. The aggregate endpoint is admin-authenticated and `no-store`.
- `autonomousCompletionRate` excludes unknown-only completed WorkItems; a known human intervention is sufficient to classify a WorkItem as human-assisted even if other events are unattributed. `attributionCoverageRate` and `classificationCoverageRate` are separate to avoid conflating the two concepts.

## Final verification (2026-12-19)

- Prettier repository-wide check: passed.
- ESLint repository-wide: 0 errors, 706 warnings (warnings are existing broad-repository `any`/style warnings; no lint errors).
- TypeScript `tsc -p tsconfig.json`: passed.
- Focused regression: 171 passed, 0 failed.
- Full repository Node test suite: 1,429 passed, 0 failed, 0 skipped.
- `git diff --check`: passed.
- Superpowers diff review inspected the intervention migration, actor write paths, aggregation and typed-wait interactions. A review test initially queried the wrong WorkItem; corrected to assert the actual admin-reviewed WorkItem, then the admin E2E and complete suite passed.
- No commit, push, deployment or live CLI acceptance performed.
