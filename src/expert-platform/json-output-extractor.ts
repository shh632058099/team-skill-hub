/**
 * Shared JSON object extractor for LLM outputs.
 *
 * Extraction order:
 * 1. Direct `JSON.parse(raw)`
 * 2. Fenced code blocks (` ```json ` prioritized, then other fences)
 * 3. First `{` to last `}` window
 *
 * Throws `SyntaxError` when no valid JSON object/value can be parsed.
 */
export function extractJsonObject(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    // Fall through to fenced block extraction.
  }

  const fencedBlocks = [...raw.matchAll(/```([a-z0-9_-]*)\s*([\s\S]*?)```/gi)];
  const jsonBlocks = fencedBlocks.filter((match) => (match[1] ?? "").toLowerCase() === "json");
  const otherBlocks = fencedBlocks.filter((match) => (match[1] ?? "").toLowerCase() !== "json");
  for (const match of [...jsonBlocks, ...otherBlocks]) {
    const candidate = match[2]?.trim();
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // Try next fenced block before brace-window extraction.
    }
  }

  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end > start) {
    return JSON.parse(raw.slice(start, end + 1));
  }

  throw new SyntaxError("JSON_OBJECT_NOT_FOUND");
}
