import { expect } from "bun:test";

import { Schema } from "effect";
import {
  generateKeyPair,
  SignJWT,
  customFetch,
  exportJWK,
  type JWTPayload,
} from "jose";

import { Policy, verifier } from "../src/hosts/access.ts";
import { sha } from "../src/hosts/build.ts";
import {
  settingsJournalMatches,
  type SettingsStore,
} from "../src/hosts/change-coordinator.ts";
import { gateway, type Store } from "../src/hosts/gateway.ts";
import type { SourceReport } from "../src/hosts/git-settings-history.ts";
import type { Comparison } from "../src/hosts/hosted-change.ts";
import { Origin } from "../src/hosts/release-origin.ts";
import {
  Ticket,
  Registered,
  Report,
  submissionDigest,
} from "../src/hosts/release.ts";

const keys = await generateKeyPair("RS256");
const jwk = await exportJWK(keys.publicKey);
const issuer = "https://test.cloudflareaccess.com",
  audience = "a".repeat(64);
const policy: typeof Policy.Encoded = {
  issuer,
  audience,
  verifiers: ["user:check"],
  members: [
    { principal: "user:check", team: "review" },
    { principal: "user:owner", team: "ops" },
    { principal: "user:reader", team: "review" },
    { principal: "service:bot.access", team: "build" },
    { principal: "user:prod", team: "prod" },
    { principal: "user:prod", team: "review" },
  ],
  grants: [
    { team: "ops", preview: "Admin", production: "Admin" },
    { team: "review", preview: "Viewer", production: null },
    { team: "build", preview: "Developer", production: "Viewer" },
    { team: "prod", preview: null, production: "Admin" },
  ],
};
const sign = (sub: string, claims: JWTPayload = {}) =>
  new SignJWT({
    type: "app",
    sub,
    iss: issuer,
    aud: [audience],
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...(sub ? { email: "owner@example.org" } : { common_name: "bot.access" }),
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .sign(keys.privateKey);
const owner = await sign("owner");
export const signingKeys = { keys: [{ ...jwk, kid: "test" }] };
const keyOptions = {
  [customFetch]: async (url: string) => {
    expect(url).toBe(issuer + "/cdn-cgi/access/certs");
    return Response.json(signingKeys);
  },
};
export const authorize = verifier(keyOptions);
export const trackedKeyOptions = { ...keyOptions, timeoutDuration: 5_000 };
export const trackedAccess = verifier(trackedKeyOptions, "tracked");
const worker = gateway(authorize);
const samePolicy = Schema.toEquivalence(Policy);
const settingsScope = (journal: string) =>
  "preview-config/" +
  journal.slice("settings-changes/".length, journal.lastIndexOf("/"));
function matchesEtag(
  old: string | undefined,
  onlyIf: Parameters<Store["put"]>[2]["onlyIf"],
) {
  return old === undefined
    ? "etagDoesNotMatch" in onlyIf
    : "etagMatches" in onlyIf && sha(old) === onlyIf.etagMatches;
}
function fixture(
  releaseClock?: () => Date,
  origin = Origin.make("https://example.com"),
) {
  const values = new Map<string, string>();
  // Model an independently owned, immutable reservation. Damage to the
  // local map cannot make that key available to a competing writer.
  const reservations = new Map<
    string,
    {
      marker: string;
      policy: () => typeof Policy.Type;
    }
  >();
  // Source reports replace one another, so two forks can converge byte for
  // byte. Record divergence outside the local map until operator recovery.
  const journals = new Map<string, string>();
  type Review = typeof Comparison.Type;
  const reports = new Map<string, SourceReport[]>();
  const forked = new Set<string>();
  // Capture storage access before exposing the local projection. The final
  // fence cannot call an instrumented reader or suspend between samples.
  const stored = values.get.bind(values);
  const write = values.set.bind(values);
  const keys = values.keys.bind(values);
  const reserveKey = (
    key: string,
    marker: string,
    policy: () => typeof Policy.Type,
  ) => {
    if (stored(key) !== undefined || reservations.has(key)) return undefined;
    for (const journal of keys()) {
      if (
        journal.startsWith("settings-changes/") &&
        settingsScope(journal) === key
      )
        return undefined;
    }
    reservations.set(key, { marker, policy });
    write(key, marker);
    const owns = () => stored(key) === marker;
    const matches = (journal: string, bytes: string) =>
      owns() &&
      settingsScope(journal) === key &&
      stored(journal) === bytes &&
      journals.get(journal) === bytes &&
      !forked.has(journal);
    const between = (
      journal: string,
      after: Review["sequence"],
      before: Review["sequence"],
    ) =>
      owns() && settingsScope(journal) === key && !forked.has(journal)
        ? structuredClone(
            (reports.get(journal) ?? []).filter(
              (r) =>
                r.comparison.sequence > after && r.comparison.sequence < before,
            ),
          )
        : [];
    return { owns, matches, between };
  };
  const reconcileJournal = (key: string) =>
    journals.has(key) &&
    journals.get(key) === stored(key) &&
    forked.delete(key);
  // R2 keeps both with the object version, in the same write as its body.
  let releaseUploaded: Date | undefined;
  const metadata = new Map<string, Record<string, string>>();
  const STORE: Store = {
    async head(key) {
      const v = reservations.get(key)?.marker ?? values.get(key);
      return v === undefined ? null : { etag: sha(v) };
    },
    async get(key) {
      const value = reservations.get(key)?.marker ?? values.get(key);
      if (value === undefined) return null;
      const { buffer } = new TextEncoder().encode(value);
      return {
        etag: sha(value),
        size: buffer.byteLength,
        ...(key === "release" && releaseUploaded
          ? { uploaded: releaseUploaded }
          : {}),
        customMetadata: metadata.get(key) ?? {},
        text: async () => value,
        arrayBuffer: async () => buffer,
      };
    },
    async put(key, value, { onlyIf, customMetadata }) {
      if (reservations.has(key) || key.startsWith("settings-changes/"))
        return null;
      if (!matchesEtag(stored(key), onlyIf)) return null;
      write(key, value);
      metadata.set(key, customMetadata ?? {});
      if (key === "release") releaseUploaded = releaseClock?.();
      return {};
    },
  };
  const settings: SettingsStore = {
    get: (key) => STORE.get(key),
    async putSettings(
      key,
      value,
      { onlyIf, settingsPolicy, predecessor, comparison },
    ) {
      if (
        !key.startsWith("settings-changes/") ||
        !settingsPolicy ||
        !comparison ||
        comparison.streamId !== sha(key) ||
        !settingsJournalMatches(settingsPolicy, value, comparison)
      )
        return null;
      const old = stored(key);
      // The ETag may belong to a newer body. Require the exact bytes
      // used to derive this write before touching either copy or the latch.
      if ((old ?? null) !== predecessor || !matchesEtag(old, onlyIf))
        return null;
      // Check live authority before even marking a fork. A stale write
      // must not force operator reconciliation after a projection restore.
      const scope = settingsScope(key);
      const reserved = reservations.get(scope);
      if (
        !reserved ||
        stored(scope) !== reserved.marker ||
        !samePolicy(reserved.policy(), settingsPolicy)
      )
        return null;
      // Only this rehearsal permits authorised writes to a shadow. These
      // test recovery after divergence and can never advance custody.
      if (journals.get(key) !== old) forked.add(key);
      else if (!forked.has(key)) {
        if (comparison.history?.at(-1)?.sequence !== comparison.sequence) {
          const retained = reports.get(key) ?? [];
          retained.push(
            structuredClone({
              comparison,
              bytes: value,
              policy: settingsPolicy,
            }),
          );
          reports.set(key, retained);
        }
        journals.set(key, value);
      }
      write(key, value);
      return {};
    },
  };
  const env = { STORE, ACCESS_POLICY: JSON.stringify(policy) };
  const call = (
    path: string,
    body?: unknown,
    token = owner,
    marker = true,
    previews = true,
    history = true,
  ) => {
    const headers = new Headers({
      "content-type": "application/json",
      authorization: "Bearer " + "a".repeat(64),
      "Cf-Access-Authenticated-User-Email": "owner@example.org",
    });
    if (token) headers.set("Cf-Access-Jwt-Assertion", token);
    if (previews && path.split("?")[0] === "/p/change")
      headers.set("X-Laranja-Previews", "1");
    if (previews && history && path.split("?")[0] === "/p/change")
      headers.set("X-Laranja-History", "1");
    if (marker) headers.set("X-Laranja-Command", "1");
    const encoded = body ? JSON.stringify(body) : undefined;
    if (encoded)
      headers.set("Content-Length", String(Buffer.byteLength(encoded)));
    return worker.fetch(
      new Request(
        origin + path,
        encoded ? { method: "POST", headers, body: encoded } : { headers },
      ),
      env,
    );
  };
  const send = (body: unknown, token?: string) =>
    call("/_release", body, token);
  const stage = async (html: string) => {
    const response = await send({
      action: "preview",
      html: Buffer.from(html).toString("base64"),
      css: null,
      artifactDigest: sha("index.html " + sha(html) + "\n"),
    });
    return Schema.decodeUnknownSync(Ticket)(await response.json());
  };
  const verified = async (html: string, generation: number, css?: string) => {
    const report = Schema.decodeSync(Report)({
      changeId: "CH-12",
      version: 1,
      proposalDigest: sha("proposal"),
      head: sha(html),
      root: "site",
    });
    const created = await send(
      {
        action: "preview",
        submission: submissionDigest(report),
        html: Buffer.from(html).toString("base64"),
        css: css === undefined ? null : Buffer.from(css).toString("base64"),
        artifactDigest: sha(
          "index.html " +
            sha(html) +
            "\n" +
            (css === undefined ? "" : "styles.css " + sha(css) + "\n"),
        ),
      },
      await sign(""),
    );
    const ticket = Schema.decodeUnknownSync(Ticket)(await created.json());
    const receipt = { ...report, ...ticket };
    expect(
      (await send({ action: "record", receipt }, await sign(""))).status,
    ).toBe(200);
    const candidateHead = sha("merge-" + html);
    const register = { action: "register", receipt, candidateHead, generation };
    const saved = await send(register, await sign("check"));
    expect(saved.status).toBe(200);
    const { evidence } = Schema.decodeUnknownSync(Registered)(
      await saved.json(),
    );
    return {
      ...ticket,
      register,
      promote: {
        action: "promote",
        key: ticket.key,
        generation,
        candidateHead,
        evidence,
      },
    };
  };
  return {
    env,
    settings,
    values,
    reserveKey,
    reconcileJournal,
    call,
    send,
    stage,
    verified,
  };
}
export { fixture, sign, issuer, audience, owner, worker, policy };
