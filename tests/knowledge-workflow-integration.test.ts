import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { SkillHubApplicationService } from "../src/application.js";
import { LoggingEventSink } from "../src/events.js";
import { MemoryRegistryStore } from "../src/registry.js";
import { GitRepositoryProvider, LocalRepositoryProvider } from "../src/repository.js";
import { SearchRoutingStrategy, SqliteFtsSearchBackend } from "../src/search.js";
import { DevelopmentAuthenticationProvider, StaticRolePermissionProvider } from "../src/security.js";
import { RequiredFieldsRule, RepositoryVisibilityRule, UniqueNameRule } from "../src/skills.js";
import type { AppConfig, Principal, RepositoryConfig } from "../src/types.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout.trim();
}

test("published Knowledge is automatically related and updated through review and mocked GitLab PR", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "artifact-update-e2e-"));
  const upstream = path.join(root, "repo");
  const existingPath = "knowledge/ota-recovery.md";
  const originalContent = "# OTA Recovery\n\nPrevious recovery instructions.\n";
  await mkdir(path.join(upstream, "knowledge"), { recursive: true });
  await writeFile(path.join(upstream, existingPath), originalContent);
  await git(upstream, "init", "-b", "master");
  await git(upstream, "config", "user.name", "Artifact E2E");
  await git(upstream, "config", "user.email", "artifact@example.invalid");
  await git(upstream, "add", ".");
  await git(upstream, "commit", "-m", "baseline");

  const repository: RepositoryConfig = {
    id: "rd-knowledges",
    name: "Knowledge",
    provider: "git",
    gitUrl: upstream,
    branch: "master",
    gitAuth: { type: "none" },
    webhookAliases: [],
    enabled: true,
    audience: ["developer"],
    visibility: ["internal"],
    pollingIntervalSeconds: 0,
    readRoles: ["developer"],
    syncRoles: ["developer"],
    knowledgePublishing: {
      enabled: true,
      provider: "gitlab",
      baseUrl: "https://gitlab.example.test",
      projectPath: "test/rd-knowledges",
      tokenEnv: "TEST_ARTIFACT_E2E_TOKEN",
      targetBranch: "master",
      branchPrefix: "skill-hub-knowledge",
    },
  };
  const principal: Principal = { id: "artifact-test-user", tenantId: "rd", roles: ["developer"] };
  const search = new SqliteFtsSearchBackend();
  const service = new SkillHubApplicationService(
    {
      host: "127.0.0.1",
      port: 0,
      dataDir: path.join(root, "data"),
      defaultRoles: ["developer"],
      authentication: { mode: "development", apiKeys: {} },
      repositories: [repository],
    },
    [new GitRepositoryProvider()],
    new MemoryRegistryStore(),
    search,
    new SearchRoutingStrategy(search),
    new DevelopmentAuthenticationProvider(["developer"]),
    new StaticRolePermissionProvider(),
    [],
    new LoggingEventSink(),
  );
  const oldFetch = globalThis.fetch;
  try {
    await service.initialize();
    const before = service.listKnowledgeDocuments(principal);
    assert.equal(
      before.some((doc) => doc.relativePath === existingPath),
      true,
    );
    const candidate = await service.submitKnowledgeCandidate(principal, {
      title: "OTA Recovery",
      content: [
        "# OTA Recovery",
        "",
        "## 问题",
        "OTA 更新中断后恢复失败。",
        "",
        "## 根因",
        "旧的恢复逻辑忽略检查点。",
        "",
        "## 解决方案",
        "Updated recovery instructions with new verified checkpoints.",
        "",
        "## 验证结果",
        "回归测试覆盖断点续传和镜像完整性检测，相关测试通过。",
        "",
        "## 适用范围",
        "适用于 OTA 恢复流程。",
        "",
        "## 约束/限制",
        "需要在目标设备验证。",
      ].join("\n"),
      sourceType: "manual",
      suggestedType: "knowledge",
      repository: "rd-knowledges",
    });
    assert.equal(candidate.status, "pending");
    assert.equal(candidate.knowledgeRelation?.type, "updates");
    assert.equal(candidate.knowledgeRelation?.target?.path, existingPath);
    assert.ok(candidate.artifactBundleId, "new Knowledge candidates must bind to an Artifact Bundle");
    const bundleRecord = service.getSkillBundleImport(candidate.artifactBundleId!);
    assert.equal(bundleRecord?.importType, "knowledge");
    assert.equal(bundleRecord?.targetKind, "file");
    assert.equal(bundleRecord?.replacementRoot, existingPath);
    assert.equal(bundleRecord?.submissionMode, "merge");
    const bundleSummary = await service.getKnowledgeCandidateArtifactBundle(candidate.id);
    assert.equal(bundleSummary?.id, candidate.artifactBundleId);
    assert.equal(bundleSummary?.kind, "knowledge");
    assert.equal(bundleSummary?.targetKind, "file");
    assert.equal(bundleSummary?.submissionMode, "merge");
    assert.equal(bundleSummary?.replacementRoot, existingPath);
    assert.ok(bundleSummary?.targetScopeSha256);
    assert.ok(bundleSummary?.snapshotSha256);

    const verbatimContent = [
      "",
      "# 原始保全文档",
      "",
      "## 任意章节",
      "正文保持原样。",
      "",
      "### 任意子章节",
      "结尾空行也属于原文。",
      "",
    ].join("\n");
    const verbatimCandidate = await service.submitKnowledgeCandidate(principal, {
      title: "原始保全文档",
      content: verbatimContent,
      contentMode: "verbatim",
      sourceType: "manual",
      suggestedType: "knowledge",
      repository: "rd-knowledges",
    });
    assert.equal(verbatimCandidate.content, verbatimContent);
    assert.equal(verbatimCandidate.contentMode, "verbatim");
    assert.ok(verbatimCandidate.artifactBundleId);
    const verbatimBundle = service.getSkillBundleImport(verbatimCandidate.artifactBundleId!);
    assert.ok(verbatimBundle);
    const verbatimSnapshot = service.getSkillBundleSnapshot(verbatimBundle.snapshotId);
    assert.equal(verbatimSnapshot?.files[0]?.content, verbatimContent);

    const editedCandidate = await service.updateKnowledgeCandidate(candidate.id, {
      content: candidate.content.replace(
        "Updated recovery instructions with new verified checkpoints.",
        "Updated recovery instructions with new verified checkpoints and bundle refresh.",
      ),
    });
    assert.equal(editedCandidate.artifactBundleId, candidate.artifactBundleId);
    const refreshedBundle = service.getSkillBundleImport(candidate.artifactBundleId!);
    assert.equal(refreshedBundle?.status, "pending");
    const refreshedSnapshot = service.getSkillBundleSnapshot(refreshedBundle!.snapshotId);
    assert.match(refreshedSnapshot?.files[0]?.content ?? "", /bundle refresh/);

    process.env.TEST_ARTIFACT_E2E_TOKEN = "fake-token";
    let updatedPath = "";
    let updatedContent = "";
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && /\/repository\/files\//.test(url)) {
        return new Response(
          JSON.stringify({ content: Buffer.from(originalContent).toString("base64"), encoding: "base64" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && /\/repository\/branches\//.test(url)) return new Response(null, { status: 404 });
      if (method === "HEAD" && /\/repository\/files\//.test(url)) return new Response(null, { status: 200 });
      if (method === "PUT" && /\/repository\/files\//.test(url)) {
        updatedPath = decodeURIComponent(url.split("/repository/files/")[1]!.split("?")[0]!);
        updatedContent = JSON.parse(String(init?.body)).content;
        return new Response(JSON.stringify({ file_path: updatedPath }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (method === "POST" && /\/merge_requests$/.test(url)) {
        return new Response(
          JSON.stringify({
            iid: 42,
            web_url: "https://gitlab.example.test/test/knowledge/-/merge_requests/42",
            state: "opened",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("Unexpected mock request: " + method + " " + url);
    };
    const diff = await service.getKnowledgeCandidateDiff(candidate.id);
    assert.equal(diff.target.operation, "update");
    assert.equal(diff.artifactPreview.operation, "update");
    assert.equal(diff.artifactPreview.artifactType, "knowledge");
    assert.equal(diff.artifactPreview.targetPath, existingPath);
    assert.deepEqual(diff.artifactPreview.changedFiles.modified, [existingPath]);
    assert.equal(diff.target.path, existingPath);
    assert.ok(diff.summary.addedLines > 0);
    const approved = await service.reviewKnowledgeCandidate(
      candidate.id,
      "approved",
      "admin-reviewer",
      "Verified update",
      "useful",
    );
    assert.equal(approved.status, "approved");
    const approvedBundle = service.getSkillBundleImport(candidate.artifactBundleId!);
    assert.equal(approvedBundle?.status, "approved");
    assert.ok(approvedBundle?.review?.targetTreeSha256);
    const published = await service.publishKnowledgeCandidate(candidate.id);
    assert.equal(published.status, "publishing");
    assert.equal(published.publication?.filePath, existingPath);
    assert.equal(published.publication?.action, "update");
    assert.equal(updatedPath, existingPath);
    assert.match(updatedContent, /Updated recovery instructions/);
    const publishingBundle = service.getSkillBundleImport(candidate.artifactBundleId!);
    assert.equal(publishingBundle?.status, "publishing");
  } finally {
    globalThis.fetch = oldFetch;
    delete process.env.TEST_ARTIFACT_E2E_TOKEN;
    search.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("shadow auto-candidate detection preserves manual publish through MR merge sync and search", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "skill-hub-knowledge-workflow-"));
  const upstream = path.join(tempRoot, "rd-skills");
  const dataDir = path.join(tempRoot, "data");
  await mkdir(upstream, { recursive: true });
  await writeFile(path.join(upstream, "README.md"), "# R&D Skills\n\nInitial repository.\n", "utf8");
  await git(upstream, "init", "-b", "master");
  await git(upstream, "config", "user.name", "Skill Hub Test");
  await git(upstream, "config", "user.email", "skill-hub-test@example.invalid");
  await git(upstream, "add", ".");
  await git(upstream, "commit", "-m", "initial");

  const repository: RepositoryConfig = {
    id: "rd-skills",
    name: "R&D Skills",
    owners: ["platform-team"],
    provider: "git",
    gitUrl: upstream,
    branch: "master",
    gitAuth: { type: "none" },
    webhookAliases: [],
    enabled: true,
    audience: ["developer"],
    visibility: ["internal"],
    pollingIntervalSeconds: 60,
    readRoles: ["developer", "internal"],
    syncRoles: ["developer", "admin"],
    knowledgePublishing: {
      enabled: true,
      provider: "gitlab",
      baseUrl: "https://gitlab.example.test",
      projectPath: "ai/rd-skills",
      tokenEnv: "TEST_GITLAB_WRITE_TOKEN",
      targetBranch: "master",
      branchPrefix: "skill-hub-knowledge",
    },
  };
  const principal: Principal = {
    id: "developer-integration",
    tenantId: "rd",
    roles: ["developer", "internal"],
  };
  const search = new SqliteFtsSearchBackend();
  const appConfig: AppConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    defaultRoles: ["developer", "internal"],
    authentication: { mode: "development", apiKeys: {} },
    repositories: [repository],
  };
  const service = new SkillHubApplicationService(
    appConfig,
    [new GitRepositoryProvider()],
    new MemoryRegistryStore(),
    search,
    new SearchRoutingStrategy(search),
    new DevelopmentAuthenticationProvider(["developer", "internal"]),
    new StaticRolePermissionProvider(),
    [new RequiredFieldsRule(), new UniqueNameRule(), new RepositoryVisibilityRule()],
    new LoggingEventSink(),
  );

  const originalFetch = globalThis.fetch;
  const assistantResult = [
    "# OTA 断电恢复修复",
    "",
    "## 问题",
    "设备升级过程中断电后可能无法恢复。",
    "",
    "## 根因",
    "恢复路径没有重新校验安全检查点和镜像完整性。",
    "",
    "## 解决方案",
    "从最后一个安全检查点恢复，并在启动前校验镜像版本与完整性。",
    "",
    "## 验证结果",
    "新增回归测试覆盖断电恢复、镜像校验失败和正常升级路径，当前十二项相关测试全部通过。",
    "",
    "## 适用范围",
    "适用于后续 OTA 项目的故障排查和恢复设计。",
    "",
    "## 约束/限制",
    "仍需在目标硬件上验证掉电时序。",
  ].join("\n");
  let publishedMarkdown = "";
  try {
    await service.initialize();

    await service.recordClientEvent(principal, {
      schemaVersion: 1,
      client: "codex",
      event: "SessionStart",
      sessionId: "workflow-session",
      cwd: upstream,
      metadata: {},
    });
    await service.recordClientEvent(principal, {
      schemaVersion: 1,
      client: "codex",
      event: "PostToolUse",
      sessionId: "workflow-session",
      turnId: "workflow-turn",
      cwd: upstream,
      metadata: {
        tool_name: "Bash",
        tool_use_id: "workflow-test-tool",
        evidence: {
          success: true,
          exit_code: 0,
          tests_run: 12,
          tests_passed: 12,
          tests_failed: 0,
        },
      },
    });
    await service.recordClientEvent(principal, {
      schemaVersion: 1,
      client: "codex",
      event: "Stop",
      sessionId: "workflow-session",
      turnId: "workflow-turn",
      cwd: upstream,
      metadata: {
        stop_hook_active: false,
        assistant_result_excerpt: assistantResult,
      },
    });

    const automatic = (await service.listKnowledgeCandidates(100)).find(
      (item) => item.sourceType === "codex-summary" && item.sourceSessionId === "workflow-session",
    );
    assert.equal(automatic, undefined, "Phase 1 shadow detector must not create an automatic Candidate");

    const shadowDetection = (await service.listCandidateDetections(100)).find(
      (item) => item.detector === "stop-evidence-v3" && item.sessionId === "workflow-session",
    );
    assert.ok(shadowDetection);
    assert.equal(shadowDetection.outcome, "shadow");
    assert.equal(shadowDetection.projectedAction, "create");

    const generated = await service.submitKnowledgeCandidate(principal, {
      title: "OTA 断电恢复修复",
      content: assistantResult,
      sourceType: "manual",
      suggestedType: "knowledge",
      repository: "rd-skills",
    });
    assert.equal(generated.repository, "rd-skills");
    assert.equal(generated.status, "pending");
    assert.match(generated.suggestedPath ?? "", /^knowledge\/ota-[a-z0-9]+\.md$/);

    const autoPath = generated.suggestedPath!;
    const edited = await service.updateKnowledgeCandidate(generated.id, {
      repository: "",
      suggestedPath: "",
    });
    assert.equal(edited.repository, undefined);
    assert.equal(edited.suggestedPath, undefined);
    const approved = await service.reviewKnowledgeCandidate(
      generated.id,
      "approved",
      "integration-reviewer",
      "Verified with regression evidence",
      "useful",
    );
    assert.equal(approved.status, "approved");
    process.env.TEST_GITLAB_WRITE_TOKEN = "write-token";
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (/\/repository\/branches\/skill-hub-knowledge-/.test(url) && method === "GET") {
        return new Response("", { status: 404 });
      }
      if (/\/repository\/files\//.test(url) && method === "HEAD") {
        return new Response("", { status: 404 });
      }
      if (/\/repository\/files\//.test(url) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { content?: string };
        publishedMarkdown = body.content ?? "";
        return new Response(JSON.stringify({ file_path: autoPath }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (/\/merge_requests$/.test(url) && method === "POST") {
        return new Response(
          JSON.stringify({
            iid: 12,
            web_url: "https://gitlab.example.test/ai/rd-skills/-/merge_requests/12",
            state: "opened",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }
      if (/\/merge_requests\/12$/.test(url) && method === "GET") {
        return new Response(
          JSON.stringify({
            state: "merged",
            merged_at: "2026-09-30T12:00:00.000Z",
            merge_commit_sha: "merge123",
            has_conflicts: false,
            detailed_merge_status: "merged",
            head_pipeline: { status: "success" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("unexpected mocked GitLab request: " + method + " " + url);
    };

    const publishing = await service.publishKnowledgeCandidate(generated.id);
    assert.equal(publishing.status, "publishing");
    assert.equal(publishing.publication?.mergeRequestState, "opened");
    assert.equal(publishing.publication?.mergeRequestIid, 12);
    assert.equal(publishing.repository, "rd-skills");
    assert.equal(publishing.suggestedPath, autoPath);
    assert.equal(publishing.publication?.filePath, autoPath);
    assert.match(publishedMarkdown, /^# OTA 断电恢复修复/m);

    await mkdir(path.dirname(path.join(upstream, autoPath)), { recursive: true });
    await writeFile(path.join(upstream, autoPath), publishedMarkdown, "utf8");
    await git(upstream, "add", autoPath);
    await git(upstream, "commit", "-m", "merge knowledge candidate");

    const synced = await service.pollRepository("rd-skills");
    assert.equal(synced.status, "healthy");
    const reconciled = (await service.listKnowledgeCandidates(100)).find((item) => item.id === generated.id);
    assert.ok(reconciled);
    assert.equal(reconciled.status, "published");
    assert.equal(reconciled.publication?.mergeRequestState, "merged");
    assert.equal(reconciled.publication?.pipelineStatus, "success");
    assert.equal(reconciled.publication?.hasConflicts, false);
    assert.ok(generated.artifactBundleId);
    const publishedBundle = service.getSkillBundleImport(generated.artifactBundleId!);
    assert.equal(publishedBundle?.status, "published");
    const results = service.searchKnowledge("OTA 断电 恢复 安全 检查点", 5, ["rd-skills"], principal);
    assert.ok(
      results.some((item) => item.chunk.relativePath === autoPath),
      "merged Knowledge should be searchable after Repository Sync",
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    const usage = await service.listUsageAnalytics(20);
    const searchUsage = usage.find(
      (item) => item.kind === "knowledge" && item.action === "search" && item.query === "OTA 断电 恢复 安全 检查点",
    );
    assert.ok(searchUsage);
    assert.equal(searchUsage.matched, true);
    assert.equal(searchUsage.topScore, results[0]?.score);
    const thresholdQuery = "OTA 断电 恢复 安全 检查点 threshold probe";
    appConfig.knowledgeMatchMinScore = (results[0]?.score ?? 0) + 1;
    const thresholdResults = service.searchKnowledge(thresholdQuery, 5, ["rd-skills"], principal);
    assert.ok(thresholdResults.length > 0, "threshold must not hide retrieval results");
    await new Promise((resolve) => setTimeout(resolve, 30));
    const thresholdUsage = (await service.listUsageAnalytics(20)).find(
      (item) => item.kind === "knowledge" && item.action === "search" && item.query === thresholdQuery,
    );
    assert.ok(thresholdUsage);
    assert.equal(thresholdUsage.matched, false);
    assert.equal(thresholdUsage.topScore, thresholdResults[0]?.score);
    const thresholdSummary = await service.getUsageSummary(20);
    assert.equal(thresholdSummary.knowledgeMatchMinScore, appConfig.knowledgeMatchMinScore);
    appConfig.knowledgeMatchMinScore = undefined;
    const noHitQuery = "zzzznosuchentry4f6f8c2a";
    const noHitResults = service.searchKnowledge(noHitQuery, 5, ["rd-skills"], principal);
    assert.equal(noHitResults.length, 0);
    let noHitUsage;
    for (let attempt = 0; attempt < 20 && !noHitUsage; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      noHitUsage = (await service.listUsageAnalytics(20)).find(
        (item) => item.kind === "knowledge" && item.action === "search" && item.query === noHitQuery,
      );
    }
    assert.ok(noHitUsage);
    assert.equal(noHitUsage.matched, false);
    assert.equal(noHitUsage.topScore, undefined);
    const usageSummary = await service.getUsageSummary(20);
    assert.equal(usageSummary.knowledgeTopScore.count >= 1, true);
    assert.equal(usageSummary.knowledgeTopScore.max, results[0]?.score);
    assert.equal(usageSummary.knowledgeMatchMinScore, undefined);
    const loaded = service.getKnowledge("rd-skills", autoPath, undefined, principal);
    assert.match(loaded.document.content, /最后一个安全检查点/);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.TEST_GITLAB_WRITE_TOKEN;
    search.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("Knowledge search exposes only Principal-authorized team/project/repository memory and trusted execution scopes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "knowledge-memory-scope-e2e-"));
  const repositoryRoot = path.join(root, "repository");
  await mkdir(path.join(repositoryRoot, "knowledge"), { recursive: true });
  const scopedDocuments = [
    ["repository", "repository", "rd-knowledges"],
    ["project", "project", "ota-project"],
    ["team", "team", "team-a"],
    ["expert", "expert", "expert-ota"],
    ["work", "work", "work-123"],
  ] as const;
  for (const [filename, kind, id] of scopedDocuments) {
    await writeFile(
      path.join(repositoryRoot, "knowledge", `${filename}.md`),
      `---\nmemory_scope:\n  kind: ${kind}\n  id: ${id}\n---\n# Recovery ${filename}\n\nShared recovery scope verification procedure.`,
      "utf8",
    );
  }
  await writeFile(
    path.join(repositoryRoot, "knowledge", "legacy.md"),
    "# Legacy recovery\n\nShared recovery scope verification procedure.",
    "utf8",
  );
  const repository: RepositoryConfig = {
    id: "rd-knowledges",
    name: "Knowledge",
    provider: "local",
    path: repositoryRoot,
    gitAuth: { type: "none" },
    webhookAliases: [],
    enabled: true,
    audience: ["developer"],
    visibility: ["internal"],
    pollingIntervalSeconds: 0,
    readRoles: ["developer"],
    syncRoles: ["developer"],
  };
  const search = new SqliteFtsSearchBackend();
  const service = new SkillHubApplicationService(
    {
      host: "127.0.0.1",
      port: 0,
      dataDir: path.join(root, "data"),
      defaultRoles: ["developer"],
      authentication: { mode: "development", apiKeys: {} },
      repositories: [repository],
      projects: [
        {
          id: "ota-project",
          name: "OTA Project",
          repositoryPatterns: ["rd-*"],
          owners: [],
          preferredSkillRepositories: [],
          preferredKnowledgeRepositories: [],
          tools: [],
          environments: [],
          aliases: [],
        },
      ],
    },
    [new LocalRepositoryProvider()],
    new MemoryRegistryStore(),
    search,
    new SearchRoutingStrategy(search),
    new DevelopmentAuthenticationProvider(["developer"]),
    new StaticRolePermissionProvider(),
    [],
    new LoggingEventSink(),
  );
  const teamA: Principal = { id: "user-a", tenantId: "team-a", roles: ["developer"] };
  const teamB: Principal = { id: "user-b", tenantId: "team-b", roles: ["developer"] };
  try {
    await service.initialize();
    const integrity = service.getKnowledgeIntegrityAudit(teamA);
    assert.equal(
      integrity.findings.some((item) => item.kind === "scope_mismatch" && item.path === "knowledge/expert.md"),
      false,
      "missing trusted Expert context is unknown, not a mismatch",
    );
    assert.equal(
      integrity.findings.some((item) => item.kind === "scope_mismatch" && item.path === "knowledge/work.md"),
      false,
      "missing trusted WorkItem context is unknown, not a mismatch",
    );
    const normal = service.searchKnowledge("shared recovery scope verification", 20, undefined, teamA);
    assert.deepEqual(
      new Set(normal.map((item) => item.chunk.relativePath)),
      new Set(["knowledge/repository.md", "knowledge/project.md", "knowledge/team.md", "knowledge/legacy.md"]),
    );
    const otherTeam = service.searchKnowledge("shared recovery scope verification", 20, undefined, teamB);
    assert.deepEqual(
      new Set(otherTeam.map((item) => item.chunk.relativePath)),
      new Set(["knowledge/repository.md", "knowledge/project.md", "knowledge/legacy.md"]),
    );
    const trustedExecution = service.searchKnowledge(
      "shared recovery scope verification",
      20,
      undefined,
      teamA,
      undefined,
      {
        expertIds: ["expert-ota"],
        workItemIds: ["work-123"],
      },
    );
    assert.deepEqual(
      new Set(trustedExecution.map((item) => item.chunk.relativePath)),
      new Set([
        "knowledge/repository.md",
        "knowledge/project.md",
        "knowledge/team.md",
        "knowledge/expert.md",
        "knowledge/work.md",
        "knowledge/legacy.md",
      ]),
    );
  } finally {
    search.close();
    await rm(root, { recursive: true, force: true });
  }
});
