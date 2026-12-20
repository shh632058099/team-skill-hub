# P2 Evidence-derived Skill candidate mining (2026-12-19)

Spec: docs/superpowers/specs/2026-12-18-dsh-studio-capability-adoption-design.md §6.8–6.9 and §10.

- Add deterministic, owner-authorized mining of completed Dynamic DAG WorkItems using existing current/non-stale context; require source execution, evidence ID, subject revision, policy/requirement/contract digests; exclude unbound/failed/stale/ambiguous evidence. No raw prompt, stdout, artifact URL, model narrative, or invented commands.
- Scope metadata explicitly as work or authorized repository; define fail-closed applicability checks for work/repository/expert/team scopes against authorized identities and compatible requirements, policy, subject and environment. No automatic injection or promotion of narrow evidence into broad scopes.
- Submit a bounded deterministic candidate via the existing Skill Bundle pending review path, not the legacy Knowledge Candidate path. Content includes an exact provenance file and conservative workflow guidance; use idempotent submission key, existing target-tree and name/duplicate checks, no direct publication.
- Expose explicit MCP mine_work_skill_candidate, preview by default, submission requires namespace and explicitly chosen destination repository. Runtime terminal completion is necessary but does not guess a destination or auto-submit.
- TDD: real test for owner authorization and active Work rejection; deterministic fixture for trusted evidence, stale/ambiguous exclusion, scope+freshness mismatch, immutable provenance and repeat submission, failed/no evidence rejection. Run focused tests, format/lint/type verification in parent regression.
- Verification: node --import tsx --test tests/work-skill-mining.test.ts tests/skill-bundle-entrypoints-e2e.test.ts tests/skill-bundle-integration.test.ts tests/expert-platform-work-mcp-e2e.test.ts

## Implementation status (2026-12-19)

- Added owner-scoped mining for completed Dynamic DAG WorkItems. Only unique, passing, non-stale evidence bound to a successful execution in the current DAG revision and current subject is eligible; contract, requirement, policy and environment bindings must match current durable context.
- Candidate is deterministic and bounded to SKILL.md plus exact provenance.json. It excludes raw prompts, model summaries, stdout/stderr, artifact URLs and contents. Repeated generation produces the same submission key.
- Scope is explicit: work or exact authorized repository. Applicability checks reject mismatched subject/requirement/policy/execution-contract/environment and never promote work evidence to repository/expert/team scope.
- MCP preview is default. Explicit submit requires destination repository and namespace and delegates to the existing Skill Bundle import service; the result remains pending administrator review, with no direct publication.
- Verification includes owner/active-work/failed-only/stale/ambiguous/freshness tests and existing Skill Bundle idempotency/import tests.
