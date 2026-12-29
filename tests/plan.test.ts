import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import { Effect, Schema } from "effect";

import {
  DetectedPlan,
  ManagedRecipe,
  Revision,
  planManaged,
} from "../src/preview-plan/index.ts";

const env = {
  PATH: process.env["PATH"],
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
function checkout(run: (cwd: string, commit: () => string) => void) {
  const cwd = mkdtempSync(join(tmpdir(), "laranja-plan-"));
  function git(...args: string[]) {
    return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  }
  function commit() {
    git("add", ".");
    git(
      "-c",
      "user.name=Example",
      "-c",
      "user.email=dev@example.org",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-qm",
      "example",
    );
    return git("rev-parse", "HEAD");
  }
  try {
    git("init", "-q");
    git("config", "core.filemode", "true");
    mkdirSync(join(cwd, "web"));
    mkdirSync(join(cwd, "edge"));
    writeFileSync(join(cwd, "web/index.html"), "welcome");
    writeFileSync(join(cwd, "edge/wrangler.jsonc"), "{}");
    run(cwd, commit);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function cli(cwd: string, ...args: string[]) {
  return Bun.spawnSync(
    [process.execPath, "--no-env-file", resolve("src/hosts/cli.ts"), ...args],
    { cwd, env, timeout: 10000 },
  );
}

test("release handover requires --json and Access credentials", () => {
  const command = (...args: string[]) =>
    Bun.spawnSync(
      [process.execPath, "--no-env-file", resolve("src/hosts/cli.ts"), ...args],
      {
        env: { ...env, LARANJA_ORIGIN: "https://gateway.example.org" },
        timeout: 10000,
      },
    );
  for (const args of [["handover"], ["handover", "--json", "--json"]]) {
    const invalid = command(...args);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stdout.toString()).toBe("");
    expect(invalid.stderr.toString()).toContain("laranja handover --json");
  }
  const denied = command("handover", "--json");
  expect(denied.exitCode).toBe(1);
  expect(denied.stdout.toString()).toBe("");
  expect(denied.stderr.toString()).toContain("Access denied");
});

test("plan uses committed objects, pins both commits and explains each decision", () => {
  checkout((cwd, commit) => {
    const base = commit();
    writeFileSync(join(cwd, "web/index.html"), "hello");
    const head = commit();
    writeFileSync(join(cwd, "edge/wrangler.jsonc"), "ignored");
    const result = cli(cwd, "plan", "--json", "--base", base);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      advisory: true,
      head,
      base,
      unmatched: 0,
      services: [
        { root: "edge", kind: "worker", action: "unchanged", reason: null },
        {
          root: "web",
          kind: "static",
          action: "preview",
          reason: "web/index.html",
        },
      ],
    });
    const text = cli(cwd, "plan", "--base", base).stdout.toString();
    expect(text).toContain("web/index.html");
    expect(text).toContain("unchanged");
  });
});

test("first import, shared locks, removed roots and docs-only changes", () => {
  checkout((cwd, commit) => {
    const start = commit();
    expect(cli(cwd, "plan").stdout.toString()).toContain("worker");
    writeFileSync(join(cwd, "notes.md"), "docs");
    const docs = commit();
    const diff = (base: string): unknown =>
      JSON.parse(cli(cwd, "plan", "--base", base, "--json").stdout.toString());
    expect(diff(start)).toMatchObject({
      unmatched: 1,
      services: [{ action: "unchanged" }, { action: "unchanged" }],
    });
    writeFileSync(join(cwd, "bun.lock"), "change");
    const locked = commit();
    expect(diff(docs)).toMatchObject({
      services: [
        { action: "preview", reason: "bun.lock" },
        { action: "preview", reason: "bun.lock" },
      ],
    });
    rmSync(join(cwd, "edge/wrangler.jsonc"));
    commit();
    expect(diff(locked)).toMatchObject({
      services: [{ action: "review", kind: "worker" }, { action: "unchanged" }],
    });
  });
});

test("without services only non-shared paths are unmatched", () => {
  checkout((cwd, commit) => {
    rmSync(join(cwd, "web/index.html"));
    rmSync(join(cwd, "edge/wrangler.jsonc"));
    writeFileSync(join(cwd, "README.md"), "first");
    const base = commit();
    writeFileSync(join(cwd, "bun.lock"), "lock");
    writeFileSync(join(cwd, "README.md"), "second");
    commit();
    const result = cli(cwd, "plan", "--json", "--base", base);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      services: [],
      unmatched: 1,
    });
  });
});

test("reject a missing or option-like base without defaulting to a full plan", () => {
  checkout((cwd, commit) => {
    commit();
    for (const args of [
      ["--base"],
      ["--base", "--help"],
      ["--base", "unknown"],
      ["--bases", "main"],
      ["--json", "--json"],
    ]) {
      const result = cli(cwd, "plan", "--json", ...args);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toMatch(
        /Usage: laranja|Cannot resolve the base/,
      );
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.toString()).not.toContain(cwd);
    }
  });
});

test("do not confuse siblings, follow symlinks or suggest a changed kind as deployable", () => {
  checkout((cwd, commit) => {
    const base = commit();
    mkdirSync(join(cwd, "web-app"));
    writeFileSync(join(cwd, "web-app/index.html"), "new");
    symlinkSync("../web/index.html", join(cwd, "index.html"));
    writeFileSync(join(cwd, "edge/index.html"), "fallback");
    rmSync(join(cwd, "edge/wrangler.jsonc"));
    commit();
    const result = cli(cwd, "plan", "--json", "--base", base);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      services: [
        { root: "edge", kind: "worker", action: "review" },
        { root: "web", kind: "static", action: "unchanged" },
        { root: "web-app", kind: "static", action: "preview" },
      ],
    });
  });
});

test("reject control characters in committed paths without echoing them", () => {
  checkout((cwd, commit) => {
    writeFileSync(join(cwd, "web/unsafe\nname"), "hidden");
    commit();
    const result = cli(cwd, "plan");
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain("Git tree");
    expect(result.stderr.toString()).not.toContain("unsafe");
  });
});

test("package workspaces include nested changes once and compare modes as well as content", () => {
  checkout((cwd, commit) => {
    writeFileSync(join(cwd, "package.json"), '{"scripts":{"build":"exit 1"}}');
    writeFileSync(join(cwd, "web/package.json"), "{}");
    writeFileSync(join(cwd, "edge/package.json"), "{}");
    const base = commit();
    chmodSync(join(cwd, "web/index.html"), 0o755);
    commit();
    const result = cli(join(cwd, "web"), "plan", "--json", "--base", base);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      advisory: true,
      services: [
        {
          root: ".",
          kind: "package",
          action: "preview",
          reason: "web/index.html",
        },
        { root: "edge", kind: "worker", action: "unchanged" },
        {
          root: "web",
          kind: "package",
          action: "preview",
          reason: "web/index.html",
        },
      ],
    });
    const same = cli(cwd, "plan", "--json", "--base", "HEAD");
    expect(JSON.parse(same.stdout.toString())).toMatchObject({
      services: [
        { action: "unchanged" },
        { action: "unchanged" },
        { action: "unchanged" },
      ],
    });
  });
});

test("explain the first matching path across local and shared changes on a named branch", () => {
  checkout((cwd, commit) => {
    const base = commit();
    const ref = "feature/laranja+ação";
    execFileSync("git", ["branch", ref, base], { cwd, env });
    writeFileSync(join(cwd, "web/index.html"), "new");
    writeFileSync(join(cwd, "yarn.lock"), "changed");
    commit();
    for (const revision of [base, ref]) {
      const result = cli(cwd, "plan", "--json", "--base", revision);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toMatchObject({
        base,
        services: [
          { root: "edge", reason: "yarn.lock" },
          { root: "web", reason: "web/index.html" },
        ],
      });
    }
  });
});

test("preview rejects invalid agreements, Worker roots and symlink assets before listening", () => {
  checkout((cwd, commit) => {
    const proposal = resolve("examples/change.json");
    symlinkSync("../edge/wrangler.jsonc", join(cwd, "web/styles.css"));
    commit();
    for (const [path, root, reason] of [
      ["edge/wrangler.jsonc", "web", "proposal"],
      [proposal, "edge", "static"],
      [proposal, "web", "asset"],
    ] as const) {
      const result = cli(cwd, "preview", path, "--root", root, "--json");
      expect(result.exitCode).toBe(1);
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.toString()).toContain(reason);
    }
  });
});

test("the handover commands require an exact revision or approval and a private archive", () => {
  checkout((cwd, commit) => {
    const head = commit();
    const dir = join(cwd, "recovery");
    mkdirSync(dir, { mode: 0o700 });
    const usage = cli(cwd, "--help").stdout.toString();
    expect(usage).toContain("build-handover");
    expect(usage).toContain(
      "--catalog <file.json> [--manifest <laranja.yaml>]",
    );
    expect(usage).toContain("verify-recovery");
    expect(usage).toContain(
      "reconcile-rollback-self <private-dir> <approval> <promoted-deployment>",
    );
    for (const args of [
      ["build-handover", dir, head.slice(0, 7)],
      ["build-handover", dir, head, "extra"],
      ["reconcile-rollback-self", dir, "a".repeat(64)],
      ["reconcile-rollback-self", dir, "a".repeat(64), "wrong-id"],
      ["verify-recovery", dir, head],
      ["verify-recovery", dir, "a".repeat(64), "extra"],
    ]) {
      const result = cli(cwd, ...args);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain("Usage:");
    }
    const unproved = cli(
      cwd,
      "reconcile-rollback-self",
      dir,
      "a".repeat(64),
      "44444444-4444-4444-8444-444444444444",
    );
    expect(unproved.exitCode).toBe(1);
    expect(unproved.stdout.toString()).toBe("");
    expect(unproved.stderr.toString()).toContain("Gateway check failed");
    const incomplete = cli(cwd, "build-handover", dir, head);
    expect(incomplete.exitCode).toBe(1);
    expect(incomplete.stderr.toString()).toContain("Dependency files");
    const missing = cli(cwd, "verify-recovery", dir, "0".repeat(64));
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout.toString()).toBe("");
  });
});

test("opt-in discovery reports only known script names from committed regular files", () => {
  checkout((cwd, commit) => {
    mkdirSync(join(cwd, "site"));
    writeFileSync(join(cwd, "site/index.html"), "static");
    writeFileSync(
      join(cwd, "web/package.json"),
      JSON.stringify({
        scripts: { build: "vite build", test: "echo private-command; exit 1" },
        devDependencies: { vite: "private-version" },
        packageManager: "bun@1.5.0",
      }),
    );
    writeFileSync(join(cwd, "bun.lock"), "");
    const head = commit();
    writeFileSync(join(cwd, "web/package.json"), "invalid");
    writeFileSync(join(cwd, "package-lock.json"), "");
    const result = cli(cwd, "plan", "--detect", "--json");
    expect(result.exitCode).toBe(0);
    const output = result.stdout.toString();
    expect(output).not.toContain("private-");
    const recipe = Effect.runSync(
      planManaged(
        Schema.decodeSync(Schema.fromJsonString(DetectedPlan))(output),
        {
          head,
          root: "web",
          manager: "bun",
          confirmedOutput: "dist",
          images: ["registry.example.org/web@sha256:" + "a".repeat(64)],
          test: {
            required: true,
            approved: [{ command: "unit", report: null }],
          },
          previewSmoke: { required: false, approved: [] },
          healthySeconds: 60,
        },
      ),
    );
    expect(recipe.status).toBe("planned");
    expect(JSON.stringify(recipe)).not.toContain("private-");
    expect(result.stderr.toString()).toBe("");
    expect(JSON.parse(output)).toMatchObject({
      head,
      advisory: true,
      services: [
        {
          root: "edge",
          setup: { framework: "worker", review: ["worker-bindings"] },
        },
        {
          root: "site",
          setup: {
            framework: "static",
            defaultOutput: ".",
            review: ["test-script"],
          },
        },
        {
          root: "web",
          setup: {
            framework: "vite",
            manager: "bun",
            build: "build",
            test: "test",
            defaultOutput: "dist",
            review: [],
          },
        },
      ],
    });
    const base = commit();
    const changed = cli(cwd, "plan", "--base", head, "--json", "--detect");
    expect(changed.exitCode).toBe(0);
    expect(JSON.parse(changed.stdout.toString())).toMatchObject({
      head: base,
      base: head,
      services: [
        { root: "edge" },
        { root: "site" },
        {
          root: "web",
          setup: { framework: null, review: ["package-invalid"] },
        },
      ],
    });
    expect(cli(cwd, "plan", "--json").stdout.toString()).not.toContain(
      '"setup"',
    );
  });
});

test("detection holds ambiguous packages, removed markers and conflicting managers for review", () => {
  checkout((cwd, commit) => {
    const base = commit();
    writeFileSync(join(cwd, "web/package.json"), "{}");
    writeFileSync(join(cwd, "package-lock.json"), "");
    writeFileSync(join(cwd, "bun.lock"), "");
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        scripts: { build: "custom", test: " " },
        dependencies: { vite: "4" },
      }),
    );
    rmSync(join(cwd, "edge/wrangler.jsonc"));
    commit();
    const diff = cli(cwd, "plan", "--base", base, "--detect", "--json");
    expect(diff.exitCode).toBe(0);
    expect(JSON.parse(diff.stdout.toString())).toMatchObject({
      services: [
        {
          root: ".",
          setup: {
            manager: null,
            build: "build",
            test: null,
            defaultOutput: null,
            review: ["package-manager", "test-script", "output"],
          },
        },
        { root: "edge", action: "review", setup: { review: ["root-changed"] } },
        { root: "web", action: "review", setup: { review: ["root-changed"] } },
      ],
    });
    for (const flags of [["--detect"], ["--json", "--detect", "--detect"]]) {
      const failure = cli(cwd, "plan", ...flags);
      expect(failure.exitCode).toBe(1);
      expect(failure.stdout.toString()).toBe("");
    }
  });
});

test("detection bounds package reads and declines oversized, invalid UTF-8 and linked inputs", () => {
  checkout((cwd, commit) => {
    for (let i = 0; i < 17; i++) {
      const path = join(cwd, "pkg" + String(i).padStart(2, "0"));
      mkdirSync(path);
      writeFileSync(
        join(path, "package.json"),
        i === 0
          ? " ".repeat(65536) + "{}"
          : i === 1
            ? new Uint8Array([0xff])
            : "{}",
      );
    }
    symlinkSync("../pkg02/package.json", join(cwd, "web/package.json"));
    writeFileSync(join(cwd, "package-lock.json"), "");
    symlinkSync("pkg02/package.json", join(cwd, "bun.lock"));
    commit();
    const result = cli(cwd, "plan", "--json", "--detect");
    expect(result.exitCode).toBe(0);
    const { services } = Schema.decodeSync(Schema.fromJsonString(DetectedPlan))(
      result.stdout.toString(),
    );
    expect(services).toHaveLength(19);
    expect(services[1]?.setup.review).toEqual(["package-invalid"]);
    expect(services[2]?.setup.review).toEqual(["package-invalid"]);
    expect(services[3]?.setup.review).toEqual([
      "package-manager",
      "framework",
      "build-script",
      "test-script",
      "output",
    ]);
    expect(services[17]?.setup.review).toEqual(["package-limit"]);
    expect(services[18]?.setup.framework).toBe("static");
  });
});

test("an adjacent package cannot override Worker discovery or a conflicting manager", () => {
  checkout((cwd, commit) => {
    const pkg = JSON.stringify({
      packageManager: "yarn@4.1.0",
      scripts: { test: "secret" },
      dependencies: { vite: "5" },
    });
    writeFileSync(join(cwd, "package-lock.json"), "");
    for (const dir of ["edge", "web"])
      writeFileSync(join(cwd, dir, "package.json"), pkg);
    commit();
    const result = cli(cwd, "plan", "--detect", "--json");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).not.toContain("secret");
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      services: [
        {
          root: "edge",
          kind: "worker",
          setup: {
            framework: "worker",
            manager: null,
            test: null,
            review: ["worker-bindings"],
          },
        },
        {
          root: "web",
          kind: "package",
          setup: {
            framework: "vite",
            manager: null,
            test: "test",
            review: ["package-manager", "build-script", "output"],
          },
        },
      ],
    });
  });
});

test("a Vite script alone cannot confirm dist when committed configuration changes the output", () => {
  checkout((cwd, commit) => {
    writeFileSync(
      join(cwd, "web/package.json"),
      JSON.stringify({
        scripts: { build: "vite build", test: "unit" },
        devDependencies: { vite: "1.0.0" },
        packageManager: "bun@1.5.0",
      }),
    );
    writeFileSync(
      join(cwd, "web/vite.config.ts"),
      'export default { build: { outDir: "custom" } }',
    );
    writeFileSync(join(cwd, "bun.lock"), "");
    const head = commit();
    const result = cli(cwd, "plan", "--detect", "--json");
    expect(result.exitCode).toBe(0);
    const discovery = Schema.decodeSync(Schema.fromJsonString(DetectedPlan))(
      result.stdout.toString(),
    );
    const catalog = {
      head,
      root: "web",
      manager: "bun",
      images: ["registry.example.org/web@sha256:" + "a".repeat(64)],
      test: { required: true, approved: [{ command: "unit", report: null }] },
      previewSmoke: { required: false, approved: [] },
      healthySeconds: 30,
    };
    expect(Effect.runSync(planManaged(discovery, catalog))).toMatchObject({
      status: "review",
      reasons: ["output"],
    });
    expect(
      Effect.runSync(
        planManaged(discovery, catalog, {
          head,
          root: "web",
          confirmedOutput: "dist",
        }).pipe(Effect.flip),
      ).phase,
    ).toBe("arguments");
  });
});

const image = "registry.example.org/web@sha256:" + "a".repeat(64);
const alternate = "registry.example.org/web@sha256:" + "b".repeat(64);
const coverage = { command: "coverage", report: "reports/unit.xml" };
const smoke = { command: "browser", report: "reports/smoke.json" };
const catalogAt = (head: string) => ({
  head,
  root: "web",
  manager: "bun",
  confirmedOutput: "dist",
  images: [image, alternate],
  test: {
    required: true,
    approved: [{ command: "unit", report: null }, coverage],
  },
  previewSmoke: { required: false, approved: [smoke] },
  healthySeconds: 30,
});
const manifest = [
  "version: 1",
  'root: "web"',
  'image: "' + alternate + '"',
  'testCommand: "coverage"',
  'testReport: "reports/unit.xml"',
  'previewSmokeCommand: "browser"',
  'previewSmokeReport: "reports/smoke.json"',
  "healthySeconds: 60",
].join("\n");

function managedCheckout(
  run: (cwd: string, commit: () => string, catalog: string) => void,
) {
  checkout((cwd, commit) => {
    const operator = mkdtempSync(join(tmpdir(), "laranja-operator-"));
    try {
      writeFileSync(
        join(cwd, "web/package.json"),
        JSON.stringify({
          packageManager: "bun@1.5.0",
          dependencies: { vite: "private-version" },
          scripts: { build: "vite build", test: "touch private-command" },
        }),
      );
      writeFileSync(join(cwd, "bun.lock"), "");
      run(cwd, commit, join(operator, "private-catalog.json"));
    } finally {
      rmSync(operator, { recursive: true, force: true });
    }
  });
}
const generated = (catalog: string) => [
  "plan",
  "--json",
  "--detect",
  "--catalog",
  catalog,
];
const configured = (catalog: string) => [
  ...generated(catalog),
  "--manifest",
  "laranja.yaml",
];
function refused(
  cwd: string,
  phase: "arguments" | "mismatch",
  ...args: string[]
) {
  const result = cli(cwd, ...args);
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).not.toContain("private-");
  expect(result.stderr.toString()).toContain(
    phase === "arguments"
      ? "Check the independent catalog"
      : "Cannot match the detected service",
  );
}

test("the managed CLI compares generated and committed overrides against one independently pinned Vite catalog", () => {
  managedCheckout((cwd, commit, catalog) => {
    const first = commit();
    writeFileSync(catalog, JSON.stringify(catalogAt(first), null, 2));
    const read = (...args: string[]) => {
      const result = cli(cwd, ...args);
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).not.toContain("private-");
      return Schema.decodeSync(Schema.fromJsonString(ManagedRecipe))(
        result.stdout.toString(),
      );
    };
    const plan = read(...generated(catalog));
    expect(plan).toMatchObject({
      advisory: true,
      head: first,
      root: "web",
      status: "planned",
      image,
    });
    const file = join(cwd, "laranja.yaml");
    writeFileSync(file, manifest);
    refused(cwd, "arguments", ...configured(catalog));
    const head = commit();
    refused(cwd, "mismatch", ...generated(catalog));
    writeFileSync(catalog, JSON.stringify(catalogAt(head)));
    const pkg = join(cwd, "web/package.json");
    const original = readFileSync(pkg);
    writeFileSync(file, "version: 99");
    writeFileSync(pkg, "{}");
    const defaults = read(...generated(catalog));
    expect(defaults).toEqual({ ...plan, head: Revision.make(head) });
    const discovery = Schema.decodeSync(Schema.fromJsonString(DetectedPlan))(
      cli(cwd, "plan", "--json", "--detect").stdout.toString(),
    );
    expect(defaults).toEqual(
      Effect.runSync(planManaged(discovery, catalogAt(head))),
    );
    const selected = read(...configured(catalog), "--base", first);
    expect(selected).toEqual(
      Effect.runSync(
        planManaged(discovery, catalogAt(head), {
          head,
          root: "web",
          image: alternate,
          test: coverage,
          previewSmoke: smoke,
          healthySeconds: 60,
        }),
      ),
    );
    expect(selected).toMatchObject({ status: "planned", image: alternate });
    expect(existsSync(join(cwd, "private-command"))).toBe(false);
    expect(existsSync(join(cwd, "web/private-command"))).toBe(false);
    writeFileSync(
      catalog,
      JSON.stringify({ ...catalogAt(head), confirmedOutput: undefined }),
    );
    expect(read(...generated(catalog))).toMatchObject({
      status: "review",
      reasons: ["output"],
    });
    writeFileSync(
      catalog,
      JSON.stringify({ ...catalogAt(head), healthySeconds: 61 }),
    );
    refused(cwd, "mismatch", ...configured(catalog));
    writeFileSync(
      catalog,
      JSON.stringify({ ...catalogAt(head), images: [image] }),
    );
    refused(cwd, "mismatch", ...configured(catalog));
    writeFileSync(catalog, JSON.stringify(catalogAt(head)));
    writeFileSync(pkg, original);
    writeFileSync(file, manifest);
    writeFileSync(join(cwd, "bun.lock"), "changed");
    const next = commit();
    refused(cwd, "mismatch", ...configured(catalog));
    writeFileSync(catalog, JSON.stringify(catalogAt(next)));
    expect(read(...configured(catalog))).toEqual({
      ...selected,
      head: Revision.make(next),
    });
  });
}, 30000);

test("the managed CLI refuses ambiguous flags, duplicate JSON and candidate-controlled catalogs", () => {
  managedCheckout((cwd, commit, catalog) => {
    const head = commit();
    const approved = catalogAt(head);
    const raw = JSON.stringify(approved);
    writeFileSync(catalog, raw);
    const alias = catalog + ".link";
    symlinkSync(catalog, alias);
    writeFileSync(join(cwd, "inside.json"), raw);
    symlinkSync(join(catalog, ".."), join(cwd, "linked"));
    for (const args of [
      ["plan", "--json", "--catalog", catalog],
      ["plan", "--detect", "--catalog", catalog],
      ["plan", "--json", "--detect", "--manifest", "laranja.yaml"],
      [...generated(catalog), "--catalog", catalog],
      [...configured(catalog), "--manifest", "laranja.yaml"],
      generated("linked/private-catalog.json"),
      generated(alias),
      generated("inside.json"),
    ])
      refused(cwd, "arguments", ...args);
    for (const text of [
      raw.replace('"required":true', '"required":false,"required":true'),
      raw.replace('"root":', '"\\u0072oot":"other","root":'),
      raw.replace(
        '"healthySeconds":30',
        '"healthySeconds":30.00000000000000001',
      ),
      JSON.stringify({ ...approved, images: [image, image] }),
      JSON.stringify({
        ...approved,
        test: {
          required: true,
          approved: [coverage, { ...coverage, report: null }],
        },
      }),
      JSON.stringify({ ...approved, command: "private-script" }),
      " ".repeat(65536) + raw,
      "\ufeff" + raw,
    ]) {
      writeFileSync(catalog, text);
      refused(cwd, "arguments", ...generated(catalog));
    }
  });
}, 30000);

test("managed manifests cannot set the revision, weaken locked steps or substitute jobs", () => {
  managedCheckout((cwd, commit, catalog) => {
    const path = join(cwd, "laranja.yaml");
    for (const text of [
      manifest + '\nroot: "web"',
      manifest + '\nhead: "' + "b".repeat(40) + '"',
      manifest + '\napproval: "skip"',
      manifest.replace('root: "web"', "root: web"),
      manifest.replace("version: 1", "version: 2"),
      manifest.replace('testCommand: "coverage"', ""),
      manifest + "\n".repeat(65536),
    ]) {
      writeFileSync(path, text);
      const head = commit();
      writeFileSync(catalog, JSON.stringify(catalogAt(head)));
      refused(cwd, "arguments", ...configured(catalog));
    }
    for (const text of [
      manifest.replace("reports/unit.xml", "other.xml"),
      manifest.replace('"browser"', '"private-script"'),
      manifest.replace('root: "web"', 'root: "edge"'),
    ]) {
      writeFileSync(path, text);
      writeFileSync(catalog, JSON.stringify(catalogAt(commit())));
      refused(cwd, "mismatch", ...configured(catalog));
    }
    rmSync(path);
    symlinkSync("web/package.json", path);
    writeFileSync(catalog, JSON.stringify(catalogAt(commit())));
    refused(cwd, "arguments", ...configured(catalog));
  });
}, 30000);

test("managed plans reject indirect checkout paths, hard links and FIFOs", () => {
  managedCheckout((cwd, commit, catalog) => {
    const operator = dirname(catalog);
    writeFileSync(catalog, JSON.stringify(catalogAt(commit())));
    const alias = join(operator, "checkout");
    symlinkSync(cwd, alias);
    symlinkSync(operator, join(cwd, "linked"));
    refused(
      cwd,
      "arguments",
      ...generated(join(alias, "linked/private-catalog.json")),
    );
    symlinkSync(join(cwd, "web"), join(operator, "service"));
    writeFileSync(join(cwd, "private-catalog.json"), readFileSync(catalog));
    refused(
      cwd,
      "arguments",
      ...generated(operator + "/service/../private-catalog.json"),
    );
    const fifo = catalog + ".pipe";
    execFileSync("mkfifo", [fifo]);
    refused(cwd, "arguments", ...generated(fifo));
    linkSync(catalog, join(cwd, "tracked"));
    refused(cwd, "arguments", ...generated(catalog));
  });
}, 30000);

test("managed plans resolve dash-prefixed manifests from the root even in a subdirectory", () => {
  managedCheckout((cwd, commit, catalog) => {
    mkdirSync(join(cwd, "-web"));
    writeFileSync(join(cwd, "-web/laranja.yaml"), manifest);
    writeFileSync(catalog, JSON.stringify(catalogAt(commit())));
    const service = join(cwd, "web");
    const result = cli(
      service,
      ...generated(relative(service, catalog)),
      "--manifest",
      "./-web/laranja.yaml",
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      status: "planned",
      image: alternate,
    });
  });
});

test("managed plans withhold output if HEAD moves after discovery", () => {
  managedCheckout((cwd, commit, catalog) => {
    const earlier = commit();
    writeFileSync(join(cwd, "laranja.yaml"), manifest);
    const head = commit();
    writeFileSync(catalog, JSON.stringify(catalogAt(head)));
    const realGit = Bun.which("git");
    if (!realGit) throw new Error("Missing Git");
    const operator = dirname(catalog);
    // Resolving the catalog root follows discovery and precedes the final HEAD check.
    writeFileSync(
      join(operator, "git"),
      `#!/bin/sh
set -e
for arg do
  if [ "$arg" = "--show-toplevel" ]; then
    "$REAL_GIT" update-ref HEAD ${earlier} ${head}
  fi
done
exec "$REAL_GIT" "$@"
`,
      { mode: 0o700 },
    );
    const moved = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        resolve("src/hosts/cli.ts"),
        ...configured(catalog),
      ],
      {
        cwd,
        env: { ...env, PATH: operator + ":" + env.PATH, REAL_GIT: realGit },
        timeout: 10000,
      },
    );
    expect(moved.exitCode).toBe(1);
    expect(moved.stdout.toString()).toBe("");
    expect(moved.stderr.toString()).toContain("HEAD moved");
    expect(
      execFileSync(realGit, ["rev-parse", "HEAD"], {
        cwd,
        env,
        encoding: "utf8",
      }).trim(),
    ).toBe(earlier);
  });
}, 30000);
