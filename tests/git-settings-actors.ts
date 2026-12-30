import { Effect, Option, Schema } from "effect";

import { changeAuthority, Policy, Principal } from "../src/hosts/access.ts";
import {
  coordinateSettingsChange,
  type SettingsStore,
} from "../src/hosts/change-coordinator.ts";
import { SyncChange } from "../src/hosts/hosted-change.ts";
import { authorize, owner, policy, sign } from "./site-fixture.ts";

const scope = { organizationId: "studio", projectId: "shop" };
const access = {
  ...policy,
  changeScope: scope,
  members: [
    ...policy.members,
    { principal: "user:reviewer", team: "ops" },
    { principal: "user:reporter", team: "ops" },
  ],
};
const recoveryPolicy = {
  ...access,
  members: [
    ...access.members,
    { principal: "user:new-owner", team: "ops" },
    { principal: "user:new-reviewer", team: "ops" },
  ],
};

const request = (jwt = owner) =>
  new Request("https://example.com", {
    headers: { "Cf-Access-Jwt-Assertion": jwt },
  });

const samePolicy = Schema.toEquivalence(Policy);
// A standalone coordinator uses a fixed policy. Project actors always
// compare against the independent operator record after sampling the clock.
const readPolicy = Schema.decodeUnknownOption(Policy);
const signed = Effect.fnUntraced(function* (
  jwt: string,
  policy: typeof Policy.Encoded = access,
  live: () => typeof Policy.Encoded | undefined = () => policy,
) {
  const expected = yield* Schema.decodeEffect(Policy)(policy);
  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    expected,
  );
  const actor = yield* authorize(raw, request(jwt));
  return {
    ...actor,
    authenticatedWith: (current: typeof Policy.Type) =>
      samePolicy(expected, current),
    confirmPolicy: () => {
      const current = readPolicy(live());
      return Option.isSome(current)
        ? structuredClone(current.value)
        : undefined;
    },
  };
});

// Grant changes can move a known user or service between roles. A new
// membership alone cannot add an identity to the synthetic signer.
const principals = [
  ...new Set(
    recoveryPolicy.members.map(({ principal }) => Principal.make(principal)),
  ),
];
const preferredAuthors = ["user:new-owner", "user:owner", "user:reporter"].map(
  (id) => Principal.make(id),
);
const preferredReviewers = ["user:new-reviewer", "user:reviewer"].map((id) =>
  Principal.make(id),
);

function participantToken(id: typeof Principal.Type) {
  if (id === "user:owner") return Effect.succeed(owner);
  if (id === "service:bot.access") return Effect.promise(() => sign(""));
  if (!id.startsWith("user:")) return Effect.die("Unknown synthetic signer");
  return Effect.promise(() => sign(id.slice("user:".length)));
}

function patchParticipants(originPolicy: typeof Policy.Type) {
  const eligible = principals.filter((id) =>
    changeAuthority(originPolicy, id).canApproveChange(id),
  );
  const author = [...preferredAuthors, ...eligible].find((id) =>
    eligible.includes(id),
  );
  const reviewer = [...preferredReviewers, ...eligible].find(
    (id) => id !== author && eligible.includes(id),
  );
  if (!author || !reviewer) return undefined;
  return {
    authorToken: participantToken(author),
    reviewerToken: participantToken(reviewer),
    separateReporter:
      author === "user:owner" &&
      eligible.includes(Principal.make("user:reporter")),
  };
}

export {
  access,
  patchParticipants,
  recoveryPolicy,
  request,
  samePolicy,
  signed,
};

// A restored coordinator can keep accepting reports on its own branch.
// Exercise its writes directly, without trusted operator cleanup.
export const report = Effect.fnUntraced(function* (
  store: SettingsStore,
  sync: typeof SyncChange.Type,
  expected: typeof SyncChange.Type.expected,
  generation: number,
  available: boolean = true,
  policy: typeof Policy.Encoded = access,
  token?: string,
) {
  const reporter = yield* signed(
    token ?? (yield* Effect.promise(() => sign("reporter"))),
    policy,
  );
  return yield* coordinateSettingsChange(
    store,
    reporter,
    yield* Schema.decodeEffect(SyncChange)({
      ...sync,
      expected,
      change: {
        ...sync.change,
        candidates: sync.change.candidates.map((row, i) =>
          i === 1 ? { ...row, generation, available } : row,
        ),
      },
    }),
  );
});
