import { Option, Schema } from "effect";

export const GithubRepository = Schema.String.check(
  Schema.isPattern(
    /^(?!.*[\r\n])[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}\/(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,100}$/,
  ),
).pipe(Schema.brand("GithubRepository"));

const decodeRepository = Schema.decodeUnknownOption(GithubRepository);

export const GithubBranchName = Schema.String.check(
  Schema.makeFilter(
    (name) =>
      name.length <= 255 &&
      !/[\p{Cc}\p{Cs}]/u.test(name) &&
      name.split("/").every((part) => part.length > 0 && !part.startsWith(".")),
  ),
);

export function parseRepository(
  input: string,
): typeof GithubRepository.Type | undefined {
  const cleaned = input
    .trim()
    .replace(/^https:\/\/github\.com\//i, "")
    .replace(/\/$/, "");
  const repository = decodeRepository(cleaned);
  return Option.isSome(repository)
    ? GithubRepository.make(repository.value.toLowerCase())
    : undefined;
}
