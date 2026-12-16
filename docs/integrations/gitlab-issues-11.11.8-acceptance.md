# GitLab CE 11.11.8 Issues Adapter — Live Acceptance

**Status: BLOCKED — live acceptance has not been run.**

The implementation has deterministic mocked-API coverage. It has not been connected to a GitLab CE 11.11.8 sandbox, and the checked-in webhook fixtures are provisional historical-shape fixtures rather than captures from a live 11.11.8 instance. Do not treat the mock suite as proof of compatibility with that exact release.

## Required sandbox prerequisites

Use a dedicated, disposable GitLab Community Edition instance reporting exactly `11.11.8`, a dedicated test project, and a dedicated integration service account. Do not point this acceptance at production projects or reuse the repository-sync `GITLAB_TOKEN` / `GITLAB_WEBHOOK_TOKEN` credentials.

Required Hub-side configuration:

- `EXPERT_RUNTIME_DB` configured and available to the Hub.
- `GITLAB_ISSUE_INSTANCE_URL` set to the sandbox origin (scheme + host + optional port; no path prefix).
- `GITLAB_ISSUE_WEBHOOK_TOKEN` set to a new random secret used only by the Issue Hook.
- `GITLAB_ISSUE_API_TOKEN` set to the dedicated service-account token with permission to read project Issues, list/create Issue Notes, and update Issue labels.
- `GITLAB_ISSUE_PROJECT_MAPPINGS` containing exactly the sandbox project ID and the intended service principal, scope, Expert, workflow, deployment, and repository mapping.

Never paste credentials into this document, test fixtures, command history, logs, or screenshots. The Admin status endpoint must only expose configured/not-configured state, never credential values. Failed Outbox events may be retried only through the existing Admin-authenticated retry endpoint; retries re-read the Issue and reconcile Note markers / labels before applying side effects.

## Live compatibility checks

1. Confirm the instance version from the GitLab UI and, where available, `GET /api/v4/version`. Record the returned version and revision in the acceptance result below.
2. Configure the project Webhook URL as `https://<hub-host>/api/integrations/gitlab/issues/webhook`, use the dedicated `GITLAB_ISSUE_WEBHOOK_TOKEN`, and enable **Issue events** only.
3. Capture sanitized Issue Hook payloads for `open`, `update`, `close`, and `reopen`. Preserve the actual 11.11.8 field names and header set; redact user identity and project-specific content. Replace the provisional fixtures only with captures from this exact server version.
4. Verify API v4 requests and responses against the same server:
   - `GET /api/v4/projects/:project_id/issues/:issue_iid`
   - `GET /api/v4/projects/:project_id/issues/:issue_iid/notes`
   - `POST /api/v4/projects/:project_id/issues/:issue_iid/notes`
   - `PUT /api/v4/projects/:project_id/issues/:issue_iid` with the complete comma-separated `labels` value.
5. Confirm response fields used by the adapter: global Issue `id`, project-local `iid`, `project_id`, `title`, `description`, `state`, `updated_at`, `web_url`, and `labels` as strings.
6. Verify that `PRIVATE-TOKEN` is accepted by this exact server release and that the configured token can perform all four operations without administrator privileges.

## End-to-end scenario

1. Create a sandbox Issue with ordinary user labels and the configured trigger label (default `skillhub-run`).
2. Confirm one Issue Hook is durably accepted and exactly one WorkItem is created with the mapped principal, scope, Expert, workflow, deployment, and repository.
3. Redeliver the same Hook and confirm no second WorkItem or attempt is created.
4. Edit title/description and labels while the WorkItem exists; confirm the same WorkItem receives a new source observation.
5. Observe lifecycle status labels and Notes. Confirm the trigger label and every unrelated user label remain present.
6. Complete a sandbox task that produces at least two MRs, then confirm the final Note includes all MR URLs, verification results, and the current Review outcome.
7. Remove the trigger label and separately close/reopen Issues during execution. Confirm source reconciliation is delegated to WorkOrchestrator and no direct WorkItem status mutation occurs in the adapter.
8. Confirm no operation automatically closes the GitLab Issue.

## Failure and recovery matrix

- Invalid `X-Gitlab-Token` → HTTP 401; no Inbox row.
- Non-Issue event → acknowledged as ignored; no WorkItem.
- Unmapped project or missing trigger label → ignored; no WorkItem.
- Revoked API token (401/403) → terminal failed Inbox event with redacted diagnostics.
- 429, 5xx, network timeout → retryable Inbox/Outbox event with bounded backoff.
- Duplicate and out-of-order Hook deliveries → one WorkItem; processor re-fetches the current Issue before recording an observation.
- Label removal / Issue closure → terminal source observation and WorkOrchestrator reconciliation.
- Process restart with Inbox/Outbox work in flight → recover and retry without duplicate Notes.
- Admin status response → no API token, webhook secret, raw webhook payload, or fingerprint disclosure.

## Deterministic local regression

Run the dedicated end-to-end test and then the repository check suite:

```bash
node --import tsx --test tests/gitlab-issue-e2e.test.ts
npm run check
```

The end-to-end test uses a mocked GitLab API. It verifies the full Hook → Inbox → WorkSource → WorkOrchestrator → Note/label publishing path, but does not replace the live checks above.

## Acceptance result

| Field | Result |
|---|---|
| GitLab version | Not available — sandbox not supplied |
| GitLab revision | Not available |
| Sandbox project ID | Not available |
| Live webhook captures | Not captured |
| Live REST API checks | Not run |
| Full lifecycle / multiple MR links | Mocked E2E only |
| Failure / restart cases | Deterministic tests only |
| Overall | **BLOCKED pending dedicated GitLab CE 11.11.8 sandbox and credentials** |
