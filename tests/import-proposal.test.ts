import { expect, test } from "bun:test";

import { Effect } from "effect";

import { encodeImportProposal, hash } from "../src/hosts/import-site.ts";

const source = {
  repository: "aiconsultancy/laranja",
  root: "examples/welcome",
};

test("the exported proposal preserves the existing receipt digest", async () => {
  const proposal = await Effect.runPromise(encodeImportProposal(source));
  expect(hash(proposal)).toBe(
    "1c82224fd85cc1fe6b28fa25f0c782fe6c0db78d4e55d6a30a1b580fb133e7bd",
  );
});

test("repository aliases encode identically and site folder case is preserved", async () => {
  const proposals = await Effect.runPromise(
    Effect.all([
      encodeImportProposal(source),
      encodeImportProposal({
        ...source,
        repository: " https://GitHub.com/AICONSULTANCY/Laranja/ ",
      }),
      encodeImportProposal({ ...source, root: "examples/Welcome" }),
    ]),
  );
  const [canonical, alias, differentRoot] = proposals;
  expect(alias).toBe(canonical);
  expect(differentRoot).not.toBe(canonical);
});

test("an omitted folder encodes the repository root", async () => {
  const [omitted, dot] = await Effect.runPromise(
    Effect.all([
      encodeImportProposal({ repository: source.repository }),
      encodeImportProposal({ ...source, root: "." }),
    ]),
  );
  expect(omitted).toBe(dot);
});

test("proposal export rejects invalid repositories and unsupported folders", async () => {
  for (const [input, status] of [
    [
      { ...source, repository: "https://example.com/aiconsultancy/laranja" },
      400,
    ],
    [{ ...source, root: "examples/../site" }, 400],
    [{ ...source, root: "bad\ud800" }, 400],
    [{ ...source, root: "x".repeat(513) }, 400],
    [{ ...source, root: "a/b/c/d/e" }, 422],
    [{ ...source, root: "examples/node_modules/site" }, 422],
  ] as const) {
    const failure = await encodeImportProposal(input).pipe(
      Effect.flip,
      Effect.runPromise,
    );
    expect(failure).toMatchObject({ _tag: "ImportProblem", status });
  }
});
