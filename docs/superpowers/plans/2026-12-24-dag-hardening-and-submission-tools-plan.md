# Team Skill Hub 动态 DAG 架构加固与强类型交卷 Tool 实施方案

> **范围原则**：保留动态 DAG 架构（不改为固定状态机），将 `dsh-studio` 已验证有效的 6 项核心机制（强类型 Tool 即刻反馈、单事务原子落库、ID 锚点契约、显式幂等键、精确纠错反馈、确定性错误直断）落到 `team-skill-hub` 的现有扩展点上。
> **运行前提**：生产环境默认全部配置 MCP，因此 `submit_review_result` / `submit_agent_outcome` 是标准主路径；不修改 Worker ↔ Hub gRPC 协议。

---

## 一、总体架构变化图

```mermaid
flowchart LR
  subgraph AgentSession["Worker 容器内（Claude / Codex 会话）"]
    A["Agent / Reviewer"]
  end

  subgraph MCP["Hub MCP 网关（src/mcp.ts）"]
    T1["submit_review_result<br/>严格白名单 + schema + requirementId<br/>出错当场返回修复提示"]
    T2["submit_agent_outcome<br/>status + reasonCode + handoff<br/>出错当场返回修复提示"]
  end

  subgraph Store["SQLite 单事务层（work-orchestration-store.ts）"]
    DB1[("expert_tasks<br/>structured_submission_json")]
    DB2[("work_review_decisions<br/>UNIQUE(work_item_id, node_execution_id)")]
    DB3[("work_items + attempts + rework<br/>单事务原子提交")]
  end

  subgraph Runtime["Hub 动态 DAG 编排与调度"]
    P["WorkDagJsonPlanner<br/>透传 repairFeedback.details<br/>无 approval obligation 时隐藏 approval kind"]
    R["ReviewDagAdapter / AgentDagAdapter<br/>优先读 structured_submission_json<br/>回退 extractJsonObject"]
    CB["WorkDagRuntime.reconcileActive<br/>确定性错误 1 次直断 / 瞬态错误指数退避"]
  end

  A -->|"Bearer worker-mcp-readonly<br/>+ x-skill-hub-execution-token"| T1
  A -->|"Bearer worker-mcp-readonly<br/>+ x-skill-hub-execution-token"| T2
  T1 -->|"仅写当前 taskId 草案<br/>不推状态机"| DB1
  T2 -->|"仅写当前 taskId 草案<br/>不推状态机"| DB1
  DB1 --> R
  R -->|"单事务原子写入"| DB2
  R -->|"单事务原子写入"| DB3
  P --> CB
```

---

## 二、六个模块的详细设计

### 模块 1：强类型交卷 MCP Tools + 出错即刻反馈（借鉴 `dsh-studio/src/host/tools.js`）

#### 1.1 宿主位置与安全边界（直接走 `team-skill-hub` 内置 MCP 服务，零越权）
不需要另起服务，也不改动 Worker ↔ Hub gRPC 协议——直接复用 `team-skill-hub` 现有 MCP 通道：
- **注册位置**：直接新增在 [src/mcp.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/mcp.ts#L305-L310) 的 `WORKER_MCP_COLLABORATION_TOOLS` 旁（同属仅供 `worker-mcp-readonly` 调用的 Worker 侧内置 MCP 工具），同时自动出现在 `tools/list` 中供管理面查看。
- **凭据透传**：Worker 侧 [docker-agent-executor.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/expert-platform/docker-agent-executor.ts#L692-L720) 已自动把 `claim.collaborationToken` 作为 HTTP header `x-skill-hub-execution-token` 注入 Codex 与 Claude 的 `skillhub` MCP 配置。
- **身份绑定**：Hub 侧 [src/mcp.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/mcp.ts#L586-L625) 已通过 `expertTaskStore.getCollaborationContext(executionToken, principal.tenantId)` 将 token 精确绑定到当前运行的 `(taskId, runId, fencing, principalId, scope)`，并在任务重领/结束时吊销。

**本次改动**：
1. **Token 签发范围扩展**（[task-store.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/expert-platform/task-store.ts#L946-L953)）：
   - 除现有 `source_client === "work_dag"` 外，也为 `source_client === "work_dag_shared_review"` 签发 `collaborationToken`（执行令牌）。
   - **严格能力隔离**：
     - 现有 `consult_expert` / `recall_expert` 在 [src/mcp.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/mcp.ts) 内校验 `context.task.sourceClient === "work_dag"`，**禁止** `work_dag_shared_review` 调用协作专家工具。
     - `submit_review_result` 仅允许 review 任务（`sourceClient === "work_dag_shared_review"` 或 `idempotencyKey` 对应 review 节点）调用。
     - `submit_agent_outcome` 仅允许 `sourceClient === "work_dag"` 的 agent 任务调用。
2. **Tool 白名单自动注入**（[expert-dispatch-service.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/expert-platform/expert-dispatch-service.ts#L387-L405)）：
   - 当部署快照已配置 `deploymentSnapshot.mcp` 时：
     - Review 任务自动在 `allowedTools` 中追加 `submit_review_result`（并过滤掉 `consult_expert` / `recall_expert`）。
     - DAG Agent 任务自动在 `allowedTools` 中追加 `submit_agent_outcome`。
   - **零 Worker 升级依赖**：Worker 现成代码会直接把 `allowedTools` 写入 Codex `enabled_tools` / Claude `--tools`。

#### 1.2 两个 Tool 的契约与“即刻反馈”行为（[src/mcp.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/mcp.ts)）

所有交卷 Tool 统一走 `dsh-studio` 同款严格封装：
1. **未知字段即刻拒收**：对照白名单检查入参 `Object.keys(args)`，多传任何未知键立即返回清晰错误（列出合法键名），绝不静默忽略。
2. **业务与语义当场校验**：
   - **`submit_review_result`**：
     - 参数：`decision`（`"accepted" | "rework"`）、`summary`（必填字符串）、`findings`（严格 schema 数组）、`requirementCoverage`（数组，项含 `requirementId?`、`requirement`、`status`、`evidence?`）。
     - 服务端当场加载该任务对应的 `downstreamRequirementTexts`、`downstreamKinds` 与 `requirementCatalog`（带 ID 清单），直接运行 `parseAgentReviewResult(...)` 校验：
       - 字段缺失 / 类型错误 / 未知枚举 → 立即返回具体字段名与修正指引；
       - `requireRequirementCoverage` 缺失 `summary` 或空 `requirementCoverage` → 立即报错提醒补全；
       - 误对 `in_scope` 需求标 `deferred` 或传了不存在的 `requirementId` → **当场报错并列出合法的 `requirementId` 清单与 scope**，让 Reviewer 在退出前当场修对重调！
     - 校验通过后：将规范化结果写入 `expert_tasks.structured_submission_json`（绑定当前 `run_id` 与 `fencing`，重复调用覆盖同一 `run_id` 的最新合法提交），并返回 **读回对账摘要**（最终生效的 `decision`、各 `requirementId` 判定状态、是否触发了 `critical/high` 强制降级 `rework`）。
   - **`submit_agent_outcome`**：
     - 参数：`status`（`"succeeded" | "blocked" | "failed"`）、`summary`（必填）、`reasonCode`（`blocked/failed` 时必填，大写下划线枚举）、`handoff?`（结构化 5 段交接：`summary/changes/decisions/openQuestions/risks` 或现有 `AgentSemanticHandoff` schema）。
     - 当场校验 `status` / `reasonCode` / `handoff` 合法性，出错立即返回修正提示；通过后写入 `expert_tasks.structured_submission_json` 并返回读回摘要。
3. **绝不越权推状态机**：两个 Tool 都**只写 `expert_tasks.structured_submission_json`**，不改 `work_items`、不推 DAG 节点状态；状态推进仍 100% 归 Hub `reconcile` 负责。

#### 1.3 持久化与读取策略（[task-store.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/expert-platform/task-store.ts)）
- `expert_tasks` 表平滑迁移新增列：`structured_submission_json TEXT`、`structured_submission_run_id TEXT`、`structured_submission_at INTEGER`（幂等 `ALTER TABLE`，老库零破坏）。
- `ReviewDagAdapter.reconcile()` / `AgentDagAdapter.reconcile()` 读取顺序（默认所有生产 deployment 均已配置 MCP）：
  1. **标准主路径**：若 `task.structuredSubmission` 存在且 `structured_submission_run_id === task.runId` → 直接采用该已校验的结构化结果；
  2. **极端容错 / 既有单测兜底**（模型偶发漏调 Tool，或纯离线单测未挂载 MCP 时）：
     - **Review**：走 `extractJsonObject` + `parseAgentReviewResult`（含 `requirementId` / `downstreamKinds` 严格校验），若部署已配置 MCP 但未调 Tool 则额外记录观测事件便于追踪；
     - **Agent**：必须命中 `<TEAM_SKILL_HUB_OUTCOME>` 协议标签，缺失则按方案 A 直接 fail-closed 判失败（`AGENT_OUTCOME_PROTOCOL_MISSING`）。
- 同步更新 Review / Agent prompt：明确要求“**必须调用 `submit_review_result` / `submit_agent_outcome` 提交最终结果**；不要调用其他 WorkItem/DAG 控制工具”。

---

### 模块 2：Review 验收单事务 + `nodeExecutionId` 幂等（借鉴 `store.mutate` + `idempotency.js`）

- **Schema 平滑迁移**（[work-orchestration-store.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/expert-platform/work-orchestration-store.ts#L828-L837)）：
  - `work_review_decisions` 新增列 `node_execution_id TEXT`。
  - 新增局部唯一索引：`CREATE UNIQUE INDEX IF NOT EXISTS idx_work_review_node_exec ON work_review_decisions(work_item_id, node_execution_id) WHERE node_execution_id IS NOT NULL`。
- **单事务原子方法**：在 `WorkOrchestrationStore` 新增 `applyDagReviewDecisionAtomically(...)`：
  - 在单个 `BEGIN IMMEDIATE ... COMMIT` 内完成：
    1. 若存在 `(work_item_id, node_execution_id)` 记录 → 直接返回已有记录（**彻底取代 `reason` 字符串相等去重**）；
    2. 必要时结束 active attempt（`waiting_review`）或转换工作项至 `waiting_review`；
    3. 插入 `work_review_decisions`（附带 `node_execution_id`）并记录 `review.decided` 事件；
    4. 按 `decision` 在**同一事务**内推进状态：
       - `accepted` → 若处于 `waiting_review` 转回 `running`；
       - `rework` → 检查 `maxReworkAttempts`：超限则 `blockWork(review_rework_limit_reached)`，否则执行 `requestRework`（已包含 `boundedReviewContext` ≤ 4000 保护）；
       - `rejected` → 转换至 `failed`。
  - 任何一步校验失败整笔 `ROLLBACK`，**结构上消除半提交脏状态与重复插入**。
- `ReviewDagAdapter.reconcile()` 改调该单事务方法；仅当老路径未传 `nodeExecutionId`（人工审核）时保持原有 `submitReviewDecision` 不变。

---

### 模块 3：`requirementCoverage` 稳定 `requirementId` 契约（借鉴 `acceptance.js`）

- **Prompt 侧**（[work-dag-expert-adapters.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/expert-platform/work-dag-expert-adapters.ts#L1395-L1450)）：
  - 从 `RequirementSnapshot` 和下游 DAG 节点构造本轮 `reviewRequirementCatalog`：
    ```json
    [
      { "id": "req:1", "scope": "in_scope", "text": "..." },
      { "id": "req:downstream:1", "scope": "downstream", "text": "..." }
    ]
    ```
  - 同时把 `reviewRequirementCatalog` 持久化到任务上下文（或由 `workItemId + requirementRevision + dagRevision + nodeId` 确定性重建，无需新增表！），确保 `submit_review_result` Tool 和 `ReviewDagAdapter.reconcile()` 拿到的 ID 表**100% 一致**。
- **解析与校验侧**（[work-review.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/expert-platform/work-review.ts)）：
  - `requirementCoverage` 允许可选字段 `requirementId`：
    - 若带 `requirementId`：
      - 不在 `catalog` 内 → Tool 调用时即刻报错并列出合法 ID；
      - `scope === "downstream"` → 无论措辞怎么改写，直接保留 `deferred`；
      - `scope === "in_scope"` 且标了 `deferred` → Tool 调用时即刻报错（文本回退路径仍按 `unknown` → `rework` 兜底）。
    - 若未带 `requirementId`（旧模型/未走 Tool 回退）：平滑沿用现有精确匹配 + `downstreamKinds` 语义判定。

---

### 模块 4：统一 JSON 抽取 + 透传 `repairFeedback.details` + 隐藏非必需 `approval`（借鉴 `tools.js` 精确反馈）

1. **抽出公共模块 `src/expert-platform/json-output-extractor.ts`**：
   - `extractJsonObject(raw: string): unknown`：直接 `JSON.parse` → 优先遍历 ```` ```json ```` 围栏 → 遍历其他围栏 → 首 `{` 末 `}` 窗口。
   - [work-review.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/expert-platform/work-review.ts) 与 [work-dag-planners.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/expert-platform/work-dag-planners.ts) 共用同一实现（Planner 也不再因围栏 JSON 直接 `json_parse` 失败）。
2. **修复 `repairFeedback.details` 丢失 Bug**（[work-dag-planners.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/expert-platform/work-dag-planners.ts#L469-L478)）：
   - 将 `work-dag-engine.ts:455` 已经算好的 `repairFeedback.details`（如 `approval node "X" capability "Y" is not required by WorkItem obligations`）正式透传进发给模型的 payload（最多 16 条，单条 ≤ 240 字）。
   - 在 repair prompt 中明确指示：“按 `repairFeedback.details` 逐条修正对应节点”。
3. **动态隐藏 `approval` node kind**（保留动态 DAG）：
   - 当 `input.obligations` 不含任何 `approval.work_completion.*`、`approval.publish_work_branch.*` 或 `approval.required_approved` 事实时：
     - 发给 `WorkDagJsonPlanner` 的 system prompt 的 `Allowed node kinds` **动态去掉 `approval`**，同时 `planningContract.executorCapabilities` 中移除 `approval`；
     - Validator 侧保持现有硬校验兜底。
   - 效果：保留完整动态 DAG 能力，但模型在无审批义务时**根本看不到 `approval` 这个选项**，不再浪费首轮规划和 repair。

---

### 模块 5：Reconcile 确定性错误直断（借鉴 `dispatch-deadlock.js`）

- 在 [work-dag-runtime-service.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/expert-platform/work-dag-runtime-service.ts) 维护确定性错误码集合：
  - `DETERMINISTIC_RECONCILE_ERROR_CODES`：`INVALID_WORK_REQUEST`、`INVALID_REVIEW_DECISION`、`INVALID_REWORK_REQUEST`、`WORK_SUBJECT_REQUIRED`、`WORK_ATTEMPT_NOT_FOUND`、`WORK_REWORK_NOT_ALLOWED`。
- 命中确定性错误时：**第 1 次即调用 `this.block(..., "DAG_RECONCILE_DETERMINISTIC_FAILURE", ...)`**，不再重试 5 次等待 30 秒。
- 瞬态错误（如 `STALE_WORK_REVISION`、SQLite `SQLITE_BUSY`、网络超时）：继续走指数退避（2s → 4s → 8s → 16s）+ 5 次熔断。

---

### 模块 6：协议输出缺失策略（已确认：方案 A — Hub 侧严格 fail-closed）

- Worker 侧（`agent-execution-outcome.ts`）保持发出 `AGENT_OUTCOME_PROTOCOL_MISSING` 阶段事件而不提前拦截（避免已调 `submit_agent_outcome` 的任务因未重复写文本标签被 Worker 误杀）。
- 最终判定收口在 **Hub `AgentDagAdapter.reconcile()`**：
  1. 已通过 `submit_agent_outcome` Tool 提交当前 `runId` 的 `structuredSubmission` → **直接放行**，不再依赖 `<TEAM_SKILL_HUB_OUTCOME>` 标签；
  2. 未调 Tool 且存在 `AGENT_OUTCOME_PROTOCOL_MISSING` warning → **严格 fail-closed 判失败**（`AGENT_OUTCOME_PROTOCOL_MISSING`）。

---

## 三、涉及文件清单（预估）

| 文件 | 改动内容 |
| :--- | :--- |
| `src/expert-platform/json-output-extractor.ts` *(新增)* | 公共 `extractJsonObject()` 围栏/窗口提取器 |
| `src/expert-platform/task-store.ts` | `expert_tasks` 新增 `structured_submission_*` 列与读写方法；为 `work_dag_shared_review` 签发执行 token |
| `src/expert-platform/expert-dispatch-service.ts` | 按任务类型自动注入 `submit_review_result` / `submit_agent_outcome` 到 `allowedTools` 并隔离协作工具 |
| `src/mcp.ts` | 注册 `submit_review_result` 与 `submit_agent_outcome`，实现未知字段拒收 + 即刻业务校验 + 读回对账 |
| `src/expert-platform/work-dag-requirements.ts` | 导出确定性的 `reviewRequirementCatalog()` 生成函数（带 `id` + `scope`） |
| `src/expert-platform/work-review.ts` | 使用 `extractJsonObject`；支持 `requirementId` 校验与详细可读报错信息（供 Tool 即刻反馈） |
| `src/expert-platform/work-orchestration-store.ts` | `work_review_decisions` 新增 `node_execution_id` 列与局部唯一索引；新增单事务 `applyDagReviewDecisionAtomically()` |
| `src/expert-platform/work-dag-expert-adapters.ts` | Review/Agent prompt 注入 Tool 使用指引与 `reviewRequirementCatalog`；`reconcile()` 优先读 `structuredSubmission`；Review 验收改调单事务原子方法 |
| `src/expert-platform/work-dag-planners.ts` | 使用 `extractJsonObject`；透传 `repairFeedback.details`；无审批义务时隐藏 `approval` kind |
| `src/expert-platform/work-dag-runtime-service.ts` | Reconcile 错误分级：确定性错误 1 次直断，瞬态错误指数退避 + 5 次熔断 |
| `src/expert-platform/agent-execution-outcome.ts` | 方案 A：缺 `<TEAM_SKILL_HUB_OUTCOME>` 协议标记时 fail-closed 判失败（已通过 `submit_agent_outcome` 提交结构化结果时豁免） |
| `tests/*` | 覆盖全部 6 个模块的 TDD 单测（含 MCP Tool 未知字段拒收、非法 `requirementId` 当场报错、重提交覆盖、单事务回滚、幂等重放、`details` 透传、隐藏 `approval`、确定性错误 1 次直断） |

---

## 四、实施顺序与风险控制

1. **阶段 1（底层原子与抽取）**：`json-output-extractor.ts` + 模块 2（单事务 + `nodeExecutionId` 幂等）+ 模块 5（确定性错误直断）
2. **阶段 2（Planner 加固）**：模块 4（`repairFeedback.details` 透传 + 动态隐藏 `approval` + Planner JSON 容错）
3. **阶段 3（契约与强类型 Tool）**：模块 3（`requirementId` 目录）+ 模块 1（`submit_review_result` / `submit_agent_outcome` MCP Tools + `task-store` 持久化 + Adapter 优先读取）
4. **阶段 4（协议收敛与回归）**：模块 6（缺失协议策略）+ 全量构建与定向/回归测试 + 部署验收

---

## 五、已确认的决策记录

1. **Tool 宿主位置**：直接新增在 `team-skill-hub` 现有 MCP 服务（[src/mcp.ts](file:///root/workspace/skill-hub-workspace/team-skill-hub/src/mcp.ts)）中，复用 `worker-mcp-readonly` 与 `x-skill-hub-execution-token`，不另起服务、不改 gRPC 协议。
2. **Tool 数量**：本批 **2 个一起实现**（`submit_review_result` + `submit_agent_outcome`）。
3. **模块 6（缺协议标记）**：采用 **方案 A（严格 fail-closed）**，既未调 `submit_agent_outcome` 又缺 `<TEAM_SKILL_HUB_OUTCOME>` 一律判失败，同步更新 2 个旧兼容测试。
4. **MCP 为默认标准路径**：生产环境所有 deployment 默认均已配置 MCP，交卷 Tool 为标准主路径；文本解析仅作为离线单测及模型偶发漏调 Tool 时的严格兜底（Agent 漏调且无协议标签直接 fail-closed 判失败；Review 漏调记观测告警并走严格校验）。
