import type { Database } from "bun:sqlite";
import { expect } from "bun:test";

import { Clock, Effect } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import { owner, signed } from "./incident-fixture.ts";
import { rebuildSignedIncident } from "./incident-journal.ts";
import { type Inbox, readIncidentNotice } from "./incident-notice.ts";
import { agent, human, runner } from "./signed-fixture.ts";

export const setup = Effect.fnUntraced(function* (
  db: Database,
  middle?: "observer" | "issuer" | "audience" | "original",
  mode?: "rollback",
  time: "system" | "tracked" = "system",
) {
  const {
    store,
    submit,
    registration,
    recipientToken,
    verify,
    clock,
    now,
    report,
    replacement,
    successor,
    transfers,
  } = yield* signed(db, mode, time);
  expect(
    yield* submit(store, undefined, {
      ...report,
      sample: { ...report.sample, at: now - 10_000 },
    }),
  ).toBe("recorded");
  if (middle) {
    const { rules } = registration;
    const changed =
      middle === "observer"
        ? {
            rules: {
              ...rules,
              observer: replacement,
              expiries: [
                ...rules.expiries,
                { principal: replacement, expires: now + 60_000 },
              ],
            },
            token: successor,
          }
        : undefined;
    const transfer =
      middle === "issuer"
        ? transfers[0]
        : middle === "audience"
          ? transfers[1]
          : undefined;
    const updated = changed?.rules ?? {
      ...rules,
      policy: { ...rules.policy, ...transfer?.policy },
    };
    const sample = { ...report.sample, id: hash("middle") };
    expect(
      yield* submit(
        store,
        () => ({ ...registration, rules: updated }),
        { ...report, sample },
        changed?.token ?? transfer?.token,
      ),
    ).toBe("recorded");
  }
  const restarted = {
    ...report,
    sample: {
      ...report.sample,
      id: hash("restart"),
      at: now,
      signal: {
        kind: "termination",
        reason: "Error",
        restarts: 4,
        exitCode: 1,
      },
    },
  };
  expect(yield* submit(store, undefined, restarted)).toBe("recorded");
  const summary = rebuildSignedIncident(store, owner, registration);
  if (typeof summary === "string")
    return yield* Effect.die("expected authenticated incident");
  const { id } = summary;
  const team = "support";
  const rules = {
    ...registration.rules,
    expiries: [
      ...registration.rules.expiries,
      { principal: agent, expires: now + 60_000 },
    ],
    policy: {
      ...registration.rules.policy,
      members: [
        { team, principal: human },
        { team, principal: agent },
        { team, principal: runner },
      ],
      grants: [{ team, production: "Viewer", preview: null }],
    },
  } satisfies typeof Inbox.Encoded.registration.rules;
  const inbox = {
    id,
    team,
    recipient: human,
    registration: { ...registration, rules },
  };
  const read = (
    recipient: string,
    resolve: () => unknown,
    source = store,
    time: Clock.Clock = clock,
  ) =>
    recipientToken(recipient).pipe(
      Effect.flatMap((token) =>
        readIncidentNotice(
          source,
          owner,
          resolve,
          verify,
          new Request("https://coordinator.example.org", {
            headers: { "Cf-Access-Jwt-Assertion": token },
          }),
        ),
      ),
      Effect.provideService(Clock.Clock, time),
    );
  return {
    read,
    inbox,
    rules,
    team,
    store,
    now,
    clock,
    verify,
    recipientToken,
    report,
    submit,
  };
});
