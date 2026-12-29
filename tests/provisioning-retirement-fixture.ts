import { Clock, Context, Effect, Schema } from "effect";

import { OwnerControl, verifiedFirstOwner } from "../src/hosts/first-owner.ts";
import { InstallationRoleVerifier } from "../src/hosts/installation-roles.ts";
import {
  ProvisioningAudit,
  ProvisioningCheckpoint,
  ProvisioningHistory,
  provisioningHistoryDigest,
  verifyProvisioningRetirement,
} from "../src/hosts/provisioning-retirement.ts";
import {
  readInstalledPlatform,
  InstallationVerifier,
  VerificationPin,
  verifyInstallation,
} from "../src/hosts/verify-installation.ts";
import { target } from "./installation-fixture.ts";
import { scope, type setup } from "./installation-roles-fixture.ts";
import { trackedAccess } from "./site-fixture.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
// Start from the original setup epoch and clock, before either advances.
export const retireProvisioner = Effect.fnUntraced(function* (
  instance: Effect.Success<ReturnType<typeof setup>>,
  steps = 1,
) {
  const {
    pin,
    inventory,
    clock,
    now,
    advanceEpoch,
    challenge,
    roleVerifier,
    calls,
    verifier: verification,
    visitor,
    login,
  } = instance;
  const installation = yield* verifyInstallation(target).pipe(
    Effect.provideService(InstallationVerifier, verification),
    Effect.provideContext(visitor),
    Effect.provideService(Clock.Clock, clock),
  );
  const owner = yield* verifiedFirstOwner.pipe(
    Effect.provideContext(visitor),
    Effect.provideService(Clock.Clock, clock),
  );
  const checkedAt = yield* clock.currentTimeMillis;
  const { principal, credential, holders } = inventory.provisioner;
  const issuedAt = (now - 90) * 1000;
  const revokedAt = checkedAt + 500;
  const confirmedAt = revokedAt + 1;
  const verified = {
    pin: yield* Schema.decodeEffect(VerificationPin)(pin),
    installation,
    owner,
    checkedAt,
  };
  const span = {
    account: target.account,
    principal,
    credential,
    holders,
    workloadReadable: false,
  } as const;
  const boundary = checkedAt - 30_000;
  const spans = [
    { position: 1, from: issuedAt, until: boundary, ...span },
    { position: 2, from: boundary, until: checkedAt, ...span },
    { position: 3, from: checkedAt, until: confirmedAt, ...span },
  ] as const;
  const history = {
    verified,
    spans,
    terminal: { at: confirmedAt, ...span },
  } satisfies typeof ProvisioningHistory.Encoded;
  const bytes = encode(history);
  for (let i = 0; i < steps; i++) advanceEpoch();
  const retired = yield* Schema.decodeUnknownEffect(VerificationPin)(
    verification.current(),
  );
  const checkpoint = {
    pin: retired,
    principal,
    credential,
    issuedAt,
    revokedAt,
    verifiedEpoch: pin.epoch,
    transition: "retirement-only",
    confirmedAt,
    state: "revoked",
    through: spans.length,
    historyDigest: provisioningHistoryDigest(bytes),
  } as const satisfies typeof ProvisioningCheckpoint.Encoded;
  yield* clock.setTime((now + 1) * 1000);
  const service: typeof InstallationRoleVerifier.Service = {
    ...roleVerifier,
    challenge: challenge((role) => role, { iat: now + 1, exp: now + 31 }),
  };
  const readOwner = Effect.gen(function* () {
    const origin = "https://" + target.host;
    const visitorRequest = new Request(origin, {
      headers: { Origin: origin, "Cf-Access-Jwt-Assertion": yield* login(1) },
    });
    return yield* readInstalledPlatform(visitorRequest, { scope }).pipe(
      Effect.provideService(OwnerControl, {
        ...Context.get(visitor, OwnerControl),
        verify: trackedAccess,
      }),
      Effect.provideService(InstallationVerifier, verification),
      Effect.provideContext(visitor),
      Effect.provideService(Clock.Clock, clock),
    );
  });
  const run = (
    audit: Partial<typeof ProvisioningAudit.Service> = {},
    changes: Partial<typeof InstallationRoleVerifier.Service> = {},
    host: Partial<typeof InstallationVerifier.Service> = {},
  ) =>
    verifyProvisioningRetirement.pipe(
      Effect.provideService(ProvisioningAudit, {
        current: () => checkpoint,
        history: () => bytes,
        ...audit,
      }),
      Effect.provideService(InstallationRoleVerifier, {
        ...service,
        ...changes,
      }),
      Effect.provideService(InstallationVerifier, { ...verification, ...host }),
      Effect.provideContext(visitor),
      Effect.provideService(Clock.Clock, clock),
    );
  return {
    run,
    calls,
    history,
    bytes,
    checkpoint,
    inventory,
    service,
    verification,
    now,
    readOwner,
  };
});
