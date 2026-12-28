import { Context, Effect } from "effect";

import { PlanError } from "./errors.ts";
import {
  type Candidate,
  type Plan,
  RepositoryPath,
  type EntryIdentity,
  type Revision,
  type GitRef,
  ServiceRoot,
  UnmatchedCount,
} from "./schemas.ts";

export interface Snapshot {
  readonly revision: typeof Revision.Type;
  /** entryIdentity must include the file mode, entry type and content identity. */
  readonly files: ReadonlyMap<
    typeof RepositoryPath.Type,
    {
      readonly entryIdentity: typeof EntryIdentity.Type;
      readonly regular: boolean;
    }
  >;
}
export class Snapshots extends Context.Service<
  Snapshots,
  {
    readonly head: Effect.Effect<Snapshot, PlanError>;
    readonly base: (
      ref: typeof GitRef.Type,
    ) => Effect.Effect<Snapshot, PlanError>;
  }
>()("laranja/preview-plan/Snapshots") {}

export const sharedRootInputs = Object.freeze([
  "bun.lock",
  "bun.lockb",
  "package.json",
  "laranja.yaml",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);
const worker = ["wrangler.toml", "wrangler.jsonc", "wrangler.json"];

function discover(snapshot: Snapshot) {
  const roots = new Map<typeof ServiceRoot.Type, Candidate["kind"]>();
  for (const [path, entry] of snapshot.files) {
    if (!entry.regular) continue;
    const parts = path.split("/");
    const file = parts.pop();
    if (
      !file ||
      parts.some((part) => ["dist", "node_modules", ".git"].includes(part))
    )
      continue;
    const root = ServiceRoot.make(parts.join("/") || ".");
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
  path: typeof RepositoryPath.Type,
  roots: ReadonlyMap<string, typeof ServiceRoot.Type>,
  reasons: Map<typeof ServiceRoot.Type, typeof RepositoryPath.Type>,
) {
  let matched = false;
  let cursor: string = path;
  while (true) {
    const root = roots.get(cursor);
    if (root !== undefined) {
      matched = true;
      if (!reasons.has(root)) reasons.set(root, path);
    }
    if (cursor === ".") return matched;
    const end = cursor.lastIndexOf("/");
    cursor = end < 0 ? "." : cursor.slice(0, end);
  }
}

function changes(
  head: Snapshot,
  base: Snapshot,
  roots: ReadonlySet<typeof ServiceRoot.Type>,
) {
  const reasons = new Map<
    typeof ServiceRoot.Type,
    typeof RepositoryPath.Type
  >();
  const lookup = new Map<string, typeof ServiceRoot.Type>();
  for (const root of roots) lookup.set(root, root);
  let unmatched = 0;
  const paths = new Set([...head.files.keys(), ...base.files.keys()]);
  for (const path of [...paths].sort()) {
    if (
      head.files.get(path)?.entryIdentity ===
      base.files.get(path)?.entryIdentity
    )
      continue;
    if (sharedRootInputs.includes(path)) {
      for (const root of roots) {
        reasons.set(root, reasons.get(root) ?? path);
      }
      continue;
    }
    if (!recordOwners(path, lookup, reasons)) unmatched++;
  }
  return { reasons, unmatched };
}

function describe(
  roots: ReadonlySet<typeof ServiceRoot.Type>,
  current: Map<typeof ServiceRoot.Type, Candidate["kind"]>,
  prior: Map<typeof ServiceRoot.Type, Candidate["kind"]>,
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
  ref: typeof GitRef.Type | undefined,
) {
  const source = yield* Snapshots;
  const head = yield* source.head;
  let base: Snapshot | undefined;
  if (ref !== undefined)
    base =
      ref === "HEAD" || String(ref) === head.revision
        ? head
        : yield* source.base(ref);
  const current = discover(head);
  const prior = base
    ? discover(base)
    : new Map<typeof ServiceRoot.Type, Candidate["kind"]>();
  const roots = new Set([...current.keys(), ...prior.keys()]);
  const diff = base ? changes(head, base, roots) : undefined;
  return {
    advisory: true,
    head: head.revision,
    base: base?.revision ?? null,
    unmatched: UnmatchedCount.make(diff?.unmatched ?? 0),
    services: describe(roots, current, prior, diff),
  } satisfies Plan;
});

/** Pin the asset identities in one snapshot, even if HEAD moves during the preview. */
export const staticInputs = Effect.fn("preview-plan.staticInputs")(function* (
  root: typeof ServiceRoot.Type,
) {
  const snapshot = yield* (yield* Snapshots).head;
  if (discover(snapshot).get(root) !== "static")
    return yield* PlanError.make({ phase: "static" });
  const prefix = root === "." ? "" : root + "/";
  const files = [];
  for (const name of ["index.html", "styles.css"] as const) {
    const path = RepositoryPath.make(prefix + name);
    const entry = snapshot.files.get(path);
    if (!entry && name === "styles.css") continue;
    if (!entry?.regular) return yield* PlanError.make({ phase: "asset" });
    files.push({ name, entryIdentity: entry.entryIdentity });
  }
  return { head: snapshot.revision, root, files };
});
