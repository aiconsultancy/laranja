import { Clock, Effect, Layer, Schema } from "effect";
import type { JWTPayload } from "jose";

import {
  firstOwnerKey,
  InvitationOperator,
  InvitationTime,
  OwnerControl,
  type OwnerReservation,
} from "../src/hosts/first-owner.ts";
import {
  inspectInstallation,
  installedOwner,
  InstallationReader,
} from "../src/hosts/installation.ts";
import type { Store } from "../src/hosts/store.ts";
import {
  target,
  empty,
  inventory,
  reader,
  pin,
} from "./installation-fixture.ts";
import { authorize, fixture, sign } from "./site-fixture.ts";

export const immediate = (store: Store): typeof OwnerControl.Service.store => ({
  get: (key) => store.get(key),
  submitNow: (key, value, etag, guard) => {
    const options = { onlyIf: { etagMatches: etag } };
    if (!guard()) return undefined;
    return {
      completion: store.put(key, value, options).then((result) => {
        if (
          result === null ||
          (result instanceof Response && result.status === 412)
        )
          return "conflict";
        if (
          result &&
          typeof result === "object" &&
          Object.getPrototypeOf(result) === Object.prototype &&
          Object.keys(result).length === 0
        )
          return "applied";
        throw new Error("unknown outcome");
      }),
    };
  },
});
export const bootstrap = Effect.fnUntraced(function* () {
  const { env, values } = fixture();
  const store = env.STORE;
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const first = yield* inspectInstallation(target).pipe(
    Effect.provide(reader(empty)),
  );
  if (first.state !== "new")
    return yield* Effect.die("expected a fresh installation");
  const { plan } = first;
  const complete = {
    ...empty,
    journal: { plan, phase: "complete" },
    resources: inventory(plan),
  } as const;
  const installed = yield* installedOwner(target).pipe(
    Effect.provide(reader(complete)),
  );
  const reservation: typeof OwnerReservation.Encoded = {
    ...installed,
    openedAt: now - 60,
    expiresAt: now + 600,
  };
  const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
  const pending = yield* encode({ reservation, state: "pending" });
  values.set(firstOwnerKey, pending);
  const login = (extra: JWTPayload = {}, subject = "owner") =>
    Effect.promise(() =>
      sign(subject, {
        email_verified: true,
        identity_provider_id: reservation.provider,
        auth_time: now - 1,
        iat: now,
        ...extra,
      }),
    );
  // A new service on each restart, backed by the same synthetic durable state.
  const journal = new Map([[firstOwnerKey, now - 3600]]);
  let locked = false;
  const time = () =>
    Layer.succeed(
      InvitationTime,
      InvitationTime.of({
        exclusive(run) {
          if (locked) throw new Error("installation busy");
          locked = true;
          try {
            return run((observed) => {
              const prior = journal.get(firstOwnerKey);
              if (prior === undefined || prior >= observed) return prior;
              journal.set(firstOwnerKey, observed);
              return journal.get(firstOwnerKey);
            });
          } finally {
            locked = false;
          }
        },
      }),
    );
  const layer = (
    storage: Store = store,
    expected = reservation,
    read: typeof InstallationReader.Service.read = () =>
      Effect.succeed<unknown>(complete),
  ) =>
    Layer.mergeAll(
      time(),
      Layer.succeed(InstallationReader, InstallationReader.of({ pin, read })),
      Layer.succeed(
        OwnerControl,
        OwnerControl.of({
          store: immediate(storage),
          verify: authorize,
          reservation: expected,
        }),
      ),
    );
  const operator = (
    storage: Store = store,
    expected = reservation,
    read = () => Effect.succeed<unknown>(complete),
  ) =>
    Layer.mergeAll(
      time(),
      Layer.succeed(InstallationReader, InstallationReader.of({ pin, read })),
      Layer.succeed(
        InvitationOperator,
        InvitationOperator.of({
          store: immediate(storage),
          reservation: expected,
        }),
      ),
    );
  return {
    store,
    values,
    journal,
    locked: () => locked,
    pending,
    reservation,
    now,
    login,
    layer,
    operator,
    complete,
  };
});
export const request = (jwt: string, host = target.host) =>
  new Request("https://" + host + "/_claim", {
    method: "POST",
    headers: {
      Origin: "https://" + host,
      "Cf-Access-Jwt-Assertion": jwt,
      "Cf-Access-Authenticated-User-Email": target.owner,
    },
  });

export const atClaimDispatch = (
  clock: Clock.Clock,
  verification: number,
  dispatch: number | (() => number) = verification,
) => {
  let sampled = 0;
  return Effect.provideService(Clock.Clock, {
    currentTimeMillis: Effect.succeed(verification * 1000),
    currentTimeMillisUnsafe: () =>
      sampled++ < 2
        ? verification * 1000
        : (typeof dispatch === "number" ? dispatch : dispatch()) * 1000,
    currentTimeNanos: clock.currentTimeNanos,
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    sleep: (duration) => clock.sleep(duration),
  });
};
