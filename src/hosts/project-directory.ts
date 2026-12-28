import { Array, Clock, Effect, Schema } from "effect";

import {
  ChangeScope,
  ServiceRoot,
  SourceAlias,
} from "../preview-plan/index.ts";
import { Generation, Principal } from "../release/index.ts";
import { grantsFor, Policy, Role, type verifier } from "./access.ts";
import { Scope as DiagnosticScope } from "./diagnostic-contract.ts";
import { EnvironmentInput } from "./environment-contract.ts";
import { ObservationView } from "./observation.ts";

type Actor = Effect.Success<ReturnType<ReturnType<typeof verifier>>>;
const { issuer, audience } = Policy.fields;
const { organizationId, projectId } = ChangeScope.fields;
const { provider, connectionId, repositoryId } = SourceAlias.fields;
const { team } = Policy.fields.members.value.fields;

// A suggestion for a new installation. It creates no team or membership.
export const firstImportTeam = team.make("default");
const ServiceId = DiagnosticScope.fields.serviceId;
const Environment = Schema.Struct({
  environment: Schema.Literals(["preview", "production"]),
  audience: Schema.Literals(["public", "team", "private"]),
  generation: Generation,
  incidents: Schema.Array(ObservationView.fields.incidents.value.fields.id),
  activity: Schema.Array(EnvironmentInput.fields.operation),
}).check(
  Schema.makeFilter(
    (row) =>
      (row.environment !== "preview" || row.audience !== "public") &&
      new Set(row.incidents).size === row.incidents.length &&
      new Set(row.activity).size === row.activity.length,
  ),
);
const source = { provider, connectionId, repositoryId, root: ServiceRoot };
const Service = Schema.Struct({
  serviceId: ServiceId,
  ...source,
  environments: Schema.NonEmptyArray(Environment),
}).check(
  Schema.makeFilter(
    ({ environments }) =>
      new Set(environments.map((row) => row.environment)).size ===
      environments.length,
  ),
);
const Project = Schema.Struct({
  projectId,
  team,
  services: Schema.NonEmptyArray(Service),
}).check(
  Schema.makeFilter(
    ({ services }) =>
      new Set(services.map((service) => service.serviceId)).size ===
      services.length,
  ),
);

// Supplied afresh by the trusted host. Expire the whole snapshot at the
// earliest session or grant expiry. An unscoped policy cannot list a project.
export const DirectoryAccess = Schema.Struct({
  organizationId,
  principal: Principal,
  revision: Schema.Natural.pipe(Schema.brand("DirectoryPolicyRevision")),
  expires: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }),
  ).pipe(Schema.brand("DirectoryAccessExpiry")),
  policies: Schema.Array(Policy),
}).check(
  Schema.makeFilter(
    ({ organizationId, policies }) =>
      policies.every((p) => p.changeScope?.organizationId === organizationId) &&
      new Set(policies.map((p) => p.changeScope?.projectId)).size ===
        policies.length,
  ),
);
const sameAccess = Schema.toEquivalence(DirectoryAccess);

// One trusted organisation registry. A service name is local to a project,
// and canonical repository roots cannot overlap across projects even via
// another connection. Supply only current caller-visible incident references
// from the observation view and activity from the authorised project history.
export const DirectoryRegistry = Schema.Struct({
  organizationId,
  issuer,
  audience,
  preparedFor: DirectoryAccess,
  projects: Schema.Array(Project),
}).check(
  Schema.makeFilter(({ projects }) => {
    if (new Set(projects.map((p) => p.projectId)).size !== projects.length)
      return false;
    const roots = projects
      .flatMap((p) =>
        p.services.map((s) => {
          const repository = [
            s.provider,
            s.provider === "github"
              ? s.repositoryId.toLowerCase()
              : s.repositoryId,
          ].join("\0");
          return {
            projectId: p.projectId,
            path: repository + "\0" + (s.root === "." ? "" : s.root + "/"),
          };
        }),
      )
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    // Keep the outermost root while traversing its descendants. Siblings
    // owned by different projects may otherwise hide a parent collision.
    let parent: (typeof roots)[number] | undefined;
    for (const root of roots) {
      if (!parent || !root.path.startsWith(parent.path)) parent = root;
      else if (root.projectId !== parent.projectId) return false;
    }
    return true;
  }),
);

export const DirectoryQuery = Schema.Struct({
  team: Schema.optionalKey(team),
  search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
});

const Row = Schema.Struct({
  organizationId,
  team,
  projectId,
  serviceId: ServiceId,
  provider,
  repositoryId,
  root: ServiceRoot,
  ...Environment.fields,
  grants: Schema.NonEmptyArray(Schema.Struct({ team, role: Role })),
});
export const DirectoryView = Schema.Struct({
  rows: Schema.Array(Row),
  counts: Schema.Struct({
    teams: Schema.Natural,
    projects: Schema.Natural,
    services: Schema.Natural,
    deployedEnvironments: Schema.Natural,
    incidents: Schema.Natural,
    activity: Schema.Natural,
  }),
});

function matches(row: typeof Row.Type, search: string) {
  return [
    row.team,
    row.projectId,
    row.serviceId,
    row.provider,
    row.repositoryId,
    row.root,
    row.environment,
    row.audience,
    String(row.generation),
    ...row.incidents,
    ...row.activity,
  ].some((value) => value.toLowerCase().includes(search));
}

function visibleRows(
  organizationId: typeof ChangeScope.Type.organizationId,
  { team, projectId, services }: typeof Project.Type,
  grants: typeof Policy.Type.grants,
) {
  const rows: (typeof Row.Type)[] = [];
  for (const {
    serviceId,
    provider,
    repositoryId,
    root,
    environments,
  } of services) {
    for (const {
      environment,
      audience,
      generation,
      incidents,
      activity,
    } of environments) {
      const roles = grants.flatMap((grant) => {
        const role = grant[environment];
        return role ? [{ team: grant.team, role }] : [];
      });
      if (!Array.isArrayNonEmpty(roles)) continue;
      rows.push(
        Row.make({
          organizationId,
          team,
          projectId,
          serviceId,
          provider,
          repositoryId,
          root,
          environment,
          audience,
          generation,
          incidents,
          activity,
          grants: roles,
        }),
      );
    }
  }
  return rows;
}

function overview(rows: readonly (typeof Row.Type)[]) {
  return DirectoryView.make({
    rows,
    counts: {
      teams: new Set(rows.map((r) => r.team)).size,
      projects: new Set(rows.map((r) => r.projectId)).size,
      services: new Set(rows.map((r) => r.projectId + "/" + r.serviceId)).size,
      deployedEnvironments: rows.filter((row) => row.generation > 0).length,
      incidents: rows.reduce((sum, r) => sum + r.incidents.length, 0),
      activity: rows.reduce((sum, r) => sum + r.activity.length, 0),
    },
  });
}

const sameScope = Schema.toEquivalence(ChangeScope);
function projectGrants(
  actor: Actor,
  access: typeof DirectoryAccess.Type,
  projectId: typeof ChangeScope.Type.projectId,
) {
  const scope = { organizationId: access.organizationId, projectId };
  if (actor.changeScope && !sameScope(actor.changeScope, scope)) return [];
  const policy = access.policies.find(
    (p) => p.changeScope && sameScope(p.changeScope, scope),
  );
  return policy &&
    policy.issuer === actor.issuer &&
    policy.audience === actor.audience
    ? grantsFor(policy, actor.principal)
    : [];
}

// Query controls presentation only. Never combine grants to infer an action.
export const projectDirectory = Effect.fn("project.directory")(function* (
  actor: Actor,
  registry: typeof DirectoryRegistry.Type,
  access: typeof DirectoryAccess.Type,
  query: typeof DirectoryQuery.Type,
) {
  const now = yield* Clock.currentTimeMillis;
  if (
    !Schema.is(DirectoryRegistry)(registry) ||
    !Schema.is(DirectoryAccess)(access) ||
    !Schema.is(DirectoryQuery)(query) ||
    actor.issuer !== registry.issuer ||
    actor.audience !== registry.audience ||
    actor.principal !== access.principal ||
    !sameAccess(registry.preparedFor, access) ||
    access.organizationId !== registry.organizationId ||
    !actor.sessionActiveAt(now) ||
    !(now < access.expires)
  )
    return overview([]);

  const rows = registry.projects.flatMap((project) => {
    const grants = projectGrants(actor, access, project.projectId);
    if (!grants.length || (query.team && project.team !== query.team))
      return [];
    return visibleRows(registry.organizationId, project, grants);
  });
  const search = query.search?.trim().toLowerCase();
  return overview(search ? rows.filter((row) => matches(row, search)) : rows);
});
