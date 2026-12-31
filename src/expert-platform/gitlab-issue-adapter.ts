import { createHash } from "node:crypto";
import type {
  NormalizedWorkSourceSignal,
  NormalizedWorkSourceSubmission,
  WorkSourceAdapter,
  WorkSourceIdentity,
} from "./work-source-adapter.js";
import type { WorkItemRecord } from "./work-orchestration-store.js";
import type {
  GitLabIssueAdapterContext,
  GitLabIssueAdapterInput,
  GitLabIssueHookPayload,
} from "./gitlab-issue-types.js";

function normalizedOrigin(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("GITLAB_ISSUE_INVALID_INSTANCE_URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("GITLAB_ISSUE_INVALID_INSTANCE_URL");
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw new Error("GITLAB_ISSUE_INVALID_INSTANCE_URL");
  return parsed.origin.toLowerCase();
}

function assertPayload(payload: GitLabIssueHookPayload, context: GitLabIssueAdapterContext): void {
  if (!payload || payload.object_kind !== "issue" || !payload.project || !payload.object_attributes)
    throw new Error("GITLAB_ISSUE_INVALID_PAYLOAD");
  const attrs = payload.object_attributes;
  if (!Number.isSafeInteger(attrs.id) || attrs.id <= 0 || !Number.isSafeInteger(attrs.iid) || attrs.iid <= 0)
    throw new Error("GITLAB_ISSUE_INVALID_ID");
  if (!Number.isSafeInteger(attrs.project_id) || attrs.project_id <= 0 || attrs.project_id !== payload.project.id)
    throw new Error("GITLAB_ISSUE_PROJECT_ID_MISMATCH");
  if (
    !Number.isSafeInteger(payload.project.id) ||
    payload.project.id <= 0 ||
    payload.project.id !== context.mapping.projectId
  )
    throw new Error("GITLAB_ISSUE_PROJECT_NOT_MAPPED");
  if (
    typeof attrs.title !== "string" ||
    !attrs.title.trim() ||
    typeof attrs.updated_at !== "string" ||
    !attrs.updated_at.trim()
  )
    throw new Error("GITLAB_ISSUE_INVALID_ATTRIBUTES");
}

export function gitLabIssueSourceIdentity(
  payload: GitLabIssueHookPayload,
  context: GitLabIssueAdapterContext,
): WorkSourceIdentity {
  const attrs = payload.object_attributes;
  const sourceUrl = attrs.url ?? attrs.web_url;
  return {
    sourceType: "gitlab_issue",
    sourceScope: `${normalizedOrigin(context.instanceUrl)}/${payload.project.id}`,
    sourceRef: String(attrs.id),
    ...(sourceUrl ? { sourceUrl } : {}),
  };
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function labelsOf(payload: GitLabIssueHookPayload): string[] {
  return (payload.object_attributes.labels ?? payload.labels ?? [])
    .map((label) => label.title)
    .filter((label) => typeof label === "string");
}

function observationFingerprint(payload: GitLabIssueHookPayload, identity: WorkSourceIdentity): string {
  const attrs = payload.object_attributes;
  return fingerprint({
    identity,
    action: attrs.action ?? null,
    state: attrs.state,
    updatedAt: attrs.updated_at,
    title: attrs.title,
    description: attrs.description ?? "",
    labels: labelsOf(payload).slice().sort(),
  });
}

export class GitLabIssueAdapter implements WorkSourceAdapter<
  GitLabIssueAdapterInput,
  GitLabIssueAdapterInput,
  GitLabIssueAdapterContext
> {
  isEligible(payload: GitLabIssueHookPayload, context: GitLabIssueAdapterContext): boolean {
    assertPayload(payload, context);
    return payload.object_attributes.state === "opened" && labelsOf(payload).includes(context.mapping.triggerLabel);
  }

  normalizeSubmission(
    input: GitLabIssueAdapterInput,
    context: GitLabIssueAdapterContext,
    _now: number,
  ): NormalizedWorkSourceSubmission {
    assertPayload(input, context);
    if (!this.isEligible(input, context)) throw new Error("GITLAB_ISSUE_NOT_ELIGIBLE");
    const identity = gitLabIssueSourceIdentity(input, context);
    const attrs = input.object_attributes;
    const sourceDescription = attrs.description?.trim() ?? "";
    if (sourceDescription.length > 20_000) throw new Error("GITLAB_ISSUE_DESCRIPTION_TOO_LONG");
    return {
      idempotencyKey: `gitlab-issue:${identity.sourceScope}:${identity.sourceRef}`,
      title: attrs.title.trim(),
      description: sourceDescription || `GitLab Issue #${attrs.iid} has no description provided.`,
      ...(context.mapping.priority === undefined ? {} : { priority: context.mapping.priority }),
      expertId: context.mapping.expertId,
      ...(context.mapping.deploymentId ? { deploymentId: context.mapping.deploymentId } : {}),
      ...(context.mapping.repositoryId ? { repositoryId: context.mapping.repositoryId } : {}),
      ...(context.mapping.workspaceMutationAuthorization === undefined
        ? {}
        : { workspaceMutationAuthorization: context.mapping.workspaceMutationAuthorization }),
      identity,
      observation: {
        state: "active",
        detail: `GitLab Issue ${attrs.iid} is open and eligible for SkillHub execution.`,
        fingerprint: observationFingerprint(input, identity),
      },
    };
  }

  normalizeSignal(
    work: WorkItemRecord,
    input: GitLabIssueAdapterInput,
    context: GitLabIssueAdapterContext,
    _now: number,
  ): NormalizedWorkSourceSignal {
    assertPayload(input, context);
    const identity = gitLabIssueSourceIdentity(input, context);
    if (
      work.sourceType !== identity.sourceType ||
      work.sourceScope !== identity.sourceScope ||
      work.sourceRef !== identity.sourceRef
    ) {
      throw new Error("GITLAB_ISSUE_SOURCE_IDENTITY_MISMATCH");
    }
    const attrs = input.object_attributes;
    const triggerLabelPresent = labelsOf(input).includes(context.mapping.triggerLabel);
    const state = attrs.state === "closed" || !triggerLabelPresent ? "terminal" : "active";
    return {
      identity,
      state,
      detail: `GitLab Issue ${attrs.iid} ${attrs.state}${attrs.action ? ` (${attrs.action})` : ""}${triggerLabelPresent ? "" : `; trigger label ${context.mapping.triggerLabel} removed`}.`,
      fingerprint: observationFingerprint(input, identity),
    };
  }
}
