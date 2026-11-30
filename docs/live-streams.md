# Live & streams

**Live & streams** lets you watch a video or live stream through ClipFeed right
away, without waiting for a full download, and optionally record it into your
library while you watch. It works with YouTube and Rumble pages (including live
streams), other pages yt-dlp can read, and direct HLS (`.m3u8`), DASH (`.mpd`) or
media-file links. The [ClipFeed Companion extension](chrome-extension.md) uses
the same backend sessions, so streams sent from the browser appear here too.

FFmpeg must be on the backend's PATH for playback and recording. Without it,
starting playback or a recording reports *FFmpeg is required for streaming*.

## Using the screen

Open **Live & streams** in the sidebar (route `#/live`).

1. Paste a link: a video page, a live stream page, or a direct `.m3u8`, `.mpd`
   or video URL.
2. Choose **Best available**, **1080p**, **720p**, or **480p**. Quality is a
   preference limited by the formats the source offers.
3. Select **Watch now** to start playback, or **Watch & record** to also record
   it into your library from the start.

The page opens the session at `#/live/<session id>` and plays it in an inline
player:

- **Live streams** show a **LIVE** badge and no seek bar. **Go live** reconnects
  at the live edge, for example after the connection dropped or the browser
  paused.
- **Finished videos** (VOD) have a seek bar plus **-10** and **+30** buttons.
  Seeking restarts the stream from the chosen time (`?start=<seconds>`).
- Errors show a message with **Try again**. If the session no longer exists
  (it was stopped, or ClipFeed restarted), the page says so and links back to
  the session list.

The **Sessions** list refreshes every 3 seconds while the page is visible and
pauses in background tabs. Each row shows the title, source website, a LIVE
badge, status, viewer count, whether it came from the extension, and recording
size and duration. Row actions:

- **Watch** opens the session in the player.
- **Record** / **Stop recording** starts or stops a recording.
- **Open in library** appears once a recording has been saved, and opens it in
  Watch.
- **Copy HLS link** (copy icon) appears for HLS sessions. See
  [External players](#external-players-vlc-and-others).
- **Stop session** (close icon) stops all playback for the session. A recording
  in progress is saved to the library, not discarded.

Session statuses are **Ready**, **Recording**, **Saving recording**, **Ended**,
**Failed**, and **Stopped**.

## How playback works

When you start a session, the backend resolves the link once:

- **Page links** (YouTube, Rumble, and any other site yt-dlp supports) are
  resolved with yt-dlp, using the same browser-cookie or exported-cookie-file
  settings as normal downloads. Resolution times out after 45 seconds.
- **Direct `.m3u8` links** are fetched and checked. For an HLS master playlist,
  ClipFeed picks the variant matching the requested quality, plus its separate
  audio rendition when there is one.
- **Direct `.mpd` links** are fetched and checked as DASH manifests.
- **Direct media files** (`.mp4`, `.webm`, `.mkv`, `.ts`, `.m4a`, `.mp3`, and
  similar) are played as they are.

Each viewer gets its own FFmpeg process that copies the source's audio and video,
without re-encoding, into a fragmented MP4 that the browser's native `<video>`
element plays (`/api/streams/<id>/live.mp4`). Playback starts as soon as the
first fragments arrive. The FFmpeg process is stopped when the viewer
disconnects, normally within about a second. If no data arrives within
90 seconds, the request ends with an error.

Some sources expire their media addresses after a while (YouTube does). For
sessions resolved through yt-dlp, ClipFeed resolves the page again when the
stored addresses are older than 20 minutes, before it starts a new viewer or
recording or serves the HLS playlist.

Sessions are kept in memory. They are lost when the backend restarts, and every
FFmpeg process is stopped when the backend shuts down normally.

## Recording

**Watch & record**, **Record**, the extension's **Record live** actions, and
`POST /api/streams/{id}/record` all start a recording. A recording:

- Creates a library item right away. It appears in **Downloads** as downloading,
  stage *recording*, with the number of bytes recorded so far. The item's
  connector is `stream` and its source URL is the page URL (or the stream URL
  when there is no page).
- Is written as a fragmented MP4, so even an abrupt stop leaves a playable file.
- Ends when you select **Stop recording** or **Stop session**, when a live
  stream ends, or when a finite video has been fully recorded. A stop request
  asks FFmpeg to finish gracefully, so the end of the file is written properly.
- Is then saved: ClipFeed rewrites the file as a regular MP4 and runs the same
  checks as uploaded media (ffprobe, duration, and thumbnail). The item then
  becomes ready in your library. If saving fails, the item shows as failed with
  the reason.

Only one recording can run per session; starting a second one is rejected.
Deleting the library item while it is recording stops the recorder and removes
its files. If ClipFeed shuts down during a recording, the partial file is kept
in the item's media folder and the item is marked failed with a message
explaining this.

Recordings follow your normal video expiration settings, like any other
download.

## External players (VLC and others)

For HLS sessions, **Copy HLS link** copies the playlist address
`/api/streams/<id>/index.m3u8`. Open it in VLC (**Media → Open Network
Stream**), mpv, or another HLS player.

- In the web app, the link uses the address of the app itself, for example
  `http://127.0.0.1:5173/api/streams/<id>/index.m3u8`. The app (the Vite dev
  server or the packaged `server.exe`) forwards `/api` to the backend, so the
  link works only while the app is running. To bypass the app, replace the app
  address with the backend address, for example
  `http://127.0.0.1:8000/api/streams/<id>/index.m3u8`.
- In the extension's player, the link uses the backend address set in the
  extension. The link shows only when the
session's `kind` is `hls`, which covers direct `.m3u8` links and many live
streams. Videos that yt-dlp resolves into separate video and audio files
(`adaptive`, common for YouTube videos that are not live), DASH, and plain media
files have no HLS link. Play those in ClipFeed or open the MP4 address
(`/api/streams/<id>/live.mp4`) in a player that supports HTTP streams.

ClipFeed rewrites every address in the playlist, including variant playlists,
segments, encryption keys, and initialization sections, to an opaque link under
`/api/streams/<id>/proxy/`. These addresses are relative to the host in the
link, so external players fetch everything through that same address and
ClipFeed adds the session's request headers. Players on other devices need
network access to the address in the link (the app or the backend). The link
stops working when the session is stopped or the backend restarts.

## Limits

| Limit | Default | Environment variable |
| --- | --- | --- |
| Open (not ended or stopped) sessions | 8 | `STREAMS_MAX_SESSIONS` |
| Recordings running at once | 2 | `STREAMS_MAX_RECORDINGS` |
| Simultaneous viewers of one session | 4 | `STREAMS_MAX_VIEWERS` |
| Page resolution through yt-dlp | 45 seconds | (fixed) |
| Wait for the first stream bytes | 90 seconds | (fixed) |
| Re-resolve yt-dlp addresses after | 20 minutes | (fixed) |

Requests over a limit return HTTP 429 with a message such as *At most 8 streams
can be open at once. Stop one first.* Limits must be positive whole numbers;
invalid values use the defaults. A stopped session no longer counts. Up to 64
sessions are kept in the list, and the oldest ended sessions are removed first.

## Environment variables

Set these in `.env` or the environment before starting the backend:

- `STREAMS_MAX_SESSIONS`, `STREAMS_MAX_RECORDINGS`, `STREAMS_MAX_VIEWERS`: the
  limits above.
- `STREAMS_ALLOW_PRIVATE_HOSTS=1`: allow sources on loopback, private (LAN),
  link-local, and other non-public addresses, such as a camera on your network.
  Off by default; see [Security](#security).
- `FRONTEND_PUBLIC_URL`: the address of the ClipFeed web app, for example
  `http://127.0.0.1:5173`. It is reported to the browser extension through
  `GET /api/extension/info` so it can open sessions and recordings in the app.
  When it is not set, the backend reports the app address that `run.py` or
  `server.exe` chose (`FRONTEND_URL`), so set it only when that address is not
  reachable from the browser, for example behind a reverse proxy.
- `MAX_UPLOAD_BYTES`: the existing upload limit, also reported to the extension.

## Security

- **No authentication.** Like the rest of ClipFeed, the stream API has no login.
  Anyone who can reach the backend can create, watch, record, and stop sessions.
  The development runner listens on all network adapters (`0.0.0.0`) by
  default, so this includes other devices on your network. The backend also
  accepts requests from any web origin (CORS). Use `--host 127.0.0.1` when you
  do not need LAN access.
- **Private-network guard.** ClipFeed refuses links whose host resolves to a
  loopback, private, link-local, multicast, or reserved address (HTTP 400). The
  check is repeated for every request made for a session: playlists, segments,
  keys, and each redirect step, up to five redirects. Connections go to the
  address that was checked, so a DNS change between check and use cannot redirect
  them. FFmpeg never contacts sources directly: it reads through a relay on
  `127.0.0.1` inside the backend that applies the same checks and rewrites
  manifests so every address points back to the relay. Proxy and relay links
  are signed per session, so they cannot be edited to fetch other addresses.
  `STREAMS_ALLOW_PRIVATE_HOSTS=1` turns this guard off.
  yt-dlp's own page requests are not covered: the page address is checked before
  yt-dlp runs, but yt-dlp then fetches what it needs itself.
- **Request headers.** A session accepts only `Referer`, `Origin`,
  `User-Agent`, `Cookie`, and `Authorization`. Other names are dropped, and values
  over 8192 characters or with line breaks are rejected. `Cookie` and
  `Authorization` are sent only to the host of the link you gave and its
  subdomains, never to other sites or CDNs, and never from an `https` source to
  an `http` address. Cookies that yt-dlp provides keep their own domain scope.
  ClipFeed does not log cookie or authorization values.
- **DRM.** DRM-protected media (Widevine, FairPlay, PlayReady) is not supported.
  ClipFeed reports that the video or stream is protected by DRM and does not
  play, record, or circumvent it. HLS encrypted with a plain AES-128 key, which
  needs no license server, is not DRM and plays normally.

## Errors you may see

- *This live stream has not started yet. Try again when it is live.*: YouTube
  and other scheduled streams before they begin.
- *Use a single video link instead of a playlist or channel.*
- *The page did not provide a playable stream.* or a yt-dlp message: the page
  could not be resolved. Check the [download settings](../README.md#connectors-and-download-lifecycle)
  for browser cookies or an exported cookie file when a site requires sign-in.
- *The … points to a local or private network address, which is blocked.*: see
  `STREAMS_ALLOW_PRIVATE_HOSTS`.
- *The stream did not start within 90 seconds.*: the source sent no data.

## API

Base path `/api/streams`. Errors return `{"detail": "<message>"}`.

| Method | Endpoint | Purpose |
| --- | --- | --- |
| POST | `/api/streams` | Create a session; 201 with the session, 400 invalid or blocked URL, 422 resolution failed, 429 limit reached |
| GET | `/api/streams` | List sessions, newest first |
| GET | `/api/streams/{id}` | One session, or 404 |
| DELETE | `/api/streams/{id}` | Stop viewers and remove the session; a running recording is saved to the library. Returns `{"stopped": true}` |
| POST | `/api/streams/{id}/record` | Start recording; 409 already recording or session ended, 429 recording limit |
| POST | `/api/streams/{id}/record/stop` | Stop recording gracefully and save it; 409 when not recording |
| GET | `/api/streams/{id}/live.mp4[?start=<seconds>]` | Fragmented MP4 playback (`Cache-Control: no-store`). `start` (0 to 7 days) applies to VOD only and is ignored for live streams |
| GET | `/api/streams/{id}/index.m3u8` | Rewritten HLS playlist; 404 unless the session kind is `hls` |
| GET | `/api/streams/{id}/proxy/{token}` | Proxied playlist, segment, or key. Forwards `Range` and the content type, length, and range headers. Unknown token 404, blocked address 403, upstream 5xx 502 |
| GET | `/api/extension/info` | Discovery for the browser extension: app name, versions, `frontend_url`, capabilities (including whether FFmpeg is on PATH), and limits |

Create body (unknown fields are rejected):

```json
{
  "url": "https://www.youtube.com/watch?v=…",
  "page_url": null,
  "title": null,
  "thumbnail_url": null,
  "kind": "auto",
  "headers": {"Referer": "https://example.com/"},
  "is_live": null,
  "quality": "best",
  "record": false,
  "source": "app"
}
```

- `url` (required, at most 4000 characters): a page URL or a direct
  manifest/media URL.
- `kind`: `auto` (default) classifies by extension: `.m3u8` is HLS, `.mpd` is
  DASH, media extensions are progressive, and anything else is a page resolved by
  yt-dlp. `page`, `hls`, `dash`, and `progressive` force a type.
- `page_url`: the page the media came from, used for display and as the
  recording's source URL.
- `is_live`: a hint. The resolved result wins when the source reports it.
- `quality`: `best`, `1080p`, `720p`, or `480p`.
- `record`: `true` starts recording immediately. If the recording cannot start
  (for example, the limit is reached), the session is still created and its
  `error` explains why.
- `source`: `app` or `extension`.

Session response:

```json
{
  "id": "3f2c…",
  "title": "Example live stream",
  "page_url": "https://www.youtube.com/watch?v=…",
  "source_url": "https://www.youtube.com/watch?v=…",
  "thumbnail_url": "https://…",
  "kind": "hls",
  "is_live": true,
  "source": "app",
  "status": "recording",
  "error": null,
  "created_at": 1795000000.0,
  "updated_at": 1795000042.0,
  "viewers": 1,
  "duration": null,
  "playback": {
    "mp4": "/api/streams/3f2c…/live.mp4",
    "hls": "/api/streams/3f2c…/index.m3u8"
  },
  "recording": {
    "video_id": "…",
    "status": "recording",
    "bytes": 10485760,
    "started_at": 1795000010.0,
    "duration_seconds": 32.0,
    "error": null
  }
}
```

- `kind` is `hls`, `dash`, `progressive`, or `adaptive` (separate video and audio
  addresses from yt-dlp).
- `status` is `ready`, `recording`, `finalizing`, `ended`, `failed`, or
  `stopped`.
- `duration` is the length in seconds for finished videos when known, and `null`
  for live streams.
- `playback.hls` is `null` unless `kind` is `hls`.
- `recording` is `null` until a recording starts. Its `status` is `recording`,
  `finalizing`, `completed`, `failed`, or `stopped`. `video_id` is the library
  item; use `GET /api/media/{video_id}` for its library status.

## Tests

Backend: `backend/tests/test_streams.py` and `backend/tests/test_streams_hls.py`
(unit tests with FFmpeg and the network mocked), and
`backend/tests/test_streams_e2e.py` (real FFmpeg against the local HLS and DASH
fixtures in `chrome-extension/tests/fixtures/streaming/`; skipped when FFmpeg is
not on PATH). Frontend: `npm.cmd --prefix frontend run test:live` runs the Live &
streams browser tests with a mocked API.

These tests do not contact YouTube, Rumble, or other real sites. The step that
turns a recording into a ready library item (ffprobe and thumbnail) is covered by
unit tests with ffprobe mocked; end-to-end runs stopped at a valid recorded MP4
because ffprobe was not available in that environment.
