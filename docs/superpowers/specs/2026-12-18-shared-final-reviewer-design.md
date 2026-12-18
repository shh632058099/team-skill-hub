# Shared Final Reviewer Design

## Intent

Replace the default human-only final review step for completed WorkItems with a shared, automatically dispatched Reviewer while preserving human review as a safe fallback. The Reviewer is shared configuration, but each WorkItem gets an independent review task, decision, subject revision, and audit trail.

## Goals

- Configure one global Reviewer Deployment for WorkItems that require final review.
- Reuse the existing Expert, Deployment/Execution Config, Docker Runtime, MCP Profile, Worker registry, ExpertTaskStore, and ExpertDispatchService.
- Use the same final-review policy in both legacy single-node orchestration and Dynamic DAG final review.
- Pin every review to the WorkItem's current subject revision and dispatch with read-only workspace access.
- Accept only structured, schema-validated review results: `accepted` or `rework`; task failure, invalid output, missing required evidence, or stale subject blocks and falls back to human handling rather than approving.
- Reuse existing review decision, rework, attempt, evidence, and completion-gate mechanisms.
- Expose global configuration in Admin and retain existing per-Workflow `reviewerExpertId` behavior for backwards compatibility; an explicit Workflow reviewer takes precedence over the global default.

## Non-goals

- A second Worker, Docker, Runtime, MCP, or Task management subsystem.
- Reviewer code changes, commits, pushes, or MR creation.
- Replacing internal DAG review nodes or the planner's review semantics; this feature concerns the final WorkItem review boundary.
- Automatically accepting a WorkItem when the Reviewer cannot run or its output is malformed.
- Cross-Worker immutable checkout in this first implementation; use the existing owning Worker and read-only workspace binding.

## Design

### Shared configuration

Persist one singleton configuration in the Work Orchestration database:

- `enabled`
- `deploymentId` (references an existing Expert Deployment)
- `maxReworkAttempts` (bounded positive integer)
- `fallback` fixed to `human` for this version

The configuration stores references only. Model, executor, Docker Runtime, repository access, principal access, MCP Profile, and Worker routing continue to come from the selected Deployment and existing dispatch machinery. The shared-review source marker pins strict structured-result validation even if the global configuration is later changed.

Admin API provides GET/PUT for the singleton configuration. Saving validates that the selected Deployment exists, is active, and has a read-only Runtime Profile. At dispatch time, the existing resolver additionally validates the WorkItem principal and repository against the Deployment.

### Deployment-pinned dispatch

Add an ExpertDispatchService entry point that resolves a known Deployment by ID, derives its Expert ID, and then uses the existing `resolve`/`submitResolved` path. This avoids ambiguous Expert-to-Deployment selection while preserving all existing authorization, repository, Runtime Profile, executor snapshot, and MCP validation.

### Final review lifecycle

At the final `waiting_review` boundary:

1. If the Workflow explicitly defines `reviewerExpertId`, preserve the current behavior.
2. Otherwise, if the shared Reviewer is enabled, dispatch an independent Reviewer Task using the configured Deployment.
3. Bind the Task to the WorkItem, current WorkAttempt, owning Worker, workspace key, and current subject revision; request `read-only` access.
4. Use an idempotency key scoped to WorkItem + WorkAttempt + subject revision so reconciliation cannot create duplicate active reviews.
5. The Reviewer receives original request, requirement snapshot, execution-attempt summary, current code subject (base and head revision), and persisted verification Evidence. The prompt requires a strict JSON result with decision, summary, findings, and requirement coverage.
6. `accepted` and `rework` are converted into the existing ReviewDecision records. Findings are retained in the decision reason/audit payload. `rework` reuses `requestRework` and existing attempt limits; shared `maxReworkAttempts` is an additional cap.
7. In the legacy final-review path, task failure, malformed result, stale subject, or dispatch failure transitions the WorkItem to a review-related Blocked state with manual resume. Dynamic DAG retains its existing task retry and replan semantics; those are bounded by the Workflow retry/replan budgets and cannot create an accepted Review Fact on failure. Exhausted execution remains non-completed and requires intervention; no fail-open path.
8. If shared Reviewer is disabled/unconfigured, retain the current Human Review behavior.

Legacy Orchestrator and Dynamic DAG Review Adapter must call the same configuration and deployment-pinned dispatch rules. Existing workflow-level Reviewer configuration remains compatible.

### Admin and observability

Add a Reviewer view in Admin with enabled state, Deployment selector, max rework attempts, fallback description, and validation errors. WorkItem events and existing Review Decision/Task views remain the source of per-WorkItem audit history; the task and decision must identify the configured Deployment and subject revision.

## Safety and invariants

- Reviewer Deployment must be active and have a read-only Runtime Profile.
- Per-WorkItem dispatch must validate Deployment principal and repository access.
- Reviewer task uses `executionWorkspaceAccess: read-only` and the existing workspace owner Worker; the selected Runtime Profile must be supported by that Worker.
- Reviewer decision is accepted only for the exact current subject revision.
- Existing Build/Test Evidence completion gates remain program-controlled and cannot be overridden by model output.
- Only a valid `accepted` decision can satisfy `review_accepted`.
- Failed, cancelled, malformed, stale, or unavailable Reviewer execution never implies approval. Legacy final review blocks to human handling; Dynamic DAG uses its existing bounded retry/replan and blocked-state handling.
- Configuration changes affect future review dispatches; already-created tasks retain their pinned Deployment snapshot.

## Approaches considered

1. **Build a separate Reviewer execution system** — rejected because it duplicates Worker, Docker, MCP, Task, and deployment management.
2. **Configure Reviewer per Workflow or WorkItem** — rejected as the default because the user wants one shared Reviewer; existing Workflow override remains for compatibility.
3. **Shared Deployment reference through existing Expert Dispatch** — selected because it centralizes policy while reusing existing execution infrastructure and allows explicit Deployment pinning.

## Acceptance criteria

- Admin can read and update the shared Reviewer configuration.
- Invalid, inactive, or non-read-only Deployments are rejected.
- Legacy and Dynamic DAG final review both dispatch the same shared Deployment when no Workflow override exists.
- Workflow-specific Reviewer remains higher priority and backward compatible.
- Reconciliation is idempotent and does not create duplicate Reviewer Tasks.
- Reviewer sees a fixed subject revision and read-only workspace access.
- Valid accepted result completes only when existing completion gates are satisfied.
- Rework creates a new attempt and requires fresh verification and review.
- Reviewer failure, malformed result, or stale subject blocks for human handling.
- Disabled/unconfigured shared Reviewer preserves Human Review.
- Existing relevant tests and full project checks are run and reported accurately.
