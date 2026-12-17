# WorkItem Planner / Executor Shared Model Configuration Design

**Date:** 2026-12-17
**Status:** Draft for approval

## Intent

Dynamic DAG planning and task execution for one WorkItem must use the same model configuration selected by its Expert Deployment. The Planner must not have a second independently configured provider/model/endpoint/credential. This removes configuration drift between initial planning, later replans/Reruns, and Executor runs.

## Goals

- Resolve the Planner model from the selected deployment's `deploymentSnapshot.executor.modelConfig`; use the active WorkItem attempt's immutable `dispatchBinding` whenever an attempt already exists.
- Reuse the existing `ExpertModelConfig` contract (`providerId`, `model`, `baseUrl`, `wireApi`, `credentialRef`, `allowedEnvNames`) and the same credential-reference / environment allowlist semantics used by Executors.
- Use the exact same configured credential reference and underlying secret environment variable for Planner and Executor.
- Apply to initial planning, automatic replanning, manual replan, and Rerun/rework attempts; each attempt uses its own pinned deployment snapshot.
- Rerun defaults to the WorkItem’s previously selected Expert Deployment, but may explicitly select another valid Deployment belonging to the same Expert; the selected Deployment must be pinned to the new attempt.
- Fail closed with an actionable planner failure when the attempt has no valid pinned model config or the credential cannot be resolved. Never silently substitute `WorkDagSeedPlanner` in production Dynamic DAG execution.
- Keep secrets out of WorkItem snapshots, database records, logs, Planner identity/version metadata, and model request payloads.
- Preserve the existing Planner HTTP wire support for Responses and Anthropic Messages, timeout, response-size bounds, output validation, and audit history.

## Non-goals

- Do not add a separate Planner model selector or Planner-only credential configuration.
- Do not change expert routing, Executor backend selection, deployment snapshot semantics, DAG planning prompts, or graph validation beyond what is required to supply the shared model.
- Do not copy secret values into the database or deployment snapshot.
- Do not alter unrelated GitLab Issue adapter changes currently present in the working tree.

## Approaches considered

1. **A — Per-WorkItem Planner from the pinned Executor model (selected).** Resolve the current attempt's `deploymentSnapshot.executor.modelConfig` and construct/use the Planner model client with that config and the shared credential resolver. This gives exact configuration parity and naturally supports different Experts and new rework attempts. It is the only approach that satisfies the requirement that Planner and Executor use the same model.
2. **B — Shared configuration registry, independent Planner model selection.** Reuse parsing and credential code but allow Planner to select another model. This reduces duplicated code but still permits configuration drift, so it does not satisfy the agreed behavior.
3. **C — Keep the global Planner and only share its credential map.** This is a smaller change, but still permits different provider/model/endpoint and cannot select a different deployment's model. Rejected.

## Design

### Model selection

- Remove process-global Planner model selection as the source of truth for production Dynamic DAG planning.
- On every `WorkDagPlannerCoordinator.replan(workItemId, ...)`, use the active `WorkAttemptRecord.dispatchBinding.deploymentSnapshot.executor.modelConfig` when an active attempt exists. This is authoritative and must not be replaced by a live Expert lookup.
- Initial planning happens before the first agent node creates its WorkAttempt. In that case, reuse the exact `ResolvedDispatch` already selected by `WorkDagPolicyContextResolver` for the planner context and obtain its `deploymentSnapshot.executor.modelConfig`; do not perform a second independent routing/model selection.
- Carry a non-secret model-config fingerprint and deployment identity/version from initial planning into the first attempt creation path. `WorkDagExpertAdapter.ensureAttempt` must verify that its resolved deployment ID, config version, and model-config fingerprint match the selection used to create the current DAG revision. If they differ, fail with a bounded stale-deployment error and replan against the new selection rather than executing a different model from the one that planned the DAG.
- Validate that the attempt and deployment snapshot are present, the model config is structurally valid, and its wire protocol is compatible with the shared Planner HTTP client. `ExpertModelConfig` already limits wire API to `responses` or `anthropic-messages`; both remain supported.
- Construct a request-scoped Planner model/client from that exact config, or use a safe cache keyed by a non-secret config fingerprint. A cache must never cross configuration identities and must not retain raw credential values longer than required.
- Planner identity/version stored in DAG revisions and proposals must identify the actual selected provider/model and a stable fingerprint of the non-secret config. It must not contain credentials.

### Shared credential resolution

- Extract/reuse one resolver for `ExpertModelConfig` credential selection, environment allowlist validation, and credential reference lookup; Planner and Executor must not maintain subtly different rules.
- Use the common `EXPERT_MODEL_ENV_NAMES` and `EXPERT_MODEL_CREDENTIAL_REFS_JSON` configuration contract. The referenced environment variable name must be in both the model's `allowedEnvNames` and the process/worker allowlist, and its value must be non-empty.
- The deployment must inject the same canonical secret environment variable into the Hub process (for Planner HTTP requests) and the Worker process (for the CLI Executor). The secret is configured once in deployment secrets/environment and referenced by name; do not duplicate its value in Planner-specific variables. A temporary Compose compatibility alias may source the existing legacy Planner token variable into the canonical environment name during migration, but the application itself must never read Planner-specific model or credential variables.
- Remove the Planner-only `EXPERT_WORK_DAG_PLANNER_MODEL_CONFIG_JSON`, `EXPERT_WORK_DAG_PLANNER_CREDENTIAL_REFS_JSON`, and `EXPERT_WORK_DAG_PLANNER_AUTH_TOKEN` configuration path after migration. Keep a bounded Planner timeout setting only if it is still operationally useful; it must not select a model or credential.

### Missing configuration and failures

- If no active attempt, deployment snapshot, executor model config, credential reference, allowed environment variable, or secret value exists, record a bounded planner failure code and return no proposal. Do not fall back to a seed or a different model.
- Existing failure diagnostics must continue to redact secret values and must not log environment values.
- `WorkDagSeedPlanner` can remain as an explicit test fixture / deterministic test dependency, but must not be the implicit production fallback for a Dynamic DAG WorkItem.

### Rerun and rework semantics

- Rerun API accepts an optional `deploymentId`; omission preserves the previous/default deployment selection. The server validates the requested Deployment belongs to the WorkItem's selected Expert and is authorized/usable for the WorkItem repository and workflow.
- Persist the optional selected Deployment on the durable replan request (not in a free-form reason string), so a process restart cannot lose the selection. Existing requests migrate with a null value and retain current behavior.
- The policy-context resolver consumes the pending Rerun Deployment override when resolving the initial planning context. The same resolved Deployment is passed through to first-attempt creation; do not independently resolve or silently substitute another Deployment.
- The WorkItem's original `requestedDeploymentId` is not mutated by Rerun; only the new Attempt pins the selected Deployment.
- Each new WorkAttempt pins its own dispatch binding and deployment snapshot. When a rework attempt has not yet been created, planning uses the one resolved deployment selection that will be pinned by `ensureAttempt`; after creation, subsequent replans use that attempt's immutable snapshot. A rework that intentionally selects a new deployment therefore uses the new attempt's model.
- Existing attempts remain immutable: do not resolve current live Expert configuration during replan, because it could change the model halfway through an attempt.
- Planner configuration fingerprint must participate in Planner identity/version so DAG revision audit records accurately identify which model configuration generated each proposal.

### Runtime and deployment wiring

- Both Hub entry points (`server.ts` and `mcp.ts`) must use the same shared model factory/resolver path; avoid duplicated setup logic.
- Pass the common model credential allowlist, credential-ref mapping, and referenced secret environment variable(s) into the Hub container. Worker deployment continues to pass the same common mapping and canonical secret value to the worker runtime.
- Update the tracked Expert model env example, deployment documentation, and Compose wiring to remove Planner-only model/secret settings and document one shared Expert model configuration path. Keep the ignored local `.env` untouched; if it still contains the legacy Planner token, Compose may temporarily map that value into the canonical secret environment name.

## Security and compatibility constraints

- Never persist or emit raw tokens/API keys; snapshots contain references and configuration only.
- Validate environment variable names against the existing forbidden-name rules and allowlists; reject proxy variables as credentials.
- Preserve HTTPS/HTTP endpoint validation and current request timeouts/response limits.
- Existing WorkItems with an active attempt and a valid deployment snapshot remain plannable without changing their stored snapshot. Initial planning without an attempt uses the selected deployment snapshot already resolved for policy context and verifies that the first attempt pins the same deployment/model.
- WorkItems whose attempt snapshot predates or omits `executor.modelConfig` must fail explicitly; do not silently infer a live model because that would break snapshot reproducibility.

## Acceptance criteria

1. A WorkItem using a Claude Expert with a given `ExpertModelConfig` sends its Planner request to the same provider, model, base URL, wire API, and credential reference used by the Executor; initial planning and first-attempt creation are checked against the same deployment/model fingerprint.
2. A WorkItem using a Codex Expert does the same with its Responses configuration.
3. Two WorkItems with different Expert deployments use their respective models; there is no process-global Planner model leakage.
4. A Rerun without `deploymentId` retains the prior/default Deployment; a Rerun with a valid `deploymentId` uses that Deployment for the new Attempt. Later replans of that attempt keep using the same snapshot even if live Expert configuration changes.
5. Missing/invalid snapshot or credential produces an explicit recorded failure and never invokes `WorkDagSeedPlanner` as a fallback.
6. Credential resolution is shared with Executor behavior and rejects disallowed environment names, missing mappings, empty values, and proxy-as-credential cases.
7. Planner identity/version identifies the non-secret provider/model/config fingerprint; no secret is persisted or logged.
8. Both server and MCP runtime entry points use the same implementation.
9. Existing planner HTTP safety tests, DAG coordinator tests, and relevant deployment/configuration tests pass.

## Open implementation decisions

- Whether to construct a lightweight Planner client per replan or cache clients by non-secret model-config fingerprint. Prefer per-replan construction unless profiling demonstrates material overhead; never cache secret values independently of the process environment.
- Exact Hub-side environment injection should follow the existing deployment/worker secret-management convention, using one canonical environment variable for each credential reference.
