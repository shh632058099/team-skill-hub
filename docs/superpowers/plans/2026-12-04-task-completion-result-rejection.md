# Task Completion Result Rejection Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prevent a completed Dynamic DAG Agent task from being endlessly re-executed when Hub result validation rejects its completion payload, while making WorkspaceChangeSummary canonicalization self-consistent.

**Architecture:** Use one locale-independent path comparator for WorkspaceChangeSummary production and validation. Treat completion as a separate delivery phase: transient CompleteTask RPC failures retry the same result without rerunning the executor; deterministic Hub validation failures terminally fail the claimed task with the Hub reason code. gRPC exposes only safe uppercase reason codes as structured metadata.

**Tech Stack:** TypeScript, Node.js test runner, gRPC, SQLite, Git.

**Spec:** `docs/superpowers/specs/2026-11-24-dynamic-runtime-dag-work-orchestration-design.md`

## Global Constraints

- Preserve Dynamic DAG planner/review/repair semantics; this fix is below the DAG planning layer.
- Keep workspace contents after deterministic completion rejection so diagnostics and repair evidence remain inspectable.
- Never use locale-sensitive ordering in persisted/digested protocol data.
- Do not turn arbitrary server error text into Worker-visible structured reason codes; only safe uppercase codes are exposed.
- Do not rerun the Agent merely because completion delivery transiently failed within the same valid claim.

## Review Focus

- Mixed-case paths such as `REVIEW.md` plus `examples/basic.c` round-trip through compute + normalize.
- CompleteTask `UNAVAILABLE` retries completion but invokes the executor only once.
- CompleteTask deterministic `FAILED_PRECONDITION` with a safe reason code terminally fails the task rather than leaving it running for lease reclaim.
- `STALE_ATTEMPT` must not overwrite a newer task claim.
- Unknown/private server details must remain absent from structured Worker logs.

---

### Task 1: Canonical WorkspaceChangeSummary ordering

**Files:**
- Modify: `src/expert-platform/workspace-change-summary.ts`
- Modify: `tests/expert-platform-workspace-change-summary.test.ts`

- [ ] Add mixed-case/untracked-path round-trip test using `normalizeWorkspaceChangeSummary(await computeWorkspaceChangeSummary(...))`.
- [ ] Run test and confirm current `localeCompare` versus default-sort mismatch fails with `INVALID_WORKSPACE_CHANGE_SUMMARY`.
- [ ] Introduce one code-unit lexical comparator and use it for production ordering and normalization ordering checks.
- [ ] Run workspace summary and publication tests.

### Task 2: Completion delivery failure handling

**Files:**
- Modify: `src/expert-platform/remote-worker.ts`
- Modify: `tests/expert-platform-worker-loop.test.ts`

- [ ] Add test where CompleteTask returns transient `UNAVAILABLE` twice then succeeds; executor must run once and completion must be retried.
- [ ] Add test where CompleteTask returns deterministic `FAILED_PRECONDITION` with `INVALID_WORKSPACE_CHANGE_SUMMARY`; failTask must terminalize the same claim with that reason.
- [ ] Add stale-claim test ensuring `STALE_ATTEMPT` is not converted into failTask on a newer claim.
- [ ] Implement bounded completion retry and deterministic rejection handling without changing executor retry semantics.
- [ ] Run Worker loop tests.

### Task 3: Structured Hub error reason propagation

**Files:**
- Modify: `src/expert-platform/grpc-transport.ts`
- Modify: smallest existing gRPC/E2E test covering worker RPC failures.

- [ ] Add test proving a safe uppercase Hub completion validation error is returned in `x-expert-error-code` metadata.
- [ ] Keep human hints limited to the existing allowlisted hints.
- [ ] Run gRPC/MCP E2E tests and Worker runtime log-safety tests.

### Task 4: Full validation and live recovery

**Files:** none unless a discovered regression requires a TDD fix.

- [ ] Run targeted WorkspaceChangeSummary, Worker, gRPC, Dynamic DAG tests.
- [ ] Run `npm run check`.
- [ ] Rebuild/redeploy Hub and package/install current Worker runtime.
- [ ] Restart `thread-claue-01`, observe the stuck WorkItem, and verify the repair task reaches a terminal state without another `execution.completed -> lease_expired` cycle.
