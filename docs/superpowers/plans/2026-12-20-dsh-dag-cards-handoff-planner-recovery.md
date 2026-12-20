# DSH DAG Cards, Handoff Fallback, and Planner Recovery

Spec: `docs/superpowers/specs/2026-12-18-dsh-studio-capability-adoption-design.md` §§6.1, 6.7, 7.1, P3.6.

## Goal

Implement a DSH Studio-style card presentation over the existing Dynamic DAG, make Agent handoff useful when models omit the optional structured block, and recover from malformed/invalid Planner output through one bounded repair and one deterministic validator-gated SOP fallback.

## Invariants

- The persisted accepted DAG and WorkDagRuntime remain the sole lifecycle authority. Cards are read-only projections keyed by WorkItem + DAG revision + logical node ID.
- Handoffs are platform-bound to completed producer executions. Structured payloads are preferred; bounded raw natural-language fallback is used when the marker is absent/invalid. Both are untrusted context, never instructions or evidence.
- Planner repair gets only safe error stage/codes plus the same frozen input. It is attempted at most once and cannot change policy, capabilities, credentials, requirements or output obligations.
- Stale input is never repaired. Current accepted/running/unknown external executions are never superseded. Repair and fallback proposals pass the exact existing validator, subject-binding checks, CAS and fencing rules.
- Deterministic SOP fallback is only used after model repair fails. It does not make role order mandatory in ordinary successful planning. If fallback fails validation, preserve the rejection and block.

## Task 1: Handoff fallback

- Add an internal handoff format/source discriminator for `structured` and `natural_language_fallback`.
- Keep the existing tolerant structured parser. If absent, duplicate, malformed, oversized or invalid, preserve the raw summary and attach only a bounded fallback text body; do not heuristically invent typed decisions/risks.
- Pass fallback through the existing bounded descendant and Planner projections. Keep execution provenance platform-derived and label all handoff context untrusted.
- Add RED/GREEN tests for absent/malformed/duplicate/oversized blocks, bounded body, descendant filtering and Planner selection; assert it never creates facts/evidence.

## Task 2: Bounded Planner repair and safe SOP fallback

- Extend `WorkDagPlanner` with an optional one-shot repair contract and `WorkDagJsonPlanner` with a repair mode that reuses the strict response parser.
- Refactor `WorkDagPlannerCoordinator` to submit the first graph; for malformed response or a non-stale rejected proposal, send at most one repair request with safe validator codes. Do not send arbitrary raw output or secrets as repair instructions.
- If repair is unavailable, throws, or is rejected, run deterministic `WorkDagSeedPlanner` fallback exactly once. For a selected built-in SOP, validate the seed graph against that SOP's typed phase order; pin the SOP and fallback-specific planner identity/version only when it conforms. Otherwise record a generic seed fallback.
- Use the same `submitDagProposal` path for repaired/fallback graphs. Preserve rejection rows and planner failure diagnostics. Do not fallback for stale input or external outcome uncertainty.
- RED/GREEN integration tests: invalid subject → repair to valid graph; repair failure → seed/SOP fallback accepted; invalid fallback → still rejected; stale input → no repair/fallback; repair invocation count stays at one; current running nodes are never removed.
- Validator contract: a `review_rework` or rework-state proposal needs a fresh Agent node (mutating when the workflow is code-change), so later verification/publication binds to an Attempt with an Agent result/workspace summary; Review-only proposals are repaired/fallbacked instead of reaching `PUBLICATION_SOURCE_STALE`.

## Task 3: DAG-backed card flow in Workbench

- Add a visible top-level Studio card board to Running Tray and retain the card flow in WorkItem detail. Work Items remains the all-status paginated inventory; Running Tray shows active WorkItems as grouped DAG node-card flows, so the two tabs do not repeat the same WorkItem rows.
- Add an authenticated, no-store, bounded Admin board projection API using accepted DAG + latest node execution + durable `WorkDagWait` records; a WorkItem without an accepted DAG gets a planning placeholder, not fabricated nodes.
- Compute a deterministic bounded topological level layout from the accepted graph. Render state from latest relevant node execution, dependency links, resource/subject, and safe result/handoff summary.
- Keep the existing tables as the detailed audit/history view. Do not add card mutation/drag-drop execution controls.
- Test current revision/node mapping, status display, dependency edges, rework revision updates, absent handoff fallback, escaping/untrusted content and empty/legacy graph behavior.

## Task 4: Full verification and documentation

- Run focused semantic-handoff, planner, runtime/validator, and Admin E2E tests; TypeScript, Prettier, ESLint and full Node suite.
- Record Planner repair/fallback identity and failure outcomes in proposals/events without logging full unsafe model output.
- Update implementation progress with the actual results. Preserve unrelated dirty work; no commit/push/merge/deploy.

## Implementation result

- Implemented structured-first natural-language handoff fallback (bounded to 4 KiB) and DAG-backed Workbench node cards with dependency lanes, current execution generation/status, resource/subject, safe result, untrusted handoff and durable Wait state/deadline.
- Planner now gets one bounded repair request containing only safe failure stage/codes. If repair is unavailable, invalid or rejected, a deterministic seed proposal is submitted through the same Policy Validator/CAS/fencing path. A named SOP is pinned only if the generated graph conforms to its typed phase order; otherwise the proposal is labeled as generic seed fallback. Recovered plans emit a sanitized `dag.planner_recovered` event; failed raw model output is never passed into repair context.
- Full verification via `npm run check`: formatting passed, TypeScript build passed, ESLint 0 errors (existing warnings), full Node suite 1,463 passed / 0 failed / 0 skipped. Focused card/handoff/Planner tests and Admin E2E passed, including durable Wait-state projection and fail-closed fallback fencing.
- No commit, push, merge or deployment. The earlier live GitLab Issue #17/#18 runs remain blocked from before this implementation; they were not redeployed/replayed as part of this code change.

## Live validation after implementation

- Deployed the current Hub checkout and exercised fresh GitLab Issue #21 using Worker Runtime 0.1.10 / `gitlab-prod-ota-01`.
- The model's first Planner graph failed strict validation; exactly one repair call returned an accepted graph. The durable recovery event recorded the safe code `PLANNER_OUTPUT_GRAPH_VALIDATION` without persisting raw rejected output as context.
- WorkItem `d00dafab-3dd9-428e-bed6-dda58ca33a91` reached `completed`; Agent, Build, CTest, Review, Publication and Change Request nodes succeeded; GitLab MR !10 was pushed/opened against `main` and not merged. GitLab Issue #21 was labeled `skillhub-completed`.
- Post-run Hub readiness was 3/3 repositories healthy, the targeted Worker was still running, and no queued/running tasks remained.

## Running Tray Studio panel follow-up

- Work Items remains the all-status paginated index. Running Tray now calls `/admin/api/work-dag-card-board` and renders the current DAG stages as visible node cards grouped by active WorkItem, with a status filter, page navigation and Workbench navigation. The old duplicate table of active WorkItem rows was removed.
- The card board is read-only, uses the current accepted DAG/execution/durable Wait projection, is Admin-authenticated, globally paginated in SQL and capped at 10 WorkItems per response. Board summaries and handoff excerpts are capped at 400 characters each (detail view keeps the larger safe bounds). No-DAG WorkItems show a planning placeholder, not invented stages.
- Admin E2E covers authorization, global SQL pagination across active statuses, accepted DAG card projection, no-DAG placeholder, the 10-item response cap and template structure/script syntax. Projection tests enforce tiny summary/handoff quotas; navigation buttons are locked while pages load. Full `npm run check`: 1,466 passed, 0 failed, 0 skipped.
