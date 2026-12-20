# Auto-routed Delivery and Replan Storm Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make auto-routed Dynamic DAG publication/change-request delivery use the authoritative primary repository identity and prevent deterministic delivery identity failures from consuming the replan budget.

**Architecture:** Delivery adapters will canonicalize `workspace` through the Work's authoritative DAG primary resource instead of reading `work.repositoryId`. Delivery identity/protocol mismatches will be classified as non-retryable executor failures so runtime blocks once rather than regenerating equivalent plans.

**Tech Stack:** TypeScript, Node.js test runner, SQLite-backed Work orchestration.

**Spec:** `docs/superpowers/specs/2026-11-24-dynamic-runtime-dag-work-orchestration-design.md`

## Global Constraints

- Preserve existing Dynamic DAG review/repair/verification semantics.
- Preserve multi-repository behavior: only the canonical primary resource aliases `workspace`; explicit `repo:*` resources remain explicit.
- Reuse existing `canonicalResourceIdentity()` / `getDagContext().primaryResource`; do not add a second repository resolver.
- Preserve prepared publication artifacts on deterministic reconciliation failure.
- Do not consume replan budget for deterministic delivery identity/protocol errors.
- Keep currently uncommitted Admin WorkItem-status UI changes intact and separate from this bug fix.

## Review Focus

- Auto-routed Work with `work.repositoryId=null` and pinned repository must publish using the pinned repository.
- Explicit multi-repo delivery must not be rewritten to the primary repo.
- Publication prepare and change-request adapter must use the same canonical target identity.
- Deterministic publication/change-request identity mismatches must block once, not replan repeatedly.
- Transient or genuinely planner-recoverable failures must retain their existing behavior.

---

### Task 1: Canonical delivery target identity

**Files:**
- Modify: `src/expert-platform/work-dag-delivery-adapters.ts`
- Test: delivery adapter tests / pthread lifecycle integration test

**Interfaces:**
- Consumes: `WorkOrchestrationStore.getDagContext(workItemId): DagContext`, `canonicalResourceIdentity(resource, primaryResource)`
- Produces: `deliveryTarget()` with authoritative `resourceKey`, `repositoryId`, and subject binding.

- [ ] Add a failing regression using real delivery adapters where `work.repositoryId=null`, pinned policy repo exists, and publication prepare reconciles successfully.
- [ ] Verify RED fails with `PUBLICATION_ARTIFACT_IDENTITY_MISMATCH` or missing current publication due repository identity mismatch.
- [ ] Change delivery target construction to canonicalize `workspace` via DAG `primaryResource` while preserving explicit `repo:*`.
- [ ] Add/change-request coverage using the same target path.
- [ ] Run targeted delivery/lifecycle tests and verify GREEN.

### Task 2: Deterministic delivery failures do not replan

**Files:**
- Modify: `src/expert-platform/executor-failure.ts`
- Test: `tests/work-dag-runtime.test.ts` or closest runtime failure-disposition test

**Interfaces:**
- Consumes: `executorFailureDisposition(summary)`
- Produces: `non_retryable` for delivery identity/protocol mismatches.

- [ ] Add a failing runtime regression where a publication node returns `PUBLICATION_ARTIFACT_IDENTITY_MISMATCH`; assert Work blocks after one failure and no new DAG revision is generated.
- [ ] Add equivalent change-request identity mismatch coverage.
- [ ] Add the minimal safe delivery identity/protocol codes to `NON_RETRYABLE_EXECUTOR_FAILURES`.
- [ ] Run runtime failure tests and verify GREEN.

### Task 3: Full validation and live recovery

**Files:** none unless a TDD regression requires a fix.

- [ ] Run delivery, publication, change-request, pthread lifecycle, runtime and planner regression suites.
- [ ] Run `npm run check`.
- [ ] Deploy local Hub.
- [ ] Resume/replan WorkItem `d161e282-b627-4d33-ae03-c1f37b568dd5` only after the code fix is deployed; verify prepared publication is reused, push/change-request proceeds, and no new repeated `PUBLICATION_ARTIFACT_IDENTITY_MISMATCH` revisions appear.
- [ ] Do not commit or push unless explicitly requested.
