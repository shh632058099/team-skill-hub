# Dynamic DAG Runtime Data Model & Lifecycle Design

> Date: 2026-12-02  
> Status: Design proposal — Superpowers review completed; pending user approval  
> Scope: Team Skill Hub Expert Platform, Dynamic Runtime DAG data contracts and lifecycle  
> Change boundary: This document does not implement business-code or database changes.

## 1. Intent

Define one coherent lifecycle and validity model for the durable data produced and consumed by Dynamic Runtime DAG:

- RequirementSnapshot and effective obligations;
- DAG Revision, logical Node, and Node Execution generation;
- Fact, Evidence, and Artifact outputs;
- Subject Revision and Resource identity;
- WorkAttempt and its pinned execution/policy contract;
- WorkItem/resource-scoped mutable execution environment;
- Planner input, predicate evaluation, and Completion Gate.

The goal is not to replace the current Dynamic DAG architecture. The goal is to make its data contracts explicit so that replanning, multi-repository execution, mutable environments, restart recovery, and requirement updates cannot accidentally reuse an output outside the scope in which it is valid.

The central rule is:

> A DAG Revision explains how the Work is currently planned. It does not, by itself, make historical outputs stale or valid. An output is reusable only when its producer contract and all applicable scope/version bindings match the current Work state.

## 2. Design Boundaries

### 2.1 In scope

1. Define the difference between runtime observations (Facts), proofs (Evidence), and produced outputs (Artifacts).
2. Define producer, value-type, scope, consumer, and validity contracts for outputs.
3. Define how Requirement Semantics Digest is computed and applied selectively.
4. Define resource-scoped predicate semantics consistently across Planner, Validator, Scheduler, and Completion.
5. Bind verification evidence to the execution environment revision when the evidence depends on toolchain/runtime state.
6. Preserve historical records while preventing stale or untrusted records from satisfying current obligations.
7. Define safe compatibility and migration behavior for existing records and derived compatibility facts.

### 2.2 Out of scope

- Replacing Dynamic Runtime DAG with fixed Workflow pipelines or adding workflow-specific execution engines.
- Replacing the current Planner / Validator / Scheduler / Executor separation.
- Introducing arbitrary executable predicates or a user-defined expression language.
- Treating package installation as a business DAG node or apt capability.
- Allowing Planner or Agent output to self-certify verification, approval, publication, or other protected outcomes.
- Changing WorkAttempt/rework semantics beyond the data bindings needed to preserve their existing contract.
- Implementing schema migrations, adapters, or runtime behavior in this design-only change.
- Cross-WorkItem environment inheritance or permanent retention of mutable environment images.

## 3. Current Implementation Baseline

This section records the observed implementation. It is not a claim that every proposed contract below already exists.

### 3.1 Existing durable records

| Record | Current representation | Existing bindings |
|---|---|---|
| RequirementSnapshot | work_requirement_snapshots | Requirement revision, original request digest, requirements, unresolved items, pinned policy obligations, policy context/digest |
| DAG Revision | work_dag_revisions | DAG revision, parent, Planner/Validator identity, requirement revision, policy revision, planner input digest |
| Node Execution | work_dag_executions | Node, generation, created DAG revision, bound requirement revision, subject, resource, fence, idempotency key, result |
| Fact | work_dag_facts | Key/value, subject revision, resource identity, source execution ID, creation time |
| Evidence | work_dag_evidence | Type/pass result, subject, resource, verifier identity, artifact reference, source execution ID, requirement semantics digest |
| Artifact | work_dag_artifacts | Type/reference, subject, resource, source execution ID, creation time |
| Resource Subject | work_dag_resource_subjects | WorkItem/resource -> current subject revision |
| Decisions | work_dag_decisions | Work/DAG/Requirement/Subject revisions, action, reason, requirement IDs, policy and result references |

The existing schema already separates DAG Revision from Node Execution generation. That distinction must be retained.

### 3.2 Existing behavior worth preserving

- effectiveObligations() combines pinned policy obligations, required Work requirements, and unresolved required requirements.
- evidenceRequirementSemanticsDigest() computes a digest for obligations of one Evidence type and includes the policy-context digest.
- getDagContext() computes DAG Evidence staleness from Subject/Resource binding and the current Evidence-type requirement semantics digest.
- reconcileDagNodeResult() persists a node result and its Fact/Evidence/Artifact outputs in the same Work Orchestration transaction.
- evaluateCompletionGate() evaluates current effective obligations through typed predicates; unknown is not satisfaction.
- knownObligationProducer() already recognizes a bounded set of platform Fact/Artifact producers and rejects unknown required Fact/Artifact satisfaction paths.
- Multi-repository resources have independent workspace/subject/policy/evidence/delivery obligations; workspace is the compatibility alias for the primary repository.
- WorkAttempt policy/deployment snapshots are not silently rewritten when a new execution contract is incompatible.
- The mutable execution environment design defines WorkItem/resource-scoped environment revisions, Worker affinity, same-WorkItem inheritance, and terminal cleanup.

### 3.3 Gaps found in the current code

The following are design gaps or concrete inconsistencies to close. They are not all independent database defects; several can be corrected by sharing one contract/evaluation layer.

| Priority | Finding | Current code evidence | Required design response |
|---|---|---|---|
| P1 | Facts have no per-key contract or Requirement Semantics Digest. | work_dag_facts stores key/value/subject/resource/source execution, but no contract version or semantics digest. DagContext.factRecords omits source execution provenance. | Define typed Fact contracts and selectively bind decision/requirement-satisfaction Facts to semantics. |
| P1 | Compatibility-derived Facts can bypass output validity rules. | completionRuntimeFacts() synthesizes review.accepted, publication.succeeded, change_request.created, attempt state, and approval Facts. review.accepted is derived from the latest review decision for the current subject, without a Requirement Semantics Digest. | Derived Facts must use the same contract and validity checks as persisted node outputs; no alternate completion path may bypass them. |
| P2 | Persisted and compatibility-derived Facts are evaluated through separate paths. | evaluatePredicate() prefers factRecords whenever any record for a key exists and returns unknown if none match; it does not fall back to c.facts, where completionRuntimeFacts() projects legacy state. A resource-specific record can therefore mask a Work-scope compatibility Fact. | Normalize persisted and derived Facts into one contract-validated, scope-aware record set before evaluation. |
| P1 | Planner outstanding-obligation evaluation drops the obligation resource. | work-dag-planners.ts::outstandingObligations() calls evaluatePredicate() without obligation.resource, while Completion passes it. | Use one resource-aware evaluator in Planner, Validator, Scheduler, and Completion. |
| P2 | Fact fingerprinting is indirect rather than self-contained. | getDagPlannerInput() builds factsDigest from context.facts, but the overall planner input also includes workRevision and executionDigest (which covers node results); existing control Fact writes also advance Work revision. No current stale-proposal bug is established from this alone. | Include the ordered Fact records and provenance in the dedicated digest so the frozen context is explicit and remains correct as new platform producers are added. |
| P1 | Fact output validation checks key syntax and duplicate keys, not the declared producer/value contract. | reconcileDagNodeResult() validates Fact key format and duplicates; knownObligationProducer() is a partial map used for obligation satisfaction. | Validate every output against a versioned contract: key/type, producer capability, scope, allowed consumer, and bindings. |
| P1 | Producer-path validation is narrower than all predicate references. | validateDagProposal() checks required obligation satisfaction producers. validateGraph() checks predicate shape, but the same complete producer/path contract is not applied to Requirement conditions, Node requirements, and Edge predicates. | Validate every Fact/Evidence/Artifact reference, including its producer path and resource compatibility. |
| P1 | Dynamic DAG Evidence is not bound to mutable environment identity. | Workspace/Task execution already carries environmentRevision/environmentIdentity; legacy WorkEvidenceRecord has environmentIdentity. work_dag_evidence and work_dag_executions do not persist the corresponding environment binding. | Add environment-aware execution/evidence bindings for environment-sensitive Evidence. |
| P2 | Evidence requirement semantics are type-wide rather than resource-scoped. | evidenceRequirementSemanticsDigest() filters by Evidence type and includes the whole policyContextDigest; getDagContext() compares that digest for all records of the type. A requirement or resource-policy change in Repo B can therefore stale matching Evidence in Repo A. | Compute the digest by Evidence type + canonical Resource scope, using shared policy plus only the relevant resource policy; use a Work-wide digest only for Work-scoped Evidence. |
| P2 | Artifact predicates prove presence, not content correctness. | work_dag_artifacts stores type/reference/subject/resource/source; evaluatePredicate({kind:"artifact"}) checks matching presence. | Keep presence semantics explicit; require Evidence for content/quality requirements. |
| P1 | Work-scope Fact matching is inconsistent with Evidence/Artifact matching. | evaluatePredicate(fact) disables resource filtering when resource is omitted and accepts null-subject records; Evidence/Artifact instead resolve the Work composite subject through subjectForResource(). A resource-scoped null-subject Fact can therefore satisfy an unscoped Work predicate while equivalent Evidence/Artifact cannot. | Enforce explicit Work-scope versus Resource-scope contracts across all output types; require aggregate output for Work-level joins. |

### 3.4 Existing tests and coverage boundary

Existing tests cover typed predicate behavior, resource-bound completion obligations, multi-repository delivery obligations, Evidence requirement-semantics invalidation, stale Subject handling, unknown external outcomes, and producer checks for selected obligation types.

The targeted review did not find direct regression coverage for all of the following combined cases:

- requirement-semantic invalidation of review.accepted and other decision Facts;
- compatibility-derived Facts passing through the same validity contract;
- a non-matching persisted Fact record not masking a valid compatibility-derived Fact at a different declared scope;
- direct, deterministic fingerprint coverage for all per-resource and platform/control Fact records, even though current Work revision and execution digests indirectly cover existing write paths;
- resource propagation in Planner's outstandingObligations();
- producer validation for every Node requirement, Edge predicate, and Requirement condition;
- environment revision invalidation in the Dynamic DAG Evidence store;
- resource-scoped Evidence semantics: changing Repo B's obligation/policy must not stale Repo A Evidence of the same type, while a shared policy change must invalidate the scopes it actually affects.

These become explicit acceptance tests in this design.

## 4. Approaches Considered

### A. Add typed output contracts and selective validity bindings — selected

Keep the existing Fact/Evidence/Artifact records and their distinct meanings. Add a deterministic, versioned contract registry that defines each output key/type, permitted producer, value type, scope, consumers, and validity dimensions. Generalize the existing Evidence semantics-digest pattern to those Facts that represent requirement-scoped decisions or protected outcomes. Add environment bindings to environment-sensitive Evidence.

Advantages:
- Preserves the current architecture and historical records.
- Avoids forcing every runtime observation to become Evidence.
- Gives Planner, Validator, Scheduler, and Completion one contract source.
- Supports multi-resource and future executor capabilities without adding Workflow-specific pipelines.

Trade-off:
- Requires an explicit registry and migration behavior for old records without complete provenance.

### B. Convert every completion Fact into Evidence or Artifact — rejected

This would make some gates look more uniform, but it conflates operational state, decisions, proofs, and external outputs. It also creates unnecessary schema churn and does not solve resource scope, producer validation, environment binding, or Planner digest completeness by itself.

### C. Keep untyped Facts and patch individual call sites — rejected

This is the smallest immediate change, but each new Fact key would continue to require scattered producer, scope, and validity logic. It would leave compatibility-derived Facts and future external adapters as separate sources of truth.

## 5. Selected Architecture

The selected approach is an extension of the existing model, not a replacement.

~~~mermaid
flowchart TD
    R["RequirementSnapshot + pinned policy"] --> O["Effective obligations"]
    O --> P["Dynamic DAG Planner proposal"]
    P --> V["Deterministic Validator"]
    V --> D["Accepted DAG Revision"]
    D --> S["Scheduler / Node Execution"]
    S --> X["Executor adapters"]
    X --> C["Output Contract validation"]
    C --> F["Fact records"]
    C --> E["Evidence records"]
    C --> A["Artifact records"]
    F --> G["Shared validity and predicate evaluation"]
    E --> G
    A --> G
    O --> G
    G --> K["Completion Gate"]
    G --> P
~~~

The platform owns output contracts and validity. Planner may reason over valid outputs and propose a new graph, but it cannot create a contract, authorize a producer, or declare an output valid.

### 5.1 Identity dimensions

The model must keep these identities separate:

| Identity | Meaning | Changes when |
|---|---|---|
| WorkItem | Durable user goal and lifecycle owner | A new Work is created |
| Requirement Revision | Version of the structured user requirements and pinned policy obligations | Requirements or pinned policy context are explicitly updated |
| Requirement Semantics Digest | Digest of the effective obligations relevant to one output contract | The relevant obligation condition/satisfaction/resource/policy semantics change |
| WorkAttempt | Solution-level attempt with a pinned execution contract | Review rework or an incompatible execution/policy contract requires a new attempt |
| DAG Revision | Immutable plan view | A new proposal is accepted |
| Logical Node ID | Identity of one planned responsibility across revisions | A semantically different pending responsibility replaces it |
| Node Execution ID + Generation | One actual claimed execution | A new execution generation is explicitly created |
| Resource Identity | Repository/workspace/resource scope | A different resource is targeted |
| Subject Revision | Source/workspace content revision for a resource or Work | Source state changes |
| Environment Revision | Toolchain/runtime environment state for a WorkItem/resource | A package/environment mutation is durably materialized |
| Artifact Identity | Identity of a produced or externally created output | A distinct artifact is created |

A DAG Revision is audit provenance. It is not part of the base idempotency identity of a retained logical Node and does not invalidate outputs by itself.

### 5.2 WorkItem, WorkAttempt, and resource ownership

- WorkItem owns the current RequirementSnapshot, current DAG pointer, historical DAG revisions, resource subjects, and mutable execution environments.
- WorkAttempt owns one solution-level execution context and its pinned Workflow/Deployment/policy contract.
- A WorkAttempt change does not automatically create a new WorkItem or discard the WorkItem's resource environment.
- A mutable environment is scoped to WorkItem + Resource and follows the existing workspace Worker ownership boundary.
- A new WorkItem starts from its configured base environment; it must not inherit a previous WorkItem's mutable environment.
- If a new WorkAttempt cannot safely use the current resource environment or Worker affinity, the platform must fail closed or create an explicitly compatible environment lineage. It must not silently substitute a base image or a different Worker.

## 6. Output Contract Registry

Introduce a deterministic, versioned WorkDagOutputContractRegistry (conceptual name). It is platform-owned code/configuration, not Planner output and not a user-authored arbitrary schema.

The registry covers three related contract types:

1. Fact contracts keyed by Fact key.
2. Evidence contracts keyed by Evidence type.
3. Artifact contracts keyed by Artifact type.

Each contract declares:

- output key/type and value shape;
- allowed producer kinds/capabilities or an explicit platform source;
- allowed consumers;
- Work/Attempt/Execution/Resource/Event scope;
- required Subject/Requirement/Policy/Environment bindings;
- whether the output may satisfy a Requirement obligation;
- whether it represents latest state, an append-only event, a proof, or an artifact identity.

The registry version/digest must be pinned into the policy/validator context used to accept a DAG Revision. A restart must evaluate historical records using a known contract version, not an untracked mutable registry. Per-output validity uses the digest of the specific Fact/Evidence/Artifact contract, not the global registry digest, so an unrelated registry entry change does not invalidate every output.

### 6.1 Conceptual Fact contract

~~~typescript
interface FactContract {
  key: string;
  valueType: "string" | "number" | "boolean" | "null";
  allowedValues?: readonly (string | number | boolean | null)[];
  scope: "global" | "work" | "attempt" | "execution" | "resource" | "event";
  eventCorrelation?: "source_execution" | "wait_id" | "external_event_id" | "control_revision";
  producers: readonly {
    kind: "agent" | "verification" | "review" | "approval" |
      "publication" | "change_request" | "wait" | "external_action" | "platform";
    capability?: string;
  }[];
  consumers: readonly (
    | "requirement_condition"
    | "requirement_satisfaction"
    | "node_requirement"
    | "edge_predicate"
    | "planner_context"
  )[];
  validity: {
    subject: "none" | "work_subject" | "resource_subject";
    requirementSemantics: "none" | "required";
    policyContext: "none" | "required";
    environment: "none" | "required";
  };
  maySatisfyRequirement: boolean;
  cardinality: "latest_state" | "append_only_event";
}
~~~

This is a contract shape, not a mandate to add every field literally to every database row. Some bindings may be derived from the source execution, provided the derivation is durable, deterministic, and verifiable.

The companion Evidence and Artifact contracts are distinct:

- **EvidenceContract** declares the Evidence type, trusted producer/verifier identities and capabilities, required Subject/Resource bindings, Requirement Semantics Digest scope, relevant policy scope, Environment sensitivity, and whether a failed result is a meaningful current outcome.
- **ArtifactContract** declares the Artifact type, allowed producers, immutable versus mutable identity rules, Subject/Resource bindings, whether presence alone can satisfy an obligation, the Evidence type required for content validation, and any external-provider reconciliation requirement.

### 6.2 Producer rules

- An Agent may emit only Fact keys explicitly allowed for its Agent capability. It cannot emit review.accepted, approval, publication, or change-request outcomes unless a platform contract explicitly grants that producer.
- Verification may emit only the Facts/Evidence types registered for the verification capability and trusted verifier identity.
- Review may emit review-decision Facts and review outputs only through the Review adapter contract.
- Approval, publication, change-request, wait, and external-action Facts must originate from their corresponding protected platform adapters or registered capability handlers.
- Platform-derived compatibility Facts must declare a platform producer and retain source provenance; they do not bypass the registry.
- A key unknown to the registry is not accepted as a usable Fact. Unknown historical keys may remain visible for audit, but cannot satisfy a current predicate until migrated or re-produced under a known contract.

### 6.3 Consumer rules

Every reference in these locations is subject to contract validation:

- Requirement condition;
- Requirement satisfaction;
- Node requirement;
- Edge predicate;
- Planner-visible context.

A Fact contract must explicitly allow the consumer. A Fact that is planner context only cannot silently become a Completion predicate. A Fact that is allowed to satisfy a Requirement must also declare its scope and validity rules.

### 6.4 Producer-path validation

The Validator must check more than whether a required satisfaction key has some node of a matching kind.

- Requirement satisfaction: a valid producer or trusted platform source must be able to produce the required output for the required scope.
- Requirement condition: if the condition is not already deterministically known, the graph or an authorized external event source must be able to resolve it. Unknown conditions cannot be ignored.
- Node requirement: a producer must be reachable before the consuming Node; a Node cannot depend on its own output.
- Edge predicate: the predicate must be producible by the predecessor or its upstream path, with a compatible resource scope.
- Resource-scoped obligations: producer resource must match the obligation resource after canonicalization.
- Work-scoped obligations: a resource-specific producer is insufficient unless an explicit aggregation/join producer creates a Work-scoped output.

This does not require a new DAG node kind. An existing Agent, Verification, or trusted platform capability can act as the explicit aggregation/join producer.

False condition means the obligation is inactive. True means the satisfaction is required. Unknown remains outstanding and requires a producer/trigger path or an explicit operator-resolution path; unknown is never treated as false or satisfied.

## 7. Fact Lifecycle

### 7.1 Meaning

A Fact is a structured runtime observation, state value, decision, or event. It is not automatically trusted proof. A Fact may satisfy a Requirement only when its contract explicitly permits that use and its validity bindings match.

### 7.2 Fact categories

| Category | Example | Scope / validity |
|---|---|---|
| Resource state | workspace.changed | Resource + Subject; latest valid state for that resource |
| Execution outcome | agent.completed (if retained) | Source Node Execution/generation; not a global timeless boolean |
| Attempt state | attempt.latest_succeeded | Derived from the current WorkAttempt state |
| Decision | review.accepted | The Review node's declared Subject/Resource scope + relevant Requirement Semantics Digest |
| Approval | approval.*.approved | Exact approval scope + subject type/revision + applicable policy/requirement semantics |
| External outcome | publication.succeeded, change_request.created | Resource + source artifact/subject + external target/correlation identity |
| Control event | blocker.resolved | Immutable control event identity; not a permanent substitute for current blocker state |
| Wait event | wait.<capability> | Wait correlation/event identity; late events cannot satisfy a newer unrelated wait |

The registry, rather than the string prefix, determines the category and validity.

### 7.3 Requirement-semantic Facts

Facts that represent a decision or protected outcome used to satisfy a requirement must be bound to the semantics of that requirement.

Examples include:

- review.accepted;
- approval Facts whose required scope or approval target is part of the current obligation;
- publication/change-request outcome Facts when the current obligation constrains the target or outcome semantics.

For these Facts, compute a Requirement Semantics Digest from the current effective obligations whose satisfaction references that key, partitioned by the Fact's canonical scope (key + Resource for Resource-scoped Facts; Work scope for Work-scoped Facts). Do not let a Repo B obligation change invalidate a Repo A Fact merely because both use the same key. Include:

- the full normalized obligation condition;
- the satisfaction predicate;
- the exact Work or canonical Resource binding;
- pinned mandatory policy obligation semantics for that scope;
- relevant policy semantics derived from the pinned policy snapshot: shared Workflow/Organization policy plus only the matching Resource policy (Work-scoped outputs use the Work-wide policy digest);
- the specific Fact contract digest/version (not the global registry version, so unrelated registry changes do not invalidate this Fact).

Do not use the whole Requirement Revision as a blanket invalidation key. A metadata-only or unrelated requirement update must not invalidate unrelated Facts.

Operational Facts such as workspace.changed need not be bound to Requirement semantics unless their own contract explicitly says otherwise.

### 7.4 Fact validity evaluation

A Fact is current only if all applicable checks pass:

1. The key exists in the pinned contract registry.
2. Its value matches the declared type and allowed-value constraints.
3. Its source execution/platform event is known and is an allowed producer.
4. Its resource scope matches the predicate/obligation scope.
5. Its Subject binding matches the current Subject when required.
6. Its Requirement Semantics Digest matches when required.
7. Its Policy Context and Environment bindings match when required.
8. Its event/execution lifetime has not been superseded, cancelled, or invalidated under its contract.

For latest_state, choose the latest record among records that are valid for the requested scope and current bindings, using a deterministic ordering such as creation time plus stable record ID. A stale record from another subject, resource, or requirement must not shadow a valid current record. For append_only_event, retain the event identity and correlation; do not reinterpret an old event as current state. Because the current generic fact(key, equals) predicate does not identify a particular event, an event Fact may satisfy a predicate only when its immutable correlation is encoded in the key/contract binding or when the platform projects it into a current state Fact.

### 7.5 Compatibility-derived Facts

completionRuntimeFacts() currently synthesizes several Facts from legacy Work/Review/Publication/Approval stores. These are compatibility projections, not a second trust model.

They must be routed through the same contract evaluation:

- review.accepted cannot be derived solely from “latest review decision for current Subject” when the current obligation requires a different Requirement Semantics Digest.
- publication.succeeded and change_request.created must retain their source publication/change-request identity, resource, and applicable target/policy binding.
- attempt.latest_succeeded remains an Attempt-state Fact and is evaluated against the current Attempt contract.
- Approval Facts remain scoped to the exact approval scope and Subject/Artifact target.

A compatibility projection that cannot prove the required binding is unknown for the current Dynamic DAG obligation. It must not be promoted to true merely because a legacy row exists.

## 8. Evidence Lifecycle

### 8.1 Meaning

Evidence is a proof that a specific verification or gate was satisfied. Evidence must come from a trusted verifier or protected platform adapter. An Agent's prose or self-reported test result is not trusted verification Evidence.

### 8.2 Required bindings

An Evidence record carries, directly or through a verifiable source-execution reference:

- WorkItem and Evidence identity/type;
- pass/fail result;
- Subject Revision;
- Resource identity;
- source Node Execution ID and generation;
- verifier identity/version/capability;
- Requirement Semantics Digest for the relevant Evidence type and canonical Resource scope;
- relevant shared and Resource policy semantics digest derived from the pinned policy snapshot;
- Evidence contract digest/version;
- Environment identity/revision when the Evidence depends on toolchain/runtime state;
- artifact reference where applicable;
- creation time and contract version.

### 8.3 Evidence currentness

Evidence is usable only when:

- it is from an allowed trusted producer;
- it is bound to the current Subject for the same Resource;
- its Requirement Semantics Digest matches the current effective obligations for that Evidence type and the same Work/Resource scope;
- its relevant policy semantics and Evidence contract digest match the pinned contract;
- its Environment binding matches the current environment when the Evidence contract is environment-sensitive;
- its verifier/policy identity remains accepted by the pinned contract.

A failed Evidence record is still a current result if its bindings match; it must evaluate false and trigger the configured repair/replan behavior. It must not disappear merely because it is a failure.

### 8.4 Environment-sensitive Evidence

Build, unit-test, integration-test, static-analysis, and similar verification Evidence is environment-sensitive when its result depends on the toolchain/runtime environment.

When a WorkItem/resource environment advances from rN to rN+1:

- prior environment-sensitive verification Evidence for the same Subject and Resource at rN becomes stale for current completion;
- verification must run against rN+1 before the Work can complete if that Evidence remains required;
- unrelated repository resources are unaffected;
- review decisions are not made stale solely by an environment change when the source Subject is unchanged;
- Agent/Review execution itself may continue after installing a dependency; the current Task is not restarted.

The exact environment identity used by each Evidence must be recorded. A single Node Execution may begin at one environment revision and install packages before finishing; therefore the execution's start environment and each environment-sensitive output's actual environment binding must not be conflated.

### 8.5 Evidence trust boundary

- Legacy WorkEvidence with source=agent_reported never satisfies a trusted verification obligation. Dynamic DAG Evidence uses verifier/source-execution bindings and must pass the same trusted-producer contract.
- An Agent/Review may run build/test commands during its Task, but that does not automatically make it a trusted Verification producer. Only a registered verifier contract may emit authoritative build/unit_test/integration_test Evidence.
- Legacy source=worker_verified is not sufficient by itself; it must match the registered verifier/capability contract.
- A verifier identity string alone is not sufficient if the producer can be chosen by an untrusted Agent.
- Evidence type and verifier identity must be validated against the output contract and execution source.
- Evidence produced under an old Requirement Semantics Digest remains historical and visible, but is stale for the current matching obligation.

## 9. Artifact Lifecycle

### 9.1 Meaning

An Artifact is a durable output/reference produced by an execution or protected external operation. Examples include a commit, publication artifact, change request, report, patch bundle, or generated package.

Artifact existence is not equivalent to Artifact correctness.

### 9.2 Artifact bindings

An Artifact record should retain:

- Artifact ID and type;
- immutable reference or provider identity where available;
- Subject Revision and Resource identity;
- source Node Execution ID/generation;
- content digest/version where the artifact is immutable and content-addressable;
- provider/target identity and observed version where the artifact is externally mutable;
- creation time and contract version;
- Environment identity only when it is necessary to explain artifact provenance.

### 9.3 Predicate semantics

artifact(type) means only:

> A matching Artifact of this declared type exists for this Subject/Resource scope.

It does not prove that the artifact contains all required content, passed validation, or remains in a desired external state.

- Content/quality requirements must be satisfied by corresponding Evidence.
- A commit or immutable package should use a stable immutable identity/digest.
- A mutable external object such as an MR/PR needs provider identity and reconciliation of its current state; its URL alone is not a frozen proof of current status.
- An Artifact from an old Subject remains historical and cannot satisfy a current Subject-bound obligation.
- Requirement wording changes do not automatically delete or rewrite Artifacts. If the new requirement constrains their content, a new matching Evidence result is required.

## 10. Subject, Resource, and Environment

These are separate dimensions and must not be collapsed into one revision number.

### 10.1 Subject Revision

Subject Revision identifies the source/workspace content being changed, reviewed, or verified. It is resource-scoped. A Work may maintain a deterministic composite Subject for whole-Work CAS/audit, while each repository resource keeps its own current Subject.

Changing a Subject invalidates Subject-bound Facts, Evidence, approvals, and Artifacts only for the affected resource, subject to the output contract.

### 10.2 Resource identity

- Canonical repository resources use stable identities such as repo:<repositoryId>.
- workspace remains an alias for the primary repository and must be canonicalized consistently.
- A Resource-scoped obligation evaluates only against that Resource.
- A Work-scoped obligation evaluates only against Work-scoped outputs or explicit aggregation outputs. It must not be satisfied by whichever repository happens to have a matching Fact key.
- Multi-resource integration requires an explicit join/aggregation output bound to the Work or integration Subject.

### 10.3 Environment Revision

The mutable execution environment is a separate WorkItem/resource-scoped lineage:

- it has a monotonic revision and immutable image digest/reference;
- later Tasks on the same WorkItem/resource inherit the latest durable revision;
- it follows the workspace's owner Worker affinity;
- it may persist across WorkAttempts within the same WorkItem when the resource/Worker compatibility contract remains valid;
- a new WorkItem starts from its configured base environment;
- terminal WorkItem cleanup removes physical mutable environment images/revisions by default while retaining audit metadata;
- package installation remains an execution-environment operation inside an Agent/Review Task, not a DAG node.

The environment revision must not be encoded as a Subject Revision. Installing a dependency changes the environment, not the source code.

### 10.4 Environment binding during a Node Execution

The execution contract must distinguish:

- environment revision at Node claim/start;
- environment revisions created during the live Task;
- environment identity actually used by each environment-sensitive Evidence output;
- environment revision expected by the next Task.

The Worker may install a package into the current live container and continue the same Task. It separately materializes the durable next environment revision from a clean builder. The live Task is not stopped/restarted/exported. Later Tasks start from the latest durable revision.

If live installation succeeds but clean-builder materialization fails, the current Task may continue, but later Tasks must not silently assume the dependency was persisted. The Work must expose a persistence failure/recovery state before dispatching a dependent Task.

## 11. Predicate and Resource Evaluation

### 11.1 One shared evaluator

Planner, Validator, Scheduler, and Completion must use the same typed predicate semantics and explicit scope.

| Predicate location | Evaluation resource |
|---|---|
| Requirement condition | obligation.resource |
| Requirement satisfaction | obligation.resource |
| Planner outstanding-obligation calculation | obligation.resource |
| Node requirement | node.resource |
| Edge predicate | The declared producer/source resource; cross-resource joins require an explicit aggregate node |
| Completion Gate | obligation.resource |

The current Planner omission of obligation.resource must be corrected before multi-resource planning can be considered semantically consistent.

### 11.2 Work scope versus Resource scope

An omitted resource means Work scope, not “search every resource and accept any matching output”.

- Work-scoped Facts use a Work-scoped contract/binding and the Work composite Subject where required.
- Resource-scoped Facts satisfy only the matching Resource obligation.
- A global Fact must explicitly declare global scope; subject=null by itself does not make a Resource Fact global.
- A Work-scoped obligation that depends on multiple resources must be satisfied by an explicit aggregate/join output.
- workspace is normalized to the primary repository resource before comparison.
- Fact, Evidence, and Artifact must use the same resource-scope rule.

### 11.3 Unknown semantics

- true: condition is active or satisfaction is proven.
- false: condition is inactive, or a current state predicate is false.
- unknown: the platform cannot prove either outcome from current valid data.

Unknown never satisfies an obligation or makes a Node Ready. If an unknown condition is required to progress, the accepted DAG must include a valid producer/wait/operator-resolution path. If no path exists, Validator rejects the plan or Runtime records a diagnosable deadlock/block; it must not silently treat unknown as false.

## 12. Node Execution, Output Commit, and Replanning

### 12.1 Execution bindings

A Node Execution remains a distinct durable instance from its logical Node and DAG Revision. It must retain:

- WorkItem ID;
- logical Node ID and execution generation;
- created DAG Revision;
- bound Requirement Revision;
- Subject Revision and Resource identity;
- pinned execution/policy contract digest;
- environment revision at claim/start where applicable;
- idempotency identity, fence, owner, and external correlation;
- result digest and terminal state.

The DAG Revision is audit provenance and must not be added to the idempotency key of a retained logical Node.

### 12.2 Output reconciliation

Before committing a Node result, the platform validates all output arrays against the pinned contracts:

1. Fact key exists; value type/allowed values match; producer is allowed.
2. Evidence type exists; verifier identity/source is trusted; subject/resource/requirement/environment bindings are valid.
3. Artifact type exists; producer is allowed; identity/reference fields meet the type contract.
4. No output claims a different Resource or Subject from the execution binding unless the contract explicitly permits a platform-derived target identity.
5. A late/stale/fenced result cannot create current outputs or satisfy a newer plan.
6. Result state and all accepted outputs are persisted atomically and idempotently.

A result that violates a contract must not partially persist some outputs while rejecting others. It must produce a stable rejection/failure record suitable for audit.

### 12.3 Replanning and inheritance

Replanning is not a data reset.

- A new DAG Revision does not invalidate Facts, Evidence, or Artifacts by itself.
- Retained logical Nodes preserve their execution identity; changed pending responsibilities are superseded and replaced with new logical IDs.
- Completed historical executions and their outputs remain immutable.
- Output currentness is evaluated from its contract and bindings, not from whether its producer appears in the latest DAG graph.
- A new Requirement Revision invalidates only outputs whose relevant semantics digest changes.
- A Subject change invalidates Subject-bound outputs for the affected Resource.
- An Environment Revision change invalidates only environment-sensitive outputs for the affected Resource/Subject.
- An incompatible execution/policy contract requires a new WorkAttempt or a blocked operator decision; it must not silently rewrite an active Attempt snapshot.
- WorkAttempt rework within the same WorkItem may reuse the WorkItem/resource environment when the Worker and runtime compatibility contract still match.

## 13. Completion Gate

Completion remains requirement-driven. The Completion Gate evaluates the current effective obligations from the current RequirementSnapshot plus pinned mandatory policy.

For each obligation:

1. Evaluate its condition using the obligation's resource and the shared predicate evaluator.
2. If false, the obligation is inactive.
3. If true or unknown, evaluate its satisfaction using the same resource and current output validity rules.
4. Unknown or false satisfaction remains missing.
5. Check unresolved blockers, current running/unknown executions, and current-plan failure/deadlock precedence.
6. Complete only through the existing CAS against the same Work, DAG, Requirement, and Subject revisions that were evaluated.

Additional invariants:

- A Planner proposal cannot remove an obligation.
- A Node result cannot self-declare Work completion.
- An Artifact-presence predicate cannot prove Artifact content correctness.
- A Fact cannot satisfy a Requirement unless its contract explicitly permits it.
- An Agent-reported Evidence result cannot satisfy trusted verification.
- Historical output is retained for audit even when stale.
- A safe, current output may be reused across DAG revisions if all of its contract bindings still match.

## 14. Persistence and Compatibility Strategy

This design does not prescribe a one-shot database rewrite. The implementation should add fields and indexes incrementally, preserving existing records.

### 14.1 Candidate schema/API additions

| Area | Candidate addition | Purpose |
|---|---|---|
| Fact record | Contract version; optional Requirement Semantics Digest; optional Environment binding; explicit source/producer metadata where it cannot be derived safely | Enforce Fact contract and explain currentness |
| Fact context | Include source execution ID, contract version, semantics digest, and all bindings in factRecords | Evaluate validity and build complete Planner input |
| Evidence record | Environment revision/identity and execution/policy contract binding where required; per-type/per-resource semantics digest | Prevent verification reuse after environment/policy drift without invalidating unrelated resources |
| Artifact record | Immutable content digest or provider object/version identity where available | Distinguish artifact existence from content/state |
| Node Execution | Environment revision at claim/start and execution contract digest; finish/latest environment revision for audit | Reproduce the actual execution context |
| Planner frozen input | Digest the complete ordered Fact record set, not only the flattened key/value map | Detect resource-specific Fact changes |
| DAG/Policy context | Pin output-contract registry version/digest | Make restart/replay validity deterministic |

Some metadata can be derived from source_execution_id and the immutable Node Execution record. Prefer derivation when it is unambiguous and durable; persist a field when the source may be missing, mutable, or expensive to resolve.

### 14.2 Existing record migration

- Never delete historical Fact/Evidence/Artifact records as a shortcut.
- Reconstruct missing bindings from source execution and pinned RequirementSnapshot only when the relationship is provable.
- For a Fact whose contract requires Requirement Semantics but whose historical semantics cannot be reconstructed, retain it as historical/legacy and do not let it satisfy the current obligation.
- Existing Evidence with a valid stored Requirement Semantics Digest remains eligible if Subject/Resource and any newly required Environment binding can also be proven.
- If a legacy Evidence record lacks a required environment identity, it cannot satisfy an environment-sensitive Dynamic DAG verification obligation until re-verified.
- Compatibility-derived Facts must be migrated to the same contract path; no fallback may silently accept an unbound legacy row.
- Legacy-single-node Work retains its historical engine and compatibility behavior. The new contracts apply to Dynamic DAG Work through an explicit versioned boundary.
- Contract-version changes must be deterministic and auditable. A registry upgrade must not silently reinterpret old outputs.

### 14.3 Transaction and restart constraints

- Preserve the existing durable claim/fence/idempotency protocol.
- Persist accepted outputs with the Node result in one Work Orchestration transaction.
- Do not assume a cross-store transaction across Work, ExpertTask, Review, Publication, or external providers.
- Where an output is derived from another store, record its source identity and reconcile it from that authoritative store.
- Restart must reconstruct currentness from durable bindings; it must not rely on in-memory caches or the latest DAG topology alone.
- External outcomes that cannot be proven remain external_outcome_unknown and block dependent mutation according to the existing policy.

## 15. Required Acceptance Tests

The implementation is not complete until the following cases are covered.

### 15.1 Fact contract

1. Unknown Fact key is rejected as a usable output.
2. Wrong Fact value type or disallowed value is rejected.
3. An Agent cannot emit a Review/Approval/Publication Fact unless explicitly authorized by the contract.
4. A Fact with the wrong Subject or Resource cannot satisfy an obligation.
5. A decision Fact with an old Requirement Semantics Digest cannot satisfy the new obligation.
6. A compatibility-derived Fact follows the same rules as a persisted Fact.
7. sourceExecutionId and contract metadata survive restart and are included in Planner context.

### 15.2 Requirement semantics

1. A compatible/unrelated Requirement update preserves unaffected Evidence and Facts.
2. Adding a new obligation for the same Evidence type and Resource changes that scoped digest and stales only matching Evidence for that Resource.
3. Changing Review requirements invalidates an old review.accepted decision for the affected semantics, even when Subject Revision is unchanged.
4. Changing Repo B's Evidence obligation or resource policy does not stale Repo A Evidence of the same type; changing shared Workflow/Organization policy invalidates only the scopes that depend on it.
5. A Requirement update does not invalidate outputs whose contract is not semantically bound to that changed obligation.
6. A result from an execution bound to an older Requirement Revision is recorded historically but cannot satisfy the current revision if its digest differs.

### 15.3 Resource isolation

1. Two repositories can hold the same Fact key with different values without overwriting each other's current state.
2. A Repo A Fact/Evidence/Artifact cannot satisfy a Repo B obligation.
3. A Resource-scoped obligation is evaluated with that Resource in Planner, Scheduler, and Completion.
4. An unscoped Work obligation cannot be satisfied by an arbitrary single-repository result.
5. A Work-scoped aggregate output can satisfy the Work obligation after all required resource branches join.
6. workspace and repo:<primaryRepositoryId> resolve identically at every evaluation layer.

### 15.4 Producer and unknown-path validation

1. Unknown Fact references in Requirement conditions, Node requirements, and Edge predicates are rejected unless explicitly registered as an external/platform source.
2. A known Fact with no reachable producer path is rejected before dispatch.
3. A producer on the wrong Resource does not satisfy the path.
4. Unknown conditions remain outstanding and require a valid resolution path.
5. A Node cannot consume a Fact that it can only produce itself.

### 15.5 Environment and Evidence

1. Agent installs a dependency and continues in the same live Task/container.
2. A later Task in the same WorkItem/resource starts from the new durable Environment Revision.
3. WorkAttempt rework in the same WorkItem/resource reuses the environment when Worker/runtime compatibility is unchanged.
4. A new WorkItem does not inherit the prior WorkItem's environment.
5. Advancing an Environment Revision stales old environment-sensitive verification Evidence for the same Subject/Resource.
6. The same environment change does not stale a Review decision when the source Subject is unchanged.
7. Evidence from another Resource's environment is not reusable.
8. If environment materialization fails, a later Task cannot silently start from an older/base environment while assuming the install persisted.
9. WorkItem terminal cleanup removes physical environment images while retaining audit metadata.

### 15.6 Artifact, restart, and completion

1. Artifact presence does not satisfy a content-validation requirement without the corresponding Evidence.
2. Immutable Artifact identity/content digest is preserved across restart.
3. Mutable external Artifact state is reconciled from its provider.
4. A late/fenced result cannot add current output records.
5. Replaying the same Node result does not duplicate Facts/Evidence/Artifacts.
6. A DAG Revision change alone does not stale valid output or create a duplicate execution.
7. Completion remains blocked by current unknown external outcomes, unresolved obligations, and required current-plan failures/deadlocks.

## 16. Implementation Sequence

This is a design-level order, not an implementation plan.

1. Output contracts and provenance — define the registry and route persisted plus compatibility-derived outputs through it.
2. Validity and Requirement semantics — add selective Fact semantics binding and generalize current Evidence digest behavior without blanket invalidation.
3. Resource consistency — make Planner, Validator, Scheduler, and Completion use the same scoped evaluator; include full Fact records in the Planner digest.
4. Environment-aware Evidence — bind environment-sensitive verification outputs to the exact WorkItem/resource environment revision used.
5. Artifact identity and content proof — preserve presence semantics and require Evidence for content correctness.
6. Compatibility and migration — reconstruct what is provable, fail closed for unbound historical outputs, and preserve legacy Work behavior.
7. Lifecycle acceptance — run the full multi-resource, multi-replan, restart, mutable-environment, and completion test matrix.

Do not begin implementation until this design is reviewed and explicitly approved.

## 17. Invariants

1. RequirementSnapshot, not DAG topology, defines what must be satisfied.
2. Workflow/organization/repository/deployment policy may strengthen requirements but cannot be weakened by Planner.
3. DAG Revision is plan provenance, not output validity or execution identity.
4. A retained logical Node is not re-executed solely because DAG Revision changed.
5. Node Execution generation and fencing protect side effects and result reconciliation.
6. Every usable Fact has a registered contract, allowed producer, value type, scope, and validity rule.
7. Fact is not proof unless its contract explicitly allows it to satisfy a Requirement.
8. Evidence is produced by a trusted verifier/platform adapter and is bound to the Subject/Resource and other required validity dimensions.
9. Environment-sensitive verification Evidence is bound to the exact Environment Revision used.
10. Review decisions are not invalidated by environment-only changes when Subject Revision is unchanged.
11. Artifact presence does not imply Artifact content correctness.
12. Resource-scoped outputs cannot satisfy another Resource's obligation.
13. Work-scoped obligations require Work-scoped or explicit aggregate outputs.
14. Unknown predicates never satisfy requirements or make Nodes Ready.
15. Compatibility-derived outputs follow the same contracts as persisted outputs.
16. Historical records remain available for audit even when stale or unusable for current completion.
17. Replanning never silently changes an active WorkAttempt's pinned execution contract.
18. Mutable environments are WorkItem/resource-scoped, do not cross WorkItem boundaries, and are cleaned physically at WorkItem terminal state by default.
19. Completion is decided by the platform against the same revisions that were evaluated.
20. No output from a late, stale, cancelled, or fenced execution can satisfy a newer plan without explicit policy-governed reconciliation.

## 18. Current Code Areas Affected

Expected implementation touch points:

- src/expert-platform/work-dag.ts
  - shared predicate evaluation and resource semantics;
  - Fact/Evidence/Artifact contract types.
- src/expert-platform/work-dag-requirements.ts
  - per-output Requirement Semantics Digest helpers;
  - obligation normalization and contract-specific digest tests.
- src/expert-platform/work-dag-policy.ts
  - producer-path and output-contract validation;
  - all predicate-reference validation.
- src/expert-platform/work-dag-planners.ts
  - resource-aware outstanding-obligation evaluation;
  - full scoped output context.
- src/expert-platform/work-orchestration-store.ts
  - Fact/Evidence/Artifact persistence and currentness;
  - compatibility-derived Fact path;
  - Planner frozen input digest;
  - environment-aware execution/Evidence bindings;
  - completion gate.
- src/expert-platform/work-dag-expert-adapters.ts
  - Agent/Review output contracts and provenance.
- src/expert-platform/work-dag-delivery-adapters.ts
  - Publication/Change Request output contracts and external identities.
- src/expert-platform/task-store.ts, docker-agent-executor.ts, and Worker environment components
  - carry the WorkItem/resource Environment Revision to the execution and Evidence boundary.
- Tests:
  - tests/work-dag.test.ts
  - tests/work-dag-policy.test.ts
  - tests/work-dag-requirements.test.ts
  - tests/work-dag-runtime.test.ts
  - tests/work-dag-policy-context.test.ts
  - relevant Docker/Worker environment tests.

## 19. Related Design Sources

- docs/superpowers/specs/2026-11-24-dynamic-runtime-dag-work-orchestration-design.md
- docs/superpowers/specs/2026-12-01-workitem-mutable-execution-environment-design.md

The Dynamic Runtime DAG design remains the authority for general Work orchestration, replanning, execution identity, and completion. The mutable execution environment design remains the authority for WorkItem/resource environment ownership, installation, persistence, Worker affinity, and cleanup. This document connects those models at the output-validity boundary; it does not replace either source.

## 20. Superpowers Review Outcome

- Review mode: read-only review of this design against the current source implementation and targeted tests.
- Result: no blocking contradiction in the design boundary or selected approach was found. The concrete current-code gaps are recorded in Section 3.3 and translated into acceptance tests in Section 15.
- Highest-priority implementation corrections: resource-aware predicate evaluation; Work-versus-Resource Fact scope; Fact producer/value contracts; Requirement-semantic binding for decision Facts and compatibility projections; complete producer-path validation; and environment binding for Dynamic DAG verification Evidence.
- Important non-blocking correction: make Evidence semantics digests resource-scoped and derive them from the pinned policy snapshot so an unrelated repository policy change does not invalidate another repository's Evidence.
- Review hardening: direct Fact-record fingerprinting and unified persisted/compatibility Fact evaluation should be implemented with the contract layer. The current Work revision and execution digest already indirectly cover existing Fact write paths, so the digest observation alone is not classified as a demonstrated stale-proposal bug.
- Validation boundary: this change adds a design document only. No application code, database schema, Worker image, or runtime configuration was modified; therefore no build or runtime test was run. The acceptance tests above define the required implementation validation.
- Approval gate: implementation remains unauthorized until the user approves this design.
