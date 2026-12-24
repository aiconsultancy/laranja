import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigProvider, Console, Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import proposal from "../examples/change.json" with { type: "json" };
import { sha } from "../src/hosts/build.ts";
import { localGit } from "../src/hosts/git.ts";
import { Comparison } from "../src/hosts/hosted-change.ts";
import { comparePreview } from "../src/hosts/preview.ts";
import { Receipt, EvidenceId, WireCommand } from "../src/hosts/release.ts";
import { selectedPreview } from "../src/hosts/selected-preview.ts";
import { type PlanError, type Snapshots } from "../src/preview-plan/index.ts";
import { candidate, comparison } from "./hosted-client-fixture.ts";
import { fixture, owner, policy, sign, worker } from "./site-fixture.ts";

const site = "Selected guide";
const path = "proposal.json";
const { changeId } = proposal;
const { candidateId } = candidate;
const scope = comparison.scope;
const hostedPolicy = JSON.stringify({ ...policy, changeScope: scope });

function commitGuide() {
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Sample",
        "-c",
        "user.email=sample@example.org",
        ...args,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env["PATH"],
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
    ).trim();
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  mkdirSync("site");
  writeFileSync(path, JSON.stringify(proposal));
  writeFileSync("site/index.html", site);
  git("add", "site/index.html");
  git("commit", "-qm", "candidate");
  writeFileSync("site/index.html", "Uncommitted edits");
  return {
    ...candidate,
    root: "site",
    base,
    revision: git("rev-parse", "HEAD"),
  };
}

const select = async (
  call: ReturnType<typeof fixture>["call"],
  agent: string,
  guide: ReturnType<typeof commitGuide>,
) => {
  const change = {
    scope,
    changeId,
    proposals: [{ proposal, proposalDigest: sha(JSON.stringify(proposal)) }],
    candidates: [guide],
    evidence: [],
    selections: [],
    legacyImports: [],
  };
  const submit = async (body: unknown, token: string) => {
    const response = await call("/p/change", body, token);
    expect(response.status).toBe(200);
    return Schema.decodeUnknownSync(Comparison)(await response.json());
  };
  const decision = (view: typeof Comparison.Type) => ({
    changeId,
    candidateId,
    expected: view.sequence,
    review: view.review,
    reason: "Keep this guide",
  });
  const synced = await submit({ action: "sync", expected: 0, change }, owner);
  const approved = await submit(
    { action: "approve", ...decision(synced) },
    owner,
  );
  return submit({ action: "select", ...decision(approved) }, agent);
};

const run = Effect.fn("test.selectedPreview")(function* (
  env: ReturnType<typeof fixture>["env"],
  command: Effect.Effect<void, PlanError, Snapshots>,
  token: string,
  moveAfterRecord = false,
) {
  const logger = yield* Console.Console;
  let recorded = false;
  const lines: unknown[] = [];
  const endpoint = Object.assign(
    async (url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("cookie")).toBe("CF_Authorization=" + token);
      headers.set("Cf-Access-Jwt-Assertion", token);
      const request = new Request(String(url), { ...init, headers });
      const body = await request.clone().text();
      if (body)
        request.headers.set("Content-Length", String(Buffer.byteLength(body)));
      const response = await worker.fetch(request, env);
      if (
        moveAfterRecord &&
        recorded &&
        new URL(request.url).pathname === "/p/change"
      ) {
        const current = Schema.decodeUnknownSync(Comparison)(
          await response.json(),
        );
        return Response.json({ ...current, sequence: current.sequence + 1 });
      }
      if (
        moveAfterRecord &&
        response.ok &&
        body &&
        new URL(request.url).pathname === "/_release"
      ) {
        const submitted = Schema.decodeSync(Schema.fromJsonString(WireCommand))(
          body,
        );
        if (submitted.action === "record") recorded = true;
      }
      return response;
    },
    { preconnect: fetch.preconnect },
  );
  yield* command.pipe(
    Effect.provideService(
      Console.Console,
      new Proxy(logger, {
        get(target, key, receiver): unknown {
          return key === "log"
            ? (...values: unknown[]) => lines.push(...values)
            : Reflect.get(target, key, receiver);
        },
      }),
    ),
    Effect.tapError(() => Effect.sync(() => expect(lines).toHaveLength(0))),
    Effect.provideService(FetchHttpClient.Fetch, endpoint),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          LARANJA_ACCESS_JWT: token,
          LARANJA_ORIGIN: "https://example.com",
        }),
      ),
    ),
  );
  expect(lines).toHaveLength(1);
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(
    lines[0],
  );
});

test.serial(
  "a selected hosted candidate publishes committed bytes once and hands them to an independent verifier",
  () =>
    Effect.gen(function* () {
      // localGit reads HEAD from cwd. Keep this test serial and restore cwd on every exit.
      const original = process.cwd();
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "laranja-selected-"))),
        (root) =>
          Effect.sync(() => {
            process.chdir(original);
            rmSync(root, { recursive: true, force: true });
          }),
      );
      process.chdir(dir);
      const guide = commitGuide();
      const { env, call, verified, send } = fixture();
      env.ACCESS_POLICY = hostedPolicy;
      const agent = yield* Effect.promise(() => sign(""));
      const checker = yield* Effect.promise(() => sign("check"));
      const release = (command: unknown) => Effect.promise(() => send(command));
      const serving = Effect.promise(async () => (await call("/")).text());
      const previous = yield* Effect.promise(() =>
        verified("Previous guide", 0),
      );
      expect((yield* release(previous.promote)).status).toBe(200);
      const selected = yield* Effect.promise(() => select(call, agent, guide));
      const args = [
        path,
        candidateId,
        String(selected.sequence),
        selected.review,
        "--json",
      ];
      const output = yield* run(env, selectedPreview(args), agent);
      const receipt = yield* Schema.decodeUnknownEffect(Receipt)(output);
      expect(output).toMatchObject({
        pin: selected.candidates[0].pin,
        sequence: selected.sequence,
        review: selected.review,
        url: "https://example.com/p/" + receipt.key + "/",
        head: guide.revision,
        root: guide.root,
        artifactDigest: sha("index.html " + sha(site) + "\n"),
        transfer: "uploaded",
        nextAction: "verify-candidate",
      });
      // Simulate a journal change between recording the ticket and the final read.
      const stale = yield* Effect.flip(
        run(env, selectedPreview(args), agent, true),
      );
      expect(stale).toMatchObject({ phase: "changed" });
      expect(yield* run(env, selectedPreview(args), agent)).toMatchObject({
        ...receipt,
        transfer: "reused",
      });
      const check = [
        "check-preview",
        path,
        "--root",
        guide.root,
        "--key",
        receipt.key,
        "--preview-head",
        guide.revision,
        "--candidate-head",
        guide.revision,
      ];
      const verifiedView = yield* run(
        env,
        comparePreview([
          ...check,
          "--verify-candidate",
          candidateId,
          String(selected.sequence),
          selected.review,
          "--json",
        ]),
        checker,
      );
      expect(verifiedView).toMatchObject({
        selection: selected.selection,
        candidates: [
          {
            preview: {
              status: "verified",
              ticket: {
                key: receipt.key,
                artifactDigest: receipt.artifactDigest,
              },
            },
          },
        ],
      });
      const registration = yield* run(
        env,
        comparePreview([...check, "--register-generation", "1", "--json"]),
        checker,
      );
      const { evidence } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ evidence: EvidenceId }),
      )(registration);
      expect(registration).toMatchObject({
        ...receipt,
        candidateHead: guide.revision,
        generation: 1,
      });
      expect(yield* serving).toBe("Previous guide");
      const promote = {
        action: "promote",
        key: receipt.key,
        candidateHead: guide.revision,
        evidence,
        generation: 1,
      };
      expect((yield* release(promote)).status).toBe(200);
      expect(yield* serving).toBe(site);
      expect(
        (yield* release({ action: "rollback", generation: 2 })).status,
      ).toBe(200);
      expect(yield* serving).toBe("Previous guide");
    }).pipe(Effect.provide(localGit), Effect.scoped, Effect.runPromise),
  20_000,
);
