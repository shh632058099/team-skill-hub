# DAG Node Card Delivery Design

Date: 2026-12-21

## Intent

Completely remove the Workflow subsystem and replace Workflow-selected WorkItem execution with Dynamic DAG node cards as the delivery model. A WorkItem retains the user's goal and explicit constraints. The Planner creates and revises the DAG. Each executable DAG node is presented and operated as a role card. The workbench owns handoff, evidence, validation, review, publication, and completion gates.

The goal is to remove the model's Workflow selection decision and avoid duplicating intent interpretation between MCP and the Planner, while keeping dynamic planning and enforcing user authorization outside the model.

## Goals

- Remove all Workflow concepts from the product/runtime, including `workflowId`, Workflow catalog/selection, definitions, defaults, storage, admin UI, APIs, and execution dependencies.
- Keep Dynamic DAG as the source of work structure; do not replace it with a fixed lifecycle template.
- Make a card the user-facing delivery and handoff unit for each executable DAG node.
- Ensure node permissions and user authorization are enforced by the Worker/runtime, not only described in prompts or DAG metadata.
- Track comments, handoffs, executions, artifacts, test evidence, reviews, and publication events against the relevant node/card and code revision.
- Move Workflow-owned execution and gate behavior to explicit WorkItem constraints, deployment/repository capabilities, and workbench policy.
- Migrate existing WorkItems and their effective execution requirements so they can continue/resume without Workflow code or Workflow records.

## Non-goals

- Replacing Dynamic DAG with fixed phases or a finite set of task-type templates.
- Allowing the Planner or Agent to grant itself filesystem, push, MR, merge, or release permissions.
- Requiring builds, tests, or MR creation for read-only analysis when the user did not request them.
- Retaining a legacy Workflow runtime or Workflow records after cutover.

## Current implementation findings

- `src/mcp.ts` exposes optional `workflowId`, tells clients to call `list_workflows` for selection, and defaults omission to `investigation`.
- `WorkSubmission` and `WorkItemRecord` persist workflow identity/version. Submission resolves explicit, repository-default, or platform-default workflow and includes the selected workflow in the request digest.
- `work-dag-engine.ts` and `work-dag-runtime-service.ts` read workflow policy, including DAG policy and max replan behavior.
- `work-orchestrator.ts` reads workflow execution profile and required validation steps while dispatching and evaluating completion.
- The repository already has structured semantic handoff handling in `agent-semantic-handoff.ts`; this design extends its integration with cards and gates rather than assuming handoff is absent.
- Worker/runtime code already supports read-only and read-write workspace access. The design must preserve and make this enforcement authoritative per node.

## Approaches

1. **Hide `workflowId` from MCP but keep Workflow as the new WorkItem's internal source of policy.** Lowest migration cost, but retains Workflow as the hidden fixed process selector and preserves two competing policy authorities.
2. **Delete Workflow entirely in one change.** Conceptually clean, but unsafe because orchestration, validation, dispatch, completion, defaults, and idempotency currently depend on workflow identity/version.
3. **Fully remove Workflow, migrate all existing WorkItems to the new DAG-card execution contract, and move its former responsibilities to generic runtime capabilities, explicit WorkItem constraints, and workbench gates.** Recommended and selected. This meets the requested end state without retaining Workflow as a hidden legacy dependency.

## Proposed model

### WorkItem submission and intent

The new MCP submission schema does not expose `workflowId`; it submits title, original description, explicit user requirements, and explicitly selected routing information. The MCP instructions do not require `list_workflows` before submission.

The server must not infer authorization from a model-selected workflow. Preserve explicit constraints in typed fields where possible and retain the original request. Examples include read-only, modification allowed, required checks, and MR requested. If permission for a side effect is missing, the system may perform read-only work but must ask before starting that side effect.

After cutover, every submitted WorkItem uses the DAG-card path. The MCP/API contract has no `workflowId`; old clients must update. No repository or platform Workflow default exists. Existing records are migrated before Workflow code and data are removed.

### DAG and card lifecycle

The DAG remains authoritative for dependencies and execution state. Every node in an accepted DAG, including pending nodes with no execution yet, has a planned card projection. Cards visibly flow as their DAG executions move through generic status columns; completing a node makes only its accepted outgoing dependents eligible for scheduling after gate checks. The UI must make this real DAG relationship legible, not infer sequence from column position. A planned-card key is WorkItem ID + accepted DAG revision + node ID. When dispatched, attach the durable nodeExecutionId and execution generation to that card. On replan, the Hub records an explicit node/card lineage mapping: semantically retained nodes keep their card lineage and append new generations; newly introduced or superseding nodes get new card identities. This avoids relying on an execution ID that does not exist for pending nodes, and avoids treating every revision as an unrelated board item. A card is not an independent second workflow engine.

Agent task cards contain role work, comments, structured handoff, and resulting artifacts. Verification, approval, and publication nodes are represented as evidence/gate cards with their actual execution result and revision. Wait nodes are visible as waiting state attached to the blocked/next-action context; they should not create a fake Agent task card unless a human action itself has an assignee and actionable work. This distinction keeps system gates visible without making them look like role handoffs.

Card state is a projection of node execution and gate state. Comments and review notes are append-only discussion events. Handoff is a structured node result passed to accepted downstream nodes. Execution logs, artifacts, test results, and publication results are evidence records. Manual actions such as accept, request rework, or approve are explicit events with actor and reason.

Cards support linked messages between DAG nodes. A running downstream node can send a focused question/message to a specific predecessor node card (or its responsible role), attach relevant context/evidence, and receive a correlated reply. The message appears in both cards' activity/discussion with source and target node/card IDs, sender/recipient, timestamps, and child consultation execution reference. The recipient's reply is returned to the active requesting node's context; it does not rerun, complete, or advance the predecessor node. If the predecessor's original execution is finished, the Hub creates a bounded advisory child execution for that prior role/expert rather than reviving the DAG node. This is distinct from an ordinary DAG handoff: handoff transfers work along accepted dependencies; linked messages request collaboration without changing DAG state.

When a DAG is replanned, completed cards and their evidence remain visible. New or superseding node executions get new cards; prior cards are marked retained or superseded according to the accepted DAG mapping. Stale card actions must fail revision checks rather than overwrite newer state. Rework creates an explicit successor execution/card and links it to the finding that caused it.

### Cross-role consultation and callback

A running node may discover that it needs a decision, analysis, or review from another role, including a role that completed an earlier DAG node. This must not rerun or reopen that earlier DAG node. It is a side-execution owned by the currently running node.

The current implementation already provides the core runtime mechanism in `AgentCollaborationService`: an active DAG Agent can invoke `consult_expert` or `recall_expert`; the Hub verifies the exact active source task/run/node execution, creates a separately linked collaboration child task for another authorized Expert, constrains that child to read-only/advisory work, and returns a `wait_expert_task` continuation. The child is not a WorkItem and does not create or advance a DAG node. The caller waits for and consumes the result within its own still-running execution. The source execution must remain current and active; a completed/stale node cannot use its old execution capability.

The intended node-4-to-node-2-role flow is therefore:

```text
DAG node 4 running
  → node 4 requests consultation from the architecture Expert
  → Hub dispatches a linked read-only child side-execution
  → node 4 waits for and consumes the advisory result
  → node 4 continues and eventually completes
  → the DAG scheduler advances only node 4's actual downstream dependencies
```

The previous node-2 execution is not resumed, completed again, or used as the collaboration parent. The architecture Expert may be the same Expert identity that worked on node 2, but the consultation is a new child execution with its own task/run identity and isolated context.

Persist and expose the collaboration link with parent WorkItem/attempt, source nodeExecutionId, source task/run, child task/run, target Expert, mode, request digest, status, and result reference. The result should be returned to the waiting parent execution and also appear in the requesting node card's collaboration/activity view. Keep consultation results advisory: they do not complete the source node, satisfy tests/review/publication gates, or change DAG dependencies. If the answer indicates a plan change, the current node can report that as a finding; Planner then proposes a new DAG revision and the Hub validates/accepts it separately.

Support two entry paths with distinct lifecycle rules:

- **Agent-initiated node message during execution:** use the existing collaboration capability and exact active execution token. Pass the exact predecessor node/card ID and target role/expert in the collaboration request. The Hub dispatches the child and the parent follows the returned wait tool until result/terminal failure, then incorporates the answer and continues. Worker unavailability, timeout, cancellation, or stale source is surfaced as a collaboration outcome; it must not turn the parent node into succeeded.
- **Human/UI message on a card:** record the message and exact target predecessor card/role. If the requesting node is active, route it through an authorized collaboration capability or correlated child request. If no active requester execution exists, do not reuse an old token or silently reopen an upstream node; create a new explicit consultation/rework execution linked to both cards, or wait for the user/Planner to create a current execution. The UI shows who requested it, target node/role, queued/running/answered/failed state, reply, and which active node can consume the result.

Repeated requests should be idempotent by source run, target Expert, mode, and normalized question, with an explicit new request version when the user asks again. A consultation must not grant write/push/MR permissions; if its result implies such work, the active node must go through the normal user authorization and DAG planning path.

### AdminUI running cards

The existing AdminUI `运行中` view already groups active WorkItems and renders dependency-lane DAG node cards with refresh, pagination, and status filters. Redesign this as a one-screen, glanceable board using the supplied DSH Studio screenshot as a visual reference: clear horizontal columns, visible per-column counts, compact cards, and a strong search/filter strip.

- Replace the current dependency-lane-only overview with generic node lifecycle status columns (for example pending, running, waiting/blocked, completed), not fixed product/design/development/test phases. Cards remain projections of accepted DAG nodes. Preserve dependency information through readiness/dependency chips on cards and a focused dependency detail/graph view; status columns must not imply execution order.
- Provide a search/filter bar for title, WorkItem, source, node, role/expert, and state, plus concise counts for active WorkItems, blocked items, and missing/failed gates. Filters should make a busy board scannable without hiding the global blocked/attention summary.
- Each compact card shows the node goal, role/assignee, state, current WorkItem, dependency/readiness hint, and the most important blocker or evidence status. Avoid showing long prompts or full logs on the board.
- The WorkItem summary/header shows the user's goal, overall state, DAG revision, and blocked/waiting reason. Keep IDs and source metadata secondary.
- Opening a card shows a DSH-style detail drawer/page with full node description, comments, linked messages to predecessor/successor cards, role collaboration requests/replies, structured handoffs, execution timeline, artifacts, and validation/review evidence. A message thread is visible from both its source and target cards.
- Show gate evidence as explicit states (not started, running, passed, failed, not applicable with reason, or blocked by missing evidence), including the subject revision and the gate currently preventing progression.
- Keep Planner proposals separate from accepted DAG cards. An unaccepted proposal is not displayed as a real executable card.
- Replanning preserves prior card generations and events, labels superseded cards, and highlights the active generation. A card's state is derived from the DAG execution/gate state; manual drag/drop must not directly mutate execution.
- Provide a direct path from a blocked card to its cause, relevant logs, permissions, and safe next action.
- Any manual review, approval, rework, or resume action uses an explicit action with actor, reason, expected revision, and event record.

The screenshot's clarity and compact status-board layout are the reference; its fixed business lifecycle columns are not. This preserves dynamic DAG semantics while making current work and blockers visible at a glance.

### Handoff contract

Each completed Agent node should return a bounded structured handoff with:

- summary and outcome;
- findings and evidence references;
- artifacts or changed revision references;
- unresolved questions/blockers;
- recommended next action.

The system may retain natural-language fallback for compatibility, but fallback text cannot satisfy a required machine-checkable gate. The workbench validates required fields for the target transition and records the normalized handoff on the node/card. Review comments and handoff are related but distinct: comments discuss; handoff transfers responsibility and evidence.

### Authorization and runtime profile

The Planner may propose a node's required capability and resource intent, but it cannot expand the user's authorization. The dispatcher computes effective permissions as the intersection of:

1. explicit user authorization and request constraints;
2. node operation intent;
3. deployment/Worker capabilities and policy.

The effective permissions are passed to the runtime and enforced as read-only/read-write workspace access and allowed Agent tools. A read-only node must not receive write-capable tools or a writable mount. A write node must have explicit authorization and an available write-capable deployment. Publication operations (push, create MR, merge, release) are separate capabilities and require their own user/workbench policy.

An attempted forbidden write is recorded as a permission-denied execution result. It must not be misreported as a generic Planner or repository failure.

### Validation and delivery gates

Workflow validation and completion settings move to versioned workbench policies and explicit WorkItem constraints. Policy applies to all new DAG-card WorkItems and describes gate predicates, not a fixed DAG shape.

- A read-only WorkItem can complete with required analysis handoff and evidence without code tests or publication.
- When code changes, the workbench evaluates applicable project/repository checks against the changed subject revision.
- Required tests and reviews are represented as evidence requirements. A gate passes only when evidence is machine-recorded and tied to the current relevant revision.
- MR/publication gates activate only when explicitly requested or authorized by the applicable workbench policy.
- A failed check can cause a rework DAG node; a missing user decision becomes a human wait; an infrastructure failure remains separately retryable.
- Completion is a workbench decision based on the DAG terminal state and satisfied gates, not an Agent-authored completion claim.

## Full Workflow removal and test-data cleanup

There is no legacy Workflow path and no existing WorkItem migration. Existing WorkItems are test tasks and are intentionally discarded at cutover.

1. Freeze new WorkItem submissions and pause orchestration dispatch.
2. Cancel active test WorkItems and their active Worker executions safely. Wait for cancellation/terminal confirmation before deleting their records.
3. Remove all existing test WorkItem data and WorkItem-owned records that exist only for those tasks: attempts, DAG revisions/proposals/executions, node-card projections, handoff/activity/evidence links, and test-task collaboration links/results. Clean up corresponding task workspaces and containers using their normal ownership and cleanup controls.
4. Do not delete shared Expert definitions, deployments, repository configuration, Worker registrations, credentials, or unrelated ExpertTask data. If a record cannot be proven to belong exclusively to a test WorkItem, leave it intact and report it for manual disposition.
5. Update schema and code so no WorkItem/attempt field or runtime path references Workflow. Remove Workflow tables, repository Workflow defaults, preset definitions, admin pages, APIs, MCP tools/help, types, validators, orchestration lookups, fixtures, and tests that encode Workflow as a product/runtime concept.
6. Start new WorkItem processing only after the clean state is verified and the Workflow-free runtime is active. No old test WorkItem is resumed or migrated.

Replacement responsibility mapping:

- Workflow DAG policy and max replans → generic, versioned Planner/runtime limits; no per-task named process template.
- Required runtime profile → node operation capability intersected with deployment and Worker capabilities, with effective permissions snapshotted per attempt.
- Required validation steps → explicit user requirements plus repository/project verification configuration, normalized and snapshotted per WorkItem.
- Completion/review/publication policy → generic workbench evidence gates, activated by actual changes and explicit user authorization; no fixed task-type Workflow.
- Workflow version history → immutable effective-policy snapshot revisions and existing WorkItem/DAG/attempt event history.

The generic policy snapshot is configuration data, not a replacement Workflow catalog: it must not select a fixed lifecycle or require a model to choose a named strategy. New request idempotency digest uses original request, explicit constraints, and routing inputs only.

## Implementation sequence

1. Inventory all Workflow-derived behavior and define replacement policy/configuration fields and defaults.
2. Define the DAG node-card projection, identity, revision behavior, state mapping, handoff schema, and event model.
3. Implement per-node effective permission calculation and Worker enforcement, including a distinct permission-denied outcome.
4. Add handoff/evidence linkage and workbench gate evaluation for tests, review, publication, and completion.
5. Stop dispatch and discard existing test WorkItems plus their exclusively owned attempts, DAG data, collaboration results, and workspaces; preserve shared configuration and unrelated task data.
6. Remove Workflow schema, storage, defaults, APIs, MCP tools/help, AdminUI, code paths, and fixtures; update clients and documentation.
7. Verify the clean WorkItem state, new idempotency behavior, gates, and cross-role collaboration through the Workflow-free runtime before accepting new tasks.

## Acceptance scenarios

1. A read-only request submits without Workflow selection, produces DAG cards, cannot write through the Worker, and completes with an analysis handoff.
2. A request allowing repair starts with read-only inspection; when a finding requires change, a write node starts only with effective write permission.
3. A write attempt by a read-only node is blocked by the runtime and recorded as a permission-denied result; it does not silently mutate the repository.
4. A code-changing WorkItem records build/test evidence tied to the resulting subject revision; required gates block progression until evidence passes.
5. A review finding creates linked rework; the rework card retains the originating review and execution history.
6. An MR is created only when requested/authorized and all configured gates pass.
7. A task with no code changes does not receive invented test or MR obligations.
8. Existing test WorkItems are cancelled and discarded; none can resume or retry after cutover.
9. Idempotent resubmission of a new-model WorkItem is stable and does not depend on a hidden workflow default.
10. Replanning does not lose prior cards, comments, handoffs, evidence, or execution records.

## Open design decisions for implementation

- Exact typed shape for user authorization constraints and how natural-language requests containing ambiguous modification intent enter a human wait.
- Whether workbench policy is global, per repository/deployment, or composable with WorkItem-specific requirements. The default should be a small global safety baseline plus repository/deployment capabilities, not per-task workflow selection.
- Card persistence versus a fully derived view. Prefer durable event/evidence records with card identity as a projection unless a concrete query or collaboration need requires a separate card aggregate.
- Gate policy versioning and how a running WorkItem behaves if policy changes; prefer snapshotting the effective policy at submission, with explicit re-evaluation only on user-requested replanning.
