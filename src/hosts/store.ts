export interface Store {
  head(key: string): Promise<{ etag: string } | null>;
  get(key: string): Promise<{ etag: string; text(): Promise<string> } | null>;
  put(
    key: string,
    value: string,
    options: { onlyIf: { etagMatches: string } | { etagDoesNotMatch: "*" } },
  ): Promise<unknown>;
}
