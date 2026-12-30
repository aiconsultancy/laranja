import { expect, test } from "bun:test";

import { Effect } from "effect";

import { coordinateSettingsChange } from "../src/hosts/change-coordinator.ts";
import {
  continuesSettingsReview,
  verifySettingsAcceptance,
} from "../src/hosts/git-settings.ts";
import { Revision } from "../src/preview-plan/index.ts";
import { report } from "./git-settings-actors.ts";
import {
  access,
  openProject,
  signed,
  yaml,
  request,
  localSnapshot,
} from "./git-settings-fixture.ts";
import { owner, sign, fixture } from "./site-fixture.ts";

test.each(["no-op report", "wrong reporter"])(
  "a later report cannot conceal an intervening %s",
  (fault) =>
    Effect.gen(function* () {
      const project = yield* openProject();
      const first = yield* project.next(yaml);
      const { settings, values } = project.storage;
      const initial = [...values].find(([name]) =>
        name.startsWith("settings-changes/"),
      );
      const other = first.incoming.review.candidates[1];
      if (!initial || !other) return yield* Effect.die("Missing alternative");
      const start = first.incoming.review.sequence;
      yield* report(settings, first.sync, start, 3);
      const saved = yield* first.refresh(access);
      values.set(...initial);
      const earlier =
        fault === "no-op report"
          ? yield* report(settings, first.sync, start, 2)
          : yield* report(settings, first.sync, start, 3, true, access, owner);
      const reports =
        fault === "no-op report"
          ? [yield* report(settings, first.sync, earlier.sequence, 3)]
          : [];
      const basis = reports[0] ?? earlier;
      const approved = yield* coordinateSettingsChange(
        settings,
        yield* signed(yield* Effect.promise(() => sign("reviewer"))),
        {
          ...first.decision,
          candidateId: other.pin.candidateId,
          expected: basis.sequence,
          review: basis.review,
        },
      );
      const latest = yield* report(settings, first.sync, approved.sequence, 5);
      expect(
        continuesSettingsReview(first.incoming, latest, [earlier, ...reports]),
      ).toBe(true);
      expect(continuesSettingsReview(saved.incoming, latest, reports)).toBe(
        false,
      );
    }).pipe(Effect.runPromise),
);

test("operator reports survive a lost reply and reconcile a legacy receipt before reservation", () =>
  Effect.gen(function* () {
    const project = yield* openProject();
    const reservation = project.retained();
    if (!reservation) return yield* Effect.die("Missing reservation");
    const first = yield* project.next(yaml);
    const { settings } = project.storage;
    const put = settings.putSettings.bind(settings);
    settings.putSettings = (...args) =>
      put(...args).then(() => {
        throw new Error("Lost reply");
      });
    const lost = yield* Effect.result(
      report(settings, first.sync, first.incoming.review.sequence, 2),
    );
    settings.putSettings = put;
    expect(lost).toMatchObject({ _tag: "Failure", failure: { status: 503 } });
    const second = yield* coordinateSettingsChange(
      settings,
      yield* project.signed(owner),
      { changeId: first.decision.changeId },
    );
    expect(second).toMatchObject({
      sequence: first.incoming.review.sequence + 1,
    });
    const third = yield* report(
      settings,
      first.sync,
      second.sequence,
      3,
      true,
      access,
      owner,
    );
    const latest = yield* report(settings, first.sync, third.sequence, 5);
    expect(continuesSettingsReview(first.incoming, latest)).toBe(false);
    expect(
      continuesSettingsReview(first.incoming, latest, [third, second]),
    ).toBe(false);
    expect(
      continuesSettingsReview(first.incoming, latest, [second, third]),
    ).toBe(true);
    const refreshed = yield* first.refresh(access);
    expect(refreshed.incoming.review.review).toBe(latest.review);
    yield* verifySettingsAcceptance(refreshed.writer(), request());
    const next = yield* project.next(
      yaml.replace("expected: 0", "expected: 1"),
    );
    const receipt = yield* verifySettingsAcceptance(next.writer(), request());
    expect(receipt).toMatchObject({ refGeneration: 2 });

    const snapshot = yield* localSnapshot(project);
    const history = project.history();
    const storage = fixture();
    const restore = (entries: typeof history) =>
      openProject(storage, snapshot, project.retained, {
        ...project.recovery(),
        history: entries,
      });
    for (const [index, patch, phase] of [
      [1, { comparison: latest }, "store"],
      [1, { journalAtMove: undefined }, "store"],
      [2, { journalAtMove: "unexpected" }, "store"],
      [2, { refresh: undefined }, "store"],
      [
        2,
        {
          reports: history[2]?.reports.map((r, i) =>
            i === 0 ? { ...r, bytes: r.bytes + "\n" } : r,
          ),
        },
        "store",
      ],
      [
        2,
        { tree: { ...first.tree, revision: Revision.make("e".repeat(40)) } },
        "tree",
      ],
      [2, { reports: history[2]?.reports.slice(1) }, "store"],
      [3, { archive: reservation }, "store"],
    ] as const) {
      const damaged = structuredClone(history);
      const entry = damaged[index];
      if (!entry) return yield* Effect.die("Missing entry");
      Object.assign(entry, patch);
      expect(yield* Effect.flip(restore(damaged))).toMatchObject({ phase });
      expect(storage.values.size).toBe(0);
    }
    const restored = yield* restore(history);
    expect(restored.history()).toEqual(history);
    const child = yield* restored.next(
      yaml.replace("expected: 0", "expected: 2"),
    );
    expect(
      (yield* verifySettingsAcceptance(child.writer(), request())).base,
    ).toBe(receipt.head);
  }).pipe(Effect.runPromise));
