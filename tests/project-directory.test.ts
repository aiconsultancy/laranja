import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Option, Schema } from "effect";
import { TestClock } from "effect/testing";

import { type Policy } from "../src/hosts/access.ts";
import { observation, ObservationInput } from "../src/hosts/observation.ts";
import {
  DirectoryAccess,
  DirectoryQuery,
  DirectoryRegistry,
  DirectoryView,
  firstImportTeam,
  projectDirectory,
} from "../src/hosts/project-directory.ts";
import { State } from "../src/release/index.ts";
import {
  audience,
  authorize,
  fixture,
  issuer,
  owner,
  policy,
  sign,
} from "./site-fixture.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
type Row = (typeof DirectoryView.Type.rows)[number];
export type DirectoryContract = [
  Has<"OrganizationId", Row["organizationId"]>,
  Has<"TeamId", Row["team"]>,
  Has<"ProjectId", Row["projectId"]>,
  Has<"DiagnosticServiceId", Row["serviceId"]>,
  Has<"SourceRepositoryId", Row["repositoryId"]>,
  Has<"ServiceRoot", Row["root"]>,
  Has<"ReleaseGeneration", Row["generation"]>,
  Has<"ObservationIncidentId", Row["incidents"][number]>,
  Has<"EnvironmentOperation", Row["activity"][number]>,
  Has<"DirectoryPolicyRevision", typeof DirectoryAccess.Type.revision>,
  Has<"DirectoryAccessExpiry", typeof DirectoryAccess.Type.expires>,
];

const organizationId = "studio";
const strict = { onExcessProperty: "error" } as const;
const preview = {
  environment: "preview",
  audience: "team",
  generation: 3,
  incidents: ["a".repeat(64)],
  activity: ["review-store"],
};
const privateProduction = {
  environment: "production",
  audience: "private",
  generation: 731,
  incidents: ["b".repeat(64)],
  activity: ["hidden-rollout"],
};
const web = {
  serviceId: "web",
  provider: "github",
  connectionId: "studio-install",
  repositoryId: "mono",
  root: "apps/store",
  environments: [preview, privateProduction],
};
const product = {
  team: "product",
  projectId: "shop",
  services: [
    web,
    {
      ...web,
      serviceId: "api",
      repositoryId: "inventory",
      root: ".",
      environments: [
        { ...preview, incidents: [], activity: ["preview-api"] },
        privateProduction,
      ],
    },
  ],
};
const docs = {
  team: "product",
  projectId: "guides",
  services: [
    {
      ...web,
      serviceId: "manual",
      root: "docs",
      environments: [
        { ...preview, activity: ["hidden-draft"] },
        {
          environment: "production",
          audience: "public",
          generation: 8,
          incidents: [],
          activity: ["publish-docs"],
        },
      ],
    },
  ],
};
const tools = {
  team: "operations",
  projectId: "tools",
  services: [
    {
      ...web,
      provider: "artifacts",
      connectionId: "internal",
      repositoryId: "console",
      root: ".",
      environments: [
        {
          ...preview,
          generation: 0,
          activity: ["prepare-console"],
          incidents: [],
        },
        {
          environment: "production",
          audience: "team",
          generation: 5,
          incidents: ["c".repeat(64)],
          activity: ["restore-console"],
        },
      ],
    },
  ],
};
const restricted = {
  team: "research",
  projectId: "hidden-lab",
  services: [
    {
      ...web,
      serviceId: "secret",
      repositoryId: "private-repo",
      root: "undisclosed",
      environments: [privateProduction],
    },
  ],
};
const principals = { person: "user:owner", agent: "service:bot.access" };
const memberships = [
  { principal: principals.person, team: "ops" },
  { principal: principals.person, team: "review" },
];
const grants = (
  projectId: string,
  rows: typeof policy.grants,
): typeof Policy.Encoded => ({
  issuer,
  audience,
  changeScope: { organizationId, projectId },
  members: [...memberships, { principal: principals.agent, team: "bot" }],
  grants: rows,
});
const policies = [
  grants("shop", [
    { team: "ops", preview: "Developer", production: null },
    { team: "bot", preview: "Viewer", production: null },
  ]),
  grants("guides", [{ team: "ops", preview: null, production: "Admin" }]),
  grants("tools", [
    { team: "review", preview: "Viewer", production: null },
    { team: "ops", preview: null, production: "Admin" },
  ]),
  grants("hidden-lab", [
    { team: "research", preview: "Admin", production: "Admin" },
  ]),
];
const registry = {
  organizationId,
  issuer,
  audience,
  preparedFor: {
    organizationId,
    principal: principals.person,
    revision: 1,
    expires: 1000,
    policies,
  },
  projects: [product, docs, tools, restricted],
};
const actor = (
  token = owner,
  app: typeof policy = policy,
  origin = "https://example.com",
) =>
  authorize(
    JSON.stringify(app),
    new Request(origin, {
      headers: { "Cf-Access-Jwt-Assertion": token },
    }),
  );
const session = Effect.fnUntraced(function* (
  token: string = owner,
  app: typeof policy = policy,
) {
  const who = yield* actor(token, app);
  const access = yield* Schema.decodeEffect(
    DirectoryAccess,
    strict,
  )({
    organizationId,
    principal: who.principal,
    revision: 1,
    expires: (yield* Clock.currentTimeMillis) + 60_000,
    policies,
  });
  const registered = yield* Schema.decodeUnknownEffect(
    DirectoryRegistry,
    strict,
  )({ ...registry, preparedFor: access });
  const view = (query: typeof DirectoryQuery.Encoded = {}) =>
    Schema.decodeEffect(
      DirectoryQuery,
      strict,
    )(query).pipe(
      Effect.flatMap((input) =>
        projectDirectory(who, registered, access, input),
      ),
      Effect.flatMap(Schema.encodeEffect(DirectoryView)),
    );
  return { who, registered, access, view };
});
const empty = {
  rows: [],
  counts: {
    teams: 0,
    projects: 0,
    services: 0,
    deployedEnvironments: 0,
    incidents: 0,
    activity: 0,
  },
};

test("All teams and owner filters use only individually visible environments before search and counts", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { view, registered, access } = yield* session();
      const all = yield* view();
      expect(all.counts).toEqual({
        teams: 2,
        projects: 3,
        services: 4,
        deployedEnvironments: 4,
        incidents: 2,
        activity: 5,
      });
      expect(
        all.rows.map((row) => [
          row.projectId,
          row.serviceId,
          row.environment,
          row.grants,
        ]),
      ).toEqual([
        ["shop", "web", "preview", [{ team: "ops", role: "Developer" }]],
        ["shop", "api", "preview", [{ team: "ops", role: "Developer" }]],
        ["guides", "manual", "production", [{ team: "ops", role: "Admin" }]],
        ["tools", "web", "preview", [{ team: "review", role: "Viewer" }]],
        ["tools", "web", "production", [{ team: "ops", role: "Admin" }]],
      ]);
      const productOnly = yield* view({ team: "product" });
      expect(productOnly.rows).toEqual(all.rows.slice(0, 3));
      expect(productOnly.counts).toEqual({
        teams: 1,
        projects: 2,
        services: 3,
        deployedEnvironments: 3,
        incidents: 1,
        activity: 3,
      });
      expect((yield* view({ search: "mono" })).rows.map((r) => r.root)).toEqual(
        ["apps/store", "docs"],
      );
      expect((yield* view({ search: " WEB " })).counts.services).toBe(2);
      expect(
        (yield* view({ team: "operations", search: "web" })).counts.services,
      ).toBe(1);
      expect((yield* view({ search: "public" })).rows).toEqual(
        all.rows.slice(2, 3),
      );
      expect((yield* view({ search: "restore-console" })).rows).toEqual(
        all.rows.slice(-1),
      );
      expect((yield* view({ search: "c".repeat(64) })).counts.incidents).toBe(
        1,
      );
      expect(yield* view({ team: "research" })).toEqual(empty);
      expect(yield* view({ team: "ops" })).toEqual(empty);
      expect(yield* view({ team: "product", search: "console" })).toEqual(
        empty,
      );
      for (const search of [
        "hidden",
        "research",
        "private",
        "secret",
        "undisclosed",
        "731",
        "b".repeat(64),
      ])
        expect(yield* view({ search })).toEqual(empty);
      const decoded = yield* Schema.decodeEffect(DirectoryView, strict)(all);
      const encoded = yield* Schema.encodeEffect(
        Schema.fromJsonString(DirectoryView),
      )(decoded);
      expect(encoded).not.toContain("hidden");
      expect(encoded).not.toContain("studio-install");
      expect(
        yield* Schema.decodeEffect(
          Schema.fromJsonString(DirectoryView),
          strict,
        )(encoded),
      ).toEqual(decoded);
      expect(
        yield* Schema.decodeEffect(DirectoryRegistry)(
          yield* Schema.encodeEffect(DirectoryRegistry)(registered),
        ),
      ).toEqual(registered);
      expect(
        yield* Schema.decodeEffect(DirectoryAccess)(
          yield* Schema.encodeEffect(DirectoryAccess)(access),
        ),
      ).toEqual(access);
    }),
  ));

test("one signed agent sees only the preview services of one project", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { view } = yield* session(yield* Effect.promise(() => sign("")));
      const all = yield* view();
      expect(all.counts).toEqual({
        teams: 1,
        projects: 1,
        services: 2,
        deployedEnvironments: 2,
        incidents: 1,
        activity: 2,
      });
      expect(
        all.rows.map((r) => [
          r.projectId,
          r.repositoryId,
          r.environment,
          r.grants,
        ]),
      ).toEqual([
        ["shop", "mono", "preview", [{ team: "bot", role: "Viewer" }]],
        ["shop", "inventory", "preview", [{ team: "bot", role: "Viewer" }]],
      ]);
      expect(yield* view({ team: "operations" })).toEqual(empty);
      expect(yield* view({ search: "docs" })).toEqual(empty);
      expect(yield* view({ search: "production" })).toEqual(empty);
    }),
  ));

test("an expired, revoked or mismatched snapshot cannot enlarge a verified identity's scope", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { who, registered, access } = yield* session();
      const other = yield* session(yield* Effect.promise(() => sign("")));
      expect(
        yield* projectDirectory(other.who, registered, other.access, {}),
      ).toEqual(empty);
      const revised = yield* Schema.decodeEffect(DirectoryAccess)({
        ...access,
        revision: 2,
      });
      expect(yield* projectDirectory(who, registered, revised, {})).toEqual(
        empty,
      );
      const read = (input: typeof DirectoryAccess.Encoded) =>
        Schema.decodeEffect(
          DirectoryAccess,
          strict,
        )(input).pipe(
          Effect.flatMap((snapshot) =>
            projectDirectory(
              who,
              { ...registered, preparedFor: snapshot },
              snapshot,
              {},
            ),
          ),
        );
      expect(
        yield* read({ ...access, expires: yield* Clock.currentTimeMillis }),
      ).toEqual(empty);
      expect(yield* read({ ...access, principal: principals.agent })).toEqual(
        empty,
      );
      expect(
        yield* read({
          ...access,
          policies: policies.map((p) => ({ ...p, members: [] })),
        }),
      ).toEqual(empty);
      expect(
        yield* read({ ...access, organizationId: "other", policies: [] }),
      ).toEqual(empty);
      for (const patch of [
        { issuer: "https://another.cloudflareaccess.com" },
        { audience: "d".repeat(64) },
      ]) {
        expect(
          yield* read({
            ...access,
            policies: policies.map((p) => ({ ...p, ...patch })),
          }),
        ).toEqual(empty);
        const other = yield* Schema.decodeUnknownEffect(DirectoryRegistry)({
          ...registry,
          preparedFor: access,
          ...patch,
        });
        expect(yield* projectDirectory(who, other, access, {})).toEqual(empty);
      }
      expect(
        yield* read({
          ...access,
          organizationId: "other",
          policies: [
            grants("shop", [
              { team: "ops", preview: "Admin", production: "Admin" },
            ]),
          ].map((p) => ({
            ...p,
            changeScope: { organizationId: "other", projectId: "shop" },
          })),
        }),
      ).toEqual(empty);
      expect(
        yield* projectDirectory(
          who,
          {
            ...registered,
            projects: [...registered.projects, ...registered.projects],
          },
          access,
          {},
        ),
      ).toEqual(empty);
      const scoped = yield* session(owner, {
        ...policy,
        changeScope: { organizationId, projectId: "guides" },
      });
      expect((yield* scoped.view()).rows.map((r) => r.projectId)).toEqual([
        "guides",
      ]);
      const elsewhere = yield* session(owner, {
        ...policy,
        changeScope: { organizationId: "other", projectId: "guides" },
      });
      expect(yield* elsewhere.view()).toEqual(empty);
    }),
  ));

test("the first import suggests a team without conferring membership or accepting client grants", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { who, registered, access } = yield* session();
      expect(String(firstImportTeam)).toBe("default");
      const initial = {
        ...registered,
        preparedFor: { ...access, policies: [] },
        projects: registered.projects.map((p) => ({
          ...p,
          team: firstImportTeam,
        })),
      };
      expect(
        yield* projectDirectory(
          who,
          initial,
          { ...access, policies: [] },
          { team: firstImportTeam },
        ),
      ).toEqual(empty);
      const decode = Schema.decodeUnknownOption(DirectoryQuery, strict);
      for (const input of [
        { team: "Bad/Team" },
        { search: "x".repeat(129) },
        { policies },
        { principal: principals.person },
        { organizationId },
        { roles: ["Admin"] },
      ])
        expect(Option.isNone(decode(input))).toBe(true);
      const query = { team: firstImportTeam, search: "store" };
      expect(
        yield* Schema.decodeEffect(DirectoryQuery)(
          yield* Schema.encodeEffect(DirectoryQuery)(query),
        ),
      ).toEqual(query);
    }),
  ));

test("registration and grant snapshots refuse ambiguous or malformed scope", () => {
  const valid = Schema.decodeUnknownOption(DirectoryRegistry, strict);
  expect(
    Option.isSome(
      valid({
        ...registry,
        projects: [
          { ...product, services: [{ ...web, root: "." }] },
          { ...docs, services: [{ ...web, root: ".", repositoryId: "MONO" }] },
        ],
      }),
    ),
  ).toBe(true);
  for (const projects of [
    [
      {
        ...product,
        services: [
          { ...web, root: "apps", serviceId: "base" },
          web,
          { ...web, root: "apps/api", serviceId: "api" },
        ],
      },
      { ...docs, services: [{ ...web, root: "apps/z" }] },
    ],
    [product, { ...docs, projectId: "shop" }],
    [product, { ...docs, services: [web] }],
    [
      product,
      {
        ...docs,
        services: [
          { ...web, connectionId: "other", repositoryId: web.repositoryId },
        ],
      },
    ],
    [product, { ...docs, services: [{ ...web, root: "apps" }] }],
    [product, { ...docs, services: [{ ...web, root: "." }] }],
    [{ ...product, services: [web, { ...web, root: "docs" }] }],
    ...[
      { serviceId: "../app" },
      { serviceId: "a".repeat(33) },
      { root: "../" },
      { token: "private" },
      { environments: [] },
      { environments: [preview, preview] },
      { environments: [{ ...preview, audience: "public" }] },
      { environments: [{ ...preview, incidents: ["bad"] }] },
      { environments: [{ ...preview, activity: ["duplicate", "duplicate"] }] },
    ].map((patch) => [{ ...product, services: [{ ...web, ...patch }] }]),
  ])
    expect(Option.isNone(valid({ ...registry, projects }))).toBe(true);
  const access = {
    organizationId,
    principal: principals.person,
    revision: 1,
    expires: 1000,
    policies,
  };
  const decode = Schema.decodeUnknownOption(DirectoryAccess, strict);
  for (const patch of [
    { revision: -1 },
    { expires: 0 },
    { expires: 1.5 },
    { policies: [policy] },
    { organizationId: "other" },
    { policies: [...policies, ...policies] },
  ])
    expect(Option.isNone(decode({ ...access, ...patch }))).toBe(true);
});

test("signed session expiry stops listings before a longer policy snapshot expires", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const start = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(start * 1000);
        const token = yield* Effect.promise(() =>
          sign("owner", { iat: start - 10, nbf: start, exp: start + 30 }),
        );
        const { view, access, who } = yield* session(token);
        expect(who.sessionActiveAt(start * 1000 - 1)).toBe(false);
        expect(who.sessionActiveAt(start * 1000)).toBe(true);
        expect((yield* view()).rows.length).toBeGreaterThan(0);
        yield* TestClock.adjust("30 seconds");
        expect(access.expires).toBeGreaterThan(yield* Clock.currentTimeMillis);
        expect(yield* view()).toEqual(empty);
      }).pipe(Effect.provide(TestClock.layer()));
    }),
  ));

test("same-project shared roots preserve each grant and allow disjoint sibling prefixes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { who, access } = yield* session();
      const shared = yield* Schema.decodeUnknownEffect(
        DirectoryRegistry,
        strict,
      )({
        ...registry,
        projects: [
          {
            ...product,
            services: [
              web,
              { ...web, serviceId: "admin" },
              { ...web, serviceId: "base", root: "apps" },
            ],
          },
          { ...docs, services: [{ ...web, root: "apps-x" }] },
        ],
      });
      const multiple = yield* Schema.decodeEffect(
        DirectoryAccess,
        strict,
      )({
        ...access,
        policies: [
          grants("shop", [
            { team: "ops", preview: "Developer", production: null },
            { team: "review", preview: "Viewer", production: null },
          ]),
        ],
      });
      const result = yield* projectDirectory(
        who,
        { ...shared, preparedFor: multiple },
        multiple,
        {},
      );
      expect(result.counts.services).toBe(3);
      for (const row of (yield* Schema.encodeEffect(DirectoryView)(result))
        .rows)
        expect(row.grants).toEqual([
          { team: "ops", role: "Developer" },
          { team: "review", role: "Viewer" },
        ]);
    }),
  ));

test("the host projects current observation references and drops a revoked verifier before search", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env } = fixture();
      const app = {
        ...policy,
        changeScope: { organizationId, projectId: "tools" },
        members: [
          ...policy.members,
          { principal: "user:check", team: "build" },
        ],
      };
      const state = yield* Schema.decodeEffect(State)({
        generation: privateProduction.generation,
        current: "d".repeat(64),
        previous: null,
      });
      const read = () => Effect.succeed(state);
      const reporter = observation(
        env.STORE,
        yield* actor(yield* Effect.promise(() => sign("check")), app),
        read,
      );
      const initial = yield* reporter.get({});
      const failed = yield* reporter.report(
        yield* Schema.decodeEffect(ObservationInput)({
          target: initial.target,
          current: "d".repeat(64),
          generation: initial.generation,
          measuredAt: yield* Clock.currentTimeMillis,
          result: { kind: "failed", status: 503 },
        }),
      );
      const id = failed.incidents[0]?.id;
      if (!id) return yield* Effect.die("expected incident");
      let previous: typeof DirectoryRegistry.Type | undefined;
      const reporterId = failed.report?.verifier;
      if (!reporterId) return yield* Effect.die("expected signed reporter");
      let revision = 1;
      let current = app;
      for (const phase of ["before", "during", "after"] as const) {
        const active = phase === "before";
        const who = yield* actor();
        const expires = (yield* Clock.currentTimeMillis) + 60_000;
        const capture = () =>
          Schema.decodeEffect(DirectoryAccess)({
            organizationId,
            principal: who.principal,
            expires,
            revision,
            policies: [current],
          });
        const preparedFor = yield* capture();
        const [scoped] = preparedFor.policies;
        if (!scoped) return yield* Effect.die("expected policy");
        const visible = yield* observation(
          env.STORE,
          yield* actor(owner, scoped),
          read,
        ).get({});
        const otherActor = yield* actor(
          owner,
          scoped,
          "https://other.example.com",
        );
        const other = yield* observation(env.STORE, otherActor, read).get({});
        const activity = otherActor.canObserve(reporterId)
          ? ["second-operation"]
          : [];
        const snapshot = yield* Schema.decodeUnknownEffect(DirectoryRegistry)({
          ...registry,
          preparedFor,
          projects: [
            {
              ...tools,
              services: [
                {
                  ...web,
                  serviceId: "other",
                  root: "docs",
                  environments: [
                    {
                      ...privateProduction,
                      incidents: other.incidents.map((i) => i.id),
                      activity,
                    },
                  ],
                },
                {
                  ...web,
                  environments: [
                    {
                      ...privateProduction,
                      incidents: visible.incidents.map((i) => i.id),
                      activity: [],
                    },
                  ],
                },
              ],
            },
          ],
        });
        if (phase === "during") {
          expect(visible.incidents.map((i) => i.id)).toContain(id);
          expect(activity).toEqual(["second-operation"]);
          current = { ...app, verifiers: [] };
          revision++;
        }
        const access = yield* capture();
        const all = yield* projectDirectory(who, snapshot, access, {});
        if (phase === "during") {
          expect(access.revision).toBeGreaterThan(preparedFor.revision);
          expect(all).toEqual(empty);
          for (const search of [id, "second-operation"])
            expect(
              yield* projectDirectory(who, snapshot, access, { search }),
            ).toEqual(empty);
          continue;
        }
        expect(all.counts.services).toBe(2);
        expect(
          (yield* projectDirectory(who, snapshot, access, {
            search: "second-operation",
          })).rows.map((r) => String(r.serviceId)),
        ).toEqual(active ? ["other"] : []);
        if (previous) {
          expect(
            yield* projectDirectory(who, previous, access, { search: id }),
          ).toEqual(empty);
          expect(
            yield* projectDirectory(
              who,
              previous,
              {
                ...access,
                revision: previous.preparedFor.revision,
                expires: previous.preparedFor.expires,
              },
              {},
            ),
          ).toEqual(empty);
        }
        previous = snapshot;
        expect(all.counts.incidents).toBe(active ? 1 : 0);
        expect(all.counts.activity).toBe(active ? 1 : 0);
        const rebuilt = yield* Schema.encodeEffect(DirectoryView)(all);
        expect(
          rebuilt.rows.map(({ serviceId, incidents, activity }) => [
            serviceId,
            incidents,
            activity,
          ]),
        ).toEqual([
          ["other", [], active ? ["second-operation"] : []],
          ["web", active ? [id] : [], []],
        ]);
        const found = yield* projectDirectory(who, snapshot, access, {
          search: id,
        });
        expect(found.rows.map((r) => String(r.serviceId))).toEqual(
          active ? ["web"] : [],
        );
      }
    }),
  ));
