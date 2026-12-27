# Multi-repository Baseline Freeze and Recovery Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement a secure, server-owned, atomic multi-repository baseline freeze that requires verified durable recovery material and remains fail-closed on every mismatch.

**Architecture:** Extend the existing `WorkspaceRecoveryArtifactStore` contract first, then expose a freeze operation owned by `WorkOrchestrationStore` that uses its single `DatabaseSync` connection for persisted task/work/attempt/workspace/target checks and the canonical freeze write. The gRPC boundary carries only worker-observed repository facts and an artifact reference; the server derives task identity and authorization from persisted state. No multi-repository execution capability is enabled by this plan.

**Tech Stack:** TypeScript, Node.js 24, SQLite (`node:sqlite`), gRPC, SSH, Git, `node:test`.

**Spec:** `docs/superpowers/specs/multi-repo.md` (§§3.1.1, 3.4, 5.2–5.3, 6, 7.3–7.5)

## Global Constraints

- Repository membership, repository IDs, roots, editable paths, policies, and verification steps come only from the server-persisted schema-v3 Deployment snapshot.
- Derive task/run/worker/WorkItem/attempt/workspace/Deployment identity server-side; worker payloads are observations, never authority.
- All authoritative task, workspace, attempt, execution binding, target lease, and freeze-record checks/writes occur on the same `WorkOrchestrationStore` `DatabaseSync` connection inside one `BEGIN IMMEDIATE` transaction.
- Persist the full initial recovery data before the first write; recovery material includes raw index bytes, original dirty/untracked content, deleted-path metadata, types, modes, symlink targets, and required directory entries, outside runtime cleanup scope.
- Do not claim atomicity across filesystem/object storage and SQLite: create and verify the content-addressed artifact first, then freeze its reference transactionally. A crash before DB commit may leave an unreferenced immutable artifact; retries must discover/reuse the same content-addressed object, and no automatic deletion may remove an object referenced by a committed freeze.
- Missing, malformed, mismatched, corrupt, stale, or ambiguous state rejects without updating the frozen baseline.
- Preserve legacy single-repository RPC behavior; do not introduce a multi-repository capability or remove existing worker fail-closed gates in this plan.
- Do not commit, push, deploy, merge, sync, or perform administrative operations unless explicitly requested.

## Review Focus

- Missing/extra/duplicate/reordered repository observations, invalid raw path bytes, unsafe roots, and authorization mismatches reject without a database write.
- Expired/stale task or target fencing, cancellation, wrong owner, wrong attempt ancestry, and changed execution binding reject atomically.
- Incomplete or corrupt recovery objects, unsupported file types, changed bytes/modes, missing deleted-path state, and interrupted artifact persistence never produce a frozen record.
- Retry after response loss returns the exact persisted freeze and recovery reference; it never replaces the initial artifact or baseline.
- Legacy single-repository requests remain behavior-compatible; schema-v3 multi-repository requests never silently downgrade to the legacy freeze path.

---

## File Structure

- `src/expert-platform/workspace-recovery-artifact-store.ts`: Hub-owned content-addressed storage, manifest validation, and verified artifact promotion. Worker-local references are not server-verifiable; the Worker must upload the manifest and content to the Hub before requesting freeze.
- `src/expert-platform/workspace-baseline-freeze-store.ts`: transaction-neutral canonical artifact-to-baseline validation and immutable record construction; a wrapper owns a transaction only for standalone use, while WorkStore calls the no-transaction primitive inside its transaction.
- `src/expert-platform/workspace-freeze-fence.ts`: fence checks against the supplied transaction connection; no secondary Store calls.
- `src/expert-platform/work-orchestration-store.ts`: owns the freeze transaction and derives all authority from persisted rows using its own connection.
- `src/expert-platform/grpc-transport.ts`, `src/expert-platform/proto/expert-worker.proto`, `src/expert-platform/remote-worker.ts`: bounded client-streaming artifact upload followed by versioned freeze request/response containing observed baselines and server-issued artifact reference; compatibility routing.
- `src/expert-platform/hub-runtime.ts`: prove normal startup initializes all tables required on the WorkStore connection before gRPC starts; avoid global connection-ownership refactor.
- `tests/workspace-recovery-artifact-store.test.ts`, `tests/workspace-baseline-freeze-store.test.ts`, `tests/workspace-freeze-fence.test.ts`, `tests/expert-platform-ssh-target-grpc.test.ts`: unit and integration coverage.
- `.superpowers/sdd/multi-repo-implementation/progress.md`: append exact slice decisions and test evidence.

## Task 1: Define and harden the recovery artifact contract

**Files:** Modify `src/expert-platform/workspace-recovery-artifact-store.ts`; test `tests/workspace-recovery-artifact-store.test.ts`.

**Interfaces:**
- `WorkspaceRecoveryArtifactStore.create(input: WorkspaceRecoveryArtifactInput): WorkspaceRecoveryArtifactRef`
- `WorkspaceRecoveryArtifactStore.verify(artifactId: string): WorkspaceRecoveryArtifactRef`
- `WorkspaceRecoveryArtifactStore.inspect(artifactId: string): WorkspaceRecoveryArtifactInput`
- Each repository contains a raw-byte inventory with `entries: Array<{ pathBytes: Buffer; baselineState: "absent" | "present"; type?: "file" | "symlink" | "directory"; mode?: number; content?: Buffer; linkTargetBytes?: Buffer }>`; `baselineState:"absent"` is the explicit tombstone for a path observed in the comparison set but absent at baseline. Raw path bytes are the map key; no UTF-8 decode/re-encode is permitted for identity or equality.
- Stored artifact identity binds `physicalWorkspaceId`, `workItemId`, `workAttemptId`, `workspaceKey`, and an exact ordered repository list. Each repository stores `repositoryId`, canonical workspace-relative `repositoryPath`, base commit, branch/detached state, raw index bytes, and a complete inventory for all initially dirty/untracked paths plus compared paths that were absent at baseline.
- Artifact bytes live below the Hub-configured protected root, outside workspace/run cleanup. The remote Worker streams a bounded artifact upload to the Hub; the Hub verifies chunk ordering, total byte limits, manifest identity and digests, atomically promotes to a content-addressed immutable object, and returns a server-issued `WorkspaceRecoveryArtifactRef`. The Worker cannot send a filesystem path or claim a local artifact ID as proof of Hub persistence.
- `artifactId` is content-addressed; manifest and each blob are SHA-256 checked. `createdAt` is persisted in the manifest and returned by `verify`; `byteLength` counts unique persisted blob bytes once.

- [ ] Add tests first for non-UTF-8 raw paths, deleted entries, directory/mode metadata, exact ordered repository membership, timestamp/unique-byte count, and artifact-root symlink rejection; run and confirm expected failures.
- [ ] Extend manifest schema with an explicit version and deterministic ordering; preserve raw bytes without UTF-8 round-trip assumptions.
- [ ] Make create idempotent for identical contents and reject content-address or manifest collisions; document orphan handling: incomplete temp dirs are removed on caught failure, completed unreferenced content-addressed artifacts are safe orphans and are not automatically deleted.
- [ ] Add Hub upload staging with bounded chunks, per-upload ID, sequence numbers, declared/observed byte totals, and manifest digest; only atomically promote after all chunks verify. Retrying an upload of the same digest returns the same server-issued reference; incomplete uploads expire to staging cleanup only, never touching promoted objects.
- [ ] Make verify/inspect/read operate against one validated manifest and reject symlink/path substitution; ensure returned reference metadata matches manifest digest, creation time, and unique blob byte count.
- [ ] Run recovery-store tests, `npm run build`, and `git diff --check`.

## Task 2: Canonical artifact-to-baseline validation

**Files:** Modify `src/expert-platform/workspace-baseline-freeze-store.ts`; test `tests/workspace-baseline-freeze-store.test.ts` and `tests/workspace-baseline-digest.test.ts`.

**Interfaces:**
- Add `buildWorkspaceBaselineFreezeRecord(db: DatabaseSync, input): { alreadyFrozen: boolean; record: WorkspaceBaselineFreezeRecord }` as the transaction-neutral synchronous primitive. It asserts `db.isTransaction === true`, never begins/commits/rolls back, and never calls another Store.
- Preserve `freezeWorkspaceBaseline(db, input)` as a backward-compatible standalone wrapper that calls `withWorkspaceFreezeFence` and then `buildWorkspaceBaselineFreezeRecord`; WorkStore must call only the transaction-neutral primitive after it has resolved the full fence and begun its transaction.
- Input receives server-derived `WorkspaceFreezeFence`, pinned `WorkspaceAuthorizationSnapshot`, observed `WorkspaceRepositoryBaseInfo[]`, canonical workspace root, and Hub-verified artifact store/reference.
- Output is the exact immutable `WorkspaceBaselineFreezeRecord` stored in `work_workspaces.base_commit_frozen_json`.

- [ ] Add failing tests proving changed index bytes, missing/extra/deleted paths, content/mode/symlink mismatch, reordered repositories, and wrong physical workspace identity reject without writing.
- [ ] Validate exact artifact repository order/set and compare raw index bytes to the observed index digest.
- [ ] Compare all baseline dirty/deleted path facts to artifact entries; compute and persist per-repository baseline digest using `computeWorkspaceBaselineDigest`.
- [ ] Ensure retries return canonical equality only when fences, authorization, observations, and artifact ref are exactly identical; reject alternate artifact or changed baseline.
- [ ] Run freeze/digest/recovery tests, build, and diff check.

## Task 3: WorkStore-owned single-connection freeze transaction

**Files:** Modify `src/expert-platform/work-orchestration-store.ts`, `src/expert-platform/workspace-freeze-fence.ts`, and, only if required for startup initialization, `src/expert-platform/hub-runtime.ts`; test WorkStore and freeze fence tests.

**Connection ownership:** `WorkOrchestrationStore` already owns a `DatabaseSync` connection and instantiates `ExecutionTargetLeaseStore` on that connection. `ExpertTaskStore` uses another connection and must not be called during this transaction. `hub-runtime.ts` opens all stores against the same DB file; SQLite’s `BEGIN IMMEDIATE` serializes other writers, but authoritative reads and freeze writes must be performed by WorkStore’s connection. First verify the WorkStore connection has `expert_tasks`, `expert_runs`, `work_items`, `work_attempts`, `work_workspaces`, and `execution_target_leases` initialized by normal runtime startup. If not, add only the narrow required schema initialization or connection injection for this path—do not broadly refactor all stores.

**Interface:**
`WorkOrchestrationStore.freezeAuthorizedWorkspaceBaseline(input: { workerId: string; workspaceKey: string; runId: string; taskFencing: number; targetRef: string; targetFencing: number; targetConfigRevision: string; baselines: WorkspaceRepositoryBaseInfo[]; recoveryArtifact: WorkspaceRecoveryArtifactRef; now?: number }): WorkspaceBaselineFreezeRecord`

Within `BEGIN IMMEDIATE`, resolve exactly one active task row using `(run_id, worker_id, fencing, status='running', cancellation_requested=0, lease_until>=now, workspace_key)`; zero or multiple rows reject. From that row derive `taskId`, `workItemId`, `workAttemptId`, `deploymentId`, `deploymentConfigVersion`, `deployment_snapshot_json`, and workspace key. Load the workspace row and target binding/owner, derive canonical physical workspace identity from the assigned workspace path plus binding (never from a Worker-provided identity), and load the target lease. Construct `WorkspaceFreezeFence` entirely from these rows plus authenticated worker identity and request fencing candidates, call `assertWorkspaceFreezeFence(this.db, fence)`, parse and validate the pinned schema-v3 `workspaceAuthorization`, then call `buildWorkspaceBaselineFreezeRecord(this.db, ...)` before commit. Request `targetRef` and `targetConfigRevision` must equal persisted binding; request `targetFencing` is only a candidate checked against the persisted active lease. No task state is queried through the separate `ExpertTaskStore` connection.

- [ ] Add failing WorkStore tests for deriving IDs from persisted rows and refusing caller-injected IDs; prove task and target stale fence checks occur in the same transaction and no frozen row changes on every rejection.
- [ ] Inspect the actual WorkStore schema/setup and add a test using the same normal runtime store construction; assert the required tables/columns are present on `workStore`’s connection before freeze.
- [ ] Implement transaction wrapper with `BEGIN IMMEDIATE`, server-side row resolution, `assertWorkspaceFreezeFence`, canonical freeze call, commit/rollback; no async/external work inside the callback.
- [ ] Add tests for cancellation/expiry, wrong worker, wrong workspace owner or execution binding, invalid attempt ancestry, target quarantine, and idempotent response-loss retry.
- [ ] Run WorkStore/fence/freeze tests, build, and diff check.

## Task 4: Versioned gRPC freeze contract, retain fail-closed capability gate

**Files:** Modify `src/expert-platform/proto/expert-worker.proto`, `src/expert-platform/grpc-transport.ts`, `src/expert-platform/remote-worker.ts`; test `tests/expert-platform-ssh-target-grpc.test.ts`.

**Wire contract:** Preserve all existing protobuf field numbers. Add: `uint32 freeze_schema_version = 13`, `string recovery_upload_id = 14`, `string observed_repositories_json = 15`, and response `uint32 freeze_schema_version = 7`, `string freeze_record_json = 8`. Add a separate `UploadWorkspaceRecoveryArtifact` client-streaming RPC with messages `{upload_id, sequence, chunk_bytes, final_chunk, manifest_digest}` and response `{artifact_id, manifest_digest, created_at, byte_length}`; cap chunk size at 1 MiB and total artifact bytes at a configured hard limit. `observed_repositories_json` is canonical JSON encoding of `WorkspaceRepositoryBaseInfo[]` in snapshot order, with strict validation and no authorization fields. The request must not contain authoritative taskId, workItemId, attemptId, Deployment authorization, or target configuration; derive these from existing active `runId`/worker/task fencing plus workspace and target fencing. Freeze response returns canonical serialized `WorkspaceBaselineFreezeRecord`. Legacy requests lacking versioned data keep the current legacy path only for non-multi-repo tasks; schema-v3 mappings never fall through.

- [ ] Add failing gRPC tests for valid authorized two-repository freeze and version/schema mismatch, missing/incomplete artifact upload, extra/missing/duplicate observations, stale task/target lease, and legacy request compatibility.
- [ ] Implement the bounded client-streaming upload into Hub-owned staging and return a Hub-issued immutable artifact ref only after manifest/blob verification and atomic promotion.
- [ ] Route authenticated schema-v3 multi-repository tasks to `WorkOrchestrationStore.freezeAuthorizedWorkspaceBaseline`; never fall through to legacy single-repository freeze when v3 authorization exists.
- [ ] Map fence, authorization, artifact, and conflict failures to stable `FAILED_PRECONDITION` error codes; return the canonical record on first freeze and identical retry.
- [ ] Verify serialized record has server-derived task/work/attempt/Deployment identity and no Worker-supplied authorization fields affect it.
- [ ] Run gRPC/freeze/legacy tests, build, and diff check.

## Task 5: Worker-side capture protocol without enabling multi-repo execution

**Files:** Modify `src/expert-platform/ssh-target-executor.ts`, `src/expert-platform/worker-daemon.ts`, and narrowly `src/expert-platform/remote-worker.ts`; test SSH executor, worker daemon, and gRPC integration suites.

- [ ] Add failing tests proving SSH capture collects versioned baseline facts and complete artifact bytes under the target lock, uploads them to the Hub-owned protected store, and obtains a server-issued artifact reference before requesting freeze.
- [ ] Bind one stable freeze attempt key to worker/run/workspace/target fencing; after upload response loss, query/retry by upload digest and reuse the same server artifact reference, never silently rescanning or replacing a frozen baseline.
- [ ] Remove catch-and-ignore behavior for freeze of any schema-v3 multi-repository task; failures stop execution before model/tool writes. Continue keeping multi-repository task claiming/advertisement disabled in this plan.
- [ ] Ensure single-repository runtime and existing Docker path retain current behavior through regression tests.
- [ ] Run worker/SSH/gRPC tests, worker build, project build, and diff check.

## Task 6: Freeze-slice verification and handoff

- [ ] Run all targeted suites from Tasks 1–5 and `npm run build` plus `npm run build:worker-runtime` if configured; record exact result in the progress ledger.
- [ ] Run `npm test` to detect cross-project regressions; do not claim the full feature accepted if failures or skips remain.
- [ ] Run code review for the freeze slice and address verified important/critical findings test-first.
- [ ] Update the progress ledger with the precise freeze status. State explicitly that repository write isolation, multi-repo verification/evidence/publication, manual restore UX, and real GitLab SSH/Docker acceptance remain follow-on work.

## Deferred Follow-on Plans

1. Multi-repository repository discovery, shared physical-workspace locking, write-boundary enforcement, delta/checkpoint comparisons, and safe external workspace cleanup.
2. Composite subject evidence, cross-repository verification policy, approval invalidation, publication batch, per-repository push/MR/Issue callback, and completion gating.
3. Docker isolation integration, user preview-and-confirm recovery restore workflow, full P0 failure injection, and real GitLab SSH plus Docker acceptance.

## Acceptance Boundary

This plan completes only the atomic freeze/recovery slice. It does **not** satisfy the full multi-repository spec acceptance and must not enable general multi-repository execution. Overall acceptance requires the deferred plans plus the exact §7 fixture and two Issue-driven SSH/Docker runs, Reviewer, MR readback, failure injection, and manual restore evidence. If real target/GitLab access is unavailable, report the block and leave overall acceptance incomplete.
