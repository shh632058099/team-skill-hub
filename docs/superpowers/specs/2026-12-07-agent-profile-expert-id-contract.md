# Agent Profile 与 Expert ID 契约修复设计

- 日期：2026-12-07
- 状态：Proposed
- 范围：Team Skill Hub MCP / Expert Platform / Dynamic DAG 诊断

## 1. 背景与问题

Team Skill Hub 存在两个不同的注册体系：

- **Agent Profile**：来自 Skill Hub Registry 的 `AGENT.yaml`，例如 `ota-expert`。它描述团队可复用的 Skill、Prompt、Tool 等知识资产。
- **Expert Definition**：来自 Expert Platform，例如 `ota`。它是执行路由使用的专家身份，并由 Deployment 绑定 Worker、执行器、仓库和运行环境。

Agent Profile ID 不是 Expert Platform ID。当前 MCP 工具说明没有把这两个 ID 的语义讲清楚，`resolve_agent` 的返回值容易被误用为 `submit_work.expertId`。

另有三个相关缺口：

1. `submit_work` 没有在创建 WorkItem 前校验显式 `expertId`，无效 ID 会进入 WorkItem/Dynamic DAG，随后才以笼统的执行能力错误阻塞。
2. `workSourceRequestSlot()` 在 `routingMode=auto` 时忽略显式传入的 `expertId`，同一个原生用户请求可能把不同专家的请求错误去重。
3. `WorkDagPolicyContextResolver` 保留了 `routingIssue`，但 DAG 校验只返回 `PLAN_EXECUTOR_CAPABILITY_UNAVAILABLE`，原始路由错误没有进入提案诊断。

## 2. 目标

- 在 MCP 工具契约中清楚区分 Agent Profile ID 与 Expert Platform ID。
- 显式传入 `expertId` 时，在 WorkItem 创建前完成专家存在性、启用状态和 principal 授权校验。
- 保持专家选择与资源选择两个维度独立。
- 使自动资源路由的原生请求去重包含显式 Expert 约束。
- 保留原始路由错误，避免将专家不存在、权限不足等问题隐藏为通用执行能力错误。
- 增加回归测试，覆盖本次 Claude CLI 调用链。

## 3. 非目标

- 不在 Agent Profile 中新增 Expert ID 字段。
- 不建立 `ota-expert -> ota` 之类的硬编码别名或隐式映射。
- 不改变 `AGENT.yaml` 的注册模型。
- 不调整 Worker、Deployment、Repository 的执行配置模型。
- 不修改现有 OTA 集成测试脚本 `test_ota_flow.sh`。
- 不部署、不重启服务、不提交或 Push。

## 4. API 语义

### 4.1 两个 ID 保持独立

| 字段 / 工具 | 身份 | 含义 |
|---|---|---|
| `resolve_agent` 返回的 Agent Profile | Skill Hub Registry | 团队知识资产配置 |
| `get_agent` 的 Agent Profile | Skill Hub Registry | 读取 Agent Profile 内容 |
| `list_available_experts` 返回的 `expertId` | Expert Platform | 可供当前 principal 使用的执行专家 |
| `submit_work.expertId` | Expert Platform | 固定本次 Work 使用的 Expert |

工具说明必须明确：不能把 `resolve_agent` / `get_agent` 返回的 Profile ID 传给 `submit_work.expertId`。

### 4.2 专家选择与资源选择正交

- 显式提供 `expertId`：固定 Expert。
- 不提供 `expertId`：由 Hub 自动选择 Expert。
- `routingMode=auto`：自动解析 Deployment / Repository；如果同时提供 `expertId`，仍然固定该 Expert。
- `routingMode=explicit`：按显式的资源路由字段选择 Deployment / Repository。
- `routingMode` 不决定是否固定 Expert。

因此，以下请求是合法且有明确语义的：

```json
{
  "expertId": "ota",
  "routingMode": "auto"
}
```

它表示固定 OTA Expert，但由 Hub 自动选择匹配的 Deployment 和 Repository。

### 4.3 专家目录查询

`list_available_experts` 的说明应允许它用于任何需要准确 Expert ID 的显式专家选择，不应将其限定为 `routingMode=explicit`。

## 5. 提交前校验

新增 `ExpertDispatchService.assertExpertAvailable(principalId, expertId)`，供 MCP `submit_work` 调用：

1. 通过 ExpertStore 查询 Definition。
2. Definition 不存在或未启用，返回 `EXPERT_NOT_FOUND`。
3. 没有该 Expert 的 active Deployment，返回 `EXPERT_NOT_FOUND`。
4. 存在 active Deployment，但没有任何 Deployment 授权当前 principal，返回 `EXPERT_FORBIDDEN`。
5. 至少有一个 active Deployment 授权当前 principal，则通过。

校验应发生在 MCP 会话/原生请求绑定校验之后、`mcpWorkAdapter.submit` 之前。这样错误请求不会创建 WorkItem，也不会产生 source-request 去重记录。

该校验只确认 Expert 对当前 principal 可用，不提前选择具体 Deployment 或 Repository；后续 Dispatch 仍负责完整的资源、能力和执行配置校验。

## 6. MCP 工具说明

- `resolve_agent` 和 `get_agent`：明确返回的是 Agent Profile，不是 Expert Platform Expert。
- `list_available_experts`：明确它返回的是可用执行专家的准确 ID，可用于 `submit_work.expertId`。
- `submit_work.expertId`：字段描述明确要求使用 `list_available_experts` 返回的 Expert ID，不得使用 Agent Profile ID。
- `submit_work.routingMode`：说明它只控制资源路由，不控制 Expert 选择。
- `submit_work` 总体描述：说明显式 Expert 与自动资源路由可以组合；省略 Expert 才是完全自动专家路由。

## 7. 原生请求去重

当前 `workSourceRequestSlot()` 在 auto 模式下只包含 `workflowId` 和 `requirementsDigest`，没有包含显式传入的 `expertId`。

调整为：

- explicit：继续包含 Expert、Repository、Deployment、Workflow、Requirements。
- auto：包含 Expert（未指定时为 null）、Workflow、Requirements。
- auto 模式继续忽略 Repository / Deployment 占位值，因为这些字段由 Hub 自动解析。

这样同一个原生用户 turn：
- 相同 Expert、相同资源路由模式可以重放去重。
- 不同显式 Expert 不会错误复用同一个 WorkItem。
- 完全自动路由与固定 Expert 的请求不会混淆。

## 8. Dynamic DAG 路由错误透明化

`WorkDagPolicyContextResolver` 已把路由错误规整为安全错误码并放入 `routingIssue`。保留当前通用校验码 `PLAN_EXECUTOR_CAPABILITY_UNAVAILABLE`，同时：

1. `DagPlanValidation` 增加可选的 `routingIssue`。
2. 当 DAG 中存在 agent / verification / review 节点且 policy context 有路由错误时，校验结果保留该错误码。
3. `WorkOrchestrationStore.submitDagProposal()` 将原始 `routingIssue` 一并写入 proposal decision codes。

这样既保留既有通用 Gate 语义，也让诊断结果包含 `EXPERT_NOT_FOUND`、`EXPERT_FORBIDDEN` 等具体原因。

## 9. 回归测试

- ExpertDispatchService：有效、未知、未启用、未授权 Expert。
- MCP 工具契约：Profile 与 Expert 的区别、Expert 目录说明、`expertId` 与 `routingMode` 字段说明。
- MCP 提交边界：把 `ota-expert` 传给 `submit_work.expertId` 时返回 `EXPERT_NOT_FOUND`，且数据库中不创建对应 WorkItem。
- 兼容性：`expertId=ota` + `routingMode=auto` 仍可正常提交并自动选择资源。
- 原生请求去重：auto 模式下同一 turn、相同 Expert 可以重放；不同 Expert 必须产生不同 WorkItem。
- DAG Policy：原始 `routingIssue` 被保留，并进入 proposal 的诊断 codes。

## 10. 兼容性与安全

- 不改变 MCP 工具名称和现有字段名称。
- 正确的 Expert ID 调用保持兼容。
- 无效或无权 Expert 从“创建 Work 后再阻塞”提前变为“提交时拒绝”。
- 不自动把 Profile ID 转换成 Expert ID，避免跨注册表耦合和错误委派。
- 专家授权检查只基于当前请求认证得到的 principal，不接受模型传入的 principal 或权限范围。
