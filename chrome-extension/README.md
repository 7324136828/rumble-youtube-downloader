# ClipFeed Companion (Manifest V3)

Version **1.1.0**. A Chrome/Edge extension (Chrome/Edge 116 or newer) that connects the browser to your **ClipFeed** library (the FastAPI + React app in this repository). It finds the videos, streams and live streams a page plays and lets you:

- **Save to ClipFeed** — download a video into the ClipFeed library.
- **Stream in ClipFeed** — start watching right away while ClipFeed pulls the source, like a live stream, without waiting for a full download.
- **Watch live / Record live** — route YouTube, Rumble and any HLS/DASH live stream the browser sees through ClipFeed, and optionally record it into the library.
- **Download** — the original Smart Video Downloader features (local browser downloads, audio export, quality selection, history) still work unchanged.

## Install (unpacked)

1. Start ClipFeed (the backend listens on `http://127.0.0.1:8000` by default).
2. Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked** and select this `chrome-extension` folder. (`build.ps1` also produces `dist/extension.zip` / `.crx`.)
3. Pin **ClipFeed Companion** and open its popup. The **ClipFeed** section at the top shows a green dot when the extension can reach ClipFeed.

## Connect to ClipFeed

Open **ClipFeed → Settings** in the popup:

- **ClipFeed address** — the backend/API address. **Detect** checks the saved address, then `127.0.0.1`/`localhost` on ports 8000 and 8010, using `GET /api/extension/info`, and saves the first server that identifies itself as ClipFeed.
- **ClipFeed app address** (optional) — the web app address used for **Open in ClipFeed** links (for example `http://127.0.0.1:5173`). It is filled in automatically when the backend reports `frontend_url` (`FRONTEND_PUBLIC_URL`).
- **Default ClipFeed quality** — `best`, `1080p`, `720p` or `480p` for library downloads and streams.
- **Show ClipFeed actions** — turn the ClipFeed buttons off without affecting local downloads.

Settings are stored in `chrome.storage.local` under the `clipfeed` key. If ClipFeed is not running, every action reports: *ClipFeed is not reachable at &lt;address&gt;. Start ClipFeed or change its address in Settings.*

## Features

**Page actions** (popup, any http(s) page, even when no media was detected): **Save page to ClipFeed** (`POST /api/media` with the page URL), **Stream in ClipFeed** (`POST /api/streams`), and on live pages **Watch live** / **Record live**.

**Per detected video** (next to Copy URL / Audio / Download):

- **Send to ClipFeed** — for sites ClipFeed resolves itself (YouTube, Rumble and other well-known yt-dlp sites) the page URL is sent to `POST /api/media`, so ClipFeed downloads with its own connectors and cookies. For other sites the extension runs its normal in-browser processing pipeline and **uploads the finished file** to `POST /api/media/upload` (with title and source page) instead of saving it with Chrome. Upload progress appears in the Downloads list; when finished, **Open in ClipFeed** opens the video in the app.
- **Stream** — creates a ClipFeed stream session (platform pages by page URL; other sites by their manifest/direct URL plus the request headers the browser used: only `Referer`, `Origin`, `User-Agent`, `Cookie` and `Authorization`) and opens the player.
- **Live media** — previously rejected with "Live recording is not implemented". It now offers **Watch live via ClipFeed** and **Record live to ClipFeed**. Live streams still cannot be saved as a browser download.

**ClipFeed streams** list in the popup shows active backend sessions (LIVE badge, status, viewers, recording size/duration) with **Watch**, **Record / Stop recording**, **Open in library** (finished recordings) and **Stop**.

**Player page** (`player/player.html?session=<id>&backend=<address>`) plays the session's fragmented MP4 (`/api/streams/<id>/live.mp4`) in a native `<video>`. Live sessions show a LIVE badge and **Go live**; finished videos can jump to a start time (`?start=` reload). It polls the session, controls recording, offers **Open in ClipFeed app**, **Copy HLS link** (for VLC) and **Stop stream**, and shows retryable errors.

**Context menus**: **Save to ClipFeed** and **Stream in ClipFeed** on pages, links and videos (link → link URL; video → its http(s) source, otherwise the page; page → page URL). **Save to ClipFeed** on a live page (a YouTube `/live/…`, `@channel/live` or `channel/…/live` address, or a page where a live stream was detected) records the live stream into the library, like **Record live**, instead of queueing a library download. Results and errors, including a browser upload that fails after it started, are shown as the last ClipFeed action in the popup.

## Privacy, security and limits

- Captured `Cookie`/`Authorization`/`User-Agent` values are kept only in the browser session's in-memory storage, never added to browser-download header rules, and are sent only to the ClipFeed address you configured — and only when you stream non-platform media. Platform pages (YouTube, Rumble, ...) are resolved by ClipFeed with its own settings; page cookies are not forwarded.
- DRM-protected media (Widevine/FairPlay) is not supported and is never circumvented.
- The backend limits concurrent streams/recordings and upload size (`STREAMS_MAX_SESSIONS`, `STREAMS_MAX_RECORDINGS`, `MAX_UPLOAD_BYTES`); the extension shows the backend's message when a limit is reached.
- Uploads use one background processing job at a time, like local downloads.

## Development

`npm test` runs the Node test suite (`node --test`). ClipFeed-specific tests: `tests/clipfeed.test.js` (client library, routing, header filtering), `tests/clipfeed-service-worker.test.js` (message handlers, live routing, upload task flow, context menus), `tests/clipfeed-popup.test.js`, `tests/clipfeed-player.test.js` and `tests/clipfeed-manifest.test.js` (manifest/CSP/file checks).

---

# Smart Video Downloader history

ClipFeed Companion is based on the Smart Video Downloader extension. Its changelog follows.

## What changed in 1.0.12

Completed videos in the **Downloads** information panel now have **Retrieve** and **Delete** buttons. Retrieve shows the existing saved file in its folder without downloading or processing it again. If the file was moved/deleted or its browser download record is unavailable, the panel reports that it cannot be retrieved. Delete removes the extension's information for that finished task; it keeps the saved file and Chrome's download history. Failed or cancelled entries can also be deleted. Active tasks keep their Cancel button.

**Settings → Keep downloaded videos in the information panel** is on by default. Completed information persists after browser restarts, and all retained entries are accessible in the scrollable Downloads list. The panel retains up to 50 recent finished results alongside every active task. Turning the option off and saving clears completed information and removes subsequent successful entries when saving finishes. Downloads in progress and failed results remain visible. Turning it back on retains future completed entries; previously removed information stays removed.

## What changed in 1.0.11

**Settings → Parallel segment downloads** accepts any positive whole number, with no configured upper limit. The default is four. The preference is saved and applies to new HLS downloads; existing jobs retain the count they started with. Explicitly throttled sources still fetch one segment at a time. The queue prepares only available segments, so a count greater than a playlist's length does not create extra workers. Higher counts can increase concurrent disk usage, memory, and network requests, especially for encrypted segments. Saving settings also preserves preferences that are not shown in the popup.

## What changed in 1.0.10

All supported finite HLS downloads now use the existing packet pipeline with up to four concurrent segment requests, or one when throttling is explicitly enabled. Completed segments are remuxed in playlist order while more segments download. This removes the serial network requests and command-path overhead of the previous ordinary HLS route. Query inheritance remains an explicit site/source setting; DASH continues using checked manifest snapshots and FFmpeg. Media and initialization requests identify themselves as segments so Rumble archive byte ranges are validated correctly, and transient connection/server failures have bounded, cancellable retries.

The reported [Rumble video](https://rumble.com/v7glz4o-trump-1989-narrative.html) has a finite 720p playlist lasting 340.125 seconds, with 34 segments totaling 75,909,136 input bytes. A full download, packet remux, and output validation took 3.72 seconds with four requests in flight in a Node benchmark using disk files. The output had H264 video and AAC audio and decoded completely without errors. A local-only packet remux with validation took 2.92 seconds; native FFmpeg streamcopy took 0.20 seconds on a warm run and 3.22 seconds on its first execution, with FFprobe checks separate. These timings exclude playlist/engine startup and Chrome's final save; Node disk adapters also exclude extension messaging and browser OPFS overhead. They do not promise the same speed on another connection or in an installed extension.

Using the same actual Rumble segments already on disk, the previous manifest path needed 56.45 seconds to consume the first eight and remained incomplete at a 120-second measurement limit. Its completed remux time is unknown; the timeout is not a completed-download measurement. The parallel packet path completed all 34 locally in 2.92 seconds, including validation. This isolates substantial read/orchestration overhead from remote network speed.

A controlled eight-segment fixture with 150 ms response latency took 5.64 seconds through the previous serial path and 0.36 seconds through the parallel packet path. Run `node tests/benchmark-hls.mjs 8 150` to reproduce that comparison. Native FFmpeg can further reduce local processing time, but a Python/native host would require separate installation and cannot directly read browser OPFS handles. This release keeps downloading and processing inside the extension.

## What changed in 1.0.9

The popup now has a Downloads list shared across websites. Preparation and saving progress, recent results, and cancellation remain available after switching tabs, navigating away, or closing the source tab, even when the current page has no detected media. Each task keeps its original page and request headers independently of the page's detection cache. Downloads continue in the extension's background processing document when the popup closes; reopen it on any page to check progress.

## What changed in 1.0.8

Fixed the false **The HLS encryption key has an invalid size** error on ordinary AES-128 HLS downloads. Encrypted media segments carry key metadata, but only the key file itself must contain exactly 16 bytes. The downloader now distinguishes these resources while keeping actual key-size, response-length, and output validation. Regression coverage uses the same manifest preparation path as a real download and checks playable video/audio output.

## What changed in 1.0.7

Finite HLS and DASH now follow the original project's two processing paths. Ordinary playlists go directly to the bundled FFmpeg engine through its `jsfetch:` input. FFmpeg reads the selected segments and remuxes video/audio with `-c:v copy -c:a copy`, writing one growing file into Chrome's private disk storage. The extension checks and snapshots playlists before processing; DASH snapshots retain only the selected video and audio representations, so other qualities are not fetched.

HLS that carries playlist query parameters onto segment URLs uses an explicit JavaScript packet pipeline. It prepares at most four segments at once, or one with throttling, and consumes them in playlist order even when requests finish out of order. Each disk-backed segment is demuxed in bounded packet batches. Cached initialization files are prepended through a virtual reader, and ordinary identity AES-128 keys and sequence/explicit IVs are supported. Separate audio/video playlists feed the same muxer with independent timing. Timestamp repairs handle clock resets and declared discontinuities, normalize audio/video clock skew above 250 ms, and preserve each packet's PTS/DTS offset for B-frames.

These paths remux packets into the final container while reading segments, without joining the complete playlist into a second input file. Direct media continues to use disk-backed input files. The output uses a seekable synchronous OPFS writer, and failed resource reads or packet writes reject processing before any finished file is offered to Chrome. After track, packet, and duration checks, Chrome's downloads API saves the completed file. Temporary inputs and output are released when processing or saving ends, fails, or is canceled.

No external LibAV/FFmpeg installation is needed. There is no fixed video-size cap or allocation of a whole video input/output buffer. Physical free disk space, browser/media-engine capacity, and unusually large individual packets or encrypted segments remain practical limits.

## What changed in 1.0.6

Media preparation now uses Chrome's private disk storage instead of allocating complete video/audio inputs and outputs in memory. Network responses stream into temporary files under the extension's origin-private `video_downloader/job-*` directories. Finite playlist parts are joined in order with reads and writes capped at 1 MiB, releasing copied parts as assembly proceeds. The popup identifies this as **Assembling temporary media files**.

The already bundled LibAV engine reads input files in blocks capped at 512 KiB and writes seekable output directly to disk through a synchronous OPFS handle. This avoids queuing the complete output in memory and is supported by the required Chrome/Edge versions. No external program or library installation is needed. This avoids the full-video allocations that caused the reported **array buffer allocation failed** error; supported codec and manifest limits still apply.

Media-worker startup now preserves the extension's message handler and loads the bundled WebAssembly file from its correct packaged path, fixing engine startup failures in Chrome.

Inputs are released after processing, and the prepared output stays available until Chrome finishes or cancels its final save. Cancellation and failures release workers and remove that job's temporary files. A startup sweep removes abandoned scratch jobs from previous sessions while preserving active jobs. These files use Chrome's private storage, not the Windows `%TEMP%` folder.

## What changed in 1.0.5

Preparation now reports cumulative bytes received and completed media part counts, and the popup updates those values while preserving the card, filename edits, quality choice, and focus. Status labels distinguish fetching media, local processing, and checking the prepared file. A percentage appears only when the complete byte total is known. Unknown totals and media-engine processing/checking use an activity indicator instead of a misleading `0%`. Chrome's final save has its own download progress.

## What changed in 1.0.4

Removed the fixed 384 MB processing cap, including combined video/audio inputs and playlist segments. This release still held complete media in memory; version 1.0.6 replaces that path with temporary disk files. Processing one job at a time remains unchanged.

## What changed in 1.0.3

The reported Rumble failure saved an HLS text playlist with an `.mp4` filename. The download pipeline now reads the response bytes, follows supported finite HLS/DASH playlists, retrieves their media segments, and remuxes the result with the original project's bundled LibAV engine. A playlist, error page, or partial response is not offered to Chrome as a finished MP4.

Every browser download, including direct files, passes through local processing and output checks before saving. The checks require the requested audio/video tracks and media packets, verify response byte ranges and lengths where available, and reject assembled output substantially shorter than its finite playlist. Compressed playlists are handled using decoded bytes. Errors remain visible in the popup, and failed processing does not create a misleading download file.

Detection combines network responses, DOM media, exposed player data, structured JSON, and iframe scans. Known player IDs, overlapping master/child playlists, signed URL identities, and Rumble asset stems group related sources into one card with quality choices. Actual signed URLs remain untouched when requesting media. Different videos and content-selecting parameters retain distinct identities. Navigation clears stale results.

The popup preserves filename edits, selected qualities, pointer interaction, and focus during refresh. Pending and active requests prevent repeated downloads of the same video, quality, and output type. Task state survives service-worker restarts. **Cancel** stops preparation or an active browser download and releases workers, request-header rules, temporary files, and blob URLs; finished or failed tasks can be retried.

## Platform support

Support means the extension has a detection/download path for accessible media, subject to the limits below. Automated player fixtures and protocol tests cover these paths; they do not establish that every live page, account, region, or platform variant works.

| Platform | Detection and download path | Limits |
| --- | --- | --- |
| Amazon Prime Video | Player/protected-playback detection; generic accessible media detection. | Protected subscription playback cannot become a playable file through this extension. Use eligible official app downloads. |
| Brightcove / Kaltura | Exposed player source/configuration readers, including iframe players; direct files and finite HLS/DASH. | Publisher authentication, DRM, and unsupported manifest layouts may prevent downloads. |
| Disney+ / Hulu | Player/protected-playback detection; generic accessible media detection. | Protected subscription playback is blocked. Eligible official app downloads are separate from this extension. |
| Instagram / Facebook | Known structured video fields, DOM media, and network responses; related exposed sources grouped as variants. | Login requirements, private or unavailable media, changing page data, and undisclosed source URLs can prevent detection or retrieval. |
| Max / HBO Max | Player/protected-playback detection; generic accessible media detection. | Protected subscription playback is blocked. Use eligible official app downloads. |
| Netflix | Player/protected-playback detection; generic accessible media detection. | Protected subscription playback is blocked. Use eligible official app downloads. |
| TikTok | Known structured video addresses/variants, DOM media, and network responses. | Access restrictions, signed URL expiry, and page/player changes can prevent retrieval. |
| Twitch | Network/resource discovery of finite, accessible HLS VODs and direct clips. | Live streams cannot be saved as a browser download; use **Watch live via ClipFeed** / **Record live to ClipFeed**. Account restrictions and unavailable VOD segments remain limitations. |
| Vimeo | Exposed player configuration, progressive sources, and finite HLS/DASH, including embeds. | Private/account restrictions, DRM, unavailable sources, or unsupported manifests can prevent downloads. |
| Wistia | Exposed player/embedded media assets and finite HLS/direct sources; image/storyboard assets excluded. | Availability depends on the publisher's exposed assets and access controls. |
| YouTube | Detected from the current player response. No browser download: use **Send to ClipFeed**, which downloads the video with ClipFeed's own connector. | YouTube's media server answers 403 to the addresses found in the page (they carry an `n` challenge value only YouTube's player solves), and ordinary videos expose no address at all, so **Download** is disabled with that explanation. Protected playback is unavailable; live playback goes through **Watch live** / **Record live**. |
| Rumble | Network/resource sources, quality-file asset grouping, finite HLS including archive segment URLs, and direct files. | Live recording and unavailable/unsupported sources are not offered as finished downloads. |
| Bilibili | Current BV/av player IDs and API metadata, video/audio pairing, and grouped quality variants even with a blob player. | Available qualities depend on account access. `p=` parts remain distinct. Legacy multipart direct responses requiring concatenation are unsupported. |

Netflix, Prime Video, Disney+, Hulu, and HBO Max use content protection such as [Widevine DRM](https://developers.google.com/widevine/drm/overview). The extension reports protected playback and does not retrieve licenses or decrypt DRM. Official offline options are documented by [Netflix](https://help.netflix.com/en/node/54816), [Prime Video](https://www.primevideo.com/help?language=en_US&nodeId=GMF637NHNEF9D8GT), [Disney+](https://help.disneyplus.com/article/disneyplus-en-il-downloads), [Hulu](https://help.hulu.com/article/hulu-downloads), and [HBO Max](https://help.hbomax.com/us-en/Answer/Detail/000002511).

## Formats and processing limits

- Supported processing paths include direct media, finite HLS with MPEG-TS or supported initialization/fragment tracks, and supported single-period static DASH templates, timelines, segment lists, and single-file representations.
- Video output is MP4 or WebM as selected by the detected media/container path. Audio extraction copies compatible original audio into M4A. Output filenames use the actual processed container; the extension does not label copied audio as MP3 or transcode video codecs. Playback still requires a media player supporting the original codecs.
- The extension imposes no per-video size cap. HLS stages a bounded number of segments on disk while remuxing in order; DASH streams through FFmpeg, and direct media stages complete input files. All paths write the processed output to private disk storage. Free disk space must accommodate temporary inputs, the output, and Chrome's final saved copy; allow additional room for browser/filesystem overhead. The `unlimitedStorage` permission exempts extension storage from browser quota and eviction rules, but cannot increase physical free disk space or prevent storage errors. One job is processed at a time; another can start after processing finishes while Chrome saves the previous result.
- Playlist and metadata responses retain a 4 MiB safety bound. Input reads and packet batches are capped at 512 KiB, subject to a single packet exceeding the requested batch size. JavaScript HLS AES-128 decryption buffers a complete encrypted segment per active segment preparation (limited by the configured parallel count and available segments) because Web Crypto requires one ciphertext buffer; exceptionally large segments can still run into memory limits. AES-128 support does not enable DRM-protected playback.
- Live recording, multi-period DASH, and unsupported codecs/manifest layouts remain unavailable. A detected player alone does not imply a downloadable source.
- Signed URLs can expire, and authentication/CDN restrictions can change. Play the video and use **Rescan** to refresh sources. Requests use the existing browser session and scoped Referer/Origin headers where needed.

## Install or update

1. Open `chrome://extensions/` or `edge://extensions/` and enable **Developer mode**.
2. Choose **Load unpacked** and select this `chrome-extension` folder (not `dist`), or reload the existing **ClipFeed Companion** extension after updating its files.
3. Refresh the video page, play the video, and open the extension popup.
4. Use **Rescan** if needed, choose an available quality, edit the filename, and select **Download** or the available audio action.
5. Read any detection/download message in the card or task list. Use **Cancel** to stop an active task.

The **Downloads** list shows ongoing work from every tab and retained results. You can browse other websites or close the source tab while a download is running, then reopen the popup to view its progress or cancel it. Use **Retrieve** on a completed entry to find its saved file, or **Delete** on a finished entry to remove its information. To stop retaining completed entries, turn off **Keep downloaded videos in the information panel** in Settings and save.

Use the settings button and set **Parallel segment downloads** to a positive whole number, then select **Save Settings**. This controls how many HLS segments can be prepared concurrently for subsequent downloads.

The `offscreen` permission supports local processing and retaining the finished disk-backed file and its blob URL until Chrome completes or cancels saving. The `unlimitedStorage` permission supports large temporary media files without the usual browser quota or eviction rules; see [Chrome's storage documentation](https://developer.chrome.com/docs/extensions/develop/concepts/storage-and-cookies#persistence). No executable code is loaded from a CDN.

## Verification

Run the automated suite and offline demonstration:

```powershell
npm test
npm run demo
```

An optional headless Chrome regression exercises the browser's disk storage and media worker with small local streaming fixtures:

```powershell
$env:VIDEO_DOWNLOADER_BROWSER_TEST = "1"
node --test --test-isolation=none tests/browser-media.test.js
Remove-Item Env:\VIDEO_DOWNLOADER_BROWSER_TEST
```

This requires Chrome at its default Windows installation path; set `VIDEO_DOWNLOADER_CHROME` to another executable path if needed. The fixture serves the offscreen modules locally with a mocked `chrome.runtime` for browser disk access, worker processing, native media metadata, and scratch-file cleanup checks. It does not verify the installed extension's `chrome.downloads` save or a complete large Rumble download.

The 1.0.7 Chrome integration passed ordinary HLS, query-carrying HLS with the second segment finishing before the first, combined DASH video/audio, and DASH audio extraction. Native media metadata and playable output were checked, only the output remained before saving cleanup, and no job files remained after cleanup. Cancellation with an output file locked by a worker also passed eight repeated cleanup checks.

Coverage includes source-equivalence regression tests, player/iframe fixtures, signed URL and quality grouping, navigation, stable popup interaction and changing preparation progress, concurrent and persistent task coordination, both finite HLS/DASH processing paths, byte-range and compressed-response handling, invalid/DRM/live rejection, cancellation, and actual MP4/M4A output using the bundled LibAV engine. Packet-pipeline tests exercise out-of-order fetch completion, bounded batches, timestamp resets, B-frame offsets, audio/video skew, separate fMP4 tracks, initialization caching, AES-128, and failed packet writes. Manifest-path tests check selected DASH snapshots, archive ranges, and resource authorization. Disk-storage tests verify bounded assembly, input release, isolated cleanup, and quota errors; media-engine tests also exercise virtual 8 GiB file offsets without allocating a full file. Mocked browser tests and virtual offsets do not replace testing a full large download in the installed extension.

Earlier live Bilibili verification resolved the reported `BV1wTpg6ZERF` page's title, duration, and variants, then retrieved bounded video/audio samples and merged both tracks. A full installed-browser download was not verified. The 1.0.3 Rumble regression covers the playlist-as-MP4 failure and archive response handling; live validation of every platform listed above has not been completed.

A bounded live check of the reported [Rumble Sunday Service video](https://rumble.com/v7gpce8-sunday-service-10-10-26-tom-laipply.html) found a finite VOD lasting about 2 hours 17 minutes, with 824 media segments. Summing the playlists' media byte ranges gives about 8.05 GB for the highest 1080p input and about 229 MB for the smallest 360p input. The playlists and a bounded 4,096-byte sample of the first segment were retrieved successfully. Version 1.0.7 processes segments without allocating the whole video in memory, but the full file and full installed-extension download of that Rumble video have not been verified.

## Original project and source fidelity

This project retains the reconstructed original selection, naming, discovery, and download-coordinator rules alongside their reference excerpts. [tests/provenance.json](tests/provenance.json), [tests/reference/](tests/reference/), and [original-project/README.md](original-project/README.md) document the source ranges and reconstruction boundaries. These readable modules are analyst reconstructions, not recovered original author sources; tests preserve verified behavior and comparator quirks where applicable.

The Bilibili reader follows the original project's `extension/injected/bilibili.js` and `bilibili_untrusted.js` for player IDs, track pairing, and Referer behavior. The reported page's player API worked without reusing the original WBI signing implementation. The unmodified LibAV JavaScript/WebAssembly engine comes from the original `extension/download_worker/` directory; [vendor/libav/README.md](vendor/libav/README.md) describes its provenance and retained component notices. The new platform grouping, finite playlist loader, validation, and browser lifecycle wiring extend that baseline.

The 1.0.7 merge paths adapt the supplied [original download worker](original-implementation/extension/download_worker/main.js) and [service](original-implementation/extension/service/main.js), rather than claiming recovery of the original author's source. Useful reference locations are ordinary HLS at worker line 8608, DASH at line 2783, timestamp helpers at line 4080, segment preparation at line 4283, ordered playlist construction at line 4374, concurrency setup at line 4518, and separate-track/ordered processing at lines 4539 and 4699. The service selects the query-carrying HLS path at line 10852 and hands the completed file to browser saving at line 10878. The adaptation bounds the preparation queue and packet reads, preserves PTS/DTS offsets during repairs, and rejects missing segments or failed packet writes instead of offering a partial result.

## Project structure

```text
manifest.json                 Manifest V3 configuration
background/service-worker.js Network detection, tab state, tasks, and saving
content/content.js           DOM metadata, media, navigation, and DRM signals
popup/                       Popup interface, quality choices, errors, cancellation
offscreen/offscreen.js       Manifest preflight, approved resource broker, disk/blob lifetime
offscreen/merge-worker.js    Dedicated local LibAV processing worker
lib/platforms.js             Platform labels, exposed player readers, grouping
lib/streams.js               URL identities, media sniffing, HLS/DASH parsing
lib/stream-loader.js         Finite playlist, segment, initialization, and audio loading
lib/manifest-plan.js         Finite manifest snapshots and selected resource plans
lib/manifest-merge.js        FFmpeg jsfetch streaming and selected-track codec copy
lib/hls-packets.js           Ordered HLS demuxing, timestamp repair, shared packet muxer
lib/media-merge.js           Disk reader/writer adapters, direct remuxing, output checks
lib/media-storage.js         Private temporary files, bounded assembly, cleanup
lib/youtube.js               YouTube player metadata and format pairing
lib/bilibili.js              Bilibili IDs, player/API metadata, and track pairing
lib/discovery.js             Original response classification and candidate helpers
lib/selection.js             SMART ranking and quality selection
lib/naming.js                Filename templates, sanitization, and metadata
lib/download*.js             Original planning/coordinator/OPFS library adapters
lib/model.js                 Serialization and shared media types
lib/behaviours.js             Original site configuration helpers
lib/index.js                 Library exports
vendor/libav/                Bundled local JavaScript/WebAssembly engine
tests/                       Unit, source-equivalence, and browser integration tests
original-project/            Preserved reconstructed baseline and provenance
icons/                       16, 48, and 128 pixel icons
dist/                        Packaged extension ZIP/CRX outputs
build.bat / build.ps1         Packaging scripts
CHROMEWEBSTORE.md             Draft store listing and permission disclosures
demo.js / package.json       Offline demonstration and test scripts
```

## Build and distribution

Run `build.bat` to stage runtime files and generate `dist/extension.zip` and `dist/extension.crx`. The package must include the offscreen documents, new library modules, and bundled LibAV files. Development tests, references, documentation, and keys are excluded from the staged extension. The CRX signing key is stored outside the project, in `%LOCALAPPDATA%\ClipFeedCompanion\extension-key.pem`, because a key file inside the folder used for **Load unpacked** makes the browser show an error on the extension card. The build's `dist\extension` staging folder is deleted when the build ends, so load the `chrome-extension` folder itself.

For local packed installation, use Developer mode on the browser's extensions page and install the CRX where the browser allows it. ZIP packaging is a distribution artifact, not a guarantee of Chrome Web Store acceptance. See [CHROMEWEBSTORE.md](CHROMEWEBSTORE.md) for draft listing copy, required publisher details, permission disclosures, and publication limits.
