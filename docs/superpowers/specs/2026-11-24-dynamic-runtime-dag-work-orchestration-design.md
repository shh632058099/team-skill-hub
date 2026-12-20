# Dynamic Runtime DAG Work Orchestration Design

## 1. Intent

Evolve Team Skill Hub Work Orchestration from a mostly single-node, workflow-driven lifecycle into a general-purpose, durable, dynamically replannable DAG execution model.

This design is intentionally not limited to code-change workflows. It must support software delivery, investigation, release/deployment, multi-repository work, operations, knowledge feedback, and future external-system workflows without requiring a new hard-coded Workflow type for every user-intent combination.

Central design choice:

> Workflow defines policy and execution boundaries. Runtime DAG represents the actual plan for one Work. Planner may revise the DAG as new facts arrive, while the platform deterministically validates, schedules, executes, and audits that plan.

The platform must preserve the durability, idempotency, revision binding, evidence, continuation, rework, review, and publication guarantees already implemented by Team Skill Hub.

---

## 2. Why the Current Model Needs to Evolve

The current implementation already contains many durable orchestration primitives:

- WorkItem as the long-lived user goal.
- WorkAttempt as a solution-level attempt.
- ExpertTask as an execution request.
- Run / continuation for repeated execution in the same attempt.
- durable stateRevision and orchestration fencing.
- workspace ownership and continuation reuse.
- immutable Workflow / Deployment snapshots per attempt.
- verification results bound to workspace/source revision.
- structured Evidence with stale semantics.
- review decisions bound to a subject revision.
- review rework creating a new WorkAttempt.
- verification failure continuing the same WorkAttempt.
- independent publication and change-request lifecycles.
- WorkflowDefinition graph mode = single-node as an existing evolution point.

However, Workflow currently also encodes a largely fixed code-change lifecycle:

    Implementation
      -> Build
      -> Unit Test
      -> Integration Test
      -> Review
      -> Publication
      -> MR/PR

That path does not generalize cleanly to natural-language work such as:

- inspect first, modify only if a finding exists;
- run build/test even when the workspace is unchanged;
- run tests before deciding whether code needs modification;
- perform multiple rounds of fix -> verification;
- re-plan after review discovers a new problem;
- perform independent parallel analysis or validation;
- coordinate several repositories before integration verification;
- collect data, analyze it, then decide what execution branch is needed;
- publish a knowledge artifact rather than source code;
- wait on an external event before continuing.

Continuing to add fixed Workflow IDs or encode every branch directly in work-orchestrator.ts would create an implicit, difficult-to-audit workflow engine.

---

## 3. Goals

1. Make Runtime DAG the general execution representation for a Work.
2. Allow the DAG to evolve through immutable, versioned revisions as new facts appear.
3. Keep Workflow as stable policy, not a complete fixed execution script.
4. Preserve the original user request and resolve it into a versioned durable RequirementSnapshot; do not reinterpret raw natural language on every reconcile, but allow explicit user/source updates to create a new requirement revision.
5. Allow an LLM Planner to propose flexible plans while preventing it from bypassing platform safety and completion rules.
6. Keep scheduling, policy validation, idempotency, fencing, stale detection, and completion deterministic.
7. Reuse existing Work / Attempt / Task / Run / Evidence / Workspace / Review / Publication mechanisms rather than replacing them.
8. Support both simple deterministic pipelines and open-ended agentic work.
9. Make every plan revision and runtime decision explainable after restart.
10. Complete the platform cutover so every Work created after the cutover is durably bound to the Dynamic Runtime DAG engine; legacy single-node execution remains available only for Work records that already existed before the cutover.

---

## 4. Non-goals

The first implementation does not need:

- a user-facing arbitrary DAG editor;
- arbitrary executable code embedded in DAG conditions;
- arbitrary shell commands generated directly by the Planner;
- cyclic graph persistence;
- unrestricted user-defined node types;
- replacing Repository Verification Policy with Planner-generated commands;
- letting the Planner directly execute side effects;
- allowing Work-level requirements to weaken organization/Workflow safety policy;
- replacing existing continuation/rework semantics with a generic retry loop.

---

## 5. Core Architecture

    User / Source
         |
         v
      WorkItem
         |
    Requirement Resolution
         |
         v
    RequirementSnapshot
         |
    Workflow Policy
         |
         v
      LLM Planner
         |
    Proposed DAG
         |
         v
    Deterministic Policy Validator
         |
         v
    Runtime DAG Revision
         |
         v
      DAG Scheduler
         |
    Ready Node(s)
         |
         v
     Node Executors
         |
         v
    Facts / Evidence / Artifacts
         |
         v
    Re-plan Evaluation
      /           \
 deterministic    re-plan
   advance           |
      \              v
       +----------> Planner

The important boundary is:

> Planner proposes how to pursue the goal. The Hub decides whether the plan is legal, which nodes are ready, whether evidence is sufficient, whether results are stale, and whether the Work can complete.

---

## 6. Responsibilities by Layer

### 6.1 WorkItem

Represents the durable user goal. The existing description remains the authoritative original request for human and agent context.

### 6.2 RequirementSnapshot

Represents the durable interpretation of requirements that must remain stable across process restarts, model changes, Worker changes, DAG re-planning, and Workflow catalog updates.

Requirements may come from user request, Workflow policy, repository/deployment policy, organization/security policy, and source adapter constraints.

Conceptual model:

    WorkRequirement
      id
      type
      source: user | workflow | repository | organization | source
      strength: required | preferred
      condition
      satisfaction:
        evidenceType
        factPredicate
        artifactType

    RequirementSnapshot
      version
      resolverVersion
      requirements[]
      createdAt

Examples:

    User: "Even if no code changes, run ctest."
    => required evidence: ctest
    => condition: always

    Repository policy:
    => build required when source workspace changed
    => unit test required when source workspace changed

    Organization policy:
    => production deployment requires approval

Work-level requirements may make execution stricter, but must not expand permissions or weaken mandatory policy.

#### Requirement authority and revision

RequirementSnapshot does not replace Workflow, Repository, or organization policy.

Authority is separated as follows:

- organization / Workflow policy is authoritative for permissions, mandatory gates, limits, and prohibited actions;
- Repository/Deployment policy is authoritative for repository capabilities and concrete verification/publication mechanisms;
- RequirementSnapshot is authoritative for the durable user/source obligations that the current Work must satisfy, plus references/digests of the policy snapshots used to derive effective requirements;
- Planner output is never a requirement source.

An explicit user/source change creates RequirementSnapshot revision N+1. The previous revision remains immutable and auditable. Updating requirements uses CAS against the current Work state and current requirement revision.

A requirement update must classify impact:

- stricter compatible requirement: re-plan current Work and preserve reusable evidence when its requirement semantics and subject binding still match;
- requirement whose satisfaction semantics changed: mark affected satisfaction links stale and re-plan;
- requirement requiring permissions/runtime/policy incompatible with the active WorkAttempt: do not mutate the Attempt snapshot; block or create a policy-replan WorkAttempt;
- request that attempts to weaken mandatory policy: reject the weakening and retain the stronger policy requirement.

The effective requirement set is identified by a stable digest over the RequirementSnapshot plus pinned policy references. Completion always evaluates against that effective requirement identity.

For v1, requirement conditions and satisfaction predicates use the same small typed predicate set supported by the DAG Validator/Scheduler. Natural-language predicates are never evaluated directly by completion logic. If a user requirement cannot be normalized into the supported typed form, it remains an explicit unresolved requirement and triggers planning/blocking rather than an ad-hoc runtime interpretation.

**Implementation status — completed 2026-11-25.**

- Initial Work intent is resolved once by the Hub-owned deterministic resolver and persisted in RequirementSnapshot with resolver identity/version, original request, original-request digest, typed requirements, and unresolved hard requirements.
- Re-plan input uses the durable RequirementSnapshot; Planner context no longer receives Work.description as an independent semantic source.
- Explicit hard verification intent such as “Even if no code changes, run ctest” becomes a durable required evidence obligation.
- Unnormalizable hard requirements are retained as unresolved required obligations and block completion until explicitly replaced/resolved.
- RequirementSnapshot revisions remain immutable/CAS-fenced, semantic requirement changes stale affected evidence, and policy-context rebinding creates a new requirement revision rather than silently mutating the existing snapshot.
- Verification evidence: targeted RequirementSnapshot/planner/store regression suite passed 7/7, covering restart stability, ctest intent normalization, unresolved hard requirements, Snapshot-only planner input, and policy-context revision behavior.

**Independent-review remediation — completed 2026-11-25.**

- Hard negated execution intent is fail-closed: clauses such as “must not run ctest” are retained as unresolved required requirements instead of being inverted into a positive ctest obligation; the resolver version was advanced accordingly.
- Requirement update impact now compares previous and next unresolved requirements independently, so adding/removing/changing unresolved requirements participates in semantic/execution-contract impact classification.
- Pinned Repository verification policy is materialized into immutable resource-scoped policy obligations inside RequirementSnapshot; those obligations survive restart and are consumed by Planner, Validator, completion and evidence-staleness semantics.
- Repository policy obligations activate only when the corresponding repository resource becomes part of the current solution subject, preventing unused repositories in a Deployment from creating false completion gates.
- Remediation evidence: TypeScript build passed and the three reviewer regressions passed 3/3 (repository-policy completion gate, hard-negation fail-closed, unresolved-impact classification).
- Follow-up independent-review remediation: negation detection now also covers “not required/not necessary/without/skip/omit/avoid” hard execution language and continues to fail closed as unresolved rather than creating the opposite positive obligation.
- Durable requirement updates can explicitly resolve user-origin unresolved hard requirements while supplying typed replacements in the same CAS revision; source-origin unresolved requirements cannot be removed through the user MCP control surface.
- MCP update_work_requirements exposes unresolvedResolutions, requiring an explicit unresolvedId → replacementRequirementIds mapping. Every replacement ID must exist in the typed requirements supplied in the same CAS update and must itself be strength=required; missing or preferred-only replacements are rejected. Because unresolved text is, by definition, not machine-normalizable, semantic equivalence is not guessed: an authenticated user’s explicit mapping is recorded as a semantic requirement change. Source-origin unresolved requirements remain non-resolvable from the user control surface.
- Follow-up evidence: TypeScript build passed; A2 store/resolver regressions passed 2/2; MCP Dynamic DAG control-plane E2E passed 1/1 for unresolved→typed replacement; A3/A4 remediation added no-form and condition-safe negation handling plus explicit unresolved→required replacement mapping with rejection of missing/preferred replacement IDs.
- A4 remediation made negation evidence-local instead of clause-global: “Even if no code changes, run ctest” and “run ctest without changing code” remain positive ctest obligations, while “no ctest”, “ctest not required”, and direct prohibition forms remain unresolved/fail-closed.
- A4 also requires every unresolved replacement target to be a required typed requirement explicitly named in the same CAS update; preferred-only or missing targets cannot clear the unresolved blocker.
- A4 evidence: TypeScript build passed and the three targeted cases passed 3/3 (two positive conditional-ctest phrases, no-form negation, and MCP replacement-strength enforcement through the control-plane E2E).
- A5 independent Superpowers review completed with Critical 0 / Important 0 / Minor 0 for RequirementSnapshot authority, deterministic intent resolution, unresolved resolution semantics, repository policy obligations, Planner input authority, and Policy Validator scope.

### 6.3 Workflow Policy

Workflow remains versioned and immutable for an active WorkAttempt, but its role becomes to define stable execution boundaries and mandatory guardrails.

Examples:

- required runtime profile / capability class;
- workspace access;
- allowed node classes;
- allowed executor classes;
- retry / continuation / rework limits;
- required evidence classes;
- review constraints;
- approval constraints;
- publication constraints;
- completion invariants;
- concurrency/resource limits;
- re-plan limits;
- source-terminal behavior.

Workflow should not need to encode one complete linear sequence for every user intent.

### 6.4 Planner

Planner handles open-world reasoning.

It may use:

- original request text/digest from the current RequirementSnapshot; raw Work.description is not an independent semantic input after initial requirement resolution;
- RequirementSnapshot;
- Workflow policy summary;
- current DAG revision;
- completed/failed/superseded nodes;
- Facts and Evidence;
- artifacts;
- workspace revision;
- review feedback;
- blockers;
- available executor capabilities.

Planner outputs a Proposed DAG Revision, never side effects.

Planner may add new nodes, add dependencies, replace pending future nodes, split work into parallel branches, collapse unnecessary future work, plan recovery after verification failure, plan rework after review, and add investigation before deciding whether modification is needed.

Planner may not change completed/running history, declare evidence passed without an executor, bypass required policy gates, grant itself permissions, change Workflow policy, weaken required Requirements, or publish/call external mutation APIs directly.

### 6.5 Policy Validator

The Validator is deterministic.

It validates every Proposed DAG against Workflow policy, RequirementSnapshot, organization/security policy, repository/deployment capabilities, allowed node/executor types, maximum plan/rework/continuation limits, and revision/subject constraints.

Example rejection codes:

    PLAN_MISSING_REQUIRED_EVIDENCE_PATH
    PLAN_FORBIDDEN_NODE_TYPE
    PLAN_WORKSPACE_WRITE_NOT_ALLOWED
    PLAN_PUBLICATION_WITHOUT_REVIEW
    PLAN_INVALID_SUBJECT_BINDING
    PLAN_REPLAN_LIMIT_REACHED

**Implementation status — completed 2026-11-25.**

- Validator input now includes a pinned `WorkDagPolicyContext` containing Workflow digest, organization policy identity/digest, repository verification/publication capabilities, Deployment identity/config version/runtime profile, executor capability allowlists, and current replan/rework/continuation usage.
- Proposal validation rejects forbidden organization node kinds, unavailable executor capabilities, repository-specific capability mismatches, unknown repository resources, and routing/capability gaps before Scheduler dispatch.
- Repository capability checks are resource-scoped: one repository cannot borrow another repository’s verification/publication/change-request capabilities.
- Deterministic budget checks emit stable rejection codes for replan, review-rework, and continuation limits.
- Policy-context drift is bound into a new RequirementSnapshot revision before planning when no active immutable Attempt snapshot exists; active-Attempt policy drift is not silently rebound.
- Production wiring injects `WorkDagPolicyContextResolver` and an environment/versioned organization-policy provider into `WorkDagPlannerCoordinator`.
- Verification evidence: targeted policy-context/validator regression suite passed 5/5, covering deployment/repository capability derivation, organization policy pinning, per-repository capability isolation, executor capability rejection, and plan/rework/continuation limits.
- Independent-review remediation: repository verification policy is now both a capability boundary and a pinned mandatory completion obligation when its repository resource is active, closing the gap where a verification could previously be permitted without being required.

### 6.6 Runtime DAG

Runtime DAG is a first-class durable object representing the current concrete execution plan for this Work at a specific plan revision.

The DAG is dynamically revised, but persisted revisions are immutable.

### 6.7 Scheduler

Scheduler is deterministic. It computes Ready nodes from node state, predecessor completion, edge conditions, required Facts/Evidence, subject revision, locks/concurrency, blockers, and policy.

It does not call an LLM to decide whether an already-known dependency is satisfied.

### 6.8 Node Executors

Executor adapters perform actual work.

Examples:

- Expert/Agent executor;
- Verification executor;
- Review executor;
- Human approval/wait executor;
- Publication executor;
- Change-request executor;
- MCP/external-system executor;
- future deployment/CI/knowledge executors.

Planner chooses from allowed executor capabilities. It does not invent low-level shell execution semantics outside configured executor policy.

**Implementation status — generic external action completed 2026-11-25.**

- `external_action` is a first-class DAG node kind executed through a capability registry rather than arbitrary shell/URL semantics.
- Planner is instructed to choose only capabilities advertised by pinned policy context; Validator rejects unregistered/unavailable external capabilities before Scheduler dispatch.
- Registered handlers supply correlation, execute, and optional reconcile behavior while reusing the normal DAG claim/fence/idempotency lifecycle.
- Unknown outcome from a non-idempotent external mutation is represented as `external_outcome_unknown`; dependent mutation remains blocked until explicitly reconciled/resolved.
- Server accepts an injected `ExternalActionRegistry`; an empty default registry means external actions are disabled by default and therefore fail closed.
- Verification evidence: external-action regression suite passed 3/3 for unregistered capability rejection, successful registered execution, and unknown non-idempotent outcome blocking.

---

## 7. DAG Data Model

### 7.1 DAG Revision

Conceptual fields:

    WorkDagRevision
      workItemId
      revision
      parentRevision
      attemptId
      plannerIdentity
      plannerVersion
      policyRevision
      requirementSnapshotRevision
      reasonCode
      createdAt

Every accepted re-plan creates a new immutable revision.

#### Revision, node identity, and execution identity

A DAG revision is an immutable accepted **plan view**, not a fresh copy that causes retained nodes to execute again.

The persisted model separates:

- logical node identity: stable across plan revisions when the same planned work is retained;
- node definition revision: immutable definition used by a particular accepted plan revision;
- node execution instance: an actual claimed execution, with its own generation, claim/fence, idempotency key, start/result state, and subject binding.

Re-plan rules:

- a retained pending node keeps its logical node identity and does not gain a new execution merely because the DAG revision changed;
- a semantically changed pending node is explicitly superseded and replaced by a new logical node;
- succeeded/failed historical nodes remain attached to the revisions in which they executed and are never duplicated into a new execution history;
- running nodes may be referenced by a new plan view but cannot be superseded until their execution reaches a reconciled terminal/unknown-safe state;
- only accepted plan revisions become current; rejected proposals and semantically no-op proposals are audited but do not advance currentDagRevision.

The current plan pointer is switched atomically with CAS over at least Work stateRevision, currentDagRevision, requirement revision, and the Planner input digest.

### 7.2 Node

The DAG core must not hard-code code-development semantics.

Conceptual fields:

    WorkDagNode
      nodeId
      logicalNodeKey
      dagRevision
      executor:
        kind
        capability
        configRef
      inputs[]
      outputs[]
      requirements[]
      subjectBinding
      state:
        pending | ready | running | succeeded | failed |
        blocked | superseded | cancelled
      supersededBy

Initial platform-supported executor kinds may map to existing mechanisms:

    agent
    verification
    review
    approval
    publication
    change_request
    wait

These are adapters, not the permanent semantic limit of the DAG model.

### 7.3 Edge

Edges are first-class. Initial conditions should be limited to structured durable state:

    success
    failure
    fact predicate
    evidence predicate

Arbitrary executable code or free-text LLM predicates are not allowed.

**Runtime edge status — completed 2026-11-25.**

- Normal edges remain success-gated.
- A failure-conditioned edge is represented by a durable node_result predicate that explicitly references its own predecessor with state=failed; only that explicit form can advance from a failed predecessor.
- Fact/evidence predicates do not weaken predecessor-success semantics.
- Verification evidence: targeted readiness regression passed for both failure-conditioned repair activation and unchanged normal success-edge behavior.

---

## 8. Dynamic Re-planning

Dynamic DAG is a core capability. Dynamic does not mean every deterministic node completion must invoke a Planner.

The architecture supports a configurable replanPolicy, for example:

    always_after_agent_turn
    on_new_information
    on_failure
    on_review_rework
    on_blocker_resolution
    on_user_update
    manual

This supports both open-ended research/debugging, where frequent replanning is useful, and deterministic delivery pipelines, where normal success can advance without another LLM call.

Typical triggers:

- Agent reports additional work is required;
- verification fails;
- review requests rework;
- a new finding invalidates a plan assumption;
- a blocker appears or is resolved;
- user changes/extends the requirement;
- workspace changes invalidate pending subject-bound nodes;
- an external source changes state;
- a planned executor becomes unavailable.

Replanning must preserve history:

- succeeded nodes are immutable;
- running nodes are not silently replaced;
- failed nodes remain in history;
- pending nodes may be superseded;
- new nodes may be appended;
- old DAG revisions remain queryable;
- supersession must be explicit.

#### Re-plan concurrency and proposal lifecycle

Planner always receives a frozen input snapshot containing Work state revision, current DAG revision, RequirementSnapshot revision, policy/deployment snapshot identities, current subject revision, and relevant Facts/Evidence digest.

The proposal lifecycle is:

    planner proposal
      -> validator accepted | rejected
      -> if accepted, CAS install as current DAG revision
      -> otherwise retain proposal/rejection only for audit

If any frozen input identity changes before installation, the proposal is stale and must not be installed. Concurrent re-plans compete through the same CAS boundary; at most one accepted proposal advances the current plan from a given parent revision.

Planner timeout/failure does not mutate the current DAG. It produces a planner failure fact/event and follows Workflow retry/block policy.

No cyclic persisted graph is required. Logical loops are expanded as new node instances:

    agent#1
      -> verification#1 FAILED
      -> agent#2
      -> verification#2 PASSED
      -> review#1 REWORK
      -> agent#3
      -> verification#3
      -> review#2

---

## 9. Facts, Evidence, Artifacts, and Subject Revision

The current Evidence model should be retained and generalized.

- Fact: a structured runtime observation/state.
- Evidence: proof that a requirement or gate is satisfied.
- Artifact: durable output produced by a node.

Example:

    Fact:
      workspace.changed = true

    Evidence:
      build passed for workspace:abc

    Artifact:
      patch bundle / publication artifact / report

Subject binding remains essential. Verification/review nodes may bind to workspace:abc. If the workspace becomes workspace:def, prior evidence remains historical but becomes stale for current completion.

This directly reuses the current subject-revision and stale-evidence architecture.

---

## 10. Mapping Existing Semantics to DAG

### 10.1 Continuation

Current semantic: same WorkAttempt, same workspace, same ExpertTask lineage, continue solving the current candidate.

In DAG terms:

    verification failed
      -> new agent execution node in the same WorkAttempt
      -> new verification node

Existing continuationCount and maxTurnsPerRun remain useful limits.

### 10.2 Review Rework

Current semantic: the candidate passed implementation verification but review rejected it; create a new solution-level WorkAttempt.

In DAG terms:

    review node = rework
      -> new WorkAttempt
      -> new DAG revision / nodes associated with the new attempt

Existing maxReworks remains useful.

### 10.2.1 Re-plan versus WorkAttempt boundary

Re-plan and WorkAttempt are deliberately separate concepts.

Keep the same WorkAttempt when the plan changes but the current solution context remains valid, including:

- more analysis is needed;
- verification failed and the same workspace/candidate should be repaired;
- an executor step needs retry/continuation within existing pinned Workflow/Deployment/runtime constraints;
- pending future nodes are reordered, added, or removed without changing the Attempt's capability/snapshot contract.

Create a new WorkAttempt when the current solution-level candidate is rejected or the execution contract must materially change, including:

- review/human feedback requests rework of a previously presented candidate;
- a new requirement needs permissions/runtime/deployment/policy incompatible with the active Attempt snapshot;
- a policy re-plan explicitly abandons the current solution approach;
- the current workspace/Attempt cannot safely be reused.

DAG revision therefore does not imply new WorkAttempt, and new WorkAttempt always creates a new planning context linked to the originating revision/feedback.

### 10.3 Verification

Repository Verification Policy remains the source of concrete build/test execution commands.

DAG nodes request evidence/capability, for example build and unit_test. The Planner must not generate arbitrary build/test shell commands when repository policy already owns those commands.

### 10.4 Review

Review continues to bind to subject revision. Agent review and Human review remain possible executor implementations.

### 10.5 Publication and Change Request

Publication remains a protected side-effect domain. DAG nodes may request publication/change-request actions, but Policy Validator and existing publication policy enforce repository identity, credentials, branch rules, review/approval prerequisites, subject revision, idempotency, and change-request permissions.

---

## 11. Planner vs Platform Trust Boundary

Planner may decide decomposition, ordering among allowed tasks, whether further analysis is useful, which allowed capability/expert should be used, parallelizable work, recovery strategy after a failure, and additional validation beyond minimum requirements.

Platform must decide:

- whether permissions allow an action;
- whether a node type/executor is allowed;
- whether required evidence may be skipped;
- whether a review is stale;
- whether publication is legal;
- whether approval is required;
- whether retry/rework/continuation budgets remain;
- whether a node is Ready;
- whether a Work is complete;
- whether side effects are idempotent;
- whether state/revision/fencing checks pass.

The Planner may propose skipping tests because a change looks trivial. The platform must reject that plan when RequirementSnapshot or Workflow policy requires those tests.

---

## 11.1 Node/Attempt/Task/Workspace Mapping

The generic DAG must preserve existing ownership boundaries instead of assuming every node is an ExpertTask.

- Work owns the current DAG and RequirementSnapshot.
- WorkAttempt owns one solution-level execution context and its pinned Workflow/Deployment contract.
- Agent nodes normally execute through ExpertTask/Run and may reuse the Attempt workspace according to current continuation semantics.
- Verification/review/publication/change-request nodes use their existing specialized executors/stores and reference the WorkAttempt/workspace/subject they validate.
- A node that mutates a repository must declare the target workspace/resource identity; parallel mutation of the same writable workspace is prohibited unless a future policy explicitly supports a safe merge strategy.
- Parallel read-only nodes may share a subject revision. Parallel writable nodes require distinct workspace/resource identities and an explicit later join/integration step.

A Work may eventually contain nodes associated with different repositories/resources, but v1 must not pretend the current single-active-Attempt workspace model already supports arbitrary multi-repository mutation.

**Phase D extension — completed 2026-11-25.**

The bounded-v1 limitation above remains historical context; the implemented Phase D model extends the same ownership boundary without introducing one fixed pipeline per repository:

- one solution-level WorkAttempt keeps the pinned Workflow/Deployment contract;
- that Attempt may own multiple durable resource-scoped workspaces, keyed by stable repository resource identities such as `repo:<repositoryId>`, provided the pinned Deployment authorizes those repositories;
- each repository resource has its own current subject revision, repository/deployment capability context, verification evidence, publication/change-request obligations, and workspace;
- the legacy `workspace` resource remains the compatibility alias for the primary repository;
- unordered writes to the same repository resource are rejected, while writes to distinct repository resources may proceed independently;
- Agent/Verification/Review/Delivery adapters resolve the node’s repository resource rather than implicitly reusing the primary repository;
- integration/join nodes may depend on results from multiple repository branches; completion remains blocked until every resource-bound required obligation is satisfied;
- resource subject changes stale evidence only for the affected resource, while the Work maintains a deterministic composite subject for whole-Work CAS/audit identity.

Verification evidence: the multi-repository regression suite passed 9 targeted cases, covering durable multi-workspace ownership, distinct-resource parallel writes, same-resource write rejection, integration joins, resource-scoped subject/evidence staleness, resource-bound verification, actual Agent dispatch to different repository workspaces, and per-repository publication/change-request obligations across replans.

---

## 12. Completion Semantics

Completion becomes requirement-driven rather than hard-coded Workflow-sequence-driven.

Completion is evaluated from obligations, not from whether a particular planned path happens to exist.

First compute the effective required obligations from the current RequirementSnapshot plus pinned mandatory policy. Then evaluate each obligation against current non-stale Facts/Evidence/Artifacts. DAG nodes are mechanisms for producing satisfaction evidence; the existence or removal of a DAG path cannot by itself remove an obligation.

Work is complete when:

- every effective required obligation is satisfied;
- every mandatory policy gate is satisfied;
- no unresolved blocker exists;
- no running node execution or active WorkAttempt can still mutate facts relevant to completion;
- current DAG revision is valid and contains no unresolved required execution selected to satisfy an outstanding obligation;
- completion CAS succeeds against the same requirement, plan, subject, and Work revisions that were evaluated.

Thus Requirement satisfaction is authoritative; DAG topology is not allowed to redefine what success means.

### 12.1 Terminal failure precedence

Completion evaluation has explicit precedence over terminal execution problems:

1. cancelled Work cannot complete;
2. any current, unresolved external_outcome_unknown affecting a required obligation/resource blocks completion;
3. a failed node selected by the current accepted plan to satisfy an outstanding required obligation prevents completion while retry/re-plan is pending or remains eligible under policy, unless a later accepted plan explicitly supersedes that responsibility;
4. when retry/re-plan budget is exhausted and no valid alternate plan can satisfy the obligation, transition Work to the policy-defined failed or blocked terminal state, never completed;
5. plan-deadlock with outstanding obligations blocks completion and requires re-plan/operator resolution;
6. only after the above conditions are clear may normal requirement/policy completion be evaluated.

A historical failed node stops blocking completion only when a later accepted DAG revision explicitly supersedes that logical responsibility and the corresponding obligation is satisfied by valid current evidence/artifact/fact. Merely deleting a future path or having no Ready nodes never converts failure into success.

This allows readonly analysis to complete without publication, no-change review to complete without artificial code change, user-requested build/test to run even without workspace modification, code modification to require verification/review/publication when policy requires it, and future non-code workflows to define different completion evidence.

---

## 13. Cross-domain Generality Examples

These examples validate generality; they are not the source of the abstraction.

### Code Review With Conditional Fix

    Analyze
      |
      +-- no finding --> Report --> Complete
      |
      +-- finding --> Modify --> Verify --> Review --> Publish

### Verification Requested Without Modification

    Inspect -> Build -> CTest -> Complete

### Investigation

    Collect logs ----+
    Search code -----+--> Synthesize --> Report
    Query knowledge -+

### Multi-repository Change

    Modify Repo A ---+
                     +--> Integration Verification --> Review --> Publish
    Modify Repo B ---+

### Release / Deployment

    Build Artifact -> Validate Artifact -> Approval -> Deploy -> Smoke Check

### Knowledge Feedback

    Task Execution -> Extract Knowledge -> Review Knowledge -> Publish Knowledge

---

## 14. Durability, Idempotency, and Restart

Dynamic DAG must not weaken current durability guarantees.

Persist:

- RequirementSnapshot revision;
- Workflow version;
- Deployment config version;
- DAG revision;
- planner identity/version;
- policy validator version;
- node definitions;
- node executions;
- node outputs;
- subject revisions.

Every side-effecting node execution needs a stable idempotency identity derived from durable execution identity, not from plan revision. The base identity is workItemId + logicalNodeId + executionGeneration + executor capability + subject/resource identity. dagRevision is audit provenance only and MUST NOT change the idempotency key of a retained logical node. A repeated side effect is allowed only after the platform explicitly creates a new executionGeneration according to retry/re-plan policy.

Scheduler must persist execution intent/claim before performing external side effects under fencing/idempotency protection.

### 14.1 Node execution atomicity protocol

For each executable node, the platform uses a durable execution generation:

1. Scheduler CAS-claims the node against current Work/DAG/node state and persists execution intent plus idempotency identity.
2. Executor performs the action using the persisted identity/fence where the external system supports it.
3. Result reconciliation persists Facts/Evidence/Artifacts and transitions that execution generation exactly once.
4. Scheduler derives later readiness only from reconciled durable results.

If the process crashes after the external side effect but before local result persistence, restart must first query/reconcile the external operation when possible; it must not blindly replay a non-idempotent action.

Node claim fencing complements, rather than replaces, the existing Work orchestration fence. Work-level reconciliation prevents concurrent graph mutation; node-level execution identity prevents duplicated side effects.

### 14.2 Unknown external outcomes

Node execution state must distinguish a normal failure from an external outcome that cannot yet be proven.

For a side-effecting executor:

- if the external system supports lookup by idempotency/correlation identity, restart reconciliation queries that identity before any retry;
- if the external result cannot be queried and the operation is not safely idempotent, persist execution state as external_outcome_unknown and block further dependent/mutating actions with an explicit external_outcome_unknown blocker;
- manual/operator reconciliation may resolve that execution to succeeded, failed, or abandoned according to executor-specific evidence;
- a late result is accepted into the historical execution only when it matches the same nodeExecutionId/executionGeneration/fence identity;
- a late result for a cancelled or superseded execution is recorded for audit but cannot satisfy the current RequirementSnapshot or activate a newer DAG revision unless explicit reconciliation rebinds it under policy.

The platform must prefer a visible blocked/unknown state over replaying a potentially duplicated external mutation.

**Restart/unknown-outcome remediation — completed 2026-11-25.**

- Expired running execution without durable correlation is converted to external_outcome_unknown rather than replayed.
- Expired running execution with a durable externalRef is reconciled when the adapter exposes a reconcile handler; if the adapter cannot query/reconcile that correlation, the same execution is conservatively converted to external_outcome_unknown while preserving the original correlation reference.
- This prevents both duplicate external mutation and a permanently-running unqueryable execution after restart.
- Verification evidence: TypeScript build passed and the three targeted runtime cases passed 3/3 (failure-conditioned edge, no-correlation unknown recovery, correlated-but-unqueryable unknown recovery).
- Follow-up B2 remediation scopes unknown-outcome readiness to the current DAG and the affected dependency/resource boundary: descendants and same-resource mutations remain blocked, while historical removed nodes and independent branches on unrelated resources do not globally stop safe progress. Completion still evaluates only current-revision executions and remains fail-closed for current unknown outcomes.
- B2 evidence: TypeScript build passed and three readiness/completion cases passed 3/3, including historical/unrelated unknown isolation without weakening current unknown completion blocking.
- B3 runtime remediation applies the same scope at orchestration level: when a current unknown outcome exists, Runtime first schedules any scoped-safe ready node, waits for scoped-safe running/wait nodes, and only writes the Work-level DAG_EXTERNAL_OUTCOME_UNKNOWN blocker after no safe progress remains. Manual/user/policy replans do not bypass the unknown outcome.
- B3 evidence: TypeScript build passed and the two runtime cases passed 2/2 (independent safe branch progresses before blocking; unknown-only Work still blocks without replay/completion).

Restart reconciliation must distinguish:

- planned but not started;
- started but result unknown;
- completed with persisted result;
- external side effect completed but local result not yet persisted.

nextActionType alone is insufficient as historical explanation. Persist append-only planning/scheduling decisions with Work state revision, DAG revision, input subject revision, selected node/action, reason code, relevant requirement IDs, policy rule/version, idempotency reference, and result reference.

---

## 15. Versioning, Engine Binding, and Compatibility

Existing semantic Workflow IDs such as bug-fix, feature-change, refactor, test-improvement, build-fix, release-change, investigation, and code-review remain useful as selection semantics, policy presets, and planning context. They are not execution engines and must not encode a fixed node sequence.

Dynamic Runtime DAG is the only execution engine for every Work created after the full-cutover migration. Engine choice is bound durably on the Work itself, not selected from Workflow policy:

    Work.orchestrationEngine = dynamic-dag

Existing Work records created before the cutover retain their historical engine binding:

    Work.orchestrationEngine = legacy-single-node

The migration must backfill all pre-cutover Work records to legacy-single-node before new Work creation switches to dynamic-dag. This preserves restart behavior and audit history without silently changing any existing Work/Attempt execution semantics.

WorkflowDefinition.graph.mode is deprecated as an execution selector. Historical Workflow JSON containing graph.mode = single-node or graph.mode = dynamic-dag remains readable for snapshot compatibility, but:
- it must not decide the engine for a newly created Work;
- Admin must not expose engine selection as a normal Workflow policy field;
- new or cloned Workflow versions may preserve the compatibility field internally, but platform behavior is determined by Work.orchestrationEngine;
- Policy Validator must validate the proposed DAG against Workflow policy regardless of historical graph.mode.

Do not silently change Workflow/Deployment snapshots of a running WorkAttempt. If a new plan requires policy/capability incompatible with the active Attempt, block or create a new policy-replan WorkAttempt rather than mutating the active snapshot.
---

## 16. Suggested v1 Scope

First dynamic-DAG version should be deliberately bounded.

Durable graph primitives:

- DAG revision;
- node;
- edge;
- node execution state;
- supersession;
- planner proposal;
- validator decision;
- append-only decision history.

Initial executor adapters:

- agent;
- verification;
- review;
- approval/wait;
- publication;
- change_request.

Initial predicate language:

- node result;
- Fact;
- Evidence;
- Artifact presence;
- subject revision;
- blocker state.

No arbitrary script predicates.

v1 predicate semantics are intentionally small and typed:

- v1 behavioral execution supports join mode all only; any/race joins are deferred until cancellation and losing-branch semantics are implemented;
- a dependency edge is satisfied only when its predecessor execution is reconciled succeeded and its optional typed Fact/Evidence predicate evaluates true;
- typed predicates evaluate to true, false, or unknown; unknown never makes a node ready;
- predecessor failed, cancelled, superseded, or external_outcome_unknown never satisfies a normal v1 dependency edge;
- failure does not implicitly fail unrelated branches; it emits a durable fact/event and triggers the configured retry/re-plan/block behavior;
- superseded pending nodes are not failures and never satisfy successor dependencies;
- ready is derived by Scheduler and is not a durable source-of-truth state; durable execution states are pending, claimed/running, succeeded, failed, cancelled, superseded, and external_outcome_unknown, plus claims/blockers.

v1 therefore has one deterministic readiness rule: all incoming dependencies satisfied AND all node requirements/predicates true AND no policy/resource blocker. It does not introduce a general expression DSL or any/race joins.

Initial re-plan support:

- explicit Planner re-plan request;
- verification failure;
- review rework;
- new user requirement;
- blocker resolution;
- stale pending plan after subject revision change.

Map current continuation/rework behavior into DAG before replacing those APIs.

### v1 bounded vertical slice

The first behavioral slice should remain within the capabilities current code can prove safely:

- one Work;
- one active WorkAttempt at a time;
- one writable repository workspace per active Attempt;
- agent -> verification -> review -> publication/change-request executors;
- sequential execution plus read-only parallelism only if it does not introduce new shared-state semantics;
- dynamic re-plan after agent result, verification failure, review rework, and explicit requirement update;
- no arbitrary multi-repository write coordination in the first behavioral cut.

Success criteria for this slice are durability/restart correctness, no duplicate side effects, correct stale-evidence behavior, and behavior parity for existing code-change flows before adding broader executor types.

---

## 17. Migration Strategy

### Phase A: Introduce DAG as a derived shadow projection

- Keep current public MCP Work APIs and current Workflow selection.
- Existing Work/Attempt/Task/Review/Publication stores remain the only behavioral sources of truth.
- Do NOT assume one cross-store transaction: current Work and ExpertTask state live in separate persistence boundaries.
- Build/update the shadow DAG through a projector that reads authoritative committed state from the existing stores and writes an independently rebuildable projection.
- Store projection source digests/checkpoints so reconciliation can detect that source state changed while projection was being built.
- On startup and periodically, rebuild or reconcile the projection from authoritative state and compare semantic digests; repair projection drift rather than changing source behavior.
- Existing events may assist observability but are not assumed to be a complete replay log.
- The shadow graph is read-only to Scheduler/Planner in Phase A, and no behavior may depend on projection freshness.

Goal: prove graph identity, reconstruction, drift detection, and observability without cross-database atomicity assumptions or a dual-master state machine.

### Phase B: Scheduler owns node progression

- Move verification/review/publication progression behind DAG node readiness.
- Preserve existing continuation/rework semantics.
- Completion derives from requirements + policy + current DAG.

### Phase C: Add Planner / re-planning

- Introduce Proposed DAG Revision.
- Add Policy Validator.
- Add supersession.
- Allow event-triggered dynamic re-planning.

### Phase D: Expand generality

- parallel nodes;
- multi-repository execution;
- external action adapters;
- source/event waits;
- configurable re-plan policy;
- optional user/admin DAG visualization.

**Implementation status — Phase D generality completed 2026-11-25.**

- Parallel execution: Scheduler supports parallel read-only work and independent writable branches; Validator rejects unsafe unordered writes to the same resource.
- Multi-repository execution: completed using resource-scoped repository workspaces, subjects, policies, evidence and delivery obligations within one solution-level WorkAttempt; integration joins are supported.
- External actions: completed through the capability-registered `external_action` executor with fail-closed validation and normal DAG claim/fence/idempotency semantics.
- Source/event waits: durable wait state, correlation keys, signal de-duplication, expiry/cancellation, late-event handling and explicit signal control are implemented.
- Re-plan policy: configurable triggers and deterministic replan/rework/continuation budgets are implemented and pinned into policy context.
- Admin visualization: implemented as read-only observability. Work detail exposes current DAG, revision history, RequirementSnapshot identity, Planner/Validator proposals, node execution generations, waits, late/unknown results, decisions and resource workspaces; the UI renders these without providing a graph editor.
- Verification evidence: multi-repository coverage passed 9 targeted cases, external-action coverage passed 3/3, and Admin Dynamic-DAG observability/API coverage passed its end-to-end regression.

### Phase E: Full Dynamic-DAG cutover

- Add a durable Work-level orchestration engine binding.
- Backfill all pre-cutover Work rows to legacy-single-node.
- Bind every newly created Work to dynamic-dag, including Work created from historical Workflow versions whose JSON still says graph.mode = single-node.
- Route submit/reconcile/resume/cancel/replan/completion behavior by Work.orchestrationEngine rather than Workflow.graph.mode.
- Remove Workflow.graph.mode as a user-facing Admin control and treat it as compatibility-only metadata.
- Keep the legacy WorkOrchestrator path only for already-persisted legacy-single-node Work; it must never create a new legacy Work after cutover.
- Ensure Dynamic DAG can consume all existing semantic Workflow policies without requiring per-Workflow DAG implementations.
- Add migration tests proving an old database preserves old Work behavior while newly created Work uses Dynamic DAG immediately after reopen.
- Add API/Admin observability for the Work-level engine so historical execution remains explainable.

Full-cutover acceptance criteria:
- zero new Work rows with legacy-single-node after migration;
- a new Work created from any selectable Workflow enters WorkDagRuntime;
- a pre-cutover unfinished Work continues the legacy path after restart;
- manual re-plan is available for every new Work and rejected for legacy Work;
- Dynamic DAG completion is authoritative for every new Work;
- no Workflow ID requires a hard-coded DAG topology to participate in Dynamic DAG execution.

This migration avoids replacing the existing reliable orchestration core in one step.

---

## 17.1 Generic failure, cancellation, wait, and deadlock semantics

The DAG layer must define platform-level behavior for cases that are not code-change-specific:

- Work cancellation prevents new node claims, propagates cancellation to active cancellable executors, and ignores/quarantines late results that cannot satisfy a newer plan/subject.
- External wait/event nodes persist subscription identity, correlation key, timeout, expiry, and deduplication identity. Late events after cancellation/supersession are recorded but cannot reactivate the Work.
- Planner failure/timeout leaves the current accepted DAG unchanged and follows retry/block policy.
- Validator rejection records a stable rejection code and either triggers bounded re-plan or blocks when no valid plan can be produced.
- If outstanding obligations exist but Scheduler finds no Ready/running/waiting node, the Work enters a diagnosable plan-deadlock/block state rather than silently completing.
- Resource acquisition must be explicit and fenced. v1 supports current workspace ownership rules; generalized resource locking is deferred until a concrete multi-resource executor requires it.

---

## 18. Invariants

1. Completed historical nodes are immutable.
2. Running nodes cannot be silently superseded.
3. Side effects are idempotent and fenced.
4. Evidence is bound to a subject revision where applicable.
5. Stale evidence cannot satisfy current requirements.
6. Work-level requirements cannot weaken Workflow/organization policy.
7. Planner cannot grant permissions or bypass protected executors.
8. Publication cannot occur without all mandatory policy gates.
9. Completion is decided by the Hub, not by an Agent statement.
10. Re-plan history is append-only and queryable.
11. Planner proposals, validator decisions, accepted DAG revisions, node claims, and execution results form one linked audit chain.
12. Requirement updates are versioned and cannot silently reinterpret historical completion evidence.
13. An accepted DAG revision never causes a retained logical node to execute again solely because the plan revision changed.
14. DAG revision is never part of the base idempotency identity for a retained logical node execution.
15. Unknown non-idempotent external outcomes block dependent mutation until reconciled.
16. Unresolved current-plan terminal failure or plan-deadlock with outstanding obligations has precedence over completion.
17. Active WorkAttempt snapshots are not silently rewritten.
18. Logical loops are represented through new node instances/revisions, not persistent cyclic edges.

---

## 19. Alternatives Considered

### A. Continue Fixed Workflow Presets

Rejected as the long-term execution model because natural-language requirement combinations cause Workflow explosion. Semantic presets may remain useful for selection and policy defaults.

### B. Deterministic Next-Action Resolver Without DAG

Simpler short-term and matches much of the current Orchestrator, but rejected as the long-term model because increasing branches, parallelism, and replanning would hide an implicit DAG in code and make dependencies/history harder to inspect.

Deterministic resolver logic remains necessary inside Scheduler and Policy Validator.

### C. Static Workflow DAG

Better than a fixed linear lifecycle but insufficient as the sole model for open-ended work where findings change the plan. Static DAG templates may remain useful as initial plan seeds.

### D. Fully LLM-controlled Dynamic DAG

Maximally flexible but unsafe and difficult to reproduce. Rejected.

Planner produces proposals; platform validation and scheduling remain deterministic.

---

## 19.1 Review-gated readiness for implementation planning

This architecture should not enter implementation planning until the following contracts are explicit enough to test:

- DAG revision vs logical node vs execution generation identity;
- RequirementSnapshot authority, revision, and policy binding;
- WorkAttempt/re-plan boundary;
- node claim/idempotency/restart protocol;
- typed v1 edge/unknown/failure semantics with all-join only;
- cancellation/wait/deadlock and external_outcome_unknown behavior;
- Phase A rebuildable shadow projection across current separate stores;
- bounded v1 vertical slice and acceptance criteria.

These are architecture contracts, not implementation details.

---

## 20. Recommended Direction

Adopt versioned Dynamic Runtime DAG as the universal Work Orchestration execution model for all newly created Work.

The end state is not a permanent dual-engine product. Legacy single-node orchestration exists only as a compatibility executor for Work records created before the cutover. Workflow policy does not choose the execution engine.

Target separation:

    Work
      = durable user goal
      + durable orchestrationEngine binding

    RequirementSnapshot
      = durable definition of what must be satisfied

    Workflow Policy
      = stable permissions, mandatory guardrails, limits
      = no fixed execution sequence
      = no user-selectable engine

    Planner
      = proposes how to make progress

    Runtime DAG
      = concrete versioned execution plan for every new Work

    Policy Validator
      = proves the plan is allowed

    Scheduler
      = deterministically selects ready nodes

    Executor Adapters
      = perform actual work

    Facts / Evidence / Artifacts
      = durable results used by gates and future planning

    DAG Revision
      = explainable evolution of the plan as new information arrives

Compatibility boundary:

    pre-cutover Work
      -> legacy-single-node until terminal

    post-cutover Work
      -> dynamic-dag always

This preserves historical behavior while completing the architectural migration: semantic Workflows remain policy/selection context, but Dynamic Runtime DAG is the single execution model for all future Work and can evolve beyond code-change workflows without adding hard-coded Workflow-specific pipelines.