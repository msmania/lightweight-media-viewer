import { accountByPassword, accountByToken, limited, maySee, readAccounts, SettingsError, type Account } from './accounts.ts';
import { WriteDenied, type Bucket, type StoredObject } from './bucket.ts';
import { contentType, DERIVED, extension, INDEX_PREFIX, mediaType, thumbKey, viewKey, videoDate, type IndexFile } from './media.ts';
import { dateTags } from './mp4.ts';
import { parseRange, resolveRange } from './range.ts';
import { createToken, SESSION_SECONDS } from './session.ts';
import { changeTags, parseChange, readTags, tagKey } from './tags.ts';
import { withTitle } from './title.ts';

export interface Env {
  BUCKET: Bucket;
  LOGIN_LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> };
  APP_PASSWORD?: string;
  /** More accounts, as JSON. See accounts.ts. */
  ACCOUNTS?: string;
  /** How many videos one listing may open to read their dates. No limit when absent. */
  maxDateLookups?: number;
}

const COOKIE = 'session';
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });
const cookie = (value: string, maxAge: number) =>
  `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

export default {
  // Workers may make 1,000 bucket requests per page view, and a date takes up to about four.
  fetch: (request, env) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/') return titled(request, env, 'html');
    if (pathname === '/manifest.webmanifest') return titled(request, env, 'json');
    return handle(request, { ...env, maxDateLookups: 200 }, request.headers.get('cf-connecting-ip') ?? 'unknown');
  },
} satisfies ExportedHandler<WorkerEnv>;

interface WorkerEnv extends Env {
  ASSETS: Fetcher;
  APP_TITLE?: string;
}

async function titled(request: Request, env: WorkerEnv, format: 'html' | 'json'): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
  // Without the visitor's headers: their cached copy may hold an older title.
  const page = await env.ASSETS.fetch(request.url);
  if (!page.ok) return page;
  const headers = new Headers(page.headers);
  for (const name of ['etag', 'content-length']) headers.delete(name);
  return new Response(withTitle(await page.text(), env.APP_TITLE, format), { headers });
}

/** `ip` is who is asking, as far as the caller can vouch for it. */
export async function handle(request: Request, env: Env, ip: string): Promise<Response> {
  const { pathname, searchParams } = new URL(request.url);
  let accounts: Account[];
  try {
    accounts = readAccounts(env.APP_PASSWORD, env.ACCOUNTS);
  } catch (e) {
    if (e instanceof SettingsError) return json({ error: e.message }, 500);
    throw e;
  }

  if (pathname === '/api/login' && request.method === 'POST') return login(request, env, accounts, ip);

  const token = /(?:^|;\s*)session=([^;]*)/.exec(request.headers.get('cookie') ?? '')?.[1];
  // iPhones sometimes leave the cookie out of a video's later requests.
  const account = (await accountByToken(accounts, 'session', token)) ??
    (pathname.startsWith('/media/') ? await accountByToken(accounts, 'media', searchParams.get('token')) : undefined);
  if (!account) return json({ error: 'Not signed in' }, 401);

  if (pathname === '/api/logout' && request.method === 'POST') {
    return json({ ok: true }, 200, { 'set-cookie': cookie('', 0) });
  }
  if (pathname === '/api/tags' && request.method === 'POST') {
    return account.edit ? saveTags(request, env.BUCKET) : json({ error: 'This account cannot edit tags.' }, 403);
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Method not allowed' }, 405);
  if (pathname === '/api/items') {
    return json({
      items: await listItems(env.BUCKET, account, env.maxDateLookups),
      mediaToken: await createToken('media', account.password),
      download: account.download,
      edit: account.edit,
    });
  }

  const m = /^\/media\/(thumb|view|original)\/(.+)$/.exec(pathname);
  if (m) return serveMedia(request, env.BUCKET, account, m[1]!, m[2]!);
  return json({ error: 'Not found' }, 404);
}

async function login(request: Request, env: Env, accounts: Account[], ip: string): Promise<Response> {
  const { success } = await env.LOGIN_LIMIT.limit({ key: ip });
  if (!success) return json({ error: 'Too many attempts. Wait a minute.' }, 429);
  const body = await request.json<{ password?: unknown }>().catch(() => null);
  const account = typeof body?.password === 'string' ? await accountByPassword(accounts, body.password) : undefined;
  if (!account) return json({ error: 'Wrong password' }, 401);
  console.log(`Signed in: ${account.name}`);
  return json({ ok: true }, 200, { 'set-cookie': cookie(await createToken('session', account.password), SESSION_SECONDS) });
}

async function saveTags(request: Request, bucket: Bucket): Promise<Response> {
  // Other sites cannot send this type without asking first, which is never allowed.
  const isJson = request.headers.get('content-type')?.startsWith('application/json');
  const change = isJson && parseChange(await request.json().catch(() => null));
  if (!change) return json({ error: 'Bad request' }, 400);
  try {
    const saved = await changeTags(bucket, change);
    recentTags = undefined;
    if (saved) return json({ ok: true });
    return json({ error: 'Another device is saving tags. Try again.' }, 409);
  } catch (e) {
    console.error('Could not save tags:', e);
    return json({
      error: e instanceof WriteDenied
        ? 'The viewer may only read the bucket. Give its API token the "Object Read & Write" permission.'
        : 'Could not save the tags. See the server log.',
    }, 502);
  }
}

async function listAll(bucket: Bucket, prefix?: string): Promise<StoredObject[]> {
  const objects: StoredObject[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return objects;
}

/** The bucket decides what exists; the index files only add details to it. */
async function listItems(bucket: Bucket, account: Account, maxDateLookups = Infinity) {
  const [allObjects, indexObjects, tags] = await Promise.all([
    listOriginals(bucket),
    listAll(bucket, INDEX_PREFIX),
    readTags(bucket).then((file) => file.tags, (e: unknown) => {
      // Without the tags there is no telling what this account may see.
      if (limited(account)) throw e;
      console.error('Showing no tags:', e);
      return new Map<string, string[]>();
    }),
  ]);
  const objects = allObjects.filter((o) => maySee(account, tags.get(tagKey(o.key))));
  // Names are timestamps, so later runs override earlier ones.
  const files = await Promise.all(
    indexObjects.map(async ({ key }) => (await bucket.get(key))?.json<IndexFile>().catch(() => {
      console.error(`Ignoring unreadable index file ${key}`);
      return undefined;
    })),
  );
  const index = new Map(files.flatMap((f) => Object.entries(f ?? {})));

  const entryOf = ({ key, size }: StoredObject) => {
    const known = index.get(key.normalize('NFC'));
    return known?.size === size ? known : undefined;
  };
  const dates = await readDates(bucket, objects.filter((o) => WITH_DATE.has(extension(o.key)) && !entryOf(o)), maxDateLookups);

  return objects.flatMap((object) => {
    const { key, size, uploaded } = object;
    const type = mediaType(key);
    if (!type) return [];
    const entry = entryOf(object);
    return {
      key,
      type,
      size,
      taken: entry?.taken ?? videoDate(key, dates.get(object.etag) ?? {}) ?? uploaded.toISOString(),
      width: entry?.width,
      height: entry?.height,
      duration: entry?.duration,
      thumb: Boolean(entry),
      view: entry?.view ?? false,
      tags: tags.get(tagKey(key)) ?? [],
    };
  });
}

const WITH_DATE = new Set(['mp4', 'm4v', 'mov', '3gp']);
/** Kept while the server runs. A changed file has a new etag. */
const knownDates = new Map<string, Record<string, string>>();

async function readDates(bucket: Bucket, videos: StoredObject[], max: number) {
  const queue = videos.filter((v) => !knownDates.has(v.etag)).slice(0, max).values();
  const worker = async () => {
    for (const { key, size, etag } of queue) {
      try {
        knownDates.set(etag, await dateTags(async (offset, length) => {
          const part = await bucket.get(key, { onlyIf: { etagMatches: etag }, range: { offset, length } });
          if (!part || !('body' in part)) throw new Error('The file changed');
          return new Uint8Array(await new Response(part.body).arrayBuffer());
        }, size));
      } catch (e) {
        console.error(`Could not read the date of ${key}:`, e);
      }
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
  return knownDates;
}

/** Lists everything except the generated files, which would triple the pages to read. */
async function listOriginals(bucket: Bucket): Promise<StoredObject[]> {
  const root: StoredObject[] = [];
  const folders: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ delimiter: '/', cursor });
    root.push(...page.objects);
    folders.push(...page.delimitedPrefixes.filter((p) => p !== DERIVED));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return root.concat(...(await Promise.all(folders.map((f) => listAll(bucket, f)))));
}

/** One page asks for hundreds of thumbnails, so these seconds save reading the tags for each. */
const TAGS_SECONDS = 5;
let recentTags: { tags: Map<string, string[]>; until: number } | undefined;

async function mayOpen(bucket: Bucket, account: Account, key: string): Promise<boolean> {
  if (!limited(account)) return true;
  if (!recentTags || recentTags.until < Date.now()) {
    recentTags = { tags: (await readTags(bucket)).tags, until: Date.now() + TAGS_SECONDS * 1000 };
  }
  return maySee(account, recentTags.tags.get(tagKey(key)));
}

async function serveMedia(request: Request, bucket: Bucket, account: Account, kind: string, encoded: string): Promise<Response> {
  let original: string;
  try {
    original = decodeURIComponent(encoded);
  } catch {
    return json({ error: 'Bad path' }, 400);
  }
  // Dots could name a file by a path that its tags are not listed under.
  const roundabout = original.split('/').some((part) => part === '.' || part === '..');
  if (original.startsWith(DERIVED) || roundabout || !mediaType(original)) return json({ error: 'Not found' }, 404);
  if (!(await mayOpen(bucket, account, original))) return json({ error: 'Not found' }, 404);
  const key = kind === 'thumb' ? thumbKey(original) : kind === 'view' ? viewKey(original) : original;

  const headers = new Headers({
    'content-type': contentType(key)!,
    'accept-ranges': 'bytes',
    'cache-control': 'private, max-age=604800',
    'x-content-type-options': 'nosniff',
  });
  const { searchParams } = new URL(request.url);
  // A file without a converted copy can only be shown by sending the original.
  if (!account.download && kind === 'original' && (searchParams.has('download') || (await bucket.head(viewKey(original))))) {
    return json({ error: 'This account cannot download originals.' }, 403);
  }
  // The page's second try, for browsers that refuse video/quicktime but can play the file.
  if (searchParams.has('as-mp4') && extension(key) === 'mov') headers.set('content-type', 'video/mp4');
  if (searchParams.has('download')) {
    const name = encodeURIComponent(original.slice(original.lastIndexOf('/') + 1)).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
    headers.set('content-disposition', `attachment; filename*=UTF-8''${name}`);
  }

  const head = await bucket.head(key);
  if (!head) return json({ error: 'Not found' }, 404);
  headers.set('etag', head.httpEtag);
  if (request.headers.get('if-none-match')?.split(/,\s*/).includes(head.httpEtag)) {
    return new Response(null, { status: 304, headers });
  }

  const ifRange = request.headers.get('if-range');
  const wanted = ifRange && ifRange !== head.httpEtag ? undefined : parseRange(request.headers.get('range'));
  const range = wanted && resolveRange(wanted, head.size);
  if (range === null) {
    headers.set('content-range', `bytes */${head.size}`);
    return new Response(null, { status: 416, headers });
  }
  const length = range ? range.end - range.start + 1 : head.size;
  headers.set('content-length', String(length));
  if (range) headers.set('content-range', `bytes ${range.start}-${range.end}/${head.size}`);
  const status = range ? 206 : 200;
  if (request.method === 'HEAD') return new Response(null, { status, headers });

  const object = await bucket.get(key, {
    // Guards against the file being replaced between the two calls.
    onlyIf: { etagMatches: head.etag },
    range: range ? { offset: range.start, length } : undefined,
  });
  if (!object || !('body' in object)) return json({ error: 'The file changed. Try again.' }, 409);
  return new Response(object.body, { status, headers });
}
