# GitLab Issues Tracker Adapter Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Integrate GitLab CE 11.11.8 Issues with SkillHub so a labeled Issue creates or updates one WorkItem and SkillHub publishes execution outcomes back to that Issue.

**Architecture:** Add a version-compatible GitLab Issue webhook receiver and durable inbox, normalize Issue events through the existing `WorkSourceAdapter` / `WorkSourceIngestion` path, and publish lifecycle results through a GitLab REST API client plus idempotent outbox. Keep WorkOrchestrator authoritative and keep GitLab credentials outside Worker execution.

**Tech Stack:** TypeScript, Fastify 5, Node.js 24, existing SQLite persistence, existing WorkSourceIngestion / WorkOrchestrator, GitLab REST API v4 compatible with CE 11.11.8.

**Spec:** `docs/superpowers/specs/2026-12-16-gitlab-issues-tracker-adapter-design.md`

## Global Constraints

- Target GitLab Community Edition 11.11.8; verify webhook payloads and REST API request/response shapes against that exact version.
- Use `X-Gitlab-Token` and `X-Gitlab-Event`; do not require modern webhook UUID, idempotency, HMAC-signature, or Work Items features.
- An Issue is a request; an MR is a delivery artifact. One WorkItem may link multiple MRs.
- Reuse `WorkSourceAdapter`, `WorkSourceIngestion`, `WorkOrchestrator`, and existing MR publication models; do not create a parallel task lifecycle.
- One GitLab instance + project + global Issue ID maps to one WorkItem.
- Only Hub-side project mapping may select principal, Expert, policy, and Resource Group. Never trust these values from webhook payloads.
- Preserve user-owned labels and Issue content. Mutate only the reserved `skillhub-*` label namespace and add Notes.
- GitLab REST API token remains in Hub-side `GITLAB_TOKEN` and never enters Worker/Expert environments. Worker retains only existing repository Git transport credentials for branch push.
- Existing unrelated working-tree files must not be staged, modified, or committed.
- Do not modify existing unit/integration tests to make failures pass without user approval; add separate tests for this feature.

## Review Focus

- GitLab 11.11.8 payloads omit newer headers/fields; test historical payload fixtures and reject only genuinely malformed requests.
- Duplicate or out-of-order Issue Hook deliveries must not create duplicate WorkItems, attempts, Notes, or regress source observations.
- Project path rename and equal Issue IDs across instances/projects must not corrupt source identity or API addressing.
- Label updates must preserve every user-owned label under concurrent user edits; re-read and reconcile on conflict/retry.
- Issue closure or trigger-label removal during active execution must reconcile through WorkOrchestrator and fence/stop active execution safely.

---

## File Structure

- Create `src/expert-platform/gitlab-issue-types.ts`: validated GitLab 11.11.8 Issue Hook / Issue API types and project mapping types.
- Create `src/expert-platform/gitlab-issue-adapter.ts`: pure normalization and WorkSourceAdapter implementation.
- Create `src/expert-platform/gitlab-issue-api.ts`: authenticated REST API v4 client for Issue read, Notes, and label updates.
- Create `src/expert-platform/gitlab-issue-inbox.ts`: durable webhook inbox repository and event processing coordination.
- Create `src/expert-platform/gitlab-issue-publisher.ts`: lifecycle Note/label publisher with idempotency.
- Modify `src/storage/database.ts` and `src/expert-platform/work-orchestration-store.ts` only for the minimal durable inbox/outbox schema and source identity lookup required by this feature; use existing migration conventions.
- Modify `src/server.ts` to register the dedicated Issue Hook route and enqueue validated events.
- Modify `src/application.ts` only for service wiring/health/config visibility if needed.
- Add focused tests under `tests/gitlab-issue-*.test.ts`; do not rewrite existing MCP, MR, or webhook tests.
- Add a small acceptance command or documented manual procedure for the live 11.11.8 sandbox after unit/integration tests pass.

## Task 1: Historical GitLab 11.11.8 Contract Fixtures and Pure Normalization

**Files:**

- Create: `src/expert-platform/gitlab-issue-types.ts`
- Create: `src/expert-platform/gitlab-issue-adapter.ts`
- Test: `tests/gitlab-issue-adapter.test.ts`
- Test fixtures: `tests/fixtures/gitlab-11.11.8/issue-hook-opened.json`, `issue-hook-updated.json`, `issue-hook-closed.json`

**Interfaces:**

- Produces `GitLabIssueHookPayload`, `GitLabIssueProjectMapping`, `GitLabIssueAdapterContext`, `GitLabIssueAdapterInput`.
- Produces `GitLabIssueAdapter implements WorkSourceAdapter<GitLabIssueAdapterInput, GitLabIssueAdapterInput, GitLabIssueAdapterContext>` with `normalizeSubmission()` and `normalizeSignal()`.
- Canonical identity: `sourceType = "gitlab_issue"`; `sourceScope = normalized instance origin + "/" + numeric project ID`; `sourceRef = String(object_attributes.id)`; `sourceUrl = object_attributes.url/web_url` selected from the actual 11.11.8 payload contract.

- [ ] **Step 1: Capture actual 11.11.8 webhook fixtures**

Use the target GitLab 11.11.8 instance to capture Issue Hook payloads for open, edit/label update, close, and reopen. Redact user data and secrets; commit only synthetic/minimized fixtures preserving exact field names and shapes. If the instance is not yet available, create provisional fixtures from the exact tagged 11.11.8 source and mark live confirmation as a blocking acceptance check.

- [ ] **Step 2: Write failing normalizer tests**

Cover identity, open/closed state, exact trigger label matching, optional fields, malformed/missing required IDs, project path rename stability, and same numeric Issue ID across different instances/projects.

- [ ] **Step 3: Implement payload types and pure normalizers**

`normalizeSubmission(input, context, now)` returns the normalized WorkSource submission using only the Hub-side project mapping for actor/expert/policy/resource group. `normalizeSignal(work, input, context, now)` verifies the stored source identity and returns an active/terminal observation with a deterministic fingerprint.

- [ ] **Step 4: Run focused tests**

Run: `node --import tsx --test tests/gitlab-issue-adapter.test.ts`
Expected: PASS; existing `tests/work-source-adapter.test.ts` and `tests/mcp-work-adapter.test.ts` remain untouched.

- [ ] **Step 5: Commit Task 1**

Commit only the new types, adapter, fixtures, and focused test.

## Task 2: Durable Inbox, Webhook Authentication, and Ordered Event Processing

**Files:**

- Create: `src/expert-platform/gitlab-issue-inbox.ts`
- Modify: `src/storage/database.ts`
- Modify: `src/expert-platform/work-orchestration-store.ts` (only if repository conventions require store-owned persistence)
- Modify: `src/server.ts`
- Test: `tests/gitlab-issue-inbox.test.ts`
- Test: `tests/gitlab-issue-webhook.test.ts`

**Interfaces:**

- `GitLabIssueInbox.enqueue(event, receivedAt): InboxEnqueueResult`
- `GitLabIssueInbox.claimNext(now): InboxEvent | null`
- `GitLabIssueInbox.markSucceeded(eventId, now): void`
- `GitLabIssueInbox.markRetryable(eventId, error, retryAt, now): void`
- `GitLabIssueInbox.markFailed(eventId, error, now): void`
- `POST /api/integrations/gitlab/issues/webhook` accepts GitLab Issue Hook requests and performs no expert execution inline.

- [ ] **Step 1: Write failing persistence/idempotency tests**

Test unique event fingerprint, duplicate enqueue, process state transitions, retry count, retry schedule, and recovery of an event left processing after restart.

- [ ] **Step 2: Implement inbox schema and repository methods**

Use the repository's existing SQLite migration/initialization conventions. Fingerprint instance + project ID + global Issue ID + action + updated_at + normalized relevant payload. Never persist secrets.

- [ ] **Step 3: Write failing webhook route tests**

Test missing secret configuration, invalid `X-Gitlab-Token`, wrong event header, malformed JSON/shape, oversized body, valid 11.11.8 Issue Hook, duplicate delivery, and fast acknowledgement after durable enqueue.

- [ ] **Step 4: Implement dedicated Fastify route**

Use constant-time token comparison, strict payload limits, schema validation, and durable enqueue. Do not alter the existing `/webhooks/git` route semantics.

- [ ] **Step 5: Implement retryable event processor**

Claim events safely; fetch current Issue before applying non-terminal observations; compare source timestamps/fingerprints to prevent stale event regression. Classify 429/5xx/timeouts as retryable and authorization/validation errors as terminal configuration failures.

- [ ] **Step 6: Run focused tests and commit Task 2**

Run: `node --import tsx --test tests/gitlab-issue-inbox.test.ts tests/gitlab-issue-webhook.test.ts`
Expected: PASS, including restart recovery and duplicate delivery cases.

## Task 3: Source Identity Lookup, Project Mapping, and WorkSourceIngestion Integration

**Files:**

- Modify: `src/expert-platform/work-orchestration-store.ts` (add exact source identity lookup using existing indexed fields where possible)
- Modify: `src/expert-platform/work-source-adapter.ts` only if a provider-neutral lookup seam is demonstrably needed; prefer keeping generic ingestion stable.
- Create: `src/expert-platform/gitlab-issue-ingestion.ts`
- Test: `tests/gitlab-issue-ingestion.test.ts`

**Interfaces:**

- `findWorkBySourceIdentity(identity, actor): WorkItemRecord | null` (or the store's established result wrapper).
- `GitLabIssueIngestion.handleEligibleIssue(issue, mapping, context, now): WorkDetail`.
- `GitLabIssueIngestion.handleSourceUpdate(existingWork, issue, mapping, context, now): WorkDetail`.

- [ ] **Step 1: Write failing source lookup tests**

Test exact sourceType/sourceScope/sourceRef match, cross-instance isolation, authorization/scope isolation, and missing match.

- [ ] **Step 2: Implement source identity lookup**

Use existing source identity columns/indexes. Add an index only if the current schema/query plan requires it. Do not add a second identity registry.

- [ ] **Step 3: Write failing ingestion lifecycle tests**

Test first eligible Issue creates one WorkItem, duplicate events reuse it, subsequent updates call `WorkSourceIngestion.update`, ineligible Issues create nothing, and mapping/service-principal values cannot be overridden by payload fields.

- [ ] **Step 4: Implement GitLab Issue ingestion coordinator**

Resolve the Hub-side project mapping, configured service principal/scope, expert, policy, and resource group. For a new eligible Issue call `WorkSourceIngestion.submit`; for an existing Issue call `WorkSourceIngestion.update`. Do not submit again when identity already exists.

- [ ] **Step 5: Implement trigger-label removal and terminal reconciliation tests**

Verify label removal before submission prevents creation; label removal/Issue closure for an active WorkItem produces the configured source signal and delegates cancellation/reconciliation to WorkOrchestrator without directly mutating WorkItem status.

- [ ] **Step 6: Run focused tests and commit Task 3**

Run: `node --import tsx --test tests/gitlab-issue-ingestion.test.ts tests/work-source-adapter.test.ts`
Expected: PASS; existing source adapter tests unchanged.

## Task 4: GitLab 11.11.8 REST API Client and Idempotent Publisher

**Files:**

- Create: `src/expert-platform/gitlab-issue-api.ts`
- Create: `src/expert-platform/gitlab-issue-publisher.ts`
- Create or extend: durable publisher outbox implementation in `src/expert-platform/gitlab-issue-inbox.ts` or a focused outbox module if separation is warranted.
- Test: `tests/gitlab-issue-api.test.ts`
- Test: `tests/gitlab-issue-publisher.test.ts`

**Interfaces:**

- `GitLabIssueApi.getIssue(projectId, issueIid): Promise<GitLabIssue>`
- `GitLabIssueApi.createNote(projectId, issueIid, body): Promise<GitLabIssueNote>`
- `GitLabIssueApi.updateLabels(projectId, issueIid, labels): Promise<GitLabIssue>`
- `GitLabIssuePublisher.publishStarted(work, attempt): Promise<void>`
- `GitLabIssuePublisher.publishStatus(work, status): Promise<void>`
- `GitLabIssuePublisher.publishResult(work, result): Promise<void>`

- [ ] **Step 1: Verify historical API contract against 11.11.8**

Confirm Issue GET, Notes POST, and Issue PUT label semantics from the exact 11.11.8 tagged docs/source and live sandbox. Record sanitized request/response fixtures. Do not infer compatibility from current GitLab docs.

- [ ] **Step 2: Write failing REST client tests**

Cover URL encoding for numeric project IDs, authentication header, timeout, 401/403/404, 429/5xx, malformed response, and exact 11.11.8 payload fields.

- [ ] **Step 3: Implement minimal REST client**

Use the existing HTTP/fetch conventions. Restrict base URL to configured allowlisted GitLab origin; never fetch arbitrary webhook URLs.

- [ ] **Step 4: Write failing publisher tests**

Test Note idempotency marker, duplicate retry reconciliation, all lifecycle labels, preservation of user labels, multiple MR links, and no automatic Issue closure.

- [ ] **Step 5: Implement publisher and outbox**

Publish Notes and labels from durable outbox records. Before retrying a Note with unknown outcome, inspect existing Notes for the stable SkillHub marker. For labels, re-read current labels and preserve non-`skillhub-*` values before updating the full label set.

- [ ] **Step 6: Run focused tests and commit Task 4**

Run: `node --import tsx --test tests/gitlab-issue-api.test.ts tests/gitlab-issue-publisher.test.ts`
Expected: PASS with no duplicate Notes after simulated response loss.

## Task 5: Application Wiring, Configuration, and Operational Visibility

**Files:**

- Modify: `src/application.ts`
- Modify: `src/server.ts`
- Modify: existing config/env example and deployment docs identified during implementation.
- Test: `tests/gitlab-issue-application.test.ts`

**Interfaces:**

- Application composition constructs inbox, adapter, ingestion coordinator, API client, and publisher from Hub-side configuration.
- Project mapping schema includes GitLab origin/project ID, trigger label, service principal/scope, Expert, workflow/policy, and Resource Group/Repository Set. All Issue and MR REST calls use Hub `GITLAB_TOKEN`; webhook verification uses the distinct `GITLAB_ISSUE_WEBHOOK_TOKEN`.

- [ ] **Step 1: Write failing application wiring tests**

Test missing/invalid mapping, multiple project mappings, secret redaction, health/config visibility without exposing credential values, and disabled integration behavior.

- [ ] **Step 2: Implement configuration validation and service wiring**

Follow existing Admin/execution configuration patterns. Keep v1 configuration small; do not build a generic integration marketplace or large Admin UI.

- [ ] **Step 3: Add inbox/outbox operational visibility**

Expose received/ignored/processing/succeeded/retrying/failed event state and last publisher error through the existing Admin observability pattern, with safe retry action only if existing authorization supports it.

- [ ] **Step 4: Run focused tests and commit Task 5**

Run: `node --import tsx --test tests/gitlab-issue-application.test.ts`
Expected: PASS; no secrets appear in API responses or logs.

## Task 6: Live GitLab CE 11.11.8 End-to-End Acceptance

**Files:**

- Create: `docs/superpowers/plans/fixtures/gitlab-11.11.8-acceptance.md` or the repository's established integration test documentation location.
- Create: `src/cli/gitlab-issue-sandbox-acceptance.ts` only if an automated acceptance CLI fits existing sandbox command conventions.
- Test: `tests/gitlab-issue-e2e.test.ts` using mocked API only for deterministic CI; live acceptance remains a separate environment test.

**Interfaces:**

- Acceptance uses a dedicated sandbox GitLab project and a dedicated integration credential; never target production projects by default.

- [ ] **Step 1: Prepare isolated GitLab 11.11.8 sandbox project**

Confirm the exact CE version, configure Issue Hook URL/token, create the SkillHub labels, and configure one test project mapping.

- [ ] **Step 2: Run live webhook/API compatibility checks**

Create, edit, label, close, and reopen test Issues; capture sanitized webhook/API fixtures and compare with unit-test fixtures.

- [ ] **Step 3: Run full lifecycle acceptance**

Add `skillhub-run`; verify exactly one WorkItem, expected Expert/DAG execution, progress/status publishing, final report, and one or more MR links. Repeat webhook deliveries and edit Issue during execution to verify idempotency and revision reconciliation.

- [ ] **Step 4: Verify failure and security cases**

Test invalid token, revoked API token, API timeout, duplicate webhook, stale webhook, label removal, Issue closure during active execution, and restart recovery.

- [ ] **Step 5: Run regression suite**

Run: `npm run check`
Expected: format, lint, TypeScript build, and all tests pass. Existing MCP, GitLab MR, and knowledge-publishing behavior remains unchanged.

- [ ] **Step 6: Commit acceptance docs and final implementation**

Commit only the feature files and acceptance documentation. Do not stage unrelated pre-existing untracked files.

## Task 8: Move GitLab Merge Request REST Operations to Hub

**Trigger:** The existing `worker-daemon.ts` claims Change Request operations and constructs `GitLabChangeRequestProvider` with Worker repository credentials. This contradicts the design requirement that GitLab REST API credentials remain in Hub and prevents Issue/MR APIs from sharing one Hub token.

**Architecture:** Keep `WorkChangeRequestStore` as the durable idempotent queue and keep `WorkOrchestrator`/Dynamic DAG authoritative. Hub claims and executes GitLab Change Request records using `GITLAB_TOKEN` and the configured `GITLAB_ISSUE_INSTANCE_URL`; Worker claim RPCs must no longer return GitLab records. GitHub Change Requests remain Worker-executed. Worker still pushes the Git branch using its existing repository Git credential; that is Git transport, not an API call.

**Files:**

- Modify: `src/expert-platform/work-change-request-store.ts` (Hub claim lease with claimant fencing; Worker claim excludes GitLab targets).
- Create: `src/expert-platform/gitlab-change-request-executor.ts` (Hub-side bounded `runOnce`, origin allowlist, `GITLAB_TOKEN`, durable completion).
- Modify: `src/expert-platform/git-change-request-provider.ts` (construct GitLab provider with explicit Hub token; preserve GitHub Worker credential resolution).
- Modify: `src/server.ts` (start/stop Hub executor timer alongside existing Work runtime; no token in worker RPC payload).
- Modify: `src/expert-platform/grpc-transport.ts` (bind completion leases to the authenticated Worker claimant; do not serialize a new secret/token field).
- Modify: `src/expert-platform/worker-daemon.ts` (defensively reject GitLab MR API work even if a legacy claim is returned).
- Modify: `src/expert-platform/gitlab-issue-config.ts`, `docker-compose.yml`, `examples/deployment/gitlab.env.example`, and `docs/deployment/deployment-guide.zh-CN.md` (one Hub `GITLAB_TOKEN` for Issue and MR REST APIs).
- Update: `docs/integrations/gitlab-issues-11.11.8-acceptance.md` with the new Hub/Worker boundary and remaining live-test gap.
- Test: `tests/expert-platform-work-change-request-store.test.ts` and `tests/gitlab-issue-application.test.ts`.
- Test: `tests/expert-platform-git-change-request-provider.test.ts`.
- Test: `tests/expert-platform-gitlab-change-request-executor.test.ts`.
- Test: `tests/expert-platform-worker-daemon.test.ts` and relevant gRPC transport tests.

**Interfaces:**

- `WorkChangeRequestStore.claimForHubGitLab(instanceOrigin, claimantId, now?, leaseMs?)` claims only pending GitLab requests whose parsed origin exactly matches the configured Hub GitLab origin; returns the existing durable request fields and a claimant-bound fencing lease.
- `WorkChangeRequestStore.claim(workerId, ...)` claims only Worker-supported non-GitLab Change Requests (currently GitHub); completion validates both owning worker and claimant identity.
- `GitLabChangeRequestExecutor.runOnce(): Promise<boolean>` claims one eligible GitLab request, calls the GitLab MR provider with Hub `GITLAB_TOKEN`, and completes through the same store lease.
- GitLab MR provider rejects repository origins other than the configured `GITLAB_ISSUE_INSTANCE_URL`; it never reads a Worker credential grant or `process.env` token by reference.

- [x] **Step 1: Add failing store lease tests**

Verify Worker claim skips GitLab but still claims GitHub; Hub claim selects only GitLab URLs on the configured origin across owner workers; Hub and Worker claims cannot race the same row; expired leases become outcome-unknown; stale/cancelled claims cannot complete; API token/secret fields are absent from the claim.

- [x] **Step 2: Implement claimant-aware Hub/Worker claims**

Keep `ownerWorkerId` as the Work publication owner and add a separate `claimantId` to the internal lease. Persist `operation_claimed_worker_id` as the actual claimant. Do not add credentials to the record or claim. Preserve existing fencing and cancellation behavior.

- [x] **Step 3: Add failing Hub executor/provider tests**

Verify Hub `GITLAB_TOKEN` is sent only as `PRIVATE-TOKEN`, GitLab API requests are restricted to the configured origin, missing token and mismatched origin fail closed, retries preserve existing idempotency, and GitHub requests remain Worker-executed.

- [x] **Step 4: Implement Hub GitLab MR executor**

Create the Hub executor around the existing provider and durable store. It must claim one request at a time, never log or serialize the token, use the configured GitLab instance origin, and complete with the same fencing lease. Reuse existing `ChangeRequestProvider` identity/head/base validation.

- [x] **Step 5: Wire Hub polling and Worker partitioning**

Start a guarded, unref'ed Hub timer only when GitLab Issue integration is configured; stop it on Fastify close. Worker RPC claims must only expose GitHub Change Requests. Preserve Worker Git branch push and GitHub PR creation behavior.

- [x] **Step 6: Run focused tests and full regression**

Run: `node --import tsx --test tests/expert-platform-work-change-request-store.test.ts tests/expert-platform-git-change-request-provider.test.ts tests/expert-platform-gitlab-change-request-executor.test.ts tests/expert-platform-worker-daemon.test.ts`.
Expected: PASS; then `npm run check` passes format, lint, build, and all tests.

- [x] **Step 7: Review and hand off Task 8 files**

Completed a read-only self-review because no independent subagent dispatch is available. No Critical or Important code findings remain. Keep all changes uncommitted and do not push/deploy until the user explicitly requests it; preserve unrelated modified/untracked workspace files.

## Execution Notes

- Each task is independently reviewable; run the focused test before moving to the next task.
- Keep commits small and task-scoped.
- If implementation reveals that a generic WorkOrchestrator change is needed, stop and document the generic gap before changing core lifecycle semantics.
- The design spec is intentionally not committed unless the user separately asks for it; the implementation plan is also kept uncommitted by default.

## Task 7: Idempotent Source Updates After Terminal Work

**Trigger:** Live GitLab CE 11.11.8 testing showed that the adapter's own terminal status-label update generates another Issue Hook. The second terminal observation reached `claimWorkForOrchestration` after the WorkItem had already become terminal and failed with `WORK_ALREADY_TERMINAL`.

**Scope:** Fix the provider-neutral `WorkSourceIngestion.update` boundary and the `WorkOrchestrator.reconcileSourceObservation` pre-claim guard; do not change WorkOrchestrator terminal-state transitions. Preserve source identity validation and auditability: record a new source observation for an already-terminal WorkItem, mark it `noop`, and return current WorkDetail without acquiring a claim or mutating terminal Work. Also handle the race where Work becomes terminal between the initial read and orchestration claim. Existing observation fingerprints remain deduplicated.

**Files:**

- Modify: `src/expert-platform/work-source-adapter.ts`
- Test: `tests/work-source-adapter.test.ts`
- Update: `docs/integrations/gitlab-issues-11.11.8-acceptance.md`

**Acceptance:** A new active or terminal source observation after completed/failed/cancelled Work is recorded once as `noop`; the WorkItem remains terminal; replay is idempotent; no `WORK_ALREADY_TERMINAL` escapes to the Inbox processor. Do not change WorkOrchestrator terminal transitions or reopen semantics in this task.

## 2026-12-20 Live Full-Flow Attempt

- The Hub had been deployed without updating its separately installed Worker. Because the current checkout changes `execution-activity.ts` and `expert-worker.proto`, the Worker runtime was versioned as 0.1.10, packaged, installed at `/opt/team-skill-hub-worker/current`, and only the GitLab E2E instance `gitlab-prod-ota` was restarted. No active tasks existed before restart. `gitlab-prod-ota-01` then reconnected and completed Agent executions.
- GitLab Issue #17 created one WorkItem (`eced01ac-0175-4017-8bd7-2a888cca5bd7`). Agent, build and unit-test nodes passed; Reviewer requested a documentation correction. The subsequent Planner proposal was rejected with `PLAN_PARALLEL_WRITE_CONFLICT`, so no publication or MR was created; WorkItem became blocked.
- A second fresh GitLab Issue #18 created one WorkItem (`573c14ae-4199-4a80-b8b9-6873035285ec`). Agent execution succeeded on Worker `gitlab-prod-ota-01`, but its `new_information` Planner proposal was rejected with `PLAN_INVALID_SUBJECT_BINDING`: two downstream workspace nodes proposed different subject digests from the actual successful Agent subject. Build/test/review/publication did not execute; no MR was created.
- Both Issues show `skillhub-blocked`; no issue was merged or closed. This is not a successful full-flow acceptance. The runtime rejects unsafe/stale Planner graphs as designed; investigate the Planner subject-binding and parallel-write proposal failures before claiming GitLab Issue → WorkItem → verification → review → MR acceptance. Existing issue #14/MR !8 is historical success, not evidence for the current 0.1.10 Worker run.
- Worker packaging caveat fixed for this deployment: npm 11 inherited a CLI `allow-scripts` environment policy and rejected the temp project. The packager now removes only that inherited policy in its explicitly `--ignore-scripts` child install; the Worker package carries a project-scoped allowlist for transitive `protobufjs`. No dependency install scripts were run.
- No code fix for the Planner failures, no MR merge, no commit or push was performed.

## 2026-12-20 Full-Flow Acceptance After Planner Recovery Deployment

- Deployed the current Hub checkout after the review-rework Agent invariant was added; Worker Runtime 0.1.10 remained installed and `gitlab-prod-ota` was online. Hub readiness was HTTP 200 with 3/3 repositories healthy.
- Fresh GitLab Issue #21 (`[E2E full-flow] Document incremental CRC-32 API semantics`) created one WorkItem `d00dafab-3dd9-428e-bed6-dda58ca33a91`, with no unresolved RequirementSnapshot clauses.
- Live Planner repair was exercised: the first output failed strict graph validation, one repair call returned an accepted graph, and durable `dag.planner_recovered` recorded `failureCodes=["PLANNER_OUTPUT_GRAPH_VALIDATION"]` and planner version `...+repair-1`.
- Worker `gitlab-prod-ota-01` executed Agent, Build, CTest and Reviewer tasks successfully. The accepted Review was bound to the changed workspace subject. Publication was prepared and pushed; GitLab MR !10 was created targeting `main`, left open and unmerged. GitLab Issue #21 has `skillhub-completed` and remains open (no automatic issue closure configured).
- Durable WorkItem status is `completed`; build and unit_test Evidence both passed. Hub returned healthy and Worker remained running. All queued/running tasks were drained.
- Earlier Issues #17/#18 and #19/#20 remain blocked as recorded in their own attempt notes; they are historical failed attempts and were not rewritten. No branch was merged, and no code commit/push was performed by this validation session.
- Issue #20 root cause: Planner accepted a Review-only graph for `review_rework`, so a new WorkAttempt had no Agent Task/workspace-change summary; publication correctly rejected it as `PUBLICATION_SOURCE_STALE`. The common validator now requires a fresh Agent node for review-rework plans (mutating for code-change workflows); regression coverage and Issue #21 post-fix full flow passed.
