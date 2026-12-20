# Dynamic DAG Primary Resource Auto-Routing Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Dynamic DAG use one authoritative primary repository identity after auto-routing so review facts, conditional verification, environment binding, and completion evaluate against the same resource.

**Architecture:** Derive the primary DAG resource from the explicit Work repository when present, otherwise from the pinned RequirementSnapshot policy-context repository. Fail closed when both are present but disagree. Reuse that resolver everywhere the store canonicalizes `workspace` to a repository resource.

**Tech Stack:** TypeScript, Node.js built-in test runner, SQLite.

**Spec:** `docs/superpowers/specs/2026-11-24-dynamic-runtime-dag-work-orchestration-design.md`

## Global Constraints

- New Work remains bound to the `dynamic-dag` execution engine.
- Workflow remains policy/planning context, not a fixed execution sequence.
- Auto-routing may leave `work.repositoryId` null while the pinned RequirementSnapshot policy context owns the routed repository identity.
- Do not change planner repair semantics unless the resource-identity regression proves it necessary.
- Preserve multi-resource behavior; do not infer a primary repository from arbitrary `resourcePolicies` entries.

## Review Focus

- Auto-routed single-repository Work with `work.repositoryId=null` and pinned `policyContext.repository` must canonicalize `workspace` to that repository.
- Explicit and pinned repository mismatch must fail closed rather than silently choosing one.
- No-findings conditional review must complete without build/test/MR when `workspace.changed=false`.
- Review rework must still produce a writable repair node.
- Multi-resource resource-specific subjects/evidence must not collapse onto an arbitrary repository.

---

### Task 1: Reproduce auto-routing primary-resource completion failure

**Files:**
- Modify: `tests/work-dag-pthread-lifecycle.test.ts`

- [ ] Add a test whose Work has no explicit repository, whose pinned policy context names a repository, and whose initial review returns accepted/no-change.
- [ ] Assert the Work completes in the first DAG revision with no agent/verification/publication/change-request nodes.
- [ ] Run the test and confirm it fails on current code because completion deadlocks or creates an analysis node.

### Task 2: Centralize primary-resource resolution

**Files:**
- Modify: `src/expert-platform/work-orchestration-store.ts`
- Test: `tests/work-dag-pthread-lifecycle.test.ts`

- [ ] Add a single resolver that prefers explicit Work repository, falls back to pinned policy-context repository, and throws `DAG_PRIMARY_RESOURCE_MISMATCH` when both disagree.
- [ ] Replace duplicated `work.repositoryId`-only primary-resource calculations in DAG subject/resource/output/environment paths with the resolver.
- [ ] Run the targeted pthread lifecycle tests and confirm the new regression passes while the existing rework/repair path remains green.

### Task 3: Add mismatch and suite regression coverage

**Files:**
- Modify: `tests/work-dag-pthread-lifecycle.test.ts` or the smallest existing store test file that exercises policy binding.

- [ ] Add a mismatch test proving explicit Work repository versus pinned policy repository fails closed.
- [ ] Run targeted Dynamic DAG planner/runtime/output-contract/multi-resource tests.
- [ ] Run TypeScript build and the full project test suite; report any unrelated pre-existing failures explicitly.
