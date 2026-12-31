import { expect } from "bun:test";

import {
  Clock,
  DateTime,
  Effect,
  Exit,
  Fiber,
  Latch,
  Option,
  Schema,
} from "effect";
import { Response as WorkerdResponse } from "miniflare";

import { environmentPage } from "../../src/hosts/dashboard.ts";
import { Timestamp } from "../../src/hosts/diagnostic-time.ts";
import {
  heldBody,
  type EnvironmentBindings,
} from "../../src/hosts/environment-binding.ts";
import {
  operatorCheckpoint,
  operatorGuard,
  recoveryWindow,
  recoveryWindowMs,
  type RecoveryWindow,
  type OperatorClock,
} from "../../src/hosts/environment-clock.ts";
import {
  HeldGateway,
  recoveryReader,
  recoveryRefusal,
} from "../../src/hosts/environment-contract.ts";
import { gatewayHandler } from "../../src/hosts/gateway.ts";
import { heldEnvironmentCommand } from "../../src/hosts/project-cli.ts";
import {
  operations,
  environmentTool,
} from "../../src/hosts/project-operations.ts";
import { PlanError } from "../../src/preview-plan/index.ts";
import { environmentSite } from "../../tests/environment-client-fixture.ts";
import { authorize, sign } from "../../tests/site-fixture.ts";
import { observationWindowMs } from "./authority.ts";
import { Target } from "./delivery.ts";
import { RecoveryQuery, RecoveryStatus } from "./hold-contract.ts";
import { type Confirmation, freshConfirmation } from "./hold-reconcile.ts";
import { grant, type Rules } from "./permissions.ts";
import { coordinatorRequest, type CoordinatorRuntime } from "./runtime.ts";

const strict = { onExcessProperty: "error" } as const;
const assertion = "Cf-Access-Jwt-Assertion";
const sameTarget = Schema.toEquivalence(Target);
const project = Schema.decodeUnknownEffect(HeldGateway, strict);
const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const wireStatus = Schema.fromJsonString(RecoveryStatus);
// Fetch text() silently removes the BOM. Keep it visible to exact comparisons.
const wireText = Effect.fnUntraced(function* (response: Response) {
  const bytes = yield* Effect.tryPromise({
    try: () => response.arrayBuffer(),
    catch: unavailable,
  });
  return yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: unavailable,
  });
});
const unavailable = () =>
  new Response(null, { status: 409, headers: { "Cache-Control": "no-store" } });

// Local operator's read-only binding. Pin a single incident and target
// independently of the visitor. The isolated coordinator checks the signed
// caller and the actual held journal on every query.
const read = Effect.fnUntraced(function* (
  forward: CoordinatorRuntime["request"],
  query: typeof RecoveryQuery.Type,
  scope: string,
  request: Request,
  {
    current,
    pin,
    token,
    window,
  }: {
    current: () => boolean;
    window: RecoveryWindow;
    pin: typeof HeldGateway.Type | undefined;
    token: string;
  },
) {
  if (request.headers.get(assertion) !== token)
    return new Response(null, { status: 403 });
  if (
    request.method !== "POST" ||
    request.redirect !== "manual" ||
    request.url !== "https://coordinator.invalid/_environment" ||
    request.headers.has("X-Laranja-Epoch") ||
    scope !== query.target.scope
  )
    return unavailable();
  const data = new Uint8Array(
    yield* Effect.promise(() => request.arrayBuffer()),
  );
  if (data.length !== 2 || data[0] !== 123 || data[1] !== 125)
    return unavailable();
  const body = yield* Schema.encodeEffect(Schema.fromJsonString(RecoveryQuery))(
    query,
  );
  if (!current() || request.signal.aborted) return unavailable();
  const response = yield* forward(
    query.target.scope,
    new Request("https://coordinator.test/_recovery-status", {
      method: "POST",
      body,
      redirect: "manual",
      headers: { [assertion]: token },
      signal: request.signal,
    }),
  );
  const raw = yield* heldBody(response, window);
  const saved = yield* Schema.decodeEffect(wireStatus)(raw, strict);
  if ((yield* Schema.encodeEffect(wireStatus)(saved)) !== raw)
    return unavailable();
  const { target, incidentEvidence, gateway, recordedAt, writes, next } = saved;
  if (
    !sameTarget(target, query.target) ||
    query.incidentEvidence !== incidentEvidence ||
    request.signal.aborted
  )
    return unavailable();
  const view = yield* project({
    scope,
    operation: target.operation,
    generation: target.generation,
    current: target.plan.release,
    planId: target.plan.id,
    evidence: target.plan.evidence,
    incidentEvidence,
    gateway,
    recordedAt,
    writes,
    next,
    actions: [],
  });
  if (!pin || !Schema.toEquivalence(HeldGateway)(view, pin))
    return unavailable();
  const result = Response.json(view, {
    headers: { "Cache-Control": "no-store" },
  });
  return current() && !request.signal.aborted ? result : unavailable();
});

// One operator session survives coordinator restarts. A new assertion
// requires independent reconciliation, even for the same operator.
export const operatorSession = Effect.fnUntraced(function* (
  lifetimeSeconds: 5 | 60,
) {
  const iat = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const exp = iat + lifetimeSeconds;
  const token = yield* Effect.promise(() => sign("owner", { iat, exp }));
  return Object.freeze({ token, exp });
});

type Controls = {
  readonly session: Effect.Success<ReturnType<typeof operatorSession>>;
  readonly confirmation: typeof Confirmation.Type;
  readonly rules: typeof Rules.Type;
};
const cliRead = Effect.fnUntraced(function* (
  projectRead: Effect.Effect<Response>,
  {
    current,
    refuse,
    window,
  }: { current: () => boolean; refuse: () => void; window: RecoveryWindow },
  expected: typeof HeldGateway.Type | undefined,
  beforeOutput?: () => void,
) {
  let received = false;
  let injected = false;
  const lines: string[] = [];
  // The local gateway fixture fixes the origin. Supply the original
  // signed identity only to its in-process project reader.
  const read = Effect.gen(function* () {
    const response = yield* projectRead;
    if (response.status !== 200)
      return yield* PlanError.make({
        phase: response.status === 409 ? "conflict" : "release",
      });
    received = true;
    return yield* Effect.promise<unknown>(() => response.json());
  });
  const result = yield* Effect.result(
    heldEnvironmentCommand(["environment", "get", "--json"], {
      [recoveryReader]: true,
      window,
      expected,
      read,
      refuse,
      current: () => {
        if (received && beforeOutput) {
          beforeOutput();
          injected = true;
        }
        return current();
      },
      write: (line) => {
        lines.push(line);
      },
    }),
  );
  expect(injected).toBe(beforeOutput !== undefined);
  if (result._tag === "Failure") {
    expect(lines).toHaveLength(0);
    expect(result.failure.phase).toBe("conflict");
    expect(result.failure.guidance).toBe(recoveryRefusal);
    return;
  }
  expect(beforeOutput).toBeUndefined();
  expect(lines).toHaveLength(1);
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(HeldGateway))(
    lines[0],
    strict,
  );
});

// Independent test cases start at the same owner checkpoint, before
// observation or probe. Never reset a clock to recover from a refusal.
const failures = [
  "assertion",
  "foreign",
  "empty",
  "malformed",
  "bom",
  "namespace",
  "epoch",
  "marker",
  "handoff",
  "withdrawn",
  "dispatch",
  "transport",
  "interrupt-headers",
  "late-headers",
  "interrupt-dashboard",
  "interrupt-mcp",
  "interrupt",
  "events",
  "cancel",
  "rpc",
  "drift",
  "page-drift",
] as const;
export function beginComparison(clock: OperatorClock) {
  expect(recoveryWindowMs).toBe(observationWindowMs);
  const start = operatorCheckpoint(clock);
  const trace = () => {
    let paused = 0n;
    let wall: number | undefined;
    const source = {
      clock: {
        currentTimeMillisUnsafe: () => wall ?? clock.currentTimeMillisUnsafe(),
        monotonicTimeNanosUnsafe: () =>
          clock.monotonicTimeNanosUnsafe() + paused,
      },
      checkpoint: start,
    };
    return {
      source,
      suspend: () => {
        paused += 30_001_000_000n;
      },
      setWall: (time: number) => {
        wall = time;
      },
    };
  };
  return {
    ownerAfter: start.wall,
    early: trace(),
    pending: (["mcp", "dashboard", "cli"] as const).map((client) => ({
      client,
      ...trace(),
    })),
    rejected: failures.map((failure) => ({
      failure,
      ...trace(),
    })),
    positive: trace(),
    short: trace(),
    replacement: trace(),
    inconsistent: trace(),
    withdrawal: trace(),
    late: trace(),
  };
}

export function clientWindow(
  controls: Controls,
  {
    clock,
    checkpoint,
  }: {
    clock: OperatorClock;
    checkpoint: ReturnType<typeof operatorCheckpoint>;
  },
) {
  const { confirmation } = controls;
  const { dispatch } = confirmation;
  const { decision } = dispatch;
  const { order } = decision.hold;
  const { target, incidentEvidence } = order;
  const expires = Math.min(
    controls.session.exp * 1000,
    order.expires,
    dispatch.expires,
    decision.authority.expires,
    dispatch.authority.expires,
    ...controls.rules.expiries
      .filter(
        ({ principal }) =>
          principal === order.operator || principal === decision.approver,
      )
      .map(({ expires }) => expires),
  );
  const window = recoveryWindow(
    clock,
    checkpoint,
    Timestamp.make(expires),
    (now) =>
      freshConfirmation(confirmation, now) &&
      !!grant(controls.rules, order.operator, "GatewayRecovery", target, now) &&
      !!grant(
        controls.rules,
        decision.approver,
        "GatewayRecovery",
        target,
        now,
      ),
  );
  const active = (sessionExpiry = expires) => {
    // Expiring one caller must not invalidate the operator's evidence.
    let session = true;
    const eligible = window.active((now) => {
      session &&= now < sessionExpiry;
      return true;
    });
    return eligible && session;
  };
  return {
    target,
    incidentEvidence,
    active,
    window,
    refuse: window.close,
    session: controls.session,
  };
}

type Expected = typeof RecoveryStatus.Type | "mcp" | "dashboard" | "cli";
type Fault<E> =
  | "withdraw"
  | (typeof failures)[number]
  | (() => void)
  | { replace: (onRefusal: Effect.Effect<void>) => Effect.Effect<void, E> };

// Retain the namespace, actor, policy and projected receipt as one binding.
// Only the coordinator behind this original namespace can restart.
export const bindClients = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  {
    target,
    incidentEvidence,
    active,
    refuse,
    window,
    session,
  }: ReturnType<typeof clientWindow>,
  expected?: Expected,
) {
  if (!incidentEvidence || !active())
    return yield* PlanError.make({ phase: "grant" });
  const { token, exp } = session;
  const handoff = (response: Response) =>
    current() ? response : unavailable();
  const query = RecoveryQuery.make({
    action: "ReadGatewayRecovery",
    target,
    incidentEvidence,
  });
  const pin =
    typeof expected !== "object"
      ? undefined
      : yield* project({
          scope: target.scope,
          operation: target.operation,
          generation: target.generation,
          current: target.plan.release,
          planId: target.plan.id,
          evidence: target.plan.evidence,
          incidentEvidence,
          gateway: expected.gateway,
          recordedAt: expected.recordedAt,
          writes: "held",
          next: "independent-review",
          actions: [],
        });
  const { bindings } = environmentSite();
  let authorized: Effect.Effect<void> = Effect.void;
  const handle = gatewayHandler(
    (...args) => authorize(...args).pipe(Effect.tap(() => authorized)),
    () => Effect.die("unexpected source"),
  );
  Object.assign(bindings, { [recoveryReader]: window });
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const statuses: number[] = [];
  // One serial request at a time. Join the Promise-only namespace even
  // when gateway cancellation has already signalled its request.
  let pending: Promise<void> = Promise.resolve();
  let cleanup: (signal: AbortSignal) => Effect.Effect<void> = () => Effect.void;
  let pinned = true;
  let substitute: Response | undefined;
  let send = host.request;
  const forward: CoordinatorRuntime["request"] = (scope, request) =>
    send(scope, request, {
      close: window.close,
      active: window.active,
      observeAbort: window.observeAbort,
      current: sameBinding,
    }).pipe(
      // Join the Workerd fetch. Its bounded stream reader handles interruption.
      Effect.uninterruptible,
      Effect.map((response) => {
        pinned &&= request.headers.get(assertion) === session.token;
        statuses.push(response.status);
        return substitute ?? response;
      }),
    );
  bindings.ENVIRONMENTS = {
    getByName: (scope) => ({
      fetch: (request) => {
        const reply = run(
          read(forward, query, scope, request, {
            current,
            pin,
            token,
            window,
          }).pipe(
            Effect.orElseSucceed(unavailable),
            Effect.onExit((exit) =>
              !Exit.isSuccess(exit) || exit.value.status !== 200
                ? Effect.sync(refuse)
                : Effect.void,
            ),
            Effect.ensuring(cleanup(request.signal)),
          ),
          { signal: request.signal },
        );
        pending = reply.then(() => undefined, refuse);
        return reply;
      },
    }),
  };
  // Only this frozen copy reaches the gateway, including after asynchronous
  // authorization. A changed live binding can close the window but can
  // never redirect the operator's signed assertion.
  const namespace = Object.freeze(bindings.ENVIRONMENTS);
  const dispatch = Object.freeze({ ...bindings });
  const policy = dispatch.ACCESS_POLICY;
  const bound: EnvironmentBindings = bindings;
  const call = Effect.fnUntraced(function* (
    path: "/p/project" | "/p/environment" | "/p/mcp",
    body: unknown,
    credential: string,
    marker = true,
  ) {
    if (!current()) return new Response(null, { status: 503 });
    const headers = new Headers({
      "Content-Type": "application/json",
      [assertion]: credential,
    });
    if (marker) headers.set("X-Laranja-Command", "1");
    const encoded = body === undefined ? undefined : yield* json(body);
    if (encoded)
      headers.set("Content-Length", String(Buffer.byteLength(encoded)));
    const request = new Request(
      "https://example.com" + path,
      encoded ? { method: "POST", headers, body: encoded } : { headers },
    );
    return yield* handle(request, dispatch).pipe(
      Effect.ensuring(Effect.promise(() => pending)),
      operatorGuard(refuse),
    );
  }, Effect.orElseSucceed(unavailable));
  function sameBinding() {
    const matches =
      bound[recoveryReader] === window &&
      bound.ENVIRONMENTS === namespace &&
      bound.ENVIRONMENT_SCOPE === target.scope &&
      bound.ENVIRONMENT_EPOCH === undefined &&
      bound.ACCESS_POLICY === policy;
    if (!matches) refuse();
    return matches;
  }
  function current() {
    return sameBinding() && active();
  }
  const command = { name: "get_environment", arguments: {} };
  const queryTool = {
    id: 1,
    jsonrpc: "2.0",
    method: "tools/call",
    params: command,
  };
  const op = operations.find(({ name }) => name === "get_environment");
  if (!op) return yield* Effect.die("Missing environment operation");
  const tool = environmentTool(op.tool, true);
  const discovery = { id: 2, jsonrpc: "2.0", method: "tools/list" };
  const catalogue = yield* json({
    jsonrpc: "2.0",
    id: discovery.id,
    result: { tools: [tool] },
  });
  const encoded = pin && (yield* json(pin));
  // Render the pinned record independently of the gateway response.
  const dashboard =
    pin &&
    (yield* environmentPage(new Request("https://example.com/p/environment"), {
      recovery: true,
      get: () => Effect.succeed(pin),
      act: () => Effect.die("unexpected recovery action"),
    }).pipe(
      Effect.flatMap(wireText),
      Effect.orElseSucceed(() => null),
    ));
  // The trusted local gateway emits compact, deterministic JSON. Compare
  // both MCP representations, schema and request ID before any handoff.
  const snapshot =
    pin &&
    (yield* json({
      jsonrpc: "2.0",
      id: queryTool.id,
      result: {
        content: [{ type: "text", text: encoded }],
        structuredContent: pin,
      },
    }));
  const corruptReply = Effect.fnUntraced(function* (
    response: Response,
    fault?: string,
  ) {
    if (
      response.status !== 200 ||
      !pin ||
      (fault !== "rpc" && fault !== "drift")
    )
      return response;
    const original = yield* Effect.promise(() => response.text());
    return new Response(
      fault === "rpc"
        ? '{"jsonrpc":"2.0","id":1,"result":{}}'
        : original.replace(pin.incidentEvidence, pin.evidence),
      { headers: response.headers },
    );
  });
  // A failure before the adapter runs must close the same window as a
  // coordinator refusal. The operator owns the binding through delivery.
  const post = Effect.fnUntraced(
    function* (
      path: "/p/project" | "/p/environment" | "/p/mcp",
      body?: unknown,
      fault?: "namespace" | "epoch" | "marker" | "rpc" | "drift" | "withdrawn",
    ) {
      if (!current()) return new Response(null, { status: 503 });
      // The local host rechecks binding loss before calling the gateway.
      if (fault === "namespace")
        Reflect.deleteProperty(bindings, "ENVIRONMENTS");
      if (fault === "epoch")
        Object.assign(bindings, { ENVIRONMENT_EPOCH: "writer" });
      const upstream = yield* call(path, body, token, fault !== "marker");
      const response = yield* corruptReply(upstream, fault);
      if (fault === "withdrawn") refuse();
      if (response.status !== 200 || !current()) {
        refuse();
        // Inspect safe refusals privately, never return a stale success.
        return pin && response.status === 200 ? unavailable() : response;
      }
      const page = path === "/p/environment";
      const expectedBody = {
        "/p/environment": dashboard,
        "/p/project": encoded,
        "/p/mcp": body === discovery ? catalogue : snapshot,
      }[path];
      const received = yield* wireText(response.clone()).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (
        response.redirected ||
        response.headers.get("cache-control") !== "no-store" ||
        response.headers.get("content-type")?.split(";")[0] !==
          (page ? "text/html" : "application/json") ||
        !expectedBody ||
        received !== expectedBody ||
        !current()
      ) {
        refuse();
        // Keep the pre-reconciliation RPC error private for inspection.
        return pin ? unavailable() : response;
      }
      return response;
    },
    (effect) => effect.pipe(Effect.onError(() => Effect.sync(refuse))),
  );
  const projectRead = post("/p/project", command);
  // Stall after the signed 200 and try to deliver retained replies once
  // the gateway has cancelled its request, while cleanup is still blocked.
  const interruptRead = Effect.fnUntraced(function* <E>(
    action: Effect.Effect<unknown, E>,
    queued: readonly Response[],
    phase: "interrupt-headers" | "late-headers" | "cleanup",
  ) {
    const beforeHeaders = phase !== "cleanup";
    const waiting = yield* Latch.make();
    const resume = yield* Latch.make();
    const aborted = yield* Latch.make();
    const watch = (signal: AbortSignal) => {
      signal.addEventListener(
        "abort",
        () => {
          aborted.openUnsafe();
        },
        { once: true },
      );
      waiting.openUnsafe();
    };
    const pendingHeaders = Promise.withResolvers<WorkerdResponse>();
    if (beforeHeaders)
      send = coordinatorRequest(
        Effect.succeed((_scope, _url, { signal }) => {
          watch(signal);
          return pendingHeaders.promise;
        }),
      );
    else
      cleanup = (signal) =>
        Effect.sync(() => watch(signal)).pipe(Effect.andThen(resume.await));
    const reader = yield* action.pipe(
      Effect.ensuring(waiting.open),
      Effect.forkChild,
    );
    yield* waiting.await;
    const stopping = yield* Fiber.interrupt(reader).pipe(Effect.forkChild);
    const cancelled = yield* aborted.await.pipe(
      Effect.timeoutOption("1 second"),
    );
    const attempts = queued.map((reply) => handoff(reply).status);
    const joining = reader.pollUnsafe() === undefined;
    if (phase === "late-headers") {
      const cancelling = yield* Latch.make();
      const finish = Promise.withResolvers<void>();
      let closed = false;
      const body = new ReadableStream<Uint8Array>(
        {
          cancel() {
            closed = !window.active();
            cancelling.openUnsafe();
            return finish.promise;
          },
        },
        { highWaterMark: 0 },
      );
      pendingHeaders.resolve(
        new WorkerdResponse(body, {
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
          },
        }),
      );
      const seen = yield* cancelling.await.pipe(
        Effect.timeoutOption("1 second"),
      );
      const blocked = reader.pollUnsafe() === undefined;
      finish.resolve();
      expect(Option.isSome(seen)).toBe(true);
      expect(closed).toBe(true);
      expect(blocked).toBe(true);
    } else if (beforeHeaders)
      pendingHeaders.reject(new Error("cancelled before headers"));
    else yield* resume.open;
    yield* Fiber.join(stopping);
    expect(statuses).toEqual(
      beforeHeaders ? [200, 200, 200] : [200, 200, 200, 200],
    );
    expect(Option.isSome(cancelled)).toBe(true);
    expect(joining).toBe(true);
    return attempts;
  });
  const compare = Effect.fnUntraced(function* <E = never>(
    handoffFault?: Fault<E>,
  ) {
    if (!current()) return yield* PlanError.make({ phase: "grant" });
    statuses.length = 0;
    if (!pin) {
      if (expected === "cli")
        expect(
          yield* cliRead(projectRead, { current, refuse, window }, pin),
        ).toBeUndefined();
      else if (expected === "dashboard") {
        const page = yield* post("/p/environment");
        expect(page.status).toBe(409);
        expect(yield* Effect.promise(() => page.text())).not.toContain(
          incidentEvidence,
        );
      } else {
        const reply = yield* post("/p/mcp", queryTool);
        expect(
          yield* Effect.promise<unknown>(() => reply.json()),
        ).toMatchObject({
          error: {
            code: -32009,
            message: "Stop and reconcile independently. Keep writes held.",
          },
        });
      }
      expect(statuses).toEqual([409]);
      expect(current()).toBe(false);
      return;
    }
    if (!handoffFault) {
      const advertised = handoff(yield* post("/p/mcp", discovery));
      expect(advertised.status).toBe(200);
      expect(tool.inputSchema).toMatchObject({ type: "object" });
      expect(tool.outputSchema).toMatchObject({ type: "object" });
      expect(yield* Effect.promise<unknown>(() => advertised.json())).toEqual({
        id: 2,
        jsonrpc: "2.0",
        result: { tools: [tool] },
      });
      const reply = yield* post("/p/mcp", queryTool);
      expect(handoff(reply).status).toBe(200);
      const page = handoff(yield* post("/p/environment"));
      const view = yield* cliRead(
        projectRead,
        { current, refuse, window },
        pin,
      );
      const html = yield* Effect.promise(() => page.text());
      expect(current()).toBe(true);
      if (!view) return yield* Effect.die("Missing operator CLI output");
      expect(page.status).toBe(200);
      expect(reply.status).toBe(200);
      expect(view).toEqual(pin);
      expect(statuses).toEqual([200, 200, 200]);
      expect(pinned).toBe(true);
      expect(snapshot).toBe(yield* Effect.promise(() => reply.text()));
      const recorded = DateTime.make(view.recordedAt).pipe(
        Option.getOrThrow,
        DateTime.formatIso,
      );
      for (const field of [
        "Writes on hold",
        "Application · Generation " + pin.generation + "</h2>",
        "independent operator",
        view.incidentEvidence,
        view.planId,
        view.current,
        view.evidence,
        view.operation,
        view.scope,
        '<time datetime="' + recorded + '">',
        recorded.slice(0, 19).replace("T", " ") + " UTC",
      ])
        expect(html).toContain(field);
      const { installed, promoted, restored } = view.gateway;
      const rows = html.split("<details>");
      for (const [label, item] of [
        ["Installed", installed],
        ["Promoted", promoted],
        ["Restored", restored],
      ] as const) {
        const row = rows
          .find((part) =>
            part.includes(label + " · Generation " + item.generation),
          )
          ?.split("</details>")[0];
        expect(row).toContain(item.version);
        expect(row).toContain(item.deployment);
      }
      for (const field of ["<form", "user:", "Healthy", "<script"])
        expect(html).not.toContain(field);
      return;
    }
    // Negative controls retain actual replies from all three endpoints
    // without repeating discovery or delivering any of the prepared reads.
    const queued = [
      yield* post("/p/environment"),
      yield* post("/p/mcp", queryTool),
      yield* projectRead,
    ] as const;
    expect(statuses).toEqual([200, 200, 200]);
    expect(pinned).toBe(true);
    for (const response of queued) expect(response.status).toBe(200);
    const withheld = () => {
      expect(current()).toBe(false);
      for (const response of queued) expect(handoff(response).status).toBe(409);
    };
    if (handoffFault === "dispatch" || handoffFault === "transport") {
      let forwarded = 0;
      const replace = Effect.sync(() => {
        bindings.ENVIRONMENTS = {
          getByName: () => ({
            fetch() {
              forwarded++;
              return Promise.resolve(unavailable());
            },
          }),
        };
      });
      if (handoffFault === "dispatch") authorized = replace;
      else
        // Withdraw the real binding after the namespace accepted the read.
        send = coordinatorRequest(
          replace.pipe(
            Effect.as(() => {
              forwarded++;
              return Promise.resolve(
                new WorkerdResponse(null, { status: 409 }),
              );
            }),
          ),
        );
      const response = yield* projectRead;
      expect(bindings.ENVIRONMENTS).not.toBe(namespace);
      bindings.ENVIRONMENTS = namespace;
      expect(forwarded).toBe(0);
      expect(statuses).toHaveLength(3);
      expect(response.status).toBe(409);
      withheld();
      return;
    }
    const headerFault =
      handoffFault === "interrupt-headers" || handoffFault === "late-headers";
    if (
      headerFault ||
      handoffFault === "interrupt" ||
      handoffFault === "interrupt-dashboard" ||
      handoffFault === "interrupt-mcp"
    ) {
      const action =
        handoffFault === "interrupt" || headerFault
          ? cliRead(projectRead, { current, refuse, window }, pin)
          : handoffFault === "interrupt-dashboard"
            ? post("/p/environment")
            : post("/p/mcp", queryTool);
      expect(
        yield* interruptRead(
          action,
          queued,
          headerFault ? handoffFault : "cleanup",
        ),
        handoffFault,
      ).toEqual([409, 409, 409]);
      withheld();
      return;
    }
    if (handoffFault === "events" || handoffFault === "cancel") {
      const blocked =
        handoffFault === "events"
          ? {
              name: "get_environment_events",
              arguments: { operation: pin.operation },
            }
          : {
              name: "act_environment",
              arguments: {
                action: "Cancel",
                operation: pin.operation,
                generation: pin.generation,
                planId: pin.planId,
              },
            };
      expect((yield* post("/p/project", blocked)).status).toBe(403);
      expect(statuses).toHaveLength(3);
      withheld();
      return;
    }
    if (
      handoffFault === "rpc" ||
      handoffFault === "drift" ||
      handoffFault === "page-drift"
    ) {
      const malformed =
        handoffFault === "page-drift"
          ? yield* post("/p/environment", undefined, "drift")
          : yield* post("/p/mcp", queryTool, handoffFault);
      expect(statuses).toEqual([200, 200, 200, 200]);
      expect(malformed.status).toBe(409);
      withheld();
      return;
    }
    if (handoffFault === "withdrawn") {
      const withheldPage = yield* post(
        "/p/environment",
        undefined,
        handoffFault,
      );
      expect(statuses).toEqual([200, 200, 200, 200]);
      expect(withheldPage.status).toBe(409);
      expect(withheldPage.body).toBeNull();
      withheld();
      return;
    }
    if (handoffFault === "handoff") {
      Reflect.deleteProperty(bindings, "ENVIRONMENTS");
      expect(handoff(queued[0]).status).toBe(409);
      bindings.ENVIRONMENTS = namespace;
      withheld();
      return;
    }
    if (
      handoffFault === "namespace" ||
      handoffFault === "epoch" ||
      handoffFault === "marker"
    ) {
      const before = statuses.length;
      const rejected = yield* post("/p/project", command, handoffFault);
      expect(rejected.status).toBe(handoffFault === "marker" ? 403 : 503);
      bindings.ENVIRONMENTS = namespace;
      Reflect.deleteProperty(bindings, "ENVIRONMENT_EPOCH");
      expect(statuses).toHaveLength(before);
      withheld();
      return;
    }
    if (handoffFault === "assertion" || handoffFault === "foreign") {
      const before = statuses.length;
      const second = yield* Effect.promise(() =>
        handoffFault === "foreign"
          ? sign("prod")
          : sign("owner", { exp: exp - 1 }),
      );
      expect(second === token).toBe(false);
      const discovery = yield* call(
        "/p/mcp",
        { id: 3, jsonrpc: "2.0", method: "tools/list" },
        second,
      );
      expect(discovery.status).toBe(200);
      const refused = yield* call("/p/project", command, second);
      expect(refused.status).toBe(403);
      expect(yield* Effect.promise(() => refused.text())).toBe("");
      expect(statuses).toHaveLength(before);
      withheld();
      return;
    }
    if (
      handoffFault === "empty" ||
      handoffFault === "malformed" ||
      handoffFault === "bom"
    ) {
      const before = statuses.length;
      substitute =
        handoffFault === "empty"
          ? new Response(null, { status: 204 })
          : new Response(
              handoffFault === "bom" ? "\uFEFF" + (yield* json(expected)) : "{",
              {
                headers: {
                  "content-type": "application/json",
                  "cache-control": "no-store",
                },
              },
            );
      expect((yield* post("/p/project", command)).status).toBe(409);
      expect(statuses.slice(before)).toEqual([200]);
      withheld();
      return;
    }
    if (typeof handoffFault === "object")
      return yield* handoffFault.replace(
        Effect.gen(function* () {
          // Called while the staged evidence contradicts the retained order.
          expect(current()).toBe(true);
          expect((yield* post("/p/project", command)).status).toBe(409);
          withheld();
        }),
      );
    if (typeof handoffFault !== "function" && handoffFault !== "withdraw") {
      const unhandled: never = handoffFault;
      return yield* Effect.die(unhandled);
    }
    yield* cliRead(projectRead, { current, refuse, window }, pin, () => {
      expect(current()).toBe(true);
      if (typeof handoffFault === "function") handoffFault();
      else refuse();
    });
    withheld();
    expect((yield* post("/p/project", command)).status).toBe(503);
  });
  return { compare, bindings, namespace };
});

export const compareClients = Effect.fnUntraced(function* <E = never>(
  host: CoordinatorRuntime,
  window: ReturnType<typeof clientWindow>,
  expected?: Expected,
  fault?: Fault<E>,
) {
  const clients = yield* bindClients(host, window, expected);
  yield* clients.compare(fault);
});
