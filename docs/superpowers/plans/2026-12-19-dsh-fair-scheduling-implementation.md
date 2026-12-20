# DSH P1.6 bounded ready scheduling fairness

Spec: docs/superpowers/specs/2026-12-18-dsh-studio-capability-adoption-design.md §6.5 and §10.

## Constraints

- No new worker queue, guessed worker capacity, or side-effect authority.
- Existing ready-node evaluator, repository/resource mutation locks and atomic claim/fence remain the final gate. Explicit failure-activated preferred node remains authoritative when ready.
- Existing worker-pull slots, capability filtering and source-session serialization remain unchanged.
- Fairness is best effort over bounded observed candidates, not a global capacity guarantee; use only pinned/resolved attempt deployment identities, falling back to tenant scope when unknown.
- Recovery/blocked/non-ready work positions in the reconciliation batch remain unchanged; isolate item read failures as before.
- Older pending generations have first claim on age; among equal age prefer less active resources, then least recently dispatched resource, preserving graph order for exact ties.
- Round-robin eligible WorkItem groups; order first groups by observed in-flight load then least recent dispatch. Within a group, priority is capped at 100 and gains one point per full waiting minute, capped at 100; once aged to the cap, FIFO breaks ties so low-priority work cannot starve.
- Bounded candidate lookahead (up to 32 additional rows, overall store cap <= 500) gives later eligible groups a chance when limit is small, without a second queue. Never exceed existing reconcile attempt budget.

## Tasks

1. RED tests for resource scheduling preference, explicit readiness guard, and fair work-group interleave preserving non-ready slots and priority aging. Use real WorkOrchestrationStore graphs and execution claims.
2. GREEN implement scheduler helpers in work-dag-engine.ts using durable latest generation records; keep runOne claim and error behavior for no eligible adapter.
3. Integrate in reconcileActive via exact edit (coordinate stall track); bounded lookahead and max attempted rows.
4. Run targeted scheduler and runtime tests. Parent runs whole suite.

No commit/deploy/push; preserve existing uncommitted work.

## Implementation status (2026-12-19)

- Ready DAG nodes are ordered by pending generation age, observed active resource load and least-recent dispatch, with graph order as the stable tie-breaker.
- Active WorkItem reconciliation uses deployment/tenant group rotation, observed in-flight load and last dispatch. Within each group, base priority is capped at 100 and increases by one point per full waiting minute, with the effective score capped at 100 so sufficiently old low-priority work catches up and FIFO breaks ties. Bounded lookahead is capped and the existing attempt budget is unchanged; non-ready slots and recovery behavior are preserved.
- Verification: tests/work-dag-scheduler.test.ts, tests/work-dag-runtime.test.ts and tests/work-dag-runtime-store.test.ts; 69 focused tests passed after the aging correction. Final repository regression is rerunning.
