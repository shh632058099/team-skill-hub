import type { WorkItemRecord } from "./work-orchestration-store.js";
import type { WorkDetail } from "./work-orchestrator.js";
import type { WorkSourceActor, WorkSourceIngestion } from "./work-source-adapter.js";
import type { GitLabIssueAdapterContext, GitLabIssueHookPayload } from "./gitlab-issue-types.js";
import { GitLabIssueAdapter, gitLabIssueSourceIdentity } from "./gitlab-issue-adapter.js";
import type { WorkOrchestrationStore } from "./work-orchestration-store.js";

function actorFromContext(context: GitLabIssueAdapterContext): WorkSourceActor {
  return {
    principalId: context.mapping.principalId,
    scope: context.mapping.scope,
  };
}

/** Routes GitLab Issue events into the existing provider-neutral WorkSource lifecycle. */
export class GitLabIssueIngestion {
  constructor(
    private readonly store: WorkOrchestrationStore,
    private readonly ingestion: WorkSourceIngestion,
    private readonly adapter: GitLabIssueAdapter = new GitLabIssueAdapter(),
  ) {}

  handleEligibleIssue(
    issue: GitLabIssueHookPayload,
    context: GitLabIssueAdapterContext,
    now = Date.now(),
  ): WorkDetail | null {
    const identity = gitLabIssueSourceIdentity(issue, context);
    const actor = actorFromContext(context);
    const existing = this.store.findWorkBySourceIdentity(identity, actor);
    if (existing) return this.handleSourceUpdate(existing, issue, context, now);
    if (!this.adapter.isEligible(issue, context)) return null;
    return this.ingestion.submit(this.adapter, issue, context, actor, now);
  }

  handleSourceUpdate(
    existingWork: WorkItemRecord,
    issue: GitLabIssueHookPayload,
    context: GitLabIssueAdapterContext,
    now = Date.now(),
  ): WorkDetail {
    const actor = actorFromContext(context);
    // Re-read under the mapped principal/scope; never trust a caller-supplied WorkItem object.
    const authorizedWork = this.store.getWork(existingWork.workItemId, actor.principalId, actor.scope);
    return this.ingestion.update(this.adapter, authorizedWork.workItemId, issue, context, actor, now);
  }
}
