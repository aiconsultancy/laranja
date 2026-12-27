import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import process from "node:process";

// The signed gateway drill exercises the successful path. Here every input is incomplete.

type Files = Readonly<Record<string, string | Uint8Array>>;

const tool = join(import.meta.dir, "../tools/report-lockout.ts");
const maximumBytes = 64 * 1_024;
const ownerAfter = 1_798_286_400_000;

const marker = "canary";
const approval = "a".repeat(64);
const deployment = "3f0c9a52-7d1e-4b86-9a44-5e2d8c6b1f07";

const pins = {
  target: {
    origin: `https://${marker}.example.test`,
    issuer: `https://${marker}.cloudflareaccess.com`,
    owner: `user:${marker}`,
  },
  approval,
  deployment,
};
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function save(files: Files): Promise<string> {
  // Resolve the macOS /var symlink so only the case under test is irregular.
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, `${marker}-lockout-`));
  directories.push(directory);
  await Promise.all(
    Object.entries(files).map(([name, content]) =>
      writeFile(join(directory, name), content, { mode: 0o600 }),
    ),
  );
  return directory;
}

function expectRejected(args: ReadonlyArray<string>) {
  const { stdout, stderr, exitCode } = Bun.spawnSync(
    [process.execPath, "--no-env-file", tool, ...args],
    { env: {}, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 3000 },
  );
  expect(stderr.toString()).toBe("");
  expect(exitCode).toBe(3);
  expect(stdout.toString().trim()).toBe(
    JSON.stringify({ advisory: true, incident: "invalid-input" }),
  );
}

test("missing or malformed pins never disclose private inputs", async () => {
  const text = JSON.stringify(pins);
  const bytes = new TextEncoder().encode(text);
  // A lossy decoder could accept a replacement character inside the owner.
  bytes[text.indexOf("user:") + 5] = 0xff;
  const invalid = [
    marker,
    text.padEnd(maximumBytes + 1, " "),
    bytes,
    JSON.stringify({ ...pins, ownerAfter: null }),
    JSON.stringify({ ...pins, ownerAfter: String(ownerAfter) }),
    JSON.stringify({ ...pins, owner_after: ownerAfter }),
  ];
  expectRejected([await save({})]);
  for (const value of invalid) {
    expectRejected([await save({ "pins.json": value })]);
  }
});

test("refuses symlinks and does not wait on pipes", async () => {
  const directory = await save({ "linked.json": JSON.stringify(pins) });
  await symlink(join(directory, "linked.json"), join(directory, "pins.json"));
  expectRejected([directory]);
  const pipe = await save({});
  const fifo = Bun.spawnSync(["mkfifo", join(pipe, "pins.json")]);
  expect(fifo.exitCode).toBe(0);
  expectRejected([pipe]);
});

test("requires exactly one absolute directory", async () => {
  const directory = await save({ "pins.json": JSON.stringify(pins) });
  expectRejected([]);
  expectRejected([directory, directory]);
  expectRejected([relative(process.cwd(), directory)]);
});
