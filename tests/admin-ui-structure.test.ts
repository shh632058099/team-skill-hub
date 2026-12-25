import assert from "node:assert/strict";
import test from "node:test";

import {
  ADMIN_API_KEYS_HTML,
  ADMIN_GOVERNANCE_HTML,
  ADMIN_HTML,
  ADMIN_LOGIN_HTML,
  ADMIN_MODULE_HTML,
  ADMIN_MODULE_INDEX_HTML,
  ADMIN_OBSERVABILITY_HTML,
  ADMIN_OBSERVABILITY_INDEX_HTML,
} from "../src/admin-ui.js";
import { ADMIN_EXPERTS_HTML } from "../src/expert-admin-ui.js";

function assertContainsAll(text: string, values: string[]): void {
  for (const value of values) assert.ok(text.includes(value), `expected HTML to contain ${value}`);
}

test("admin observability index stays an index instead of embedding legacy lists", () => {
  assertContainsAll(ADMIN_OBSERVABILITY_INDEX_HTML, [
    "/admin/observability/sessions",
    "/admin/observability/hooks",
    "/admin/observability/candidate-detections",
    "/admin/observability/mcp-calls",
    "/admin/observability/reuse",
    "/admin/observability/failures",
  ]);
  for (const legacyId of [
    "sessionsTable",
    "clientEventsTable",
    "candidateDetectionsTable",
    "callsTable",
    "operationalHealth",
    "sessionAnalytics",
  ]) {
    assert.ok(!ADMIN_OBSERVABILITY_INDEX_HTML.includes(legacyId), `observability index should not contain ${legacyId}`);
  }
});

test("legacy admin tabs route migrated modules to stable pages", () => {
  assertContainsAll(ADMIN_HTML, [
    'observability:"/admin/observability"',
    'review:"/admin/review"',
    'gaps:"/admin/gaps"',
    'governance:"/admin/governance"',
    "location.href=stableRoute",
    "location.replace(stableRoute)",
    "审核中心",
    "Skill Bundle 导入",
  ]);
});

test("access control explains roles and exposes expert deployment authorization", () => {
  assertContainsAll(ADMIN_HTML, [
    "角色与通用权限",
    "developer",
    "internal",
    "customer-write",
    "restricted-env",
    "专家部署访问权限",
    "expertAuthUserId",
    "loadExpertAuth",
    "saveExpertAuth",
    "专家授权",
    "/admin/api/expert-config/deployments",
    "同一个 User ID 的所有 API Key 共享这里的授权",
  ]);
  assert.ok(!ADMIN_HTML.includes("worker-mcp-readonly"), "ADMIN_HTML should not expose worker-mcp-readonly preset");
  assert.ok(
    !ADMIN_API_KEYS_HTML.includes("worker-mcp-readonly"),
    "ADMIN_API_KEYS_HTML should not expose worker-mcp-readonly preset",
  );
  assertContainsAll(ADMIN_API_KEYS_HTML, [
    "createRolePresets",
    "editRolePresets",
    "row-actions",
    "api-keys-table",
    "openEdit",
    "saveEditKey",
    'method:"PUT"',
  ]);
});

test("migrated admin modules are removed from the legacy dashboard payload", () => {
  for (const legacyView of ["observability", "review", "gaps", "governance"]) {
    assert.ok(
      !ADMIN_HTML.includes(`data-view="${legacyView}"`),
      `legacy ${legacyView} view should be removed from ADMIN_HTML`,
    );
  }
  for (const legacyLoader of ["loadObservability", "loadCandidates", "loadGaps", "loadArtifactGovernance"]) {
    assert.ok(
      !ADMIN_HTML.includes(`function ${legacyLoader}`),
      `legacy ${legacyLoader} implementation should be removed from ADMIN_HTML`,
    );
  }
});

test("observability list filters use user-facing labels and boolean selects", () => {
  assertContainsAll(ADMIN_OBSERVABILITY_HTML, [
    "关键字",
    "用户 / Actor ID",
    "仓库",
    "会话状态",
    "运行时状态",
    "Hook 事件",
    "包含 MCP 调用",
    "包含证据",
    "发生知识复用",
    "开始时间（从）",
    "结束时间（到）",
    "每页数量",
    "筛选",
    "清除",
    "上一页",
    "下一页",
    "<option value='true'",
    "<option value='false'",
  ]);
  assert.ok(!ADMIN_OBSERVABILITY_HTML.includes(">Apply<"));
  assert.ok(!ADMIN_OBSERVABILITY_HTML.includes(">Clear<"));
  assert.ok(!ADMIN_OBSERVABILITY_HTML.includes(">Previous<"));
  assert.ok(!ADMIN_OBSERVABILITY_HTML.includes(">Next<"));
  assertContainsAll(ADMIN_OBSERVABILITY_HTML, [
    "data-actor",
    "data-tenant",
    'q.set("actorId",tr.dataset.actor)',
    'q.set("tenantId",tr.dataset.tenant)',
    'params.get("actorId")',
    'params.get("tenantId")',
  ]);
});

test("review center exposes unified filters and list controls", () => {
  assertContainsAll(ADMIN_MODULE_HTML, [
    "审核中心",
    "关键字",
    "状态",
    "内容类型",
    "Item Kind",
    "仓库",
    "来源类型",
    "审核人",
    "提交人",
    "Namespace / Skill 分类",
    "skillCollection",
    "Import Type",
    "每页数量",
    "筛选",
    "清除",
    "上一页",
    "下一页",
    "刷新",
    "暂无记录",
    "/admin/api/review-items",
    "externalPublicationUrl",
    "data-review-id",
    "reviewPrev",
    "reviewNext",
    "reviewRefresh",
    "操作判断",
    "UPDATE · 已关联",
    "打开 Diff 确认",
    "artifactOperationLabel",
    "NEEDS REVIEW · 需要复核",
  ]);
});

test("candidate and bundle details share the unified review shell with clickable actions", () => {
  assertContainsAll(ADMIN_MODULE_HTML, [
    "返回审核列表",
    "候选详情",
    "Bundle 详情",
    "历史记录",
    "批准",
    "拒绝",
    "发布 PR/MR",
    "刷新 PR/MR 状态",
    "打开 PR/MR",
    "PR/MR 编号",
    "源分支",
    "目标分支",
    "删除已发布内容",
    "重新批准",
    "删除 Candidate",
    "删除 Bundle",
    "不会删除远端已创建的分支或 PR/MR",
    "method:'DELETE'",
    "重试发布 PR/MR",
    "Namespace",
    "Import Type",
    "Replacement Root",
    "Snapshot",
    "Skill",
    "Files",
    "基于最新 Target 新建 Import",
    "runCandidateAction",
    "runBundleAction",
    "button.disabled=true",
    "button.disabled=false",
    "/admin/api/skill-bundles/",
    "/admin/api/knowledge-candidates/",
  ]);
  assertContainsAll(ADMIN_MODULE_HTML, ['target="_blank"', 'rel="noopener noreferrer"']);
});

test("pending Candidate diff is collapsed and loaded lazily on click", () => {
  assertContainsAll(ADMIN_MODULE_HTML, [
    ".candidate-diff-line.add{background:#dafbe1;color:#116329}",
    ".candidate-diff-line.remove{background:#ffebe9;color:#82071e}",
  ]);
  assertContainsAll(ADMIN_MODULE_HTML, [
    "查看变更 Diff",
    "收起变更 Diff",
    "candidateDiffToggle",
    "candidateDiffPanel",
    "toggleCandidateDiff",
    "/diff",
    "addedLines",
    "removedLines",
    "candidate-diff-line",
  ]);
  assert.ok(
    ADMIN_MODULE_HTML.includes("status==='pending'"),
    "Diff control should be wired from the pending Candidate branch",
  );
  assert.ok(
    ADMIN_MODULE_HTML.includes("if(panel.dataset.loaded==='true')"),
    "re-expanding a loaded Diff should reuse the same page result",
  );
  assert.ok(
    ADMIN_MODULE_HTML.includes("requestJson('/admin/api/knowledge-candidates/'+encodeURIComponent(id)+'/diff')"),
    "Diff request should use the dedicated endpoint",
  );
});

test("pending Skill Bundle diff is collapsed and loaded lazily on click", () => {
  assertContainsAll(ADMIN_MODULE_HTML, [
    "bundleDiffToggle",
    "bundleDiffPanel",
    "toggleBundleDiff",
    "fileDiffs",
    "查看变更 Diff",
    "/preview",
  ]);
  assert.ok(
    ADMIN_MODULE_HTML.includes("['pending','review_stale'].includes(x.status)"),
    "Bundle Diff control should only be shown while review is pending or stale",
  );
  assert.ok(
    ADMIN_MODULE_HTML.includes("if(panel.dataset.loaded==='true')"),
    "Bundle Diff should reuse the already loaded preview when expanded again",
  );
  assert.ok(
    !ADMIN_MODULE_HTML.includes("<h3>当前 Preview</h3>"),
    "Bundle detail should not eagerly render the legacy preview block",
  );
});

test("review landing cards remain categories but all statuses target one list", () => {
  assertContainsAll(ADMIN_MODULE_INDEX_HTML, [
    "审核中心",
    "/admin/review/items",
    "/admin/review/items?status=pending",
    "/admin/review/items?status=publishing",
    "/admin/review/items?status=review_stale",
    "/admin/review/items?status=published_drifted",
    "全部审核项",
    "待审核",
    "等待合并",
    "审核已过期",
    "发布内容漂移",
    "/admin/review/history",
    "历史记录",
    "/admin/api/review-summary",
  ]);
  assert.ok(!ADMIN_MODULE_INDEX_HTML.includes("/admin/review/candidates?status="));
  assert.ok(!ADMIN_MODULE_INDEX_HTML.includes("<table"));
});

test("review history exposes candidate and skill bundle sources truthfully", () => {
  assertContainsAll(ADMIN_MODULE_HTML, [
    "审核历史",
    "Candidate",
    "Skill Bundle",
    "historyType",
    "/admin/api/knowledge-candidates/history",
    "/admin/api/skill-bundles/",
    "查看 Bundle 历史",
    "未混合排序",
  ]);
});

test("legacy candidate routes normalize into the unified review center", () => {
  assertContainsAll(ADMIN_MODULE_HTML, [
    "/admin/review/candidates",
    "q.set('kind','candidate')",
    "/admin/review/items/candidate/",
    "location.replace",
  ]);
});
test("knowledge gap list keeps pagination controls after review-center refactor", () => {
  assertContainsAll(ADMIN_MODULE_HTML, [
    "gapPrev",
    "gapNext",
    "gapPage",
    "prev.disabled=!p.previousCursor",
    "next.disabled=!p.nextCursor",
    "最近出现",
  ]);
});

test("governance is a direct page and dashboard no longer embeds repository governance", () => {
  assertContainsAll(ADMIN_GOVERNANCE_HTML, ["仓库治理", "同步全部仓库", "/admin/api/repository-governance"]);
  assert.ok(
    ADMIN_GOVERNANCE_HTML.includes("<thead><tr><th>操作</th><th>仓库</th><th>Owner</th><th>状态</th>"),
    "repository governance table should keep 操作 as the first column",
  );
  assert.ok(
    ADMIN_GOVERNANCE_HTML.includes("row.appendChild(action);for(const value of values)"),
    "repository governance rows should append the action cell before data cells",
  );
  assert.ok(!ADMIN_HTML.includes('id="repositoryGovernanceTable"'));
  assert.ok(!ADMIN_HTML.includes('id="repositoryGovernanceSummary"'));
  assert.ok(!ADMIN_HTML.includes('id="syncAllRepositories"'));
});

test("admin login page and access tab expose browser session management", () => {
  assertContainsAll(ADMIN_LOGIN_HTML, [
    "管理员登录",
    "username",
    "password",
    "/admin/api/auth/login",
    "HttpOnly Session Cookie",
  ]);
  assertContainsAll(ADMIN_HTML, [
    "adminLoginStatus",
    "adminSessionsTable",
    "adminLogout",
    "reloadAdminSessions",
    "revokeOtherAdminSessions",
    "/admin/api/auth/sessions",
  ]);
});

test("governance page exposes Knowledge submission spec as a first-class action", () => {
  assertContainsAll(ADMIN_GOVERNANCE_HTML, [
    "Knowledge 回流规范",
    'href="/admin/knowledge-submission-spec"',
    'class="governance-spec-action"',
    ".governance-spec-action{",
  ]);
  assert.ok(
    !ADMIN_HTML.includes(
      '<div class="view" data-view="governance"><div class="card"><div class="actions"><a class="link" href="/admin/knowledge-submission-spec">Knowledge 回流规范 →</a></div>',
    ),
  );
});

test("knowledge submission spec admin page exposes editable rules, preview, history and rollback", async () => {
  const { ADMIN_KNOWLEDGE_SUBMISSION_SPEC_HTML } = await import("../src/admin-ui.js");
  assertContainsAll(ADMIN_KNOWLEDGE_SUBMISSION_SPEC_HTML, [
    "Knowledge 回流规范",
    "spec_version",
    "标题最大长度",
    "正文最大长度",
    "Sections",
    "安全/质量规则",
    "模板预览",
    "保存为新版本",
    "版本历史",
    "回滚",
    "/admin/api/knowledge-submission-spec",
  ]);
});

test("knowledge submission spec inline script is valid browser JavaScript", async () => {
  const { ADMIN_KNOWLEDGE_SUBMISSION_SPEC_HTML } = await import("../src/admin-ui.js");
  const scripts = [...ADMIN_KNOWLEDGE_SUBMISSION_SPEC_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    (match) => match[1]!,
  );
  assert.ok(scripts.length > 0, "spec page should contain an inline script");
  for (const script of scripts) {
    assert.doesNotThrow(() => new Function(script), "generated spec page inline script should parse");
  }
});

test("auto candidate policy admin page exposes shadow thresholds quotas and history", async () => {
  const { ADMIN_AUTO_CANDIDATE_POLICY_HTML } = await import("../src/admin-ui.js");
  assertContainsAll(ADMIN_AUTO_CANDIDATE_POLICY_HTML, [
    "Auto Candidate v3",
    "Shadow 阈值",
    "创建阈值",
    "每用户/小时",
    "每用户/天",
    "每仓库/小时",
    "每仓库/天",
    "全局/小时",
    "全局/天",
    "保存为新版本",
    "版本历史",
    "/admin/api/auto-candidate-policy",
  ]);
  const scripts = [...ADMIN_AUTO_CANDIDATE_POLICY_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    (match) => match[1]!,
  );
  assert.ok(scripts.length > 0);
  for (const script of scripts) assert.doesNotThrow(() => new Function(script));
});

test("access control landing page shows API key summary instead of an unbounded key list", () => {
  assertContainsAll(ADMIN_HTML, [
    "API Key 概览",
    "apiKeySummaryTotal",
    "apiKeySummaryEnabled",
    "apiKeySummaryDisabled",
    "/admin/access/api-keys",
    "管理全部 API Keys",
    "apiKeyCreatePanel",
  ]);
  assert.ok(!ADMIN_HTML.includes('id="apiKeys" class="key-list"'));
});

test("dedicated API key management page exposes filters and defaults to 10 rows", () => {
  assertContainsAll(ADMIN_API_KEYS_HTML, [
    "访问控制 / API Keys",
    'id="apiKeySearch"',
    'id="apiKeyStatusFilter"',
    'id="apiKeyTenantFilter"',
    'id="apiKeyRoleFilter"',
    'id="apiKeySort"',
    'id="apiKeysTable"',
    'limit:"10"',
    "上一页",
    "下一页",
    "创建 API Key",
    "if(!(d.keys||[]).length&&Number(page.cursor||0)>0&&page.previousCursor!==undefined)",
  ]);
});

test("expert admin presents Workflow as a policy preset and no longer exposes runtime profile authority", () => {
  assert.match(ADMIN_EXPERTS_HTML, /策略模板/);
  assert.match(ADMIN_EXPERTS_HTML, /Dynamic DAG/);
  assert.doesNotMatch(ADMIN_EXPERTS_HTML, /name="requiredRuntimeProfile"/);
  assert.doesNotMatch(ADMIN_EXPERTS_HTML, />Workflows</);
});

test("expert admin Work Items use submission time, omit Workflow column, and group Tasks by WorkItem", () => {
  const workItemsSection = ADMIN_EXPERTS_HTML.match(/<section id="workItems"[\s\S]*?<section id="workPage"/)?.[0];
  assert.ok(workItemsSection);
  assert.match(workItemsSection, /<th>提交时间<\/th>/);
  assert.doesNotMatch(workItemsSection, /<th>更新时间<\/th>/);
  assert.doesNotMatch(workItemsSection, /<th>Workflow<\/th>/);
  assert.match(workItemsSection, /提交时间/);
  assert.doesNotMatch(workItemsSection, /workflowId|workflowVersion/);
  assert.match(ADMIN_EXPERTS_HTML, /async function loadWorkList\s*\(/);

  const tasksSection = ADMIN_EXPERTS_HTML.match(/<section id="tasks"[\s\S]*?<section id="taskPage"/)?.[0];
  assert.ok(tasksSection);
  assert.match(tasksSection, /id="taskRows" class="task-groups"/);
  assert.match(ADMIN_EXPERTS_HTML, /function groupTasksByWorkItem/);
  assert.match(ADMIN_EXPERTS_HTML, /task-work-group/);
  assert.match(ADMIN_EXPERTS_HTML, /work_item_id/);
  assert.match(ADMIN_EXPERTS_HTML, /work_status/);
  assert.match(ADMIN_EXPERTS_HTML, /task-work-status/);
  assert.match(ADMIN_EXPERTS_HTML, /work_created_at/);
  assert.match(ADMIN_EXPERTS_HTML, /task-work-created-time/);
  assert.match(ADMIN_EXPERTS_HTML, /提交：/);
});

test("Running Tray is a distinct DAG Studio card board, not another WorkItem table", () => {
  const runningTray = ADMIN_EXPERTS_HTML.match(/<section id="runningTray"[\s\S]*?<section id="artifactCenter"/)?.[0];
  assert.ok(runningTray);
  assert.match(runningTray, /id="runningTrayCards"/);
  assert.match(runningTray, /DAG Studio/);
  assert.match(runningTray, /Work Items 是全量清单/);
  assert.doesNotMatch(runningTray, /runningTrayRows/);
  assert.match(ADMIN_EXPERTS_HTML, /function renderRunningWorkItemCard/);
  assert.match(ADMIN_EXPERTS_HTML, /\/admin\/api\/work-dag-card-board/);
  assert.match(ADMIN_EXPERTS_HTML, /renderDagCardFlow\(item\.cardFlow,flow,item\.workItemId\)/);
  assert.match(ADMIN_EXPERTS_HTML, /\$\('runningTrayPrev'\)\.disabled=true;\$\('runningTrayNext'\)\.disabled=true/);
  assert.match(ADMIN_EXPERTS_HTML, /stateEl\.textContent='正在加载 DAG 卡片…';\$\('runningTrayPrev'\)\.disabled=true/);
  for (const token of [
    'data-view="runningTray">看板<',
    "dag-card-lane-head",
    "dag-card-lane-count",
    "dag-card-lane.historical",
    "（历史）",
    "hist.open=true",
    "dag-card-scroll-top",
    "syncDagTopScrollbar",
    "const st=String(c.status||'');return st!=='superseded'&&st!=='pending'",
    "running-work-row-main",
    "runningTrayBoardWrap",
    "runningTrayDetail",
    "runningTrayBack",
    "openRunningWorkItem",
    "暂无任务",
    "提交时间:",
  ]) {
    assert.ok(ADMIN_EXPERTS_HTML.includes(token), `ADMIN_EXPERTS_HTML must include ${token}`);
  }

  const scripts = [...ADMIN_EXPERTS_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]!);
  assert.ok(scripts.length > 0);
  for (const script of scripts) assert.doesNotThrow(() => new Function(script));
});
