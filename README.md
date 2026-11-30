# ClipFeed - your video library, two ways to watch

ClipFeed downloads individual videos through platform connectors and puts them in
one local library. Open a video in a YouTube-style **Watch** view or browse with
up/down swipes in the TikTok-style **Swipe feed**. Both views use custom React
playback controls around an inline HTML video element, without native player
controls or platform embeds.

YouTube and Rumble have dedicated connectors. A generic yt-dlp connector tries
other supported sites. Matching a connector identifies how to handle a URL; it
does not guarantee that the source is downloadable.

## Screenshots

Captured from the running local app with saved videos.

**My library** brings downloaded videos, source filters, search, and playback
choices together.

![ClipFeed desktop library with saved videos and platform filters](docs/screenshots/clipfeed-library.png)

**Watch** pairs a widescreen video with custom playback controls, video details,
and an Up next list.

![ClipFeed Watch view with custom video controls and an Up next list](docs/screenshots/clipfeed-watch.png)

**Swipe feed** lets you move between videos vertically while preserving each
video's aspect ratio.

![ClipFeed Swipe feed with an aspect-preserving video and custom controls](docs/screenshots/clipfeed-feed.png)

<details>
<summary>Downloads</summary>

**Downloads** shows the queue and completed saved videos. This capture contains
completed downloads.

![ClipFeed download queue with completed videos](docs/screenshots/clipfeed-downloads.png)

</details>

**On mobile**, the library, Watch view, and Swipe feed adapt to a narrow screen.

<p>
  <img src="docs/screenshots/clipfeed-library-mobile.png" width="250" alt="ClipFeed library on mobile">
  <img src="docs/screenshots/clipfeed-watch-mobile.png" width="250" alt="ClipFeed custom Watch player on mobile">
  <img src="docs/screenshots/clipfeed-feed-mobile.png" width="250" alt="ClipFeed Swipe feed on mobile">
</p>

**Video topics** groups saved videos by keyword and shows the matching collection.
The following captures use local demo data rather than a personal library.

![ClipFeed Video topics word cloud and keyword-tagged demo videos](docs/screenshots/clipfeed-video-topics.png)

<details>
<summary>Recommendation and download settings</summary>

**Recommendations** lets you choose a model, set interests, and change the hint
sent to the model.

![ClipFeed recommendation settings with a demo model, interests, and custom hint](docs/screenshots/clipfeed-recommendation-settings.png)

**Download settings** includes browser-cookie selection and an exported cookie
file option for protected videos.

![ClipFeed download settings with Microsoft Edge and the exported cookies file option](docs/screenshots/clipfeed-download-settings.png)

</details>

## Using the app

The default screen is **My library**. The sidebar also provides **Search videos**, **Video topics**,
**Swipe feed**, **Watch**, **Live & streams**, **Watch history**, **Watch later**, **Downloads**,
**Recommendations**, and **Settings**. Legacy conversion,
conversion history, and converted-video tools remain under **More tools**.

1. Paste one video URL per line in the library. Use Shift+Enter for another line.
2. Choose Best available, 1080p, 720p, or 480p and select **Add videos**.
3. Follow progress in the library or Downloads. Failed downloads show the reason
   and offer retry or dismissal; active downloads can be cancelled.
4. Open a completed video in Watch or Swipe. The selected player preference is
   remembered in your browser.

To find videos without a link, use the search bar in **My library** or open
**Search videos**. Enter keywords, select a specific provider or **All enabled
websites**, and select **Search**. The provider list includes your enabled custom
websites, managed under **Recommendations → Recommendation websites**. Manual
search works with AI recommendations off and does not require a model. Results
show thumbnails, titles, creators, descriptions, and durations when available; generic
discoveries retain an **Unverified link** label independently of the recommendation
visibility toggle.
Select a download quality and **Add to library** to queue a result, **Watch later**
to save its link, **Save all to Watch later** to keep every visible result, or
**Open original** to view it on its source site. Searching
or saving a link alone does not download videos.
Search queries and platform choices stay in the page URL for refresh and back/forward
navigation. When more matches are available, **Load more links** expands the same
search without treating its first page as repeated. The header's **Search your
library** field filters saved videos.
Turn on **Fetch all links** to collect up to 200 usable same-website video links
from a configured search page instead of the normal bounded selection. The choice
is retained in the search-page URL. The backend then makes a bounded, concurrent
attempt to read each linked page's title and thumbnail metadata. If a title cannot
be fetched, its original search-page label is kept. Lazy-loaded thumbnails found
directly on the search page are also retained for supported CDNs.

Manage additional thumbnail hosts in **AI recommendations → Thumbnail CDN domains**.
This shared list is saved in the local database and applies to every video website,
independently of recommendation providers. Add up to 128 public domains separated
by commas or new lines; their subdomains are included. **Detect from website**
suggests hosts from a configured website for review; click **Save CDN domains**
to persist them. Existing per-website CDN entries move into the shared list when
the backend starts, and removing a provider leaves the CDN list intact.

Online search requires internet access. YouTube and Rumble use their built-in
searches. Custom websites use a configured search URL or an available native
integration. Without either option, keyword search for that website is reported
as unavailable.
Configured search pages may follow up to five same-website HTTPS redirects; every
redirect destination is validated before it is requested, and relative result
links are resolved from the final page URL. Accidental doubled root slashes are
normalized, and a same-site HTTP redirect is retried over HTTPS without sending an
insecure request. Outbound provider URLs and HTTP response statuses are written at
INFO level as `External search request` and `External search response` entries.
A platform failure displays a warning while keeping results from other selected
websites available; failed searches can be retried. Disabled or removed websites
are not searched, and an unavailable selected website prompts you to choose or
enable a provider.

For personalized suggestions, open **Recommendations**, select an active model
configuration from The Connector or upload its `config.json`, and turn on
**AI recommendations**. Add interests or Watch later links to start an empty
library. The model uses local watch history to derive topics and ranks candidates
from website search and your Watch later links. These origins are stored in a
persistent catalog and merged without duplicate videos.
While recommendations are enabled, each completed library download is also sent
to the selected model for 3–12 descriptive keywords based on its title and
description. The keywords are stored locally and appear in **Video topics**, where
the word cloud and text search filter matching saved videos. Enabling recommendations
backfills eligible existing downloads; disabling recommendations stops new AI tagging
without removing keywords already saved.
Presented search and recommendation links are also recorded locally. In
**Settings → Link settings**, you decide which links are repeated: the app never
classifies them merely because they appeared in another session. Use **Mark
repeated** on a search result, recommendation, or recorded-link row, then choose
whether marked links should be hidden. You can also explicitly allow or exclude a
link.
The Recommendations tab has its own **Fetch all links** preference. When enabled,
configured search pages contribute their full collected link set to the local
candidate catalog before verification, exclusion, repeat, and ranking filters are
applied. It is off by default.
In **Recommendation websites**, add domains such as `bilibili.tv`,
`vimeo.com`, or `instagram.com`, and enable or disable each source. YouTube and
Rumble are included by default. Vimeo, Bilibili.tv, and Bilibili.com also use their
own video search. You can set or edit a custom website's optional search URL, such
as `https://vimeo.com/search?q={query}` or the prefix `https://vimeo.com/search?q=`.
It must use HTTPS on that website or a subdomain. The app extracts links and
metadata from public HTML/JSON-LD without running page scripts or signing in.
Turn on **Show unverified links** to include generic search-page and
model-suggested discoveries. They keep an **Unverified link** label. Search
availability and site support vary.
Open **Search details** in the recommendation panel to see which websites found
videos, returned no matches, or could not be searched. Temporary failures can use
recent successful search results. A website's configured search page may still
return no usable videos.
The first recommendation panel loads a playlist once. Those picks stay the same
as you save to Watch later, navigate between pages, watch another video, or update
settings. Click **Refresh recommendations** to replace them. Failed refreshes keep
the previous picks available, and retries require an explicit click.
Recommendations default to **All enabled websites**, regardless of the current
video's source. Choose a website in the recommendation panel, then click Refresh
to apply that selection. The **Watch history** list filter does not restrict
recommendation sources.

Watch history keeps a separate thumbnail copy when library videos are removed or
expire. Use the trash button on a history entry to remove its history and saved
thumbnail; the downloaded video remains in your library.
Suggestions also appear in an empty/end-of-list
Swipe feed and alongside Watch's Up next list. Select **Play** for saved videos or
**Download** for new ones. Downloads run independently and stay on the current screen
when they finish. Custom-site downloads use the generic yt-dlp connector and depend
on website support; **Open original** opens a suggestion on its source website.
The header switch turns suggestions off anytime;
they are off by default.

To use video search, downloads, recommendation hints, and library/history tools
from The Connector, expand **The Connector integration** in Recommendations.
Its separate opt-in switch also sends viewing activity to a system session.
See the [Connector integration guide](docs/connector-integration.md) for setup,
filters, in-chat playback, and activity logging.

**Watch later** lets you paste video URLs, add an optional title/description,
import JSON, filter entries by website, or remove saved links. It works with AI
off and accepts video links from any public website without configuring a
recommendation provider. Video downloads use yt-dlp's supported extractors.
Saving does not download videos. Leave the title blank to fetch it in the
background; supplied titles are preserved. The saved list shows **Fetching title**,
updates automatically, and offers **Fetch title** or **Retry title** for existing
untitled entries. Title lookup tries the website's yt-dlp metadata extractor before
page metadata and the optional AI fallback. If all automatic methods
fail, the saved card provides an inline title field. Every saved card also has a
**Play** button: it reuses a ready local copy or downloads the video and opens it in
the Watch player. Saving a video also starts a thumbnail-only background download;
the local thumbnail appears on its card without downloading the video itself. Once
a video download completes, its matching Watch later entry and temporary thumbnail
are removed automatically while the downloaded library item remains. The
**Save all links** reads up to 500 unique HTTP or HTTPS links from one public page and
opens a review window without saving anything first. **Select videos** offers
checkboxes for recognized configured-video links. **Text view** lets you copy all
links, edit them in another application, and paste up to 200 video URLs back for one
bulk Watch later save. The normal title and thumbnail jobs run for those saved videos.

Watch later entries expire after **20 days** by default. Use **Expiration settings**
above Saved videos to change the persistent default, or **Expiration** on a saved
card to set an individual choice. Enter 1–3650 days, or a negative number such as
**-1** to keep entries indefinitely. The default applies to current and future
entries without an individual choice. Time runs from the first save; saving the
same entry again does not restart it. Entries present when upgrading get a fresh
countdown. Cleanup runs hourly, at startup, and when saved entries are read; it
removes expired entries and temporary thumbnails while preserving downloaded files
and watch history. Downloads have their own expiration settings.

Non-visible script/style text, code-shaped labels, generic labels such as **Video**,
and quality/caption badges such as **1440pCC** are discarded instead of being saved
as titles. Descriptive link labels, image alt text, or a later title link for the
same URL can supply the title. Every saved video offers **Attempt title fetch**
(**Fetch title** for missing titles); the existing label is kept unless lookup
succeeds. Failed attempts offer **Retry title** and manual title entry.
**Archive all page links** remains available in the review window for video and
non-video links; archived links use separate SQLite records and never become
recommendation candidates. Before saving,
the backend manually resolves up to five HTTP
redirects and stores the final canonical URL. HTTPS redirect destinations can be
on any public website; redirect loops and invalid destinations are rejected.
HTTP links are saved directly for the downloader to handle.
If **AI title fallback** is enabled in Recommendations, the selected Connector model
is tried only after normal metadata lookup fails. AI titles are labeled and do not
verify the video. Explicitly saved links are eligible for
recommendations even with **Show unverified links** off, but saving does not verify
them: **Saved by you** and **Unverified link** can appear together. Their websites
must still be enabled. Removing a save preserves any independently discovered
catalog metadata.

If the model returns no usable picks or fails, **Fallback recommendation mix**
uses random eligible picks: by default **50% website search and 50% Watch later**.
Whole percentages must total 100; a zero excludes that
origin from fallback. Empty or exhausted shares move to other available sources
with positive weights. These percentages do not change a valid model playlist.
Fallback still excludes duplicate, current, recently watched, explicitly excluded,
and disabled-provider videos, and keeps verification labels. See the
[setup, algorithm, catalog, and API guide](docs/recommendations.md).

For JSON imports, the UI accepts an array or this object (up to 200 entries/1 MiB):

```json
{
  "videos": [
    {
      "source_url": "https://www.youtube.com/watch?v=jNQXAC9IVRw",
      "title": "A video to revisit",
      "description": "My notes about this video."
    }
  ]
}
```

For larger lists, run
`python scripts/import_watch_later.py FILE_OR_- [--api URL] [--dry-run] [--no-fetch-titles] [--no-resolve-redirects]` locally.
It accepts UTF-8 JSON from a file or `-` for standard input, checks up to 10,000
entries/16 MiB, and sends batches of at most 200 to the running app. `--api`
defaults to `http://127.0.0.1:8000`; `--dry-run` validates the input without
sending requests. Website and video URLs are validated by the app when imported.
Missing titles are normally fetched after links are saved. Use `--no-fetch-titles`
or send `fetch_titles: false` in an API import to skip these background requests.
Redirects are resolved before each batch is written; `--no-resolve-redirects` or
`resolve_redirects: false` disables that check.
The server accepts JSON metadata, not executable scripts. See the
[import examples](docs/recommendations.md#watch-later-and-json-imports).

Watch-history entries remain after local files expire or are deleted. Those entries
show **Download again**, which queues the original saved source URL without leaving
the history screen.

**AI picks for you** appears beside the Watch player, with a reason for each
suggestion and **Play** or **Download** actions. This screenshot uses the
actual interface with demo recommendation data.

![ClipFeed AI picks beside the Watch player, with recommendation reasons, Play, and Download buttons](docs/screenshots/clipfeed-ai-picks.png)

The collection contains your downloaded videos, with real thumbnails and source
metadata when available. Search titles, creators, and URLs; filter by platform;
sort newest first, oldest first, or by title. Heart a video to find it in Liked
videos. Download a saved file to your browser or delete it from the library.

Files and SQLite metadata live on the machine running the backend. Likes and
player preferences use the current browser's local storage. There are no accounts
or cloud synchronization. Copy link copies the original source URL. In-app video routes refer to this
running app and require access to the same backend library.

### Library transcripts

Use **Get transcript** on a saved video or audio item. The app first checks
the original source for subtitles, including automatic captions. When subtitles
are unavailable, it transcribes the saved media locally with Whisper. Uploaded
media uses Whisper directly. You can view and download completed transcripts;
failures remain visible and can be retried.

This workflow works in development and portable builds independently of the
older Convert tools. Whisper defaults to the multilingual `base` model on the
CPU. Set `WHISPER_MODEL` or `WHISPER_DEVICE` in `.env` to choose another supported
model or device. CUDA requires a compatible PyTorch build and GPU. Model weights
download on first use to
`JOBS_ROOT/models/whisper` (`%TEMP%\prod_jobs\models\whisper` by default on Windows)
and are reused afterward. The first Whisper transcript needs internet access
for that download. Transcription can take time for long recordings.

### MP3 playback and your own media

Each saved item has a **Convert to MP3** action. Once conversion completes, Watch
and Swipe feed play the MP3 while keeping its thumbnail visible. The original
video is retained; use **Play video** to switch back or **Play MP3** to select audio
again. MP3 files can also be downloaded separately. In **Downloads**, select
individual cards or **Select all visible** to download their original files or
available MP3 conversions. Items without a completed MP3 conversion are skipped
by the MP3 download button. **Convert selected to MP3** queues conversions;
conversion failures remain visible and can be retried. Your browser may ask
permission to download multiple files.

Use **Upload your own media** in My library or Downloads to add one or more local
audio/video files. MP3, MP4, and other formats readable by FFmpeg are accepted;
audio is prepared for MP3 playback, and videos that need browser conversion offer
the existing MP4 conversion action in the player. Unsupported or corrupt files
report an error. Uploaded items appear alongside downloaded items and follow the
same expiration settings.
osu! beatmap archives (`.osz`) are also accepted. Each safely named MP3 in an OSZ
archive is extracted and added as a separate audio item; other archive contents
are ignored. A single archive may contain up to 100 MP3 files, and their combined
uncompressed size must fit within the upload limit. A single-track archive uses
the OSZ filename as its title unless you provide a custom title. Multi-track
archives append each MP3 filename to the archive title so the items stay distinct.
Uploads allow up to 5 GiB per media file by default (`MAX_UPLOAD_BYTES` overrides
this limit), and up to 10 MiB per custom thumbnail.

You can supply an optional title for a single upload and a JPEG, PNG, or WebP
thumbnail for the selected files. **Custom thumbnail** on each saved card also
lets you replace its artwork later. Audio uses that artwork throughout playback.
Audio items with artwork also offer **Create MP4 with thumbnail**. This produces
an H.264/AAC MP4 whose video track is the still thumbnail for the full duration
of the audio. The original audio and its MP3 playback copy are retained.
When no playback format has been explicitly selected, the players prefer a
completed browser-compatible MP4, then a completed MP3 with thumbnail, before
trying the original file. **Play video** and **Play MP3** remain explicit overrides.

## Live & streams

**Live & streams** plays a video or live stream through ClipFeed right away,
without waiting for a full download, and can record it into your library while
you watch. Paste a YouTube, Rumble, or other video page, a live stream, or a
direct `.m3u8` (HLS), `.mpd` (DASH), or video file link, choose a quality, and
select **Watch now** or **Watch & record**. Streams sent from the browser
extension appear here too.

- Page links are resolved with yt-dlp using your download cookie settings.
  ClipFeed then copies the source's audio and video, without re-encoding, into
  a fragmented MP4 that the custom player starts playing immediately. Each viewer
  uses its own FFmpeg process, which stops when the viewer leaves.
- Live streams show a **LIVE** badge and **Go live**, which reconnects at the live
  edge. Finished videos have a seek bar; seeking restarts the stream at the
  chosen time.
- **Record** saves the stream as a library item. It shows in **Downloads** with
  the recorded size while it runs. **Stop recording**, stopping the session, or
  the end of the live stream saves it, after the same checks as uploaded media.
  **Open in library** then opens it in Watch.
- **Copy HLS link** gives HLS sessions an address for VLC or another external
  player. ClipFeed proxies the playlist and its segments. The link uses the web
  app's address, which forwards `/api` to the backend, so keep the app running
  or swap in the backend address.
- The session list refreshes every 3 seconds. Sessions live in memory: they end
  when the backend restarts, and every FFmpeg process stops when it shuts down.

FFmpeg must be on PATH. By default, ClipFeed allows 8 open sessions
(`STREAMS_MAX_SESSIONS`), 2 recordings at once (`STREAMS_MAX_RECORDINGS`), and 4
viewers per session (`STREAMS_MAX_VIEWERS`). Sources on local or private network
addresses are refused unless `STREAMS_ALLOW_PRIVATE_HOSTS=1` is set, and that
check is repeated for every playlist, segment, and redirect. DRM-protected
media is not supported: ClipFeed reports it and does not play, record, or
circumvent it. Like the rest of the app, streams have no authentication; anyone
who can reach the backend can use them. See the
[Live & streams guide](docs/live-streams.md) for details, limits, security notes,
and the API.

## Chrome extension (ClipFeed Companion)

The [`chrome-extension/`](chrome-extension/) folder contains **ClipFeed
Companion**, a Chrome/Edge extension (version 116 or newer) based on the Smart
Video Downloader in `other-project/`. It finds the videos, streams, and live
streams a page plays and sends them to ClipFeed. Its original local download
features still work.

To install it:

1. Start ClipFeed.
2. Open `chrome://extensions`, turn on **Developer mode**, choose **Load
   unpacked**, and select the `chrome-extension` folder.
3. Open the extension popup. Its **ClipFeed** section shows a green dot when it
   reaches the backend. If it does not, open **Settings** and select **Detect**,
   which tries `127.0.0.1` and `localhost` on ports 8000 and 8010, or enter the
   backend address yourself. Optionally enter the app address (for example
   `http://127.0.0.1:5173`) so **Open in ClipFeed** links work. The backend
   fills it in automatically with the address `run.py` or `server.exe` chose, or
   with `FRONTEND_PUBLIC_URL` when that is set.

Actions:

- **Save page to ClipFeed** and **Send to ClipFeed** add a video to your library.
  YouTube, Rumble, and other well-known sites are downloaded by ClipFeed from the
  page URL. Videos from other sites are processed in the browser and uploaded to
  the library instead of being saved to your Downloads folder.
- **Stream in ClipFeed** and **Stream** start a stream session and open the
  extension's player, so you can start watching while ClipFeed pulls the source.
- **Watch live** and **Record live** (page actions), and **Watch live via
  ClipFeed** and **Record live to ClipFeed** (detected live media), route a live
  stream through ClipFeed and optionally record it into the library.
- Right-click a page, link, or video for **Save to ClipFeed** or **Stream in
  ClipFeed**.
- The **ClipFeed streams** list in the popup shows active sessions with
  **Watch**, **Record** / **Stop recording**, **Open in library**, and **Stop**.

For media from sites ClipFeed does not resolve itself, the extension forwards the
`Referer`, `Origin`, `User-Agent`, `Cookie`, and `Authorization` headers the
browser used, and sends them only to your own ClipFeed address. ClipFeed sends
cookies and authorization only to that media's own host. The backend has no
login, so keep it on a trusted network. DRM-protected media is not supported.
See the [extension guide](docs/chrome-extension.md) for all actions, routing
rules, and privacy details.

## Custom players

**Watch** provides a widescreen player, title and creator information, description,
an Up next list, and optional autoplay-next. **Swipe feed** provides a vertical
scroll-snap player with touch, wheel, previous/next buttons, and up/down keyboard
navigation, and automatically advances when a video finishes. Only the active feed
item plays; landscape videos retain their aspect ratio inside the vertical presentation.

The shared `CustomVideoPlayer` provides:

- Play/pause, seek timeline, elapsed/total time, and buffered progress.
- Mute and volume controls, plus playback speeds from 0.5x to 2x, remembered across videos.
- Fullscreen and picture-in-picture buttons when the browser exposes those APIs.
- Keyboard-accessible controls, loading states, playback errors, and retry.
- Inline playback with a saved preference to start muted or with sound.

Under **Settings → Playback**, choose whether playback starts with sound and set
your preferred volume and speed. Changing mute, volume, or speed in the player
updates the same browser-local preferences for Watch and Swipe feed. If the browser blocks
autoplay with sound, the player asks you to press Play and preserves your choice.

When the player is focused: Space or K toggles playback, M toggles mute, F toggles
fullscreen, Left/Right seeks five seconds, and J/L seeks ten seconds. Up/Down
adjusts volume in Watch and changes videos in the feed. Touch scrolling moves
between feed items. Autoplay, programmatic volume, fullscreen, and picture-in-picture
availability can differ between browsers and devices.

Fullscreen and picture-in-picture controls use the standard browser APIs when
available and fall back to Safari's native video presentation APIs on iPhone and
iPad. Compact layouts keep both controls visible.

The browser still decodes video using its media APIs; the in-page interface is
custom-designed in `frontend/src/components/CustomVideoPlayer.jsx` and its CSS.

## Quick start

Install Python 3.10+, Node.js 22+ with npm, and FFmpeg with ffprobe on PATH.
FFmpeg must include the `libx264` and AAC encoders. The backend requires
`yt-dlp[default,curl-cffi]>=2026.8.19`; setup installs this requirement.

YouTube extraction uses yt-dlp's EJS scripts and a supported JavaScript runtime.
The `default` extra includes `yt-dlp-ejs`; the connector enables Node and Deno.
Node 22+ satisfies the documented Node runtime requirement. See the official
[yt-dlp dependencies](https://github.com/yt-dlp/yt-dlp#dependencies) and
[EJS setup guide](https://github.com/yt-dlp/yt-dlp/wiki/EJS).

```powershell
# Windows, from the repository root
.\setup.bat
.\run.bat
```

```sh
# Linux / macOS, from the repository root
./setup.sh
./run.sh
```

Setup uses an active Python environment or creates `.venv`, installs the backend
requirements and frontend npm dependencies, and seeds `.env` from `.env.example`.
The requirements include Whisper for native library transcripts and retain
Silero VAD for the optional legacy converter.

The runner normally starts the frontend at <http://localhost:5173> and backend at
<http://127.0.0.1:8000>, with API docs at `/docs`. If a port is occupied, it selects
another available port and prints the actual URLs. The frontend API proxy targets
the selected backend. Stop both services with Ctrl+C.

### LAN access and custom ports

The development runner binds both services to `0.0.0.0` by default, matching
the sample project. It prints a frontend and API URL for each detected IPv4
adapter. Open the frontend LAN URL from another device on the same network:

```powershell
.\run.bat
# Choose separate frontend and backend ports:
.\run.bat --frontend 5174 --backend 8001
# Local-only access:
.\run.bat --host 127.0.0.1
# Bind one network adapter:
.\run.bat --host 192.168.1.20
```

On Linux/macOS, use `./run.sh --frontend 5174 --backend 8001`.
The `serve` command is optional when calling `run.bat`, `run.sh`, or `run.py` directly.
The existing `run_lan.bat` and `serve --lan` commands still work. `--lan` explicitly
selects `0.0.0.0` even if `.env` sets a loopback host; an explicit `--host` takes
precedence over both `--lan` and `BACKEND_HOST`.

Open the frontend URL, such as `http://192.168.1.20:5174`, on the other device.
Virtual adapter addresses may also be listed; use the adapter connected to that
device. The frontend proxies
API requests, playback, thumbnails, and downloads to the chosen backend port.
LAN devices share the host's library and controls; the app has no authentication.
If the page cannot be reached, allow Node.js (or the frontend TCP port) through
Windows Firewall on your private network and check that Wi-Fi client isolation
is disabled. Direct API access also requires allowing the backend TCP port.

Command-line ports override environment variables and `.env`. Explicit ports must
be different and available; otherwise startup fails with an error. Without port
flags, `FRONTEND_PORT` (default `5173`) and `BACKEND_PORT` (default `8000`) remain
starting ports, with automatic selection of the next available port.
`--frontend-port` and `--backend-port` are aliases for the shorter flags.
`--host` overrides `BACKEND_HOST` from the terminal or `.env`. Existing `.env`
files keep their settings; change a loopback host to `0.0.0.0` to enable LAN.

### Portable Windows build

Build on Windows with Python 3.10+, Node.js 22+, npm, FFmpeg, and ffprobe available:

```powershell
.\build.bat
# Reuse installed Python/npm dependencies:
.\build.bat --skip-install
```

The builder uses the active Python environment or the project `.venv`, installs
dependencies, builds React, and freezes the backend with PyInstaller. It produces:

```text
dist/
  Debug/                  Local access: 127.0.0.1
  Release/                LAN access: 0.0.0.0
    server.exe            Packaged backend and frontend server
    public/               Built React assets
    bin/                  FFmpeg, ffprobe, and Node.js or Deno
    run.bat               Launcher
    runtime.json          Default bind address
    port_mapping.json     Default frontend and backend ports
```

Both profiles contain the same files, with different `runtime.json` host defaults.
Copy the entire chosen folder to another Windows machine; it does not need a
separate Python, Node.js, or FFmpeg installation. Start it with:

```powershell
.\dist\Debug\run.bat
.\dist\Release\run.bat --frontend 4000 --backend 9000
.\dist\Release\run.bat --host 127.0.0.1
```

Both Debug and Release launchers initialize `%APPDATA%\ClipFeed\settings.json`
before starting the services. If the file is missing, they create `{}`, then fill
only missing `frontend_port` and `backend_port` fields from `port_mapping.json`
beside `server.exe`. The builder copies the project's `port_mapping.json` into
both profiles; its current defaults are frontend `4123` and backend `8010`.
Existing port values, storage preferences, and other settings are preserved.
The services reread the saved ports at startup, including when `server.exe` is
launched directly. Edit the settings file while the app is stopped to change ports
for subsequent launches. Both ports must be integers from `1` to `65535`, distinct
and available; invalid configuration or an occupied port stops startup with an
error. The frontend streams `/api` requests to the selected backend,
including uploads, video seeking, thumbnails, and downloads. Changing ports
does not require rebuilding React. Ctrl+C stops both services.

An optional `.env` beside `server.exe` accepts `FRONTEND_PORT`, `BACKEND_PORT`,
`BACKEND_HOST`, and the normal app settings. Terminal variables override `.env`;
CLI flags override both, and environment values override the saved ports for that
launch without changing `settings.json`. For the host, `runtime.json` supplies the fallback.
Data defaults to the operating system's temporary directory under `prod_jobs`,
including `jobs.db` and the `library` folder (`%TEMP%\prod_jobs` on Windows).
Development, Debug, and Release use the folder saved in
`%APPDATA%\ClipFeed\settings.json`, or the temp default when no folder is selected.
Choose a folder in **Settings** and restart the app to apply it. Relative
environment storage/cookie/converter paths resolve beside the executable; set `JOBS_ROOT` in
each profile's `.env` for separate storage. Rebuilds replace application files
and `bin` while preserving `.env` and other user files; a failed replacement
restores the previous artifacts in both profiles.

Use `--ffmpeg-dir C:\path\to\bin` to select media tools, or
`--js-runtime C:\path\to\node.exe` (or `deno.exe`) to select the bundled
JavaScript runtime. Shared FFmpeg builds also copy adjacent DLLs and validate
that the copied tools start with a minimal PATH. Allow `server.exe` through
Windows Firewall on your private network for Release LAN access.

The legacy `skill/original-project/download_rumble.py` source is absent from this
checkout, so the older **Convert** workflow remains unavailable. Normal packages
include native library transcripts with Whisper, alongside library, search, and
media tools. If you have the legacy source,
`build.bat --converter-dir C:\path\to\original-project` also includes its Python
sources and Silero VAD dependencies. That optional converter package has not
been verified here. Whisper's runtime is bundled; model weights download on
first use and remain separate from application packaging.

### Automated builds and GitHub releases

The [Build and release Windows binaries](.github/workflows/build-release.yml)
workflow builds on Windows x64 with Python 3.12, Node.js 24, and a checksum-verified
FFmpeg download. It runs the builder's executable smoke checks, launcher/packaging
tests, backend tests, and frontend browser tests before uploading the packages.

Python and npm package downloads are cached in the directories used by `build.py`,
with keys based on the runtime versions and dependency files. Dependency changes
can reuse previously downloaded packages, while installation still runs to check
requirements. The pip cache refreshes weekly to retain new versions allowed by
the Python requirements. FFmpeg and ffprobe are cached by the current release's
SHA-256 checksum; each run checks the small checksum file and downloads the ZIP
only on a cache miss. The first successful build populates these caches.

Pull requests targeting `main` build and upload workflow artifacts. Pushes to
`main` also publish a GitHub release. To build manually, open **Actions → Build and
release Windows binaries → Run workflow**; selecting `main` also publishes a
release, while other branches only upload artifacts. Releases use the built-in
`GITHUB_TOKEN`; no additional secret is needed.

The release title, tag, and ZIP filenames use the UTC packaging time in
`{YYYY}.{mm}.{dd}{HH}{mm}` format, for example `2026.10.111430` for October 11, 2026
at 14:30 UTC. Each release includes `ClipFeed-<version>-windows-x64-Debug.zip`,
`ClipFeed-<version>-windows-x64-Release.zip`, and `SHA256SUMS.txt`. Extract the
chosen ZIP and run its `Debug/run.bat` or `Release/run.bat`; keep all bundled files
together. Workflow artifacts are retained for 14 days.

### Differences from the sample project

The LAN host defaults, portable Debug/Release profiles, host/port overrides,
frontend proxy, and rebuild preservation now follow `sample-react-python-project`.
These differences remain:

| Area | ClipFeed | Sample |
| --- | --- | --- |
| Frontend | JavaScript/JSX and Vite 5; no TypeScript check | TypeScript, `tsc`, and Vite 6 |
| Browser tests | Chromium fixture suites with mocked APIs, plus separate backend tests | Playwright tests against the live backend/proxy, including WebKit |
| Development port flags | Exact ports fail when busy; environment/default ports auto-advance | CLI ports are starting ports and auto-advance |
| Backend reload | Disabled so background downloads are not interrupted | Enabled in development |
| Development dependency checks | Reports failures when services start | Checks npm and frontend dependencies before launch |
| CORS | Backend allows all origins; `CORS_ORIGINS` is not enforced | Configurable origin allowlist |
| Development storage | OS temporary `prod_jobs`; select a durable folder in Settings or override `JOBS_ROOT` | Project-local persistent data |
| Moving existing data | Saved media/job records contain absolute paths; moving a populated folder does not rebase them | Counter data moves with its database folder |
| Portable dependencies | Also bundles FFmpeg and a JavaScript runtime; streams media and uploads | Counter app needs neither media tools nor large-file streaming |

The Connector remains an independent service. For remote Connector use, set
its **Downloader address** to a LAN URL reachable by both its backend and
browser; see [remote setup](docs/connector-integration.md#addresses-and-remote-setups).

## Connectors and download lifecycle

Platform connectors live under `backend/app/connectors/`. `registry.resolve(url)`
uses the first matching connector: YouTube, Rumble, then generic yt-dlp. The player
and library consume the same `DownloadResult`/`VideoInfo` contract for every source.

For a site already supported by yt-dlp, add a connector such as:

```python
# backend/app/connectors/vimeo.py
from .ytdlp import YtDlpConnector


class VimeoConnector(YtDlpConnector):
    id = "vimeo"
    name = "Vimeo"
    domains = ("vimeo.com",)
```

Then import and insert `VimeoConnector()` before `GenericConnector()` in
`registry.py`'s `CONNECTORS` list. Override `ydl_opts` or `format_for` if the source
needs platform-specific options. For a different download implementation, subclass
`Connector`, implement `download(url, dest_dir, quality, on_progress, cancel)`, and
return a `DownloadResult` with a file inside `dest_dir` and its `VideoInfo`. Report
progress through the callback and honor the cancellation event.

Downloads run in background threads bounded by `MAX_CONCURRENT_DOWNLOADS`. A video
moves through `queued`, `downloading`, `processing`, and `ready`, or ends as `failed`
with an error message. The API hides internal filesystem paths. An interrupted
server restart marks unfinished downloads failed so they can be retried.

The backend validates downloaded media with ffprobe and keeps the original format
by default. WebM files stream directly to the custom Watch and Swipe players with
`video/webm` and byte-range seeking. VP8, VP9, and AV1 video with Opus or Vorbis
audio are recognized for native WebM playback. Actual decoding depends on the
browser and device; see [WebM codec support](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Formats/Containers#webm).
Playback does not automatically start MP4 conversion.

Open **Settings** to control optional processing for new downloads:

- **Convert downloads to MP4**: off by default. Explicitly enable this and save to
  convert new non-MP4 downloads, including WebM, to H.264/AAC MP4. Compatible MP4
  files pass through. Conversion may take time for large or high-resolution files.
  With the switch off, formats outside the supported browser codec set retain
  their original files and show a notice with an external-download link.
- **Generate missing thumbnails**: turn off to skip creating a preview frame.
  Thumbnails already supplied by the source are kept either way.
- **Browser cookies for protected videos**: choose the browser where you are signed
  in when YouTube requires verification. yt-dlp reads the selected browser/profile
  locally for each new download. Cookie values are not stored in ClipFeed's database
  or returned by its API.
- **Exported cookies file**: enter the full path to a private Netscape-format
  `cookies.txt` file on the computer running the backend. This avoids reading a
  locked Edge cookie database and lets your normal Edge windows stay open. ClipFeed
  stores the path and loads cookies in memory without rewriting the source file.
  A saved path takes priority over `YTDLP_COOKIE_FILE`, which takes priority over
  the selected browser. Clear the field and save to use the environment file again,
  if configured, or your retained browser/profile choice.
- **Video expiration**: defaults to seven days. The deadline is the download's
  `completed_at` timestamp plus the configured number of 24-hour days. Use the
  **Expiration settings** button above the library collection to change the value in
  a modal. Positive values from 1 to 3650 enable expiration; any negative value means
  keep indefinitely and is stored as `-1` in the default settings. A change
  recalculates completed videos and updates in-progress downloads that use the default.
  The gear button on each video
  in **Downloads** opens a dialog to change that video's expiration independently.
  This includes completed videos and queue entries. Any negative whole number keeps
  that video indefinitely; positive days count from download completion, even when
  changed later. Individual choices persist across restarts and take priority over
  later changes to the default. The backend checks at startup, once per
  hour while it is running, and on media access. Expired files are removed while
  watch-history metadata remains available.

Thumbnail generation defaults on. Click **Save settings** to persist choices in SQLite.
Existing installations clear the old default-on conversion setting once, requiring
a fresh opt-in; subsequent choices survive restarts. Thumbnail preferences remain.
Downloads already queued or running keep their original processing choices. Combining
separate source video/audio tracks remains necessary for a complete download.
Legacy on-demand playback conversion also requires opt-in. Explicit conversion and
transcription jobs under More tools keep their separate options.

If Edge reports **Could not copy Chrome cookie database**, "Chrome" refers to
yt-dlp's shared Chromium cookie reader; it does not mean your Edge selection was
ignored. Windows can keep the database locked while Edge is running, including
Startup boost and background apps after you close its windows. Close Edge fully
and retry, or use **Exported cookies file**. Follow yt-dlp's
[YouTube cookie export instructions](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies),
save the exported file outside this repository, paste its full path into Settings,
and save before retrying the download. The file contains account credentials, so
keep it private. For YouTube, the upstream instructions describe exporting from a
separate private session and closing that session afterward to prevent cookie
rotation. Refresh the export if its authentication stops working.

Downloads and recommendation buttons show the current preparation step, such as
**Combining video and audio**, **Checking browser compatibility**, or **Converting
for browser playback**. Processing uses an indeterminate progress indicator: the
old fixed 92% was a stage marker, not measured conversion progress. A long 4K
conversion can continue working for some time after the network transfer finishes.

Streaming supports full responses, single byte ranges, suffix ranges, and proper
206/416 responses for seeking. Queued cancellation prevents a download from
starting; active work observes cancellation and stops FFmpeg preparation. Cleanup
runs after an active worker exits. File routes restrict legacy downloads to their
job output directories, and database connections close after each operation.

### Platform limits

- Import individual video links. Playlist and channel results are rejected before
  yt-dlp starts downloading their entries.
- The generic connector delegates to yt-dlp. An HTTP(S) URL can match it even when
  no extractor can download that particular page.
- DRM-protected, private, authenticated, region-restricted, removed, or
  platform-blocked videos are not guaranteed to work. Browser cookies or an exported
  cookie file can supply an existing login; the app does not provide DRM decryption.
- Requested quality is a preference constrained by available source formats and
  the connector's fallback selection.
- Extraction depends on upstream platform behavior. Keep yt-dlp and its matching
  EJS dependencies updated when a platform changes.

## API overview

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/api/connectors` | List connectors (`id`, `name`, `domains`) |
| GET | `/api/video-keywords?q=` | Return the local word cloud, enrichment status counts, and saved videos filtered by generated keyword |
| GET | `/api/search?q=&source=all&limit=12&fetch_all=false` | Search enabled websites; `fetch_all=true` collects up to 200 usable links from configured search pages instead of the normal 1–24 result page |
| GET / POST | `/api/watch-history` | Read recent history or record actual playback |
| GET / PATCH | `/api/settings/storage` | Read/update the data folder in user settings JSON; changes apply after restart |
| GET / PATCH | `/api/settings/downloads` | Read/update processing and default `retention_days`; expiration changes update current/future downloads without an individual override |
| GET / PATCH | `/api/settings/links` | List recorded links and update whether user-marked repeated links are hidden |
| PATCH | `/api/settings/links/{link_id}` | Set a recorded link state to `silenced` (user-marked repeated), `allowed`, or `excluded` |
| PATCH | `/api/media/{video_id}/retention` | Set this video's `{retention_days}` to 1–3650 or any negative integer for indefinite storage; returns the updated media item |
| GET / PATCH | `/api/recommendations/settings` | Read/update enablement, model, AI-title fallback, interests, unverified visibility, website/search URL settings, and fallback weights |
| GET | `/api/recommendations/models` | Discover active Connector configurations |
| POST | `/api/recommendations/configs` | Validate and import `{name, config}` into The Connector |
| GET | `/api/recommendations/tools` | List metadata and keyword-search function schemas |
| POST | `/api/recommendations/tools/{name}` | Invoke a search tool with `{arguments}` when enabled |
| POST | `/api/recommendations` | Generate an ordered playlist for Feed, Watch, or History, optionally filtered by `source` |
| GET | `/api/recommendations/watch-later?source=all&limit=200&offset=0` | List saved links with pagination as `{items, total, revision}` |
| POST | `/api/recommendations/watch-later` | Save/import `{videos:[{source_url,title?,description?,retention_days?}], fetch_titles?:true, resolve_redirects?:true}` (1–200); return `{items, added, updated, revision}` |
| PATCH | `/api/recommendations/watch-later/{catalog_id}/retention` | Set an entry's `{retention_days}` to 1–3650 or a negative integer for indefinite storage; return the updated saved item |
| POST | `/api/recommendations/watch-later/{catalog_id}/title` | Queue/retry a missing title; `?force=true` refreshes an existing title; return `{item, queued}` |
| DELETE | `/api/recommendations/watch-later/{catalog_id}` | Remove Watch later membership; return `{removed, revision}` |
| POST | `/api/resolve` | Route `{urls}` to connectors; does not check download availability |
| POST | `/api/media` | Start downloads with `{urls, quality}`; returns queued items |
| POST | `/api/media/upload` | Upload multipart `file`, optional `thumbnail`, optional `title`, and optional `source_url` (http/https, at most 2000 characters; stored as the item's source URL); returns a library item |
| GET | `/api/media` / `/api/media/{id}` | Library list (`?status=`) or item detail |
| DELETE | `/api/media/{id}` | Cancel pending work and remove the item/files |
| GET | `/api/media/{id}/stream` | Seekable playback; 409 until ready |
| GET | `/api/media/{id}/thumbnail` | Thumbnail; 404 if unavailable |
| POST | `/api/media/{id}/thumbnail` | Replace artwork using multipart `thumbnail`; returns the updated item |
| PATCH | `/api/media/{id}/playback` | Select `{format: "original"}` or a completed `{format: "mp3"}` |
| GET | `/api/media/{id}/download` | File attachment; 409 until ready |
| GET / POST | `/api/media/{id}/transcript` | Read transcript status/text or queue source captions with local Whisper fallback |
| GET | `/api/media/{id}/transcript/download` | Download the completed transcript as UTF-8 text; 409 until ready |
| POST | `/api/media/{id}/conversions/{format}` | Start an on-demand `mp4` or `mp3` conversion |
| GET | `/api/media/{id}/conversions/{format}/download` | Download a completed derived file |
| GET | `/api/media/{id}/conversions/{format}/stream` | Seekable playback of a completed MP4 or MP3 |
| GET | `/api/extension/info` | Extension discovery: app name, versions, `frontend_url`, capabilities, and limits |
| GET / POST | `/api/streams` | List stream sessions, or create one from `{url, page_url?, title?, kind?, headers?, is_live?, quality?, record?}` |
| GET / DELETE | `/api/streams/{id}` | Session detail, or stop it (a running recording is saved) |
| POST | `/api/streams/{id}/record` / `/api/streams/{id}/record/stop` | Start, or stop and save, a library recording |
| GET | `/api/streams/{id}/live.mp4[?start=]` | Fragmented MP4 playback; `start` seeks finished videos |
| GET | `/api/streams/{id}/index.m3u8` / `/api/streams/{id}/proxy/{token}` | Proxied HLS playlist and its resources for HLS sessions |
| POST | `/api/convert` | Create legacy job from `{urls, options}` |
| GET | `/api/jobs` / `/api/jobs/{id}` | Legacy job list/detail, including files |
| GET | `/api/jobs/{id}/logs` | Execution log |
| GET | `/api/jobs/{id}/download?file=` | Per-file legacy download |
| GET | `/api/jobs/{id}/download-zip` | Legacy outputs as ZIP |
| GET | `/api/jobs/{id}/videos` / `/api/videos` | Legacy video listing |
| GET | `/api/jobs/{id}/stream?file=` | Legacy playback; 202 while preparing |
| POST | `/api/jobs/{id}/discard` | Abort legacy job and purge its temporary folder |

Media items expose `id`, `source_url`, `connector`, `status`, `progress`, `stage`,
`quality`, available title/creator/duration/dimensions, timestamps, `retention_days`,
`expires_at`, `retention_override` (an individual expiration choice), file size,
`error_message`, `playback_warning`, `stream_url`, `thumbnail_url`, `download_url`,
`file_name`, `media_kind`, `playback_format`, generated `keywords`, and persistent
`conversions` state for MP4 and MP3 outputs, and `transcript` status/source/language
with its text and download URLs. Transcript text is returned by the transcript
endpoint when ready.

The [Live & streams API](docs/live-streams.md#api) documents the session fields,
status values, and error codes.

Routes include `#/library`, `#/library/add`, `#/search`, `#/keywords`, `#/recommendations`, `#/settings`, `#/feed`, `#/feed/<id>`, `#/watch`,
`#/watch/<id>`, `#/live`, `#/live/<session-id>`, `#/watch-history`, `#/watch-later`, `#/downloads`, `#/convert`,
`#/convert/<job-id>`, `#/history`, and `#/videos`.

## Configuration and storage

See `.env.example` for backend options: `BACKEND_HOST`, `BACKEND_PORT`,
`ORIGINAL_PROJECT_DIR`, `CLIPFEED_SETTINGS_PATH`, `JOBS_DB_PATH`, `JOBS_ROOT`, `MEDIA_ROOT`, and
`MAX_CONCURRENT_DOWNLOADS`, `YTDLP_COOKIE_FILE` (optional Netscape cookie file),
`WHISPER_MODEL` (default `base`), `WHISPER_DEVICE` (default `cpu`),
and `RECOMMENDATION_CONNECTOR_URL` (default
`http://127.0.0.1:8301`). The runner also accepts `FRONTEND_PORT` as its starting
frontend port.

Live & streams and the browser extension use these optional variables:

- `STREAMS_MAX_SESSIONS` (default `8`), `STREAMS_MAX_RECORDINGS` (default `2`),
  and `STREAMS_MAX_VIEWERS` (default `4` per session).
- `STREAMS_ALLOW_PRIVATE_HOSTS=1` allows stream sources on loopback and private
  network addresses, such as a LAN camera. Off by default.
- `FRONTEND_PUBLIC_URL` is the web app address reported to the extension for
  **Open in ClipFeed** links. When it is not set, the address chosen by `run.py`
  or `server.exe` is reported instead.
- `MAX_UPLOAD_BYTES` also limits files the extension uploads.

The app creates `%APPDATA%\ClipFeed\settings.json` on Windows at startup. Choose
the data folder in **Settings**, or edit the file while the app is stopped:

```json
{
  "data_root": "D:\\ClipFeedData",
  "frontend_port": 4123,
  "backend_port": 8010
}
```

Use an absolute path. Environment variables and home shortcuts such as `%TEMP%`
and `~` are expanded. Saving a folder applies after restarting the app. A new
folder starts a separate library: existing files are not moved, and saved file
paths are not rewritten. Keep the original folder to return to its library by
selecting it again. Other app preferences remain in the SQLite database in that
data folder. Set `data_root` to `null`, or clear the
folder in Settings, to use the default.

Portable builds use `frontend_port` and `backend_port` on the next launch. Missing
port fields are filled from the packaged `port_mapping.json`; saved values stay
in place across rebuilds. Development `run.bat` continues to use its CLI and
environment port settings.

The equivalent settings location is `~/Library/Application Support/ClipFeed/settings.json`
on macOS and `$XDG_CONFIG_HOME/ClipFeed/settings.json` (or
`~/.config/ClipFeed/settings.json`) on Linux. `CLIPFEED_SETTINGS_PATH` selects an
alternative absolute settings-file path for hosted instances and isolated tests.

Downloaded videos, SQLite metadata, and legacy working folders default to the
operating system's temporary directory under `prod_jobs`. On Windows:

- Videos and thumbnails: `%TEMP%\prod_jobs\library`
- Database for jobs, videos, watch history, recommendation catalog, and preferences: `%TEMP%\prod_jobs\jobs.db`
- Legacy working folders: `%TEMP%\prod_jobs\<job-id>`
- Whisper model cache: `%TEMP%\prod_jobs\models\whisper`

An explicit `JOBS_ROOT` overrides the saved `data_root`; otherwise the saved folder
or default is used. `MEDIA_ROOT` and `JOBS_DB_PATH` can override the media and
database locations individually. Unset or empty environment values use the saved
folder or defaults. Files remain between app restarts but may be removed by system
temporary file cleanup. Choose a durable data folder in Settings if you want
permanent storage.
For an existing installation, stop the app and move `backend/jobs.db` to the new
database location before restarting to retain its library records (do not replace
an existing destination database). The default download concurrency is two.

Source changes to these settings require rebuilding existing portable executables
with `build.bat`; a development launch uses the updated code directly.

The recommendation catalog uses `recommendation_websites`, `recommendation_videos`,
`recommendation_video_origins`, and `recommendation_history`. It retains discovery
origins, your saved metadata, and recommendation counts across restarts. Actual
playback history remains separate in `watch_history`.

## Verification

From the repository root on Windows:

```powershell
$previousSettingsPath = $env:CLIPFEED_SETTINGS_PATH
try {
  $env:CLIPFEED_SETTINGS_PATH = Join-Path $env:TEMP "ClipFeed-tests-$([guid]::NewGuid()).json"
  .venv\Scripts\python.exe -m unittest discover -s tests -v
  .venv\Scripts\python.exe -m unittest discover -s backend/tests -v
} finally {
  $env:CLIPFEED_SETTINGS_PATH = $previousSettingsPath
}
npm.cmd --prefix frontend run build
npm.cmd --prefix frontend run test:player
npm.cmd --prefix frontend run test:app
npm.cmd --prefix frontend run test:webm
npm.cmd --prefix frontend run test:live
npm.cmd --prefix chrome-extension test
```

The temporary settings-file override keeps startup tests out of your normal
user settings. On Linux/macOS, use `.venv/bin/python` and `npm`; isolate the backend
suite with `CLIPFEED_SETTINGS_PATH="$(mktemp -d)/settings.json" .venv/bin/python -m unittest discover -s backend/tests -v`.
Browser tests require Chrome, Edge, or Chromium installed locally. Set
`PLAYER_TEST_BROWSER` to the executable path when it cannot be found automatically.
The browser suites cover player behavior, app navigation, Feed/Watch/search,
watch history, recommendations, Watch later, and download settings. They run against isolated
Vite servers and deterministic API/media
fixtures; they do not change your library or download external content.
The `test:webm` suite uses real browser media APIs to decode, play, and seek local
VP9/Opus and AV1/Opus WebM fixtures through `CustomVideoPlayer`; both passed in
Chrome 153. Its fixture-generation commands are recorded in
[`frontend/tests/native-webm.fixtures.md`](frontend/tests/native-webm.fixtures.md).
It also checks real MP3 playback and seeking with persistent thumbnail artwork.

Stream tests (`backend/tests/test_streams*.py`) cover session creation and
limits, header filtering, the private-network guard, HLS playlist rewriting and
proxying, viewer and recorder process cleanup, and recording finalization with
FFmpeg and ffprobe mocked. `test_streams_e2e.py` also plays, proxies, and records
the local HLS and DASH fixtures with a real FFmpeg, and is skipped when FFmpeg is
not on PATH. `test:live` checks the Live & streams screen with a mocked API.
The extension's `npm test` runs its Node suite, including the ClipFeed client,
routing, popup, player, and context-menu tests, with the browser APIs mocked.
None of these contact YouTube, Rumble, or other real sites. Saving a real
recording through ffprobe into a ready library item, and loading the extension
in Chrome against a running ClipFeed, are not covered by automated tests.

Launcher/build tests cover host and CLI precedence, LAN and loopback bindings,
temporary storage defaults and explicit path overrides, occupied ports, rebuild
preservation and rollback, streaming range/encoding headers, multipart uploads,
and upstream cleanup on disconnect.

Storage settings tests cover the user JSON location, defaults and environment
precedence, folder validation, atomic updates, preservation of invalid files and
unrecognized settings, and restart behavior.

The offline backend suite uses fake connectors and videos
generated locally with FFmpeg, covering connector routing, playlist rejection,
queued/active cancellation, MP4 codec conversion, thumbnails, library persistence,
API download-to-stream lifecycle, byte-range seeking, and legacy job behavior.
Processing tests cover saved preferences, migration of existing library records,
retaining original files when conversion is off, queued-job settings, optional
thumbnails, and bounded thumbnail failures. Native playback tests cover AV1/VP9
WebM files kept unchanged, explicit MP4 opt-in, MIME types, and byte-range responses.
Search tests cover provider metadata, safe result URLs, query bounds, Rumble query
encoding, HTTP error diagnostics, timeouts, empty results, partial failures, custom
provider selection, and searches with AI recommendations off. Browser checks also
cover custom-provider routes/search URLs, disabled providers, unverified result
labels, search-to-download actions, Watch later imports and saves, fallback
percentages, background title lookup/retry, and stale search responses. Title
polling checks include pagination, failures, source changes, and leaving the page.
Recommendation tests cover model discovery/import, history-to-keywords-to-playlist
generation, tool calling, verified candidates, round-robin search, settings races,
cache reuse, three-source catalog persistence, weighted fallback on model failure
or no usable picks, and disabling pending requests. The import helper is tested
offline for validation, dry runs, file/stdin input, batches, and partial failures.
Model responses are mocked; no paid
provider inference is part of the suite.
It does not download videos from external platforms; live YouTube/Rumble extraction
is not covered by this verification. Browser smoke checks also confirmed custom
playback of existing saved YouTube, Rumble, and generic-source videos, plus
390-pixel mobile layouts, actual touch swipes in both directions, and pausing
offscreen feed videos.

The backend tests ran on Windows with Python 3.14.6, FFmpeg 9.0.1, yt-dlp 2026.8.19,
yt-dlp-ejs 0.8.0, and curl-cffi 0.16.3. Node 24.18.0 and npm 11.16.0 are available in
the same development environment. These record the tested environment, not an
assertion that all other versions have been tested.

## Project layout

```text
backend/
  app/
    main.py              FastAPI routes
    config.py            Environment settings
    connectors/          Connector contract, registry, platform implementations
    routers/             Recommendations, stream sessions, and extension discovery
    services/            Downloads, search, recommendations, streams, SQLite, legacy jobs
    utils/               Working-directory lifecycle
    schemas/             API request models
  tests/                 Offline API, connector, library, and media regressions
frontend/
  src/
    App.jsx              Sidebar, search, and route shell
    components/          Library, players, feed, watch, recommendation settings
    hooks/               Playback-history tracking
    mediaUtils.js        Display helpers and browser-local preferences
chrome-extension/        ClipFeed Companion browser extension (Manifest V3)
docs/                    Guides: Live & streams, extension, recommendations, Connector
setup.py / setup.bat / setup.sh
run.py / run.bat / run.sh
build.py / build.bat      Portable Windows Debug/Release builder
backend/packaged.py       Static frontend, streaming API proxy, packaged launcher
skill/original-project/  Optional legacy pipeline location
```

## Legacy converter screenshots and features

These screenshots document the older conversion tools, not the new Library,
Watch, and Swipe feed interface.

### Convert

Paste URLs (Ctrl+V), drop a `url.json` / `.txt` file, or browse for one.
Conversion settings cover Whisper model, language, device, workers, chunk size,
GPU indices, VAD, transcript, and video-retention flags. Batch conversion isolates
failures per URL. Transcription uses available VTT subtitles first, with Whisper
and optional Silero VAD as the fallback.

![Convert screen](docs/screenshots/convert.png)

### Job monitor

Live status badges, per-file downloads (transcript `.txt` / `.vtt`, audio `.mp3`,
video `.mp4` / `.mkv`, or everything as `.zip`), inline playback, and a collapsible
execution log.

![Job monitor](docs/screenshots/job-monitor.png)

### Converted videos

Completed legacy jobs that retained their video appear here. Prepare supported
files for browser playback through FFmpeg when needed; multiple videos per job
are supported.

![Legacy video library](docs/screenshots/videos.png)

### History

SQLite-backed conversion history shows status, elapsed time, Continue/Discard for
in-progress jobs, and completed file downloads. It refreshes automatically.

![Conversion history](docs/screenshots/history.png)

### Legacy script availability

Starting a legacy conversion requires `skill/original-project/download_rumble.py`
or an `ORIGINAL_PROJECT_DIR` override containing that script. It is absent in this
checkout, so the backend logs a warning and `POST /api/convert` returns **503**.
Existing job history remains viewable. Connector-based Library, Watch, and Swipe
feed, including native library transcripts, work independently of the legacy
script.
