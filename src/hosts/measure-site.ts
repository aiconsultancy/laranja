import { Effect } from "effect";

import { gatewayConnection, connected } from "./cloud.ts";
import type { ObservationView } from "./observation.ts";
import { probeSite } from "./site-probe.ts";

export const measureSite = Effect.fn("observation.measure")(
  function* (view: typeof ObservationView.Type) {
    const { origin, publicSite } = yield* gatewayConnection();
    return yield* probeSite(publicSite, origin, view);
  },
  (effect) => connected(effect, "release"),
);
