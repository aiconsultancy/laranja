import { Database } from "bun:sqlite";
import { expect } from "bun:test";

import type { superviseChild } from "./approver-enrolment-fixture.ts";

// Simulate external changes on a separate connection to the disposable file.
// A diagnostic attachment must never supply a write capability.
export function inject(
  db: Database,
  sql: string,
  params: (string | number)[] = [],
) {
  using raw = new Database(db.filename, { readwrite: true, create: false });
  raw.run(sql, params);
}

type Custody = ReturnType<typeof superviseChild>;
export function interruptEnrolment(custody: Custody, checkpoint: string) {
  const child = custody.launch(checkpoint);
  expect(() => custody.attach()).toThrow("unresolved child transfer");
  const outcome = custody.reconcile();
  expect(child.signal).toBe("SIGKILL");
  expect(child.reached).toBe(true);
  const stopped = ["verified", "guard", "inserted"].includes(checkpoint);
  expect(outcome).toBe(
    checkpoint === "committed"
      ? "committed"
      : stopped
        ? "stopped"
        : "withdrawn",
  );
}
