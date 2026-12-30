import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import {
  decodeRecord,
  execution,
  drill,
  pause,
  activate,
  restore,
} from "./approval-site-fixture.ts";
import { expectStaged } from "./pilot-fixture.ts";
import { agent, observer, runner, scope } from "./signed-fixture.ts";

test(
  "independent services complete a signed handover and read recovery evidence",
  () =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const operator = agent;
        const approver = "service:review.access";
        const { staffed, configure, earlier, approve, submit } = site;
        const policy = {
          ...staffed.policy,
          verifiers: [approver],
          members: [
            { principal: operator, team: "ops" },
            { principal: approver, team: "build" },
          ],
        };
        const expires = (yield* Clock.currentTimeMillis) + 600_000;
        const rules = {
          ...staffed,
          policy,
          delegations: [],
          expiries: [operator, approver, runner, observer].map((principal) => ({
            principal,
            expires,
          })),
        };
        const order = (instruction: object) => ({
          operator,
          instruction,
          target: earlier,
          approval: { requester: operator, approver },
        });
        const stage = (step: object) =>
          Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(step).pipe(
            Effect.flatMap(site.stageText),
          );
        yield* configure(rules);
        const first = order(site.importOrder);
        const legacy = yield* stage({
          operator,
          instruction: first.instruction,
          target: earlier,
        });
        expect((yield* site.readImport(operator, legacy)).status).toBe(403);
        const foreign = {
          ...rules,
          policy: {
            ...policy,
            changeScope: { organizationId: "example", projectId: "elsewhere" },
          },
        };
        const other = "service:other.access";
        yield* configure({
          ...rules,
          policy: {
            ...policy,
            members: [...policy.members, { principal: other, team: "ops" }],
          },
          expiries: [...rules.expiries, { principal: other, expires }],
        });
        const forged = yield* stage({
          ...first,
          approval: { requester: other, approver },
        });
        expect((yield* approve(forged, approver)).status).toBe(403);
        const pin = yield* stage(first);
        const nomination = {
          id: "nomination",
          delegator: "user:owner",
          team: "ops",
          operation: earlier.operation,
          plan: earlier.plan,
          generation: earlier.generation + 1,
          expires,
        };
        for (const participant of [operator, approver]) {
          yield* configure({
            ...rules,
            delegations: [{ ...nomination, agent: participant }],
          });
          expect((yield* approve(pin, approver)).status).toBe(403);
        }
        for (const conflict of [
          { observer: operator },
          { policy: { ...policy, runner: operator } },
        ]) {
          yield* configure({ ...rules, ...conflict });
          expect((yield* approve(pin, approver)).status).toBe(403);
        }
        yield* configure(foreign);
        expect((yield* approve(pin, approver)).status).toBe(403);
        yield* configure(rules);
        const before = yield* site.snapshot;
        for (const who of [operator, observer, runner])
          expect((yield* approve(pin, who)).status).toBe(403);
        expect((yield* submit(operator, pin)).status).toBe(403);
        expect(yield* site.snapshot).toEqual(before);
        expect((yield* approve(pin, approver)).status).toBe(200);
        expect((yield* submit(approver, pin)).status).toBe(403);
        yield* configure({ ...rules, revoked: [approver] });
        expect((yield* submit(operator, pin)).status).toBe(403);
        yield* configure(rules);
        expect((yield* submit(operator, pin)).status).toBe(403);
        expect((yield* approve(pin, approver)).status).toBe(200);
        expect((yield* submit(operator, pin)).status).toBe(200);
        yield* host.restart;
        yield* expectStaged(yield* site.readImport(operator, pin), true, pin);
        const snapshot = yield* site.snapshot;
        const saved = yield* decodeRecord(execution(snapshot, pin));
        const control = yield* host.control;
        const bindCurrentVersion = Effect.gen(function* () {
          const current = yield* Effect.promise(() =>
            control.head(scope + "/rules"),
          );
          if (!current) return yield* Effect.die("Missing rules");
          const altered = {
            ...saved,
            authority: { ...saved.authority, policyVersion: current.version },
          };
          yield* site.loadSnapshot({
            ...snapshot.storage,
            ["handover:execution:" + pin]: altered,
            ["handover:approval:" + pin]: altered,
            "migration:current-import": {
              execution: altered,
              rawOrder: pin,
              version: site.firstVersion,
            },
          });
        });
        yield* configure(rules);
        yield* bindCurrentVersion;
        yield* expectStaged(yield* site.readImport(operator, pin), true, pin);
        yield* configure({
          ...rules,
          delegations: [{ ...nomination, agent: approver }],
        });
        yield* bindCurrentVersion;
        expect((yield* site.readImport(operator, pin)).status).toBe(409);
        const starts = yield* Clock.currentTimeMillis;
        yield* site.put(scope + "/rules", {
          kind: "InspectImport",
          scope,
          order: pin,
          principal: operator,
          issuer: keys.issuer,
          audience: keys.audience,
          starts,
          expires: starts + 600_000,
        });
        yield* site.loadSnapshot(snapshot.storage);
        yield* expectStaged(yield* site.readImport(operator, pin), true, pin);
        yield* bindCurrentVersion;
        expect((yield* site.readImport(operator, pin)).status).toBe(409);
        yield* site.loadSnapshot(snapshot.storage);
        yield* configure(rules);
        for (const instruction of [pause, activate, restore]) {
          const step = order(instruction);
          const digest = yield* stage(step);
          expect((yield* approve(digest, approver)).status).toBe(200);
          expect((yield* submit(operator, digest)).status).toBe(200);
          yield* site.put(scope + "/handover-receipt", step);
          const saved = yield* site.snapshot;
          expect((yield* site.readReceipt(approver, digest)).status).toBe(403);
          expect((yield* site.readReceipt(operator, digest)).status).toBe(200);
          expect(yield* site.snapshot).toEqual(saved);
          if (instruction === restore) {
            yield* configure(foreign);
            expect((yield* site.readReceipt(operator, digest)).status).toBe(
              403,
            );
          }
        }
      }),
    ),
  30_000,
);
