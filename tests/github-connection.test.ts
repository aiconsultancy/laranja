import { expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";

import { type Brand, Effect, Redacted, Schema } from "effect";

import {
  GITHUB_PUSH_MAX_BYTES,
  GithubConnectedBranch,
  GithubConnection,
  GithubDeliveryHistory,
  verifyGithubPush,
} from "../src/hosts/github-connection.ts";

const wireConnection: typeof GithubConnection.Encoded = {
  appId: 10,
  installationId: 20,
  accountId: 30,
  repositoryId: 40,
  repository: "example/private-repo",
};
const connection = Schema.decodeSync(GithubConnection)(wireConnection);
const branches = [
  GithubConnectedBranch.make("change/42"),
  GithubConnectedBranch.make("main"),
];
const secret = "synthetic github app webhook secret";
const push = {
  installation: { id: 20 },
  repository: {
    id: 40,
    full_name: "Example/Private-Repo",
    owner: { id: 30, login: "Example" },
    url: "https://example.invalid/ignore",
  },
  ref: "refs/heads/change/42",
  before: "a".repeat(40),
  after: "b".repeat(40),
  deleted: false,
};

function deliveryId(sequence: number) {
  return "12345678-9abc-4def-89ab-" + sequence.toString(16).padStart(12, "0");
}

function signedBytes(body: Uint8Array, sequence = 1) {
  return {
    body,
    deliveryId: deliveryId(sequence),
    event: "push",
    signature:
      "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
  };
}

function delivery(payload: unknown = push, sequence = 1) {
  return signedBytes(
    new TextEncoder().encode(JSON.stringify(payload)),
    sequence,
  );
}

function verify(
  input: Parameters<typeof verifyGithubPush>[1],
  history: GithubDeliveryHistory = [],
) {
  return verifyGithubPush(
    { connection, branches, webhookSecret: Redacted.make(secret), history },
    input,
  );
}

type Has<T extends string, Value extends Brand.Brand<T>> = Value;
export type GithubConnectionArchitecture = [
  Has<"GithubAppId", GithubConnection["appId"]>,
  Has<"GithubInstallationId", GithubConnection["installationId"]>,
  Has<"GithubAccountId", GithubConnection["accountId"]>,
  Has<"GithubRepositoryId", GithubConnection["repositoryId"]>,
  Has<"GithubRepository", GithubConnection["repository"]>,
  Has<"GithubConnectedBranch", GithubConnectedBranch>,
  Has<"GithubDeliveryId", GithubDeliveryHistory[number]["deliveryId"]>,
  Has<"GithubDeliveryDigest", GithubDeliveryHistory[number]["digest"]>,
];

test("connected IDs and branch names round-trip and reject invalid values", () => {
  const decode = Schema.decodeUnknownSync(GithubConnection);
  expect(Schema.encodeSync(GithubConnection)(connection)).toEqual(
    wireConnection,
  );
  for (const id of [0, -1, 0.1, "20", Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    for (const key of [
      "appId",
      "installationId",
      "accountId",
      "repositoryId",
    ]) {
      expect(() => decode({ ...wireConnection, [key]: id })).toThrow();
    }
  }
  expect(() =>
    decode({ ...wireConnection, repository: "https://example.invalid/site" }),
  ).toThrow();
  const branch = Schema.decodeUnknownSync(GithubConnectedBranch);
  for (const name of ["change/42", "production", "café/fix"]) {
    expect(Schema.encodeSync(GithubConnectedBranch)(branch(name))).toBe(name);
  }
  for (const name of [
    "",
    "refs/heads/main",
    "-main",
    "HEAD",
    "@",
    "@{-1}",
    "a:b",
    "a*b",
    "a?b",
    "a[b",
    "a\\b",
    "a..b",
    "a\tb",
    "a b",
    "a~b",
    "a^b",
    ".main",
    "a/.main",
    "a.lock/b",
    "a/b.lock",
    "a/",
    "a//b",
    "a/b.",
    "a".repeat(256),
  ]) {
    expect(() => branch(name)).toThrow();
  }
});

test("verifies GitHub's published signature fixture", async () => {
  // https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
  const outcome = await Effect.runPromise(
    verifyGithubPush(
      {
        connection,
        branches,
        webhookSecret: Redacted.make("It's a Secret to Everybody"),
        history: [],
      },
      {
        body: new TextEncoder().encode("Hello, World!"),
        deliveryId: deliveryId(1),
        event: "ping",
        signature:
          "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
      },
    ),
  );
  expect(outcome).toEqual({ disposition: "ignored", history: [] });
});

test("requires a valid signature over the exact raw bytes and bounds processing", async () => {
  const valid = delivery();
  for (const [invalid, reason] of [
    [{ ...valid, signature: null }, "invalid-signature"],
    [{ ...valid, signature: valid.signature + "\n" }, "invalid-signature"],
    [
      { ...valid, signature: valid.signature.replace("sha256", "sha1") },
      "invalid-signature",
    ],
    [
      { ...valid, body: delivery({ ...push, after: "c".repeat(40) }).body },
      "invalid-signature",
    ],
    [
      { ...valid, body: new Uint8Array(GITHUB_PUSH_MAX_BYTES + 1) },
      "invalid-size",
    ],
    [{ ...valid, deliveryId: null }, "invalid-delivery"],
    [{ ...valid, deliveryId: "not-a-guid" }, "invalid-delivery"],
    [{ ...valid, event: null }, "invalid-delivery"],
    [signedBytes(new Uint8Array([0xc3])), "invalid-payload"],
    [signedBytes(new TextEncoder().encode("{")), "invalid-payload"],
  ] as const) {
    expect(
      (await verify(invalid).pipe(Effect.flip, Effect.runPromise)).reason,
    ).toBe(reason);
  }
  const utf8 = delivery({ ...push, message: "résumé" });
  const outcome = await Effect.runPromise(verify(utf8));
  expect({
    ...outcome,
    history: Schema.encodeSync(GithubDeliveryHistory)(outcome.history),
  }).toEqual({
    disposition: "hint",
    history: [
      {
        deliveryId: utf8.deliveryId,
        digest: createHash("sha256").update(utf8.body).digest("hex"),
      },
    ],
  });
});

test("matches installation, repository and owner within the signed payload", async () => {
  for (const payload of [
    { ...push, installation: { id: 21 } },
    { ...push, repository: { ...push.repository, id: 41 } },
    {
      ...push,
      repository: { ...push.repository, full_name: "Example/Elsewhere" },
    },
    {
      ...push,
      repository: {
        ...push.repository,
        owner: { ...push.repository.owner, id: 31 },
      },
    },
    {
      ...push,
      repository: {
        ...push.repository,
        owner: { ...push.repository.owner, login: "Elsewhere" },
      },
    },
  ]) {
    const error = await verify(delivery(payload)).pipe(
      Effect.flip,
      Effect.runPromise,
    );
    expect(error.reason).toBe("scope-mismatch");
  }
  for (const payload of [
    { ...push, installation: undefined },
    { ...push, before: undefined },
    { ...push, ref: "" },
  ]) {
    const error = await verify(delivery(payload)).pipe(
      Effect.flip,
      Effect.runPromise,
    );
    expect(error.reason).toBe("invalid-payload");
  }
});

test("ignores other events and refs, but hints on configured base and branch deletion", async () => {
  for (const ignored of [
    { ...delivery({}), event: "ping" },
    delivery({ ...push, ref: "refs/tags/change/42" }),
    delivery({ ...push, ref: "refs/heads/change/43" }),
    delivery({ ...push, ref: "refs/heads/Change/42" }),
  ]) {
    expect(await Effect.runPromise(verify(ignored))).toEqual({
      disposition: "ignored",
      history: [],
    });
  }
  for (const accepted of [
    delivery({ ...push, ref: "refs/heads/main" }),
    delivery({ ...push, deleted: true, after: "0".repeat(40) }),
  ]) {
    expect((await Effect.runPromise(verify(accepted))).disposition).toBe(
      "hint",
    );
  }
});

test("records a bounded delivery and body digest history without trusting push order or SHAs", async () => {
  const newest = delivery(
    { ...push, before: "b".repeat(40), after: "c".repeat(40) },
    2,
  );
  const older = delivery(push, 1);
  const initial = await Effect.runPromise(verify(newest));
  const delayed = await Effect.runPromise(verify(older, initial.history));
  expect(delayed.disposition).toBe("hint");
  const history = Schema.decodeSync(
    Schema.fromJsonString(GithubDeliveryHistory),
  )(
    Schema.encodeSync(Schema.fromJsonString(GithubDeliveryHistory))(
      delayed.history,
    ),
  );
  for (const duplicate of [older, { ...older, deliveryId: deliveryId(3) }]) {
    expect(await Effect.runPromise(verify(duplicate, history))).toEqual({
      disposition: "duplicate",
      history,
    });
  }
  const collision = delivery({ ...push, after: "d".repeat(40) }, 1);
  expect(
    (await verify(collision, history).pipe(Effect.flip, Effect.runPromise))
      .reason,
  ).toBe("conflicting-delivery");
  const revisit = delivery({ ...push, before: "c".repeat(40) }, 4);
  expect((await Effect.runPromise(verify(revisit, history))).disposition).toBe(
    "hint",
  );
  const bounded = Schema.decodeSync(GithubDeliveryHistory)(
    Array.from({ length: 256 }, (_, ix) => ({
      deliveryId: deliveryId(ix + 100),
      digest: (ix + 100).toString(16).padStart(64, "0"),
    })),
  );
  const appended = await Effect.runPromise(verify(newest, bounded));
  expect(appended.history).toHaveLength(256);
  expect(appended.history[0]).toEqual(bounded[1]);
  expect(() =>
    Schema.decodeSync(GithubDeliveryHistory)([...bounded, ...appended.history]),
  ).toThrow();
});
