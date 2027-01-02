// A token is "<expiry>.<HMAC of purpose and expiry>", keyed by the account's
// password, so changing a password signs out every device that used it. The session cookie opens
// everything; a media token goes in video addresses and opens only /media/.
const encoder = new TextEncoder();
export const SESSION_SECONDS = 90 * 24 * 3600;
export const MEDIA_SECONDS = 24 * 3600;
export const MIN_PASSWORD = 12;

const importKey = (password: string) =>
  crypto.subtle.importKey('raw', encoder.encode('lightweight-media-viewer:' + password), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

const toHex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

export async function passwordMatches(given: string, expected: string): Promise<boolean> {
  // Comparing MACs keeps the comparison constant-time.
  const message = encoder.encode('login');
  const mac = await crypto.subtle.sign('HMAC', await importKey(given), message);
  return crypto.subtle.verify('HMAC', await importKey(expected), mac, message);
}

export type Purpose = 'session' | 'media';
// Sessions sign the bare expiry, which keeps devices signed in from before media tokens existed.
const signedText = (purpose: Purpose, expiry: string) => encoder.encode(purpose === 'session' ? expiry : `${purpose}:${expiry}`);

export async function createToken(purpose: Purpose, password: string, now = Date.now()): Promise<string> {
  const expiry = String(Math.floor(now / 1000) + (purpose === 'session' ? SESSION_SECONDS : MEDIA_SECONDS));
  return `${expiry}.${toHex(await crypto.subtle.sign('HMAC', await importKey(password), signedText(purpose, expiry)))}`;
}

export async function tokenValid(purpose: Purpose, token: string | null | undefined, password: string, now = Date.now()): Promise<boolean> {
  const m = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(token ?? '');
  if (!m || Number(m[1]) * 1000 <= now) return false;
  const mac = Uint8Array.from(m[2]!.match(/../g)!, (h) => parseInt(h, 16));
  return crypto.subtle.verify('HMAC', await importKey(password), mac, signedText(purpose, m[1]!));
}
