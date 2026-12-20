# Dynamic DAG typed waits and escalation implementation plan

Scope: DSH Studio adoption specification §6.6/10. Existing DAG Wait remains the only machine-observable wait state; approval, failed execution, and unknown external outcome remain separate authorities.

1. RED: test durable deadline handling: a signal after expiration must not complete a waiting node, expire emits one diagnostic event, repeated expiry is idempotent.
2. RED: test typed source-state and child-node success/recorded approval conditions use only durable, WorkItem-bound data; external signals must not bypass typed conditions. Legacy and explicit callback remain compatible.
3. GREEN: add a typed condition catalog/evaluation and use store-backed polling. Canonical typed wait correlations are execution-specific; source state comes from durable observations, not arbitrary payloads. Node-success condition must be bound to a distinct current DAG node, with no dependency cycle. Approval-recorded waits count only an existing current-subject record, never grant an approval. Provider waits are implemented as separate bounded plans: GitLab MR merge and GitLab pipeline success; GitHub PR, worker recovery and environment change remain deferred.
4. GREEN: atomically fence deadline on signal/reconcile, emit wait.escalated once on expiry, expose action without authorizing mutation or retry. Coordinate runtime policy with stall implementer; only explicit existing failure branches may act.
5. Validate targeted tests plus parent aggregate suite, preserve P0/P1 changes; no commit, push, or deploy.

## Implementation status (2026-12-19)

- Persisted typed conditions additively on WorkDagWait; external_callback remains compatible. Source-state, node-succeeded and approval-recorded conditions resolve only from durable WorkItem-bound state.
- Existing capability aliases (source_active, source_terminal, node_succeeded:<id>, approval_recorded:<scope>) remain supported; graph validation includes node-success dependencies and rejects cycles.
- Signal-time deadline fencing persists expiry and one wait.escalated event; typed waits reject external signals. Expired/cancelled waits without an explicit failure successor block for manual review; explicit failure branches remain authoritative.
- GitLab MR merge and GitLab pipeline success have authoritative provider adapters. GitHub PR, worker recovery and environment change remain deferred until their own authoritative status adapters and identity contracts exist.
- Verification: tests/work-dag-typed-waits.test.ts and tests/work-dag-control-adapters.test.ts; full repository regression passed.
