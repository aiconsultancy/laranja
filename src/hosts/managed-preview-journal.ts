import type { DatabaseSync } from "node:sqlite";

import { Effect, Option, Schema } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import {
  exportManagedPreview,
  importManagedPreview,
  ManagedPreviewReservationPin,
} from "./managed-preview-file.ts";
import { ManagedPreview } from "./managed-preview.ts";
import { managedStore } from "./managed-store.ts";

type Reservation = typeof ManagedPreview.Type;
type Pin = typeof ManagedPreviewReservationPin.Type;
type Selection = {
  readonly current: unknown;
  readonly reserved: unknown;
  readonly catalog: unknown;
};
type Host = {
  // The trusted operator holds the complete setup and policy stable until
  // delivery. Only allow insertion for an independently fresh reservation.
  readonly canRead: (reservation: Reservation) => boolean;
  readonly canCreate: (reservation: Reservation, pin: Pin) => boolean;
};
const denied = () => PlanError.make({ phase: "grant" });
const mismatch = () => PlanError.make({ phase: "mismatch" });
const decode = Schema.decodeUnknownOption(ManagedPreviewReservationPin);
const reservation = (input: unknown) =>
  Schema.decodeUnknownEffect(ManagedPreview)(input, {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(() => PlanError.make({ phase: "evidence" })));

function allowed(check: () => boolean) {
  try {
    return check() === true;
  } catch {
    return false;
  }
}
const authorize = Effect.fnUntraced(function* (host: Host, reserved: unknown) {
  const preview = Object.freeze(yield* reservation(reserved));
  if (!allowed(() => host.canRead(preview))) return yield* denied();
  return preview;
});

// A failed comparison can disclose as much as a successful read.
const disclosure = (host: Host, preview: Reservation) => (failure: PlanError) =>
  failure.phase === "grant" || allowed(() => host.canRead(preview))
    ? failure
    : denied();

// Provision once. Never recreate a lost table during recovery.
export const initializePreviewPins = (db: DatabaseSync) =>
  managedStore(db, () =>
    db.exec(
      "CREATE TABLE main.preview_pins (operation TEXT PRIMARY KEY, fingerprint TEXT NOT NULL) STRICT",
    ),
  );

function read(db: DatabaseSync, operation: Reservation["operation"]) {
  const row = db
    .prepare("SELECT fingerprint FROM main.preview_pins WHERE operation = ?")
    .get(operation);
  return row ? Option.getOrThrow(decode(row["fingerprint"])) : undefined;
}

export const retainManagedPreview = Effect.fn("hosts.retainManagedPreview")(
  function* (
    db: DatabaseSync,
    host: Host,
    { current, reserved, catalog }: Selection,
    overrides?: unknown,
  ) {
    const preview = yield* authorize(host, reserved);
    const { operation } = preview;
    const { manifest, fingerprint } = yield* exportManagedPreview(
      current,
      preview,
      catalog,
      overrides,
    ).pipe(Effect.mapError(disclosure(host, preview)));
    const result = yield* managedStore(db, () => {
      if (!allowed(() => host.canRead(preview))) return "denied";
      let pin = read(db, operation);
      if (!pin) {
        const insert = db.prepare(
          "INSERT INTO main.preview_pins VALUES (?, ?) ON CONFLICT(operation) DO NOTHING",
        );
        if (
          !allowed(() => host.canCreate(preview, fingerprint)) ||
          !allowed(() => host.canRead(preview))
        )
          return "denied";
        insert.run(operation, fingerprint);
        pin = read(db, operation);
      }
      if (!allowed(() => host.canRead(preview))) return "denied";
      return pin === fingerprint ? "saved" : "conflict";
    }).pipe(Effect.mapError(disclosure(host, preview)));
    if (result === "denied") return yield* denied();
    if (result !== "saved") return yield* mismatch();
    return manifest;
  },
);

export const reopenManagedPreview = Effect.fn("hosts.reopenManagedPreview")(
  function* (
    db: DatabaseSync,
    host: Host,
    { current, reserved, catalog }: Selection,
    manifest: string,
  ) {
    const preview = yield* authorize(host, reserved);
    const { operation } = preview;
    const retained = yield* managedStore(db, () =>
      allowed(() => host.canRead(preview)) ? read(db, operation) : null,
    ).pipe(Effect.mapError(disclosure(host, preview)));
    if (retained === null) return yield* denied();
    if (!retained) return yield* mismatch();
    const plan = yield* importManagedPreview(
      current,
      preview,
      catalog,
      retained,
      manifest,
    ).pipe(Effect.mapError(disclosure(host, preview)));
    const final = yield* managedStore(db, () => {
      if (!allowed(() => host.canRead(preview))) return null;
      const pin = read(db, operation);
      return allowed(() => host.canRead(preview)) ? pin : null;
    }).pipe(Effect.mapError(disclosure(host, preview)));
    if (final === null) return yield* denied();
    if (final !== retained) return yield* mismatch();
    return plan;
  },
);
