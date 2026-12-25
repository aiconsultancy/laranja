import { expect, test } from "bun:test";

import { environmentView } from "./environment-client-fixture.ts";
import { fixture, owner, policy, worker } from "./site-fixture.ts";

const env = () => ({
  ...fixture().env,
  ACCESS_POLICY: JSON.stringify({
    ...policy,
    changeScope: { organizationId: "studio", projectId: "welcome" },
  }),
  ENVIRONMENT_SCOPE: environmentView.scope,
});

test("a missing environment binding cannot silently enable pilot writes or serve a stale release", async () => {
  const bindings = env();
  const submit = new Request("https://example.com/_release", {
    method: "POST",
    body: JSON.stringify({ action: "rollback", generation: 0 }),
    headers: {
      "X-Laranja-Command": "1",
      "Cf-Access-Jwt-Assertion": owner,
      "content-length": "36",
    },
  });
  expect((await worker.fetch(submit, bindings)).status).toBe(503);
  expect(
    (await worker.fetch(new Request("https://example.com/"), bindings)).status,
  ).toBe(503);
});
