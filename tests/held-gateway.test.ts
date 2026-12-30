import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import { environmentPage } from "../src/hosts/dashboard.ts";
import {
  EnvironmentRead,
  HeldGateway,
} from "../src/hosts/environment-contract.ts";
import { operations } from "../src/hosts/project-operations.ts";
import { approval, environmentView } from "./environment-client-fixture.ts";
import { heldGateway } from "./held-gateway-fixture.ts";

test("the held environment read is a separate, scoped history with no release commands", () => {
  const read = Schema.decodeUnknownOption(EnvironmentRead, {
    onExcessProperty: "error",
  });
  const wire = Schema.fromJsonString(HeldGateway);
  const bytes = Schema.encodeSync(wire)(heldGateway);
  expect(Schema.decodeSync(wire)(bytes)).toEqual(heldGateway);
  expect(read(heldGateway)._tag).toBe("Some");
  const { installed, promoted, restored } = heldGateway.gateway;
  for (const patch of [
    { scope: "studio/welcome/preview" },
    { actions: [approval] },
    { next: "resume" },
    { writes: "open" },
    { incidentEvidence: "invalid" },
    { recordedAt: 0 },
    { generation: 0 },
    { health: "healthy" },
    {
      gateway: {
        installed,
        promoted,
        restored: { ...restored, version: promoted.version },
      },
    },
    {
      gateway: {
        installed,
        promoted,
        restored: { ...restored, generation: 1 },
      },
    },
    {
      gateway: {
        installed,
        promoted,
        restored: { ...restored, deployment: installed.deployment },
      },
    },
    {
      gateway: {
        installed,
        promoted: { ...promoted, version: installed.version },
        restored,
      },
    },
    environmentView,
  ])
    expect(read({ ...heldGateway, ...patch })._tag).toBe("None");
});

test("ordinary get_environment discovery preserves its pre-recovery bytes", () => {
  const descriptor = operations.find(
    ({ name }) => name === "get_environment",
  )?.tool;
  const wire = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
  // Complete compact descriptor at dce5b2ff, including annotations and schemas.
  expect(sha(wire(descriptor))).toBe(
    "85f6fe2ddda5a52a011e4bcc93bf73a18b10959476512aabe4cca2b9812f528b",
  );
});

test.each(["ordinary", "recovery", "mixed", "post", "failure response"])(
  "the dashboard refuses a mismatched environment read before rendering (%s)",
  (fault) =>
    Effect.gen(function* () {
      const origin = "https://example.org";
      const post = fault === "post";
      const body = new URLSearchParams({
        command: yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )(approval),
      }).toString();
      const request = new Request(
        origin + "/p/environment",
        post
          ? {
              method: "POST",
              headers: {
                Origin: origin,
                "Sec-Fetch-Site": "same-origin",
                "Content-Type": "application/x-www-form-urlencoded",
                "Content-Length": String(body.length),
              },
              body,
            }
          : {},
      );
      let closed = false;
      let writes = 0;
      const reply = yield* environmentPage(request, {
        ...(fault === "ordinary"
          ? {}
          : {
              recovery: true,
              closeRecovery() {
                closed = true;
              },
            }),
        get: () =>
          fault === "failure response"
            ? Effect.fail(new Response(heldGateway.incidentEvidence))
            : Effect.succeed(
                fault === "ordinary"
                  ? heldGateway
                  : fault === "mixed"
                    ? { ...heldGateway, health: "healthy" }
                    : environmentView,
              ),
        act: () =>
          Effect.sync(() => {
            writes++;
            return environmentView;
          }),
      });
      expect(writes).toBe(0);
      expect(reply.status).toBe(post ? 405 : 503);
      expect(closed).toBe(fault !== "ordinary");
      const html = yield* Effect.promise(() => reply.text());
      expect(html).not.toContain("<form");
      expect(html).not.toContain("Healthy");
      expect(html).not.toContain(heldGateway.incidentEvidence);
    }).pipe(Effect.runPromise),
);
