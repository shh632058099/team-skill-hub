import { createHash, timingSafeEqual } from "node:crypto";
import { isEditableRepositoryPath } from "./workspace-editable-paths.js";
import type { RemoteCommandTransport } from "./remote-command-transport.js";

/** Capture index file bytes for recovery; caller must hold an exclusive workspace fence. */
export async function captureRawWorkspaceIndex(
  transport: RemoteCommandTransport,
  repositoryRoot: string,
  expectedDigest?: string,
): Promise<Buffer> {
  const result = await transport.exec({
    cwd: repositoryRoot,
    argv: ["bash", "-o", "pipefail", "-c", 'unset GIT_INDEX_FILE GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR && shared=$(git rev-parse --shared-index-path) && test -z "$shared" && p=$(git rev-parse --git-path index) && test ! -L "$p" && test -f "$p" && head -c 18000001 -- "$p" | base64 -w 0'],
    timeoutMs: 30000,
    maxStdoutBytes: 24_000_000,
    maxStderrBytes: 65_536,
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" },
  });
  const encoded = result.stdout;
  if (result.exitCode !== 0 || result.timedOut || result.cancelled || encoded.length > 24_000_000 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error("WORKSPACE_RAW_INDEX_CAPTURE_FAILED");
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length < 32 || bytes.length > 18_000_000 || bytes.subarray(0, 4).toString("ascii") !== "DIRC" || bytes.toString("base64") !== encoded)
    throw new Error("WORKSPACE_RAW_INDEX_CAPTURE_FAILED");
  const checksumValid = (["sha1", "sha256"] as const).some((algorithm) => {
    const length = algorithm === "sha1" ? 20 : 32;
    if (bytes.length < 12 + length) return false;
    const actual = createHash(algorithm).update(bytes.subarray(0, -length)).digest();
    return timingSafeEqual(actual, bytes.subarray(-length));
  });
  if (!checksumValid) throw new Error("WORKSPACE_RAW_INDEX_CAPTURE_FAILED");
  if (expectedDigest !== undefined && (!/^[a-f0-9]{64}$/i.test(expectedDigest) || createHash("sha256").update(bytes).digest("hex") !== expectedDigest.toLowerCase())) {
    throw new Error("WORKSPACE_BASELINE_INDEX_DRIFT");
  }
  return bytes;
}

/** Capture raw index listing through a text-only transport; caller must hold the workspace fence. */
export async function captureWorkspaceIndex(
  transport: RemoteCommandTransport,
  repositoryRoot: string,
): Promise<Buffer> {
  const result = await transport.exec({
    cwd: repositoryRoot,
    argv: ["bash", "-o", "pipefail", "-c", "git ls-files --stage -z | head -c 18000001 | base64 -w 0"],
    timeoutMs: 30000,
    maxStdoutBytes: 24_000_000,
    maxStderrBytes: 65_536,
    env: { GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" },
  });
  const encoded = result.stdout;
  if (
    result.exitCode !== 0 ||
    result.timedOut ||
    result.cancelled ||
    encoded.length > 24_000_000 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)
  )
    throw new Error("WORKSPACE_INDEX_CAPTURE_FAILED");
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64") !== encoded) throw new Error("WORKSPACE_INDEX_CAPTURE_FAILED");
  compareWorkspaceIndexes(bytes, bytes);
  return bytes;
}

/** Compare NUL-delimited Git stage listings captured while exclusively fenced. */
export function compareWorkspaceIndexes(before: Uint8Array, after: Uint8Array): string[] {
  const parse = (bytes: Uint8Array): Map<string, string> => {
    let raw: string;
    try {
      raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("INVALID_WORKSPACE_INDEX");
    }
    if (raw.length > 0 && !raw.endsWith("\0")) throw new Error("INVALID_WORKSPACE_INDEX");
    const entries = new Map<string, string>();
    for (const record of raw.split("\0").slice(0, -1)) {
      const match = /^(100644|100755|120000|160000) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t(.+)$/i.exec(record);
      if (!match || !isEditableRepositoryPath(match[3]!, ["."]) || entries.has(match[3]!))
        throw new Error("INVALID_WORKSPACE_INDEX");
      entries.set(match[3]!, `${match[1]} ${match[2]!.toLowerCase()}`);
    }
    return entries;
  };
  const oldEntries = parse(before),
    newEntries = parse(after);
  return [...new Set([...oldEntries.keys(), ...newEntries.keys()])]
    .filter((path) => oldEntries.get(path) !== newEntries.get(path))
    .sort();
}
