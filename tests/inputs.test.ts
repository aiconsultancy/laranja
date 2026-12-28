import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";

import {
  CandidatePin,
  SourceAlias,
  EntryIdentity,
  planInputs,
  PlanError,
  RepositoryPath,
  Revision,
  type Snapshot,
} from "../src/preview-plan/index.ts";

const scope = { organizationId: "studio", projectId: "signup" };
const source = {
  scope,
  provider: "artifacts",
  connectionId: "studio",
  repositoryId: "web",
  ref: "refs/heads/signup",
} as const;
const pin = {
  source,
  scope,
  changeId: "C-24",
  version: 1,
  proposalDigest: "c".repeat(64),
  generation: 1,
  candidateId: "resume",
  contributor: "writer",
  specification: "Resume on sign-in",
  root: "apps/web",
  base: "a".repeat(40),
  revision: "b".repeat(40),
} satisfies typeof CandidatePin.Encoded;
const primary = {
  source,
  base: pin.base,
  revision: pin.revision,
  paths: [pin.root, "shared/styles"],
};
const common = {
  source: {
    ...source,
    provider: "github",
    repositoryId: "contracts",
    connectionId: "org",
  },
  base: "d".repeat(40),
  revision: "e".repeat(40),
  paths: ["api/schema.json"],
};
const registration = { pin, contributions: [primary, common] };
const blob = "100644 blob " + "1".repeat(40);
const script = "100755 blob " + "1".repeat(40);
const tree = (revision: string, files: Record<string, string>): Snapshot => ({
  revision: Revision.make(revision),
  files: new Map(
    Object.entries(files).map(([path, value]) => [
      RepositoryPath.make(path),
      {
        regular: value.startsWith("100"),
        entryIdentity: EntryIdentity.make(value),
      },
    ]),
  ),
});

type Read = Parameters<typeof planInputs>[1];
type Input = Parameters<Read>[0];
type Has<K extends string, V extends Brand.Brand<K>> = V;
export type Contract = [
  Has<"SourceRepositoryId", Input["source"]["repositoryId"]>,
  Has<"Revision", Input["base"]>,
  Has<"Revision", Input["revision"]>,
  Has<"ServiceRoot", Input["paths"][number]>,
];
const trees = (input: Input) => {
  const local = input.source.repositoryId === "web";
  const shared = { "api/schema.json": blob };
  return {
    source: input.source,
    base: tree(
      input.base,
      local
        ? {
            "apps/web/task": blob,
            "apps/web2/private": blob,
            "shared/styles/removed": blob,
            "bun.lock": blob,
          }
        : shared,
    ),
    head: tree(
      input.revision,
      local
        ? {
            "apps/web/task": script,
            "apps/web/index.html": blob,
            "apps/web2/private": script,
            "shared/style": script,
          }
        : shared,
    ),
  };
};
const read: Read = (input) => Effect.succeed(trees(input));

test("pin every scoped revision and preserve modes, deletions and unchanged shared inputs", async () => {
  const plan = await Effect.runPromise(planInputs(registration, read));
  expect(plan.advisory).toBe(true);
  expect(plan.changed).toBe(true);
  expect(Schema.encodeSync(CandidatePin)(plan.pin)).toEqual(pin);
  expect<unknown>(plan.contributions).toEqual([
    {
      ...primary,
      files: [
        { path: "apps/web/index.html", before: null, after: blob },
        { path: "apps/web/task", before: blob, after: script },
        { path: "bun.lock", before: blob, after: null },
        { path: "shared/styles/removed", before: blob, after: null },
      ],
    },
    {
      ...common,
      files: [{ path: "api/schema.json", before: blob, after: blob }],
    },
  ]);
  const reversed = {
    pin,
    contributions: [common, { ...primary, paths: primary.paths.toReversed() }],
  };
  expect(await Effect.runPromise(planInputs(reversed, read))).toEqual(plan);
});

test("reject malformed or ambiguous registrations before reading any tree", async () => {
  for (const invalid of [
    { ...registration, pin: { ...pin, source: null } },
    { ...registration, pin: { ...pin, source: { ...source, ref: "other" } } },
    {
      ...registration,
      pin: { ...pin, scope: { ...scope, projectId: "other" } },
    },
    { ...registration, extra: true },
    ...[
      [],
      [common],
      [primary, primary],
      [primary, { ...primary, source: { ...source, ref: "other" } }],
      [
        primary,
        {
          ...common,
          source: {
            ...common.source,
            scope: { ...scope, organizationId: "elsewhere" },
          },
        },
      ],
      [{ ...primary, paths: [".."] }],
      [{ ...primary, paths: ["shared"] }],
      [{ ...primary, paths: [pin.root, pin.root] }],
      [{ ...primary, base: common.base }],
      [{ ...primary, revision: common.revision }],
      [{ ...primary, revision: "main" }],
    ].map((contributions) => ({ pin, contributions })),
  ]) {
    const error = await Effect.runPromise(
      planInputs(invalid, () => Effect.die("unexpected read")).pipe(
        Effect.flip,
      ),
    );
    expect(["arguments", "mismatch"]).toContain(error.phase);
  }
});

test("a missing shared path or a different checkout cannot produce a partial plan", async () => {
  for (const patch of [
    { source: { ...common.source, connectionId: "another" } },
    { source: { ...common.source, repositoryId: "alias" } },
    { source: { ...common.source, ref: "refs/heads/new" } },
    { base: tree(pin.base, {}) },
    { head: tree(pin.revision, {}) },
    { base: tree(common.base, {}), head: tree(common.revision, {}) },
  ]) {
    const changed: Read = (input) =>
      input.source.repositoryId === "web"
        ? read(input)
        : Effect.succeed({
            ...trees(input),
            ...patch,
            source: patch.source
              ? Schema.decodeUnknownSync(SourceAlias)(patch.source)
              : input.source,
          });
    expect(
      (
        await Effect.runPromise(
          planInputs(registration, changed).pipe(Effect.flip),
        )
      ).phase,
    ).toBe("mismatch");
  }
  const refused = planInputs(registration, () =>
    Effect.fail(PlanError.make({ phase: "grant" })),
  );
  expect((await Effect.runPromise(refused.pipe(Effect.flip))).phase).toBe(
    "grant",
  );
});

test("selection ignores sibling edits and still pins a newer shared revision", async () => {
  const sibling: Read = (input) => {
    const rows = {
      "apps/web/file": blob,
      "apps/web2/task": blob,
      "shared/styles/a": blob,
      "api/schema.json": blob,
    };
    return Effect.succeed({
      source: input.source,
      base: tree(input.base, rows),
      head: tree(input.revision, { ...rows, "apps/web2/task": script }),
    });
  };
  const initial = await Effect.runPromise(planInputs(registration, sibling));
  const revision = "f".repeat(40);
  const updated = await Effect.runPromise(
    planInputs(
      { pin, contributions: [primary, { ...common, revision }] },
      sibling,
    ),
  );
  expect(initial.changed).toBe(false);
  expect(updated.changed).toBe(false);
  expect(updated.contributions.at(1)?.revision).toBe(Revision.make(revision));
  expect(updated).not.toEqual(initial);
});

test("the repository root exists even when both commits have empty trees", async () => {
  const plan = await Effect.runPromise(
    planInputs(
      {
        pin: { ...pin, root: "." },
        contributions: [{ ...primary, paths: ["."] }],
      },
      (input) =>
        Effect.succeed({
          source: input.source,
          base: tree(input.base, {}),
          head: tree(input.revision, {}),
        }),
    ),
  );
  expect(plan.changed).toBe(false);
  expect(plan.contributions).toHaveLength(1);
  expect(plan.contributions.at(0)?.files).toEqual([]);
});

test("bound distinct contributing repositories and paths before reading", async () => {
  const sources = Array.from({ length: 16 }, (_, i) => ({
    ...common,
    source: { ...common.source, repositoryId: "repo-" + String(i) },
  }));
  const paths = Array.from({ length: 64 }, (_, i) => "folder-" + String(i));
  for (const contributions of [
    [primary, ...sources],
    [{ ...primary, paths: [pin.root, ...paths] }],
  ]) {
    const failure = planInputs({ pin, contributions }, () =>
      Effect.die("unexpected read"),
    );
    expect((await Effect.runPromise(failure.pipe(Effect.flip))).phase).toBe(
      "arguments",
    );
  }
});

test("changes confined to a linked repository count without following the link", async () => {
  const link = "120000 blob " + "1".repeat(40);
  const dependency = "160000 commit " + "2".repeat(40);
  const plan = await Effect.runPromise(
    planInputs(registration, (input) => {
      const local = input.source.repositoryId === "web";
      const rows = local
        ? { "apps/web/a": blob, "shared/styles/a": blob }
        : { "api/schema.json": link };
      return Effect.succeed({
        source: input.source,
        base: tree(input.base, rows),
        head: tree(
          input.revision,
          local ? rows : { "api/schema.json": dependency },
        ),
      });
    }),
  );
  expect(plan.changed).toBe(true);
  expect(plan.contributions.at(1)?.files.at(0)).toMatchObject({
    before: link,
    after: dependency,
  });
});

test("accept 16 repositories with 64 distinct selected paths each", async () => {
  const paths = [
    pin.root,
    ...Array.from({ length: 63 }, (_, i) => "folder-" + String(i)),
  ];
  const rest = Array.from({ length: 15 }, (_, i) => ({
    ...common,
    paths,
    source: { ...common.source, repositoryId: "repo-" + String(i) },
  }));
  const rows = Object.fromEntries(paths.map((path) => [path + "/item", blob]));
  const plan = await Effect.runPromise(
    planInputs(
      { pin, contributions: [{ ...primary, paths }, ...rest] },
      (input) =>
        Effect.succeed({
          source: input.source,
          base: tree(input.base, rows),
          head: tree(input.revision, rows),
        }),
    ),
  );
  expect(plan.contributions).toHaveLength(16);
  for (const entry of plan.contributions) expect(entry.files).toHaveLength(64);
  expect(plan.changed).toBe(false);
});

test("whole tree sees the replacing link while a descendant selector records deletion", async () => {
  const link = "120000 blob " + "1".repeat(40);
  const replace: Read = (input) =>
    Effect.succeed({
      source: input.source,
      base: tree(input.base, { "shared/styles/a": blob }),
      head: tree(input.revision, { shared: link }),
    });
  const forRoot = (root: string) =>
    Effect.runPromise(
      planInputs(
        {
          pin: { ...pin, root },
          contributions: [{ ...primary, paths: [root] }],
        },
        replace,
      ),
    );
  const all = await forRoot(".");
  const child = await forRoot("shared/styles");
  const parent = await forRoot("shared");
  expect(all.changed).toBe(true);
  expect(parent).toMatchObject({ changed: true });
  expect(parent.contributions.at(0)?.files).toEqual(
    all.contributions.at(0)?.files,
  );
  const deleted = { path: "shared/styles/a", before: blob, after: null };
  expect<unknown>(all.contributions.at(0)?.files).toEqual([
    { path: "shared", before: null, after: link },
    deleted,
  ]);
  expect(child.changed).toBe(true);
  expect<unknown>(child.contributions.at(0)?.files).toEqual([deleted]);
});
