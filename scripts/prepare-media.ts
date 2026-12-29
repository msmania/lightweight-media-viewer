// Makes thumbnails and browser-friendly copies for a local folder, inside its
// .viewer/ subfolder. Upload the whole folder afterwards. Originals are only read.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import exifr from 'exifr';
import sharp from 'sharp';
import { dateFromName, extension, INDEX_PREFIX, mediaType, thumbKey, videoDate, viewKey, type IndexEntry, type IndexFile } from '../src/media.ts';

const run = promisify(execFile);
const ffmpeg = (...args: string[]) => run('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { maxBuffer: 1 << 26 });

const folder = process.argv[2];
if (!folder) {
  console.error('Usage: npm run prepare-media -- <folder that you upload to the bucket>');
  process.exit(1);
}
const root = resolve(folder);
const local = (key: string) => join(root, ...key.split('/'));

const filters = await run('ffmpeg', ['-hide_banner', '-filters']).then((r) => r.stdout, () => null);
if (filters === null || !(await run('ffprobe', ['-version']).then(() => true, () => false))) {
  console.error('ffmpeg and ffprobe are needed. Windows: winget install Gyan.FFmpeg');
  process.exit(1);
}
const canTonemap = /\bzscale\b/.test(filters);

const known: IndexFile = {};
const indexDir = local(INDEX_PREFIX);
if (existsSync(indexDir)) {
  for (const name of (await readdir(indexDir)).filter((n) => n.endsWith('.json')).sort()) {
    Object.assign(known, JSON.parse(await readFile(join(indexDir, name), 'utf8')));
  }
}

// Each run writes its own index file, so runs on different computers never overwrite each other.
const added: IndexFile = {};
const indexFile = join(indexDir, new Date().toISOString().replace(/[:.]/g, '-') + '.json');
const saveIndex = () => atomically(indexFile, (tmp) => writeFile(tmp, JSON.stringify(added)));

const todo: { key: string; size: number; mtime: Date }[] = [];
let ready = 0;
for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || entry.name.startsWith('.')) continue;
  const path = join(entry.parentPath, entry.name);
  const key = relative(root, path).split(sep).join('/');
  if (key.startsWith('.viewer/') || !mediaType(key)) continue;
  const { size, mtime } = await stat(path);
  if (known[key.normalize('NFC')]?.size === size) ready++;
  else todo.push({ key, size, mtime });
}
console.log(`${ready} already prepared, ${todo.length} to do`);

const failures: string[] = [];
let done = 0;
const queue = todo.values();
async function worker() {
  for (const { key, size, mtime } of queue) {
    try {
      const details = mediaType(key) === 'video' ? await prepareVideo(key) : await preparePhoto(key);
      added[key.normalize('NFC')] = { size, ...details, taken: details.taken ?? mtime.toISOString() };
      console.log(`[${++done}/${todo.length}] ${key}${details.view ? ' (converted)' : ''}`);
      if (done % 20 === 0) await saveIndex();
    } catch (error) {
      failures.push(key);
      console.error(`[${++done}/${todo.length}] FAILED ${key}: ${error instanceof Error ? error.message.trim() : error}`);
    }
  }
}
await Promise.all([worker(), worker()]);
if (Object.keys(added).length) await saveIndex();
if (failures.length) {
  console.error(`\n${failures.length} failed and will be retried next time:\n  ${failures.join('\n  ')}`);
  process.exitCode = 1;
}

type Details = Omit<IndexEntry, 'size' | 'taken'> & { taken?: string };

async function preparePhoto(key: string): Promise<Details> {
  const source = local(key);
  // Given a path, exifr leaves the file open, which newer Node versions treat as fatal.
  const exif = await exifr.parse(await readFile(source), { pick: ['DateTimeOriginal', 'CreateDate', 'OffsetTimeOriginal'], reviveValues: false }).catch(() => undefined);
  const heic = ['heic', 'heif'].includes(extension(key));
  const decoded = local(thumbKey(key)) + '.decoded.png';
  try {
    if (heic) {
      await mkdir(dirname(decoded), { recursive: true });
      await ffmpeg('-i', source, '-frames:v', '1', '-update', '1', decoded);
    }
    const input = heic ? decoded : source;
    const { width, height, orientation = 1 } = await sharp(input).metadata();
    const jpeg = (out: string, w: number, h: number, quality: number) =>
      atomically(out, (tmp) => sharp(input).rotate().resize(w, h, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#fff' }).jpeg({ quality }).toFile(tmp));
    await jpeg(local(thumbKey(key)), 1200, 360, 75);
    const view = heic || (extension(key) !== 'gif' && (await stat(source)).size > 1_500_000);
    if (view) await jpeg(local(viewKey(key)), 2560, 2560, 82);
    const turned = orientation >= 5;
    return {
      taken: exifDate(exif) ?? dateFromName(key),
      width: turned ? height : width,
      height: turned ? width : height,
      ...(view && { view }),
    };
  } finally {
    await rm(decoded, { force: true });
  }
}

/** EXIF "2024:01:31 12:34:56" to ISO. */
function exifDate(exif: Record<string, unknown> | undefined): string | undefined {
  const m = /^(\d{4}):(\d\d):(\d\d) (\d\d:\d\d:\d\d)/.exec(String(exif?.DateTimeOriginal ?? exif?.CreateDate ?? ''));
  if (!m) return undefined;
  const offset = /^[+-]\d\d:\d\d$/.exec(String(exif?.OffsetTimeOriginal ?? ''))?.[0] ?? '';
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}${offset}`;
  return Number.isNaN(Date.parse(iso)) ? undefined : iso;
}

async function prepareVideo(key: string): Promise<Details> {
  const source = local(key);
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_format', '-show_streams', '-of', 'json', source]);
  const { format, streams } = JSON.parse(stdout);
  const video = streams[0];
  if (!video) throw new Error('No video track');
  const rotation = video.side_data_list?.find((d: { rotation?: number }) => d.rotation !== undefined)?.rotation ?? 0;
  const turned = Math.abs(rotation) % 180 === 90;
  const duration = Number(format.duration) || 0;

  const hdr = ['smpte2084', 'arib-std-b67'].includes(video.color_transfer);
  const toSdr = hdr && canTonemap
    ? ['zscale=t=linear:npl=203', 'format=gbrpf32le', 'zscale=p=bt709', 'tonemap=mobius:desat=0', 'zscale=t=bt709:m=bt709:r=tv']
    : [];

  await atomically(local(thumbKey(key)), (tmp) =>
    ffmpeg('-ss', String(Math.min(1, duration / 2)), '-i', source, '-map', '0:v:0', '-frames:v', '1', '-update', '1',
      '-vf', ["scale=-2:'min(360,ih)'", ...toSdr, 'format=yuvj420p'].join(','), '-q:v', '4', '-f', 'mjpeg', tmp));

  const playable = video.codec_name === 'h264' && ['yuv420p', 'yuvj420p'].includes(video.pix_fmt) && ['mp4', 'm4v', 'mov'].includes(extension(key));
  if (!playable) {
    // At most 1080p, measured on the short side.
    const scale = "scale='if(gt(iw,ih),-2,2*trunc(min(1080,iw)/2))':'if(gt(iw,ih),2*trunc(min(1080,ih)/2),-2)'";
    await atomically(local(viewKey(key)), (tmp) =>
      ffmpeg('-i', source, '-map', '0:v:0', '-map', '0:a:0?', '-vf', [scale, ...toSdr, 'format=yuv420p'].join(','),
        '-c:v', 'libx264', '-preset', 'fast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', '-f', 'mp4', tmp));
  }
  return {
    taken: videoDate(key, { ...video.tags, ...format.tags }),
    width: turned ? video.height : video.width,
    height: turned ? video.width : video.height,
    duration: Math.round(duration),
    ...(!playable && { view: true }),
  };
}

/** Writes through a temporary file, so an interrupted run never leaves half a file behind. */
async function atomically(path: string, write: (tmp: string) => Promise<unknown>) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.tmp';
  try {
    await write(tmp);
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}
