# WorkItem Result-first Admin Detail Design

## Intent

优化 Expert Platform Admin 的 WorkItem 详情页，让用户在第一屏就能回答：

1. 这项工作成功了吗？
2. 实际由谁、在哪个仓库执行？
3. 做了什么改动、验证是否通过？
4. 是否还需要人工处理？
5. MR/PR 在哪里？

当前页面把业务状态、Completion Gate、Evidence、Review、运行时字段和底层 DAG 审计信息放在接近相同的视觉层级。信息完整，但完成状态、执行结果和用户下一步不够突出。

本设计不改变 Work/DAG 数据模型和执行语义，只重构 Admin UI 的信息架构和展示层级。

## Goals

- WorkItem 详情页首先是“任务结果与进度页”，其次才是“编排调试页”。
- Completed / Running / Blocked / Waiting Review 等状态能在 5 秒内看懂。
- 代码任务优先展示实际 Expert / Deployment、仓库、变更摘要、验证结果和 MR/PR。
- Completion Gate、Evidence、Attempts、DAG、Events 等完整信息继续保留，但通过 progressive disclosure 降低默认视觉噪声。
- 人工操作仅在当前状态真正需要时突出显示。
- 不改变 Task 详情页的职责：Task 页面继续用于 Worker / Run / Model / Tool 级诊断。

## Non-goals

- 不修改 Dynamic DAG 数据结构、Planner、Scheduler 或 Completion Gate 语义。
- 不新增 WorkItem 生命周期状态。
- 不重做 ExpertTask 详情页。
- 不在本次实现复杂的 DAG 图形化编辑器或画布。
- 不从 Agent 自然语言结果中做脆弱的语义解析来生成状态。

## Current State

当前 `src/expert-admin-ui.ts` 的 Work 页面：

- 顶部始终渲染 Back / Refresh / Reconcile / Resume / Cancel，只通过 disabled 控制可用性。
- `renderWorkDetail()` 第一层一次展示 Work ID、标题、状态、state revision、来源、Workflow、执行引擎、subject revision、阻塞原因、下一步、requested expert/deployment、repository、Review Task、Runtime Profile。
- Completion Gate、Verification、Evidence、MR/PR、Review/Approval 默认展开。
- 只有 DAG/Attempts/Workspace/Events 等更底层内容放在一个 `高级执行与审计信息` details 中。

现有 `WorkDetail` 与 Admin API 已提供本设计需要的主要数据：

- `work`
- `attempts`
- `currentTask` / `reviewTask`
- `verification`
- `gate`
- `runtime`
- `workspaceChangeSummary`
- `reviews` / `approvals`
- `dag`
- `publication`
- `changeRequest`
- Admin 附加的 `workspaces` / `runs` / `events`

因此第一版不需要新增后端 API。

## Approaches Considered

### A. 只做折叠

保留当前页面结构，只把 Gate / Evidence / Review / DAG 放进更多 `<details>`。

优点：改动最小。

缺点：本质仍然是数据库详情页，用户仍需自己从多个模块拼出“现在发生了什么”。

### B. Result-first + Progressive Disclosure — Selected

第一层重组为：

1. Work 状态摘要
2. 最终结果 / 当前进度
3. 人类可读执行流程
4. 需要人工处理的事项
5. MR/PR

Completion Gate、Evidence、Attempts、DAG、Audit 等移动到折叠层。

优点：最大程度复用现有 API，同时显著提升理解速度；不会削弱调试能力。

缺点：需要重写一部分 Admin UI render 逻辑和测试。

### C. 完整 DAG 可视化 Dashboard

用图形节点/边完整展示 Dynamic DAG。

优点：视觉表达最强。

缺点：工作量较大，而且未来 Resource Group / 多仓库 DAG 还可能要求重新设计。本次不采用。

## Selected Information Architecture

### 1. Top action bar

按钮按状态显示，而不是全部显示后 disable。

- `completed / failed / cancelled`
  - 返回 Work Items
  - 刷新
  - 若已有 MR/PR：打开 MR/PR
- `running / queued / rework`
  - 返回
  - 刷新
  - 取消 Work
- `blocked`
  - 返回
  - 刷新
  - Reconcile
  - 恢复 Work
  - 取消 Work
- `waiting_review`
  - 返回
  - 刷新
  - 取消 Work
  - Review 操作放在独立“需要处理”区域，不放顶部

### 2. Primary status header

第一屏主状态卡显示：

- 标题
- 状态 badge / 人类可读状态
- 短 Work ID + Copy
- 实际 Expert
- 实际 Deployment
- Repository 名称或 URL basename；没有可读名称时回退 repositoryId
- Workflow
- 提交时间 / 完成时间 / 持续时间

实际 Expert / Deployment 优先取当前或最近 WorkAttempt 的 pinned binding，而不是 `requestedExpertId / requestedDeploymentId`。

`requested*` 字段移到技术详情。

### 3. Result / Progress summary

对代码工作优先显示：

- `workspaceChangeSummary.diffStat`
- changed / added / deleted files
- verification evidence：build / unit_test / integration_test 等
- Review 状态
- Publication 状态
- MR/PR 状态与打开按钮

Completed 示例：

```text
修改 1 个文件 · +67 / -18
src/ota_security.c

Build ✓  Unit Test ✓  Integration Test ✓  Review ✓
PR #1 已创建  [打开 PR]
```

Running 时改成显示当前已完成项和当前阶段，不声称最终完成。

### 4. Human-readable execution flow

第一版不做自由布局 DAG 图，也不解析 Agent 文本。

流程由现有结构化数据生成：

- WorkAttempt sequence / reason / status
- DAG node kind / state
- Review decisions
- Verification evidence
- Publication / change request 状态

目标是形成简洁 timeline，例如：

```text
Review ✓ → Fix ✓ → Review: Rework → Fix ✓
→ Build ✓ · Unit Test ✓ · Integration Test ✓
→ Final Review ✓ → Push ✓ → PR ✓

3 个 WorkAttempt · 2 次返工
```

实现只展示可可靠映射的节点和状态；无法可靠归类的节点不猜测，留到高级 DAG 详情。

### 5. “需要处理”区域

仅在用户真的需要操作时出现。

- `waiting_review` 且没有 Reviewer Expert：显示人工 Review panel
- `blocked`：突出 blocker code/context + Resume / Reconcile 操作
- Publication / change request 进入人工授权等待时：显示相应 pending action

Completed 状态不显示该区域。

### 6. Completion Gate

默认不完整展开。

- `gate.ready === true`
  - 只显示 `✅ 所有完成条件已满足`
  - `<details>` 内查看完整 Gate
- `gate.ready === false`
  - 第一层仅显示 missing 项
  - 已满足项放入折叠详情

现有 `renderGate()` 逻辑复用，但拆成 compact summary + detail。

### 7. Verification and Evidence

避免三个区域重复表达同一事实。

第一层只显示结构化验证状态：

- Build ✓/✗
- Unit Test ✓/✗
- Integration Test ✓/✗
- 其他 required evidence

完整 Evidence 表，包括 subject revision、verifier identity、environment identity、stale 等，移动到折叠“验证详情”。

### 8. Technical details

新增 `技术详情` 折叠区域，承载当前第一层中的平台字段：

- full Work ID
- state revision
- source type / source ref
- orchestration engine
- current subject revision
- current requirement revision
- current DAG revision
- requested expert / requested deployment
- repositoryId
- Review Task ID
- required/effective runtime profile
- blocked context / next action raw fields

### 9. Advanced execution & audit

原 `高级执行与审计信息` 拆成三个子组：

#### 执行详情
- Attempts
- Runs / Turns
- Workspaces

#### Dynamic DAG
- Current Plan / Nodes
- DAG Revisions
- Node Execution Generations
- Wait / External Event

#### 审计与诊断
- Planner / Validator Proposals
- Decision Chain
- Late / Unknown Results
- Source Observations
- Work Events

Publication 的人类可读状态移到主结果区；底层 artifact/commit/retry/error 仍可在高级详情中查看。

## Data Mapping

### Actual execution identity

优先顺序：

1. active WorkAttempt
2. latest WorkAttempt by sequence
3. requested Expert/Deployment 仅作为 fallback

### Repository display

优先：

1. latest relevant workspace `repositoryUrl` basename
2. deployment snapshot repository URL（如果现有 detail 暴露）
3. workspace repositoryId
4. work.repositoryId

不因为缺少友好名称而增加新的 Repository API。

### Duration

- completed / failed / cancelled：`completedAt - createdAt`（如 completedAt 存在）
- active：`now - createdAt`

UI 5 秒刷新时动态更新。

### Change summary

直接使用 `workspaceChangeSummary`：

- `diffStat.filesChanged`
- `insertions`
- `deletions`
- `changedFiles`
- `addedFiles`
- `deletedFiles`

默认只显示少量路径，完整列表折叠。

## State-specific behavior

### completed

第一屏：成功状态、结果摘要、验证、MR/PR、流程；Gate compact。

### running / queued / rework

第一屏：当前阶段、已完成步骤、实际 Expert/Deployment、当前 attempt；自动刷新。

### waiting_review

第一屏：明确“需要 Review”；如果有 Reviewer Expert，显示正在自动 Review；否则显示人工 Review 操作区。

### blocked

第一屏：block reason/context 优先于普通结果摘要；显示恢复路径。

### failed / cancelled

第一屏：失败/取消原因、最后成功阶段、最后 attempt；高级信息仍可展开。

## Testing Strategy

现有 `tests/expert-platform-admin-e2e.test.ts` 已覆盖 Admin HTML 关键元素和 Work API 数据结构。

本次新增/调整测试重点：

- Result-first 主区域和折叠区域存在。
- 技术字段从默认详情区移入 `技术详情`。
- completed 状态不显示无意义的 Resume/Reconcile/Cancel 主操作。
- blocked 状态显示 Resume/Reconcile/Cancel。
- waiting_review 显示人工 Review panel 的原有条件不回归。
- `workspaceChangeSummary` 能渲染 files changed / insertions / deletions。
- verification compact summary 正确反映 passed/failed evidence。
- changeRequest 存在时主结果区能打开 MR/PR。
- existing advanced DAG/audit DOM IDs 保留，避免审计能力回归。

## Files Expected to Change

Primary:

- `src/expert-admin-ui.ts`
- `tests/expert-platform-admin-e2e.test.ts`

可能增加独立的小 helper 测试文件；第一版不预期修改 Work/DAG runtime 或 database schema。

## Acceptance Criteria

使用最近完成的 OTA CRC WorkItem 作为实际验收样例：

- 第一屏无需展开即可看到：completed、OTA、otalib、review-fix-verify、代码变更摘要、Build/Unit/Integration/Review 全通过、PR #1。
- 第一屏不再展示 `r37`、完整 workspace subject hash、Review Task UUID 等内部字段。
- 能看出发生过两次 review rework，但无需阅读 Events 表。
- Completion Gate completed 时只占一行；详细条件可展开。
- 所有原有 DAG / Attempts / Workspace / Events / Evidence 信息仍可通过折叠区域查看。
- blocked / waiting_review Work 仍能完成原来的恢复与人工审核操作。
- 不改变 WorkItem / Dynamic DAG 行为或 API contract。
