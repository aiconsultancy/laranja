import { Effect, Option, Schema } from "effect";

import { changeAuthority, Policy, Principal } from "../src/hosts/access.ts";
import { authorize, owner, policy } from "./site-fixture.ts";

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

// Grant changes can move a known fixture user between roles. A new
// membership entry alone cannot add an identity to the synthetic signer.
const users = [
  ...new Set(
    recoveryPolicy.members.flatMap(({ principal }) =>
      principal.startsWith("user:") ? [principal.slice("user:".length)] : [],
    ),
  ),
];

function patchParticipants(originPolicy: typeof Policy.Type) {
  const eligible = users.filter((name) => {
    const id = Principal.make("user:" + name);
    return changeAuthority(originPolicy, id).canApproveChange(id);
  });
  const authorName = ["new-owner", "owner", "reporter", ...eligible].find(
    (name) => eligible.includes(name),
  );
  const reviewerName = ["new-reviewer", "reviewer", ...eligible].find(
    (name) => name !== authorName && eligible.includes(name),
  );
  if (!authorName || !reviewerName) return undefined;
  return {
    authorName,
    reviewerName,
    separateReporter: authorName === "owner" && eligible.includes("reporter"),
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
