# DAG Card Delivery Implementation Plan

Spec: `docs/superpowers/specs/2026-12-21-dag-card-delivery-design.md`

## Global constraints

- Completely remove Workflow as a product/runtime concept; do not preserve a legacy path.
- Discard existing test WorkItems rather than migrating; preserve shared configuration and unrelated ExpertTask data.
- Dynamic DAG stays authoritative. Cards are an observable/control projection of DAG nodes, not a second workflow engine.
- Enforce permissions in Worker/runtime. Preserve user-requested gates and tie evidence to subject revisions.
- End-to-end acceptance is a real GitLab Issue → WorkItem → DAG planning/execution → node cards → terminal result flow.

## Tasks

### Task 1: Workflow-free WorkItem submission and persistence

Interfaces: MCP schema, WorkSubmission/WorkItemRecord, request digest, SQLite schema and submission tests.

- Add failing tests proving submit_work has no workflowId/list_workflows dependency and new WorkItem creation/digest does not rely on a workflow default.
- Replace workflow identity persistence with explicit constraints/effective policy snapshot fields.
- Update idempotency and migration tests, including disposable existing test-task cleanup semantics.
- Expected: targeted submit/store tests fail before changes and pass after; build passes.

### Task 2: Remove Workflow dependencies from DAG planning, execution, and gates

Interfaces: Task 1 persistence model, DAG engine/runtime service, orchestrator, expert adapters and validation/publication decisions.

- Add failing runtime tests for generic planner limits, role-node permissions, explicit checks/MR requests, and completion gating.
- Replace workflow-derived behavior with generic runtime policy + repository/deployment capabilities + explicit WorkItem constraints.
- Remove workflow-only adapters/types and update tests.
- Expected: targeted DAG/orchestrator tests show RED then GREEN; build passes.

### Task 3: Durable DAG-card identity, state projection, and cross-card collaboration

Interfaces: accepted DAG revision/node identity, execution generation, semantic handoffs, collaboration child execution and board API.

- Add failing tests for pending cards, dispatch identity, replan lineage, append-only comments/handoffs, questions to completed predecessor roles, and return links.
- Implement durable card projection/lineage and cross-node collaboration links without reactivating completed DAG nodes.
- Expected: projection/collaboration tests RED then GREEN; build passes.

### Task 4: DSH-inspired AdminUI board and card detail

Interfaces: card board API, status model, evidence/gate APIs and existing AdminUI.

- Add failing UI/API tests for generic status columns, dependency visibility, filters, card details, comments, messages, handoffs, artifacts and evidence.
- Implement the board and card detail view; preserve DAG dependency semantics.
- Expected: targeted UI/API tests RED then GREEN; build passes.

### Task 5: Remove Workflow schema, APIs, UI, fixtures, and documentation

Interfaces: all Workflow references across MCP, server routes, admin UI, DB init/migrations, tests, config and docs.

- Add failing repository-level contract tests asserting the public runtime/UI/schema contains no Workflow catalog, selection, defaults or persisted references.
- Remove Workflow routes, UI tab, MCP tool/help, table/columns/types/config/defaults and obsolete fixtures/docs.
- Add idempotent cleanup for exclusively WorkItem-owned test rows; preserve shared records and stop dispatch during cutover.
- Expected: contract tests RED then GREEN; complete test suite and build pass.

### Task 6: Full GitLab Issue acceptance

Interfaces: GitLab issue ingestion, MCP submission, worker dispatch, DAG/card APIs and runtime deployment.

- Extend or add an end-to-end test that creates/uses a GitLab Issue, ingests it, creates a Workflow-free WorkItem, plans and executes DAG node cards, records required evidence, and reaches an honest terminal state.
- Run the configured GitLab sandbox acceptance against the live configured stack where available; capture issue ID, WorkItem ID, card/event evidence and result.
- Expected: automated E2E passes and live GitLab Issue flow reaches terminal success (or reports a concrete environmental blocker with retained evidence).

## Final verification

Run formatter check, lint, TypeScript build, full test suite, workflow-reference audit, and GitLab Issue E2E. Review the entire branch against the spec, fix Critical/Important findings with RED→GREEN tests, then record deferred minors/rulings.
