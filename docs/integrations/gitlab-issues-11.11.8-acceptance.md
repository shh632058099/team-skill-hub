# GitLab CE 11.11.8 Issues Adapter — Live Acceptance

**Status: PASS for the live Issue → WorkItem → DAG execution → verification/review → MR flow (Issue #21, 2026-12-20); PARTIAL for the broader failure/recovery matrix.** The earlier partial-pass observations below are retained as historical evidence. The successful full-flow run is recorded in `docs/superpowers/plans/2026-12-16-gitlab-issues-tracker-adapter.md` (2026-12-20 Full-Flow Acceptance After Planner Recovery Deployment, lines 369–377).

## Isolated test environment

- Image: `gitlab/gitlab-ce:11.11.8-ce.0`
- Container: `skillhub-gitlab-11118`
- Version API: `{"version":"11.11.8","revision":"1d18d065069"}`
- Local GitLab URL: `http://localhost:8929`
- Test project: `root/skillhub-issue-adapter-test` (project ID `1`, private)
- Dedicated service account: `skillhub-issues-bot` (non-admin, project Maintainer)
- Hub test process: source branch build on port `8082`, isolated runtime DB and data directory under `/tmp/skillhub-gitlab-11118`
- GitLab Hook destination: `http://172.17.0.1:8082/api/integrations/gitlab/issues/webhook`

The GitLab container publishes only on `127.0.0.1`. GitLab data uses three dedicated Docker volumes. No production GitLab project or repository-sync credential was used. The API token and Hook secret are separate; credentials are stored in mode-0600 files under `/tmp/skillhub-gitlab-11118` and are intentionally not recorded here.

Since the original Issue acceptance run, GitLab MR REST operations have been moved to a Hub-side executor using the same `GITLAB_TOKEN` as Issue REST operations. Worker-side Change Request claims now exclude GitLab; Worker retains only Git branch push with the existing repository Git credential. The initial post-change Worker attempt failed with `MODEL_REQUEST_FAILED`; this was superseded by the successful Issue #21 full-flow run cited above. Do not interpret the historical failure as the current end-to-end result.

The Hub MR executor is configured independently of the optional Issues Adapter. Its allowlisted origin is derived from active Expert Deployment repositories whose publication policy grants `create-change-request`; it no longer requires an Issue project mapping or webhook secret. The Issue #21 run above subsequently exercised the Worker branch push and Hub MR creation together. The current checkout has not independently repeated that live deployment run.

## Hub-owned Merge Request API smoke test (Task 8)

A live smoke test exercised the Hub executor against the same GitLab CE 11.11.8 project after the Task 8 ownership change:

- Prepared branch: `tsh/hub-api-mr-smoke-4`, based on `main`, with commit `58768ae4959a784460ac011c28a90e03c4d99ad4`.
- Hub executor used the configured `GITLAB_TOKEN` and created MR `!1` targeting `main`.
- GitLab returned `http://localhost:8929/root/skillhub-issue-adapter-test/merge_requests/1`; the durable `work_change_requests` row reached `created`, provider `gitlab`, external ID `1`, and stored the same URL.
- This exposed a GitLab 11.11.8 compatibility difference: its MR URL omits the modern `/-/` path segment. The repository/commit validation now accepts both the modern path and the legacy 11.x path, while still requiring the exact repository path and MR ID. A regression test covers the legacy URL.
- The API smoke test proves Hub-side token use and durable MR creation. It does not prove a full WorkItem's Worker branch push and subsequent Hub MR creation, because the live agent task failed before code execution with `MODEL_REQUEST_FAILED`.

## Live 11.11.8 payload findings

The actual 11.11.8 Issue Hook body contains top-level `event_type`, `labels`, `changes`, and `repository`. The Issue fields are in `object_attributes`, but `labels` is top-level in the captured 11.11.8 payload (not `object_attributes.labels`). This differs from the original provisional fixtures.

The adapter now accepts both top-level and nested `labels`. The processor still fetches the current Issue through REST before applying observations, then normalizes the API response into the internal adapter shape. The checked-in fixtures `issue-hook-opened.json`, `issue-hook-updated.json`, `issue-hook-closed.json`, and `issue-hook-reopened.json` are sanitized captures based on this live 11.11.8 payload structure.

## Live API and webhook results

Verified against this instance:

- `GET /api/v4/version` returned version `11.11.8`, revision `1d18d065069`.
- `POST /api/v4/projects/1/hooks` created the Issue Hook successfully.
- `GET /api/v4/projects/1/issues/:iid` and `GET .../notes` succeeded with the dedicated bot's `PRIVATE-TOKEN`.
- `POST .../notes` successfully created SkillHub Notes.
- `PUT .../issues/:iid` successfully updated the complete comma-separated label set and Issue state (`state_event=close` / `reopen`).
- Captured 13 webhook deliveries: the first `open` delivery returned HTTP 403 because the isolated Hub test listener initially did not allow the Docker bridge Host; after adding `SKILL_HUB_ALLOWED_HOSTS=172.17.0.1`, all 12 subsequent deliveries returned HTTP 202.
- A request with a missing/invalid `X-Gitlab-Token` returned HTTP 401 and was not enqueued.

## WorkSource lifecycle results

### Issue 1 — open, update, close, reopen

- Added ordinary labels `bug`, `customer-label` and trigger label `skillhub-run`.
- Hub created exactly one WorkItem using the configured bot principal, scope, Expert `ota`, workflow `gitlab-issues`, deployment `ota-default`, and repository `gitlab-issue-test-repo`.
- Dynamic DAG initialization created the first WorkAttempt and task. The task did not execute because no Worker was registered for this isolated test deployment.
- Hub published `skillhub-running` and an execution-start Note.
- Closing the Issue generated a terminal source observation; WorkOrchestrator cancelled the WorkItem. Hub published `skillhub-cancelled` and a result Note. The GitLab Issue itself remained closed only because the test explicitly closed it; Hub did not close it.
- Hub's own status-label update generated a follow-up Issue Hook. Before the fix this exposed `WORK_ALREADY_TERMINAL` and left one historical failed Inbox event. Task 7 fixed this at the WorkSource update boundary and WorkOrchestrator's source-observation pre-claim guard. The pending observation was reconciled as `noop`; subsequent post-terminal update events succeeded without changing the cancelled WorkItem.
- Reopening the GitLab Issue generated an accepted `reopen` Hook. In v1, a terminal WorkItem remains terminal: the reopen observation is recorded as `noop`, and `skillhub-cancelled` remains. Reopening does **not** automatically restart a cancelled WorkItem. This is an explicit lifecycle limitation requiring a separate product decision if automatic restart is desired.

### Issue 2 — trigger-label removal

- Created a second Issue with `bug`, `customer-label`, and `skillhub-run`; Hub created a second WorkItem.
- Removed only `skillhub-run` through the GitLab API.
- The WorkItem was cancelled through WorkSource / WorkOrchestrator reconciliation.
- Hub added `skillhub-cancelled`; the user labels `bug` and `customer-label` remained, and the removed trigger label was not re-added.
- The Hook generated by Hub's own cancellation-label update was accepted and reconciled as a no-op after the terminal-source fix.

## Failure and recovery observations

| Scenario                                                            | Result                                                                                                                             |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Invalid Hook token                                                  | Live HTTP 401                                                                                                                      |
| Docker bridge Host not allowlisted                                  | Initial live HTTP 403; fixed in isolated Hub config                                                                                |
| Issue open/update/close/reopen Hooks                                | Live HTTP 202 after Host allowlist fix                                                                                             |
| Issue API read / create Note / update labels                        | Live API success                                                                                                                   |
| Duplicate and out-of-order delivery                                 | Deterministic tests pass; exact live redelivery not separately exercised                                                           |
| Terminal status-label feedback Hook                                 | Initially exposed `WORK_ALREADY_TERMINAL`; fixed and re-tested live                                                                |
| Trigger-label removal                                               | Live cancellation and label preservation verified                                                                                  |
| Reopen after terminal cancellation                                  | Live Hook succeeds; WorkItem deliberately remains cancelled                                                                        |
| Revoked API token, 429/5xx, process restart with in-flight delivery | Not live-tested                                                                                                                    |
| Worker registration                                                 | Live Worker registered and reported online                                                                                         |
| Agent execution / build / test / Review                             | Not completed; Issue-triggered WorkItem blocked after `MODEL_REQUEST_FAILED` and `DAG_RETRY_LIMIT_REACHED`                         |
| Hub-owned MR REST creation                                          | Live MR `!1` created and durably recorded using Hub `GITLAB_TOKEN`; Worker-driven end-to-end branch publication remains unverified |

One failed Inbox row is retained as historical evidence of the pre-fix live failure. All new events after the fix succeeded. No test data or historical failure was rewritten to make the counters appear clean.

## Deterministic local regression

```bash
node --import tsx --test tests/gitlab-issue-adapter.test.ts tests/gitlab-issue-webhook.test.ts tests/gitlab-issue-ingestion.test.ts tests/gitlab-issue-e2e.test.ts tests/work-source-adapter.test.ts tests/expert-platform-gitlab-change-request-executor.test.ts
npm run check
```

The E2E test uses a mocked GitLab API for deterministic CI. The fixture payloads are now based on sanitized captures from the live 11.11.8 instance.

## Acceptance result

| Field                                             | Result                                                                                                                                              |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitLab version / revision                         | `11.11.8` / `1d18d065069`                                                                                                                           |
| Sandbox project                                   | `root/skillhub-issue-adapter-test` / ID `1`                                                                                                         |
| Live webhook actions                              | `open`, `update`, `close`, `reopen`                                                                                                                 |
| Live webhook delivery                             | 12/12 post-fix deliveries returned HTTP 202; one initial 403 resolved                                                                               |
| REST API / Note / Label publishing                | Verified live                                                                                                                                       |
| WorkItem creation / Dynamic DAG initialization    | Verified live, one WorkItem per Issue                                                                                                               |
| Close / trigger-label removal / terminal feedback | Verified live, including no-op reconciliation after fix                                                                                             |
| Reopen semantics                                  | Hook accepted; cancelled WorkItem stays terminal (v1 limitation)                                                                                    |
| Worker execution / MR links                       | Issue #21 completed Agent, Build, CTest and Reviewer; publication was pushed and Hub created MR `!10` targeting `main`, left open and unmerged |
| Required build/unit-test evidence                 | Both passed and were durably recorded against the WorkItem; see the cited live-flow ledger                                                         |
| Failure/recovery matrix                           | Partial: revoked token, 429/5xx and process restart are not live-tested; duplicate/out-of-order cases are deterministic-test-only                  |
| Overall                                           | **PASS for the requested successful GitLab Issue → WorkItem → DAG execution → terminal completion flow; broader operational failure matrix remains partial** |
