import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Principal } from "../src/hosts/access.ts";
import { coordinateSettingsChange } from "../src/hosts/change-coordinator.ts";
import {
  acceptedSettings,
  proposeSettings,
  reviewSettingsPatch,
  verifySettingsAcceptance,
} from "../src/hosts/git-settings.ts";
import { SyncChange } from "../src/hosts/hosted-change.ts";
import {
  access,
  localSnapshot,
  openProject,
  request,
  reviewed,
  signed,
  state,
  yaml,
} from "./git-settings-fixture.ts";
import { sign } from "./site-fixture.ts";

test("a Viewer added as new-owner cannot displace an eligible settings author", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    yield* project.setPolicy({
      ...access,
      members: [
        ...access.members,
        { principal: "user:new-owner", team: "review" },
      ],
    });
    const first = yield* project.next(yaml);
    const receipt = yield* verifySettingsAcceptance(first.writer(), request());
    expect(receipt.proposal.author).toBe(Principal.make("user:owner"));
    expect(receipt.review.candidates[0].approval?.by).toBe(
      Principal.make("user:reviewer"),
    );
    yield* first.cleanup;
  }).pipe(Effect.runPromise));

function sessionClock(
  source: Clock.Clock,
  expired: () => boolean,
): Clock.Clock {
  const now = () =>
    source.currentTimeMillisUnsafe() + (expired() ? 7_200_000 : 0);
  return {
    currentTimeNanos: source.currentTimeNanos,
    currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
    monotonicTimeNanos: source.monotonicTimeNanos,
    monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe(),
    sleep: (duration) => source.sleep(duration),
    currentTimeMillis: Effect.sync(now),
    currentTimeMillisUnsafe: now,
  };
}

test.each([
  ["cleanup", "read"],
  ["refresh", "read"],
  ["cleanup", "projection"],
  ["refresh", "projection"],
  ["accept", "projection"],
  ["reject", "projection"],
] as const)(
  "session expiry blocks %s during the final %s without changing the source or history",
  (action, stage) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const writer = first.writer();
      if (action === "reject")
        yield* first.locks({ guidance: false, warningHours: true });
      const { env, values } = project.storage;
      const before = project.history();
      const previous = new Map(values);
      let armed = false;
      let expired = false;
      const get = env.STORE.get.bind(env.STORE);
      env.STORE.get = (key) =>
        get(key).then((value) => {
          armed = true;
          expired ||= stage === "read";
          return value;
        });
      const read = values.get.bind(values);
      values.get = (key) => {
        if (armed && key.startsWith("preview-config/")) expired = true;
        return read(key);
      };
      const recordIfCurrent: typeof writer.recordIfCurrent = (...args) => {
        armed = true;
        return writer.recordIfCurrent(...args);
      };
      const clock = sessionClock(yield* Clock.Clock, () => expired);
      const operation =
        action === "cleanup"
          ? first.cleanup.pipe(Effect.asVoid)
          : action === "refresh"
            ? first.refresh(access).pipe(Effect.asVoid)
            : verifySettingsAcceptance(
                { ...writer, recordIfCurrent },
                request(),
              ).pipe(Effect.asVoid);
      const result = yield* Effect.result(
        operation.pipe(Effect.provideService(Clock.Clock, clock)),
      );
      expect(expired).toBe(true);
      expect(result._tag).toBe("Failure");
      const denial =
        action === "cleanup"
          ? { status: 403 }
          : { phase: action === "refresh" ? "conflict" : "access" };
      expect(result).toMatchObject({ failure: denial });
      expect(project.history()).toEqual(before);
      expect(new Map(values)).toEqual(previous);
      if (action === "reject")
        yield* first.locks({ guidance: false, warningHours: false });
      const receipt = yield* verifySettingsAcceptance(writer, request());
      expect(receipt.head).toBe(first.incoming.head);
    }).pipe(Effect.runPromise),
);

test.each(["report", "approval", "move"])(
  "expiry before the protected %s prevents that write",
  (stage) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const { env, values } = project.storage;
      const before = project.history();
      let expired = false;
      let writes = 0;
      const get = env.STORE.get.bind(env.STORE);
      env.STORE.get = (key) =>
        get(key).then((value) => {
          if (stage === "report" || (stage === "approval" && value))
            expired = true;
          return value;
        });
      const put = env.STORE.put.bind(env.STORE);
      env.STORE.put = (...args) =>
        put(...args).then((written) => {
          if (written) writes++;
          return written;
        });
      const read = values.get.bind(values);
      values.get = (key) => {
        if (
          stage === "move" &&
          writes === 2 &&
          key.startsWith("preview-config/")
        )
          expired = true;
        return read(key);
      };
      const clock = sessionClock(yield* Clock.Clock, () => expired);
      const result = yield* Effect.result(
        project.next(yaml).pipe(Effect.provideService(Clock.Clock, clock)),
      );
      expect(expired).toBe(true);
      expect(result._tag).toBe("Failure");
      expect(result).toMatchObject({
        failure: stage === "move" ? { phase: "conflict" } : { status: 403 },
      });
      expect(writes).toBe(
        stage === "report" ? 0 : stage === "approval" ? 1 : 2,
      );
      expect(project.history()).toEqual(before);
    }).pipe(Effect.runPromise),
);

test.each(["refused", "failed", "expired"])(
  "reconcile removed refs separately when the cleanup report is %s",
  (fault) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const { env, values } = project.storage;
      const before = project.history();
      const previous = new Map(values);
      const store = env.STORE;
      const get = store.get.bind(store);
      const put = store.put.bind(store);
      let reads = 0;
      let writes = 0;
      store.get = (key) =>
        get(key).then((value) => {
          reads++;
          return value;
        });
      store.put = () => {
        writes++;
        if (fault === "failed") throw new Error("Write failed");
        return Promise.resolve(null);
      };
      const clock = sessionClock(
        yield* Clock.Clock,
        () => fault === "expired" && reads === 2,
      );
      const refused = yield* Effect.flip(
        first.cleanup.pipe(Effect.provideService(Clock.Clock, clock)),
      );
      expect(refused).toMatchObject({
        status: fault === "failed" ? 503 : fault === "expired" ? 403 : 409,
      });
      expect(writes).toBe(fault === "expired" ? 0 : 1);
      expect(values).toEqual(previous);
      expect(project.history()).toEqual(before);
      store.get = get;
      store.put = put;
      expect(yield* Effect.flip(first.cleanup)).toMatchObject({
        phase: "conflict",
      });
      expect(
        yield* Effect.flip(verifySettingsAcceptance(first.writer(), request())),
      ).toMatchObject({ phase: "conflict" });
      const { sync } = first;
      const removed = yield* Schema.decodeEffect(SyncChange)({
        ...sync,
        expected: first.incoming.review.sequence,
        change: {
          ...sync.change,
          candidates: sync.change.candidates.map((row) => ({
            ...row,
            available: false,
            generation: row.generation + 1,
          })),
        },
      });
      const latest = yield* coordinateSettingsChange(
        store,
        yield* signed(first.authorToken),
        removed,
      );
      const fresh = yield* first.refresh(access);
      expect(fresh.incoming.review).toEqual(latest);
      expect(latest.candidates.every((row) => !row.available)).toBe(true);
      expect(
        yield* Effect.flip(verifySettingsAcceptance(fresh.writer(), request())),
      ).toMatchObject({ phase: "conflict" });
      expect(project.retained()?.accepted).toBeNull();
    }).pipe(Effect.runPromise),
);

test.each(["read", "review", "proposal"])(
  "the final %s clock sample cannot hide lost ownership or a stale tree",
  (action) =>
    Effect.gen(function* () {
      const { project, first } = yield* reviewed();
      const snapshot = yield* localSnapshot(project);
      const archive = project.retained();
      const { values } = project.storage;
      const marker = [...values].find(([key]) =>
        key.startsWith("preview-config/"),
      );
      if (!marker) return yield* Effect.die("Missing marker");
      const text = yaml.replace("expected: 0", "expected: 1");
      const patch = yield* proposeSettings(project, request(), text);
      const reviewer = request(yield* Effect.promise(() => sign("reviewer")));
      const before = project.history();
      for (const fault of ["marker", "tree"]) {
        let reads = 0;
        let damaged = false;
        const reader = {
          ...project,
          retained: () => {
            reads++;
            return project.retained();
          },
        };
        const clock = sessionClock(yield* Clock.Clock, () => {
          if (!damaged && reads === 2) {
            damaged = true;
            if (fault === "marker") values.delete(marker[0]);
            else
              project.restoreSnapshot(snapshot, archive, {
                ...first.tree,
                entries: new Map(),
              });
          }
          return false;
        });
        const operation =
          action === "read"
            ? acceptedSettings(reader, request()).pipe(Effect.asVoid)
            : action === "review"
              ? reviewSettingsPatch(reader, reviewer, patch).pipe(Effect.asVoid)
              : proposeSettings(reader, request(), text).pipe(Effect.asVoid);
        const result = yield* Effect.result(
          operation.pipe(Effect.provideService(Clock.Clock, clock)),
        );
        expect(damaged).toBe(true);
        expect(result._tag).toBe("Failure");
        expect(result).toMatchObject({ failure: { phase: "conflict" } });
        expect(project.history()).toEqual(before);
        values.set(...marker);
        project.restoreSnapshot(snapshot, archive, first.tree);
        yield* operation;
      }
    }).pipe(Effect.runPromise),
);

test.each(["removed", "demoted"])(
  "a rejected first patch recovers when its separate reporter is %s",
  (change) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      yield* first.locks({ guidance: false, warningHours: true });
      expect(
        yield* Effect.flip(verifySettingsAcceptance(first.writer(), request())),
      ).toMatchObject({ phase: "evidence" });
      yield* first.locks(state.locked);
      const members = access.members.filter(
        (member) => member.principal !== "user:reporter",
      );
      if (change === "demoted")
        members.push({ principal: "user:reporter", team: "review" });
      yield* project.setPolicy({ ...access, members });
      const child = yield* project.next(yaml + "\n");
      const receipt = yield* verifySettingsAcceptance(
        child.writer(),
        request(),
      );
      expect(receipt.base).toBe(first.incoming.head);
      expect(receipt.review.reportedBy).toBe(receipt.proposal.author);
      expect(receipt.review.candidates[0].approval?.by).toBe(
        Principal.make("user:reviewer"),
      );
      expect(project.retained()?.rejected).toEqual([first.incoming.head]);
      yield* child.cleanup;
    }).pipe(Effect.runPromise),
);

test("a recorder cannot report success without checking the session", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const before = project.history();
    const result = yield* Effect.result(
      verifySettingsAcceptance(
        { ...first.writer(), recordIfCurrent: () => true },
        request(),
      ),
    );
    expect(result._tag).toBe("Failure");
    expect(result).toMatchObject({ failure: { phase: "store" } });
    expect(project.history()).toEqual(before);
  }).pipe(Effect.runPromise));

test("expiry after a cleanup commit requires readback without another removal", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const store = project.storage.env.STORE;
    const put = store.put.bind(store);
    const before = project.history();
    let writes = 0;
    store.put = (...args) =>
      put(...args).then((written) => {
        if (written) writes++;
        return written;
      });
    const clock = sessionClock(yield* Clock.Clock, () => writes > 0);
    const refused = yield* Effect.flip(
      first.cleanup.pipe(Effect.provideService(Clock.Clock, clock)),
    );
    expect(refused).toMatchObject({ phase: "conflict" });
    expect(project.history()).toEqual(before);
    const fresh = yield* first.refresh(access);
    expect(fresh.incoming.review.sequence).toBeGreaterThan(
      first.incoming.review.sequence,
    );
    expect(
      fresh.incoming.review.candidates.every((row) => !row.available),
    ).toBe(true);
    expect(yield* Effect.flip(first.cleanup)).toMatchObject({
      phase: "conflict",
    });
    expect(writes).toBe(1);
    expect(project.retained()?.accepted).toBeNull();
  }).pipe(Effect.runPromise));
