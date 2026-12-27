import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyPublicationRemote } from "../src/expert-platform/workspace-publication-remote.js";

test("authorized publication remote binds fetch and exactly one push URL", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    return { code: 0, stdout: "https://git.example/group/project.git\n" };
  };
  await verifyPublicationRemote({ remoteName: "local", authorizedUrl: "https://git.example/group/project.git", run });
  assert.deepEqual(calls, [
    ["remote", "get-url", "--all", "local"],
    ["remote", "get-url", "--push", "--all", "local"],
  ]);
});

test("publication remote rejects mismatches, multiple URLs, errors and unsafe names", async () => {
  const valid = "https://git.example/group/project.git";
  for (const output of ["https://other.example/group/project.git\n", `${valid}\n${valid}\n`, ""]) {
    await assert.rejects(
      () =>
        verifyPublicationRemote({
          remoteName: "local",
          authorizedUrl: valid,
          run: async () => ({ code: 0, stdout: output }),
        }),
      /PUBLICATION_REPOSITORY_MISMATCH/,
    );
  }
  await assert.rejects(
    () =>
      verifyPublicationRemote({
        remoteName: "--upload-pack=evil",
        authorizedUrl: valid,
        run: async () => ({ code: 0, stdout: valid }),
      }),
    /PUBLICATION_NOT_ALLOWED/,
  );
  await assert.rejects(
    () =>
      verifyPublicationRemote({
        remoteName: "local",
        authorizedUrl: valid,
        run: async () => ({ code: 1, stdout: "" }),
      }),
    /PUBLICATION_REPOSITORY_MISMATCH/,
  );
  let count = 0;
  await assert.rejects(
    () =>
      verifyPublicationRemote({
        remoteName: "local",
        authorizedUrl: valid,
        run: async () => ({ code: 0, stdout: ++count === 1 ? valid : "https://other.example/repo.git" }),
      }),
    /PUBLICATION_REPOSITORY_MISMATCH/,
  );
});
