import { expect, test } from "bun:test";

import { type Brand, Schema } from "effect";

import { Plan, type Snapshot, type plan } from "../src/preview-plan/index.ts";

type Has<T extends string, Value extends Brand.Brand<T>> = Value;
export type PlannerArchitecture = [
  Has<"GitRef", NonNullable<Parameters<typeof plan>[0]>>,
  Has<"Revision", Snapshot["revision"]>,
  Has<"Revision", Plan["head"]>,
  Has<"ServiceRoot", Plan["services"][number]["root"]>,
  Has<"RepositoryPath", NonNullable<Plan["services"][number]["reason"]>>,
  Has<"UnmatchedCount", Plan["unmatched"]>,
  Has<"RepositoryPath", Parameters<Snapshot["files"]["get"]>[0]>,
  Has<
    "EntryIdentity",
    NonNullable<ReturnType<Snapshot["files"]["get"]>>["entryIdentity"]
  >,
];
test("planner values round-trip without brand metadata and reject invalid paths and counts", () => {
  const value: typeof Plan.Encoded = {
    advisory: true,
    head: "a".repeat(40),
    base: null,
    unmatched: 0,
    services: [
      {
        root: ".",
        reason: "app/index.html",
        kind: "static",
        action: "preview",
      },
    ],
  };
  const decode = Schema.decodeUnknownSync(Plan);
  expect(Schema.encodeSync(Plan)(decode(value))).toEqual(value);
  expect(() => decode({ ...value, unmatched: -1 })).toThrow();
  expect(() =>
    decode({
      ...value,
      services: [{ ...value.services[0], root: "../escape" }],
    }),
  ).toThrow();
});
