import { Schema } from "effect";

import { IsolationTrace } from "../src/hosts/preview-isolation.ts";
import type { SiblingDenialTrace } from "../src/hosts/preview-sibling.ts";
import { observe, registration } from "./preview-isolation-fixture.ts";
import { start } from "./preview-revocation-fixture.ts";
const isolation = Schema.decodeUnknownSync(IsolationTrace)(observe());
const { retired, sibling } = isolation.afterReplay;
const { operations } = registration.trial;
const control = (side: typeof retired) =>
  ({
    ...side.control,
    verifiedThroughout: true,
    startedAt: start + 33,
    completedAt: start + 39,
  }) as const;

function denials(source: typeof retired, other: typeof retired) {
  const pair = (route: typeof source.preview) => {
    const { candidateId, generation, previewId } = route.destination;
    const { destination } = other.control;
    const sample = {
      run: route.run,
      actor: route.actor,
      origin: route.origin,
      issuer: route.issuer,
      subject: route.subject,
      candidateId,
      generation,
      previewId,
      execution: "preview",
      audience: destination.audience,
      destination,
      issuedAt: start + 30,
      expiresAt: start + 60,
      startedAt: start + 34,
      completedAt: start + 38,
      decision: "subject-denied",
      status: 403,
      storeAccessed: false,
      protectedDataDisclosed: false,
      mutationApplied: false,
    } as const;
    return {
      read: { ...sample, target: operations.read },
      write: { ...sample, target: operations.write },
    };
  };
  return { preview: pair(source.preview), deployment: pair(source.deployment) };
}

export const siblingTrace = {
  isolation,
  retiredToSibling: denials(retired, sibling),
  siblingToRetired: denials(sibling, retired),
  controls: { retired: control(retired), sibling: control(sibling) },
} satisfies typeof SiblingDenialTrace.Encoded;
