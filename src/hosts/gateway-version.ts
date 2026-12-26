import { Schema } from "effect";

export const uuid = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
);
export const Version = uuid.pipe(Schema.brand("GatewayVersion"));
export const GatewayVersionReply = Schema.Struct({ version: Version });
export const gatewayVersionBinding = "CF_VERSION_METADATA";
export const gatewayVersionHeader = "X-Laranja-Gateway-Version";
export const readGatewayVersionMetadata = Schema.decodeUnknownOption(
  Schema.Struct({ id: Version }),
);
