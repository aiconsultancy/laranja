import { expect, test } from "bun:test";

import { ConfigProvider, Effect } from "effect";
import { FetchHttpClient } from "effect/http";

import { localGit } from "../src/hosts/git.ts";
import { agreement } from "../src/hosts/preview.ts";
import { selectedPreview } from "../src/hosts/selected-preview.ts";
import { Snapshots } from "../src/preview-plan/index.ts";
import { comparison, decision } from "./hosted-client-fixture.ts";

const path = "examples/change.json";
const origin = "https://site.example.org";
const read = "GET " + origin + "/p/change?changeId=" + decision.changeId;

const selected = Effect.gen(function* () {
  const { proposal, proposalDigest } = yield* agreement(path);
  const { revision } = yield* (yield* Snapshots).head;
  const pin = {
    ...comparison.candidates[0].pin,
    revision,
    proposalDigest,
    root: "examples/welcome",
  };
  const approval = {
    by: "user:reviewer",
    reason: decision.reason,
    revision,
    generation: pin.generation,
  };
  const row = {
    pin,
    available: true,
    approval,
    approvalStatus: "current",
    blockers: ["already-selected"],
    nextActions: [],
  };
  const selection = {
    ...approval,
    by: "user:selector",
    current: true,
    candidateId: pin.candidateId,
  };
  const view = {
    ...comparison,
    proposal,
    proposalDigest,
    sequence: 3,
    candidates: [row],
    selection,
  };
  return { view, row, selection, pin };
});

const refuse = Effect.fn("test.refuseSelectedPreview")(function* (
  first: unknown,
  second?: unknown,
  phase: "changed" | "mismatch" | "candidate" = "changed",
) {
  const requests: string[] = [];
  const git = yield* Snapshots;
  let snapshotBetweenChecks = false;
  const mock = Object.assign(
    (url: unknown, init?: RequestInit) => {
      requests.push(String(init?.method) + " " + String(url));
      return Promise.resolve(
        Response.json(requests.length === 1 ? first : (second ?? first)),
      );
    },
    { preconnect: fetch.preconnect },
  );
  const error = yield* selectedPreview([
    path,
    decision.candidateId,
    "3",
    decision.review,
    "--json",
  ]).pipe(
    Effect.provideService(Snapshots, {
      base: git.base,
      head: git.head.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (requests.length === 1) snapshotBetweenChecks = true;
          }),
        ),
      ),
    }),
    Effect.provideService(FetchHttpClient.Fetch, mock),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          LARANJA_ORIGIN: origin,
          LARANJA_ACCESS_JWT: "test.app.token",
        }),
      ),
    ),
    Effect.flip,
  );
  expect(error.phase).toBe(phase);
  expect(requests).toEqual(second ? [read, read] : [read]);
  if (second) expect(snapshotBetweenChecks).toBe(true);
});

test("selected preview refuses a stale or inconsistent decision before publishing", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { view, row, selection, pin } = yield* selected;
      for (const invalid of [
        null,
        { ...selection, current: false },
        { ...selection, by: row.approval.by },
        { ...selection, generation: 0 },
        { ...selection, candidateId: "alternative" },
      ])
        yield* refuse({ ...view, selection: invalid });
      yield* refuse({ ...view, candidates: [row, row] });
      const source = comparison.candidates[0].pin.source;
      for (const invalid of [
        { ...row, approval: null },
        { ...row, approval: { ...row.approval, revision: pin.base } },
        { ...row, pin: { ...pin, changeId: "other" } },
        { ...row, pin: { ...pin, version: 2 } },
        { ...row, pin: { ...pin, proposalDigest: "f".repeat(64) } },
        {
          ...row,
          pin: { ...pin, source: { ...source, provider: "local-git" } },
        },
        {
          ...row,
          pin: {
            ...pin,
            source: { ...source, scope: { ...pin.scope, projectId: "other" } },
          },
        },
        { ...row, approvalStatus: "revoked" },
        { ...row, approval: { ...row.approval, generation: 0 } },
        { ...row, available: false },
        { ...row, pin: { ...pin, source: null } },
        { ...row, pin: { ...pin, base: pin.revision } },
        {
          ...row,
          pin: { ...pin, scope: { ...pin.scope, projectId: "other" } },
        },
      ])
        yield* refuse({ ...view, candidates: [invalid] });
    }).pipe(Effect.provide(localGit)),
  ));

test("selected preview requires the reviewed proposal and exact checkout", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { view, row, selection, pin } = yield* selected;
      yield* refuse({ ...view, review: "e".repeat(64) });
      const mismatch = (input: unknown) => refuse(input, undefined, "mismatch");
      yield* mismatch({ ...view, proposalDigest: comparison.proposalDigest });
      yield* mismatch({ ...view, proposal: { ...view.proposal, version: 2 } });
      yield* mismatch({
        ...view,
        proposal: { ...view.proposal, outcome: "Different outcome" },
      });
      const revision = comparison.candidates[0].pin.revision;
      yield* refuse(
        {
          ...view,
          selection: { ...selection, revision },
          candidates: [
            {
              ...row,
              pin: { ...pin, revision },
              approval: { ...row.approval, revision },
            },
          ],
        },
        undefined,
        "candidate",
      );
    }).pipe(Effect.provide(localGit)),
  ));

test("selected preview rechecks the hosted decision after reading committed files", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { view, row, pin, selection } = yield* selected;
      yield* refuse(view, { ...view, sequence: 4 });
      yield* refuse(view, {
        ...view,
        candidates: [{ ...row, pin: { ...pin, root: "different" } }],
      });
      yield* refuse(view, {
        ...view,
        selection: { ...selection, current: false },
      });
    }).pipe(Effect.provide(localGit)),
  ));
