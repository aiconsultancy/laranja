import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";

import { Effect, Schema } from "effect";

import { approval, Deployment } from "../src/hosts/platform-receipts.ts";
import { projectLockoutIncident } from "./lockout-incident.ts";
import { OwnerAfter, OwnerTarget } from "./owner-access-probe.ts";

// Usage: bun --no-env-file tools/report-lockout.ts /absolute/private/dir
// Offline and advisory: a confirmed incident is not authority to release.

const maxFileBytes = 64 * 1_024;
const directoryPattern = /^\/[^\0\r\n]{1,1023}$/;
// Never follow a link, and never wait for a writer when the file is a pipe.
const openFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

type FileName =
  | "pins.json"
  | "plan.json"
  | "promotion.json"
  | "failure.json"
  | "rollback.json"
  | "recovery.json";

const Pins = Schema.Struct({
  target: OwnerTarget,
  approval,
  deployment: Deployment.fields.id,
  ownerAfter: Schema.optionalKey(OwnerAfter),
});

const Json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeEffect(Json);
const encodeJson = Schema.encodeEffect(Json);
const decodePins = Schema.decodeUnknownEffect(Pins, {
  onExcessProperty: "error",
});

const invalidInput = (): "invalid-input" => "invalid-input";
const attempt = <A>(evaluate: () => Promise<A>) =>
  Effect.tryPromise({ try: evaluate, catch: invalidInput });

/** Read one small regular file, checking the opened handle and not its path. */
const readBytes = (path: string) =>
  Effect.acquireUseRelease(
    attempt(() => open(path, openFlags)),
    (file) =>
      Effect.gen(function* () {
        const info = yield* attempt(() => file.stat());
        if (!info.isFile() || info.size > maxFileBytes)
          return yield* Effect.fail(invalidInput());
        // The spare byte reveals a file that grew after the size check.
        const bytes = new Uint8Array(info.size + 1);
        const { bytesRead } = yield* attempt(() =>
          file.read(bytes, 0, bytes.byteLength, 0),
        );
        if (bytesRead !== info.size) return yield* Effect.fail(invalidInput());
        return bytes.slice(0, bytesRead);
      }),
    (file) => attempt(() => file.close()),
  );

/** Keep the exact bytes beside the parsed value: the plan is pinned by bytes. */
const readDocument = Effect.fn("LockoutReport.readDocument")(function* (
  directory: string,
  name: FileName,
) {
  const bytes = yield* readBytes(join(directory, name));
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: invalidInput,
  });
  const value = yield* decodeJson(text);
  return { bytes, value };
});

const report = Effect.fn("LockoutReport.report")(function* (
  args: ReadonlyArray<string>,
) {
  const [directory, ...extra] = args;
  if (
    directory === undefined ||
    extra.length > 0 ||
    !directoryPattern.test(directory)
  )
    return yield* Effect.fail(invalidInput());

  const pinned = yield* readDocument(directory, "pins.json");
  const pins = yield* decodePins(pinned.value);
  // Unavailable evidence leaves that part of the report unknown. In
  // particular a lost recovery document cannot erase the original incident.
  const evidence = (name: Exclude<FileName, "pins.json">) =>
    readDocument(directory, name).pipe(Effect.orElseSucceed(() => undefined));
  const plan = yield* evidence("plan.json");
  const promotion = yield* evidence("promotion.json");
  const failure = yield* evidence("failure.json");
  const incident = {
    target: pins.target,
    approval: pins.approval,
    deployment: pins.deployment,
    ...(plan ? { planBytes: plan.bytes } : {}),
    promotion: promotion?.value,
    failure: failure?.value,
  };
  if (pins.ownerAfter === undefined)
    return yield* projectLockoutIncident(incident);

  const rollback = yield* evidence("rollback.json");
  const recovery = yield* evidence("recovery.json");
  return yield* projectLockoutIncident({
    ...incident,
    recovery: {
      receipt: rollback?.value,
      ownerAfter: pins.ownerAfter,
      probe: recovery?.value,
    },
  });
});

const exitCodes = { verified: 0, unknown: 2, "invalid-input": 3 };

const withoutReport = (incident: "unknown" | "invalid-input") => ({
  advisory: true,
  incident,
});

const main = report(Bun.argv.slice(2)).pipe(
  // Drop the cause: file, parse and decode errors quote paths and input.
  Effect.match({
    onFailure: () => withoutReport("invalid-input"),
    onSuccess: (projected) => projected,
  }),
  Effect.catchDefect(() => Effect.succeed(withoutReport("unknown"))),
  Effect.flatMap((output) =>
    encodeJson(output).pipe(
      Effect.flatMap((line) =>
        Effect.tryPromise({
          try: () => Bun.write(Bun.stdout, line + "\n"),
          catch: () => "unwritable-output",
        }),
      ),
      Effect.as(
        output.incident === "confirmed"
          ? exitCodes[output.recovery.status]
          : exitCodes[output.incident],
      ),
    ),
  ),
  // An undelivered report must not exit as verified.
  Effect.matchCause({
    onFailure: () => exitCodes.unknown,
    onSuccess: (code) => code,
  }),
);

if (import.meta.main) process.exit(await Effect.runPromise(main));
