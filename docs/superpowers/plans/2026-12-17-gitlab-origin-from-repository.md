# Derive GitLab Origin from Repository Configuration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Remove the separately configured GitLab Issue instance URL and derive the one allowed GitLab API origin from each Issue mapping's Expert Deployment repository.

**Architecture:** Resolve each mapping's `deploymentId` and `repositoryId` through `ExpertStore`, validate the deployment/repository relationship, and derive the GitLab origin using the existing Change Request repository URL helpers. Require all mappings to resolve to the same origin because this integration currently uses one Hub API token and one webhook secret; pass that derived origin to all Issue/MR/webhook consumers.

**Tech Stack:** TypeScript, Node.js test runner, Fastify, SQLite-backed `ExpertStore`.

**Spec:** `docs/superpowers/specs/2026-12-17-gitlab-origin-from-repository-design.md`

## Global Constraints

- Do not create a worktree or switch away from the existing `master` checkout.
- Preserve all pre-existing dirty and untracked files; edit only paths named in this plan.
- Do not configure, read, or forward `GITLAB_ISSUE_INSTANCE_URL` or `GITLAB_INSTANCE_URL` as the Issue/MR origin.
- Keep `GITLAB_TOKEN` in Hub for Issue and MR REST APIs; keep `GITLAB_ISSUE_WEBHOOK_TOKEN` separate.
- One Issue integration supports exactly one normalized GitLab origin; mixed Issue origins disable the integration.
- The Hub MR executor is independent of Issue mappings and webhook configuration. Derive its single allowed origin from active deployment repositories with `create-change-request` permission; mixed MR origins disable the executor.
- Never trust webhook `project.web_url` as the source of truth; compare it to the Issue repository-derived origin, allowing only the existing narrow `*.localhost` → `localhost` alias with identical scheme and port.
- Do not change GitHub provider behavior, Worker Git push behavior, Dynamic DAG, rerun, or unrelated Issue/MR lifecycle behavior.
- Do not commit, push, deploy, or restart services unless separately requested.

## Review Focus

- Mapping references an inactive, missing, or wrong-expert deployment: integration must disable with an explicit warning.
- Repository ID exists in the deployment ID list but not its full repository record (or vice versa): integration must disable rather than infer a URL.
- A mapping points to a GitHub or malformed repository URL: integration must disable rather than treat it as GitLab.
- Two mappings resolve to different origins or duplicate project IDs: integration must disable rather than route ambiguously.
- Webhook omits or forges `project.web_url`: ingress must reject before durable inbox enqueue; only the verified local alias is allowed.

---

### Task 1: Resolve the GitLab origin from validated Issue repository mappings

**Files:**

- Modify: `src/expert-platform/gitlab-issue-config.ts`
- Test: `tests/gitlab-issue-application.test.ts`

**Interfaces:**

- Add `GitLabIssueRepositoryResolver = (mapping: GitLabIssueProjectMapping) => string`.
- Change `loadGitLabIssueIntegrationConfig(env, resolveRepositoryUrl)` to require the resolver.
- Use existing exports `changeRequestProviderIdForRepositoryUrl(url)` and `changeRequestRepositoryOriginForUrl(url)` from `git-change-request-provider.ts`; do not add a second repository URL parser.
- Each `GitLabIssueConfiguredProject.instanceUrl` is derived from its repository URL. `GitLabIssueIntegrationConfig.instanceUrl` is the common normalized origin only when every mapping agrees.

- [x] **Step 1: Write failing configuration tests**
  - Update the test resolver fixture to return a GitLab repository URL.
  - Add tests proving the config enables with `GITLAB_ISSUE_INSTANCE_URL` and `GITLAB_INSTANCE_URL` unset and reports the repository-derived origin.
  - Add tests for missing deployment/repository IDs, resolver failure, non-GitLab URL, duplicate project ID, and mixed origins; each invalid configuration must be disabled with a stable warning.
  - Add a test that a conflicting legacy URL value cannot override the repository-derived origin.

- [x] **Step 2: Run the focused test and verify RED**

Run: `node --import tsx --test tests/gitlab-issue-application.test.ts`

Expected: FAIL because the loader still depends on the environment URL and does not resolve repository mappings.

- [x] **Step 3: Implement the repository resolver contract**

  - Require non-empty `deploymentId` and `repositoryId` in each parsed mapping.
  - Resolve the URL through the supplied callback.
  - Verify the URL is classified as GitLab using `changeRequestProviderIdForRepositoryUrl`; normalize the origin using `changeRequestRepositoryOriginForUrl`.
  - Require all mappings to resolve to one origin; fail the whole integration on any invalid mapping, duplicate project ID, or mixed origin.
  - Ignore legacy URL environment variables (optionally emit a stable diagnostic warning when present); never use them as fallback.
  - Preserve token redaction and the separate webhook/API secret checks.

- [x] **Step 4: Run the focused test and verify GREEN**

Run: `node --import tsx --test tests/gitlab-issue-application.test.ts`

Expected: PASS, including the new resolver and fail-closed cases.

---

### Task 2: Resolve deployment repositories during Hub startup and share the derived origin

**Files:**

- Modify: `src/server.ts`
- Test: `tests/gitlab-issue-e2e.test.ts`
- Test: `tests/gitlab-issue-application.test.ts`

**Interfaces:**

- The resolver passed to the config loader reads `ExpertStore.getDeployment(deploymentId)`.
- It requires `deployment.active === true`, `deployment.expertId === mapping.expertId`, repository ID membership in `deployment.repositoryIds`, and a matching record in `deployment.repositories`; it returns that record's `url`.
- The resolved `gitLabIssueConfig.instanceUrl` remains the common origin consumed by the existing Hub MR executor and webhook route; each project retains the same derived origin for Issue API calls and source identity.

- [x] **Step 1: Write failing startup/e2e tests**
  - Update the e2e deployment fixture to contain the mapped repository record and its URL.
  - Verify the Issue API receives the repository-derived origin.
  - Verify server wiring passes the common derived origin to the Hub MR executor; retain executor coverage for rejecting other origins.
  - Verify deployment missing/inactive, expert mismatch, or repository mismatch makes the integration disabled.

- [x] **Step 2: Run the focused tests and verify RED**

Run: `node --import tsx --test tests/gitlab-issue-e2e.test.ts tests/gitlab-issue-application.test.ts`

Expected: FAIL because the current loader does not consume the deployment repository record.

- [x] **Step 3: Move config resolution after ExpertStore is available**

  - Construct/reuse the runtime `ExpertStore` before loading GitLab Issue integration config.
  - Pass the validated deployment/repository resolver to `loadGitLabIssueIntegrationConfig`.
  - Keep webhook route registration safe when the runtime database is absent or integration config is disabled.
  - Continue passing the common derived origin to `GitLabChangeRequestExecutor`, Issue API clients, processor, and lifecycle sync.
  - Do not change the Hub/Worker credential boundary.

- [x] **Step 4: Run the focused tests and verify GREEN**

Run: `node --import tsx --test tests/gitlab-issue-e2e.test.ts tests/gitlab-issue-application.test.ts`

Expected: PASS with the derived origin used consistently.

---

### Task 3: Bind webhook identity to the derived origin and remove obsolete URL configuration

**Files:**

- Modify: `src/expert-platform/gitlab-issue-webhook.ts`
- Modify: `src/expert-platform/gitlab-issue-types.ts`
- Modify: `src/expert-platform/git-change-request-provider.ts`
- Test: `tests/gitlab-issue-webhook.test.ts`
- Test: `tests/expert-platform-git-change-request-provider.test.ts`
- Modify: `docker-compose.yml`
- Modify: `examples/deployment/gitlab.env.example`
- Modify: `docs/deployment/deployment-guide.zh-CN.md`
- Modify: `docs/integrations/gitlab-issues-11.11.8-acceptance.md` (only if it contains obsolete setup instructions)

**Interfaces:**

- Keep `GitLabIssueWebhookOptions.instanceUrl`, but its value is now the derived origin.
- Require a valid `project.web_url` in an Issue Hook payload and compare its normalized origin using a shared `isEquivalentGitLabOrigin(configuredOrigin, advertisedOrigin)` helper.
- The helper accepts exact origins or the narrow local alias: configured hostname ends in `.localhost`, advertised hostname is exactly `localhost`, and scheme and port match. Reuse it in the existing MR response URL validator.
- Keep the existing durable inbox identity/fingerprint format, using the derived origin.

- [x] **Step 1: Write failing webhook tests**
  - Matching project URL origin is accepted and enqueued.
  - `http://localhost:<same-port>` is accepted only when the configured repository origin is `http://<name>.localhost:<same-port>`.
  - Missing, malformed, different-scheme, different-port, or unrelated-host `project.web_url` is rejected and leaves the inbox empty.
  - Existing invalid-token, unsupported-event, malformed-payload, and disabled-webhook behavior remains unchanged.

- [x] **Step 2: Run the focused webhook test and verify RED**

Run: `node --import tsx --test tests/gitlab-issue-webhook.test.ts`

Expected: FAIL because the current route uses the configured origin without validating the payload project origin.

- [x] **Step 3: Implement origin validation and remove duplicate address configuration**

  - Make `GitLabIssueProject.web_url` required for valid Issue Hook payloads.
  - Extract the existing local-origin alias check from the MR result validator into `isEquivalentGitLabOrigin` and use it in both MR response validation and webhook ingress.
  - Validate `project.web_url` with that helper and reject origin mismatches before fingerprinting/enqueue.
  - Remove `GITLAB_ISSUE_INSTANCE_URL` from Docker Compose environment forwarding, the deployment example, and the deployment guide.
  - Document that the Issue mapping's deployment/repository reference supplies the GitLab origin; only API and webhook credentials remain as explicit secrets.

- [x] **Step 4: Run focused tests and then the full project check**

Run focused tests:
`node --import tsx --test tests/gitlab-issue-webhook.test.ts tests/gitlab-issue-e2e.test.ts tests/gitlab-issue-application.test.ts`

Then run the project's full check:
`npm run check`

Expected: all focused tests and the complete format, lint, TypeScript build, and test suite pass. Any unrelated pre-existing failure must be reported explicitly.

### Task 4: Decouple Hub GitLab MR executor configuration from the optional Issue integration

**Files:**

- Add: `src/expert-platform/gitlab-change-request-config.ts`
- Modify: `src/server.ts`
- Test: `tests/gitlab-change-request-config.test.ts`
- Modify: `docs/deployment/deployment-guide.zh-CN.md`
- Modify: `docs/superpowers/specs/2026-12-16-gitlab-issues-tracker-adapter-design.md`
- Modify: `docs/superpowers/specs/2026-12-17-gitlab-origin-from-repository-design.md`
- Modify: `docs/integrations/gitlab-issues-11.11.8-acceptance.md`

- [x] Derive the MR executor's single allowed origin from active deployment repositories with explicit `create-change-request` permission.
- [x] Require the Hub `GITLAB_TOKEN`; do not require Issue mappings or the webhook secret.
- [x] Fail closed when eligible repositories span multiple GitLab origins.
- [x] When Issue integration is enabled, require its origin to match the MR origin before sharing the Hub token.
- [x] Construct the Hub MR executor from the independent MR config, not `gitLabIssueConfig.enabled`.
- [x] Add tests proving MR creation can execute with no Issue mapping or webhook secret.
- [x] Run the full project check and inspect the final diff.

## Verification results

- Focused GitLab Issue, webhook, and Change Request tests: **29 passed, 0 failed**.
- `npm run check`: **passed** (Prettier, ESLint with 0 errors, TypeScript build, and 1,279 tests passed).
- `git diff --check`: passed.
- No commit, push, deployment, or service restart performed.
