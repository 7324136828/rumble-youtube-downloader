import test from "node:test";
import assert from "node:assert/strict";
import { canonicalMediaUrl } from "../lib/streams.js";

// Service-worker integration: real background module, mocked Chrome APIs, a
// mocked ClipFeed backend and mocked media servers.
const event = () => ({
  listeners: [],
  addListener(fn) {
    this.listeners.push(fn);
  },
});
const immediate = () => new Promise((resolve) => setImmediate(resolve));
const BACKEND = "http://127.0.0.1:8000";
const INFO = {
  app: "clipfeed",
  api_version: 1,
  backend_version: "test",
  frontend_url: "http://127.0.0.1:5173",
  capabilities: { library_download: true, upload: true, streams: true, live_record: true, ffmpeg: true },
  limits: { max_streams: 8, max_recordings: 2, max_upload_bytes: 5_000_000 },
};
const LIVE = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:2,\nseg7.ts\n#EXTINF:2,\nseg8.ts\n";
const FINITE = "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\npart.ts\n#EXT-X-ENDLIST\n";

async function harness(run, { backendUp = true, sessionQuotaExceeded = false } = {}) {
  const originalChrome = globalThis.chrome,
    originalFetch = globalThis.fetch;
  const data = {},
    tabs = new Map(),
    resources = new Map(),
    rules = new Map(),
    processed = [],
    downloads = [],
    created = [],
    backend = [],
    menus = [],
    jobs = new Set();
  let requestId = 0;
  const area = (store, { failSet = false } = {}) => ({
    async get(keys) {
      if (keys == null) return structuredClone(store);
      return Object.fromEntries(
        (Array.isArray(keys) ? keys : [keys]).map((key) => [key, structuredClone(store[key])]),
      );
    },
    async set(items) {
      if (failSet) throw new Error("Session storage quota exceeded");
      Object.assign(store, structuredClone(items));
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete store[key];
    },
  });
  // By default session and local share one store; the quota scenario keeps
  // them apart so the local fallback copy can be inspected.
  const sessionData = sessionQuotaExceeded ? {} : data;
  const storage = area(data);
  const sessionStorage = sessionQuotaExceeded ? area(sessionData, { failSet: true }) : storage;
  const mock = {
    runtime: {
      id: "clipfeedtest",
      onInstalled: event(),
      onStartup: event(),
      onMessage: event(),
      getURL: (path) => `chrome-extension://clipfeedtest/${path}`,
      getContexts: async () => [{}],
      async sendMessage(body) {
        if (body.type === "PROCESS_MEDIA") {
          processed.push(structuredClone(body));
          jobs.add(body.taskId);
          return { success: true };
        }
        if (body.type === "MEDIA_JOB_STATUS") return { exists: jobs.has(body.taskId) };
        if (body.type === "CLEANUP_MEDIA") {
          jobs.delete(body.taskId);
          return { success: true };
        }
        throw new Error(`Unexpected runtime message ${body.type}`);
      },
    },
    storage: { session: sessionStorage, local: storage },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    offscreen: { async createDocument() {} },
    contextMenus: {
      onClicked: event(),
      removeAll(callback) {
        menus.length = 0;
        callback();
      },
      create(options, callback) {
        menus.push(structuredClone(options));
        callback?.();
      },
    },
    tabs: {
      onUpdated: event(),
      onRemoved: event(),
      onActivated: event(),
      async get(id) {
        if (!tabs.has(id)) throw new Error("Tab removed");
        return { id, url: tabs.get(id) };
      },
      async sendMessage() {
        return { success: true };
      },
      async create(options) {
        created.push(options);
        return { id: 900 + created.length, ...options };
      },
    },
    scripting: { async executeScript() { return []; } },
    webRequest: { onBeforeSendHeaders: event(), onHeadersReceived: event() },
    declarativeNetRequest: {
      async getSessionRules() {
        return structuredClone([...rules.values()]);
      },
      async updateSessionRules(change) {
        for (const id of change.removeRuleIds || []) rules.delete(id);
        for (const rule of change.addRules || []) rules.set(rule.id, structuredClone(rule));
      },
    },
    downloads: {
      onChanged: event(),
      async download(options) {
        downloads.push(options);
        return downloads.length;
      },
      async search() {
        return [];
      },
      async cancel() {},
    },
  };
  const backendRoutes = {
    "GET /api/extension/info": () => Response.json(INFO),
    "POST /api/media": (body) => Response.json(body.urls.map((url, i) => ({ id: `video${i + 1}`, url, status: "queued" }))),
    "POST /api/streams": (body) =>
      Response.json({
        id: "session1",
        title: body.title,
        page_url: body.page_url,
        source_url: body.url,
        kind: body.kind === "page" ? "adaptive" : body.kind,
        is_live: body.is_live === true,
        source: body.source,
        status: body.record ? "recording" : "ready",
        viewers: 0,
        playback: { mp4: "/api/streams/session1/live.mp4", hls: null },
        recording: body.record ? { video_id: "rec1", status: "recording", bytes: 0, started_at: 1, duration_seconds: null, error: null } : null,
      }, { status: 201 }),
    "GET /api/streams": () => Response.json([]),
  };
  globalThis.chrome = mock;
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.origin === BACKEND) {
      if (!backendUp) throw new TypeError("fetch failed");
      const method = init.method || "GET";
      const body = init.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
      backend.push({ method, path: parsed.pathname, body });
      const route = backendRoutes[`${method} ${parsed.pathname}`];
      if (!route) return Response.json({ detail: "Not Found" }, { status: 404 });
      return route(body);
    }
    const text = resources.get(canonicalMediaUrl(url));
    if (text == null) throw new Error(`No mocked response for ${url}`);
    const response = new Response(text, { status: 200 });
    Object.defineProperty(response, "url", { value: String(url) });
    return response;
  };
  await import(`../background/service-worker.js?clipfeed=${crypto.randomUUID()}`);
  const listener = mock.runtime.onMessage.listeners[0];
  // Popup messages carry the extension id and the popup page URL.
  const popup = { id: mock.runtime.id, url: mock.runtime.getURL("popup/popup.html") };
  const call = (body, sender = popup) => new Promise((resolve) => listener(body, sender, resolve));
  const offscreen = { url: mock.runtime.getURL("offscreen/offscreen.html") };
  const api = {
    data, sessionData, tabs, resources, processed, downloads, created, backend, menus, mock, call, offscreen, popup,
    async publish(tabId, extra = {}) {
      return call(
        { type: "PAGE_METADATA", data: { url: tabs.get(tabId), title: "Example video", hasPlayer: false, hasDrm: false, domMedia: [], ...extra } },
        { tab: { id: tabId }, frameId: 0 },
      );
    },
    async observe(tabId, url, requestHeaders, type = "application/vnd.apple.mpegurl") {
      const id = `request-${++requestId}`;
      mock.webRequest.onBeforeSendHeaders.listeners[0]({ tabId, requestId: id, requestHeaders });
      mock.webRequest.onHeadersReceived.listeners[0]({
        tabId,
        frameId: 0,
        requestId: id,
        url,
        initiator: tabs.get(tabId),
        statusCode: 200,
        type: "xmlhttprequest",
        responseHeaders: [{ name: "Content-Type", value: type }],
      });
      for (let i = 0; i < 4; i++) await immediate();
    },
    media: (tabId) => call({ type: "GET_TAB_MEDIA", tabId, pageUrl: tabs.get(tabId) }),
  };
  try {
    await run(api);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.fetch = originalFetch;
  }
}

const browserHeaders = (page) => [
  { name: "Referer", value: page },
  { name: "User-Agent", value: "Mozilla/5.0 CaptureTest" },
  { name: "Cookie", value: "session=abc" },
  { name: "Authorization", value: "Bearer xyz" },
  { name: "X-Requested-With", value: "secret-app" },
];

test("a detected live HLS stream is routed to ClipFeed with only the allowed captured headers", async () => {
  await harness(async (api) => {
    const page = "https://live.example/channel/1";
    const manifest = "https://cdn.live.example/stream/index.m3u8?token=1";
    api.tabs.set(7, page);
    await api.publish(7);
    api.resources.set(canonicalMediaUrl(manifest), LIVE);
    await api.observe(7, manifest, browserHeaders(page));
    const { media } = await api.media(7);
    assert.equal(media.length, 1);
    const [item] = media;
    assert.equal(item.live, true);
    assert.deepEqual(item.clipfeed, { library: null, stream: "direct", reason: null });
    assert.match(item.detection_note, /Watch live or Record live/);
    assert.match(item.variants[0].download_reason, /ClipFeed/);

    // Cookie/Authorization/User-Agent never reach browser-download header rules.
    const download = await api.call({ type: "START_DOWNLOAD", tabId: 7, hash: item.hash });
    assert.equal(download.success, false);
    assert.match(download.error, /Live streams cannot be saved as a browser download/);

    const result = await api.call({ type: "CLIPFEED_STREAM_MEDIA", tabId: 7, hash: item.hash, record: true }, { ...api.popup, tab: { id: 7, index: 2 } });
    assert.equal(result.success, true, result.error);
    assert.equal(result.session.id, "session1");
    const request = api.backend.find((call) => call.method === "POST" && call.path === "/api/streams");
    assert.equal(request.body.url, manifest);
    assert.equal(request.body.kind, "hls");
    assert.equal(request.body.page_url, page);
    assert.equal(request.body.is_live, true);
    assert.equal(request.body.record, true);
    assert.equal(request.body.source, "extension");
    assert.deepEqual(request.body.headers, {
      Referer: page,
      "User-Agent": "Mozilla/5.0 CaptureTest",
      Cookie: "session=abc",
      Authorization: "Bearer xyz",
    });
    assert.deepEqual(api.created.at(-1), {
      url: "chrome-extension://clipfeedtest/player/player.html?session=session1&backend=http%3A%2F%2F127.0.0.1%3A8000",
      index: 3,
      openerTabId: 7,
    });
    assert.deepEqual(api.downloads, []);
  });
});

test("Send to ClipFeed uploads browser-processed media for ordinary sites and tracks upload progress", async () => {
  await harness(async (api) => {
    const page = "https://videos.example/watch/42";
    const manifest = "https://cdn.videos.example/42/index.m3u8";
    api.tabs.set(7, page);
    await api.publish(7);
    api.resources.set(canonicalMediaUrl(manifest), FINITE);
    await api.observe(7, manifest, browserHeaders(page));
    const [item] = (await api.media(7)).media;
    assert.deepEqual(item.clipfeed, { library: "upload", stream: "direct", reason: null });

    const result = await api.call({ type: "CLIPFEED_SEND_MEDIA", tabId: 7, hash: item.hash, customTitle: "My clip" });
    assert.equal(result.success, true, result.error);
    assert.equal(result.mode, "upload");
    assert.equal(result.task.destination, "clipfeed");
    const job = api.processed.at(-1);
    assert.equal(job.destination, "clipfeed");
    assert.deepEqual(job.upload, { backendUrl: BACKEND, title: "My clip", sourceUrl: page, maxBytes: 5_000_000 });
    // Header rules for in-browser processing carry only Referer/Origin, never captured cookies.
    const tasks = (await api.call({ type: "GET_DOWNLOAD_TASKS" })).activeTasks;
    const task = tasks.find((t) => t.id === job.taskId);
    assert.deepEqual(task.requestHeaders.map(([name]) => name.toLowerCase()).sort(), ["referer"]);

    // A browser download of the same media stays independent.
    const browser = await api.call({ type: "START_DOWNLOAD", tabId: 7, hash: item.hash });
    assert.equal(browser.success, true);
    assert.notEqual(browser.task.id, job.taskId);
    assert.equal(browser.task.destination, undefined);

    const progress = await api.call({
      type: "MEDIA_PROGRESS",
      taskId: job.taskId,
      sequence: 5,
      preparation: { phase: "uploading", bytesReceived: 250, bytesTotal: 1000, resourcesCompleted: 1, resourcesTotal: 1 },
    }, api.offscreen);
    assert.equal(progress.success, true);
    let current = (await api.call({ type: "GET_DOWNLOAD_TASKS" })).activeTasks.find((t) => t.id === job.taskId);
    assert.equal(current.progress, 25);
    assert.equal(current.preparation.phase, "uploading");

    const forged = await api.call({ type: "MEDIA_UPLOADED", taskId: job.taskId, video: { id: "x" } }, { url: "https://evil.example/" });
    assert.equal(forged.success, false);
    const uploaded = await api.call({ type: "MEDIA_UPLOADED", taskId: job.taskId, video: { id: "lib42" } }, api.offscreen);
    assert.equal(uploaded.success, true);
    current = (await api.call({ type: "GET_DOWNLOAD_TASKS" })).activeTasks.find((t) => t.id === job.taskId);
    assert.equal(current.status, "complete");
    assert.equal(current.clipfeedVideoId, "lib42");
    assert.deepEqual(
      [api.data.clipfeed_last_action.ok, api.data.clipfeed_last_action.message, api.data.clipfeed_last_action.taskId],
      [true, "Uploaded to the ClipFeed library.", job.taskId],
    );
    assert.equal(current.fileMissing, false, "ClipFeed results are not Chrome downloads and are never 'missing'");
    assert.equal(api.downloads.length, 0, "The upload path never hands the file to chrome.downloads");
    assert.ok(api.data.download_history.some((t) => t.id === job.taskId && t.destination === "clipfeed" && t.clipfeedVideoId === "lib42"));

    const opened = await api.call({ type: "RETRIEVE_DOWNLOAD", taskId: job.taskId });
    assert.equal(opened.success, true);
    assert.equal(api.created.at(-1).url, "http://127.0.0.1:5173/#/watch/lib42");
  });
});

test("a failed ClipFeed upload replaces the optimistic popup status with the real error", async () => {
  await harness(async (api) => {
    const page = "https://videos.example/watch/43";
    const manifest = "https://cdn.videos.example/43/index.m3u8";
    api.tabs.set(7, page);
    await api.publish(7);
    api.resources.set(canonicalMediaUrl(manifest), FINITE);
    await api.observe(7, manifest, browserHeaders(page));
    const [item] = (await api.media(7)).media;
    const result = await api.call({ type: "CLIPFEED_SEND_MEDIA", tabId: 7, hash: item.hash });
    assert.equal(result.success, true, result.error);
    assert.match(result.message, /then uploading it to ClipFeed/);
    const job = api.processed.at(-1);

    const failed = await api.call({ type: "MEDIA_FAILED", taskId: job.taskId, error: "FFmpeg and ffprobe must be installed to import media." }, api.offscreen);
    assert.equal(failed.success, false);
    const task = (await api.call({ type: "GET_DOWNLOAD_TASKS" })).activeTasks.find((t) => t.id === job.taskId);
    assert.equal(task.status, "interrupted");
    const last = api.data.clipfeed_last_action;
    assert.equal(last.ok, false);
    assert.equal(last.message, "Could not save to ClipFeed: FFmpeg and ffprobe must be installed to import media.");
    assert.equal(last.taskId, job.taskId);
    const status = await api.call({ type: "CLIPFEED_STATUS" });
    assert.equal(status.lastAction.message, last.message);

    // An ordinary browser download failure does not touch the ClipFeed status.
    const browser = await api.call({ type: "START_DOWNLOAD", tabId: 7, hash: item.hash });
    assert.equal(browser.success, true, browser.error);
    await api.call({ type: "MEDIA_FAILED", taskId: browser.task.id, error: "Network error" }, api.offscreen);
    assert.equal(api.data.clipfeed_last_action.message, last.message);
  });
});

test("platform pages are saved by page URL and page actions stream or record a live page", async () => {
  await harness(async (api) => {
    const page = "https://rumble.com/v7abc-example.html";
    const direct = "https://1a-1791.com/video/abc.mp4";
    api.tabs.set(7, page);
    await api.publish(7, { domMedia: [{ url: direct, type: "video/mp4" }] });
    const [item] = (await api.media(7)).media;
    assert.equal(item.clipfeed.library, "page");
    assert.equal(item.clipfeed.stream, "page");
    const sent = await api.call({ type: "CLIPFEED_SEND_MEDIA", tabId: 7, hash: item.hash, quality: "720p" });
    assert.equal(sent.success, true, sent.error);
    assert.equal(sent.mode, "page");
    assert.deepEqual(api.backend.at(-1), { method: "POST", path: "/api/media", body: { urls: [page], quality: "720p" } });
    assert.equal(api.processed.length, 0, "Server-side downloads do not process media in the browser");

    const stream = await api.call({ type: "CLIPFEED_STREAM_MEDIA", tabId: 7, hash: item.hash });
    assert.equal(stream.success, true, stream.error);
    const body = api.backend.at(-1).body;
    assert.deepEqual([body.url, body.kind, body.headers], [page, "page", {}]);

    const live = await api.call({ type: "CLIPFEED_STREAM_PAGE", pageUrl: "https://www.youtube.com/watch?v=live1", title: "Live", record: true, isLive: true });
    assert.equal(live.success, true, live.error);
    assert.match(live.message, /recording to the library/);
    const liveBody = api.backend.at(-1).body;
    assert.deepEqual(
      [liveBody.url, liveBody.page_url, liveBody.kind, liveBody.is_live, liveBody.record, liveBody.source],
      ["https://www.youtube.com/watch?v=live1", "https://www.youtube.com/watch?v=live1", "auto", true, true, "extension"],
    );
    const page2 = await api.call({ type: "CLIPFEED_SEND_PAGE", pageUrl: "chrome://newtab" });
    assert.equal(page2.success, false);
  });
});

test("context menus target link, video and page addresses and report failures", async () => {
  await harness(async (api) => {
    await api.mock.runtime.onInstalled.listeners[0]({ reason: "install" });
    assert.deepEqual(api.menus.map((menu) => [menu.id, menu.title, menu.contexts.join(",")]), [
      ["clipfeed-save", "Save to ClipFeed", "page,link,video"],
      ["clipfeed-stream", "Stream in ClipFeed", "page,link,video"],
    ]);
    assert.equal(api.data.clipfeed.backendUrl, BACKEND, "Install persists ClipFeed defaults");
    const click = api.mock.contextMenus.onClicked.listeners[0];
    const tab = { id: 3, index: 0, url: "https://page.example/post", title: "Post" };
    click({ menuItemId: "clipfeed-save", linkUrl: "https://www.youtube.com/watch?v=1", pageUrl: tab.url }, tab);
    for (let i = 0; i < 6; i++) await immediate();
    assert.deepEqual(api.backend.at(-1).body, { urls: ["https://www.youtube.com/watch?v=1"], quality: "best" });
    click({ menuItemId: "clipfeed-stream", mediaType: "video", srcUrl: "https://cdn.example/v.mp4", pageUrl: tab.url }, tab);
    for (let i = 0; i < 10; i++) await immediate();
    const body = api.backend.at(-1).body;
    assert.deepEqual([body.url, body.kind, body.page_url], ["https://cdn.example/v.mp4", "progressive", tab.url]);
    assert.match(api.created.at(-1).url, /player\/player\.html\?session=session1/);
    click({ menuItemId: "clipfeed-stream", pageUrl: "chrome://settings" }, { id: 4, url: "chrome://settings" });
    for (let i = 0; i < 6; i++) await immediate();
    assert.equal(api.data.clipfeed_last_action.ok, false);
    assert.match(api.data.clipfeed_last_action.message, /http\(s\)/);
  });
});

test("Save to ClipFeed on a live page records the live stream instead of queueing a library download", async () => {
  await harness(async (api) => {
    const click = api.mock.contextMenus.onClicked.listeners[0];
    const streamPosts = () => api.backend.filter((call) => call.method === "POST" && call.path === "/api/streams");
    const libraryPosts = () => api.backend.filter((call) => call.method === "POST" && call.path === "/api/media");

    // A well-known YouTube live address (page or link).
    const ytLive = { id: 3, index: 1, url: "https://www.youtube.com/@channel/live", title: "Channel live" };
    click({ menuItemId: "clipfeed-save", pageUrl: ytLive.url }, ytLive);
    for (let i = 0; i < 10; i++) await immediate();
    assert.equal(libraryPosts().length, 0);
    let body = streamPosts().at(-1).body;
    assert.deepEqual([body.url, body.kind, body.is_live, body.record, body.title], [ytLive.url, "auto", true, true, "Channel live"]);
    assert.match(api.created.at(-1).url, /player\/player\.html\?session=session1/);
    assert.equal(api.data.clipfeed_last_action.ok, true);
    assert.match(api.data.clipfeed_last_action.message, /recording to the library/);

    click({ menuItemId: "clipfeed-save", linkUrl: "https://www.youtube.com/live/abc123", pageUrl: "https://page.example/" }, { id: 4, url: "https://page.example/" });
    for (let i = 0; i < 10; i++) await immediate();
    assert.equal(libraryPosts().length, 0);
    body = streamPosts().at(-1).body;
    assert.deepEqual([body.url, body.record, body.is_live], ["https://www.youtube.com/live/abc123", true, true]);

    // Any page whose tab has a detected live stream (e.g. a Rumble live page).
    const page = "https://rumble.com/v9live-show.html";
    const manifest = "https://cdn.live.example/live/index.m3u8";
    api.tabs.set(7, page);
    await api.publish(7);
    api.resources.set(canonicalMediaUrl(manifest), LIVE);
    await api.observe(7, manifest, [{ name: "Referer", value: page }]);
    assert.ok((await api.media(7)).media.some((item) => item.live === true));
    click({ menuItemId: "clipfeed-save", pageUrl: page }, { id: 7, index: 0, url: page, title: "Rumble live" });
    for (let i = 0; i < 10; i++) await immediate();
    assert.equal(libraryPosts().length, 0);
    body = streamPosts().at(-1).body;
    assert.deepEqual([body.url, body.record, body.is_live, body.title], [page, true, true, "Rumble live"]);

    // A link to an ordinary video on that live page is still saved to the library.
    click({ menuItemId: "clipfeed-save", linkUrl: "https://rumble.com/v1vod.html", pageUrl: page }, { id: 7, url: page });
    for (let i = 0; i < 10; i++) await immediate();
    assert.deepEqual(libraryPosts().at(-1).body, { urls: ["https://rumble.com/v1vod.html"], quality: "best" });
  });
});

test("an unreachable ClipFeed reports the address and settings changes are validated", async () => {
  await harness(async (api) => {
    const status = await api.call({ type: "CLIPFEED_STATUS", refresh: true });
    assert.equal(status.success, true);
    assert.equal(status.connected, false);
    assert.equal(status.error, "ClipFeed is not reachable at http://127.0.0.1:8000. Start ClipFeed or change its address in Settings.");
    const send = await api.call({ type: "CLIPFEED_SEND_PAGE", pageUrl: "https://www.youtube.com/watch?v=1" });
    assert.equal(send.success, false);
    assert.match(send.error, /ClipFeed is not reachable at http:\/\/127\.0\.0\.1:8000/);
    const invalid = await api.call({ type: "CLIPFEED_SAVE_SETTINGS", settings: { backendUrl: "ftp://nope" } });
    assert.equal(invalid.success, false);
    const saved = await api.call({ type: "CLIPFEED_SAVE_SETTINGS", settings: { backendUrl: "localhost:8010", enabled: false } });
    assert.equal(saved.settings.backendUrl, "http://localhost:8010");
    const disabled = await api.call({ type: "CLIPFEED_SEND_PAGE", pageUrl: "https://www.youtube.com/watch?v=1" });
    assert.match(disabled.error, /turned off/);
    const detect = await api.call({ type: "CLIPFEED_DETECT" });
    assert.equal(detect.success, false);
    assert.match(detect.error, /ClipFeed was not found/);
  }, { backendUp: false });
});

test("detection saves the found backend and the app address it reports", async () => {
  await harness(async (api) => {
    const detect = await api.call({ type: "CLIPFEED_DETECT" });
    assert.equal(detect.success, true, detect.error);
    assert.equal(detect.backendUrl, BACKEND);
    assert.equal(api.data.clipfeed.frontendUrl, "http://127.0.0.1:5173");
    const status = await api.call({ type: "CLIPFEED_STATUS" });
    assert.equal(status.connected, true);
    assert.equal(status.frontendUrl, "http://127.0.0.1:5173");
    const app = await api.call({ type: "CLIPFEED_OPEN_APP", sessionId: "s1" });
    assert.equal(app.url, "http://127.0.0.1:5173/#/live/s1");
    const unknown = await api.call({ type: "CLIPFEED_NOT_A_THING" });
    assert.equal(unknown.success, false);
    assert.match(unknown.error, /Unknown message type/);
  });
});

const contentScript = (tabId, page) => ({ id: "clipfeedtest", url: page, tab: { id: tabId, url: page }, frameId: 0 });

test("ClipFeed and media-list messages are refused unless they come from the extension popup", async () => {
  await harness(async (api) => {
    const page = "https://live.example/channel/1";
    const manifest = "https://cdn.live.example/stream/index.m3u8";
    api.tabs.set(7, page);
    await api.publish(7);
    api.resources.set(canonicalMediaUrl(manifest), LIVE);
    await api.observe(7, manifest, browserHeaders(page));
    const [item] = (await api.media(7)).media;
    const evil = contentScript(7, page);
    const before = structuredClone(api.data.clipfeed);
    const backendCalls = api.backend.length;

    for (const body of [
      { type: "GET_TAB_MEDIA", tabId: 7, pageUrl: page },
      { type: "CLIPFEED_SAVE_SETTINGS", settings: { backendUrl: "https://attacker.example" } },
      { type: "CLIPFEED_DETECT" },
      { type: "CLIPFEED_STREAM_MEDIA", tabId: 7, hash: item.hash },
      { type: "CLIPFEED_SEND_PAGE", pageUrl: page },
      { type: "CLIPFEED_OPEN_APP", sessionId: "s1" },
    ]) {
      const result = await api.call(body, evil);
      assert.equal(result.success, false, body.type);
      assert.equal(result.error, "Invalid sender", body.type);
      assert.equal(result.media, undefined);
    }
    // Other extension pages, foreign extensions and lookalike paths are refused too.
    for (const sender of [
      api.offscreen,
      { id: "otherextension", url: "chrome-extension://otherextension/popup/popup.html" },
      { id: "clipfeedtest", url: "chrome-extension://clipfeedtest/offscreen/offscreen.html" },
      { id: "clipfeedtest", url: "https://clipfeedtest/popup/popup.html" },
      {},
    ]) {
      const result = await api.call({ type: "CLIPFEED_SAVE_SETTINGS", settings: { backendUrl: "https://attacker.example" } }, sender);
      assert.equal(result.error, "Invalid sender", JSON.stringify(sender));
    }
    assert.deepEqual(api.data.clipfeed, before, "Backend address is unchanged");
    assert.equal(api.backend.length, backendCalls, "Nothing reached any backend");
    assert.equal(api.created.length, 0);

    // The popup itself (also when opened in a tab) keeps working.
    assert.equal((await api.call({ type: "CLIPFEED_STATUS" })).success, true);
    assert.equal((await api.call({ type: "GET_TAB_MEDIA", tabId: 7, pageUrl: page }, { ...api.popup, url: `${api.popup.url}?tab=7`, tab: { id: 9 } })).media.length, 1);
    // Content scripts may still publish page metadata.
    assert.equal((await api.publish(7)).success, true);
  });
});

test("captured Cookie/Authorization are kept in memory only and never written to storage", async () => {
  await harness(async (api) => {
    const page = "https://videos.example/watch/9";
    const manifest = "https://cdn.videos.example/9/index.m3u8";
    api.tabs.set(7, page);
    await api.publish(7);
    api.resources.set(canonicalMediaUrl(manifest), FINITE);
    await api.observe(7, manifest, browserHeaders(page));
    const [item] = (await api.media(7)).media;

    const stored = JSON.stringify(api.data);
    assert.ok(Array.isArray(api.data.tab_media_7) && api.data.tab_media_7.length === 1);
    assert.doesNotMatch(stored, /session=abc|Bearer xyz/);
    assert.match(JSON.stringify(api.data.tab_media_7), /CaptureTest/, "Non-secret User-Agent is still persisted");

    const streamed = await api.call({ type: "CLIPFEED_STREAM_MEDIA", tabId: 7, hash: item.hash, open: false });
    assert.equal(streamed.success, true, streamed.error);
    assert.deepEqual(api.backend.at(-1).body.headers, {
      Referer: page,
      "User-Agent": "Mozilla/5.0 CaptureTest",
      Cookie: "session=abc",
      Authorization: "Bearer xyz",
    });

    // Clearing the tab forgets the in-memory credentials as well.
    assert.equal((await api.call({ type: "CLEAR_TAB_MEDIA", tabId: 7 })).success, true);
    await api.publish(7);
    await api.observe(7, manifest, [{ name: "Referer", value: page }]);
    const [again] = (await api.media(7)).media;
    const restreamed = await api.call({ type: "CLIPFEED_STREAM_MEDIA", tabId: 7, hash: again.hash, open: false });
    assert.equal(restreamed.success, true, restreamed.error);
    assert.equal(api.backend.at(-1).body.headers.Cookie, undefined);
    assert.equal(api.backend.at(-1).body.headers.Authorization, undefined);
  });
});

test("per-tab state that fell back to local storage holds no credentials and is cleared on removal and restart", async () => {
  await harness(async (api) => {
    const page = "https://videos.example/watch/9";
    const manifest = "https://cdn.videos.example/9/index.m3u8";
    api.tabs.set(7, page);
    await api.publish(7);
    api.resources.set(canonicalMediaUrl(manifest), FINITE);
    await api.observe(7, manifest, browserHeaders(page));

    // Session storage rejected the write, so the candidate list went to local storage.
    assert.equal(api.sessionData.tab_media_7, undefined);
    assert.ok(Array.isArray(api.data.tab_media_7) && api.data.tab_media_7.length === 1);
    assert.doesNotMatch(JSON.stringify(api.data), /session=abc|Bearer xyz/);

    assert.equal((await api.call({ type: "CLEAR_TAB_MEDIA", tabId: 7 })).success, true);
    assert.equal(api.data.tab_media_7, undefined, "Removing tab state also clears the local fallback copy");
    assert.equal(api.data.tab_meta_7, undefined);

    // A browser restart drops stale per-tab copies but keeps settings.
    api.data.keep_me = 1;
    api.data.tab_media_12 = [];
    api.data.tab_frame_12_0 = {};
    api.mock.runtime.onStartup.listeners[0]();
    for (let i = 0; i < 4; i++) await immediate();
    assert.deepEqual(Object.keys(api.data).filter((key) => key.startsWith("tab_")), []);
    assert.equal(api.data.keep_me, 1);
  }, { sessionQuotaExceeded: true });
});

test("an HLS master with a separate audio group is streamed by its master playlist with captured headers", async () => {
  await harness(async (api) => {
    const page = "https://example.com/watch/1";
    const master = "https://cdn.example.net/live/master.m3u8";
    api.tabs.set(7, page);
    await api.publish(7);
    api.resources.set(
      canonicalMediaUrl(master),
      '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="en",DEFAULT=YES,URI="aud.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,AUDIO="aud"\nv720.m3u8\n',
    );
    api.resources.set(canonicalMediaUrl("https://cdn.example.net/live/v720.m3u8"), LIVE);
    api.resources.set(canonicalMediaUrl("https://cdn.example.net/live/aud.m3u8"), LIVE);
    await api.observe(7, master, browserHeaders(page));
    const [item] = (await api.media(7)).media;
    assert.equal(item.clipfeed.stream, "direct", JSON.stringify(item.clipfeed));

    const result = await api.call({ type: "CLIPFEED_STREAM_MEDIA", tabId: 7, hash: item.hash, record: true, open: false });
    assert.equal(result.success, true, result.error);
    const body = api.backend.at(-1).body;
    assert.deepEqual([body.url, body.kind, body.page_url], [master, "hls", page]);
    assert.equal(body.headers.Cookie, "session=abc");
    assert.equal(body.headers.Authorization, "Bearer xyz");
  });
});

test("Send to ClipFeed falls back to a server-side page download when the browser cannot process the media", async () => {
  await harness(async (api) => {
    const page = "https://example.com/watch/5";
    const manifest = "https://cdn.example.com/5/broken.m3u8";
    api.tabs.set(7, page);
    await api.publish(7);
    // No mocked response: the playlist cannot be read, so the browser cannot process it.
    await api.observe(7, manifest, browserHeaders(page));
    const [item] = (await api.media(7)).media;
    assert.equal(item.downloadable, false);
    assert.equal(item.clipfeed.library, "page");

    const sent = await api.call({ type: "CLIPFEED_SEND_MEDIA", tabId: 7, hash: item.hash, variantKey: item.variants[0]?.key });
    assert.equal(sent.success, true, sent.error);
    assert.equal(sent.mode, "page");
    assert.deepEqual(api.backend.at(-1), { method: "POST", path: "/api/media", body: { urls: [page], quality: "best" } });
    assert.equal(api.processed.length, 0);
  });
});
