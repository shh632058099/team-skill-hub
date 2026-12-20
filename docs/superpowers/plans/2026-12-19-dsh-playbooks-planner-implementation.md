# DSH Role Playbooks and SOP Planner Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add optional, versioned, traceable Role/Capability Playbooks and SOP Templates to Dynamic DAG planning without prescribing the graph or weakening runtime policy.

**Architecture:** A small immutable guidance catalog produces a scope-filtered content snapshot for the existing coordinator. The model may select any subset and return the same strict DAG plus explicit guidance references; the coordinator validates those references and the store persists the snapshot on the proposal and accepted revision. Existing graph validation, frozen runtime digest and seed fallback remain authoritative.

**Tech Stack:** TypeScript, Node test runner, SQLite, existing WorkDagPlannerCoordinator, WorkDagJsonPlanner and WorkOrchestrationStore.

**Spec:** docs/superpowers/specs/2026-12-18-dsh-studio-capability-adoption-design.md (sections 6.7, 8 P1 item 5, 10 Playbooks and DAG planning).

## Global Constraints

- Both are **inputs to the Dynamic DAG Planner**, not executable workflow authorities.
- Their versions and scope (organization/team, project/repository, or expert) must be pinned in the Planner input snapshot and resulting proposal/revision so a later replan can explain which guidance was used.
- A shared library should reuse the existing Skill/Knowledge governance and publication path where practical rather than introduce a second content lifecycle.
- Dynamic DAG remains the only authority; do not add node kinds, capabilities, obligations, or new workflow engine.
- Preserve existing dirty P0.1/P0.2 files and branch; no deployment, push, or merge. Commit only isolated changes if explicitly requested.
- First increment uses reviewed, immutable built-in guidance and an injectable scoped catalog interface. No new CRUD UI or duplicated publishing lifecycle. Managed Skill/Knowledge-backed catalog integration is a separate follow-up; do not pretend built-ins are user-configurable.
- Use current authorized repository, organization/team and resolved expert/deployment identities, not model-supplied scope. When an identity is unavailable exclude that scoped record rather than grant access.
- Preserve strict graph-only legacy responses from existing planners; record selection as empty rather than infer references from graph shape.

## Review Focus

- Scoped guidance cannot leak across repository/team/expert boundaries.
- Unknown, duplicated, or out-of-scope selection cannot be recorded as valid.
- Same graph with revised guidance does not force a new graph revision; the noop proposal retains its independent guidance snapshot.
- Replan and stale proposal handling preserve exact guidance version/content and runtime stale-input fences.
- Old databases and legacy custom/seed planners still work with absent guidance metadata.

---

### Task 1: Immutable catalog and scoped snapshots

**Files:** Create `src/expert-platform/work-dag-playbooks.ts`; test `tests/work-dag-playbooks.test.ts`.

**Interfaces:** Export GuidanceRef { id: string; version: number }; GuidanceScope discriminated union global, organization, team, repository, expert (scoped variants have id); PlannerGuidanceEntry { ref: GuidanceRef; kind: "playbook" | "sop"; scope: GuidanceScope; title: string; responsibilities: string[]; activities: string[]; checks: string[]; outputs: string[]; risks: string[]; handoff: string[]; suggestedDependencies: Array<{from: GuidanceRef; to: GuidanceRef}>; playbooks: GuidanceRef[] }; PlannerGuidanceSnapshot { entries: PlannerGuidanceEntry[]; digest: string }; PlannerGuidanceSelection { playbooks: GuidanceRef[]; sops: GuidanceRef[] }; scope resolution accepts exact authorized scope identities. Export buildPlannerGuidanceSnapshot(entries, scope) and validatePlannerGuidanceSelection(snapshot, selection). Both deterministic, immutable snapshots via cloning. Default catalog exports readonly built-ins (product, architecture, development, verification, review, and advisory bug-fix / cross-repository SOPs) at version 1. Bound entries/text lengths; reject duplicate identities and invalid references; SOPs referencing unavailable scoped entries excluded.

- [x] RED: tests assert unrelated repo/team/expert IDs excluded, same authorized IDs included, empty catalog yields entries=[], deterministic digest independent of input order, mutation of original entry cannot mutate snapshot, unknown/duplicate selection throws, version mismatch throws, unavailable SOP reference excluded.
- [x] Run: `node --import tsx --test tests/work-dag-playbooks.test.ts`. Expected: FAIL absent module/API.
- [x] GREEN: implement scoped snapshot and selection validation; built-ins are advice only. Include guidance on narrow review, multi-resource parallel work, and repeating verification after repair.
- [x] Run targeted tests; expected exit 0.

### Task 2: Integrate model and coordinator without changing DAG authority

**Files:** Modify `src/expert-platform/work-dag-engine.ts`, `src/expert-platform/work-dag-planners.ts`; inspect current constructor wiring in `src/mcp.ts` and `src/server.ts`; test `tests/work-dag-planners.test.ts`.

**Interfaces:** Extend WorkDagPlannerContext with optional guidance: PlannerGuidanceSnapshot. Preserve WorkDagPlanner.propose() returning DagGraph for current callers; add optional proposeWithGuidance() returning { graph: DagGraph; selection: PlannerGuidanceSelection }. JSON planner uses one model invocation, shared parsing path; for guidance-aware response allow strict envelope {graph:{nodes,edges},selection:{playbooks,sops}}, with strict graph parsing unchanged; accept legacy graph with no selection. Coordinator resolves catalog before model invocation, passes the snapshot, validates selected refs independently, and forwards both snapshot and selection to submitDagProposal. Seed/custom planner fallback records empty selection.

- [x] RED: model payload contains versioned guidance; prompt states select zero or more, omit/reorder/parallelize/revisit, never override policy; model can select only review and return single valid review node; empty selection works; invalid selected ref and extra graph keys rejected; prior graph-only tests remain unchanged; coordinator still validates unsafe graph even with valid guidance.
- [x] Run: `node --import tsx --test tests/work-dag-planners.test.ts`. Expected: new tests fail.
- [x] GREEN: implement optional interface and shared response parser; preserve timeout/cancellation, existing reason codes and policy checks. Use resolved policy context and exact repository identity for scope; exclude unresolvable scopes. Do not alter any seed planner decisions.
- [x] Run targeted tests; expected exit 0 (complete with persistence wiring in Task 3 as one coordinated change if required by type checker).

### Task 3: Durable proposal and revision provenance

**Files:** Modify `src/expert-platform/work-dag-runtime.ts`, `src/expert-platform/work-orchestration-store.ts`; test `tests/work-orchestration-store.test.ts`, `tests/work-dag-planners.test.ts`.

**Interfaces:** Planner guidance metadata { snapshot: PlannerGuidanceSnapshot; selection: PlannerGuidanceSelection }; optional guidance on submitDagProposal, optional/null on WorkDagProposalRecord and WorkDagRevisionRecord. Store exact snapshot + selection JSON on proposal and accepted revision via additive schema migrations; compute a distinct guidance digest rather than replacing the existing runtime plannerInputDigest (the latter is the stale graph fence). Keep accepted revision graph semantic comparison unchanged. Failure/rejected/stale/noop proposal retains metadata when safely available; invalid selected refs fail closed at coordinator.

- [x] RED: persist/reopen proposal + accepted revision with exact version/scope/content and selection; old schema migrates with null metadata; same graph and changed guidance yields noop proposal retaining new snapshot without altering accepted revision; runtime change during async proposal still yields stale; legacy callers without metadata still accepted.
- [x] Run: `node --import tsx --test tests/work-dag-planners.test.ts tests/work-orchestration-store.test.ts`. Expected: new assertions fail on absent metadata.
- [x] GREEN: additive SQLite columns for both tables; update inserts and row readers, validate snapshot/selection at store boundary, maintain existing CAS transaction; avoid duplicate authoritative metadata or mutating historic rows.
- [x] Run targeted tests; expected exit 0.

### Task 4: Review and repository verification

**Files:** plan, changed implementation/tests only.

- [x] Compare diff against section 6.7, confirm scope and version provenance, no direct runtime authority, no fixed role ordering, no unrelated changes.
- [x] Run full Node test suite: expected exit 0; record count and any failures.
- [x] Run TypeScript build, Prettier check and ESLint: expected exit 0; record warnings. npm is not installed in this WSL2 checkout, so invoke the configured local binaries directly.
- [x] Final self-review (independent subagent unavailable in this Runner); fix critical/important findings with RED→GREEN and full suite.
- [x] Report exact changed files and verification, outstanding Skill/Knowledge integration, live model acceptance and deployment status. Preserve existing working tree changes.

## Execution notes

The built-in first increment intentionally does not add a second administrative content lifecycle. The provider interface is the boundary for later wiring into existing approved Skill/Knowledge retrieval and governance. It does not authorize an arbitrary scope claim. Any unknown scope is excluded. Selection denotes explicit model-reported references, not proof of compliance or successful execution. Existing graph validation remains mandatory.

## Execution ledger (2026-12-19)

- Task 1: RED missing module; GREEN 3 catalog tests (scope, digest, selection).
- Tasks 2/3: RED missing guidance-aware method and durable snapshot; GREEN 87 targeted tests, including model protocol and SQLite reopen. Additional noop/stale and old-schema migration assertions passed.
- Final regression: full repository suite and TypeScript/Prettier/ESLint checks passed in the parent capability-adoption implementation run.
- Ruling: tasks 2 and 3 integrated as one coordinated cross-layer change because coordinator forwards typed store metadata; no intermediate type-invalid checkpoint. The existing frozen runtime digest remains unchanged and the guidance snapshot has a separate digest.
- Independent reviewer: important finding on raw repository ID fallback when routing was denied. RED regression reproduced scope leak; GREEN after restricting repository scope to resolved authorized policy context. Organization/team IDs are not resolved by this provider and therefore fail closed; future managed provider must resolve them before including scoped entries.
- Deferred minor: whitelist exact dynamic catalog schema and aggregate UTF-8 payload before exposing an untrusted Skill/Knowledge provider. Current catalog is trusted built-in/injected code.
- Two full regressions (including scope regression and migration): each 1367 passed, 0 failed. Build, format check, and lint exit 0 (690 warnings on initial lint; one new redundant assignment removed; changed engine scoped lint clean, final build and formatting exit 0). Independent reviewer important finding resolved and covered by regression.
- No commit, push, merge, deployment, or runtime restart. Existing P0.1/P0.2 working-tree changes preserved.
