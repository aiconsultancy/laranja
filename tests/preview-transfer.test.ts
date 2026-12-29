import { expect, test } from "bun:test";
import { deepStrictEqual } from "node:assert";

import { type Brand, Effect, Schema } from "effect";

import { bundleDigest, hash } from "../src/hosts/import-site.ts";
import { PlanError } from "../src/preview-plan/index.ts";
import { pin } from "./inputs-fixture.ts";
import {
  compareTransfer,
  TransferApproval,
  TransferHost,
} from "./preview-transfer-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
type Approval = typeof TransferApproval.Type;
export type Contract = [
  Has<"CloudflareAccountId", Approval["destination"]["account"]>,
  Has<"PreviewBackendId", Approval["source"]["bindings"]["backend"]>,
  Has<"ModuleDigest", Approval["moduleDigest"]>,
  Has<"ArtifactDigest", Approval["artifactDigest"]>,
];

const { scope, changeId, version, proposalDigest, ...candidate } = pin;
const change = {
  scope,
  changeId,
  proposals: [
    {
      proposal: {
        changeId,
        version,
        owner: "editor",
        intent: "Resume signup",
        outcome: "Return to the saved step",
        constraints: [],
        examples: ["Continue a draft"],
        evidence: ["Check the link"],
      },
      proposalDigest,
    },
  ],
  candidates: [{ ...candidate, available: true }],
  selections: [{ pin, selectedBy: "reviewer", reason: "The draft is visible" }],
  evidence: [],
  legacyImports: [],
} as const;
const source = {
  account: "a".repeat(32),
  installationId: "studio",
  serviceId: "site",
  environment: "preview",
  operation: "source-preview",
  origin: "https://first.example.org",
  worker: "first-worker",
  previewId: "first-preview",
  bindings: { backend: "api-first", storeId: "store-first" },
  pin,
} as const;
const destination = {
  ...source,
  account: "b".repeat(32),
  operation: "second-preview",
  origin: "https://second.example.org",
  worker: "second-worker",
  previewId: "second-preview",
  bindings: { backend: "api-second", storeId: "store-second" },
};
const worker = Buffer.from(
  "export default {fetch(){return new Response('synthetic')}}",
);
const html = Buffer.from("<p>Continue signup</p>");
const css = Buffer.from("p{color:navy}");
const digests = {
  moduleDigest: hash(worker),
  artifactDigest: bundleDigest(html, css),
};
const approval = {
  change,
  source,
  destination,
  ...digests,
} as const satisfies typeof TransferApproval.Encoded;
const assets = { html: html.toString("base64"), css: css.toString("base64") };
const tested = {
  registration: source,
  verdict: "passed",
  ...digests,
  module: worker,
  assets,
};
const observed = {
  registration: destination,
  ...digests,
  module: Uint8Array.from(worker),
  assets: { ...assets },
};

const compare = (host: Partial<typeof TransferHost.Service> = {}) =>
  compareTransfer.pipe(
    Effect.provideService(TransferHost, {
      approvedNonProduction: Effect.succeed(approval),
      tested: Effect.succeed(tested),
      observed: Effect.succeed(observed),
      ...host,
    }),
  );

const mismatch = Effect.fnUntraced(function* (
  host: Partial<typeof TransferHost.Service>,
) {
  expect((yield* Effect.flip(compare(host))).phase).toBe("mismatch");
});

test("the selected module and assets match at a second approved preview with independent bindings", () =>
  Effect.gen(function* () {
    const decoded = yield* Schema.decodeEffect(TransferApproval)(approval);
    deepStrictEqual(
      yield* Schema.encodeEffect(TransferApproval)(decoded),
      approval,
    );
    deepStrictEqual(yield* compare(), {
      advisory: true,
      scope,
      changeId,
      version,
      proposalDigest,
      candidateId: pin.candidateId,
      generation: pin.generation,
      revision: pin.revision,
      serviceId: source.serviceId,
      source: source.operation,
      destination: destination.operation,
      ...digests,
    });
  }).pipe(Effect.runPromise));

test("the selected revision can have no provider alias when both registrations match", () =>
  Effect.gen(function* () {
    const local = { ...pin, source: null, generation: 0 };
    const from = { ...source, pin: local };
    const to = { ...destination, pin: local };
    const records = {
      approvedNonProduction: Effect.succeed({
        ...approval,
        source: from,
        destination: to,
        change: {
          ...change,
          candidates: [
            { ...change.candidates[0], source: null, generation: 0 },
          ],
          selections: [{ ...change.selections[0], pin: local }],
        },
      }),
      tested: Effect.succeed({ ...tested, registration: from }),
      observed: Effect.succeed({ ...observed, registration: to }),
    };
    expect(yield* compare(records)).toMatchObject({
      revision: pin.revision,
      generation: 0,
    });
    yield* mismatch({
      ...records,
      observed: Effect.succeed({
        ...observed,
        registration: { ...to, pin: { ...local, source: pin.source } },
      }),
    });
  }).pipe(Effect.runPromise));

test("an absent or stale selection, different service or shared resource cannot be approved by a readback", () =>
  Effect.gen(function* () {
    for (const patch of [
      { change: { ...change, selections: [] } },
      {
        change: { ...change, candidates: [{ ...candidate, available: false }] },
      },
      {
        change: {
          ...change,
          candidates: [{ ...candidate, generation: 2, available: true }],
        },
      },
      { destination: { ...destination, pin: { ...pin, generation: 2 } } },
      { destination: { ...destination, serviceId: "other" } },
      ...(["account", "origin", "operation", "previewId"] as const).map(
        (key) => ({
          destination: { ...destination, [key]: source[key] },
        }),
      ),
      ...[
        { backend: source.bindings.backend },
        { storeId: source.bindings.storeId },
      ].map((binding) => ({
        destination: {
          ...destination,
          bindings: { ...destination.bindings, ...binding },
        },
      })),
    ]) {
      yield* mismatch({
        approvedNonProduction: Effect.succeed({ ...approval, ...patch }),
        tested: Effect.die("unexpected source access"),
      });
    }
  }).pipe(Effect.runPromise));

test("each authenticated observation must identify exactly its own registered target", () =>
  Effect.gen(function* () {
    for (const patch of [
      { account: "c".repeat(32) },
      { worker: "other" },
      { previewId: "other" },
      { origin: "https://other.example.org" },
      { installationId: "other" },
      { serviceId: "other" },
      { operation: "other" },
      { pin: { ...pin, revision: "e".repeat(40) } },
      { pin: { ...pin, scope: { ...scope, projectId: "outside" } } },
      ...[source, destination].flatMap(({ bindings }) => [
        { bindings: { ...bindings, backend: "other" } },
        { bindings: { ...bindings, storeId: "other" } },
      ]),
    ]) {
      yield* mismatch({
        tested: Effect.succeed({
          ...tested,
          registration: { ...source, ...patch },
        }),
      });
      yield* mismatch({
        observed: Effect.succeed({
          ...observed,
          registration: { ...destination, ...patch },
        }),
      });
    }
  }).pipe(Effect.runPromise));

test("recompute both digests, including optional asset presence, on both sides", () =>
  Effect.gen(function* () {
    const other = Buffer.from("unrelated");
    for (const patch of [
      { module: other },
      { module: other, moduleDigest: hash(other) },
      { moduleDigest: "f".repeat(64) },
      { artifactDigest: "f".repeat(64) },
      { assets: { ...assets, html: other.toString("base64") } },
      { assets: { ...assets, css: other.toString("base64") } },
      { assets: { ...assets, css: null } },
      {
        assets: { ...assets, css: null },
        artifactDigest: bundleDigest(html, null),
      },
      { assets: { ...assets, html: assets.html + "\n" } },
    ]) {
      yield* mismatch({ tested: Effect.succeed({ ...tested, ...patch }) });
      yield* mismatch({ observed: Effect.succeed({ ...observed, ...patch }) });
    }
    const without = {
      assets: { ...assets, css: null },
      artifactDigest: bundleDigest(html, null),
    };
    const noSheet = {
      approvedNonProduction: Effect.succeed({
        ...approval,
        artifactDigest: without.artifactDigest,
      }),
      tested: Effect.succeed({ ...tested, ...without }),
      observed: Effect.succeed({ ...observed, ...without }),
    };
    expect(yield* compare(noSheet)).toMatchObject({
      artifactDigest: without.artifactDigest,
    });
    yield* mismatch({
      ...noSheet,
      observed: Effect.succeed({
        ...observed,
        ...without,
        assets: { ...assets, css: "" },
      }),
    });
  }).pipe(Effect.runPromise));

test("the full 4 MiB module and two independently padded assets fit exactly at the decoded limit", () =>
  Effect.gen(function* () {
    const mib = 1024 * 1024;
    const module = Buffer.alloc(4 * mib, 65);
    const page = Buffer.alloc(mib, 66);
    // One byte over needs the same encoded length. Three over also
    // exercises the pre-decode bound.
    for (const extra of [0, 1, 3]) {
      const style = Buffer.alloc(mib + extra, 67);
      const assets = {
        html: page.toString("base64"),
        css: style.toString("base64"),
      };
      expect(assets.html).toEndWith("==");
      expect(assets.css).toEndWith(extra === 1 ? "=" : "==");
      const expected = {
        moduleDigest: hash(module),
        artifactDigest: bundleDigest(page, style),
      };
      const records = {
        approvedNonProduction: Effect.succeed({ ...approval, ...expected }),
        tested: Effect.succeed({ ...tested, ...expected, module, assets }),
        observed: Effect.succeed({
          ...observed,
          ...expected,
          module: Uint8Array.from(module),
          assets,
        }),
      };
      if (extra === 0) expect(yield* compare(records)).toMatchObject(expected);
      else if (extra === 1) yield* mismatch(records);
      else
        expect((yield* Effect.flip(compare(records))).phase).toBe("evidence");
    }
  }).pipe(Effect.runPromise));

test("account IDs and HTTPS origins reject alternate spellings of the source", () =>
  Effect.gen(function* () {
    for (const patch of [
      { account: source.account.toUpperCase() },
      { origin: "https://FIRST.example.org" },
      { origin: source.origin + ":443" },
      { origin: source.origin + "/" },
      { origin: source.origin + "." },
    ]) {
      const expected = {
        ...approval,
        destination: { ...destination, ...patch },
      };
      const error = yield* Effect.flip(
        compare({
          approvedNonProduction: Effect.succeed(expected),
          tested: Effect.die("unexpected source access"),
        }),
      );
      expect(error.phase).toBe("evidence");
    }
  }).pipe(Effect.runPromise));

test("malformed evidence, additional bindings or assets and failed tests stay private", () =>
  Effect.gen(function* () {
    for (const host of [
      { tested: Effect.succeed({ ...tested, verdict: "failed" }) },
      {
        observed: Effect.succeed({
          ...observed,
          registration: { ...destination, environment: "production" },
        }),
      },
      {
        observed: Effect.succeed({
          ...observed,
          registration: {
            ...destination,
            bindings: { ...destination.bindings, secret: "synthetic-private" },
          },
        }),
      },
      {
        observed: Effect.succeed({
          ...observed,
          assets: { ...assets, script: "synthetic-private" },
        }),
      },
      { observed: Effect.succeed({ ...observed, module: new Uint8Array() }) },
      {
        observed: Effect.succeed({
          ...observed,
          module: new Uint8Array(4 * 1024 * 1024 + 1),
        }),
      },
      { observed: Effect.succeed(undefined) },
    ]) {
      const error = yield* Effect.flip(compare(host));
      expect(error.phase).toBe("evidence");
      expect(String(error)).not.toContain("synthetic-private");
    }
  }).pipe(Effect.runPromise));

test("denied or withdrawn approval stops the comparison", () =>
  Effect.gen(function* () {
    const denied = Effect.fail(PlanError.make({ phase: "grant" }));
    expect(
      (yield* Effect.flip(
        compare({
          approvedNonProduction: denied,
          tested: Effect.die("unexpected read"),
        }),
      )).phase,
    ).toBe("grant");
    let current = true;
    const observedAfterWithdrawal = Effect.sync(() => {
      current = false;
      return observed;
    });
    expect(
      (yield* Effect.flip(
        compare({
          approvedNonProduction: Effect.suspend(() =>
            current ? Effect.succeed(approval) : denied,
          ),
          observed: observedAfterWithdrawal,
        }),
      )).phase,
    ).toBe("grant");
  }).pipe(Effect.runPromise));

test("a replacement approval after readback cannot confirm an earlier destination", () =>
  Effect.gen(function* () {
    let current = true;
    const later = {
      ...approval,
      destination: { ...destination, worker: "replacement" },
    };
    expect(
      (yield* Effect.flip(
        compare({
          approvedNonProduction: Effect.sync(() =>
            current ? approval : later,
          ),
          observed: Effect.sync(() => {
            current = false;
            return observed;
          }),
        }),
      )).phase,
    ).toBe("mismatch");
  }).pipe(Effect.runPromise));

test("two agreeing registrations cannot substitute an unselected candidate", () =>
  Effect.gen(function* () {
    const other = { ...pin, candidateId: "alternate" };
    const pair = {
      ...change,
      candidates: [
        ...change.candidates,
        { ...candidate, candidateId: other.candidateId, available: true },
      ],
    };
    const selected = { ...approval, change: pair };
    expect(
      (yield* compare({ approvedNonProduction: Effect.succeed(selected) }))
        .candidateId,
    ).toBe(
      TransferApproval.fields.source.fields.pin.fields.candidateId.make(
        pin.candidateId,
      ),
    );
    yield* mismatch({
      approvedNonProduction: Effect.succeed({
        ...selected,
        source: { ...source, pin: other },
        destination: { ...destination, pin: other },
      }),
      tested: Effect.die("unexpected source access"),
    });
    let current = true;
    const revised = {
      ...selected,
      change: {
        ...pair,
        selections: [
          ...pair.selections,
          { ...change.selections[0], pin: other },
        ],
      },
    };
    yield* mismatch({
      approvedNonProduction: Effect.sync(() => (current ? selected : revised)),
      observed: Effect.sync(() => {
        current = false;
        return observed;
      }),
    });
  }).pipe(Effect.runPromise));

test("identical replacement bytes in both accounts still need the approved digests", () =>
  Effect.gen(function* () {
    for (const patch of [
      { module: Buffer.from("export default {}") },
      {
        assets: {
          ...assets,
          html: Buffer.from("<p>different</p>").toString("base64"),
        },
      },
    ]) {
      yield* mismatch({
        tested: Effect.succeed({ ...tested, ...patch }),
        observed: Effect.succeed({ ...observed, ...patch }),
      });
    }
  }).pipe(Effect.runPromise));
