import {
  isDownstreamDeliveryRequirementText,
  type DownstreamReviewKind,
  type ReviewRequirementCatalogEntry,
} from "./work-dag-requirements.js";
import { extractJsonObject } from "./json-output-extractor.js";

export type AgentReviewDecision = "accepted" | "rework";

export interface AgentReviewFinding {
  severity: "critical" | "high" | "medium" | "low" | "info";
  category:
    | "requirement"
    | "correctness"
    | "regression"
    | "test"
    | "security"
    | "architecture"
    | "performance"
    | "delivery"
    | "other";
  file?: string;
  line?: number;
  description: string;
  evidence?: string;
  suggestion?: string;
}

export interface AgentReviewResult {
  decision: AgentReviewDecision;
  reason?: string;
  summary?: string;
  findings: AgentReviewFinding[];
  requirementCoverage: Array<{
    requirementId?: string;
    requirement: string;
    status: "passed" | "missing" | "partial" | "unknown" | "deferred";
    evidence?: string;
  }>;
}

export interface ParseAgentReviewOptions {
  requireRequirementCoverage?: boolean;
  downstreamRequirementTexts?: string[];
  downstreamKinds?: readonly DownstreamReviewKind[];
  requirementCatalog?: readonly ReviewRequirementCatalogEntry[];
  strictFeedback?: boolean;
}

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized && normalized.length <= max ? normalized : undefined;
}

function normalizeRequirementText(value: string): string {
  return value
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function parseAgentReviewResult(
  result: string | null,
  options: ParseAgentReviewOptions = {},
): AgentReviewResult {
  if (!result) throw new Error("AGENT_REVIEW_RESULT_INVALID");
  let parsed: unknown;
  try {
    parsed = extractJsonObject(result);
  } catch {
    throw new Error("AGENT_REVIEW_RESULT_INVALID");
  }
  return parseAgentReviewObject(parsed, options);
}

export function parseAgentReviewObject(parsed: unknown, options: ParseAgentReviewOptions = {}): AgentReviewResult {
  const failError = (detail: string): Error =>
    new Error(options.strictFeedback ? `AGENT_REVIEW_RESULT_INVALID: ${detail}` : "AGENT_REVIEW_RESULT_INVALID");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw failError("Expected a JSON object with decision, summary, findings, and requirementCoverage.");
  }
  const input = parsed as Record<string, unknown>;
  const allowed = new Set(["decision", "reason", "summary", "findings", "requirementCoverage"]);
  const unknownTopKeys = Object.keys(input).filter((key) => !allowed.has(key));
  if (unknownTopKeys.length > 0) {
    throw failError(
      `Unknown field(s): ${unknownTopKeys.join(", ")}. Allowed: decision, reason, summary, findings, requirementCoverage.`,
    );
  }
  if (input.decision !== "accepted" && input.decision !== "rework") {
    throw failError(`Invalid decision "${String(input.decision)}". Must be "accepted" or "rework".`);
  }
  const reason = boundedText(input.reason, 4_000);
  const summary = boundedText(input.summary, 4_000);
  if (input.reason !== undefined && !reason) throw failError("reason must be a non-empty string (<= 4000 chars).");
  if (input.summary !== undefined && !summary) throw failError("summary must be a non-empty string (<= 4000 chars).");
  const rawFindings = input.findings ?? [];
  if (!Array.isArray(rawFindings) || rawFindings.length > 50) throw failError("findings must be an array (<= 50 items).");
  const findings = rawFindings.map((raw, index): AgentReviewFinding => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw failError(`findings[${index}] must be an object.`);
    const item = raw as Record<string, unknown>;
    const keys = new Set(["severity", "category", "file", "line", "description", "evidence", "suggestion"]);
    const badKeys = Object.keys(item).filter((key) => !keys.has(key));
    if (badKeys.length > 0) throw failError(`findings[${index}] has unknown field(s): ${badKeys.join(", ")}.`);
    const description = boundedText(item.description, 2_000);
    if (
      !["critical", "high", "medium", "low", "info"].includes(String(item.severity)) ||
      ![
        "requirement",
        "correctness",
        "regression",
        "test",
        "security",
        "architecture",
        "performance",
        "delivery",
        "other",
      ].includes(String(item.category)) ||
      !description ||
      (item.file !== undefined && !boundedText(item.file, 500)) ||
      (item.line !== undefined && (!Number.isSafeInteger(item.line) || Number(item.line) < 1)) ||
      (item.evidence !== undefined && !boundedText(item.evidence, 2_000)) ||
      (item.suggestion !== undefined && !boundedText(item.suggestion, 2_000))
    )
      throw failError(`findings[${index}] has invalid severity, category, description, or optional metadata.`);
    return {
      severity: item.severity as AgentReviewFinding["severity"],
      category: item.category as AgentReviewFinding["category"],
      ...(boundedText(item.file, 500) ? { file: boundedText(item.file, 500)! } : {}),
      ...(item.line !== undefined ? { line: Number(item.line) } : {}),
      description,
      ...(boundedText(item.evidence, 2_000) ? { evidence: boundedText(item.evidence, 2_000)! } : {}),
      ...(boundedText(item.suggestion, 2_000) ? { suggestion: boundedText(item.suggestion, 2_000)! } : {}),
    };
  });
  const rawCoverage = input.requirementCoverage ?? [];
  if (!Array.isArray(rawCoverage) || rawCoverage.length > 100) {
    throw failError("requirementCoverage must be an array (<= 100 items).");
  }
  const downstreamRequirements = new Set((options.downstreamRequirementTexts ?? []).map(normalizeRequirementText));
  const catalogById = new Map((options.requirementCatalog ?? []).map((entry) => [entry.id, entry]));
  const requirementCoverage = rawCoverage.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw failError(`requirementCoverage[${index}] must be an object.`);
    }
    const item = raw as Record<string, unknown>;
    const allowedCoverageKeys = new Set(["requirementId", "requirement", "status", "evidence"]);
    const badKeys = Object.keys(item).filter((key) => !allowedCoverageKeys.has(key));
    if (badKeys.length > 0) {
      throw failError(`requirementCoverage[${index}] has unknown field(s): ${badKeys.join(", ")}.`);
    }
    const requirementId = boundedText(item.requirementId, 128);
    if (item.requirementId !== undefined && !requirementId) {
      throw failError(`requirementCoverage[${index}].requirementId must be a non-empty string.`);
    }
    const requirement = boundedText(item.requirement, 1_000);
    if (!requirement || !["passed", "missing", "partial", "unknown", "deferred"].includes(String(item.status))) {
      throw failError(
        `requirementCoverage[${index}] requires non-empty requirement and status in passed|missing|partial|unknown|deferred.`,
      );
    }
    if (item.evidence !== undefined && !boundedText(item.evidence, 2_000)) {
      throw failError(`requirementCoverage[${index}].evidence must be a non-empty string (<= 2000 chars).`);
    }

    let isDownstreamRequirement = false;
    if (requirementId && catalogById.size > 0) {
      const entry = catalogById.get(requirementId);
      if (!entry) {
        const legal = [...catalogById.values()].map((e) => `${e.id}(${e.scope})`).join(", ");
        throw failError(`Unknown requirementId "${requirementId}". Valid IDs: ${legal}.`);
      }
      if (entry.scope === "downstream") {
        isDownstreamRequirement = true;
      } else if (item.status === "deferred" && options.strictFeedback) {
        throw failError(
          `requirementId "${requirementId}" is in_scope and cannot be marked "deferred". Use passed, missing, partial, or unknown.`,
        );
      }
    } else {
      isDownstreamRequirement =
        downstreamRequirements.has(normalizeRequirementText(requirement)) ||
        (item.status === "deferred" &&
          Boolean(options.downstreamKinds?.length) &&
          isDownstreamDeliveryRequirementText(requirement, options.downstreamKinds!));
    }

    const status: AgentReviewResult["requirementCoverage"][number]["status"] = isDownstreamRequirement
      ? "deferred"
      : item.status === "deferred"
        ? "unknown"
        : (item.status as "passed" | "missing" | "partial" | "unknown");
    return {
      ...(requirementId ? { requirementId } : {}),
      requirement,
      status,
      ...(boundedText(item.evidence, 2_000) ? { evidence: boundedText(item.evidence, 2_000)! } : {}),
    };
  });
  const decision: AgentReviewDecision =
    input.decision === "accepted" &&
    (findings.some((finding) => finding.severity === "critical" || finding.severity === "high") ||
      requirementCoverage.some(
        (item) => item.status === "missing" || item.status === "partial" || item.status === "unknown",
      ))
      ? "rework"
      : input.decision;
  if (options.requireRequirementCoverage && (!summary || requirementCoverage.length === 0)) {
    throw failError("Shared Reviewer requires non-empty summary and at least one requirementCoverage entry.");
  }
  if (decision === "rework" && !reason && !summary && findings.length === 0) {
    throw failError("rework decision requires reason, summary, or findings.");
  }
  const details = [
    summary,
    reason,
    ...findings.map((finding) => {
      const location = finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ""}: ` : "";
      return (
        `[${finding.severity}/${finding.category}] ${location}${finding.description}` +
        (finding.evidence ? ` Evidence: ${finding.evidence}` : "") +
        (finding.suggestion ? ` Suggestion: ${finding.suggestion}` : "")
      );
    }),
    ...requirementCoverage.map(
      (item) => `Requirement ${item.status}: ${item.requirement}${item.evidence ? ` (${item.evidence})` : ""}`,
    ),
  ].filter(Boolean);
  const formattedReason = details.join("\n").slice(0, 4_000).trim();
  return {
    decision,
    ...(formattedReason ? { reason: formattedReason } : {}),
    ...(summary ? { summary } : {}),
    findings,
    requirementCoverage,
  };
}
