import { expect, test } from "bun:test";

import { Clock, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";

import { Principal } from "../src/hosts/access.ts";
import {
  coordinateChange,
  coordinateSettingsChange,
} from "../src/hosts/change-coordinator.ts";
import {
  acceptedSettings,
  proposeSettings,
  reviewSettingsPatch,
  verifySettingsAcceptance,
} from "../src/hosts/git-settings.ts";
import { SyncChange } from "../src/hosts/hosted-change.ts";
import {
  access,
  firstMove,
  localSnapshot,
  openProject,
  recoveryPolicy,
  initialized,
  host,
  retain,
  request,
  reviewed,
  state,
  submitted,
  yaml,
} from "./git-settings-fixture.ts";
import { authorize, sign } from "./site-fixture.ts";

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
      const { settings, values } = project.storage;
      const before = project.history();
      const previous = new Map(values);
      let armed = false;
      let expired = false;
      const get = settings.get.bind(settings);
      settings.get = (key) =>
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
      const { settings, values } = project.storage;
      const before = project.history();
      let expired = false;
      let writes = 0;
      const get = settings.get.bind(settings);
      settings.get = (key) =>
        get(key).then((value) => {
          if (stage === "report" || (stage === "approval" && value))
            expired = true;
          return value;
        });
      const put = settings.putSettings.bind(settings);
      settings.putSettings = (...args) =>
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
      const { settings: store, values } = project.storage;
      const before = project.history();
      const previous = new Map(values);
      const get = store.get.bind(store);
      const put = store.putSettings.bind(store);
      let reads = 0;
      let writes = 0;
      store.get = (key) =>
        get(key).then((value) => {
          reads++;
          return value;
        });
      store.putSettings = () => {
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
      store.putSettings = put;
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
        yield* project.signed(first.authorToken),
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
    const store = project.storage.settings;
    const put = store.putSettings.bind(store);
    const before = project.history();
    let writes = 0;
    store.putSettings = (...args) =>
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

test.each([
  ["report", "user:reporter"],
  ["approval", "user:reviewer"],
  ["cleanup", "user:owner"],
] as const)(
  "revoking the %s actor during the journal read stops dispatch",
  (stage, principal) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = stage === "cleanup" ? yield* project.next(yaml) : undefined;
      const before = project.history();
      const { settings: store, values } = project.storage;
      const reading = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const get = store.get.bind(store);
      const put = store.putSettings.bind(store);
      let reads = 0;
      let writes = 0;
      store.get = (key) =>
        get(key).then((value) => {
          if (++reads !== (stage === "report" ? 1 : 2)) return value;
          reading.resolve();
          return resume.promise.then(() => value);
        });
      store.putSettings = (...args) => {
        writes++;
        return put(...args);
      };
      const operation = first
        ? first.cleanup.pipe(Effect.asVoid)
        : project.next(yaml).pipe(Effect.asVoid);
      const worker = yield* operation.pipe(Effect.result, Effect.forkChild);
      yield* Effect.promise(() => reading.promise);
      const previous = new Map(values);
      yield* project.setPolicy({
        ...access,
        members: access.members.filter(
          (member) => member.principal !== principal,
        ),
      });
      resume.resolve();
      const result = yield* Fiber.join(worker);
      expect(writes).toBe(stage === "approval" ? 1 : 0);
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { status: 403 },
      });
      expect(values).toEqual(previous);
      expect(project.history()).toEqual(before);
      yield* project.setPolicy(access);
      if (first) {
        // The authorised deletion preceded the refused report. Never repeat it.
        expect(yield* Effect.flip(first.cleanup)).toMatchObject({
          phase: "conflict",
        });
      } else {
        const child = yield* project.next(yaml);
        const accepted = yield* verifySettingsAcceptance(
          child.writer(),
          request(),
        );
        expect(accepted.head).toBe(child.incoming.head);
      }
    }).pipe(Effect.runPromise),
);

test("retiring the alternative preserves a revoked replacement approval", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const temporary = {
      ...recoveryPolicy,
      members: recoveryPolicy.members.filter(
        (m) => m.principal !== "user:reviewer",
      ),
    };
    yield* project.setPolicy(temporary);
    const replacement = yield* project.signed(
      yield* Effect.promise(() => sign("new-reviewer")),
    );
    const current = first.incoming.review;
    const amended = yield* coordinateSettingsChange(
      project.storage.settings,
      replacement,
      { ...first.decision, expected: current.sequence, review: current.review },
    );
    expect(amended.candidates[0].approval?.by).toBe(replacement.principal);
    yield* project.setPolicy(access);
    const before = project.history();
    const { review } = yield* first.retireOther;
    expect(review.candidates[0].approvalStatus).toBe("revoked");
    expect(review.candidates[0].approval).toEqual(
      amended.candidates[0].approval,
    );
    expect(review.candidates[1]?.available).toBe(false);
    expect(review.history).toEqual(amended.history);
    expect(project.history()).toEqual(before);
    expect(yield* Effect.flip(first.refresh(access))).toMatchObject({
      phase: "conflict",
    });
    expect(
      yield* Effect.flip(verifySettingsAcceptance(first.writer(), request())),
    ).toMatchObject({ phase: "conflict" });
  }).pipe(Effect.runPromise));

test.each(["accept", "reject"])(
  "a recorder cannot report %s success after ignoring an expired session",
  (action) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      if (action === "reject")
        yield* first.locks({ guidance: false, warningHours: true });
      const before = project.history();
      const writer = first.writer();
      let expired = false;
      const clock = sessionClock(yield* Clock.Clock, () => expired);
      let active: boolean | undefined;
      const recordIfCurrent: typeof writer.recordIfCurrent = (
        _,
        __,
        decision,
      ) => {
        expired = true;
        active = decision.sessionActive();
        return true;
      };
      const failure = yield* Effect.flip(
        verifySettingsAcceptance(
          { ...writer, recordIfCurrent },
          request(),
        ).pipe(Effect.provideService(Clock.Clock, clock)),
      );
      expect(active).toBe(false);
      expect(failure.phase).toBe("store");
      expect(project.history()).toEqual(before);
    }).pipe(Effect.runPromise),
);

test("the accepted settings reader requires a distinct canonical candidate even with matching retained evidence", () =>
  Effect.gen(function* () {
    const { accepted } = yield* reviewed();
    const { pin, review } = accepted;
    if (!pin.source) return yield* Effect.die("Missing source");
    const original = { ...initialized, accepted };
    const read = (snapshot: unknown) =>
      acceptedSettings(host(snapshot, retain(snapshot)), request());
    expect((yield* read(original)).head).toBe(accepted.head);
    for (const ref of [
      "HEAD",
      "main",
      "refs/tags/main",
      "refs/heads/../main",
      "refs/heads/settings.lock",
      "refs/heads/x//y",
      accepted.source.ref,
    ]) {
      const updated = { ...pin, source: { ...pin.source, ref } };
      const candidates = review.candidates.map((row) =>
        row.pin.candidateId === pin.candidateId
          ? { ...row, pin: updated }
          : row,
      );
      const snapshot = {
        ...initialized,
        accepted: {
          ...accepted,
          pin: updated,
          review: { ...review, candidates },
        },
      };
      expect((yield* Effect.flip(read(snapshot))).phase).toBe("conflict");
    }
  }).pipe(Effect.runPromise));

test("cleanup marks only removed pins stale", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const first = yield* project.next(yaml);
    const { review } = yield* first.retireOther;
    expect(review.candidates[0].approvalStatus).toBe("current");
    expect(review.candidates[0].available).toBe(true);
    expect(review.candidates[1]?.available).toBe(false);
    const removed = yield* first.cleanup;
    expect(removed.review.candidates[0].available).toBe(false);
    expect(removed.review.candidates[0].approvalStatus).toBe("stale");
  }).pipe(Effect.runPromise));

test("a lost marker at the session sample blocks only the settings journal", () =>
  Effect.gen(function* () {
    const { sync, authorToken, decision } = yield* submitted();
    const project = yield* openProject();
    const actor = yield* project.signed(authorToken);
    const { settings, values } = project.storage;
    const marker = [...values.keys()].find((key) =>
      key.startsWith("preview-config/"),
    );
    if (!marker) return yield* Effect.die("Missing marker");
    const clock = sessionClock(yield* Clock.Clock, () => {
      values.delete(marker);
      return false;
    });
    const refused = yield* Effect.flip(
      coordinateSettingsChange(settings, actor, sync).pipe(
        Effect.provideService(Clock.Clock, clock),
      ),
    );
    expect(refused.status).toBe(403);
    expect(values.size).toBe(0);
    const ordinary = yield* coordinateChange(
      project.storage.env.STORE,
      actor,
      sync,
      () => Effect.die("No preview receipt"),
    );
    expect(ordinary.sequence).toBe(decision.expected);
    expect(values.size).toBe(1);
    expect([...values.keys()].every((key) => key.startsWith("changes/"))).toBe(
      true,
    );
  }).pipe(Effect.runPromise));

test("revocation after dispatch prevents the storage commit and custody advance", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const before = project.history();
    const { settings: store, values } = project.storage;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const put = store.putSettings.bind(store);
    store.putSettings = (...args) => {
      if (!("etagMatches" in args[2].onlyIf)) return put(...args);
      entered.resolve();
      return resume.promise.then(() => put(...args));
    };
    const worker = yield* project
      .next(yaml)
      .pipe(Effect.result, Effect.forkChild);
    yield* Effect.promise(() => entered.promise);
    const previous = new Map(values);
    yield* project.setPolicy({
      ...access,
      members: access.members.filter((m) => m.principal !== "user:reviewer"),
    });
    resume.resolve();
    expect(yield* Fiber.join(worker)).toMatchObject({
      _tag: "Failure",
      failure: { status: 409 },
    });
    expect(values).toEqual(previous);
    expect(project.history()).toEqual(before);
    yield* project.setPolicy(access);
    const child = yield* project.next(yaml);
    const accepted = yield* verifySettingsAcceptance(child.writer(), request());
    expect(accepted.head).toBe(child.incoming.head);
  }).pipe(Effect.runPromise));

test("an eligible pair can recover after a single admin lacked a second reviewer", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const previous = new Map(project.storage.values);
    const members = access.members.filter((m) => m.team !== "ops");
    members.push({ principal: "user:reader", team: "ops" });
    yield* project.setPolicy({ ...access, members });
    expect(yield* Effect.flip(project.next(yaml))).toMatchObject({
      phase: "access",
    });
    expect(project.storage.values).toEqual(previous);
    yield* project.setPolicy({
      ...access,
      members: [...members, { principal: "user:reporter", team: "ops" }],
    });
    const child = yield* project.next(yaml);
    const accepted = yield* verifySettingsAcceptance(
      child.writer(),
      request(child.authorToken),
    );
    expect(accepted.proposal.author).toBe(Principal.make("user:reporter"));
    expect(accepted.review.candidates[0].approval?.by).toBe(
      Principal.make("user:reader"),
    );
  }).pipe(Effect.runPromise));

test("a read confirmation that throws stops the proposal with a store error", () =>
  Effect.gen(function* () {
    let checks = 0;
    const confirmRead = () => {
      checks++;
      throw new Error("Cannot confirm trusted snapshot");
    };
    expect(
      yield* Effect.flip(
        proposeSettings({ ...host(state), confirmRead }, request(), yaml),
      ),
    ).toMatchObject({ phase: "store" });
    expect(checks).toBe(1);
  }).pipe(Effect.runPromise));

test("an unknown service, runner or verifier cannot provide the second Admin", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const before = new Map(project.storage.values);
    const bot = "service:bot.access";
    for (const member of [
      { principal: "service:other.access" },
      { principal: bot, runner: bot },
      { principal: bot, verifiers: [bot] },
    ]) {
      const { principal, ...restrictions } = member;
      yield* project.setPolicy({
        ...access,
        ...restrictions,
        members: [
          { principal: "user:owner", team: "ops" },
          { principal, team: "ops" },
        ],
      });
      const refused = yield* Effect.flip(project.next(yaml));
      expect({ member, refused }).toMatchObject({
        member,
        refused: { phase: "access" },
      });
      expect(project.storage.values).toEqual(before);
    }
  }).pipe(Effect.runPromise));

test("a session or snapshot can expire during read, review or proposal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { accepted, retained } = yield* reviewed();
      const reviewer = request(yield* Effect.promise(() => sign("reviewer")));
      const patch = yield* proposeSettings(
        host({ ...initialized, accepted }, retained),
        request(),
        yaml.replace("expected: 0", "expected: 1"),
      );
      type Reader = Parameters<typeof proposeSettings>[0];
      for (const run of [
        (h: Reader) => acceptedSettings(h, request()).pipe(Effect.asVoid),
        (h: Reader) =>
          reviewSettingsPatch(h, reviewer, patch).pipe(Effect.asVoid),
        (h: Reader) =>
          proposeSettings(h, request(), patch.yaml).pipe(Effect.asVoid),
      ]) {
        let reads = 0;
        const race = {
          ...host(state),
          retained: () => (reads === 1 ? retained() : retain(state)()),
          current: () => (++reads === 1 ? { ...initialized, accepted } : state),
        };
        expect((yield* Effect.flip(run(race))).phase).toBe("conflict");
        expect(reads).toBe(2);
        const now = yield* Clock.currentTimeMillis;
        const verify: typeof authorize = (raw, req) =>
          authorize(raw, req).pipe(
            Effect.tap(() => TestClock.adjust("2 hours")),
          );
        const expired = yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          return yield* Effect.flip(
            run({ ...host({ ...initialized, accepted }, retained), verify }),
          );
        }).pipe(Effect.provide(TestClock.layer()));
        expect(expired.phase).toBe("access");
      }
    }),
  ));

test("an expired caller cannot publish either acceptance or rejection", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const verify: typeof authorize = (raw, req) =>
        authorize(raw, req).pipe(Effect.tap(() => TestClock.adjust("2 hours")));
      for (const warningHours of [true, false]) {
        const { incoming, writer, locks } = yield* submitted();
        const initial = {
          ...firstMove,
          incoming,
          locked: { ...state.locked, warningHours },
        };
        yield* locks(initial.locked);
        const pending = { ...writer(initial), verify };
        const failure = yield* Effect.gen(function* () {
          yield* TestClock.setTime(now);
          return yield* Effect.flip(
            verifySettingsAcceptance(pending, request()),
          );
        }).pipe(Effect.provide(TestClock.layer()));
        expect(failure.phase).toBe("access");
        expect(pending.current()).toEqual(initial);
      }
    }),
  ));
