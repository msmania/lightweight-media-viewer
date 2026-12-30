// Reads the recording date from an MP4 or QuickTime file by fetching only the
// few parts that hold it, not the video.

export type Read = (offset: number, length: number) => Promise<Uint8Array>;

interface Box { type: string; start: number; body: number; end: number }

const MAC_EPOCH = Date.UTC(1904, 0);
const MAX_MOOV = 8 << 20;
const text = (b: Uint8Array, from: number, to: number) => new TextDecoder().decode(b.subarray(from, to));
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

/** The box that starts at `at`, or undefined when there is no sound one. */
function boxAt(b: Uint8Array, at: number, limit: number): Box | undefined {
  if (at + 8 > b.length) return undefined;
  const v = view(b);
  let size = v.getUint32(at);
  let body = at + 8;
  if (size === 1) {
    if (at + 16 > b.length) return undefined;
    size = Number(v.getBigUint64(at + 8));
    body += 8;
  } else if (size === 0) {
    size = limit - at;
  }
  return size < body - at || at + size > limit ? undefined : { type: text(b, at + 4, at + 8), start: at, body, end: at + size };
}

function* boxes(b: Uint8Array, from: number, to: number): Generator<Box> {
  for (let box = boxAt(b, from, to); box; box = boxAt(b, box.end, to)) yield box;
}

/** The date tags, named as ffprobe names them. Empty when the file has none. */
export async function dateTags(read: Read, size: number): Promise<Record<string, string>> {
  let quicktime = false;
  // The film's description is before or after the picture data, among few other boxes.
  for (let at = 0, n = 0; at < size && n < 20; n++) {
    const head = await read(at, Math.min(256, size - at));
    const found = boxAt(head, 0, size - at);
    if (!found) return {};
    if (found.type === 'ftyp') quicktime = text(head, found.body, found.body + 4) === 'qt  ';
    if (found.type === 'moov') {
      // Only Apple's own files have more than the header's date: the local time and zone.
      const length = quicktime && found.end <= MAX_MOOV ? found.end : head.length;
      const moov = length > head.length ? await read(at, length) : head;
      return { ...headerDate(moov, found), ...appleDate(moov, found) };
    }
    at += found.end;
  }
  return {};
}

function headerDate(b: Uint8Array, moov: Box): Record<string, string> {
  // Looks at the first box only, which is where every known writer puts it.
  const box = boxAt(b, moov.body, moov.end);
  if (box?.type !== 'mvhd' || box.body + 12 > b.length) return {};
  const seconds = b[box.body] === 1 ? Number(view(b).getBigUint64(box.body + 4)) : view(b).getUint32(box.body + 4);
  const date = new Date(MAC_EPOCH + seconds * 1000);
  return Number.isNaN(+date) ? {} : { creation_time: date.toISOString() };
}

function appleDate(b: Uint8Array, moov: Box): Record<string, string> {
  if (moov.end > b.length) return {};
  const name = 'com.apple.quicktime.creationdate';
  const meta = [...boxes(b, moov.body, moov.end)].find((x) => x.type === 'meta');
  if (!meta) return {};
  const parts = [...boxes(b, meta.body, meta.end)];
  const keys = parts.find((x) => x.type === 'keys');
  const values = parts.find((x) => x.type === 'ilst');
  if (!keys || !values) return {};
  // Keys are a counted list of boxes; each value's type is the number of its key.
  const number = [...boxes(b, keys.body + 8, keys.end)].findIndex((x) => text(b, x.body, x.end) === name) + 1;
  for (const value of number ? boxes(b, values.body, values.end) : []) {
    if (view(b).getUint32(value.start + 4) !== number) continue;
    const data = boxAt(b, value.body, value.end);
    if (data?.type === 'data') return { [name]: text(b, data.body + 8, data.end) };
  }
  return {};
}
