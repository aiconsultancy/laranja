import { Effect } from "effect";

import type { Generation } from "../release/index.ts";
import {
  gatewayConnection,
  connected,
  publicSiteClient,
  type Origin,
} from "./cloud.ts";
import type { ObservationInput, ObservationView } from "./observation.ts";
import { probeSite, inspectGeneration } from "./site-probe.ts";

export const measureSite = Effect.fn("observation.measure")(
  function* (view: typeof ObservationView.Type) {
    const { origin, publicSite } = yield* gatewayConnection();
    return yield* probeSite(publicSite, origin, view);
  },
  (effect) => connected(effect, "release"),
);

export const inspectProduction = Effect.fn("observation.production")(
  function* (
    origin: typeof Origin.Type,
    generation: typeof Generation.Type,
    expected: typeof ObservationInput.Type.current,
    mismatch?: typeof ObservationInput.Type.current,
  ) {
    return yield* inspectGeneration(
      yield* publicSiteClient,
      origin,
      generation,
      expected,
      mismatch,
    );
  },
  (effect) => connected(effect, "release"),
);
