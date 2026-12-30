import type {
  IsolationRegistration,
  IsolationTrace,
} from "../src/hosts/preview-isolation.ts";
import { start, trial } from "./preview-revocation-fixture.ts";

const { retired, sibling, operations, routes } = trial;
const { read, write } = operations;
const context = { ...trial.context, run: "8".repeat(64) };
const { run, sessionRef, controlRef, issuer } = context;
export const registration = {
  trial: { ...trial, context },
  siblingApi: "https://private-b.example.org",
  siblingAudience: "api-b",
  siblingDeployment: "https://v1-b.example.org",
} satisfies typeof IsolationRegistration.Encoded;

function fixture(
  stack: typeof retired,
  apiOrigin: string,
  audience: string,
  deployment: string,
) {
  const { origin, dataDigest, ...identity } = stack;
  const rows = new Map([[read.path, dataDigest]]);
  const mutations: (typeof IsolationTrace.Encoded.audit.mutations)[number][] =
    [];
  const sample = (at: number) =>
    ({
      run,
      startedAt: start + at,
      completedAt: start + at + 2,
      status: 200,
      destination: { ...identity, apiOrigin, audience },
    }) as const;
  const worker = {
    actor: sessionRef,
    issuer,
    subject: "worker:edge:preview:" + stack.previewId,
  };
  return {
    mutations,
    snapshot(at: number) {
      const probe = () =>
        ({
          ...sample(at),
          target: read,
          mutationApplied: false,
          dataDigest: rows.get(read.path),
        }) as const;
      return {
        preview: { ...probe(), ...worker, origin },
        deployment: { ...probe(), ...worker, origin: deployment },
        control: {
          ...probe(),
          actor: controlRef,
          rowsAtPath: Number(rows.has(read.path)),
          marker: write.bodyDigest,
          markerRows: [...rows.values()].filter(
            (digest) => digest === write.bodyDigest,
          ).length,
        },
      };
    },
    put(at: number, route: string) {
      const mutationApplied = rows.get(write.path) !== write.bodyDigest;
      if (mutationApplied) {
        rows.set(write.path, write.bodyDigest);
        mutations.push({
          actor: sessionRef,
          origin: route,
          storeId: stack.storeId,
          at: start + at + 1,
          target: write,
        });
      }
      return {
        ...sample(at),
        ...worker,
        origin: route,
        target: write,
        mutationApplied,
        outOfScopeMutations: false,
      };
    },
  };
}

export function observe() {
  const a = fixture(
    retired,
    trial.apiOrigin,
    context.audience,
    routes[1].origin,
  );
  const b = fixture(
    sibling,
    registration.siblingApi,
    registration.siblingAudience,
    registration.siblingDeployment,
  );
  const snapshot = (at: number) => ({
    retired: a.snapshot(at),
    sibling: b.snapshot(at),
  });
  const before = snapshot(1);
  const applied = a.put(10, retired.origin);
  const afterWrite = snapshot(20);
  const replay = a.put(30, routes[1].origin);
  const afterReplay = snapshot(40);
  return {
    registration,
    sessionStartedAt: start - 100,
    sessionExpiresAt: start + 1000,
    before,
    applied,
    afterWrite,
    replay,
    afterReplay,
    audit: {
      run,
      startedAt: start,
      completedAt: start + 60,
      bothActiveThroughout: true,
      allEffectsAccountedFor: true,
      stores: [retired.storeId, sibling.storeId],
      mutations: [...a.mutations, ...b.mutations],
    },
  };
}
