import gateway from "../../src/hosts/gateway.ts";

// Exercise the gateway's real Access verification for both modules. Model a
// bad update by changing the protected identity audience only on the candidate.
declare const BROKEN_IDENTITY: boolean;

export default {
  fetch(request: Request, env: Parameters<typeof gateway.fetch>[1]) {
    const path = new URL(request.url).pathname;
    if (path === "/") return new Response("synthetic public site");
    if (BROKEN_IDENTITY && path === "/p/identity") {
      return gateway.fetch(request, {
        ...env,
        ACCESS_POLICY: env.ACCESS_POLICY.replace(
          "a".repeat(64),
          "b".repeat(64),
        ),
      });
    }
    return gateway.fetch(request, env);
  },
};
