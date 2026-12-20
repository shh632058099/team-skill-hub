# GitLab Merge Request Merged Wait Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a Dynamic DAG Wait node complete only after the exact GitLab Merge Request created for the current WorkItem attempt and repository is authoritatively reported as merged.

**Architecture:** Extend the existing typed `DagWaitCondition` model with `change_request_merged`. Resolve the target only from persisted publication/change-request records belonging to the current WorkItem, current WorkAttempt and exact DAG resource; use the active WorkAttempt when present, otherwise the latest succeeded WorkAttempt (review acceptance clears `activeWorkAttemptId` before publication/MR nodes execute). Never accept an MR URL/IID supplied by the Planner or an external callback. Reuse the configured GitLab origin/token and existing `GitLabChangeRequestProvider` for a read-only status request. The existing Wait store, expiry, escalation and reconciliation remain authoritative.

**Tech Stack:** TypeScript, Node.js test runner, existing GitLab REST provider, SQLite WorkChangeRequestStore / WorkDagWait.

**Spec:** `docs/superpowers/specs/2026-12-18-dsh-studio-capability-adoption-design.md` §6.6 and §10; existing typed-waits plan `docs/superpowers/plans/2026-12-19-dsh-typed-waits-implementation.md`.

## Global Constraints

- Dynamic DAG remains the only WorkItem orchestration authority.
- A typed provider wait can resolve only from an authoritative provider read; model output and external callback payloads cannot satisfy it.
- Bind the MR to the same WorkItem, current WorkAttempt and repository resource; use the active attempt when present, otherwise the latest succeeded attempt. Stale or ambiguous records fail closed.
- Send the GitLab token only to the configured GitLab origin and validate the returned MR identity and URL.
- A closed but unmerged MR remains unresolved; the existing deadline escalates instead of inferring success or retrying a mutation.
- Provider read failures remain unknown; they never become merged.
- Preserve external-callback wait compatibility and existing retry/lease/fencing semantics.
- No new WorkItem state machine, no new database table, no commit, push or deployment.

## Review Focus

- An MR from an older WorkAttempt must never satisfy the current Wait.
- A different repository's MR must never satisfy the Wait.
- Zero or multiple matching MR records must fail closed, not pick the first.
- Closed-unmerged, deleted, unauthorized, timed-out or malformed provider responses must never satisfy the Wait.
- External callback signals must remain unable to satisfy this typed condition.

## Task 1: Authoritative GitLab MR status reader

**Files:**

- Modify: `src/expert-platform/git-change-request-provider.ts`
- Modify: `src/expert-platform/gitlab-change-request-executor.ts`
- Test: existing GitLab change-request provider/executor tests

**Interfaces:**

- Export `GitLabMergeRequestStatus = { state: string; mergedAt: string | null }`.
- `GitLabChangeRequestProvider.getStatus(externalId: string): Promise<GitLabMergeRequestStatus>` returns a validated status for one exact MR.
- `GitLabChangeRequestExecutor.getStatus(record: WorkChangeRequestRecord): Promise<GitLabMergeRequestStatus>` accepts only a persisted GitLab record, validates configured origin/repository identity and delegates to the provider.
- Read requests have a bounded timeout; non-2xx, malformed or mismatched responses are errors, never a merged result.

- [x] RED: test exact MR identity, merged/open/closed states, wrong IID/URL/project, 401/403, 404, timeout and malformed responses.
- [x] Observe the expected failures.
- [x] GREEN: add a read-only status operation without changing MR creation behavior.
- [x] Run focused provider/executor tests.

## Task 2: Typed DAG condition and graph binding

**Files:**

- Modify: `src/expert-platform/work-dag.ts`
- Test: `tests/work-dag-typed-waits.test.ts`

**Interfaces:**

- Add `{ kind: "change_request_merged" }` to `DagWaitCondition` and `dagWaitConditionForNode` for capability `change_request_merged`.
- Graph validation requires a direct predecessor `change_request:create` node on the same repository resource and the same non-empty subject; the wait node is non-mutating.
- The condition contains no caller-selected MR URL, IID, provider or repository identity; runtime derives them from the persisted current-attempt record.

- [x] RED: test valid same-resource predecessor, missing predecessor, wrong resource, mutating wait and cycle rejection.
- [x] Observe the expected failures.
- [x] GREEN: add strict condition parsing and graph binding validation.
- [x] Run typed-wait graph tests.

## Task 3: Runtime observation and reconciliation

**Files:**

- Modify: `src/expert-platform/work-dag-delivery-adapters.ts` (share exact current-publication/change-request identity resolution)
- Modify: `src/expert-platform/work-dag-control-adapters.ts`
- Modify: `src/server.ts`
- Modify: `src/mcp.ts` only for the standalone runtime factory
- Test: `tests/work-dag-typed-waits.test.ts`, GitLab change-request executor tests and relevant Work DAG runtime tests

**Interfaces:**

- `WaitDagAdapter` receives `WorkPublicationStore`, `WorkChangeRequestStore` and an optional trusted status-reader callback.
- Export `currentChangeRequestForContext(store, publications, requests, context): WorkChangeRequestRecord | null` from `work-dag-delivery-adapters.ts`. It resolves the current publication for the exact wait-node resource/subject and current DAG revision; it requires the publication's WorkAttempt to equal the active attempt when present, otherwise the latest succeeded attempt. It loads by publication ID and applies the existing repository/commit/credential identity checks. Reuse it in both `ChangeRequestDagAdapter.reconcile` and `WaitDagAdapter`.
- `createControlDagAdapters` accepts the publication/change-request stores and `readChangeRequestStatus(record): Promise<GitLabMergeRequestStatus>` callback.
- Graph validation requires a direct predecessor `change_request:create` node with the same repository resource and non-empty subject. No MR IID or URL is supplied by the Planner.
- Reconciliation polls at most once per Wait every 30 seconds per process. Only a validated `state === "merged"` with `mergedAt !== null` resolves the condition; open/closed-unmerged and provider errors remain waiting until the existing deadline escalates. A process restart permits one immediate fresh read.
- Successful resolution records the exact `changeRequestId`, external IID and merged timestamp as safe proof. External `signalDagWait` remains rejected for typed waits.

- [x] RED: test current-attempt/resource/subject binding, missing or ambiguous publication linkage, missing provider, merged resolution, closed-unmerged pending state, provider failure pending state, poll throttling, immediate re-read after process restart and external-signal rejection.
- [x] Observe the expected failures.
- [x] GREEN: wire the status reader into both production and standalone runtime adapter construction; keep polling bounded and read-only.
- [x] Run focused Wait, provider and Work DAG runtime tests.

## Task 4: Regression and reconciliation

- [x] Run repository Prettier, ESLint, TypeScript and the full Node test suite (1,445 passed, 0 failed, 0 skipped).
- [x] Review no change to MR creation, WorkItem lifecycle, external callback compatibility, or existing typed wait semantics; the active-attempt lifecycle edge was resolved against the actual WorkItem/WorkAttempt model.
- [x] Update the umbrella adoption plan and progress ledger with exact implemented/deferred boundaries.
- [x] Do not commit, push or deploy.

## Completion evidence (2026-12-19)

- Focused GitLab provider/executor and typed-wait regression: 54 passed, 0 failed.
- Full repository Node test suite: 1,445 passed, 0 failed, 0 skipped.
- TypeScript `tsc --noEmit -p tsconfig.json`: passed.
- Repository Prettier check: passed.
- Repository ESLint: 0 errors, 707 warnings.
- No GitLab live API mutation or live merge was performed; status reads were covered with deterministic provider mocks.
- Read-only status requests use the configured Hub GitLab origin/token, a bounded timeout and `redirect: "error"` to prevent credential forwarding.
- Runtime binds to the active WorkAttempt when present, otherwise the latest succeeded WorkAttempt. Code inspection showed review acceptance clears `activeWorkAttemptId` before publication/MR nodes run; the latest-succeeded fallback is required to preserve exact current-attempt identity without rejecting the valid post-review path.
- No commit, push or deployment was performed.

- Follow-on provider wait: `docs/superpowers/plans/2026-12-19-dsh-gitlab-pipeline-wait-implementation.md` adds authoritative GitLab pipeline success observation bound to the current pushed publication and WorkAttempt.
