import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import type { Bucket, StoredObject } from './bucket.ts';

const toObject = (key: string, size = 0, uploaded = new Date(0), httpEtag = ''): StoredObject =>
  ({ key, size, uploaded, httpEtag, etag: httpEtag.replaceAll('"', '') });

/** Missing (404) and replaced since (412) are answers; everything else is a failure. */
async function orNull<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (e) {
    if (e instanceof S3ServiceException && [404, 412].includes(e.$metadata.httpStatusCode ?? 0)) return null;
    throw e;
  }
}

/** Reads R2 from outside Cloudflare, through its S3 API. Credentials come from the usual AWS_* variables. */
export function s3Bucket(endpoint: string, Bucket: string): Bucket {
  const client = new S3Client({
    endpoint,
    region: process.env.AWS_REGION || 'auto',
    forcePathStyle: true,
    requestHandler: { connectionTimeout: 10_000, httpsAgent: { maxSockets: 200 } },
  });
  return {
    async list({ prefix, delimiter, cursor }) {
      const page = await client.send(new ListObjectsV2Command({ Bucket, Prefix: prefix, Delimiter: delimiter, ContinuationToken: cursor }));
      return {
        objects: (page.Contents ?? []).map((o) => toObject(o.Key!, o.Size, o.LastModified, o.ETag)),
        delimitedPrefixes: (page.CommonPrefixes ?? []).map((p) => p.Prefix!),
        truncated: page.IsTruncated ?? false,
        cursor: page.NextContinuationToken,
      };
    },
    async head(Key) {
      const o = await orNull(client.send(new HeadObjectCommand({ Bucket, Key })));
      return o && toObject(Key, o.ContentLength, o.LastModified, o.ETag);
    },
    async get(Key: string, options?: { onlyIf: { etagMatches: string }; range?: { offset: number; length: number } }) {
      const range = options?.range;
      const o = await orNull(client.send(new GetObjectCommand({
        Bucket,
        Key,
        IfMatch: options && `"${options.onlyIf.etagMatches}"`,
        Range: range && `bytes=${range.offset}-${range.offset + range.length - 1}`,
      })));
      if (!o?.Body) return null;
      const body = o.Body;
      return {
        get body() { return body.transformToWebStream(); },
        json: async <T>() => JSON.parse(await body.transformToString()) as T,
      };
    },
  };
}
