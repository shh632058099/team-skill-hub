# Deployment Workspace Authorization Implementation Plan

> **For agentic workers:** Use TDD and verify each component before integration.

**Goal:** Allow task authorization to override a Deployment default, defaulting to forbidden.

**Architecture:** Persist an optional default on Deployment. Preserve task omission through submission and GitLab configuration, resolve the effective authorization against the selected Deployment before planning, and freeze it with Work policy. Preserve idempotency and explicit overrides.

**Tech Stack:** TypeScript, SQLite, Node test runner, Admin UI.

**Spec:** `docs/superpowers/specs/2026-12-30-deployment-workspace-authorization-design.md`

## Global Constraints

- Explicit task authorization wins; otherwise deployment value wins; otherwise forbidden.
- Existing Work snapshots do not change; no webhook payload may grant permission.
- No commits without user request.

## Review Focus

- Auto-routing and runtime profile selection must agree on effective access.
- Replayed submissions remain idempotent across configuration changes.
- Existing databases and old clients retain safe defaults.
- Explicit forbidden differs from omitted values at every submission boundary.
- Retry and replan cannot silently change a frozen authorization.

## Tasks

1. Add tested Deployment persistence, validation, Admin UI, and documentation. Verify old deployment records and old-client updates.
2. Preserve omission and explicit authorization in GitLab issue configuration and adapter; test trusted mapping and payload isolation.
3. Preserve task override and apply selected deployment default before freezing effective authorization and policy; distinguish omission in request identity. Test the complete precedence matrix, auto and explicit routing, reroutes, and idempotency.
4. Run targeted tests, TypeScript build and full suite; report failures accurately.
