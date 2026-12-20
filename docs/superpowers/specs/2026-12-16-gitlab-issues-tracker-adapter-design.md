# GitLab 11.11.8 Issue Tracker Adapter Design

> Status: Approved design; implementation is in progress. Live GitLab CE 11.11.8 acceptance remains partial until a Worker-backed end-to-end MR flow is exercised.
>
> Target: GitLab Community Edition 11.11.8 (self-managed) integrated with the existing Team Skill Hub Work Orchestration implementation.

## 1. Intent

Allow a GitLab Issue to act as an external request for SkillHub. A configured trigger (initially the `skillhub-run` label) creates or updates one internal WorkItem. SkillHub remains responsible for expert selection, Dynamic DAG planning, execution, verification, review, and delivery. When lifecycle milestones are reached, SkillHub publishes a concise result back to the originating GitLab Issue.

The first target is the user's existing GitLab CE 11.11.8 installation. The design must not depend on features or webhook headers introduced after 11.11.8.

## 2. Goals

- Receive GitLab project Issue webhooks for open, update, close, and reopen events supported by GitLab 11.11.8.
- Verify requests using the existing GitLab webhook token convention (`X-Gitlab-Token`).
- Normalize Issue data into the existing `WorkSourceAdapter` / `WorkSourceIngestion` model.
- Maintain exactly one WorkItem per GitLab instance + project + Issue identity; subsequent events update its source observation rather than creating duplicate work.
- Trigger only when configured eligibility rules match; first version uses an explicit `skillhub-run` label and project-level mapping.
- Keep GitLab REST API credentials in the Hub. Workers and experts do not receive the GitLab API token. Git transport credentials required to push the publication branch remain governed by the existing repository credential grant.
- Publish start/result comments and SkillHub lifecycle labels to the originating Issue, and preserve the relationship to one or more generated Merge Requests.
- Ensure source terminal changes are reconciled through WorkOrchestrator; the adapter must never directly force WorkItem terminal state or abandon a running Worker.
- Keep GitLab-specific payloads and API details outside WorkOrchestrator.

## 3. Non-goals for the first version

- GitHub, Jira, Linear, or other Tracker implementations.
- GitLab OAuth, GitLab App, or a new authentication system. Use a configured Project/Group Access Token or Personal Access Token with the minimum required `api` access, stored as a Hub secret reference/environment variable.
- Polling as the primary trigger mechanism.
- Automatic editing of Issue title or description.
- Automatically merging MRs or closing Issues merely because an expert execution succeeded.
- Mapping every GitLab workflow state to WorkItem state. Only explicit trigger eligibility and source terminal signals are required initially.
- Supporting GitLab Work Items API or newer GitLab-only webhook headers.

## 4. Approaches considered

### A. Project Issue Webhook + REST API (recommended)

GitLab sends Issue Hook payloads to SkillHub. The Hub verifies `X-Gitlab-Token`, durably records the event, returns promptly, and processes it asynchronously. The adapter fetches the current Issue from REST API v4 when needed, normalizes it, and submits/signals through `WorkSourceIngestion`. A separate publisher writes Notes and updates labels through REST API.

Trade-offs: requires a reachable Hub webhook endpoint from GitLab; for the user's local setup, GitLab and SkillHub can share a Docker network or use the configured internal URL. This is event-driven and avoids polling.

### B. Periodic REST API polling

SkillHub periodically lists Issues and compares update timestamps/labels.

Trade-offs: simpler network topology, but introduces latency, API scanning, pagination, rate/availability handling, and more difficult source change ordering. Keep only as a future fallback if webhook delivery is unavailable.

### C. GitLab webhook directly creates ExpertTask

Rejected. It bypasses WorkItem, WorkAttempt, Dynamic DAG, Evidence, ReviewDecision, and existing lifecycle guarantees, creating a parallel state machine.

## 5. Existing architecture and integration points

The current code already provides:

- `src/expert-platform/work-source-adapter.ts`: `WorkSourceIdentity`, normalized submission/observation/signal types, `WorkSourceAdapter`, and `WorkSourceIngestion`.
- `src/expert-platform/mcp-work-adapter.ts`: an implementation pattern for adapting an external source into WorkSourceIngestion.
- `WorkOrchestrator` and `WorkOrchestrationStore`: internal WorkItem lifecycle, attempts, source identity and observations.
- GitLab REST API v4 usage for Merge Request and knowledge publication in `git-change-request-provider.ts`, `knowledge-publishing.ts`, and related modules. The current change-request provider is invoked by Worker code; this is an integration-boundary gap to close: GitLab MR REST calls must move to Hub execution, while Worker retains only Git transport push.
- Existing `GITLAB_WEBHOOK_TOKEN` configuration references, which must be checked for route semantics and must not be assumed to already implement Issue Hook ingestion.

The inspected code does not currently expose a complete GitLab Issue -> WorkItem -> Issue result publication path. The new implementation must reuse the source ingestion abstraction and avoid changes to core orchestration semantics unless a demonstrable generic gap is found.

## 6. Component design

### 6.1 GitLab Issue webhook receiver

Add a dedicated route, for example `POST /api/integrations/gitlab/issues/webhook`, separate from existing GitLab knowledge/MR webhook routes.

- Read the raw request body with a strict size limit before JSON parsing.
- Validate `X-Gitlab-Token` against the configured secret using constant-time comparison.
- Require `X-Gitlab-Event: Issue Hook` (case-insensitive header value handling); ignore unsupported event kinds safely.
- Do not require `X-Gitlab-Event-UUID`, `Idempotency-Key`, `webhook-id`, or HMAC signing headers: these are not safe assumptions for 11.11.8.
- Validate the minimal Issue Hook payload fields: `object_kind`, `project.id`, `project.web_url`, `object_attributes.id`, `object_attributes.iid`, `object_attributes.action`, `object_attributes.updated_at`, `object_attributes.state`, labels, title, description, and URL. Treat optional fields as optional.
- Persist an inbox event before acknowledging. Return 2xx quickly after durable acceptance; do not run expert execution in the HTTP request.
- Unknown but well-formed events are acknowledged and recorded as ignored, not retried forever.

### 6.2 Event inbox and idempotency

Persist a GitLab webhook inbox record with provider, GitLab instance identity, project ID, Issue ID/IID, action, payload fingerprint, received time, processing status, retry count, and safe error details. Never persist the webhook token or API token in event payload logs.

GitLab 11.11.8 payloads must not be assumed to contain modern globally unique webhook IDs. Build a stable fingerprint from instance + project ID + Issue ID + action + source `updated_at` + normalized relevant payload fields. Add a unique constraint on the fingerprint. If two semantically different changes share the same `updated_at` timestamp, the normalized payload portion must still distinguish them. If the same delivery is retried, return success without repeating effects.

Because two different changes can arrive out of order, processing must fetch the current Issue from the GitLab API before applying a non-terminal source observation. Compare source `updated_at` / normalized fingerprint with the stored observation and do not overwrite a newer observation with an older event.

### 6.3 GitLabIssueAdapter

Implement `WorkSourceAdapter<GitLabIssueSubmission, GitLabIssueSignal, GitLabAdapterContext>` and delegate creation/update to `WorkSourceIngestion`.

Identity:

- `sourceType`: `gitlab_issue`
- `sourceScope`: normalized GitLab instance origin + numeric project ID
- `sourceRef`: numeric global Issue ID (`object_attributes.id`), stored as a string.
- `sourceUrl`: Issue `web_url`.

The Issue IID remains display metadata and is used in project-scoped API paths. The project ID is used for API addressing. The instance origin is part of `sourceScope`, so equal numeric Issue IDs on different GitLab instances cannot collide. Do not identify Issues by `project_path#iid` alone because project paths can be renamed.

Normalized WorkItem input includes title, description, source URL, mapped principal/scope, configured expert/policy/resource group, and source identity. Do not accept expert ID, repository list, or privileged execution settings directly from webhook payload fields. Resolve them from Hub-side project mapping and caller/service principal policy.

Eligibility in v1:

- Issue is open.
- Label set contains exact configured trigger label (default `skillhub-run`).
- Project is explicitly allowlisted and has a valid Expert + workflow/policy mapping.
- Repeated matching events find the existing WorkItem and signal/update it; they do not create another WorkItem.
- If the label is removed before execution starts, do not submit new work. If removed while running, treat as a policy-controlled source change and ask WorkOrchestrator to pause/replan/cancel; do not silently kill a worker.

### 6.4 GitLab Issue publisher

Introduce a source publisher boundary separate from `WorkSourceAdapter`. The existing adapter interface only normalizes incoming source data; it does not define outbound result publishing. Add a generic publisher interface only if it can remain provider-neutral, and implement `GitLabIssuePublisher` separately.

Required v1 operations:

- `publishStarted`: add a concise Issue Note and apply `skillhub-running` label.
- `publishProgress`: optional and disabled by default to avoid comment noise.
- `publishResult`: add a structured Markdown Note with WorkItem URL/ID, final state, summary, verification results, review outcome, and associated MR links.
- `publishStatus`: update only SkillHub-owned labels (`skillhub-running`, `skillhub-review`, `skillhub-blocked`, `skillhub-failed`, `skillhub-completed`) while preserving all user labels.

Use GitLab 11.11.8-compatible REST API v4 endpoints only; confirm each endpoint and payload against the tagged 11.11.8 source/docs and live instance before implementation:

- Read Issue: `GET /projects/:id/issues/:issue_iid`
- Add Note: `POST /projects/:id/issues/:issue_iid/notes` with `body`
- Update labels: `PUT /projects/:id/issues/:issue_iid` with `labels` (comma-separated complete label set). Read current labels first, then preserve all non-SkillHub labels and replace only the reserved SkillHub label namespace. Avoid newer `add_labels` / `remove_labels` conveniences unless the 11.11.8 tagged API proves they exist.
- Read/verify MR links using the existing GitLab MR provider/API where possible.

Do not assume modern API fields, GraphQL Work Items, webhook UUID headers, webhook signing-token headers, or modern event delivery APIs exist on 11.11.8.

### 6.5 Lifecycle mapping

| Work Orchestration state | GitLab label / Note behavior                                     |
| ------------------------ | ---------------------------------------------------------------- |
| queued                   | `skillhub-queued` (optional)                                     |
| running                  | `skillhub-running` + start note once per WorkItem/attempt policy |
| waiting_review           | `skillhub-review` + explain human/agent review pending           |
| blocked                  | `skillhub-blocked` + blocker summary                             |
| failed                   | `skillhub-failed` + failure summary and diagnostic link          |
| completed                | `skillhub-completed` + final report and MR links                 |
| rework                   | `skillhub-running` + rework summary                              |

Do not close the GitLab Issue automatically in v1. Issue closure is a source terminal signal and must be processed through WorkOrchestrator's cancellation/reconciliation rules. SkillHub completion does not imply user acceptance or permission to close the Issue.

### 6.6 Project mapping and credentials

Hub-side configuration maps a GitLab instance/project ID to:

- allowed project identity and canonical origin;
- a Hub-managed service principal ID and scope used as the `WorkSourceActor` for ingestion (never trust webhook user IDs as Hub principal IDs);
- trigger label;
- Expert ID;
- Workflow/Policy ID and version;
- Resource Group / Repository Set;
- source terminal/change policy;
- one Hub-side GitLab API token (`GITLAB_TOKEN`) shared by Issue and MR REST APIs; the webhook verification secret remains separate (`GITLAB_ISSUE_WEBHOOK_TOKEN`).

Never derive repository access from arbitrary webhook payload values. Never expose GitLab API credentials to Expert/Worker containers. Use one least-privilege project/group access token where the 11.11.8 instance permits it; a dedicated integration user PAT is an acceptable compatibility fallback. Configure the token only in Hub as `GITLAB_TOKEN`; use it for Issue reads/Notes/labels and MR create/read/reconcile. `GITLAB_ISSUE_WEBHOOK_TOKEN` remains a distinct secret and must never equal `GITLAB_TOKEN`. The configured `GITLAB_ISSUE_INSTANCE_URL` is the allowlisted origin for both Issue and MR API requests. Git push remains a Worker-side Git transport operation using the existing repository credential grant; that credential is not the GitLab REST API token.

### 6.7 MR relationship

An Issue is the request; an MR is a delivery artifact. One WorkItem may create zero, one, or multiple MRs across repositories. Keep MR records/evidence in the existing publication/change-request model and include all relevant MR URLs in the Issue result Note. Do not assume a single WorkItem maps to one repository or one MR.

GitLab MR REST operations use the Hub-owned `GITLAB_TOKEN`, but their availability is independent of the optional Issue integration. At Hub startup, derive the single allowed GitLab origin from active Expert Deployment repository records whose publication policy explicitly grants `create-change-request`; do not derive MR availability from Issue project mappings or webhook credentials. If no eligible GitLab repository exists, the token is missing, or eligible repositories span multiple GitLab origins, disable the Hub MR executor fail-closed. The existing durable `WorkChangeRequestStore` remains authoritative for idempotency, retries, lease expiry, cancellation fencing, and completion. Hub claims only GitLab MR operations whose repository origin exactly matches this derived allowlisted origin; it creates/reads/reconciles MRs and completes the existing store lease. Worker claim RPCs must not expose GitLab MR operations. GitHub PR operations remain Worker-executed. Worker still pushes the Git branch using the existing repository Git credential grant; no REST API token or secret is added to the Worker claim/RPC payload.

## 7. GitLab 11.11.8 compatibility constraints

- Use `X-Gitlab-Token` / `X-Gitlab-Event` headers, which are documented in the historical webhook contract.
- Handle `object_kind: issue` and `object_attributes.action` values available in the target payload; verify exact payload fixtures from the actual 11.11.8 instance before enabling production processing.
- Use project-level Issue Hooks initially; avoid group hooks unless tested against the target version.
- Use REST API v4 Issue and Notes endpoints that exist in the target release.
- Do not rely on modern delivery UUIDs, idempotency headers, HMAC webhook signing, webhook auto-disable behavior, GraphQL Work Items, or modern API fields.
- Historical GitLab 11.11.8 documentation and a live 11.11.8 sandbox are the compatibility authority. Current GitLab docs may describe newer behavior and must not be treated as proof of 11.11.8 support.

## 8. Failure handling and consistency

- Webhook receiver performs authentication, schema validation, durable inbox insert, and quick acknowledgement only.
- Inbox processing is retryable with bounded exponential backoff and visible terminal failure state.
- GitLab API 429/5xx/timeouts are retryable; 401/403/404 and validation failures are surfaced as configuration/authorization errors and not retried indefinitely.
- Publisher uses an outbox/idempotency key based on WorkItem + lifecycle event + source revision to avoid duplicate Notes/label effects after retries.
- If GitLab accepts a Note but the response is lost, reconcile existing Notes using a stable marker in the Note body before retrying; do not create duplicate reports.
- If GitLab Issue is closed, source terminal observation goes through WorkOrchestrator. Active execution must be safely stopped/fenced before terminal completion.
- If Issue changes while work is running, fetch current Issue, compare requirement fingerprint, and use the existing WorkItem revision/replan lifecycle. Do not create a second WorkItem.
- Preserve user-owned labels and Issue content. SkillHub may only mutate its reserved label namespace and add Notes.

## 9. Security

- Validate webhook token before trusting payload contents.
- Use constant-time token comparison.
- Enforce request body size and JSON shape limits.
- Allowlist GitLab origin and project IDs; do not fetch arbitrary URLs from payloads (SSRF protection).
- Store credentials only in Hub-side secret storage/environment configuration.
- Redact tokens and sensitive Issue content from routine logs.
- Apply the configured service principal and project authorization when creating WorkItems.

## 10. Admin and observability

V1 should provide configuration and operational visibility, not a full generic integration marketplace:

- GitLab instance connection (origin + credential reference + webhook secret reference).
- Project mapping (project ID, trigger label, Expert, workflow, resource group).
- Webhook inbox status (received, ignored, processing, succeeded, retrying, failed).
- WorkItem linkage and last source update.
- Last publisher result/error and retry action.

A small configuration/API surface is acceptable for v1; avoid building a large Admin UI until the adapter flow is proven end-to-end.

## 11. Acceptance criteria

1. A valid Issue Hook from GitLab 11.11.8 is authenticated and durably accepted; invalid token is rejected.
2. An open Issue with the configured trigger label creates exactly one WorkItem.
3. Duplicate/retried webhook payloads do not create duplicate WorkItems, attempts, Notes, or labels. Ingestion resolves the existing WorkItem by the canonical source identity before calling `WorkSourceIngestion.update`; it must not assume the webhook payload itself contains a WorkItem ID.
4. A webhook update for the same Issue updates the existing WorkItem/source observation.
5. Issue updates arriving out of order cannot roll source state backward.
6. Removing the trigger label prevents a new WorkItem and applies the configured active-work policy if already running.
7. Closing an Issue produces a terminal source observation and safely reconciles active execution through WorkOrchestrator.
8. Starting, waiting-review, blocked, failed, rework, and completed outcomes publish correct SkillHub labels and appropriate Notes without overwriting user labels or Issue description.
9. Multiple MRs from one WorkItem are all linked in the final Issue report.
10. The GitLab REST API token never enters Worker/Expert execution environments; GitLab MR create/read calls execute in Hub. Worker performs only Git branch push using the existing repository Git credential.
11. The full integration is tested against captured payload fixtures from GitLab CE 11.11.8 and a live sandbox instance, not only current-version fixtures.
12. Existing MCP WorkSource and GitLab MR/knowledge publication behavior remains unchanged and passes regression tests; GitLab MR API calls are now executed by Hub with `GITLAB_TOKEN`, while GitHub PR calls remain Worker-side.

## 12. Implementation boundaries

Implementation should be split into independently testable slices:

1. Historical payload/API compatibility fixtures and pure normalizers.
2. Durable webhook inbox, route authentication, and asynchronous processing.
3. `GitLabIssueAdapter` + WorkSourceIngestion integration and project mapping.
4. GitLab Issue REST client + idempotent publisher/outbox.
5. Admin configuration/observability and deployment wiring.
6. End-to-end acceptance against GitLab CE 11.11.8.

No implementation starts until this design is reviewed and approved. The design itself is not a request to alter the current production GitLab instance.

## 13. References

- GitLab 11.11.8 historical Issue documentation: https://gitlab.com/gitlab-org/gitlab/-/tree/v11.11.8-ee/doc/user/project/issues
- GitLab historical webhook documentation (verify against exact 11.11.8 tag before implementation): https://gitlab.com/gitlab-org/gitlab/-/blob/v11.11.8-ee/doc/user/project/integrations/webhooks.md
- GitLab current Issue API reference (endpoint reference only; verify availability/shape against 11.11.8): https://docs.gitlab.com/api/issues/
- GitLab current Notes API reference (endpoint reference only; verify availability/shape against 11.11.8): https://docs.gitlab.com/api/notes/
- GitLab current webhook guidance (fast acknowledgement and duplicate delivery handling; do not assume modern headers exist in 11.11.8): https://docs.gitlab.com/user/project/integrations/webhooks/
