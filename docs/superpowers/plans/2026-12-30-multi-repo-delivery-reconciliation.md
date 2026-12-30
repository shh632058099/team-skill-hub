# Multi-repo Delivery Reconciliation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep GitLab MR reconciliation, source Issue delivery, and Admin's current delivery view aligned with the frozen batch that is eligible to deliver.

**Architecture:** Enforce strict GitLab identity checks only for frozen multi-repo delivery, and leave single-repo behavior intact. Resolve the current attempt and its eligible batch once in the backend; reuse that projection for non-terminal Issue writeback and Admin instead of letting either infer a batch from historical MRs.

**Tech Stack:** TypeScript, Node.js test runner, SQLite stores, existing Admin inline JavaScript.

**Spec:** `docs/superpowers/specs/multi-repo.md`, §§4.2, 4.2.2–4.2.4, 7.3–7.4.

## Global Constraints

- A unique MR must match the configured project, source branch, target branch, SHA, and batch marker. An ambiguous result or a closed/merged MR requires reconciliation; do not automatically reopen or create a replacement.
- Issue writeback must use all and only the eligible batch's verified MR URLs. Historical batches remain available for diagnosis, not for delivery or as a fallback for a new attempt.
- Preserve existing single-repository behavior, frozen records, and user-edited MR description text. Do not retroactively trust an unmarked MR for a frozen batch.
- Admin reports backend state; it neither changes eligibility nor introduces an action that bypasses the gates.
- No real GitLab write, deployment, staging, or commit. The prior live acceptance is not rerun as part of this change.

## Review Focus

- POST was accepted but its response was lost; retry must reconcile before another POST (Task 1).
- GitLab returns multiple candidates, missing identity data, or an old unmarked MR; none counts as the unique match (Task 1).
- A previous attempt has all descriptions synced while the active rework has no frozen batch; neither the Issue nor the current Admin summary may show those old URLs as current (Tasks 2–3).
- The attempt changes during an asynchronous Issue lookup; check current batch eligibility again before posting a comment (Task 2).
- A current batch has one created MR but another member blocked; show partial progress and the recorded blocker, not a completed batch (Task 3).

### Task 1: Strict GitLab MR reconciliation for frozen batches

**Files:** `src/expert-platform/git-change-request-provider.ts`, `src/expert-platform/gitlab-change-request-executor.ts`, `src/expert-platform/workspace-delivery-description.ts`; tests `tests/expert-platform-git-change-request-provider.test.ts`, `tests/expert-platform-gitlab-change-request-executor.test.ts`.

**Interfaces:** Preserve `GitLabChangeRequestProvider.create(input: CreateChangeRequestInput): Promise<ChangeRequestResult>`. Supply an optional frozen batch identity from the Hub executor for strict mode. Share the strict match result between create-conflict and unknown-outcome reconciliation; distinguish `matched`, `absent`, and `blocked` so only `absent` permits retrying a create.

- [ ] Add mocked GitLab tests asserting exact same-project/branch/SHA/batch match reuses the remote MR, multiple candidates and marker mismatches do not succeed, and closed/merged candidates produce no reopen or repeat POST. Cover lost response followed by reconciliation, and successful POST without complete identity requiring an exact detail readback. Keep the existing legacy no-marker conflict test.
- [ ] Run `node --import tsx --test tests/expert-platform-git-change-request-provider.test.ts tests/expert-platform-gitlab-change-request-executor.test.ts` and confirm new regressions fail for the intended reasons.
- [ ] Bind strict mode to the claimed work item, attempt and frozen member. Put the deterministic batch marker into the initial GitLab request so it is present even if the response is lost; preserve the marker when updating managed description content. Read back incomplete API responses and fail closed on unknown or ambiguous outcomes. Do not rewrite the persisted original request or implicitly adopt old unmarked MRs.
- [ ] Rerun the two test files and the existing multi-repo closure tests; require zero failures.

### Task 2: Restrict source Issue writeback to the eligible attempt

**Files:** `src/expert-platform/work-orchestrator.ts`, `src/expert-platform/gitlab-issue-lifecycle-sync.ts`, `src/expert-platform/workspace-delivery-coordinator.ts`; test `tests/gitlab-issue-application.test.ts`.

**Interfaces:** Add an explicit optional `WorkDetail.deliveryBatch` read projection, with `null` for a multi-repo attempt awaiting a current batch. A positive projection identifies `batchId`, `workAttemptId`, `subjectRevision`, the expected repositories, current publication/MR state, and persisted description/Issue status and errors. Historical MRs remain available separately. Resolve eligibility from the current attempt (or an explicitly valid read-only continuation), not the latest historical batch with an MR.

- [ ] Add tests where A's description is ready but B's is missing, a new rework attempt lacks a batch, the attempt changes during a lookup, and the current batch becomes fully ready. Assert no create in the first three cases and one comment with only the current batch's URLs in the last. Verify a terminal multi-repo result never falls back to all historical MR URLs.
- [ ] Run `node --import tsx --test tests/gitlab-issue-application.test.ts tests/workspace-delivery-issue-comment-race.test.ts` and confirm the new regressions fail on the current implementation.
- [ ] Use the shared current delivery projection for eligibility and verified member URLs. Recheck eligibility immediately before issuing a new POST and before using the result to advance work. Keep the existing marker reconciliation and claimant fencing. Keep the legacy result path for non-batch work.
- [ ] Rerun both files with zero failures; verify the local lifecycle fixture still reaches completion.

### Task 3: Align Admin WorkItem delivery display and restore retry affordance

**Files:** `src/expert-admin-ui.ts`; tests `tests/admin-ui-inline-scripts.test.ts`, `tests/expert-platform-admin-e2e.test.ts`.

**Interfaces:** Consume the `WorkDetail.deliveryBatch` projection from Task 2 without duplicating eligibility logic in the browser. Keep the legacy render path for work without that projection.

- [ ] Add a projection/UI regression for current batch absent with historical MRs, and for a partial current batch with a missing MR and an Issue error. Also assert `partially_restored` is labeled and permits preview/confirmed retry while `expired` and `manual_review_required` do not permit apply.
- [ ] Run `node --import tsx --test tests/admin-ui-inline-scripts.test.ts tests/expert-platform-admin-e2e.test.ts` and confirm the new cases fail before changes.
- [ ] In WorkItem details show current batch members and the MR, description and Issue statuses. Display recorded blockers next to the corresponding stage. Keep historical links visibly separate from the current summary. Use existing chips, links, and layout. Allow retry of a partial recovery through the existing confirmed restore flow; keep backend authorization and conflicts authoritative.
- [ ] Rerun the Admin tests, then run `node --import tsx --test --test-concurrency=1 'tests/**/*.test.ts'`, `./node_modules/.bin/tsc -p tsconfig.json --noEmit`, `./node_modules/.bin/tsc -p tsconfig.worker.json --noEmit`, and `git diff --check`. Report skips and whether browser/real-system validation ran.
