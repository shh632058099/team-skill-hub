import type { WorkOrchestrationStore } from "./work-orchestration-store.js";
import type { WorkPublicationRecord, WorkPublicationStore } from "./work-publication-store.js";
import type { WorkChangeRequestRecord, WorkChangeRequestStore } from "./work-change-request-store.js";
import { assertChangeRequestResultMatchesRepository } from "./git-change-request-provider.js";
import type { DagDeferredExecution, WorkDagExecutionContext, WorkDagExecutorAdapter } from "./work-dag-engine.js";
import type { DagNodeResult } from "./work-dag-runtime.js";
import { canonicalResourceIdentity } from "./work-dag.js";
import { approvalRequirementFactKey } from "./work-dag-requirements.js";
import type { WorkspaceDeliveryBatchStore } from "./workspace-delivery-batch-store.js";

export interface WorkDagDeliveryTarget {
  resourceKey: string;
  repositoryId: string | null;
  subjectRevision: string | null;
}

function deliveryTarget(store: WorkOrchestrationStore, context: WorkDagExecutionContext): WorkDagDeliveryTarget {
  const resourceKey = context.node.resource ?? "workspace";
  const primaryResource = store.getDagContext(context.work.workItemId).primaryResource;
  const canonicalResource = canonicalResourceIdentity(resourceKey, primaryResource);
  const repositoryId = canonicalResource?.startsWith("repo:")
    ? canonicalResource.slice("repo:".length).trim() || null
    : context.work.repositoryId;
  return {
    resourceKey,
    repositoryId,
    subjectRevision: context.node.subject,
  };
}

export interface WorkDagDeliveryGateway {
  ensurePublication(
    workItemId: string,
    principalId: string,
    scope: string,
    now?: number,
    target?: WorkDagDeliveryTarget,
  ): WorkPublicationRecord;
  recordPreparedPublicationArtifact(
    workItemId: string,
    principalId: string,
    scope: string,
    publicationId: string,
    now?: number,
    target?: WorkDagDeliveryTarget,
  ): unknown;
  ensureChangeRequest(
    workItemId: string,
    principalId: string,
    scope: string,
    now?: number,
    target?: WorkDagDeliveryTarget,
  ): WorkChangeRequestRecord;
}
type PublicationReader = Pick<
  WorkPublicationStore,
  "listPublications" | "getPublication" | "getPublicationArtifact" | "transitionPublication"
>;
type ChangeRequestReader = Pick<WorkChangeRequestStore, "getByPublication">;

function currentPublication(
  publications: PublicationReader,
  workItemId: string,
  target: WorkDagDeliveryTarget,
): WorkPublicationRecord | null {
  return (
    publications
      .listPublications(workItemId)
      .filter(
        (item) =>
          item.sourceSubjectRevision === target.subjectRevision &&
          (target.repositoryId === null || item.repositoryId === target.repositoryId),
      )
      .at(-1) ?? null
  );
}
export function currentPushedPublicationForContext(
  store: WorkOrchestrationStore,
  publications: Pick<WorkPublicationStore, "listPublications">,
  context: WorkDagExecutionContext,
): WorkPublicationRecord | null {
  const currentWork = store.getWorkInternal(context.work.workItemId);
  if (
    context.dagRevision !== currentWork.currentDagRevision ||
    context.work.activeWorkAttemptId !== currentWork.activeWorkAttemptId
  ) {
    return null;
  }
  const currentAttempt = currentWork.activeWorkAttemptId
    ? store.getActiveAttempt(context.work.workItemId)
    : (store.listAttempts(context.work.workItemId).at(-1) ?? null);
  if (
    !currentAttempt ||
    (currentWork.activeWorkAttemptId && currentAttempt.workAttemptId !== currentWork.activeWorkAttemptId) ||
    (!currentWork.activeWorkAttemptId && currentAttempt.status !== "succeeded")
  ) {
    return null;
  }
  const target = deliveryTarget(store, context);
  if (!target.repositoryId || !target.subjectRevision) return null;
  const candidates = publications
    .listPublications(context.work.workItemId)
    .filter(
      (item) =>
        item.workItemId === context.work.workItemId &&
        item.workAttemptId === currentAttempt.workAttemptId &&
        item.repositoryId === target.repositoryId &&
        item.sourceSubjectRevision === target.subjectRevision &&
        item.state === "pushed" &&
        Boolean(item.commitSha) &&
        Boolean(item.executionSnapshot),
    );
  return candidates.length === 1 ? candidates[0]! : null;
}

export function currentChangeRequestForContext(
  store: WorkOrchestrationStore,
  publications: Pick<WorkPublicationStore, "listPublications">,
  requests: Pick<WorkChangeRequestStore, "getByPublication">,
  context: WorkDagExecutionContext,
  originOverride?: string,
): WorkChangeRequestRecord | null {
  const publication = currentPushedPublicationForContext(store, publications, context);
  if (!publication) return null;
  const currentWorkAttemptId = publication.workAttemptId;
  const request = requests.getByPublication(publication.publicationId);
  if (!request) return null;
  const snapshot = publication.executionSnapshot;
  const expectedRepositoryIdentity =
    publication.repositoryId + "@" + (publication.repositoryIdentityRevision ?? publication.publicationPolicyRevision);
  if (
    !snapshot ||
    !publication.commitSha ||
    request.workItemId !== publication.workItemId ||
    request.workAttemptId !== currentWorkAttemptId ||
    request.publicationId !== publication.publicationId ||
    request.ownerWorkerId !== publication.ownerWorkerId ||
    request.repositoryIdentity !== expectedRepositoryIdentity ||
    request.repositoryUrl !== snapshot.repositoryUrl ||
    request.headBranch !== publication.branchName ||
    request.headCommit.toLowerCase() !== publication.commitSha.toLowerCase() ||
    request.baseBranch !== snapshot.defaultBranch ||
    request.idempotencyKey !== "publication:" + publication.publicationId ||
    request.credentialGrantRef !== snapshot.credentialRef
  ) {
    throw new Error("CHANGE_REQUEST_ARTIFACT_IDENTITY_MISMATCH");
  }
  if (request.state === "created") {
    if (!request.provider || !request.externalId || !request.url) {
      throw new Error("CHANGE_REQUEST_ARTIFACT_IDENTITY_MISMATCH");
    }
    assertChangeRequestResultMatchesRepository(
      request.repositoryUrl,
      {
        provider: request.provider,
        externalId: request.externalId,
        url: request.url,
      },
      request.targetProvider ?? undefined,
      originOverride,
    );
  }
  return request;
}

class PublicationDagAdapter implements WorkDagExecutorAdapter {
  readonly kind = "publication" as const;

  constructor(
    private readonly store: WorkOrchestrationStore,
    private readonly publications: PublicationReader,
    private readonly gateway: WorkDagDeliveryGateway,
    private readonly deliveryBatches?: WorkspaceDeliveryBatchStore,
  ) {}

  correlationRef(context: WorkDagExecutionContext): string {
    const target = deliveryTarget(this.store, context);
    return [
      "publication-key",
      context.work.workItemId,
      context.node.capability,
      target.resourceKey,
      target.subjectRevision ?? "missing",
    ].join(":");
  }
  private allBatchMembersPrepared(workItemId: string, publication: WorkPublicationRecord): boolean {
    if (!this.deliveryBatches) return true;
    const batch = this.deliveryBatches.get(publication.workAttemptId);
    if (!batch) return true;
    if (batch.subjectRevision !== publication.sourceSubjectRevision) return false;
    const pubs = this.publications.listPublications(workItemId);
    return batch.members.every((member) => {
      const memberPub = pubs.find(
        (item) =>
          item.workAttemptId === batch.workAttemptId &&
          item.repositoryId === member.repositoryId &&
          item.sourceSubjectRevision === batch.subjectRevision,
      );
      return Boolean(
        memberPub &&
          memberPub.commitSha &&
          (memberPub.state === "prepared" ||
            memberPub.state === "approved" ||
            memberPub.state === "pushing" ||
            memberPub.state === "pushed"),
      );
    });
  }

  private maybeApprovePush(
    context: WorkDagExecutionContext,
    publication: WorkPublicationRecord,
    now: number,
  ): WorkPublicationRecord | DagNodeResult {
    if (publication.state !== "prepared") return publication;
    // Spec §4.2.1: Do not approve/start push for any member until ALL frozen batch members have been prepared and verified.
    if (!this.allBatchMembersPrepared(context.work.workItemId, publication)) {
      return publication;
    }
    const publicationApprovalKey = approvalRequirementFactKey("publish_work_branch", "publication_artifact");
    const publicationApprovalRequired = this.store
      .getEffectiveDagObligations(context.work.workItemId)
      .some(
        (obligation) =>
          obligation.satisfaction.kind === "fact" &&
          obligation.satisfaction.key === publicationApprovalKey &&
          obligation.satisfaction.equals === true,
      );
    if (!publicationApprovalRequired) {
      return this.publications.transitionPublication(publication.publicationId, "approved", {}, now);
    }
    if (!publication.commitSha) return publication;
    const subject = "publication:" + publication.publicationId + ":" + publication.commitSha;
    const approval = this.store
      .listApprovals(context.work.workItemId)
      .filter(
        (item) =>
          !item.stale &&
          item.approvalScope === "publish_work_branch" &&
          item.subjectType === "publication_artifact" &&
          item.subjectRevision === subject,
      )
      .at(-1);
    if (!approval) return publication;
    if (approval.decision === "rejected") {
      return { status: "failed", summary: "PUBLICATION_APPROVAL_REJECTED" };
    }
    return this.publications.transitionPublication(publication.publicationId, "approved", {}, now);
  }

  async execute(context: WorkDagExecutionContext): Promise<DagDeferredExecution | DagNodeResult> {
    if (context.node.capability !== "prepare" && context.node.capability !== "push") {
      return { status: "failed", summary: "PUBLICATION_CAPABILITY_UNSUPPORTED" };
    }
    const target = deliveryTarget(this.store, context);
    let publication =
      currentPublication(this.publications, context.work.workItemId, target) ??
      this.gateway.ensurePublication(
        context.work.workItemId,
        context.work.principalId,
        context.work.scope,
        Date.now(),
        target,
      );
    if (context.node.capability === "push") {
      const advanced = this.maybeApprovePush(context, publication, Date.now());
      if ("status" in advanced) return advanced;
      publication = advanced;
    }
    return {
      kind: "deferred",
      externalRef: context.execution.externalRef ?? this.correlationRef(context),
    };
  }

  async reconcile(context: WorkDagExecutionContext): Promise<DagNodeResult | null> {
    const target = deliveryTarget(this.store, context);
    let publication = currentPublication(this.publications, context.work.workItemId, target);
    if (!publication) return null;
    if (publication.state === "blocked" || publication.state === "failed" || publication.state === "cancelled") {
      return {
        status: "failed",
        summary: publication.lastErrorCode ?? "PUBLICATION_FAILED",
      };
    }

    if (context.node.capability === "prepare") {
      if (!["prepared", "approved", "pushing", "pushed"].includes(publication.state)) return null;
      const artifact = this.publications.getPublicationArtifact(publication.publicationId);
      if (!artifact) return null;
      if (
        publication.repositoryId !== target.repositoryId ||
        publication.sourceSubjectRevision !== target.subjectRevision ||
        artifact.publicationId !== publication.publicationId ||
        artifact.workItemId !== publication.workItemId ||
        artifact.workAttemptId !== publication.workAttemptId ||
        artifact.repositoryId !== publication.repositoryId ||
        artifact.sourceSubjectRevision !== publication.sourceSubjectRevision ||
        artifact.commitSha !== publication.commitSha ||
        artifact.treeSha !== publication.treeSha ||
        artifact.kind !== "git_commit" ||
        artifact.artifactId !== publication.artifactRef
      ) {
        return { status: "failed", summary: "PUBLICATION_ARTIFACT_IDENTITY_MISMATCH" };
      }
      this.gateway.recordPreparedPublicationArtifact(
        context.work.workItemId,
        context.work.principalId,
        context.work.scope,
        publication.publicationId,
        Date.now(),
        target,
      );
      return {
        status: "succeeded",
        summary: "Publication artifact prepared",
        facts: [{ key: "publication.prepared", value: true }],
        artifacts: [
          {
            artifactId: artifact.artifactId,
            type: "git_commit",
            ref: artifact.artifactId,
            subjectRevision: publication.sourceSubjectRevision,
            resourceIdentity: target.resourceKey,
          },
        ],
      };
    }

    if (context.node.capability !== "push") {
      return { status: "failed", summary: "PUBLICATION_CAPABILITY_UNSUPPORTED" };
    }
    const advanced = this.maybeApprovePush(context, publication, Date.now());
    if ("status" in advanced) return advanced;
    publication = advanced;
    if (publication.state !== "pushed" || !publication.commitSha || !publication.artifactRef) return null;
    const subject = "publication:" + publication.publicationId + ":" + publication.commitSha;
    const batch = this.deliveryBatches?.get(publication.workAttemptId) ?? null;
    // Spec §4.2.1: Fail closed if frozen batch exists and subjectRevision mismatches; require ALL members pushed.
    const allBatchPushed = !batch
      ? true
      : batch.subjectRevision === publication.sourceSubjectRevision &&
        batch.members.every((member) => {
          const pub = this.publications
            .listPublications(context.work.workItemId)
            .find(
              (item) =>
                item.workAttemptId === batch.workAttemptId &&
                item.repositoryId === member.repositoryId &&
                item.sourceSubjectRevision === batch.subjectRevision,
            );
          return Boolean(pub && pub.state === "pushed" && pub.commitSha);
        });
    return {
      status: "succeeded",
      summary: "Publication pushed",
      facts: allBatchPushed ? [{ key: "publication.succeeded", value: true }] : [],
      evidence: [
        {
          type: "publication",
          passed: true,
          subjectRevision: subject,
          verifierIdentity: "team-skill-hub-publication",
          artifactRef: publication.artifactRef,
          resourceIdentity: target.resourceKey,
        },
      ],
    };
  }
}

class ChangeRequestDagAdapter implements WorkDagExecutorAdapter {
  readonly kind = "change_request" as const;

  constructor(
    private readonly store: WorkOrchestrationStore,
    private readonly publications: PublicationReader,
    private readonly requests: ChangeRequestReader,
    private readonly gateway: WorkDagDeliveryGateway,
    private readonly originOverride?: string,
    private readonly deliveryBatches?: WorkspaceDeliveryBatchStore,
  ) {}

  correlationRef(context: WorkDagExecutionContext): string {
    const target = deliveryTarget(this.store, context);
    return [
      "change-request-key",
      context.work.workItemId,
      target.resourceKey,
      target.subjectRevision ?? "missing",
    ].join(":");
  }
  async execute(context: WorkDagExecutionContext): Promise<DagDeferredExecution | DagNodeResult> {
    if (context.node.capability !== "create") {
      return { status: "failed", summary: "CHANGE_REQUEST_CAPABILITY_UNSUPPORTED" };
    }
    const target = deliveryTarget(this.store, context);
    this.gateway.ensureChangeRequest(
      context.work.workItemId,
      context.work.principalId,
      context.work.scope,
      Date.now(),
      target,
    );
    return { kind: "deferred", externalRef: context.execution.externalRef ?? this.correlationRef(context) };
  }

  async reconcile(context: WorkDagExecutionContext): Promise<DagNodeResult | null> {
    const target = deliveryTarget(this.store, context);
    let request: WorkChangeRequestRecord | null;
    try {
      request = currentChangeRequestForContext(
        this.store,
        this.publications,
        this.requests,
        context,
        this.originOverride,
      );
    } catch (error) {
      return {
        status: "failed",
        summary: error instanceof Error ? error.message : "CHANGE_REQUEST_ARTIFACT_IDENTITY_MISMATCH",
      };
    }
    if (!request) return null;
    if (request.state === "blocked") {
      return { status: "failed", summary: request.lastErrorCode ?? "CHANGE_REQUEST_CREATE_FAILED" };
    }
    if (request.state !== "created") return null;
    const publication =
      this.publications
        .listPublications(context.work.workItemId)
        .find((item) => item.publicationId === request.publicationId) ?? null;
    if (!publication?.commitSha) return null;
    const facts: Array<{ key: string; value: boolean }> = [];
    if (this.deliveryBatches) {
      const batch = this.deliveryBatches.get(publication.workAttemptId);
      if (!batch) {
        facts.push({ key: "change_request.created", value: true });
      } else if (batch.subjectRevision === publication.sourceSubjectRevision) {
        const workPubs = this.publications.listPublications(context.work.workItemId);
        const allBatchCreated = batch.members.every((member) => {
          const memberPub = workPubs.find(
            (item) =>
              item.workAttemptId === batch.workAttemptId &&
              item.repositoryId === member.repositoryId &&
              item.sourceSubjectRevision === batch.subjectRevision,
          );
          if (!memberPub) return false;
          const memberCr = this.requests.getByPublication(memberPub.publicationId);
          return Boolean(memberCr && memberCr.state === "created" && memberCr.url);
        });
        if (allBatchCreated) {
          facts.push({ key: "change_request.created", value: true });
          const descSyncs = this.deliveryBatches.listDescriptionSyncs(batch.batchId);
          const allDescsSynced = batch.members.every(
            (member) => descSyncs.find((s) => s.repositoryId === member.repositoryId)?.status === "synced",
          );
          if (allDescsSynced) {
            facts.push({ key: "delivery.description_synced", value: true });
            const issueSync = this.deliveryBatches.getIssueSync(batch.batchId);
            if (issueSync && (issueSync.status === "synced" || issueSync.status === "exempt")) {
              facts.push({ key: "delivery.issue_synced", value: true });
            }
          }
        }
      }
      // If batch exists with mismatched subjectRevision: fail closed (emit NO change_request.created fact).
    } else {
      facts.push({ key: "change_request.created", value: true });
    }
    return {
      status: "succeeded",
      summary: request.url!,
      facts,
      artifacts: [
        {
          artifactId: "change-request:" + request.changeRequestId,
          type: "change_request",
          ref: request.url!,
          subjectRevision: publication.sourceSubjectRevision,
          resourceIdentity: target.resourceKey,
        },
      ],
    };
  }
}

export function createDeliveryDagAdapters(
  store: WorkOrchestrationStore,
  publications: PublicationReader | undefined,
  requests: ChangeRequestReader | undefined,
  gateway: WorkDagDeliveryGateway,
  originOverride?: string,
  deliveryBatches?: WorkspaceDeliveryBatchStore,
): WorkDagExecutorAdapter[] {
  const result: WorkDagExecutorAdapter[] = [];
  if (publications) result.push(new PublicationDagAdapter(store, publications, gateway, deliveryBatches));
  if (publications && requests) {
    result.push(new ChangeRequestDagAdapter(store, publications, requests, gateway, originOverride, deliveryBatches));
  }
  return result;
}
