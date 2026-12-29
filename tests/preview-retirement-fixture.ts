import type {
  RetirementRegistration,
  RetirementTrace,
} from "../src/hosts/preview-retirement.ts";
import { start, trace, trial } from "./preview-revocation-fixture.ts";

const destination = {
  context: trial.context,
  cluster: "lab",
  tunnel: "preview",
  databaseServer: "sandbox",
};
function allocation(
  {
    candidateId,
    generation,
    previewId,
    backend,
    storeId,
  }: typeof trial.retired,
  index: number,
) {
  const uid = (key: number) =>
    "12345678-9abc-4def-8123-" + String(index * 10 + key).padStart(12, "0");
  return {
    candidateId,
    generation,
    previewId,
    resources: {
      namespace: "preview-" + previewId,
      namespaceUid: uid(1),
      workload: uid(2),
      volume: uid(3),
      runner: uid(4),
      secret: uid(5),
      backend,
      storeId,
      vpcService: "service-" + previewId,
      tunnelRoute: "route-" + previewId,
      databaseRole: "role-" + previewId,
      credential: "credential-" + previewId,
    },
  };
}

const retired = allocation(trial.retired, 1);
const sibling = allocation(trial.sibling, 2);
const replacement = allocation(
  {
    ...trial.retired,
    ...trace.replacement,
    generation: trial.retired.generation + 1,
  },
  3,
);
const inventory = { destination, retired, sibling, replacement };
const registration = {
  trial,
  inventory,
} satisfies typeof RetirementRegistration.Encoded;
const absent = "verified-absent";
const results = {
  namespace: absent,
  namespaceUid: absent,
  workload: absent,
  volume: absent,
  runner: absent,
  secret: absent,
  backend: absent,
  storeId: absent,
  vpcService: absent,
  tunnelRoute: absent,
  databaseRole: absent,
  credential: absent,
} as const;
const ownership = { at: start + 120, present: inventory };
const absence = { at: start + 130, destination, queried: retired, results };
const retained = {
  at: start + 140,
  present: { destination, sibling, replacement },
};
const surviving = {
  ...trace.surviving,
  startedAt: start + 150,
  completedAt: start + 151,
};
const evidence = {
  revocation: trace,
  ownership,
  absence,
  retained,
  surviving,
} satisfies typeof RetirementTrace.Encoded;

export {
  destination,
  retired,
  sibling,
  replacement,
  inventory,
  registration,
  results,
  ownership,
  absence,
  retained,
  surviving,
  evidence,
  absent,
};
