import path from "node:path";

/** Lexical validation only. Callers must also verify remote realpaths and repository boundaries. */
export function normalizeEditablePaths(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("INVALID_EDITABLE_PATH");
  const normalized = raw.map((entry) => {
    if (typeof entry !== "string" || !entry.trim() || /[\x00-\x1f\x7f]/.test(entry)) {
      throw new Error("INVALID_EDITABLE_PATH");
    }
    const value = entry.replaceAll("\\", "/");
    if (path.posix.isAbsolute(value) || /^[a-z]:/i.test(value) || value.split("/").includes("..")) {
      throw new Error("INVALID_EDITABLE_PATH");
    }
    return path.posix.normalize(value).replace(/\/$/, "") || ".";
  });
  return [...new Set(normalized)].sort();
}

/** Lexical precheck only; resolved physical paths and repository identities must also be authorized. */
export function narrowEditablePaths(configured: unknown, requested: unknown | undefined): string[] {
  const allowed = normalizeEditablePaths(configured);
  if (requested === undefined) return allowed;
  const narrowed = normalizeEditablePaths(requested);
  if (narrowed.some((candidate) => !allowed.some((prefix) =>
    prefix === "." || candidate === prefix || candidate.startsWith(prefix + "/"),
  ))) throw new Error("EDITABLE_PATH_SCOPE_EXCEEDED");
  return narrowed;
}

export function isEditableRepositoryPath(candidate: string, allowed: readonly string[]): boolean {
  if (!candidate || candidate.includes("\0") || candidate.includes("\\") || path.posix.isAbsolute(candidate)) return false;
  if (candidate.split("/").some((part) => !part || part === "." || part === "..")) return false;
  return allowed.some((prefix) => prefix === "." || candidate === prefix || candidate.startsWith(prefix + "/"));
}
