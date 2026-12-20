import { Context, Effect } from "effect";

import type { PlanError } from "./errors.ts";
import type { Candidate, Plan } from "./schemas.ts";

export interface Snapshot {
  readonly revision: string;
  /** entryIdentity must include the file mode, entry type and content identity. */
  readonly files: ReadonlyMap<
    string,
    { readonly entryIdentity: string; readonly regular: boolean }
  >;
}
export class Snapshots extends Context.Service<
  Snapshots,
  {
    readonly head: Effect.Effect<Snapshot, PlanError>;
    readonly base: (ref: string) => Effect.Effect<Snapshot, PlanError>;
  }
>()("laranja/preview-plan/Snapshots") {}

const shared = [
  "bun.lock",
  "bun.lockb",
  "package.json",
  "laranja.yaml",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
];
const worker = ["wrangler.toml", "wrangler.jsonc", "wrangler.json"];

function discover(snapshot: Snapshot) {
  const roots = new Map<string, Candidate["kind"]>();
  for (const [path, entry] of snapshot.files) {
    if (!entry.regular) continue;
    const parts = path.split("/");
    const file = parts.pop();
    if (
      !file ||
      parts.some((part) => ["dist", "node_modules", ".git"].includes(part))
    )
      continue;
    const root = parts.join("/") || ".";
    if (worker.includes(file)) roots.set(root, "worker");
    else if (file === "package.json" && roots.get(root) !== "worker")
      roots.set(root, "package");
    else if (file === "index.html" && !roots.has(root))
      roots.set(root, "static");
  }
  return roots;
}

// A nested service can also be an input of its parent.
function recordOwners(
  path: string,
  roots: ReadonlySet<string>,
  reasons: Map<string, string>,
) {
  let matched = false;
  let cursor = path;
  while (true) {
    if (roots.has(cursor)) {
      matched = true;
      if (!reasons.has(cursor)) reasons.set(cursor, path);
    }
    if (cursor === ".") return matched;
    const end = cursor.lastIndexOf("/");
    cursor = end < 0 ? "." : cursor.slice(0, end);
  }
}

function changes(head: Snapshot, base: Snapshot, roots: ReadonlySet<string>) {
  const reasons = new Map<string, string>();
  let unmatched = 0;
  const paths = new Set([...head.files.keys(), ...base.files.keys()]);
  for (const path of [...paths].sort()) {
    if (
      head.files.get(path)?.entryIdentity ===
      base.files.get(path)?.entryIdentity
    )
      continue;
    if (roots.size && shared.includes(path)) {
      for (const root of roots) {
        reasons.set(root, reasons.get(root) ?? path);
      }
      continue;
    }
    if (!recordOwners(path, roots, reasons)) unmatched++;
  }
  return { reasons, unmatched };
}

function describe(
  roots: ReadonlySet<string>,
  current: Map<string, Candidate["kind"]>,
  prior: Map<string, Candidate["kind"]>,
  diff: ReturnType<typeof changes> | undefined,
) {
  const services: Candidate[] = [];
  for (const root of [...roots].sort()) {
    const kind = current.get(root);
    const previous = prior.get(root);
    const reason = diff?.reasons.get(root) ?? null;
    const action = diff && !reason ? "unchanged" : "preview";
    if (previous && kind !== previous) {
      services.push({ root, kind: previous, action: "review", reason });
    } else if (kind) {
      services.push({ root, kind, action, reason });
    }
  }
  return services;
}

export const plan = Effect.fn("preview-plan.plan")(function* (
  ref: string | undefined,
) {
  const source = yield* Snapshots;
  const head = yield* source.head;
  let base: Snapshot | undefined;
  if (ref !== undefined)
    base =
      ref === "HEAD" || ref === head.revision ? head : yield* source.base(ref);
  const current = discover(head);
  const prior = base ? discover(base) : new Map<string, Candidate["kind"]>();
  const roots = new Set([...current.keys(), ...prior.keys()]);
  const diff = base ? changes(head, base, roots) : undefined;
  return {
    advisory: true,
    head: head.revision,
    base: base?.revision ?? null,
    unmatched: diff?.unmatched ?? 0,
    services: describe(roots, current, prior, diff),
  } satisfies Plan;
});
