# DSH Studio Capability Adoption Design for Team Skill Hub

> Status: Architecture comparison draft  
> Date: 2026-12-18  
> Target repository snapshot: `master` @ `516947c53f234bc4990dc6b79ca14c29f379d939`  
> DSH Studio comparison snapshot: `marsken88/dsh-studio` @ `c384cb68e6cb11c69216416ba89d349a4f089795` (main, 2026-12-07)  
> Scope: capability inventory, current-code mapping, architectural gaps, adoption decisions and phased recommendations. This document does not authorize implementation.

## 1. Intent

Evaluate DSH Studio as a source of reusable engineering-workspace and multi-agent runtime ideas, then compare those ideas against the current Team Skill Hub implementation.

The purpose is not to reproduce DSH Studio feature-for-feature. Team Skill Hub already has a durable Dynamic Runtime DAG, execution contracts, evidence validity, worker execution, retries, external-action reconciliation and multi-resource workspaces. The important question is where DSH provides a missing capability, a better operational loop, or a useful product interaction that Team Skill Hub has not yet closed.

This document must distinguish:

1. Already implemented in Team Skill Hub.
2. Implemented partially, but with a narrower contract or incomplete end-to-end loop.
3. Missing and potentially worth adopting.
4. Intentionally different because Team Skill Hub has a more general or safer architecture.
5. Product/UI capabilities intentionally deferred.

The output is an umbrella adoption design and prioritization baseline, not one implementation plan. Collaboration/Handoff, Session Lifecycle, Activity/Recovery, Playbooks/Planner integration, and Learning/Analytics are separate implementation tracks with dependencies. After this design is reviewed and approved, create a bounded implementation plan for P0.1 Handoff only; review its implementation before planning P0.2 Consultation/Recall. Do not combine these distinct changes or turn the whole roadmap into one large plan.

## 2. Executive conclusion

### 2.1 Main finding

Team Skill Hub is not missing the orchestration foundation that DSH Studio has. In several areas Team Skill Hub already has a more general and durable architecture:

- Dynamic DAG planning and validation as the execution authority, with reusable role/capability Playbooks available as optional planning inputs rather than mandatory fixed sequences.
- Versioned requirements and policy snapshots.
- Immutable DAG proposals and revisions.
- Capability/provider/execution-contract separation.
- Facts, evidence and artifacts with provenance and validity constraints.
- Resource-scoped execution environments and mutable environment revisions.
- Leases, fencing, idempotency, stale-result rejection and external-side-effect reconciliation.
- Verification and review as explicit DAG responsibilities.
- Replan budgets, failure classification and bounded retry behavior.

Therefore, copying DSH's task/board architecture would be a regression in generality.

### 2.2 DSH's strongest incremental value

The highest-value DSH ideas for Team Skill Hub are operational capabilities around the existing DAG:

1. **Agent collaboration:** consultation, expert recall and delegation as distinct actions, with a tolerant handoff contract.
2. **Session lifecycle:** context-pressure observation, compaction, session generation/rotation and safe continuation from durable WorkItem facts.
3. **Unified execution feed:** a coherent timeline across DAG decisions, ExpertTask activity, worker stages, verification, review and external actions.
4. **Fair dispatch:** round-robin distribution among otherwise eligible experts, with Team Skill Hub's worker/deployment capacity constraints integrated only where they are measured.
5. **Typed waiting and escalation:** condition-driven waits, expiry, signals and explicit escalation policy, distinct from human-authoritative blocking.
6. **Evidence-derived learning:** mine reusable skills from verified task evidence, with review before publication.
7. **Operational analytics:** per-WorkItem cost/context, retries, intervention, stall and rework measurements.
8. **Reusable Role/Capability Playbooks:** capture proven role methods and SOP patterns that the Planner can selectively instantiate and adapt into a Dynamic DAG.

### 2.3 The most important architectural decision

Do not create a second orchestration engine beside Dynamic DAG.

Adopt these capabilities as services around the existing WorkItem / WorkAttempt / DAG Node Execution / ExpertTask model:

- Collaboration Service
- Role/Capability Playbook Library (Planner input, not a workflow engine)
- Session Lifecycle Manager
- Execution Activity Projection
- Capacity-aware Scheduler policy
- Typed Wait / Escalation policy
- Evidence-to-Knowledge / Skill Curation
- Runtime Analytics

The DAG remains the source of planned work and required outcomes. The runtime remains the authority for dispatch, retries, reconciliation and completion.

## 3. Comparison scope and evidence rules

### 3.1 Approaches considered

| Approach                                                                                          | Description                                                                                                                                     | Assessment                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A. Replace Dynamic DAG with DSH-style fixed roles/board workflow                                  | Make role sequence and card state the primary orchestration model                                                                               | Rejected: loses arbitrary conditional dependencies, replan semantics, evidence contracts and cross-resource execution already present in Team Skill Hub.           |
| B. Add a parallel DSH-inspired orchestration engine                                               | Keep Dynamic DAG but create a second task/session/dispatch lifecycle for collaboration and Studio features                                      | Rejected: duplicates ownership, status, retry, event and recovery logic; creates two competing sources of truth.                                                   |
| C. Extend existing Dynamic DAG with bounded collaboration/runtime services and advisory Playbooks | Keep current WorkItem/DAG authority; add narrow side-execution for consultation, explicit session generations, projections and planner guidance | Selected: maximizes reuse, keeps deterministic lifecycle boundaries and adopts DSH's strongest collaboration ideas without copying its fixed workflow assumptions. |

The remainder of this document specifies Approach C and records which DSH capabilities are already covered, partially covered, missing or intentionally deferred.

### 3.2 Source snapshots

The DSH comparison is pinned to commit `c384cb68e6cb11c69216416ba89d349a4f089795`, rather than an unpinned moving branch. Its README describes a DSH-hosted requirement/task workspace with a Kanban board, role agents, project/service model, handoff contracts, verification, merge gates, release controls and analytics.

Team Skill Hub was inspected on `master` at `516947c53f234bc4990dc6b79ca14c29f379d939`. The working tree already contains unrelated untracked files and directories. Those are pre-existing user work and are outside this design's scope.

### 3.3 Status meanings

| Status                   | Meaning                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| Existing / strong        | The core capability and durable contract already exist in Team Skill Hub.                   |
| Partial                  | A related mechanism exists, but not the same capability or not a complete operational loop. |
| Gap                      | No equivalent first-class capability was found in the inspected code.                       |
| Intentional non-adoption | DSH's approach is narrower or less suitable than Team Skill Hub's current architecture.     |
| Deferred                 | Useful product capability, but not part of the current runtime reliability scope.           |

A status of "not found" means no first-class equivalent was found in the inspected source paths; it is not a claim that no incidental implementation could exist elsewhere.

## 4. Team Skill Hub current architecture baseline

This section records the implementation that should be reused rather than duplicated.

### 4.1 Dynamic planning and runtime

Relevant code:

- `src/expert-platform/work-dag.ts`
- `src/expert-platform/work-dag-engine.ts`
- `src/expert-platform/work-dag-runtime.ts`
- `src/expert-platform/work-dag-runtime-service.ts`
- `src/expert-platform/work-dag-planners.ts`
- `src/expert-platform/work-dag-policy.ts`
- `src/expert-platform/work-orchestration-store.ts`

Existing mechanisms include:

- Runtime DAG node kinds for agent, verification, review, approval, publication, change request, wait and external action.
- Conditional predicates over facts, evidence, artifacts, subjects, blockers and node results.
- Planner input snapshots with requirement, policy, execution, evidence and artifact context.
- Versioned proposals, graph revisions, validation results and planner failure diagnostics.
- Replanning on initial execution, agent result, verification failure, review rework, user update, new information, subject change, blocker resolution and manual request, subject to policy.
- Bounded replan budgets.
- Ready-node scheduling, execution claims, lease/fence ownership and generation tracking.
- Recovery of a claimed node after restart.
- Reconciliation of external operations before starting new mutations.
- Explicit treatment of unknown external outcomes rather than blindly repeating a side effect.

The scheduler currently selects a ready node for one WorkItem execution step. It does not implement DSH-style round-robin fairness across expert identities.

### 4.2 Requirements, output contracts and evidence

Relevant code:

- `src/expert-platform/work-dag-requirements.ts`
- `src/expert-platform/work-dag-output-contracts.ts`
- `src/expert-platform/work-dag-policy-context.ts`
- `src/expert-platform/work-dag-runtime.ts`
- `src/expert-platform/work-orchestration-store.ts`

Existing mechanisms include:

- Immutable requirement snapshots and requirement revisions.
- Required/preferred constraints, unresolved requirements and resource scope.
- Output contracts for facts, evidence and artifacts.
- Producer/consumer declarations, scope, cardinality, validity rules and digest validation.
- Evidence/artifact provenance bound to source execution, subject revision, requirement semantics, relevant policy and environment identity.
- Stale output detection and completion evaluation against current requirements and subject state.
- Requirement update impact classification, including semantic and execution-contract changes.

This is already a stronger basis for evidence freshness than a simple "PRD changed, mark tests for rerun" flag. DSH's impact workflow is a useful UX and policy reference, not a reason to add a second evidence-validity model.

### 4.3 Capability and execution provider model

Relevant code:

- `src/expert-platform/capability-provider.ts`
- `src/expert-platform/capability-provider-registry.ts`
- `src/expert-platform/config-verification-provider.ts`
- `src/expert-platform/work-dag-external-adapters.ts`
- `src/expert-platform/work-dag-output-contracts.ts`

Existing mechanisms include:

- Capability descriptors and provider descriptors with versioned digests.
- Provider execution target, permissions, side-effect class and idempotency semantics.
- Immutable execution contract snapshots.
- Config-driven and plugin-driven provider classes.
- Provider execution and optional reconciliation.
- Output validation against the DAG output contract.

This is the natural extension point for new verification, consultation or external-action providers. Do not add a parallel runner registry that bypasses capability contracts.

### 4.4 Expert dispatch and execution

Relevant code:

- `src/expert-platform/expert-dispatch-service.ts`
- `src/expert-platform/work-dag-expert-adapters.ts`
- `src/expert-platform/agent-execution-outcome.ts`
- `src/expert-platform/execution-activity.ts`
- `src/expert-platform/remote-worker.ts`
- `src/expert-platform/task-store.ts`
- `src/expert-platform/persistent-worker-registry.ts`

Existing mechanisms include:

- Explicit or automatic expert selection, deployment routing and repository/runtime compatibility.
- Agent nodes dispatched as ExpertTasks, linked to a WorkAttempt and DAG node execution.
- ExpertTask continuation and retry reuse where safe.
- Runtime session ID and run ID persistence.
- Structured final outcome states: succeeded, blocked or failed, with reason codes.
- Agent final text is already persisted in `TaskRecord.result` and mapped to `DagNodeResult.summary`; what is missing is a first-class optional semantic handoff contract and explicit bounded downstream propagation policy.
- Missing outcome marker compatibility warning; malformed marker rejection.
- Sanitized bounded activity events, model start/active/output/completed/failed and coarse tool activity.
- Worker heartbeat, lease renewal, cancellation and bounded transient model retries.
- Persistent worker registration, credential authentication, capability declarations and worker status.

The current agent node explicitly forbids the agent from creating or controlling another WorkItem/ExpertTask through MCP. This prevents recursive orchestration but also means first-class in-run expert consultation/recall is not currently available.

### 4.5 Verification, review and delivery

Relevant code:

- `src/expert-platform/verification-policy.ts`
- `src/expert-platform/verification-runner.ts`
- `src/expert-platform/work-dag-expert-adapters.ts`
- `src/expert-platform/work-dag-delivery-adapters.ts`
- `src/expert-platform/work-dag-control-adapters.ts`
- `src/expert-platform/work-dag-policy.ts`

Existing mechanisms include:

- Verification policy steps with command arguments, timeout, evidence type and optional framework identity.
- Isolated Docker execution, read-only workspace mount, no network, resource limits and non-root execution.
- Evidence tied to subject revision, environment identity and verifier identity.
- Review, approval, publication and change-request DAG node types.
- Policy validation for required evidence, review-before-publication, approval-before-publication and required delivery paths.
- Wait and approval adapters that defer and later reconcile against durable records.

This should remain the quality/delivery foundation.

### 4.6 Events, activity and observability

Relevant code:

- `src/expert-platform/task-store.ts`
- `src/expert-platform/work-orchestration-store.ts`
- `src/expert-platform/execution-activity.ts`
- `src/client-events.ts`
- `src/observability.ts`
- `src/analytics.ts`

Existing mechanisms include:

- Per-WorkItem append-only `work_events` with monotonically increasing database event IDs and cursor-based reads.
- Per-ExpertTask `expert_events`, run-turn records and authenticated event cursors.
- WorkItem-level event projection across linked ExpertTasks.
- Deduplication of worker activity by source sequence.
- Bounded/sanitized model output previews; hidden reasoning and tool arguments are not persisted as visible activity.
- Client hook events including SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PreCompact, PostCompact, Stop and SessionEnd.
- Knowledge/Skill/MCP usage analytics and redaction of common secrets.

The events are useful but live in multiple stores and have different retention/semantics. Client hook compaction events are not proof that the remote WorkItem executor itself performs context-aware compaction or session rotation.

### 4.7 Knowledge and skill lifecycle

Relevant code:

- `src/observability.ts`
- `src/knowledge.ts`
- `src/knowledge-curation.ts`
- `src/knowledge-summary.ts`
- `src/skills.ts`
- `src/skill-bundle-service.ts`
- `src/skill-bundle-publishing.ts`

Existing mechanisms include:

- Knowledge/Skill candidates with source provenance and review status.
- Human approval/rejection and review reasons.
- Duplicate/related/updates/supersedes/conflict relationships.
- Optional curator proposals that cannot directly write knowledge.
- Skill/Knowledge bundle preview, review and Git-based publication.
- Usage and feedback analytics.

This is a meaningful knowledge governance system. The missing DSH-like capability is specifically deterministic extraction of a reusable Skill from a completed WorkItem's verified evidence, rather than general candidate curation.

## 5. DSH Studio capability comparison matrix

### 5.1 Collaboration and task shaping

| DSH capability                   | DSH implementation                                                                                                     | Team Skill Hub status                                                                                                                                                             | Adoption decision                                                                                                                                                                                                                  |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Multi-turn requirement assistant | `requirement-assist.js`: project context, duplicate check, confirmed/unconfirmed questions, bounded history compaction | Partial: RequirementSnapshot, deterministic resolver, unresolved requirements and LLM planner exist; no equivalent conversational clarification workspace was found               | Adopt only a lightweight optional clarification mode for ambiguous/high-impact work; simple tasks must bypass it                                                                                                                   |
| Dynamic expert consultation      | `studio_session_start`: expert chat without creating a task card                                                       | Gap as a first-class WorkItem collaboration operation; independent ExpertTask dispatch exists                                                                                     | Add Consultation as a non-mutating, non-owning operation                                                                                                                                                                           |
| Expert recall                    | `studio_task_mention`: call an expert against an existing task/card                                                    | Partial: planner may create new agent nodes; no explicit running-node recall API or expert-to-expert collaboration contract                                                       | Add Recall as a controlled DAG/runtime operation, not arbitrary nested Work creation                                                                                                                                               |
| Delegation                       | Task assignment and dispatcher handoff                                                                                 | Existing DAG agent nodes already represent durable delegated work                                                                                                                 | Keep DAG delegation; do not create a second delegation model                                                                                                                                                                       |
| Structured handoff               | Card contract for decisions, assumptions, unresolved items, risks and impact; injected before recent comments          | Partial: raw Agent result is already persisted and mapped to `DagNodeResult.summary`; no first-class optional semantic handoff envelope / bounded downstream propagation contract | Extend the existing result/context path with optional structured metadata; do not duplicate raw result storage or weaken the required outcome protocol                                                                             |
| Role playbooks / SOP templates   | `role-playbooks.js`: reusable Product/Architecture/Development/Test role guidance and methods                          | Partial: expert definitions/capabilities and node-specific runtime prompts exist; no separate general Role/Capability Playbook abstraction                                        | Adopt reusable role playbooks and SOP templates as optional Planner inputs. Planner selects, skips, combines, reorders, parallelizes and revisits roles based on intent and execution evidence; never impose a fixed role sequence |

### 5.2 Execution runtime and recovery

| DSH capability                  | DSH implementation                                                                                           | Team Skill Hub status                                                                                                                                                        | Adoption decision                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Agent Feed                      | `agent-feed.js`: session event capture and task commentary                                                   | Partial: ExpertTask activity events, WorkEvents and cursor APIs exist; projection is split across stores and event classes                                                   | Unify the read model, preserve current durable sources                                                         |
| Context pressure and compaction | `context-guard.js`, `context-runtime.js`: token pressure thresholds, host compaction and structured failures | Partial: Codex/Claude backends may auto-compact internally, but the Hub has no reliable occupancy observation or explicit compaction control                                 | Record backend-managed compaction as distinct; add telemetry/control only where providers expose reliable APIs |
| Session rotation                | `session-rotation.js`: generation increment, preserve old session, new session resumes from card facts       | Gap: run/session IDs and continuation exist, but no explicit context-triggered generation/rotation contract was found                                                        | Adopt a durable Session Generation model, separate from WorkAttempt and DAG node generation                    |
| Fair dispatch                   | `dispatch-order.js`: priority/order/dependencies plus `balanceByAgent` round-robin                           | Partial: DAG readiness and deployment routing exist; runtime chooses a ready node but no cross-expert fairness policy was found                                              | Add capacity-aware fairness only after collecting dispatch/load metrics                                        |
| Stall detection and retry       | `dispatch-state.js`: live-session-aware stalled detection, cooldown, bounded handoff retry                   | Partial: leases, heartbeats, failure classification, retry limits and reconciliation exist; no equivalent shared no-progress detector across all WorkItem activity was found | Extend reconciliation with explicit progress freshness and retry budgets; avoid blind Nudge loops              |
| Conditional wait                | `block-until.js`: typed conditions such as human signoff or sub-cards done                                   | Partial: DAG wait nodes, signals, expiry and blocker-resolution facts exist; WorkItem blocked state currently requires explicit manual replan                                | Prefer DAG Wait nodes and typed resume policies; keep human-authoritative blocks manual                        |
| External action reconciliation  | DSH dispatcher-side state handling                                                                           | Existing / strong: adapter reconciliation, external refs, unknown outcomes, leases and fences                                                                                | Keep current model; do not replace with timer-driven retries                                                   |
| Workspace isolation             | Card worktrees and service/project directories                                                               | Existing / strong: resource-scoped Workspaces, multi-repository Resource Group, environment revisions and worker affinity                                                    | Preserve Resource Group / Repository Set; do not copy one-card-one-worktree assumptions                        |

### 5.3 Learning, evidence and quality

| DSH capability       | DSH implementation                                                                                               | Team Skill Hub status                                                                                                                         | Adoption decision                                                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Team memory          | `team-memory.js`: bounded team-scoped lessons injected into prompts                                              | Partial: Project/Repository Knowledge and Skill lookup plus task feedback exist; no equivalent compact, typed WorkItem lesson store was found | Adopt scoped, evidence-linked memory; do not use arbitrary prompt stuffing                              |
| Skill mining         | `skill-mine.js`: create disabled Skill draft from actual acceptance anchors, commands, failures and review facts | Partial: candidate curation/publishing exists, but evidence-derived Skill mining from completed WorkItems was not found                       | Adopt deterministic extraction from verified evidence; human review remains mandatory                   |
| Requirement impact   | `impact.js`: detect downstream cases needing rerun after requirement/PRD changes                                 | Existing / strong at runtime contract level: requirement revisions, semantics digests and stale evidence checks exist                         | Reuse current evidence validity; add impact summaries/UX later                                          |
| Multi-design drafts  | `design.js`: multiple drafts, select final, review separately                                                    | Partial: planner proposals and immutable DAG revisions exist, but user-facing alternative design selection is not a general contract          | Optional architecture proposal comparison; not a universal gate                                         |
| Verification runners | `runners.js`: extensible HTTP/Shell/DB/Browser runners                                                           | Existing / strong foundation: VerificationPolicy, Docker runner, Capability Providers and external-action adapters                            | Extend via capability providers; do not introduce a parallel runner framework                           |
| Merge gate           | `merge-gate.js`: separate merge readiness from task completion                                                   | Existing / strong concept: review, evidence, approval, publication and change-request obligations are DAG-enforced                            | Preserve separate delivery/merge obligations; verify exact GitLab status-check integration per provider |
| Approval/escalation  | `escalation.js`: unattended session approval policy; `auto-accept.js`: evidence-based auto-completion            | Existing / partial: approval DAG nodes and policies exist; no general runtime permission-escalation framework was found                       | Keep approvals explicit; do not copy broad auto-allow or auto-accept defaults                           |
| Duplicate defects    | Bug-card duplicate relation and failure-to-defect workflow                                                       | Not established as a first-class general WorkItem failure-signature service in inspected runtime                                              | Defer until repeated failure data demonstrates value                                                    |

### 5.4 Observability and management

| DSH capability                            | DSH implementation                                                                                                          | Team Skill Hub status                                                                                                                                                                   | Adoption decision                                                                                     |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Event ledger                              | `event-ledger.js`: monotonic sequence, append-before-delivery, bounded 500-event webhook ledger                             | Partial: WorkEvents and ExpertTask events have monotonic cursors; not one unified domain event ledger. DSH's ledger is specifically a bounded webhook ledger, not a permanent audit log | Do not copy the 500-event cap or call it an audit ledger; define event semantics/retention per source |
| Context/cost analytics                    | `context-insight.js`, `usage.js`, `session-usage.js`: session token curves, context drops, model retries and estimated cost | Gap for WorkItem-level model token/context/cost analytics; current usage analytics mainly covers Skill/Knowledge/MCP actions                                                            | Adopt after session telemetry is available                                                            |
| Intervention analytics                    | `intervention.js`: actor classification, human/AI/system signoff and automation rate                                        | Implemented as observed WorkItem actor/intervention aggregates with unknown attribution kept explicit; token/cost/context measurements remain unavailable where no source exists        | Keep metrics derived/read-only; never infer autonomous completion from missing attribution            |
| Workload/SLA                              | `workload.js`, `sla.js`, `escalation.js`                                                                                    | Partial: worker health, leases, retry policy and task feedback exist; business SLA and escalation across WorkItems are not a unified runtime service                                    | Add SLA policy only for actionable service objectives; escalation must not mean unbounded retries     |
| Dashboard/Running Tray                    | Workbench KPIs, running agents, stalled cards and analytics pages                                                           | Work Items remains the all-status inventory; Running Tray is the active-DAG Studio panel, grouping node cards by WorkItem and dependency lane; analytics stays read-only                | Keep the DAG authoritative; cards may navigate/inspect but cannot mutate node state                   |
| Task drawer / code diff / artifact center | Card tabs for activity, diff, test, artifacts and delivery                                                                  | WorkItem detail includes DAG/history/review/evidence, correlated activity and a metadata-only artifact center; current DAG nodes now have read-only cards and dependency lanes          | Extend projections only where data is durable; keep artifact contents and evidence provenance guarded |
| Command palette                           | Search and jump across tasks/requirements/releases                                                                          | Ctrl/Cmd+K searches Admin resources and WorkItems; requirement/release business-suite navigation is not implemented                                                                     | Keep bounded cross-resource navigation; do not expand into a project/release authority                |
| Release/project management                | Projects, services, iterations, release approvals, smoke tests                                                              | Team Skill Hub has WorkItem delivery and GitLab source adapters, but not DSH's full business project/release management suite                                                           | Not a current adoption target                                                                         |

## 6. Deep gap analysis and recommended designs

### 6.1 Consultation, Recall and Delegation must be separate

These three operations have different ownership and lifecycle semantics.

**Consultation**

- Purpose: obtain advice, diagnosis or a second opinion.
- Does not own a DAG node or change WorkItem status.
- Does not mutate the primary workspace unless explicitly authorized.
- Result is attached to the source execution as a consultation artifact/note.
- A consultation failure should not automatically fail the primary node.

**Recall**

- Purpose: ask another expert to inspect a specific issue and return an actionable result to the current WorkItem.
- Must be linked to the originating WorkItem, DAG revision, node execution, resource identity and subject revision.
- Runs as a bounded, non-owning consultation side-execution by default; if durable follow-up work is required, the Planner adds DAG node(s) through normal replan.
- Must not permit arbitrary recursive Work creation.
- The planner/runtime decides whether the result changes the graph or simply informs the current node.

**Delegation**

- Purpose: transfer responsibility for a defined piece of work.
- Must be represented as durable DAG work with explicit output obligations.
- Existing agent nodes already provide this foundation.

Recommended contract:

**Separate the execution outcome protocol from the semantic handoff.** The existing `TEAM_SKILL_HUB_OUTCOME` contract remains the authoritative node outcome (`succeeded` / `blocked` / `failed`). The current compatibility behavior also remains explicit: a missing marker is accepted with `AGENT_OUTCOME_PROTOCOL_MISSING` warning, while a malformed/present-but-invalid marker remains an execution protocol error. Do not move optional handoff fields into this required marker.

The semantic handoff is a separate, tolerant payload:

- Preserve the complete natural-language final result as the primary handoff content.
- Optionally extract `decision`, `assumptions`, `unresolved`, `risks`, `impact` and `suggestedNextAction` from an optional structured block or best-effort organization of the natural-language result.
- Prefer an optional typed `handoff` metadata field on the existing `DagNodeResult` (or an equivalent result-metadata extension); keep the raw handoff body in the existing `DagNodeResult.summary` / `TaskRecord.result` path.
- Missing, partial, malformed or unparseable optional fields never invalidate an otherwise valid node outcome; retain the raw result and ignore invalid optional metadata.
- When a valid structured handoff is absent, use the bounded natural-language final result as a fallback handoff body. Do not fabricate typed fields by guessing; mark the fallback as unstructured and untrusted.
- Bind the handoff to its producer node/execution, DAG revision, subject/resource and timestamp using the existing execution identity/provenance rather than duplicating those identities in an untrusted Agent payload.
- Pass structured or fallback handoff to eligible downstream Agent nodes and Planner context under bounded context-selection rules; do not inject the entire prior conversation by default.
- Treat handoff as context, not proof of completion. It cannot satisfy Build/Test/Review/Approval requirements unless a separate trusted provider produces the required Evidence.

**Consultation and Recall invocation model:** a running Agent may call a dedicated, platform-mediated collaboration operation (not WorkItem/DAG control tools). The caller identity and source WorkItem/Attempt/NodeExecution are derived from authenticated execution context, never trusted from caller-supplied IDs. The platform authorizes the target expert/capability, creates a bounded child ExpertTask linked to the parent's WorkItem and WorkAttempt plus a dedicated parent NodeExecution correlation, dispatches it through the existing ExpertDispatchService/Worker path on an independent eligible worker/session, and returns the consultation result to the caller. It must not queue behind the caller's own serialized source session or wait on the same worker slot in a way that deadlocks the parent. The child execution is read-only by default; workspace mutation requires an explicitly granted, policy-pinned capability and must not share a writable workspace concurrently with the caller. The child cannot create nested WorkItems or recursively invoke collaboration without a separate bounded policy. Consultation/Recall results are stored as attributed artifacts/events and may inform the current Agent; if they imply additional durable work, the Planner must create it through a normal replan. Delegation remains a DAG node with its own output obligations.

Consultation and Recall should share one bounded collaboration execution mechanism with different context-binding modes: a general Consultation receives only explicitly selected project/repository context; an in-WorkItem Recall is bound to the authenticated source WorkItem/Attempt/NodeExecution and receives the minimum relevant task context. Neither is a new DAG node or delegated work item by default; both are side-executions correlated to the source. A consultation failure is a typed collaboration result and does not automatically fail the caller's node. The caller decides whether to continue, retry within budget, or report a blocker; the platform enforces timeout, concurrency, target authorization and per-node recall budgets.

This directly addresses the current brittleness concern without returning to a free-form, unbounded agent-controlled orchestration model.

### 6.2 Session lifecycle must be separate from WorkItem lifecycle

Current Team Skill Hub tracks runtime session IDs and run IDs and can continue a successful run. That is not equivalent to token-aware context lifecycle.

Recommended conceptual model:

```text
WorkItem
  └── WorkAttempt
        └── DAG Node Execution (generation / fencing)
              └── ExpertTask
                    └── Run / Turn
                          └── Runtime Session Generation
```

**Recommended identity model:** the ExpertTask is the long-lived agent work unit; it owns a sequence of Runtime Session Generations. A generation records one backend session identity and lifecycle. One generation may span multiple Run records when the backend resumes the same session; every Run references the generation it used. A dedicated session-generation record is preferred over overloading the single `expert_tasks.runtime_session_id` column. The current field can remain a compatibility pointer to the active generation during migration, but historical session IDs must be retained in generation records.

The Session Lifecycle Manager should own:

1. Context usage observations, where the backend exposes reliable measurements.
2. Configurable pressure thresholds and warning states.
3. Distinguish backend-managed automatic compaction from Hub-invoked provider-specific compaction calls.
4. Structured compaction failure classification.
5. Rotation when compaction is impossible or repeatedly ineffective.
6. Atomic generation increments and old-session retention, protected by the existing task/run fencing and idempotency rules.
7. Resume context assembled from WorkItem facts, handoff, artifacts, evidence, recent activity and current requirements.
8. A bounded recovery budget to avoid endless compaction/rotation loops.

A rotation creates a new Runtime Session Generation for the same ExpertTask; it does not create a new WorkItem, WorkAttempt or DAG node execution. The new generation receives a bounded reconstruction context and a new backend session identity. The prior generation remains queryable for diagnosis.

Important constraints:

- Codex and Claude backends may automatically compact their own context; that backend-managed behavior is not a Hub-issued compaction operation and does not, by itself, provide reliable occupancy telemetry to the Hub.
- Do not assume all backends expose token pressure measurements or explicit Hub-controlled compaction APIs.
- Unknown context pressure must remain unknown, not be estimated as a hard safety signal.
- Compaction must not run concurrently with an active write turn unless the backend explicitly supports it.
- A session rotation must not reset WorkAttempt, DAG revision, resource environment or execution idempotency.
- Old sessions are retained for diagnosis; they are not reused as active sessions.
- Context thresholds are policy, not hardcoded universal constants.

DSH's 85%/97% thresholds are useful operational examples, not defaults to copy without model/provider measurements.

### 6.3 Execution Feed should be a projection, not another source of truth

Team Skill Hub currently has multiple useful event sources:

- WorkItem lifecycle events.
- DAG decision and execution records.
- ExpertTask lifecycle and activity events.
- Worker execution stages and diagnostics.
- Verification results.
- Review decisions and approvals.
- Publication and external-action events.
- Client hook/observability events.

Recommended design:

- Preserve these authoritative stores.
- Reuse the existing `ExpertTaskStore.ownerWorkEvents` projection for ExpertTask events linked to a WorkItem, and the existing `WorkOrchestrationStore.listEvents` stream for WorkItem/DAG lifecycle events. These are two distinct source streams today; neither alone is the complete cross-domain timeline.
- Define a canonical read model with correlation identifiers: `workItemId`, `workAttemptId`, `dagRevision`, `nodeExecutionId`, `expertTaskId`, `runId`, `runtimeSessionGeneration`, `runtimeSessionId`, `workerId`, `sourceKind` and `sourceEventId`.
- Merge both existing event streams into a WorkItem timeline. For durable DAG proposals/executions/facts/evidence that are not already emitted into `work_events`, project from their existing store read APIs (for example `listDagExecutions`) rather than inventing duplicate event writes. Add consultation, verification, review and external-action records through their existing source APIs as needed.
- Because source event IDs are generated by different tables and are not one shared cursor, the merged feed must not pretend that either source ID is a global sequence. Use a deterministic composite cursor initially, or a rebuildable per-WorkItem projection sequence if stable cross-source pagination requires it. The projection is a read model, not a new lifecycle authority or audit store.
- Normalize event types and actor kinds; deduplicate idempotently by `(sourceKind, sourceEventId)`.
- Keep tool arguments, hidden reasoning and credentials out of user-visible events.
- Clearly distinguish an event projection from an audit record and from a lossy activity preview.
- Retention must be policy-specific; do not silently trim durable lifecycle evidence because a UI feed is bounded.

The first implementation should extend the existing owner WorkItem activity API and join it with `listEvents`, not introduce a second domain event database.

### 6.4 No-progress detection must distinguish liveness from useful progress

The existing Worker heartbeat/lease and ExpertTask activity stream provide liveness and coarse activity signals, but neither alone proves meaningful task progress. A process can be alive while stuck; a long-running build/test can be quiet while still making legitimate progress.

The detector should combine:

- Worker heartbeat and lease state (process liveness only).
- Run/session state and model lifecycle events.
- Tool activity start/completion, including an explicit in-flight long-running operation state where available.
- Durable WorkItem/DAG state changes, new handoff/output, evidence/artifact creation and replan decisions.
- Whether the node is intentionally waiting on a typed condition or human action.

Only classify a node as stalled when its policy-defined progress window has elapsed, no legitimate long-running operation or expected wait explains the quiet period, and the current run/session is still considered active. Detection must first produce a diagnostic classification; cancellation/retry/replan is a separate policy decision protected by fencing and bounded budgets. Never treat heartbeat alone as progress, nor silence alone as proof of a hang.

### 6.5 Scheduler fairness should not override DAG correctness

DSH's `balanceByAgent` is a useful fairness policy for independent Kanban cards. Team Skill Hub's scheduler has a different responsibility: execute ready nodes while preserving DAG dependencies, resource identity, mutability and execution contracts.

Recommended scheduling order:

1. Filter nodes that are actually ready under the accepted DAG revision.
2. Enforce resource/workspace mutation locks and capability/provider eligibility.
3. Enforce WorkItem and worker concurrency limits.
4. Apply fairness among otherwise eligible independent nodes/WorkItems.
5. Apply priority and aging to avoid starvation.
6. Claim with existing lease/fencing/idempotency rules.

Fairness dimensions may include expert, deployment, worker, tenant and resource group. The initial implementation should not introduce a global expert queue until telemetry demonstrates a real bottleneck.

### 6.6 Typed waits and blockers

Team Skill Hub already has DAG wait nodes with correlation keys, expiry, signals and reconciliation. This is a better foundation than a second task-level `blocked-until` state machine.

Recommended distinction:

- **Wait node:** machine-observable external condition; may be signaled, expire or cancel.
- **Blocked WorkItem:** authoritative pause requiring a human or explicit replan action.
- **Retryable failure:** bounded retry after a classified transient failure and backoff.
- **Unknown external outcome:** reconcile before any repeat mutation.
- **Escalation:** notify/assign an owner when the condition exceeds its service objective; do not retry automatically.

Potential typed wait conditions include approval recorded, child DAG node complete, MR merged, pipeline complete, external callback received, worker restored and environment mutation finished. The first provider-specific implementation is GitLab `change_request_merged`: the Hub reads status from the configured GitLab origin and resolves only for the exact MR linked to the current publication and current WorkAttempt. If review acceptance has already cleared `activeWorkAttemptId`, the latest succeeded WorkAttempt remains the current attempt for publication/MR nodes. Planner-supplied MR identifiers and external callback signals cannot satisfy this condition; other provider families remain provider-specific until their own authoritative status adapters are implemented.

### 6.7 Role Playbooks and SOP Templates should guide Dynamic DAG planning

The previous design was too dismissive of fixed-role SOPs. DSH's Product / Architecture / Development / Test playbooks contain reusable engineering practices and should be adopted. The part that must not be copied is treating their sequence as a mandatory workflow for every task.

A Role/Capability Playbook is a reusable description of how to perform a class of work: responsibilities, recommended activities, decision points, expected outputs, quality checks, common risks and handoff guidance. An SOP Template is a higher-level reusable pattern that may reference several playbooks and suggest dependencies or parallel work.

Both are **inputs to the Dynamic DAG Planner**, not executable workflow authorities. Their versions and scope (organization/team, project/repository, or expert) must be pinned in the Planner input snapshot and resulting proposal/revision so a later replan can explain which guidance was used. A shared library should reuse the existing Skill/Knowledge governance and publication path where practical rather than introduce a second content lifecycle. For each WorkItem the Planner may:

- Select one, several or no playbooks based on the user's intent, repository/resource context, constraints and required outcomes.
- Skip roles that add no value (for example, a narrow code review need not invoke Product or Development).
- Reorder, combine or parallelize playbook activities where dependencies allow.
- Add a role later when new evidence reveals a need (for example, recall Architecture after a test failure exposes a design issue).
- Replan and repeat selected activities when verification/review evidence requires rework.
- Adapt suggested steps to the actual expert capabilities and available providers.

Recommended separation:

- **Expert Definition:** identity, capabilities, constraints and available deployments.
- **Role/Capability Playbook:** reusable methods and expected outputs for a responsibility.
- **SOP Template:** optional starting pattern for a family of tasks; never a fixed mandatory sequence.
- **Skill:** reusable domain-specific instructions and procedures.
- **Requirement Snapshot:** what the user actually asked for and the acceptance conditions.
- **Planner:** decides which playbooks/steps are needed and converts them into a validated, versioned Dynamic DAG.
- **DAG Runtime:** owns dependencies, scheduling, execution, waits, replan and completion obligations.
- **Agent:** chooses concrete actions within its assigned node and may request Consultation/Recall.
- **Handoff:** conveys what the previous execution learned and decided.

### 6.12 DAG cards and Planner recovery

Use a DSH Studio-style card view as a projection over the current validated Dynamic DAG, not as a second task board or state machine:

- Each visible card is keyed by WorkItem, current DAG revision and logical node ID; execution generation, attempt, resource and subject are shown from authoritative runtime records.
- Card status is derived from the current node/execution/wait/review state. Cards do not transition by drag-and-drop and UI actions cannot directly reorder or complete work.
- DAG edges are the card-flow connections. A replan renders a new revision while preserving prior revision/execution history; in-flight and external-unknown fencing remains authoritative.
- Card detail may display the safe result summary and structured/fallback handoff, with explicit provenance and the warning that it is untrusted context, not evidence.

Planner output recovery is bounded and must not bypass graph validation:

1. Ask the model for the strict graph/envelope once.
2. On malformed JSON/shape or a non-stale policy-validator rejection, allow exactly one repair call. Provide only bounded safe failure codes, frozen input and current graph; never treat the rejected graph as accepted state.
3. If repair fails or is rejected, try a deterministic seed/SOP fallback derived from the current Workflow, outstanding obligations, resource policies and typed-wait/dependency rules. Pin its `plannerIdentity` / fallback-guidance metadata in the proposal for audit.
4. Submit the fallback through the same `submitDagProposal` validator, CAS and in-flight-node fences. A rejected fallback remains blocked with the validator codes; it cannot imply success or silently skip required evidence/review/approval/publication.
5. A stale proposal is not repaired against stale input: recapture a fresh frozen input on the next normal reconcile.

The built-in SOP sequence is **not** forced on normal valid model planning. SOP guidance remains advisory in the normal path; only the deterministic fallback path uses a known minimal, policy-derived safe graph when the model cannot produce a valid one.

For example, a bug fix may begin with Development → Test → Review, while a design-sensitive failure may cause the Planner to add Architecture consultation/rework before another Development → Test cycle. A pure review may use only Review. A cross-repository feature may instantiate Architecture, multiple Development nodes and Integration/Verification in parallel or dependency order. The template supplies useful defaults; the current task and runtime evidence determine the actual graph.

### 6.8 Evidence-derived memory and Skill Mining

DSH's strongest learning idea is that a Skill draft is derived from facts that actually happened, rather than a model's unverified retrospective summary.

Recommended pipeline:

```text
WorkItem reaches terminal state
  -> collect verified requirements, commands, evidence, failures,
     review findings, artifacts and environment facts
  -> deterministic extraction into a candidate
  -> optional model-assisted organization (never invent missing evidence)
  -> duplicate/conflict and applicability check
  -> human review
  -> existing Skill/Knowledge publication workflow
  -> measure later reuse and outcomes
```

The generated candidate must preserve provenance back to WorkItem, DAG node execution, source repository revision and evidence IDs.

Memory scopes should be explicit:

- WorkItem memory: decisions and facts for this execution.
- Repository/project memory: constraints and lessons that remain applicable.
- Expert memory: methods or domain context associated with an expert.
- Organization/team memory: cross-project conventions.

Do not inject all memory into every prompt. Retrieval must be scoped, bounded and explainable.

### 6.9 Evidence freshness and impact

Do not introduce DSH's simpler "mark tests stale when PRD changed" model as a second truth system.

Use the current Team Skill Hub validity contract:

- subject revision,
- requirement semantics digest,
- relevant policy digest,
- resource identity,
- environment revision/image digest,
- verifier identity,
- source execution.

Adopt DSH's impact presentation: when an upstream requirement changes, show which facts, evidence, artifacts and downstream nodes are still valid, stale or need reevaluation.

The runtime must continue to decide validity from pinned contracts and digests, not from an LLM's opinion.

### 6.10 Verification and merge gates

Continue to use Capability Providers and Execution Contracts as the extension point.

Potential future provider families include browser, HTTP, database, hardware/device, simulation and repository-specific test systems. Each provider must declare:

- input/output contract,
- permissions,
- side-effect class,
- execution target,
- idempotency/reconciliation behavior,
- timeout and cancellation semantics,
- evidence identity and provenance.

Do not equate "agent says tests passed" with verified evidence.

Keep separate predicates for:

- WorkItem objective completion.
- Code review acceptance.
- Build/test/static-analysis evidence.
- Publication readiness.
- Merge readiness.
- Human approval where policy requires it.

DSH's separation of task exit and merge gate is consistent with the existing Team Skill Hub DAG obligations and should be retained.

### 6.11 Runtime analytics and intervention

Recommended first-class metrics:

- time to first useful activity,
- node execution duration,
- queue wait duration,
- retries by failure class,
- replans per WorkItem,
- no-progress/stall duration,
- context peak and compaction/rotation count,
- tokens and estimated cost by model/provider/node,
- verification pass rate,
- stale evidence rate,
- review rework rate,
- human intervention count and reason,
- autonomous completion rate.

Actor identity must be explicit in events: human, agent, system or external provider. Do not infer all actor kinds from display names if the write path can record actor type.

Analytics should be derived from durable events and execution records. It must not become an alternate lifecycle authority.

## 7. Target architecture

The target architecture is an extension of the existing Team Skill Hub layers:

```text
Intent / Requirement Snapshot
          |
          v
Role/Capability Playbooks + optional SOP Templates
          |
          v
Dynamic DAG Planner + Policy Validator
          |
          v
DAG Runtime / Reconciler
          |
          +---- Collaboration Service
          |       Consultation / Recall / Handoff
          |
          +---- Capacity-aware Scheduler
          |
          +---- Session Lifecycle Manager
          |       Context / Compaction / Rotation
          |
          +---- Capability Providers
          |       Agent / Verification / Review / External Action
          |
          +---- Resource Group / Workspace Manager
          |
          v
Evidence / Facts / Artifacts / Decisions
          |
          v
Completion and Delivery Obligations
          |
          v
Knowledge & Skill Curation
```

A cross-cutting Activity Projection reads the existing durable sources and presents a correlated timeline. Analytics is a derived read model.

### 7.1 Architectural invariants

1. Dynamic DAG remains the only WorkItem orchestration authority.
2. Agents cannot create arbitrary nested WorkItems or bypass the runtime.
3. Consultation does not own or mutate the source node unless explicitly authorized.
4. Recall is correlated with a source execution and bounded by a policy/budget.
5. Delegation is represented by durable DAG work, not an untracked child process.
6. Handoff text may be natural language; optional structured fields cannot become a fragile all-or-nothing parser gate.
7. Agent completion does not imply WorkItem completion.
8. Evidence is accepted only when its subject, requirements, policy, resource and environment bindings are current.
9. External mutations must be idempotent or reconciled before retry.
10. Session rotation must preserve WorkAttempt and DAG execution identity.
11. Human-authoritative blocking and approvals cannot be silently auto-cleared.
12. All retry, replan, recall and rotation loops must have explicit budgets.
13. Role Playbooks and SOP Templates are advisory Planner inputs; they cannot bypass DAG validation, required evidence, policy or runtime ownership.
14. User-visible activity must be sanitized and must not expose hidden reasoning, tool arguments or secrets.
15. UI projections must not become a source of lifecycle truth.
16. DAG node cards are read-only projections; all state changes remain WorkDagRuntime operations.
17. Structured handoff is preferred, bounded natural-language fallback is allowed, and both remain untrusted/non-evidence.
18. Planner repair/fallback is bounded, audited and must pass the same graph validator and CAS as a model proposal.

## 8. Adoption priorities

### P0 — Agent Collaboration and Handoff (first implementation track)

Split collaboration into two sequential, independently reviewable plans:

**P0.1 — Semantic Handoff (plan first):**

1. Reuse the existing raw Agent result / `DagNodeResult.summary` path.
2. Add optional structured semantic fields and bounded downstream/Planner context propagation.
3. Keep the existing required Agent Outcome protocol and its compatibility behavior unchanged.
4. Test absent/partial/malformed optional handoff fields and verify they never become completion Evidence.

**P0.2 — Consultation / Recall (plan after P0.1 is verified):**

1. Add platform-mediated bounded child ExpertTask side-executions, without exposing WorkItem/DAG control tools.
2. Enforce read-only-by-default access, expert authorization, source-execution correlation, recursion prevention and per-node budgets.
3. Avoid same-session/worker queue deadlocks; route any durable follow-up work through the existing Planner/Replan/Dynamic DAG path.

### P1 — Runtime execution reliability and planning guidance

These are separate implementation tracks and must not be bundled into the P0 collaboration plan:

1. Session lifecycle telemetry and backend capability discovery for context compaction.
2. Runtime Session Generation / rotation and durable resume context.
3. Unified WorkItem activity projection by joining existing WorkItem/DAG and ExpertTask event streams.
4. Explicit no-progress/stall classification and bounded recovery decisions.
5. Versioned Role/Capability Playbooks and optional SOP Templates as advisory Dynamic DAG Planner inputs.
6. Capacity/fairness policy across otherwise-ready nodes.
7. Typed wait-condition catalog and expiry/escalation behavior.
8. WorkItem-level cost/context/retry/intervention analytics and evidence impact summaries.

### P2 — Learning and reusable engineering knowledge

1. Evidence-derived Skill candidate mining.
2. Project/repository/expert memory scopes.
3. Applicability, conflict and freshness checks for learned knowledge.

### P3 — Product experience

1. Agent Workbench and Running Tray.
2. WorkItem/DAG timeline and artifact center.
3. Dashboard for stall, rework, cost and intervention.
4. Command palette and cross-resource navigation.
5. Optional design-draft comparison and requirement assistant UI.
6. DAG-backed node cards and Planner recovery affordances.

#### P3.5 — Design drafts and requirement assistant contract

- A design draft is a user-authored, WorkItem-scoped versioned artifact; draft edits do not mutate the subject, requirements or DAG.
- Comparison is read-only and must identify the exact two draft versions being compared.
- The first assistant mode is intentionally deterministic: it reuses the existing intent resolver to propose typed requirements and surface unresolved clauses as clarification questions. It does not call an LLM, fabricate acceptance criteria, or claim evidence.
- A proposal is bound to the exact WorkItem state revision, RequirementSnapshot revision and source draft version. Stale proposals are rejected and must be regenerated.
- Proposals are advisory until a user explicitly applies one. Applying creates a normal immutable RequirementSnapshot via the existing update path; source-derived and policy obligations are preserved, current DAG remains the execution authority, and no direct execution/approval/publication action is exposed.
- Assistant output must distinguish typed candidates from unresolved/unsupported clauses. A user can revise the proposal before apply; no requirement is treated as met merely because it appears in a draft.
- Draft/proposal payloads and diffs are size-bounded, owner-scoped and available only through authenticated Admin endpoints.

#### P3.6 — DAG-backed cards and resilient planning

- The Workbench may present each current DAG node as a card connected by the graph's dependency edges. Card identity is WorkItem + DAG revision + logical node ID; status, execution generation, attempt, resource, subject, wait/review state and results are read from existing durable stores.
- Keep the top-level views distinct: **Work Items** is the paginated all-status index; **Running Tray / DAG Studio** is a bounded, paginated active-WorkItem board with one DAG card flow per WorkItem, not a second table of WorkItem rows. A WorkItem with no accepted DAG gets a planning placeholder, never fabricated stage cards.
- Cards are projections only. They cannot be dragged to reorder work, marked complete, or used to create a parallel state machine. Explicit actions call existing Work/DAG APIs; a changed plan remains a Planner proposal subject to the common validator and CAS.
- Handoff uses a valid structured block when provided. If an Agent omits or malforms it, preserve the complete natural-language result and pass a bounded, clearly labeled unstructured fallback to Planner/downstream Agent context. Never guess fields or accept handoff as Evidence.
- Planner recovery is bounded: one strict model proposal; one repair attempt for malformed output/graph or non-stale validator codes; then one deterministic seed/SOP fallback. The fallback derives only from pinned Workflow/Requirement/Policy/resource obligations and must pass the same validator, subject bindings, CAS and in-flight fences. When a named SOP is selected, its typed phase order must constrain the fallback graph; if the graph does not conform, it must not be labeled as that SOP.
- A stale proposal is not repaired using stale input. The normal reconciler captures a new frozen input. Failed repair/fallback stays blocked with durable diagnostics and never implies completion or bypasses review, evidence, approval, publication or external-action reconciliation.
- A review-rework proposal must contain a fresh Agent node (mutating for code-change workflows) before later verification/review/publication nodes can bind to the new WorkAttempt. A valid graph with only another Review node cannot satisfy rework or publish from a WorkAttempt with no Agent workspace-change summary.
- Fixed-role sequences remain non-mandatory in normal model planning. An SOP is a deterministic fallback pattern only after bounded model repair fails; it is audit-labeled and still instantiated as ordinary DAG nodes.

## 9. Non-adoption decisions

The following DSH patterns should not be copied directly:

| DSH pattern                                            | Why not copy                                                                | Team Skill Hub direction                                                                                                                                  |
| ------------------------------------------------------ | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fixed four-role sequence as mandatory workflow         | Forces unnecessary roles and cannot adapt naturally to task-specific rework | Adopt the reusable role playbooks and SOP patterns as optional Planner inputs; Dynamic DAG selects, skips, combines, reorders and replans the actual work |
| Fixed Kanban columns as workflow authority             | Cannot represent arbitrary conditional execution                            | DAG graph and policy obligations remain authoritative                                                                                                     |
| One card / one session                                 | Conflates task, node execution and backend session lifecycles               | Preserve WorkItem → Attempt → Node Execution → ExpertTask → Run/Session separation                                                                        |
| One card / one worktree                                | Breaks shared cross-repository dependency and environment requirements      | Resource Group / Repository Set and resource-scoped workspaces                                                                                            |
| Rigid handoff marker required for every semantic field | Makes natural model output a fragile protocol boundary                      | Natural-language handoff with optional validated structure                                                                                                |
| Fixed context thresholds                               | Providers/models expose different context semantics                         | Provider-aware measurements and configurable policy                                                                                                       |
| Small fixed team-memory cap                            | Ignores repository/project scope and evidence validity                      | Scoped retrieval with provenance and policy                                                                                                               |
| Auto-accept as a universal default                     | May erase required human accountability                                     | Policy-driven completion and explicit approval obligations                                                                                                |
| 500-event webhook ledger as universal event store      | DSH's ledger is a bounded webhook delivery/debugging aid                    | Keep domain events, activity projections and audit records distinct                                                                                       |
| Built-in fixed runner types                            | Couples platform to a fixed set of execution methods                        | Capability Provider / Execution Contract extension                                                                                                        |
| Full project/release management suite                  | Outside current reliability-first scope                                     | Defer UI/product expansion                                                                                                                                |

## 10. Validation and acceptance criteria for future implementation plans

No implementation is approved by this document. When a specific phase is approved and planned, its plan should include tests for the following behaviors.

### Collaboration and handoff

- The existing required node outcome contract remains separate from the optional semantic handoff; missing-marker compatibility and malformed-marker failure behavior are preserved.
- A consultation can return useful output without changing the source WorkItem status.
- The child ExpertTask is linked to the parent's WorkItem/WorkAttempt and exact source NodeExecution without creating a second WorkAttempt or DAG owner.
- A child task cannot queue behind the caller's own serialized session/worker slot and deadlock the parent.
- Caller-supplied WorkItem/Attempt/NodeExecution identity cannot override authenticated source context.
- Read-only-by-default and explicit authorization for any workspace mutation are enforced.
- Recall is linked to the originating WorkItem, DAG revision and source node execution.
- A recall result can cause a replan only through the existing planner/runtime policy.
- Optional handoff fields may be absent without failing an otherwise valid execution.
- A malformed optional handoff block is ignored while the raw natural-language result is retained.
- Handoff metadata is bound by the platform to the claimed node execution and cannot override WorkItem, DAG revision, subject, resource or source identity.
- Malformed required execution outcome remains a failure; optional handoff parse issues do not masquerade as task failure.
- Agents cannot recursively submit arbitrary WorkItems.

### Playbooks and DAG planning

- Playbook versions and scope are pinned into the Planner input/proposal so a replan is explainable.
- A task can use one, multiple or no Role/Capability Playbooks depending on its intent and constraints.
- SOP Templates provide suggested steps/dependencies but never force an invariant role order.
- The Planner can skip, reorder, combine, parallelize or add playbook-derived work during replan.
- Every instantiated activity is represented in the validated Dynamic DAG and obeys its policy/evidence contracts.
- Playbook selection and version are traceable from the resulting DAG proposal/revision.

### Session lifecycle

- Unknown context pressure does not trigger a guessed compaction.
- Compaction is not invoked while a backend write turn is in an incompatible active state.
- Compaction failure is classified and surfaced.
- Rotation increments generation exactly once under concurrent/replayed recovery.
- A new session resumes from durable WorkItem facts and current requirements.
- Old session identity and logs remain available for diagnosis.
- Rotation does not repeat an external mutation or reset a DAG execution fence.

### Activity projection

- The projection merges WorkItem/DAG events and linked ExpertTask events without duplicating authoritative writes.
- Cross-source pagination remains stable even though source event IDs are not globally comparable.
- Duplicate source events do not appear twice.
- Events from separate stores correlate to the same WorkItem and node.
- Cursor pagination is monotonic and stable.
- Secrets, tool arguments and hidden reasoning are not exposed.
- Event projection loss does not change lifecycle state.

### Scheduling and recovery

- Heartbeat liveness is not mistaken for useful progress; quiet long-running operations and intentional waits are not falsely marked stalled.
- A stall diagnosis does not itself authorize cancellation or retry.
- Dependencies always take precedence over fairness.
- A ready node cannot violate resource mutation locks.
- Fairness prevents avoidable expert starvation under competing eligible work.
- Worker loss and expired leases are reconciled before new side effects.
- Retry, replan and recall budgets terminate loops in a visible blocked state.

### Evidence and learning

- Requirement/policy/environment changes invalidate only affected evidence.
- Skill candidates cite source evidence and exact revisions.
- No evidence means no invented command or result in a generated Skill.
- Candidate approval is required before publication.
- Learned Skill reuse can be measured without treating correlation as proof of causation.

## 11. Open decisions for the next design review

1. Which project/repository facts and artifacts may a child Consultation/Recall receive by default, and which require explicit additional authorization?
2. Which result classifications or caller requests should trigger a Planner replan after Recall, rather than merely returning advice to the current Agent?
3. How should Role Playbooks and SOP Templates be versioned, scoped and selected by the Planner, and which default patterns are worth providing?
4. Which backends expose reliable context pressure, explicit Hub compaction control and session identity APIs, and which backend-managed auto-compaction events can the Hub observe?
5. What migration/backfill strategy should create Runtime Session Generation records from existing `runtime_session_id` values and historical Runs?
6. Should the unified Activity Feed be backed by a materialized projection, or assembled on read from current durable stores?
7. Which fairness dimensions matter first: expert, deployment, worker, tenant or Resource Group?
8. Resolved for the first provider-specific condition: GitLab `change_request_merged` is implemented as an authoritative typed Wait; GitHub MR, pipeline, worker and environment conditions remain provider-specific and deferred until their own authoritative adapters and identity contracts are designed.
9. Which intervention events are already recorded reliably enough to derive automation rate without new write-path instrumentation?
10. Which evidence sources are eligible for deterministic Skill Mining?
11. Which UI views should be prioritized after runtime reliability work?

## 12. Source references

### DSH Studio (pinned commit)

- [README / feature map](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/README.md)
- [Agent feed](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/agent-feed.js)
- [Context guard](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/context-guard.js)
- [Context runtime](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/context-runtime.js)
- [Session rotation](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/session-rotation.js)
- [Dispatch order / balancing](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/dispatch-order.js)
- [Dispatch state / retry](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/dispatch-state.js)
- [Conditional blocking](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/block-until.js)
- [Event ledger](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/event-ledger.js)
- [Role playbooks](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/role-playbooks.js)
- [Team memory](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/team-memory.js)
- [Skill mining](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/skill-mine.js)
- [Requirement impact](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/impact.js)
- [Requirement assistant](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/requirement-assist.js)
- [Merge gate](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/merge-gate.js)
- [Verification runners](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/runners.js)
- [Intervention analytics](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/intervention.js)
- [Usage analytics](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/usage.js)
- [Workload](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/workload.js)
- [SLA](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/sla.js)
- [Escalation](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/escalation.js)
- [Automatic acceptance](https://github.com/marsken88/dsh-studio/blob/c384cb68e6cb11c69216416ba89d349a4f089795/src/host/auto-accept.js)

### Team Skill Hub (inspected paths)

- `docs/superpowers/specs/2026-11-09-work-orchestration-design.md`
- `docs/superpowers/specs/2026-11-24-dynamic-runtime-dag-work-orchestration-design.md`
- `docs/superpowers/specs/2026-12-02-dynamic-dag-runtime-data-model-lifecycle-design.md`
- `docs/superpowers/specs/2026-12-17-capability-execution-evidence-contract-design.md`
- `docs/superpowers/specs/2026-12-17-workitem-rerun-and-planner-diagnostics-design.md`
- `docs/superpowers/specs/2026-12-17-workitem-shared-planner-executor-model-design.md`
- `docs/superpowers/specs/2026-12-18-shared-final-reviewer-design.md`
- `src/expert-platform/work-dag.ts`
- `src/expert-platform/work-dag-engine.ts`
- `src/expert-platform/work-dag-runtime-service.ts`
- `src/expert-platform/work-dag-runtime.ts`
- `src/expert-platform/work-dag-policy.ts`
- `src/expert-platform/work-dag-requirements.ts`
- `src/expert-platform/work-dag-output-contracts.ts`
- `src/expert-platform/capability-provider.ts`
- `src/expert-platform/work-dag-control-adapters.ts`
- `src/expert-platform/work-dag-external-adapters.ts`
- `src/expert-platform/work-dag-expert-adapters.ts`
- `src/expert-platform/expert-dispatch-service.ts`
- `src/expert-platform/agent-execution-outcome.ts`
- `src/expert-platform/execution-activity.ts`
- `src/expert-platform/verification-policy.ts`
- `src/expert-platform/verification-runner.ts`
- `src/expert-platform/task-store.ts`
- `src/expert-platform/work-orchestration-store.ts`
- `src/expert-platform/remote-worker.ts`
- `src/expert-platform/persistent-worker-registry.ts`
- `src/observability.ts`
- `src/knowledge-curation.ts`
- `src/knowledge.ts`
- `src/skills.ts`
- `src/analytics.ts`

---

## 13. Superpowers spec review (2026-12-18)

Review method: apply the repository's Superpowers `spec-document-reviewer-prompt.md` criteria (completeness, consistency, clarity, scope and YAGNI) against the written spec and the current source code. The current runtime exposes no subagent-dispatch capability and no Claude/Codex CLI is installed in the inspected WSL environment, so this review is a documented reviewer pass by the current implementer, **not an independent subagent review**.

### Findings and resolutions

1. **Important — Collaboration invocation and trust boundary were underspecified.** The first draft distinguished Consultation/Recall/Delegation but did not define how a running Agent invokes them without violating the existing prohibition on direct WorkItem/DAG control. Resolved in §6.1: use a dedicated platform-mediated collaboration operation, derive source identity from authenticated execution context, dispatch a bounded child ExpertTask, default to read-only access, prohibit nested WorkItems, and route any durable follow-up through Planner replan.
2. **Important — Handoff could be confused with the required Agent Outcome protocol.** Resolved in §6.1 and acceptance criteria: preserve the existing outcome marker behavior; semantic handoff is a separate optional payload and never proof of verification or completion.
3. **Important — Session Rotation conflicted with the current single-session binding on ExpertTask.** `ExpertTaskStore.complete` rejects a returned runtime session ID that differs from the stored one. Resolved in §6.2: introduce durable Runtime Session Generation records, keep `Run` identity separate, preserve old generations, and retain the current column only as an active-generation compatibility pointer during migration.
4. **Important — The existing WorkItem activity projection was described too generally.** `ownerWorkEvents` aggregates linked ExpertTask events, while `WorkOrchestrator.getEvents` reads WorkItem/DAG events from a separate store. Resolved in §6.3: explicitly join the existing sources and define a composite or rebuildable projection cursor; do not create a second authoritative event store.
5. **Important — No-progress detection lacked an operational definition.** Resolved in §6.4: distinguish heartbeat liveness, meaningful progress, long-running in-flight tools and intentional waits; diagnosis is separate from cancellation/retry authorization.
6. **Important — The roadmap could be mistaken for one oversized implementation plan.** Resolved in §1 and §8: this is an umbrella adoption roadmap; independent tracks receive separate specs/plans, and only the bounded P0.1 Semantic Handoff plan should be written next; P0.2 Consultation/Recall follows after P0.1 review and verification.

### Reviewer assessment

- **Completeness:** no unresolved placeholders; the main proposed features have current-state classifications, adoption decisions and acceptance criteria.
- **Consistency:** Dynamic DAG remains the only WorkItem orchestration authority. Collaboration, session generations, event projections and playbooks do not bypass it.
- **Clarity:** the Agent outcome marker, semantic handoff, Consultation, Recall, Delegation, Session Generation and progress/liveness concepts now have distinct responsibilities.
- **Scope:** the document is explicitly an umbrella roadmap, not a single implementation plan. The first implementation plan must be limited to Collaboration/Handoff.
- **YAGNI:** no second WorkItem engine, authoritative event store, runner registry or mandatory fixed-role workflow is proposed.

**Spec Review Status: Approved for user review after the above resolutions.** This is not an independent subagent verdict. The next gate is user review/approval; only then should a bounded P0.1 Semantic Handoff implementation plan be written. P0.2 Consultation/Recall must be planned separately after P0.1 is reviewed and verified.

No business code or runtime behavior is changed by this design.
