// Runs the viewer as an ordinary web server: the Worker's own code, with R2
// reached through its S3 API and the page served from ./public.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeStream } from 'node:stream/web';
import { readAccounts } from './accounts.ts';
import { rateLimit } from './limit.ts';
import { s3Bucket } from './s3.ts';
import { withTitle } from './title.ts';
import { handle, type Env } from './worker.ts';

const missing = ['APP_PASSWORD', 'S3_ENDPOINT', 'S3_BUCKET', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'].filter((n) => !process.env[n]);
if (missing.length) {
  console.error(`Set these environment variables: ${missing.join(', ')}`);
  process.exit(1);
}
try {
  const names = readAccounts(process.env.APP_PASSWORD, process.env.ACCOUNTS).map((a) => a.name);
  console.log(`Accounts: ${names.join(', ')}`);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
const env: Env = {
  APP_PASSWORD: process.env.APP_PASSWORD,
  ACCOUNTS: process.env.ACCOUNTS,
  BUCKET: s3Bucket(process.env.S3_ENDPOINT!, process.env.S3_BUCKET!),
  LOGIN_LIMIT: rateLimit(10, 60_000),
};

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', webmanifest: 'application/manifest+json',
};
// Only listed types are served, which leaves out _headers and tsconfig.json.
const pages = new Map(readdirSync('public').flatMap((name) => {
  const type = TYPES[name.slice(name.lastIndexOf('.') + 1)];
  if (!type) return [];
  const file = readFileSync(`public/${name}`);
  const format = name.endsWith('.html') ? 'html' : name.endsWith('.webmanifest') ? 'json' : undefined;
  const body = format ? Buffer.from(withTitle(file.toString(), process.env.APP_TITLE, format)) : file;
  const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
  return [[name === 'index.html' ? '/' : `/${name}`, { type, body, etag }] as const];
}));
// The same headers that Cloudflare reads from this file; it has one section, for every page.
const pageHeaders = [...readFileSync('public/_headers', 'utf8').matchAll(/^ +([\w-]+): (.+?)\r?$/gm)].map((m) => [m[1]!, m[2]!] as const);

function servePage(request: Request, pathname: string): Response {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
  const page = pages.get(pathname);
  if (!page) return new Response('Not found', { status: 404 });
  const headers = new Headers([...pageHeaders, ['etag', page.etag], ['cache-control', 'no-cache']]);
  if (request.headers.get('if-none-match')?.includes(page.etag)) return new Response(null, { status: 304, headers });
  headers.set('content-type', page.type);
  headers.set('content-length', String(page.body.length));
  return new Response(request.method === 'HEAD' ? null : page.body, { headers });
}

/** Room for the names of some 40,000 files to tag; everything else is a login form. */
const maxBody = (req: IncomingMessage) => (req.url === '/api/tags' ? 4 << 20 : 4096);
async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBody(req)) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function respond(req: IncomingMessage): Promise<Response> {
  let request: Request;
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, String(value));
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const body = hasBody ? await readBody(req) : undefined;
    if (body === null) return new Response('Too large', { status: 413, headers: { connection: 'close' } });
    request = new Request('http://localhost' + req.url, { method: req.method, headers, body });
  } catch {
    return new Response('Bad request', { status: 400, headers: { connection: 'close' } });
  }
  const { pathname } = new URL(request.url);
  if (!/^\/(api|media)\//.test(pathname)) return servePage(request, pathname);
  // Not a forwarded-for header: anyone could write one to get around the limit.
  return handle(request, env, req.socket.remoteAddress ?? 'unknown');
}

/** The request without its query, which can hold a token. */
const describe = (req: IncomingMessage) => `${req.method} ${req.url?.split('?')[0]}`;

async function serve(req: IncomingMessage, res: ServerResponse) {
  const response = await respond(req).catch((e: unknown) => {
    console.error(`${describe(req)}:`, e);
    return Response.json({ error: 'Could not read the bucket. See the server log.' }, { status: 502 });
  });
  if (req.url?.startsWith('/media/') && (response.status >= 400 || response.headers.get('content-type')?.startsWith('video/'))) {
    // Playback problems differ by device, so every video request is logged.
    console.log(`${response.status} ${describe(req)} type=${response.headers.get('content-type')} range=${req.headers.range ?? 'none'} cookie=${req.headers.cookie ? 'yes' : 'no'} agent=${req.headers['user-agent'] ?? 'none'}`);
  }
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) return void res.end();
  // Stops reading from the bucket when the viewer goes away, as on every seek in a video.
  await pipeline(Readable.fromWeb(response.body as unknown as NodeStream), res).catch((e: NodeJS.ErrnoException) => {
    // Neither is a fault: the viewer left during the transfer, or before it began.
    if (e.code !== 'ERR_STREAM_PREMATURE_CLOSE' && e.code !== 'ERR_STREAM_UNABLE_TO_PIPE') console.error(`${describe(req)}:`, e);
  });
}

const port = Number(process.env.PORT || 8080);
const server = createServer((req, res) => void serve(req, res)).listen(port, () => console.log(`Listening on port ${port}`));
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.close();
    server.closeAllConnections();
    process.exit(0);
  });
}
