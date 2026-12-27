# SSH 目标机执行器实施计划与常驻容器扩展设计

> 实施时使用 Superpowers executing-plans 逐项推进，按复选框记录进度。本文为第五版实施计划（补充 Worker 命令默认值），所有验收项均待执行。

**目标** 让 GitLab Issue 触发的 WorkItem 在已有 Linux 开发机、交叉编译服务器或测试机完成开发、编译、测试、共享评审、提交和 MR，保留现有临时 Docker 模式。

**架构** Deployment 选择初始环境，Workspace 持久化实际绑定。Hub 负责 DAG、资源租约、证据和 MR，Worker 负责远端进程与文件操作。Agent、验证和发布复用现有业务规则，执行环境适配器处理运行位置与生命周期。

**技术栈** TypeScript、Node.js、SQLite、gRPC、OpenSSH、Git、Linux flock / setsid、node:test。

## 1. 范围与约束

Phase 1 的 SSH 目标机和 Phase 2 的常驻 Docker 容器默认进入已有 `workspacePath`，沿用现场分支或 detached HEAD、工程布局、SDK、构建目录和缓存。每个 WorkItem 绑定一个目标，目标可直连 Hub MCP 与模型服务。允许在 Repo 管理的多仓库工程根目录编译和测试，首期每个任务只对一个目标 Git 仓库生成变更摘要并发布 MR。

**默认行为只约束平台自动化。** 初始化只进入目录、探测状态并记录基线，默认不创建 worktree、不克隆、不切分支、不自动同步或重置工程。无需新增工作区模式开关、Git / Repo 命令黑名单或自动还原流程。Agent 仍可按任务需求和已有权限使用 Git、Repo 工具，包括主动创建 worktree。平台不自动接管或删除这些目录。临时 Docker 保持现有工作区管理方式。

```mermaid
flowchart TD
    A[GitLab Issue] --> B[Hub 规划 DAG 并冻结验证策略]
    B --> C[Workspace 绑定与目标机租约]
    C --> D[Worker 分发任务]
    D --> E[Agent 与共享 Reviewer]
    D --> F[构建与验证]
    D --> G[Git 发布与清理]
    E --> H[ExecutionBackend]
    F --> H
    G --> H
    H --> I[现有临时 Docker]
    H --> J[远端工作区与进程管理]
    J --> K[SSH 传输]
    J -.-> L[Phase 2 常驻容器]
```

Phase 2 再实现 `existing-container` 与可选反向隧道。只预留传输接口，首期不开放未实现的环境选项。现有 Docker 任务、默认模板、权限模型和镜像证据仍须通过回归。

## 2. 执行契约

### 2.1 配置归属与工作区绑定

以下为建议新增的类型。配置、绑定和租约分别表示初始选择、实际位置和临时占用。

```ts
type ExpertExecutionEnvironmentConfig =
  | { kind: "ephemeral-docker" }
  | { kind: "ssh-target"; targetRef: string };

type WorkspaceExecutionBinding = {
  workspaceKey: string;
  ownerWorkerId: string;
} & (
  | { kind: "ephemeral-docker" }
  | { kind: "ssh-target"; targetRef: string; targetConfigRevision: string }
);

interface ExecutionTargetLease {
  targetRef: string;
  workItemId: string;
  workerId: string;
  fencing: number;
  leaseUntil: number;
}
```

| 数据 | 来源与约束 |
|---|---|
| 初始环境 | Hub Deployment 的 `executor.environment` 可选，省略时采用 Docker。SSH 仅允许 `targetRef`，格式为 `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$` |
| 目标机配置 | Worker 读取 `EXPERT_SSH_TARGETS_FILE`，建议路径 `/etc/team-skill-hub-worker/ssh-targets.json`。管理端只展示名称、可用状态、阶段摘要和版本 |
| 目标机身份 | Phase 1 要求 Hub 内 targetRef 唯一归属一个 Worker。同名冲突暂停派发，禁止同一物理资源通过多个别名绕开独占 |
| 规划快照 | 创建 DAG 前冻结目标、Worker、配置版本、有效验证策略及其版本。排队期间调整 Deployment 不改变已规划任务 |
| 工作区绑定 | 首次分配时按规划快照原子写入 `work_workspaces`，与 workspaceKey、ownerWorkerId 保持一致。后续节点、重试、Review、发布和清理均读取该绑定 |
| 共享 Reviewer | SSH 共享评审固定使用 Claude CLI。Reviewer Deployment 提供专家、Claude 模型、凭据、MCP 和只读 runtimeProfile，继承原仓库、工作区绑定与 ownerWorkerId。部署默认环境可以是 Docker，实际评审在原 SSH 工作区运行 |
| 历史兼容 | 迁移前的旧 Docker 记录按原路径处理。新 SSH 记录缺失绑定、解析失败或版本失配时停止执行，严禁猜测本地路径 |

Worker 目标配置保留 host、port、user、privateKeyPath、knownHostsPath 等连接参数，工程只需指定绝对路径 `workspacePath`。可选 `repositoryPath` 为目标 Git 仓库相对工程根的路径，默认 `.`。单 Git 仓库可省略；Repo 根目录本身无 Git 仓库时用此字段定位子项目。按需配置 buildDir、tmpDir、sharedCacheDir、envSetupCommand、cliPaths、commands、allowRoot。路径纳入已有配置版本，管理端仍只选择 targetRef。示例为 Worker 配置中的工程部分。

```json
{
  "workspacePath": "/data/workspace/a2000",
  "repositoryPath": "middleware/ota",
  "buildDir": "/data/workspace/a2000/build",
  "envSetupCommand": "source ./envsetup.sh"
}
```

Agent 与构建命令默认从工程根目录启动，Git 摘要、Review 和发布针对解析后的目标仓库。配置使用 source 时通过 Bash 在同一执行环境加载初始化脚本。显式验证命令仍须具备目标机的受信执行权限。

**共享评审调度** 保留 Worker 单一 supportedBackend 和现有 runtimeProfile 匹配规则。启用 SSH 共享评审的工作流由同一个 Claude Worker 承担开发和评审，必须支持开发及只读评审两个 profile。规划时检查后端、profile、目标机 Claude CLI 和凭据可用性，派发前复核。配置不匹配时直接 blocked 并显示具体缺项，避免长期 queued。首期不增加跨后端领取或额外 Worker；其他未启用该评审路径的执行配置保持原有行为。

### 2.2 能力同步与验证策略

1. Worker 注册、启动及配置变化时全量同步目标能力，删除已撤销目标。心跳提供新鲜度，Claim 仅用于路由与校对。Hub 区分 Worker 离线、目标不可达、配置冲突和能力未同步。
2. 持久化每个目标的 ownerWorkerId、targetRef、targetConfigRevision、CLI 集合、探测状态、更新时间及验证阶段 `{ id, evidenceType, timeoutMs, method?: { framework: string } }`。不上传 SSH 凭据或 Worker 命令原文。版本覆盖目标身份、路径、工具链或 SDK 声明版本、初始化配置和命令变化。外部 SDK 更新须同步变更版本。
3. 显式非空 `repository.verificationPolicy.required` 整体优先。未配置时按 `commands.build / unitTest / integrationTest` 映射为 `build / unit_test / integration_test`，生成 DAG 节点和 obligation。Hub 自动生成的 `target_command` 使用 `argv: []`，Worker 按冻结版本和步骤 id 解析。普通 `command` 必须有非空 argv。外部 API 仅接收显式普通命令，内部步骤不得被伪造成外部输入。
4. 缺少能力、必要阶段、已授权目标或版本不一致时进入可诊断的 blocked 状态。同步恢复后重试规划。已执行任务遇到新版本时须恢复原配置，或显式重新规划并使受影响证据失效。禁止静默省略验证。
5. SSH 验证保留 `environmentIdentity = ssh-target:<targetRef>`，另绑定 workspaceKey、targetConfigRevision、contentRevision、verificationPolicyRevision 和 stepId。Hub 在接收、复用、Review 与发布前逐项核对，不填 Docker 的 environmentRevision、environmentImageRef、environmentImageDigest。Docker 继续校验完整镜像绑定。

6. **验证方法** Worker 复用 normalizeVerificationPolicy 对实际命令的判断。直接调用 ctest 或 ctest.exe 时识别为 `method: { framework: "ctest" }`；通过 shell 或脚本封装时由受信配置显式声明，不能从脚本文本猜测。将 method 纳入配置版本、能力摘要、规划快照、执行契约与证据匹配。Hub 生成空 argv 的 target_command 时保留 method，使用 selectVerificationPolicySteps 匹配。明确要求 CTest 而缺少匹配方法时返回 `VERIFICATION_METHOD_NOT_CONFIGURED`，不能降级为任意 unit_test。

#### Worker 自定义命令的默认配置规则

`commands` 可选，按需声明阶段。每个已声明阶段只必填 `argv`。下面是可合并到 2.1 节目标配置中的最简片段，连接参数和 `workspacePath` 沿用目标配置。

```json
{
  "commands": {
    "build": {
      "argv": ["bash", "./build.sh"]
    }
  }
}
```

Worker 在加载配置时按下表补全字段。编译和单测沿用现有 cmake-ctest 模板超时，集成测试默认 30 分钟。

| 配置键 | 自动生成的 id | 自动生成的 evidenceType | 默认 timeoutMs |
|---|---|---|---:|
| commands.build | build | build | 600000（10 分钟） |
| commands.unitTest | unit-test | unit_test | 900000（15 分钟） |
| commands.integrationTest | integration-test | integration_test | 1800000（30 分钟） |

- `argv` 为 1–64 个非空字符串，每项最多 2000 个字符。按参数数组执行，脚本可显式使用 Bash。空数组仅供 Hub 内部 target_command 占位，Worker 配置不接受空数组。
- `timeoutMs` 可按阶段覆盖，必须为 100–3600000 毫秒的整数。只有省略时才使用默认值。非法值、未知阶段或缺少 argv 时报告具体配置路径，不能静默忽略或回退。
- `method` 可选，沿用本节第 6 条。未声明且无法识别时保持未指定。id 和 evidenceType 由阶段名确定，用户无需填写。默认值补全后再校验、计算版本和上报摘要，显式填写相同默认值不引起配置版本变化。
- 各阶段默认在 `workspacePath` 执行，配置 envSetupCommand 时先加载环境，再从工程根目录执行 argv。repositoryPath 只定位目标 Git 仓库，不改变构建或测试的默认目录。
- 未配置 Hub 显式策略时，仅继承实际声明的阶段，按编译、单测、集成测试顺序规划。仅配置 build 可通过配置校验；若任务还要求单测且无对应步骤，返回 `VERIFICATION_CAPABILITY_NOT_CONFIGURED`，在 blocked 原因中写明缺少 unit_test 及对应配置键 commands.unitTest。不得把编译成功当作测试通过。Hub 显式策略仍整体优先，不与 Worker 默认步骤拼接。

以下片段展示如何覆盖编译超时，并为实际运行 CTest 的包装脚本声明验证方法。

```json
{
  "commands": {
    "build": { "argv": ["bash", "./build.sh"], "timeoutMs": 1200000 },
    "unitTest": { "argv": ["bash", "./test.sh", "unit"], "method": { "framework": "ctest" } },
    "integrationTest": { "argv": ["bash", "./test.sh", "integration"] }
  }
}
```

### 2.3 目标机租约、进程锁与恢复

Hub 在数据库事务内完成候选筛选、租约获取和任务领取。先按 Worker、目标、版本、租约及任务约束过滤，再排序取首条，覆盖两条 claim 查询。相同 WorkItem 的后续节点可复用租约，同一工作区的远端操作仍须串行。不同目标可并行。发布和清理队列也须经过同一资源检查。

| 状态 | 租约与远端动作 | 工作区 |
|---|---|---|
| 开发、验证、自动 Review、发布 | 按心跳续租，远端每次操作在目标级 flock 内运行 | 复用 |
| 等待用户或人工审批 | 确认无活跃操作后释放，恢复时重新获取并校验绑定、内容和缓存 | 保留 |
| 失败或取消 | 确认进程停止后释放，无法确认则隔离目标 | 按保留策略处理 |
| 成功 | 清理完成后释放，延迟清理须重新获租约 | 保留工程，只清理平台临时资源 |
| Worker 失联或过期 | 转恢复检查，禁止直接改派。确认旧进程和文件锁状态后再开放 | 保留待核对 |

- 目标租约使用独立的单调递增 fencing，保留已有 task、publication 和 cleanup 各自的 fencing。每次变更和完成回执均校验两层令牌，旧持有者不能续租、提交或清理。释放后仍保留最大代次。
- 远端用固定锁文件 `<平台状态目录>/locks/<targetRef>.lock`（工程外，跨运行共用）。由包装进程持锁直到该操作结束。在锁内核对目标代次、runId、workspaceKey、PGID 和进程启动标识。多个 SSH 会话之间由 Hub 租约衔接，不能依赖一次独立 flock 命令跨会话存活。
- 恢复时核对远端运行记录和进程身份。锁冲突、断网或无法证明进程归属时暂停目标并显示原因。清理、取消和重试都必须幂等。保留目录本身不占用租约。

#### 操作续租协议

新增 gRPC `RenewOperationLease`，覆盖 task、publication（prepare、push、reconcile）和 workspace_cleanup。保留普通任务 RenewLease 兼容入口，共用校验逻辑。SSH 操作从领取响应取得两层代次及各自有效期。动态租约数据随领取下发，不能从冻结的发布快照恢复旧令牌。

- 续租和完成请求携带认证 Worker 身份、operationKind、operationId、operationFencing、targetRef 和 targetFencing。Hub 从数据库核对对应 WorkItem、Workspace、持有者及运行状态。以服务端时间在同一事务内检查两层租约均未过期，续租时同时延长两层有效期，任一失败则回滚。完成时同样拒绝已过期但尚未被重新领取的操作。
- Worker 在较短租期的三分之一处续租，默认 30 秒租期时约每 10 秒续一次。操作执行期间独立调度续租，节点间由目标持有者维持目标心跳。丢失响应时仅在有效期内重试；失去租约后停止新副作用，进入恢复检查。已发出的 push 进入只读核对，过期清理不得继续删除。
- 保持原 Docker 路径兼容。旧 Worker 不得领取要求双层租约的 SSH 操作。

### 2.4 远端工作区、执行和安全边界

- `ExecutionBackend` 负责预检、准备或复用工作区、执行、取消、采集摘要和清理。`RemoteCommandTransport` 提供支持 cwd、argv、环境、stdin、流式输出、超时和 AbortSignal 的 exec，以及 writeSecretFile、removeFile。参数由固定包装程序解析，禁止把任务文本拼入 shell。SSH 使用 BatchMode=yes、StrictHostKeyChecking=yes、指定 UserKnownHostsFile、ServerAliveInterval=15、ServerAliveCountMax=3。
- **远端文件操作** ExecutionBackend 同时提供 collectChangeSummary、preparePublication、pushPublication、cleanupWorkspace。SSH 适配器在目标机执行真实路径与文件类型检查、文件内容和权限读取、摘要采集、临时 hooks 目录及 askpass 文件的创建与销毁。Git 命令与文件操作使用同一绑定和锁。Worker 本地只读取本地配置与获授权的凭据来源，禁止把远端 workspacePath 或远端凭据路径传给本地 fs。保持摘要排序、字节、模式、路径限制和 contentRevision 算法与本地实现一致，通过相同测试数据逐项比对。
- 预检连通性、专用账号、Git、flock、setsid、所需 CLI、Hub MCP 和模型服务可达性、目标仓库身份及授权发布远端、工作区写权限及路径边界。默认拒绝 root，仅 Worker 显式 allowRoot 才能例外。使用专用服务账号，限制其可访问仓库和共享目录。已有工程目录与独立 HOME 无法隔离同 UID 的其他资源，首期仅接入受信项目；需要强制只读时使用只读挂载或独立隔离快照，条件不满足时阻塞该类任务。
- 在目标锁内解析 workspacePath 与目标仓库真实路径，确认子项目位于工程内并匹配 Deployment。以实际路径和仓库身份复核绑定，workspaceKey 仅作逻辑标识，不拼接成源码目录。目录不存在时报告配置错误，不自动另建工程。
- 每次操作创建独立 HOME、临时目录和凭据目录，目录权限 0700、文件 0600。SSH 私钥留在 Worker。模型与 MCP 凭据、executionToken 经 stdin 写入，避免进入 argv、日志、活动摘要和 Git 配置。正常退出用 trap 清除，异常退出由恢复流程按归属补清。SSH 跳过 Docker 专用的 skillhub-install-package。
- 使用 setsid 启动独立进程组。超时或取消时经第二条有超时限制的连接核对运行记录，向匹配的进程组发送 TERM，宽限期后仍存活才发 KILL，再检查锁和进程。不得按过期 pidfile 直接杀进程。断连时保留恢复记录，不能以本地 SSH 退出判定远端成功停止。
- 本次 SSH 共享评审链路复用 buildClaudeArgs、流式 activity、卡片交接及 MCP 回调。加载 Worker 受信 envSetupCommand，执行前确认 cwd 为 SKILLHUB_WORKSPACE。向 Agent 提供可用阶段与目录说明，正式验证仍由 Worker 执行并采集退出码和证据。

#### 记录现有检出基线

1. 在目标锁内读取目标仓库当前 HEAD 的完整 SHA、当前分支或 detached 状态、索引和初始变更摘要。默认直接用该 SHA 作为 baseCommit，无需 fetch。若任务明确指定不同提交，报告差异并由任务明确选择如何准备，不自动替换现场代码。MR 目标分支沿用仓库发布配置。
2. 沿用 FreezeWorkspaceBase RPC 和双层租约校验，按 workspaceKey、owner、仓库身份和 runId 原子记录首次基线及初始摘要。相同请求幂等返回，冲突返回 `WORKSPACE_BASE_CONFLICT`。若响应丢失，先读回已保存记录。workspace.ready、assignWorkspaceOwner 和后续回报只能核对，不能覆盖基线。
3. 已有未提交修改不妨碍进入、分析或构建。重试、人工等待后恢复或后续任务进入同目录时重新核对现场。已有修改、外部修改或任务主动切换分支导致发布范围不明确时，暂停自动发布并列出差异，不把整棵目录的变更默认归给本次任务。已验证内容或基线改变时，重新采集摘要并验证、评审；明确更换基线时用新尝试记录，仍可复用原目录。

#### Claude 会话恢复与隔离

- ClaimTaskResponse 传递 task-store 中本次 run 对应的 sessionGeneration 与 runtimeSessionId。受管会话目录按 `workspaceKey / role / taskId / sessionGeneration` 分区，位于源码树、临时 HOME 和共享缓存之外。角色由 Hub 确定，开发与共享评审使用不同目录和会话标识。
- 每次运行使用新 HOME 和独立 Claude 配置目录。仅在同一任务获准续跑、当前代次及会话 ID 均匹配时恢复该会话必需的文件，复用 buildClaudeArgs 的 resumeId。持久化采用文件白名单、目录 0700、文件 0600；排除认证配置、MCP 配置、临时令牌和无关历史。会话内容按敏感数据管理，无法安全保存时明确阻塞。
- 结束前在有效租约内将会话文件原子保存到本次 run 独立的检查点，完成回执带上会话 ID 和检查点引用，Hub 只在接受该代次成功回执时关联检查点。恢复仅使用已确认引用，旧回执和失败尝试不得覆盖已确认状态。重启后检查点缺失或不一致时报错，禁止静默新开会话冒充恢复。
- 沿用现有会话轮换策略。新代次从 Hub 授权的重建上下文开始，禁用旧 resumeId。Reviewer 即便与开发共用 Claude Worker，也只接收授权的评审上下文。运行级清理保留已确认检查点；任务终态且不再允许续跑时清除会话数据，即使保留源码也执行。

#### 构建目录

| 环境变量 | SSH / 常驻容器 | 临时 Docker 兼容 |
|---|---|---|
| SKILLHUB_WORKSPACE | 已有工程根 workspacePath | /workspace |
| SKILLHUB_REPOSITORY | 工程根下目标 Git 仓库，默认同工程根 | /workspace |
| SKILLHUB_BUILD_DIR | 复用现有 buildDir；未配置时沿用工程脚本默认值，内置 CMake 模板默认使用工程下 build | /tmp/build |
| SKILLHUB_TMP_DIR | 工程外平台临时目录（可配置 tmpDir）下按 workspaceKey 和 runId 隔离 | /tmp |
| SKILLHUB_SHARED_CACHE_DIR | 可选，按工具链与项目划分 ccache、Yocto DL_DIR、SSTATE_DIR | 未配置时省略 |

SSH 与常驻容器优先复用工程自己的构建和测试脚本，沿用原有 CMake 构建树、Yocto TMPDIR 及共享缓存。模板使用环境变量，配置命令按目标环境实际路径执行。临时 Docker 继续沿用现有验证容器与可写副本策略。

```bash
# 以工程根为 CMake 源目录的可选示例，前两行用于构建，第三行用于测试
cmake -S "$SKILLHUB_WORKSPACE" -B "$SKILLHUB_BUILD_DIR" -G Ninja -DCMAKE_BUILD_TYPE=Debug
cmake --build "$SKILLHUB_BUILD_DIR" --parallel 2
ctest --test-dir "$SKILLHUB_BUILD_DIR" --output-on-failure --no-tests=error
```

### 2.5 Review、发布和清理

1. **只读检查** 在同一受控操作内采集前后两份 WorkspaceChangeSummary，补充 HEAD、索引树、已跟踪变更及未跟踪文件内容摘要。允许已有未提交变更。即使文件名和 status 相同，内容改变也应返回 `READ_ONLY_WORKSPACE_MODIFIED`，使旧验证失效并阻止发布。检查失败同样阻塞。区分已有构建产物和拟交付源码，避免把编译输出纳入发布。
2. **准备发布** 复用 git-publication-executor 的批准摘要、baseCommit、分支保护、远端授权和幂等检查。针对已有工程，以临时 `GIT_INDEX_FILE` 从 baseCommit 建树，只加入本次已审批且归属明确的变更，用 commit-tree 生成发布提交，校验提交内容与审核范围一致。推送使用批准的 SHA 和远端 ref。适配原有本地分支检查，不依赖当前分支指向发布提交，也不要求发布后工作目录干净。平台发布不改用户索引、HEAD 或当前分支，不自动撤销源码修改。临时 Docker 维持原逻辑。
3. **推送与 MR** 重新核对远端地址和已批准 SHA，只按指定 SHA 与目标 ref 推送。使用明确授权的专用凭据，沿用 publication 与 repository 的 credentialRef 优先级，禁止隐式使用个人凭据、强推或删除分支。回执丢失先查询远端，相同 SHA 返回 already_pushed，冲突停止。Hub 按已有发布记录去重创建 MR。
4. **清理** 两处 Publication 快照与 Cleanup Claim 均读取持久化绑定。按目标环境真实路径、owner、版本和租约核对归属。SSH 和常驻容器的清理只处理平台登记的临时资源，任何 removeWorkspace 取值均不得删除、还原或清空已有工程、子仓库、构建目录、缓存或用户文件。临时 Docker 继续按原策略清理。

#### Push 结果核对与回执恢复

扩展 `PublicationOperationLease.operation` 为 `prepare | push | reconcile`。Worker 分开处理 Git 执行和完成回执。成功回执发送失败时，按原操作与代次重试同一回执或查询 Hub 状态，禁止把回执传输异常改报为 Git 失败。Hub 已记录成功时只返回已确认状态，不重复改变状态或创建 MR。

1. 对 push 超时、连接中断或租约过期产生的 `PUBLICATION_PUSH_OUTCOME_UNKNOWN`，以及取消期间的 `WORK_CANCELLED_OUTCOME_UNKNOWN`，允许原绑定 Worker 从 blocked 状态领取只读 reconcile。只接受这两种原因。核对自身超时后可重新领取核对操作，禁止直接重推。
2. 新租约下按冻结的 repository、授权远端、完整目标 ref 和 commitSha 查询远端。Hub 校验双层租约后在同一事务内应用 `reconcilePushOutcome` 的状态转换。该方法现有事务入口应与内部更新逻辑拆开，避免嵌套事务。
3. 远端 SHA 相同则记为 pushed，活动任务继续幂等建 MR。确认分支不存在且旧操作已停止时，活动任务回到 approved，已取消任务转 cancelled。已取消任务即便确认推送成功也只记录事实，不建 MR、不重推。
4. SHA 冲突时保留 blocked 并提示人工处理。远端不可达时保持结果未知，按退避策略重查，达到重试上限后提示人工核对。结果未明时保留核对所需绑定与记录，禁止强推。

#### 取消与对账的并发顺序

`cancelForWork` 在更新普通 blocked 记录前先识别未知结果。取消意图必须持久化，不能依赖仍在运行的 DAG 节点。首次取消在事务中设置取消标志、使在途操作代次失效并保留待核对记录。以 publicationId 串行处理取消与对账，完成时重读取消标志。已确认取消后禁止领取新 push 或创建 MR，已发往外部的请求只核对结果。

| 取消时状态 | 处理与恢复 |
|---|---|
| preparing、prepared、approved、已知未推送的普通 blocked | 取消，撤销未执行操作 |
| pushing 或 blocked / PUBLICATION_PUSH_OUTCOME_UNKNOWN | 保留 blocked，标记 WORK_CANCELLED_OUTCOME_UNKNOWN，加入 outcomeUnknownPublicationIds，允许只读核对 |
| 第一次取消发生在 reconcile 运行中 | 使旧核对租约失效，拒绝旧回执，待旧操作停止后重新领取只读核对 |
| 已标记 WORK_CANCELLED_OUTCOME_UNKNOWN 后再次取消 | 幂等返回已有结果，保留核对资格，不重复递增代次或打断新的合法核对 |
| 已确认 pushed | 保留远端事实，取消后续未执行的 MR 创建，不回退重推 |

只读核对可在 WorkItem 已取消后独立运行。远端同 SHA 则记录 pushed，WorkItem 维持取消；确认不存在且旧操作已停止则记 cancelled。冲突或持续未知时保留取消意图和核对记录。核对完成或明确人工接管前保留核对所需的绑定与发布记录，不阻塞单次运行的密钥回收。核对结束后重新检查终态清理条件。

#### 保留工作区与异常清理

| 清理范围 | 存储与幂等键 | 触发及边界 |
|---|---|---|
| Workspace | 保留 work_workspace_cleanup_requests 的 workspace_id 主键，原 Docker 记录无需转换 | 已有工程统一下发 removeWorkspace=false，独立于 environmentRevision。确认无活跃运行或待核对依赖后，仅回收平台会话、临时索引等受管资源。保留源码和构建现场 |
| Run | 幂等新增 work_run_cleanup_requests，主键 (workspace_id, run_id)，按 owner_worker_id、status、lease_until 建领取索引 | 每次运行单独登记和回收，不依赖 WorkItem 终态。只移除该运行的凭据、HOME、临时目录及未关联检查点，不触碰其他运行、已确认会话、源码和共享缓存 |

Run 表保存绑定引用、受管目录标识、状态、操作代次、租期与错误码。任务使用 runId，发布与核对等无 task runId 的操作使用带类型、操作 ID 和代次的唯一运行标识。先登记 active，再写秘密；正常退出完成清扫后记 succeeded，异常退出确认进程停止后转 pending。领取按 pending 或租约到期的 running 处理，失败退避重试。重复登记只认同一运行，保留已完成标记供去重。

复用 cleanup RPC，新增 scope、runId 与操作标识，续租与完成按 scope 和完整主键校验双层代次。旧消息默认 workspace，旧 Worker 不领取 run 清理。运行清理只在确认原操作结束后领取。终态工作区清理尚未满足条件时跳过该候选，保证运行清理和 reconcile 可以先行。

在首次写入远端秘密前持久化最小恢复记录（目标、配置版本、workspaceKey、runId、代次与受管临时目录标识），不记录秘密。若在 workspace.ready 或路径回报前失联，Worker 重启及恢复连接时扫描未完成记录，重新获租、确认旧进程停止并校验归属后补清。无法确认时隔离目标并保留记录，不能依赖尚未生成的 workspace.path 或正常退出 trap。

## 3. 分阶段实施清单

下表文件默认相对 `src/expert-platform/`，以 `src/` 或 `tests/` 开头的路径相对仓库根目录。每阶段先运行新增测试，确认因预期行为缺失而失败，再完成实现并重跑同组测试，记录结果后进入下一阶段。

### Phase 1.0 绑定、能力与调度

- [x] 在 `tests/expert-platform-ssh-target-config.test.ts`、`tests/expert-platform-ssh-target-routing.test.ts` 和 `tests/expert-platform-ssh-target-closure.test.ts` 覆盖旧记录迁移、目标冲突、首次规划先于 Claim、配置漂移、队首阻塞、并发领取和租约过期。
- [x] 在 `worker-runtime-config.ts` 归一化 commands，并在 `tests/expert-platform-ssh-target-config.test.ts` 覆盖仅填 argv、三阶段默认值、显式覆盖、非法参数、配置版本稳定性与必需步骤缺失。
- [x] 修改 `expert-store.ts`、`src/server.ts`、`src/expert-admin-ui.ts`、`worker-runtime-config.ts`。管理端提供 Docker 默认选项、SSH 目标选择器、能力预览与阻塞原因。保存时校验目标授权和配置。
- [x] 修改 `persistent-worker-registry.ts`、`worker-registry.ts`、`proto/expert-worker.proto`、`grpc-transport.ts`、`remote-worker.ts`。幂等新增 target_capabilities_json，增加经 Worker 身份认证的全量同步。ClaimTaskRequest 新增 supported_target_refs=7、supported_targets_json=8，旧 Worker 仅可接 Docker。
- [x] 在 `work-orchestration-store.ts` 持久化 workspace 绑定与规划快照，新增 `execution-target-lease.ts` 管理租约。在 `task-store.ts` 两条候选查询内完成过滤并原子获租。独立任务缺少 workItemId 时首期拒绝 SSH 并明确提示适用范围。
- [x] 在 `proto/expert-worker.proto`、`grpc-transport.ts`、`remote-worker.ts`、`worker-daemon.ts` 和对应 Store 增加双层领取、RenewOperationLease 与完成校验。在 `tests/expert-platform-ssh-target-grpc.test.ts` 验证过期回执、旧代次及原子回滚。
- [x] 修改 `verification-policy.ts`、`work-dag-policy-context.ts`、`work-dag-expert-adapters.ts`，统一归一化并冻结有效步骤和 method。验证缺失能力时不会产生可直接发布的 DAG。
- [x] 在 `work-orchestration-store.ts` 和 gRPC 服务实现 FreezeWorkspaceBase、首次写入与后续只读校验，更新 ClaimTaskResponse 和 workspace.ready。在 `tests/expert-platform-ssh-target-grpc.test.ts` 与真实验收中验证重复提交、冲突与冻结。

### Phase 1.1 SSH 传输与远端生命周期

- [x] 新增 `tests/expert-platform-ssh-target-executor.test.ts`，覆盖严格主机校验、root、路径逃逸、仓库不匹配、已有 Git 目录和 Repo 子项目复用、取消、失联和过期 PGID。
- [x] 新增 `execution-backend.ts`、`remote-command-transport.ts`、`ssh-target-executor.ts`，按 2.3–2.4 默认进入 workspacePath 并记录当前 HEAD，实现锁内操作、远端运行记录、凭据管理和恢复检查。实现远端文件操作、写秘密前登记与重启补清。
- [x] 在 `worker-daemon.ts` 按绑定分发操作，保留 `docker-agent-executor.ts` 原路径。验证 SSH 任务不会走本地目录操作。

### Phase 1.2 Agent、验证与证据

- [x] 在 `tests/verification-policy.test.ts`、`tests/expert-platform-ssh-target-workflow.test.ts` 和 SSH 执行器测试覆盖两种步骤、CTest 直接调用与脚本显式声明、方法缺失、模板、已有构建树复用、过期证据和普通 Docker 回归。
- [x] 在 `worker-daemon.ts`、`ssh-target-executor.ts`、`ssh-verification-adapter.ts` 按 2.4 注入目录与 CLI 参数，经 stdin `0600` 隔离文件注入模型密钥与 MCP 配置并在退出时清扫。
- [x] 在 `verification-policy.ts`、`task-store.ts`、`grpc-transport.ts`、`work-dag-expert-adapters.ts`、`work-dag-output-contracts.ts` 和 `work-orchestration-store.ts` 透传并验证 SSH 证据。无镜像 revision 的分支同样核对 `ssh-target:<targetRef>` 绑定。
- [x] 在 `task-store.ts`、`grpc-transport.ts`、`remote-worker.ts`、`ssh-target-executor.ts` 与 `worker-daemon.ts` 透传 `sessionGeneration`/`sessionRole`，实现白名单文件原子保存（`0700`/`0600`，排除凭据/配置/符号链接）、恢复校验（`SSH_SESSION_CHECKPOINT_MISSING`/`SSH_SESSION_CHECKPOINT_MISMATCH`）及开发/评审角色隔离（T23/T24 已通过单测）。
- [x] 在 `worker-daemon.ts` 将 SSH 远端 Claude 开发与只读评审切换为 `--output-format stream-json --verbose` 增量流式解析（`JsonlReader` + `StreamResultCollector` + `mapExecutionActivity`），并在真实 GitLab Issue `#60` 上验证实时上报 `model.started`/`tool.activity`/`model.output`/`model.completed`/`model.usage` 与 `runtime_session_id`。

### Phase 1.3 共享 Reviewer

- [x] 在 `tests/expert-platform-ssh-target-workflow.test.ts` 覆盖默认 Docker 的 Claude 共享 Reviewer 继承 SSH、单后端及只读 profile 匹配、已有未提交修改、同名文件内容变化、索引变化和 CLI 缺失。
- [x] 修改 `work-orchestrator.ts` 与 `work-dag-expert-adapters.ts`，按 2.1 校验 Claude 开发与共享评审能力，将模型配置与 Workspace 绑定独立传递。普通 Reviewer 同样服从原绑定。
- [x] 在 `ssh-read-only-guard.ts` 及远端执行层实现前后摘要核对（含 HEAD、`git write-tree` 与文件内容摘要）。验证无改动可以通过，篡改拒绝并阻止进入 Publication。

### Phase 1.4 发布、清理与重启恢复

- [x] 在 `tests/expert-platform-ssh-target-executor.test.ts`、`tests/expert-platform-ssh-target-grpc.test.ts`、`tests/expert-platform-ssh-target-closure.test.ts` 和 `tests/expert-platform-work-publication-store.test.ts` 覆盖重启、重复推送、过期回执及保留工作区用例。
- [x] 新增 `git-command-runner.ts` 与 `SshTargetExecutor` 远端摘要/临时索引提交/推送，确保自动发布不改现场分支、HEAD 和用户索引。修改 `work-orchestrator.ts` 两处 executionSnapshot 构造点与 `work-publication-store.ts`，复用 PublicationOperationClaimResponse.execution_snapshot_json=17。
- [x] 修改 `work-orchestration-store.ts` 的 requestTerminalWorkspaceCleanup、claimWorkspaceCleanup、completeWorkspaceCleanup 及过期校验，联动 `remote-worker.ts`、`proto/expert-worker.proto`、`grpc-transport.ts`、`worker-daemon.ts`。WorkspaceCleanupClaimResponse 新增 execution_environment_json=9，完整传递绑定并校验资源代次。
- [x] 在 `work-publication-store.ts`、`work-orchestrator.ts`、`worker-daemon.ts` 和 gRPC 链路接通只读 reconcile，分离执行错误和回执错误。在 `tests/expert-platform-ssh-target-closure.test.ts` 与 `tests/expert-platform-work-publication-store.test.ts` 覆盖远端相同、缺失、冲突、未知及取消状态。
- [x] 验证 Hub 和 Worker 重启后不依赖内存映射，并验证真实验收中仅产生一次有效提交（`62fd5e2f`）和一个 MR（`!25`）。
- [x] 调整 `work-publication-store.ts` 的 cancelForWork、`work-orchestrator.ts` 终态清理和 MR 派发检查，覆盖超时后取消、核对中取消、重复取消和迟到回执。验证取消后仍可核对且无新推送和 MR。
- [x] 在 `work-orchestration-store.ts` 幂等创建 `work_run_cleanup_requests` 表及索引，更新 cleanup 消息、Worker 恢复扫描和双层续租。测试重复迁移、旧 Docker 消息兼容、同工作区多次运行及延迟清理。

### Phase 1.5 回归与真实验收

- [x] 新增 `tests/expert-platform-ssh-target-integration.test.ts`。在 WSL2 独立测试 sshd 容器（`skillhub-ssh-test-target`）、非 root 测试账号（`builder` UID 1001）、专用 `known_hosts` 和独立 Git 仓库上执行。缺失前置条件记录 skipped，不计通过。
- [x] 在仓库根目录运行构建与回归套件（`npm run build`、`npm run build:worker-runtime` 及 24 组测试套件，含新增 `tests/expert-platform-ssh-target-p0-boundaries.test.ts` 4/4 通过，总计 191 用例：189 通过、0 失败、2 按设计跳过 real-sshd）。
- [x] 用真实独立 GitLab 仓库 `/data/workspace/demo-app`（`http://gitlab/root/skillhub-issue-adapter-test.git`）和独立 CMake/CTest 构建目录 `/var/tmp/team-skill-hub-ssh-test/cmake-build`，配置 `ota-ssh-target-e2e`（留空仓库验证策略）与默认 Docker 共享 Reviewer `auto-reviewer`，先后完成：
  - Issue `#58` → WorkItem `dcba22e5-0d16-495f-90ef-96ebc0d08f2c` → `agent → build → unit-test → auto-reviewer(accepted) → SSH temp-index commit & push → GitLab MR !25 → completed`；
  - Issue `#59`（T28 + P0 边界全量上线）→ WorkItem `334f21bd-8d7c-491f-ad9a-b654d1a3dfc0` → `initialDirtyDigests` 冻结预存 `README.md` 脏修改，MR `!26`（`b0d053fa`）仅包含 `['include/crc32.h', 'src/crc32.c', 'tests/test_crc32.c']`（不含 `README.md`），远端 `README.md` WIP/`HEAD`（`423dcaf4`）/`main`/构建目录完好保留，6/6 `work_run_cleanup_requests` 与 `work_workspace_cleanup_requests`（`remove_workspace=0`）均为 `succeeded`，租约释放且零残留密钥。
  - Issue `#61`（最新代码完整全链路：`stream-json` + 会话检查点 + build + unit-test + shared review + MR）→ WorkItem `41e1740f-dab1-4812-8991-4dbb11dbb5d6` → 开发（`1bea165f-...`，检查点 `0700`/`0600` 落盘且流式上报 `model.started/active/output/tool.activity(11)/completed/usage`）→ `build` → `unit-test` → 共享 Reviewer `auto-reviewer`（独立 `6b3a3c3c-...`，流式上报 `tool.activity(12)`，`accepted`）→ 临时索引 Commit & Push（`7761239d`）→ GitLab MR `!27`（`['include/crc32.h', 'src/crc32.c', 'tests/test_crc32.c']`）→ 7/7 run 清理与 workspace 清理（`remove_workspace=0`）均为 `succeeded`，会话目录与秘密文件均已回收，源码/构建目录/HEAD/分支保留。
- [ ] 逐项执行下表，记录 Issue、WorkItem、workspaceKey、绑定版本、关键事件、验证证据、commit SHA 和 MR 链接。记录中排除秘密和原始凭据。

| 优先级 | 场景 | 通过标准 |
|---|---|---|
| P0 | GitLab Issue 完整链路 | agent → build → unit-test → review → publication → change_request 全部完成。submit_agent_outcome 和 submit_review_result 生效，MR 内容与批准摘要一致 |
| P0 | 共享 Reviewer | 在原 SSH 工作区看到未提交变更，未修改时通过；修改已有文件、暂存区或新增文件时拒绝发布 |
| P0 | 同目标竞争及失败保留 | A 运行时 B 等待且不阻塞 A 的后续节点。A 失败释放租约后 B 复核已有改动，不误发布 A 的修改；A 的延迟清理不误删 B 的文件 |
| P0 | 网络和租约异常 | 构建中断开 SSH，旧进程未确认退出时目标隔离。恢复后过期回执被拒绝、无孤儿进程、无残留凭据 |
| P0 | 重启恢复 | 分别在发布前和清理前重启 Hub、Worker，原绑定可恢复，已有工程即使收到 removeWorkspace=true 也只清理平台临时资源 |
| P0 | 推送回执丢失 | 相同 SHA 幂等恢复，冲突 SHA 阻塞，禁止强推和重复 MR |
| P0 | 缺能力与版本变化 | 离线、配置变化或验证策略变化不导致默认通过、不复用失效证据、不切换至其他机器 |
| P0 | 原 Docker 链路 | 使用原 Deployment 再走一次 GitLab Issue 到 MR，镜像证据、共享 Review、权限和清理行为保持一致 |
| P1 | 并行与等待 | 不同目标可并行。等待人工确认时可释放，恢复前重新校验内容与配置 |
| P1 | 缓存与清理 | 在原目录完成增量编译，保留原构建树、共享缓存和源码改动；平台不执行自动还原 |
| P1 | 显式策略及集成测试 | 显式策略完整覆盖默认步骤，配置 integrationTest 时生成对应节点，失败阻止发布 |

#### 追加验收用例

| 编号 | 优先级 | 场景与通过标准 |
|---|---|---|
| T12 | P0 | Claude 开发与 Claude 共享评审由同一 ownerWorkerId 领取，核对 workspaceKey、targetRef 一致，评审使用只读 profile 与 Reviewer 自身模型配置 |
| T13 | P0 | 分别模拟 Claude CLI 缺失、只读 profile 不支持、后端不匹配，均明确 blocked 并指出缺项，无长期排队或本地回退 |
| T14 | P0 | Push 成功但回执未到 Hub，租约过期后自动领取 reconcile，远端 SHA 相同则继续建 MR，无重复 Push |
| T15 | P0 | Hub 已保存成功回执但响应丢失，重复确认返回已完成，不转失败、不重复建 MR |
| T16 | P0 | 发布故意运行超过 30 秒，双层续租后正常完成。中断心跳时旧回执被拒，结果未知的推送进入核对 |
| T17 | P0 | 清理运行超过 30 秒时可续租。强制过期后，即使尚未重新领取也拒绝旧完成请求，再次领取不误删其他运行目录 |
| T18 | P0 | SSH 失败且 retain 时保留代码并清除秘密。另在写入秘密后、workspace.ready 前中断，重启后通过恢复记录补清 |
| T19 | P1 | Issue 明确要求 CTest，直接调用或脚本显式声明均可匹配。仅普通 unit_test 时明确报告方法缺失 |
| T20 | P1 | Worker 本地没有对应远端仓库路径，完成摘要、评审、提交、推送和清理。相同文件集与本地摘要一致，无本地远端路径访问 |
| T21 | P0 | 先模拟 Push 回执超时进入 blocked，再取消。远端同 SHA 时记录 pushed，分支不存在时确认旧操作停止后记 cancelled，两者均不重推、不建 MR |
| T22 | P0 | reconcile 期间首次取消，旧回执被拒。再次领取后重复取消不打断新核对，核对前保留所需记录，完成后仅回收平台资源 |
| T23 | P1 | Claude 完成一轮后重启 Worker，获准续跑时恢复同代次、同 ID 及已确认上下文。轮换后不得继续旧会话，丢失检查点明确报错 |
| T24 | P1 | 在开发会话放入独有测试标记，同一 Worker 的 Reviewer 无法从自己的会话目录或恢复参数读到该标记，两个角色的会话 ID 不同 |
| T25 | P1 | 记录本地 HEAD 后中断并推进远端分支，重启仍用原 SHA。覆盖 detached HEAD、显式提交不匹配和外部切换分支，确认不自动切换、不复用失效证据 |
| T26 | P1 | 同一 Workspace 先后运行 A、B，A 清理成功不跳过 B，重复或延迟的 A 清理不得删除 B 的文件。retain 后两次运行的凭据均已清除，源码和共享缓存保留 |
| T27 | P0 | 在已有 Repo 工程根运行构建，针对指定子仓库发布。默认初始化、发布和清理均不创建 worktree、不切换分支，用户索引、HEAD、原工程和缓存保留 |
| T28 | P0 | 目标仓库预存暂存及未暂存修改，任务可进入并构建。自动发布不夹带既有修改，归属不清时提示核对。测试任务可按已有权限主动使用 Git / Repo 命令，平台不新增命令拦截 |
| T29 | P0 | 仅填写 build.argv，确认从工程根目录执行且默认超时 10 分钟。要求单测时明确阻塞，补齐 unitTest 后重新规划。验证三阶段映射、超时覆盖、显式策略优先及非法配置报错 |

- [ ] 全部 P0 通过后再启用 SSH；未通过的 P1 记录影响与处置。回退时停止新 SSH 派发，排空或隔离在途操作，保留绑定和恢复记录。只对新建任务选择 Docker，不自动迁移既有 SSH 工作区。

## 4. Phase 2 扩展边界

在验证 Phase 1 后增加 `DockerExecCommandTransport`，通过 `docker exec -i` 接入已有常驻容器。默认进入容器内已有 workspacePath，沿用当前分支和构建目录，不自动创建 worktree。复用 SSH 的初始化、清理边界、验证、Review 与发布规则，单独验证容器身份、重建后的绑定有效性、锁与进程命名空间、挂载路径和网络连通性。目标无法直连 Hub 或模型服务时另行设计受限反向隧道。
