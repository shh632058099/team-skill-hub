# Derive GitLab Instance Origin from Repository Configuration

## Intent

Remove the separately configured `GITLAB_ISSUE_INSTANCE_URL`. Team Skill Hub already knows the GitLab repository URL through the Issue mapping's `deploymentId` and `repositoryId`; that repository URL is the authoritative source for the GitLab instance origin.

The goal is to prevent Issue API, Merge Request API, webhook identity, and repository operations from using divergent addresses. Operators configure the repository once and configure credentials separately.

## Goals

- Derive the GitLab API origin from the repository selected by each Issue mapping.
- Resolve the repository using the mapping's `deploymentId` and `repositoryId` in `ExpertStore`.
- Derive the Issue integration origin from its Issue mappings for Issue fetch/publish, webhook event identity, and lifecycle sync.
- Derive the Hub MR executor origin independently from active Expert Deployment repositories whose publication policy grants `create-change-request`; MR creation must not depend on Issue mappings or webhook configuration.
- Keep `GITLAB_TOKEN` and `GITLAB_ISSUE_WEBHOOK_TOKEN` as independent credentials; neither is an address.
- Fail closed when the mapping, deployment, repository, URL, or origin is missing, invalid, ambiguous, or inconsistent.
- Preserve GitHub repository and Change Request behavior.

## Non-goals

- Do not change repository URL formats or repository configuration UX.
- Do not change Git transport credentials or Worker branch-push behavior.
- Do not introduce another GitLab URL variable or derive API addresses from arbitrary webhook fields.
- Do not support multiple GitLab origins in one Issue integration or Hub MR executor in this change. Issue mappings resolving to different origins disable the Issue integration. Active MR-enabled repositories resolving to different origins disable the Hub MR executor. If both integrations are enabled, their origins must also match because they share one Hub `GITLAB_TOKEN`; only the Issue integration requires the separate webhook secret. Per-instance credentials and routing can be designed separately if needed.
- Do not change Dynamic DAG, rerun, Planner, or unrelated GitLab Issue/MR lifecycle behavior.

## Current state

- `GITLAB_ISSUE_INSTANCE_URL` (with a `GITLAB_INSTANCE_URL` fallback) currently supplies one global origin to `gitlab-issue-config.ts`.
- Issue mappings already contain `deploymentId` and `repositoryId`.
- The referenced Expert Deployment stores repository records, including their full Git URLs, in `repositories_json`; `ExpertStore.getDeployment()` exposes these records.
- `server.ts` loads Issue config before constructing `ExpertStore`, so startup ordering must change to resolve mappings against the deployment store.
- The live GitLab instance currently advertises `http://localhost:8929` in `project.web_url` and clone URLs while the configured repository record uses `http://gitlab.localhost:8929`. The existing MR result validator already permits this narrow local alias (same scheme/port, canonical host ending in `.localhost`, advertised host exactly `localhost`); webhook validation must reuse that exact equivalence rule.
- The Hub-side MR executor receives one allowlisted origin and the Hub token. Its origin must be derived from active deployment repositories with explicit MR permission, not from Issue mappings.

## Approaches considered

1. **Keep a global URL environment variable.** Smallest code change, but preserves duplicate configuration and permits the repository/API origin mismatch that caused this issue. Rejected.
2. **Derive origin from each mapping's deployment and repository.** Uses existing source-of-truth data, removes duplicate operator configuration, and permits strict startup validation. Selected.
3. **Support multiple origins and per-instance credentials immediately.** More flexible, but expands this change into credential selection, webhook routing, publisher identity, and MR executor partitioning. The current integration has one shared API token and webhook secret, so this is deferred rather than partially supported.

## Design

### Configuration resolution

- Parse `GITLAB_ISSUE_PROJECT_MAPPINGS` as today, but require both `deploymentId` and `repositoryId` for every enabled mapping.
- Resolve the named deployment through `ExpertStore.getDeployment(deploymentId)`.
- Require the deployment to exist, be active, and have the same `expertId` as the mapping.
- Require the repository ID to exist in both the deployment's repository ID list and its repository records.
- Derive the GitLab origin from that repository record's Git URL using the same repository-target parsing rules used by Change Request providers. Reject non-GitLab or malformed repository URLs.
- Require all valid mappings to resolve to the same normalized origin. Duplicate project IDs remain invalid for this single-origin integration.
- Keep the derived origin on each configured project and expose it in the public configuration as derived/read-only information. It is not read from an environment variable.
- If any mapping cannot be resolved, or if origins disagree, disable the Issue integration and expose a stable warning code. Do not silently drop the bad mapping and run a partial integration.

### Runtime consumers

- Load the resolved Issue integration config only after the relevant `ExpertStore` is available.
- Pass the Issue-derived common origin to the webhook route, Issue API clients, and lifecycle sync.
- Configure the Hub-side GitLab Change Request executor separately using the MR-specific origin derived from active deployment repositories with `create-change-request` permission. Do not gate executor construction on `gitLabIssueConfig.enabled`. When the Issue integration is also enabled, require its derived origin to equal the MR origin before enabling the MR executor, preventing the shared API token from being sent to two different GitLab instances. A mismatch disables only MR execution.
- The webhook route must require `project.web_url`, parse its origin, and accept only an exact match or the existing narrow local alias equivalence (`*.localhost` canonical host to `localhost`, with identical scheme and port). Reject every other mismatch before enqueue. Project ID is still matched against the configured mapping during processing.
- Use the same Hub-owned `GITLAB_TOKEN` for Issue and MR REST API requests. Only Issue webhook authentication requires the separate `GITLAB_ISSUE_WEBHOOK_TOKEN`.
- MR provider origin checks remain exact: a queued GitLab Change Request whose repository origin differs from the MR-specific deployment-derived allowlist origin must fail closed.

### Compatibility and operations

- `GITLAB_ISSUE_INSTANCE_URL` is no longer required or consulted. A legacy value may be ignored with a diagnostic warning, but must never override the repository-derived origin.
- Remove the variable from deployment examples and setup documentation.
- Existing deployments must ensure every Issue mapping references an active Expert Deployment and a repository in that deployment. The existing test mapping already has both IDs.
- Do not alter GitLab clone URLs, credentials, or Docker networking in this change.

## Acceptance criteria

1. The integration starts and resolves correctly when `GITLAB_ISSUE_INSTANCE_URL` and `GITLAB_INSTANCE_URL` are unset.
2. The public configuration reports the repository-derived origin, not an environment-provided value.
3. Missing `deploymentId`/`repositoryId`, unknown/inactive deployment, expert mismatch, missing repository, malformed/non-GitLab URL, or mixed origins disable the integration with an explicit warning.
4. Webhook events with missing/malformed `project.web_url` or an origin mismatch are rejected before inbox enqueue; the exact `localhost` alias used by the current local GitLab deployment is accepted only with matching scheme and port.
5. Issue GET/Note/label API calls use the Issue-mapping-derived origin and the existing Hub token.
6. Hub MR creation is enabled without any Issue mapping or webhook secret when an active deployment repository grants `create-change-request` and `GITLAB_TOKEN` is configured.
7. Hub MR creation fails closed when no eligible GitLab repository exists or eligible repositories span multiple origins.
8. When Issue and MR integrations are both enabled, a cross-origin mismatch disables MR execution without disabling Issue processing.
9. MR origin mismatch is rejected.
10. GitHub provider and Worker Git push behavior remain unchanged.
11. Unit, integration, and relevant existing GitLab/GitHub Change Request tests pass.
