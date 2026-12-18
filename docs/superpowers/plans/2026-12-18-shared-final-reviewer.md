# Shared Final Reviewer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add one shared, Deployment-pinned automatic final Reviewer for WorkItems while retaining human fallback and existing workflow overrides.

**Architecture:** Persist a singleton shared Reviewer policy in WorkOrchestrationStore. Extend ExpertDispatchService to resolve an exact Deployment through existing authorization and snapshot logic. Reuse the existing final-review task and decision lifecycle in both Legacy Orchestrator and Dynamic DAG Review Adapter. Expose configuration through Admin API and UI.

**Tech Stack:** TypeScript, Node test runner, SQLite, Fastify, existing Expert Dispatch / Task / Work Orchestration.

**Spec:** `docs/superpowers/specs/2026-12-18-shared-final-reviewer-design.md`

## Global Constraints

- Work directly on the user-requested `master`; do not create a branch or worktree.
- Do not overwrite, delete, or stage pre-existing untracked files.
- Reuse existing Expert Deployment, Execution Config, Docker Runtime, MCP, Worker, and Task infrastructure.
- Keep Workflow `reviewerExpertId` behavior compatible and higher priority than the shared default.
- Never fail open: unavailable, invalid, failed, or stale Reviewer results cannot approve a WorkItem.
- Reviewer execution must be read-only and bound to the current subject revision.
- No deployment, service restart, or push unless separately requested.

## Review Focus

- A configured Deployment may be inactive, writable, inaccessible to a WorkItem principal, or not contain its repository.
- Concurrent reconciliation may race and create duplicate Reviewer Tasks.
- Legacy and Dynamic DAG paths may diverge in how they create and reconcile final review.
- Rework must invalidate previous Evidence and require fresh verification/review for the new subject revision.
- Malformed or stale Reviewer output must block rather than satisfy the completion gate.

---

### Task 1: Shared Reviewer configuration persistence and validation

**Files:**

- Modify: `src/expert-platform/work-orchestration-store.ts`
- Test: `tests/work-orchestration-store.test.ts`

**Interfaces:**

- Produce `SharedReviewerConfig` with `enabled`, `deploymentId`, `maxReworkAttempts`, and `fallback: "human"`.
- Produce `getSharedReviewerConfig()` and `putSharedReviewerConfig(input)`.

- [x] Write tests for default disabled configuration, valid persistence/reload, invalid IDs, and bounded maxReworkAttempts.
- [x] Run the targeted tests and confirm they fail because the API is missing.
- [x] Add singleton SQLite persistence and strict validation.
- [x] Run the targeted tests and confirm they pass.

### Task 2: Deployment-pinned Expert Dispatch

**Files:**

- Modify: `src/expert-platform/expert-dispatch-service.ts`
- Test: `tests/expert-dispatch-service.test.ts` (or the existing dispatch test file discovered in the repository)

**Interfaces:**

- Add `resolveForDeployment(input, deploymentId): ResolvedDispatch`.
- It must derive the Expert ID from the selected Deployment and delegate to existing resolver logic with `deploymentId` pinned.

- [x] Add tests for exact Deployment selection, inactive/unknown Deployment, principal denial, repository denial, and read-only Runtime Profile enforcement.
- [x] Run targeted tests and confirm failure.
- [x] Implement the explicit Deployment resolver without duplicating the existing snapshot/MCP logic.
- [x] Run targeted tests and confirm pass.

### Task 3: Shared Reviewer selection and Legacy Orchestrator lifecycle

**Files:**

- Modify: `src/expert-platform/work-orchestrator.ts`
- Modify: `src/expert-platform/work-orchestration-store.ts` only if audit metadata requires it
- Test: `tests/work-orchestrator.test.ts`

**Interfaces:**

- Resolve reviewer selection as Workflow override first, otherwise enabled shared config.
- Dispatch Reviewer Task with idempotency key containing WorkItem, Attempt, and subject revision.
- Include original request, requirements, code subject, and current verification Evidence in the Reviewer prompt.
- Parse structured result `{decision, summary, findings, requirementCoverage}`; decisions remain `accepted` or `rework`.

- [x] Add tests for global Reviewer fallback, exact deployment pinning, read-only execution, subject-revision idempotency, accepted, rework, malformed result, task failure, and blocked fallback.
- [x] Run targeted tests and confirm expected failures.
- [x] Implement shared selection and adapt existing final-review dispatch/reconciliation.
- [x] Enforce shared maxReworkAttempts in addition to Workflow limits.
- [x] Run targeted tests and confirm pass.

### Task 4: Dynamic DAG final-review integration

**Files:**

- Modify: `src/expert-platform/work-dag-expert-adapters.ts`
- Test: `tests/work-dag-expert-adapters.test.ts`, `tests/work-dag-runtime.test.ts`

**Interfaces:**

- Reuse the same shared config and Deployment-pinned dispatch selection when the final Dynamic DAG Review Adapter has no Workflow override.
- Keep DAG-internal review semantics distinct from unrelated planner/verification nodes.

- [x] Add tests for shared Reviewer fallback, read-only binding, stale subject rejection, and disabled-human fallback.
- [x] Run targeted tests and confirm failures.
- [x] Implement shared Reviewer integration without creating a second dispatcher.
- [x] Run targeted tests and confirm pass.

### Task 5: Admin API and UI

**Files:**

- Modify: `src/server.ts`
- Modify: `src/expert-admin-ui.ts`
- Test: existing Admin API/server tests and UI contract tests

**Interfaces:**

- `GET /admin/api/shared-reviewer`
- `PUT /admin/api/shared-reviewer` with `{enabled, deploymentId, maxReworkAttempts}`.
- Admin UI lists available Deployments and displays the shared Reviewer settings.

- [x] Add API tests for auth, validation, inactive Deployment, and writable Runtime Profile rejection.
- [x] Add UI contract tests for the Reviewer settings view and save flow.
- [x] Run targeted tests and confirm failures.
- [x] Implement API and UI using existing Admin patterns.
- [x] Run targeted tests and confirm pass.

### Task 6: End-to-end lifecycle and regression verification

**Files:**

- Modify/add only tests and fixes required by the preceding tasks.

- [x] Add an end-to-end test covering automatic review accepted → completed.
- [x] Add an end-to-end test covering rework → new attempt and enforce the shared rework limit.
- [x] Add an end-to-end test covering invalid Reviewer output → blocked/manual fallback in Legacy orchestration.
- [x] Verify Human Review remains when global Reviewer is disabled through existing regression coverage.
- [x] Run all relevant tests, then the repository full check/test command (1,341 tests passed).
- [x] Review the complete diff and confirm pre-existing untracked files remain untouched.
