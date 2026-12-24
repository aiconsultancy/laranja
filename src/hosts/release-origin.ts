import { Schema } from "effect";

export const Origin = Schema.String.check(
  Schema.isPattern(
    /^https:\/\/(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
  ),
).pipe(Schema.brand("ReleaseOrigin"));
