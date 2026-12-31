# 新增 Expert 与部署 Worker：管理员及部署使用手册

本文面向第一次部署专家平台的管理员和 Worker 主机运维人员。**部署者领取发布好的 Worker Runtime 安装包与执行镜像，而不是下载 Hub 源码自行构建。** 按顺序完成资源准备、安装、配置、注册审批和真实任务验收。示例命令按当前代码和安装脚本核对。

> **先理解两个概念：**
>
> - **专家配置（Expert Definition）**：定义“它是谁、擅长什么”，不再绑定模型。例如 `ota`、`code-review`。
> - **执行配置（Deployment）**：定义“谁可以调用这个专家、它能访问哪些仓库，以及 Backend/模型/MCP 策略”。一个专家可以绑定一个或多个仓库。
> - **Worker 执行配置**：Worker 主机上的本地环境文件，定义 Worker 身份、能力、Hub 地址、Docker、Git 凭据和模型凭据映射。它不是 Admin 页面中的 Deployment，也不应把密钥写入数据库或 Git。

日常使用优先通过 Admin 页面管理专家、执行配置以及 Worker 审批。CLI 仅作为维护或排障备用方式。

**Claude Code 与 Codex 两种执行后端都由本文统一说明。** 本手册示例默认使用 Claude Code；Codex 需在 Deployment/Worker 中显式选择对应 Backend、Runtime Profile、执行镜像和模型凭据。

**发布管理员 / CI 维护人员**如需制作 Runtime tar.gz、Docker Image tar、SHA-256 校验清单，请使用独立的 [Worker 制品制作与交付手册](./release-worker-artifacts.md)；部署用户继续按照本文操作即可。

## 0. 开始之前：明确需要领取什么、准备什么

**执行后端配置已经合并到本文：** 第 3 节配置 Deployment 的 Backend/Model，第 5、8 节配置 Worker Runtime Profile、执行镜像和本机凭据；发布管理员制作 Runtime/Image 时参阅 [Worker 制品制作与交付手册](./release-worker-artifacts.md)。

**部署者不需要 `team-skill-hub` 源码、npm 构建环境或 Dockerfile。** Worker 由两个相互独立的部分组成：

```text
Team Skill Hub（已有的 Hub 服务和 Admin 页面）
    └─ gRPC 私网地址:7443
         │  注册、心跳、目标能力同步、领取任务、回传结果
         ▼
Worker 主机（Linux）
    ├─ Worker Runtime（systemd 可选；读取 workers/<instance>.env）
    ├─ 模式 A（默认，ephemeral-docker）：Docker Engine + 任务执行 Image（Claude / Codex）+ 专属 Git checkout
    └─ 模式 B（ssh-target，详见第 8.5 节）：OpenSSH 客户端 + ssh-targets.json
         └─ SSH 连接已有 Linux 开发机 / 交叉编译机 / 测试机（沿用既有 workspacePath、构建树与缓存）
```

### 0.1 向发布方领取的交付清单

| 交付物                               | 形式与当前示例文件名                                                       | 部署位置 / 用途                                                      |
| ------------------------------------ | -------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| **Worker Runtime 包**                | `worker-runtime-0.1.14.tar.gz`（示例，以发布清单与 `worker-runtime/package.json` 为准） | 安装到 Worker 主机默认 `/opt/team-skill-hub-worker/`，systemd 可选   |
| **Claude Code 任务执行镜像（默认）** | `expert-claude-image-0.1.0.tar`（仅临时 Docker 模式需要）                  | `docker load` 导入 Worker 主机 Docker Engine，供每次任务创建执行容器 |
| **版本与完整性信息**                 | 发布方提供版本、目标 CPU 架构和 SHA-256 校验值                             | 确保 Runtime 与 Image 配套、文件在传输后未损坏                       |
| **接入参数**                         | Hub 私网 gRPC 地址、Bootstrap Token 的安全交付渠道、Worker ID / capability | 用于连接和自动注册；不要通过 Git、聊天记录传播密钥                   |
| **业务凭据（按需）**                 | 模型 API Key、私有 Git 仓库凭据、可信 CA / 代理配置；SSH 模式另需目标机 SSH 私钥与 `known_hosts` | 由部署者在 Worker 主机安全配置，不包含在发行包内                     |

当前代码仓库中的 Worker Runtime 版本是 **`0.1.14`**（执行镜像示例 tag 为 `team-skill-hub-expert-claude:0.1.0`）。实际交付包文件名、版本和 SHA-256 以发布方清单为准。上述 tar 文件在开发/发布环境可生成，但 `artifacts/` 被 Git 忽略，**不等于在 GitHub Releases、镜像仓库或任意 URL 已经公开发布**。不能通过直接 clone 仓库代替交付。

发布方应明确告知：镜像导入后的 tag（当前示例为 `team-skill-hub-expert-claude:0.1.0`）、CPU 架构、兼容的 Hub 版本、升级/回滚制品和密钥交付方式。部署者只需核对并安装制品。 **当前本地可核验的 `0.1.0` Docker 镜像为 `linux/amd64`；ARM64 主机不能直接使用这份镜像，需要发布方提供对应架构的镜像。**

### 0.2 Worker 主机资源与依赖

| 类别      | 基线与检查事项                                                                                                                                                                                                                                            |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 系统      | 支持 Node.js 24 和 Docker Engine 的 Linux 主机；systemd **可选**。默认检测 systemd；也可通过安装参数 `--no-systemd` 强制手动模式；CPU 架构需与交付镜像一致                                                                                                |
| CPU / RAM | **起步容量建议**：专用主机至少 2 vCPU、4 GiB RAM；构建/大型仓库、多个 Worker instance 或多个并行执行容器需要增加资源。这不是系统强制最小值，实际以任务并发和镜像资源限制压测决定                                                                          |
| 磁盘      | **起步容量建议**：至少预留 10 GiB 空闲空间，另按 Git 仓库大小、Docker 镜像/层、执行日志与并发任务增加容量；不要把存储大小固定等同于示例包大小                                                                                                             |
| 软件      | Node.js **24.x**、`tar`、`git`；**临时 Docker 模式**另需 Docker Engine（服务运行、可通过本机 Docker socket 访问）；**SSH 远端模式（`ssh-target`）**另需 Worker 主机安装 OpenSSH 客户端（`ssh`），目标机具备 `git`、`flock`、`setsid` 与所需 CLI（当前 SSH 路径支持 `claude`）。系统模式安装需要 sudo/root；普通用户模式不需要 root，直接使用当前账号可执行的 Node.js 24。系统模式固定使用 `expert-worker` 身份运行，普通用户模式由当前账号运行 |
| 网络      | Worker → Hub gRPC（示例 TCP 7443）；Worker → Git 仓库；**执行容器** → 所选模型 API / MCP；如需代理/DNS/CA，分别验证                                                                                                                                       |
| 安全      | 专用可信主机或隔离 VM；Docker `docker` 组权限近似 root；私网 ACL / 防火墙，跨不可信网络使用 TLS/mTLS                                                                                                                                                      |
| 数据目录  | 系统模式使用 `/opt/team-skill-hub-worker`、`/etc/team-skill-hub-worker`、`/var/lib/team-skill-hub-worker`；普通用户模式全部放在 `$HOME/team-skill-hub-worker`（或指定安装目录）下                                                                         |

**常见部署模式：** 一台 Worker 主机只安装一套共享 Runtime，但可以创建并同时运行多个独立 Worker instance。每个 instance 有独立的 `EXPERT_WORKER_ID`、credential、key 文件、日志和 Git checkout，例如同一台主机同时运行 `claude-01` 与 `codex-01`。任务执行容器仍由各 Worker instance 按任务拉起。**Hub 与 Worker 不必同机**，也不需要把 Hub 的 Docker Compose 或源码放到 Worker 主机。

在 Worker 主机提前检查环境：

```bash
uname -m
node --version            # 期望 v24.x
docker version            # Docker daemon 必须可用
command -v git tar sha256sum
command -v systemctl      # 可选：仅 systemd 主机需要
```

若 Hub 已部署但无法打开 Admin、专家 Runtime 数据库未初始化或 gRPC 端口未能从 Worker 主机访问，先由 **Hub 管理员**修复服务；Worker 主机部署者不负责构建或修复 Hub 源码。

以下示例使用 `yocto` 专家、`yocto-worker-01` Worker 和 `https://github.com/your-org/yocto-layer.git` 仓库。请将示例仓库、分支、模型、credential ref 和 principal 改为本地实际值。不要把 API Key、Worker credential 或 Git Token 粘贴到聊天、文档或命令历史中。

## 1. 打开专家管理页面

1. 登录 Team Skill Hub Admin。
2. 打开 **专家平台**，页面地址通常为 `/admin/experts`。
3. 页面当前包含以下页签：**专家配置**、**执行配置**、**自动 Reviewer**、**Worker 管理**、**Work Items**、**看板**、**产物中心**、**任务运行记录**、**运行分析**。
4. 如果页面提示 `EXPERT_RUNTIME_DB_NOT_CONFIGURED`，说明 Hub 未配置专家运行时数据库；先修复 Hub 部署配置，不要尝试反复保存表单。

## 2. 创建专家配置

在“专家配置”区域选择创建专家，填写以下字段：

| 字段         | 示例                       | 填写原则                                                      |
| ------------ | -------------------------- | ------------------------------------------------------------- |
| 专家 ID      | `yocto`                    | 稳定、唯一，建议小写英文和连字符；创建后作为调用/路由标识使用 |
| 显示名称     | `Yocto 构建专家`           | 给管理员和用户看的名称                                        |
| Capabilities | `yocto,build,linux`        | 专家能处理的能力标签；多个值用逗号或换行分隔                  |
| Keywords     | `bitbake,recipe,layer,CVE` | 描述典型任务的关键词，帮助自动路由                            |
| 启用         | 勾选                       | 保存后专家配置应处于启用状态                                  |

**模型已迁至 Deployment。** 新建专家仅管理能力、关键词、启停；历史 Expert.modelConfig 暂为 V1 兼容数据。

## 3. 创建执行配置并配置仓库地址

在“执行配置”区域选择创建执行配置，将刚才创建的专家绑定到可访问仓库。

| 字段                                                                                                                     | 示例                                                 | 填写原则                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 执行配置 ID                                                                                                              | `yocto-default`                                      | 唯一、稳定的标识                                                                                            |
| 专家配置                                                                                                                 | `yocto · Yocto 构建专家`                             | 选择第 2 步创建的专家                                                                                       |
| 源码仓库地址                                                                                                             | `https://github.com/your-org/yocto-layer.git`        | 填完整 Git clone URL；不要在 URL 中嵌入用户名、Token 或密码                                                 |
| 分支                                                                                                                     | `main`                                               | 与仓库地址逐行对应；留空默认 `main`                                                                         |
| 仓库凭据引用                                                                                                             | `yocto-github-readonly`                              | 私有仓库填写 Worker 侧配置的凭据引用；公开仓库可留空                                                        |
| Git 代理地址                                                                                                             | `http://proxy-host:7890`                             | 可选；必须是 Worker 可访问的 HTTP/HTTPS 代理，URL 中不能包含认证信息                                        |
| 允许调用者 Principal ID                                                                                                  | `实际的 principal.id`                                | 每行一个；只授权确实需要使用此 Deployment 的调用者                                                          |
| 执行权限上限（Runtime Profile）                                                                                           | `claude-workspace-write` / `claude-readonly`（Codex 为 `codex-workspace-write` / `codex-readonly`） | 选择与 Backend 和读写权限匹配的内置 Profile；代码改动选 `*-workspace-write`，只读分析/评审选 `*-readonly`。这是运行环境上限，任务授权不能突破 `*-readonly` |
| 任务工作区修改授权默认值                                                                                                   | `forbidden`（默认）或 `allowed`                     | 仅为未显式指定任务授权的任务提供默认；任务可显式覆盖。该字段不同于 Runtime Profile 上限；旧 Deployment 未设置时按 `forbidden` 处理 |
| 运行环境（`executor.environment`）                                                                                       | `ephemeral-docker`（默认）或 `ssh-target` + `targetRef` | 默认使用临时 Docker 容器；如需接入已有 Linux 开发机/交叉编译机/测试机，选择 `ssh-target` 并填写/选择目标 `targetRef`（完整教程见第 8.5 节） |
| 启用执行配置                                                                                                             | 勾选                                                 | 只有启用的 Deployment 才能参与任务派发                                                                      |
| Backend / Model                                                                                                          | `codex` + Responses 或 `claude` + Anthropic Messages | 每个 Deployment 单独配置 Backend、Provider、Model、Base URL 和环境变量名                                    |
| 模型 Credential Ref                                                                                                      | `model-readonly`                                     | Worker 本地模型凭据映射，不存 Key 明文                                                                      |
| MCP Profile                                                                                                              | `default`                                            | 推荐配置：默认只选择 Admin 全局 Profile；任务派发时解析为不可变任务快照                                     |
| MCP URL                                                                                                                  | `http://hub.internal:8080/mcp`                       | **仅自定义覆盖时填写**；否则继承 Profile。必须从任务容器（或 SSH 目标机）网络可达，不能用 127.0.0.1 指向外部 Hub |
| MCP Credential Ref                                                                                                       | `skillhub-readonly`                                  | **仅自定义覆盖时填写**；否则继承 Profile。Worker 只保存 credentialRef → 本地 key 文件映射，不保存明文到 Hub |
| MCP Allowed Tools                                                                                                        | 从 Admin 动态工具列表中选择                          | **仅自定义覆盖时填写**；必须是 Profile 允许工具的子集；实际权限仍由 Credential 对应 principal/role 决定     |
| MCP Required                                                                                                             | 继承 / 必需 / 非必需                                 | 默认继承 Profile；仅在 Deployment 有特殊失败策略时覆盖                                                      |

> 说明：可以为一个 Deployment 填多组仓库，仓库 URL、分支、凭据引用、代理地址分别按行对应。不要在凭据引用或代理地址字段里填密钥。

点击“保存执行配置”后，确认列表中的专家、仓库 URL、分支、调用者、Runtime Profile 和启用状态正确。

> **职责边界：** Expert 只描述“是谁/擅长什么”；Deployment 决定 Backend、模型、仓库、Runtime Profile 与 MCP 策略；Worker 只声明自己能执行哪些 Backend/Runtime Profile，并提供本机 credential 映射与 Docker/Git 运行环境。模型选择、MCP Tools 和任务级 URL 不应由 Worker 自行决定。

### 仓库 ID 是什么？

仓库地址由 Admin 页面配置，Worker 会在执行任务时自行 clone/fetch。Hub 会根据仓库 URL 和分支生成内部 `repositoryId`，形式类似 `repo-...`；它不是 GitHub 的仓库数字 ID，也不需要人工猜测。

提交 MCP 任务时，`repositoryId` 必须使用该 Deployment 对应的内部仓库标识。请从执行配置 API/CLI 返回的 Deployment 数据中读取 `repositories[].id`，不要把仓库 URL 或 GitHub 仓库 ID 当成 `repositoryId`。如果 Admin 页面列表只展示 URL，可使用下面的 CLI 查看完整 Deployment 数据：

```bash
docker exec team-skill-hub node dist/src/cli/expert-admin.js list-deployments
```

如果 CLI 提示缺少 `EXPERT_RUNTIME_DB`，请先检查 `docker-compose.expert.yml` 是否已应用并重建/启动 Hub；不要手动指向一个新的空数据库。

### V2 Worker 只读 MCP 安装与测试

1. 在 Admin 的 API Key 页面创建专属身份。只需要读取 Skill/Knowledge/Prompt/Agent/Tool 等内容时，roles 使用 **仅** `worker-mcp-readonly`，不要复用 Admin Key。Hub 的 `tools/list` 会返回完整 MCP 工具目录，但该角色调用写操作时会被服务端拒绝。
2. 安全保存密钥于 Worker 本地受权限保护的文件（`0600`、Worker 可读取），如 `/etc/team-skill-hub-worker/keys/skillhub-readonly`；不要写入 Git、Hub 数据库、任务日志。
3. 在 `worker.env` 设置 `EXPERT_MCP_CREDENTIAL_FILES_JSON='{"skillhub-readonly":"/etc/team-skill-hub-worker/keys/skillhub-readonly"}'`、`EXPERT_MCP_URL=http://hub.internal:8080/mcp`、`EXPERT_RUNTIME_PROFILES=claude-readonly,claude-workspace-write`，并选择匹配执行镜像（或 SSH 目标机 CLI）的 `EXPERT_EXECUTOR_BACKEND`。
4. 执行配置选择 Admin 全局 MCP Profile（默认 `default`）或按 Deployment 覆盖。Admin 工具列表从当前 Hub MCP `tools/list` 动态加载，不再维护固定工具白名单；Deployment 仍不能选择 Profile 未允许的工具。Worker 会在每个任务中生成隔离的 Claude/Codex MCP 配置，而不挂载个人配置或运行开发者 Hook。
5. 发布前从**实际任务容器**测试 Hub DNS/网络、TLS/代理、MCP `tools/list` 和配置中允许的工具。若使用 `worker-mcp-readonly` Key，还应验证写操作返回权限拒绝；若确实需要写工具，应使用具备相应角色/资源权限的专用 Credential，而不是放宽只读 Key。

> 现有版本化 Worker Runtime 是独立发布包，无须 Hub 源码。任务容器不复用开发者完整 Setup，而是由 Worker Runtime 按 Deployment 动态生成最小只读 Claude/Codex MCP 配置。Claude 与 Codex 两种 Backend 的真实 MCP 端到端链路均已验收通过；自动升级/版本分发仍应由发布流程单独管理。

## 4. 在 Worker 主机配置 Git 仓库凭据

公开只读仓库通常不需要此步骤；私有仓库至少需要可读取目标仓库的 Git 凭据。对于 `code_change + merge_request` Workflow，凭据还承担受控工作分支 push 和 GitHub PR / GitLab MR 创建，因此必须按下面的“代码改动与 MR/PR”要求配置写权限。

### 方案 A：SSH key

1. 在 Worker 主机放置专用只读私钥，例如 `/etc/team-skill-hub-worker/keys/yocto-readonly`。
2. 确认公钥已添加到 GitHub/GitLab 对应账号或 Deploy Key。
3. 首次放置私钥时先仅允许 root 访问。若 Worker 尚未安装，先使用以下命令安全保存密钥：

```bash
sudo install -d -o root -g root -m 700 /etc/team-skill-hub-worker/keys
sudo chown root:root /etc/team-skill-hub-worker/keys/yocto-readonly
sudo chmod 600 /etc/team-skill-hub-worker/keys/yocto-readonly
```

4. 安装 Worker 后，Worker 服务以 `expert-worker` 用户和组运行。要让它读取私钥，同时保持 root 管理权，在第 8 节安装完成后执行该节提供的授权命令。不要把私钥设置为全局可读。

5. 在 Worker 环境配置中设置引用映射：

```dotenv
EXPERT_GIT_CREDENTIALS_JSON='{"yocto-github-readonly":"/etc/team-skill-hub-worker/keys/yocto-readonly"}'
```

SSH key 路径必须是 Worker 主机上的绝对路径；仓库地址应使用 `git@github.com:org/repo.git` 形式。

### 方案 B：HTTPS Token

在 Worker 受保护的环境文件中设置 Token 环境变量，并将凭据引用映射到变量名。下面的值只是变量名示例，不是 Token：

```dotenv
YOCTO_GIT_TOKEN=在本机安全地设置实际Token
EXPERT_GIT_CREDENTIALS_JSON='{"yocto-github-readonly":{"type":"https-token","tokenEnv":"YOCTO_GIT_TOKEN"}}'
```

Deployment 的仓库 URL 必须使用 `https://`。Token 本身不要写进 JSON、Git URL 或本手册；`tokenEnv` 只能填写环境变量名。建议 Token 仅有目标仓库只读权限。

### 代码改动与 MR/PR：必须使用可写 HTTPS Token

只读分析可以继续使用 SSH key 或只读 HTTPS Token；但需要自动交付 MR/PR 的代码改动 Workflow 有更严格要求：

1. Repository 的发布策略必须允许 `prepare-commit`、`push-work-branch` 和 `create-change-request`。Admin 中**新仓库默认使用“标准 PR/MR”**；编辑已有 Deployment 时，URL + 基线分支匹配的已有仓库继续保留原发布策略，只有新增仓库自动套用标准 PR/MR。
2. Worker 仍通过 Deployment 的同一个 `credentialRef` 解析 Git 凭据；Token 只保存在 Worker 主机环境中，不回传 Hub，也不会提供给 Claude/Codex Agent。
3. 当前 GitHub/GitLab Change Request Provider 通过托管平台 HTTP API 创建 PR/MR，因此该 `credentialRef` **必须解析为 `type=https-token`**。只有 SSH key 时可以完成 clone/fetch，若 SSH key 本身有写权限也可能完成 Git push，但自动创建 MR/PR 会以 `CHANGE_REQUEST_CREDENTIAL_UNAVAILABLE` fail-close。
4. HTTPS Token 必须同时具备目标仓库工作分支 push 和创建/查询 PR/MR 所需的最小权限；具体 scope 由 GitHub/GitLab 及组织策略决定。不要为了方便授予组织级 Admin 权限。
5. Repository URL 必须使用对应的 GitHub/GitLab HTTPS 地址；当前自动 Change Request Provider 不支持任意未知 Git 托管平台。

示例：

```dotenv
OTA_GIT_WRITE_TOKEN=通过安全方式配置实际Token
EXPERT_GIT_CREDENTIALS_JSON='{"ota-github-write":{"type":"https-token","tokenEnv":"OTA_GIT_WRITE_TOKEN"}}'
```

Deployment 中仓库配置：

```text
credentialRef = ota-github-write
publicationPolicy = 标准 PR/MR
```

正常代码改动流程为：

```text
Implementation
→ Build / Unit Test
→ Review accepted
→ prepare / push work branch（由 owner Worker 执行）
→ 创建 GitHub PR（Worker Host 执行）/ GitLab MR（Hub GitLab Provider 执行）
→ 校验远端 head commit 与 publication commit 完全一致
→ 记录可信 pull_request Evidence
→ change_request_created completion gate
→ Work completed
```

创建 MR/PR 的动作不由任务容器或远端目标机里的 Claude/Codex 执行（GitHub PR 由 **Worker Host Runtime** 创建，GitLab MR 由 **Hub 端 GitLab Change Request Provider** 创建，Worker 会显式拒绝 GitLab MR API 操作）。Agent 不持有 GitHub/GitLab Token，也不应自己调用 `gh pr create`、`glab mr create` 或直接 `curl` 托管平台 API。

如果配置了 Git 代理，代理地址必须从 Worker 主机/Docker 所在网络可达；Windows 上的代理设置不会自动让 WSL2 或 Docker 使用该代理。

## 5. Worker 自动注册、审批与凭据

推荐使用 Bootstrap Token 自动注册。首次启动时 Worker 会向 Hub 注册；默认状态为 `pending`，管理员在 Admin 网页批准后，Worker 自动取得正式 credential 并保存到本机凭据文件。Worker 会先在本机受保护目录生成待交换凭据，再通过配置的 gRPC 连接将凭据提交给 Hub；Hub 只保存凭据的哈希。若交换请求因网络中断未收到响应，Worker 会使用同一个待交换凭据重试，不会因响应丢失而卡死。后续重启不需要再手工复制 `ewc_...`。

### 5.1 配置 Hub 的 Bootstrap Token

在 Hub 部署环境（例如项目根目录受保护的 `.env`）设置一个随机、高熵的部署级 Token：

可在受信任的管理终端生成随机值（不要把生成结果贴到聊天或提交到 Git）：

```bash
openssl rand -hex 32
```

```dotenv
EXPERT_WORKER_BOOTSTRAP_TOKEN=替换为随机生成的长随机字符串
EXPERT_WORKER_BOOTSTRAP_AUTO_APPROVE=false
EXPERT_WORKER_BOOTSTRAP_ALLOWED_CAPABILITIES=ota,yocto
```

`EXPERT_WORKER_BOOTSTRAP_AUTO_APPROVE` 默认必须为 `false`，新 Worker 需要在网页审批。只有在可信的内网部署中，明确设置为 `true` 时才自动激活；自动激活必须同时配置 `EXPERT_WORKER_BOOTSTRAP_ALLOWED_CAPABILITIES`，并且 Worker 申请的所有 capability 都在白名单内。Bootstrap Token 是部署级秘密，不要提交 Git 或写入日志；建议使用 TLS/mTLS 保护跨主机 gRPC 连接。

配置后按项目正常流程重建/启动 Hub，使 gRPC 服务读取这些环境变量。不要在已有生产服务上未经安排直接重启。

### 5.2 Worker 主机配置

Worker Runtime 是宿主机级安装；实际可运行配置必须按 instance 存放：

```text
/etc/team-skill-hub-worker/workers/<instance>.env
```

例如先创建一个 Yocto/Claude Worker：

```bash
sudo /opt/team-skill-hub-worker/current/worker-control.sh init yocto-claude-01

# 推荐：创建 Codex v2 Worker 时直接持久化执行约束
sudo /opt/team-skill-hub-worker/current/worker-control.sh init ota-codex-01 \
  --backend codex \
  --access readonly \
  --docker-network team-skill-hub_default \
  --mcp-credential-ref skillhub-readonly
sudoedit /etc/team-skill-hub-worker/workers/yocto-claude-01.env
sudo chmod 600 /etc/team-skill-hub-worker/workers/yocto-claude-01.env
# init 不接收也不会写入真实 MCP Key；将 Key 单独保存为：
# /etc/team-skill-hub-worker/instances/ota-codex-01/keys/skillhub-readonly
```

填写：

```dotenv
EXPERT_HUB_ADDRESS=hub.internal.example:7443
EXPERT_WORKER_ID=yocto-worker-01
EXPERT_CAPABILITY=yocto
EXPERT_WORKER_BOOTSTRAP_TOKEN=与 Hub 配置相同的部署级 Token
EXPERT_EXECUTOR_BACKEND=claude
EXPERT_RUNTIME_PROFILES=claude-readonly,claude-workspace-write
```

`EXPERT_WORKER_INSTANCE` 由 controller/systemd 自动注入，不要在 env 中手工配置。

使用上述 v2 初始化参数时，controller 会将 backend、runtime profile、Docker network 和 `credentialRef -> instance-local key file` 映射直接写入实例 env；因此 Worker/主机重启后不会回退到模板默认值。真实 MCP Key 仍必须保存在实例私有 key 文件中并使用 `0600` 权限。默认 credential、source、repositories 路径分别位于：

```text
/var/lib/team-skill-hub-worker/<instance>/worker-credential
/var/lib/team-skill-hub-worker/<instance>/source
/var/lib/team-skill-hub-worker/<instance>/repositories
```

Bootstrap Token 只用于首次登记/审批后的凭据交换。正式 credential 保存后，从该实例 env 中删除 `EXPERT_WORKER_BOOTSTRAP_TOKEN`。

### 5.2.1 Runtime Profile 默认值与最小权限

新建 Worker 默认使用 `claude` backend，并启用 `workspace-write` 能力；因此默认同时声明：

```dotenv
EXPERT_EXECUTOR_BACKEND=claude
EXPERT_RUNTIME_PROFILES=claude-readonly,claude-workspace-write
```

这样同一个 Worker 可以领取只读和隔离 Workspace 可写的 Deployment。需要最小权限只读 Worker 时，在初始化时显式选择：

```bash
worker-control.sh init claude-ro-01 --backend claude --access readonly
worker-control.sh init codex-ro-01 --backend codex --access readonly
```

Codex workspace-write Worker 对应 `codex-readonly,codex-workspace-write`。

升级 Worker runtime **不会改写已有实例 env**，因此历史只读 Worker 不会因为升级自动获得写权限；上述默认值只作用于新初始化的实例。

`workspace-write` 不会把 Worker 主机或整个容器改成可写：在临时 Docker 模式下，只有当前 WorkAttempt 的 `/workspace` bind mount 为读写，容器 rootfs、MCP/模型/Git 凭据和配置仍保持只读。Claude 的 `claude-readonly` 开放 `Bash,Read,Glob,Grep`（配合只读挂载或 SSH 只读快照校验防篡改），`claude-workspace-write` 在此基础上增加 `Edit,Write`（共 `Bash,Read,Glob,Grep,Edit,Write`）；Codex 使用 `--sandbox workspace-write`。临时 Docker 模式下 Build/Test 仍由独立只读 Verification 容器执行；SSH 模式下则在远端目标机通过 `flock + setsid` 串行执行。

### 5.3 网页审批和状态管理

1. 打开 `/admin/experts`，切换到 **Worker 管理**。
2. Worker 首次启动后会自动出现在列表中，状态为 `pending`。
3. 核对 Worker ID 和 capabilities 后点击“批准”。
4. Worker 自动交换并保存正式 credential，随后开始正常心跳和领取任务。
5. 不再使用某个 Worker 时，确认没有任务正在运行，再点击“吊销”。

### 5.4 备用方式：手动 CLI

Bootstrap 不适用或需要运维排障时，可在 Hub 主机使用：

```bash
docker exec team-skill-hub node dist/src/cli/expert-worker-admin.js enroll yocto-worker-01 yocto
docker exec team-skill-hub node dist/src/cli/expert-worker-admin.js approve yocto-worker-01
docker exec team-skill-hub node dist/src/cli/expert-worker-admin.js issue-credential yocto-worker-01
```

CLI 签发的凭据可安全写入对应 instance 的 credential 文件。不要在多个 Worker ID 之间共用 credential。

## 6. 领取并校验运行包 / 执行镜像（不构建）

由团队发布方将 **同一批次的 Runtime 与执行镜像** 安全传到 Worker 主机，例如：

```bash
cd /tmp/team-skill-hub-worker-release
sha256sum worker-runtime-0.1.0.tar.gz expert-claude-image-0.1.0.tar
```

Worker 主机只需要制品，不需要 Hub 源码。

## 7. 在 Worker 主机安装共享 Runtime

### 7.0 Hub gRPC：本机与局域网 Worker

Hub 容器内部的 Expert gRPC 监听地址为 `0.0.0.0:7443`，宿主机是否只允许本机访问由 `EXPERT_GRPC_PUBLISH_BIND` 控制。默认保持最小暴露：

```bash
EXPERT_GRPC_PUBLISH_BIND=127.0.0.1
```

同一主机上的 Worker 使用：

```dotenv
EXPERT_HUB_ADDRESS=127.0.0.1:7443
```

如果 Worker 部署在局域网其他机器，在 Hub 主机部署前设置：

```bash
export EXPERT_GRPC_PUBLISH_BIND=0.0.0.0
./deploy-local-wsl2.sh
```

远程 Worker 使用 Hub 主机的局域网地址，例如：

```dotenv
EXPERT_HUB_ADDRESS=192.168.1.100:7443
```

`0.0.0.0` 只表示 Docker/宿主 Linux 对所有接口发布 `7443`，并不代表防火墙或 WSL2 NAT 已自动放行。若 Hub 运行在 WSL2 NAT 模式，局域网客户端通常还需要 Windows 将 LAN `7443` 转发到当前 WSL2 地址，或使用支持局域网入站的 mirrored networking；同时放行 Windows/Linux 防火墙。跨主机使用时应优先启用 Expert gRPC TLS/mTLS，并仅允许受信网段访问 `7443`。

验证宿主侧发布地址：

```bash
docker port team-skill-hub 7443/tcp
ss -lntp | grep ':7443'
```

本机模式应看到 `127.0.0.1:7443`；LAN 模式应看到 `0.0.0.0:7443`（或显式指定的某个 LAN IP）。

### 7.1 安装一次 Runtime

```bash
cd /tmp/team-skill-hub-worker-release
mkdir -p /tmp/team-skill-hub-worker-bootstrap
tar -xzf worker-runtime-0.1.0.tar.gz -C /tmp/team-skill-hub-worker-bootstrap
sudo /tmp/team-skill-hub-worker-bootstrap/install-worker.sh \
  /tmp/team-skill-hub-worker-release/worker-runtime-0.1.0.tar.gz
```

系统模式默认安装目录为 `/opt/team-skill-hub-worker`，需 sudo/root。如需安装到其他磁盘/目录，可指定 `--install-dir`；如主机运行 systemd 但希望完全手动管理 Worker，增加 `--no-systemd`。普通用户模式请不要使用 sudo，并使用 `$HOME` 下的目录，命令见本节后面的“普通用户安装”。该参数会跳过 systemd 探测、unit 安装/修改/清理和所有 `systemctl` 调用：

```bash
sudo /tmp/team-skill-hub-worker-bootstrap/install-worker.sh \
  /tmp/team-skill-hub-worker-release/worker-runtime-0.1.0.tar.gz \
  --install-dir "/data/apps/team-skill-hub worker" --no-systemd
```

安装目录可使用相对或绝对路径（相对路径按执行安装器时的当前目录解析）。系统模式下，`worker-control.sh` 会从自身真实安装位置定位 Runtime，配置和数据分别固定在 `/etc/team-skill-hub-worker` 与 `/var/lib/team-skill-hub-worker`。普通用户模式则把配置和数据放在安装目录下的 `etc/`、`data/`，不访问系统目录。

安装完成后核心布局为：

```text
<install-dir>/current/
<install-dir>/node
/etc/team-skill-hub-worker/worker.env.example
/etc/team-skill-hub-worker/workers/
/etc/team-skill-hub-worker/instances/
/var/lib/team-skill-hub-worker/
/etc/systemd/system/team-skill-hub-worker@.service   # systemd 主机
```

安装器不会自动创建或启动 Worker instance。旧 `/etc/team-skill-hub-worker/worker.env` 不再被读取；在 systemd 自动模式下，若旧固定 `team-skill-hub-worker.service` 仍 active/enabled，安装器会直接停止并要求先 `systemctl disable --now team-skill-hub-worker.service`，避免旧配置继续运行。`--no-systemd` 模式不会检查、停止、删除或修改任何 systemd unit。系统模式安装器会解析一个 `expert-worker` 可执行的 Node.js 24；普通用户模式会解析当前账号可执行的 Node.js 24。两种模式都会固定为 `<install-dir>/node`。systemd 模式会生成指向实际安装目录的 unit；`--no-systemd` 模式不会触碰任何 unit。

### 7.2 导入执行镜像

```bash
sudo docker load -i expert-claude-image-0.1.0.tar
sudo docker image inspect team-skill-hub-expert-claude:0.1.0 \
  --format '{{.RepoTags}} {{.Os}}/{{.Architecture}}'
```

### 7.3 创建一个或多个 Worker instance

```bash
sudo /opt/team-skill-hub-worker/current/worker-control.sh init claude-01
sudo /opt/team-skill-hub-worker/current/worker-control.sh init codex-01 --backend codex
sudo /opt/team-skill-hub-worker/current/worker-control.sh list
```

配置文件分别是：

```text
/etc/team-skill-hub-worker/workers/claude-01.env
/etc/team-skill-hub-worker/workers/codex-01.env
```

密钥文件放在各自：

```text
/etc/team-skill-hub-worker/instances/<instance>/keys/
```

不要让不同 instance 指向同一个 repository checkout。

默认情况下，位于 `/var/lib/team-skill-hub-worker` 下的显式 credential/source/repository 路径必须属于当前 instance。迁移旧部署时如必须短期引用旧全局路径，可显式设置 `EXPERT_ALLOW_MANAGED_PATH_OVERRIDES=true`；迁移完成后应删除该开关。

## 8. 配置、启动和日常管理

### 8.1 配置实例

示例：

```dotenv
EXPERT_HUB_ADDRESS=hub.internal.example:7443
EXPERT_WORKER_ID=yocto-worker-01
EXPERT_CAPABILITY=yocto
EXPERT_ID=yocto
EXPERT_WORKER_BOOTSTRAP_TOKEN=与Hub部署方安全交付的Token
EXPERT_EXECUTOR_BACKEND=claude
EXPERT_RUNTIME_PROFILES=claude-readonly,claude-workspace-write
EXPERT_DOCKER_IMAGE=team-skill-hub-expert-claude:0.1.0
EXPERT_CLAUDE_MAX_TURNS=100
EXPERT_DOCKER_NETWORK=bridge
EXPERT_DOCKER_SECCOMP_PROFILE=default
EXPERT_MODEL_ENV_NAMES=ANTHROPIC_AUTH_TOKEN,HTTPS_PROXY,NO_PROXY
EXPERT_MODEL_CREDENTIAL_REFS_JSON='{"bst-router":"ANTHROPIC_AUTH_TOKEN"}'
ANTHROPIC_AUTH_TOKEN=通过安全方式配置真实模型密钥

# MCP API Key 不直接写入 env。EXPERT_MCP_URL 是 Worker 的默认/fallback 地址；
# 正常情况下任务使用 Deployment 中已解析的 MCP Profile 快照，若快照有 urlOverride 则优先于该默认值。
# Worker 仍只负责 credentialRef -> 本地 key 文件路径映射：
EXPERT_MCP_URL=http://team-skill-hub:8080/mcp
EXPERT_MCP_CREDENTIAL_FILES_JSON='{"skillhub-readonly":"/etc/team-skill-hub-worker/instances/claude-01/keys/skillhub-readonly"}'
# Git credential：只读任务可使用 SSH key；自动 PR/MR 推荐/要求使用 https-token 映射。
# 例如代码改动任务：
# OTA_GIT_WRITE_TOKEN=通过安全方式配置实际Token
# EXPERT_GIT_CREDENTIALS_JSON='{"ota-github-write":{"type":"https-token","tokenEnv":"OTA_GIT_WRITE_TOKEN"}}'
```

默认 credential/source/repositories 会自动使用 instance-local 路径，通常无需显式填写。

Claude Worker 可通过 `EXPERT_CLAUDE_MAX_TURNS` 控制单个任务允许的 Claude CLI 最大回合数，对应 CLI 参数 `--max-turns`。默认值为 `100`，必须是大于等于 `1` 的安全整数；Team Skill Hub 不再额外设置固定最大值，具体可接受范围由 Claude CLI 自身决定。非法值会在 Worker 配置加载阶段被拒绝。它只影响 Claude 后端，与任务整体超时 `EXPERT_TASK_TIMEOUT_MS` 相互独立。修改后需重启对应 Worker instance 才会生效。

#### 8.1.1 配置 MCP API Key

推荐先在 Admin 的全局 MCP Profile（通常为 `default`）中维护 URL、credentialRef、Allowed Tools 与 Required，再让 Deployment 仅引用该 Profile。只有 Deployment 明确开启“自定义覆盖”时，才单独保存 URL / credentialRef / Tools / Required 覆盖值。

假设最终解析后的任务 MCP 配置使用 credentialRef：

```text
skillhub-readonly
```

则 `claude-01` 的 env 只需要保证默认 URL（作为未提供 `urlOverride` 时的 fallback）和 credential 文件映射可用：

```dotenv
EXPERT_MCP_URL=http://team-skill-hub:8080/mcp
EXPERT_MCP_CREDENTIAL_FILES_JSON='{"skillhub-readonly":"/etc/team-skill-hub-worker/instances/claude-01/keys/skillhub-readonly"}'
```

真正的 API Key 写入 instance 私有文件，不放到 env：

```bash
sudo install -d -o root -g expert-worker -m 0750 \
  /etc/team-skill-hub-worker/instances/claude-01/keys

printf '%s\n' '实际的 Skill Hub API Key' | \
  sudo tee /etc/team-skill-hub-worker/instances/claude-01/keys/skillhub-readonly >/dev/null

sudo chown expert-worker:expert-worker \
  /etc/team-skill-hub-worker/instances/claude-01/keys/skillhub-readonly
sudo chmod 600 \
  /etc/team-skill-hub-worker/instances/claude-01/keys/skillhub-readonly
```

映射关系是：

```text
Deployment.mcp.credentialRef = skillhub-readonly
            ↓
EXPERT_MCP_CREDENTIAL_FILES_JSON
            ↓
/etc/team-skill-hub-worker/instances/claude-01/keys/skillhub-readonly
            ↓
实际 MCP API Key
```

如果创建的是 `codex-01`，路径也必须替换成 `/instances/codex-01/keys/...`。不同 Worker instance 不应共用同一个 key 文件路径。

> **关于全局 MCP Profile 继承与覆盖：**
> 执行配置默认只选择全局 MCP Profile（通常为 `default`），不重复保存 URL、Credential、Tools 和 Required。Worker 派发任务时会读取 Profile 当前值，并把解析后的完整配置写入任务快照。Profile 后续更新只影响新任务，不改变已排队/运行任务的快照。如确有特殊需要，可开启执行配置中的「自定义覆盖」：URL、Credential、Tools 均为可选覆盖项，Tools 覆盖必须是 Profile 允许工具的子集，Required 可选择继承、必需或非必需。历史执行配置中已有的 MCP 字段会按显式覆盖兼容加载。

### 8.1.2 Workspace 与 Agent Session 持久化

Work Orchestration 下，Workspace 不再只是一次性的源码 clone。逻辑 Workspace 创建时先进入 `allocating`，Worker 完成仓库准备并上报 `workspace.ready` 后才进入 `ready` 并记录 owner Worker/path。后续 continuation/retry 优先回到该 owner Worker；Phase 1 不做跨 Worker 的隐式 Workspace 迁移，owner 不可用时会 fail-close 为 `blocked(workspace_unavailable)`。

对于带 Workspace 的 Claude/Codex 任务，Worker 会在 Workspace 相邻目录维护 `.runtime-session/<backend>`，并仅把它 bind mount 到容器内 `/home/expert/.claude` 或 `/home/expert/.codex`。Hub 持久化的是受约束的 `runtimeSessionId`，后续新 Run 使用 Claude `--resume` 或 Codex `exec resume` 恢复同一 Agent session。不要手工复制、共享或跨 Worker 迁移该目录，也不要把它放进发布制品或 Git。

### 8.1.3 自动创建 GitHub PR / GitLab MR

代码改动 Workflow 在 Review 通过并完成工作分支 push 后，会创建一个 durable Change Request intent：GitHub PR 由原 publication 的 owner Worker 通过 Git Provider Adapter 创建或查找；GitLab MR 由 Hub 端 GitLab Change Request Provider 统一创建或查找（Worker 会显式拒绝执行 GitLab MR API 操作）。

这条链路具有以下约束：

- **幂等恢复：** GitHub 创建返回重复/冲突时会按 head/base 查找已有 PR；GitLab 会按 source/target 查找已有 MR。Worker 或 Hub 在“远端已创建、结果尚未持久化”之间崩溃时，重试应复用同一个 PR/MR，而不是重复创建。
- **版本绑定：** Provider 返回后必须验证远端 head commit 等于已经 push 的 publication commit，目标分支也必须与 Deployment 快照一致；不一致时以 `CHANGE_REQUEST_HEAD_MISMATCH` / `CHANGE_REQUEST_BASE_MISMATCH` fail-close，不记录通过 Evidence。
- **可信 Evidence：** 成功后 Hub 记录 `pull_request` Evidence，来源为外部/Worker 验证，不接受 Agent 自报来满足 `change_request_created`。
- **不自动 Merge：** Provider 只创建、查找或必要时重新打开 Change Request，没有自动 approve/merge 能力；最终 Review/Merge 仍在 GitHub/GitLab 完成。
- **恢复已有 pushed publication：** 升级到支持 Change Request 的 Runtime/Hub 后，已经处于 `pushed` 且 Review accepted 的 publication 可以由 reconciliation 补建 MR/PR，不需要重新运行 Expert、Build/Test、Review、Commit 或 Push。

创建成功后可在 Admin 查看：

- **Work Items → Work 详情 → 代码变更请求**：显示 GitHub PR / GitLab MR、编号、状态、源分支 → 目标分支、head commit 和可点击链接。
- **任务运行记录 → Expert Task 详情 → 关联 Work / MR/PR**：显示所属 Work 和同一个 MR/PR 入口。

因此日常验收不需要再手工进入仓库搜索分支或 PR/MR。

### 8.2 systemd 主机

```bash
sudo systemctl enable --now team-skill-hub-worker@claude-01
sudo systemctl status team-skill-hub-worker@claude-01 --no-pager
sudo journalctl -u team-skill-hub-worker@claude-01 -n 80 --no-pager
```

多个 instance 可独立启停。

### 8.3 手动管理（无 systemd，或显式使用 `--no-systemd`）

如果主机没有 systemd，安装器会自动输出手动命令；如果主机有 systemd 但希望手动管理，安装时指定 `--no-systemd`。安装器会在 Runtime 目录写入手动模式标记，`worker-control.sh` 不会再探测或调用 systemctl。

以下以默认安装目录为例；自定义目录时将路径替换为安装时指定的目录：

```bash
sudo /opt/team-skill-hub-worker/current/worker-control.sh start claude-01
sudo /opt/team-skill-hub-worker/current/worker-control.sh status claude-01
sudo /opt/team-skill-hub-worker/current/worker-control.sh logs claude-01
sudo /opt/team-skill-hub-worker/current/worker-control.sh stop claude-01
```

`worker-control.sh` 会根据自身真实路径定位 `current`、release 和安装目录中的 Node，不依赖执行命令时所在的当前目录。配置仍保存在 `/etc/team-skill-hub-worker`，运行数据仍保存在 `/var/lib/team-skill-hub-worker`。

查看整机 Worker：

```bash
sudo /opt/team-skill-hub-worker/current/worker-control.sh list
sudo /opt/team-skill-hub-worker/current/worker-control.sh list --json
```

一个坏配置只会显示为 `invalid-config`，不会阻塞其他 Worker inventory。列表绝不显示 token、credential 或 key 内容。

### 8.4 首次批准后

在 Hub 的 `/admin/experts` → **Worker 管理**批准 Worker 后，确认对应实例：

```text
/var/lib/team-skill-hub-worker/<instance>/worker-credential
```

已生成，然后从该实例 env 移除 Bootstrap Token。

日常检查示例：

```bash
sudo /opt/team-skill-hub-worker/current/worker-control.sh list
sudo systemctl status team-skill-hub-worker@claude-01 --no-pager
sudo journalctl -u team-skill-hub-worker@claude-01 -f
```

升级需要发布方提供**新版本 Runtime 包与配套 Image**，由管理员安排任务排空/维护窗口后重复第 6～7 节；先导入新镜像，确认环境中的 `EXPERT_DOCKER_IMAGE` 指向新 tag，再重启 Worker 服务并完成一条只读任务验收。安装器使用 `/opt/team-skill-hub-worker/releases/<version>/` 与 `current` 软链接，便于保留旧 Runtime 作为回滚候选，但**切换旧版本前需一并恢复与其兼容的镜像 tag、配置和所需数据库/协议兼容性**，不能只改软链接就认定完成回滚。

完成注册后，在 Admin → **专家平台** → **任务运行记录** 中可查看任务状态、Run、Worker 及执行阶段；在 **Work Items** 中查看 WorkAttempt、Evidence、Publication、MR/PR 与 Completion Gate。代码改动任务创建 MR/PR 后，Work 详情和 Expert Task 详情都会提供可点击的 GitHub/GitLab 入口。

## 8.5 配置 SSH 远端目标机执行器（`ssh-target`）

除了默认的临时 Docker 模式（`ephemeral-docker`），Team Skill Hub 支持通过 OpenSSH 直接接入**已有的 Linux 开发机、交叉编译服务器、Yocto 工程机或测试机**（`ssh-target`）。当前 SSH 目标机模式支持 `claude` 后端，并完整支持开发、编译、测试、共享 Claude 只读评审、临时索引 Commit/Push、MR 与安全清理。

### 8.5.1 适用场景与三层配置边界

| 配置层 | 存放位置 | 负责内容 | 安全约束 |
| --- | --- | --- | --- |
| **1. Hub 执行配置（Deployment）** | Admin `/admin/experts` → **执行配置**（`executor.environment`） | 仅选择 `{ "kind": "ssh-target", "targetRef": "<目标名>" }` 与仓库、模型、MCP 策略 | Hub 数据库**不存** SSH 私钥、`known_hosts`、账号或构建命令原文 |
| **2. Worker 实例环境文件** | `/etc/team-skill-hub-worker/workers/<instance>.env` | 通过 `EXPERT_SSH_TARGETS_FILE` 指定目标机清单 JSON 路径，并配置 `claude` 后端、profile、模型/MCP/Git 凭据 | `0600`，`expert-worker:expert-worker` |
| **3. SSH 目标机清单 JSON** | 例如 `/etc/team-skill-hub-worker/ssh-targets.json` | 维护连接参数（`host`/`port`/`user`/`privateKeyPath`/`knownHostsPath`）、工程路径（`workspacePath`/`repositoryPath`/`buildDir`/`stateDir`/`tmpDir`/`sharedCacheDir`）、`envSetupCommand` 与 `commands` | `0600`，`expert-worker:expert-worker`；启动时自动探测并向 Hub 同步脱敏能力摘要 |

**现场保护约定（与临时 Docker 的核心区别）：**

- 平台默认直接进入目标机上已有的 `workspacePath`，记录当前 `HEAD` / 分支或 detached 状态作为基线；**不自动 clone、不切分支、不创建 worktree、不自动 `git reset`/`git checkout`**。
- 发布使用临时 `GIT_INDEX_FILE` + `git commit-tree` 生成独立发布提交并推送工作分支，**不会修改目标机用户的 `HEAD`、当前分支或 Git 索引**。
- 无论 `removeWorkspace` 取何值，SSH 目标机的清理**始终按 `removeWorkspace=false` 执行**，只清除平台登记的临时目录、凭据和会话检查点，绝不删除源码目录、子仓库、构建目录或共享缓存。

### 8.5.2 目标机前置条件与 SSH 密钥准备

在**远端目标机**确认：

1. 使用**非 root 专用服务账号**（如 `builder`）；Worker 默认拒绝 `root` 登录（除非配置显式 `"allowRoot": true`）。
2. 目标机已安装 `git`、`flock`、`setsid` 和 `claude` CLI（若不在默认 `PATH`，可在清单中用 `cliPaths.claude` 指定绝对路径），以及工程构建/测试工具（如 `cmake`、`ctest`、`ninja`、`gcc` 或 Yocto SDK）。
3. 目标机已预先存在工程目录 `workspacePath`（以及目标 Git 仓库）且该账号有读写权限；如使用私有 Git 推送或 MCP，目标机需能访问对应 Git 远端与 Hub MCP URL。

在 **Worker 主机**生成专用密钥并写入严格校验的 `known_hosts`（Worker 强制启用 `BatchMode=yes`、`StrictHostKeyChecking=yes`、`IdentitiesOnly=yes`、`ServerAliveInterval=15`、`ServerAliveCountMax=3`）：

```bash
sudo install -d -o expert-worker -g expert-worker -m 700 \
  /etc/team-skill-hub-worker/keys/ssh-build-01

# 生成专用无口令 SSH 密钥（公钥追加到目标机 ~/.ssh/authorized_keys）
sudo ssh-keygen -t ed25519 -N '' -C "skillhub-ssh-build-01" \
  -f /etc/team-skill-hub-worker/keys/ssh-build-01/id_ed25519

# 提前采集目标机主机指纹并核对（示例端口 22）
sudo ssh-keyscan -p 22 10.0.0.25 | \
  sudo tee /etc/team-skill-hub-worker/keys/ssh-build-01/known_hosts >/dev/null

sudo chown expert-worker:expert-worker \
  /etc/team-skill-hub-worker/keys/ssh-build-01/id_ed25519 \
  /etc/team-skill-hub-worker/keys/ssh-build-01/id_ed25519.pub \
  /etc/team-skill-hub-worker/keys/ssh-build-01/known_hosts
sudo chmod 600 \
  /etc/team-skill-hub-worker/keys/ssh-build-01/id_ed25519 \
  /etc/team-skill-hub-worker/keys/ssh-build-01/known_hosts
```

### 8.5.3 编写 SSH 目标机清单 JSON（`EXPERT_SSH_TARGETS_FILE`）

#### 示例 1：单仓库 C / CMake / CTest 工程

```json
{
  "targets": [
    {
      "targetRef": "ssh-demo-cmake",
      "host": "10.0.0.25",
      "port": 22,
      "user": "builder",
      "privateKeyPath": "/etc/team-skill-hub-worker/keys/ssh-build-01/id_ed25519",
      "knownHostsPath": "/etc/team-skill-hub-worker/keys/ssh-build-01/known_hosts",
      "workspacePath": "/data/workspace/demo-app",
      "repositoryPath": ".",
      "buildDir": "/var/tmp/team-skill-hub-ssh/demo-cmake-build",
      "stateDir": "/var/tmp/team-skill-hub-ssh",
      "tmpDir": "/var/tmp/team-skill-hub-ssh/tmp",
      "allowRoot": false,
      "commands": {
        "build": {
          "argv": [
            "bash",
            "-lc",
            "set -euo pipefail; mkdir -p \"$SKILLHUB_BUILD_DIR\"; cmake -S \"$SKILLHUB_WORKSPACE\" -B \"$SKILLHUB_BUILD_DIR\" -G Ninja -DCMAKE_BUILD_TYPE=Debug; cmake --build \"$SKILLHUB_BUILD_DIR\" --parallel 2"
          ]
        },
        "unitTest": {
          "argv": [
            "bash",
            "-lc",
            "set -euo pipefail; ctest --test-dir \"$SKILLHUB_BUILD_DIR\" --output-on-failure --no-tests=error"
          ],
          "method": { "framework": "ctest" }
        }
      }
    }
  ]
}
```

#### 示例 2：大型/Yocto 工程单子仓模式（工程根编译，仅针对单个子仓库发布 MR）

> **注意**：下面的 `repositoryPath` 仅覆盖**单个**子仓库。如果你的工程需要在一个 WorkItem 内同时修改多个 Git 仓库/Layer 并分别创建多个 MR，请不要使用 `repositoryPath`，直接按 **[第 8.6 节（多仓库 / 多 Layer 工程配置）](#86-多仓库--多-layer-工程配置yocto--repo-工作区)** 使用 `editablePaths`。

```json
{
  "targets": [
    {
      "targetRef": "project-a-yocto",
      "host": "10.0.0.30",
      "port": 22,
      "user": "builder",
      "privateKeyPath": "/etc/team-skill-hub-worker/keys/ssh-build-01/id_ed25519",
      "knownHostsPath": "/etc/team-skill-hub-worker/keys/ssh-build-01/known_hosts",
      "workspacePath": "/data/workspace/project-a",
      "repositoryPath": "middleware/ota",
      "buildDir": "/data/workspace/project-a/build",
      "sharedCacheDir": "/data/cache/yocto-project-a",
      "stateDir": "/var/tmp/team-skill-hub-ssh/project-a",
      "tmpDir": "/var/tmp/team-skill-hub-ssh/project-a/tmp",
      "envSetupCommand": "source ./envsetup.sh",
      "cliPaths": {
        "claude": "/usr/local/bin/claude"
      },
      "allowRoot": false,
      "commands": {
        "build": { "argv": ["bash", "./build.sh"], "timeoutMs": 1200000 },
        "unitTest": { "argv": ["bash", "./test.sh", "unit"], "method": { "framework": "ctest" } },
        "integrationTest": { "argv": ["bash", "./test.sh", "integration"] }
      }
    }
  ]
}
```

保存后设置权限：

```bash
sudo chown expert-worker:expert-worker /etc/team-skill-hub-worker/ssh-targets.json
sudo chmod 600 /etc/team-skill-hub-worker/ssh-targets.json
```

**`commands` 自动补全默认值（只需填 `argv`）：**

| 配置键 | 自动生成 `id` | 自动生成 `evidenceType` | 默认 `timeoutMs` |
| --- | --- | --- | ---: |
| `commands.build` | `build` | `build` | `600000`（10 分钟） |
| `commands.unitTest` | `unit-test` | `unit_test` | `900000`（15 分钟） |
| `commands.integrationTest` | `integration-test` | `integration_test` | `1800000`（30 分钟） |

- `argv` 为 1～64 个非空字符串数组，按参数数组执行；若直接调用 `ctest` / `ctest.exe` 会自动识别 `method: { framework: "ctest" }`，通过 shell/脚本封装时需显式声明 `"method": { "framework": "ctest" }`。
- `timeoutMs` 可按阶段覆盖（100～3600000 毫秒整数）；省略与显式填默认值得到的 `targetConfigRevision` 完全相同。
- 所有阶段默认从工程根目录 `workspacePath` 执行（配置了 `envSetupCommand` 时先加载）；`repositoryPath` 只定位目标 Git 子仓库用于变更摘要、评审和发布。

**自动注入到远端执行的环境变量：**

| 环境变量 | 含义 |
| --- | --- |
| `SKILLHUB_WORKSPACE` | 目标机 `workspacePath` 真实绝对路径 |
| `SKILLHUB_REPOSITORY` | 解析后的目标 Git 仓库路径（默认同 `workspacePath`） |
| `SKILLHUB_BUILD_DIR` | 配置了 `buildDir` 时注入 |
| `SKILLHUB_TMP_DIR` | 平台受管运行临时目录（`<tmpDir>/runs/<workspaceKey>/<runId>`） |
| `SKILLHUB_SHARED_CACHE_DIR` | 配置了 `sharedCacheDir` 时注入 |

### 8.5.4 配置并启动 SSH Worker Instance

```bash
sudo /opt/team-skill-hub-worker/current/worker-control.sh init ssh-e2e-01
sudoedit /etc/team-skill-hub-worker/workers/ssh-e2e-01.env
sudo chmod 600 /etc/team-skill-hub-worker/workers/ssh-e2e-01.env
```

关键配置项（其余 Hub/Bootstrap/模型/MCP 配置与第 8.1 节相同）：

```dotenv
EXPERT_WORKER_ID=ssh-e2e-worker-01
EXPERT_CAPABILITY=ota
EXPERT_ID=ota
EXPERT_EXECUTOR_BACKEND=claude
# 同时启用 SSH 开发与共享只读评审时，必须同时声明两个 Profile
EXPERT_RUNTIME_PROFILES=claude-readonly,claude-workspace-write
EXPERT_SSH_TARGETS_FILE=/etc/team-skill-hub-worker/ssh-targets.json
# 自动 Push 与创建 MR 需要 https-token 凭据映射
GITLAB_E2E_TOKEN=通过安全方式配置实际Token
EXPERT_GIT_CREDENTIALS_JSON='{"gitlab-e2e":{"type":"https-token","tokenEnv":"GITLAB_E2E_TOKEN"}}'
```

启动或重启 Worker（修改 `ssh-targets.json` 或 env 后需重启）：

```bash
sudo /opt/team-skill-hub-worker/current/worker-control.sh restart ssh-e2e-01
# systemd 主机使用：sudo systemctl restart team-skill-hub-worker@ssh-e2e-01
```

Worker 启动时会先扫描并补清本地恢复日志 `ssh-recovery-records.json` 中的残留临时目录，再对每个目标执行 `preflight` 探测并调用 `SyncTargetCapabilities` 向 Hub 同步可用状态、CLI 集合、验证阶段与 `targetConfigRevision`（不包含私钥和命令原文）。可通过 Admin 页面或管理员 API `GET /admin/api/expert-config/ssh-targets` 查看同步结果。

### 8.5.5 在 Admin 页面创建 SSH Deployment（含多项目路由与共享 Reviewer）

1. 打开 `/admin/experts` → **执行配置** → **新建执行配置**（或编辑已有配置）。
2. **执行环境**选择 **`ssh-target`**，在 `targetRef` 输入框中从下拉建议（来自 `/admin/api/expert-config/ssh-targets`）选择目标，例如 `ssh-demo-cmake`。界面会实时预览目标状态、所属 Worker、CLI、验证阶段与阻塞原因。
3. 保存时 Hub 会检查 `targetRef` 是否在全局唯一归属单个 Worker；若被多个在线 Worker 同时声明，保存会返回 HTTP `409 SSH_TARGET_CONFLICT`。
4. **验证策略优先级**：
   - 留空仓库的 `verificationPolicy` 时，自动继承该 SSH 目标机声明的 `commands.build` / `unitTest` / `integrationTest`（以 Hub 内部 `target_command` 冻结到 DAG 中）。
   - 如果仓库配置了显式非空 `verificationPolicy`，则整体优先，不与 Worker `commands` 拼接。
5. **一个专家对应多个项目工程（如多套 Yocto）**：为同一个 Expert 创建多条 Deployment（如 `yocto-project-a` → `project-a-yocto`、`yocto-project-b` → `project-b-yocto`），在触发任务或 GitLab 映射中指定对应 `deploymentId`。不同目标机拥有独立租约，可并行执行且互不队首阻塞。
6. **共享 Claude Reviewer 自动继承**：若 Admin **自动 Reviewer** 配置为默认 Docker 的 `claude` 只读 Deployment（如 `auto-reviewer`），运行 SSH 工作流时会自动继承该 WorkItem 的 SSH 绑定并路由到同一 `ownerWorkerId`。要求该 Worker 支持 `claude` 后端、同时具备开发与 `claude-readonly` 两个 Profile、且目标机探测到 `claude` CLI；否则会在规划期直接 `blocked` 并给出缺项原因。

### 8.5.6 运行特性与验收检查清单

- **实时活动流**：SSH 远端 Claude 开发与只读评审默认使用 `--output-format stream-json --verbose`，实时向 Hub 上报 `model.started`、`model.active`、`model.output`、`tool.activity`、`model.completed`、`model.usage`。
- **会话检查点与角色隔离**：仅 `developer` 角色按 `workspaceKey/developer/<taskId>/gen-<N>` 在仓库外白名单保存/恢复会话文件（`0700`/`0600`，排除凭据/配置/历史/符号链接，缺失或不匹配明确报错）；`reviewer` 固定 `--no-session-persistence`，与开发会话完全隔离。
- **预存脏修改隔离**：`prepareWorkspace` 冻结初始 `initialDirtyDigests`；自动发布时自动排除未触碰的预存脏文件（不夹带进 MR），若任务改动了预存脏文件则以 `PUBLICATION_PREEXISTING_DIRTY_CONFLICT` 阻塞核对。
- **只读快照校验**：Reviewer 执行前后逐仓采集 `HEAD`、`GIT_OPTIONAL_LOCKS=0 git ls-files --stage -z | sha256sum`（不运行会尝试创建 `index.lock` 的 `git write-tree`）与文件内容摘要，同时检查未合并索引；即使同名文件或状态不变，只要内容变化或只读采集异常就会以 `READ_ONLY_WORKSPACE_MODIFIED` / `READ_ONLY_SNAPSHOT_FAILED` 拒绝发布。
- **双层租约与故障隔离**：所有任务、发布、清理请求与完成回执均校验操作代次 + 目标机租约代次；超时/取消经第二条 SSH 连接核对 `PGID + lstart` 终止远端进程组，无法确认停止时上报 `REMOTE_CANCEL_UNCONFIRMED` 并隔离目标（`quarantined=1`）。

快速验收清单：

- [ ] `GET /admin/api/expert-config/ssh-targets` 中目标为 `ready`，`clis` 包含 `claude`，`stages` 与配置一致。
- [ ] 从真实 GitLab Issue（带触发标签）或 `submit_work` 触发，WorkItem 在 Admin **Work Items** 可见并走完 `agent → build → unit-test → review → publication → MR → completed`。
- [ ] 任务运行记录中可见实时 `stream-json` 活动事件；开发与评审使用不同的 `runtime_session_id`。
- [ ] 远端原 `HEAD`、分支、构建目录与预存未触碰脏文件保持不变；无残留 `model.env` / `mcp.json` / `askpass-*.sh`；`work_workspace_cleanup_requests` 记录为 `remove_workspace=0`、`status=succeeded`。

## 8.6 多仓库 / 多 Layer 工程配置（Yocto / `repo` 工作区）

当一个工程包含多个独立 Git 仓库（例如 Android `repo` 管理的 Yocto 工程，含主仓、BSP 子仓、公共 Layer 子仓与只读第三方嵌套仓），且需要在一个 WorkItem 内完成**跨仓修改 → 联合编译/测试 → 共享 Claude Reviewer 评审 → 每个有改动仓库各自创建 MR 并互链 → Issue 回写**时，使用多仓库 Workspace 模式。

### 8.6.1 核心概念与单仓模式的区别

| 维度 | 单仓库模式（`repositoryPath`） | 多仓库模式（`editablePaths` + `workspaceRepositories`） |
| --- | --- | --- |
| 目标机配置字段 | `repositoryPath`（单字符串） | `editablePaths`（非空相对路径数组，**与 `repositoryPath` 互斥**） |
| 物理工作区归属 | SSH 目标不删源码；Docker 默认临时 clone | `ownership = external`、`cleanup_policy = retain`，跳过 clone/checkout，直接复用已有工程树 |
| 写入边界 | 整个目标仓库可写 | **按角色隔离**：Developer 仅允许写授权 `editablePaths`；其余源码、只读嵌套仓、`.git` 与上层 `.repo` 只读 |
| 变更与验证版本 | 单仓 commit 或单仓 summary | 跨仓聚合 `workspaceChangeSummary` 与复合 `subjectRevision`（`workspace:<sha256>`）；验证前后与跨步骤均做检查点/漂移校验 |
| 交付与 MR | 单个仓库 1 个 MR | 联合评审通过后冻结交付批次（`FrozenDeliveryBatch`）；**每个有净增量的仓库各自推分支并建 MR**，零改动仓跳过 |
| 现场恢复 | 无方案 C 恢复记录 | **方案 C 默认保留现场**；基线冻结时自动上传恢复制品并注册 `WorkspaceRestoreRecord`，用户可在 Admin 预览/恢复 |

### 8.6.2 步骤 1：配置 SSH 目标机清单（`editablePaths`）

在 Worker 主机的 SSH 目标机清单 JSON（例如 `/etc/team-skill-hub-worker/ssh-targets-multi-repo.json`）中，用 **`editablePaths`** 替代 `repositoryPath`：

```json
{
  "targets": [
    {
      "targetRef": "yocto-demo-ssh-live",
      "host": "10.0.0.30",
      "port": 22,
      "user": "builder",
      "privateKeyPath": "/etc/team-skill-hub-worker/keys/multi-repo-ssh-01/id_ed25519",
      "knownHostsPath": "/etc/team-skill-hub-worker/keys/multi-repo-ssh-01/known_hosts",
      "workspacePath": "/srv/yocto/demo",
      "editablePaths": ["meta-app", "bsp/meta-board", "meta-common"],
      "buildDir": "/srv/yocto/demo/build",
      "stateDir": "/var/tmp/team-skill-hub-ssh-state",
      "tmpDir": "/var/tmp/team-skill-hub-ssh-state/tmp",
      "envSetupCommand": "source ./envsetup.sh",
      "cliPaths": {
        "claude": "/usr/local/bin/claude"
      },
      "allowRoot": false,
      "commands": {
        "build": { "argv": ["make", "-B", "all"], "timeoutMs": 600000 },
        "unitTest": { "argv": ["bash", "tests/check-output.sh"], "timeoutMs": 600000 }
      }
    }
  ]
}
```

配置约束：

- `editablePaths` 必须是非空数组，元素均为相对于 `workspacePath` 的规范子目录路径；**禁止**绝对路径、`..`、不存在的目录、符号链接逃逸工作区、或指向 `.git`/`.repo`。
- `editablePaths` 与 `repositoryPath` **互斥**，同一目标不能同时填写。
- `sandboxMode`（可选，默认 `"auto"`）：控制 SSH 多仓库隔离方式：
  - `"auto"`（默认推荐）：优先自动探测目标机是否支持无特权 Linux `unshare` 挂载命名空间沙箱；支持则直接启用内置零配置沙箱，不支持时自动回退到 OS 账号 / ACL 探针。
  - `"unshare"`：强制启用内置 `unshare` 挂载命名空间沙箱；若目标机内核禁用 unprivileged userns，则直接 `MULTI_REPO_ISOLATION_UNAVAILABLE` 拦截，不回退。
  - `"os-account"`：跳过 `unshare` 探测，始终使用宿主机 OS 账号 / POSIX ACL 权限边界。
- 平台通过 `realpath` 与 `git rev-parse --show-toplevel` 自动把每个目录归属到对应的 Git 仓库根；父目录授权**不会**渗透到内部独立嵌套仓库（例如未授权的 `vendor/` 只读嵌套仓会被自动识别并排除出父仓 untracked 枚举，不会触发 `UNSUPPORTED_WORKSPACE_CHANGE_TYPE`）。
- 同一 Git 仓库下多个 Layer 目录会自动合并为同一仓库的可写范围，最终只生成一个 MR。

### 8.6.3 步骤 2：目标机权限隔离（SSH 入口）

#### 默认零配置方案（推荐）：内置 Linux `unshare` 挂载命名空间沙箱（`sandboxMode: "auto"`）

只要目标 Linux 主机支持无特权 user namespace（Ubuntu / Debian / WSL2 / 大多数现代 Linux 默认开启），**无需新建 Linux 账号，无需执行任何 `setfacl` / `chown` / `chmod`**，直接使用你日常编译 Yocto 的**普通非 root 开发账号**作为 `ssh-targets-multi-repo.json` 的 `user` 即可：

- **工作原理（两级嵌套非特权 `unshare`）**：
  1. 外层 `unshare -r -m` 在当前命令专属的挂载命名空间内，将整个 `workspacePath` 以只读（`ro,bind`）挂载；
  2. 按角色仅将本次授权的目录重新挂载为可写（`rw,bind`）：`developer` 可写 `editablePaths` 与 `buildDir`，`build`/`test` 仅可写 `buildDir`，`reviewer` 全程只读；
  3. 最后将 `.git`、上层 `.repo` 及各独立子仓 `.git`（如 `meta-common/.git`）再次叠加只读挂载（`EROFS`），彻底阻断对 Git 元数据的修改；
  4. 通过 `exec unshare -U --map-user=<原UID> --map-group=<原GID>` 降权回原普通账号 UID/GID 后再执行实际命令——既满足 **Yocto `bitbake` 禁止 root 运行** 的要求，又阻止子进程通过 `mount -o remount,rw` 逃逸，且不影响目标机上其他任何终端会话。
- **角色自动隔离**：`build` 与 `reviewer` 自动将 `editablePaths` 锁定为只读，**无需**配置额外只读账号 `roleUsers`。
- **`build/` 位于 `workspacePath` 下**：直接配置 `"buildDir": "/srv/yocto/demo/build"`（确保该目录已 `mkdir -p` 存在，且若根目录是 Git 仓则已加入 `.gitignore`），沙箱会自动把 `buildDir` 单独挂为可写；同样支持通过 `sharedCacheDir` 指定工作区外或工作区内的 Yocto `sstate-cache`/`downloads`。

可在目标机用普通账号执行一行命令确认内核是否支持：

```bash
unshare -r -m bash -c 'mount --make-rprivate / && exec unshare -U --map-user="$(id -u)" --map-group="$(id -g)" id -u'
```

输出当前普通用户的非零 UID 即表示支持（`sandboxMode: "auto"` 会自动启用，无需额外配置）。

---

#### 备选方案：目标机禁用 userns 时使用专用 SSH 账号 + POSIX ACL（`sandboxMode: "os-account"`）

如果目标机内核禁用了无特权 user namespace（例如受限容器或 `kernel.unprivileged_userns_clone=0`），Worker 在 `sandboxMode: "auto"` 下会自动回退到 OS 账号探针（也可显式设置 `"sandboxMode": "os-account"`）。此时在启动任何写任务前，Worker 会执行 `verifySshRoleWriteBoundary` 对未授权路径做 `test -w` 探测（fail-close）：
- `<workspacePath>`（工作区根目录，仅 `developer` 角色）
- `<workspacePath>/.git` 与 `<workspacePath 上级>/.repo`
- 每个授权仓库的 `<repoRoot>/.git`
- 若配置了 `roleUsers.<role>` 或开启 `EXPERT_SSH_STRICT_READONLY_PROBES=true`，`build`/`reviewer` 还会额外校验 `editablePaths` 不可写。

> **注意**：在 `os-account` 回退模式下，切勿直接使用拥有整棵 Yocto 源码树写权限的日常开发账号作为 SSH target 的 `user`，否则上述探针会检测到 `.git`/根目录可写并直接以 `MULTI_REPO_ISOLATION_UNAVAILABLE` 拦截。

接入已有 Yocto 工程（不改原工程属主，假设原开发账号为 `devuser`，新专用账号为 `skillhub_dev`）：

1. **在目标机创建专用 SSH 账号** `skillhub_dev`（非 root，配置公钥登录），将 `ssh-targets-multi-repo.json` 中的 `"user"` 设为 `"skillhub_dev"`，`"allowRoot": false`。
2. **保证只读遍历，但不给根目录、`.git`、`.repo` 写权限**：确保从父目录到 `workspacePath`、`workspacePath/.git`、`../.repo` 与各子仓 `.git` 对 `skillhub_dev` 仅可读不可写（常规 `0755` 即可满足）。
   - **说明**：发布阶段（Publisher）使用 `tmpDir` 隔离索引与临时仓完成提交和推送，**不需要**对原仓 `.git` 有写权限，因此 `.git` 全程只读不会影响建 MR。
3. **仅对授权 `editablePaths` 与构建/状态目录授予 POSIX ACL 写权限**：

```bash
# 1. 允许 skillhub_dev 遍历并读取工作区（不给写权限）
chmod o+rx /home/devuser /home/devuser/a2000-yocto /home/devuser/a2000-yocto/bstos

# 2. 仅对授权 editablePaths 开放写 ACL，同时保留原开发账号的默认写权限
setfacl -R -m u:skillhub_dev:rwX,d:u:skillhub_dev:rwX,d:u:devuser:rwX /home/devuser/a2000-yocto/bstos/meta-app
setfacl -R -m u:skillhub_dev:rwX,d:u:skillhub_dev:rwX,d:u:devuser:rwX /home/devuser/a2000-yocto/bstos/bsp/meta-board
setfacl -R -m u:skillhub_dev:rwX,d:u:skillhub_dev:rwX,d:u:devuser:rwX /home/devuser/a2000-yocto/bstos/meta-common

# 3. 若某个 editablePath 本身是独立 Git 仓（内部含 .git），必须移除该 .git 的写 ACL
setfacl -R -x u:skillhub_dev /home/devuser/a2000-yocto/bstos/meta-common/.git
setfacl -R -k /home/devuser/a2000-yocto/bstos/meta-common/.git

# 4. 为 Yocto 构建输出目录、stateDir、tmpDir 授予写权限（build/ 可直接位于 workspacePath 下，但需提前 mkdir -p 建好）
mkdir -p /home/devuser/a2000-yocto/bstos/build /var/tmp/team-skill-hub-ssh-state
setfacl -R -m u:skillhub_dev:rwX,d:u:skillhub_dev:rwX,d:u:devuser:rwX \
  /home/devuser/a2000-yocto/bstos/build /var/tmp/team-skill-hub-ssh-state
```

> **`build/` 位于 `workspacePath` 下的注意事项**：Linux 允许只读父目录下存在可写子目录，但 `skillhub_dev` 无法在只读根目录新建 `build/`，因此需提前由原开发账号创建好 `build/`（以及同在工作区下的 `downloads/`、`sstate-cache/` 等目录）再赋 ACL；若 `workspacePath` 根目录本身也是 Git 仓（`repositoryPath: "."`），需确保 `build/` 已加入 `.gitignore` 或 `.git/info/exclude`，避免编译产物被识别为未授权路径改动而触发 `WORKSPACE_EDIT_SCOPE_VIOLATION`。

4. **验证权限边界**（以 `skillhub_dev` 身份检查：以下未授权路径必须返回 `RO`，授权路径返回 `RW`）：

```bash
sudo -u skillhub_dev bash -c '
  for p in /home/devuser/a2000-yocto/bstos /home/devuser/a2000-yocto/bstos/.git /home/devuser/a2000-yocto/bstos/meta-common/.git; do
    test -w "$p" && echo "FAIL(writable): $p" || echo "OK(RO): $p"
  done
  for p in /home/devuser/a2000-yocto/bstos/meta-app /home/devuser/a2000-yocto/bstos/bsp/meta-board /home/devuser/a2000-yocto/bstos/meta-common; do
    test -w "$p" && echo "OK(RW): $p" || echo "FAIL(readonly): $p"
  done
'
```

5. **可选进阶：按角色拆分只读 SSH 账号（`roleUsers`，无需改动代码）**：
   若希望 Reviewer / Build 在 OS 层面也对 `editablePaths` 只读，只需额外创建一个无写 ACL 的纯只读账号（如 `skillhub_ro`），并在 `ssh-targets-multi-repo.json` 目标对象中增加：

```json
"roleUsers": {
  "reviewer": "skillhub_ro"
}
```

> 若目标机是全新专用构建机，也可以直接采用 `root:root 0755` 保护根目录及 `.git`/`.repo`，仅将 `editablePaths` 与 `build/` 设为 `skillhub_dev` 属主；如果希望完全不配置宿主机账号与 ACL，推荐使用 Docker 已有工程挂载模式（`ephemeral-docker`），由容器只读/可写 bind mount 自动落实同等级隔离。

### 8.6.4 步骤 3：配置多仓库 Worker 环境变量（SSH / Docker 双入口）

在 Worker 实例环境文件 `/etc/team-skill-hub-worker/workers/<instance>.env` 中开启多仓库与隔离门禁：

```dotenv
EXPERT_WORKER_ID=multi-repo-ssh-01
EXPERT_CAPABILITY=multi-repo
EXPERT_ID=multi-repo-dev
EXPERT_EXECUTOR_BACKEND=claude
EXPERT_RUNTIME_PROFILES=claude-readonly,claude-workspace-write

# 1. 多仓库执行与隔离确认开关（两项均需为 true，Worker 才会向 Hub 声明支持 task schema v3）
EXPERT_WORKER_ENABLE_MULTI_REPO=true
EXPERT_MULTI_REPO_ISOLATION_ENFORCED=true

# 2. SSH 入口：指向含 editablePaths 的目标机清单
EXPERT_SSH_TARGETS_FILE=/etc/team-skill-hub-worker/ssh-targets-multi-repo.json
# 可选：若目标机为 build/reviewer 配置了独立只读 SSH 账号，可开启严格只读探针（同时校验 editablePaths 不可写）
# EXPERT_SSH_STRICT_READONLY_PROBES=true

# 3. Docker 已有工程入口（仅使用 Docker 直接挂载已有宿主机多仓库工程时配置，跳过单仓 clone/checkout）
# EXPERT_MULTI_REPO_WORKSPACE_PATH=/srv/yocto/demo
# EXPERT_MULTI_REPO_BUILD_DIRS=build
# EXPERT_MULTI_REPO_NESTED_REPOS=vendor/third-party

# 4. 各仓 Git 推送凭据映射（用于工作分支 push；GitLab MR 由 Hub 端 Provider 统一创建）
GITLAB_MULTI_REPO_TOKEN=通过安全方式配置实际Token
EXPERT_GIT_CREDENTIALS_JSON='{"gitlab-multi-repo":{"type":"https-token","tokenEnv":"GITLAB_MULTI_REPO_TOKEN"}}'
```

> **安全门禁说明**：未同时设置 `EXPERT_WORKER_ENABLE_MULTI_REPO=true` 与 `EXPERT_MULTI_REPO_ISOLATION_ENFORCED=true` 时，Worker 仅向 Hub 声明 `supportedTaskSchemaVersions: [1, 2]`，不会领取 v3 多仓库写任务；即使被强制下发也会以 `MULTI_REPO_ISOLATION_UNAVAILABLE` fail-close，绝不会降级为整仓可写。
>
> 启用多仓库后，Worker 会在实例本地 `worker-state/` 目录自动持久化 `physical-leases.sqlite`（跨入口物理工作区互斥锁；同一宿主路径的 SSH 与 Docker 入口会自动注册 alias 共享同一把锁）与 `checkpoints.sqlite`（开发节点后持久化检查点，验证/续跑前自动核对是否发生锁外外部修改）。

### 8.6.5 步骤 4：配置 Hub 执行配置（Deployment）与多仓库映射

在 Hub 中为该多仓库专家配置 Deployment 时，需要同时声明：

1. **`repositories[]`**：列出所有参与授权的 Git 仓库（每个仓库独立的 `id`、`url`、`branch`、`credentialRef`、`provider` 和 `publicationPolicy`）。
   - `allowedPushRemote` 为**可选**（默认自动匹配，也可显式填 `"auto"` 或具体远端名如 `"local"`）：未显式指定时，发布前会自动枚举仓库 `git remote` 并要求恰好有 1 个 remote 的全部 fetch URL 与 push URL 均精确匹配授权 `repository.url`（0 个或多个均直接 `PUBLICATION_REPOSITORY_MISMATCH` 拦截），无需逐仓手动填写 `origin` / `local`。
2. **`workspaceRepositories[]`**：显式将每个 `repositoryId` 绑定到工作区内的 `repositoryPath` 与仓库内可写子目录 `editablePaths`。

完整 Deployment 结构示例（可通过 Admin API `PUT /admin/api/expert-config/deployments/<id>` 管理）：

```json
{
  "id": "multi-repo-ssh-live",
  "expertId": "multi-repo-dev",
  "active": true,
  "principals": ["<实际 principal.id>"],
  "runtimeProfile": "claude-workspace-write",
  "executor": {
    "backend": "claude",
    "environment": { "kind": "ssh-target", "targetRef": "yocto-demo-ssh-live" },
    "modelConfig": {
      "providerId": "anthropic",
      "model": "claude-sonnet-4-5",
      "baseUrl": "https://your-model-gateway/v1",
      "credentialRef": "model-default",
      "allowedEnvNames": ["ANTHROPIC_AUTH_TOKEN"]
    }
  },
  "repositories": [
    {
      "id": "demo-app",
      "url": "http://gitlab.example/group/mr-e2e-demo-app.git",
      "branch": "main",
      "provider": "gitlab",
      "credentialRef": "gitlab-multi-repo",
      "publicationPolicy": {
        "version": 1,
        "permissions": ["prepare-commit", "push-work-branch", "create-change-request"],
        "branchPrefix": "skillhub/mr-live/",
        "protectedBranches": ["main"],
        "allowedPushRemote": "local",
        "credentialRef": "gitlab-multi-repo",
        "allowForcePush": false,
        "allowDeleteRef": false
      }
    },
    {
      "id": "demo-bsp",
      "url": "http://gitlab.example/group/mr-e2e-demo-bsp.git",
      "branch": "main",
      "provider": "gitlab",
      "credentialRef": "gitlab-multi-repo",
      "publicationPolicy": {
        "version": 1,
        "permissions": ["prepare-commit", "push-work-branch", "create-change-request"],
        "branchPrefix": "skillhub/mr-live/",
        "protectedBranches": ["main"],
        "allowedPushRemote": "local",
        "credentialRef": "gitlab-multi-repo",
        "allowForcePush": false,
        "allowDeleteRef": false
      }
    },
    {
      "id": "demo-common",
      "url": "http://gitlab.example/group/mr-e2e-demo-common.git",
      "branch": "main",
      "provider": "gitlab",
      "credentialRef": "gitlab-multi-repo"
    }
  ],
  "workspaceRepositories": [
    { "repositoryId": "demo-app", "repositoryPath": ".", "editablePaths": ["meta-app"] },
    { "repositoryId": "demo-bsp", "repositoryPath": "bsp", "editablePaths": ["meta-board"] },
    { "repositoryId": "demo-common", "repositoryPath": "meta-common", "editablePaths": ["."] }
  ]
}
```

- **`workspaceRepositories` 规则**：`repositoryId` 必须在 `repositories[]` 中唯一存在；`repositoryPath` 唯一且不重复；`editablePaths` 为该仓库根内的相对路径（`"bsp"` 仓库内写 `["meta-board"]`，对应工作区路径 `bsp/meta-board`）。
- **GitLab Issue 自动触发配置**：在 Hub 的 GitLab Issue 集成映射中，将主仓库 `projectId` 唯一绑定到该 `deploymentId` 与主 `repositoryId`，并显式配置：
  ```json
  {
    "triggerLabel": "skillhub-run",
    "workspaceMutationAuthorization": "allowed"
  }
  ```
  同一 `projectId` 只能出现一次；需要切换 SSH 与 Docker 入口验收时，按轮次顺序修改映射并重启/重载 Hub 生效。
- **共享 Reviewer**：Admin 的「自动 Reviewer」只需配置一个只读 `claude` Deployment；多仓库工作流会自动复用同一共享工作区与 `ownerWorkerId` 逐仓只读评审。

### 8.6.6 四阶段交付门禁、Admin 观测与方案 C 现场恢复

多仓库有增量的交付任务严格按以下四个阶段依次核验，**全部满足后 WorkItem 才允许转为 `completed`**：

1. **`publication.succeeded`**：冻结批次中**全部**有改动仓库均完成审批、推送并核对远端 SHA（零改动仓库如 `demo-common` 自动跳过，不创建分支和 MR）。
2. **`change_request.created`**：全部预期仓库均创建唯一 MR，且远端项目/源分支/目标分支/SHA 一致；若发生响应丢失或租约过期，`GitLabChangeRequestExecutor` 会先按分支和 SHA 对账复用，不重复建单。
3. **`delivery.description_synced`**：系统自动将真实联合构建/测试/评审证据、预存基线影响与同批次关联 MR 链接写入每条 MR 的托管区块（保留人工备注）并回读校验。
4. **`delivery.issue_synced`**：对于 `gitlab_issue` 来源，在 WorkItem **非终态**即回写带批次标记的汇总评论（列出全部 MR 链接）并回读确认；其他来源自动豁免。

**Admin 页面观测与方案 C 恢复**：

- **Work 详情页**顶部操作栏、「结果与验证」区与「代码变更请求详情」均会列出**全部仓库的 MR**（多仓时自动带仓库名，如 `打开 MR #24 (demo-app)`、`打开 MR #20 (demo-bsp)`），「仓库」与「代码变更」展示聚合后的全部仓库与改动文件。
- **方案 C 现场保留与恢复**：任务结束（无论成功、失败或阻塞）默认保留工作区现场，且 `work_workspaces` 标记 `ownership=external`、`state=retained`。Work 详情页会展示恢复记录状态、有效期及「预览恢复 / 恢复本次修改」按钮（恢复仅还原本地现场，不影响已创建的远端分支和 MR；若物理工作区位于远端 SSH 主机而非 Hub 本机挂载目录，API 会返回 `WORKSPACE_RESTORE_REMOTE_TARGET_REQUIRED` 提示在目标 Worker 侧执行恢复）。

快速多仓库验收检查项：

- [ ] Worker 日志正常注册且无 `MULTI_REPO_ISOLATION_UNAVAILABLE`，`/admin/api/expert-config/ssh-targets` 显示目标 `ready`。
- [ ] 带 `triggerLabel` 的 GitLab Issue 触发唯一 WorkItem，全程复用单一共享工作区，且 `ownership=external`、`cleanup_policy=retain`。
- [ ] 修改两个仓库（如 `demo-app`、`demo-bsp`）、保留第三仓（`demo-common`）与只读嵌套仓（`vendor/`）不动，最终恰好生成 2 个 MR，第三仓 0 MR。
- [ ] 两个 MR 描述均含真实联合验证证据与彼此链接；来源 Issue 在非终态完成汇总评论回读；Admin 详情页同时显示全部 MR、聚合改动文件和方案 C 恢复状态。

## 9. 端到端验收

### 9.1 用 Claude CLI 或 Codex CLI 发一个只读任务

先在已连接 Team Skill Hub MCP 的 Claude CLI 或 Codex CLI 会话中调用 `get_server_info`，确认当前 principal；再通过 Admin 执行配置列表或 API 结果取得对应的 `repositories[].id`。不要猜测仓库 ID。

提交任务时统一使用 `submit_work`。只读验收选择只读 Workflow，并使用自动路由；不要再用 `submit_expert_task` / `submit_expert_task_auto` 创建新的验收任务：

```json
{
  "title": "只读仓库结构与风险分析",
  "description": "请只读分析这个仓库的目录结构、主要模块、构建方式和测试组织，并指出三个有具体源码依据的技术风险。每个结论必须引用真实文件路径和函数；不要修改文件、构建、运行测试、提交代码或创建 PR。",
  "idempotencyKey": "yocto-readonly-review-请替换为本次唯一值",
  "workspaceMutationAuthorization": "forbidden",
  "routingMode": "auto"
}
```

然后：

1. 记录返回的 `workItemId`、状态和实际路由结果。
2. 调用 `wait_work` 等待状态推进。它默认使用 30 秒 long-poll，并只返回轻量增量状态。
   - 旧式 Worker/Activity 增量仍可使用 `afterActivityEventId=0`，后续回传 `nextEventId` 与 `nextActivityEventId`。
   - 如需合并 WorkItem 与 ExpertTask 的统一时间线，首次省略 `timelineCursor`，后续回传响应中的 `timeline.nextCursor`；按 `timeline.hasMore` 继续读取。该游标与旧式 Activity 游标相互独立。
   - 支持 MCP progress notification 的客户端会持续收到实时提示；不支持时则在出现新 Work/Activity event 后尽快返回。
   - 当 `terminal=true` 或 `humanActionRequired=true` 时，再调用一次 `get_work` 获取完整结果、Evidence、Workspace、验证详情和只读 `progressDiagnostics`。诊断信息不会自动重试或延长租约。
3. 确认 WorkAttempt 内创建了 ExpertTask，Worker 执行成功且 Completion Gate 最终满足。
4. 检查结果是否引用真实文件路径、函数和行号，并确认分析使用了预期仓库/分支/Commit。
5. 检查仓库没有被修改。只读 Workflow 不应触发工作分支、提交或 PR/MR。

### 通过标准

- [ ] Admin 中专家配置和执行配置均启用。
- [ ] Worker 已注册、审批并使用有效 credential 连接 Hub。
- [ ] `submit_work` 创建了 WorkItem，WorkAttempt 内部创建 ExpertTask，Worker 正常领取并执行。
- [ ] `routingMode=auto` 时 Hub 自动选择预期 Expert / Deployment / Repository。
- [ ] Work 结果与 Evidence 对应实际执行配置和源码版本，结果引用真实源码。
- [ ] 仓库没有被修改。

若使用 `routingMode=explicit`，说明调用时显式指定了 Expert/Deployment/Repository，不能算自动路由验收成功。旧 `submit_expert_task*` 仅用于兼容历史客户端，不作为新版本验收入口。

### 9.2 代码改动与自动 MR/PR 验收

只读链路通过后，再选择一个允许测试写入的仓库验证 `code_change + merge_request`。不要直接在生产分支做首次验收。

前置条件：

- Workflow 的 `change.mode=code_change`、`delivery=merge_request`，Completion 包含 `publication_succeeded` 与 `change_request_created`。
- Repository 发布策略为“标准 PR/MR”，包含 `prepare-commit`、`push-work-branch`、`create-change-request`。
- Deployment 的 Git `credentialRef` 在目标 Worker 上解析为可写 `https-token`。
- Worker Runtime 与 Hub 版本都包含 Change Request gRPC/Store/Provider 支持。

验收时提交一个可明确验证的小型代码改动，并按实际 Workflow 完成 Build/Test 与 Review。通过标准：

- [ ] Review accepted 之前不会 prepare/push 工作分支，也不会创建 MR/PR。
- [ ] Review accepted 后 publication 最终进入 `pushed`，工作分支名称符合配置的 branch prefix，且没有 force-push 到受保护分支。
- [ ] 系统自动创建 GitHub PR / GitLab MR；不需要人工执行 `gh pr create` / `glab mr create`。
- [ ] MR/PR 的 source/head branch 是该 Work 的工作分支，target/base branch 是 Deployment 快照中的目标分支。
- [ ] MR/PR 的远端 head SHA 与 Work Publication 记录的 commit SHA 完全一致。
- [ ] Hub 生成非 Agent 自报的 `pull_request` passed Evidence，并绑定 `publication:<publicationId>:<commitSha>`。
- [ ] `change_request_created` gate 满足后 Work 才进入 `completed`。
- [ ] Admin 的 **Work 详情**和**Expert Task 详情**都能看到同一个 MR/PR 编号、分支、commit 和链接。
- [ ] 重复 reconciliation / Worker 重启不会创建第二个 MR/PR。
- [ ] 最终 Merge 仍需在 GitHub/GitLab 按团队规则人工完成，Team Skill Hub 不自动 Merge。

建议额外做一次恢复验收：先让 publication 已经成功 `pushed`、但在创建 Change Request 前停止 Worker；升级/重启后确认系统仅补建 MR/PR 和 Evidence，WorkAttempt/ExpertTask 数量不增加，也不会重新 Build/Test/Review/Commit/Push。

### Worker 被强制退出后的 Docker 容器回收

每个真实任务的 Docker 执行容器带有 `team-skill-hub.expert-managed`、`team-skill-hub.task-id`、`team-skill-hub.run-id` 和 `team-skill-hub.fencing` 标签。当旧 Worker 意外退出而无法运行进程退出清理时，**同一 Docker daemon 上**重新领取该任务的 Worker 会在启动新执行容器前，检查同任务、且 fencing 小于当前值的受管容器，并强制回收。当前或更高 fencing 的容器以及其他任务容器不会被删除。Docker 列表失败会拒绝启动新执行，避免在容器状态未知时重复执行。

**限制**：此清理发生在任务被重新领取后，不是崩溃瞬间；并且只能回收当前 Worker 可以访问的 Docker daemon 上的容器。如果跨不同主机接管，旧主机上的孤儿容器无法由新主机直接删除，需要旧主机启动时的本地巡检或独立宿主机清理服务。不要在不同主机间共享 Docker socket。

## 10. 常见问题排查

### 10.1 Worker 日志报 `expert_worker.poll_failed`：按现象定位配置问题

Worker 日志目前可能只有：

```json
{ "event": "expert_worker.poll_failed", "errorCode": "7" }
```

不要只对照 gRPC 数字表。排查时应先判断 Worker 是否已经成功注册、认证并持续向 Hub 报心跳，再检查 Worker 与 Expert 的配置关系。常见错误对应的实际原因和处理方式如下：

| Worker 日志                                                  | 通常代表什么                                                                                   | 优先检查什么                                                                                     | 处理方式                                                                                                                                                         |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `7` / `PERMISSION_DENIED`，且 Worker 已 active、心跳持续更新 | **优先怀疑 Expert 配置与 Worker capability 不匹配**；也可能是 Expert ID 不存在或 Expert 未启用 | Worker 的 `EXPERT_CAPABILITY`、`EXPERT_ID`；Admin 中该 Expert 的 capabilities 和启用状态         | 让 Worker 请求的 capability 出现在目标 Expert 的 capabilities 中；确认 `EXPERT_ID` 指向正确且 active 的 Expert。只有修改 Worker env 时才需要重启 Worker instance |
| `7` / `PERMISSION_DENIED`，Worker 没有正常心跳               | Worker 身份与请求身份不一致，或 Worker 注册 capability 不包含请求 capability                   | Admin 中 Worker 的 ID、状态、capabilities；Worker env 的 `EXPERT_WORKER_ID`、`EXPERT_CAPABILITY` | 确保 ID 一致、Worker 为 active，注册 capability 与 Worker 请求的 capability 一致；必要时修正配置后重新注册/审批                                                  |
| `16` / `UNAUTHENTICATED`                                     | Worker credential 不存在、错误、过期/被替换，或 Worker 尚未完成审批                            | Admin 中 Worker 是否 pending/revoked；本机正式 credential 文件和读取权限                         | 完成审批和 credential 交换；重新签发后更新本机凭据并重启对应 instance                                                                                            |
| `14` / `UNAVAILABLE`                                         | Worker 无法正常访问 Hub gRPC 服务                                                              | `EXPERT_HUB_ADDRESS`、DNS、TCP 7443、防火墙、WSL2 端口转发、Hub 服务状态                         | 先恢复 Worker 到 Hub 的网络连通，再检查 TLS/mTLS 配置                                                                                                            |
| `12` / `UNIMPLEMENTED`                                       | Hub 与 Worker Runtime 的 gRPC 接口版本不兼容，或服务端未提供该 RPC                             | Hub 版本、Worker Runtime 制品版本                                                                | 部署匹配版本的 Hub 与 Worker Runtime                                                                                                                             |
| `13` / `INTERNAL`                                            | Hub 处理请求时发生内部异常                                                                     | Hub 同一时间段的容器日志、异常堆栈                                                               | 由 Hub 管理员根据时间、Worker ID 关联服务端日志                                                                                                                  |

#### `7 PERMISSION_DENIED`：优先检查 Expert capabilities

这是最值得先检查的一类配置错误。当前 `ClaimTask` 的校验顺序是：

1. 校验 Worker credential。
2. 校验请求中的 Worker ID 是否与 credential 对应的 ID 一致。
3. 校验 Worker 是否 active，以及 Worker 注册的 capabilities 是否包含本次请求的 capability。
4. 更新 Worker 心跳。
5. 校验 `EXPERT_ID` 对应的 Expert 是否存在、是否 active。
6. 校验 Expert 的 capabilities 是否包含 Worker 本次请求的 capability。

**因此，如果 Admin 中 Worker 状态为 active，且“最后心跳”在报错期间持续刷新，说明前面的身份认证和 Worker 自身 capability 检查已经通过。此时反复报 `7`，应首先检查第 5、6 步：`EXPERT_ID` 是否指向正确的专家，以及专家配置的 capabilities 是否包含 Worker 的 `EXPERT_CAPABILITY`。**

例如：

```dotenv
# Worker instance 配置
EXPERT_WORKER_ID=ota-worker-01
EXPERT_CAPABILITY=ota
EXPERT_ID=ota
```

那么 Admin 中 `ota` 专家的 capabilities 必须包含 `ota`。如果 Expert 只配置了 `yocto`，Worker 虽然在线、心跳正常，也会在领取任务时收到 `7 PERMISSION_DENIED`。修复方式是在 Admin 专家配置中补上正确 capability，或将 Worker 配置调整为该专家实际支持的 capability；两边必须使用同一个 capability 标识。修改 Admin 专家配置后可直接重试；只有修改 Worker env 时才需要重启对应 instance。

检查步骤：

1. 在 Worker 主机查看实际运行 instance 的配置文件 `/etc/team-skill-hub-worker/workers/<instance>.env`，只核对 `EXPERT_WORKER_ID`、`EXPERT_CAPABILITY`、`EXPERT_ID`，不要输出整个 env 文件或任何密钥。
2. 在 Admin → **专家平台 → Worker 管理**确认 Worker 为 `active`，并查看报错时“最后心跳”是否持续刷新。
3. 在 Admin → **专家配置**打开 `EXPERT_ID` 对应的专家，确认专家已启用，且 capabilities 列表包含 Worker 的 `EXPERT_CAPABILITY`。
4. 若 Worker active 但心跳不刷新，检查 Worker 注册 capabilities 是否包含 `EXPERT_CAPABILITY`，以及当前运行的 instance 是否误用了其他 Worker ID/配置文件。
5. 修复后重启对应 Worker instance，观察心跳是否继续更新，并重新提交一个只读任务验证。

新版本 Worker Runtime 会在 Hub 返回已知业务原因时直接输出 `grpcStatus`、`reasonCode` 和可执行的 `diagnosis`，例如：

```json
{
  "event": "expert_worker.poll_failed",
  "errorCode": "7",
  "grpcStatus": "PERMISSION_DENIED",
  "reasonCode": "WORKER_EXPERT_CAPABILITY_MISMATCH",
  "diagnosis": "Expert 配置的 capabilities 不包含该 Worker 的 EXPERT_CAPABILITY；请对比 Admin 专家配置与 Worker instance 配置。"
}
```

看到上述日志时，直接按 `diagnosis` 检查 Expert capabilities。`reasonCode` 与 `diagnosis` 均由 **Hub 根据实际代码判断结果生成并通过结构化 gRPC metadata 返回**；Worker Runtime 只负责校验格式并展示，不再维护另一份错误解释表。为避免泄露服务端内部信息，Hub 只对明确的业务错误附带结构化提示，Worker 也不会把未知 `details` 原样写入日志。旧版本 Runtime 若仍只有 `errorCode`，继续按本节的“Worker 是否在线/心跳是否更新”逻辑定位。

#### `16 UNAUTHENTICATED`：检查 Worker 审批和 credential

- 在 Admin → **专家平台 → Worker 管理**确认 Worker 已批准且未吊销。`pending` / `revoked` 会在身份认证阶段被拒绝。
- 确认 Worker env 的 `EXPERT_WORKER_ID` 与 Admin 中登记的 ID 完全一致。
- 确认正式 credential 文件存在、非空，且 Worker 进程有权限读取。默认路径为 `/var/lib/team-skill-hub-worker/<instance>/worker-credential`；如设置了 `EXPERT_WORKER_CREDENTIAL_FILE`，以实际配置为准。
- 如果刚审批或重新签发 credential，确认 Worker 已完成 Bootstrap Token 到正式 credential 的交换；重新签发后重启对应 instance。
- 不要把 credential 内容打印到日志。必要时由管理员重新签发，并安全更新 Worker 主机上的凭据。

#### `14 UNAVAILABLE`：检查 Worker 到 Hub 的连接

在 Worker 主机执行以下检查：

```bash
# DNS/地址解析（如果使用域名）
getent hosts hub.internal.example

# TCP 端口连通性
nc -vz hub.internal.example 7443

# 检查 Hub 主机上的监听与端口发布
docker port team-skill-hub 7443/tcp
ss -lntp | grep ':7443'

# 将变量替换为本机实际的 instance 名称
INSTANCE=claude-01
sudo systemctl status "team-skill-hub-worker@${INSTANCE}" --no-pager
sudo journalctl -u "team-skill-hub-worker@${INSTANCE}" -n 100 --no-pager
```

如果没有 systemd，使用 `/opt/team-skill-hub-worker/current/worker-control.sh status <instance>` 和 `/opt/team-skill-hub-worker/current/worker-control.sh logs <instance>`。确认 `EXPERT_HUB_ADDRESS` 指向 Worker 实际可达的 Hub 地址，而不是容器内部地址或 `0.0.0.0`；同时检查防火墙、WSL2 端口转发和 TLS/mTLS 配置。TCP 可达不代表 TLS 证书或 gRPC 协议一定正确。

如果以上检查无法定位，记录错误发生时间（含时区）、Worker ID、instance 名称、Expert ID、Worker capability 和 Hub 地址，交由 Hub 管理员关联同一时间段的 gRPC/应用日志。分享日志前先脱敏地址、用户名、Token、credential 和仓库私有信息。

### 页面报 `EXPERT_RUNTIME_DB_NOT_CONFIGURED`

检查 Hub 是否使用 `docker-compose.expert.yml`，以及容器内 `EXPERT_RUNTIME_DB` 是否指向预期数据库。不要通过新建空数据库绕过问题。

### 任务返回 `EXPERT_UNAVAILABLE`

依次检查：专家是否 active、Deployment 是否 active、`principals` 是否包含 `get_server_info` 返回的准确 `principal.id`、仓库是否绑定、Worker capability 是否匹配。

### `repositoryId` 不匹配

从 `list-deployments` 的返回数据中读取 `repositories[].id`。仓库 ID 根据 URL 与分支生成；改动 URL 或分支后应重新读取当前 Deployment 数据。

### Worker 返回 `WORKER_UNAUTHENTICATED`

重新签发 credential，并同步更新 Worker 的受保护环境文件。旧 credential 失效后应重启/重载对应 Worker 进程使新值生效；不要把 credential 写入日志。

### `SOURCE_REPOSITORY_CREDENTIAL_NOT_CONFIGURED`

检查 Deployment 中的 `credentialRef` 是否与 `EXPERT_GIT_CREDENTIALS_JSON` 的 key 完全一致、SSH key 文件是否存在，或 HTTPS Token 环境变量是否由 Worker 进程实际继承。不要打印 Token 来排查。

### MR/PR 停在 `change_request_created` 或 Change Request blocked

优先查看 Work 详情的“代码变更请求”状态、retry/error，再按错误码排查：

| 错误码                                  | 含义                                                                   | 处理                                                                                                                   |
| --------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `CHANGE_REQUEST_CREDENTIAL_UNAVAILABLE` | credentialRef 未配置、Token 环境变量为空，或凭据类型不是 `https-token` | 确认 Deployment credentialRef 与 Worker 的 `EXPERT_GIT_CREDENTIALS_JSON` 一致，并使用具备 PR/MR API 权限的 HTTPS Token |
| `CHANGE_REQUEST_PROVIDER_UNSUPPORTED`   | 仓库 Host 不是当前支持的 GitHub/GitLab Provider                        | 使用支持的 GitHub/GitLab URL，或先实现对应 Provider Adapter；不要手工伪造 Evidence                                     |
| `CHANGE_REQUEST_CREATE_FAILED`          | GitHub/GitLab API 创建、查找或 reopen 失败                             | 检查 Token scope、仓库权限、API 网络/TLS/代理以及远端分支是否存在；该错误会按 durable retry 策略有限重试               |
| `CHANGE_REQUEST_HEAD_MISMATCH`          | 找到/创建的 MR/PR head SHA 与 publication commit 不同                  | 停止继续完成，检查远端分支是否被外部修改或同名分支是否复用；不要通过修改 Evidence 绕过                                 |
| `CHANGE_REQUEST_BASE_MISMATCH`          | MR/PR 目标分支与任务快照不一致                                         | 检查 Deployment branch 和已有 MR/PR；修复目标分支后重新 reconcile                                                      |

排障时不要把 Git Token 打印到日志，也不要为了“让 Work 完成”手工插入 `pull_request` Evidence。若远端 MR/PR 已经存在，正常 reconciliation 应通过 provider 查询并恢复，而不是再建一个。

### Clone/fetch 失败或超时

从 Worker 主机检查 Git URL、分支、DNS、TLS/CA、代理连通性及凭据类型。SSH key 对应 SSH URL；HTTPS Token 对应 HTTPS URL。代理 URL 不能包含用户名、密码或 Token。

### `INVALID_WORKER_CONFIG`

检查必需变量 `EXPERT_HUB_ADDRESS`、`EXPERT_WORKER_ID`、`EXPERT_CAPABILITY`、`EXPERT_DOCKER_IMAGE`、`EXPERT_DOCKER_NETWORK`、`EXPERT_MODEL_ENV_NAMES`，确认首次注册已配置 `EXPERT_WORKER_BOOTSTRAP_TOKEN`（或手动模式下已配置 `EXPERT_WORKER_CREDENTIAL` / 凭据文件），并确认 `EXPERT_*_JSON` 与 `EXPERT_SSH_TARGETS_FILE` JSON 语法及字段校验通过。排障时打印变量名或脱敏状态，不要输出秘密值。

### SSH 远端执行器常见错误（`ssh-target`）

| 错误码 / 状态 | 含义 | 处理 |
| --- | --- | --- |
| `SSH_TARGET_CONFLICT`（保存返回 `409` 或规划阻塞） | 同一个 `targetRef` 被多个 active Worker 同时声明 | 确保每个 `targetRef` 在全 Hub 内仅归属一个 Worker，修正重复配置后重启对应 Worker |
| `SSH_TARGET_CAPABILITY_NOT_SYNCED` | Hub 尚未收到该 `targetRef` 的能力同步 | 确认 Worker env 已设置 `EXPERT_SSH_TARGETS_FILE` 并已启动完成同步 |
| `SSH_TARGET_WORKER_OFFLINE` | 目标归属 Worker 心跳超时或离线 | 检查 Worker 进程状态与到 Hub 的 gRPC 连通性 |
| `SSH_TARGET_UNREACHABLE` | Worker 在线，但 `preflight` SSH 探测失败或存在未恢复记录（`RECOVERY_REQUIRED`） | 检查目标机 SSH 连通性、`known_hosts`、私钥权限（`0600`）、`git`/`flock`/`setsid`/路径边界，以及 `ssh-recovery-records.json` |
| `SSH_ROOT_FORBIDDEN` | SSH 登录用户为 `root` 且未开启 `allowRoot` | 改用专用非 root 服务账号（推荐）；确需例外时在清单显式配置 `"allowRoot": true` |
| `SSH_SHARED_REVIEWER_CAPABILITY_MISSING` / `SSH_SHARED_REVIEWER_BACKEND_MISMATCH` | 共享 Reviewer 不是 `claude`、目标机缺 `claude` CLI，或 Worker 缺开发/`claude-readonly` Profile | 确保共享 Reviewer 与目标 Worker 均为 `claude`，Worker 声明 `claude-readonly,claude-workspace-write`，目标机可执行 `claude` |
| `VERIFICATION_CAPABILITY_NOT_CONFIGURED` / `VERIFICATION_METHOD_NOT_CONFIGURED` | 目标机缺少必需验证阶段（如 `commands.unitTest`）或未声明匹配方法（如 `method: { "framework": "ctest" }`） | 在 `ssh-targets.json` 补齐对应阶段或显式声明 `method` 后重启 Worker（或在仓库显式配置 `verificationPolicy`） |
| `PUBLICATION_PREEXISTING_DIRTY_CONFLICT` | 任务修改了进入工作区前已存在未提交修改的文件 | 人工核对归属后再决定是否单独提交或拆分改动；未触碰的预存脏文件会自动排除 |
| `READ_ONLY_WORKSPACE_MODIFIED` | 只读评审期间工作区 HEAD、索引树或文件内容发生变化 | 阻止自动发布并排查评审期间是否有外部修改或误写行为 |
| `SSH_SESSION_CHECKPOINT_MISSING` / `SSH_SESSION_CHECKPOINT_MISMATCH` | 续跑所需会话检查点缺失、代次已轮换或会话 ID 不匹配 | 不得静默新开会话冒充恢复；核对检查点目录或触发新代次任务 |
| `REMOTE_CANCEL_UNCONFIRMED` / `TARGET_QUARANTINED` | 超时/取消时无法确认远端进程组已停止，目标已被隔离 | 登录目标机确认旧进程组已退出并清理后，由管理员解除隔离并恢复 Worker |
| `MULTI_REPO_ISOLATION_UNAVAILABLE` | 未开启多仓库隔离开关、目标未配置角色边界或 Docker 未配置 `EXPERT_MULTI_REPO_WORKSPACE_PATH` | 在 Worker env 设置 `EXPERT_WORKER_ENABLE_MULTI_REPO=true` 与 `EXPERT_MULTI_REPO_ISOLATION_ENFORCED=true`，确认目标机目录权限隔离（SSH）或宿主机工程路径（Docker）后重启 Worker |
| `SSH_ROLE_WRITE_BOUNDARY_VIOLATED` | 启动前探测发现未授权目录、`.git` 或 `.repo` 对执行账号可写 | 按第 8.6.3 节收紧工作区根、未授权源码、`.git` 根与 `.repo` 的目录写权限，不要放宽隔离门禁 |
| `WORKSPACE_DELTA_OUT_OF_SCOPE` | 编码节点修改或暂存了 `editablePaths` 之外的文件、未授权嵌套仓或预存受保护脏文件 | 核对改动与暂存区内容并修正业务范围或授权 `editablePaths` |
| `WORKSPACE_CHECKPOINT_DRIFT` / `VERIFICATION_SUBJECT_DRIFT` | 失去工程锁期间或验证前后现场源码被外部改动，与可信检查点或预期联合版本不一致 | 排查并发操作或外部编辑；确认现场干净后重新执行验证/任务 |
| `PUBLICATION_REMOTE_UNAUTHORIZED` | 仓库 remote URL 或 `pushurl` 与授权目标项目不一致，或配置了多个推送目的地 | 核对目标机 `git remote -v` 与 Deployment `publicationPolicy.allowedPushRemote` 及仓库 URL |
| `REDELIVERY_RESTORE_CONFIRMATION_REQUIRED` | 跨 Attempt 重交付时，前一次 Attempt 遗留现场尚未确认方案 C 恢复 | 先按方案 C 预览并恢复前次改动（或核实已不在现场），再发起新基线重交付 |
| `WORKSPACE_RESTORE_REMOTE_TARGET_REQUIRED` | 在 Hub 容器直接触发恢复预览/恢复，但物理目录位于远端 SSH 目标机 | 在归属该 SSH 目标的 Worker 侧执行方案 C 恢复，或针对同机挂载的 Docker 工程使用 Hub HTTP 恢复接口 |

### `EXECUTION_FAILED`

检查 Worker 日志、Docker 镜像、Codex 配置文件、Responses API 兼容性、API Key 环境变量映射和网络代理。不要把失败任务直接标成验收通过；记录实际错误码并复测。

### Worker 能连接 Hub，但拿不到任务

确认 Worker 已审批、capability 与专家匹配、Deployment 启用、调用者 principal 有权限、目标仓库 ID 正确。不要通过放宽全部授权或关闭权限校验来解决。

## 11. CLI 备用操作

Admin 页面用于日常维护专家配置和执行配置。以下 CLI 主要用于 Worker 注册/审批/凭据操作，以及在需要时查询或兼容旧式 Deployment 数据。

```bash
# 查看执行配置

docker exec team-skill-hub node dist/src/cli/expert-admin.js list-deployments

# CLI 创建基础专家定义（Expert 本身不包含执行模型配置）
docker exec team-skill-hub node dist/src/cli/expert-admin.js define yocto "Yocto 构建专家" yocto,build,linux bitbake,recipe,layer,CVE

# Worker 注册、审批、签发凭据

docker exec team-skill-hub node dist/src/cli/expert-worker-admin.js enroll yocto-worker-01 yocto
docker exec team-skill-hub node dist/src/cli/expert-worker-admin.js approve yocto-worker-01
docker exec team-skill-hub node dist/src/cli/expert-worker-admin.js issue-credential yocto-worker-01

# 吊销 Worker credential/注册状态

docker exec team-skill-hub node dist/src/cli/expert-worker-admin.js revoke yocto-worker-01
```

CLI 的 `define` 命令只创建 Expert Definition；模型、Backend、MCP 策略均属于 Deployment，应在 Admin → **执行配置** 中维护。CLI 的 `deploy` 命令仍偏向旧式 `repositoryIds` 参数，不覆盖 Admin 页面直接填写仓库 URL、分支、Git 凭据引用、代理、Executor/Model 和 MCP 策略的完整体验，因此新建执行配置应优先使用 Admin 页面。

### 普通用户安装（无需 root / systemd）

如果 Worker 主机上的普通账号已经具备 Docker Socket 访问权限（通常已加入 `docker` 组），可以完全以该账号安装和运行 Worker：

```bash
mkdir -p "$HOME/team-skill-hub-worker"
./install-worker.sh worker-runtime-<version>.tar.gz \
  --install-dir "$HOME/team-skill-hub-worker" --no-systemd

WORKER="$HOME/team-skill-hub-worker/current/worker-control.sh"
"$WORKER" init claude-01
# 编辑 $HOME/team-skill-hub-worker/etc/team-skill-hub-worker/workers/claude-01.env
"$WORKER" start claude-01
"$WORKER" status claude-01
"$WORKER" logs claude-01
"$WORKER" stop claude-01
```

普通用户模式不会创建 `expert-worker` 系统用户/组，不会修改 docker 组成员，不使用 `runuser`，也不会写入 `/etc`、`/var/lib` 或 systemd。配置、密钥、凭据、PID、日志和仓库数据均位于指定安装目录。安装时通过当前用户执行 `docker info` 验证 Docker 权限。

如果 `docker info` 提示权限不足，请确认 `id -nG` 包含 `docker`，且 Docker daemon 正常。需要管理员执行 `sudo usermod -aG docker <用户名>` 后，用户注销并重新登录；安装脚本不会替用户修改组成员。注意：docker 组成员通常拥有宿主机 root 等价权限，只应授予可信账号。

普通用户模式默认安装目录为 `$HOME/team-skill-hub-worker`；系统安装仍使用 root + `/opt`、`/etc`、`/var/lib` 和可选 systemd。两种模式由安装时写入的模式标记区分，控制脚本自动选择对应路径与进程身份。

## 12. 新增第二个 Worker 的注意事项

若为同一个专家增加并行 Worker：

- 给新 Worker 使用新的、唯一的 `EXPERT_WORKER_ID`，例如 `yocto-worker-02`。
- 单独执行 enroll、approve、issue-credential。
- 为它准备独立的环境文件与本地 clone 根目录；不要复制第一台 Worker 的 credential。
- 可使用同一个 capability，但每个 Worker 的 Git/模型凭据应按最小权限单独配置。
- 验证两个 Worker 的实际仓库路径分别位于 `.../yocto-worker-01/` 与 `.../yocto-worker-02/`，绝不能共享同一个 `.git` 目录。
- 若使用 WSL 启动脚本或 systemd/supervisor，必须显式配置新 Worker 的启动和日志管理。

## 13. 撤销与清理

不再使用 Worker 时，先确认没有任务正在运行，再执行：

```bash
docker exec team-skill-hub node dist/src/cli/expert-worker-admin.js revoke yocto-worker-01
```

随后停止对应 Worker 进程，并按组织的密钥轮换流程删除主机上的旧 credential/Git Token。清理仓库 clone 前，必须确认任务已结束并且日志/证据已保留；只清理该 Worker 自己的目录，不要删除其他 Worker 的工作区。
