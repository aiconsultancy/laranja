import {
  type CandidatePin,
  EntryIdentity,
  RepositoryPath,
  Revision,
  type Snapshot,
} from "../src/preview-plan/index.ts";

export const scope = { organizationId: "studio", projectId: "signup" };
export const source = {
  scope,
  provider: "artifacts",
  connectionId: "studio",
  repositoryId: "web",
  ref: "refs/heads/signup",
} as const;
export const pin = {
  source,
  scope,
  changeId: "C-24",
  version: 1,
  proposalDigest: "c".repeat(64),
  generation: 1,
  candidateId: "resume",
  contributor: "writer",
  specification: "Resume on sign-in",
  root: "apps/web",
  base: "a".repeat(40),
  revision: "b".repeat(40),
} satisfies typeof CandidatePin.Encoded;
export const primary = {
  source,
  base: pin.base,
  revision: pin.revision,
  paths: [pin.root, "shared/styles"] as const,
};
export const common = {
  source: {
    ...source,
    provider: "github" as const,
    repositoryId: "contracts",
    connectionId: "org",
  },
  base: "d".repeat(40),
  revision: "e".repeat(40),
  paths: ["api/schema.json"] as const,
};
export const registration = { pin, contributions: [primary, common] as const };
export const blob = "100644 blob " + "1".repeat(40);
export const script = "100755 blob " + "1".repeat(40);
export const tree = (
  revision: string,
  files: Record<string, string>,
): Snapshot => ({
  revision: Revision.make(revision),
  files: new Map(
    Object.entries(files).map(([path, value]) => [
      RepositoryPath.make(path),
      {
        regular: value.startsWith("100"),
        entryIdentity: EntryIdentity.make(value),
      },
    ]),
  ),
});
