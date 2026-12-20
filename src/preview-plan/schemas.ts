import { Schema } from "effect";

export const Revision = Schema.String.check(
  Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
).pipe(Schema.brand("Revision"));
export const GitRef = Schema.NonEmptyString.check(
  Schema.makeFilter(
    (ref) => !ref.startsWith("-") && !ref.includes(":") && !ref.includes("@{"),
  ),
).pipe(Schema.brand("GitRef"));
const validPath = (path: string) =>
  !path.includes("\\") &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) &&
  path.split("/").every((p) => p && p !== "." && p !== "..");
export const RepositoryPath = Schema.String.check(
  Schema.makeFilter(validPath),
).pipe(Schema.brand("RepositoryPath"));
export const ServiceRoot = Schema.String.check(
  Schema.makeFilter((path) => path === "." || validPath(path)),
).pipe(Schema.brand("ServiceRoot"));
export const EntryIdentity = Schema.String.check(
  Schema.isPattern(
    /^(?:100644 blob|100755 blob|120000 blob|160000 commit) (?:[a-f0-9]{40}|[a-f0-9]{64})$/,
  ),
).pipe(Schema.brand("EntryIdentity"));
export const UnmatchedCount = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
).pipe(Schema.brand("UnmatchedCount"));
const Candidate = Schema.Struct({
  root: ServiceRoot,
  kind: Schema.Literals(["static", "worker", "package"]),
  action: Schema.Literals(["preview", "unchanged", "review"]),
  reason: Schema.NullOr(RepositoryPath),
});
export type Candidate = typeof Candidate.Type;
export const Plan = Schema.Struct({
  advisory: Schema.Literal(true),
  head: Revision,
  base: Schema.NullOr(Revision),
  unmatched: UnmatchedCount,
  services: Schema.Array(Candidate),
});
export type Plan = typeof Plan.Type;
