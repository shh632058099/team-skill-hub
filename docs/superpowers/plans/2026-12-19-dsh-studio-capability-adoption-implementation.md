# DSH Studio Capability Adoption — Implementation Plan

Spec: docs/superpowers/specs/2026-12-18-dsh-studio-capability-adoption-design.md

Scope authorization: the user explicitly requested implementation of all subsequent phases after the P0.1 handoff track; this umbrella plan therefore includes P0.2 and the authorized P1/P2 runtime tracks rather than stopping at the spec's initial P0.1 gate.

Execution mode: Inline Superpowers execution on the existing feat/dsh-semantic-handoff checkout. Preserve all pre-existing dirty files; do not commit, push, deploy, or run external CLI acceptance without explicit authorization.

## Global constraints

- Preserve Team Skill Hub ownership, permissions, deployment selection, execution contracts, evidence, publication and Skill Bundle review boundaries.
- Dynamic DAG remains the generic execution substrate; playbooks are planning templates, not fixed workflow engines.
- No strict handoff marker protocol; semantic handoff must tolerate missing/partial structured output and preserve raw evidence.
- Never turn missing telemetry into a fabricated metric or missing evidence into success.
- Skill mining is preview-first; submission requires explicit destination repository and namespace and remains pending review.
- Keep admin analytics read-only. P3 UI may read these projections but must never become lifecycle authority.
- Use additive database migrations and preserve existing external-callback wait compatibility.

## Task 1: Session lifecycle and unified activity timeline

Implement/verify durable runtime session generations, run-to-session association, and a merged WorkItem/ExpertTask activity timeline with independent cursors.

Interfaces: TaskStore session-generation records feed activity projection; activity projection is consumed by wait_work and get_work.

Verification: node --import tsx --test tests/expert-runtime-session-lifecycle.test.ts tests/work-activity-projection.test.ts tests/expert-platform-work-mcp-e2e.test.ts

Expected: all tests pass; timeline ordering and cursor advancement are deterministic; session generations survive restart.

## Task 2: Progress diagnostics and fair scheduling

Implement/verify task progress classification without automatic retry/lease extension, plus resource-aware ready-node ordering and tenant/deployment-group reconciliation fairness with bounded lookahead.

Interfaces: progress diagnostics consume durable task/work events; scheduler consumes current DAG execution observations; runtime reconciliation preserves the existing attempt budget.

Verification: node --import tsx --test tests/work-progress-diagnostics.test.ts tests/work-dag-scheduler.test.ts tests/work-dag-runtime.test.ts tests/work-dag-runtime-store.test.ts

Expected: all tests pass; unknown progress remains unknown; ready ordering is stable; non-ready reconciliation slots are preserved.

## Task 3: Typed waits and escalation

Implement/verify typed source-state, node-success and approval-recorded waits; retain external callback waits; persist condition metadata; fence expired signals; emit one escalation event; block for review when no explicit failure successor exists.

Interfaces: graph validation produces a typed condition; WorkDagWait persistence stores it; control adapter evaluates durable state; runtime handles terminal wait failure.

Verification: node --import tsx --test tests/work-dag-typed-waits.test.ts tests/work-dag-control-adapters.test.ts

Expected: all tests pass; typed waits cannot be forged by external callbacks; expired waits cannot be revived; cycle validation includes node-success conditions.

## Task 4: Playbooks, semantic handoff and consultation recall

Implement/verify reusable playbook planning templates, tolerant semantic handoff, consultation/recall and expert collaboration without weakening executor/evidence boundaries.

Interfaces: playbook planner feeds generic DAG proposals; handoff/consultation adapters feed planner context and durable timeline events.

Verification: node --import tsx --test tests/work-dag-playbooks.test.ts tests/agent-semantic-handoff.test.ts tests/agent-collaboration-service.test.ts tests/expert-platform-collaboration.test.ts tests/work-dag-planners.test.ts

Expected: all tests pass; fixed roles remain optional templates; handoff does not depend on a mandatory marker; recall results are bounded and permission-scoped.

## Task 5: Evidence-derived Skill candidate mining

Implement/verify deterministic candidate extraction from completed Dynamic DAG WorkItems, strict provenance and applicability checks, owner authorization, preview-first MCP entrypoint, and pending Skill Bundle submission only after explicit repository/namespace selection.

Interfaces: current DAG context + successful source executions + current evidence contracts feed a deterministic candidate; candidate files are passed to existing Skill Bundle preview/submit APIs.

Verification: node --import tsx --test tests/work-skill-mining.test.ts tests/skill-bundle-entrypoints-e2e.test.ts tests/skill-bundle-integration.test.ts tests/expert-platform-work-mcp-e2e.test.ts

Expected: all tests pass; stale, failed, ambiguous or unbound evidence is excluded; repeat candidate generation has a stable submission key; no direct Skill activation occurs.

## Task 6: Runtime analytics projection and admin detail endpoint

Implement/verify read-only analytics from durable WorkItem/DAG records and an authenticated admin detail endpoint. Unknown tokens, cost, context peak and stall duration remain null/explicitly unavailable.

Interfaces: durable WorkItem/DAG observations feed a pure analytics projection; admin route returns only aggregate output and limitations.

Verification: node --import tsx --test tests/work-runtime-analytics.test.ts tests/admin-work-runtime-analytics-e2e.test.ts

Expected: all tests pass; unauthenticated requests are denied; endpoint does not expose raw prompt, stdout or artifact contents.

## Task 7: Full regression, type-check and final review

Run the full repository test suite, TypeScript check and formatting/lint checks; review the entire implementation against the spec and plan; record any deferred items.

Verification: ./node_modules/.bin/prettier --check "src/**/\*.ts" "tests/**/_.ts" "scripts/\**/_.mjs" eslint.config.js package.json tsconfig.json .prettierrc.json; ./node_modules/.bin/eslint "src/**/\*.ts" "tests/**/_.ts"; ./node_modules/.bin/tsc -p tsconfig.json; node --import tsx --test "tests/\**/_.test.ts".

Expected: all required checks pass, or every pre-existing failure is named and scoped; no commit/push/deployment is performed without explicit authorization.

## Implementation status (2026-12-19)

Implemented:

- P0.1 optional semantic handoff: tolerant parsing, bounded fields, no mandatory marker, only completed same-WorkItem/current-DAG/current-subject handoffs are injected; provenance is retained and content is explicitly untrusted.
- P0.2 consultation/recall: separate read-only child ExpertTasks, source execution binding, isolated workspace, collaboration budget/idempotency, durable parent-child links and timeline events.
- P1 runtime: durable session generations and token telemetry; merged WorkItem/ExpertTask timeline; read-only progress diagnosis; resource-aware ready-node scheduling and tenant/deployment group fairness with time-based bounded priority aging; typed durable waits and expiry escalation; scoped versioned playbook/SOP guidance with model-selected DAGs.
- P2: observed-only runtime analytics on the existing admin detail/API; owner-scoped deterministic Skill mining from unique current passing evidence, with exact provenance, preview-first and explicit Bundle submission into administrator review.
- Documentation updated for wait_work composite timeline cursors, progress diagnostics, Skill mining and the shared Bundle import path.

Final verification:

- Prettier check: passed.
- ESLint: 0 errors; 703 warnings remain across the repository.
- TypeScript: tsc -p tsconfig.json passed.
- Full test suite after Workspace Environment Mutation Finished Wait: 1,449 passed, 0 failed, 0 skipped.
- git diff --check: passed.
- Final self-review (independent review subagent unavailable) found and fixed stale-subject handoff reuse, inaccurate WorkItem actor attribution, and non-time-based priority aging; each was covered by RED→GREEN regression tests.

Explicitly deferred / not claimed complete:

- Provider-specific context occupancy and Hub-controlled compaction: Codex/Claude backends can compact automatically on their own, but current CLI adapters do not expose reliable occupancy telemetry or an explicit Hub compaction control. Backend-managed behavior is not inferred as a Hub event; occupancy remains unknown and Hub does not trigger automatic rotation.
- Provider-specific wait families: GitLab `change_request_merged` and `pipeline_succeeded` are implemented with authoritative readers and current-publication/attempt identity binding. `environment_mutation_finished` is implemented and verified against persisted Workspace revision/failure state and a current-DAG mutating Agent execution. GitHub PR and Worker recovery waits remain deferred until their authoritative reader and execution-recovery identity contracts are available.
- P3 UI: the read-only runtime analytics Dashboard, Running Tray, existing WorkItem Agent Workbench, correlated WorkItem activity timeline, global read-only artifact center, and Ctrl/Cmd+K command palette with cross-resource navigation are implemented. See the P3 follow-up below.
- Memory scope boundaries: repository/project/team scopes use trusted retrieval filters; Expert/WorkItem scope is injected only for authenticated worker-mcp-readonly calls using the claim-bound execution capability. No automatic expert/team promotion; reuse remains through authorized Skill/Knowledge repositories and administrator-reviewed Bundle publication.
- Live model/CLI acceptance, deployment, commit and push were not performed.

Working tree remains uncommitted on feat/dsh-semantic-handoff; HEAD remains 516947c. Existing unrelated dirty/untracked files were preserved.

## P2 follow-up implementation (2026-12-19)

- Added explicit Knowledge memory scopes for repository, project, expert, team and WorkItem. Repository/project/team identities are derived from authorized repositories, project configuration and Principal tenant; expert/WorkItem identities require trusted internal execution context. Malformed scope frontmatter fails closed.
- Added strict match/mismatch/unknown applicability evaluation; missing constrained context is unknown and excluded from retrieval. Added deterministic integrity audit for supersedes references/cycles, active superseded targets, declared/missing conflict targets, scope mismatch, applicability unknown/mismatch, expiry and review overdue. Exposed through authenticated read-only `/admin/api/knowledge/integrity-audit`.
- Extended admin runtime analytics with bounded fact/evidence/artifact impact details (100 each), source execution/node references, freshness state, safe reason, total and truncation counts. Raw values and artifact references remain hidden.
- Verified legacy session migration: runtime_session_id and historical Runs backfill to generation 1; reopen is idempotent.
- Final P2 combined verification before intervention analytics: Prettier passed; ESLint 0 errors / 704 warnings; TypeScript passed; full test suite 1,422 passed / 0 failed / 0 skipped; git diff --check passed.
- Remaining Spec work after P1 intervention analytics and GitLab MR merge wait: reliable context occupancy and explicit Hub-controlled compaction remain unavailable (Codex/Claude can backend-auto-compact without Hub telemetry/control); P3 Admin pages are implemented in the follow-up below; GitHub PR and Worker recovery waits remain deferred pending authoritative/recovery contracts.

## P1 follow-up: Human Intervention and Autonomous Completion Analytics

- Implemented durable actor attribution on `work_events`: actor kind/id/source, intervention kind and stable reference. Trusted write paths cover Admin browser-session human review/rerun/resume/cancel, approvals when the caller supplies a trusted actor, requirement updates, verified evidence, feedback rework and manual unknown-outcome resolution. MCP Principal identity alone and Admin API-key/development access remain `unknown`; Agent reviewer paths are explicitly `agent`; external wait/source signals are `external`. Background paths without trustworthy actor identity remain `unknown`.
- Legacy review, approval, replan, resume/cancel, requirement update, verified evidence and feedback-rework candidates are migrated as `unknown`; old approvals are backfilled idempotently. Unknown attribution is never silently counted as autonomous.
- Activity projection exposes actor and intervention metadata. Per-WorkItem runtime analytics use full-history SQL counts and at most 100 safe detail rows.
- Added authenticated read-only `GET /admin/api/work-runtime-analytics` with completed/autonomous/human-assisted/unknown counts, partial-attribution counts, autonomous rate, attribution coverage, classification coverage and intervention breakdowns.
- Metric semantics: human-assisted if any known human intervention exists; otherwise unknown if any intervention is unattributed; otherwise autonomous. Autonomous rate = autonomous / (autonomous + human-assisted); unknown-only completions are excluded. Attribution coverage (fully attributed / all completed) is distinct from classification coverage (autonomous + human-assisted / all completed). Agent/system/external interventions do not imply human assistance.
- Focused regression: 171 passed, 0 failed. Full repository regression: 1,429 passed, 0 failed, 0 skipped. Prettier passed; ESLint reported 0 errors / 706 warnings; TypeScript passed; `git diff --check` passed.
- Superpowers diff review inspected the intervention migration, trusted actor write paths, SQL aggregation and typed-wait interactions. No lifecycle/authorization behavior was intentionally changed.
- P2 trusted execution follow-up: reused the existing claim-generated `shc_` capability (root DAG Agent claims already receive it; it is tenant/run/worker/fencing/lease-bound) to derive Expert/WorkItem scopes only for `worker-mcp-readonly` MCP requests. Scope is propagated through search/discovery/project recommendations and enforced on source listings/direct document loads; invalid/missing/expired tokens and non-worker principals fail closed. Admin governance inventory remains complete. No new token table or migration.
- Knowledge integrity audit now distinguishes unavailable Expert/WorkItem scope context (unknown) from a proven mismatch; this prevents false mismatch findings when auditing Work/Expert-scoped documents without an active execution context.
- Latest combined verification after this follow-up: 1,431 passed / 0 failed / 0 skipped; Prettier passed; ESLint 0 errors / 706 warnings; TypeScript passed; `git diff --check` passed.
- No commit, push, deployment or live CLI acceptance was performed.

## P1 follow-up: GitLab Merge Request Merged Wait (2026-12-19)

- Added provider-specific `change_request_merged` typed Wait. Graph validation requires one direct `change_request:create` predecessor with the same repository resource and non-empty subject; the Wait is non-mutating and participates in ordinary cycle validation.
- Hub-side status reads use the configured GitLab origin/token, exact repository/IID/MR URL validation, a bounded timeout and redirect rejection. No Planner-supplied MR URL/IID or Worker/MCP caller credential is accepted.
- Current publication/change-request identity resolution is shared between `ChangeRequestDagAdapter.reconcile` and `WaitDagAdapter`. It binds to the active WorkAttempt when present, otherwise the latest succeeded WorkAttempt because review acceptance clears the active pointer before publication/MR nodes run; it also checks current DAG revision, resource, subject, repository, commit, credential and publication linkage.
- Polling is bounded to once per Wait per process every 30 seconds; process restart allows an immediate fresh read. Only validated `state=merged` plus valid non-null `merged_at` resolves. Closed-unmerged, missing reader and provider errors remain pending until the existing deadline; external signals cannot satisfy the condition.
- Production server and standalone MCP runtime pass the Hub status reader only when GitLab is configured. No live GitLab mutation, commit, push or deployment.
- Final verification: focused provider/executor + typed-wait tests 54/54; full Node suite 1,445/1,445; TypeScript passed; Prettier passed; ESLint 0 errors / 707 warnings.

## P1 follow-up: GitLab Pipeline Succeeded Wait (2026-12-19)

- Added `pipeline_succeeded` typed Wait, graph-bound to one direct publication push predecessor on the same repository resource and non-empty subject; the wait node is non-mutating.
- Runtime derives one pushed publication for the exact WorkItem, DAG revision, resource, subject and current WorkAttempt (active attempt or latest succeeded attempt). Planner-supplied pipeline IDs, refs, SHAs and project paths are not accepted.
- Hub-side GitLab reader sends a bounded, redirect-rejecting GET to the configured origin, filters by publication SHA and branch, validates returned identity/status fields, and observes the latest pipeline ID. Earlier success cannot satisfy a newer pending/failed pipeline.
- Only latest `status=success` resolves; missing pipeline, other statuses, provider errors or identity mismatch stay pending until the existing deadline. External signals cannot satisfy typed waits. Proof records publication, attempt, pipeline ID, SHA and ref.
- Server and standalone MCP runtime use the configured GitLab status executor. No live GitLab mutation, commit, push or deployment.
- Focused provider/executor + typed-wait tests: 24/24; full repository regression: 1,447 passed, 0 failed, 0 skipped. TypeScript passed; repository Prettier passed; ESLint on the changed control adapter: 0 errors / 2 existing warnings; `git diff --check` passed. No commit, push or deployment.

## P1 follow-up: Workspace Environment Mutation Finished Wait (complete)

- Added `environment_mutation_finished:<nodeId>` typed Wait, restricted to a non-mutating Wait and a same-resource/same-subject mutating Agent node in the current DAG revision.
- Runtime uses the target Agent's persisted start-environment revision and execution start time, then reads the current WorkItem/Attempt/resource Workspace. A strictly newer completed revision resolves; a durable mutation failure observed after the target execution began resolves as a failed Wait. The existing store rejects external signals for typed conditions.
- Regression coverage verifies same-resource/same-subject graph validation, stale prior Agent executions remain pending, unchanged revisions remain pending, a fresh completed mutation resolves, and persisted mutation failure resolves as failed. The typed-wait suite passes 20/20; full suite passes 1,449/1,449; TypeScript and Prettier checks pass; changed-file ESLint has 0 errors (8 existing warnings); `git diff --check` passes. No commit, push or deployment.

## P3 follow-up: Read-only Runtime Analytics Dashboard (complete)

- Added an Admin tab and Dashboard backed by the authenticated `/admin/api/work-runtime-analytics` endpoint. It displays completed/autonomous/human-assisted/unknown counts, autonomous rate, attribution/classification coverage, intervention-kind counts and unavailable token/cost/context metrics without estimating missing values.
- Targeted Admin E2E verifies the page entrypoint, endpoint binding and unknown context metric label. Full Node suite passed 1,449/1,449; TypeScript passed; Prettier passed for changed files and this plan; ESLint reported 0 errors / 1 warning in the Admin UI; `git diff --check` passed. No commit, push or deployment.

## P3 follow-up: Admin studio pages and navigation (complete)

- Running Tray: added an Admin view for queued, running, blocked, waiting-review and rework WorkItems, with timed refresh only while the view is active and direct navigation into the WorkItem Workbench.
- Agent Workbench: verified the existing WorkItem detail view already exposes DAG revisions/executions, node attempts, workspaces, evidence, review/approval decisions, provider contracts, waits, proposals and decision history; the Running Tray links into this lifecycle detail rather than duplicating it.
- Unified activity timeline: added an authenticated, owner-scoped composite-cursor endpoint merging WorkItem and ExpertTask activity with safe correlation metadata, plus lazy-load and load-more controls in the Workbench.
- Artifact center: added an authenticated, bounded, searchable, read-only artifact inventory with WorkItem linkage and pagination. It returns metadata only and does not expose artifact contents.
- Navigation: added a Ctrl/Cmd+K command palette for Admin resources and WorkItem search, with navigation through existing views/routes.
- Admin E2E verifies page entrypoints, activity/artifact authorization and pagination response contracts. TypeScript and Prettier passed; scoped ESLint reported 0 errors / 18 warnings; git diff --check passed. Full Node suite: 1,449 passed, 0 failed, 0 skipped.
- Optional design-draft comparison and requirement assistant: added in the 2026-12-20 follow-up below. Drafts are immutable owner/work-scoped versions; comparison is exact-version and read-only. The initial assistant deliberately uses the existing deterministic resolver rather than an LLM; it surfaces typed candidates and unresolved clauses, persists a CAS-bound proposal, and changes requirements only after explicit apply into a normal immutable RequirementSnapshot.
- No commit, push, deployment or external CLI acceptance was performed.

## P3 Dashboard completion follow-up

- Added authoritative counts for each persisted WorkItem status and cumulative review-rework decisions. The Dashboard shows current queue/rework state and historical rework decisions separately.
- Stall count uses existing read-only current-DAG progress diagnostics for active WorkItems, capped at 100 per active status. The response reports observed/total coverage and truncation; the UI shows a full count only when every active item was diagnosed successfully.
- Admin E2E was observed failing before the operations fields existed, then passed after implementation. Full suite: 1,449 passed, 0 failed, 0 skipped; TypeScript and Prettier passed; ESLint 0 errors / 18 warnings; `git diff --check` passed.

## P3 follow-up: Design Draft Comparison and Requirement Assistant (2026-12-20)

- Added an Admin Workbench panel for versioned design drafts, exact-version line comparison, deterministic typed requirement proposals, unresolved-clause clarification prompts, proposal editing and explicit application.
- Draft edits do not change WorkItem state or requirements. Proposal application is bound to the WorkItem state revision, RequirementSnapshot revision and exact current draft version; stale proposals fail closed. Application preserves source-derived requirements and policy obligations, retains unresolved clauses, and writes through `updateRequirementSnapshot`; the existing Dynamic DAG remains the execution authority.
- Draft/proposal data is stored in additive SQLite tables, access is Admin-only, content/title sizes are bounded and API responses use `no-store`. API-key/development writes remain `unknown` actor attribution; only a validated Admin browser session is attributed as human.
- Assistant boundary: no model call and no fabricated satisfaction/evidence. Suggestions are generated from `resolveWorkIntentDeterministically`, may be edited before applying, and do not trigger direct approval/publication or bypass normal reconciliation.
- Focused store and Admin E2E: 4/4 passed. Full Node suite: 1,452 passed, 0 failed, 0 skipped. TypeScript and repository Prettier passed; changed-file ESLint: 0 errors / 18 warnings (existing warnings); `git diff --check` passed after final verification. No commit, push or deployment.

## P3 follow-up: DAG Cards, Handoff Fallback, and Planner Recovery

- Separated the top-level views: **Work Items** remains the paginated all-status index; **Running Tray** is now a visible, paginated DAG Studio panel that groups active WorkItems and renders their actual accepted DAG nodes as cards in dependency lanes. A WorkItem without an accepted DAG gets an honest planning placeholder.
- Added an authenticated, no-store, bounded Admin card-board API. Cards include latest logical-node execution generation/status, resource/subject, safe summary, untrusted handoff, and durable Wait state/deadline. No drag/drop or card-owned status was introduced; existing WorkItem DAG tables remain the detailed history view.
- Handoff is structured-first. When an Agent omits or malforms the optional marker, a 4-KiB natural-language fallback is attached and passed through the existing bounded ancestor/Planner projections. It is labeled `natural_language_fallback`, remains untrusted context, and never creates Evidence/facts. Full raw TaskRecord result remains unchanged.
- Planner recovery now has one strict proposal attempt and at most one repair call with safe stage/error codes, never the raw rejected graph or secret-bearing output. Stale input, policy drift and running-node supersession are not repaired. If repair fails, deterministic SeedPlanner fallback runs through the same validator/CAS/fences; a named fallback SOP is pinned only when the seed graph passes its typed phase-order contract, otherwise it is recorded as a generic seed fallback. Successful recovery is recorded as `dag.planner_recovered` without injecting a self-staling `planner.failure` fact.
- Review follow-ups addressed: built-in feature-change fallback SOP added; invalid fallback remains fail-closed; Wait cards are visually distinct from running Agent nodes.
- Verification: `npm run check` passed; full suite 1,466 passed, 0 failed, 0 skipped; formatting, lint (0 errors; existing warnings), TypeScript and all tests passed. No source commit or merge was made; the Hub container was redeployed to expose the UI, and any Git push/MR was limited to the separately requested isolated E2E flow.
