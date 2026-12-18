# Capability, Execution Contract, and Evidence Architecture Design

> Status: Draft for user approval. No implementation changes are authorized by this document alone.
>
> Date: 2026-12-17
>
> Scope: Generalize Dynamic DAG execution contracts across command-configured and plugin-implemented capabilities without replacing the existing Work / RequirementSnapshot / DAG / Evidence architecture.

## 1. Intent

Evolve Team Skill Hub into a general-purpose execution platform in which user intent is expressed independently from the mechanism used to perform work and the proof used to establish its result.

The platform must support two ways to provide execution capability:

1. **Configuration-driven providers** for bounded, declarative operations such as build commands, test runners, format checks, and other predictable command execution.
2. **Plugin-driven providers** for complex operations that need application code, domain logic, external APIs, specialized validation, or richer lifecycle behavior.

Both provider styles must use one platform-owned contract model and one deterministic DAG validation / output validation / Evidence validity pipeline. A new tool, command, test framework, or integration must not require adding a new hard-coded DAG node kind or a new special-case branch to the Planner or Validator.

The goal is not to make every operation a plugin. It is to keep simple work easy to configure while allowing complex work to be implemented cleanly, without creating two orchestration systems.

## 2. Current State and Confirmed Gaps

The current implementation already has most of the durable primitives required for this evolution:

- `WorkRequirement` and immutable `RequirementSnapshot` capture typed user/source intent and policy obligations (`work-dag-requirements.ts`).
- `DagObligation` separates the condition under which an obligation applies from its satisfaction predicate (`work-dag.ts`).
- Repository `VerificationPolicyStep` declares configured verification commands, step IDs, evidence types, and timeouts (`verification-policy.ts`, `source-repository.ts`).
- `WorkDagOutputContractSnapshot` declares Fact, Evidence, and Artifact schemas, authorized producers, verifier identity, scope, and validity requirements (`work-dag-output-contracts.ts`).
- `validateNodeOutputs()` rejects outputs that do not match the pinned output contract.
- DAG output persistence records source execution, subject/resource identity, contract digest, policy digest, requirement-semantics digest, and environment identity (`work-orchestration-store.ts`).
- `isCurrentDagOutput()` evaluates whether historical output remains valid for the current subject, resource, environment, policy, and requirement semantics.
- The `VerificationDagAdapter` resolves configured steps and dispatches them through the existing ExpertTask / Worker verification path (`work-dag-expert-adapters.ts`).

The gap is the contract between these existing mechanisms:

1. Repository verification configuration describes executable steps and their `evidenceType`, while DAG Output Contracts independently describe which node kind/capability may produce each Evidence type. Their relationship is partly inferred from names rather than represented by one immutable execution contract.
2. `WorkRequirement` can require an Evidence type such as `ctest`, but it does not independently express the distinction between the required result (tests pass) and a required execution method (must use CTest). Treating `ctest` as both the method and the Evidence category creates accidental name coupling.
3. Verification result details such as `stepId`, exit code, and duration are present in `VerificationEvidenceResult` but are not all retained in the projected DAG Evidence record. The audit trail cannot always explain which concrete configured step produced a generic proof.
4. Built-in Agent, Verification, Review, Publication, Change Request, and External Action adapters construct outputs through different paths. The output validator is shared, but output declarations and provider identity are not yet described through one extensible provider contract.
5. Legacy `work_evidence` and Dynamic DAG `work_dag_evidence` coexist. They have different schemas and lifecycle behavior; merging the tables now would create unnecessary migration risk.

The immediate CTest planning failure is one manifestation of gap 1 and gap 2, not the complete scope of the architectural problem.

## 3. Goals

- Separate semantic Capability, concrete Execution, and resulting Evidence.
- Support declarative command providers and code-backed plugin providers through the same registry and immutable contract model.
- Keep Planner output tool-agnostic: it reasons about semantic capabilities and obligations, not arbitrary commands, credentials, or plugin implementation details.
- Keep the Validator deterministic and fail closed when no authorized execution provider can satisfy a required obligation.
- Make actual execution method and step identity auditable in Evidence without conflating them with the Evidence category.
- Preserve existing subject, resource, environment, policy, requirement-semantics, idempotency, fencing, retry, and stale-output guarantees.
- Support multi-repository execution, repeated verification, replan, no-change work, external actions, and future non-code domains.
- Keep existing Node Kind and DAG scheduling semantics stable during migration.
- Make it possible to add a new provider without adding a new built-in tool/capability enum to core orchestration code.

## 4. Non-Goals

- Replacing Dynamic DAG, RequirementSnapshot, WorkAttempt, ExpertTask, or the existing scheduler.
- Allowing the Planner to generate arbitrary shell commands or executable code.
- Allowing arbitrary third-party packages to load into the Hub process at runtime.
- Exposing an unrestricted user-facing plugin marketplace or arbitrary DAG editor in the first implementation.
- Requiring every existing adapter to migrate in one release.
- Merging `work_evidence` and `work_dag_evidence` as part of the first migration.
- Weakening existing Workflow, organization, repository, publication, approval, or security policy.
- Treating a successful process exit as proof of every semantic requirement without checking the declared postconditions.

## 5. Terminology and Separation of Responsibilities

### 5.1 Requirement

A Requirement describes **what must be true** for the Work to be considered complete, plus any explicit constraints on how that result must be obtained.

Examples:

- Tests must pass.
- Tests must be executed using CTest.
- A build must succeed for repository A and repository B.
- A security review must be accepted for the current source revision.
- A report artifact must be generated.

A Requirement must distinguish:

- **Outcome predicate**: what result is required, e.g. Evidence type `test_run` with `passed=true`.
- **Execution constraints**: mandatory or preferred method constraints, e.g. `framework=ctest`, `providerClass=command`, or `capability=verification.test`.
- **Condition and scope**: when the obligation applies and to which Work/resource/subject it applies.

The execution constraint is not itself proof of success. A CTest invocation that fails satisfies the method constraint but not the outcome predicate.

Conceptually, the durable RequirementSnapshot needs to carry method constraints separately from its satisfaction predicate, for example:

```ts
interface WorkExecutionConstraint {
  id: string;
  strength: "required" | "preferred";
  dimension: string; // e.g. "method.framework"
  operator: "equals";
  value: string;  // e.g. "ctest"
}
```

This is an illustrative shape. The implementation plan must decide whether these constraints are nested on `WorkRequirement` or represented as a separate typed collection in `RequirementSnapshot`; either way, they are versioned and included in requirement semantics digests.

### 5.2 Capability

A Capability describes **what kind of operation a provider can perform**, independent of a particular tool or implementation.

Examples:

- `verification.build`
- `verification.test`
- `verification.format_check`
- `code.analyze`
- `code.modify`
- `code.review`
- `publication.prepare`
- `publication.push`
- `change_request.create`
- `external.issue.update`

Capability IDs are semantic and stable. They are not executable command names and are not evidence types. A Capability descriptor declares its version, supported resource classes, input schema, output contract references, side-effect class, and required platform permissions.

Built-in semantic capabilities remain platform-owned and versioned. A trusted plugin may also register a namespaced capability ID (for example `vendor.domain.operation`) through the same descriptor contract, provided organization policy explicitly enables that namespace/provider. A plugin cannot invent a DAG Node Kind, bypass generic policy checks, or introduce new privilege semantics without a platform change. Adding or changing a built-in capability contract receives explicit review.

### 5.3 Execution Provider

An Execution Provider is a trusted implementation that can execute one or more Capabilities.

Two provider classes are supported:

- `config`: declarative, validated command steps executed by an existing sandbox/Worker runtime.
- `plugin`: code-backed implementation registered by the platform, with explicit version and typed input/output contract.

Providers are not tools exposed directly to the Planner. The Planner proposes a semantic Capability. The platform resolves an eligible provider from the pinned policy context and provider registry.

### 5.4 Execution Contract

An Execution Contract is the immutable, versioned declaration of **how one capability is executed** for a particular policy/resource binding.

It identifies:

- contract ID, version, and digest;
- semantic Capability ID and version;
- provider ID, provider class, and provider version;
- execution target (`hub`, `worker`, or an explicitly registered isolated service) and its trust boundary;
- typed input schema and validated parameter values or their digest;
- resource scope and required subject binding;
- execution steps or plugin operation identity;
- timeout, retry, cancellation, and idempotency behavior;
- side-effect class and required permissions;
- declared Output Contract references;
- policy/deployment/environment compatibility requirements.

The Planner may select a Capability and provide bounded semantic parameters. It cannot create or mutate an Execution Contract, choose an untrusted provider, inject a shell command, grant permissions, or alter provider trust.

A conceptual contract shape (illustrative, not the final TypeScript API) is:

```ts
interface ExecutionContractSnapshot {
  id: string;
  version: number;
  digest: string;
  capability: { id: string; version: number };
  provider: { id: string; class: "config" | "plugin"; version: string };
  executionTarget: "hub" | "worker" | { serviceId: string; trustProfile: string };
  method: Array<{ key: string; value: string }>;
  inputSchemaRef: string;
  outputContractDigest: string;
  resourceIdentity: string | null;
  permissions: string[];
  sideEffectClass: "read_only" | "workspace_mutation" | "external_mutation";
  idempotency: "idempotent" | "reconcile_before_retry" | "non_retryable";
  timeoutMs: number;
}
```

The contract snapshot is platform-generated after provider resolution. The Planner never supplies `provider`, `executionTarget`, `permissions`, `outputContractDigest`, or the final digest.

### 5.5 Output Contract

An Output Contract declares **what a successful or failed execution is allowed to emit**:

- Facts: structured observations/state.
- Evidence: proof of a requirement or gate.
- Artifacts: durable outputs such as reports, patches, commits, or publication artifacts.

Each output declaration includes the output schema, allowed producer contract(s), verifier/attester identity, scope, subject validity, resource binding, environment binding, and relevant policy/requirement semantics.

The existing `WorkDagOutputContractSnapshot` is the foundation. The target is to derive its producer authorization from pinned Execution Contracts rather than maintain a second, independently authored producer list.

### 5.6 Evidence

Evidence records **what was actually proven**, not merely what was requested or configured.

Evidence must retain, where applicable:

- semantic Evidence type and pass/fail result;
- source DAG node execution ID and Execution Contract ID/version/digest;
- provider ID/version and concrete step ID;
- verifier/attester identity;
- subject revision and resource identity;
- environment revision/image identity/digest;
- requirement-semantics digest and relevant policy digest;
- bounded execution facts such as exit code, duration, and test count;
- artifact reference or immutable output digest when applicable;
- creation time and stale/current evaluation result.

Evidence is accepted only when it is produced by an authorized execution and passes the Output Contract validator. Agent-reported claims cannot impersonate platform-verified command or plugin Evidence.

## 6. Architecture

```text
User / Source Request
        |
        v
Requirement Resolver
  - outcome predicates
  - execution constraints
  - condition / resource scope
        |
        v
Immutable RequirementSnapshot
        |
        +------------------------------+
        |                              |
        v                              v
Workflow / Org / Repo Policy     Capability Catalog
        |                              |
        +---------------+--------------+
                        |
                        v
                 DAG Planner
          proposes semantic capabilities
                        |
                        v
                Policy Validator
          - checks obligations and paths
          - resolves eligible provider contracts
          - rejects missing/unauthorized methods
                        |
                        v
              Immutable DAG Revision
              + Execution Contract refs
                        |
                        v
                  DAG Runtime
                        |
            +-----------+-----------+
            |                       |
            v                       v
      Config Provider          Plugin Provider
      - argv/steps             - typed interface
      - sandboxed              - registered code
      - Worker execution       - bounded lifecycle
            |                       |
            +-----------+-----------+
                        |
                        v
               Output Contract Validator
                        |
                        v
                Facts / Evidence / Artifacts
                        |
                        v
             Durable Output Store + Audit
                        |
                        v
            Requirement Satisfaction / Completion
```

## 7. Provider Model: Hybrid C

### 7.1 Configuration-Driven Provider

Use configuration for operations whose behavior is fully described by a bounded, declarative contract.

Initial candidates:

- build commands;
- CTest / pytest / GoogleTest / other test runner commands;
- format/lint/type-check commands;
- simple static-analysis commands;
- deterministic repository checks.

A command provider configuration may declare:

- stable step ID;
- semantic capability;
- method/framework identifier (e.g. `ctest`);
- argv array and working directory;
- bounded environment references (never literal secrets);
- timeout and resource limits;
- required/optional status;
- expected exit semantics and postconditions;
- Evidence and Artifact outputs;
- subject/resource/environment binding policy.

The first version should prefer argv execution and avoid introducing arbitrary Planner-authored shell. Existing trusted `sh -lc` repository templates may be supported through an explicit compatibility mode while new configuration uses structured argv. Shell use must be visible, trusted configuration, and never a Planner-controlled string.

Configuration validation rejects unknown fields, unsafe paths, invalid timeouts, invalid environment references, duplicate step IDs, undeclared outputs, and conflicting policy definitions.

### 7.2 Plugin-Driven Provider

Use a plugin provider when an operation needs nontrivial domain logic, a multi-step API workflow, complex reconciliation, or specialized verification.

A provider implements a platform interface conceptually equivalent to:

```ts
interface CapabilityProvider {
  descriptor(): CapabilityProviderDescriptor;
  validateInput(input: unknown, context: ProviderContext): ValidatedInput;
  execute(input: ValidatedInput, context: ProviderContext, signal: AbortSignal): Promise<ProviderResult>;
  reconcile?(input: ValidatedInput, context: ProviderContext): Promise<ProviderResult | null>;
}
```

This is a conceptual contract, not a final source signature. Exact interfaces are fixed during implementation planning.

Provider registration is trusted platform configuration/code. In the first rollout, code-backed providers are registered by the Hub/Worker application at startup and selected through operator-controlled configuration; arbitrary runtime package installation/loading is out of scope. Provider code is not loaded from an arbitrary WorkItem, Planner response, repository, or untrusted network source. Provider versions are immutable for an active execution snapshot.

A provider descriptor declares its execution target (`hub`, `worker`, or an explicitly registered isolated service). The target is part of the trust model: Hub-only credentials remain Hub-side, repository-local commands execute in the authorized Worker workspace, and a provider cannot move itself to a more privileged target. The common contract is transport-neutral; it does not require every provider to run inside the Hub process.

A plugin provider must declare its semantic Capabilities, typed input/output schemas, permissions, resource scope, side-effect/idempotency behavior, and attestation identity. It cannot bypass the shared Output Contract validator or write Evidence directly to persistence.

### 7.3 One Registry, Two Implementations

Both provider classes are exposed through one platform registry and resolution path.

The registry answers:

- Which providers implement this semantic Capability?
- Which provider versions are trusted and enabled?
- Which inputs and resource classes are supported?
- Which outputs can they produce?
- Which permissions and execution constraints do they require?
- Which provider is eligible under the pinned Workflow/organization/repository policy?

Provider selection must be deterministic for a pinned policy snapshot. If multiple providers are eligible and the request does not constrain the method, the platform applies a documented deterministic preference or rejects ambiguity; it must not silently pick a provider based on unstable registration order.

## 8. Requirement and CTest Semantics

The CTest case is the reference acceptance scenario for separating outcome from method.

### 8.1 User Requires Tests to Pass, Method Is Open

Requirement:

- outcome: Evidence type `test_run` with `passed=true`;
- execution constraint: none.

Any trusted provider authorized for `verification.test` may satisfy it, provided its output Evidence passes the contract and binds to the required subject/resource.

### 8.2 User Explicitly Requires CTest

Requirement:

- outcome: Evidence type `test_run` with `passed=true`;
- execution constraint: `method.framework = ctest`.

The Validator must find an eligible Execution Contract whose method metadata declares CTest. A pytest provider cannot satisfy this method constraint even if its tests pass. The resulting Evidence type remains `test_run`; its `passed` value represents the outcome, while provenance records `framework=ctest` and the exact step ID.

### 8.3 Repository Policy Requires Build and Unit Tests

Repository policy declares required execution contracts for build and unit tests. The RequirementSnapshot materializes the repository policy obligations and pinned contract identities. The Planner can choose when and how to arrange nodes, but cannot omit a required obligation or substitute a provider that violates a mandatory method constraint.

### 8.4 Legacy Compatibility

Existing `evidenceType: "build"`, `"unit_test"`, and custom repository evidence types are normalized through a compatibility mapping into semantic output types and method metadata. The mapping must be explicit and versioned; it must not become an open-ended alias table.

For the immediate `ctest` requirement, migration should preserve the user's explicit method constraint while mapping the result to a generic test outcome. Existing policies that intentionally use custom evidence types retain their meaning until explicitly migrated.

## 9. Planner and Validator Responsibilities

### Planner

The Planner:

- receives RequirementSnapshot, policy snapshots, Capability descriptors, current DAG state, Facts/Evidence/Artifacts, and resource/subject identities;
- proposes semantic node capabilities and bounded parameters;
- may choose among policy-authorized provider options only when the plan schema explicitly allows it;
- cannot author commands, provider code, output schemas, verifier identities, or permissions;
- cannot claim Evidence is passed without an executor result.

### Policy Validator

The Validator:

1. evaluates effective obligations from RequirementSnapshot plus pinned mandatory policy;
2. verifies that every outstanding obligation has a reachable producer path;
3. resolves each proposed semantic capability to an eligible Execution Contract under the pinned policy;
4. checks explicit execution-method constraints independently from outcome Evidence;
5. checks resource, subject, mutation, permissions, and provider trust;
6. verifies that declared outputs can satisfy the relevant obligations;
7. rejects ambiguous, missing, untrusted, or incompatible providers fail-closed.

The Validator must not require a particular tool name unless that method was explicitly required by user or policy. It must not infer that CTest is required merely because a generic test obligation exists.

## 10. Runtime and Output Validation

DAG Node Kind remains the orchestration category (`agent`, `verification`, `review`, `approval`, `publication`, `change_request`, `wait`, `external_action`). Capability and Execution Contract describe what a node does and how it does it. A new command or plugin provider does not create a new Node Kind.

At dispatch, the runtime loads the immutable Execution Contract snapshot associated with the accepted DAG revision. It does not re-resolve mutable provider configuration during an active execution.

On completion:

1. Provider returns a bounded structured result.
2. Runtime binds the result to the actual node execution, contract, subject, resource, environment, and provider identity.
3. Shared Output Contract validation checks every Fact, Evidence, and Artifact.
4. Only validated outputs are persisted.
5. Requirement satisfaction evaluates the current, non-stale outputs.

A provider result must not be allowed to override platform-owned identity fields such as source execution ID, provider identity, subject revision, resource identity, or environment binding. The platform derives these from the claimed execution context.

## 11. Evidence Validity, Provenance, and Storage

### 11.1 Validity

Retain the current validity dimensions:

- subject revision;
- resource identity / resource subject;
- requirement semantics digest;
- relevant policy digest;
- environment revision/image identity/digest;
- source execution and contract compatibility.

Add contract/provider identity to the validity decision where the contract declares it relevant. A provider implementation update must not automatically stale every historical output if the current contract explicitly accepts the old provider version; compatibility must be a declared contract rule.

### 11.2 Evidence Details

Extend DAG Evidence provenance to retain the concrete step and execution metadata currently lost during adapter projection. Use bounded scalar fields and immutable artifact references/digests. Do not persist arbitrary unbounded stdout/stderr in the Evidence row; detailed logs remain in the existing task/run diagnostics or artifact store with access control and retention.

### 11.3 Persistence Strategy

Do not merge `work_evidence` and `work_dag_evidence` in the first implementation.

- Dynamic DAG writes continue to use `work_dag_evidence` and the existing output contract snapshot.
- Legacy workflows continue to use `work_evidence` through the existing compatibility projection.
- Both paths normalize to the same domain-level Evidence semantics for consumers where safe.
- A future schema migration may consolidate persistence only after parity, migration, retention, and rollback are proven.

## 12. Policy and Configuration Snapshotting

Execution provider descriptors and resolved Execution Contracts must be pinned into the immutable Attempt / Requirement / DAG revision context before execution.

The digest must include every field that can change the meaning or authority of execution:

- provider ID and version;
- execution target and target trust profile;
- capability ID and version;
- method/framework metadata;
- validated step/operation definitions;
- input schema and relevant input digest;
- output contract references/digests;
- timeout/retry/cancellation/idempotency policy;
- permissions and resource scope;
- relevant repository, deployment, organization, and Workflow policy references.

Secret values are never part of the digest or snapshot. Only secret reference names/identities may be pinned where necessary; values are resolved at execution time through the existing credential boundary.

If provider configuration changes during an active Attempt, the current Attempt continues with its immutable snapshot. New Work or a new explicitly rebound Attempt receives the new contract. A mutable configuration update must never silently change the meaning of a running node.

## 13. Multi-Repository, Replan, Retry, and External Effects

- **Multi-repository:** each Execution Contract and Evidence output is bound to the exact resource/repository. A provider cannot borrow another repository's capability or subject.
- **Replan:** new DAG revisions may add or replace pending future nodes, but completed history and its contract snapshots remain immutable. New obligations or execution constraints create a new RequirementSnapshot revision under the existing CAS rules.
- **Retry/continuation:** retry semantics are declared by the Execution Contract. Idempotent command execution may be repeated under the same WorkAttempt subject; external effects require provider reconciliation and outcome-unknown handling.
- **No code change:** an unconditional test obligation remains runnable even if `workspace.changed=false`. A conditional test obligation is evaluated using its explicit condition.
- **External actions:** plugins declare side-effect class, idempotency key scope, reconciliation behavior, and output contracts. They use existing durable operation stores/fencing where applicable; they do not receive a shortcut to mark Work complete.
- **Environment mutation:** installation of dependencies remains governed by the existing workspace environment lifecycle. A later verification Evidence binds to the environment actually used.

## 14. Security and Trust Boundaries

- The Planner never receives provider credentials or arbitrary executable privileges.
- Configuration providers accept only validated, bounded configuration from trusted Workflow/repository/admin configuration.
- Plugin providers are allowlisted and version-pinned; no dynamic code loading from user content.
- Provider output is untrusted until platform validation succeeds.
- Provider code cannot directly persist Evidence or mutate RequirementSnapshot/DAG policy.
- The platform supplies authoritative subject/resource/environment/provider identity; provider output cannot forge it.
- Secrets are resolved only through existing Hub/Worker credential references and never copied into prompts, command logs, Evidence, or output digests.
- Mutating/external providers require explicit permissions and durable idempotency/reconciliation semantics.

## 15. Migration and Rollout

### Phase 0 — Contract Model and Compatibility Layer

- Define Capability descriptors, provider descriptors, Execution Contract snapshots, and provider registry interfaces.
- Keep existing Node Kinds and Output Contract v1 behavior.
- Add deterministic resolution and digest tests without changing production dispatch.

### Phase 1 — Verification as the First Shared Provider

- Adapt repository `VerificationPolicyStep` into config-provider Execution Contracts.
- Separate semantic test Evidence from method metadata such as CTest/pytest.
- Retain concrete step ID, exit code, duration, and test-count provenance in DAG Evidence.
- Fix the current CTest producer/path gap through the new contract resolution rather than adding a one-off alias.

### Phase 2 — Shared Runtime Dispatch and Validation

- Route Verification through the common provider interface.
- Enforce execution constraints in deterministic validation.
- Validate outputs against the contract resolved for that exact execution.

### Phase 3 — Plugin Provider Adoption

- Migrate selected complex built-in operations (starting with External Action or another bounded adapter) to the plugin provider interface.
- Preserve existing durable stores and lifecycle adapters for Publication and Change Request while exposing their provider descriptors and Output Contracts.
- Avoid migrating all adapters solely for uniformity; migrate when it reduces special cases or enables a needed capability.

### Phase 4 — Legacy Compatibility and Observability

- Keep legacy Evidence reads/writes compatible.
- Add Admin/WorkItem diagnostics that explain which Capability, provider, execution contract, step, and Evidence satisfied each obligation.
- Consider persistence consolidation only as a separate design after evidence parity is demonstrated.

## 16. Acceptance Criteria

1. A generic `tests pass` requirement can be satisfied by any trusted compatible test provider when no method is specified.
2. An explicit `must use CTest` requirement can only be satisfied by a provider contract declaring CTest; pytest or another runner cannot substitute.
3. The test outcome Evidence type remains semantic (e.g. `test_run`) and is not named after the executable tool; pass/fail remains a separate result field.
4. Repository build/unit-test policies produce pinned Execution Contracts and mandatory obligations.
5. The Planner cannot invent a command, provider, verifier identity, permission, or Evidence output.
6. The Validator rejects a missing provider path, incompatible method, unknown output, untrusted provider, or resource mismatch.
7. A config provider and a plugin provider can both satisfy the same semantic Capability when policy permits them, through the same runtime and output validation path.
8. Evidence preserves step ID, provider/contract identity, subject/resource/environment, and bounded result metadata.
9. Evidence becomes stale when the relevant subject, policy, requirement semantics, resource, or environment changes according to its contract.
10. A provider configuration change cannot mutate an active execution snapshot.
11. Replan, retry, no-change, multi-repository, and external-outcome-unknown semantics remain correct.
12. Existing Dynamic DAG and legacy WorkItem records remain readable and valid through the migration.
13. Existing `work_evidence` and `work_dag_evidence` are not merged in this rollout.

## 17. Test Matrix

| Area | Scenario | Expected behavior |
|---|---|---|
| Capability resolution | Two trusted providers implement `verification.test` | Deterministic eligible provider selection or explicit ambiguity rejection |
| Method constraint | User requires CTest, only pytest provider exists | Plan rejected; no substitution |
| Method constraint | User requires CTest, CTest config provider exists | Contract resolves and execution can be planned |
| Outcome | CTest exits nonzero | Method executed, outcome Evidence failed |
| Output trust | Agent reports `test_run` without trusted verifier | Output rejected |
| Config provider | Unknown field, unsafe argv/path, invalid timeout | Configuration rejected before execution |
| Plugin provider | Unregistered or version-drifted provider | Execution rejected or remains bound to pinned version |
| Output schema | Provider emits undeclared Evidence/Fact/Artifact | Output rejected |
| Provenance | Verification step returns result | DAG Evidence retains step ID, exit code, duration, and contract identity |
| Subject | Workspace changes after verification | Prior Evidence stale for new subject |
| Resource | Repo A evidence used for Repo B obligation | Rejected / unsatisfied |
| Environment | Verification environment changes | Evidence validity follows pinned environment contract |
| Requirement revision | New mandatory method constraint added | Prior incompatible Evidence cannot satisfy it |
| Replan | Pending plan changes after new Fact | Completed execution contracts/history remain immutable |
| Retry | Config command safely retries | Same WorkAttempt semantics and idempotency preserved |
| External action | Plugin request times out after side effect | Outcome unknown; reconciliation required before retry/completion |
| No-change | Unconditional test obligation and no code changes | Test still executes |
| Legacy | Existing v1 DAG Evidence / `work_evidence` row | Readable under compatibility rules; no silent reinterpretation |

## 18. Open Implementation Decisions

These are intentionally left for the implementation plan after design approval:

- Exact TypeScript interfaces and schema validation library boundaries.
- Whether the initial registry is a static built-in registry plus immutable operator configuration, or whether a persisted registry is needed immediately. Prefer static code registration plus pinned configuration until a real use case requires dynamic registration.
- Exact migration fields for `work_dag_evidence` and DAG execution records.
- The precise mapping of existing custom `evidenceType` values into semantic Evidence categories.
- Which first complex adapter should become the initial plugin-provider reference implementation.
- How Admin UI exposes provider availability and contract provenance; the first rollout may use existing diagnostics before adding new UI.

## 19. Approaches Considered

### A. Evidence Alias Mapping

Map legacy names such as `ctest` or `unit_test` into explicit method metadata and semantic Evidence types such as `test_run`.

- Advantages: smallest immediate fix and low migration cost.
- Disadvantages: conflates execution method with result type, does not generalize to provider trust, execution provenance, multiple outputs, or complex operations.
- Decision: rejected as the target architecture; a small compatibility mapping may exist only during migration.

### B. Declarative Execution Contracts Only

Represent every capability as configuration containing commands and output declarations.

- Advantages: simple registration and deterministic validation; excellent for build/test/lint.
- Disadvantages: complex API workflows, reconciliation, specialized validation, and domain logic become awkward or unsafe when forced into static configuration.
- Decision: retained as one provider class, not the only provider model.

### C. Hybrid Configuration + Plugin Providers (Selected)

Simple bounded operations use validated declarative configuration; complex capabilities use trusted code-backed providers. Both register semantic capabilities and immutable Execution/Output Contracts and use the same DAG Runtime, Validator, Evidence model, and completion evaluation.

- Advantages: balances ease of configuration with extensibility; avoids one-off tool enums and avoids turning every simple command into a plugin.
- Disadvantages: requires a well-defined provider registry and contract validation boundary; migration must preserve current snapshots and evidence semantics.
- Decision: selected by the user on 2026-12-17.

## 20. Architectural Invariants

1. Requirement defines the obligation; Capability describes an operation; Execution Contract defines its authorized method; Output Contract defines permitted outputs; Evidence records actual proof.
2. A tool name is not automatically a Capability or Evidence type.
3. Planner proposes intent-level graph structure; the platform resolves and validates executable contracts.
4. No provider output is trusted until validated against the immutable contract for the actual execution.
5. All current subject/resource/environment/policy/requirement digest guarantees remain authoritative.
6. Config and plugin providers converge before DAG persistence and diverge only at their implementation boundary.
7. No new built-in node kind is introduced solely for a new tool or provider.
8. Legacy records remain immutable historical facts; migration must not reinterpret them silently.


## 21. Implementation Status (2026-12-17)

The first implementation slice is integrated in the existing Dynamic DAG runtime; it does not introduce a second orchestration path.

- **Capability/provider model:** closed descriptors, deterministic digests, immutable execution-contract snapshots, and a startup-registered trusted provider registry are implemented. Plugin registration validates provider class, descriptor identity, version, permissions, and implementation presence.
- **Verification config provider:** repository verification steps are normalized into semantic `verification.build` / `verification.test` capabilities. The validator fails closed when a typed required build/test Requirement has no configured execution provider; workflow/repository policy steps are separately normalized and pinned into the accepted DAG revision. Explicit method constraints such as CTest are checked independently from semantic outcome Evidence; the selected provider, method, input/output digests, resource, and timeout are pinned to the accepted DAG revision.
- **Evidence provenance:** DAG Evidence carries step ID, provider ID/version, and execution-contract key/digest. The fields are additive; legacy rows remain readable and the two Evidence stores remain separate.
- **Plugin reference adapter:** External Action is now registered and resolved as a trusted plugin provider while retaining its existing durable DAG execution, correlation/idempotency, outcome-unknown, and reconciliation behavior. Explicit `external_outcome_unknown` results are preserved in both execute and reconcile paths rather than downgraded to failure; unresolved reconciliation leaves the durable operation blocked until a conclusive result arrives. Its declared Fact/Artifact outputs are included in the accepted Output Contract and bound to the pinned provider execution contract. Before dispatch/reconciliation, runtime compares the exact Capability/Provider descriptor digests, input digest, output-contract digest, resource, schema ref and timeout against the accepted snapshot. Provider identity is attached by the platform, not accepted from the planner's output.
- **Diagnostics:** WorkItem detail now exposes a joined view from user/workflow obligations through node capability, provider, immutable execution contract, method/step, and matching Evidence, including stale/current status. Evidence is linked only when provider ID/version and execution-contract ID/digest match the pinned contract. Existing Evidence projections remain available.
- **Compatibility:** historical v1 Output Contract snapshots remain verifiable; legacy external-action policy records without provider metadata retain their previous node-bound output behavior and are not silently rewritten. New registered providers must include the pinned provider metadata.
- **Validation:** final `npm run check` passed format, lint (686 warning-only findings, 0 errors), TypeScript build, and the full test suite (1,325 tests, 0 failures). `git diff --check` passed. Whole-change self-review found no unresolved Critical/Important issue; an independent reviewer was not invoked because no reviewer dispatch tool is available and external Claude/Codex invocation requires explicit user confirmation. No live GitLab Issue/WorkItem was triggered; no deploy, restart, push, or commit was performed.

This is an implementation status note, not a claim that every future provider or every acceptance-matrix environment has been exercised. Remaining follow-up is to expand integrated failure/forgery and multi-resource/replan scenarios where the plan marks them deferred, then perform the final whole-change review before phase acceptance.
