import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { Policy } from "../src/hosts/access.ts";
import {
  coordinateSettingsChange,
  type SettingsStore,
} from "../src/hosts/change-coordinator.ts";
import { SyncChange } from "../src/hosts/hosted-change.ts";
import type { Store } from "../src/hosts/store.ts";
import { access, openProject, signed, yaml } from "./git-settings-fixture.ts";
import { fixture, sign } from "./site-fixture.ts";

type MustBeFalse<T extends false> = T;
export type StoreContract = MustBeFalse<
  Store extends SettingsStore ? true : false
>;

const pending = Effect.fnUntraced(function* () {
  const project = yield* openProject();
  const first = yield* project.next(yaml);
  const { settings: store, values } = project.storage;
  const entry = [...values].find(([key]) =>
    key.startsWith("settings-changes/"),
  );
  const sibling = first.incoming.review.candidates[1];
  if (!entry || !sibling)
    return yield* Effect.die("Missing journal or alternative");
  const [key, bytes] = entry;
  const original = yield* Effect.promise(() => store.get(key));
  if (!original) return yield* Effect.die("Missing initial read");
  const decision = {
    ...first.decision,
    candidateId: sibling.pin.candidateId,
    expected: first.incoming.review.sequence,
    review: first.incoming.review.review,
  };
  return { first, project, store, key, bytes, original, decision };
});

test("a stale body paired with the latest ETag cannot drop a decision from custody", () =>
  Effect.gen(function* () {
    const { first, project, store, key, original, decision } = yield* pending();
    const actor = yield* project.signed(first.authorToken);
    const latest = yield* coordinateSettingsChange(store, actor, decision);
    const previous = new Map(project.storage.values);
    const before = project.history();
    const get = store.get.bind(store);
    store.get = (name) =>
      get(name).then((value) =>
        value && name === key ? { ...original, etag: value.etag } : value,
      );
    const refresh = yield* Schema.decodeEffect(SyncChange)({
      ...first.sync,
      expected: decision.expected,
      change: {
        ...first.sync.change,
        candidates: first.sync.change.candidates.map((row, i) =>
          i === 1
            ? { ...row, available: false, generation: row.generation + 1 }
            : row,
        ),
      },
    });
    const result = yield* Effect.result(
      coordinateSettingsChange(store, actor, refresh),
    );
    store.get = get;
    expect(result).toMatchObject({ _tag: "Failure", failure: { status: 409 } });
    expect(project.storage.values).toEqual(previous);
    expect(project.history()).toEqual(before);
    const fresh = yield* first.refresh(access);
    expect(fresh.incoming.review).toEqual(latest);
    expect(fresh.incoming.review.history).toHaveLength(2);
  }).pipe(Effect.runPromise));

test("an ordinary conditional write cannot advance a settings journal", () =>
  Effect.gen(function* () {
    const { first, project, key, bytes, original } = yield* pending();
    const options = {
      onlyIf: { etagMatches: original.etag },
      predecessor: bytes,
      settingsPolicy: yield* Schema.decodeEffect(Policy)(access),
    };
    const result = yield* Effect.promise(() =>
      project.storage.env.STORE.put(key, bytes + "\n", options),
    );
    expect(result).toBeNull();
    expect(project.storage.values.get(key)).toBe(bytes);
    const fresh = yield* first.refresh(access);
    expect(fresh.incoming.review.review).toBe(first.incoming.review.review);
  }).pipe(Effect.runPromise));

test("a policy check that throws cannot change the settings journal", () =>
  Effect.gen(function* () {
    const { first, project, store, decision } = yield* pending();
    const actor = yield* project.signed(first.authorToken);
    const previous = new Map(project.storage.values);
    for (const check of ["confirmPolicy", "authenticatedWith"]) {
      let checks = 0;
      const unavailable = () => {
        checks++;
        throw new Error("Cannot check policy");
      };
      const refused = yield* Effect.flip(
        coordinateSettingsChange(
          store,
          { ...actor, [check]: unavailable },
          decision,
        ),
      );
      expect({ check, status: refused.status, checks }).toEqual({
        check,
        status: 503,
        checks: 1,
      });
      expect(project.storage.values).toEqual(previous);
    }
    const refreshed = yield* first.refresh(access);
    expect(refreshed.incoming.review.review).toBe(first.incoming.review.review);
  }).pipe(Effect.runPromise));

test("a mistaken confirmation of live policy cannot validate a revoked actor", () =>
  Effect.gen(function* () {
    const { project, store, decision } = yield* pending();
    const actor = yield* signed(yield* Effect.promise(() => sign("reporter")));
    const revoked = yield* Schema.decodeEffect(Policy)({
      ...access,
      members: access.members.filter((m) => m.principal !== actor.principal),
    });
    yield* project.setPolicy(revoked);
    const previous = new Map(project.storage.values);
    const result = yield* Effect.result(
      coordinateSettingsChange(
        store,
        { ...actor, confirmPolicy: () => revoked },
        decision,
      ),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { status: 403 } });
    expect(project.storage.values).toEqual(previous);
  }).pipe(Effect.runPromise));

test.each(["settingsPolicy", "predecessor", "comparison"])(
  "the reserved store rejects a malformed write without %s",
  (missing) =>
    Effect.gen(function* () {
      const { first, project, store, key, bytes, original } = yield* pending();
      const options = {
        onlyIf: { etagMatches: original.etag },
        predecessor: bytes,
        comparison: first.incoming.review,
        settingsPolicy: yield* Schema.decodeEffect(Policy)(access),
      };
      // Model a malformed caller despite the required TypeScript fields.
      expect(Reflect.deleteProperty(options, missing)).toBe(true);
      const result = yield* Effect.promise(() =>
        store.putSettings(key, bytes, options),
      );
      expect(result).toBeNull();
      expect(project.storage.values.get(key)).toBe(bytes);
      const fresh = yield* first.refresh(access);
      expect(fresh.incoming.review.review).toBe(first.incoming.review.review);
    }).pipe(Effect.runPromise),
);

test("the predecessor comparison uses exact bytes even at a matching sequence", () =>
  Effect.gen(function* () {
    const { first, project, store, key, bytes, original, decision } =
      yield* pending();
    const actor = yield* project.signed(first.authorToken);
    const get = store.get.bind(store);
    const altered = bytes + "\n";
    const { buffer } = new TextEncoder().encode(altered);
    store.get = (name) =>
      name === key
        ? Promise.resolve({
            ...original,
            size: buffer.byteLength,
            text: async () => altered,
            arrayBuffer: async () => buffer,
          })
        : get(name);
    const view = yield* coordinateSettingsChange(store, actor, {
      changeId: decision.changeId,
    });
    const result = yield* Effect.result(
      coordinateSettingsChange(store, actor, {
        ...decision,
        review: view.review,
      }),
    );
    store.get = get;
    expect(result).toMatchObject({ _tag: "Failure", failure: { status: 409 } });
    expect(project.storage.values.get(key)).toBe(bytes);
    expect((yield* first.refresh(access)).incoming.review.review).toBe(
      first.incoming.review.review,
    );
  }).pipe(Effect.runPromise));

test.each([
  ["revoked", false],
  ["marker lost", false],
  ["revoked", true],
  ["marker lost", true],
] as const)(
  "a detached writer cannot create or advance a shadow (%s, existing fork %s)",
  (fault, forked) =>
    Effect.gen(function* () {
      const { project, first, store, key, bytes } = yield* pending();
      const { values, reconcileJournal } = project.storage;
      const marker = [...values].find(([name]) =>
        name.startsWith("preview-config/"),
      );
      if (!marker) return yield* Effect.die("Missing reservation");
      const reporter = yield* signed(
        yield* Effect.promise(() => sign("reporter")),
      );
      values.delete(key);
      if (forked) yield* coordinateSettingsChange(store, reporter, first.sync);
      const policy =
        fault === "revoked"
          ? {
              ...access,
              members: access.members.filter(
                (member) => member.principal !== reporter.principal,
              ),
            }
          : access;
      if (fault === "revoked") yield* project.setPolicy(policy);
      else values.delete(marker[0]);
      const previous = new Map(values);
      const before = project.history();
      const attempt = yield* Effect.result(
        coordinateSettingsChange(
          store,
          reporter,
          forked ? first.decision : first.sync,
        ),
      );
      expect(attempt).toMatchObject({
        _tag: "Failure",
        failure: { status: 409 },
      });
      expect(values).toEqual(previous);
      expect(project.history()).toEqual(before);
      values.set(...marker);
      values.set(key, bytes);
      // A refused write cannot latch a new fork or clear an existing one.
      expect(reconcileJournal(key)).toBe(forked);
      const fresh = yield* first.refresh(policy);
      expect(fresh.incoming.review.history).toEqual(
        first.incoming.review.history,
      );
    }).pipe(Effect.runPromise),
);

test("a mistaken confirmation cannot supersede an approval under a different review policy", () =>
  Effect.gen(function* () {
    const { project, first, store } = yield* pending();
    const stale = {
      ...access,
      members: access.members.filter((m) => m.principal !== "user:reviewer"),
    };
    const actor = yield* signed(
      yield* Effect.promise(() => sign("reporter")),
      stale,
    );
    const live = yield* Schema.decodeEffect(Policy)(access);
    const previous = new Map(project.storage.values);
    const current = first.incoming.review;
    const result = yield* Effect.result(
      coordinateSettingsChange(
        store,
        { ...actor, confirmPolicy: () => live },
        {
          ...first.decision,
          expected: current.sequence,
          review: current.review,
        },
      ),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { status: 403 } });
    expect(project.storage.values).toEqual(previous);
    expect((yield* first.refresh(access)).incoming.review.history).toEqual(
      current.history,
    );
  }).pipe(Effect.runPromise));

test("an unreserved settings store cannot accept a journal write", () =>
  Effect.gen(function* () {
    const { first } = yield* pending();
    const storage = fixture();
    const reporter = yield* signed(
      yield* Effect.promise(() => sign("reporter")),
    );
    const result = yield* Effect.result(
      coordinateSettingsChange(storage.settings, reporter, first.sync),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { status: 409 } });
    expect(storage.values.size).toBe(0);
  }).pipe(Effect.runPromise));

test("a pre-existing settings journal prevents a new reservation in that scope", () =>
  Effect.gen(function* () {
    const { key, bytes } = yield* pending();
    const storage = fixture();
    storage.values.set(key, bytes);
    const result = yield* Effect.result(openProject(storage));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { phase: "conflict" },
    });
    expect(storage.values.size).toBe(1);
    expect(storage.values.get(key)).toBe(bytes);
  }).pipe(Effect.runPromise));

test("the coordinator checks the confirmed application and project independently", () =>
  Effect.gen(function* () {
    const { project, store, decision } = yield* pending();
    const actor = yield* project.signed(
      yield* Effect.promise(() => sign("reporter")),
    );
    const previous = new Map(project.storage.values);
    for (const [field, patch] of [
      ["issuer", { issuer: "https://other.cloudflareaccess.com" }],
      ["audience", { audience: "b".repeat(64) }],
      [
        "project",
        { changeScope: { ...access.changeScope, projectId: "other" } },
      ],
    ] as const) {
      const wrong = yield* Schema.decodeEffect(Policy)({ ...access, ...patch });
      const refused = yield* Effect.flip(
        coordinateSettingsChange(
          store,
          {
            ...actor,
            confirmPolicy: () => wrong,
            authenticatedWith: () => true,
          },
          decision,
        ),
      );
      expect({ field, status: refused.status }).toEqual({ field, status: 403 });
      expect(project.storage.values).toEqual(previous);
    }
  }).pipe(Effect.runPromise));

test("the store rejects a substituted comparison even with the right stream and byte digest", () =>
  Effect.gen(function* () {
    const { first, project, store, key, bytes, original } = yield* pending();
    const view = first.incoming.review;
    const settingsPolicy = yield* Schema.decodeEffect(Policy)(access);
    const originalHistory = project.history();
    const options = {
      onlyIf: { etagMatches: original.etag },
      predecessor: bytes,
      settingsPolicy,
    };
    for (const comparison of [
      { ...view, reportedBy: first.incoming.proposal.author },
      { ...view, history: [] },
      { ...view, candidates: [view.candidates[0], view.candidates[0]] },
    ] as const) {
      expect(
        yield* Effect.promise(() =>
          store.putSettings(key, bytes, { ...options, comparison }),
        ),
      ).toBeNull();
      expect(project.history()).toEqual(originalHistory);
    }
    expect(
      yield* Effect.promise(() =>
        store.putSettings(key, bytes, { ...options, comparison: view }),
      ),
    ).toEqual({});
  }).pipe(Effect.runPromise));
