import { Config, Console, Effect, Layer, Schema } from "effect";

import {
  PlanError,
  ProposalRevision,
  Revision,
} from "../preview-plan/index.ts";
import { ArtifactsGitTransport } from "./artifacts-git.ts";
import { SelectAction } from "./change-selection.ts";
import { githubAppLayer } from "./github-app.ts";
import {
  GithubBinding,
  GithubPlan,
  GithubWorkspace,
  connectGithub,
  receiveGithub,
  refreshGithub,
  selectGithub,
} from "./github-change.ts";
import { GITHUB_PUSH_MAX_BYTES } from "./github-connection.ts";
import { agreement, readAgreement, readBoundedFile } from "./preview.ts";

const failed = (phase: PlanError["phase"]) => PlanError.make({ phase });
const invalid = () => failed("arguments");
const configuration = () => failed("github-connection");
const delivery = () => failed("github-delivery");
const strict = { onExcessProperty: "error" } as const;
const Headers = Schema.Struct({
  "x-github-delivery": Schema.NonEmptyString,
  "x-github-event": Schema.NonEmptyString,
  "x-hub-signature-256": Schema.NonEmptyString,
});
const receive = Effect.fn("githubChange.delivery")(function* (
  binding: typeof GithubBinding.Type,
  workspace: typeof GithubWorkspace.Type,
  headersPath: string,
  bodyPath: string,
) {
  const webhookSecret = yield* Config.Redacted(
    "LARANJA_GITHUB_WEBHOOK_SECRET",
  ).pipe(Effect.mapError(configuration));
  const headers = yield* readAgreement(headersPath).pipe(
    Effect.flatMap((file) =>
      Schema.decodeEffect(Schema.fromJsonString(Headers))(file.source),
    ),
    Effect.mapError(delivery),
  );
  const body = yield* readBoundedFile(bodyPath, GITHUB_PUSH_MAX_BYTES).pipe(
    Effect.mapError(delivery),
  );
  return yield* receiveGithub(binding, workspace, webhookSecret, {
    event: headers["x-github-event"],
    deliveryId: headers["x-github-delivery"],
    signature: headers["x-hub-signature-256"],
    body,
  });
});

const limit = 1024 * 1024;
const execute = Effect.fn("githubChange.execute")(function* (
  binding: typeof GithubBinding.Type,
  args: readonly string[],
) {
  const [command, path, ...rest] = args;
  if (!path) return yield* invalid();
  if (command === "open" && rest.length === 1 && rest[0]) {
    const proposal = yield* agreement(path);
    const plan = yield* Schema.decodeEffect(Schema.fromJsonString(GithubPlan))(
      (yield* readAgreement(rest[0])).source,
      strict,
    ).pipe(Effect.mapError(invalid));
    const revision = yield* Schema.decodeEffect(ProposalRevision)(
      proposal,
    ).pipe(Effect.mapError(invalid));
    return yield* connectGithub(binding, revision, plan);
  }
  const receipt = yield* readAgreement(path, limit);
  const workspace = yield* Schema.decodeEffect(
    Schema.fromJsonString(GithubWorkspace),
  )(receipt.source, strict).pipe(Effect.mapError(invalid));
  if (command === "refresh" && rest.length === 0)
    return yield* refreshGithub(binding, workspace);
  if (command === "push" && rest.length === 2 && rest[0] && rest[1])
    return yield* receive(binding, workspace, rest[0], rest[1]);
  const [candidate, reviewed, ...decision] = rest;
  const revision = yield* Schema.decodeUnknownEffect(Revision)(reviewed).pipe(
    Effect.mapError(invalid),
  );
  const action = yield* Schema.decodeUnknownEffect(SelectAction)([
    command,
    candidate,
    ...decision,
  ]).pipe(Effect.mapError(invalid));
  return yield* selectGithub(binding, workspace, action, revision);
});

export const githubChangeCommand = Effect.fn("cli.githubChange")(function* (
  args: readonly string[],
) {
  const { connection, privateKey } = yield* Config.all({
    connection: Config.String("LARANJA_GITHUB_CONNECTION"),
    privateKey: Config.Redacted("LARANJA_GITHUB_APP_PRIVATE_KEY"),
  }).pipe(Effect.mapError(configuration));
  const binding = yield* Schema.decodeEffect(
    Schema.fromJsonString(GithubBinding),
  )(connection, strict).pipe(Effect.mapError(configuration));
  const result = yield* execute(binding, args).pipe(
    Effect.provide(
      Layer.merge(
        githubAppLayer({ appId: binding.connection.appId, privateKey }),
        ArtifactsGitTransport.layer,
      ),
    ),
    Effect.catchTags({
      GithubAppError: (error) =>
        error.reason === "unconfirmed-mint" || error.reason === "revocation"
          ? configuration()
          : Console.error(error.reason + " · " + error.message).pipe(
              Effect.andThen(configuration()),
            ),
      GithubPushError: delivery,
      ChangeError: () => failed("changed"),
      ArtifactsGitError: () => failed("bundle"),
    }),
  );
  const output = yield* Schema.encodeEffect(
    Schema.fromJsonString(GithubWorkspace),
  )(result).pipe(Effect.mapError(() => failed("output")));
  if (Buffer.byteLength(output) >= limit) return yield* failed("output");
  return yield* Console.log(output);
});
