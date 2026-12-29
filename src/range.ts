export type ByteRange = { offset: number; length?: number } | { suffix: number };

/**
 * Parses a Range header. Returns undefined for anything that should be answered
 * with the whole file (absent, malformed, or several ranges), as RFC 9110 allows.
 */
export function parseRange(header: string | null): ByteRange | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!m || (!m[1] && !m[2])) return undefined;
  if (!m[1]) return { suffix: Number(m[2]) };
  const offset = Number(m[1]);
  if (!m[2]) return { offset };
  const end = Number(m[2]);
  return end < offset ? undefined : { offset, length: end - offset + 1 };
}

/** First and last byte to send, or null when the range is outside the file. */
export function resolveRange(range: ByteRange, size: number): { start: number; end: number } | null {
  if ('suffix' in range) {
    if (range.suffix === 0 || size === 0) return null;
    return { start: Math.max(0, size - range.suffix), end: size - 1 };
  }
  if (range.offset >= size) return null;
  const end = range.length === undefined ? size - 1 : Math.min(size, range.offset + range.length) - 1;
  return { start: range.offset, end };
}
