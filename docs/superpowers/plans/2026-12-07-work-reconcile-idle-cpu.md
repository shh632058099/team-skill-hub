# Work Reconcile Idle CPU Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop idle Team Skill Hub from repeatedly reconciling WorkItems that cannot make progress, while preserving automatic reviewer, publication, change-request, and Dynamic DAG progress.

**Architecture:** Keep the 1s reconciliation cadence for responsive active work. Narrow the durable reconciliation candidate query to WorkItems with an automatic progress signal, and add orchestration-engine filtering so the legacy orchestrator and Dynamic DAG runtime do not scan each other's WorkItems.

**Tech Stack:** TypeScript, node:sqlite DatabaseSync, Node test runner.

**Spec:** Root-cause evidence from 2026-12-07 CPU profiling: idle server ~30-35% CPU; ~29% wall time in timer -> reconcileActive; 15 waiting_review records with no active attempt/reviewer/publication were selected each second.

## Global Constraints

- Do not increase the default reconcile interval as the primary fix.
- Human-review-only `waiting_review` must not be polled continuously.
- Automatic reviewer task completion must still be consumed.
- Legacy publication/change-request lifecycle must still progress after review acceptance.
- Dynamic DAG human review decisions must still be consumed by DAG reconciliation.
- Legacy and Dynamic DAG runtimes must only scan their own orchestration engine.

## Review Focus

- waiting_review with no automatic progress signal is excluded.
- waiting_review with publication lifecycle state remains eligible.
- dynamic-dag waiting_review with a current review decision remains eligible.
- active queued/running/rework and due blocked behavior remains unchanged.
- optional engine filter preserves backwards compatibility when omitted.

---

### Task 1: Reconciliation candidate semantics

**Files:**
- Modify: `src/expert-platform/work-orchestration-store.ts`
- Test: `tests/work-orchestrator.test.ts`
- Test: `tests/work-dag-runtime.test.ts`

**Interfaces:**
- Extend `listReconciliationWorkIds(now?, limit?, orchestrationEngine?)`.
- No database schema change.

- [ ] Add failing tests proving human-review-only waiting_review is excluded, publication-backed waiting_review remains included, current dynamic review decision remains included, and engine filtering works.
- [ ] Run focused tests and confirm RED.
- [ ] Implement the minimal SQL candidate predicate.
- [ ] Run focused tests and confirm GREEN.

### Task 2: Runtime engine isolation and performance verification

**Files:**
- Modify: `src/expert-platform/work-orchestrator.ts`
- Modify: `src/expert-platform/work-dag-runtime-service.ts`
- Test: `tests/work-orchestrator.test.ts`
- Test: `tests/work-dag-runtime.test.ts`

**Interfaces:**
- Legacy `WorkOrchestrator.reconcileActive` calls candidate query with `legacy-single-node`.
- `WorkDagRuntime.reconcileActive` calls candidate query with `dynamic-dag`.

- [ ] Add/adjust failing tests proving each runtime visits only its engine.
- [ ] Implement the engine-specific calls.
- [ ] Run focused tests.
- [ ] Run full `npm run check`.
- [ ] Deploy locally and verify idle candidate count and CPU with repeated docker stats plus a short Node CPU profile.
