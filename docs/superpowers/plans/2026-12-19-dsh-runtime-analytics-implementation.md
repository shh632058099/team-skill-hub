# Runtime analytics and admin views Implementation Plan

Spec: docs/superpowers/specs/2026-12-18-dsh-studio-capability-adoption-design.md §6.9, §6.11, §8 P1.8/P3.

Goal: derive WorkItem measures from existing durable data, never infer unavailable tokens, cost, stalls or actor identity. Reuse current validated DagContext stale flags; add admin overview, artifact/evidence impact and safe merged activity where available.

- [x] RED: projection reports queue/execution durations, retries from generations, replan outcomes, verification current/stale, review rework and explicit decisions, unknown cost/usage when unavailable, no raw payloads.
- [x] GREEN: add work-runtime-analytics.ts pure projection; tests exercise timestamp and missing-data edge cases.
- [x] Integrate authenticated admin WorkItem detail and a read-only per-WorkItem runtime-analytics endpoint. No second event store or business state.
- [ ] DEFERRED by explicit user request: UI read-only views for running work, evidence/artifact impact and unified activity; optional requirement/draft UI remains bounded to existing data.
- [x] Verify targeted tests, full test/build/format/lint after agent integration.

Implementation status: analytics are attached to the existing admin WorkItem detail and exposed through /admin/api/work-items/:id/runtime-analytics. Metrics unavailable from durable records (tokens, cost, context peak, stall duration) remain null with explicit limitations. No admin UI was added.
