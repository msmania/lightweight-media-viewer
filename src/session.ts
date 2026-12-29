// The session cookie is "<expiry>.<HMAC of expiry>", keyed by the password, so
// changing the password signs every device out.
const encoder = new TextEncoder();
export const SESSION_SECONDS = 90 * 24 * 3600;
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

export async function createSession(password: string, now = Date.now()): Promise<string> {
  const expiry = String(Math.floor(now / 1000) + SESSION_SECONDS);
  return `${expiry}.${toHex(await crypto.subtle.sign('HMAC', await importKey(password), encoder.encode(expiry)))}`;
}

export async function sessionValid(token: string | undefined, password: string, now = Date.now()): Promise<boolean> {
  const m = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(token ?? '');
  if (!m || Number(m[1]) * 1000 <= now) return false;
  const mac = Uint8Array.from(m[2]!.match(/../g)!, (h) => parseInt(h, 16));
  return crypto.subtle.verify('HMAC', await importKey(password), mac, encoder.encode(m[1]!));
}
