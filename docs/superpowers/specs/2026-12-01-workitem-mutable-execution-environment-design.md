# WorkItem Mutable Execution Environment Design

> Date: 2026-12-01  
> Status: Reviewed design proposal  
> Scope: Team Skill Hub Expert Platform execution environment only; no implementation in this change

## 1. Problem

The current Expert execution model starts short-lived Docker containers from a fixed Worker image. Agent execution and verification both use `docker run --rm`, and both currently start with a read-only root filesystem.

This works when the Worker image already contains every compiler, library, static-analysis tool, and runtime required by a task. It does not match normal engineering workflows when a task discovers missing dependencies during build, test, or review.

Typical examples:

```text
cmake: command not found
fatal error: openssl/ssl.h: No such file or directory
Package 'libcurl', required by 'virtual:world', not found
clang-tidy: command not found
```

A pre-analysis "Execution Environment Preparation" phase alone is insufficient because dependencies are often discovered only after real compilation or review begins. At the same time, restarting the current task every time a dependency is installed is undesirable: installation should behave like it does on a normal disposable development machine.

The desired semantics are:

> The current execution may install a missing dependency and continue immediately. Later Tasks in the same WorkItem inherit the resulting environment. When the WorkItem terminates, the mutable environment is deleted.

## 2. Goals

1. Allow Agent, Review, and other agentic executions to discover and install missing dependencies while they are running.
2. Installing a dependency must not restart the current container or restart the current Task.
3. Later Tasks for the same WorkItem and repository workspace inherit dependencies installed by earlier Tasks.
4. Keep source-code permissions independent from environment permissions:
   - mutation/repair Agent: workspace read-write;
   - Review: workspace read-only;
   - deterministic Verification: workspace read-only;
   - Expert execution never writes `.git`.
5. Keep Git commit, push, and MR/PR creation under Platform Publication rather than the Agent.
6. Do not grant the Agent an unrestricted root shell or Docker socket.
7. Preserve the current deterministic verification isolation as far as possible.
8. Destroy mutable execution environments when the WorkItem reaches a terminal state by default.
9. Record environment changes for observability and audit.
10. Keep the design general enough to support package managers beyond apt later, without making package-manager operations DAG concepts.

## 3. Non-goals

This design does not attempt to:

- infer every dependency before execution starts;
- build a universal header-to-package or library-to-package dependency resolver;
- make `apt install` a Dynamic DAG node;
- give Claude/Codex arbitrary root access;
- let an Expert commit, push, rewrite branches, or mutate Git metadata;
- retain accumulated mutable environments forever across unrelated WorkItems;
- solve cross-host environment migration with a registry in the first version;
- make deterministic Verification itself an LLM-driven environment resolver.

## 4. Approaches Considered

### 4.1 Pre-build a derived image before the Task

The platform predicts required dependencies, builds a derived image, then starts execution.

Rejected as the primary model because real build/review failures reveal dependencies that static planning misses. A missed package still causes a runtime failure and another environment-build cycle.

It may remain a future optimization.

### 4.2 One long-lived container for the entire WorkItem

All Agent, Verification, Review, and Rework commands execute through `docker exec` inside one persistent container.

This gives perfect rootfs continuity, but it conflicts with existing stage isolation. Today different stages intentionally have different workspace and network policies, especially deterministic Verification using a read-only workspace and `network=none`. Docker mount/network policy is primarily container-scoped; safely switching these properties per `docker exec` would require additional namespace/capability complexity.

Rejected.

### 4.3 WorkItem-scoped mutable environment revisions, with clean-builder materialization after dependency installation

Selected.

Each execution still gets a normal stage-specific container. The container rootfs is writable. The Agent remains non-root. Missing packages are installed into the currently running container through a narrow Worker-controlled installer.

After an installation succeeds in the live Task container, the Worker reproduces the same trusted package install in a **clean builder container** created from the current environment image. The builder has no Workspace/auth/MCP/runtime mounts and receives no Task runtime environment variables. The Worker snapshots the builder into a new environment revision while the live Task container stays running and unchanged. Later Tasks start from the latest environment revision.

This preserves stage isolation while providing continuous dependency state across Tasks.

## 5. Core Model

Conceptually:

```text
Worker Base Image
      |
      v
WorkItem / Resource Execution Environment r0
      |
      +--> Agent Task
      |      workspace RW
      |      .git RO
      |      rootfs RW
      |      install dependency A
      |          |
      |          +--> clean builder materialization -> Environment r1
      |          |
      |      current Agent keeps running
      |
      +--> Verification
      |      workspace RO
      |      .git RO
      |      starts from r1
      |
      +--> Review
      |      workspace RO
      |      .git RO
      |      rootfs RW
      |      install dependency B
      |          |
      |          +--> clean builder materialization -> Environment r2
      |          |
      |      current Review keeps running
      |
      +--> Rework Agent
             workspace RW
             starts from r2

WorkItem terminal
      |
      +--> remove mutable environment revisions
```

The environment is logically owned by the WorkItem, but physically associated with the repository workspace/resource that owns the execution.

This distinction is important because Dynamic DAG supports multiple repository resources in one WorkItem. Existing workspaces are resource-specific and may have different Worker owners. Therefore one WorkItem may have multiple mutable execution environments:

```text
WorkItem
  +-- workspace resource A -> Worker A -> Environment A
  +-- repo:xxx resource B  -> Worker B -> Environment B
```

The user-facing semantic remains "later Tasks in the same WorkItem inherit the environment", scoped to the same execution resource/workspace.

## 6. Permission Model

Environment mutability and source mutability are independent dimensions.

| Execution                  | rootfs                 | workspace    | .git           | dynamic package install               |
| -------------------------- | ---------------------- | ------------ | -------------- | ------------------------------------- |
| Agent / Repair             | RW                     | RW           | RO             | yes                                   |
| Review Agent               | RW                     | RO           | RO             | yes                                   |
| Deterministic Verification | RW                     | RO           | RO             | inherited environment; see section 11 |
| Publication                | Worker-owned operation | Worker-owned | RW by Platform | not required                          |

The existing nested `.git` read-only mount remains.

The Agent continues to run as the Worker UID/GID under `single-uid-v2`; making rootfs writable does not mean running the model as root.

## 7. Package Installation Interface

The Agent should not receive `sudo bash`, a Docker socket, or a generic privileged command runner.

The Worker image exposes a narrow command such as:

```bash
skillhub-install-package libssl-dev pkg-config
```

The command is only a client. It sends a structured request to a Worker-local installation broker through a dedicated Unix-domain socket mounted into the task container.

Example logical request:

```json
{
  "taskId": "...",
  "runId": "...",
  "fencing": 3,
  "packages": ["libssl-dev", "pkg-config"]
}
```

The Worker validates:

- the Task/Run/fencing token is current;
- the requesting container is managed by Team Skill Hub;
- container labels match the Task/Run;
- the request belongs to the Workspace/Worker that owns the environment;
- package names satisfy a strict allow grammar;
- package count/size/recovery limits have not been exceeded;
- no arbitrary apt flags, shell syntax, paths, source changes, or command substitution are supplied.

The request fields themselves are **not** an authentication mechanism. Under `single-uid-v2`, multiple task containers on one Worker may share the same Unix UID, so a shared broker socket plus client-supplied Task/Run IDs would allow spoofing. The Worker must create a per-run installer endpoint/capability that is mounted only into the matching container and server-side bound to the active Task, Run, fencing value, container ID, workspace/resource, and expected environment revision. The client should not be able to select another Task identity. A stale or copied endpoint becomes invalid when the run is fenced or the container is reclaimed.

For the first version, only Debian/Ubuntu system packages need to be supported. The abstraction should be named around package/environment installation rather than `apt` so other managers can be added later.

V1 only accepts exact package names resolved from the preconfigured, signed, trusted distribution repositories already present in the base image. The installer must not accept arbitrary repository URLs, local `.deb` paths, source-list mutations, or repository-key changes. This trust assumption is explicit: package maintainer scripts execute as root inside the task container and can observe the container's mounted resources, so trusted package repositories are part of the security boundary.

## 8. Privilege Boundary

Current execution containers use:

```text
--cap-drop ALL
--security-opt no-new-privileges
```

A root `docker exec` inside a container with every capability dropped is not sufficient for a real package installation: operations such as `chown` fail.

Therefore writable-rootfs support also requires a minimal package-manager capability set.

The intended pattern is:

```text
container:
  Agent process -> Worker UID/GID, no effective root privileges
  Installer exec -> uid 0, only minimal package-manager capabilities

still forbidden:
  --privileged
  docker.sock
  host rootfs mounts
  unrestricted sudo/root shell
```

The exact capability set must be established by integration tests using representative `apt/dpkg` packages. The design must not default to `--privileged`.

`no-new-privileges` remains enabled for the Agent process. Privileged installation is initiated by the Docker-owning Worker, not by in-container setuid/sudo escalation.

## 9. Installing Without Restarting the Current Task

The Worker installs into the **currently running container**.

Flow:

```text
Agent build
  |
  +-- dependency missing
  |
  +-- skillhub-install-package libssl-dev
          |
          +-- request Worker installer
          |
          +-- Worker: docker exec --user 0 <current-container> apt-get ...
          |
          +-- installation succeeds in current Task
          |
          +-- Worker starts clean builder from current env rN
          |      no Workspace/auth/MCP/runtime mounts
          |      no Task runtime env/secrets
          |
          +-- Worker installs same trusted packages in clean builder
          |
          +-- snapshot clean builder -> env revision rN+1
          |
          +-- helper returns success
  |
  +-- Agent continues build in the same container
```

The key property is **dual-path installation**: the live Task receives the dependency immediately and does not restart, while persistence is materialized independently from a clean builder.

The first prototype used `docker commit`. Superpowers security review demonstrated that this is unsafe: runtime environment variables injected with `docker run --env` are copied into image metadata, and clearing them with `docker commit --change ENV ...` still leaves the original secret value in the raw image archive metadata.

Persisting the live Task filesystem is also unsafe: an Agent may write runtime-derived secrets or arbitrary temporary state into writable rootfs paths. Therefore the selected persistence mechanism never exports or commits the live Task container.

```text
package transaction completes in live Task
  -> inspect current trusted environment image Config
  -> start clean builder from current env rN
       + no Workspace/auth/MCP/runtime mounts
       + no Task runtime env/secrets
       + Worker-controlled command only
  -> install the same validated package names in the clean builder
  -> pause/export the clean builder filesystem
  -> docker import builder root filesystem
       + restore only validated source-image Config
       + add Team Skill Hub environment labels
  -> immutable environment revision rN+1
  -> remove clean builder
```

The current Task/container is never stopped, paused, recreated, or replaced. Only the disposable clean builder is paused for a consistent filesystem export. Because the builder has no Task mounts and no Task runtime environment, Task-specific credentials or arbitrary Agent-written rootfs files cannot enter the derived environment image.

The clean builder keeps `--cap-drop ALL` plus the minimal apt/dpkg capability set established by integration testing. It intentionally does **not** use Docker `no-new-privileges`: real apt/dpkg testing showed that NNP causes apt's sandbox/gpgv path to hang. This exception does not widen Agent privileges because the builder executes only fixed Worker-controlled package-manager commands and has no Workspace or credential mounts.

## 10. Environment Revision and Persistence

Each successful environment mutation advances a monotonically increasing revision:

```text
base image -> env r0
install A  -> env r1
install B  -> env r2
```

An environment record should carry at least:

- WorkItem ID;
- workspace/resource identity;
- owner Worker ID;
- executor backend/platform compatibility identity;
- configured base image reference;
- base image identity/digest resolved when the environment lineage is created;
- current environment revision;
- current local image reference/digest;
- installed package mutation log;
- timestamps/state.

The current environment reference must be durable in Hub state so later Task dispatch can select the latest revision. The durable identity must use an immutable image digest plus the monotonic environment revision; a mutable Docker tag alone is not sufficient.

Environment identity also becomes part of verification evidence binding. Today `environmentIdentity` is recorded, but completion/staleness is primarily driven by source subject revision. With mutable toolchains, whenever the current resource environment advances from rN to rN+1, previously recorded non-agent verification evidence for that same resource/subject and older environment revision must be marked stale. Required verification is then rerun against the latest environment before completion. Review decisions do not become stale merely because the environment changed, provided the source subject revision is unchanged.

The Docker image itself may remain Worker-local in v1 because existing workspace ownership already pins later Tasks for a ready workspace to its `ownerWorkerId`.

If the owning Worker disappears permanently, v1 may fail closed with an environment/workspace unavailable error rather than silently running on a different environment. A future version may reconstruct the environment from a mutation log or publish environment layers to a registry.

## 11. Deterministic Verification

Current Verification is not an Agent. It executes declared verification commands directly and intentionally runs with `network=none`.

Therefore it cannot reliably infer:

```text
openssl/ssl.h -> libssl-dev
```

or autonomously decide arbitrary dependency packages.

The selected design preserves deterministic Verification instead of weakening it into a networked LLM execution.

Verification starts from the latest WorkItem/resource environment revision, so dependencies discovered by Agent/Review are already present.

If Verification still fails because of a missing execution dependency, that is classified separately from an ordinary code/test failure:

```text
Verification
   |
   +-- code/test failure -> normal DAG failure/rework semantics
   |
   +-- environment/tooling dependency failure
            |
            +-- environment-repair Agent on same resource
            |       installs missing dependency
            |       publishes new env revision
            |
            +-- retry Verification from new revision
```

This is an internal recovery loop; it must not require restarting the WorkItem.

The first implementation does not need perfect automatic classification for every compiler error. Explicit executable-not-found and known environment failure classes can be recognized first; ambiguous cases may be handed to an environment-repair Agent.

## 12. Review Semantics

Review is an Agent execution with workspace read-only, not a "no execution" stage.

It may legitimately run:

```bash
cmake
ninja
ctest
clang-tidy
python ...
```

and therefore may install missing tools through the same Worker-controlled installer.

If Review discovers a package problem, it repairs the environment and continues the same Review Task.

Review still receives the canonical source workspace read-only. Because compilation itself may need writable outputs, Review must also receive a bounded writable build scratch area (for example `/workbuild` or an enlarged task-local tmpfs) and be instructed to use out-of-tree builds there. The first version does not make the canonical workspace writable merely to support build artifacts. Repositories whose review command fundamentally requires in-tree source writes need an explicit later design (for example an integrity-checked ephemeral COW view), rather than silently weakening workspace immutability.

If Review discovers a source-code problem, it returns `rework`; Review itself still cannot modify workspace source.

Environment repair must not be reported as code rework.

## 13. Worker Affinity

The current platform already has a useful invariant:

1. a prepared workspace is assigned an `ownerWorkerId`;
2. later Tasks targeting that workspace are pinned to that Worker.

The mutable execution environment should follow this same ownership boundary rather than inventing a second unrelated scheduler affinity mechanism.

Environment identity should therefore be tied to the workspace/resource owner.

This also keeps `single-uid-v2` identity, workspace ownership, environment ownership, cleanup, publication, and later Task routing on the same Worker.

## 14. Cleanup

Default lifecycle:

```text
WorkItem running
  -> workspace(s) retained
  -> environment revision(s) retained

WorkItem succeeded/cancelled
  -> workspace terminal cleanup
  -> environment terminal cleanup

WorkItem failed
  -> default cleanup
  -> optional short debug-retention TTL may be added later
```

Full mutable images are not retained after terminal cleanup by default.

Managed environment images and containers must carry Worker-owned labels containing WorkItem ID, workspace/resource key, owner Worker ID, revision, and creation time. Cleanup is both event-driven and periodic: normal terminal cleanup removes them, while Worker startup/periodic GC removes abandoned labeled resources after TTL. Per-WorkItem environment storage is quota-limited.

Physical old revisions may be removed once a newer revision is durable and no active execution references them. Durable audit metadata remains after image deletion.

Audit metadata such as base image, installed packages, environment revisions, failure reason, and timestamps may remain in Hub history.

Cross-WorkItem inheritance is explicitly forbidden. A new WorkItem starts from its configured base Worker image even if a previous WorkItem installed the same packages.

A future cache may reuse identical environment layers as a performance optimization, but cache hits must never change execution semantics and deleting the cache must not break correctness.

## 15. Dynamic DAG Semantics

Package installation is an execution-environment detail, not a business DAG capability.

Do not generate:

```text
external_action: apt_install
agent -> apt -> build
```

The DAG remains intent-oriented:

```text
repair -> build/verification -> review -> publication
```

Within a node:

```text
run
 -> discover missing dependency
 -> install dependency
 -> continue run
```

Only deterministic Verification may require an internal environment-repair/retry cycle because it has no model capable of choosing packages itself.

## 16. Observability

Task/WorkItem timeline should expose environment changes without treating them as new DAG nodes.

Suggested events:

```text
environment.install.requested
environment.install.started
environment.install.completed
environment.install.failed
environment.snapshot.created
environment.recovery.requested
environment.cleanup.started
environment.cleanup.completed
```

Useful fields:

- WorkItem/Task/Run IDs;
- workspace/resource key;
- environment revision before/after;
- package names;
- duration;
- base/current image digest;
- installer error code.

Do not log credentials, repository tokens, package-manager secrets, or unrestricted command lines.

## 17. Failure and Concurrency Rules

1. A mutable environment is single-writer per workspace/resource. In v1, executions that may mutate the environment acquire an environment write lease; independent resources may still run in parallel.
2. Every installer request carries the server-bound expected environment revision. Advancing rN -> rN+1 is compare-and-swap against the durable current revision. A stale branch may never overwrite a newer snapshot.
3. Serialize package-manager mutations per environment to avoid dpkg/apt lock races.
4. Fence installer requests by Task Run fencing value and reject requests from stale/reclaimed containers.
5. Only advance the durable environment revision after the live Task installation succeeds and clean-builder materialization succeeds.
6. If the live Task installation succeeds but clean-builder materialization fails, the current Task may continue with its locally installed dependency, but the Worker must report environment persistence failure before allowing a later Task to assume inheritance.
7. A later Task must never silently fall back to the base image when a newer durable environment revision is expected.
8. Advancing the environment revision marks older non-agent verification evidence for that resource and subject stale; completion cannot reuse evidence bound to the previous environment identity.
9. Environment cleanup is owner-Worker fenced, analogous to workspace cleanup, and removes orphaned derived containers/images by Team Skill Hub labels after crashes.
10. Derived environment revisions have per-WorkItem quotas and bounded disk usage; Worker GC must handle abandoned revisions safely.
11. Package install retries and package count/time limits prevent infinite environment-repair loops.

## 18. Current Code Areas Affected by Future Implementation

Expected implementation touch points include:

- `src/expert-platform/agent-container-executor.ts`
  - rootfs mode;
  - installer socket mount;
  - minimal capability set;
  - environment image selection.

- `src/expert-platform/docker-agent-executor.ts`
  - current environment revision lookup;
  - container/environment labels;
  - installer lifecycle and environment events;
  - agent/review environment inheritance.

- `src/expert-platform/verification-runner.ts`
  - run from current environment revision;
  - writable rootfs if required;
  - environment-specific identity;
  - environment-failure retry integration while preserving `network=none`.

- `src/expert-platform/worker-daemon.ts`
  - per-run Worker-local installer broker endpoint/capability;
  - clean-builder environment materialization;
  - environment cleanup and crash GC;
  - owner identity/fencing/revision checks.

- `src/expert-platform/work-orchestration-store.ts`
  - durable environment state/revision and compare-and-swap advancement;
  - WorkItem/resource ownership and environment write lease;
  - environment-bound evidence staleness;
  - terminal cleanup records.

- `src/expert-platform/task-store.ts` / gRPC transport
  - environment revision carried in Task claims;
  - stale revision/fencing validation if required.

- `src/expert-platform/work-dag-expert-adapters.ts`
  - reuse workspace owner affinity;
  - propagate expected environment identity to new Tasks;
  - environment-repair retry path for deterministic Verification.

## 19. Required Tests

At minimum:

1. Agent installs a package and continues in the same running container.
2. Environment materialization does not stop, pause, or restart the Agent.
3. Next Task on the same workspace starts from the new environment revision.
4. Review inherits Agent-installed packages and may install another package while workspace remains read-only.
5. Rework Agent inherits packages installed during Review.
6. Git metadata remains read-only for Agent and Review after rootfs becomes writable.
7. Package installer cannot execute arbitrary shell or root commands.
8. Stale Task, Run, or fencing identity cannot install packages.
9. Minimal capability set supports representative apt/dpkg installs without privileged mode.
10. The normal non-root Agent process has no effective Linux capabilities and cannot gain privilege through installed setuid or file-capability programs while no-new-privileges is active.
11. A running auto-remove Task container keeps the same PID after install; the derived revision is built from a clean builder and contains the installed dependency without copying arbitrary Task rootfs state.
12. Workspace, auth/config mounts, MCP credentials, runtime state, Task runtime environment variables, and arbitrary Task rootfs secret files do not enter environment snapshots.
13. Verification continues to run with workspace read-only and network none.
14. Verification environment failure can trigger environment repair and retry without losing the workspace.
15. Environment revisions are pinned to the workspace owner Worker.
16. A later Task refuses to run if the expected environment revision is unavailable.
17. A mutable image tag change cannot alter an existing environment lineage; later Tasks use the recorded base/current digest.
18. A per-run installer endpoint cannot be reused or spoofed by another container sharing the same Worker UID.
19. Two concurrent or stale environment writers cannot lose or overwrite each other's durable revision; stale compare-and-swap is rejected.
20. Advancing the environment revision stales older verification evidence for the same resource and subject, and completion requires verification against the latest environment.
21. Review can compile using writable build scratch while the canonical workspace remains read-only.
22. WorkItem terminal cleanup removes all mutable environment revisions.
23. Worker startup and periodic GC safely remove abandoned labeled environment resources without deleting active revisions.
24. A new WorkItem does not inherit the previous WorkItem's mutable environment.
25. Installer requests cannot add or replace package repositories, install local/URL packages, or alter repository trust keys.

## 20. Acceptance Criteria

The feature is complete when a WorkItem can execute this sequence without manual intervention:

```text
Agent
  -> build
  -> detects missing package
  -> installs package
  -> continues in same Task
  -> succeeds

Verification
  -> inherits package

Review
  -> runs additional build/static analysis
  -> installs another missing package
  -> continues in same Review
  -> requests rework

Rework Agent
  -> inherits both packages
  -> fixes source

Verification + Review
  -> succeed

Publication
  -> Worker commits/pushes/creates MR

WorkItem terminal
  -> workspace/environment cleanup
```

At no point may the Expert receive an unrestricted root shell, write `.git`, push directly, or rely on mutable state from a different WorkItem.

## 21. Superpowers Review Results

This design was reviewed against the current implementation in `agent-container-executor.ts`, `docker-agent-executor.ts`, `verification-runner.ts`, `worker-daemon.ts`, `task-store.ts`, `work-orchestration-store.ts`, and `work-dag-expert-adapters.ts`.

The review found and this revision addresses the following Critical/Important design gaps:

1. **Critical — live-container persistence leaks Task secrets.** A real container/image archive test proved that runtime `--env` secrets survive `docker commit`; further review showed that exporting the live writable rootfs could also persist Agent-written secret files. Persistence now uses a separate clean builder created from the current environment image, with no Task mounts or Task runtime environment, and only that builder is export/imported.
2. Current Agent and Verification containers use `docker run --rm`; the live Task therefore installs dependencies immediately, but persistence is decoupled from its lifetime through the clean builder. The Task is never paused, restarted, replaced, committed, or exported.
3. Current Verification is deterministic, uses `network=none`, and is not an LLM Agent. It cannot simply perform online dependency discovery itself, so environment failures require a same-resource repair Agent followed by deterministic retry.
4. Existing workspace ownership already pins later Tasks to `ownerWorkerId`; environment revisions reuse that affinity and fail closed if the Worker-local revision is unavailable.
5. A shared Unix socket authenticated only by Task IDs or the common Worker UID is insufficient. Installer authority is per-run and server-bound.
6. Multiple mutable executions on the same resource could otherwise snapshot from the same base and lose dependencies through last-writer-wins. The implementation uses a single-writer lease plus revision compare-and-swap.
7. Current verification evidence records an `environmentIdentity`, but evidence staleness/completion was principally source-revision based. Environment-revision changes now stale prior non-agent verification evidence.
8. Review may compile while its canonical workspace remains read-only, so it receives explicit writable build scratch rather than writable source.
9. `--cap-drop ALL` prevents package-manager operations such as `chown` even for a root `docker exec`. Integration testing established the minimum v1 capability set needed by apt/dpkg without `--privileged`; the normal non-root Agent still has no effective capabilities. Separate integration testing also proved Docker `no-new-privileges` causes apt/gpgv to hang, so NNP remains on Agent containers but is omitted only from the credential-free, mount-free clean builder.
10. WorkItem terminal cleanup now covers derived environment images independently from source workspace retention. A retained source workspace does not retain its mutable WorkItem environment.
11. Derived images carry workspace/WorkItem/owner/revision/time labels. Owner-Worker GC removes only old labeled images whose workspace directory no longer exists, while normal Hub cleanup remains authoritative.

The implementation must continue to fail closed on unsupported base-image execution metadata rather than silently importing an image whose runtime semantics cannot be reconstructed safely.
