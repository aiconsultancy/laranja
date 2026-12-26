export interface Store {
  head(key: string): Promise<{ etag: string } | null>;
  get(key: string): Promise<{
    etag: string;
    size: number;
    uploaded?: Date;
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
  } | null>;
  put(
    key: string,
    value: string,
    options: { onlyIf: { etagMatches: string } | { etagDoesNotMatch: "*" } },
  ): Promise<unknown>;
}
