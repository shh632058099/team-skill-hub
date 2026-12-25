import type { WorkOrchestrationStore } from "./work-orchestration-store.js";
import type { WorkPublicationRecord, WorkPublicationStore } from "./work-publication-store.js";
import type { WorkChangeRequestRecord, WorkChangeRequestStore } from "./work-change-request-store.js";
import type { GitLabMergeRequestStatus, GitLabPipelineStatus } from "./git-change-request-provider.js";
import { currentChangeRequestForContext, currentPushedPublicationForContext } from "./work-dag-delivery-adapters.js";
import type { DagDeferredExecution, WorkDagExecutionContext, WorkDagExecutorAdapter } from "./work-dag-engine.js";
import type { DagNodeResult } from "./work-dag-runtime.js";
import { dagWaitConditionForNode } from "./work-dag.js";

type PublicationReader = Pick<WorkPublicationStore, "listPublications">;
type ChangeRequestReader = Pick<WorkChangeRequestStore, "getByPublication">;

interface ApprovalTarget {
  subjectType: "workspace_revision" | "publication_artifact";
  subjectRevision: string;
}

class ApprovalDagAdapter implements WorkDagExecutorAdapter {
  readonly kind = "approval" as const;

  constructor(
    private readonly store: WorkOrchestrationStore,
    private readonly publications?: PublicationReader,
  ) {}

  private target(context: WorkDagExecutionContext): ApprovalTarget | null {
    const work = this.store.getWorkInternal(context.work.workItemId);
    if (!work.currentSubjectRevision) return null;

    if (context.node.capability === "work_completion") {
      return {
        subjectType: "workspace_revision",
        subjectRevision: work.currentSubjectRevision,
      };
    }

    if (context.node.capability === "publish_work_branch") {
      const publication = this.publications
        ?.listPublications(work.workItemId)
        .filter(
          (item) =>
            item.sourceSubjectRevision === work.currentSubjectRevision &&
            ["prepared", "approved", "pushing", "pushed"].includes(item.state) &&
            Boolean(item.commitSha),
        )
        .at(-1);
      if (!publication?.commitSha) return null;
      return {
        subjectType: "publication_artifact",
        subjectRevision: "publication:" + publication.publicationId + ":" + publication.commitSha,
      };
    }

    return null;
  }

  correlationRef(context: WorkDagExecutionContext): string {
    const target = this.target(context);
    return ["approval", context.work.workItemId, context.node.capability, target?.subjectRevision ?? "missing"].join(
      ":",
    );
  }

  async execute(context: WorkDagExecutionContext): Promise<DagDeferredExecution> {
    const target = this.target(context);
    if (!target) {
      throw new Error(
        context.node.capability === "publish_work_branch" ? "PUBLICATION_ARTIFACT_NOT_READY" : "WORK_SUBJECT_REQUIRED",
      );
    }
    return {
      kind: "deferred",
      externalRef: context.execution.externalRef ?? this.correlationRef(context),
    };
  }

  async reconcile(context: WorkDagExecutionContext): Promise<DagNodeResult | null> {
    const target = this.target(context);
    if (!target) return null;
    const approval = this.store
      .listApprovals(context.work.workItemId)
      .filter(
        (item) =>
          !item.stale &&
          item.approvalScope === context.node.capability &&
          item.subjectType === target.subjectType &&
          item.subjectRevision === target.subjectRevision,
      )
      .at(-1);
    if (!approval) return null;
    return approval.decision === "approved"
      ? {
          status: "succeeded",
          summary: "Approval granted",
          facts: [{ key: "approval." + context.node.capability, value: true }],
        }
      : {
          status: "failed",
          summary: "APPROVAL_REJECTED",
          facts: [{ key: "approval." + context.node.capability, value: false }],
        };
  }
}

const CHANGE_REQUEST_MERGE_POLL_INTERVAL_MS = 30_000;

class WaitDagAdapter implements WorkDagExecutorAdapter {
  readonly kind = "wait" as const;
  private readonly lastChangeRequestPollAt = new Map<string, number>();
  private readonly lastPipelinePollAt = new Map<string, number>();

  constructor(
    private readonly store: WorkOrchestrationStore,
    private readonly publications?: PublicationReader,
    private readonly requests?: ChangeRequestReader,
    private readonly readChangeRequestStatus?: (record: WorkChangeRequestRecord) => Promise<GitLabMergeRequestStatus>,
    private readonly readPipelineStatus?: (publication: WorkPublicationRecord) => Promise<GitLabPipelineStatus | null>,
    private readonly gitLabOriginOverride?: string,
  ) {}

  correlationRef(context: WorkDagExecutionContext): string {
    if (context.node.resource?.startsWith("source-event:")) return context.node.resource;
    return "dag-wait:" + context.execution.idempotencyKey;
  }

  async execute(context: WorkDagExecutionContext): Promise<DagDeferredExecution> {
    const now = Date.now();
    const correlation = context.execution.externalRef ?? this.correlationRef(context);
    this.store.ensureDagWait(
      context.execution.nodeExecutionId,
      context.node.capability,
      correlation,
      context.node.timeoutMs ? now + context.node.timeoutMs : null,
      now,
      dagWaitConditionForNode(context.node),
    );
    return { kind: "deferred", externalRef: correlation };
  }

  private conditionResult(
    context: WorkDagExecutionContext,
    condition: NonNullable<WorkDagExecutionContext["node"]["waitCondition"]>,
  ): Record<string, unknown> | null {
    const work = this.store.getWorkInternal(context.work.workItemId);
    if (condition.kind === "source_state") {
      if (!work.sourceType || !work.sourceScope || !work.sourceRef) return null;
      const observation = this.store
        .listSourceObservations(work.workItemId)
        .filter(
          (item) =>
            item.sourceType === work.sourceType &&
            item.sourceScope === work.sourceScope &&
            item.sourceRef === work.sourceRef,
        )
        .at(-1);
      return observation?.state === condition.state
        ? { kind: "source_state", observationId: observation.observationId, state: observation.state }
        : null;
    }
    if (condition.kind === "node_succeeded") {
      if (work.currentDagRevision !== context.dagRevision) return null;
      const revision = this.store.getDagRevision(work.workItemId, work.currentDagRevision);
      if (!revision.graph.nodes.some((node) => node.id === condition.nodeId)) return null;
      const execution = this.store
        .listDagExecutions(work.workItemId)
        .filter((item) => item.nodeId === condition.nodeId && item.createdDagRevision === work.currentDagRevision)
        .sort((a, b) => b.generation - a.generation)[0];
      return execution?.state === "succeeded"
        ? { kind: "node_succeeded", nodeExecutionId: execution.nodeExecutionId, nodeId: condition.nodeId }
        : null;
    }
    if (condition.kind === "environment_mutation_finished") {
      if (work.currentDagRevision !== context.dagRevision || !context.node.resource) return null;
      const revision = this.store.getDagRevision(work.workItemId, work.currentDagRevision);
      const target = revision.graph.nodes.find((node) => node.id === condition.nodeId);
      if (
        !target ||
        target.kind !== "agent" ||
        !target.mutates ||
        target.resource !== context.node.resource ||
        target.subject !== context.node.subject
      ) {
        return null;
      }
      const execution = this.store
        .listDagExecutions(work.workItemId)
        .filter((item) => item.nodeId === condition.nodeId && item.createdDagRevision === work.currentDagRevision)
        .sort((a, b) => b.generation - a.generation)[0];
      if (!execution?.startEnvironment || execution.startedAt === null) return null;
      const attempt = this.store.getActiveAttempt(work.workItemId) ?? this.store.listAttempts(work.workItemId).at(-1);
      if (!attempt || (attempt.status !== "active" && attempt.status !== "succeeded")) return null;
      if (
        (work.activeWorkAttemptId && attempt.workAttemptId !== work.activeWorkAttemptId) ||
        execution.createdAt < attempt.startedAt ||
        execution.startedAt < attempt.startedAt
      ) {
        return null;
      }
      const workspace = this.store.getWorkspaceForResource(attempt.workAttemptId, context.node.resource);
      if (!workspace || workspace.workItemId !== work.workItemId || workspace.resourceKey !== target.resource)
        return null;
      const baselineRevision = execution.startEnvironment.revision;
      if (
        !execution.startEnvironment.identity.startsWith(
          `workspace:${workspace.workspaceKey}|rev:${baselineRevision}|image:`,
        )
      ) {
        return null;
      }
      if (
        workspace.environmentFailureRevision !== null &&
        workspace.environmentFailureCode &&
        workspace.environmentFailureAt !== null &&
        workspace.environmentFailureAt >= execution.startedAt &&
        workspace.environmentFailureRevision >= baselineRevision
      ) {
        return {
          kind: "environment_mutation_finished",
          nodeId: condition.nodeId,
          nodeExecutionId: execution.nodeExecutionId,
          environmentRevision: workspace.environmentFailureRevision,
          outcome: "failed",
          errorCode: workspace.environmentFailureCode,
        };
      }
      return workspace.environmentRevision > baselineRevision &&
        workspace.environmentUpdatedAt !== null &&
        workspace.environmentUpdatedAt >= execution.startedAt
        ? {
            kind: "environment_mutation_finished",
            nodeId: condition.nodeId,
            nodeExecutionId: execution.nodeExecutionId,
            environmentRevision: workspace.environmentRevision,
            outcome: "succeeded",
          }
        : null;
    }
    if (condition.kind === "approval_recorded") {
      if (!work.currentSubjectRevision) return null;
      let subjectType: "workspace_revision" | "publication_artifact" = "workspace_revision";
      let subjectRevision = work.currentSubjectRevision;
      if (condition.approvalScope === "publish_work_branch") {
        const publication = this.publications
          ?.listPublications(work.workItemId)
          .filter(
            (item) =>
              item.sourceSubjectRevision === work.currentSubjectRevision &&
              ["prepared", "approved", "pushing", "pushed"].includes(item.state) &&
              Boolean(item.commitSha),
          )
          .at(-1);
        if (!publication?.commitSha) return null;
        subjectType = "publication_artifact";
        subjectRevision = "publication:" + publication.publicationId + ":" + publication.commitSha;
      }
      const approval = this.store
        .listApprovals(work.workItemId)
        .filter(
          (item) =>
            !item.stale &&
            item.approvalScope === condition.approvalScope &&
            item.subjectType === subjectType &&
            item.subjectRevision === subjectRevision,
        )
        .at(-1);
      return approval
        ? { kind: "approval_recorded", approvalId: approval.approvalId, decision: approval.decision }
        : null;
    }
    return null;
  }

  async reconcile(context: WorkDagExecutionContext): Promise<DagNodeResult | null> {
    let wait = this.store.getDagWaitByExecution(context.execution.nodeExecutionId);
    if (!wait) return null;
    const now = Date.now();
    if (wait.state === "waiting" && wait.expiresAt !== null && wait.expiresAt <= now) {
      wait = this.store.expireDagWait(wait.waitId, now);
    }
    if (wait.state === "waiting" && wait.condition?.kind === "change_request_merged") {
      if (this.publications && this.requests && this.readChangeRequestStatus) {
        let request: WorkChangeRequestRecord | null = null;
        try {
          request = currentChangeRequestForContext(
            this.store,
            this.publications,
            this.requests,
            context,
            this.gitLabOriginOverride,
          );
        } catch {
          request = null;
        }
        if (request?.state === "created" && request.provider === "gitlab") {
          const lastPollAt = this.lastChangeRequestPollAt.get(wait.waitId);
          if (lastPollAt === undefined || now - lastPollAt >= CHANGE_REQUEST_MERGE_POLL_INTERVAL_MS) {
            this.lastChangeRequestPollAt.set(wait.waitId, now);
            try {
              const status = await this.readChangeRequestStatus(request);
              if (
                status.state === "merged" &&
                status.mergedAt !== null &&
                Number.isFinite(Date.parse(status.mergedAt))
              ) {
                wait = this.store.resolveDagWaitCondition(
                  wait.waitId,
                  {
                    kind: "change_request_merged",
                    changeRequestId: request.changeRequestId,
                    externalId: request.externalId,
                    mergedAt: status.mergedAt,
                  },
                  now,
                );
              }
            } catch {
              // Provider errors are observations, not success or an automatic retry signal.
            }
          }
        }
      }
    }
    if (wait.state === "waiting" && wait.condition?.kind === "pipeline_succeeded") {
      if (this.publications && this.readPipelineStatus) {
        let publication = null;
        try {
          publication = currentPushedPublicationForContext(this.store, this.publications, context);
        } catch {
          publication = null;
        }
        if (publication?.commitSha && publication.executionSnapshot) {
          const lastPollAt = this.lastPipelinePollAt.get(wait.waitId);
          if (lastPollAt === undefined || now - lastPollAt >= CHANGE_REQUEST_MERGE_POLL_INTERVAL_MS) {
            this.lastPipelinePollAt.set(wait.waitId, now);
            try {
              const pipeline = await this.readPipelineStatus(publication);
              if (
                pipeline?.status === "success" &&
                Number.isSafeInteger(pipeline.id) &&
                pipeline.id > 0 &&
                pipeline.sha.toLowerCase() === publication.commitSha.toLowerCase() &&
                pipeline.ref === publication.branchName
              ) {
                wait = this.store.resolveDagWaitCondition(
                  wait.waitId,
                  {
                    kind: "pipeline_succeeded",
                    publicationId: publication.publicationId,
                    workAttemptId: publication.workAttemptId,
                    pipelineId: pipeline.id,
                    commitSha: publication.commitSha,
                    ref: publication.branchName,
                  },
                  now,
                );
              }
            } catch {
              // Provider errors stay unknown and are retried only by normal reconciliation.
            }
          }
        }
      }
    }
    if (
      wait.state === "waiting" &&
      wait.condition &&
      wait.condition.kind !== "external_callback" &&
      wait.condition.kind !== "change_request_merged" &&
      wait.condition.kind !== "pipeline_succeeded"
    ) {
      const result = this.conditionResult(context, wait.condition);
      if (result) wait = this.store.resolveDagWaitCondition(wait.waitId, result, now);
    }
    if (wait.state !== "waiting") {
      this.lastChangeRequestPollAt.delete(wait.waitId);
      this.lastPipelinePollAt.delete(wait.waitId);
    }
    if (wait.state === "waiting") return null;
    if (wait.state === "signaled") {
      const payload = wait.signalPayload as { decision?: string } | null;
      if (wait.condition?.kind === "approval_recorded" && payload?.decision === "rejected") {
        return { status: "failed", summary: "APPROVAL_REJECTED" };
      }
      const environmentProof =
        wait.condition?.kind === "environment_mutation_finished"
          ? (wait.signalPayload as {
              outcome?: string;
              environmentRevision?: number;
              nodeExecutionId?: string;
              errorCode?: string;
            } | null)
          : null;
      if (environmentProof?.outcome === "failed") {
        return { status: "failed", summary: environmentProof.errorCode ?? "ENVIRONMENT_MUTATION_FAILED" };
      }
      const changeRequestProof =
        wait.condition?.kind === "change_request_merged"
          ? (wait.signalPayload as { changeRequestId?: string; externalId?: string; mergedAt?: string } | null)
          : null;
      const pipelineProof =
        wait.condition?.kind === "pipeline_succeeded"
          ? (wait.signalPayload as {
              publicationId?: string;
              workAttemptId?: string;
              pipelineId?: number;
              commitSha?: string;
              ref?: string;
            } | null)
          : null;
      return {
        status: "succeeded",
        summary:
          wait.condition?.kind === "change_request_merged"
            ? "GitLab Merge Request merged"
            : wait.condition?.kind === "pipeline_succeeded"
              ? "GitLab pipeline succeeded"
              : wait.condition?.kind === "environment_mutation_finished"
                ? "Workspace environment mutation finished"
                : "Wait condition satisfied",
        facts: [
          { key: "wait." + wait.capability, value: true },
          ...(changeRequestProof?.changeRequestId
            ? [{ key: "wait.change_request_id", value: changeRequestProof.changeRequestId }]
            : []),
          ...(changeRequestProof?.externalId
            ? [{ key: "wait.change_request_external_id", value: changeRequestProof.externalId }]
            : []),
          ...(changeRequestProof?.mergedAt
            ? [{ key: "wait.change_request_merged_at", value: changeRequestProof.mergedAt }]
            : []),
          ...(pipelineProof?.publicationId
            ? [{ key: "wait.pipeline_publication_id", value: pipelineProof.publicationId }]
            : []),
          ...(pipelineProof?.workAttemptId
            ? [{ key: "wait.pipeline_work_attempt_id", value: pipelineProof.workAttemptId }]
            : []),
          ...(pipelineProof?.pipelineId ? [{ key: "wait.pipeline_id", value: pipelineProof.pipelineId }] : []),
          ...(pipelineProof?.commitSha ? [{ key: "wait.pipeline_commit_sha", value: pipelineProof.commitSha }] : []),
          ...(pipelineProof?.ref ? [{ key: "wait.pipeline_ref", value: pipelineProof.ref }] : []),
          ...(environmentProof?.environmentRevision !== undefined
            ? [{ key: "wait.environment_revision", value: environmentProof.environmentRevision }]
            : []),
          ...(environmentProof?.nodeExecutionId
            ? [{ key: "wait.environment_node_execution_id", value: environmentProof.nodeExecutionId }]
            : []),
          ...(wait.signalDigest ? [{ key: "wait.signal_digest", value: wait.signalDigest }] : []),
        ],
      };
    }
    return {
      status: "failed",
      summary: wait.state === "expired" ? "WAIT_EXPIRED" : "WAIT_CANCELLED",
    };
  }
}

export function createControlDagAdapters(
  store: WorkOrchestrationStore,
  publications?: PublicationReader,
  requests?: ChangeRequestReader,
  readChangeRequestStatus?: (record: WorkChangeRequestRecord) => Promise<GitLabMergeRequestStatus>,
  readPipelineStatus?: (publication: WorkPublicationRecord) => Promise<GitLabPipelineStatus | null>,
  gitLabOriginOverride?: string,
): WorkDagExecutorAdapter[] {
  return [
    new ApprovalDagAdapter(store, publications),
    new WaitDagAdapter(store, publications, requests, readChangeRequestStatus, readPipelineStatus, gitLabOriginOverride),
  ];
}
