/** The read-only part of Cloudflare's R2Bucket that the viewer uses, so other storage clients can stand in for it. */
export interface StoredObject {
  key: string;
  size: number;
  uploaded: Date;
  etag: string;
  /** The same etag, in quotes. */
  httpEtag: string;
}
export interface StoredBody {
  body: ReadableStream;
  json<T>(): Promise<T>;
}
export interface Bucket {
  list(options: { prefix?: string; delimiter?: string; cursor?: string }): Promise<{
    objects: StoredObject[];
    delimitedPrefixes: string[];
    truncated: boolean;
    cursor?: string;
  }>;
  head(key: string): Promise<StoredObject | null>;
  /** Without a body when `onlyIf` does not hold. */
  get(key: string): Promise<StoredBody | null>;
  get(key: string, options: { onlyIf: { etagMatches: string }; range?: { offset: number; length: number } }): Promise<StoredBody | StoredObject | null>;
}
