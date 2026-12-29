import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rateLimit } from '../src/limit.ts';
import { dateFromName, videoDate } from '../src/media.ts';
import { parseRange, resolveRange } from '../src/range.ts';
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
