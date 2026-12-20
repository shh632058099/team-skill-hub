# Unified WorkItem Activity Projection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans and test-driven-development. Track work below.

**Goal:** Extend the existing owner-scoped wait_work activity read API with an opt-in merged timeline, without duplicating authoritative event writes.

**Architecture:** A pure read-model projector merges source pages already ordered by each source's sequence. Its composite cursor advances only delivered source IDs; ties use source kind and source ID. Late backdated activity cannot disappear behind a global timestamp cursor. Normalize event names and actors, associate ExpertTask with exact execution reference, and allowlist safe summaries rather than exposing details.

**Tech Stack:** TypeScript, SQLite existing stores, zod MCP, node:test.

**Spec:** docs/superpowers/specs/2026-12-18-dsh-studio-capability-adoption-design.md §6.3 and §10.

## Global constraints

- No new lifecycle authority, event table, or duplicate writes.
- Existing callers and followUp protocol remain compatible.
- Authorization performed before both source queries; no raw model/tool details in unified output.
- Retain independent source cursor components and do not move either cursor past undelivered source events.
- Unknown historical correlation fields stay null. No current session assigned to unrelated historical run.
- Existing branch and uncommitted modifications preserved; no commits, deployment, push.

## Task 1: Pure merged projection

- [x] Add unit tests for source ID collision/dedup, bounded interleaving, incremental replay, backdated events, actor/correlation mapping, privacy.
- [x] Run tests RED.
- [x] Implement src/expert-platform/work-activity-projection.ts.
- [x] Run tests GREEN.

## Task 2: Owner API integration

- [x] Extend existing tests/expert-platform-work-mcp-e2e.test.ts to verify timeline cursor/authorization and safe output.
- [x] Run RED.
- [x] Extend wait_work with opt-in timelineCursor; use same existing work/event stores and owner authorization; no legacy change.
- [x] Run target tests, scoped lint/format/build as feasible.

## Task 3: Review

- [x] Verify cursor advance only consumed entries, no raw details, no new writes.
- [x] Report coverage and remaining projection gaps to controller; controller runs full suite.

Implementation status: merged WorkItem/ExpertTask timeline is exposed through wait_work with an independent composite timeline cursor; legacy activity cursors remain compatible. Actor kind is taken only from an allowlisted durable actorKind value; source events are external, and WorkItem events without actor metadata remain unknown rather than being mislabeled as system. Explicit human attribution is supported. Final repository regression is rerunning.
