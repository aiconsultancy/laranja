import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { Effect } from "effect";

import {
  fresh,
  quarantine,
  readReady,
} from "../../tests/provision-installation-fixture.ts";
import { InstallationJournal } from "../../tests/provision-journal.ts";
import { handoff, retained } from "../../tests/provision-owner-fixture.ts";
import {
  beginEnrolment,
  setup,
  superviseChild,
} from "./approver-enrolment-fixture.ts";

// Model a serial reopen by the launcher without changing the working
// directory across any asynchronous boundary.
function reopenLauncher(root: string, permit?: string) {
  const prior = process.cwd();
  try {
    process.chdir(root);
    return InstallationJournal.forLauncher(permit);
  } finally {
    process.chdir(prior);
  }
}

test("a transfer without admission stays withdrawn after restoring the marker", () => {
  using db = fresh();
  const root = dirname(db.filename);
  const marker = join(root, "admitted");
  rmSync(marker);
  expect(() => db.transfer()).toThrow("cannot transfer installation");
  writeFileSync(marker, "", { flag: "wx" });
  expect(db.admitted()).toBe(false);
  expect(() => readReady(db)).toThrow();
  for (const open of [() => db.reopen(), () => reopenLauncher(root)]) {
    using next = open();
    expect(next.admitted()).toBe(false);
    expect(() => readReady(next)).toThrow();
    expect(() => next.run("DELETE FROM installation")).toThrow();
  }
});

test("a failed transfer intent cannot be undone by restoring admission", () => {
  using db = fresh();
  const root = dirname(db.filename);
  const marker = join(root, "admitted");
  const intent = join(root, "transferring");
  // Exclusive creation fails without a readable transfer record.
  symlinkSync("absent", intent);
  expect(existsSync(intent)).toBe(false);
  expect(() => db.transfer()).toThrow();
  rmSync(intent);
  expect(existsSync(marker)).toBe(false);
  writeFileSync(marker, "", { flag: "wx" });
  for (const open of [() => db.reopen(), () => reopenLauncher(root)]) {
    using next = open();
    expect(next.admitted()).toBe(false);
    expect(() => readReady(next)).toThrow();
    expect(() => next.run("DELETE FROM installation")).toThrow();
  }
});

test.each(["before", "after"])(
  "a child that loses admission %s open cannot recover it from a restored marker",
  (when) => {
    using db = fresh();
    using held = db.transfer();
    held.launch((root, permit) => {
      const marker = join(root, "admitted");
      if (when === "before") rmSync(marker);
      using child = reopenLauncher(root, permit);
      if (when === "after") {
        expect(child.admitted()).toBe(true);
        rmSync(marker);
      }
      expect(() => readReady(child)).toThrow();
      writeFileSync(marker, "", { flag: "wx" });
      expect(child.admitted()).toBe(false);
      expect(() => readReady(child)).toThrow();
      expect(() => child.run("DELETE FROM installation")).toThrow();
      child.close();
      using second = reopenLauncher(root, permit);
      expect(second.admitted()).toBe(false);
      expect(() => second.run("DELETE FROM installation")).toThrow();
    });
    using next = held.attach("manual-comparison");
    expect(next.admitted()).toBe(false);
    expect(() => next.run("DELETE FROM installation")).toThrow();
  },
);

test("a failed transfer withdraws the serial launcher before moving the journal", () => {
  using db = fresh();
  const root = dirname(db.filename);
  const marker = join(root, "admitted");
  expect(existsSync(marker)).toBe(true);
  expect(() => {
    db.transfer(undefined, () => {
      expect(existsSync(marker)).toBe(false);
      throw new Error("move failed");
    });
  }).toThrow("move failed");
  expect(existsSync(marker)).toBe(false);
  {
    using launcher = reopenLauncher(root);
    expect(launcher.admitted()).toBe(false);
    expect(() => readReady(launcher)).toThrow();
  }
  {
    using original = db.reopen();
    expect(original.admitted()).toBe(false);
    expect(() => readReady(original)).toThrow();
    expect(() => original.run("DELETE FROM installation")).toThrow();
    using again = original.reopen();
    expect(() => again.run("DELETE FROM dispatch_ready")).toThrow();
    expect(again.query("SELECT ready FROM dispatch_ready").get()).toEqual({
      ready: 1,
    });
  }
  writeFileSync(marker, "", { flag: "wx" });
  using restored = reopenLauncher(root);
  expect(restored.admitted()).toBe(false);
  expect(() => readReady(restored)).toThrow();
  expect(() => restored.run("UPDATE dispatch_ready SET ready=1")).toThrow();
});

test("the supervisor can locate an unadmitted journal after marker restoration fails", () => {
  using db = fresh();
  let retainedRoot: string | undefined;
  try {
    expect(() =>
      db.transfer(undefined, (source, destination) => {
        renameSync(source, destination);
        retainedRoot = destination;
        mkdirSync(join(destination, "admitted"));
      }),
    ).toThrow(
      /Unadmitted installation retained at .*laranja-operator-.*[/]retained$/,
    );
    if (!retainedRoot) throw new Error("move failed");
    mkdirSync(join(retainedRoot, "attempt-123456"));
    using journal = reopenLauncher(retainedRoot, "attempt-123456");
    expect(journal.admitted()).toBe(false);
    expect(() => journal.run("DELETE FROM installation")).toThrow();
    expect(journal.query("SELECT ready FROM dispatch_ready").get()).toEqual({
      ready: 1,
    });
  } finally {
    if (retainedRoot)
      rmSync(dirname(retainedRoot), { recursive: true, force: true });
  }
});

test("a deferred bootstrap or closed session cannot retire the reopened serial journal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { records, original, host } = yield* setup(db);
      const { receipts, time } = yield* handoff(db, original);
      const deferred = beginEnrolment(db, records, receipts);
      using successor = db.reopen();
      expect((yield* Effect.exit(deferred))._tag).toBe("Failure");
      expect(host.stop).toThrow();
      expect(() => time.exclusive(() => undefined)).toThrow();
      retained(readReady(successor), original);
    }).pipe(Effect.scoped),
  ));

test("a child stop after close withdraws the supervisor marker", () => {
  using db = fresh();
  using held = db.transfer();
  held.launch((root, permit) => {
    using child = reopenLauncher(root, permit);
    expect(child.admitted()).toBe(true);
    child.close();
    expect(child.admitted()).toBe(false);
    quarantine(child);
    expect(child.admitted()).toBe(false);
    writeFileSync(join(root, "admitted"), "", { flag: "wx" });
  });
  using next = held.attach("manual-comparison");
  expect(next.admitted()).toBe(false);
  expect(() => readReady(next)).toThrow();
  expect(next.query("SELECT id FROM quarantine").get()).toBeNull();
  expect(() =>
    next.holdReplay(
      () => quarantine(next),
      () => readReady(next),
    ),
  ).toThrow("replay admission lost");
});

test("the transferred launcher permit admits one connection only", () => {
  using db = fresh();
  using held = db.transfer();
  held.launch((root, permit) => {
    expect(() => held.attach("manual-comparison")).toThrow(
      "operator journal in use",
    );
    using issued = reopenLauncher(root, permit);
    expect(issued.admitted()).toBe(true);
    expect(() => issued.reopen()).toThrow();
    {
      using replay = reopenLauncher(root, permit);
      expect(replay.admitted()).toBe(false);
      expect(() => readReady(replay)).toThrow();
      expect(() => replay.run("DELETE FROM installation")).toThrow();
    }
    expect(issued.admitted()).toBe(true);
    expect(readReady(issued).control.invitation).toBeNull();
  });
});

test.each(["removed", "surviving"])(
  "supervisor cleanup failure leaves active and fresh attachments withdrawn (%s marker)",
  (state) => {
    using db = fresh();
    let fail = true;
    using held = db.transfer((directory: string) => {
      if (fail) throw new Error("cleanup failed");
      rmSync(directory, { recursive: true, force: true });
    });
    using active = held.attach("manual-comparison");
    expect(held.owns(active)).toBe(true);
    const marker = join(dirname(active.filename), "admitted");
    if (state === "surviving") {
      rmSync(marker);
      mkdirSync(marker);
    }
    try {
      expect(() => held[Symbol.dispose]()).toThrow("cleanup failed");
    } finally {
      fail = false;
    }
    expect(existsSync(marker)).toBe(state === "surviving");
    expect(active.admitted()).toBe(false);
    expect(held.owns(active)).toBe(false);
    active.close();
    using next = held.attach("manual-comparison");
    expect(next.admitted()).toBe(false);
    expect(held.owns(next)).toBe(false);
    expect(() => next.run("UPDATE dispatch_ready SET ready=ready")).toThrow();
    expect(() => readReady(next)).toThrow();
  },
);

test.each(["removed", "surviving"])(
  "a thrown launch withdraws admission without a child result (%s marker)",
  (state) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        const root = dirname(custody.filename);
        const marker = join(root, "admitted");
        if (state === "surviving") {
          rmSync(marker);
          mkdirSync(marker);
        }
        expect(() => custody.launch("launch failure")).toThrow();
        expect(existsSync(marker)).toBe(state === "surviving");
        expect(() => custody.launch("committed")).toThrow();
        expect(() => custody.reconcile()).toThrow();
        {
          using serial = reopenLauncher(root);
          expect(serial.admitted()).toBe(false);
          expect(() => readReady(serial)).toThrow();
        }
        using current = custody.attach();
        expect(current.admitted()).toBe(false);
        expect(() => readReady(current)).toThrow();
      }).pipe(Effect.scoped),
    ),
);

test.each(["active", "withdrawn"])(
  "a launcher reopen cannot borrow supervisor evidence (%s)",
  (state) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        expect(custody.launch("committed")).toEqual({
          signal: "SIGKILL",
          reached: true,
        });
        expect(custody.reconcile()).toBe("committed");
        const root = dirname(custody.filename);
        if (state === "withdrawn") {
          using db = custody.attach();
          const marker = join(root, "admitted");
          rmSync(marker);
          mkdirSync(marker);
          expect(() => db.retire()).toThrow();
        }
        {
          using serial = reopenLauncher(root);
          expect(serial.admitted()).toBe(false);
          expect(() => readReady(serial)).toThrow();
          expect(() =>
            serial.run("UPDATE dispatch_ready SET ready=ready"),
          ).toThrow();
          const { receipts } = yield* handoff(serial, original);
          const result = yield* Effect.exit(custody.resume(serial, receipts));
          expect(result._tag).toBe("Failure");
          const bootstrap = yield* Effect.exit(
            beginEnrolment(serial, records, receipts),
          );
          expect(bootstrap._tag).toBe("Failure");
        }
        using current = custody.attach();
        expect(current.admitted()).toBe(state === "active");
        if (state === "withdrawn") expect(() => readReady(current)).toThrow();
        else retained(readReady(current), original);
      }).pipe(Effect.scoped),
    ),
  30_000,
);
