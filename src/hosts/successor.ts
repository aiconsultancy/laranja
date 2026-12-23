import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  lstatSync,
  renameSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  DateTime,
  Clock,
  Config,
  Console,
  Effect,
  Redacted,
  Ref,
  Schema,
} from "effect";

import {
  PlanError,
  Revision,
  Snapshots,
  Build,
} from "../preview-plan/index.ts";
import { read } from "./build.ts";
import {
  account,
  checkCandidate,
  checkRemoved,
  Resources,
  Probe,
} from "./cloud.ts";
import { Branch, fetchRevision, remoteTip } from "./git.ts";
import { agreement, waitForStop } from "./preview.ts";
import { Ticket } from "./release.ts";
import { archiveSelf } from "./self-archive.ts";
import { selfBuild, selfDocker } from "./self-build.ts";

const zone = Schema.String.check(
  Schema.isPattern(/^(?=.{1,209}$)(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}$/),
).pipe(Schema.brand("PreviewZone"));
export const Site = Schema.Struct({
  account_id: account,
  zone_id: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)).pipe(
    Schema.brand("ZoneId"),
  ),
  zone,
  team: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/)),
  reviewer_email: Schema.String.check(
    Schema.isPattern(/^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+[.][a-zA-Z]{2,}$/),
  ),
  reviewer_subject: Schema.String.check(
    Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/),
  ),
  ttl_seconds: Schema.Int.check(
    Schema.isBetween({ minimum: 60, maximum: 86400 }),
  ).pipe(Schema.brand("PreviewLifetimeSeconds")),
});
export const Lease = Schema.Struct({
  nonce: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)).pipe(
    Schema.brand("LeaseNonce"),
  ),
  branch: Branch,
  head: Revision,
  account,
  zone,
  fingerprint: Build.fields.fingerprint,
  digest: Build.fields.moduleDigest,
  expires: Ticket.fields.expires,
  phase: Schema.Literals(["starting", "ready", "retiring", "retired"]),
  resources: Schema.optionalKey(Resources),
});
type Lease = typeof Lease.Type;
export function decide(
  old: Lease | undefined,
  tip: typeof Revision.Type | null,
  now: DateTime.Utc,
) {
  if (!old || old.phase === "retired")
    return tip && old?.head !== tip ? "dispatch" : "idle";
  if (
    old.phase === "retiring" ||
    now.epochMilliseconds >= old.expires ||
    tip !== old.head
  )
    return "retire";
  return old.phase === "ready" ? "ready" : "resume";
}
const fail = () => PlanError.make({ phase: "lifecycle" });
const io = <T>(fn: () => T) => Effect.try({ try: fn, catch: fail });
const file = (path: string) => io(() => read(path)?.toString() ?? "");
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const save = (root: string, lease: Lease) =>
  encode(lease).pipe(
    Effect.mapError(fail),
    Effect.flatMap((text) =>
      io(() => {
        const path = join(root, "lease.json");
        const temp = path + "." + randomBytes(8).toString("hex");
        writeFileSync(temp, text, {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
        renameSync(temp, path);
      }),
    ),
  );
const terraform = Effect.fn("successor.terraform")(function* (
  cwd: string,
  args: readonly string[],
) {
  const token = yield* Config.Redacted("CLOUDFLARE_API_TOKEN").pipe(
    Effect.mapError(fail),
  );
  const path = yield* Config.String("PATH").pipe(Effect.mapError(fail));
  return yield* io(() =>
    execFileSync("terraform", [...args], {
      cwd,
      env: {
        PATH: path,
        CLOUDFLARE_API_TOKEN: Redacted.value(token),
        TF_IN_AUTOMATION: "1",
        CHECKPOINT_DISABLE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 300000,
      maxBuffer: 4194304,
    })
      .toString()
      .trim(),
  ).pipe(
    Effect.tapError(() =>
      Console.error(
        "Terraform " +
          args[0] +
          " failed in " +
          cwd +
          ". Inspect the private state before retrying.",
      ),
    ),
  );
});
const work = (root: string, l: Lease) => join(root, l.nonce);
const origin = (l: Lease) => "https://laranja-s-" + l.nonce + "." + l.zone;
const retire = Effect.fn("successor.retire")(function* (
  root: string,
  l: Lease,
) {
  const dir = work(root, l);
  yield* Console.error("Retiring " + origin(l));
  yield* save(root, { ...l, phase: "retiring" });
  yield* terraform(dir, [
    "destroy",
    "-no-color",
    "-input=false",
    "-auto-approve",
  ]);
  if ((yield* terraform(dir, ["state", "list"])) !== "") return yield* fail();
  yield* checkRemoved(l.account, "laranja-s-" + l.nonce, l.resources);
  yield* save(root, { ...l, phase: "retired" });
  yield* io(() => rmSync(dir, { recursive: true }));
  return { status: "retired", head: l.head };
});
const dispatch = Effect.fn("successor.dispatch")(function* (
  root: string,
  site: typeof Site.Type,
  branch: typeof Branch.Type,
  head: typeof Revision.Type,
) {
  yield* Console.error("Building approved revision " + head);
  const snapshot = yield* fetchRevision(head);
  const built = yield* selfBuild(["build-self", head]).pipe(
    Effect.provide(selfDocker),
    Effect.provideService(Snapshots, {
      head: Effect.succeed(snapshot),
      base: () => Effect.succeed(snapshot),
    }),
  );
  yield* Console.error("Verifying the build archive in R2");
  yield* archiveSelf(["archive-self", head, built.fingerprint]);
  if ((yield* remoteTip(branch)) !== head)
    return yield* PlanError.make({ phase: "remote" });
  const nonce = Lease.fields.nonce.make(randomBytes(16).toString("hex"));
  const l = Lease.make({
    nonce,
    branch,
    head,
    fingerprint: built.fingerprint,
    digest: built.moduleDigest,
    account: site.account_id,
    zone: site.zone,
    phase: "starting",
    expires: Ticket.fields.expires.make(
      (yield* Clock.currentTimeMillis) + site.ttl_seconds * 1000,
    ),
  });
  const dir = work(root, l);
  const { ttl_seconds: _ttl, ...settings } = site;
  const vars = yield* encode({
    ...settings,
    nonce,
    module_digest: built.moduleDigest,
  }).pipe(Effect.mapError(fail));
  yield* io(() => mkdirSync(dir, { mode: 0o700 }));
  yield* Effect.gen(function* () {
    yield* io(() => {
      for (const name of ["main.tf", ".terraform.lock.hcl"])
        copyFileSync(join(root, name), join(dir, name));
      copyFileSync(built.workerPath, join(dir, "gateway.mjs"));
      writeFileSync(join(dir, "terraform.tfvars.json"), vars, { mode: 0o600 });
    });
    yield* terraform(dir, [
      "init",
      "-plugin-dir=" + join(root, ".terraform", "providers"),
      "-input=false",
      "-lockfile=readonly",
      "-no-color",
    ]);
    yield* save(root, l);
  }).pipe(Effect.tapError(() => io(() => rmSync(dir, { recursive: true }))));
  return l;
});
const start = Effect.fn("successor.start")(function* (
  root: string,
  l: Lease,
  proposal: string,
) {
  const dir = work(root, l);
  yield* Console.error("Provisioning " + origin(l));
  if ((yield* Clock.currentTimeMillis) >= l.expires)
    return yield* retire(root, l);
  if (!l.resources) {
    // A crash mid-apply must recover through removal, never a second apply.
    yield* save(root, { ...l, phase: "retiring" });
    yield* terraform(dir, [
      "apply",
      "-input=false",
      "-no-color",
      "-auto-approve",
    ]);
  }
  const resources = yield* Schema.decodeEffect(
    Schema.fromJsonString(Resources),
  )(yield* terraform(dir, ["output", "-json", "resources"])).pipe(
    Effect.mapError(fail),
  );
  const pending = { ...l, resources };
  yield* save(root, pending);
  if ((yield* Clock.currentTimeMillis) >= l.expires)
    return yield* retire(root, pending);
  const probe = yield* Schema.decodeEffect(Schema.fromJsonString(Probe))(
    yield* terraform(dir, ["output", "-json", "probe"]),
  ).pipe(Effect.mapError(fail));
  const url = origin(l);
  yield* Console.error("Verifying private access and Worker bytes");
  yield* checkCandidate(
    l.account,
    "laranja-s-" + l.nonce,
    url,
    l.digest,
    probe,
  ).pipe(
    Effect.tapError((e) =>
      Effect.gen(function* () {
        if (e.phase === "privacy")
          yield* Console.error(
            "Preview isolation failed. Starting emergency retirement.",
          );
        yield* retire(root, pending);
      }),
    ),
  );
  if (
    (yield* remoteTip(l.branch)) !== l.head ||
    (yield* Clock.currentTimeMillis) >= l.expires
  )
    return yield* retire(root, pending);
  const result = yield* archiveSelf([
    "announce-self",
    l.head,
    l.fingerprint,
    proposal,
    url,
  ]);
  if (!("key" in result)) return yield* fail();
  yield* save(root, { ...pending, phase: "ready" });
  return {
    status: "published",
    head: l.head,
    expires: l.expires,
    url: url + "/p/",
    receipt: result.url,
  };
});
interface Options {
  readonly root: string;
  readonly proposal: string;
  readonly branch: typeof Branch.Type;
  readonly remove: boolean;
}
const currentLease = Effect.fn("successor.currentLease")(function* (
  root: string,
) {
  const path = join(root, "lease.json");
  return (yield* io(() => existsSync(path)))
    ? yield* Schema.decodeEffect(Schema.fromJsonString(Lease))(
        yield* file(path),
        { onExcessProperty: "error" },
      ).pipe(Effect.mapError(fail))
    : undefined;
});
export function pollWait(
  lease: Lease | undefined,
  now: DateTime.Utc,
  seconds: number,
) {
  const wait = seconds * 1000;
  if (!lease || lease.phase === "retired" || lease.phase === "retiring")
    return wait;
  return Math.min(wait, Math.max(1000, lease.expires - now.epochMilliseconds));
}
const setup = Effect.fn("successor.setup")(function* ({
  root,
  branch,
}: Options) {
  const site = yield* Schema.decodeEffect(Schema.fromJsonString(Site))(
    yield* file(join(root, "site.json")),
    { onExcessProperty: "error" },
  ).pipe(Effect.mapError(fail));
  const configured = yield* Config.schema(
    account,
    "CLOUDFLARE_ACCOUNT_ID",
  ).pipe(Effect.mapError(fail));
  const old = yield* currentLease(root);
  if (
    configured !== site.account_id ||
    (old &&
      (old.account !== configured ||
        old.branch !== branch ||
        old.zone !== site.zone))
  )
    return yield* fail();
  return { site, old };
});
const reconcile = Effect.fn("successor.reconcile")(function* (
  options: Options,
) {
  const { root, branch, proposal, remove } = options;
  const { site, old } = yield* setup(options);
  const now = yield* DateTime.now;
  const tip =
    remove ||
    old?.phase === "retiring" ||
    (old && old.phase !== "retired" && now.epochMilliseconds >= old.expires)
      ? null
      : yield* remoteTip(branch);
  const action = decide(old, tip, now);
  if (action === "idle") return { status: "idle" };
  if (old && action === "retire") return yield* retire(root, old);
  if (old && action === "ready")
    return {
      status: "ready",
      head: old.head,
      url: origin(old) + "/p/",
      expires: old.expires,
    };
  if (!tip) return yield* fail();
  yield* agreement(proposal);
  const l =
    action === "resume" && old ? old : yield* dispatch(root, site, branch, tip);
  return yield* start(root, l, proposal);
});
// A process exit releases the SQLite writer lock, even after a hard stop.
export function singleRunner<A, R>(
  root: string,
  task: Effect.Effect<A, PlanError, R>,
) {
  return Effect.acquireUseRelease(
    io(() => {
      const stat = lstatSync(root);
      if (
        !stat.isDirectory() ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0
      )
        throw fail();
      return new DatabaseSync(join(root, "runner.sqlite"));
    }),
    (db) => io(() => db.exec("BEGIN IMMEDIATE")).pipe(Effect.andThen(task)),
    (db) => Effect.sync(() => db.close()),
  );
}
export const watchSelf = Effect.fn("cli.watchSelf")(function* (
  args: readonly string[],
) {
  const [, proposal, b, name, d, dir, flag] = args;
  const branch = Schema.decodeUnknownOption(Branch)(name);
  if (
    !proposal ||
    b !== "--branch" ||
    branch._tag === "None" ||
    d !== "--state" ||
    !dir ||
    !(
      args.length === 6 ||
      (args.length === 7 && (flag === "--once" || flag === "--retire"))
    )
  )
    return yield* PlanError.make({ phase: "arguments" });
  const root = resolve(dir);
  const tick = singleRunner(
    root,
    reconcile({
      root,
      branch: branch.value,
      proposal,
      remove: flag === "--retire",
    }),
  ).pipe(
    Effect.flatMap(encode),
    Effect.mapError((e) => (Schema.is(PlanError)(e) ? e : fail())),
    Effect.flatMap(Console.log),
  );
  if (flag) return yield* tick;
  const delay = yield* Ref.make(30);
  const poll = tick.pipe(
    Effect.tap(() => Ref.set(delay, 30)),
    Effect.catchTag("PlanError", (e) =>
      Effect.gen(function* () {
        const seconds = yield* Ref.getAndUpdate(delay, (n) =>
          Math.min(n * 2, 300),
        );
        yield* Console.error(
          "Preview lifecycle failed (" +
            e.phase +
            "). Checking state again within " +
            String(seconds) +
            " seconds.",
        );
        return seconds;
      }),
    ),
    Effect.flatMap((seconds) =>
      Effect.gen(function* () {
        const lease = yield* currentLease(root).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        yield* Effect.sleep(
          pollWait(lease, yield* DateTime.now, seconds ?? 30),
        );
      }),
    ),
  );
  yield* Effect.raceFirst(waitForStop, Effect.forever(poll));
});
