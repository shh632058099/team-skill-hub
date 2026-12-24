import { isDownstreamDeliveryRequirementText, type DownstreamReviewKind } from "./work-dag-requirements.js";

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
    requirement: string;
    status: "passed" | "missing" | "partial" | "unknown" | "deferred";
    evidence?: string;
  }>;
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
  options: {
    requireRequirementCoverage?: boolean;
    downstreamRequirementTexts?: string[];
    downstreamKinds?: readonly DownstreamReviewKind[];
  } = {},
): AgentReviewResult {
  if (!result) throw new Error("AGENT_REVIEW_RESULT_INVALID");
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    let fallbackParsed = false;
    const fencedBlocks = [...result.matchAll(/```([a-z0-9_-]*)\s*([\s\S]*?)```/gi)];
    const jsonBlocks = fencedBlocks.filter((match) => (match[1] ?? "").toLowerCase() === "json");
    const otherBlocks = fencedBlocks.filter((match) => (match[1] ?? "").toLowerCase() !== "json");
    for (const match of [...jsonBlocks, ...otherBlocks]) {
      const candidate = match[2]?.trim();
      if (!candidate) continue;
      try {
        parsed = JSON.parse(candidate);
        fallbackParsed = true;
        break;
      } catch {
        // Try the next fenced block before falling back to brace-window extraction.
      }
    }
    if (!fallbackParsed) {
      const start = result.indexOf("{");
      const end = result.lastIndexOf("}");
      if (start !== -1 && end > start) {
        try {
          parsed = JSON.parse(result.slice(start, end + 1));
          fallbackParsed = true;
        } catch {
          // Handled below by throwing AGENT_REVIEW_RESULT_INVALID.
        }
      }
    }
    if (!fallbackParsed) throw new Error("AGENT_REVIEW_RESULT_INVALID");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("AGENT_REVIEW_RESULT_INVALID");
  const input = parsed as Record<string, unknown>;
  const allowed = new Set(["decision", "reason", "summary", "findings", "requirementCoverage"]);
  if (Object.keys(input).some((key) => !allowed.has(key))) throw new Error("AGENT_REVIEW_RESULT_INVALID");
  if (input.decision !== "accepted" && input.decision !== "rework") throw new Error("AGENT_REVIEW_RESULT_INVALID");
  const reason = boundedText(input.reason, 4_000);
  const summary = boundedText(input.summary, 4_000);
  if (input.reason !== undefined && !reason) throw new Error("AGENT_REVIEW_RESULT_INVALID");
  if (input.summary !== undefined && !summary) throw new Error("AGENT_REVIEW_RESULT_INVALID");
  const rawFindings = input.findings ?? [];
  if (!Array.isArray(rawFindings) || rawFindings.length > 50) throw new Error("AGENT_REVIEW_RESULT_INVALID");
  const findings = rawFindings.map((raw): AgentReviewFinding => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("AGENT_REVIEW_RESULT_INVALID");
    const item = raw as Record<string, unknown>;
    const keys = new Set(["severity", "category", "file", "line", "description", "evidence", "suggestion"]);
    if (Object.keys(item).some((key) => !keys.has(key))) throw new Error("AGENT_REVIEW_RESULT_INVALID");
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
      throw new Error("AGENT_REVIEW_RESULT_INVALID");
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
  if (!Array.isArray(rawCoverage) || rawCoverage.length > 100) throw new Error("AGENT_REVIEW_RESULT_INVALID");
  const downstreamRequirements = new Set((options.downstreamRequirementTexts ?? []).map(normalizeRequirementText));
  const requirementCoverage = rawCoverage.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("AGENT_REVIEW_RESULT_INVALID");
    const item = raw as Record<string, unknown>;
    if (Object.keys(item).some((key) => !["requirement", "status", "evidence"].includes(key))) {
      throw new Error("AGENT_REVIEW_RESULT_INVALID");
    }
    const requirement = boundedText(item.requirement, 1_000);
    if (!requirement || !["passed", "missing", "partial", "unknown", "deferred"].includes(String(item.status))) {
      throw new Error("AGENT_REVIEW_RESULT_INVALID");
    }
    if (item.evidence !== undefined && !boundedText(item.evidence, 2_000))
      throw new Error("AGENT_REVIEW_RESULT_INVALID");
    const isDownstreamRequirement =
      downstreamRequirements.has(normalizeRequirementText(requirement)) ||
      (item.status === "deferred" &&
        Boolean(options.downstreamKinds?.length) &&
        isDownstreamDeliveryRequirementText(requirement, options.downstreamKinds!));
    const status: AgentReviewResult["requirementCoverage"][number]["status"] = isDownstreamRequirement
      ? "deferred"
      : item.status === "deferred"
        ? "unknown"
        : (item.status as "passed" | "missing" | "partial" | "unknown");
    return {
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
    throw new Error("AGENT_REVIEW_RESULT_INVALID");
  }
  if (decision === "rework" && !reason && !summary && findings.length === 0) {
    throw new Error("AGENT_REVIEW_RESULT_INVALID");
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
