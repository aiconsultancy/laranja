#!/usr/bin/env bun
import { appendFileSync } from "node:fs";

// Bash maps any nonzero installer outcome to a generic refusal. Observe the
// actual command child here, outside both the bundle and its signal handler.
if (import.meta.main) {
  const args = process.argv.slice(2);
  const child = Bun.spawnSync([process.execPath, ...args], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    timeout: 10_000,
    killSignal: "SIGTERM",
  });
  if (child.signalCode)
    appendFileSync("signals", args[2] + " " + child.signalCode + "\n");
  process.exitCode = child.exitCode ?? 1;
}
