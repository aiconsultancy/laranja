import type { DatabaseSync } from "node:sqlite";

import { Effect } from "effect";

import { PlanError } from "../preview-plan/index.ts";

export const managedStore = <A>(db: DatabaseSync, action: () => A) =>
  Effect.try({
    try: () => {
      const sync = db.prepare("PRAGMA main.synchronous").get()?.["synchronous"];
      const mode = db.prepare("PRAGMA main.journal_mode").get()?.[
        "journal_mode"
      ];
      if (
        db.isTransaction !== false ||
        sync !== 3 ||
        mode !== "delete" ||
        db.prepare("PRAGMA fullfsync").get()?.["fullfsync"] !== 1
      )
        throw new Error("durable autocommit connection required");
      return action();
    },
    catch: () => PlanError.make({ phase: "store" }),
  });
