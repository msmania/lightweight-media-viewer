// Shared by the Worker and scripts/prepare-media.ts.

/** Everything the viewer generates lives under this prefix; originals are never changed. */
export const DERIVED = '.viewer/';
export const INDEX_PREFIX = DERIVED + 'index/';

export type MediaType = 'photo' | 'video';

export interface IndexEntry {
  size: number;
  /** ISO 8601. No zone means local wall time where it was taken. */
  taken: string;
  width: number;
  height: number;
  duration?: number;
  /** A browser-friendly copy exists. */
  view?: boolean;
}
export type IndexFile = Record<string, IndexEntry>;

const MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  avif: 'image/avif', heic: 'image/heic', heif: 'image/heif',
  // Apple's player trusts this type, and rejects a QuickTime file that is called mp4.
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime',
  webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo', '3gp': 'video/3gpp',
  mts: 'video/mp2t', m2ts: 'video/mp2t', mpg: 'video/mpeg', mpeg: 'video/mpeg', wmv: 'video/x-ms-wmv',
};

export const extension = (key: string) => /\.([^./]+)$/.exec(key)?.[1]?.toLowerCase() ?? '';
export const contentType = (key: string): string | undefined => MIME[extension(key)];
export function mediaType(key: string): MediaType | undefined {
  const mime = contentType(key);
  if (!mime) return undefined;
  return mime.startsWith('image/') ? 'photo' : 'video';
}

export const thumbKey = (key: string) => `${DERIVED}thumb/${key}.jpg`;
export const viewKey = (key: string) =>
  `${DERIVED}view/${key}.${mediaType(key) === 'video' ? 'mp4' : 'jpg'}`;

/** Reads dates such as IMG_20240131_123456, PXL_20240131_123456789 and 2024-01-31 12.34.56. */
export function dateFromName(key: string): string | undefined {
  const name = key.slice(key.lastIndexOf('/') + 1);
  const m = /(?<!\d)((?:19|20)\d\d)([-_.]?)(\d\d)\2(\d\d)[-_ T.]?(\d\d)([-_.:]?)(\d\d)\6(\d\d)/.exec(name);
  if (!m) return undefined;
  const iso = `${m[1]}-${m[3]}-${m[4]}T${m[5]}:${m[7]}:${m[8]}`;
  const parsed = new Date(iso + 'Z');
  if (Number.isNaN(+parsed) || parsed.toISOString().slice(0, 19) !== iso) return undefined;
  // Pixel phones name files in UTC; other cameras use local time.
  return name.startsWith('PXL_') ? iso + 'Z' : iso;
}

/** Best capture date for a video, given its container tags. */
export function videoDate(key: string, tags: Record<string, string>): string | undefined {
  const apple = tags['com.apple.quicktime.creationdate'];
  if (apple && !Number.isNaN(Date.parse(fixOffset(apple)))) return fixOffset(apple);
  const named = dateFromName(key);
  if (named && !named.endsWith('Z')) return named;
  const created = tags['creation_time'];
  // Cameras with no clock write the container epoch (1904) or the Unix one.
  if (created && Date.parse(created) > Date.UTC(1990, 0)) return new Date(created).toISOString();
  return named;
}

/** Apple writes +0900, which not every Date parser accepts. */
const fixOffset = (s: string) => s.replace(/([+-]\d\d)(\d\d)$/, '$1:$2');
