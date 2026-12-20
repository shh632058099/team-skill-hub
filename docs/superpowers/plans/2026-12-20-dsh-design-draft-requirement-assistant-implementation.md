# Design Draft Comparison and Requirement Assistant Implementation

## Goal

Complete the optional P3 design-draft comparison and requirement-assistant surface without introducing a second planning authority or silently changing a WorkItem's requirements.

## Architecture and trust boundaries

- Dynamic DAG and immutable `RequirementSnapshot` revisions remain authoritative.
- Design drafts are an owner/work-scoped, versioned workspace artifact. Saving a draft never changes the WorkItem, subject, requirements or DAG.
- Draft comparisons are read-only diffs between exact persisted draft versions.
- The assistant uses the existing deterministic intent resolver. It presents typed candidate requirements and unresolved/ambiguous clauses as a proposal; it does not call a model, infer missing facts, or claim that a requirement is satisfied.
- Applying a proposal is a separate explicit action, bound by WorkItem state revision, RequirementSnapshot revision and exact draft version. It creates a normal new RequirementSnapshot through the existing store API. Existing source/policy requirements remain immutable; only user requirements are replaced by the reviewed proposal. Existing unresolved clauses remain unless explicitly resolved.
- All endpoints require Admin access, are no-store, bounded, and return no repository file reads or raw runtime output.
- Draft and proposal text are bounded and validated. Stale versions fail closed.

## Task 1: Versioned design drafts and comparison

- Add additive SQLite tables for draft identity and immutable content revisions.
- Add owner-scoped CRUD/read methods in `WorkOrchestrationStore`; append-only revisions, CAS on expected draft version, content/title bounds, deterministic IDs.
- Add Admin endpoints to list, create, update, retrieve and compare exact versions. Comparison uses a bounded line diff and exposes only the requested draft text.
- Add a Workbench panel for draft creation/editing, version history and comparison selection.
- Test migration/reopen, isolation, version CAS, limits, diff direction and Admin authorization.

## Task 2: Requirement assistant proposal workflow

- Add an analyzer service that resolves text with `resolveWorkIntentDeterministically`, returns proposed requirements, unresolved clauses and deterministic clarification questions.
- Persist proposals against the exact WorkItem, draft ID/version and base Work/Requirement revisions. Analysis does not mutate requirements.
- Provide Admin endpoints to analyze, inspect and explicitly apply a proposal. Apply is CAS-bound and uses `updateRequirementSnapshot`; it preserves source/policy requirements and existing unresolved clauses, replacing only user requirements with the reviewed proposal.
- The UI renders proposal requirements/questions and requires a distinct confirmation before apply. Stale proposal or changed requirements must be re-analyzed; no automatic DAG execution is invoked by the assistant.
- Test content bounds, deterministic repeatability, stale binding, no-write-before-apply, source/policy preservation, current revision advance, and denial without Admin access.

## Task 3: Verification and docs

- Run focused store/service/Admin E2E tests, TypeScript, Prettier, ESLint, full Node suite and `git diff --check`.
- Update the umbrella adoption plan, P3 design section and progress ledger with exact deterministic/no-model boundaries.
- Do not commit, push or deploy.
