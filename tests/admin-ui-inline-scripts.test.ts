import assert from "node:assert/strict";
import { runInNewContext, Script } from "node:vm";
import test from "node:test";

import {
  ADMIN_GOVERNANCE_HTML,
  ADMIN_HTML,
  ADMIN_LOGIN_HTML,
  ADMIN_MODULE_HTML,
  ADMIN_MODULE_INDEX_HTML,
  ADMIN_OBSERVABILITY_HTML,
  ADMIN_OBSERVABILITY_INDEX_HTML,
  ADMIN_SKILL_BUNDLES_HTML,
} from "../src/admin-ui.js";

import { ADMIN_EXPERTS_HTML } from "../src/expert-admin-ui.js";

const pages = {
  ADMIN_EXPERTS_HTML,
  ADMIN_GOVERNANCE_HTML,
  ADMIN_HTML,
  ADMIN_LOGIN_HTML,
  ADMIN_OBSERVABILITY_INDEX_HTML,
  ADMIN_OBSERVABILITY_HTML,
  ADMIN_SKILL_BUNDLES_HTML,
  ADMIN_MODULE_INDEX_HTML,
  ADMIN_MODULE_HTML,
};

function inlineScripts(html: string): string[] {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((match) => match[1] ?? "");
}

test("admin HTML inline scripts are valid JavaScript", () => {
  for (const [name, html] of Object.entries(pages)) {
    const scripts = inlineScripts(html);
    assert.ok(scripts.length > 0, `${name} should contain at least one inline script`);
    for (const [index, script] of scripts.entries()) {
      assert.doesNotThrow(
        () => new Script(script, { filename: `${name}-inline-${index + 1}.js` }),
        `${name} inline script ${index + 1} should parse`,
      );
    }
  }
});

class UiNode {
  children: UiNode[] = [];
  style = {};
  className = "";
  href = "";
  disabled = false;
  hidden = false;
  private text = "";
  set textContent(text: string) {
    this.text = text;
    this.children = [];
  }
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join(" ");
  }
  replaceChildren() {
    this.textContent = "";
  }
  append(...children: UiNode[]) {
    this.children.push(...children);
  }
  links(): string[] {
    return [...(this.href ? [this.href] : []), ...this.children.flatMap((child) => child.links())];
  }
}

function renderWorkResult(data: Record<string, unknown>) {
  const nodes = new Map<string, UiNode>();
  const get = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, new UiNode());
    return nodes.get(id)!;
  };
  const script = inlineScripts(ADMIN_EXPERTS_HTML).find((text) => text.includes("function renderWorkResultSummary"))!;
  const region = (start: string, end: string) =>
    script.slice(script.indexOf(`function ${start}(`), script.indexOf(`function ${end}(`));
  runInNewContext(
    region("normalizeChangeRequests", "renderChangeRequest") +
      region("latestWorkAttempt", "workRepositoryLabel") +
      region("workEvidenceState", "renderWorkPrimaryMeta") +
      region("renderCompactWorkChangeRequest", "workFlowNodeLabel") +
      "\nrenderWorkResultSummary(data);",
    { $: get, document: { createElement: () => new UiNode() }, data },
  );
  return get;
}

const previousMr = {
  changeRequestId: "historical",
  provider: "gitlab",
  state: "created",
  externalId: "1",
  url: "https://gitlab.example.test/team/app/merge_requests/1",
  repositoryId: "app",
};

test("Admin excludes history from the current delivery summary while a new batch is pending", () => {
  const get = renderWorkResult({ deliveryBatch: null, changeRequests: [previousMr] });
  assert.match(get("workChangeRequest").textContent, /当前.*交付批次/);
  assert.deepEqual(get("workChangeRequest").links(), []);
});

test("Admin shows partial delivery, the affected repository, and the Issue error", () => {
  const currentUrl = "https://gitlab.example.test/team/app/merge_requests/2";
  const get = renderWorkResult({
    changeRequests: [previousMr],
    deliveryBatch: {
      batchId: "current",
      issueStatus: "failed",
      issueError: "DELIVERY_ISSUE_READBACK_MISMATCH",
      members: [
        {
          repositoryId: "app",
          changeRequestUrl: currentUrl,
          changeRequestState: "created",
          descriptionStatus: "synced",
        },
        {
          repositoryId: "board",
          changeRequestState: "blocked",
          changeRequestError: "CHANGE_REQUEST_RECONCILIATION_REQUIRED",
        },
      ],
    },
  });
  assert.deepEqual(get("workChangeRequest").links(), [currentUrl]);
  assert.match(get("workChangeRequest").textContent, /board.*CHANGE_REQUEST_RECONCILIATION_REQUIRED/);
  assert.match(get("workChangeRequest").textContent, /Issue.*DELIVERY_ISSUE_READBACK_MISMATCH/);
});

for (const [status, canApply] of [
  ["partially_restored", true],
  ["expired", false],
  ["manual_review_required", false],
] as const) {
  test(`Admin restore action matches status ${status}`, () => {
    const get = renderWorkResult({
      restoreStatus: { status, workAttemptId: "attempt", expiresAt: Date.now() + 60_000 },
    });
    assert.equal(get("workRestoreApplyBtn").disabled, !canApply);
    if (canApply) {
      assert.match(get("workRestoreBadge").textContent, /部分恢复/);
      assert.equal(get("workRestorePreviewBtn").disabled, false);
    }
  });
}
