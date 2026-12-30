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
import { sign } from "./site-fixture.ts";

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

test.each(["settingsPolicy", "predecessor"])(
  "the reserved store rejects a malformed write without %s",
  (missing) =>
    Effect.gen(function* () {
      const { first, project, store, key, bytes, original } = yield* pending();
      const options = {
        onlyIf: { etagMatches: original.etag },
        predecessor: bytes,
        settingsPolicy: yield* Schema.decodeEffect(Policy)(access),
      };
      // Model a malformed caller despite the required TypeScript fields.
      expect(Reflect.deleteProperty(options, missing)).toBe(true);
      const result = yield* Effect.promise(() =>
        store.putSettings(key, bytes + "\n", options),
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
