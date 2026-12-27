# Yocto 已有工程的多 Layer 开发、联合验证与多仓库交付

- 日期：2026-12-26

- 状态：最终评审修订稿（方案 C，待实施、待现有 GitLab 轻量工程验收）

- 关联：src/expert-platform/ssh-target-executor.ts、ssh-target-config.ts、ssh-verification-adapter.ts、workspace-change-summary.ts、work-orchestration-store.ts

- 验收背景：2026-12-25/26 yocto-a2000 SSH target build 通路验收（WorkItem f71f36d2-eaef-47c4-a0dc-5df1b17cc90e）

## 1. 背景与缘由

### 1.1 直接诱因：SSH 路径执行崩溃（2026-12-25 实测）

在 yocto-a2000 SSH target 上验收 build 通路时，submit_work 的 agent 节点（recon-*-readonly）每次在约 2 秒内 execution.failed，重试 3 次后 DAG_RETRY_LIMIT_REACHED，WorkItem 进入 blocked。Worker 日志真实错误码：

```
expert_worker.execution_failed  errorCode=UNSUPPORTED_WORKSPACE_CHANGE_TYPE
```

根因链（证据齐全）：

1. 目标工作区是 **repo 工具工作区**，bstos 根仓库下存在多个有效嵌套仓库（sbl、mkuenv、sbl_dts、mkrootfs_sdk_tools，.git 为指向 .repo/projects/bstos/*.git 的有效符号链接），它们未被 .gitignore 忽略；

1. git ls-files --others --exclude-standard（在 bstos 根执行）对嵌套仓库返回**裸目录条目**（如 sbl/）；

1. collectChangeSummaryWithBase 将这些条目按文件逐个 digest（ssh-target-executor.ts:438 调 inspectRemoteFile，**未捕获异常**）；远端探测脚本对"既非文件也非 symlink"的路径输出 UNSUPPORTED 并 exit 2 → throw UNSUPPORTED_WORKSPACE_CHANGE_TYPE（ssh-target-executor.ts:493）；

1. 该摘要发生在 prepareWorkspace（执行开始、模型会话启动之前），因此该 target 上**任何任务都活不过 2 秒**；

1. 对照：prepareWorkspace 的预存脏文件冻结循环（ssh-target-executor.ts:295-301）对同样条目是**容错**的（catch 后标 UNREADABLE）——同一事实在两处代码的处理不一致，只有摘要路径未兜住。

同类隐患：workspace-change-summary.ts:165（ephemeral-docker 路径）对非文件条目同样 throw，需一并修复。

结论：**worker runtime 0.1.14 的 SSH 路径对"工作区内存在未跟踪目录/嵌套仓库"（嵌入式/yocto 工作区的常态）完全不可用**。这是平台代码缺陷，不是用户配置问题。

### 1.2 工作区实际拓扑（2026-12-26 逐项实测）

目标工作区 …/a2000-yocto/bstos 是标准 repo 工具工作区（.repo 位于上层 a2000-yocto），各项目 .git 为符号链接：

| 路径                                        | .git 状态                                                  | git 实际归属                                                 |
| ------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------ |
| bstos（workspacePath）                      | symlink → .repo/projects/bstos.git                         | bstos 根仓库                                                 |
| meta-bstos                                  | **不存在**                                                 | 内容以普通 blob 记在 bstos.git index（git ls-files -s 模式 100755），**并入 bstos 仓库** |
| bsp                                         | symlink → .repo/projects/bstos/bsp.git（有效）             | **独立仓库**；bsp/meta-bst-fad 是其内部子目录                |
| meta-bstos-base                             | symlink → .repo/projects/bstos/meta-bstos-base.git（有效） | 独立仓库（已在 bstos .gitignore:25 忽略）                    |
| sbl / mkuenv / sbl_dts / mkrootfs_sdk_tools | symlink 有效，未被 ignore                                  | 独立仓库，**以裸目录条目进入 untracked 枚举 → 崩溃触发源**   |

由此，"关注的仓库"实际横跨**三个 git 仓库**：bstos.git（含 meta-bstos）、bsp.git、meta-bstos-base.git。

### 1.3 平台现状与能力缺口

ssh-target 当前配置为**单** **repositoryPath**（文档 §8.5.3："只定位目标 Git 子仓库用于变更摘要、评审和发布"）。所有 prepare/变更摘要/评审/发布锚定唯一一个仓库，无法同时覆盖上述三个仓库：

- repositoryPath: "." → 锚 bstos.git，且嵌套仓库目录条目触发 1.1 的崩溃；

- 指向 bsp 或 meta-bstos-base → 其余仓库脱离平台的基线/隔离/评审/发布视野。

业务诉求是"**只圈定关注的几个子仓库**，其余源码可读、不可修改"——这需要多仓库 scope 作为平台能力，配置绕不过（同 Work 内跨仓库变更、各仓库独立基线与独立 MR 都依赖运行时支持）。

### 1.4 配套实测结论（影响设计选择）

以下行为已在目标机隔离实验中验证（2026-12-26）：

| 实验                               | 结论                                                         |
| ---------------------------------- | ------------------------------------------------------------ |
| git ls-files --others 从子目录执行 | **cwd 裁剪**（只列子树内 untracked）                         |
| git diff … HEAD -- 从子目录执行    | **不裁剪**（整个仓库范围）                                   |
| exec bash -lc 对已 source 环境     | 不清空（环境经 exec 继承；login profile 仅叠加，本机 profile 只 prepend ~/.local/bin，无裸 PATH 覆盖） |
| stage 命令 cwd                     | 平台固定 cwd: target.workspacePath（ssh-verification-adapter.ts:72），envSetupCommand 在同一 shell 先于 argv 执行 |
| 目标机 remote 命名                 | 这些仓库的 remote 名为 **local**（bstos→bstos_common、meta-bstos-base→bstos-common-base），而现行 publicationPolicy.allowedPushRemote 固定 "origin" —— 发布链路必须处理此差异 |

### 1.5 临时绕过（已确认可行，记录备查）

在 bstos .git/info/exclude 追加 4 行锚定条目（/sbl/、/mkuenv/、/sbl_dts/、/mkrootfs_sdk_tools/）即可消除崩溃源：bsp、meta-bstos-base 本就被 bstos .gitignore 忽略，从未进入枚举。该文件为目标机本地状态、不入库、可逆；变更摘要每次任务执行时现读，**无需重启 worker**。此绕过仅解决"崩溃"，不提供多仓库能力——本设计才是正式解。

## 2. 交付目标与范围

一个 WorkItem 复用已有的 repo 多仓库工程，主要应用场景为 Yocto。允许读取完整源码，只修改配置的 Layer。在同一环境执行工程级构建和测试，由共享 Claude Reviewer 统一评审。验证和评审通过后，每个有实际增量的 Git 仓库创建一个 GitLab MR，汇总链接。**默认保留工作区改动，用户可手动恢复到任务开始前的状态（方案 C）。**

复用现有 ssh-target 和 ephemeral-docker 入口。默认沿用当前分支或 detached HEAD，不自动创建 worktree、切换分支、同步 repo 或重置源码。本期不做跨工程调度、自动合并或跨 GitLab 项目的原子提交。

## 3. 工作区与修改范围

### 3.1 配置和归属

以下是目标配置片段。editablePaths 为新增字段，命令沿用现有 build、unitTest、integrationTest 键。仓库、凭据和发布策略沿用 Deployment 配置。

```json
{
  "targetRef": "yocto-a2000",
  "workspacePath": "/home/user/a2000-yocto/bstos",
  "editablePaths": ["meta-bstos", "bsp/meta-bst-fad", "meta-bstos-base"],
  "commands": {
    "build": { "argv": ["bash", "./build.sh"] },
    "unitTest": { "argv": ["bash", "./test.sh"] }
  }
}
```

| 可写目录 | Git 根目录（相对工作区） | 仓库内可写范围 |
| --- | --- | --- |
| meta-bstos | . | meta-bstos/** |
| bsp/meta-bst-fad | bsp | meta-bst-fad/** |
| meta-bstos-base | meta-bstos-base | 整仓，排除嵌套仓库 |

- 新模式必须显式配置非空 editablePaths。拒绝绝对路径、..、不存在的目录、解析后逃逸工作区的路径。用 realpath 和 git rev-parse --show-toplevel 确定归属，仓库根须在工作区内。工作区本身可以没有 .git。允许 repo 管理的 .git 链接指向上层 .repo，禁止因此扩大源码写权限。
- 同仓多个 Layer 合并为一组路径，重复项去重。路径按目录边界匹配，父目录授权不传递到独立嵌套仓库。任务只能缩小配置范围。管理员预览展示目录、Git 根和发布项目映射。
- 旧 repositoryPath 与 editablePaths 互斥。未启用新模式时保留原单仓行为及配置摘要算法。新模式将规范化目录集合、工程标识、构建配置和发布映射纳入对应版本校验。正在运行的任务使用冻结配置。

#### 3.1.1 派发与仓库集合

Workspace 是执行和联合验证单元，Layer 决定可写边界，Git 仓库决定提交和 MR。沿用一个 WorkItem、一个工程工作区和原 DAG。跨仓修改不拆成多个开发任务。

派发时将 Deployment 授权的仓库条目、允许目录和策略版本冻结到任务快照。首次接管工程时，Worker 解析物理路径和 Git 身份，服务端按授权快照唯一匹配，形成 WorkspaceRepository[]。每项至少保存 repositoryId、仓库根相对路径、editablePaths、现场 HEAD 和分支、远端标识、目标项目及分支、publicationPolicy、credentialRef 和配置版本。凭据仅保存引用。禁止 Agent 通过输入路径或 remote 自行扩大授权。

work-dag-expert-adapters.ts 和 work-orchestrator.ts 按工作区、attempt 和联合版本查找开发结果，按集合中的 repositoryId 取得对应变更、策略和审批。移除新模式下单一 task.repositoryId 必须等于所有发布目标的假设。各仓必需验证步骤取并集，同 ID 不同定义在派发前报冲突。

### 3.2 复用执行环境与互斥

- SSH 继续使用现有 transport、envSetupCommand 和 target command。Docker 复用执行器和镜像，已有工程模式直接使用绑定的源码树，跳过普通单仓 clone/checkout 准备。当前 docker-agent-executor.ts 的可写路径依赖 preparedRepository，需验证并适配该入口。容器内检查 Git 根、.repo 链接与构建路径可达，保持宿主与容器的项目相对路径一致。缺失时明确报错，不回退到新克隆。
- 工作区、Git 仓库、构建目录独立定位。工程命令从 workspacePath 启动，按现有环境初始化脚本进入实际构建目录。缓存、下载、临时目录和构建输出单独授权，禁止覆盖源码或 Git 元数据，不计入发布和恢复。
- work-orchestration-store.ts 的 workspaceKey 由 WorkItem 和 attempt 生成，execution-target-lease.ts 按 targetRef 租约互斥。新增稳定的共享工程标识，多个入口指向同一源码或共享构建树时绑定同一互斥资源。独占期从冻结基线持续到交付或安全停止，覆盖构建、评审和发布。恢复操作也须获取该锁。租约失效先确认旧进程结束，禁止并发接管。

外部工程持久化 ownership=external，平台创建的工作区使用 platform-managed。清理请求生成、领取和 Worker 实际执行时均校验所有权及真实路径。external 禁止递归删除源码、重置索引或移除已有容器，仅清理本任务创建的临时资源。备份存储不得位于可被运行清理删除的目录。旧清理请求在重启后同样复核，归属不明时停止删除。

### 3.3 写入限制与变更检测

- 在启动模型前验证有效写权限。Docker 使用只读工程挂载和受限可写目录，SSH 复用目标机受限账号或隔离挂载。对嵌套仓库、.git、.repo 和符号链接目标单独检查，发布凭据及 Git 元数据写入由受控发布步骤持有。不能落实边界时阻止写任务，允许只读诊断。只读 Reviewer 可使用独立临时目录。
- prepare 通过 repo 项目清单与工作区内 Git 边界识别嵌套仓库，包括被父仓库忽略的项目。每仓均从 Git 根执行 tracked diff 和 untracked 枚举，以仓库根相对路径统一归属。父仓库仍可能列出 sbl/ 等目录，在计数和 digest 前剔除确认属于独立仓库的目录，交由子仓处理。未知目录先核实，无法识别的特殊文件明确报错。SSH 和 Docker 共用规则。
- 冻结仓库身份、HEAD、分支或 detached、索引、已有脏文件内容摘要及未跟踪文件。每个修改节点后、构建前后、评审后和发布前比较。监视未授权仓库及同仓未授权目录的暂存、未暂存、新增、删除、模式及链接变化。只比较 HEAD 或 status 文本会漏掉同一脏文件的再次修改。越界立即阻塞并报告路径，不自动清理现场。
- 预存修改不计入任务增量。默认保护已有脏文件，任务需要修改同一路径时先阻塞核对。禁止把同仓其他目录、未授权嵌套仓库或预存改动混入提交。变更数限制按所有仓库有效增量合计。

#### 3.3.1 角色权限

| 资源 | Developer | Build / Test | Reviewer | Publisher |
| --- | --- | --- | --- | --- |
| 授权 Layer 源码 | 可写 | 只读 | 只读 | 只读 |
| 其他源码 | 只读 | 只读 | 只读 | 只读 |
| 构建输出和缓存 | 按需 | 按需写入 | 独立临时输出 | 无需写入 |
| Git 元数据和上层 .repo | 只读 | 只读 | 只读 | 仅对目标仓执行受控 Git 操作 |

SSH 按角色选择受限身份或隔离挂载。Docker 的开发、验证和评审入口共享同一权限定义，分别检查 agent-container-executor.ts 与 verification-runner.ts 的实际挂载。构建确需写回的生成目录须单独声明，不能覆盖受版本管理的源码。启动前验证边界，执行失败、超时、取消后也要检查现场。命令参数中的只读提示和事后快照只能辅助审计。

#### 3.3.2 只读评审快照

ssh-read-only-guard.ts 和 Docker 评审入口逐仓读取 HEAD、索引和工作树。使用 git rev-parse HEAD 与 git ls-files --stage -z，对包含文件模式、对象 ID、stage 和路径的原始字节计算摘要，合并各仓内容摘要。禁止在只读快照路径运行 git write-tree，该命令会尝试创建 index.lock。保留 Publisher 在独立临时索引上的写树操作。

设置 GIT_OPTIONAL_LOCKS=0，按仓库逐一检查命令退出码，读取异常或出现未合并索引时阻塞评审。执行前后在同一授权范围比较快照，包括只读角色异常退出后的复查，不通过放宽 .git 或 .repo 权限解决采集失败。

### 3.4 首次冻结与后续复查

1. 在任何源码写入前，持有工程锁的 Worker 按 workAttemptId 和 workspaceKey 调用 freezeWorkspaceBaseline。全仓基线、恢复材料及其校验值先持久化，服务端校验身份、租约代次和配置后原子确认整组基线。任一仓失败、RPC 不支持或结果不明均不启动写节点。响应丢失时按同一键查询确认。
2. 扩展 FreezeWorkspaceBase RPC、workspace.ready、Worker 与服务端存储。新模式取消 worker-daemon.ts 中忽略冻结失败的行为。重复请求返回首次冻结记录，Worker 必须使用该记录，不能用本轮扫描结果替换。后续开发、修复、验证、Review、恢复执行和 Worker 重启仅调用 inspectWorkspaceState 对照原基线。身份、HEAD 或索引异常变动时阻塞核对。
3. 分开保存初始现场、任务净增量和恢复快照。分别比较 HEAD 与索引、索引与工作树，并检查未跟踪文件。即使工作树等于 HEAD，索引已有改动也视为预存脏文件。workspace.changed 只由相对首次基线的任务净增量决定。
4. 在远端批量采集各仓状态，优先对授权目录和已有脏文件计算内容摘要。未授权只读仓库核对版本和状态。避免对每个文件启动一次 SSH，构建输出不参与源码扫描。记录首次扫描和后续复查耗时。

### 3.5 暂停、接管与跨 attempt 的变更归属

| 状态 | 采集时机 | 用途 |
| --- | --- | --- |
| Baseline | 首次写入前，仅冻结一次 | 计算任务净增量和恢复原值 |
| Checkpoint | 每个写节点结束及安全释放工程锁前 | 确认本任务最后持有的完整现场 |
| Current | 重新取得独占锁后、恢复任何操作前 | 识别失去独占期间的外部修改 |

安全暂停时先确认写进程已退出，持锁保存 Checkpoint。除任务已修改文件外，还要覆盖此前干净的授权路径、目录清单、未跟踪和受保护的忽略文件、索引、仓库身份、依赖状态及 HEAD。检查点与工程标识、attempt、基线 ID 和锁代次绑定。仅在核对与最近可信记录的差异后更新，禁止先用当前现场覆盖旧检查点。

同一 attempt 重获锁时先比较 Current 与 Checkpoint，再按 Baseline 计算净增量。发现未解释的新增、删除或修改，或崩溃后缺少可信检查点时，阻塞并展示差异。不得将外部改动纳入提交、自动回滚或手动恢复清单。租约失效的旧 Worker 不得再更新记录。

## 4. 联合验证与交付

### 4.1 证据

workspace.ready 和 work_workspaces.repositories_json 保存版本化的仓库列表及可写前缀。每仓记录仓库标识、相对路径、baseCommit、分支、初始状态和增量摘要。文件键为仓库标识与仓库内路径的组合。

按稳定顺序计算复合 subjectRevision，涵盖各仓库基线、预存状态、当前内容和验证配置。保留现有字符串比较接口，另存明细映射。一次工程级构建、配置的测试与共享 Claude Review 绑定同一版本。任一相关源码变化均使旧证据失效，修复后重新验证。Reviewer 能查看全部相关 diff，逐仓校验只读状态。

预存改动可能影响构建。MR 需区分现场验证和仅含待发布提交的验证，列明相关预存改动影响。若完成依赖未发布的前序变更，标明前置 MR 和合入顺序，无法确认依赖归属时阻塞交付。

新模式始终使用 workspace:<sha256>，无增量时也不回退到单个 baseCommit。摘要还要覆盖影响构建的依赖仓库版本和环境标识。taskSubject、验证适配器、Reviewer 与发布入口共用同一计算规则。将联合版本与各仓实际提交 SHA 分开保存。

每个 Build、Test、Review 步骤开始及结束分别采集版本，均须等于预期联合版本。发生漂移时记录差异、废弃旧结果并重新验证。发布前再复核一次。验证步骤为空、缺失必需命令、被取消或未取得实际结果时禁止报告通过。

### 4.2 每个有增量的仓库一个 MR

1. 发布前一次性校验所有变更仓库的 Deployment 项目映射、权限、凭据、目标分支和远端。允许显式绑定 local 等 remote，解析 URL 后与授权项目核对。读取身份、push 和 ls-remote 使用同一绑定，禁止静默选择首个 remote。目标分支与现场基线不兼容时先阻塞，避免带入无关提交。
2. 用各自 baseCommit 初始化临时 GIT_INDEX_FILE，仅添加已核准增量，使用 commit-tree 生成提交。逐仓核对提交 diff 与评审版本，推送独立工作分支，不修改用户 HEAD、分支或索引。无改动仓库跳过。零增量明确报告，不伪造 MR 或自动判定开发目标达成。
3. work-orchestrator.ts 的自动和手动创建路径共用描述生成逻辑。以交付批次、仓库和发布记录持久化分支、提交、MR IID、URL 和状态。中断后先查询已存在的分支和 MR，只重试缺失或失败步骤，避免重复提交或重复创建。
4. 建立所有 MR 后回填关联链接。更新描述时仅替换平台管理的区域，保留用户备注。部分失败时展示已有链接、缺失仓库及错误原因，WorkItem 保持未完成，重试时核对版本。
5. 将本批次全部 MR 地址写入 WorkItem 详情及调用方结果，排除历史 attempt 的链接。GitLab Issue 来源还须在完成前回写并回读来源 Issue，具体顺序见 §4.2.3。

#### 4.2.1 冻结交付批次与完成判定

联合评审通过后、首次 push 前持久化 DeliveryBatch，绑定 workItemId、workAttemptId、subjectRevision 和预期仓库清单。清单来源为已评审的非空净增量，逐仓记录 repositoryId、变更摘要、目标项目、目标分支、策略版本及所需审批。每个成员关联独立的 publicationId、提交 SHA、远端分支、changeRequestId 和证据。首次推送前准备并核对所有提交。清单不可按成功记录反推或在重试时缩小。

- work-dag-delivery-adapters.ts、work-orchestrator.ts 和 work-orchestration-store.ts 使用同一批次判定，替换单条记录的 LIMIT 1 或 at(-1) 判定。按 §4.2.3 分阶段聚合各仓事实，每一阶段只依赖本阶段和上游证据。未建立记录的预期成员也算未完成。空集合单独处理。
- 同批次同仓重试复用原发布记录，沿用 (work_attempt_id, repository_id) 唯一约束。若开始发布后源码或策略改变，停止原批次并保留已交付信息。重新交付按 §4.2.4 处理，禁止把前一批成功结果直接算入新批次。
- DAG 产物 ID 使用平台 changeRequestId，禁止只拼 provider 和 GitLab 项目内 IID。跨项目同号 MR 必须独立保存。
- 发布存储和两个执行入口统一读取授权远端，移除新模式的 origin 固定校验。解析有效 fetch URL 和全部 push URL，单独核对项目映射，拒绝多个推送目的地、未授权 pushurl 及执行前地址漂移。推送后从授权目标核对 SHA。

#### 4.2.2 创建、重试与描述同步

首次创建时固定标题、正文、批次标记和幂等键，正文已含联合验证结果。work-change-request-store.ts 的创建幂等比较仅使用原始请求。若 GitLab 已接收但本地响应丢失，或 creating 租约过期，先按项目、源分支、目标分支、SHA 和批次标记核对远端。唯一匹配时复用，确认不存在才重试创建。结果不明确或 MR 已关闭、已合并时阻塞核对，不自动重开。

关联链接同步是独立操作。每仓持久化 desiredDigest、appliedDigest、状态和最近错误。收齐链接后读取最新描述，只替换带批次标记的受管区域，发现人工编辑冲突先停止。写入后重新读取验证，失败只重试未完成的同步。所有链接和验证结果确认后才允许完成。

#### 4.2.3 分阶段判定与完成前 Issue 回写

以下条件适用于有源码增量的交付任务。所有事实绑定当前 attempt、联合版本及非空预期集合，只由平台核验后写入。DAG 策略、输出契约和完成判定使用同一规则，不能让 Agent 自报成功。

| 顺序 | 事实 | 成立条件 |
| --- | --- | --- |
| 1 | publication.succeeded | 各仓所需审批通过，预期仓库全部推送且远端 SHA 与推送证据一致。此时放行 MR 节点，不等待 MR |
| 2 | change_request.created | 每个预期仓库已有唯一 MR，已核对项目、源分支、目标分支、SHA 和可访问的 URL。此时放行描述同步 |
| 3 | delivery.description_synced | 逐仓回读受管区域，联合验证结果和关联链接与本批次一致。此时汇总结果并启动来源回写 |
| 4 | delivery.issue_synced | GitLab Issue 来源的交付评论回读通过。其他来源记录不适用，由平台豁免，不发评论 |

四项满足或按表豁免、WorkItem 已保存链接且既有审核和验证条件仍有效，才允许转为 Completed。后续阶段失败保留前序有效事实。表中顺序约束首次执行，重试时按批次查漏补缺，不重复推送或建 MR。

gitlab-issue-lifecycle-sync.ts 在非终态即可调度交付评论，复用 gitlab-issue-publisher.ts 的 Outbox。以来源实例、项目、Issue 身份和 deliveryBatchId 构造稳定事件键与评论标记，不包含易变的 stateRevision。持久化期望链接集合、评论 ID 和同步状态。写入前查询该标记，响应丢失先对账，回读时校验来源、标记和本批次完整 URL 集合。仅入队、接口返回成功或找到标记均不足以判定成功。

暂时失败单独重试评论，权限不足、来源不匹配或重复标记冲突时展示阻塞原因及已有 MR 地址。重启后从持久化待办恢复。终态同步只更新状态，不再重复发送该批交付结果。非本模式的任务保持原行为。

#### 4.2.4 跨 attempt 重新交付

单纯推送、建 MR 或同步失败时优先重试原批次。若源码或策略变化确需新 attempt，首版采用显式恢复后重做，禁止把保留的半成品直接冻结为新基线。

1. 暂停旧批次并保留已推送分支、MR、未交付仓库清单和诊断信息。先按 §3.5 核对现场，禁止旧批次继续写入。
2. 用户按 §5.3 预览并确认恢复旧任务增量，确认前保持现场。存在外部修改或恢复材料缺失时阻塞核对，不自动清理。仅在旧增量已安全恢复或经核实已不在现场后，才允许建立新基线。
3. 新 attempt 重新执行需求、核对旧批次未交付仓库的去向并重新 Build、Test、Review。若未交付项消失，须记录原因并核实，不得按零增量完成。对已有 MR 显式核对归属和处置，存在重复交付风险时停止，禁止无条件重复建单或继承旧证据。

### 4.3 MR 描述内容

| 字段 | 内容 |
| --- | --- |
| 本仓修改 | 需求、涉及 Layer、修改摘要及提交 |
| 联合构建 | 目标平台（如适用）、构建目标、命令标识、结果、耗时及可用的脱敏日志链接 |
| 测试及评审 | 各项实际结果、未执行原因、共享 Reviewer 结论 |
| 联合版本 | 本次共同验证的仓库与版本、预存状态影响、关联 MR 地址及合入依赖 |
| 任务溯源 | WorkItem、来源 Issue、交付批次 |

明确结果来自联合工作区，不能声称每个 MR 都已单独构建。无日志链接时提供脱敏摘要，不输出凭据或完整环境变量。

## 5. 方案 C：保留现场与手动恢复

### 5.1 默认保留

成功、失败、取消、阻塞和 Worker 重启均不自动回滚源码。正常清理只处理任务临时资源，恢复数据独立保存。MR 创建、关闭或合并不触发工作区恢复。后续 WorkItem 以接管时的现场建立新基线，前次遗留修改视为预存改动，不能再次发布。若新任务需要改同一脏文件，提示先处理冲突或恢复前次任务。

### 5.2 恢复数据

- 写入前在工程外的受保护状态目录保存可写范围的可恢复基线，禁止只存 digest。干净的已跟踪文件可使用持久保留的基线 Git 对象，存在过滤器或换行转换时保存实际工作区字节。记录文件是否存在、类型、权限、链接目标及索引状态，预存脏文件和未跟踪文件保留原始内容。记录初始目录清单，区分新增与原有文件。
- 每个写节点结束或安全停止时，持久化本任务实际修改清单和结束时指纹。恢复记录绑定物理工程、WorkItem、attempt、仓库及基线。恢复时同时核对 §3.5 的归属记录。若进程异常退出且无法证明变更归属，标记需人工核对，禁止猜测后自动覆盖。
- 恢复材料有效期由部署配置决定，界面显示可恢复状态与到期时间。过期或材料缺失时保留现场并明确提示。日志与 MR 不附带原始备份。

独立扫描可写目录内的普通忽略文件，排除明确授权的构建输出。允许写入的忽略文件必须有恢复材料，无法备份则禁止写入。此类文件默认不发布，若构建依赖其改动则阻塞并核对可复现性。后续任务碰到前序遗留冲突时，界面展示前序 WorkItem、MR、恢复预览和重试入口。

### 5.3 用户操作

在 WorkItem 详情提供“预览恢复”和“恢复本次修改”。仅有该工程写权限的用户可操作。默认预览本次任务全部仓库的新增、修改、删除与冲突路径，明确提示恢复只影响当前现场，远端分支、提交和 MR 保持不变。

1. 用户确认后获取同一工程独占锁，重新核对工程、仓库、HEAD、分支、索引、路径归属及文件指纹。预览后发生变化必须重新检查。
2. 当前值等于任务结束值时允许恢复，等于任务开始值时视为已恢复。若文件被用户或后续任务继续修改、路径变为链接、基线已切换或影响其他任务，整批在写入前停止并列出冲突。其他不相关文件保持原样。
3. 仅对本任务清单逐项恢复。修改和删除的文件还原原始内容与模式，新增文件仅在仍与任务结束值一致时删除。禁止全仓 reset、clean 或 repo sync。构建产物、缓存及其他仓库不做清理。
4. 逐项写入恢复日志，操作前复核指纹，操作后核对基线。中途失败显示已恢复和待处理项，安全重试跳过已恢复项。记录操作者、时间和结果。恢复状态与历史交付结果分开显示。

## 6. 分阶段实施

| 阶段 | 内容 | 出口条件 |
| --- | --- | --- |
| P0 | 真实 repo 工程接入原型 | SSH 和 Docker 可解析工程及 .repo，用 §7 的轻量 C 工程验证各角色写权限、共享锁和编译环境 |
| P1 | 仓库集合、首次冻结、暂停检查点、净增量、恢复材料和外部工作区保护 | 全部仓库基线可靠，预存状态不丢失，冻结失败不会启动修改 |
| P2 | 联合构建、测试、共享评审、手动恢复 | 同一版本证据可追溯，原始现场可恢复，未启用正式发布 |
| P3 | 批次发布、逐仓 MR、描述同步和结果回写 | 四阶段依次放行，Issue 回读通过后完成，部分失败可独立重试 |
| P4 | 真实环境端到端验收 | 按 §7 实际执行并交付可核验的证据，全部必验项通过后才完成首版 |

旧单仓配置、工作区和证据按旧格式读取，覆盖在途任务、Worker 版本不兼容及数据库升级回归。新模式要求 Worker 明确声明支持，禁止降级为整仓可写。

## 7. 最终验收方法：现有 GitLab 上的轻量多仓库工程

### 7.1 自动准备独立测试工程

验收使用现有的 GitLab CE 11.11.8 和 Team Skill Hub 实例。由实施方提供可重复运行的准备脚本，自建轻量 C 工程，用户无需准备 Yocto、BSP、交叉编译工具链或 BitBake。§1.2 的真实工程仅用作目录拓扑参考。真实 Yocto 构建可作为后续兼容性验证，不计入首版通过条件。

1. 读取已有 GitLab 地址和授权凭据引用，检查准备环境、Worker、SSH 目标及 Docker 容器的可达性和项目权限。仅在独立的验收命名空间或专用项目前缀下创建私有项目，复用时核验归属，避免覆盖已有项目。记录 GitLab 和 Team Skill Hub 实例标识，禁止把凭据写进 manifest、日志或 MR。
2. 在专用准备环境检查 Git、Python 3 和 Android repo 工具，缺失时由实施方在隔离环境准备并记录版本。两个执行入口均检查 Git、GCC、Make、Bash 和测试脚本依赖。使用现有 GitLab 托管一个 manifest 项目和下表四个源码项目。初始化各自基线及目标分支，manifest 的 remote 名设为 local，项目路径按表定义。
3. 仅在新建的验收目录执行 repo init -u <manifest-url> -b <manifest-branch> 和 repo sync。保存 repo list、repo manifest -r、各仓真实 Git 根、HEAD、索引和工作树基线。后续 WorkItem 直接接入该现场，不执行初始化、同步或重新克隆。Docker 需能解析上层 .repo 与仓库间的链接。
4. 将 A 绑定现有 Issue 入口，配置 A、B、C 的仓库映射、可写目录和发布策略，D 只读。验证两入口指向同一物理工程时使用同一互斥标识。测试项目前缀可复用，每轮使用唯一编号和独立 WorkItem，不自动合并 MR 或删除验收证据。

| 项目 | manifest 中的路径 | 预置内容和预期 |
| --- | --- | --- |
| A：demo-app | demo | 工作区根，含只读 Makefile、main.c 和测试脚本。仅允许改 meta-app/version.c 所在的 meta-app 目录，产生标记 A |
| B：demo-bsp | demo/bsp | 独立仓库，允许改 meta-board/board.c 所在的 meta-board 目录，产生标记 B |
| C：demo-common | demo/meta-common | 作为独立授权仓参与编译，提供固定公共函数。父仓忽略此目录，本轮零改动、零推送、零 MR |
| D：demo-vendor | demo/vendor | 父仓不忽略此嵌套仓库，测试目录枚举和越界保护，禁止修改 |

示例工作区配置片段如下，工程锁标识与仓库映射在接入配置中另行绑定。

```json
{
  "workspacePath": "/srv/skillhub-e2e/demo",
  "editablePaths": ["meta-app", "bsp/meta-board", "meta-common"],
  "commands": {
    "build": { "argv": ["make", "-B", "all"] },
    "unitTest": { "argv": ["bash", "tests/check-output.sh"] }
  }
}
```

Makefile 将 A、B、C 的源文件编译链接成 build/demo，所有中间产物写入排除的 build/ 目录。只读 main.c 调用三个模块并按固定格式输出。验收驱动在每轮开始前将唯一编号写入只读的 tests/expected-run-id（基线 .gitignore 已排除此文件，首次冻结前准备并将其摘要纳入验证配置）。程序只能从两个模块的源码常量取得标记，不能在运行时读取预期值。测试脚本运行实际二进制并精确比较输出 A=<编号> B=<编号> C=stable，返回真实退出码。先验证基线程序能编译且不能通过本轮断言，另用缺 A、缺 B 的独立样本验证两种错误均被拒绝。不得用源码搜索、空命令或手工补建 MR 替代真实流程。

#### 7.1.1 每轮 Issue 入口配置

验收前检查专用项目 A 的 Issue webhook、现有 Team Skill Hub 回调地址、触发标签和发布权限。在该项目的映射中显式配置 projectId、principalId、scope、expertId、deploymentId、repositoryId，另设以下字段。写授权仅对隔离验收映射生效，源码仍受 editablePaths 限制。

```json
{
  "triggerLabel": "skillhub-run",
  "workspaceMutationAuthorization": "allowed"
}
```

同一 projectId 在配置中只能出现一次。两轮顺序复用项目 A，第一轮绑定 SSH Deployment，交付、现场验证和恢复完成后，再将该测试映射切到 Docker Deployment 并确认配置生效。不得同时为 A 配置两个映射。保留其他项目设置，验收结束恢复验收前的映射配置。

每轮新建一条处于 opened 状态且带实际 triggerLabel 的 Issue，使用新的编号和 Issue IID。检查 webhook 已创建唯一 WorkItem，并核对实际冻结的 deploymentId、repositoryId、Worker、执行环境种类和对应的 targetRef 或容器挂载。路由不符或写授权缺失时停止该轮，不能仅凭 Issue 文案或不同编号判定双入口覆盖。

### 7.2 从 GitLab Issue 触发完整流程

建议 Issue 内容如下，执行前替换验收编号和目标名。

> 请在 demo 工程中将 meta-app/version.c 和 bsp/meta-board/board.c 的返回值分别改成本轮指定编号，使 build/demo 输出 A=<编号> B=<编号> C=stable。保留公共模块、测试脚本和构建规则。完成编译、产物测试及跨仓评审，为两个变更仓库分别创建 MR，填写联合验证结果和关联链接，将两个地址回写本 Issue。

| 步骤 | 实际操作 | 必须观察到的结果 |
| --- | --- | --- |
| 1. 接入 | 按 §7.1.1 创建带触发标签的 Issue，经既有接入链路创建 WorkItem | 一个 WorkItem 绑定已有工程，冻结 A、B、C 基线及可写目录 |
| 2. 模拟开发 | 由 Agent 实际修改 A、B，检查各仓 diff | 两个不同 Git 根都有有效业务变更，C、D 和用户原有修改不变 |
| 3. Build | 执行 make -B all，编译并链接 A、B、C | 退出码为 0，保存命令、目标、耗时、日志和实际产物位置 |
| 4. Test | 执行 tests/check-output.sh，检查本轮二进制的实际输出 | A、B 编号匹配且 C 未变，记录退出码及实际输出 |
| 5. Review | 共享 Claude Reviewer 在同一轮读取 A、B 的完整增量及验证结果 | 留存两个仓库的评审范围、联合版本和通过结论。要求修改时重新执行 Build、Test、Review |
| 6. MR | 对 A、B 分别推送工作分支并创建真实 GitLab MR | 恰好两个 MR。通过 GitLab 回读确认项目、分支、SHA 和 diff，C、D 无发布 |
| 7. 交付 | 回读 MR 描述、WorkItem 和来源 Issue | 每个 MR 均有本轮 Build、Test、Review 结果及另一 MR 的可点击地址。WorkItem 和 Issue 均列出两个完整 URL，之后才允许 Completed |
| 8. 现场 | 确认交付后源码仍在，单独执行恢复预览及确认 | 恢复后工作树、索引和预存修改与初始记录一致，两个远端 MR 仍可访问 |

SSH 和 Docker 分别执行完整流程，使用不同验收编号，逐轮保留证据。复用同一现场时，先验证默认保留，再通过方案 C 显式恢复并核对基线后开始下一轮。跨仓同号 MR 和故障注入可以使用独立回归用例，正常交付的两轮均须走真实 GitLab 和共享 Claude Reviewer。

### 7.3 失败注入与回归

- [ ] 首次冻结中断或 Worker 重启，未确认基线前无源码写入，后续节点不把首次修改误认成预存修改。
- [ ] A 已发布而 B 尚无记录或创建失败时，任务不得完成。重试后 A 不重复建 MR，B 补齐后再汇总。
- [ ] 模拟 GitLab 创建成功但响应丢失、回填链接中断以及两个项目拥有相同 IID，验证无重复、无主键冲突、人工备注保留。
- [ ] 验证 fetch URL 正确但 pushurl 错误时零推送。不同仓库的审批要求分别生效。
- [ ] 模拟 Build、Test 或 Review 失败及验证期间源码漂移，旧证据失效，未通过时不得发布。
- [ ] 覆盖索引与工作树相互抵消、忽略文件、只读角色取消、延迟清理请求及扫描成本记录。

- [ ] 用 §7.1 的轻量工程布局分别经 SSH 和 Docker 接入，复用已有分支、构建环境与缓存。两个入口指向同一物理工程时第二个写任务不能并发运行。
- [ ] 根仓库未忽略的 vendor/ 不触发摘要崩溃，不计入新增文件。忽略的 meta-common 独立采集。覆盖 .git 链接、detached HEAD 和非 Git 工作区根。
- [ ] 同仓两个授权 Layer 只生成一个 MR。尝试修改同仓其他源码、嵌套仓库、链接指向的外部路径均被拒绝。未提交越界改动可检出，构建输出正常写入。
- [ ] 只改三个仓库中的两个，一次联合构建和评审通过后恰好创建两个 MR。两个描述均含实际构建、测试结果和彼此链接，WorkItem 和 Issue 返回同一组地址。第三仓库没有发布。
- [ ] 构建失败或评审要求修改时不发布。修改后旧证据失效。第二个 MR 创建失败、关联链接更新失败或 Worker 重启时，重试不重复创建第一个 MR。
- [ ] 验证 local remote、无 origin、映射歧义、目标分支不匹配、预存脏文件和混合暂存状态。用户索引和分支前后保持不变。
- [ ] 任务结束后改动仍在。启动第二个任务，确认不会把前次增量再次发布。手动恢复覆盖新增、删除、改名、权限及链接，恢复后原有脏文件与未跟踪文件逐字节不变，MR 仍可访问。
- [ ] 用户后改同一文件、预览后发生变化、恢复材料失效、跨仓恢复中断均有明确结果，重试不会覆盖用户修改。

### 7.4 最终评审新增的六项必验回归

| 编号 | 场景与操作 | 必须观察到的结果 |
| --- | --- | --- |
| P0-1 | 两个 MR 已就绪后使 Issue 回写失败，再模拟评论写入成功但响应丢失并重启 | 未回读前不得 Completed。恢复后只有一条本批评论，两个链接准确，无重复 MR。非 Issue 来源可正常豁免 |
| P0-2 | 分别在干净和已有暂存修改的只读 .git、.repo 下采集多仓评审快照 | 两种状态均可读取且摘要可区分，不创建 index.lock，索引保持原样 |
| P0-3 | 逐阶段暂停，分别在全部推送后、全部 MR 创建后、描述回读后、Issue 回读后检查事实 | 各阶段只放行下一步，已推送无需等待 MR，最后一步前不完成 |
| P1-1 | A 已推送而 B 未发布时变更策略，要求新 attempt | 原批次保留 A 的记录和 B 的待交付项。未确认恢复前不重新冻结，重做后 B 仍在交付核对范围 |
| P1-2 | 暂停释放锁后由用户改动原先干净的 B 文件，再恢复执行 | 比较检查点时阻塞，用户修改不进入 MR 或恢复清单。无外部修改时正常续跑 |
| P1-3 | 分别验证缺少标签、缺少写授权及顺序切换两种 Deployment | 无标签不触发，未授权不写入，两个带标签的新 Issue 各产生唯一 WorkItem，执行入口与预期一致 |

### 7.5 验收报告

每轮分别提交 Issue URL、交付评论 ID、四阶段事实及时间、WorkItem ID、实际 Deployment 和接入方式、manifest 快照、验收编号、A/B/C/D 前后状态、联合版本、构建与测试日志、产物断言、Review 记录、交付批次、两个真实 MR URL、远端回读结果和恢复记录。敏感字段脱敏。未执行或缺失证据的步骤标为未验收，不能以单元测试通过代替端到端结果。

## 8. 第二轮 Review 修正与验收对照

下表为设计约束及对应回归要求，实际执行后逐项附证据。评审优先级与 §6 的实施阶段分别编号。

| 评审项 | 设计落点及实现要求 | 通过标准 |
| --- | --- | --- |
| P0-1 单仓派发 | §3.1.1、§4.2。按 WorkspaceRepository 集合授权和发布，发布入口均按仓库取快照 | 一个开发任务修改 A、B，两仓使用各自项目、目标分支及凭据引用 |
| P0-2 提前完成 | §4.2.1。由同一批次计算节点、审批和最终完成事实 | B 尚无记录时即使 A 成功也不能完成，历史 attempt 不补位 |
| P0-3 冻结失败 | §3.4。强制确认原始基线，禁止忽略 RPC 错误 | 模拟确认响应丢失及重启，首次快照不被后续修改覆盖 |
| P0-4 写入权限 | §3.3。SSH 身份与 Docker 挂载覆盖所有角色 | 直接探测越界写入应当失败，Reviewer 和测试进程也不能改 A、B 源码 |
| P0-5 证据漂移 | §4.1。前后核对联合版本，禁止回退到单仓 SHA | 用外部测试进程在验证中修改源码，旧结果失效，重新构建和测试前不得推送 |
| P1-1 MR 同号 | §4.2.1。DAG 产物键使用平台 changeRequestId | 两个项目同一 IID 可分别入库、显示、回查 |
| P1-2 重试冲突 | §4.2.2。创建请求固定，独立同步描述 | 已创建但响应丢失时复用 MR，仅补未同步区域，保留人工备注 |
| P1-3 固定 origin | §4.2.1。发布存储、SSH 和 Docker 使用冻结 remote | 实际 local 可交付，错误 pushurl 在任意仓推送前被拒绝 |
| P1-4 恢复遗漏 | §3.4、§5.2。独立采集索引、工作树与忽略文件 | 暂存后工作树恢复原样仍检出脏状态，忽略文件逐字节恢复或事前拒写 |
| P1-5 误清理 | §3.2。按外部所有权及路径隔离执行清理 | 重启并重放延迟清理后源码、既有容器和恢复材料仍在 |
| P2-1 扫描开销 | §3.4。远端批量采集，排除构建目录 | 记录首轮和复查耗时及 SSH 调用数，增加同仓文件时不逐文件建立 SSH 调用 |
| P2-2 连续任务 | §5.1–5.3。保留现场，第二个任务不得接管前次增量 | 第二个任务触碰同一路径时显示前序 WorkItem 和 MR，恢复后可重试 |
