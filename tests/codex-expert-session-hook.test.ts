import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("Codex submission hook denies when config decoding fails", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "codex-hook-"));
  const config = path.join(temp, "bad.conf");
  try {
    await writeFile(config, Buffer.from([0xff, 0xfe]));
    const child = spawn("python3", ["scripts/codex/expert-session-hook.py"], {
      env: { ...process.env, TEAM_SKILL_HUB_HOOK_CONFIG: config, TEST_CODEX_HOOK_KEY: "secret" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (output += chunk));
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
      child.stdin.end(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          session_id: "01a18fc5-3678-7ac2-920f-de4a707e5a1b",
          tool_name: "mcp__teamSkillHub__submit_work",
          tool_input: { title: "test", description: "test", idempotencyKey: "test-key" },
        }),
      );
    });
    assert.equal(code, 0);
    const result = JSON.parse(output).hookSpecificOutput;
    assert.equal(result.permissionDecision, "deny");
    assert.match(result.permissionDecisionReason, /could not safely attach/i);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Codex setup hook merge has no unconditional Node-only merge step", async () => {
  const source = await readFile("scripts/setup-codex-mcp.sh", "utf8");
  assert.match(
    source,
    /if command -v node[\s\S]*?const matcher =[\s\S]*?NODE\n[ ]*elif command -v python3[\s\S]*?PYHOOK/,
  );
});

test("Codex deprecated ExpertTask submission tools are not intercepted", async () => {
  const session = "01a18fc5-3678-7ac2-920f-de4a707e5a1b";
  for (const tool_name of ["mcp__teamSkillHub__submit_expert_task", "mcp__teamSkillHub__submit_expert_task_auto"]) {
    const child = spawn("python3", ["scripts/codex/expert-session-hook.py"], {
      env: { ...process.env, TEAM_SKILL_HUB_API_KEY: "test-secret" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (output += chunk));
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
      child.stdin.end(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          session_id: session,
          tool_name,
          tool_input: { problem: "legacy", idempotencyKey: "legacy-key" },
        }),
      );
    });
    assert.equal(code, 0);
    assert.equal(output, "");
  }
});

test("Codex UserPromptSubmit persists Work source request state", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "codex-request-state-disabled-"));
  const session = "01a18fc5-3678-7ac2-920f-de4a707e5a1b";
  try {
    const child = spawn("python3", ["scripts/codex/expert-session-hook.py"], {
      env: { ...process.env, TEAM_SKILL_HUB_REQUEST_STATE_DIR: temp, TEAM_SKILL_HUB_API_KEY: "test-secret" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (output += chunk));
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
      child.stdin.end(
        JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          session_id: session,
          turn_id: "turn-1",
          prompt: "使用 TeamSkillHub 专家执行 OTA 检查",
        }),
      );
    });
    assert.equal(code, 0);
    assert.equal(output, "");
    const state = JSON.parse(await readFile(path.join(temp, session + ".json"), "utf8"));
    assert.equal(state.session_id, session);
    assert.match(state.source_request_id, /^srq_[a-f0-9]{64}$/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
test("Codex submit_work requires an explicit Team Skill Hub expert request on the current turn", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "codex-explicit-expert-"));
  const session = "01a18fc5-3678-7ac2-920f-de4a707e5a1b";
  const env = { ...process.env, TEAM_SKILL_HUB_REQUEST_STATE_DIR: temp, TEAM_SKILL_HUB_API_KEY: "test-secret" };
  const invoke = async (payload: object) => {
    const child = spawn("python3", ["scripts/codex/expert-session-hook.py"], { env, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (output += chunk));
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
      child.stdin.end(JSON.stringify(payload));
    });
    assert.equal(code, 0);
    return output ? JSON.parse(output).hookSpecificOutput : undefined;
  };
  try {
    await invoke({
      hook_event_name: "UserPromptSubmit",
      session_id: session,
      turn_id: "turn-negated",
      prompt: "不要使用 TeamSkillHub 专家执行，自己分析 OTA",
    });
    const negatedState = JSON.parse(await readFile(path.join(temp, session + ".json"), "utf8"));
    assert.equal(negatedState.expert_execution_requested, false);

    await invoke({
      hook_event_name: "UserPromptSubmit",
      session_id: session,
      turn_id: "turn-retrieval",
      prompt: "使用 TeamSkillHub 的 Knowledge 查一下 OTA 资料",
    });
    const retrievalState = JSON.parse(await readFile(path.join(temp, session + ".json"), "utf8"));
    assert.equal(retrievalState.expert_execution_requested, false);

    await invoke({
      hook_event_name: "UserPromptSubmit",
      session_id: session,
      turn_id: "turn-ordinary",
      prompt: "统计 OTA 仓库代码行数",
    });
    const state = JSON.parse(await readFile(path.join(temp, session + ".json"), "utf8"));
    assert.equal(state.expert_execution_requested, false);
    assert.equal(state.prompt, undefined);

    const denied = await invoke({
      hook_event_name: "PreToolUse",
      session_id: session,
      turn_id: "turn-ordinary",
      tool_name: "mcp__teamSkillHub__submit_work",
      tool_input: { title: "ota", description: "count", idempotencyKey: "ordinary" },
    });
    assert.equal(denied.permissionDecision, "deny");
    assert.match(denied.permissionDecisionReason, /explicitly ask.*Team Skill Hub.*expert/i);

    await invoke({
      hook_event_name: "UserPromptSubmit",
      session_id: session,
      turn_id: "turn-explicit",
      prompt: "请使用 Team Skill Hub 专家执行 OTA 代码统计",
    });
    const allowed = await invoke({
      hook_event_name: "PreToolUse",
      session_id: session,
      turn_id: "turn-explicit",
      tool_name: "mcp__teamSkillHub__submit_work",
      tool_input: { title: "ota", description: "count", idempotencyKey: "explicit" },
    });
    assert.equal(allowed.permissionDecision, "allow");
    assert.equal(allowed.updatedInput.clientSessionId, session);

    await invoke({
      hook_event_name: "UserPromptSubmit",
      session_id: session,
      turn_id: "turn-explicit-remote-workspace",
      prompt:
        "使用 Team Skill Hub 专家及其远程仓库工作区，对 pthread仓库补充示例程序，多线程，以及C++兼容问题，跑单测并提MR",
    });
    const remoteWorkspaceAllowed = await invoke({
      hook_event_name: "PreToolUse",
      session_id: session,
      turn_id: "turn-explicit-remote-workspace",
      tool_name: "mcp__teamSkillHub__submit_work",
      tool_input: {
        title: "pthread examples",
        description: "add pthread examples and C++ compatibility coverage",
        idempotencyKey: "pthread-examples",
        routingMode: "explicit",
        expertId: "thread_pool",
      },
    });
    assert.equal(remoteWorkspaceAllowed.permissionDecision, "allow");
    assert.equal(remoteWorkspaceAllowed.updatedInput.expertId, "thread_pool");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("Codex hook signs submit_work and update_work_source with the native session", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "codex-work-hook-"));
  const session = "01a18fc5-3678-7ac2-920f-de4a707e5a1b";
  const env = { ...process.env, TEAM_SKILL_HUB_REQUEST_STATE_DIR: temp, TEAM_SKILL_HUB_API_KEY: "test-secret" };
  const runHook = async (tool_name: string, tool_input: object) => {
    const child = spawn("python3", ["scripts/codex/expert-session-hook.py"], { env, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => (output += chunk));
    const code = await new Promise<number>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
      child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", session_id: session, tool_name, tool_input }));
    });
    assert.equal(code, 0);
    return JSON.parse(output).hookSpecificOutput;
  };
  try {
    {
      const prompt = spawn("python3", ["scripts/codex/expert-session-hook.py"], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const code = await new Promise<number>((resolve, reject) => {
        prompt.on("error", reject);
        prompt.on("close", resolve);
        prompt.stdin.end(
          JSON.stringify({
            hook_event_name: "UserPromptSubmit",
            session_id: session,
            turn_id: "turn-1",
            prompt: "使用 TeamSkillHub 专家执行 OTA 检查",
          }),
        );
      });
      assert.equal(code, 0);
    }
    for (const [tool, input] of [
      ["mcp__teamSkillHub__submit_work", { title: "x", description: "y", idempotencyKey: "work-key" }],
      [
        "mcp__teamSkillHub__update_work_source",
        { workItemId: "11111111-1111-4111-8111-111111111111", state: "terminal" },
      ],
    ] as const) {
      const result = await runHook(tool, input);
      assert.equal(result.permissionDecision, "allow");
      assert.equal(result.updatedInput.clientSessionId, session);
      assert.match(result.updatedInput.clientSessionProof, /^\d{13}\.[a-f0-9]{64}$/);
      if (tool.endsWith("__submit_work")) assert.match(result.updatedInput.sourceRequestId, /^srq_[a-f0-9]{64}$/);
      else assert.equal(result.updatedInput.sourceRequestId, undefined);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
