# WorkItem Result-first Admin Detail Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reorganize the WorkItem Admin detail page into a result-first task status page while preserving all existing audit/debug information behind progressive disclosure.

**Architecture:** Keep the existing Work/DAG runtime and `/admin/api/work-items/:id` contract unchanged. Rework only `src/expert-admin-ui.ts` rendering so the first screen is driven by structured `WorkDetail` fields (`attempts`, `workspaceChangeSummary`, `verification`, `gate`, `changeRequest`, `dag`) and move internal fields into collapsible technical/audit sections.

**Tech Stack:** TypeScript, Fastify-served inline Admin HTML/JS, Node test runner.

**Spec:** `docs/superpowers/specs/2026-12-07-workitem-result-first-admin-design.md`

## Global Constraints

- Do not modify Dynamic DAG, Planner, Scheduler, Completion Gate semantics, WorkItem lifecycle, or DB schema.
- Do not parse Agent free-form result text to derive the primary UI state.
- Preserve all current audit/debug capabilities and existing DOM hooks used by tests/admin actions.
- Keep ExpertTask detail responsibilities separate from WorkItem summary responsibilities.
- Existing Admin review/resume/reconcile/cancel behavior must continue to work.

## Review Focus

- Completed Work with no code changes: summary must not invent file counts or an MR/PR.
- Auto-routed Work where `requestedExpertId` is null: primary summary must use actual attempt Expert/Deployment when available.
- Blocked Work: blocker and recovery actions must remain visible even when the normal result summary is compact.
- Waiting-review Work: human review controls must still appear only when no Reviewer Expert is active and current revision is not already accepted.
- Legacy/non-DAG Work: primary summary must render safely without assuming `dag`, `workspaceChangeSummary`, or modern evidence fields exist.

---

### Task 1: Result-first page structure and primary summary

**Files:**
- Modify: `src/expert-admin-ui.ts`
- Test: `tests/expert-platform-admin-e2e.test.ts`

**Interfaces:**
- Consumes: existing `WorkDetail` fields from `/admin/api/work-items/:id`.
- Produces: DOM regions `workPrimarySummary`, `workResultSummary`, `workFlowSummary`, `workGateDetails`, `workTechnicalDetails`; helper renderers that consume the existing Work detail object only.

- [ ] **Step 1: Write failing Admin HTML assertions**

Add assertions requiring the new result-first DOM regions, technical details disclosure, and removal of the old always-visible `工作项详情` heading from the primary layout while retaining legacy audit DOM IDs.

- [ ] **Step 2: Run the focused Admin e2e test and verify RED**

Run: `source "$HOME/.nvm/nvm.sh" && nvm use 24 >/dev/null && node --import tsx --test tests/expert-platform-admin-e2e.test.ts`

Expected: FAIL because the new result-first regions do not exist yet.

- [ ] **Step 3: Implement the primary layout and render helpers**

In `src/expert-admin-ui.ts`:

- Replace the always-visible raw detail grid with primary status/result/flow regions.
- Add compact actual execution identity using latest/active `attempts` before falling back to requested IDs.
- Render repository friendly display from workspace URL basename when available, then repositoryId fallback.
- Render `workspaceChangeSummary` file count/diff stats and a bounded file list without parsing Agent text.
- Render compact verification chips from structured evidence/results.
- Keep MR/PR in the primary result area through existing `renderChangeRequest` behavior.
- Move the raw internal work fields into `workTechnicalDetails`.
- Keep all existing advanced DOM IDs intact.

- [ ] **Step 4: Run focused Admin e2e and verify GREEN**

Run the focused Admin e2e test above.

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/expert-admin-ui.ts tests/expert-platform-admin-e2e.test.ts docs/superpowers/specs/2026-12-07-workitem-result-first-admin-design.md docs/superpowers/plans/2026-12-07-workitem-result-first-admin.md
git commit -m "feat(admin): simplify work item details"
```

### Task 2: State-aware actions, compact gate, and human-readable flow

**Files:**
- Modify: `src/expert-admin-ui.ts`
- Test: `tests/expert-platform-admin-e2e.test.ts`

**Interfaces:**
- Consumes: Task 1 result-first DOM regions and existing `workStatusMessage`, `gate`, `attempts`, `dag`, `reviews`, `publication`, `changeRequest`.
- Produces: state-aware top actions, compact Completion Gate disclosure, structured execution flow summary, nested advanced execution/DAG/audit disclosures.

- [ ] **Step 1: Write failing assertions for state-aware/progressive-disclosure behavior**

Add assertions for dedicated action region/state renderer, compact gate details, execution/audit subgroup disclosures, and preservation of manual review controls.

- [ ] **Step 2: Run focused Admin e2e and verify RED**

Run: `source "$HOME/.nvm/nvm.sh" && nvm use 24 >/dev/null && node --import tsx --test tests/expert-platform-admin-e2e.test.ts`

Expected: FAIL because state-aware rendering helpers/disclosures are absent.

- [ ] **Step 3: Implement state-aware actions and progressive disclosure**

- Hide irrelevant top actions by status instead of merely disabling all of them.
- Completed/failed/cancelled: show Back/Refresh and MR/PR link when present; hide Resume/Reconcile/Cancel.
- Running/queued/rework: show Cancel only where meaningful.
- Blocked: show blocker plus Reconcile/Resume/Cancel.
- Waiting review: retain human Review panel condition and keep review controls out of the top action bar.
- Make Gate compact when ready; when not ready, surface missing requirements first.
- Generate an execution flow summary only from structured Attempt/DAG/verification/review/publication/change-request state.
- Split advanced content into execution details, Dynamic DAG, and audit/diagnostic sub-disclosures.

- [ ] **Step 4: Run focused Admin e2e and verify GREEN**

Run the focused Admin e2e test.

Expected: PASS.

- [ ] **Step 5: Run complete project verification**

Run: `source "$HOME/.nvm/nvm.sh" && nvm use 24 >/dev/null && npm run check`

Expected: exit 0; formatting, lint, build, and all tests pass.

- [ ] **Step 6: Commit**

```bash
git add src/expert-admin-ui.ts tests/expert-platform-admin-e2e.test.ts
git commit -m "feat(admin): add work progress summary"
```

### Task 3: Real WorkItem acceptance

**Files:**
- No production code expected unless acceptance exposes a defect; any defect fix returns to RED→GREEN first.

**Interfaces:**
- Consumes: completed OTA CRC WorkItem `bb9d6ee4-ff23-4db8-bef4-2808a56f8789` and deployed Admin UI.
- Produces: verified first-screen behavior against a real multi-rework Dynamic DAG WorkItem.

- [ ] **Step 1: Deploy locally**

Run: `./deploy-local-wsl2.sh`

Expected: Hub healthy after deployment.

- [ ] **Step 2: Open the real WorkItem and verify the acceptance criteria**

Verify without expanding technical details that the page shows:

- completed
- actual OTA Expert / OTA deployment
- otalib repository
- `review-fix-verify@v1`
- 1 changed file, +67 / -18, `src/ota_security.c`
- Build / Unit Test / Integration Test / Review passed
- PR #1 link
- 3 attempts / 2 review reworks

Verify `r37`, full workspace subject hash, Review Task UUID, DAG revision internals are not in the primary first-screen summary.

- [ ] **Step 3: Verify advanced disclosures still expose old diagnostic data**

Expand technical/advanced sections and confirm Work IDs/revisions, Gate evidence, Attempts, Workspace, DAG, proposals, decisions and events remain available.

- [ ] **Step 4: Record final verification**

Run focused Admin e2e once more after deployment and record the acceptance result in the execution ledger.
