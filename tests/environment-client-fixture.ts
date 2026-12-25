import { Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import {
  EnvironmentInput,
  EnvironmentView,
} from "../src/hosts/environment-contract.ts";
import { fixture, owner, policy } from "./site-fixture.ts";

export const approval = Schema.decodeSync(EnvironmentInput)({
  action: "Approve",
  operation: "release-guide",
  generation: 4,
  planId: sha("release-guide"),
});
export const environmentView = Schema.decodeSync(EnvironmentView)({
  scope: "studio/welcome/production",
  generation: 4,
  current: sha("welcome"),
  previous: sha("intro"),
  changeId: "C-24",
  candidate: "guide",
  evidence: sha("guide-evidence"),
  phase: "reserved",
  health: "healthy",
  blockers: [],
  actions: [approval],
  history: [
    {
      operation: "release-guide",
      result: "reserved",
      generation: 4,
      actor: "user:alex",
    },
    {
      operation: "release-welcome",
      result: "verified",
      generation: 4,
      actor: "service:observer.access",
    },
  ],
});

export function environmentSite() {
  const { call, env } = fixture();
  const inputs: unknown[] = [];
  let view = environmentView;
  const bindings = Object.assign(env, {
    ACCESS_POLICY: JSON.stringify({
      ...policy,
      changeScope: { organizationId: "studio", projectId: "welcome" },
    }),
    ENVIRONMENT_SCOPE: view.scope,
    ENVIRONMENTS: {
      getByName: (scope: string) => ({
        async fetch(request: Request) {
          if (
            scope !== view.scope ||
            request.headers.get("Cf-Access-Jwt-Assertion") !== owner ||
            new URL(request.url).pathname !== "/_environment"
          )
            return new Response(null, { status: 403 });
          const input: unknown = await request.json();
          inputs.push(input);
          if (Schema.is(EnvironmentInput)(input)) {
            if (
              !view.actions.some((offered) =>
                Schema.toEquivalence(EnvironmentInput)(offered, input),
              )
            )
              return new Response(null, { status: 409 });
            view = {
              ...view,
              phase: "approved",
              actions: [],
              blockers: ["Wait for <runner>"],
            };
          }
          return Response.json(view);
        },
      }),
    },
  });
  return { call, bindings, inputs };
}
