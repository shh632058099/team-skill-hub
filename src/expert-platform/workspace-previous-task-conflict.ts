export interface PreviousTaskModification {
  workItemId: string;
  workAttemptId: string;
  repositoryId: string;
  relativePath: string;
  mrUrls: readonly string[];
  restorable: boolean;
}

export interface PreviousTaskPathConflict {
  repositoryId: string;
  relativePath: string;
  previousWorkItemId: string;
  previousWorkAttemptId: string;
  previousMrUrls: string[];
  restorable: boolean;
  message: string;
}

/**
 * Detect when a subsequent WorkItem needs to modify a dirty path left behind by
 * a previous retained task (spec §5.1–5.2 & §8 P2-2).
 */
export function detectPreviousTaskConflicts(input: {
  requestedPaths: ReadonlyArray<{ repositoryId: string; relativePath: string }>;
  previousModifications: readonly PreviousTaskModification[];
}): PreviousTaskPathConflict[] {
  const conflicts: PreviousTaskPathConflict[] = [];
  for (const req of input.requestedPaths) {
    const matches = input.previousModifications.filter(
      (prev) =>
        prev.repositoryId === req.repositoryId &&
        (prev.relativePath === req.relativePath ||
          prev.relativePath.startsWith(`${req.relativePath}/`) ||
          req.relativePath.startsWith(`${prev.relativePath}/`)),
    );
    for (const match of matches) {
      conflicts.push({
        repositoryId: req.repositoryId,
        relativePath: req.relativePath,
        previousWorkItemId: match.workItemId,
        previousWorkAttemptId: match.workAttemptId,
        previousMrUrls: [...match.mrUrls],
        restorable: match.restorable,
        message: `Path ${req.repositoryId}:${req.relativePath} has retained changes from WorkItem ${match.workItemId}. Preview/restore the previous task or resolve the conflict before retrying.`,
      });
    }
  }
  return conflicts;
}
