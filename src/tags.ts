// Tags live in one file in the bucket: {"<key>": ["<tag>", ...]}.
import type { Bucket } from './bucket.ts';
import { DERIVED, mediaType } from './media.ts';

export const TAGS_KEY = DERIVED + 'tags.json';
export const MAX_TAG = 50;
const ATTEMPTS = 6;

export interface TagChange {
  keys: string[];
  add: string[];
  remove: string[];
}

/** R2 finds a file by either way of writing an accented letter, so tags must too. */
export const tagKey = (key: string) => key.normalize('NFC');

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((v) => typeof v === 'string') ? value : undefined;
const cleanTag = (tag: string) => tag.normalize('NFC').replace(/\s+/g, ' ').trim();

/** Undefined when the request makes no sense. */
export function parseChange(body: unknown): TagChange | undefined {
  const given = (body ?? {}) as Record<string, unknown>;
  const [keys, add, remove] = [strings(given.keys), strings(given.add ?? []), strings(given.remove ?? [])];
  if (!keys?.every((k) => mediaType(k) && !k.startsWith(DERIVED)) || !add || !remove) return undefined;
  const change = { keys, add: add.map(cleanTag), remove };
  return change.add.every((t) => t && t.length <= MAX_TAG) ? change : undefined;
}

/** Throws when the file is damaged, so that a save never replaces it with an empty one. */
export async function readTags(bucket: Bucket): Promise<{ tags: Map<string, string[]>; etag?: string }> {
  const object = await bucket.get(TAGS_KEY);
  if (!object) return { tags: new Map() };
  const file = await object.json<unknown>();
  if (!file || typeof file !== 'object' || !Object.values(file).every(strings)) throw new Error(`${TAGS_KEY} is damaged`);
  return { tags: new Map(Object.entries(file as Record<string, string[]>).map(([key, tags]) => [tagKey(key), tags])), etag: object.etag };
}

/** Each save only applies its own change, so two devices saving at once both count. False when it kept losing the race. */
export async function changeTags(bucket: Bucket, { keys, add, remove }: TagChange, pause = 200): Promise<boolean> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, pause * attempt * (1 + Math.random())));
    const { tags, etag } = await readTags(bucket);
    for (const key of keys.map(tagKey)) {
      const left = new Set((tags.get(key) ?? []).filter((t) => !remove.includes(t)).concat(add));
      if (left.size) tags.set(key, [...left].sort());
      else tags.delete(key);
    }
    const onlyIf = etag ? { etagMatches: etag } : { etagDoesNotMatch: '*' };
    if (await bucket.put(TAGS_KEY, JSON.stringify(Object.fromEntries(tags)), { onlyIf })) return true;
  }
  return false;
}
