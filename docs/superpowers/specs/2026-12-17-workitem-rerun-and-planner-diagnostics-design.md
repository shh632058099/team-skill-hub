# WorkItem Rerun & Planner Diagnostics Design

> Date: 2026-12-17
> Status: Approved for implementation by the user's instruction to continue
> Scope: Team Skill Hub Dynamic DAG WorkItem lifecycle and Planner diagnostics

## Intent

Allow an operator to rerun a failed or interrupted Dynamic DAG planning cycle on the same WorkItem, without creating another GitLab Issue or WorkItem. Preserve all prior execution history and make Planner output failures diagnosable without persisting unbounded or sensitive model output.

## Goals

- Add an explicit WorkItem-level `Rerun` operation for Dynamic DAG WorkItems that are queued without an active WorkAttempt or blocked and safe to replan.
- Keep the WorkItem ID, source Issue association, original request, expert/deployment selection, repository/resource group, workspace, DAG history, facts, evidence, artifacts, and prior events.
- Record each rerun request as an auditable lifecycle event and a durable replan request.
- Start a fresh planning retry budget for each explicit rerun while retaining all historical decisions and proposals.
- Reject rerun when orchestration is actively leased, a WorkAttempt is active, a rerun/replan request is already pending, or an execution has an in-flight/unknown external outcome.
- Record the Planner output failure stage, a bounded sanitized preview, and a digest; never persist full prompts, credentials, or unbounded model output.
- Expose Rerun in the Admin WorkItem detail UI and protect the API with revision checks and existing Admin authorization.

## Non-goals

- Do not change Dynamic DAG planning semantics, model selection, prompts, provider configuration, or proxy configuration.
- Do not automatically rerun terminal `completed`, `cancelled`, or `failed` WorkItems in this first version. These states may contain irreversible external side effects and need a separate safe-restart policy.
- Do not create a new GitLab Issue, WorkItem, WorkAttempt, workspace, or source association for a Planner-only rerun.
- Do not delete or rewrite prior Planner decisions, proposals, events, executions, facts, evidence, or artifacts.
- Do not change GitLab Issue webhook semantics.

## Approaches

1. **Create a new Issue/WorkItem for every attempt.** Rejected: duplicates source records, loses continuity, and makes repeated diagnosis noisy.
2. **Reset the existing WorkItem in place by deleting prior records.** Rejected: destroys audit history and risks invalidating evidence or external-side-effect idempotency.
3. **Append an explicit rerun request to the existing Dynamic DAG replan mechanism (recommended).** This preserves history, reuses the existing durable request queue and orchestration lease, and can scope planning retry counts to the latest explicit rerun request.

## Rerun Contract

- API: `POST /admin/api/work-items/:id/rerun` with `{ expectedRevision, reason? }`.
- Supported only for `orchestrationEngine === "dynamic-dag"` and status `blocked`, or `queued` only before the first DAG revision is accepted.
- Require `activeWorkAttemptId === null`, no unexpired orchestration lease, no pending replan/rerun request, and no current execution in `running` or `external_outcome_unknown` state.
- The request is stored as a normal durable DAG replan request with an explicit `rerun@<stateRevision>:` reason marker and a `work.rerun_requested` event. WorkItem identity and source mapping remain unchanged.
- The runtime consumes the request through its existing manual replan path. Planning attempts for this run are counted only after the latest explicit rerun request; earlier failures remain in history but do not consume the new run's budget.
- A successful proposal follows the existing proposal validation/acceptance/scheduler path. A failed Planner request remains visible and can be rerun again after the current request is no longer pending and the WorkItem is safe to retry.
- Optimistic concurrency uses `expectedRevision`; duplicate and unsafe requests return stable error codes.

## Planner Diagnostics Contract

- Distinguish at least `json_parse`, `graph_shape`, and `graph_validation` failure stages.
- Keep the existing public error code `PLANNER_OUTPUT_INVALID` for compatibility.
- Attach a bounded preview (maximum 500 UTF-8 bytes), a SHA-256 digest of the full returned text, and the failure stage to the error.
- Sanitize credential-like values and control characters before persistence. Never store the full response or the Planner input payload.
- Persist diagnostics in the existing `dag.planner_failed` event details and a dedicated `planner.failure_detail` fact, retaining the existing `planner.failure` fact and decision code.

## Admin UI

- Show `Rerun` only for eligible Dynamic DAG WorkItems: blocked, or queued before the first accepted DAG revision; require no active WorkAttempt, no pending replan, no active orchestration lease, and no claimed/running/unknown execution.
- Require confirmation and send the current `stateRevision` plus an optional reason.
- After success, refresh WorkItem detail and show the new rerun event in the existing timeline.
- Keep `Resume` distinct: Resume resolves a blocked condition; Rerun explicitly requests a new planning cycle.

## Compatibility and Safety

- No destructive database migration is required; use the existing `work_dag_replan_requests`, facts, and events tables.
- Existing replan requests without the `rerun:` marker retain their current planning-budget behavior.
- All previous records remain append-only.
- Do not automatically retry uncertain external side effects.
