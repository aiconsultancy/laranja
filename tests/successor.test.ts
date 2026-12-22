import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DateTime, Effect, Schema, type Brand } from "effect";

import {
  Lease,
  decide,
  pollWait,
  Site,
  singleRunner,
} from "../src/hosts/successor.ts";
import { Revision } from "../src/preview-plan/index.ts";
type Has<B extends string, T extends Brand.Brand<B>> = T;
export type Contract = [
  Has<"LeaseNonce", typeof Lease.Type.nonce>,
  Has<"ZoneId", typeof Site.Type.zone_id>,
  Has<"PreviewZone", typeof Site.Type.zone>,
  Has<"PreviewLifetimeSeconds", typeof Site.Type.ttl_seconds>,
];
const head = Revision.make("a".repeat(40)),
  other = Revision.make("b".repeat(40));
const current = Schema.decodeSync(Lease)({
  nonce: "d".repeat(32),
  branch: "main",
  head,
  phase: "ready",
  fingerprint: "a".repeat(64),
  digest: "b".repeat(64),
  expires: 1000,
  account: "a".repeat(32),
  zone: "example.org",
});
test("an unchanged preview is reused, an interrupted setup resumes and retirement wins", () => {
  expect(decide(undefined, head, DateTime.makeUnsafe(0))).toBe("dispatch");
  expect(decide(undefined, null, DateTime.makeUnsafe(0))).toBe("idle");
  expect(decide(current, head, DateTime.makeUnsafe(100))).toBe("ready");
  expect(
    decide({ ...current, phase: "starting" }, head, DateTime.makeUnsafe(100)),
  ).toBe("resume");
  expect(
    decide({ ...current, phase: "retiring" }, head, DateTime.makeUnsafe(100)),
  ).toBe("retire");
  for (const tip of [null, other])
    expect(decide(current, tip, DateTime.makeUnsafe(100))).toBe("retire");
  expect(decide(current, head, DateTime.makeUnsafe(1000))).toBe("retire");
  const retired = { ...current, phase: "retired" as const };
  expect(decide(retired, head, DateTime.makeUnsafe(1200))).toBe("idle");
  expect(decide(retired, other, DateTime.makeUnsafe(1200))).toBe("dispatch");
});
test("reject path traversal, wildcards, excessive lifetimes and malformed state", () => {
  expect(Schema.is(Lease)({ ...current, nonce: "../production" })).toBe(false);
  expect(Schema.is(Lease)({ ...current, phase: "destroy" })).toBe(false);
  const site = {
    account_id: "a".repeat(32),
    zone_id: "b".repeat(32),
    zone: "example.org",
    team: "team",
    reviewer_email: "viewer@example.org",
    reviewer_subject: "example",
    ttl_seconds: 3600,
  };
  expect(Schema.encodeSync(Site)(Schema.decodeSync(Site)(site))).toEqual(site);
  expect(Schema.encodeSync(Lease)(Schema.decodeSync(Lease)(current))).toEqual(
    current,
  );
  expect(Schema.is(Site)({ ...site, zone_id: "invalid" })).toBe(false);
  expect(Schema.is(Site)({ ...site, zone: "*.example.org" })).toBe(false);
  expect(Schema.is(Site)({ ...site, ttl_seconds: 86401 })).toBe(false);
});

test("a second dispatcher cannot race a live job and the lock is released after failure", () => {
  const root = mkdtempSync(join(tmpdir(), "laranja-controller-"));
  const once = singleRunner(root, Effect.succeed(1));
  return Effect.runPromise(
    Effect.gen(function* () {
      expect((yield* Effect.flip(singleRunner(root, once))).phase).toBe(
        "lifecycle",
      );
      expect(yield* once).toBe(1);
      chmodSync(root, 0o755);
      expect((yield* Effect.flip(once)).phase).toBe("lifecycle");
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => rmSync(root, { recursive: true, force: true })),
      ),
    ),
  );
});
test("an active lease bounds the retry delay even during a Git outage", () => {
  const now = DateTime.makeUnsafe(500);
  expect(
    pollWait(
      { ...current, expires: Lease.fields.expires.make(5500) },
      now,
      300,
    ),
  ).toBe(5000);
  expect(pollWait(current, DateTime.makeUnsafe(1100), 300)).toBe(1000);
  expect(pollWait({ ...current, phase: "retiring" }, now, 300)).toBe(300000);
});
