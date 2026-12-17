# WorkItem Shared Planner / Executor Model Configuration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make each Dynamic DAG WorkItem's Planner use the exact Expert Deployment model and credential configuration used by its Executor, including initial planning, replans, and Reruns.

**Architecture:** Extract a shared Expert model credential environment resolver used by both the Docker Executor and HTTP Planner. Resolve the model config per WorkItem from the active attempt's immutable deployment snapshot, or from the already-selected deployment policy context before the first attempt exists. Replace the process-global Planner and implicit Seed fallback with a context-aware Planner factory used identically by Server and MCP.

**Tech Stack:** TypeScript, Node.js test runner, existing `ExpertModelConfig`, Work DAG coordinator, Docker Compose.

**Spec:** `docs/superpowers/specs/2026-12-17-workitem-shared-planner-executor-model-design.md`

## Global Constraints

- Planner and Executor use the same provider, model, base URL, wire API, credential reference, and canonical secret environment variable for one WorkItem attempt.
- Existing WorkAttempt deployment snapshots are immutable and authoritative; do not resolve live Expert configuration for an existing attempt.
- Initial planning must reuse the deployment already selected for its policy context and must not perform a second independent routing decision.
- Never silently fall back to `WorkDagSeedPlanner` for a production Dynamic DAG WorkItem.
- Never persist, log, or expose raw credentials.
- Keep existing Responses and Anthropic Messages HTTP support, timeout, response-size bounds, output validation, and DAG audit behavior.
- Work directly on `master`; do not create a feature branch or worktree.
- Preserve all pre-existing unrelated working-tree changes, especially the in-progress GitLab Issue adapter changes. Stage/commit only the hunks belonging to this plan.

## Review Focus

- Initial planning before a WorkAttempt exists: Planner and the first created attempt must pin the same deployment/model fingerprint.
- Active attempt after a live Expert deployment changes: Planner must continue using the original persisted snapshot.
- Rerun without an override retains the previous/default Deployment; Rerun with an explicit valid `deploymentId` uses that Deployment only for the new Attempt and then remains pinned.
- Rerun Deployment selection is persisted durably on the replan request and survives Hub restart.
- Credential reference mapped to an environment variable that is allowed by the deployment but absent/empty in the Hub process: fail closed without logging its value.
- Two simultaneous WorkItems using different Expert models: no process-global Planner model or credential leakage.

---

### Task 1: Shared Expert Model Credential Environment Resolution

**Files:**

- Create: `src/expert-platform/model-credential-resolver.ts`
- Modify: `src/expert-platform/docker-agent-executor.ts`
- Test: `tests/expert-platform-model-credential-resolver.test.ts`
- Test: `tests/expert-platform-docker-agent-executor.test.ts`

**Interfaces:**

- Produces: `resolveExpertModelCredentialEnvName(input): string` where input contains `ExpertModelConfig`, process-allowed environment names, credential-reference mapping, and backend/wire-specific fallback policy. It validates the model allowlist, credential reference mapping, forbidden environment names, and proxy exclusions.
- Consumes: existing `ExpertModelConfig`, `DockerAgentExecutorOptions.envNames`, and `modelCredentialEnvNames`.

- [x] **Step 1: Write resolver tests first**
  - Assert explicit `credentialRef` resolves to the same configured env name for Codex/Responses and Claude/Anthropic Messages.
  - Assert missing mapping, env name not in `allowedEnvNames`, env name not in process allowlist, forbidden env names, proxy env as credential, and empty required credential fail with stable error codes.
  - Assert fallback selection preserves current Executor backend behavior when `credentialRef` is absent.
- [x] **Step 2: Run the new test and verify expected RED**
  - Run: `node --import tsx --test tests/expert-platform-model-credential-resolver.test.ts`
  - Expected: FAIL because the shared resolver module does not exist.
- [x] **Step 3: Implement shared resolver**
  - Add the typed resolver and move shared validation/selection rules into it. Allow callers to request name-only resolution for Codex config generation or require a non-empty value for outbound Planner requests.
- [x] **Step 4: Refactor Docker Executor to use the resolver**
  - Replace duplicated credential-ref selection in Codex and Claude paths without changing generated child environment behavior.
- [x] **Step 5: Run focused resolver and Executor tests**
  - Run: `node --import tsx --test tests/expert-platform-model-credential-resolver.test.ts tests/expert-platform-docker-agent-executor.test.ts`
  - Expected: PASS; existing Executor credential behavior remains unchanged.
- [x] **Step 6: Commit Task 1 changes only**

### Task 2: Persist and Apply Optional Deployment Selection on Rerun

**Files:**

- Modify: `src/expert-platform/work-dag-runtime.ts`
- Modify: `src/expert-platform/work-dag-runtime-service.ts`
- Modify: `src/expert-platform/work-orchestration-store.ts`
- Modify: `src/server.ts`
- Modify: WorkItem detail/Rerun UI components discovered by repository search
- Test: `tests/work-dag-runtime.test.ts`
- Test: `tests/expert-platform-admin-e2e.test.ts`
- Test: UI Rerun interaction test if present

**Interfaces:**

- Produces: `requestRerun(..., options?: { deploymentId?: string })` and admin API body `{ expectedRevision, reason?, deploymentId? }`.
- Persists: optional `deployment_id` on `work_dag_replan_requests`; null preserves legacy/default behavior.
- Consumes: selected deployment when resolving the Rerun's initial policy context and first WorkAttempt.

- [x] **Step 1: Write failing tests first**
  - Rerun without deploymentId keeps current behavior.
  - Rerun with a valid deploymentId persists it on the request and exposes it in the returned record.
  - Invalid/foreign Expert Deployment is rejected; the original WorkItem requestedDeploymentId is unchanged.
  - Existing database schema migrates the new nullable column without losing pending/consumed requests.
  - Admin API validates and forwards deploymentId; reject blank/oversized values.
- [x] **Step 2: Run focused tests and verify expected RED**
  - Run: `node --import tsx --test tests/work-dag-runtime.test.ts tests/expert-platform-admin-e2e.test.ts`
  - Expected: FAIL because Rerun does not accept or persist a Deployment override.
- [x] **Step 3: Implement durable Rerun Deployment selection**
  - Add nullable DB column with idempotent migration; do not encode deployment selection in the reason string.
  - Validate the requested Deployment against the WorkItem's selected Expert and repository/workflow constraints.
  - Resolve Rerun policy context and initial dispatch using the persisted override; do not mutate WorkItem's original requestedDeploymentId.
- [x] **Step 4: Add UI selection only from authorized Deployments for the selected Expert**
  - Default selection is the prior/default Deployment; allow explicit selection of another Deployment.
  - Submit only deploymentId, never model name, URL, credential reference, or secret.
- [x] **Step 5: Run focused Rerun and UI tests**
  - Expected: PASS for default, explicit selection, invalid selection, and restart durability.
- [x] **Step 6: Commit Task 2 changes only**

### Task 3: Resolve the Correct Model Snapshot for Each Planner Invocation

**Files:**

- Modify: `src/expert-platform/work-dag-policy-context.ts`
- Modify: `src/expert-platform/work-dag-engine.ts`
- Modify: `src/expert-platform/work-dag-expert-adapters.ts`
- Modify: `src/expert-platform/work-dag-model-client.ts`
- Test: `tests/work-dag-policy-context.test.ts`
- Test: `tests/work-dag-engine.test.ts`
- Test: `tests/work-dag-model-client.test.ts`
- Test: `tests/work-dag-expert-adapters.test.ts`

**Interfaces:**

- Produces: `WorkDagPolicyContextResolver.resolvePlannerModelConfig(work, workflow, policyContext): { modelConfig: ExpertModelConfig; deploymentId: string; deploymentConfigVersion: number }`.
- Produces: a context-aware Planner factory interface that resolves `{ planner, timeoutMs }` from a `WorkDagPlannerContext` carrying the selected non-secret `ExpertModelConfig`.
- Consumes: `WorkAttemptRecord.dispatchBinding.deploymentSnapshot.executor.modelConfig`, `WorkDagPolicyContext.deployment`, and Task 1's credential resolver.

- [x] **Step 1: Add failing tests for snapshot selection**
  - Active attempt test: model config comes from persisted `dispatchBinding.deploymentSnapshot.executor.modelConfig`, even if the live Expert deployment has changed.
  - Initial planning test: when no attempt exists, model config comes from the deployment identified by the already-resolved `policyContext.deployment`; assert deployment ID and config version match.
  - Missing snapshot/model config and deployment-version mismatch fail with explicit bounded error codes.
- [x] **Step 2: Run focused tests and verify expected RED**
  - Run: `node --import tsx --test tests/work-dag-policy-context.test.ts tests/work-dag-engine.test.ts`
  - Expected: FAIL because model selection is not exposed to the Planner context yet.
- [x] **Step 3: Implement snapshot selection without changing persisted policy snapshots**
  - Add the resolver method to `WorkDagPolicyContextResolver`. For active attempts, read only the pinned dispatch binding. For first planning, use the deployment already named by the resolved policy context and verify its config version; do not call dispatch routing a second time.
  - Keep `ExpertModelConfig` ephemeral in the in-memory `WorkDagPlannerContext`; do not add raw deployment configuration or secrets to `WorkDagPolicyContext` or requirement snapshot JSON.
- [x] **Step 4: Add Planner factory support to the Coordinator**
  - Resolve one Planner instance per invocation from the context's model config. Use that instance's identity/version for failure records, proposal records, and revision audit metadata. Keep static Planner injection available for deterministic unit tests.
  - Ensure timeout handling and abort behavior remain unchanged.
- [x] **Step 5: Enforce first-attempt snapshot parity**
  - Add a non-secret model-config fingerprint to Planner identity/version. In `WorkDagExpertAdapter.ensureAttempt`, compare the newly pinned attempt's deployment ID, config version, and model-config fingerprint with the Planner selection that produced the current DAG revision. Reject a mismatch before dispatching an Executor task.
- [x] **Step 6: Run focused policy, engine, adapter, and model-client tests**
  - Run: `node --import tsx --test tests/work-dag-policy-context.test.ts tests/work-dag-engine.test.ts tests/work-dag-expert-adapters.test.ts tests/work-dag-model-client.test.ts`
  - Expected: PASS; active-attempt, initial-planning, and first-attempt parity cases are covered.
- [x] **Step 7: Commit Task 2 changes only**

### Task 4: Replace Global Planner Configuration and Seed Fallback in Both Runtime Entrypoints

**Files:**

- Modify: `src/expert-platform/work-dag-model-client.ts`
- Modify: `src/server.ts`
- Modify: `src/mcp.ts`
- Test: `tests/work-dag-model-client.test.ts`
- Test: `tests/expert-platform-work-mcp-e2e.test.ts`
- Test: `tests/expert-platform-mcp-e2e.test.ts`

**Interfaces:**

- Produces: one shared `createWorkDagPlannerFactory(env, fetchImpl?)` used by both Server and MCP.
- Consumes: Task 1 shared credential resolver and Task 2 context-aware Planner factory interface.

- [x] **Step 1: Add failing factory tests**
  - Assert Planner uses `EXPERT_MODEL_CREDENTIAL_REFS_JSON` and `EXPERT_MODEL_ENV_NAMES`, not Planner-specific model/credential JSON variables.
  - Assert Planner endpoint/model/wire API and auth header come from the WorkItem's `ExpertModelConfig`.
  - Assert invalid or missing credential fails closed.
- [x] **Step 2: Run focused test and verify expected RED**
  - Run: `node --import tsx --test tests/work-dag-model-client.test.ts`
  - Expected: FAIL because the per-WorkItem factory and common env contract do not exist.
- [x] **Step 3: Implement common Planner factory**
  - Construct `HttpWorkDagPlannerModel` from the per-WorkItem model config and shared credential resolver. Keep existing endpoint construction, response extraction, size limits, and HTTP error behavior.
  - Include a stable non-secret config fingerprint in Planner identity/version.
- [x] **Step 4: Wire identical factory in Server and MCP**
  - Remove imports and implicit construction of `WorkDagSeedPlanner` from production runtime paths.
  - Both entrypoints must pass the same shared factory and common credential configuration to `WorkDagPlannerCoordinator`.
  - Preserve explicit Seed Planner use in tests only.
- [x] **Step 5: Run focused runtime and model-client tests**
  - Run: `node --import tsx --test tests/work-dag-model-client.test.ts tests/expert-platform-work-mcp-e2e.test.ts tests/expert-platform-mcp-e2e.test.ts`
  - Expected: PASS; both entrypoints use the same factory and no implicit Seed fallback remains.
- [x] **Step 6: Commit Task 3 changes only**

### Task 5: Unify Deployment Environment Wiring and Remove Planner-Only Settings

**Files:**

- Modify: `docker-compose.yml`
- Create: `examples/deployment/expert-model.env.example`
- Create: `examples/deployment/expert-model.env.example`
- Modify: `docs/deployment/deployment-guide.zh-CN.md`
- Test: `tests/deployment-compose-config.test.ts`

**Interfaces:**

- Consumes: Task 3's common `EXPERT_MODEL_ENV_NAMES` and `EXPERT_MODEL_CREDENTIAL_REFS_JSON` contract.
- Produces: deployment documentation and Compose wiring use the common model allowlist/reference-map contract and forward the canonical credential environment variable used by the selected Expert. The existing ignored local `.env` remains untouched; Compose temporarily maps its old Planner token value to the canonical `ANTHROPIC_AUTH_TOKEN` process variable so the running installation remains compatible until the user migrates the local secret name.

- [x] **Step 1: Add failing deployment configuration assertions**
  - Assert common model allowlist and credential-ref mapping are wired to the Hub container.
  - Assert the configured canonical credential variable(s) are forwarded to the Hub, and the documented Worker configuration uses the same variable names and credential-reference mapping.
  - Assert deprecated Planner-only model/credential variables are absent from Compose and tracked examples; the legacy auth token may appear only as a Compose interpolation fallback source, never as a container environment key.
- [x] **Step 2: Run focused deployment test and verify expected RED**
  - Run: `node --import tsx --test tests/deployment-compose-config.test.ts`.
  - Expected: FAIL because Compose/examples still describe Planner-only model selection.
- [x] **Step 3: Update Compose, env examples, and deployment documentation**
  - Add a tracked example for the shared Expert model configuration, using placeholders only.
  - Document one canonical credential environment variable per credential reference; do not duplicate credential values in Planner-specific variables.
  - Retain only a Planner timeout setting if it remains operationally useful. Do not modify the local ignored `.env`; document the temporary token alias and eventual rename to `ANTHROPIC_AUTH_TOKEN`.
- [x] **Step 4: Run deployment/configuration tests**
  - Expected: PASS; Hub and Worker share the credential mapping contract and no Planner-only model config remains.
- [x] **Step 5: Commit Task 4 changes only**

### Task 6: Full Regression, Audit, and Final Review

**Files:**

- Review all changes from Tasks 1–5.
- Add/adjust tests only for concrete regression gaps found during verification/review.

- [x] **Step 1: Run format check and lint**
  - Run: `npm run format:check && npm run lint`
  - Expected: exit 0.
- [x] **Step 2: Run TypeScript build**
  - Run: `npm run build`
  - Expected: exit 0.
- [x] **Step 3: Run complete test suite**
  - Run: `npm test`
  - Expected: all tests pass.
- [x] **Step 4: Verify acceptance criteria against code and tests**
  - Check Claude and Codex model parity, initial planning, active attempt immutability, Rerun/rework, missing credential fail-closed behavior, cross-WorkItem isolation, both runtime entrypoints, and secret redaction.
- [x] **Step 5: Review final diff and working-tree preservation**
  - Confirm only files/hunks belonging to this plan are staged/committed; preserve unrelated GitLab Issue adapter work already present before implementation.
  - Confirm no credential values, local `.env` changes, or generated artifacts entered commits.
- [x] **Step 6: Perform final code review**
  - No subagent dispatch tool is available in this harness; perform a separate reviewer-style pass using `requesting-code-review/code-reviewer.md` and record that it is a self-review, not an independent review.
