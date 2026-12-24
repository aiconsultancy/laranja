import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { bundleDigest, hash } from "../../src/hosts/import-site.ts";
import { Evidence, ReleaseCommand } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { Scope } from "./environment.ts";
import {
  ActiveCandidate,
  activeCandidateKey,
  staticArtifactKey,
  verifiedEvidenceKey,
  verifyCandidate,
} from "./proof.ts";

const now = 100;
const scope = Scope.make("example/demo/staging");
const currentKey = activeCandidateKey(scope);
const encodeActive = Schema.encodeEffect(
  Schema.fromJsonString(ActiveCandidate),
);
const encodeEvidence = Schema.encodeEffect(Schema.fromJsonString(Evidence));
const encodeCommand = Schema.encodeEffect(
  Schema.fromJsonString(ReleaseCommand),
);

const fixture = Effect.fnUntraced(function* () {
  const html = "<p>Ready to ship</p>";
  const release = bundleDigest(new TextEncoder().encode(html), null);
  const proof = yield* Schema.decodeEffect(Evidence)({
    action: "register",
    generation: 17,
    candidateHead: hash("candidate revision").slice(0, 40),
    verifier: "user:check",
    receipt: {
      key: hash("preview key").slice(0, 32),
      artifactDigest: release,
      changeId: "example",
      version: 1,
      proposalDigest: hash("proposal"),
      // The gateway allows verification against an older preview with the same bytes.
      head: hash("preview revision").slice(0, 40),
      root: ".",
      expires: now + 1,
    },
  });
  const evidenceBody = yield* encodeEvidence(proof);
  const current = yield* Schema.decodeEffect(ActiveCandidate)({
    scope,
    generation: 17,
    receipt: proof.receipt,
    currentHead: proof.candidateHead,
    evidence: hash(evidenceBody),
    compatible: true,
  });
  const id = hash(
    yield* encodeCommand({
      action: "promote",
      key: proof.receipt.key,
      candidateHead: proof.candidateHead,
      generation: proof.generation,
      evidence: current.evidence,
    }),
  );
  const artifactKey = staticArtifactKey(scope, release);
  const archiveKey = verifiedEvidenceKey(scope, current.evidence);
  const files = new Map([
    [currentKey, yield* encodeActive(current)],
    [archiveKey, evidenceBody],
    [artifactKey, html],
  ]);
  const bucket = {
    get(key: string) {
      const body = files.get(key);
      if (body === undefined) return Promise.resolve(null);
      const bytes = new TextEncoder().encode(body);
      return Promise.resolve({
        size: bytes.byteLength,
        arrayBuffer: () => Promise.resolve(bytes.buffer),
      });
    },
  } satisfies Parameters<typeof verifyCandidate>[0];
  const target = yield* Schema.decodeEffect(Target)({
    scope,
    operation: "promotion-18",
    generation: current.generation,
    plan: { id, kind: "static", release, evidence: current.evidence },
  });
  return { files, bucket, target, current, proof, archiveKey, artifactKey };
});

test("verifies the gateway wire format and returns the full proof", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { bucket, target, current, proof } = yield* fixture();
      expect(yield* verifyCandidate(bucket, target, now)).toEqual({
        expires: current.receipt.expires,
        generation: target.generation,
        id: current.evidence,
        promotionId: target.plan.id,
        release: proof.receipt.artifactDigest,
        verifier: proof.verifier,
      });
    }),
  ));

test("scopes the lookup and requires the actual base generation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { files, bucket, target, current } = yield* fixture();
      const foreign = { ...target, scope: Scope.make("example/demo/other") };
      expect(
        (yield* Effect.flip(verifyCandidate(bucket, foreign, now))).reason,
      ).toBe("missing");
      files.set(
        activeCandidateKey(foreign.scope),
        yield* encodeActive(current),
      );
      expect(
        (yield* Effect.flip(verifyCandidate(bucket, foreign, now))).reason,
      ).toBe("invalid");

      const changed = Target.make({
        ...target,
        generation: Target.fields.generation.make(target.generation + 1),
      });
      expect(
        (yield* Effect.flip(verifyCandidate(bucket, changed, now))).reason,
      ).toBe("stale");
    }),
  ));

test("requires an unexpired compatible receipt for the independently current head", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { files, bucket, target, current } = yield* fixture();
      expect(
        (yield* Effect.flip(
          verifyCandidate(bucket, target, current.receipt.expires),
        )).reason,
      ).toBe("expired");
      files.set(
        currentKey,
        yield* encodeActive({ ...current, compatible: false }),
      );
      expect(
        (yield* Effect.flip(verifyCandidate(bucket, target, now))).reason,
      ).toBe("incompatible");
      files.set(
        currentKey,
        yield* encodeActive({ ...current, currentHead: current.receipt.head }),
      );
      expect(
        (yield* Effect.flip(verifyCandidate(bucket, target, now))).reason,
      ).toBe("stale");
      files.set(
        currentKey,
        yield* encodeActive({
          ...current,
          receipt: {
            ...current.receipt,
            key: Evidence.fields.receipt.fields.key.make(
              hash("other").slice(0, 32),
            ),
          },
        }),
      );
      expect(
        (yield* Effect.flip(verifyCandidate(bucket, target, now))).reason,
      ).toBe("invalid");
    }),
  ));

test("rejects stale evidence even when its digest and base receipt are trusted", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { files, bucket, target, current, proof } = yield* fixture();
      const stale = yield* encodeEvidence({
        ...proof,
        generation: Evidence.fields.generation.make(proof.generation - 1),
      });
      const staleId = ActiveCandidate.fields.evidence.make(hash(stale));
      files.set(verifiedEvidenceKey(scope, staleId), stale);
      files.set(
        currentKey,
        yield* encodeActive({ ...current, evidence: staleId }),
      );
      const candidate = Target.make({
        ...target,
        plan: { ...target.plan, evidence: staleId },
      });
      expect(
        (yield* Effect.flip(verifyCandidate(bucket, candidate, now))).reason,
      ).toBe("stale");
    }),
  ));

test("checks exact archived evidence, actual HTML bytes and every plan field", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { files, bucket, target, current, proof, archiveKey, artifactKey } =
        yield* fixture();
      const { plan } = target;
      const wrongPlans = [
        { id: plan.id, release: plan.release, evidence: current.evidence },
        { ...plan, id: Target.fields.plan.fields.id.make("other-plan") },
        { ...plan, release: Target.fields.plan.fields.release.make("other") },
        {
          ...plan,
          evidence: ActiveCandidate.fields.evidence.make(hash("other")),
        },
      ];
      for (const wrong of wrongPlans) {
        const changed = yield* Schema.decodeEffect(Target)({
          ...target,
          plan: wrong,
        });
        expect(
          (yield* Effect.flip(verifyCandidate(bucket, changed, now))).reason,
        ).toBe("invalid");
      }
      const archived = yield* encodeEvidence(proof);
      files.set(archiveKey, archived + "\n");
      expect(
        (yield* Effect.flip(verifyCandidate(bucket, target, now))).reason,
      ).toBe("invalid");
      files.set(archiveKey, archived);
      files.set(artifactKey, "<p>Replaced artefact</p>");
      expect(
        (yield* Effect.flip(verifyCandidate(bucket, target, now))).reason,
      ).toBe("invalid");
    }),
  ));

test("refuses a candidate superseded while fetching the artefact", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { files, bucket, target, artifactKey, current } = yield* fixture();
      const changed = yield* encodeActive({ ...current, compatible: false });
      const rotating = {
        get(key: string) {
          if (key === artifactKey) files.set(currentKey, changed);
          return bucket.get(key);
        },
      };
      expect(
        (yield* Effect.flip(verifyCandidate(rotating, target, now))).reason,
      ).toBe("stale");
    }),
  ));
