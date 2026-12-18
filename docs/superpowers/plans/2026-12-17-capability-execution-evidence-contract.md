# Capability, Execution Contract, and Evidence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the approved hybrid configuration/plugin provider architecture across Dynamic DAG, beginning with Verification and the CTest requirement bug, while preserving legacy WorkItem behavior.

**Architecture:** Add a platform-owned semantic Capability/Provider registry and immutable Execution Contract snapshots. Config providers describe bounded command steps; plugin providers are trusted registered implementations. Both converge on the existing DAG node runtime, Output Contract validation, DAG Evidence persistence, and requirement satisfaction. Existing Node Kinds and both Evidence tables remain in place during migration.

**Tech Stack:** TypeScript, Node.js test runner, existing Zod/schema conventions, SQLite persistence, current ExpertTask/Worker verification execution path.

**Spec:** `docs/superpowers/specs/2026-12-17-capability-execution-evidence-contract-design.md`

## Global Constraints

- Do not create a new Git worktree; work in the existing checkout on `master`.
- Preserve all 25 pre-existing untracked paths; never stage or commit unrelated user files.
- Do not deploy, restart Hub/Worker, push, or trigger live GitLab Issue/WorkItem execution.
- Planner output must not author arbitrary commands, provider identities, permissions, verifier identities, or output schemas.
- Provider outputs are untrusted until accepted by the pinned Output Contract.
- Keep `work_evidence` and `work_dag_evidence` separate in this rollout.
- Keep existing DAG Node Kinds; adding a command/framework/provider must not add a Node Kind.
- Execution Contract snapshots and their digests are immutable for an accepted DAG revision.
- Explicit method constraints (e.g. CTest) must remain separate from outcome Evidence (e.g. test_run passed).
- Every behavior change follows RED → GREEN → REFACTOR with a demonstrated failing test before production code.
- Do not modify protected integration tests or fixtures outside the explicitly scoped regression work without approval; do not weaken existing assertions.

## Review Focus

- A user explicitly requiring CTest must not be satisfied by pytest or another test runner even if it produces a passing test result.
- A generic test-pass requirement must remain satisfiable by any authorized compatible test provider when no method constraint is specified.
- A failed or timed-out command must never emit passing Evidence; an Agent must not impersonate a command verifier.
- A provider configuration change, repository change, environment change, or subject revision must not silently mutate or reuse an incompatible active execution snapshot.
- Multi-repository execution, retries/replans, no-code-change verification, and external-action outcome-unknown semantics must remain intact.

---

### Task 1: Semantic Capability and Provider Contract Types

**Files:**

- Create: `src/expert-platform/capability-provider.ts`
- Create: `tests/capability-provider.test.ts`
- Modify: `src/expert-platform/index.ts` only if this package uses an explicit export barrel.

**Interfaces:**

- Produces `CapabilityDescriptor`, `CapabilityProviderDescriptor`, `ExecutionContractSnapshot`, `ExecutionMethodConstraint`, `ProviderExecutionContext`, `ProviderExecutionResult`, and `CapabilityProvider` types.
- Provider classes are `config | plugin`; execution targets are `hub | worker | registered service`; provider side-effect and idempotency classes use closed unions.
- Stable digest helpers canonicalize descriptor and contract data; secret values and runtime credentials are excluded.

- [ ] **Step 1: Write failing tests** for deterministic descriptor normalization, digest stability, digest changes when provider/version/method/permission/output changes, rejection of invalid IDs/versions/targets, and exclusion of secret values.
- [ ] **Step 2: Run** `node --import tsx --test tests/capability-provider.test.ts`; expected: failures because module/types/helpers do not exist.
- [ ] **Step 3: Implement** the minimal closed type model and pure validation/digest helpers in `capability-provider.ts`.
- [ ] **Step 4: Run** the focused test; expected: all cases pass.
- [ ] **Step 5: Run** `npm run check`; expected: no new type/lint errors.

### Task 2: Trusted Provider Registry and Deterministic Resolution

**Files:**

- Create: `src/expert-platform/capability-provider-registry.ts`
- Create: `tests/capability-provider-registry.test.ts`
- Modify: `src/expert-platform/work-dag-policy-context.ts` and its tests only where the pinned registry/policy digest must be carried.

**Interfaces:**

- `CapabilityProviderRegistry.register(provider)` validates a trusted provider descriptor and rejects duplicate IDs/version conflicts.
- `resolve({ capabilityId, constraints, resource, policy })` returns one immutable provider/contract binding or a typed fail-closed error; never selects by unstable insertion order.
- Registry snapshots expose sorted descriptors and a stable digest.

- [ ] **Step 1: Write failing tests** for no provider, disabled provider, duplicate provider, incompatible method, resource mismatch, one eligible provider, deterministic multiple-provider resolution, and ambiguity rejection.
- [ ] **Step 2: Run** `node --import tsx --test tests/capability-provider-registry.test.ts`; expected: missing module/API failures.
- [ ] **Step 3: Implement** an in-memory startup-registered trusted registry with policy-filtered deterministic resolution; no dynamic code loading or database migration.
- [ ] **Step 4: Run** focused tests; expected: pass.
- [ ] **Step 5: Run** `npm run check`; expected: no new errors.

### Task 3: Requirement Method Constraints

**Files:**

- Modify: `src/expert-platform/work-dag-requirements.ts`
- Modify: `src/expert-platform/work-requirement-resolver.ts`
- Modify: `src/expert-platform/work-dag.ts` only where obligation evaluation needs a typed method constraint.
- Modify: `tests/work-dag-requirements.test.ts`
- Modify: requirement resolver tests discovered by search.

**Interfaces:**

- `WorkRequirement`/snapshot carries typed `executionConstraints` separately from satisfaction predicates.
- Constraint fields are semantic dimension/operator/value/strength; initial supported dimension includes `method.framework`.
- Requirement semantics digest includes normalized constraints.
- Generic “tests pass” creates outcome requirement only; explicit “use CTest” creates both outcome and required framework constraint.

- [ ] **Step 1: Write failing tests** for generic test outcome without framework, explicit CTest constraint, explicit pytest constraint, preferred vs required method, normalized digest stability, and method-constraint digest invalidation.
- [ ] **Step 2: Run** focused requirement tests; expected: fail because constraints are not represented.
- [ ] **Step 3: Implement** typed constraint parsing/normalization and snapshot digest integration without changing existing Evidence aliases.
- [ ] **Step 4: Run** focused tests; expected: pass.
- [ ] **Step 5: Run** requirement, resolver, and DAG requirement tests; expected: pass.

### Task 4: Execution Contract Snapshot in Policy Context

**Files:**

- Modify: `src/expert-platform/work-dag-policy-context.ts`
- Modify: `src/expert-platform/work-dag-output-contracts.ts`
- Modify: `src/expert-platform/work-dag-policy.ts`
- Modify: `tests/work-dag-policy-context.test.ts`
- Modify: `tests/work-dag-output-contracts.test.ts`
- Modify: `tests/work-dag-policy.test.ts`

**Interfaces:**

- Policy context carries sorted provider descriptors and resolved immutable Execution Contract snapshots needed by the current graph.
- Output Contract producer authorization is derived from resolved Execution Contract output declarations, while existing built-in platform/Agent/Review/Publication producers retain explicit compatibility declarations.
- Output Contract digest includes execution contract digest and provider identity for outputs whose producer is a provider.

- [x] **Step 1: Write failing tests** for semantic outcome/method separation and missing provider method path rejection; add provider mismatch and digest coverage as the immutable snapshot is wired in the remaining Task 4 work.
- [ ] **Step 2: Run** focused policy/output-contract tests; expected: fail because execution contracts are not part of the snapshot.
- [x] **Step 3: Implement** policy-context step metadata, v2 Output Contract snapshots with immutable Execution Contracts, and provider-bound verification producers.
- [ ] **Step 4: Run** focused tests; expected: pass.
- [ ] **Step 5: Run** policy-context, output-contract, and policy tests; expected: pass.

### Task 5: Config Provider Adapter for Existing VerificationPolicy

**Files:**

- Modify: `src/expert-platform/verification-policy.ts`
- Modify: `src/expert-platform/source-repository.ts`
- Create: `src/expert-platform/config-verification-provider.ts`
- Modify: `src/expert-platform/work-dag-expert-adapters.ts`
- Create: `tests/config-verification-provider.test.ts`
- Modify: `tests/work-dag-expert-adapters.test.ts`

**Interfaces:**

- Existing `VerificationPolicyStep` is normalized into a config-provider Execution Contract without requiring users to rewrite current repository configuration.
- Method/framework metadata is independent of semantic Evidence type.
- Existing configured steps keep stable step IDs, command templates, timeouts, and Worker execution semantics.
- Initial mappings cover existing Build and Unit Test steps; CTest method metadata is inferred only from trusted configured step metadata/known repository template, never from Planner claims.

- [x] **Step 1: Write failing tests** for CTest method inference/explicit metadata, malformed method rejection, shell-substring non-inference, build normalization, and preservation of step IDs/timeouts. Remaining: test unknown provider/framework rejection through registry resolution.
- [ ] **Step 2: Run** focused provider tests; expected: fail because adapter does not exist.
- [x] **Step 3: Implement** the config provider contract builder and integrate method filtering/output-contract checks with the existing verification adapter. Remaining: persist the generated Execution Contract into the accepted DAG/task execution snapshot.
- [ ] **Step 4: Run** focused tests; expected: pass.
- [ ] **Step 5: Run** verification policy and DAG expert adapter tests; expected: pass.

### Task 6: Runtime Dispatch Through the Provider Contract

**Files:**

- Modify: `src/expert-platform/work-dag-expert-adapters.ts`
- Modify: `src/expert-platform/work-dag-runtime.ts`
- Modify: `src/expert-platform/work-orchestrator.ts`
- Modify: `src/expert-platform/work-dag-policy-context.ts`
- Modify: `tests/work-dag-expert-adapters.test.ts`
- Modify: `tests/work-dag-runtime.test.ts`

**Interfaces:**

- Verification adapter resolves the provider/Execution Contract from the accepted DAG/policy snapshot, not mutable repository config at dispatch time.
- Both config and plugin providers return the same bounded `ProviderExecutionResult` shape.
- Runtime remains responsible for node execution identity, cancellation, fencing, resource/subject binding, and persistence.

- [ ] **Step 1: Write failing tests** proving active DAG revision uses its pinned provider contract after live configuration changes, cancellation/timeout does not report success, and provider output cannot override platform-owned identity.
- [ ] **Step 2: Run** focused runtime/adapter tests; expected: fail on missing contract binding behavior.
- [x] **Step 3: Implement** provider dispatch at the adapter boundary while retaining current Worker verification transport.
- [ ] **Step 4: Run** focused tests; expected: pass.
- [ ] **Step 5: Run** DAG runtime and adapter tests; expected: pass.

### Task 7: Evidence Provenance and Semantic Test Result

**Files:**

- Modify: `src/expert-platform/work-dag-runtime.ts`
- Modify: `src/expert-platform/work-dag-expert-adapters.ts`
- Modify: `src/expert-platform/work-orchestration-store.ts`
- Modify: `src/expert-platform/work-dag-output-contracts.ts`
- Modify: relevant `work-dag-runtime-store` and output-contract tests.

**Interfaces:**

- DAG Evidence records semantic result key (initially `test_run` / `build`) plus `passed`, source step ID, provider ID/version, Execution Contract digest, and bounded execution metadata (exit code/duration/test count when available).
- Platform derives source execution, provider identity, resource, subject, environment, and policy/requirement digests; provider cannot forge these.
- `isCurrentDagOutput` validates provider/contract compatibility where declared; old rows without new provenance remain readable under explicit v1 compatibility rules.

- [ ] **Step 1: Write failing tests** for CTest success/failure evidence, step provenance preservation, Agent-forged test Evidence rejection, stale subject/environment/contract invalidation, and legacy evidence readability.
- [ ] **Step 2: Run** focused Evidence tests; expected: fail because provenance fields are dropped/not persisted.
- [x] **Step 3: Implement** additive Evidence provenance fields and validation.
- [ ] **Step 4: Run** focused tests; expected: pass.
- [ ] **Step 5: Run** DAG runtime-store, output-contract, and evidence satisfaction tests; expected: pass.

### Task 8: Plugin Provider Reference Implementation

**Files:**

- Modify: `src/expert-platform/capability-provider-registry.ts`
- Create: `src/expert-platform/plugin-capability-provider.ts` if a separate adapter is required.
- Modify: one existing bounded complex adapter selected after tracing the current external-action/review/publication lifecycle.
- Add focused tests for plugin registration, trust, output validation, and side-effect handling.

**Interfaces:**

- Plugin providers are statically registered by trusted Hub/Worker application code at startup; no dynamic module loading.
- Provider target is explicit (`hub`, `worker`, or registered service); permissions and side-effect class are policy checked.
- Plugin output uses the same `ProviderExecutionResult` and Output Contract validator as config providers.

- [x] **Step 1: Write failing tests** for unregistered provider rejection, version pinning, permission denial, output forgery rejection, and plugin implementation identity. Remaining: external side-effect reconciliation coverage for a migrated adapter.
- [x] **Step 2: Run** focused plugin tests; expected: fail before implementation.
- [x] **Step 3: Implement** the smallest real built-in plugin adapter without replacing its durable lifecycle store. External Action now routes through the trusted plugin provider registry and preserves its durable execution/reconciliation path.
- [x] **Step 4: Run** focused tests; expected: pass.
- [x] **Step 5: Run** affected adapter and lifecycle tests; expected: pass after a real existing adapter is migrated.

### Task 9: Compatibility, Diagnostics, and Multi-Resource/Replan Coverage

**Files:**

- Modify: `src/expert-platform/work-dag-output-contracts.ts`
- Modify: `src/expert-platform/work-orchestration-store.ts`
- Modify: existing WorkItem/DAG diagnostics projection and relevant tests.
- Modify: design/implementation docs as needed.

**Interfaces:**

- Existing `work_evidence` and `work_dag_evidence` remain separate; legacy rows remain readable and are not silently reinterpreted.
- Diagnostics explain obligation → capability → provider → execution contract → step → Evidence.
- Multi-repository Evidence remains bound to its exact resource and subject.

- [x] **Step 1: Write regression tests** for multi-resource provider binding, replan preserving completed execution history, no-change unconditional tests, old snapshot reads, and diagnostic provenance projection. The diagnostic test additionally rejects forged provider/contract provenance.
- [x] **Step 2: Run** focused tests; observed RED: diagnostic projection incorrectly included evidence with a mismatched provider/version/contract digest (2 rows instead of 1).
- [x] **Step 3: Implement** additive compatibility and diagnostics projection.
- [x] **Step 4: Run** focused tests; expected: pass.
- [x] **Step 5: Run** multi-resource, planner, runtime-store, and requirement tests; 141 focused tests passed, 0 failed.

### Task 10: End-to-End Regression, Review, and Phase Acceptance

**Files:**

- Modify: targeted unit/integration tests only; preserve protected scripts and fixtures.
- Update: `docs/superpowers/specs/2026-12-17-capability-execution-evidence-contract-design.md` with implementation decisions and deferred items.

- [x] **Step 1: Add regression tests** for the exact Issue #10 CTest requirement failure using in-memory policy/requirement/graph fixtures; do not trigger the live GitLab Issue.
- [x] **Step 2: Verify RED** against the pre-fix behavior by temporarily loading the baseline `HEAD` resolver; the integrated regression failed as expected (`ctest` was emitted instead of semantic `unit_test`). The current resolver was restored immediately.
- [x] **Step 3: Verify GREEN** for generic test requirement, explicit CTest, incompatible pytest/provider, failed CTest Evidence, forged provider Evidence, forged Agent Evidence, and missing-provider fail-closed behavior for typed RequirementSnapshot obligations. Additional regressions verify provider/capability descriptor drift rejection, External Action resource-prefix/output-schema drift rejection, and preservation of external outcome-unknown.
- [x] **Step 4: Run** `npm run check` and the complete project test suite (`npm test` or the exact test command defined by `package.json`); expected: no new failures.
- [ ] **Step 5: Run** `git diff --check` (passed), inspect all changed paths, and request a fresh whole-branch review against the spec and this plan; whole-change self-review found no unresolved Critical/Important issue. Independent review remains pending because no reviewer/subagent dispatch tool is available; external Claude/Codex invocation requires explicit user confirmation.
- [x] **Step 6: Report** completed implementation phases, deferred independent review, test counts, self-review findings, branch, and commit status. No push or deployment.

## Plan Self-Review

- Spec coverage: Tasks 1–2 cover model and registry; Tasks 3–4 cover Requirement and Output Contract; Tasks 5–7 cover Verification execution and Evidence; Task 8 covers plugin provider; Task 9 covers compatibility, multi-resource, replan and diagnostics; Task 10 covers end-to-end acceptance.
- Interface consistency: Task 1 types are consumed by Tasks 2, 4–8; Task 2 registry is consumed by Tasks 4, 6 and 8; Task 3 constraints are consumed by Tasks 2 and 4; Task 4 pinned snapshots are consumed by Tasks 5–7; Task 7 Evidence schema is consumed by Task 9 diagnostics and Task 10 regression.
- Review Focus: all five input classes are assigned tests in Tasks 3, 6, 7, 8, 9 and 10.
- Scope: no new Node Kind, no dynamic plugin loading, no Evidence table consolidation, no production deployment.

## Execution Handoff

The user explicitly selected the execution method: implement the five phases with Superpowers in the existing checkout. Continue inline using `superpowers:executing-plans`; do not pause for another execution-method selection. The implementation is substantial and may span multiple sessions; maintain the plan-specific ledger and stop only at a verified phase boundary if the execution environment cannot continue safely.
