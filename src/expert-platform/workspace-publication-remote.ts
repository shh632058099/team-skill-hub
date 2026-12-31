const VALID_REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

async function remoteMatchesAuthorizedUrl(input: {
  remoteName: string;
  authorizedUrl: string;
  run: (args: string[]) => Promise<{ code: number; stdout: string }>;
}): Promise<boolean> {
  for (const args of [
    ["remote", "get-url", "--all", input.remoteName],
    ["remote", "get-url", "--push", "--all", input.remoteName],
  ]) {
    const result = await input.run(args);
    const values = result.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    if (result.code !== 0 || values.length !== 1 || values[0] !== input.authorizedUrl) {
      return false;
    }
  }
  return true;
}

/** Check the effective Git URLs against an immutable authorized URL, not an agent-provided URL. */
export async function verifyPublicationRemote(input: {
  remoteName: string;
  authorizedUrl: string;
  run: (args: string[]) => Promise<{ code: number; stdout: string }>;
}): Promise<void> {
  if (!VALID_REMOTE_NAME_RE.test(input.remoteName)) throw new Error("PUBLICATION_NOT_ALLOWED");
  if (
    !input.authorizedUrl ||
    input.authorizedUrl.trim() !== input.authorizedUrl ||
    /[\r\n\0]/.test(input.authorizedUrl)
  )
    throw new Error("PUBLICATION_REPOSITORY_MISMATCH");
  if (!(await remoteMatchesAuthorizedUrl(input))) {
    throw new Error("PUBLICATION_REPOSITORY_MISMATCH");
  }
}

/**
 * Resolve and verify the push remote name.
 * - When `remoteName` is explicitly provided (and not `"auto"`), verifies that exact remote matches `authorizedUrl`.
 * - When `remoteName` is omitted, empty, or `"auto"`, enumerates `git remote` and requires a UNIQUE remote whose
 *   fetch URL and all push URLs match `authorizedUrl` (fail-close with `PUBLICATION_REPOSITORY_MISMATCH` on 0 or >1).
 */
export async function resolvePublicationRemote(input: {
  remoteName?: string;
  authorizedUrl: string;
  run: (args: string[]) => Promise<{ code: number; stdout: string }>;
}): Promise<string> {
  if (
    !input.authorizedUrl ||
    input.authorizedUrl.trim() !== input.authorizedUrl ||
    /[\r\n\0]/.test(input.authorizedUrl)
  ) {
    throw new Error("PUBLICATION_REPOSITORY_MISMATCH");
  }
  const requested = input.remoteName?.trim();
  if (requested && requested !== "auto") {
    await verifyPublicationRemote({
      remoteName: requested,
      authorizedUrl: input.authorizedUrl,
      run: input.run,
    });
    return requested;
  }
  const listRes = await input.run(["remote"]);
  if (listRes.code !== 0) throw new Error("PUBLICATION_REPOSITORY_MISMATCH");
  const candidates = listRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && VALID_REMOTE_NAME_RE.test(line));
  const matches: string[] = [];
  for (const candidate of candidates) {
    if (
      await remoteMatchesAuthorizedUrl({
        remoteName: candidate,
        authorizedUrl: input.authorizedUrl,
        run: input.run,
      })
    ) {
      matches.push(candidate);
    }
  }
  if (matches.length !== 1) {
    throw new Error("PUBLICATION_REPOSITORY_MISMATCH");
  }
  return matches[0]!;
}
