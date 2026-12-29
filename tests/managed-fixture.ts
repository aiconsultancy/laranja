import { Effect } from "effect";

import type {
  ManagedTestHost,
  ManagedTestSetup,
} from "../src/hosts/managed-results.ts";
import { blob, pin, registration, script, tree } from "./inputs-fixture.ts";
const image = "registry.example.org/web@sha256:" + "a".repeat(64);
const check = { command: "unit", report: "reports/unit.xml" };
const execution = {
  command: check.command,
  image,
  commandDigest: "1".repeat(64),
  toolchainDigest: "2".repeat(64),
  runnerDigest: "3".repeat(64),
  policyDigest: "4".repeat(64),
  trustDigest: "5".repeat(64),
};
const service = {
  kind: "package",
  root: pin.root,
  action: "preview",
  reason: null,
  setup: {
    framework: "vite",
    manager: "bun",
    build: "build",
    test: "test",
    defaultOutput: "dist",
    review: [],
  },
} as const;
const setup = {
  installationId: "first",
  serviceId: "site",
  registration,
  discovery: {
    advisory: true,
    base: pin.base,
    head: pin.revision,
    unmatched: 0,
    services: [service],
  },
  catalog: {
    root: pin.root,
    head: pin.revision,
    manager: "bun",
    images: [image],
    confirmedOutput: "dist",
    test: { required: true, approved: [check] },
    previewSmoke: { required: false, approved: [] },
    healthySeconds: 30,
  },
  execution,
} satisfies typeof ManagedTestSetup.Encoded;

const web = {
  "apps/web/package.json": blob,
  "apps/web/test.ts": blob,
  "apps/web/sibling.ts": script,
  "apps/other/task": blob,
  "shared/styles/base.css": blob,
  "bun.lock": blob,
};
const shared = { "api/schema.json": blob, "package-lock.json": blob };
type Host = typeof ManagedTestHost.Service;
function trees(
  files: Record<string, string> = web,
  dependency: Record<string, string> = shared,
  previous: Record<string, string> = web,
): Host["read"] {
  return (input) => {
    const local = input.paths.some((path) => path === pin.root);
    return Effect.succeed({
      source: input.source,
      base: tree(input.base, local ? previous : shared),
      head: tree(input.revision, local ? files : dependency),
    });
  };
}
export { image, check, execution, service, setup, web, shared, trees };
