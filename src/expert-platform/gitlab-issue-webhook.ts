import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { GitLabIssueHookPayload } from "./gitlab-issue-types.js";
import type { GitLabIssueInbox } from "./gitlab-issue-inbox.js";
import { isEquivalentGitLabOrigin } from "./git-change-request-provider.js";

export interface GitLabIssueWebhookOptions {
  secret: string;
  instanceUrl: string;
}

function validPayload(value: unknown): value is GitLabIssueHookPayload {
  if (!value || typeof value !== "object") return false;
  const payload = value as Record<string, unknown>;
  const project = payload.project as Record<string, unknown> | undefined;
  const attrs = payload.object_attributes as Record<string, unknown> | undefined;
  return (
    payload.object_kind === "issue" &&
    !!project &&
    typeof project.web_url === "string" &&
    Number.isSafeInteger(project.id) &&
    Number(project.id) > 0 &&
    !!attrs &&
    Number.isSafeInteger(attrs.id) &&
    Number(attrs.id) > 0 &&
    Number.isSafeInteger(attrs.iid) &&
    Number(attrs.iid) > 0 &&
    Number.isSafeInteger(attrs.project_id) &&
    Number(attrs.project_id) === Number(project.id) &&
    typeof attrs.title === "string" &&
    typeof attrs.state === "string" &&
    typeof attrs.updated_at === "string" &&
    [attrs.labels, payload.labels].every(
      (labels) =>
        labels === undefined ||
        (Array.isArray(labels) && labels.every((label) => !!label && typeof label.title === "string")),
    )
  );
}

function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function registerGitLabIssueWebhookRoute(
  app: FastifyInstance,
  inbox: GitLabIssueInbox,
  options: GitLabIssueWebhookOptions,
): void {
  app.post<{ Body: unknown }>(
    "/api/integrations/gitlab/issues/webhook",
    { bodyLimit: 1024 * 1024 },
    async (request, reply) => {
      if (!options.secret) {
        reply.code(503);
        return { error: "GitLab Issue webhook is disabled" };
      }
      const provided = request.headers["x-gitlab-token"];
      if (!tokenMatches(typeof provided === "string" ? provided : undefined, options.secret)) {
        reply.code(401);
        return { error: "invalid webhook token" };
      }
      const eventName = request.headers["x-gitlab-event"];
      if (eventName !== "Issue Hook") {
        reply.code(202);
        return { accepted: true, ignored: true, reason: "unsupported_event" };
      }
      if (!validPayload(request.body)) {
        reply.code(400);
        return { error: "invalid GitLab Issue Hook payload" };
      }
      const payload = request.body;
      const attrs = payload.object_attributes;
      let projectUrl: URL;
      try {
        projectUrl = new URL(payload.project.web_url);
      } catch {
        reply.code(400);
        return { error: "invalid GitLab project URL" };
      }
      if (projectUrl.username || projectUrl.password) {
        reply.code(400);
        return { error: "invalid GitLab project URL" };
      }
      if (!isEquivalentGitLabOrigin(options.instanceUrl, payload.project.web_url)) {
        reply.code(403);
        return { error: "GitLab project origin does not match configured repository" };
      }
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify({
            instanceUrl: new URL(options.instanceUrl).origin.toLowerCase(),
            projectId: payload.project.id,
            issueId: attrs.id,
            action: attrs.action ?? null,
            updatedAt: attrs.updated_at,
            payload,
          }),
        )
        .digest("hex");
      const result = inbox.enqueue(
        {
          fingerprint,
          instanceUrl: new URL(options.instanceUrl).origin.toLowerCase(),
          projectId: payload.project.id,
          issueId: attrs.id,
          issueIid: attrs.iid,
          action: attrs.action ?? "unknown",
          updatedAt: attrs.updated_at,
          payload,
        },
        Date.now(),
      );
      reply.code(202);
      return { accepted: true, duplicate: !result.inserted };
    },
  );
}
