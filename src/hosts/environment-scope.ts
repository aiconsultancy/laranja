import { Schema } from "effect";

const slug = "[a-z][a-z0-9-]{0,62}";
export const ProductionEnvironment = Schema.String.check(
  Schema.isPattern(new RegExp(`^${slug}/${slug}/production$`)),
).pipe(Schema.brand("ProductionEnvironment"));

export const ServiceId = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/),
).pipe(Schema.brand("DiagnosticServiceId"));
