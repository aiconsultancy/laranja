import { Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import {
  EnvironmentInput,
  EnvironmentView,
} from "../src/hosts/environment-contract.ts";
import { PlatformRelease } from "../src/hosts/platform-evidence.ts";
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

export const platformRelease = Schema.decodeUnknownSync(PlatformRelease)({
  target: {
    scope: environmentView.scope,
    evidence: environmentView.evidence,
    changeId: environmentView.changeId,
    candidateHead: sha("integrated guide"),
    generation: 3,
  },
  releaseId: sha("platform release"),
  approval: sha("gateway approval"),
  fingerprint: sha("build inputs"),
  gateway: {
    phase: "observed",
    version: "735fb9da-1193-468e-9353-ba326564916b",
    deployment: "691de03c-b793-485b-97fd-64178d84da0b",
    digest: sha("gateway"),
  },
  runner: {
    id: sha("runner update").slice(0, 32),
    phase: "activated",
    digest: sha("runner"),
  },
  observedAt: 1_797_603_665_000,
});

export const platformEnvironmentView = Schema.decodeSync(EnvironmentView)({
  ...environmentView,
  current: sha("guide"),
  phase: "idle",
  observedAt: platformRelease.observedAt - 5000,
  actions: [],
  history: [
    {
      operation: "release-guide",
      result: "verified",
      generation: 4,
      actor: "service:observer.access",
    },
  ],
  platform: platformRelease,
});

export const directEnvironmentView = Schema.decodeSync(EnvironmentView)({
  ...environmentView,
  observedAt: 1_797_603_660_000,
  direct: {
    serviceId: "welcome",
    tests: "Not run",
    planId: sha("direct-welcome"),
  },
  generation: 1,
  previous: null,
  changeId: null,
  candidate: null,
  evidence: sha("welcome-evidence"),
  phase: "idle",
  actions: [],
  history: (
    [
      { result: "verified", actor: "service:observer.access", generation: 1 },
      { result: "executing", actor: "service:runner.access", generation: 1 },
      { result: "approved", actor: "user:check", generation: 0 },
      { result: "reserved", actor: "user:owner", generation: 0 },
    ] as const
  ).map((row) => ({ ...row, operation: "publish-welcome" })),
});

export function environmentSite(initial = environmentView) {
  const { call, env } = fixture();
  const inputs: unknown[] = [];
  let view = initial;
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
