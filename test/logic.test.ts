import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rateLimit } from '../src/limit.ts';
import { dateFromName, videoDate } from '../src/media.ts';
import { dateTags } from '../src/mp4.ts';
import { parseRange, resolveRange } from '../src/range.ts';
import { maySee, readAccounts, SettingsError } from '../src/accounts.ts';
import type { Bucket } from '../src/bucket.ts';
import { changeTags, parseChange, readTags, TAGS_KEY } from '../src/tags.ts';
import { createToken, MEDIA_SECONDS, passwordMatches, SESSION_SECONDS, tokenValid } from '../src/session.ts';
import { handle } from '../src/worker.ts';

test('byte ranges resolve to the exact bytes to send', () => {
  const resolve = (h: string, size = 1000) => {
    const r = parseRange(h);
    return r && resolveRange(r, size);
  };
  assert.deepEqual(resolve('bytes=0-1'), { start: 0, end: 1 });
  assert.deepEqual(resolve('bytes=900-'), { start: 900, end: 999 });
  assert.deepEqual(resolve('bytes=900-5000'), { start: 900, end: 999 });
  assert.deepEqual(resolve('bytes=-100'), { start: 900, end: 999 });
  assert.deepEqual(resolve('bytes=-5000'), { start: 0, end: 999 });
  assert.equal(resolve('bytes=1000-'), null);
  assert.equal(resolve('bytes=-0'), null);
  for (const whole of ['bytes=-', 'bytes=5-2', 'bytes=0-1,4-5', 'items=0-1']) assert.equal(resolve(whole), undefined);
});

test('sessions expire, resist tampering, and end when the password changes', async () => {
  const now = Date.UTC(2027, 0, 1);
  const token = await createToken('session', 'correct horse', now);
  const [expiry, mac] = token.split('.') as [string, string];
  assert.equal(await tokenValid('session', token, 'correct horse', now), true);
  assert.equal(await tokenValid('session', token, 'correct horse', now + SESSION_SECONDS * 1000), false);
  assert.equal(await tokenValid('session', `${Number(expiry) + 1}.${mac}`, 'correct horse', now), false);
  assert.equal(await tokenValid('session', token, 'another password', now), false);
  assert.equal(await tokenValid('session', undefined, 'correct horse', now), false);
  const media = await createToken('media', 'correct horse', now);
  assert.equal(await tokenValid('media', media, 'correct horse', now), true);
  assert.equal(await tokenValid('media', media, 'correct horse', now + MEDIA_SECONDS * 1000), false);
  assert.equal(await tokenValid('session', media, 'correct horse', now), false);
  assert.equal(await passwordMatches('correct horse', 'correct horse'), true);
  assert.equal(await passwordMatches('', 'correct horse'), false);
});

test('capture dates keep the right zone', () => {
  assert.equal(dateFromName('a/VID_20240131_123456.mp4'), '2024-01-31T12:34:56');
  assert.equal(dateFromName('PXL_20240131_123456789.mp4'), '2024-01-31T12:34:56Z');
  assert.equal(dateFromName('Screenshot 2024-01-31 12.34.56.png'), '2024-01-31T12:34:56');
  assert.equal(dateFromName('20240231_123456.mp4'), undefined);
  assert.equal(dateFromName('IMG_1234.MOV'), undefined);

  const utc = { creation_time: '2024-01-31T03:34:56.000000Z' };
  assert.equal(videoDate('IMG_1.MOV', { ...utc, 'com.apple.quicktime.creationdate': '2024-01-31T12:34:56+0900' }), '2024-01-31T12:34:56+09:00');
  assert.equal(videoDate('20240131_123456.mp4', utc), '2024-01-31T12:34:56');
  assert.equal(videoDate('clip.mp4', utc), '2024-01-31T03:34:56.000Z');
  assert.equal(videoDate('clip.mp4', { creation_time: '1904-01-01T00:00:00Z' }), undefined);
});

test('the login limit counts per visitor and resets each window', async () => {
  let now = 0;
  const limiter = rateLimit(2, 1000, () => now);
  const attempt = async (key: string) => (await limiter.limit({ key })).success;
  assert.deepEqual([await attempt('a'), await attempt('a'), await attempt('a')], [true, true, false]);
  assert.equal(await attempt('b'), true);
  now = 1000;
  assert.equal(await attempt('a'), true);
});

test('recording dates are read from MP4 and QuickTime files', async () => {
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const box = (type: string, ...parts: (Buffer | string)[]) => {
    const body = Buffer.concat(parts.map((p) => Buffer.from(p as string)));
    return Buffer.concat([u32(body.length + 8), Buffer.from(type), body]);
  };
  const read = (file: Buffer) => dateTags(async (offset, length) => file.subarray(offset, offset + length), file.length);
  const mvhd = box('mvhd', u32(0), u32(Date.UTC(2023, 6, 14) / 1000 + 2082844800), Buffer.alloc(92));
  const created = { creation_time: '2023-07-14T00:00:00.000Z' };
  assert.deepEqual(await read(Buffer.concat([box('ftyp', 'mp42', u32(0)), box('moov', mvhd), box('mdat', 'x')])), created);

  const key = 'com.apple.quicktime.creationdate';
  const meta = box('meta', box('hdlr', u32(0)),
    box('keys', u32(0), u32(2), box('mdta', 'other'), box('mdta', key)),
    box('ilst', box('\0\0\0\x01', box('data', u32(1), u32(0), 'no')), box('\0\0\0\x02', box('data', u32(1), u32(0), '2023-07-14T09:00:00+0900'))));
  const apple = Buffer.concat([box('ftyp', 'qt  ', u32(0)), box('mdat', Buffer.alloc(5000)), box('moov', mvhd, box('trak', Buffer.alloc(3000)), meta)]);
  assert.deepEqual(await read(apple), { ...created, [key]: '2023-07-14T09:00:00+0900' });

  // Damaged or cut-off files have no date, and never fail or loop.
  for (let end = 0; end < apple.length; end += 7) await read(apple.subarray(0, end));
  assert.deepEqual(await read(Buffer.alloc(100, 0xff)), {});
  assert.deepEqual(await read(Buffer.alloc(100)), {});
});

test('saving tags keeps changes from other devices, and never replaces a damaged file', async () => {
  let file: string | undefined;
  let version = 0;
  const bucket = {
    get: async () => { const text = file; return text === undefined ? null : { etag: String(version), json: async () => JSON.parse(text) }; },
    put: async (key: string, value: string, { onlyIf }: { onlyIf: { etagMatches?: string } }) => {
      assert.equal(key, TAGS_KEY);
      if (onlyIf.etagMatches !== (file === undefined ? undefined : String(version))) return null;
      file = value;
      version++;
      return {};
    },
  } as unknown as Bucket;
  const change = (keys: string[], add: string[], remove: string[] = []) => changeTags(bucket, { keys, add, remove }, 1);

  // Both read "no file" before either writes.
  assert.deepEqual(await Promise.all([change(['a.mp4', 'b.mp4'], ['trip']), change(['b.mp4'], ['family'])]), [true, true]);
  assert.deepEqual([...(await readTags(bucket)).tags].sort(), [['a.mp4', ['trip']], ['b.mp4', ['family', 'trip']]]);
  await change(['a.mp4', 'b.mp4'], ['new'], ['trip']);
  await change(['a.mp4'], [], ['new']);
  assert.deepEqual([...(await readTags(bucket)).tags], [['b.mp4', ['family', 'new']]]);

  file = '{"b.mp4": ["fam';
  await assert.rejects(change(['b.mp4'], ['x']));
  assert.equal(file, '{"b.mp4": ["fam');

  assert.deepEqual(parseChange({ keys: ['a.mp4'], add: ['  big   trip '] }), { keys: ['a.mp4'], add: ['big trip'], remove: [] });
  for (const bad of [null, {}, { keys: ['.viewer/thumb/a.mp4.jpg'], add: ['x'] }, { keys: ['a.mp4'], add: [' '] }, { keys: ['a.mp4'], add: 'x' }]) {
    assert.equal(parseChange(bad), undefined);
  }
});

test('each account gets only what it was given', async () => {
  const files: Record<string, string> = {
    'open.mp4': 'x', 'shared.mp4': 'x', 'both.mp4': 'x', 'caf\u00e9.jpg': 'x', '.viewer/view/shared.mp4.mp4': 'x', '.viewer/thumb/both.mp4.jpg': 'x',
    [TAGS_KEY]: JSON.stringify({ 'shared.mp4': ['Shared'], 'both.mp4': ['secret', 'shared'], 'caf\u00e9.jpg': ['secret'] }),
  };
  // Like R2, finds a name in either Unicode form.
  const find = (key: string) => files[key.normalize('NFC')];
  const info = (key: string) => ({ key, size: 1, uploaded: new Date(0), etag: key, httpEtag: `"${key}"` });
  const bucket = {
    list: async ({ prefix }: { prefix?: string }) => ({ objects: prefix ? [] : Object.keys(files).filter((k) => !k.startsWith('.')).map(info), delimitedPrefixes: [], truncated: false }),
    head: async (key: string) => (find(key) ? info(key) : null),
    get: async (key: string) => (find(key) ? { etag: 'e', body: new Blob([find(key)!]).stream(), json: async () => JSON.parse(find(key)!) } : null),
  } as unknown as Bucket;
  const passwords = { guest: 'guest-password', friend: 'friend-password', family: 'family-password' };
  const env = {
    BUCKET: bucket, APP_PASSWORD: 'owner-password', LOGIN_LIMIT: { limit: async () => ({ success: true }) },
    ACCOUNTS: `guest;${passwords.guest};+shared:!Secret|friend;${passwords.friend};!secret | family;${passwords.family};dl`,
  };
  const as = async (password: string) => {
    const login = await handle(new Request('http://x/api/login', { method: 'POST', body: JSON.stringify({ password }) }), env, 'ip');
    const headers = { cookie: login.headers.get('set-cookie')!.split(';')[0]!, 'content-type': 'application/json' };
    return (path: string, body?: string) => handle(new Request('http://x' + path, { headers, method: body ? 'POST' : 'GET', body }), env, 'ip');
  };
  const names = async (ask: Awaited<ReturnType<typeof as>>) =>
    (await (await ask('/api/items')).json() as { items: { key: string }[] }).items.map((i) => i.key).sort();
  const [guest, friend, family] = [await as(passwords.guest), await as(passwords.friend), await as(passwords.family)];

  assert.deepEqual(await names(guest), ['shared.mp4']);
  assert.deepEqual(await names(friend), ['open.mp4', 'shared.mp4']);
  assert.equal((await names(family)).length, 4);

  const status = async (ask: typeof guest, path: string) => (await ask(path)).status;
  assert.equal(await status(guest, '/media/view/shared.mp4'), 200);
  assert.equal(await status(guest, '/media/original/open.mp4'), 404);
  assert.equal(await status(guest, '/media/thumb/both.mp4'), 404);
  assert.equal(await status(family, '/media/thumb/both.mp4'), 200);
  for (const hidden of ['caf%C3%A9.jpg', 'cafe%CC%81.jpg', 'x%2F..%2Fboth.mp4']) assert.equal(await status(friend, '/media/original/' + hidden), 404);

  // Without "dl", originals only to show a file that has no converted copy.
  assert.equal(await status(friend, '/media/original/open.mp4'), 200);
  assert.equal(await status(friend, '/media/original/open.mp4?download'), 403);
  assert.equal(await status(friend, '/media/original/shared.mp4'), 403);
  assert.equal(await status(family, '/media/original/shared.mp4?download'), 200);
  assert.equal((await family('/api/tags', '{"keys":["open.mp4"],"add":["x"]}')).status, 403);

  // With the tags unreadable, a limited account gets an error, not everything.
  files[TAGS_KEY] = '{"both';
  await assert.rejects(friend('/api/items'));
  assert.equal((await names(family)).length, 4);
});

test('doubtful account settings are refused, without quoting a password', () => {
  const owner = 'owner-password';
  const good = 'a;secret-password';
  assert.equal(readAccounts(owner, undefined).length, 1);
  assert.equal(readAccounts(owner, `${good}|b;another-password;dl,edit`).length, 3);
  for (const bad of [
    'a', ';secret-password', 'a;short', `a;${owner}`, `${good}|`, `${good}|b;secret-password`, `${good}|a;another-password`, `${good};dl;dl`,
    ...['d1', 'dl,', 'shared', '+', '+shared:', '+shared:secret', '+shared,!secret', 'edit,+shared', 'DL'].map((roles) => `${good};${roles}`),
  ]) {
    assert.throws(() => readAccounts(owner, bad), (e: Error) => e instanceof SettingsError && !/secret-password|owner-password/.test(e.message), bad);
  }

  const sees = (roles: string, ...tags: string[]) => maySee(readAccounts(owner, `${good};${roles}`)[1]!, tags);
  assert.deepEqual([sees('+a:+b', 'a'), sees('+a:+b', 'A', 'b'), sees('+a:+b', 'a', 'b', 'c')], [false, true, true]);
  assert.deepEqual([sees('+a:!x,+b', 'a'), sees('+a:!x,+b', 'a', 'x'), sees('+a:!x,+b', 'b', 'x'), sees('+a:!x,+b')], [true, false, true, false]);
  assert.deepEqual([sees('!x:!y'), sees('!x:!y', 'y'), sees('dl', 'x')], [true, false, true]);
});
