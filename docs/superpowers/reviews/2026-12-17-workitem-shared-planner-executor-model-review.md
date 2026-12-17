# WorkItem Shared Planner / Executor Model Configuration — Review

**Date:** 2026-12-17
**Review type:** Superpowers reviewer-style self-review
**Independence:** Not an independent review. No subagent/code-review dispatch tool was available in this session; the implementation author performed this separate review pass and recorded the limitation.

## Scope

Reviewed the shared model configuration work across the design, implementation plan, credential resolver, Docker Executor, Work DAG policy context, Planner coordinator/factory, Server and MCP composition, Rerun API/UI, Compose wiring, and associated tests.

## Findings

### Critical / High

None identified in the reviewed diff.

### Medium

1. **Local secret-name migration remains transitional.** The ignored local `.env` was intentionally not edited. Compose maps the existing `EXPERT_WORK_DAG_PLANNER_AUTH_TOKEN` value into the canonical `ANTHROPIC_AUTH_TOKEN` process variable. The application no longer reads Planner-specific model or credential JSON. After the user migrates the secret to `ANTHROPIC_AUTH_TOKEN`, the compatibility fallback should be removed.
2. **Rerun Deployment switching is intentionally same-Expert only.** The API validates the selected Deployment against the WorkItem's Expert intent, principal and primary repository. Switching to a different Expert is not part of this Rerun control and should remain an explicit routing change.
3. **Independent review remains outstanding.** This review is self-authored and should not be represented as an independent reviewer approval.

### Low / Resolved during review

1. Default Rerun previously could auto-route to a different Deployment when the WorkItem had no explicit `requestedDeploymentId`. The policy resolver now pins default Rerun to the latest prior Attempt's Deployment and fails closed if that Deployment is no longer usable. A regression test covers the case where a newer Deployment becomes active.
2. Credential-reference parsing previously used a normal object and could accept prototype-special keys. The parser now rejects `__proto__`, `constructor`, and `prototype`; a regression test covers this.
3. The Rerun selector now derives the Expert from the requested Deployment when `requestedExpertId` is absent, so the UI can still offer eligible same-Expert Deployment choices.
4. Production Planner output first exposed an undocumented node-key assumption: the model added `task`, which strict `DagNode` validation correctly rejects. The prompt now spells out the complete node/edge JSON shape and explicitly forbids extra keys.
5. A second live Planner smoke run exposed a symbolic subject placeholder (`"current"`) where the DAG validator requires the exact current subject revision or `null`. The prompt now explicitly requires `subject=null` on every node when `work.currentSubjectRevision` is null, and otherwise the exact revision string.

## Positive observations

- Planner model selection is per WorkItem invocation, not process-global.
- Initial planning resolves the selected Deployment; subsequent planning uses the active Attempt's immutable dispatch snapshot.
- First Attempt dispatch is checked against the Deployment/config version pinned by the Planner policy context.
- Rerun persists an optional Deployment override in the replan request and does not mutate the original WorkItem routing fields.
- Planner and Executor use the same `ExpertModelConfig` credential resolver and common environment allowlist/reference mapping.
- Missing model configuration or credentials fail explicitly; production Server/MCP composition no longer silently falls back to `WorkDagSeedPlanner`.
- Secret values are not included in model fingerprints, WorkItem snapshots, or audit metadata.
- The Worker runtime and Planner share the common model environment parsing contract.
- Two WorkItems with different models/credentials are covered by an isolation test.
- A live Planner invocation against an isolated copy of the production runtime database used the production `ota-gitlab-issue-e2e` Deployment and returned an accepted 7-node proposal with no validator codes.
- A direct parity check against that same Deployment confirmed `Planner modelConfig === Executor dispatch snapshot modelConfig`, including provider, model, wire API, credential reference and allowlisted environment variable.
- After the final redeploy, the production Hub returned ready with all 3 repositories healthy; container health was healthy.

## Verification

- `npm run check`: exit 0 after both production-prompt fixes; format, lint, TypeScript build and full tests passed.
- Full test suite: 1,267 passed, 0 failed.
- ESLint reported 683 warnings and 0 errors.
- `docker compose -f docker-compose.yml -f docker-compose.expert.yml config --quiet`: exit 0.
- `git diff --check`: exit 0.
- The Hub's current Expert Deployment metadata and Worker common credential mapping were inspected without printing secret values. The current `ota` Deployment uses the `bst-router` credential reference and `ANTHROPIC_AUTH_TOKEN` allowlist; the Worker config already maps that reference to the same canonical variable.

## Production Rerun limitation

The first explicitly approved production Rerun invoked the configured Planner but returned `PLANNER_OUTPUT_INVALID` because the model emitted the unsupported `task` field. During the same Rerun request the WorkItem subsequently transitioned to terminal `cancelled`; the cancellation event contained no actor/reason details, and no active Attempt was created. The source observation currently reads `active`, so its cancellation cause could not be established from the available WorkItem history. The terminal WorkItem was not manually reopened or mutated.

A second existing candidate was not eligible for Rerun because it used the legacy single-node orchestration engine. Rather than create another production task without explicit authorization, live model validation was completed against an isolated database copy. That Planner proposal was accepted, but it does not prove a real Worker Executor dispatch. Full production Executor acceptance still requires a fresh dynamic-DAG WorkItem.

## Assessment

No unresolved critical or high-severity issue was identified in the reviewed implementation. The shared model configuration and live Planner proposal path are validated. Full end-to-end production Executor dispatch remains unverified because the approved WorkItem became terminal-cancelled and no other eligible dynamic-DAG WorkItem was available. A genuinely independent code review is still recommended before treating the review requirement as fully satisfied.
