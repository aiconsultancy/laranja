import { type State } from "../../src/release/index.ts";
import { type Environment, type Scope } from "./environment.ts";

// Preserve the original pointer. Project only evidence-backed recovery targets.
export function snapshot(
  scope: typeof Scope.Type,
  state: typeof State.Type,
): typeof Environment.definition.state.Encoded {
  return {
    _tag: "idle",
    staticScope: scope,
    generation: state.generation,
    live: state.current,
    ...(state.currentEvidence ? { liveEvidence: state.currentEvidence } : {}),
    ...(state.currentEvidence && state.previous && state.previousEvidence
      ? {
          previous: {
            release: state.previous,
            evidence: state.previousEvidence,
          },
        }
      : {}),
  };
}
