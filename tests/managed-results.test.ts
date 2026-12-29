import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";

import {
  ManagedTestHost,
  ManagedTestResult,
  ManagedTestSetup,
  selectManagedTest,
} from "../src/hosts/managed-results.ts";
import { PlanError } from "../src/preview-plan/index.ts";
import {
  blob,
  common,
  pin,
  primary,
  registration,
  scope,
  script,
  source,
  tree,
} from "./inputs-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
type Receipt = typeof ManagedTestResult.Type;
type Pins = NonNullable<typeof ManagedTestSetup.Type.execution>;
export type Contract = [
  Has<"ManagedInstallationId", Receipt["key"]["installationId"]>,
  Has<"DiagnosticServiceId", Receipt["key"]["serviceId"]>,
  Has<"ManagedTestFingerprint", Receipt["key"]["fingerprint"]>,
  Has<"ManagedTestDurationMs", Receipt["durationMs"]>,
  Has<"ManagedCommandDigest", Pins["commandDigest"]>,
  Has<"ManagedToolchainDigest", Pins["toolchainDigest"]>,
  Has<"ManagedRunnerDigest", Pins["runnerDigest"]>,
  Has<"ManagedPolicyDigest", Pins["policyDigest"]>,
  Has<"ManagedTrustDigest", Pins["trustDigest"]>,
];
const image = "registry.example.org/web@sha256:" + "a".repeat(64);
const check = { command: "unit", report: "reports/unit.xml" };
const execution = {
  command: check.command,
  image,
  commandDigest: "1".repeat(64),
  toolchainDigest: "2".repeat(64),
  runnerDigest: "3".repeat(64),
  policyDigest: "4".repeat(64),
  trustDigest: "5".repeat(64),
};
const service = {
  kind: "package",
  root: pin.root,
  action: "preview",
  reason: null,
  setup: {
    framework: "vite",
    manager: "bun",
    build: "build",
    test: "test",
    defaultOutput: "dist",
    review: [],
  },
} as const;
const setup = {
  installationId: "first",
  serviceId: "site",
  registration,
  discovery: {
    advisory: true,
    base: pin.base,
    head: pin.revision,
    unmatched: 0,
    services: [service],
  },
  catalog: {
    root: pin.root,
    head: pin.revision,
    manager: "bun",
    images: [image],
    confirmedOutput: "dist",
    test: { required: true, approved: [check] },
    previewSmoke: { required: false, approved: [] },
    healthySeconds: 30,
  },
  execution,
} satisfies typeof ManagedTestSetup.Encoded;

const web = {
  "apps/web/package.json": blob,
  "apps/web/test.ts": blob,
  "apps/web/sibling.ts": script,
  "apps/other/task": blob,
  "shared/styles/base.css": blob,
  "bun.lock": blob,
};
const shared = { "api/schema.json": blob, "package-lock.json": blob };
type Host = typeof ManagedTestHost.Service;
function trees(
  files: Record<string, string> = web,
  dependency: Record<string, string> = shared,
  previous: Record<string, string> = web,
): Host["read"] {
  return (input) => {
    const local = input.paths.some((path) => path === pin.root);
    return Effect.succeed({
      source: input.source,
      base: tree(input.base, local ? previous : shared),
      head: tree(input.revision, local ? files : dependency),
    });
  };
}
const select = (
  current: unknown,
  lookupVerified: Host["lookupVerified"],
  read = trees(),
) =>
  selectManagedTest.pipe(
    Effect.provideService(
      ManagedTestHost,
      ManagedTestHost.of({
        current: Effect.succeed(current),
        lookupVerified,
        read,
      }),
    ),
  );
const miss: Host["lookupVerified"] = () => Effect.succeed(null);
const initial = Effect.gen(function* () {
  const planned = yield* select(setup, miss);
  if (planned.status !== "needed")
    return yield* Effect.die("expected a fresh test");
  return { key: planned.key, head: planned.head, durationMs: 234 };
});
const cached =
  (receipt: typeof ManagedTestResult.Encoded): Host["lookupVerified"] =>
  (key) =>
    Effect.succeed(
      key.fingerprint === receipt.key.fingerprint ? receipt : null,
    );

test("matching red and green results survive new PRs, heads and reordered committed inputs", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const origin = yield* initial;
      expect(String(origin.key.fingerprint)).toBe(
        "9db4758585dc922addd3b2a391361a22bc72d3084b89242d56d4b81b10b81359",
      );
      const head = "f".repeat(40);
      const base = "9".repeat(40);
      const branch = { ...source, ref: "refs/heads/another" };
      const next = {
        ...setup,
        catalog: { ...setup.catalog, head },
        discovery: { ...setup.discovery, head, base },
        registration: {
          pin: {
            ...pin,
            source: branch,
            base,
            revision: head,
            changeId: "C-90",
            candidateId: "replacement",
          },
          contributions: [
            { ...common, revision: "6".repeat(40) },
            {
              ...primary,
              source: branch,
              base,
              revision: head,
              paths: primary.paths.toReversed(),
            },
          ],
        },
      };
      const reordered = Object.fromEntries(
        Object.entries({ ...web, "apps/other/task": script }).reverse(),
      );
      for (const result of ["passed", "failed"] as const) {
        const receipt = { ...origin, result };
        const selection = yield* select(
          next,
          (key, current) => {
            expect(String(current.revision)).toBe(head);
            expect(String(current.changeId)).toBe("C-90");
            return cached(receipt)(key, current);
          },
          trees(reordered),
        );
        expect(selection).toMatchObject({
          advisory: true,
          status: "reused",
          required: true,
          result,
          origin: receipt,
        });
        if (selection.status !== "reused")
          return yield* Effect.die("expected reuse");
        expect(String(selection.head)).toBe(head);
        expect(selection.origin.head).not.toBe(selection.head);
        expect(
          yield* Schema.encodeEffect(ManagedTestResult)(selection.origin),
        ).toEqual(receipt);
      }
      const decoded = yield* Schema.decodeEffect(ManagedTestSetup)(setup);
      expect(yield* Schema.encodeEffect(ManagedTestSetup)(decoded)).toEqual(
        setup,
      );
    }),
  ));

test("mode, path, deletion, shared files, locks and selectors all change the test identity", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const receipt = { ...(yield* initial), result: "passed" } as const;
      const { "apps/web/test.ts": original, ...removed } = web;
      const other = "100644 blob " + "7".repeat(40);
      for (const read of [
        trees({ ...web, "apps/web/test.ts": script }),
        trees({ ...web, "apps/web/test.ts": other }),
        trees({ ...removed, "apps/web/renamed.ts": original }),
        trees(removed),
        trees({ ...web, "apps/web/new.ts": blob }),
        trees({ ...web, "shared/styles/base.css": other }),
        trees({ ...web, "bun.lock": other }),
        trees(web, { ...shared, "package-lock.json": other }),
        trees(web, { ...shared, "api/schema.json": other }),
        trees(web, shared, { ...web, "apps/web/deleted": blob }),
      ])
        expect((yield* select(setup, cached(receipt), read)).status).toBe(
          "needed",
        );
      const workspace = {
        ...setup,
        registration: {
          pin,
          contributions: [
            { ...primary, paths: [...primary.paths, "apps/bun.lock"] },
            common,
          ],
        },
      };
      const lock = { ...web, "apps/bun.lock": blob };
      const first = yield* select(workspace, miss, trees(lock, shared, lock));
      if (first.status !== "needed")
        return yield* Effect.die("expected a fresh test");
      const prior = cached({ ...receipt, key: first.key });
      expect(
        (yield* select(
          workspace,
          prior,
          trees({ ...lock, "apps/bun.lock": other }, shared, lock),
        )).status,
      ).toBe("needed");
      expect(
        (yield* select(workspace, prior, trees(web, shared, lock))).status,
      ).toBe("needed");
      const more = {
        ...primary,
        paths: [...primary.paths, "apps/web/test.ts"],
      };
      expect(
        (yield* select(
          { ...setup, registration: { pin, contributions: [more, common] } },
          cached(receipt),
        )).status,
      ).toBe("needed");
    }),
  ));

test("isolate installations, project and service scope, repository bindings, policy and execution", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const receipt = { ...(yield* initial), result: "failed" } as const;
      const { catalog } = setup;
      const alternate = image.replace(/a{64}$/, "b".repeat(64));
      const another = { ...check, command: "integration" };
      const project = { ...scope, projectId: "other" };
      const sources = [
        { ...source, repositoryId: "foreign" },
        { ...source, connectionId: "new" },
        { ...source, scope: project },
        { ...source, provider: "local-git" },
        { ...source, scope: { ...scope, organizationId: "another" } },
      ];
      for (const current of [
        { installationId: "other" },
        { serviceId: "other" },
        ...sources.map((alias) => ({
          registration: {
            pin: { ...pin, source: alias, scope: alias.scope },
            contributions: [
              { ...primary, source: alias },
              { ...common, source: { ...common.source, scope: alias.scope } },
            ],
          },
        })),
        {
          registration: {
            pin,
            contributions: [
              primary,
              {
                ...common,
                source: { ...common.source, repositoryId: "other" },
              },
            ],
          },
        },
        ...[
          "commandDigest",
          "toolchainDigest",
          "runnerDigest",
          "policyDigest",
          "trustDigest",
        ].map((field) => ({
          execution: { ...execution, [field]: "f".repeat(64) },
        })),
        {
          catalog: { ...catalog, images: [alternate] },
          execution: { ...execution, image: alternate },
        },
        {
          catalog: { ...catalog, test: { required: false, approved: [check] } },
        },
        {
          catalog: {
            ...catalog,
            test: { required: true, approved: [{ ...check, report: null }] },
          },
        },
        {
          catalog: {
            ...catalog,
            test: { required: true, approved: [another] },
          },
          execution: { ...execution, command: another.command },
        },
      ])
        expect(
          (yield* select({ ...setup, ...current }, cached(receipt))).status,
        ).toBe("needed");
    }),
  ));

test("refuse forged or mismatched evidence and fail closed on a denied lookup", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const receipt = { ...(yield* initial), result: "passed" };
      for (const value of [
        { ...receipt, verified: true },
        { ...receipt, result: "skipped" },
        { ...receipt, durationMs: -1 },
        { ...receipt, durationMs: Number.MAX_SAFE_INTEGER + 1 },
        { ...receipt, key: { ...receipt.key, fingerprint: "invalid" } },
        { ...receipt, head: "main" },
        { ...receipt, key: { ...receipt.key, fingerprint: "f".repeat(64) } },
        { ...receipt, key: { ...receipt.key, serviceId: "other" } },
        {
          ...receipt,
          key: { ...receipt.key, scope: { ...scope, organizationId: "other" } },
        },
      ])
        expect(
          (yield* Effect.flip(select(setup, () => Effect.succeed(value))))
            .phase,
        ).toBe("evidence");
      for (const phase of ["grant", "changed", "store"] as const)
        expect(
          (yield* Effect.flip(
            select(setup, () => Effect.fail(PlanError.make({ phase }))),
          )).phase,
        ).toBe(phase);
    }),
  ));

test("review, skipped tests, stale recipes and invalid pins cannot look up a result", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const never = () => Effect.die("unexpected host call");
      const { catalog } = setup;
      const held = { ...setup, catalog: { ...catalog, images: [] } };
      const skipped = {
        ...setup,
        discovery: {
          ...setup.discovery,
          services: [{ ...service, setup: { ...service.setup, test: null } }],
        },
        catalog: { ...catalog, test: { required: false, approved: [] } },
      };
      expect((yield* select(held, never, never)).status).toBe("review");
      expect(
        (yield* Effect.flip(select(setup, never, trees({}, shared, {})))).phase,
      ).toBe("mismatch");
      expect((yield* select(skipped, never, never)).status).toBe("skipped");
      for (const proposal of [held, skipped, setup]) {
        for (const base of [null, "9".repeat(40)])
          expect(
            (yield* Effect.flip(
              select(
                { ...proposal, discovery: { ...proposal.discovery, base } },
                never,
                never,
              ),
            )).phase,
          ).toBe("mismatch");
        expect(
          (yield* Effect.flip(
            select(
              { ...proposal, registration: { pin, contributions: [common] } },
              never,
              never,
            ),
          )).phase,
        ).toBe("mismatch");
      }
      const { execution: _omitted, ...incomplete } = setup;
      expect((yield* Effect.flip(select(incomplete, never, never))).phase).toBe(
        "mismatch",
      );
      for (const patch of [
        {
          registration: {
            ...registration,
            pin: { ...pin, revision: "8".repeat(40) },
          },
        },
        {
          choices: {
            head: pin.revision,
            root: pin.root,
            test: { ...check, command: "unapproved" },
          },
        },

        { execution: { ...execution, command: "other" } },
        {
          execution: {
            ...execution,
            image: image.replace(/a{64}$/, "b".repeat(64)),
          },
        },
      ])
        expect(
          (yield* Effect.flip(select({ ...setup, ...patch }, never, never)))
            .phase,
        ).toBe("mismatch");
      for (const patch of [
        { installationId: "" },
        ...[
          "commandDigest",
          "toolchainDigest",
          "runnerDigest",
          "policyDigest",
          "trustDigest",
        ].map((field) => ({ execution: { ...execution, [field]: "latest" } })),
        { verified: true },
      ])
        expect(
          (yield* Effect.flip(select({ ...setup, ...patch }, never, never)))
            .phase,
        ).toBe("arguments");
    }),
  ));
