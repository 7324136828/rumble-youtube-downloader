# ClipFeed Companion (Chrome extension)

ClipFeed Companion is a Manifest V3 extension for Chrome and Edge 116 or newer,
in the [`chrome-extension/`](../chrome-extension/) folder. It is based on the
Smart Video Downloader extension in `other-project/` and connects the browser to
your running ClipFeed backend. From any web page you can:

- **Save** a video into the ClipFeed library.
- **Stream** a video through ClipFeed and start watching right away, while
  ClipFeed pulls the source, without waiting for a full download.
- **Watch** or **record** a live stream (YouTube, Rumble, or any HLS/DASH live
  stream the browser plays) through ClipFeed. Recordings are saved to your
  library.

The original downloader features (local browser downloads, audio export,
quality choice, and the Downloads list) still work unchanged.

## Install

1. Start ClipFeed (`.\run.bat` or `./run.sh`). The backend listens on
   `http://127.0.0.1:8000` by default; portable builds default to port `8010`.
2. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer
   mode**.
3. Choose **Load unpacked** and select the repository's `chrome-extension`
   folder.
4. Pin **ClipFeed Companion** and open its popup. The **ClipFeed** section at the
   top shows a green dot and the address when the extension can reach ClipFeed.

After pulling new extension files, select the reload button on the extension's
card in `chrome://extensions`. `chrome-extension\build.bat` can also package
`dist/extension.zip` and `dist/extension.crx`.

## Connect to ClipFeed

Open **Settings** in the popup's ClipFeed section:

- **ClipFeed address**: the backend (API) address, for example
  `http://127.0.0.1:8000`. **Detect** tries the saved address, then
  `127.0.0.1` and `localhost` on ports 8000 and 8010, and saves the first server
  whose `GET /api/extension/info` identifies it as ClipFeed. If the runner chose
  a different port, or ClipFeed runs on another computer, enter its address
  yourself, for example `http://192.168.1.20:8000`.
- **ClipFeed app address** (optional): the web app address used by **Open in
  ClipFeed** links, for example `http://127.0.0.1:5173`. It is filled in
  automatically from the backend: `FRONTEND_PUBLIC_URL` when it is set,
  otherwise the app address that `run.py` or `server.exe` chose. Streams always
  open in the extension's own player; without this address, the links into the
  app are hidden.
- **Default ClipFeed quality**: Best available, 1080p, 720p, or 480p, used for
  library downloads and streams.
- **Show ClipFeed actions**: hides the ClipFeed buttons without affecting local
  downloads.

Select **Save ClipFeed settings**. Settings are stored in the browser
(`chrome.storage.local`, key `clipfeed`). When ClipFeed cannot be reached, actions
report *ClipFeed is not reachable at &lt;address&gt;. Start ClipFeed or change its
address in Settings.*

## Actions

### Page actions

These buttons in the ClipFeed section work on any `http(s)` page, even when no
video was detected. They are disabled on other pages, such as
`chrome://` pages.

- **Save page to ClipFeed**: sends the page URL to ClipFeed, which downloads it
  with its own connectors (`POST /api/media`), exactly like pasting the link in
  **My library**.
- **Stream in ClipFeed**: starts a stream session for the page and opens the
  player.
- **Watch live** / **Record live**: replace the two buttons above on live pages,
  that is, when a detected video is live or the address is a YouTube live page
  (`youtube.com/live/…`, `youtube.com/@channel/live`). **Record live** watches
  and records at the same time.

### Detected videos

Each detected video card keeps **Copy URL**, **Audio**, and **Download**, and adds:

- **Send to ClipFeed**:
  - For sites ClipFeed resolves itself (YouTube, Rumble, Vimeo, Dailymotion,
    Twitch, Kick, Bilibili, X/Twitter, TikTok, Instagram, Facebook, Reddit,
    Odysee, BitChute, SoundCloud, and Streamable) the page URL is sent to
    `POST /api/media`. ClipFeed then downloads with its own connectors and
    cookie settings.
  - For other sites the extension processes the video in the browser, as for a
    normal download, and **uploads the finished file** to ClipFeed
    (`POST /api/media/upload`, with the title and the page as its source URL)
    instead of saving it to your Downloads folder. Upload progress appears in the
    extension's Downloads list, which then offers **Open in ClipFeed**. Uploads
    must fit within ClipFeed's upload limit (`MAX_UPLOAD_BYTES`, 5 GiB by
    default).
- **Stream**: starts a ClipFeed stream session and opens the player. Platform
  pages are sent as page URLs. Other videos are sent by their manifest or
  direct address, together with the request headers the browser used for them
  (see [Privacy and security](#privacy-and-security)).
- **Watch live via ClipFeed** / **Record live to ClipFeed**: shown for live
  media in place of **Send to ClipFeed** and **Stream**. Live streams still
  cannot be saved as a browser download; record them to ClipFeed instead.

On DRM-protected videos the ClipFeed buttons are disabled, and their tooltip
explains that ClipFeed does not support DRM-protected playback.

### Context menu

Right-click a page, link, or video and choose **Save to ClipFeed** or **Stream
in ClipFeed**:

- On a link, the link's address is used.
- On a video, its `http(s)` source address is used; otherwise the page.
- On a page, the page address is used.

Direct `.m3u8`, `.mpd`, or media-file addresses are streamed as such, with the
page as `Referer`. Other addresses are resolved by ClipFeed as pages. The result
or error appears as the last ClipFeed action in the popup, and a red **!**
badge marks a failure.

### ClipFeed streams list

When ClipFeed has sessions, the popup lists them with a LIVE badge, status,
viewers, and recording size and duration. Each has **Watch** (opens the
player), **Record** / **Stop recording**, **Open in library** for a finished
recording, and **Stop**. Stopping a session that is recording saves the
recording. The same sessions appear on the app's
[Live & streams](live-streams.md) screen.

### Player

The extension's player page (`player/player.html?session=<id>&backend=<address>`)
plays the session's fragmented MP4 from ClipFeed in a native video element. It
shows the title, a LIVE badge, and the session and recording status, which it
refreshes every 3 seconds.

- Live streams have **Go live**, which reconnects at the live edge.
- Finished videos have a **Start at** field and **Jump**, which restarts playback
  from that time.
- **Record** / **Stop recording**, **Open recording** (when saved),
  **Open in ClipFeed app** (when the app address is known), **Copy HLS link**
  (HLS sessions, for VLC and other players), and **Stop stream**.
- Errors show a message and **Retry**.

## How the routing is decided

| Situation | Save / Send to ClipFeed | Stream / Watch live |
| --- | --- | --- |
| Page on a site ClipFeed resolves itself | Page URL to `POST /api/media` | Page URL, resolved by ClipFeed's yt-dlp |
| Other site, video downloadable in the browser | Processed in the browser, uploaded to `POST /api/media/upload` | Manifest or direct address plus allowed request headers |
| Live media | Not available; use **Record live to ClipFeed** | Page URL or live manifest, marked as live |
| DRM-protected media | Not available | Not available |

## Privacy and security

- **Where captured headers go.** For non-platform media, the extension forwards
  only the `Referer`, `Origin`, `User-Agent`, `Cookie`, and `Authorization`
  headers that the browser sent for that media. It sends them only to the ClipFeed
  address you configured. They are kept in the browser session's memory, not
  saved to disk, and never added to browser-download header rules. Platform pages
  (YouTube, Rumble, …) are sent without page headers; ClipFeed uses its own
  cookie settings for them.
- **What ClipFeed does with them.** ClipFeed passes `Cookie` and `Authorization`
  only to the host of the address the extension sent and its subdomains, never
  to other sites, and does not log them. Other header names are dropped.
- **ClipFeed has no login.** Anyone who can reach the backend can use its API,
  including the stream and upload endpoints. The development runner listens on
  all network adapters by default; use `--host 127.0.0.1` to keep it on this
  computer. Pointing the extension at a ClipFeed on another computer sends
  forwarded cookies there over plain HTTP, so only do that on a network you
  trust.
- **Private-network guard.** ClipFeed refuses stream sources on local or private
  network addresses unless `STREAMS_ALLOW_PRIVATE_HOSTS=1` is set. See
  [Live & streams security](live-streams.md#security).
- **DRM.** DRM-protected media (Widevine, FairPlay, PlayReady) is not supported.
  Neither the extension nor ClipFeed retrieves licenses or decrypts it.
- **Permissions.** Compared with the base extension, ClipFeed Companion adds only
  `contextMenus`. It does not request the `cookies` permission.

## Backend settings used by the extension

`GET /api/extension/info` reports:

```json
{
  "app": "clipfeed",
  "api_version": 1,
  "backend_version": "1.1.0",
  "frontend_url": null,
  "capabilities": {"library_download": true, "upload": true, "streams": true,
                   "live_record": true, "ffmpeg": true},
  "limits": {"max_streams": 8, "max_recordings": 2, "max_upload_bytes": 5368709120}
}
```

- `frontend_url` comes from `FRONTEND_PUBLIC_URL`. When that is not set, it is
  the app address that `run.py` or the packaged `server.exe` passes to the
  backend (`FRONTEND_URL`). It is `null` when neither is set, for example when
  the backend is started directly with uvicorn.
- `ffmpeg` is `true` when FFmpeg is on the backend's PATH. Streaming and
  recording need it.
- The limits come from `STREAMS_MAX_SESSIONS`, `STREAMS_MAX_RECORDINGS`, and
  `MAX_UPLOAD_BYTES`. When a limit is reached, the extension shows ClipFeed's
  message.

The extension also uses `POST /api/media`, `GET /api/media/{id}`, the stream
endpoints in [Live & streams](live-streams.md#api), and
`POST /api/media/upload`. The upload endpoint accepts an optional `source_url`
form field, an `http(s)` URL of at most 2000 characters, stored as the item's
source URL; other values are ignored.

## Development and tests

```powershell
cd chrome-extension
npm test
```

ClipFeed-specific tests are `tests/clipfeed.test.js` (client library, routing,
header filtering), `tests/clipfeed-service-worker.test.js` (messages, live
routing, upload tasks, context menus), `tests/clipfeed-popup.test.js`,
`tests/clipfeed-player.test.js`, and `tests/clipfeed-manifest.test.js`. They
mock `fetch` and the browser APIs; they do not install the extension in Chrome or
contact a running ClipFeed. See [`chrome-extension/README.md`](../chrome-extension/README.md)
for the file layout and the Smart Video Downloader history.
