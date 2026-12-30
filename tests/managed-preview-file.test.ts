import { expect, test } from "bun:test";
import { deepStrictEqual } from "node:assert";

import { type Brand, Effect, Schema } from "effect";

import {
  exportManagedPreview,
  importManagedPreview,
  ManagedPreviewFile,
  ManagedPreviewReservationPin,
} from "../src/hosts/managed-preview-file.ts";
import {
  initializePreviewPins,
  retainManagedPreview,
  reopenManagedPreview,
} from "../src/hosts/managed-preview-journal.ts";
import {
  type ManagedPreviewCatalog,
  planManagedPreview,
} from "../src/hosts/managed-preview.ts";
import { pin } from "./inputs-fixture.ts";
import { setup } from "./managed-fixture.ts";
import { database, open } from "./managed-run-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
type Binding = (typeof ManagedPreviewFile.Type.bindings)[number];
type Retained = Parameters<typeof importManagedPreview>[3];
type PinOnly<T extends Retained> = T;
export type Contract = [
  Has<"ManagedPreviewReservationPin", Retained>,
  // @ts-expect-error The input file cannot supply the reserved pin.
  PinOnly<typeof ManagedPreviewFile.Type.fingerprint>,
  Has<"ManagedPreviewFingerprint", typeof ManagedPreviewFile.Type.fingerprint>,
  Has<"ManagedPreviewVariable", Binding["variable"]>,
  Has<"ManagedPreviewAlias", Binding["alias"]>,
];

const reserved = {
  operation: "preview-1",
  origin: "https://preview.example.org",
};
const target = {
  ...reserved,
  installationId: setup.installationId,
  serviceId: setup.serviceId,
  environment: "preview",
  pin,
} as const;
const first = "ref-" + "1".repeat(32);
const other = "ref-" + "2".repeat(32);
const variable = "SESSION_KEY";
const binding = {
  variable,
  defaultAlias: first,
  allowed: [
    { alias: first, enabled: true },
    { alias: other, enabled: true },
  ],
};
const catalog = {
  target,
  domain: "ready",
  tls: "ready",
  bindings: [binding],
} satisfies typeof ManagedPreviewCatalog.Encoded;
const choice = { variable, alias: other };
const overrides = { target, bindings: [choice] };

test("only effective aliases round trip and the planner still checks readiness", () =>
  Effect.gen(function* () {
    const extra = {
      variable: "QUEUE_TOKEN",
      defaultAlias: first,
      allowed: [{ alias: first, enabled: true }],
    };
    const trusted = { ...catalog, bindings: [binding, extra] };
    const { manifest, fingerprint } = yield* exportManagedPreview(
      setup,
      reserved,
      trusted,
      overrides,
    );
    const bindings = [choice, { variable: extra.variable, alias: first }];
    const file = Schema.fromJsonString(ManagedPreviewFile);
    const decoded = yield* Schema.decodeEffect(file)(manifest);
    deepStrictEqual(decoded, { version: 1, fingerprint, bindings });
    expect(yield* Schema.encodeEffect(file)(decoded)).toBe(manifest);
    for (const observed of [
      trusted,
      { ...trusted, domain: "pending" },
      { ...trusted, tls: "failed" },
    ]) {
      deepStrictEqual(
        yield* importManagedPreview(
          setup,
          reserved,
          observed,
          fingerprint,
          manifest,
        ),
        yield* planManagedPreview(setup, reserved, observed, {
          target,
          bindings,
        }),
      );
    }
    const blocked = { ...setup, catalog: { ...setup.catalog, images: [] } };
    expect(
      yield* importManagedPreview(
        blocked,
        reserved,
        trusted,
        fingerprint,
        manifest,
      ),
    ).toMatchObject({ status: "review", recipeIssues: ["runner-image"] });
  }).pipe(Effect.runPromise));

test("an independently retained selection rejects even another allowed choice on the same operation", () =>
  Effect.gen(function* () {
    const initial = yield* exportManagedPreview(setup, reserved, catalog);
    const changed = yield* exportManagedPreview(
      setup,
      reserved,
      catalog,
      overrides,
    );
    for (const file of [
      changed.manifest,
      initial.manifest.replace(first, other),
    ])
      expect(
        (yield* Effect.flip(
          importManagedPreview(
            setup,
            reserved,
            catalog,
            initial.fingerprint,
            file,
          ),
        )).phase,
      ).toBe("mismatch");
    const next = { ...reserved, operation: "preview-2" };
    const replacement = { ...catalog, target: { ...target, ...next } };
    const fresh = yield* exportManagedPreview(setup, next, replacement, {
      ...overrides,
      target: replacement.target,
    });
    expect(fresh.fingerprint).not.toBe(changed.fingerprint);
    expect(
      yield* importManagedPreview(
        setup,
        next,
        replacement,
        fresh.fingerprint,
        fresh.manifest,
      ),
    ).toMatchObject({ operation: next.operation, bindings: [choice] });
  }).pipe(Effect.runPromise));

test("even internally consistent replacements cannot inherit a prior export", () =>
  Effect.gen(function* () {
    const { manifest, fingerprint } = yield* exportManagedPreview(
      setup,
      reserved,
      catalog,
    );
    for (const current of [
      { ...target, operation: "preview-2" },
      { ...target, origin: "https://other.example.org" },
      { ...target, serviceId: "other" },
      { ...target, installationId: "other" },
      { ...target, pin: { ...pin, specification: "another proposal" } },
      { ...target, pin: { ...pin, generation: 2 } },
    ]) {
      const preview = { operation: current.operation, origin: current.origin };
      const next = {
        ...setup,
        installationId: current.installationId,
        serviceId: current.serviceId,
        registration: { ...setup.registration, pin: current.pin },
      };
      const replacement = { ...catalog, target: current };
      expect(
        (yield* planManagedPreview(next, preview, replacement)).status,
      ).toBe("planned");
      expect(
        (yield* Effect.flip(
          importManagedPreview(
            next,
            preview,
            replacement,
            fingerprint,
            manifest,
          ),
        )).phase,
      ).toBe("mismatch");
    }
    for (const bindings of [
      [],
      [binding, binding],
      [{ ...binding, defaultAlias: other }],
      [{ ...binding, allowed: binding.allowed.slice(0, 1) }],
      [binding, { ...binding, variable: "QUEUE_TOKEN" }],
    ])
      expect(
        (yield* Effect.flip(
          importManagedPreview(
            setup,
            reserved,
            { ...catalog, bindings },
            fingerprint,
            manifest,
          ),
        )).phase,
      ).toBe("mismatch");
  }).pipe(Effect.runPromise));

test("no missing, disabled or repeated binding and no fallback on replay", () =>
  Effect.gen(function* () {
    const { manifest, fingerprint } = yield* exportManagedPreview(
      setup,
      reserved,
      catalog,
      overrides,
    );
    for (const allowed of [
      [],
      [{ alias: first, enabled: true }],
      [...binding.allowed, { alias: other, enabled: false }],
      [
        { alias: first, enabled: true },
        { alias: other, enabled: false },
      ],
    ]) {
      const stale = { ...catalog, bindings: [{ ...binding, allowed }] };
      yield* Effect.flip(
        exportManagedPreview(setup, reserved, stale, overrides),
      );
      yield* Effect.flip(
        importManagedPreview(setup, reserved, stale, fingerprint, manifest),
      );
    }
    yield* Effect.flip(
      exportManagedPreview(setup, reserved, {
        ...catalog,
        bindings: [{ ...binding, defaultAlias: null }],
      }),
    );
  }).pipe(Effect.runPromise));

test("version, bounded compact encoding and field restrictions prevent ambiguous or private data", () =>
  Effect.gen(function* () {
    const { manifest, fingerprint } = yield* exportManagedPreview(
      setup,
      reserved,
      catalog,
      overrides,
    );
    const secret = "synthetic-private-value";
    const row = '{"variable":"' + variable + '","alias":"' + other + '"}';
    for (const source of [
      manifest.replace('"version":1', '"version":2'),
      manifest.replace('"version":1', '"version":1.0'),
      manifest.replace(fingerprint, "bad"),
      manifest.replace(other, secret),
      manifest.replace(variable, "VITE_TOKEN"),
      manifest.replace(variable, "OTHER"),
      manifest.replace(row, row + "," + row),
      manifest.replace(row, ""),
      manifest.replace('"alias":', '"alias":"' + secret + '","alias":'),
      manifest.replace("{", '{"origin":"https://other.example.org",'),
      manifest.replace("{", '{"__proto__":{},'),
      manifest.replace("{", '{"guidance":"' + secret + '",'),
      manifest.replace("{", '{"recipe":{},'),
      manifest.replace("{", '{"bindings":[],'),
      manifest + " ".repeat(8192),
      "{",
    ]) {
      expect(source).not.toBe(manifest);
      const error = yield* Effect.flip(
        importManagedPreview(setup, reserved, catalog, fingerprint, source),
      );
      deepStrictEqual(Object.keys(error).sort(), ["_tag", "phase"]);
      expect(String(error)).not.toContain(secret);
    }
    for (const patch of [
      { recipe: { head: pin.revision, root: pin.root } },
      { origin: "https://other.example.org" },
      { bindings: [{ ...choice, value: secret }] },
    ])
      expect(
        (yield* Effect.flip(
          exportManagedPreview(setup, reserved, catalog, {
            ...overrides,
            ...patch,
          }),
        )).phase,
      ).toBe("arguments");
  }).pipe(Effect.runPromise));

test("the smallest and largest supported catalogs export importable files", () =>
  Effect.gen(function* () {
    for (const count of [0, 32]) {
      const bindings = Array.from({ length: count }, (_, i) => ({
        ...binding,
        variable: "V".repeat(61) + String(i).padStart(2, "0"),
      }));
      const trusted = { ...catalog, bindings };
      const { manifest, fingerprint } = yield* exportManagedPreview(
        setup,
        reserved,
        trusted,
      );
      const plan = yield* importManagedPreview(
        setup,
        reserved,
        trusted,
        fingerprint,
        manifest,
      );
      expect(plan.bindings).toHaveLength(count);
    }
  }).pipe(Effect.runPromise));

test("version one keeps the same exported bytes across catalog field order", () =>
  Effect.gen(function* () {
    const expected =
      '{"version":1,"fingerprint":"36c38736e6a26819468a78835b8a1a8720d159f6cba762f54680b3406c596afe","bindings":[{"variable":"SESSION_KEY","alias":"ref-11111111111111111111111111111111"}]}';
    const first = yield* exportManagedPreview(setup, reserved, catalog);
    expect(first.manifest).toBe(expected);
    const reordered = {
      bindings: [
        {
          allowed: binding.allowed.map(({ alias, enabled }) => ({
            enabled,
            alias,
          })),
          defaultAlias: binding.defaultAlias,
          variable,
        },
      ],
      tls: catalog.tls,
      domain: catalog.domain,
      target: Object.fromEntries(Object.entries(target).reverse()),
    };
    expect(
      (yield* exportManagedPreview(setup, reserved, reordered)).manifest,
    ).toBe(expected);
    const plan = yield* importManagedPreview(
      setup,
      reserved,
      reordered,
      first.fingerprint,
      expected,
    );
    expect(plan.bindings[0]?.status).toBe("selected");
  }).pipe(Effect.runPromise));

test("restore the original pin from separate operator storage and refuse reordered aliases", () =>
  Effect.gen(function* () {
    const { manifest, fingerprint } = yield* exportManagedPreview(
      setup,
      reserved,
      catalog,
    );
    const wire = Schema.fromJsonString(ManagedPreviewReservationPin);
    const stored = yield* Schema.encodeEffect(wire)(fingerprint);
    const restored = yield* Schema.decodeEffect(wire)(stored);
    expect(restored).toBe(fingerprint);
    for (const bad of [
      manifest,
      null,
      " ",
      "F".repeat(64),
      fingerprint + "a",
    ]) {
      expect(
        Schema.decodeUnknownOption(ManagedPreviewReservationPin)(bad)._tag,
      ).toBe("None");
    }
    const result = yield* importManagedPreview(
      setup,
      reserved,
      catalog,
      restored,
      manifest,
    );
    expect(result.bindings).toMatchObject([{ variable, alias: first }]);
    const reordered = {
      ...catalog,
      bindings: [{ ...binding, allowed: binding.allowed.toReversed() }],
    };
    expect(
      (yield* Effect.flip(
        importManagedPreview(setup, reserved, reordered, restored, manifest),
      )).phase,
    ).toBe("mismatch");
  }).pipe(Effect.runPromise));

const selection = { current: setup, reserved, catalog };

test("the first approved manifest survives a competing export, a reopen and a lost reply", () =>
  Effect.gen(function* () {
    const file = yield* database;
    const host = { canRead: () => true, canCreate: () => true };
    const readOnly = { ...host, canCreate: () => false };
    const original = yield* exportManagedPreview(setup, reserved, catalog);
    const alternate = yield* exportManagedPreview(
      setup,
      reserved,
      catalog,
      overrides,
    );
    const create = Effect.scoped(
      Effect.gen(function* () {
        const db = yield* open(file);
        yield* initializePreviewPins(db);
        const second = yield* open(file);
        const save = (chosen: unknown) =>
          retainManagedPreview(db, host, selection, chosen);
        expect(
          (yield* Effect.flip(retainManagedPreview(db, readOnly, selection)))
            .phase,
        ).toBe("grant");
        expect(
          (yield* Effect.flip(
            reopenManagedPreview(db, host, selection, original.manifest),
          )).phase,
        ).toBe("mismatch");
        expect(yield* save(undefined)).toBe(original.manifest);
        expect(
          (yield* Effect.flip(
            retainManagedPreview(second, host, selection, overrides),
          )).phase,
        ).toBe("mismatch");
        expect((yield* Effect.flip(initializePreviewPins(db))).phase).toBe(
          "store",
        );
      }),
    );
    yield* create;
    const db = yield* open(file);
    db.exec("PRAGMA query_only=ON");
    expect(yield* retainManagedPreview(db, readOnly, selection)).toBe(
      original.manifest,
    );
    const load = (source: string) =>
      reopenManagedPreview(db, readOnly, selection, source);
    expect((yield* load(original.manifest)).status).toBe("planned");
    expect((yield* Effect.flip(load(alternate.manifest))).phase).toBe(
      "mismatch",
    );
    expect(
      (yield* reopenManagedPreview(
        db,
        readOnly,
        { ...selection, catalog: { ...catalog, tls: "pending" } },
        original.manifest,
      )).status,
    ).toBe("review");
  }).pipe(Effect.scoped, Effect.runPromise));

test("lost grants, missing custody and damaged pins fail closed", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const original = yield* exportManagedPreview(setup, reserved, catalog);
    let live = true;
    const host = { canRead: () => live, canCreate: () => true };
    const load = reopenManagedPreview(db, host, selection, original.manifest);
    const save = retainManagedPreview(db, host, selection);
    expect((yield* Effect.flip(load)).phase).toBe("store");
    yield* initializePreviewPins(db);
    db.exec("BEGIN");
    expect((yield* Effect.flip(save)).phase).toBe("store");
    db.exec("ROLLBACK");
    live = false;
    for (const action of [Effect.asVoid(save), Effect.asVoid(load)])
      expect((yield* Effect.flip(action)).phase).toBe("grant");
    live = true;
    expect(yield* save).toBe(original.manifest);
    db.exec("UPDATE preview_pins SET fingerprint='bad'");
    for (const action of [Effect.asVoid(save), Effect.asVoid(load)])
      expect((yield* Effect.flip(action)).phase).toBe("store");
  }).pipe(Effect.scoped, Effect.runPromise));

test("an independently committed pin wins a race and a withdrawn reader cannot reserve", () =>
  Effect.gen(function* () {
    const file = yield* database;
    const db = yield* open(file);
    const other = yield* open(file);
    yield* initializePreviewPins(db);
    const alternative = yield* exportManagedPreview(
      setup,
      reserved,
      catalog,
      overrides,
    );
    let live = true;
    const attempt = (create: () => void) =>
      retainManagedPreview(
        db,
        {
          canRead: () => live,
          canCreate: () => {
            create();
            return true;
          },
        },
        selection,
      );
    expect(
      (yield* Effect.flip(
        attempt(() => {
          live = false;
        }),
      )).phase,
    ).toBe("grant");
    expect(
      other.prepare("SELECT operation FROM preview_pins").get(),
    ).toBeUndefined();
    live = true;
    const race = attempt(() => {
      other
        .prepare("INSERT INTO preview_pins VALUES (?,?)")
        .run(reserved.operation, alternative.fingerprint);
    });
    expect((yield* Effect.flip(race)).phase).toBe("mismatch");
    const host = { canRead: () => true, canCreate: () => false };
    expect(yield* retainManagedPreview(db, host, selection, overrides)).toBe(
      alternative.manifest,
    );
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["withdraw", "throw", "missing", "replaced"] as const)(
  "reopen checks %s at handoff",
  (mode) =>
    Effect.gen(function* () {
      const file = yield* database;
      const db = yield* open(file);
      const peer = yield* open(file);
      yield* initializePreviewPins(db);
      const host = { canRead: () => true, canCreate: () => true };
      const source = yield* retainManagedPreview(db, host, selection);
      const alternate = yield* exportManagedPreview(
        setup,
        reserved,
        catalog,
        overrides,
      );
      let planning = false;
      const live = {
        ...catalog,
        get tls() {
          if (!planning) {
            if (mode === "missing") peer.exec("DELETE FROM preview_pins");
            if (mode === "replaced")
              peer
                .prepare("UPDATE preview_pins SET fingerprint=?")
                .run(alternate.fingerprint);
            planning = true;
          }
          return catalog.tls;
        },
      };
      const result = yield* Effect.flip(
        reopenManagedPreview(
          db,
          {
            ...host,
            canRead: () => {
              if (planning && mode === "throw")
                throw new Error("policy unavailable");
              return !planning || mode !== "withdraw";
            },
          },
          { ...selection, catalog: live },
          source,
        ),
      );
      expect(planning).toBe(true);
      expect(result.phase).toBe(
        mode === "missing" || mode === "replaced" ? "mismatch" : "grant",
      );
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["lost access", "same pin", "readback error"] as const)(
  "recover the original export after commit (%s)",
  (mode) =>
    Effect.gen(function* () {
      const file = yield* database;
      const db = yield* open(file);
      const peer = yield* open(file);
      yield* initializePreviewPins(db);
      const { manifest } = yield* exportManagedPreview(
        setup,
        reserved,
        catalog,
      );
      if (mode === "readback error") {
        const prepare = db.prepare.bind(db);
        db.prepare = (sql) => {
          if (peer.prepare("SELECT operation FROM preview_pins").get())
            throw new Error("readback unavailable after commit");
          return prepare(sql);
        };
      }
      const save = retainManagedPreview(
        db,
        {
          canRead: () =>
            mode !== "lost access" ||
            !peer.prepare("SELECT operation FROM preview_pins").get(),
          canCreate: (preview, pin) => {
            if (mode === "same pin")
              peer
                .prepare("INSERT INTO preview_pins VALUES (?,?)")
                .run(preview.operation, pin);
            return true;
          },
        },
        selection,
      );
      if (mode === "same pin") expect(yield* save).toBe(manifest);
      else
        expect((yield* Effect.flip(save)).phase).toBe(
          mode === "lost access" ? "grant" : "store",
        );
      peer.exec("PRAGMA query_only=ON");
      expect(
        yield* retainManagedPreview(
          peer,
          { canRead: () => true, canCreate: () => false },
          selection,
        ),
      ).toBe(manifest);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("withdrawal during a refused plan hides the reason on export and reopen", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    yield* initializePreviewPins(db);
    let live = true;
    const host = { canRead: () => live, canCreate: () => true };
    const source = yield* retainManagedPreview(db, host, selection);
    const stale = {
      ...selection,
      catalog: {
        ...catalog,
        get target() {
          live = false;
          return { ...target, operation: "preview-other" };
        },
      },
    };
    for (const plan of [
      Effect.asVoid(retainManagedPreview(db, host, stale)),
      Effect.asVoid(reopenManagedPreview(db, host, stale, source)),
    ]) {
      live = true;
      const failure = yield* Effect.flip(plan);
      expect(live).toBe(false);
      expect(failure.phase).toBe("grant");
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["missing", "broken", "broken export"] as const)(
  "withdrawal during the first lookup hides a %s record",
  (mode) =>
    Effect.gen(function* () {
      const db = yield* open(yield* database);
      if (mode === "missing") yield* initializePreviewPins(db);
      let reads = 0;
      const host = { canRead: () => ++reads <= 2, canCreate: () => false };
      const failure =
        mode === "broken export"
          ? yield* Effect.flip(retainManagedPreview(db, host, selection))
          : yield* Effect.flip(reopenManagedPreview(db, host, selection, ""));
      expect(failure.phase).toBe("grant");
      expect(reads).toBeGreaterThan(2);
    }).pipe(Effect.scoped, Effect.runPromise),
);
