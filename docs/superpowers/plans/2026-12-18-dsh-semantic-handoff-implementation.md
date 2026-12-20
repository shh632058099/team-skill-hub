# DSH Studio Adoption — P0.1 Semantic Handoff Implementation Plan

Date: 2026-12-18
Scope: Implement only P0.1 from the approved adoption design. P0.2 Consultation/Recall is a separate follow-up plan after this track is reviewed and verified.

## Constraints and invariants

- Preserve the existing TEAM_SKILL_HUB_OUTCOME protocol and its missing/malformed marker behavior.
- Keep the complete Agent natural-language result in the existing TaskRecord.result / DagNodeResult.summary path.
- Treat structured handoff as optional context only; it is never Evidence and never satisfies Build/Test/Review/Approval obligations.
- Bind handoff to the producer through the platform-created DAG node execution; do not accept agent-supplied WorkItem, Attempt, node, revision, subject or resource identities.
- Keep Dynamic DAG as the sole orchestration authority.
- Bound parsing, storage and prompt propagation. Ignore malformed optional metadata without failing an otherwise valid execution.
- Preserve all pre-existing untracked files and unrelated work.

## Current-state findings

- parseAgentExecutionResult in src/expert-platform/agent-execution-outcome.ts owns the required outcome marker and intentionally strips it before TaskRecord completion.
- ExpertTaskStore persists the resulting natural-language string in expert_tasks.result.
- AgentDagAdapter.reconcile maps TaskRecord.result to DagNodeResult.summary.
- DagNodeResult is persisted as the JSON result of a DAG node execution, and WorkDagPlannerContext already receives the complete execution list.
- AgentDagAdapter currently does not include prior node outputs in the next Agent prompt.
- Therefore no new table, task protocol, worker RPC field, or completion marker is needed for P0.1: parse the optional semantic block at the DAG adapter boundary, attach typed metadata to DagNodeResult, and pass bounded ancestor handoffs into downstream Agent prompts.

## Implementation tasks

1. Add a pure, bounded semantic handoff parser/formatter helper.
   - Optional marker: TEAM_SKILL_HUB_HANDOFF block containing JSON.
   - Support partial fields: decision, assumptions, unresolved, risks, impact, suggestedNextAction.
   - Enforce per-field, item-count and total-size limits; ignore unknown/invalid fields.
   - Missing, duplicate, malformed or non-object blocks return no structured handoff and never throw.
   - Keep natural-language text unchanged when the optional block is absent or malformed.
2. Extend DagNodeResult with an optional typed handoff property.
   - Handoff is metadata only; do not create Evidence, facts, artifacts or completion obligations from it.
   - Existing result digest/persistence should naturally include the metadata.
3. In AgentDagAdapter.reconcile, parse TaskRecord.result into readable summary plus optional handoff.
   - Preserve TaskRecord.result unchanged for provenance/debugging.
   - Bind the metadata to the current node execution by construction, never by agent-provided IDs.
4. Add bounded ancestor handoff context to downstream Agent prompts.
   - Resolve ancestors from the current validated DAG graph.
   - Include only completed ancestor executions with a valid handoff.
   - Deterministic ordering, maximum 8 handoffs and 8 KiB total rendered context.
   - Label source node/capability from the validated graph; omit raw tool output and full conversations.
5. Add focused tests for parser edge cases, adapter persistence/association, bounded ancestor selection and prompt propagation.
6. Run focused tests, formatting/lint/build and full test suite as feasible. Review the final diff for protocol compatibility, provenance, size bounds and accidental Evidence promotion.

## Verification gates

- Existing required outcome marker tests remain unchanged and pass.
- Missing, partial, malformed and duplicate optional handoff payloads do not fail a successful Agent result.
- Handoff appears only as optional DagNodeResult metadata and downstream prompt context.
- Handoff never appears in evidence/facts/artifacts and cannot satisfy completion requirements.
- No migration or RPC protocol change is introduced.
- P0.2 was started only after P0.1 passed the full test suite and received a manual in-session code review. An independent subagent review was unavailable in the current Runner environment.

## Implementation status (2026-12-18)

- Implemented in `agent-semantic-handoff.ts`, `work-dag-runtime.ts`, `work-dag-engine.ts` and `work-dag-expert-adapters.ts`.
- Added parser, bounded ancestor selection, Planner projection and Agent prompt propagation tests.
- Preserved the required outcome protocol and existing natural-language result storage.
- Verification at the P0.1 gate: 1,356 tests passed; TypeScript, Prettier and ESLint passed (zero ESLint errors; existing warnings remain).
- Manual review confirmed Handoff is optional metadata only, source provenance is platform-derived, and no Evidence/fact/artifact promotion occurs.
