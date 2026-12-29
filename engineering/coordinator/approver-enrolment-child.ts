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
] as const;
export type ChildFault = (typeof childFaults)[number];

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
      timeout: 15_000,
      maxBuffer: 64 * 1024,
      stdin: Buffer.from(input),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    signal: child.signalCode,
    reached: child.stderr.toString() === checkpoint,
    // Inject only negative faults. The status cases exercise the supervisor's
    // decision, not Bun's actual enforcement of the limits.
    inspect(fault?: ChildFault) {
      if (fault === "clean exit") {
        delete child.signalCode;
        child.exitCode = 0;
      }
      if (fault === "unexpected exit") child.signalCode = "SIGTERM";
      if (fault === "timeout") child.exitedDueToTimeout = true;
      if (fault === "output exceeded") child.exitedDueToMaxBuffer = true;
      ok(
        child.signalCode === "SIGKILL" &&
          !child.exitedDueToTimeout &&
          !child.exitedDueToMaxBuffer,
      );
      const wire = child.stdout.toString();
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
