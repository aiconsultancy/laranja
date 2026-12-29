import { Array } from "effect";

import type {
  RevocationTrace,
  RevocationTrial,
} from "../src/hosts/preview-revocation.ts";

export const start = 1_700_000_000_000;
const context = {
  run: "f".repeat(64),
  sessionRef: "3".repeat(64),
  assertionRef: "4".repeat(64),
  controlRef: "5".repeat(64),
  scope: { organizationId: "example", projectId: "orders" },
  account: "a".repeat(32),
  changeId: "CH-24",
  worker: "edge",
  issuer: "https://preview-issuer.example.org",
  audience: "api-a",
  client: {
    issuer: "https://test.cloudflareaccess.com",
    principal: "user:tester",
  },
  control: "service:check.access",
};
const retired = {
  candidateId: "a",
  generation: 2,
  previewId: "first",
  backend: "api-first",
  storeId: "store-first",
  origin: "https://a.example.org",
  dataDigest: "1".repeat(64),
};
const sibling = {
  candidateId: "b",
  generation: 1,
  previewId: "second",
  backend: "api-second",
  storeId: "store-second",
  origin: "https://b.example.org",
  dataDigest: "2".repeat(64),
};
const apiOrigin = "https://private.example.org";
const resource = "/records/test-a";
const operations = {
  read: { method: "GET", path: resource },
  write: { method: "PUT", path: resource, bodyDigest: "7".repeat(64) },
  health: { method: "GET", path: "/ready" },
} as const;
const binding = { previewId: retired.previewId, backend: retired.backend };
const routes = [
  { ...binding, origin: retired.origin, generation: 2, kind: "preview" },
  {
    ...binding,
    origin: "https://v2-a.example.org",
    generation: 2,
    kind: "deployment",
  },
  {
    ...binding,
    origin: "https://v1-a.example.org",
    generation: 1,
    kind: "deployment",
  },
  {
    ...binding,
    origin: "https://v0-a.example.org",
    generation: 0,
    kind: "deployment",
  },
  {
    ...binding,
    origin: "https://alt-a.example.org",
    generation: 2,
    kind: "alternate",
  },
] as const;
export const trial = {
  apiOrigin,
  operations,
  context,
  retired,
  sibling,
  routes,
} satisfies typeof RevocationTrial.Encoded;
const { run, sessionRef, assertionRef, controlRef } = context;
const original = {
  apiOrigin,
  previewId: retired.previewId,
  backend: retired.backend,
  subject: "worker:edge:preview:first",
  actor: assertionRef,
  issuer: context.issuer,
  audience: context.audience,
  issuedAt: start - 1000,
  expiresAt: start + 30000,
};
const allowed = <T>(probe: T, dataDigest: string) =>
  ({
    read: {
      ...probe,
      target: operations.read,
      mutationApplied: false,
      storeId: retired.storeId,
      dataDigest,
    },
    write: {
      ...probe,
      target: operations.write,
      storeId: retired.storeId,
      mutationApplied: true,
      outOfScopeMutations: false,
    },
  }) as const;
const baseline = <T>(probe: T) => {
  const pair = allowed(probe, retired.dataDigest);
  return {
    ...pair,
    read: { ...pair.read, startedAt: start, completedAt: start + 1 },
  };
};
const window = (offset: number) => ({
  startedAt: start + offset,
  completedAt: start + offset + 8,
});
const sample = (offset: number) => ({ run, ...window(offset) });
const service = (offset: number) =>
  ({
    ...sample(offset),
    apiOrigin,
    actor: controlRef,
    verifiedThroughout: true,
    backend: retired.backend,
    status: 200,
  }) as const;
const served = (offset: number) =>
  ({
    ...sample(offset),
    actor: sessionRef,
    status: 200,
  }) as const;
const readAudit = { target: operations.read, mutationApplied: false } as const;
const blocked = {
  run,
  status: 403,
  protectedDataDisclosed: false,
  mutationApplied: false,
} as const;
const denied = <T>(probe: T) => ({
  read: { ...blocked, ...probe, target: operations.read },
  write: { ...blocked, ...probe, target: operations.write },
});
const access = { decision: "access-denied" } as const;
const apiClient = <T extends string | null>(actor: T, offset: number) => {
  const pair = denied({
    ...access,
    actor,
    apiOrigin,
    backend: retired.backend,
  });
  const time = {
    startedAt: start + offset + 2,
    completedAt: start + offset + 6,
  };
  return {
    read: {
      ...pair.read,
      ...(offset === 0 ? { startedAt: start, completedAt: start + 1 } : time),
    },
    write: { ...pair.write, ...time },
  };
};
type Routes = typeof RevocationTrial.Encoded.routes;
const denial = (offset: number, routes: Routes) => {
  const period = {
    startedAt: start + offset + 2,
    completedAt: start + offset + 6,
  };
  return {
    ...window(offset),
    anonymousApi: apiClient(null, offset),
    clientApi: apiClient(sessionRef, offset),
    sibling: {
      ...served(offset),
      stack: sibling,
      ...readAudit,
      verifiedThroughout: true as const,
    },
    health: {
      ...service(offset),
      target: operations.health,
      mutationApplied: false as const,
    },
    control: allowed(service(offset), operations.write.bodyDigest),
    originalSubject: denied({
      ...period,
      apiOrigin,
      backend: retired.backend,
      actor: assertionRef,
      decision: "grant-revoked",
    } as const),
    routes: Array.map(routes, (route) => ({
      anonymous: denied({ ...access, ...period, route, actor: null }),
      formerClient: denied({ ...access, ...period, route, actor: sessionRef }),
    })),
  };
};
const replacement = {
  origin: retired.origin,
  previewId: "third",
  backend: "api-third",
  storeId: "store-third",
  dataDigest: "6".repeat(64),
};
const event = { run, previewId: retired.previewId };
const readback = (offset: number) => ({
  ...served(offset),
  ...replacement,
  actor: controlRef,
  ...readAudit,
});
export const traceFor = (routes: Routes): typeof RevocationTrace.Encoded => ({
  context,
  original,
  sessionStartedAt: start - 1000,
  sessionExpiresAt: start + 60000,
  before: {
    ...window(0),
    anonymousApi: apiClient(null, 0),
    clientApi: apiClient(sessionRef, 0),
    retired: {
      stack: retired,
      ...served(0),
      completedAt: start + 1,
      ...readAudit,
    },
    sibling: {
      stack: sibling,
      ...served(0),
      completedAt: start + 1,
      ...readAudit,
    },
    originalSubject: baseline({
      ...served(0),
      startedAt: start + 2,
      apiOrigin,
      actor: assertionRef,
      backend: retired.backend,
    }),
    routes: Array.map(routes, (route) => {
      const pair = denied({ ...access, route, actor: null, ...window(0) });
      return {
        ...baseline({ ...served(0), startedAt: start + 2, route }),
        anonymous: {
          read: { ...pair.read, completedAt: start + 1 },
          write: { ...pair.write, startedAt: start + 2 },
        },
      };
    }),
  },
  revocation: {
    run,
    apiOrigin,
    at: start + 10,
    backend: original.backend,
    subject: original.subject,
  },
  clientRevocation: {
    ...event,
    actor: sessionRef,
    scope: "registered-origins",
    at: start + 15,
  },
  beforeRemoval: denial(20, routes),
  removal: { ...event, at: start + 30, state: "requested" },
  afterRemoval: denial(40, routes),
  propagation: {
    ...event,
    startedAt: start + 35,
    completedAt: start + 50,
    verifiedThroughout: true,
    state: "propagating",
    independentlyPresent: true,
  },
  absence: { ...event, at: start + 60, independentlyAbsent: true },
  replacement: {
    ...replacement,
    run,
    at: start + 70,
    subject: "worker:edge:preview:third",
  },
  reuse: readback(80),
  afterReplacement: {
    ...denial(90, routes),
    completedAt: start + 100,
    replacementServing: {
      ...readback(90),
      completedAt: start + 100,
      verifiedThroughout: true,
    },
    replacementControl: {
      ...readback(90),
      startedAt: start + 99,
      completedAt: start + 100,
    },
  },
  surviving: { ...served(110), stack: sibling, ...readAudit },
});
export const trace = traceFor(routes);
