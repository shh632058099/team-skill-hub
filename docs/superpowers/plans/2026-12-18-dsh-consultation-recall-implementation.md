# DSH Studio Adoption — P0.2 Consultation / Recall Implementation Plan

Date: 2026-12-18
Prerequisite: P0.1 Semantic Handoff implemented and verified (1,356 tests passed; TypeScript and formatting passed). This is a separate track; do not fold it into P0.1.

## Design decisions

1. Consultation and Recall are two modes of one platform-mediated side-execution mechanism.
   - Consultation: general second opinion with explicitly selected project/repository context.
   - Recall: bound to the caller's active WorkItem, WorkAttempt and exact source DAG NodeExecution; receives the minimum task context.
2. The caller never supplies authoritative WorkItem, WorkAttempt, DAG revision, NodeExecution, parent task or worker identity.
   - The Hub issues an opaque, random collaboration capability for the active claim of a WorkItem-owned DAG Agent task; it is valid only while that task/run/fence lease remains active.
   - The capability is returned only to that worker claim and injected into the Agent's MCP request headers.
   - The Hub resolves it to the active task/run/fence and derives the exact source node execution from the stored DAG idempotency key; caller-supplied IDs are ignored.
3. The capability is single-source and bounded.
   - Bind to task, run, worker, fencing epoch, WorkItem and WorkAttempt; derive the exact NodeExecution from the immutable `dag:<execution idempotency key>` TaskRecord idempotency key.
   - Require the authenticated Worker MCP principal and matching tenant.
   - Maximum 3 side-execution submissions per source run; child tasks receive no collaboration capability, preventing recursion.
   - Reclaim/completion/failure/cancellation invalidates the old token through the active task/run/fence check.
4. A child is a durable ExpertTask side-execution, not a WorkItem or DAG node.
   - Store a durable parent-child collaboration link including mode, source NodeExecution and child ExpertTask.
   - Use a distinct sourceClient and no source MCP session, so it cannot queue behind the caller's serialized session.
   - Never expose submit_work, wait_work, DAG control or arbitrary WorkItem creation through the collaboration operation.
5. Avoid worker-slot deadlock.
   - Persist an excludedWorkerId on the child task and exclude that worker in claim selection.
   - Track the expert currently polled by each worker heartbeat; before dispatch, require another online worker polling the target Expert.
   - If no eligible other worker exists, return a typed unavailable result without queuing a child task.
6. Read-only by default and no concurrent shared-workspace access.
   - Child uses a fresh isolated repository checkout, read-only workspace permission and no parent workspaceKey.
   - Recall receives bounded user/Agent-supplied code excerpts, diff or diagnostics as untrusted context when the parent has uncommitted changes; it does not mount or mutate the caller's live workspace.
   - Any future writable delegation must be a separate policy-pinned Dynamic DAG node, never a writable side-execution.
7. Authorization is evaluated as the original WorkItem principal, not the service Worker principal.
   - Resolve target Expert availability against the source WorkItem principal and tenant.
   - Require an exact Expert ID; do not accept arbitrary deployment or repository identities from the Agent.
   - Pin the source repository when one exists; fail closed if target routing is ambiguous or unavailable.
8. Child completion is advisory only.
   - Return a child ExpertTask ID and the existing wait_expert_task/get_expert_task_result follow-up contract.
   - Persist an attributed collaboration event/link on the parent execution.
   - Consultation failure does not fail the source node; it is returned as a typed collaboration result.
   - A recommendation for durable work is only advice. The parent Agent may report it; only the existing Planner/Replan/Dynamic DAG can create durable work.

## Implementation tasks

1. Add claim-scoped collaboration capabilities to ExpertTaskStore.
   - Generate a cryptographically random token only for active WorkItem-owned DAG Agent claims.
   - Persist only its hash and the exact source task/run/worker/fence/WorkItem/Attempt/executionRef binding.
   - Resolve and reserve budget atomically; enforce tenant, active lease, run, fence and max-call constraints.
2. Carry the token through the Worker claim protocol.
   - Add an optional ClaimTaskResponse field in the protobuf contract and gRPC adapter/client.
   - Add it to Claim and inject it as a dedicated HTTP header in Codex and Claude MCP configurations.
   - Do not place it in the natural-language prompt, logs, task result or ordinary activity events.
3. Add worker exclusion and expert-poll telemetry.
   - Add optional excludedWorkerId to task submission and durable task schema.
   - Filter excluded worker IDs in both expert-specific and general claim SQL.
   - Persist the last expertId polled in worker registry heartbeat records.
   - Preserve compatibility with older worker registry databases.
4. Add durable collaboration relation/event storage.
   - Parent task/run/node execution and WorkItem/Attempt must be linked to child ExpertTask.
   - Idempotently deduplicate repeated identical requests within the source run.
   - Record bounded metadata only; never persist hidden reasoning or raw tool arguments beyond the explicit user/Agent question.
5. Add the platform-mediated MCP operations.
   - consult_expert and recall_expert share one handler and one budget.
   - Require the scoped execution token and Worker MCP principal.
   - Derive all source identity from the token; validate the source DAG execution is still active and belongs to the active WorkAttempt.
   - Validate target Expert availability using the original WorkItem principal.
   - Require another online worker polling the target Expert before submission.
   - Create a read-only isolated child ExpertTask with no WorkItem/DAG control tools and no recursive collaboration token.
   - Return typed result plus child task ID and standard wait/get-result follow-up.
6. Add Agent instructions for the two modes, including when to use them, context minimization, and the prohibition on claiming child output as verification evidence.
7. Add tests for forged/missing/stale tokens, tenant mismatch, source identity binding, bounded budget enforcement, recursive invocation prevention, worker exclusion, unavailable worker behavior, idempotency, read-only isolation, MCP tool allowlist/auth and Codex/Claude header injection.
8. Run focused tests, formatting/lint/build and the full test suite; manually review token exposure, SQL claim filtering, worker deadlock prevention and the separation between side-execution and DAG ownership.

## Explicit non-goals

- No arbitrary child WorkItem creation.
- No writable child workspace or concurrent sharing of the parent workspace.
- No direct Agent-controlled Planner/replan or DAG mutation tools.
- No change to WorkItem completion, Evidence, Review, publication or merge gates.
- No new UI in this P0.2 track; durable relation/events must be queryable through existing task activity and task result surfaces.

## Verification gates

- Caller-supplied IDs cannot override the authenticated source execution.
- A token from another task, run, worker, fence, tenant or expired lease is rejected.
- A child cannot recursively consult/recall or create a WorkItem.
- The caller's own worker cannot claim its child side-execution.
- No eligible second worker means no child task is queued.
- Child workspace is isolated and read-only; parent workspace is never mounted writable or concurrently shared.
- Consultation/Recall never creates Evidence or changes source WorkItem status.
- Durable follow-up work remains exclusively owned by the existing Planner/Dynamic DAG path.

## Implementation status (2026-12-18)

- Implemented claim-scoped random collaboration capabilities; only SHA-256 hashes are persisted. Capabilities are transported through the gRPC claim response and injected as dedicated MCP headers for Codex and Claude.
- Added worker exclusion to task claiming and last-polled Expert telemetry to the persistent Worker registry.
- Added `AgentCollaborationService` with `consultation` and `recall` modes, source execution validation, original-principal Expert authorization, bounded context, idempotency and a three-call per-run budget.
- Child tasks are separate ExpertTasks with no WorkItem/Attempt/session/workspace key, read-only access, and no recursive collaboration tools. The source worker is excluded; dispatch fails closed unless another online Worker is polling the target Expert.
- Added durable parent/child links, `collaboration.requested` events and sanitized `collaboration.completed` result summaries on the parent task timeline. The parent can read a linked child result only with its active collaboration capability.
- Added Agent prompt guidance only when the deployment MCP profile enables the corresponding tool. **Admin configuration required:** enable `consult_expert` and/or `recall_expert` in the Expert MCP Profile `allowedTools` list for deployments that should use them.
- Focused tests cover TaskStore capability lifecycle/budget, worker exclusion, service dispatch/idempotency/read-only isolation, fast-child completion/link races, gRPC token transport, Codex/Claude header injection and MCP authorization/result access.
- Full repository verification completed: `npm test` passed all 1,361 tests; TypeScript build passed; Prettier check passed; ESLint passed with 0 errors and 689 existing warnings.
- No commit or push has been performed.
