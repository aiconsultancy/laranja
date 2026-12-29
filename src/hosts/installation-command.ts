import { Effect, Option, Schema } from "effect";

import {
  inspectInstallation,
  InstallationInspection,
  InstallationPlan,
  InstallationTarget,
} from "./installation.ts";
import { provisionInstallation } from "./provision-installation.ts";
import {
  InstallationVerification,
  verifyInstallation,
} from "./verify-installation.ts";

// The exact argv emitted by bootstrap.sh, excluding the executable. Pins,
// credentials, owner records and provider facts have no argument slots.
const installation = Schema.Literal("installation");
const fields = InstallationTarget.fields;
const args = [
  Schema.Literal("--account"),
  fields.account,
  Schema.Literal("--host"),
  fields.host,
  Schema.Literal("--owner"),
  fields.owner,
  Schema.Literal("--version"),
  fields.version,
  Schema.Literal("--json"),
] as const;
const parse = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Tuple([
      installation,
      Schema.Literals(["inspect", "verify"]),
      ...args,
    ]),
    Schema.Tuple([
      installation,
      Schema.Literal("install"),
      ...args,
      Schema.Literal("--plan"),
      InstallationPlan,
    ]),
  ]),
  { onExcessProperty: "error" },
);
const output = Schema.Union([InstallationInspection, InstallationVerification]);
const encode = Schema.encodeEffect(Schema.fromJsonString(output));
const refused = { exitCode: 1, stdout: "" } as const;

function result<E, R>(operation: Effect.Effect<typeof output.Type, E, R>) {
  return operation.pipe(
    Effect.flatMap(encode),
    Effect.match({
      onSuccess: (line) => ({ exitCode: 0, stdout: line + "\n" }) as const,
      onFailure: () => refused,
    }),
    Effect.catchDefect(() => Effect.succeed(refused)),
  );
}

// Offline adapter only. Dispatch by operation before providing the services.
// Inspect needs only the reader. Only install can reach the operator.
export function installationCommand(argv: readonly string[]) {
  const decoded = parse(argv);
  if (Option.isNone(decoded))
    return { operation: "invalid", run: Effect.succeed(refused) } as const;
  const [, operation, , account, , host, , owner, , version, , , plan] =
    decoded.value;
  const target = InstallationTarget.make({ account, host, owner, version });
  switch (operation) {
    case "inspect":
      return { operation, run: result(inspectInstallation(target)) } as const;
    case "install":
      return {
        operation,
        run: result(provisionInstallation(target, plan)),
      } as const;
    case "verify":
      return { operation, run: result(verifyInstallation(target)) } as const;
  }
}
