import { Effect, Scheduler, Schema } from "effect";

import { ChangeScope } from "../preview-plan/index.ts";
import { Principal } from "../release/index.ts";
import type { verifier } from "./access.ts";
import type { Comparison } from "./hosted-change.ts";
import { hash } from "./import-site.ts";
import type { Store } from "./store.ts";

type Actor = Effect.Success<ReturnType<ReturnType<typeof verifier>>>;
const Revision = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
).pipe(Schema.brand("ProjectConfigRevision"));
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
  Schema.brand("ConfigPlanDigest"),
);
const Guidance = Schema.String.annotate({
  description:
    "One line of plain text. The planner counts UTF-16 code units and rejects controls, line separators, unpaired surrogates, formatting and default-ignorable characters.",
})
  .check(
    Schema.isMaxLength(280),
    Schema.makeFilter(
      (value) =>
        !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(
          value,
        ),
    ),
  )
  .pipe(Schema.brand("ReviewGuidance"));
const WarningHours = Schema.Int.annotate({
  description:
    "Hours before a verified preview expires. Zero disables the warning.",
})
  .check(Schema.isBetween({ minimum: 0, maximum: 168 }))
  .pipe(Schema.brand("PreviewWarningHours"));
const preferences = {
  guidance: Guidance,
  warningHours: WarningHours,
};
export const configDefaults = Object.freeze({
  guidance: Guidance.make(""),
  warningHours: WarningHours.make(2),
});
export const ConfigQuery = Schema.Record(Schema.String, Schema.Never);
export const ConfigPlanInput = Schema.Struct({
  expected: Revision,
  ...preferences,
});
export const ConfigApplyInput = Schema.Struct({
  ...ConfigPlanInput.fields,
  digest: Digest,
});
export const ProjectConfig = Schema.Struct({
  scope: ChangeScope,
  origin: Schema.Literals(["default", "project"]),
  revision: Revision,
  ...preferences,
  canEdit: Schema.Boolean,
});
export const ConfigPlan = Schema.Struct({
  current: ProjectConfig,
  apply: ConfigApplyInput,
}).check(
  Schema.makeFilter(
    ({ current, apply }) =>
      current.canEdit && current.revision === apply.expected,
  ),
);

export function previewWarnings(
  config: typeof ProjectConfig.Type,
  view: typeof Comparison.Type,
  epochMilliseconds: number,
): ReadonlyArray<
  (typeof Comparison.Type.candidates)[number]["pin"]["candidateId"]
> {
  if (
    !config.warningHours ||
    !Schema.toEquivalence(ChangeScope)(config.scope, view.scope)
  )
    return [];
  const threshold = config.warningHours * 3_600_000;
  return view.candidates.flatMap(({ preview, pin }) => {
    if (preview?.status !== "verified") return [];
    const remaining = preview.ticket.expires - epochMilliseconds;
    return remaining > 0 && remaining <= threshold ? [pin.candidateId] : [];
  });
}

// The synthetic Git host reserves the same object as the conditional
// gateway writer. Neither a plan nor an apply can replace that reservation.
export const GitConfigFence = Schema.Struct({
  key: Schema.String,
  owner: Schema.Literal("git"),
});
const stored = Schema.fromJsonString(
  Schema.Union([
    GitConfigFence,
    Schema.Struct({
      key: Schema.String,
      revision: Revision.check(Schema.isGreaterThan(0)),
      ...preferences,
    }),
  ]),
);
export const configKey = (
  application: Pick<Actor, "issuer" | "audience">,
  scope: typeof ChangeScope.Type,
) =>
  [
    "preview-config",
    hash(application.issuer + "\0" + application.audience),
    scope.organizationId,
    scope.projectId,
  ].join("/");
const binding = Schema.fromJsonString(
  Schema.Struct({
    key: Schema.String,
    by: Principal,
    current: ProjectConfig,
    next: ConfigPlanInput,
  }),
);
const reject = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } });
const unavailable = () => reject(503);
const conflict = () => Effect.fail(reject(409));
const strict = { onExcessProperty: "error" } as const;

const read = Effect.fn("config.read")(function* (store: Store, key: string) {
  const object = yield* Effect.tryPromise({
    try: () => store.get(key),
    catch: unavailable,
  });
  if (object && object.size > 4096) return yield* Effect.fail(unavailable());
  const saved = object
    ? yield* Effect.tryPromise({
        try: () => object.text(),
        catch: unavailable,
      }).pipe(
        Effect.flatMap((bytes) => Schema.decodeEffect(stored)(bytes, strict)),
        Effect.mapError(unavailable),
      )
    : null;
  if (saved && saved.key !== key) return yield* Effect.fail(unavailable());
  if (saved && "owner" in saved) return yield* conflict();
  return { saved, etag: object?.etag };
});

// Canonicalise both plans from explicitly named fields. Each owner supplies
// a distinct key. The digest confirms a reviewed plan, never an access grant.
export const prepareConfigPlan = Effect.fnUntraced(function* (
  key: string,
  by: typeof Principal.Type,
  current: typeof ProjectConfig.Type,
  { expected, guidance, warningHours }: typeof ConfigPlanInput.Type,
) {
  if (current.revision !== expected || expected === Number.MAX_SAFE_INTEGER)
    return yield* conflict();
  const next = { expected, guidance, warningHours };
  const encoded = yield* Schema.encodeEffect(binding)({
    key,
    by,
    current,
    next,
  }).pipe(Effect.mapError(unavailable));
  const apply = { ...next, digest: Digest.make(hash(encoded)) };
  return { current, apply };
});

// Only advisory preview preferences live here. Access grants, approval rules
// and release settings are outside this object's authority.
export function projectConfig(store: Store, actor: Actor) {
  const load = Effect.fn("config.load")(function* (edit: boolean) {
    const scope = actor.changeScope;
    if (!scope) return yield* Effect.fail(reject(404));
    const canEdit = actor.canApproveChange(actor.principal);
    if (!actor.allowed("read") || (edit && !canEdit))
      return yield* Effect.fail(reject(403));
    const key = configKey(actor, scope);
    const { saved, etag } = yield* read(store, key);
    const current: typeof ProjectConfig.Type = {
      scope,
      origin: saved ? "project" : "default",
      revision: saved?.revision ?? Revision.make(0),
      guidance: saved?.guidance ?? configDefaults.guidance,
      warningHours: saved?.warningHours ?? configDefaults.warningHours,
      canEdit,
    };
    return { current, key, etag };
  });

  const prepare = Effect.fn("config.prepare")(function* ({
    expected,
    guidance,
    warningHours,
  }: typeof ConfigPlanInput.Type) {
    const { current, key, etag } = yield* load(true);
    const plan = yield* prepareConfigPlan(key, actor.principal, current, {
      expected,
      guidance,
      warningHours,
    });
    return { plan, key, etag };
  });
  return {
    get: (_input: typeof ConfigQuery.Type) =>
      load(false).pipe(Effect.map(({ current }) => current)),
    plan: (input: typeof ConfigPlanInput.Type) =>
      prepare(input).pipe(Effect.map(({ plan }) => plan)),
    apply: Effect.fn("config.apply")(function* (
      input: typeof ConfigApplyInput.Type,
      current?: () => boolean,
    ) {
      const { plan, key, etag } = yield* prepare(input);
      if (plan.apply.digest !== input.digest) return yield* conflict();
      const { expected, guidance, warningHours } = plan.apply;
      const revision = Revision.make(expected + 1);
      const encoded = yield* Schema.encodeEffect(stored)({
        key,
        revision,
        guidance,
        warningHours,
      }).pipe(Effect.mapError(unavailable));
      const commit = Effect.gen(function* () {
        const put = yield* Effect.try({
          try: () => store.put.bind(store),
          catch: unavailable,
        });
        // A live request can outlast the calling fiber. Observe interruption
        // during the final session sample before dispatching the write.
        if (
          current &&
          !(yield* Effect.interruptible(
            Effect.try({ try: current, catch: unavailable }),
          ))
        )
          return yield* Effect.fail(reject(403));
        return yield* Effect.tryPromise({
          try: () =>
            put(key, encoded, {
              onlyIf:
                etag === undefined
                  ? { etagDoesNotMatch: "*" }
                  : { etagMatches: etag },
            }),
          catch: unavailable,
        });
      });
      const saved = yield* commit.pipe(
        Effect.provideService(Scheduler.PreventSchedulerYield, true),
      );
      if (!saved) return yield* conflict();
      return ProjectConfig.make({
        ...plan.current,
        origin: "project",
        revision,
        guidance,
        warningHours,
      });
    }),
  };
}
