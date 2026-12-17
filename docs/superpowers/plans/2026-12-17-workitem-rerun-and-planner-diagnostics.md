# WorkItem Rerun & Planner Diagnostics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a safe same-WorkItem Rerun operation for Dynamic DAG planning and preserve actionable Planner output diagnostics.

**Architecture:** Reuse the existing durable DAG replan request queue and manual replan path. Mark explicit `rerun@<stateRevision>:` requests, scope planner retry budgets to the latest rerun, expose a revision-checked Admin endpoint/UI action, and persist bounded sanitized Planner output diagnostics without storing full model responses.

**Tech Stack:** TypeScript, Node.js 24, SQLite, Fastify, existing Admin UI, node:test.

**Spec:** `docs/superpowers/specs/2026-12-17-workitem-rerun-and-planner-diagnostics-design.md`

## Global Constraints

- Preserve the existing Dynamic DAG Planner / Validator / Scheduler / Executor separation.
- Preserve all historical WorkItem, DAG, Attempt, Fact, Evidence, Artifact, and Event records.
- Do not change provider/model/proxy configuration or GitLab Issue webhook behavior.
- Do not rerun terminal `completed`, `cancelled`, or `failed` WorkItems in this version.
- Do not persist full Planner prompts or unbounded raw model output.
- Keep all unrelated pre-existing working-tree changes untouched and unstaged.

## Review Focus

- A stale `expectedRevision` or active orchestration lease must reject Rerun without creating a request.
- A pending manual replan or rerun must not be duplicated.
- `running` and `external_outcome_unknown` node executions must prevent unsafe Rerun.
- A new rerun must reset only the current planning retry budget while preserving previous failure history.
- Malformed, oversized, or credential-like Planner output must produce bounded, sanitized diagnostics.

---

### Task 1: Planner output failure diagnostics

**Files:**

- Modify: `src/expert-platform/work-dag-planners.ts`
- Modify: `src/expert-platform/work-dag-engine.ts`
- Modify: `src/expert-platform/work-orchestration-store.ts`
- Test: `tests/work-dag-planners.test.ts`
- Test: `tests/work-dag-runtime.test.ts`

**Interfaces:**

- Produces: typed Planner output error metadata `{ stage, outputDigest, outputPreview }` while preserving `PLANNER_OUTPUT_INVALID` as the stable error code.
- Produces: optional diagnostics accepted by the existing Planner failure persistence method.

- [x] Write tests proving JSON parse, strict graph shape, and graph validation failures report distinct stages and bounded sanitized previews.
- [x] Run the focused tests and confirm they fail for the missing diagnostic metadata.
- [x] Add a typed Planner output error with SHA-256 digest and a maximum 500-byte sanitized preview.
- [x] Persist only the bounded diagnostic fields in `dag.planner_failed` event details and `planner.failure_detail` fact; retain existing error code and fact.
- [x] Run focused Planner/runtime diagnostic tests.

### Task 2: Durable same-WorkItem Rerun request and budget scope

**Files:**

- Modify: `src/expert-platform/work-orchestration-store.ts`
- Modify: `src/expert-platform/work-dag-runtime-service.ts`
- Test: `tests/work-dag-runtime.test.ts`
- Test: `tests/work-orchestration-store.test.ts`

**Interfaces:**

- Produces: `WorkDagRuntime.requestRerun(workItemId, principalId, scope, expectedRevision, reason?, now?)`.
- Uses: existing `requestDagReplan` durable request queue and `reconcileManualReplanRequest` processing path.

- [x] Test allowed blocked WorkItems with no active attempt and expected revision; Admin E2E covers queued pre-DAG rerun.
- [x] Test rejection for stale revision, active attempt, active lease, pending request, and in-flight/unknown external outcome; terminal/legacy guards are enforced by the runtime/store contract.
- [x] Test rerun request appends `work.rerun_requested` and preserves prior Planner decisions and history.
- [x] Test planner attempt budget starts fresh after a rerun marker but still counts all attempts within the current rerun cycle.
- [x] Implement the request validation and durable event/request creation using the existing replan queue, with transactional race checks.
- [x] Implement per-rerun planner budget scoping without changing non-rerun replan behavior.
- [x] Run focused runtime/store tests.

### Task 3: Admin Rerun API

**Files:**

- Modify: `src/server.ts`
- Test: `tests/expert-platform-admin-e2e.test.ts`

**Interfaces:**

- API: `POST /admin/api/work-items/:id/rerun` with `{ expectedRevision: number, reason?: string }`.
- Uses: `runtime.dagRuntime.requestRerun(...)` followed by `reconcileUntilBoundary(...)`.

- [x] Test authorized Rerun, same WorkItem identity, audit event, and stale-revision conflict.
- [x] Implement the endpoint with the existing Admin authorization and error mapping conventions.
- [x] Run the focused Admin E2E test.

### Task 4: Admin WorkItem detail UI

**Files:**

- Modify: `src/expert-admin-ui.ts`
- Test: `tests/expert-platform-admin-e2e.test.ts` or existing Admin UI structure tests

**Interfaces:**

- Consumes: WorkItem `status`, `stateRevision`, `orchestrationEngine`, `activeWorkAttemptId`, and existing event timeline.
- Uses: `POST /admin/api/work-items/:id/rerun`.

- [x] Test Admin page exposes the Rerun action; UI eligibility limits it to blocked WorkItems or queued WorkItems before the first DAG revision, with no active attempt.
- [x] Implement confirmation, expected-revision submission, refresh, and visible action feedback; API flow is covered by Admin E2E.
- [x] Add a distinct Rerun action without changing Resume semantics.
- [x] Run the focused UI/Admin tests.

### Task 5: Final verification and review

**Files:**

- Review only the scoped diff; do not stage unrelated pre-existing modifications.

- [x] Run focused tests for Planner, runtime, store, Admin API, and UI.
- [x] Run `npm run build` and `npm run format:check`.
- [x] Run the full test suite: 1,254 passed, 0 failed.
- [x] Review the scoped diff for authorization, concurrency, data-retention, and side-effect safety.
- [x] Did not deploy, push, or modify production WorkItems.
