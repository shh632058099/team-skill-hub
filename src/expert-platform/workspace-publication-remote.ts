/** Check the effective Git URLs against an immutable authorized URL, not an agent-provided URL. */
export async function verifyPublicationRemote(input: {
  remoteName: string;
  authorizedUrl: string;
  run: (args: string[]) => Promise<{ code: number; stdout: string }>;
}): Promise<void> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(input.remoteName)) throw new Error("PUBLICATION_NOT_ALLOWED");
  if (
    !input.authorizedUrl ||
    input.authorizedUrl.trim() !== input.authorizedUrl ||
    /[\r\n\0]/.test(input.authorizedUrl)
  )
    throw new Error("PUBLICATION_REPOSITORY_MISMATCH");
  for (const args of [
    ["remote", "get-url", "--all", input.remoteName],
    ["remote", "get-url", "--push", "--all", input.remoteName],
  ]) {
    const result = await input.run(args);
    const values = result.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    if (result.code !== 0 || values.length !== 1 || values[0] !== input.authorizedUrl)
      throw new Error("PUBLICATION_REPOSITORY_MISMATCH");
  }
}
