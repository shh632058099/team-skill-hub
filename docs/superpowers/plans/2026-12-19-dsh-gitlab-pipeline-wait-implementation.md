# GitLab Pipeline Succeeded Wait Implementation Plan

**Goal:** Resolve a Dynamic DAG Wait only when GitLab reports the newest pipeline for the exact commit pushed by the current WorkItem attempt and repository as successful.

**Architecture:** Add the typed `pipeline_succeeded` Wait condition. Require a direct `publication:push` predecessor with the same resource and non-empty subject. Resolve a unique pushed publication from the current DAG revision and current WorkAttempt (active attempt, otherwise latest succeeded attempt). Read GitLab's project pipeline list using the publication's exact commit SHA and branch; select the newest pipeline ID so an older successful run cannot hide a newer running or failed run. The Planner cannot supply a project, pipeline ID, ref or SHA. Reuse the configured Hub GitLab origin/token; external signals cannot satisfy the condition. Keep the existing Wait store, deadline and escalation behavior.

## Constraints

- Never treat absent, malformed, stale, ambiguous, wrong-project, wrong-ref or wrong-SHA pipeline results as success.
- Read-only GET only; bounded timeout and redirect rejection; token is sent only to the configured GitLab origin.
- Only `status=success` on the newest pipeline for the exact publication SHA/ref resolves.
- Provider errors, missing pipelines and other statuses remain pending until the existing deadline.
- Poll at most once per Wait every 30 seconds per process; restart permits one immediate fresh read.
- Successful proof records publication ID, WorkAttempt ID, pipeline ID, commit SHA and ref.
- Preserve GitLab MR merge wait, external callback compatibility, retry/lease/fencing behavior.
- No new table/state machine, commit, push, deployment or live GitLab mutation.

## Implementation

- [x] Add strict `pipeline_succeeded` condition parsing and graph binding to exactly one direct `publication:push` predecessor with the same resource/subject; wait is non-mutating.
- [x] Add a bounded authoritative GitLab pipeline reader. Validate configured repository origin, response shape, pipeline IDs, exact SHA/ref and known statuses; select greatest pipeline ID.
- [x] Resolve the unique current pushed publication with current DAG revision, repository resource, subject and WorkAttempt fencing.
- [x] Poll and resolve the typed wait from the configured server/standalone MCP runtime; external callbacks remain unable to satisfy it.
- [x] Add API and runtime regressions for newest-pipeline selection, graph constraints, exact proof and signal forgery.
- [x] Full repository regression: 1,447 passed, 0 failed, 0 skipped; focused provider/executor + Typed Wait regression: 24/24; TypeScript passed; Prettier passed; ESLint passed with 0 errors (2 pre-existing warnings in the touched adapter); `git diff --check` passed.
