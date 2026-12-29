import type { OwnerReservation } from "../src/hosts/first-owner.ts";
import type {
  InstallationMeasurement,
  VerificationPin,
} from "../src/hosts/verify-installation.ts";
import { pin, target } from "./installation-fixture.ts";

export function observedInstallation(
  reservation: typeof OwnerReservation.Encoded,
  at: number,
  cliDigest = pin.cliDigest,
) {
  const release = {
    account: target.account,
    host: target.host,
    version: target.version,
    plan: reservation.plan,
    cliDigest,
    moduleDigest: "e".repeat(64),
    coordinatorDigest: "f".repeat(64),
    revision: "c".repeat(40),
    gatewayVersion: "12345678-0000-4000-8000-0123456789ab",
  };
  const expected = {
    epoch: 1,
    release,
    alternates: ["https://edge.example.org", "https://preview.example.org"],
  } satisfies typeof VerificationPin.Encoded;
  const { issuer, audience, provider } = reservation;
  const measurement = {
    probeId: "a".repeat(32),
    epoch: 1,
    startedAt: at,
    finishedAt: at,
    serving: release,
    health: {
      status: 200,
      api: "ready",
      dashboard: "ready",
      coordinator: "ready",
      gatewayVersion: release.gatewayVersion,
    },
    challenge: {
      anonymous: true,
      status: 302,
      application: { issuer, audience, provider, host: target.host },
    },
    denied: [
      {
        origin: expected.alternates[1],
        status: 403,
        verifiedPolicyDenial: true,
      },
      {
        origin: expected.alternates[0],
        status: 403,
        verifiedPolicyDenial: true,
      },
    ],
    project: { release, selfManaged: true, protected: true },
  } satisfies typeof InstallationMeasurement.Encoded;
  return { expected, measurement };
}
