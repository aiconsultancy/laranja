import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import {
  dashboard as renderDashboard,
  importError,
  importSuccess,
} from "../src/hosts/dashboard.ts";
import { GithubRepository } from "../src/hosts/github-site.ts";
import { Receipt } from "../src/hosts/release.ts";

const dashboard = (...args: Parameters<typeof renderDashboard>) =>
  Effect.runPromise(renderDashboard(...args));

const receipt = Schema.decodeSync(Receipt)({
  key: "a".repeat(32),
  artifactDigest: "b".repeat(64),
  expires: 1797776100000,
  changeId: "welcome",
  version: 1,
  proposalDigest: "c".repeat(64),
  head: "d".repeat(40),
  root: "examples/welcome",
});

test("only authorised dashboard viewers can start an import", async () => {
  const denied = await (await dashboard([])).text();
  expect(denied).toContain("No active previews");
  expect(denied).not.toContain('action="/p/import"');

  const response = await dashboard([], undefined, undefined, {
    canImport: true,
    sources: new Map(),
  });
  expect(response.headers.get("Content-Security-Policy")).toContain(
    "form-action 'self'",
  );
  const allowed = await response.text();
  expect(allowed).toContain("Connect repository");
  const forms = [
    ...allowed.matchAll(
      /<form method="post" action="\/p\/import">.*?<\/form>/gs,
    ),
  ];
  expect(forms).toHaveLength(2);
  for (const [form] of forms) {
    expect(
      [...form.matchAll(/name="([^"]+)"/g)].map(([, name]) => name),
    ).toEqual(["repository", "root"]);
  }
  expect(forms[0]?.[0]).toContain('value="."');
  expect(forms[1]?.[0]).toContain('value="aiconsultancy/laranja"');
  expect(forms[1]?.[0]).toContain('value="examples/welcome"');
});

test("only the latest receipt for each imported folder offers a fresh snapshot", async () => {
  const latest = Receipt.make({
    ...receipt,
    version: Receipt.fields.version.make(2),
  });
  const secondFolder = Receipt.make({
    ...receipt,
    root: Receipt.fields.root.make("other/site"),
  });
  const repository = GithubRepository.make("aiconsultancy/laranja");
  const sources = new Map([
    [latest, repository],
    [receipt, GithubRepository.make("AiConsultancy/Laranja")],
    [secondFolder, repository],
  ]);
  const entries = [latest, receipt, secondFolder];
  const allowed = await (
    await dashboard(entries, undefined, undefined, {
      canImport: true,
      sources,
    })
  ).text();
  const refreshForms = [
    ...allowed.matchAll(
      /<form method="post" action="\/p\/import">.*?<\/form>/gs,
    ),
  ]
    .map(([form]) => form)
    .filter((form) => form.includes("Create fresh preview"));
  expect(refreshForms).toHaveLength(2);
  expect(refreshForms[0]).toContain('value="examples/welcome"');
  expect(refreshForms[1]).toContain('value="other/site"');
  const denied = await (
    await dashboard(entries, undefined, undefined, {
      canImport: false,
      sources,
    })
  ).text();
  expect(denied).toContain("aiconsultancy/laranja");
  expect(denied).not.toContain('action="/p/import"');
});

test("the dashboard escapes folder names in text and refresh fields", async () => {
  const entry = Receipt.make({
    ...receipt,
    root: Receipt.fields.root.make('research/"R&D"<draft>'),
  });
  const repository = GithubRepository.make("example/guide");
  const response = await dashboard([entry], undefined, undefined, {
    canImport: true,
    sources: new Map([[entry, repository]]),
  });
  const html = await response.text();
  expect(html).toContain('<bdi>research/"R&amp;D"&lt;draft&gt;</bdi>');
  expect(html).toContain(
    'name="root" value="research/&quot;R&amp;D&quot;&lt;draft&gt;"',
  );
  expect(html).not.toContain("<draft>");
});

test("an import result links to the private preview and shows its source and expiry", async () => {
  const root = Receipt.fields.root.make('examples/welcome"><img src="x">');
  const response = importSuccess(
    Receipt.make({ ...receipt, root }),
    GithubRepository.make("sandbox/site"),
  );
  expect(response.ok).toBe(true);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const html = await response.text();
  expect(html).toContain(`/p/${receipt.key}/`);
  expect(html).toContain('href="/p/"');
  expect(html).toContain("sandbox/site");
  expect(html).toContain(
    "examples/welcome&quot;&gt;&lt;img src=&quot;x&quot;&gt;",
  );
  expect(html).toContain("datetime=");
  expect(html).not.toContain("<img");
});

test("the error page escapes its message and links back to the dashboard", async () => {
  const response = importError(422, '<script>"source" & path</script>');
  expect(response.status).toBe(422);
  expect(response.headers.get("Content-Security-Policy")).toContain(
    "form-action 'none'",
  );
  const html = await response.text();
  expect(html).toContain(
    "&lt;script&gt;&quot;source&quot; &amp; path&lt;/script&gt;",
  );
  expect(html).not.toContain("<script>");
  expect(html).toContain('href="/p/"');
});
