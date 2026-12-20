# Session lifecycle (P1.1–2)

Scope: implement spec §6.2 and §10 without changing WorkItem/DAG identities or the existing run protocol. The current CLI stream only proves usage totals, not current context occupancy or a callable compaction interface. Fail closed on unknown pressure; provider capability discovery explicitly reports unsupported/unknown. No implicit rotation on a failed or running mutation.

1. RED: add integration tests for task generations, run linkage, completed-session identity, persistence, stale result fencing, safe continuation rotation with explicit policy and observed pressure, no rotation on unknown pressure, bounded recovery. GREEN: additive migration, claim/complete binding and generation read API; continuation is the only rotation transition, transactional with queueing and existing fencing. Preserve explicit Worker affinity and durable continuation prompt; require context on rotation.
2. RED: CLI event mapping tests for reported token totals only, malformed measurements, distinction from occupancy. GREEN: durable numeric telemetry through the existing sequenced activity protocol; report backend capabilities and classify pressure only for explicit occupancy sample; no inferred limits or automatic compaction.
3. Verify task-store and activity adapter tests, review schema/legacy compatibility, then parent runs full suite. No commit/deploy.

Decision: keep opt-in threshold/budget on store policy; only rotate at an existing authorized continuation boundary after a completed run. Codex/Claude backends may automatically compact their own context; the current CLI integration exposes no reliable occupancy signal or explicit Hub compaction operation. Provider-specific telemetry/control remains a follow-up, not silently guessed.

## Implementation status (2026-12-19)

- Durable runtime session generations and run-to-generation association are stored additively in TaskStore; completed-session identity is preserved and continuation rotation remains explicit and fenced. Existing legacy runtime_session_id values are backfilled as generation 1 and historical Runs are linked to that generation during migration.
- CLI-reported token totals are persisted as usage telemetry; they are not treated as context occupancy. Unknown occupancy remains unknown and does not trigger automatic rotation/compaction.
- Verification: tests/expert-runtime-session-lifecycle.test.ts includes an old-schema migration simulation that drops the generation table and session_generation column, reopens TaskStore, verifies the legacy session and historical Runs are backfilled, then reopens again to prove idempotency. Full repository regression: 1,422 passed; TypeScript, Prettier passed; ESLint 0 errors.
