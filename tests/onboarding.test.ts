import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { type Brand, DateTime, Effect, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";

import { Policy, type Principal } from "../src/hosts/access.ts";
import { ChangeScope, Proposal } from "../src/preview-plan/index.ts";
import {
  checks,
  draft,
  scope,
  scopedPolicy,
} from "./outcome-studio-fixture.ts";
import { authorize, owner, sign } from "./site-fixture.ts";

const Fields = Schema.Struct({
  stepOne: Schema.Struct({ displayName: Schema.NonEmptyString }),
  stepTwo: Schema.Struct({
    locale: Schema.NonEmptyString,
    reminders: Schema.Boolean,
  }),
});
const Link = Schema.String.check(
  Schema.isPattern(/^https:\/\/signup\.example\.org\/resume\/[a-f0-9]{64}$/),
).pipe(Schema.brand("OnboardingResumeLink"));
type Saved = {
  readonly applicant: typeof Principal.Type;
  readonly fields: typeof Fields.Type;
  readonly expires: DateTime.Utc;
  readonly link: typeof Link.Type | null;
};
type Has<T extends string, Value extends Brand.Brand<T>> = Value;
export type OnboardingContract = [
  Has<"PrincipalId", Saved["applicant"]>,
  Has<"OnboardingResumeLink", NonNullable<Saved["link"]>>,
];

const fields = {
  stepOne: { displayName: "Sample" },
  stepTwo: { locale: "en", reminders: false },
};
const initial = await sign("reader", { jti: "first" });
const anotherSession = () =>
  Effect.promise(() => sign("reader", { jti: "returning" }));
const denied = () => Effect.fail(new Response(null, { status: 403 }));
const sameScope = Schema.toEquivalence(ChangeScope);

// Each preview has an independent draft per applicant. The test clock ages drafts.
// Existing Access verification uses live time and locally signed assertions.
const preview = Effect.fnUntraced(function* (mode: "sign-in" | "link") {
  const saved = yield* Ref.make<ReadonlyMap<Saved["applicant"], Saved>>(
    new Map(),
  );
  const permissions = yield* Ref.make<typeof Policy.Encoded>(scopedPolicy);
  const authenticate = Effect.fnUntraced(function* (token: string) {
    const policy = yield* Ref.get(permissions);
    const actor = yield* authorize(
      yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
        policy,
      ).pipe(Effect.mapError(() => new Response(null, { status: 403 }))),
      new Request("https://signup.example.org/", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
    ).pipe(TestClock.withLive);
    if (
      policy !== (yield* Ref.get(permissions)) ||
      !actor.principal.startsWith("user:") ||
      !actor.allowed("read") ||
      actor.issuer !== scopedPolicy.issuer ||
      actor.audience !== scopedPolicy.audience ||
      !actor.changeScope ||
      !sameScope(actor.changeScope, scope)
    )
      return yield* denied();
    return actor;
  });
  const stepThree = (token: string, current: Saved) => ({
    step: 3,
    fields: structuredClone(current.fields),
    finish: Effect.gen(function* () {
      const actor = yield* authenticate(token);
      const now = yield* DateTime.now;
      if (
        actor.principal !== current.applicant ||
        DateTime.isGreaterThanOrEqualTo(now, current.expires)
      )
        return yield* denied();
      const completed = yield* Ref.modify(saved, (drafts) => {
        if (drafts.get(actor.principal) !== current) return [false, drafts];
        const remaining = new Map(drafts);
        remaining.delete(actor.principal);
        return [true, remaining];
      });
      if (!completed) return yield* denied();
      return "complete";
    }),
  });
  const save = Effect.fnUntraced(function* (token: string, input: unknown) {
    const actor = yield* authenticate(token);
    const values = yield* Schema.decodeUnknownEffect(Fields)(input, {
      onExcessProperty: "error",
    });
    const now = yield* DateTime.now;
    const link =
      mode === "link"
        ? Link.make(
            "https://signup.example.org/resume/" +
              randomBytes(32).toString("hex"),
          )
        : null;
    const current: Saved = {
      applicant: actor.principal,
      fields: values,
      expires: DateTime.add(now, { hours: 48 }),
      link,
    };
    yield* Ref.update(saved, (drafts) =>
      new Map(drafts).set(actor.principal, current),
    );
    return { ...stepThree(token, current), link };
  });
  const resume = Effect.fnUntraced(function* (
    token: string,
    link: Saved["link"],
  ) {
    const actor = yield* authenticate(token);
    const now = yield* DateTime.now;
    const current = yield* Ref.modify(saved, (drafts) => {
      const stored = drafts.get(actor.principal);
      if (!stored) return [null, drafts];
      if (DateTime.isGreaterThanOrEqualTo(now, stored.expires)) {
        const remaining = new Map(drafts);
        remaining.delete(actor.principal);
        return [null, remaining];
      }
      if (stored.link !== link || (mode === "link" && !link))
        return [null, drafts];
      const resumed = { ...stored, link: null };
      return [resumed, new Map(drafts).set(actor.principal, resumed)];
    });
    if (!current) return yield* denied();
    return stepThree(token, current);
  });
  return { save, resume, permissions, authenticate };
});

const refused = <A>(operation: Effect.Effect<A, Response>) =>
  Effect.flip(operation).pipe(Effect.map((response) => response.status));

for (const mode of ["sign-in", "link"] as const) {
  test(mode + " · " + checks.restore, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const site = yield* preview(mode);
        const { link } = yield* site.save(initial, fields);
        expect(link !== null).toBe(mode === "link");
        const restored = yield* site.resume(yield* anotherSession(), link);
        expect(restored.step).toBe(3);
        expect(yield* restored.finish).toBe("complete");
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  test(mode + " · " + checks.secondDevice, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const site = yield* preview(mode);
        const { link, finish } = yield* site.save(initial, fields);
        yield* TestClock.adjust("24 hours");
        const second = yield* anotherSession();
        expect(second).not.toBe(initial);
        const restored = yield* site.resume(second, link);
        expect(yield* refused(finish)).toBe(403);
        expect(restored.step).toBe(3);
        expect(yield* restored.finish).toBe("complete");
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  test(mode + " · " + checks.fields, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const site = yield* preview(mode);
        const input = structuredClone(fields);
        const { link, fields: returned } = yield* site.save(initial, input);
        Object.assign(returned.stepTwo, { reminders: true });
        input.stepOne.displayName = "Changed locally";
        const restored = yield* site.resume(yield* anotherSession(), link);
        expect(restored.fields).toEqual(fields);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  test(mode + " · " + checks.otherApplicant, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const site = yield* preview(mode);
        const { link } = yield* site.save(initial, fields);
        // The second account has the same email claim and stronger permissions.
        expect((yield* site.authenticate(owner)).allowed("promote")).toBe(true);
        expect(yield* refused(site.resume(owner, link))).toBe(403);
        const secondFields = {
          stepOne: { displayName: "Second" },
          stepTwo: { locale: "es", reminders: true },
        };
        const other = yield* site.save(owner, secondFields);
        if (mode === "link") {
          expect(yield* refused(site.resume(owner, link))).toBe(403);
          expect(yield* refused(site.resume(initial, other.link))).toBe(403);
        }
        const second = yield* site.resume(owner, other.link);
        expect(second.fields).toEqual(secondFields);
        expect(yield* refused(other.finish)).toBe(403);
        expect(yield* second.finish).toBe("complete");
        expect(yield* refused(second.finish)).toBe(403);
        const original = yield* site.resume(initial, link);
        expect(original.fields).toEqual(fields);
        expect(yield* original.finish).toBe("complete");
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  test(mode + " · " + checks.grants, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const site = yield* preview(mode);
        const { link } = yield* site.save(initial, fields);
        const original = yield* Ref.get(site.permissions);
        expect((yield* site.authenticate(initial)).allowed("promote")).toBe(
          false,
        );
        for (const change of [
          { members: [] },
          { grants: [] },
          { changeScope: { ...scope, organizationId: "elsewhere" } },
        ]) {
          const changed = { ...original, ...change };
          yield* Schema.decodeEffect(Policy)(changed);
          yield* Ref.set(site.permissions, changed);
          expect(yield* refused(site.resume(initial, link))).toBe(403);
        }
        yield* Ref.set(site.permissions, original);
        const restored = yield* site.resume(initial, link);
        expect((yield* site.authenticate(initial)).allowed("promote")).toBe(
          false,
        );
        expect(yield* Ref.get(site.permissions)).toEqual(original);
        yield* Ref.set(site.permissions, { ...original, grants: [] });
        expect(yield* refused(restored.finish)).toBe(403);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  test(mode + " · " + checks.normal, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const site = yield* preview(mode);
        const next = yield* site.save(initial, fields);
        expect(yield* next.finish).toBe("complete");
        expect(yield* refused(site.resume(initial, next.link))).toBe(403);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  test(mode + " · " + checks.expiry, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const site = yield* preview(mode);
        const control = yield* preview(mode);
        const { link } = yield* site.save(initial, fields);
        const before = yield* control.save(initial, fields);
        yield* TestClock.adjust(48 * 3_600_000 - 1);
        const last = yield* control.resume(initial, before.link);
        expect(last.step).toBe(3);
        yield* TestClock.adjust(1);
        expect(yield* refused(site.resume(initial, link))).toBe(403);
        expect(yield* refused(last.finish)).toBe(403);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  test(mode + " · " + checks.identity, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const site = yield* preview(mode);
        const { link } = yield* site.save(initial, fields);
        for (const token of [
          "",
          "invalid",
          yield* Effect.promise(() => sign("reader", { exp: 1 })),
          yield* Effect.promise(() => sign("reader", { aud: "other" })),
          yield* Effect.promise(() => sign("")),
        ])
          expect(yield* refused(site.resume(token, link))).toBe(403);
        expect((yield* site.resume(initial, link)).step).toBe(3);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );
}

test("C-24 candidates share eight checks and keep separate drafts for the same applicant", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const proposal = yield* Schema.decodeEffect(Proposal)(draft);
      expect(proposal.changeId).toBe(Proposal.fields.changeId.make("C-24"));
      expect(proposal.examples).toHaveLength(8);
      expect([...proposal.examples]).toEqual(Object.values(checks));
      const a = yield* preview("sign-in");
      const b = yield* preview("link");
      const otherFields = { ...fields, stepOne: { displayName: "Second" } };
      yield* a.save(initial, fields);
      const { link } = yield* b.save(initial, otherFields);
      expect(yield* refused(a.resume(initial, link))).toBe(403);
      expect(yield* refused(b.resume(initial, null))).toBe(403);
      expect((yield* a.resume(initial, null)).fields).toEqual(fields);
      expect((yield* b.resume(initial, link)).fields).toEqual(otherFields);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("a fresh link replaces the old link and two simultaneous uses restore once", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const site = yield* preview("link");
      const old = yield* site.save(initial, fields);
      const { link } = yield* site.save(initial, fields);
      if (!link) return yield* Effect.die("Missing link");
      expect(yield* refused(old.finish)).toBe(403);
      const encoded = yield* Schema.encodeEffect(Link)(link);
      expect(yield* Schema.decodeEffect(Link)(encoded)).toBe(link);
      expect(Schema.is(Link)("invalid")).toBe(false);
      expect(yield* refused(site.resume(initial, old.link))).toBe(403);
      const use = Effect.result(site.resume(initial, link));
      const results = yield* Effect.all([use, use], { concurrency: 2 });
      expect(results.map((result) => result._tag).sort()).toEqual([
        "Failure",
        "Success",
      ]);
      expect(yield* refused(site.resume(initial, link))).toBe(403);
      expect(yield* refused(site.resume(initial, null))).toBe(403);
      const replacement = yield* site.save(initial, fields);
      expect(replacement.link).not.toBeNull();
      expect(replacement.link).not.toBe(link);
      expect(yield* refused(site.resume(initial, link))).toBe(403);
      const restored = yield* site.resume(initial, replacement.link);
      expect(restored.fields).toEqual(fields);
      expect(yield* restored.finish).toBe("complete");
    }).pipe(Effect.provide(TestClock.layer())),
  ));
