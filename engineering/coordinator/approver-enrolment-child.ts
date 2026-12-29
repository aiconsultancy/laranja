import { ok } from "node:assert";
import { join } from "node:path";

export const childFaults = [
  "clean exit",
  "unexpected exit",
  "timeout",
  "output exceeded",
  "stopped output",
  "truncated",
  "duplicate",
  "noncanonical",
  "scope",
  "other nomination",
  "journal identity",
  "malformed UTF-8",
] as const;
export type ChildFault = (typeof childFaults)[number];

const maxBuffer = 64 * 1024;

// A single disposable child receives the supervisor's private input.
// Return diagnostics separately. No caller receives the mutable result.
export function launchChild(
  root: string,
  permit: string,
  input: string,
  checkpoint: string,
) {
  if (checkpoint === "launch failure")
    throw new Error("synthetic spawn failure");
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "approver-enrolment-process-fixture.ts"),
      checkpoint,
      permit,
    ],
    {
      cwd: root,
      env: { TMPDIR: root, TMP: root, TEMP: root },
      timeout: checkpoint === "deadline" ? 3_000 : 15_000,
      maxBuffer,
      stdin: Buffer.from(input),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  // Bun can deliver more than maxBuffer in the last read before killing
  // the child. Never retain or decode even a valid prefix on a limit exit.
  const timedOut = child.exitedDueToTimeout === true;
  const exceeded = child.exitedDueToMaxBuffer === true;
  const oversized = child.stdout.byteLength > maxBuffer;
  const rejected = timedOut || exceeded || oversized;
  if (rejected) child.stdout = Buffer.alloc(0);
  const limit = { timedOut, exceeded, retainedBytes: child.stdout.byteLength };
  return {
    diagnostics: {
      signal: child.signalCode,
      reached: child.stderr.toString() === checkpoint,
      ...(rejected ? { limit } : {}),
    },
    // Negative injections also exercise refusal with an otherwise valid SIGKILL.
    inspect(fault?: ChildFault) {
      if (fault === "clean exit") {
        delete child.signalCode;
        child.exitCode = 0;
      }
      if (fault === "unexpected exit") child.signalCode = "SIGTERM";
      if (fault === "timeout") child.exitedDueToTimeout = true;
      if (fault === "output exceeded") child.exitedDueToMaxBuffer = true;
      ok(
        !oversized &&
          child.signalCode === "SIGKILL" &&
          !child.exitedDueToTimeout &&
          !child.exitedDueToMaxBuffer,
      );
      let output = child.stdout;
      if (fault === "malformed UTF-8") {
        // A lossy decoder maps this single invalid byte to the same
        // replacement character already present in the signed policy.
        const position = output.indexOf("\uFFFD");
        ok(position >= 0);
        output = Buffer.concat([
          output.subarray(0, position),
          Buffer.from([255]),
          output.subarray(position + 3),
        ]);
      }
      // Preserve a leading BOM so the canonical comparison rejects it.
      const wire = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(output);
      switch (fault) {
        case "stopped output":
          return "{";
        case "truncated":
          return wire.slice(0, -1);
        case "duplicate":
          return wire + wire;
        case "noncanonical":
          return wire + " ";
        case "scope":
          return wire.replace(
            "studio/laranja/production",
            "other/laranja/production",
          );
        case "other nomination":
          return wire.replace("a".repeat(32), "b".repeat(32));
        case "journal identity":
          return wire.replace('"device":"', '"device":"0');
        case "malformed UTF-8":
        case undefined:
        case "clean exit":
        case "unexpected exit":
        case "timeout":
        case "output exceeded":
          return wire;
      }
    },
  };
}
