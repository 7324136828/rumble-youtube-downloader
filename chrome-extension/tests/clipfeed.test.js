import test from "node:test";
import assert from "node:assert/strict";
import {
  ClipFeedError,
  DEFAULT_BACKEND_URL,
  appVideoUrl,
  appWatchUrl,
  backendCandidates,
  buildStreamRequest,
  clipfeedRoute,
  contextMenuTarget,
  createStream,
  detectBackend,
  filterStreamHeaders,
  formatTimecode,
  frontendUrlFor,
  getBackendInfo,
  hlsUrl,
  isLivePageUrl,
  isPageResolvable,
  listStreams,
  loadClipFeedSettings,
  normalizeBaseUrl,
  normalizeClipFeedSettings,
  parsePlayerQuery,
  parseTimecode,
  playbackUrl,
  playerUrl,
  recordingLabel,
  saveClipFeedSettings,
  sendPageToLibrary,
  sessionSummary,
  startRecording,
  stopRecording,
  stopStream,
  streamKindFor,
  streamRequestForMedia,
  streamRequestForPage,
  streamRequestForTarget,
  unreachableMessage,
  uploadFileToLibrary,
} from "../lib/clipfeed.js";
import { downloadError } from "../lib/platforms.js";

const INFO = {
  app: "clipfeed",
  api_version: 1,
  backend_version: "test",
  frontend_url: "http://127.0.0.1:5173",
  capabilities: { library_download: true, upload: true, streams: true, live_record: true, ffmpeg: true },
  limits: { max_streams: 8, max_recordings: 2, max_upload_bytes: 1000 },
};
const STREAM_KEYS = ["url", "page_url", "title", "thumbnail_url", "kind", "headers", "is_live", "quality", "record", "source"].sort();

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Records each request and answers from a route table keyed by "METHOD path".
function mockFetch(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    const method = init.method || "GET";
    calls.push({ url: String(url), method, body: init.body, headers: init.headers });
    const key = `${method} ${parsed.origin}${parsed.pathname}`;
    const route = routes[key] ?? routes[`${method} ${parsed.pathname}`];
    if (route === undefined) throw new TypeError("fetch failed");
    return typeof route === "function" ? route(init, parsed) : jsonResponse(route);
  };
  return { fetch, calls };
}

function memoryStorage(initial = {}) {
  const data = structuredClone(initial);
  return {
    data,
    async get(key) {
      return { [key]: structuredClone(data[key]) };
    },
    async set(items) {
      Object.assign(data, structuredClone(items));
    },
  };
}

test("addresses normalize to a base URL and settings default to the local ClipFeed backend", async () => {
  assert.equal(normalizeBaseUrl("127.0.0.1:8000"), "http://127.0.0.1:8000");
  assert.equal(normalizeBaseUrl(" http://localhost:8010/api/ "), "http://localhost:8010");
  assert.equal(normalizeBaseUrl("https://clipfeed.lan/base/"), "https://clipfeed.lan/base");
  assert.equal(normalizeBaseUrl("ftp://host"), null);
  assert.equal(normalizeBaseUrl("http://user:secret@host"), null);
  assert.equal(normalizeBaseUrl(""), null);
  assert.deepEqual(normalizeClipFeedSettings(undefined), {
    backendUrl: DEFAULT_BACKEND_URL,
    frontendUrl: "",
    defaultQuality: "best",
    enabled: true,
  });
  assert.deepEqual(normalizeClipFeedSettings({ backendUrl: "nonsense://", defaultQuality: "4k", enabled: false }), {
    backendUrl: DEFAULT_BACKEND_URL,
    frontendUrl: "",
    defaultQuality: "best",
    enabled: false,
  });

  const storage = memoryStorage();
  assert.deepEqual(await loadClipFeedSettings(storage), normalizeClipFeedSettings({}));
  const saved = await saveClipFeedSettings(storage, { backendUrl: "localhost:8010", defaultQuality: "720p" });
  assert.equal(saved.backendUrl, "http://localhost:8010");
  assert.equal(storage.data.clipfeed.defaultQuality, "720p");
  await assert.rejects(saveClipFeedSettings(storage, { backendUrl: "ftp://x" }), /valid ClipFeed address/);
  await assert.rejects(saveClipFeedSettings(storage, { frontendUrl: "javascript:alert(1)" }), /valid ClipFeed app address/);
  const cleared = await saveClipFeedSettings(storage, { frontendUrl: "http://127.0.0.1:5173" });
  assert.equal(cleared.frontendUrl, "http://127.0.0.1:5173");
  assert.equal((await saveClipFeedSettings(storage, { frontendUrl: "" })).frontendUrl, "");
});

test("backend info must identify ClipFeed and detection returns the first candidate in order", async () => {
  const { fetch } = mockFetch({
    "GET http://127.0.0.1:8000/api/extension/info": () => jsonResponse({ detail: "Not Found" }, 404),
    "GET http://127.0.0.1:8010/api/extension/info": { app: "something-else" },
    "GET http://localhost:8000/api/extension/info": INFO,
    "GET http://localhost:8010/api/extension/info": { ...INFO, backend_version: "later" },
  });
  await assert.rejects(getBackendInfo("http://127.0.0.1:8000", { fetch }), /not ClipFeed, or its version is too old/);
  await assert.rejects(getBackendInfo("http://127.0.0.1:8010", { fetch }), /is not ClipFeed/);
  assert.deepEqual(backendCandidates("http://192.168.1.5:9000/"), [
    "http://192.168.1.5:9000",
    "http://127.0.0.1:8000",
    "http://127.0.0.1:8010",
    "http://localhost:8000",
    "http://localhost:8010",
  ]);
  const found = await detectBackend({ saved: "http://192.168.1.5:9000", fetch });
  assert.equal(found.backendUrl, "http://localhost:8000");
  assert.equal(found.info.backend_version, "test");
  assert.equal(frontendUrlFor({ frontendUrl: "" }, found.info), "http://127.0.0.1:5173");
  assert.equal(frontendUrlFor({ frontendUrl: "http://app.lan" }, found.info), "http://app.lan");

  const nothing = mockFetch({});
  await assert.rejects(detectBackend({ fetch: nothing.fetch }), (err) => {
    assert.ok(err instanceof ClipFeedError);
    assert.match(err.message, /ClipFeed was not found at http:\/\/127\.0\.0\.1:8000, http:\/\/127\.0\.0\.1:8010/);
    return true;
  });
});

test("an unreachable backend produces the actionable settings message", async () => {
  const { fetch } = mockFetch({});
  await assert.rejects(
    sendPageToLibrary("https://www.youtube.com/watch?v=abc", "best", { backendUrl: "http://127.0.0.1:8123", fetch }),
    { message: unreachableMessage("http://127.0.0.1:8123") },
  );
  assert.equal(
    unreachableMessage("http://127.0.0.1:8123"),
    "ClipFeed is not reachable at http://127.0.0.1:8123. Start ClipFeed or change its address in Settings.",
  );
});

test("saving a page posts its URL and quality to the library and surfaces backend error details", async () => {
  const { fetch, calls } = mockFetch({
    "POST /api/media": (init) => {
      const body = JSON.parse(init.body);
      if (body.urls[0].includes("bad")) return jsonResponse({ detail: "Unsupported URL(s): https://bad.example/" }, 400);
      if (body.urls[0].includes("invalid")) return jsonResponse({ detail: [{ msg: "Input should be 'best'" }, { msg: "Field required" }] }, 422);
      return jsonResponse([{ id: "v1", status: "queued" }]);
    },
  });
  const videos = await sendPageToLibrary("https://rumble.com/v1-x.html", "720p", { fetch });
  assert.deepEqual(videos, [{ id: "v1", status: "queued" }]);
  assert.deepEqual(JSON.parse(calls[0].body), { urls: ["https://rumble.com/v1-x.html"], quality: "720p" });
  assert.equal(calls[0].url, "http://127.0.0.1:8000/api/media");
  await sendPageToLibrary("https://rumble.com/v2.html", "8k", { fetch });
  assert.equal(JSON.parse(calls[1].body).quality, "best");
  await assert.rejects(sendPageToLibrary("https://bad.example/", "best", { fetch }), /Unsupported URL\(s\)/);
  await assert.rejects(sendPageToLibrary("https://invalid.example/", "best", { fetch }), /Input should be 'best'; Field required/);
  assert.throws(() => sendPageToLibrary("chrome://settings", "best", { fetch }), /Only http\(s\) pages/);
});

class FakeXhr {
  static instances = [];
  static respond = { status: 200, text: JSON.stringify({ id: "up1", status: "processing" }) };
  constructor() {
    this.upload = {};
    FakeXhr.instances.push(this);
  }
  open(method, url) {
    this.method = method;
    this.url = url;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  send(form) {
    this.form = form;
    queueMicrotask(() => {
      if (FakeXhr.respond.network) return this.onerror();
      this.upload.onprogress?.({ loaded: 4, total: 10, lengthComputable: true });
      this.upload.onprogress?.({ loaded: 10, total: 10, lengthComputable: true });
      this.status = FakeXhr.respond.status;
      this.responseText = FakeXhr.respond.text;
      this.onload();
    });
  }
}

test("uploads send multipart file, title and source URL with progress, and enforce the advertised limit", async () => {
  const file = new Blob([new Uint8Array(10)], { type: "video/mp4" });
  const progress = [];
  FakeXhr.instances = [];
  const video = await uploadFileToLibrary(
    file,
    { filename: "Clip.mp4", title: "Clip", sourceUrl: "https://site.example/watch/1", onProgress: (value) => progress.push(value) },
    { backendUrl: "http://127.0.0.1:8010/", XMLHttpRequest: FakeXhr },
  );
  assert.equal(video.id, "up1");
  const request = FakeXhr.instances[0];
  assert.equal(request.method, "POST");
  assert.equal(request.url, "http://127.0.0.1:8010/api/media/upload");
  assert.equal(request.form.get("title"), "Clip");
  assert.equal(request.form.get("source_url"), "https://site.example/watch/1");
  assert.equal(request.form.get("file").name, "Clip.mp4");
  assert.equal(request.form.get("file").size, 10);
  assert.deepEqual(progress.map((p) => p.loaded), [0, 4, 10, 10]);

  // Non-http source pages are not sent.
  await uploadFileToLibrary(file, { filename: "a.mp4", sourceUrl: "blob:https://x/1" }, { XMLHttpRequest: FakeXhr });
  assert.equal(FakeXhr.instances[1].form.get("source_url"), null);

  FakeXhr.respond = { status: 413, text: JSON.stringify({ detail: "Upload exceeds the 1 GB limit." }) };
  await assert.rejects(uploadFileToLibrary(file, {}, { XMLHttpRequest: FakeXhr }), /Upload exceeds the 1 GB limit/);
  FakeXhr.respond = { network: true };
  await assert.rejects(uploadFileToLibrary(file, {}, { XMLHttpRequest: FakeXhr }), /ClipFeed is not reachable at http:\/\/127\.0\.0\.1:8000/);
  FakeXhr.respond = { status: 200, text: JSON.stringify({ id: "up1" }) };
  await assert.rejects(
    uploadFileToLibrary(new Blob([new Uint8Array(3 * 1048576)]), { maxBytes: 1048576 }, { XMLHttpRequest: FakeXhr }),
    /larger than ClipFeed's 1 MB upload limit/,
  );

  // Without XMLHttpRequest (service worker), fetch is used.
  const { fetch, calls } = mockFetch({ "POST /api/media/upload": { id: "up2" } });
  const fetched = await uploadFileToLibrary(file, { filename: "b.mp4" }, { fetch, XMLHttpRequest: null });
  assert.equal(fetched.id, "up2");
  assert.ok(calls[0].body instanceof FormData);
});

test("stream headers keep only Referer, Origin, User-Agent, Cookie and Authorization with safe values", () => {
  const filtered = filterStreamHeaders({
    referer: "https://page.example/",
    ORIGIN: "https://page.example",
    "User-Agent": "UA/1.0",
    Cookie: "session=1",
    authorization: "Bearer token",
    "X-Api-Key": "secret",
    Range: "bytes=0-",
    Host: "evil",
  });
  assert.deepEqual(filtered, {
    Referer: "https://page.example/",
    Origin: "https://page.example",
    "User-Agent": "UA/1.0",
    Cookie: "session=1",
    Authorization: "Bearer token",
  });
  assert.deepEqual(filterStreamHeaders({ Cookie: "a=1\r\nX-Injected: 1", Referer: "x".repeat(8193), Origin: "  " }), {});
  assert.deepEqual(filterStreamHeaders(new Headers({ referer: "https://a/", "x-other": "1" })), { Referer: "https://a/" });
  assert.deepEqual(filterStreamHeaders([["cookie", "c=1"], ["accept", "*/*"]]), { Cookie: "c=1" });
  assert.deepEqual(filterStreamHeaders(null), {});
});

const hlsCandidate = (extra = {}) => ({
  hash: "h1",
  title: "Example stream",
  initiator: new URL("https://video.example/watch/1"),
  type: "http_playlist",
  playlist: [
    { key: "720", source: { kind: "hls", url: "https://cdn.example/720.m3u8", masterUrl: "https://cdn.example/master.m3u8" } },
    { key: "1080", source: { kind: "hls", url: "https://cdn.example/1080.m3u8", masterUrl: "https://cdn.example/master.m3u8" } },
  ],
  ...extra,
});

test("routing: platform pages go to ClipFeed by page URL, other sites upload or stream their direct media", () => {
  assert.equal(isPageResolvable("https://www.youtube.com/watch?v=x"), true);
  assert.equal(isPageResolvable("https://youtu.be/x"), true);
  assert.equal(isPageResolvable("https://rumble.com/v1.html"), true);
  assert.equal(isPageResolvable("https://notrumble.com/v1.html"), false);
  assert.equal(isPageResolvable("https://video.example/"), false);

  const youtube = clipfeedRoute({ is_youtube: true, initiator: "https://www.youtube.com/watch?v=abc", playlist: [] });
  assert.deepEqual([youtube.library, youtube.stream, youtube.pageUrl], ["page", "page", "https://www.youtube.com/watch?v=abc"]);

  const rumble = clipfeedRoute({ initiator: new URL("https://rumble.com/v7-x.html"), playlist: [{ source: { kind: "direct", url: "https://1a-1791.com/a.mp4" } }] });
  assert.deepEqual([rumble.library, rumble.stream], ["page", "page"]);

  const generic = clipfeedRoute(hlsCandidate());
  assert.deepEqual([generic.library, generic.stream, generic.live], ["upload", "direct", false]);

  const notDownloadable = clipfeedRoute(hlsCandidate(), { browserDownloadable: false });
  assert.equal(notDownloadable.library, "page");

  const separateAudio = clipfeedRoute({ initiator: "https://video.example/p", playlist: [{ source: { kind: "direct", url: "https://cdn/v.mp4", audioUrl: "https://cdn/a.m4a" } }] });
  assert.equal(separateAudio.stream, "page", "Separate audio/video cannot be one direct stream URL");

  const drm = clipfeedRoute(hlsCandidate({ has_drm: true }));
  assert.deepEqual([drm.library, drm.stream], [null, null]);
  assert.match(drm.reason, /DRM/);

  const live = clipfeedRoute(hlsCandidate({ live: true }));
  assert.deepEqual([live.library, live.stream, live.live], [null, "direct", true]);
  assert.equal(clipfeedRoute({ duration: "live", is_youtube: true, initiator: "https://www.youtube.com/live/abc" }).live, true);
});

test("HLS masters and DASH manifests with separate audio renditions are streamed by their manifest", () => {
  // Shape produced by makeSourceCandidate for an HLS master with an EXT-X-MEDIA TYPE=AUDIO group.
  const withAudioGroup = (extra = {}) => ({
    initiator: "https://example.com/watch/1",
    type: "m3u8_playlist",
    master_url: new URL("https://cdn.example.net/master.m3u8"),
    playlist: [{
      key: "720",
      source: { kind: "hls", url: "https://cdn.example.net/v720.m3u8", audioUrl: "https://cdn.example.net/aud.m3u8", masterUrl: "https://cdn.example.net/master.m3u8" },
      av: { video: new URL("https://cdn.example.net/v720.m3u8"), audio: new URL("https://cdn.example.net/aud.m3u8") },
    }],
    ...extra,
  });
  for (const live of [false, true]) {
    const route = clipfeedRoute(withAudioGroup({ live }));
    assert.equal(route.stream, "direct", `live=${live}`);
    const body = streamRequestForMedia(withAudioGroup({ live }), { headers: { Cookie: "sid=1", Referer: "https://example.com/watch/1" } });
    assert.deepEqual(
      [body.url, body.kind, body.headers.Cookie, body.is_live],
      ["https://cdn.example.net/master.m3u8", "hls", "sid=1", live ? true : null],
    );
  }
  const dash = clipfeedRoute({
    initiator: "https://d.example/p",
    playlist: [{ key: "v1", source: { kind: "dash", url: "https://d.example/m.mpd", representationId: "v1" }, av: { video: new URL("https://d.example/m.mpd"), audio: new URL("https://d.example/a.mp4") } }],
  });
  assert.equal(dash.stream, "direct");
  // A bare HLS media playlist (no master) with a separate audio URL still needs page resolution.
  const noMaster = clipfeedRoute({ initiator: "https://e.example/p", playlist: [{ source: { kind: "hls", url: "https://e.example/v.m3u8", audioUrl: "https://e.example/a.m3u8" } }] });
  assert.equal(noMaster.stream, "page");
});

test("live media is no longer rejected as unsupported; browser downloads point to ClipFeed instead", () => {
  const reason = downloadError(hlsCandidate({ live: true }), 0);
  assert.match(reason, /Watch live or Record live via ClipFeed/);
  assert.doesNotMatch(reason, /not implemented/);
  assert.match(downloadError({ duration: "live", playlist: [{}] }), /ClipFeed/);
});

test("stream requests for detected media use the manifest with captured headers or the platform page", () => {
  const body = streamRequestForMedia(hlsCandidate({ live: true }), {
    variantKey: "1080",
    headers: { Referer: "https://video.example/watch/1", Cookie: "sid=1", "X-Other": "no" },
    quality: "720p",
    record: true,
    userAgent: "Mozilla/5.0 Test",
  });
  assert.deepEqual(Object.keys(body).sort(), STREAM_KEYS);
  assert.deepEqual(body, {
    url: "https://cdn.example/master.m3u8",
    page_url: "https://video.example/watch/1",
    title: "Example stream",
    thumbnail_url: null,
    kind: "hls",
    headers: { Referer: "https://video.example/watch/1", Cookie: "sid=1", "User-Agent": "Mozilla/5.0 Test" },
    is_live: true,
    quality: "720p",
    record: true,
    source: "extension",
  });

  const direct = streamRequestForMedia({
    initiator: "https://files.example/page",
    title: "Clip",
    thumbnail_url: new URL("https://files.example/t.jpg"),
    playlist: [{ source: { kind: "direct", url: "https://files.example/v.webm" } }],
  });
  assert.equal(direct.kind, "progressive");
  assert.equal(direct.headers.Referer, "https://files.example/page", "The page becomes the Referer when none was captured");
  assert.equal(direct.thumbnail_url, "https://files.example/t.jpg");
  assert.equal(direct.is_live, null);

  const dash = streamRequestForMedia({ initiator: "https://d.example/", playlist: [{ source: { kind: "dash", url: "https://d.example/m.mpd" } }] });
  assert.equal(dash.kind, "dash");

  const platform = streamRequestForMedia(
    { is_youtube: true, duration: "live", initiator: "https://www.youtube.com/watch?v=abc", title: "Live show", playlist: [] },
    { headers: { Cookie: "SID=secret" } },
  );
  assert.equal(platform.url, "https://www.youtube.com/watch?v=abc");
  assert.equal(platform.kind, "page");
  assert.deepEqual(platform.headers, {}, "Platform cookies are not forwarded; ClipFeed resolves pages itself");
  assert.equal(platform.is_live, true);

  assert.throws(() => streamRequestForMedia(hlsCandidate({ has_drm: true })), /DRM/);
});

test("page, link and video targets produce valid stream bodies and context-menu targets", () => {
  const page = streamRequestForPage("https://rumble.com/v1-live.html", { title: "T", isLive: true, record: true });
  assert.deepEqual(Object.keys(page).sort(), STREAM_KEYS);
  assert.equal(page.kind, "auto");
  assert.equal(page.page_url, "https://rumble.com/v1-live.html");
  assert.equal(page.is_live, true);
  assert.equal(page.record, true);
  assert.equal(streamRequestForPage("https://cdn.example/live/index.m3u8").kind, "hls");
  assert.throws(() => streamRequestForPage("chrome://newtab"), /http\(s\)/);
  assert.throws(() => buildStreamRequest({ url: `https://x.example/${"a".repeat(4001)}` }), /cannot be streamed/);
  assert.equal(buildStreamRequest({ url: "https://x.example/", title: "t".repeat(600) }).title.length, 500);

  const tab = { url: "https://page.example/watch", title: "Page" };
  assert.deepEqual(contextMenuTarget({ linkUrl: "https://www.youtube.com/watch?v=1", pageUrl: tab.url }, tab), {
    url: "https://www.youtube.com/watch?v=1", pageUrl: tab.url, source: "link",
  });
  assert.deepEqual(contextMenuTarget({ mediaType: "video", srcUrl: "https://cdn.example/v.mp4", pageUrl: tab.url }, tab), {
    url: "https://cdn.example/v.mp4", pageUrl: tab.url, source: "video",
  });
  assert.deepEqual(contextMenuTarget({ mediaType: "video", srcUrl: "blob:https://page.example/1", pageUrl: tab.url }, tab), {
    url: tab.url, pageUrl: tab.url, source: "page",
  });
  assert.deepEqual(contextMenuTarget({ pageUrl: tab.url }, tab), { url: tab.url, pageUrl: tab.url, source: "page" });
  assert.equal(contextMenuTarget({ pageUrl: "chrome://extensions" }, { url: "chrome://extensions" }), null);

  const video = streamRequestForTarget({ url: "https://cdn.example/v.mp4", pageUrl: tab.url, source: "video" }, { quality: "480p" });
  assert.deepEqual([video.kind, video.page_url, video.headers.Referer, video.quality], ["progressive", tab.url, tab.url, "480p"]);
  const link = streamRequestForTarget({ url: "https://www.youtube.com/watch?v=1", pageUrl: tab.url, source: "link" }, { title: "Page" });
  assert.deepEqual([link.kind, link.url, link.title], ["auto", "https://www.youtube.com/watch?v=1", null]);

  assert.equal(streamKindFor("https://a/b/index.M3U8?x=1"), "hls");
  assert.equal(streamKindFor("https://a/manifest.mpd"), "dash");
  assert.equal(streamKindFor("https://a/v.mp4"), "progressive");
  assert.equal(streamKindFor("https://www.youtube.com/watch?v=1"), "auto");
});

test("stream session endpoints use the documented methods and paths", async () => {
  const session = { id: "abc123", is_live: false, status: "ready", playback: { mp4: "/api/streams/abc123/live.mp4", hls: "/api/streams/abc123/index.m3u8" } };
  const { fetch, calls } = mockFetch({
    "POST /api/streams": (init) => {
      const body = JSON.parse(init.body);
      if (body.url.includes("busy")) return jsonResponse({ detail: "Too many active streams (8)." }, 429);
      if (body.url.includes("fail")) return jsonResponse({ detail: "Could not resolve the stream: private video" }, 422);
      return jsonResponse(session, 201);
    },
    "GET /api/streams": [session],
    "DELETE /api/streams/abc123": { stopped: true },
    "POST /api/streams/abc123/record": { ...session, status: "recording" },
    "POST /api/streams/abc123/record/stop": { ...session, status: "finalizing" },
  });
  const options = { backendUrl: "http://127.0.0.1:8000", fetch };
  const created = await createStream({ ...streamRequestForPage("https://rumble.com/v1.html"), source: "app" }, options);
  assert.equal(created.id, "abc123");
  assert.equal(JSON.parse(calls[0].body).source, "extension");
  await assert.rejects(createStream(streamRequestForPage("https://busy.example/"), options), /Too many active streams/);
  await assert.rejects(createStream(streamRequestForPage("https://fail.example/"), options), /private video/);
  assert.equal((await listStreams(options)).length, 1);
  assert.deepEqual(await stopStream("abc123", options), { stopped: true });
  assert.equal((await startRecording("abc123", options)).status, "recording");
  assert.equal((await stopRecording("abc123", options)).status, "finalizing");
  assert.deepEqual(calls.slice(-4).map((call) => `${call.method} ${new URL(call.url).pathname}`), [
    "GET /api/streams",
    "DELETE /api/streams/abc123",
    "POST /api/streams/abc123/record",
    "POST /api/streams/abc123/record/stop",
  ]);

  assert.equal(playbackUrl(session, "http://127.0.0.1:8000"), "http://127.0.0.1:8000/api/streams/abc123/live.mp4");
  assert.equal(playbackUrl(session, "http://127.0.0.1:8000", { start: 90.7 }), "http://127.0.0.1:8000/api/streams/abc123/live.mp4?start=90");
  assert.equal(playbackUrl({ ...session, is_live: true }, "http://h:1", { start: 90 }), "http://h:1/api/streams/abc123/live.mp4", "Live playback cannot seek");
  assert.equal(playbackUrl({ ...session, playback: { mp4: "https://evil.example/x" } }, "http://h:1"), "http://h:1/api/streams/abc123/live.mp4");
  assert.equal(hlsUrl(session, "http://h:1/"), "http://h:1/api/streams/abc123/index.m3u8");
  assert.equal(hlsUrl({ ...session, playback: { mp4: "x", hls: null } }, "http://h:1"), null);
});

test("player and app links carry the session and backend safely", () => {
  assert.equal(
    playerUrl({ id: "abc" }, { backendUrl: "http://127.0.0.1:8010/", getURL: (path) => `chrome-extension://id/${path}` }),
    "chrome-extension://id/player/player.html?session=abc&backend=http%3A%2F%2F127.0.0.1%3A8010",
  );
  assert.deepEqual(parsePlayerQuery("?session=abc&backend=http%3A%2F%2F127.0.0.1%3A8010"), {
    sessionId: "abc",
    backendUrl: "http://127.0.0.1:8010",
  });
  assert.deepEqual(parsePlayerQuery("?session=../../x&backend=javascript:alert(1)"), { sessionId: null, backendUrl: null });
  assert.equal(appWatchUrl({ id: "abc" }, "http://127.0.0.1:5173/"), "http://127.0.0.1:5173/#/live/abc");
  assert.equal(appWatchUrl({ id: "abc" }, ""), null);
  assert.equal(appVideoUrl("v 1", "http://app"), "http://app/#/watch/v%201");
  assert.equal(parseTimecode("90"), 90);
  assert.equal(parseTimecode("1:30"), 90);
  assert.equal(parseTimecode("1:01:30"), 3690);
  assert.equal(parseTimecode("1:99"), null);
  assert.equal(parseTimecode("abc"), null);
  assert.equal(formatTimecode(3690), "1:01:30");
  assert.equal(formatTimecode(65), "1:05");
});

test("recording statuses use the ClipFeed app wording without repeating the word", () => {
  assert.deepEqual(
    ["recording", "finalizing", "completed", "failed", "stopped"].map(recordingLabel),
    ["Recording", "Saving to library", "Saved to library", "Recording failed", "Recording stopped"],
  );
  assert.equal(recordingLabel("paused"), "Recording paused");
  assert.equal(
    sessionSummary({ status: "recording", viewers: 1, recording: { status: "recording", bytes: 2048 } }),
    "1 viewer · Recording · 2 KB",
  );
  assert.equal(
    sessionSummary({ status: "stopped", viewers: 0, recording: { status: "completed", bytes: 0 } }),
    "stopped · 0 viewers · Saved to library",
  );
});

test("well-known live page addresses are recognised", () => {
  for (const url of [
    "https://www.youtube.com/live/abc123",
    "https://youtube.com/@channel/live",
    "https://m.youtube.com/channel/UC123/live",
  ])
    assert.equal(isLivePageUrl(url), true, url);
  for (const url of [
    "https://www.youtube.com/watch?v=abc",
    "https://www.youtube.com/@channel/livestreams",
    "https://rumble.com/live",
    "chrome://newtab",
    null,
  ])
    assert.equal(isLivePageUrl(url), false, String(url));
});
