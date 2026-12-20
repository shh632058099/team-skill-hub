# DSH WorkItem Progress Diagnostics Implementation Plan

> User authorized continued implementation across all phases. Execute with TDD and independent review by coordinator.

**Spec:** docs/superpowers/specs/2026-12-18-dsh-studio-capability-adoption-design.md §6.4, §6.6, §10.

**Goal:** Read-only, owner-scoped progress diagnostics over authoritative current DAG executions, waits and correlated ExpertTask lease/run observations; no cancellation, retry, or graph mutation implicit in a diagnosis.

**Constraints:** Preserve existing DAG fencing and retry/replan budgets. Unknown backend visibility remains unknown. Heartbeat/lease does not advance progress. Do not treat quiet operations and explicit waits as hangs. Keep timestamps and safe codes only, never raw model text or tool arguments. Exact correlation by external ref AND execution identity, no broad task-list inference.

- [x] RED: classifier tests for heartbeat vs meaningful progress, quiet in-flight operations, expected waits, expired lease and unknown outcome, unknown visibility, threshold boundaries and no automatic actions.
- [x] GREEN: implement deterministic diagnostic classifier with policy progress window and observation time; classifications map to observe/wait/reconcile/escalate only.
- [x] RED: runtime projection tests using owner-scoped real store and correlated task; prove stale/wrong-node activity is excluded and read-only operation does not mutate WorkItem/lease.
- [x] GREEN: implement runtime inspectProgress over latest current nodes, durable execution-linked facts/artifacts/evidence, typed waits, current-run task observation; wire optional store dependency and owner API.
- [x] RED: wait expiry/cancellation without explicit successor blocks for escalation rather than generic replan.
- [x] GREEN: preserve explicitly selected failure branch, block otherwise with stable reason and compact context.
- [x] Run targeted suite, inspect diff, parent integrates and runs full regression.

Implementation status: read-only progress diagnostics are exposed by get_work; wait expiry/cancellation without an explicit failure successor blocks with a stable reason. Full repository regression passed.

**Deferred until provider telemetry supports it:** exact tool completion/in-flight IDs and provider-specific progress windows. Coarse tool.activity alone cannot prove operation completion; classification must conservatively indicate unknown/possibly in-flight until later meaningful completion/turn progress. Diagnostic actions never dispatch retries; existing runtime recovery owns fencing.
