# Multi-repo Remediation Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans or superpowers:subagent-driven-development. Track each independently tested task below.

**Goal:** Close the reviewed multi-repo safety and delivery gaps without weakening the existing single-repository path.

**Architecture:** Establish fail-closed write admission before connecting the physical workspace lease, complete baseline and checkpoint lifecycle. Bind workspace-wide verification and each repository's delivery to a frozen, reviewed set, and use one durable four-stage completion gate.

**Tech Stack:** TypeScript, Node.js, SQLite, SSH, Docker, Git, GitLab.

**Spec:** `docs/superpowers/specs/multi-repo.md` (especially §§3–5 and acceptance §7).

## Global Constraints

- Existing external workspaces, user indexes, branches and pre-existing changes must be preserved.
- The physical lease covers all aliases and execution backends and is fenced through safe stop or delivery.
- Enforce role-specific filesystem permissions before execution; a post-execution diff is not an isolation boundary.
- Baseline, task delta and checkpoints are distinct; verification and review bind to the same composite revision.
- Frozen nonempty delivery membership comes from reviewed net changes, never from successful publications.
- Live GitLab or target-machine changes and git commits require separate user authorization.

## Review Focus

1. A previously staged file with worktree equal to HEAD must remain protected and must not disappear from the baseline (task 3).
2. Symlink escape, nested Git metadata, ignored nested repositories and `.repo` must not bypass write restrictions (task 1).
3. A lease expiration with a live process or stale worker cannot allow takeover or checkpoint writes (task 2).
4. A missing repository, stale attempt, or changed remote/policy must block delivery despite another member succeeding (task 5).
5. A lost GitLab response must not duplicate MRs or issue comments, and readback must verify the exact current batch (task 6).

## Tasks

- [ ] **1. Fail-closed execution and isolation.** In `worker-daemon.ts`, `agent-container-executor.ts`, `docker-agent-executor.ts`, and `ssh-target-executor.ts`, test actual denied writes by developer, build, test and reviewer to unauthorized source, nested metadata, `.repo` and escaped symlinks; demonstrate the tests fail, then enforce a read-only workspace with specifically authorized writable mounts or a verifiably restricted SSH identity. Reject multi-repo writes if enforcement cannot be established. Cover both normal and abnormal exits and preserve legacy single-repository behavior.
- [ ] **2. Shared physical lease and checkpoints.** Extend `workspace-physical-lease.ts` and `workspace-checkpoint-store.ts`; wire authoritative identity, acquisition, renewal, safe release, dead-process confirmation, fencing and compare-and-swap checkpoint sequence through worker/orchestrator and restore paths. Test SSH/Docker aliases, simultaneous claims, stale fences, multiple checkpoints, restart, external drift and crash without a trusted checkpoint.
- [ ] **3. Exact baseline and task delta.** In `worker-daemon.ts`, use `captureRawWorkspaceIndex` from `workspace-index-delta.ts` for linked worktrees and validated recovery bytes. Separately collect frozen index, worktree and untracked fingerprints; compare current state with the first baseline, not HEAD alone. Extend `workspace-delta-guard.ts` and SSH/Docker collection to account for nested repositories, modes, symlinks and protected ignored files. Test unchanged pre-existing dirt, edits to protected dirt, offset staged/worktree changes, linked worktrees and index mutation.
- [ ] **4. Composite verification.** Connect `workspace-subject-revision.ts`, worker, `work-dag-expert-adapters.ts`, verification and reviewer to one composite revision, including clean workspaces and dependency/environment inputs. Test start/end drift, missing or empty required commands, abnormal exits and invalidated prior evidence.
- [ ] **5. Frozen delivery and completion.** Wire `workspace-delivery-batch-store.ts` and `workspace-delivery-batch.ts` into `work-dag-planners.ts`, `work-dag-delivery-adapters.ts`, `work-orchestrator.ts` and `work-orchestration-store.ts`. Freeze the reviewed nonempty changed-member set before first push; bind each member to current attempt, its own baseline, summary, policy and approval. Remove fallback to historical attempt or workspace-wide summary. Aggregate facts across all expected members, verify remote SHAs and gate completion on all four stages. Test partial push/MR, absent members, drift, empty delta, duplicate provider IID, retry and restart.
- [ ] **6. Description and issue synchronization.** Integrate `workspace-delivery-coordinator.ts`, `workspace-delivery-description.ts` and GitLab lifecycle outbox. Verify exact managed block digest and current batch URL set after readback; ensure idempotent recovery after lost responses, preserve user text and record explicit non-Issue exemption. Test failure and retry per stage.
- [ ] **7. Ownership and manual restore.** Wire `workspace-restore-http.ts` and restore engine to routes with authorization, physical lease and fresh preview/apply fingerprint checks. Enforce external ownership and safe paths at cleanup enqueue, claim and execution. Test restart/replay, user changes after preview, partial recovery and preservation of external sources and containers.
- [ ] **8. Remote policy consistency.** Replace the obsolete `upstream` rejection assertion in `tests/expert-platform-expert-store.test.ts` with explicit valid non-origin persistence and invalid remote-name cases; align `RepositoryPublicationPolicy.allowedPushRemote` with validated strings. Preserve force-push, delete-ref and remote-identity checks. Run the existing local-remote publication test.
- [ ] **9. Verification and review.** For each behavior write and run a failing regression first, implement narrowly, rerun it, then run affected suites. Run `npx tsc -p tsconfig.json --noEmit` and `npm test`; independently review the complete diff. Report skips, failures and every missing real SSH/Docker/GitLab acceptance item; no unit test substitutes for spec §7.

Each task's implementation must first identify its exact production interfaces from the current tree, add explicit integration tests at the runtime boundary, and preserve the baseline and other tasks' interfaces. If the environment cannot enforce an isolation or external acceptance requirement, report it as blocked rather than claiming completion.
