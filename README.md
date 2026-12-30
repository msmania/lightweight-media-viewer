# lightweight-media-viewer

A small private photo and video viewer for a Cloudflare R2 bucket: a timeline
by month, a full-screen viewer with swiping, and one password. It runs as one
Cloudflare Worker or as a container, with no database.

- The bucket is the source of truth. Whatever you upload appears. The viewer
  writes one file to it, `.viewer/tags.json`, and only when you edit tags.
- `prepare-media` runs on your computer. It makes thumbnails, reads capture
  dates, and converts what browsers often cannot play (HEVC, HDR, HEIC) into
  copies. Everything it makes goes into `.viewer/`; originals are not changed.

## Set up on Cloudflare

Needs [Node](https://nodejs.org) 22.18 or later, and ffmpeg (Windows:
`winget install Gyan.FFmpeg`).

1. `npm install`
2. Put your bucket's name in `wrangler.jsonc` (`bucket_name`).
3. `npx wrangler login`
4. `npm run deploy`, which prints the address of the site
5. Optional: change the site's title (`APP_TITLE` in `wrangler.jsonc`)
6. `npx wrangler secret put APP_PASSWORD`, with a long random password (12
   characters at least). Until it is set, the site refuses every request.

Changing the password signs out every device. Keep the bucket itself private:
leave its `r2.dev` address and custom domains off.

## Or run the container

`ghcr.io/msmania/lightweight-media-viewer:latest` runs on amd64 and arm64. It
listens for HTTP on port 8080, stores nothing, and needs these variables:

| Variable | Value |
| --- | --- |
| `APP_PASSWORD` | A long random password, 12 characters at least |
| `S3_ENDPOINT` | `https://<account id>.r2.cloudflarestorage.com` |
| `S3_BUCKET` | Your bucket's name |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | From an R2 API token with **Object Read & Write**, limited to this bucket. **Object Read only** also works, but then tags cannot be saved |
| `APP_TITLE` | Optional: the site's title, instead of "Photos" |

```
docker run -p 8080:8080 --env-file .env ghcr.io/msmania/lightweight-media-viewer
```

`PORT` changes the port. Put it behind HTTPS: browsers keep the login cookie
only on HTTPS addresses (and, in most, on `localhost`). Behind a proxy, the
limit of 10 login attempts a minute is shared by everyone who uses the proxy.

## Add photos and videos

```
npm run prepare-media -- /path/to/gphotos-videos
rclone copy /path/to/gphotos-videos r2:video-archive --progress
```

Use the same folder that you upload, so the paths match. Running it again only
handles new files. Files uploaded without it still appear, with the
recording date stored in each MP4 or MOV, but videos have no thumbnail and may
not play in every browser. Google Photos' "Storage saver"
turns videos into VP9, which iPhones may not play, so those need this step.

Unzip each download into its own subfolder. Phones reuse names such as
`IMG_0001.MOV`, and a second file with the same path replaces the first.

On Cloudflare, one visit reads the dates of at most 200 such videos; reload for
more. The container has no limit.

Converted copies count toward storage. They are at most 1080p; the download
button always gives the original.

### Videos from Google Photos

`scripts/vp9-to-h264.sh` does the whole job for a folder of videos, on Linux or
WSL with ffmpeg and rclone. It does not need Node.

```
scripts/vp9-to-h264.sh /path/to/videos r2:video-archive/videos
```

It converts VP9 videos to H.264 in `/path/to/videos-h264`, makes thumbnails, and
uploads what the bucket does not have yet. Unlike `prepare-media`, it uploads the
converted video instead of the VP9 one, and leaves HEVC videos as they are.

## Tags

Press **Select**, choose files (Shift-click takes a range, **Select all** takes
everything the current filters show), then **Edit tags**. A dash means that only
some of the files have the tag. The tags in the header filter the page; with
several chosen, only files that have all of them show.

Tags belong to a file's path, so moving or renaming a file in the bucket loses
them. Unlike the rest of `.viewer/`, `tags.json` cannot be made again: keep it if
you clear that folder.

## Develop

Put `APP_PASSWORD="..."` in `.dev.vars` and run `npm run dev`, which uses a
local, empty bucket. Checks: `npm run typecheck` and `npm test`.

`npm start` runs the container's server without Docker, given the same variables.

## License

[MIT](LICENSE)
