import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ExpertStore } from "../src/expert-platform/expert-store.js";
import { ExpertTaskStore } from "../src/expert-platform/task-store.js";
import { WorkOrchestrationStore } from "../src/expert-platform/work-orchestration-store.js";
import { obligationState } from "../src/expert-platform/work-dag.js";

function tableNames(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath);
  try {
    return (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>
    ).map((row) => row.name);
  } finally {
    db.close();
  }
}

function columnNames(dbPath: string, table: string): string[] {
  const db = new DatabaseSync(dbPath);
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
  } finally {
    db.close();
  }
}

test("Workflow-free SQLite schema and WorkOrchestrationStore API contain no Workflow tables, columns, or catalog methods", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "workflow-free-schema-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const tasks = new ExpertTaskStore(dbPath);
  const store = new WorkOrchestrationStore(dbPath);
  try {
    const tables = tableNames(dbPath);
    assert.ok(!tables.includes("work_workflows"), "work_workflows table must not exist");
    assert.ok(
      !tables.includes("work_repository_workflow_defaults"),
      "work_repository_workflow_defaults table must not exist",
    );

    for (const table of ["work_items", "work_attempts", "expert_tasks"]) {
      const cols = columnNames(dbPath, table);
      assert.ok(!cols.includes("workflow_id"), `${table}.workflow_id must not exist`);
      assert.ok(!cols.includes("workflow_version"), `${table}.workflow_version must not exist`);
    }

    const storeRecord = store as unknown as Record<string, unknown>;
    for (const removedMethod of [
      "putWorkflow",
      "getWorkflow",
      "listWorkflows",
      "listSelectableWorkflows",
      "putRepositoryWorkflowDefault",
      "deleteRepositoryWorkflowDefault",
      "getRepositoryWorkflowDefault",
      "listRepositoryWorkflowDefaults",
    ]) {
      assert.equal(storeRecord[removedMethod], undefined, `WorkOrchestrationStore.${removedMethod} must be removed`);
    }
  } finally {
    store.close();
    tasks.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Workflow-free WorkItem submission snapshots generic policy without workflowId and avoids invented test/MR gates", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "workflow-free-submit-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const store = new WorkOrchestrationStore(dbPath);
  try {
    const readonlyWork = store.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "ro-1",
      sourceType: "mcp",
      title: "Analyze OTA CRC path",
      description: "Read-only analysis of CRC calculation",
    });
    assert.equal(readonlyWork.reusedExistingWork, false);
    assert.equal("workflowId" in readonlyWork, false);
    assert.equal("workflowVersion" in readonlyWork, false);
    assert.equal(readonlyWork.orchestrationEngine, "dynamic-dag");
    assert.equal(readonlyWork.workspaceMutationAuthorization, "forbidden");
    assert.equal(readonlyWork.dagRuntimePolicy.schemaVersion, 1);
    assert.equal(readonlyWork.lifecyclePolicy.schemaVersion, 1);

    const roObligations = store.getEffectiveDagObligations(readonlyWork.workItemId);
    assert.ok(roObligations.some((o) => o.satisfaction.kind === "evidence" && o.satisfaction.type === "expert_result"));
    assert.ok(!roObligations.some((o) => o.satisfaction.kind === "evidence" && o.satisfaction.type === "build"));
    assert.ok(!roObligations.some((o) => o.satisfaction.kind === "evidence" && o.satisfaction.type === "unit_test"));
    assert.ok(
      !roObligations.some((o) => o.satisfaction.kind === "fact" && o.satisfaction.key === "publication.succeeded"),
    );
    assert.ok(
      !roObligations.some((o) => o.satisfaction.kind === "fact" && o.satisfaction.key === "change_request.created"),
    );
    assert.ok(!roObligations.some((o) => o.satisfaction.kind === "fact" && o.satisfaction.key === "review.accepted"));

    const gate = store.evaluateCompletionGate(readonlyWork.workItemId, "alice", "team-a");
    assert.equal("workflowId" in gate, false);
    assert.equal("workflowVersion" in gate, false);

    // Idempotent resubmission works without any workflow default
    const replayed = store.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "ro-1",
      sourceType: "mcp",
      title: "Analyze OTA CRC path",
      description: "Read-only analysis of CRC calculation",
    });
    assert.equal(replayed.reusedExistingWork, true);
    assert.equal(replayed.workItemId, readonlyWork.workItemId);

    // Authorized mutation WorkItem does not invent MR obligations, and conditional review stays inactive when workspace.changed=false
    const rwWork = store.createOrReuseWork({
      principalId: "alice",
      scope: "team-a",
      idempotencyKey: "rw-1",
      sourceType: "mcp",
      title: "Inspect and optionally fix CRC",
      description: "Inspect and fix CRC if needed",
      workspaceMutationAuthorization: "allowed",
    });
    const rwObligations = store.getEffectiveDagObligations(rwWork.workItemId);
    assert.ok(
      !rwObligations.some((o) => o.satisfaction.kind === "fact" && o.satisfaction.key === "change_request.created"),
    );
    const reviewObligation = rwObligations.find(
      (o) => o.satisfaction.kind === "fact" && o.satisfaction.key === "review.accepted",
    );
    assert.ok(reviewObligation, "authorized mutation work should have conditional review obligation");
    const noChangeContext = {
      subject: null,
      facts: { "workspace.changed": false },
      evidence: [],
      artifacts: [],
      blockers: [],
      cancelled: false,
    };
    assert.equal(obligationState(reviewObligation!, noChangeContext, []), "inactive");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkOrchestrationStore preserves shared config while opening legacy DB with Workflow tables", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "workflow-free-legacy-open-"));
  const dbPath = path.join(dir, "runtime.sqlite");
  const experts = new ExpertStore(dbPath);
  experts.putDefinition({ id: "ota", displayName: "OTA", capabilities: ["ota"], keywords: ["ota"], active: true });
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE work_workflows (workflow_id TEXT, version INTEGER, definition_json TEXT, created_at INTEGER);
    CREATE TABLE work_repository_workflow_defaults (repository_id TEXT, workflow_id TEXT, updated_at INTEGER);
    INSERT INTO work_workflows VALUES ('legacy', 1, '{}', 1);
  `);
  raw.close();

  const store = new WorkOrchestrationStore(dbPath);
  try {
    const tables = tableNames(dbPath);
    assert.ok(!tables.includes("work_workflows"), "legacy work_workflows table must be dropped");
    assert.ok(!tables.includes("work_repository_workflow_defaults"), "legacy defaults table must be dropped");
    assert.equal(experts.getDefinition("ota").displayName, "OTA");
  } finally {
    store.close();
    experts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function walkFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (entry === "node_modules" || entry === "__pycache__") continue;
      results.push(...walkFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

test("repository-level contract: runtime source, setup scripts, and active docs contain no Workflow catalog, selection, or persisted references", () => {
  const forbiddenRuntimePattern =
    /\b(workflowId|workflowVersion|WorkflowDefinition|putWorkflow|getWorkflow|listWorkflows|listSelectableWorkflows|putRepositoryWorkflowDefault|getRepositoryWorkflowDefault|list_workflows)\b/;

  const srcFiles = walkFiles(path.resolve("src")).filter((file) => file.endsWith(".ts"));
  for (const file of srcFiles) {
    const rel = path.relative(process.cwd(), file);
    const content = readFileSync(file, "utf8");
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (
        rel === "src/cli/build-codex-plugin.ts" &&
        /Do not select a named Workflow or call list_workflows/.test(line)
      ) {
        continue;
      }
      assert.doesNotMatch(
        line,
        forbiddenRuntimePattern,
        `Forbidden Workflow reference in ${rel}:${i + 1}: ${line.trim()}`,
      );
    }
  }

  for (const scriptFile of [
    "scripts/setup-codex-mcp.sh",
    "scripts/setup-codex-mcp.ps1",
    "scripts/setup-claude-code.sh",
    "scripts/setup-claude-code.ps1",
    "docs/expert-platform/add-expert.md",
    "docs/deployment/deployment-guide.zh-CN.md",
  ]) {
    const content = readFileSync(path.resolve(scriptFile), "utf8");
    assert.doesNotMatch(content, /\b(workflowId|list_workflows)\b/, `Forbidden Workflow reference in ${scriptFile}`);
  }
});
