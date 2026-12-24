import { Buffer } from "node:buffer";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { Effect, Redacted, Schema } from "effect";

import { Revision } from "../preview-plan/index.ts";
import { GithubBranchName, GithubRepository } from "./github-repository.ts";

const GithubId = Schema.Int.check(Schema.isGreaterThan(0));
export const GithubAppId = GithubId.pipe(Schema.brand("GithubAppId"));
export type GithubAppId = typeof GithubAppId.Type;
export const GithubInstallationId = GithubId.pipe(
  Schema.brand("GithubInstallationId"),
);
export type GithubInstallationId = typeof GithubInstallationId.Type;
export const GithubAccountId = GithubId.pipe(Schema.brand("GithubAccountId"));
export type GithubAccountId = typeof GithubAccountId.Type;
export const GithubRepositoryId = GithubId.pipe(
  Schema.brand("GithubRepositoryId"),
);
export type GithubRepositoryId = typeof GithubRepositoryId.Type;

export const GithubConnection = Schema.Struct({
  appId: GithubAppId,
  installationId: GithubInstallationId,
  accountId: GithubAccountId,
  repositoryId: GithubRepositoryId,
  repository: GithubRepository,
});
export type GithubConnection = typeof GithubConnection.Type;

export const GithubConnectedBranch = GithubBranchName.check(
  Schema.makeFilter(
    (name) =>
      name !== "HEAD" &&
      name !== "@" &&
      !name.startsWith("refs/") &&
      !name.startsWith("-") &&
      !name.endsWith(".") &&
      !name.includes("..") &&
      !name.includes("@{") &&
      !/[ ~^:?*[\\]/u.test(name) &&
      name.split("/").every((part) => !part.endsWith(".lock")),
  ),
).pipe(Schema.brand("GithubConnectedBranch"));
export type GithubConnectedBranch = typeof GithubConnectedBranch.Type;

const GithubDeliveryId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u),
).pipe(Schema.brand("GithubDeliveryId"));
const GithubDeliveryDigest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/u),
).pipe(Schema.brand("GithubDeliveryDigest"));
const MAX_RECENT_DELIVERIES = 256;
export const GithubDeliveryHistory = Schema.Array(
  Schema.Struct({ deliveryId: GithubDeliveryId, digest: GithubDeliveryDigest }),
).check(Schema.isMaxLength(MAX_RECENT_DELIVERIES));
export type GithubDeliveryHistory = typeof GithubDeliveryHistory.Type;

const PushPayload = Schema.Struct({
  installation: Schema.Struct({ id: GithubInstallationId }),
  repository: Schema.Struct({
    id: GithubRepositoryId,
    full_name: GithubRepository,
    owner: Schema.Struct({
      id: GithubAccountId,
      login: Schema.NonEmptyString.check(Schema.isMaxLength(39)),
    }),
  }),
  ref: Schema.NonEmptyString.check(Schema.isMaxLength(266)),
  before: Revision,
  after: Revision,
  deleted: Schema.Boolean,
});
const decodePush = Schema.decodeEffect(Schema.fromJsonString(PushPayload));
const decodeDeliveryId = Schema.decodeUnknownEffect(GithubDeliveryId);

// GitHub caps webhook payloads at 25 MB. Keep the same bound at the host reader.
export const GITHUB_PUSH_MAX_BYTES = 25 * 1024 * 1024;
const pushReasons = Schema.Literals([
  "invalid-size",
  "invalid-secret",
  "invalid-signature",
  "invalid-delivery",
  "invalid-payload",
  "scope-mismatch",
  "conflicting-delivery",
]);
export class GithubPushError extends Schema.TaggedError<GithubPushError>()(
  "GithubPushError",
  {
    reason: pushReasons,
    message: Schema.String,
  },
) {}

const messages = {
  "invalid-size": "GitHub webhook body is empty or too large.",
  "invalid-secret": "GitHub App webhook secret is misconfigured.",
  "invalid-signature": "GitHub webhook signature did not verify.",
  "invalid-delivery": "GitHub webhook delivery headers are invalid.",
  "invalid-payload": "GitHub push payload is invalid.",
  "scope-mismatch": "GitHub push does not match the repository connection.",
  "conflicting-delivery":
    "GitHub delivery ID was already used for a different payload.",
} satisfies Record<typeof pushReasons.Type, string>;
const pushError = (reason: typeof pushReasons.Type) =>
  GithubPushError.make({ reason, message: messages[reason] });

interface GithubPushContext {
  readonly connection: GithubConnection;
  readonly branches: readonly GithubConnectedBranch[];
  // Use the secret configured exclusively for the connected App. GitHub's signed
  // push payload identifies the installation and repository but has no App ID.
  readonly webhookSecret: Redacted.Redacted<string>;
  readonly history: GithubDeliveryHistory;
}

interface GithubPushDelivery {
  readonly body: Uint8Array;
  readonly deliveryId: typeof GithubDeliveryId.Encoded | null;
  readonly event: string | null;
  readonly signature: string | null;
}

interface GithubPushResult {
  readonly disposition: "hint" | "ignored" | "duplicate";
  readonly history: GithubDeliveryHistory;
}

function payloadMatchesConnection(
  payload: typeof PushPayload.Type,
  connection: GithubConnection,
) {
  const repository = connection.repository.toLowerCase();
  return (
    payload.installation.id === connection.installationId &&
    payload.repository.id === connection.repositoryId &&
    payload.repository.owner.id === connection.accountId &&
    payload.repository.full_name.toLowerCase() === repository &&
    payload.repository.owner.login.toLowerCase() === repository.split("/")[0]
  );
}

const authenticatedBody = Effect.fnUntraced(function* (
  { body, signature }: GithubPushDelivery,
  webhookSecret: Redacted.Redacted<string>,
) {
  if (body.byteLength === 0 || body.byteLength > GITHUB_PUSH_MAX_BYTES)
    return yield* pushError("invalid-size");
  if (!signature || !/^sha256=[a-fA-F0-9]{64}$/u.test(signature))
    return yield* pushError("invalid-signature");
  const secret = Redacted.value(webhookSecret);
  if (!secret.trim()) return yield* pushError("invalid-secret");

  const bytes = Buffer.from(body);
  const expected = createHmac("sha256", secret).update(bytes).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex")))
    return yield* pushError("invalid-signature");
  return bytes;
});

// The caller commits history with the authoritative refresh. A late or evicted
// event can only request another read; the payload never selects a revision.
export const verifyGithubPush = Effect.fn("github.verifyPush")(function* (
  { connection, branches, webhookSecret, history }: GithubPushContext,
  delivery: GithubPushDelivery,
): Effect.fn.Return<GithubPushResult, GithubPushError> {
  const bytes = yield* authenticatedBody(delivery, webhookSecret);
  const id = yield* decodeDeliveryId(delivery.deliveryId?.toLowerCase()).pipe(
    Effect.mapError(() => pushError("invalid-delivery")),
  );
  if (!delivery.event || !/^[a-z_]{1,64}$/u.test(delivery.event))
    return yield* pushError("invalid-delivery");
  if (delivery.event !== "push") return { disposition: "ignored", history };

  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => pushError("invalid-payload"),
  });
  const payload = yield* decodePush(text).pipe(
    Effect.mapError(() => pushError("invalid-payload")),
  );
  if (!payloadMatchesConnection(payload, connection))
    return yield* pushError("scope-mismatch");
  if (!branches.some((branch) => payload.ref === "refs/heads/" + branch))
    return { disposition: "ignored", history };

  // The delivery header is outside the HMAC. Also recognise a replay whose
  // header was replaced by comparing a digest of the authenticated bytes.
  const digest = GithubDeliveryDigest.make(
    createHash("sha256").update(bytes).digest("hex"),
  );
  const prior = history.find((entry) => entry.deliveryId === id);
  if (prior && prior.digest !== digest)
    return yield* pushError("conflicting-delivery");
  if (history.some((entry) => entry.digest === digest))
    return { disposition: "duplicate", history };
  return {
    disposition: "hint",
    history: [
      ...history.slice(1 - MAX_RECENT_DELIVERIES),
      { deliveryId: id, digest },
    ],
  };
});
