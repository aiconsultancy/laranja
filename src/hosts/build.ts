import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { Config, Option, Context, Effect, Layer, Schema } from "effect";

import { Build, PlanError } from "../preview-plan/index.ts";
import { image } from "./platform-receipts.ts";

export interface Asset {
  readonly name: "index.html" | "styles.css";
  readonly bytes: Uint8Array;
}
export const sha = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
export { image } from "./platform-receipts.ts";
const script =
  "cat >/tmp/worker.ts && exec bun build --minify --target browser /tmp/worker.ts";
const limit = 4 * 1024 * 1024;
const invalid = () => PlanError.make({ phase: "store" });
const buildError = () => PlanError.make({ phase: "build" });

// Only base64 enters the fixed TypeScript source. No candidate code or configuration runs.
export function recipe(files: readonly Asset[]) {
  const encode = (name: Asset["name"]) =>
    Buffer.from(files.find((f) => f.name === name)?.bytes ?? []).toString(
      "base64",
    );
  const stylesheet = files.some((f) => f.name === "styles.css")
    ? '"' + encode("styles.css") + '"'
    : "null";
  return `function decode(value:string|null) {
  if(value===null)return null;
  const raw=atob(value), bytes=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
  return bytes;
 }
 const html=decode("${encode("index.html")}"),css=decode(${stylesheet});
 export default {fetch(request:Request) {
 const path=new URL(request.url).pathname;
 const page=path==="/"||path==="/index.html";
 if (request.method!=="GET"||(!page && (path!=="/styles.css"||css===null))) return new Response(null,{status:404});
 return new Response(page?html:css,{headers:{
 "Content-Type":page?"text/html; charset=utf-8":"text/css; charset=utf-8",
 "Content-Security-Policy":"default-src 'none'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-same-origin",
 "X-Content-Type-Options":"nosniff","Cache-Control":"no-store","Referrer-Policy":"no-referrer"
 }});
 }}`;
}

export class Compiler extends Context.Service<
  Compiler,
  {
    readonly bundle: (source: string) => Effect.Effect<Buffer, PlanError>;
  }
>()("laranja/hosts/Compiler") {}

export const dockerEnvironment = Effect.gen(function* () {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "DOCKER_CONTEXT", "DOCKER_HOST"]) {
    const value = yield* Config.option(Config.String(key)).pipe(
      Effect.mapError(buildError),
    );
    if (Option.isSome(value)) env[key] = value.value;
  }
  return env;
});
export const noProxy = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "FTP_PROXY",
].flatMap((key) => ["--env=" + key + "=", "--env=" + key.toLowerCase() + "="]);
export const isolated = Layer.effect(
  Compiler,
  Effect.gen(function* () {
    const env = yield* dockerEnvironment;
    return Compiler.of({
      bundle: (source) =>
        Effect.try({
          try: () =>
            execFileSync(
              "docker",
              [
                "run",
                "--rm",
                "--pull=never",
                "--network=none",
                ...noProxy,
                "--read-only",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges",
                "--pids-limit=64",
                "--memory=256m",
                "--cpus=1",
                "--user=1000:1000",
                "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=24m",
                "-i",
                "--entrypoint=/usr/bin/timeout",
                image,
                "--kill-after=3",
                "25",
                "/bin/sh",
                "-c",
                script,
              ],
              {
                input: source,
                stdio: ["pipe", "pipe", "pipe"],
                timeout: 35000,
                killSignal: "SIGKILL",
                maxBuffer: limit,
                env,
              },
            ),
          catch: buildError,
        }),
    });
  }),
);

export function read(path: string, maximum = limit) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > maximum || !stat.size) return;
  return readFileSync(path);
}

// Hard-link publication never replaces a previously published file.
export function publish(path: string, bytes: Buffer, mode = 0o400) {
  const tmp = path + "." + randomUUID();
  writeFileSync(tmp, bytes, { flag: "wx", mode });
  try {
    linkSync(tmp, path);
  } catch (error) {
    if (!read(path, bytes.length)?.equals(bytes)) throw error;
  } finally {
    unlinkSync(tmp);
  }
}

export function withBuildLock<A>(
  dir: string,
  index: string,
  operation: Effect.Effect<A, PlanError>,
  directory: "create" | "existing" = "create",
) {
  const lock = index + ".lock";

  return Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        if (directory === "create")
          mkdirSync(dir, { recursive: true, mode: 0o700 });
        const stat = lstatSync(dir);
        if (
          !stat.isDirectory() ||
          stat.uid !== process.getuid?.() ||
          (stat.mode & 0o077) !== 0
        )
          return false;
        mkdirSync(lock);
        return true;
      },
      catch: invalid,
    }),
    (locked) =>
      Effect.gen(function* () {
        if (!locked) return yield* invalid();
        return yield* operation;
      }),
    (locked) =>
      Effect.sync(() => {
        if (locked) rmdirSync(lock);
      }),
  );
}
export const compile = Effect.fn("build.compile")(function* (
  dir: string,
  files: readonly Asset[],
) {
  if (files.reduce((sum, f) => sum + f.bytes.length, 0) > 2 * 1024 * 1024)
    return yield* buildError();
  const source = recipe(files);
  const fingerprint = Build.fields.fingerprint.make(
    sha([image, script, source].join("\0")),
  );
  const index = join(dir, fingerprint + ".ref");
  const compiler = yield* Compiler;
  return yield* withBuildLock(
    dir,
    index,
    Effect.gen(function* () {
      const reused = yield* Effect.try({
        try: () => existsSync(index),
        catch: invalid,
      });
      if (!reused) {
        const bytes = yield* compiler.bundle(source);
        if (!bytes.length || bytes.length > limit) return yield* buildError();
        const digest = sha(bytes);
        yield* Effect.try({
          try: () => {
            publish(join(dir, digest + ".mjs"), bytes);
            publish(index, Buffer.from(fingerprint + " " + digest));
          },
          catch: invalid,
        });
      }
      const key = yield* Effect.try({
        try: () => read(index)?.toString("utf8"),
        catch: invalid,
      });
      if (!key?.startsWith(fingerprint + " ")) return yield* invalid();
      const moduleDigest = yield* Schema.decodeEffect(
        Build.fields.moduleDigest,
      )(key.slice(fingerprint.length + 1)).pipe(Effect.mapError(invalid));
      const bytes = yield* Effect.try({
        try: () => read(join(dir, moduleDigest + ".mjs")),
        catch: invalid,
      });
      if (!bytes || sha(bytes) !== moduleDigest) return yield* invalid();
      return { build: { fingerprint, moduleDigest, reused }, bytes };
    }),
  );
});
