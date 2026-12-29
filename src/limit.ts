/** Allows `limit` calls per key in each fixed window. Stands in for Cloudflare's rate limiter. */
export function rateLimit(limit: number, periodMs: number, now = Date.now) {
  let window = 0;
  let counts = new Map<string, number>();
  return {
    async limit({ key }: { key: string }) {
      const current = Math.floor(now() / periodMs);
      if (current !== window) {
        window = current;
        counts = new Map();
      }
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return { success: count <= limit };
    },
  };
}
