import { Clock, Effect } from "effect";
import { customFetch } from "jose";

import {
  finishManagedTest,
  reserveManagedTest,
} from "../../src/hosts/managed-runs.ts";
import { pin } from "../../tests/inputs-fixture.ts";
import { setup, trees } from "../../tests/managed-fixture.ts";
import { database, open } from "../../tests/managed-run-fixture.ts";
import { policy, sign, trackedKeyOptions } from "../../tests/site-fixture.ts";
import { PipelineBinding, readPipeline } from "./managed-pipeline.ts";
import { pipelineAccess } from "./pipeline-access.ts";

export const trackedAccess = pipelineAccess(trackedKeyOptions[customFetch]);
export const origin = "https://preview.example.org";
export const url = origin + "/pipeline";
export const selected = {
  ...setup,
  catalog: {
    ...setup.catalog,
    test: { required: true, approved: [{ command: "unit", report: null }] },
  },
};
export const binding = {
  destination: {
    origin,
    installationId: setup.installationId,
    serviceId: setup.serviceId,
    environment: "preview",
    pin,
  },
  policy: { ...policy, changeScope: pin.scope },
  setup: selected,
} satisfies typeof PipelineBinding.Encoded;
export type Host = Parameters<typeof readPipeline>[1];
export const request = (token: string, address = url) =>
  new Request(address, { headers: { "Cf-Access-Jwt-Assertion": token } });

export const fixture = Effect.gen(function* () {
  const file = yield* database;
  const run = yield* Effect.scoped(
    Effect.gen(function* () {
      const writer = yield* open(file);
      const host = {
        current: Effect.succeed(selected),
        read: trees(),
        eligible: () => true,
      };
      const first = yield* reserveManagedTest(writer, host);
      if (first.status !== "reserved")
        return yield* Effect.die("Missing reservation");
      const { run } = first;
      yield* finishManagedTest(writer, host, {
        run,
        result: {
          key: run.key,
          head: run.pin.revision,
          result: "failed",
          durationMs: 412,
        },
      });
      return run;
    }),
  );
  const db = yield* open(file);
  db.exec("PRAGMA query_only=ON");
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const claims = { iat: now, exp: now + 60 };
  const signed = (id: string) => Effect.promise(() => sign(id, claims));
  const reader = yield* signed("reader");
  const users: string[] = [];
  const host: Host = {
    current: () => binding,
    verify: trackedAccess,
    permitted: (who, target) =>
      (who === "user:reader" || who === "service:bot.access") &&
      target.serviceId === binding.destination.serviceId &&
      target.installationId === binding.destination.installationId,
    canDiscloseHistory: (who, target) =>
      (who === "user:reader" || who === "service:bot.access") &&
      target.installationId === binding.destination.installationId &&
      target.serviceId === binding.destination.serviceId,
    reader: (who) => {
      users.push(who);
      return {
        read: trees(),
        canDiscloseAttempt: (_, entry) => entry.run.id === run.id,
        eligible: (_, entry) =>
          entry.action === "reuse" &&
          entry.run.id === run.id &&
          entry.result.durationMs === 412 &&
          entry.result.result === "failed",
        authorizedHistory: (_, key) => key?.fingerprint === run.key.fingerprint,
        confirmedHistory: (_, _key, chain) =>
          chain.run?.id === run.id &&
          chain.previous === null &&
          chain.result?.result === "failed",
      };
    },
  };
  return { db, now, signed, reader, users, host, run };
});
