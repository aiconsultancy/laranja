import { Option, Schema } from "effect";

import { Target } from "./delivery.ts";
import { Generation } from "./environment.ts";
import { TrialProvider as Provider } from "./trial-provider.ts";
import { TrustedHost as Host } from "./trusted-fixture.ts";

export const Fault = Schema.Literals([
  "/available",
  "/unavailable",
  "/reject-switch",
  "/lose-reply",
]);

// Test entry point only. Faults persist through a Workerd restart.
export class TrialProvider extends Provider {
  override fetch(request: Request) {
    const { kv } = this.ctx.storage;
    if (request.method === "PUT") {
      const fault = new URL(request.url).pathname;
      if (!Schema.is(Fault)(fault)) return new Response(null, { status: 400 });
      kv.put("fixture:fault", fault);
      return new Response(null);
    }
    const fault = kv.get("fixture:fault");
    if (fault === "/unavailable") return new Response(null, { status: 503 });
    if (fault === "/reject-switch" && request.method === "POST")
      return new Response(null, { status: 502 });
    const response = super.fetch(request);
    if (fault !== "/lose-reply" || request.method !== "POST") return response;
    return Promise.resolve(response).then((result) =>
      result.ok ? new Response(null, { status: 502 }) : result,
    );
  }
}

export class TrustedHost extends Host {
  override fetch(request: Request) {
    if (new URL(request.url).pathname !== "/_corrupt-applied")
      return super.fetch(request);
    const { kv } = this.ctx.storage;
    const target = Schema.decodeUnknownOption(Target)(kv.get("applied"));
    if (Option.isNone(target))
      return Promise.resolve(new Response(null, { status: 409 }));
    kv.put(
      "applied",
      Target.make({
        ...target.value,
        generation: Generation.make(target.value.generation + 1),
      }),
    );
    return Promise.resolve(new Response(null));
  }
}
