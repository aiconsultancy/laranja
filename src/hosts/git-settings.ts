import { Clock, Effect, Schema, Struct } from "effect";

import {
  ChangeScope,
  PlanError,
  Revision,
  SourceAlias,
} from "../preview-plan/index.ts";
import { Policy, Principal, type verifier } from "./access.ts";
import { DecisionRecord } from "./hosted-change.ts";
import { hash } from "./import-site.ts";
import { planPreferences, readPreferences } from "./project-config-file.ts";
import {
  ConfigApplyInput,
  ConfigPlanInput,
  prepareConfigPlan,
  ProjectConfig,
} from "./project-config.ts";

const strict = { onExcessProperty: "error" } as const;
const access = () => PlanError.make({ phase: "access" });
const conflict = () => PlanError.make({ phase: "conflict" });
const unavailable = () => PlanError.make({ phase: "store" });
const sameScope = Schema.toEquivalence(ChangeScope);
const sameSource = Schema.toEquivalence(SourceAlias);
const path = Schema.Literal("laranja.yaml");
const yaml = Schema.String.check(
  Schema.isMaxLength(65536),
  Schema.makeFilter(
    (s) => !/\p{Cs}/u.test(s) && new TextEncoder().encode(s).length <= 65536,
  ),
);

const values = ProjectConfig.mapFields(Struct.omit(["canEdit"]));

// A whole-file patch against a pinned parent. Never expose a gateway apply command.
export const SettingsPatch = Schema.Struct({
  source: SourceAlias,
  base: Revision,
  path,
  yaml,
  author: Principal,
  current: values,
  next: ConfigPlanInput,
  digest: ConfigApplyInput.fields.digest,
});
const accepted = Schema.Struct({
  source: SourceAlias,
  base: Revision,
  head: Revision,
  generation: DecisionRecord.fields.generation,
  author: Principal,
  path,
  yaml,
  review: Schema.Struct({
    ...DecisionRecord.fields,
    action: Schema.Literal("approve"),
    approvalStatus: Schema.Literal("current"),
    digest: SettingsPatch.fields.digest,
  }),
});

// Only the trusted host supplies the owner, effective values at base, current
// protected ref and independently verified approval. Never parse these from Git.
export const GitSettingsSnapshot = Schema.Struct({
  owner: Schema.Literal("git"),
  policy: Policy,
  source: SourceAlias,
  base: Revision,
  prior: values,
  locked: Schema.Struct({
    guidance: Schema.Boolean,
    warningHours: Schema.Boolean,
  }),
  accepted: Schema.NullOr(accepted),
});
const sameSnapshot = Schema.toEquivalence(GitSettingsSnapshot);
type Snapshot = typeof GitSettingsSnapshot.Type;
interface Host {
  readonly current: () => unknown;
  readonly verify: ReturnType<typeof verifier>;
}
const read = (host: Host) =>
  Effect.try({ try: () => host.current(), catch: unavailable }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(GitSettingsSnapshot, strict)),
    Effect.mapError(unavailable),
  );

const open = Effect.fnUntraced(function* (host: Host, request: Request) {
  const snapshot = yield* read(host);
  const { policy, prior, source } = snapshot;
  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    policy,
  ).pipe(Effect.mapError(unavailable));
  const actor = yield* host.verify(raw, request).pipe(Effect.mapError(access));
  if (
    !actor.allowed("read") ||
    !actor.changeScope ||
    !sameScope(actor.changeScope, source.scope) ||
    !sameScope(prior.scope, source.scope)
  )
    return yield* access();
  const confirm = Effect.gen(function* () {
    if (!sameSnapshot(snapshot, yield* read(host))) return yield* conflict();
    if (!actor.sessionActiveAt(yield* Clock.currentTimeMillis))
      return yield* access();
  });
  return { actor, snapshot, confirm };
});

const inspect = Effect.fnUntraced(function* (
  { source, base, policy, prior, locked }: Snapshot,
  author: typeof Principal.Type,
  text: string,
) {
  const file = yield* readPreferences(text);
  if (
    (locked.guidance && prior.guidance !== file.guidance) ||
    (locked.warningHours && prior.warningHours !== file.warningHours)
  )
    return yield* access();
  const encoded = yield* Schema.encodeEffect(
    Schema.fromJsonString(SourceAlias),
  )(source).pipe(Effect.mapError(unavailable));
  const key =
    "git-preview-config/" +
    hash(
      [
        policy.issuer,
        policy.audience,
        encoded,
        base,
        locked.guidance,
        locked.warningHours,
        text,
      ].join("\0"),
    );
  const current = { ...prior, canEdit: true };
  const { apply } = yield* planPreferences(
    file,
    Effect.succeed(current),
    (input) =>
      prepareConfigPlan(key, author, current, input).pipe(
        Effect.mapError((e) => (e.status === 409 ? conflict() : unavailable())),
      ),
  );
  const { digest, ...next } = apply;
  return SettingsPatch.make({
    source,
    base,
    path: "laranja.yaml",
    yaml: text,
    author,
    current: prior,
    next,
    digest,
  });
});

export const proposeSettings = Effect.fn("config.proposeGit")(function* (
  host: Host,
  request: Request,
  input: unknown,
) {
  const { actor, snapshot, confirm } = yield* open(host, request);
  if (!actor.canApproveChange(actor.principal)) return yield* access();
  if (snapshot.accepted) return yield* conflict();
  const text = yield* Schema.decodeUnknownEffect(yaml)(input).pipe(
    Effect.mapError(() => PlanError.make({ phase: "arguments" })),
  );
  const patch = yield* inspect(snapshot, actor.principal, text);
  yield* confirm;
  return patch;
});

export const GitSettings = Schema.Struct({
  owner: Schema.Literal("git"),
  source: SourceAlias,
  head: Revision,
  effective: ProjectConfig,
});

// Read-only projection. Git alone accepts the patch. A branch move or a
// different merge commit requires a new review, even with identical YAML.
export const acceptedSettings = Effect.fn("config.acceptedGit")(function* (
  host: Host,
  request: Request,
) {
  const { actor, snapshot, confirm } = yield* open(host, request);
  const tip = snapshot.accepted;
  if (
    !tip ||
    !sameSource(tip.source, snapshot.source) ||
    tip.base !== snapshot.base ||
    tip.head === tip.base ||
    tip.head !== tip.review.revision ||
    tip.generation !== tip.review.generation
  )
    return yield* conflict();
  const { by, digest } = tip.review;
  if (
    by === tip.author ||
    !actor.canApproveChange(by) ||
    !actor.canApproveChange(tip.author)
  )
    return yield* access();
  const checked = yield* inspect(snapshot, tip.author, tip.yaml);
  if (checked.digest !== digest) return yield* conflict();
  yield* confirm;
  const { expected, guidance, warningHours } = checked.next;
  return GitSettings.make({
    owner: "git",
    source: tip.source,
    head: tip.head,
    effective: ProjectConfig.make({
      scope: tip.source.scope,
      origin: "project",
      canEdit: false,
      revision: ProjectConfig.fields.revision.make(expected + 1),
      guidance,
      warningHours,
    }),
  });
});
