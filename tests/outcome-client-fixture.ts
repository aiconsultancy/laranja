import { expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigProvider, Console, Effect, Result, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import { projectCommand } from "../src/hosts/project-cli.ts";
import { type fixture, owner, worker } from "./site-fixture.ts";

const origin = "https://example.com";
const path = "/p/project";
export const getOutcome = "get_outcome";
export const recordOutcome = "record_outcome";
export const acceptOutcome = "accept_outcome";
const resultOf = Schema.decodeUnknownSync(
  Schema.Struct({
    result: Schema.Struct({ structuredContent: Schema.Unknown }),
  }),
);
const toolsOf = Schema.decodeUnknownSync(
  Schema.Struct({
    result: Schema.Struct({
      tools: Schema.Array(Schema.Struct({ name: Schema.String })),
    }),
  }),
);
const json = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

export function outcomeClients({
  call,
  env,
}: Pick<ReturnType<typeof fixture>, "call" | "env">) {
  const project = (name: string, args: unknown, token = owner, marker = true) =>
    call(path, { name, arguments: args }, token, marker);
  const mcp = async (
    name: string,
    args: unknown,
    token = owner,
  ): Promise<unknown> => {
    const response = await call(
      "/p/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      },
      token,
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  const tools = async (token: string) => {
    const response = await call(
      "/p/mcp",
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      token,
    );
    expect(response.status).toBe(200);
    return toolsOf(await response.json())
      .result.tools.map(({ name }) => name)
      .filter((name) => name.endsWith("_outcome"))
      .sort();
  };
  const cli = async (
    verb: "get" | "record" | "accept",
    args: unknown,
    token = owner,
    jsonFlag = true,
  ) => {
    const directory = mkdtempSync(join(tmpdir(), "laranja-outcome-"));
    try {
      const file = join(directory, "outcome.json");
      writeFileSync(file, JSON.stringify(args));
      const output: unknown[] = [];
      const console = await Effect.runPromise(Console.Console);
      const capture = new Proxy(console, {
        get(target, property, receiver): unknown {
          if (property === "log")
            return (...args: unknown[]) => output.push(...args);
          return Reflect.get(target, property, receiver);
        },
      });
      const fetchGateway = Object.assign(
        async (url: string | URL | Request, init?: RequestInit) => {
          const request = new Request(url, init);
          expect(request.url).toBe(origin + path);
          expect(request.method).toBe("POST");
          expect(request.headers.get("X-Laranja-Command")).toBe("1");
          expect(request.headers.get("Cookie")).toBe(
            "CF_Authorization=" + token,
          );
          request.headers.set("Cf-Access-Jwt-Assertion", token);
          request.headers.set(
            "Content-Length",
            String((await request.clone().arrayBuffer()).byteLength),
          );
          return worker.fetch(request, env);
        },
        { preconnect: fetch.preconnect },
      );
      const result = await Effect.runPromise(
        projectCommand([
          "outcome",
          verb,
          file,
          ...(jsonFlag ? ["--json"] : []),
        ]).pipe(
          Effect.provideService(Console.Console, capture),
          Effect.provideService(FetchHttpClient.Fetch, fetchGateway),
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                LARANJA_ACCESS_JWT: token,
                LARANJA_ORIGIN: origin,
              }),
            ),
          ),
          Effect.result,
        ),
      );
      expect(output).toHaveLength(Result.isSuccess(result) ? 1 : 0);
      return Result.map(result, () => json(output[0]));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  return { project, mcp, tools, cli };
}

export const mcpOutcome = (reply: unknown) =>
  resultOf(reply).result.structuredContent;
