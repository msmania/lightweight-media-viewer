import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rateLimit } from '../src/limit.ts';
import { dateFromName, videoDate } from '../src/media.ts';
import { dateTags } from '../src/mp4.ts';
import { parseRange, resolveRange } from '../src/range.ts';
import type { Bucket } from '../src/bucket.ts';
import { changeTags, parseChange, readTags, TAGS_KEY } from '../src/tags.ts';
import { createToken, MEDIA_SECONDS, passwordMatches, SESSION_SECONDS, tokenValid } from '../src/session.ts';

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
