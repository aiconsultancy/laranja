import { expect, test } from "bun:test";
import { strictEqual } from "node:assert";

import { Effect, Schema } from "effect";

import { Policy } from "../../src/hosts/access.ts";
import {
  Principal,
  ReleaseCommand,
  initialState,
  State,
} from "../../src/release/index.ts";
import {
  authorize,
  fixture,
  owner,
  policy,
  sign,
} from "../../tests/site-fixture.ts";
import { approve, request, start, observe } from "./fixture.ts";
import { accept, refuse } from "./prediction.ts";
import { shadow, staticPlan, staticProof } from "./static-fixture.ts";

const identity = (token: string) =>
  new Request("https://example.com", {
    headers: { "Cf-Access-Jwt-Assertion": token },
  });

test("recheck the gateway's current team grants against the exact approved static release", () => {
  const replay = Effect.gen(function* () {
    const site = fixture();
    const encodePolicy = Effect.fnUntraced(function* (
      input: typeof Policy.Encoded,
    ) {
      return yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
        yield* Schema.decodeEffect(Policy)(input),
      );
    });
    const candidate = yield* Effect.promise(() => site.verified("first", 0));
    const promote = yield* Schema.decodeUnknownEffect(ReleaseCommand)(
      candidate.promote,
    );
    strictEqual(promote.action, "promote");
    const plan = yield* staticPlan(promote, candidate.artifactDigest);
    const checker = yield* Effect.promise(() => sign("check"));
    const agent = yield* Effect.promise(() => sign(""));
    const caller = (token: string) =>
      authorize(site.env.ACCESS_POLICY, identity(token));
    const submitter = yield* caller(owner);
    const reviewer = yield* caller(checker);
    const service = yield* caller(agent);
    expect(service.principal).toBe(Principal.make("service:bot.access"));
    const stored = site.values.get("verified/" + promote.evidence);
    const bytes = yield* Schema.decodeUnknownEffect(Schema.String)(stored);
    const proposal = {
      ...request,
      plan,
      generation: 0,
      action: {
        ...request.action,
        proof: yield* staticProof(bytes),
      },
    };
    const push = (token: string) =>
      Effect.promise(() => site.send(promote, token));
    expect((yield* push(agent)).status).toBe(403);
    const empty = yield* shadow(initialState);
    yield* refuse(
      empty,
      {
        ...proposal,
        actor: service.principal,
        allowed: service.allowed("promote"),
      },
      "denied",
    );
    const reserved = yield* accept(empty, {
      ...proposal,
      actor: submitter.principal,
      allowed: submitter.allowed("promote"),
    });
    const approved = yield* accept(reserved, {
      ...approve,
      plan,
      generation: 0,
      actor: reviewer.principal,
      allowed: reviewer.allowed("register"),
    });
    const command = Effect.gen(function* () {
      const current = yield* caller(owner);
      return {
        ...start,
        plan,
        generation: 0,
        action: {
          ...start.action,
          requesterGranted: current.allowed("promote"),
          approverGranted: current.canVerify(reviewer.principal),
        },
      };
    });
    site.env.ACCESS_POLICY = yield* encodePolicy({
      ...policy,
      members: policy.members.filter(
        (m) => m.principal !== submitter.principal,
      ),
    });
    expect((yield* push(owner)).status).toBe(403);
    yield* refuse(approved, yield* command, "denied");
    site.env.ACCESS_POLICY = yield* encodePolicy({
      ...policy,
      members: [
        ...policy.members,
        { principal: reviewer.principal, team: "ops" },
      ],
    });
    expect((yield* push(owner)).status).toBe(403);
    yield* refuse(approved, yield* command, "denied");
    expect(site.values.has("release")).toBe(false);
    site.env.ACCESS_POLICY = yield* encodePolicy(policy);
    expect((yield* push(owner)).status).toBe(200);
    const executing = yield* accept(approved, yield* command);
    const settled = yield* accept(executing, {
      ...observe,
      plan,
      generation: 1,
    });
    const live = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(State),
    )(site.values.get("release"));
    expect(settled).toEqual(yield* shadow(live));
  });
  return Effect.runPromise(replay);
});
