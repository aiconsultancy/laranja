import { expect } from "bun:test";
import { ok } from "node:assert";
import { randomBytes } from "node:crypto";

import { Clock, Effect, Layer, Redacted } from "effect";
import type { JWTPayload } from "jose";

import { claimFirstOwner } from "../src/hosts/first-owner.ts";
import {
  InstallationIdentities,
  InstallationRoleVerifier,
  verifyInstallationRoles,
} from "../src/hosts/installation-roles.ts";
import { InstallationError } from "../src/hosts/installation.ts";
import {
  InstallationVerifier,
  type VerificationPin,
} from "../src/hosts/verify-installation.ts";
import { request } from "./first-owner-fixture.ts";
import { pin as base } from "./installation-fixture.ts";
import { fresh, readReady } from "./provision-installation-fixture.ts";
import { handoff, install } from "./provision-owner-fixture.ts";
import { sign, signingKeys } from "./site-fixture.ts";
import { observedInstallation } from "./verify-installation-fixture.ts";

type Verifier = typeof InstallationRoleVerifier.Service;
type Role = Parameters<Verifier["challenge"]>[0];
export const scope = "studio/laranja/production";
const platform = { scope, name: "Laranja", team: "Platform" } as const;
export const roles = ["builder", "runner", "updater", "observer"] as const;
export const setup = Effect.fnUntraced(function* (
  db: ReturnType<typeof fresh>,
  pending = false,
  artifacts?: Pick<
    typeof VerificationPin.Encoded.release,
    "cliDigest" | "moduleDigest" | "coordinatorDigest" | "revision"
  >,
) {
  const binary = { ...base, cliDigest: artifacts?.cliDigest ?? base.cliDigest };
  const { original, now, login, clock, at } = yield* install(db, binary);
  const instance = yield* handoff(db, original, () => binary);
  const visitor = yield* Layer.build(instance.visitor);
  if (!pending)
    expect(
      yield* claimFirstOwner(request(yield* login(1))).pipe(
        Effect.provideContext(visitor),
        at,
      ),
    ).toBe("claimed");
  const invitation = readReady(db).control.invitation;
  ok(invitation);
  const { expected, measurement } = observedInstallation(
    invitation.reservation,
    now * 1000,
  );
  const release = { ...expected.release, ...artifacts };
  let changes = 0;
  const epoch = () => instance.epoch() + changes;
  const current = () => ({
    ...expected,
    release,
    platform,
    epoch: epoch(),
  });
  const pin = current();
  const probe: typeof InstallationVerifier.Service.probe = (_, probeId) =>
    Effect.map(Clock.currentTimeMillis, (time) => ({
      ...measurement,
      probeId,
      epoch: epoch(),
      startedAt: time,
      finishedAt: time,
      serving: release,
      project: { ...measurement.project, release, platform },
    }));
  const access = (
    role: Role,
    operation: "build" | "supervise" | "recover" | "observe",
  ) =>
    ({
      principal: "service:" + role + ".access",
      credential: String(roles.indexOf(role) + 1).repeat(32),
      holders: [role],
      scopes: [scope],
      operations: [operation],
      state: "active",
      expiresAt: (now + 120) * 1000,
    }) as const;
  const inventory = {
    pin,
    greatestSecond: invitation.greatestSecond,
    provisioner: {
      principal: "service:bootstrap.access",
      credential: "a".repeat(32),
      holders: ["provisioner"],
      scopes: [],
      operations: [],
    },
    workload: {
      principal: "service:web.access",
      credential: "b".repeat(32),
      holders: ["workload"],
      scopes: [],
      operations: [],
    },
    builder: access("builder", "build"),
    runner: access("runner", "supervise"),
    updater: access("updater", "recover"),
    observer: access("observer", "observe"),
  } as const satisfies typeof InstallationIdentities.Encoded;
  // Resolve the synthetic secret at the issuer. Caller labels never select the
  // signed principal or the actual grants. Only public IDs enter assertions.
  const secrets = new Map(
    roles.map(
      (role) => [role, Redacted.make(randomBytes(32).toString("hex"))] as const,
    ),
  );
  const provider = new Map(
    [...secrets].map(
      ([role, secret]) => [Redacted.value(secret), role] as const,
    ),
  );
  const calls: {
    role: Role;
    id: Parameters<Verifier["challenge"]>[1];
    response: Redacted.Redacted<string>;
  }[] = [];
  const challenge =
    (
      use: (role: Role) => Role,
      patch: JWTPayload = {},
    ): Verifier["challenge"] =>
    (requested, id) =>
      Effect.gen(function* () {
        const credential = secrets.get(use(requested));
        const role = credential && provider.get(Redacted.value(credential));
        if (!role) return yield* InstallationError.make({ reason: "evidence" });
        const response = Redacted.make(
          yield* Effect.promise(() =>
            sign("", {
              common_name: role + ".access",
              iat: now,
              exp: now + 30,
              role,
              probeId: id,
              pin: current(),
              access: inventory[role],
              ...patch,
            }),
          ),
        );
        calls.push({ role, id, response });
        return response;
      });
  const prove = challenge((role) => role);
  const fetchKeys: Verifier["fetchKeys"] = async (url) => {
    expect(url).toBe(invitation.reservation.issuer + "/cdn-cgi/access/certs");
    return Response.json(signingKeys);
  };
  const verifier = InstallationVerifier.of({ current, probe });
  const roleVerifier = InstallationRoleVerifier.of({
    current: () => ({
      ...inventory,
      pin: current(),
      greatestSecond: readReady(db).control.invitation?.greatestSecond,
    }),
    fetchKeys,
    challenge: prove,
  });
  const run = (
    changes: Partial<Verifier> = {},
    installation: Partial<typeof InstallationVerifier.Service> = {},
    source: Clock.Clock = clock,
  ) =>
    verifyInstallationRoles.pipe(
      Effect.provideService(InstallationVerifier, {
        ...verifier,
        ...installation,
      }),
      Effect.provideService(InstallationRoleVerifier, {
        ...roleVerifier,
        ...changes,
      }),
      Effect.provideContext(visitor),
      Effect.provideService(Clock.Clock, source),
    );
  return {
    advanceEpoch: () => {
      changes++;
    },
    visitor,
    verifier,
    roleVerifier,
    calls,
    run,
    challenge,
    prove,
    inventory,
    now,
    probe,
    pin,
    clock,
    original,
    login,
    at,
    fetchKeys,
  };
});
