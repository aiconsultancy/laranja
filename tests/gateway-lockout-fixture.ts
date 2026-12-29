import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Cause,
  ConfigProvider,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Schema,
} from "effect";
import { FetchHttpClient } from "effect/http";

import { publish, sha } from "../src/hosts/build.ts";
import { gatewayVersionBinding } from "../src/hosts/gateway-version.ts";
import { image } from "../src/hosts/platform-receipts.ts";
import { Deployment, Update, selfUpdate } from "../src/hosts/self-update.ts";

const account = "a".repeat(32);
const worker = "b".repeat(32);
const name = "laranja-lockout";
const bucket = "synthetic-store";
const recoveryToken = "synthetic-recovery-operator";
const provider = `https://api.cloudflare.com/client/v4/accounts/${account}/workers`;
const installation = `${provider}/workers/${worker}`;
export const deploymentsUrl = `${provider}/scripts/${name}/deployments`;

const priorVersion = "11111111-1111-4111-8111-111111111111";
const candidateVersion = "22222222-2222-4222-8222-222222222222";
const priorDeployment = "33333333-3333-4333-8333-333333333333";
const originalPromotion = "44444444-4444-4444-8444-444444444444";
const recoveryDeployment = "55555555-5555-4555-8555-555555555555";
const recoveryModule =
  'export default { fetch: () => new Response("retained") };';
const candidateModule =
  'export default { fetch: () => new Response("promoted") };';
const fingerprint = sha("synthetic build inputs");
export function gatewayPair(recoveryModule: string, candidateModule: string) {
  const moduleDigest = sha(candidateModule);
  const head = "d".repeat(40);
  const traffic = (
    version: string,
  ): readonly { version_id: string; percentage: number }[] => [
    { version_id: version, percentage: 100 },
  ];
  const previous = { id: priorDeployment, versions: traffic(priorVersion) };
  // Retained at installation, independently of any later history listing.
  const installationReceipt = {
    kind: "FreshGatewayInstallation",
    scope: "studio/welcome/production",
    account,
    worker,
    name,
    bucket,
    deployment: structuredClone(previous),
    digest: sha(recoveryModule),
  };
  const plan = Schema.decodeUnknownSync(Update)({
    account,
    worker,
    name,
    bucket,
    previous,
    recoveryDigest: sha(recoveryModule),
    next: candidateVersion,
    manifest: {
      image,
      head,
      arch: "arm64",
      os: "linux",
      fingerprint,
      moduleDigest,
      cliDigest: sha("synthetic CLI"),
    },
    lease: {
      account,
      head,
      fingerprint,
      digest: moduleDigest,
      branch: "main",
      phase: "ready",
      nonce: "e".repeat(32),
      zone: "example.test",
      expires: 1,
      resources: {
        domain: "domain",
        token: "token",
        application: "application",
      },
    },
  });
  const planBytes = Buffer.from(JSON.stringify(plan));
  const approval = sha(planBytes);
  const promoteMessage = { "workers/message": `Laranja promote ${approval}` };
  const rollbackMessage = { "workers/message": `Laranja rollback ${approval}` };
  const promoted = {
    id: originalPromotion,
    versions: traffic(candidateVersion),
    annotations: promoteMessage,
  };
  const rollback = {
    id: recoveryDeployment,
    versions: traffic(priorVersion),
    annotations: rollbackMessage,
  };
  const promotionHistory = [promoted, previous];
  const rollbackHistory = [rollback, ...promotionHistory];
  const expectedReceipt = {
    approval,
    deployment: recoveryDeployment,
    version: priorVersion,
    action: "rolled-back",
  };
  const expectedMutation = {
    strategy: "percentage",
    versions: rollback.versions,
    annotations: rollbackMessage,
  };
  const bundle = (id: string, source: string) => ({
    id,
    usage_model: "standard",
    main_module: "gateway.mjs",
    compatibility_date: "2026-01-01",
    compatibility_flags: ["nodejs_compat"],
    modules: [
      {
        name: "gateway.mjs",
        content_type: "application/javascript+module",
        content_base64: Buffer.from(source).toString("base64"),
      },
    ],
    bindings: [
      { name: "STORE", type: "r2_bucket", bucket_name: bucket },
      { name: "ACCESS_POLICY", type: "secret_text" },
      { name: gatewayVersionBinding, type: "version_metadata" },
      {
        name: "ENVIRONMENTS",
        type: "durable_object_namespace",
        class_name: "TrustedHost",
        script_name: "synthetic-coordinator",
      },
      {
        name: "ENVIRONMENT_SCOPE",
        type: "plain_text",
        text: "studio/welcome/production",
      },
    ],
  });
  const retained = {
    version: plan.previous.versions[0].version_id,
    digest: plan.recoveryDigest,
    bundle: bundle(priorVersion, recoveryModule),
  };
  const candidate = {
    version: plan.next,
    digest: plan.manifest.moduleDigest,
    bundle: bundle(candidateVersion, candidateModule),
  };
  function approve(directory: string, trailingWhitespace = "") {
    const file = join(directory, approval + ".json");
    publish(file, Buffer.concat([planBytes, Buffer.from(trailingWhitespace)]));
    return file;
  }

  return {
    installationReceipt,
    promotionHistory,
    rollbackHistory,
    expectedReceipt,
    expectedMutation,
    retained,
    candidate,
    approve,
  };
}

export const standardPair = gatewayPair(recoveryModule, candidateModule);
export const {
  promotionHistory,
  rollbackHistory,
  expectedReceipt,
  expectedMutation,
  retained,
  candidate,
  approve,
} = standardPair;
export const changedBundle = gatewayPair("export default {};", candidateModule)
  .retained.bundle;

export const operatorDirectory = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "laranja-lockout-"))),
  (directory) => Effect.sync(() => rmSync(directory, { recursive: true })),
);

const config = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_API_TOKEN: recoveryToken,
    LARANJA_WORKER_ID: worker,
  }),
);
const success = (result: unknown) => Response.json({ success: true, result });
const switchInput = Schema.decodeUnknownOption(
  Schema.Struct({
    strategy: Schema.Literal("percentage"),
    versions: Deployment.fields.versions,
    annotations: Schema.Struct({ "workers/message": Schema.String }),
  }),
);

export type Checkpoint = (
  body: unknown,
  signal: AbortSignal,
) => Promise<(activeDeployment: string | undefined) => boolean>;

export function gatewayProvider({
  initialHistory = promotionHistory,
  retainedBundle = retained.bundle,
  promotedBundle = candidate.bundle,
  beforeCommit,
  afterCommit,
}: {
  readonly initialHistory?: readonly (typeof promotionHistory)[number][];
  readonly retainedBundle?: typeof retained.bundle;
  readonly promotedBundle?: typeof candidate.bundle;
  readonly beforeCommit?: Checkpoint;
  readonly afterCommit?: (signal: AbortSignal) => Promise<Response>;
} = {}) {
  let deployments = initialHistory;
  let readback: unknown;
  const requests: { url: string; method: string }[] = [];
  const mutations: unknown[] = [];
  const unexpected: string[] = [];
  const transport = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      const request = new Request(url, init);
      requests.push({ url: request.url, method: request.method });
      if (
        request.headers.get("Authorization") === `Bearer ${recoveryToken}` &&
        !request.headers.has("Cookie") &&
        !request.headers.has("CF-Access-Client-Id") &&
        !request.headers.has("CF-Access-Client-Secret")
      ) {
        if (request.method === "GET") {
          switch (request.url) {
            case installation:
              return success({
                id: worker,
                name,
                subdomain: { enabled: false, previews_enabled: false },
              });
            case deploymentsUrl:
              readback = structuredClone({ deployments });
              return success({ deployments });
            case `${installation}/versions/${priorVersion}?include=modules`:
              return success(retainedBundle);
            case `${installation}/versions/${candidateVersion}?include=modules`:
              return success(promotedBundle);
          }
        }
        if (request.url === deploymentsUrl && request.method === "POST") {
          const body: unknown = await request.json();
          if (beforeCommit) {
            const permit = await beforeCommit(body, request.signal);
            if (permit(deployments[0]?.id) !== true)
              return new Response(null, { status: 403 });
          }
          // The checkpoint may finish after the CLI has stopped waiting.
          if (request.signal.aborted)
            return new Response(null, { status: 409 });
          mutations.push(body);
          const parsed = switchInput(body);
          if (parsed._tag === "None")
            return new Response(null, { status: 400 });
          const deployment = { ...parsed.value, id: recoveryDeployment };
          deployments = [deployment, ...deployments];
          return afterCommit
            ? afterCommit(request.signal)
            : success(deployment);
        }
      }
      unexpected.push(`${request.method} ${request.url}`);
      return new Response(null, { status: 501 });
    },
    { preconnect: (url: string | URL) => unexpected.push(`PRECONNECT ${url}`) },
  );
  return {
    requests,
    mutations,
    unexpected,
    lastDeploymentRead: () => structuredClone(readback),
    activeHistory: () => structuredClone(deployments),
    activeVersion: () => deployments[0]?.versions[0]?.version_id,
    activeBundle: () => {
      const current = deployments[0]?.versions;
      if (current?.length !== 1 || current[0]?.percentage !== 100)
        return undefined;
      const active = current[0].version_id;
      if (active === retainedBundle.id) return retainedBundle;
      if (active === promotedBundle.id) return promotedBundle;
      return undefined;
    },
    run: (
      command: "rollback-self" | "reconcile-rollback-self" | "promote-self",
      directory: string,
      promotedDeploymentId = originalPromotion,
      planApproval = expectedReceipt.approval,
    ) =>
      selfUpdate(
        command === "promote-self"
          ? [command, directory, planApproval]
          : [command, directory, planApproval, promotedDeploymentId],
      ).pipe(
        Effect.provide(config),
        Effect.provideService(FetchHttpClient.Fetch, transport),
      ),
  };
}

// Wait for the provider to commit before interrupting the CLI. Its HTTP
// request never gets a reply, and the provider retains the new deployment.
export const lostRollbackReply = Effect.gen(function* () {
  const committed = yield* Deferred.make<AbortSignal>();
  const afterCommit = (signal: AbortSignal) =>
    new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
      Deferred.doneUnsafe(committed, Effect.succeed(signal));
    });
  const interrupt = Effect.fnUntraced(function* (
    rollback: ReturnType<ReturnType<typeof gatewayProvider>["run"]>,
  ) {
    const attempt = yield* Effect.forkChild(rollback);
    const signal = yield* Effect.raceFirst(
      Deferred.await(committed),
      Fiber.join(attempt).pipe(
        Effect.andThen(Effect.die("rollback returned before disconnection")),
      ),
    );
    yield* Fiber.interrupt(attempt);
    const exit = yield* Fiber.await(attempt);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(
      true,
    );
    expect(signal.aborted).toBe(true);
  });
  return { afterCommit, interrupt };
});
