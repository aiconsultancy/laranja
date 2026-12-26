export interface Store {
  head(key: string): Promise<{ etag: string } | null>;
  get(key: string): Promise<{
    etag: string;
    size: number;
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
  } | null>;
  put(
    key: string,
    value: string,
    options: { onlyIf: { etagMatches: string } | { etagDoesNotMatch: "*" } },
  ): Promise<{ etag: string } | null>;
}
