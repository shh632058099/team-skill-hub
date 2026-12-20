import type {
  KnowledgeApplicabilityContext,
  KnowledgeDocument,
  KnowledgeMemoryScopeContext,
  KnowledgeMemoryScopeKind,
} from "./types.js";
import { auditKnowledgeLifecycle, evaluateKnowledgeApplicability, knowledgeMemoryScopeMatches } from "./knowledge.js";

export type KnowledgeIntegrityFindingKind =
  | "missing_supersedes_target"
  | "self_supersedes"
  | "supersedes_cycle"
  | "active_superseded_target"
  | "scope_mismatch"
  | "applicability_unknown"
  | "applicability_conflict"
  | "declared_conflict"
  | "missing_conflict_target"
  | "expired"
  | "review_overdue";

export interface KnowledgeIntegrityContext {
  applicabilityContext?: KnowledgeApplicabilityContext;
  memoryScopeContext?: KnowledgeMemoryScopeContext;
}

export interface KnowledgeIntegrityFinding {
  repositoryId: string;
  path: string;
  key: string;
  kind: KnowledgeIntegrityFindingKind;
  message: string;
  relatedPaths?: string[];
}

const MAX_FINDINGS = 1000;

function targetFor(document: KnowledgeDocument, reference: string, documents: readonly KnowledgeDocument[]) {
  return documents.find(
    (candidate) =>
      candidate.repositoryId === document.repositoryId &&
      (candidate.key === reference || candidate.relativePath === reference),
  );
}

function hasMemoryScopeIdentityContext(
  kind: KnowledgeMemoryScopeKind,
  context: KnowledgeMemoryScopeContext | undefined,
): boolean {
  if (!context) return false;
  const identities: Record<typeof kind, readonly string[] | undefined> = {
    repository: context.repositoryIds,
    project: context.projectIds,
    expert: context.expertIds,
    team: context.teamIds,
    work: context.workItemIds,
  };
  return identities[kind] !== undefined;
}

/** Deterministic, read-only diagnostics for learned Knowledge metadata. */
export function auditKnowledgeIntegrity(
  documents: readonly KnowledgeDocument[],
  context: KnowledgeIntegrityContext = {},
  now = new Date(),
): KnowledgeIntegrityFinding[] {
  const findings: KnowledgeIntegrityFinding[] = [];
  const add = (
    document: KnowledgeDocument,
    kind: KnowledgeIntegrityFindingKind,
    message: string,
    relatedPaths?: string[],
  ) => {
    findings.push({
      repositoryId: document.repositoryId,
      path: document.relativePath,
      key: document.key,
      kind,
      message,
      ...(relatedPaths?.length ? { relatedPaths: [...new Set(relatedPaths)].sort() } : {}),
    });
  };

  for (const document of documents) {
    const supersedes = document.metadata?.supersedes;
    if (supersedes) {
      if (supersedes === document.key || supersedes === document.relativePath) {
        add(document, "self_supersedes", "Knowledge cannot supersede itself.");
      } else {
        const target = targetFor(document, supersedes, documents);
        if (!target) {
          add(
            document,
            "missing_supersedes_target",
            `Supersedes target ${supersedes} was not found in the same repository.`,
          );
        } else if (target.metadata?.status === "active") {
          add(target, "active_superseded_target", `Active Knowledge is superseded by ${document.relativePath}.`, [
            document.relativePath,
          ]);
        }
      }
    }
    for (const conflict of document.metadata?.conflictsWith ?? []) {
      const target = targetFor(document, conflict, documents);
      if (target) {
        add(document, "declared_conflict", `Knowledge declares a conflict with ${target.relativePath}.`, [
          target.relativePath,
        ]);
      } else {
        add(
          document,
          "missing_conflict_target",
          `Declared conflict target ${conflict} was not found in the same repository.`,
        );
      }
    }
    if (
      document.metadata?.memoryScope &&
      hasMemoryScopeIdentityContext(document.metadata.memoryScope.kind, context.memoryScopeContext) &&
      !knowledgeMemoryScopeMatches(document.metadata.memoryScope, context.memoryScopeContext)
    ) {
      add(
        document,
        "scope_mismatch",
        `Memory scope ${document.metadata.memoryScope.kind}:${document.metadata.memoryScope.id} is not present in the authorized context.`,
      );
    }
    const applicability = evaluateKnowledgeApplicability(
      document.metadata?.applicability,
      context.applicabilityContext,
    );
    if (applicability === "unknown") {
      add(
        document,
        "applicability_unknown",
        "One or more constrained applicability fields are unavailable in the current context.",
      );
    } else if (applicability === "mismatch") {
      add(document, "applicability_conflict", "Knowledge applicability does not match the current context.");
    }
  }

  // Each document has at most one supersedes edge, so walking each chain is enough
  // to identify all members of a cycle without relying on object iteration order.
  const cycleMembers = new Set<string>();
  for (const start of documents) {
    const chain: KnowledgeDocument[] = [];
    const positions = new Map<string, number>();
    let current: KnowledgeDocument | undefined = start;
    while (current?.metadata?.supersedes) {
      const identity = current.key;
      const seenAt = positions.get(identity);
      if (seenAt !== undefined) {
        for (const member of chain.slice(seenAt)) cycleMembers.add(member.key);
        break;
      }
      positions.set(identity, chain.length);
      chain.push(current);
      const next = targetFor(current, current.metadata.supersedes, documents);
      if (!next || next.key === current.key) break;
      current = next;
    }
  }
  for (const document of documents) {
    if (cycleMembers.has(document.key))
      add(document, "supersedes_cycle", "Knowledge supersedes links contain a cycle.");
  }

  for (const issue of auditKnowledgeLifecycle([...documents], now)) {
    if (issue.kind === "expired" || issue.kind === "review-overdue") {
      const document = documents.find(
        (item) => item.repositoryId === issue.repositoryId && item.relativePath === issue.path,
      );
      if (document) add(document, issue.kind === "expired" ? "expired" : "review_overdue", issue.message);
    }
  }

  const severity = new Map<KnowledgeIntegrityFindingKind, number>([
    ["missing_supersedes_target", 0],
    ["self_supersedes", 1],
    ["supersedes_cycle", 2],
    ["active_superseded_target", 3],
    ["declared_conflict", 4],
    ["missing_conflict_target", 5],
    ["scope_mismatch", 6],
    ["applicability_conflict", 7],
    ["applicability_unknown", 8],
    ["expired", 9],
    ["review_overdue", 10],
  ]);
  return findings
    .sort(
      (a, b) =>
        severity.get(a.kind)! - severity.get(b.kind)! ||
        a.repositoryId.localeCompare(b.repositoryId) ||
        a.path.localeCompare(b.path) ||
        a.key.localeCompare(b.key),
    )
    .slice(0, MAX_FINDINGS);
}
