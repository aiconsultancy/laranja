import { TrialProvider as Provider } from "./provider.ts";

export { TrustedHost } from "./trusted.ts";

// Test entry point only. Commit the real switch, then withhold the reply.
export class TrialProvider extends Provider {
  override fetch(request: Request) {
    const response = super.fetch(request);
    if (request.method !== "POST") return response;
    return Promise.resolve(response).then((result) =>
      result.ok ? new Response(null, { status: 502 }) : result,
    );
  }
}
