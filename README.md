# lightweight-media-viewer

A small private photo and video viewer for a Cloudflare R2 bucket: a timeline
by month, a full-screen viewer with swiping, and one password. It runs as one
Cloudflare Worker, with no server and no database.

- The bucket is the source of truth. Whatever you upload appears; the Worker
  never writes to the bucket.
- `prepare-media` runs on your computer. It makes thumbnails, reads capture
  dates, and converts what browsers often cannot play (HEVC, HDR, HEIC) into
  copies. Everything it makes goes into `.viewer/`; originals are not changed.

## Set up

Needs [Node](https://nodejs.org) 22.18 or later, and ffmpeg (Windows:
`winget install Gyan.FFmpeg`).

1. `npm install`
2. Put your bucket's name in `wrangler.jsonc` (`bucket_name`).
3. `npx wrangler login`
4. `npm run deploy`, which prints the address of the site
5. `npx wrangler secret put APP_PASSWORD`, with a long random password (12
   characters at least). Until it is set, the site refuses every request.

Changing the password signs out every device. Keep the bucket itself private:
leave its `r2.dev` address and custom domains off.

## Add photos and videos

```
npm run prepare-media -- /path/to/gphotos-videos
rclone copy /path/to/gphotos-videos r2:video-archive --progress
```

Use the same folder that you upload, so the paths match. Running it again only
handles new files. Files uploaded without it still appear, but videos have no
thumbnail and may not play in every browser.

Unzip each download into its own subfolder. Phones reuse names such as
`IMG_0001.MOV`, and a second file with the same path replaces the first.

Converted copies count toward storage. They are at most 1080p; the download
button always gives the original.

## Develop

Put `APP_PASSWORD="..."` in `.dev.vars` and run `npm run dev`, which uses a
local, empty bucket. Checks: `npm run typecheck` and `npm test`.
