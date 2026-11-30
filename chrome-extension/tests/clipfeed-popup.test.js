import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs/promises";
import {
  DEFAULT_PARALLEL_DOWNLOADS,
  MIN_PARALLEL_DOWNLOADS,
  normalizeParallelDownloads,
} from "../lib/download-settings.js";

// The popup must keep working as a classic script with only the download-settings import.
const popupSource = (
  await fs.readFile(new URL("../popup/popup.js", import.meta.url), "utf8")
).replace(
  /^import\s*\{[\s\S]*?\}\s*from "\.\.\/lib\/download-settings\.js";\r?\n/m,
  "",
);
const popupHtml = await fs.readFile(new URL("../popup/popup.html", import.meta.url), "utf8");

// Same minimal DOM adapter style as popup.test.js.
class Element {
  constructor(document) {
    this.document = document;
    this.children = [];
    this.nodes = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this.attributes = new Map();
    this.style = {};
    this.value = "";
    const classes = new Set();
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle(name, force) {
        if (force) classes.add(name);
        else classes.delete(name);
      },
    };
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) || [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  emit(type, event = {}) {
    return Promise.all((this.listeners.get(type) || []).map((fn) => fn(event)));
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  set innerHTML(html) {
    this.children = [];
    this.nodes.clear();
    for (const match of html.matchAll(
      /<(input|select|button|p|div|span)\b([^>]*\bclass="([^"]+)"[^>]*)>/g,
    )) {
      const node = new Element(this.document);
      node.parent = this;
      node.value = match[2].match(/\bvalue="([^"]*)"/)?.[1] || "0";
      for (const name of match[3].split(" ")) {
        node.classList.add(name);
        this.nodes.set(`.${name}`, node);
      }
    }
  }
  querySelector(selector) {
    return this.nodes.get(selector);
  }
  contains(node) {
    return node === this || [...this.nodes.values()].includes(node);
  }
  insertBefore(node, sibling) {
    node.remove();
    const index = sibling ? this.children.indexOf(sibling) : this.children.length;
    this.children.splice(index, 0, node);
    node.parent = this;
  }
  remove() {
    if (this.parent)
      this.parent.children = this.parent.children.filter((node) => node !== this);
    this.parent = null;
  }
  replaceWith(node) {
    const parent = this.parent;
    const index = parent.children.indexOf(this);
    this.remove();
    parent.children.splice(index, 0, node);
    node.parent = parent;
  }
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

async function popupFixture(state) {
  const docEvents = new Map();
  const elements = new Map();
  const messages = [];
  let refresh;
  const document = {
    activeElement: null,
    addEventListener: (type, fn) => docEvents.set(type, fn),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element(document));
      return elements.get(id);
    },
    createElement: () => new Element(document),
  };
  // Mirror the HTML's initial hidden classes for the ClipFeed elements.
  for (const match of popupHtml.matchAll(/id="(clipfeed\w+)"[^>]*class="([^"]*)"|class="([^"]*)"[^>]*id="(clipfeed\w+)"/g)) {
    const id = match[1] || match[4];
    const classes = (match[2] || match[3]).split(" ");
    if (classes.includes("hidden")) document.getElementById(id).classList.add("hidden");
  }
  const context = vm.createContext({
    DEFAULT_PARALLEL_DOWNLOADS,
    MIN_PARALLEL_DOWNLOADS,
    normalizeParallelDownloads,
    document,
    console,
    URL,
    Date,
    window: { addEventListener() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: (fn) => {
      refresh = fn;
      return 1;
    },
    clearInterval() {},
    chrome: {
      tabs: { query: async () => (state.tab ? [state.tab] : []) },
      runtime: {
        sendMessage: async (message) => {
          messages.push(message);
          if (state.handlers?.[message.type]) return state.handlers[message.type](message);
          if (message.type === "GET_SETTINGS") return { success: true, settings: {} };
          if (message.type === "GET_DOWNLOAD_TASKS")
            return { success: true, activeTasks: structuredClone(state.tasks || []) };
          if (message.type === "GET_TAB_MEDIA")
            return { success: true, media: structuredClone(state.media || []) };
          if (message.type === "CLIPFEED_STATUS")
            return structuredClone(state.status);
          if (message.type === "CLIPFEED_LIST_STREAMS")
            return { success: true, sessions: structuredClone(state.sessions || []) };
          return { success: true };
        },
      },
    },
  });
  vm.runInContext(popupSource, context);
  await docEvents.get("DOMContentLoaded")();
  await settle();
  return {
    messages,
    element: (id) => document.getElementById(id),
    refresh: async () => {
      await refresh();
      await settle();
    },
    sent: (type) => messages.filter((message) => message.type === type),
  };
}

const connected = {
  success: true,
  settings: { backendUrl: "http://127.0.0.1:8000", frontendUrl: "", defaultQuality: "best", enabled: true },
  connected: true,
  info: { app: "clipfeed" },
  frontendUrl: "http://127.0.0.1:5173",
  lastAction: null,
  error: null,
};
const liveMedia = {
  hash: "live1",
  title: "Live show",
  type: "http_playlist",
  duration: "live",
  live: true,
  downloadable: false,
  audio_downloadable: false,
  clipfeed: { library: null, stream: "direct", reason: null },
  variants: [{ key: "720", height: 720, downloadable: false, download_reason: "Live streams cannot be saved as a browser download. Use Watch live or Record live via ClipFeed." }],
};
const finishedMedia = {
  hash: "vod1",
  title: "Finished video",
  type: "http_playlist",
  duration: 60,
  live: false,
  downloadable: true,
  clipfeed: { library: "upload", stream: "direct", reason: null },
  variants: [{ key: "1080", height: 1080, downloadable: true }, { key: "720", height: 720, downloadable: true }],
};

test("the ClipFeed section shows connection, page actions and live routing instead of an unsupported error", async () => {
  const ui = await popupFixture({
    tab: { id: 7, url: "https://live.example/channel", title: "Channel" },
    status: connected,
    media: [liveMedia],
  });
  assert.equal(ui.element("clipfeedDot").classList.contains("connected"), true);
  assert.equal(ui.element("clipfeedAddress").textContent, "Connected · http://127.0.0.1:8000");
  assert.equal(ui.element("clipfeedSavePageBtn").disabled, false);
  assert.equal(ui.element("clipfeedStreamPageBtn").disabled, false);
  // A live page offers Watch live / Record live at page level.
  assert.equal(ui.element("clipfeedWatchLiveBtn").classList.contains("hidden"), false);
  assert.equal(ui.element("clipfeedRecordLiveBtn").classList.contains("hidden"), false);
  assert.equal(ui.element("clipfeedSavePageBtn").classList.contains("hidden"), true);
  assert.equal(ui.element("clipfeedStreamPageBtn").classList.contains("hidden"), true);

  const card = ui.element("mediaList").children[0];
  assert.equal(card.querySelector(".download-btn").disabled, true, "Live is still not a browser download");
  assert.equal(card.querySelector(".clipfeed-send-btn").classList.contains("hidden"), true);
  assert.equal(card.querySelector(".clipfeed-stream-btn").classList.contains("hidden"), true);
  const watch = card.querySelector(".clipfeed-live-btn");
  const record = card.querySelector(".clipfeed-record-btn");
  assert.equal(watch.classList.contains("hidden"), false);
  assert.equal(record.classList.contains("hidden"), false);
  assert.equal(watch.disabled, false);
  assert.equal(record.disabled, false);

  await record.emit("click");
  const [request] = ui.sent("CLIPFEED_STREAM_MEDIA");
  assert.deepEqual(
    [request.tabId, request.hash, request.variantKey, request.record, request.pageUrl, request.customTitle],
    [7, "live1", "720", true, "https://live.example/channel", "Live show"],
  );
  await ui.element("clipfeedWatchLiveBtn").emit("click");
  const page = ui.sent("CLIPFEED_STREAM_PAGE").at(-1);
  assert.deepEqual([page.pageUrl, page.title, page.record, page.isLive], ["https://live.example/channel", "Channel", false, true]);
  await ui.element("clipfeedRecordLiveBtn").emit("click");
  assert.equal(ui.sent("CLIPFEED_STREAM_PAGE").at(-1).record, true);
});

test("finished media offers Send to ClipFeed and Stream; an upload task shows ClipFeed progress and completion", async () => {
  const state = {
    tab: { id: 7, url: "https://videos.example/watch/1", title: "Watch" },
    status: connected,
    media: [finishedMedia],
    tasks: [],
    handlers: {
      CLIPFEED_SEND_MEDIA: (message) => {
        const task = {
          id: "cf-task", tabId: 7, hash: message.hash, filename: "Finished video.mp4",
          pageUrl: "https://videos.example/watch/1", status: "preparing", destination: "clipfeed", startedAt: 5,
          progress: 40,
          preparation: { phase: "uploading", bytesReceived: 400, bytesTotal: 1000, resourcesCompleted: 3, resourcesTotal: 3 },
        };
        state.tasks = [task];
        return { success: true, task, mode: "upload", message: "Preparing the video in the browser, then uploading it to ClipFeed..." };
      },
    },
  };
  const ui = await popupFixture(state);
  const card = ui.element("mediaList").children[0];
  const send = card.querySelector(".clipfeed-send-btn");
  const stream = card.querySelector(".clipfeed-stream-btn");
  assert.equal(send.classList.contains("hidden"), false);
  assert.equal(stream.classList.contains("hidden"), false);
  assert.equal(card.querySelector(".clipfeed-live-btn").classList.contains("hidden"), true);
  assert.match(send.title, /upload it to the ClipFeed library/);
  assert.equal(ui.element("clipfeedWatchLiveBtn").classList.contains("hidden"), true);
  assert.equal(ui.element("clipfeedSavePageBtn").classList.contains("hidden"), false);

  card.querySelector(".variant-picker").value = "1";
  await send.emit("click");
  const request = ui.sent("CLIPFEED_SEND_MEDIA")[0];
  assert.deepEqual([request.hash, request.variantKey, request.customTitle], ["vod1", "720", "Finished video"]);
  assert.match(ui.element("clipfeedMessage").textContent, /uploading it to ClipFeed/);

  const download = ui.element("downloadList").children[0];
  assert.equal(download.dataset.taskId, "cf-task");
  assert.equal(download.querySelector(".download-source").textContent, "videos.example → ClipFeed");
  assert.equal(download.querySelector(".progress-label").textContent, "Uploading to ClipFeed...");
  assert.equal(download.querySelector(".progress-percent").textContent, "40%");
  assert.equal(download.querySelector(".progress-details").textContent, "400.0 B / 1000.0 B uploaded");

  state.tasks = [{ ...state.tasks[0], status: "complete", progress: 100, clipfeedVideoId: "lib1", preparation: null }];
  await ui.refresh();
  assert.equal(download.querySelector(".task-status").textContent, "Saved to the ClipFeed library");
  const open = download.querySelector(".retrieve-btn");
  assert.equal(open.classList.contains("hidden"), false);
  assert.equal(open.disabled, false, "ClipFeed results have no Chrome download ID but can be opened");
  assert.equal(open.textContent, "Open in ClipFeed");
  await open.emit("click");
  assert.equal(ui.sent("RETRIEVE_DOWNLOAD")[0].taskId, "cf-task");

  await stream.emit("click");
  assert.equal(ui.sent("CLIPFEED_STREAM_MEDIA")[0].record, false);
});

test("a ClipFeed upload that fails later replaces the optimistic 'uploading' message with the error", async () => {
  const state = {
    tab: { id: 7, url: "https://videos.example/watch/1", title: "Watch" },
    status: structuredClone(connected),
    media: [finishedMedia],
    tasks: [],
    handlers: {
      CLIPFEED_SEND_MEDIA: (message) => {
        const task = {
          id: "cf-task", tabId: 7, hash: message.hash, filename: "Finished video.mp4",
          pageUrl: "https://videos.example/watch/1", status: "preparing", destination: "clipfeed", startedAt: 5,
          progress: null, preparation: { phase: "fetching", bytesReceived: 0, bytesTotal: null, resourcesCompleted: 0, resourcesTotal: null },
        };
        state.tasks = [task];
        return { success: true, task, mode: "upload", message: "Preparing the video in the browser, then uploading it to ClipFeed..." };
      },
    },
  };
  const ui = await popupFixture(state);
  await ui.element("mediaList").children[0].querySelector(".clipfeed-send-btn").emit("click");
  assert.match(ui.element("clipfeedMessage").textContent, /uploading it to ClipFeed/);

  // An older background action does not hide the popup's newer message.
  state.status.lastAction = { ok: true, message: "Sent to ClipFeed: https://older.example/", at: Date.now() - 60_000 };
  await ui.refresh();
  await ui.refresh();
  assert.match(ui.element("clipfeedMessage").textContent, /uploading it to ClipFeed/);

  // The service worker records the upload failure as the last ClipFeed action.
  const error = "Could not save to ClipFeed: FFmpeg and ffprobe must be installed to import media.";
  state.tasks = [{ ...state.tasks[0], status: "interrupted", error: "FFmpeg and ffprobe must be installed to import media.", preparation: null }];
  state.status.lastAction = { ok: false, message: error, at: Date.now() + 1000, taskId: "cf-task" };
  await ui.refresh();
  await ui.refresh();
  assert.equal(ui.element("clipfeedMessage").textContent, `Last ClipFeed action: ${error}`);
  assert.equal(ui.element("clipfeedMessage").classList.contains("error"), true);
});

test("active ClipFeed streams list LIVE sessions with watch, recording and stop controls", async () => {
  const sessions = [
    {
      id: "s1", title: "Rumble live", is_live: true, status: "recording", viewers: 1,
      recording: { video_id: "rec1", status: "recording", bytes: 2 * 1048576, duration_seconds: 65, started_at: 1, error: null },
      playback: { mp4: "/api/streams/s1/live.mp4", hls: "/api/streams/s1/index.m3u8" },
    },
    {
      id: "s2", title: "Old VOD", is_live: false, status: "stopped", viewers: 0,
      recording: { video_id: "rec2", status: "completed", bytes: 1024, duration_seconds: 10, started_at: 1, error: null },
      playback: { mp4: "/api/streams/s2/live.mp4", hls: null },
    },
  ];
  const ui = await popupFixture({ tab: { id: 1, url: "https://example.com/" }, status: connected, sessions });
  assert.equal(ui.element("clipfeedStreamsSection").classList.contains("hidden"), false);
  assert.equal(ui.element("clipfeedStreamCount").textContent, "2");
  const [live, done] = ui.element("clipfeedStreamList").children;
  assert.equal(live.querySelector(".live-badge").classList.contains("hidden"), false);
  assert.equal(live.querySelector(".stream-title").textContent, "Rumble live");
  assert.equal(live.querySelector(".stream-details").textContent, "1 viewer · Recording · 2.0 MB · 1:05");
  assert.match(done.querySelector(".stream-details").textContent, /^stopped · 0 viewers · Saved to library · /);
  assert.equal(live.querySelector(".stream-record-btn").textContent, "Stop recording");
  assert.equal(done.querySelector(".live-badge").classList.contains("hidden"), true);
  assert.equal(done.querySelector(".stream-open-btn").classList.contains("hidden"), false);
  assert.equal(done.querySelector(".stream-watch-btn").disabled, true);

  await live.querySelector(".stream-record-btn").emit("click");
  assert.equal(ui.sent("CLIPFEED_STOP_RECORDING")[0].sessionId, "s1");
  await live.querySelector(".stream-watch-btn").emit("click");
  assert.equal(ui.sent("CLIPFEED_OPEN_PLAYER")[0].sessionId, "s1");
  await live.querySelector(".stream-stop-btn").emit("click");
  assert.equal(ui.sent("CLIPFEED_STOP_STREAM")[0].sessionId, "s1");
  await done.querySelector(".stream-open-btn").emit("click");
  assert.deepEqual([ui.sent("CLIPFEED_OPEN_APP")[0].videoId], ["rec2"]);
});

test("an unreachable ClipFeed and restricted pages are explained; settings detect and save", async () => {
  const state = {
    tab: { id: 2, url: "chrome://extensions/" },
    status: {
      success: true,
      settings: { backendUrl: "http://127.0.0.1:8000", frontendUrl: "", defaultQuality: "best", enabled: true },
      connected: false,
      error: "ClipFeed is not reachable at http://127.0.0.1:8000. Start ClipFeed or change its address in Settings.",
      lastAction: null,
    },
    handlers: {
      CLIPFEED_DETECT: () => {
        const settings = { backendUrl: "http://localhost:8010", frontendUrl: "http://127.0.0.1:5173", defaultQuality: "best", enabled: true };
        state.status = { ...state.status, settings, connected: true, error: null };
        return { success: true, backendUrl: settings.backendUrl, settings };
      },
    },
  };
  const ui = await popupFixture(state);
  assert.equal(ui.element("clipfeedDot").classList.contains("disconnected"), true);
  assert.equal(ui.element("clipfeedAddress").textContent, "Not reachable · http://127.0.0.1:8000");
  assert.match(ui.element("clipfeedMessage").textContent, /Start ClipFeed or change its address in Settings/);
  assert.equal(ui.element("clipfeedSavePageBtn").disabled, true, "Non-http pages cannot be sent");
  assert.equal(ui.element("clipfeedStreamPageBtn").disabled, true);
  assert.equal(ui.sent("CLIPFEED_LIST_STREAMS").length, 0, "Streams are not polled while ClipFeed is offline");
  await ui.element("clipfeedSavePageBtn").emit("click");
  assert.equal(ui.sent("CLIPFEED_SEND_PAGE").length, 0);

  assert.equal(ui.element("clipfeedSettings").classList.contains("hidden"), true);
  await ui.element("clipfeedSettingsBtn").emit("click");
  assert.equal(ui.element("clipfeedSettings").classList.contains("hidden"), false);
  assert.equal(ui.element("clipfeedBackendUrl").value, "http://127.0.0.1:8000");
  await ui.element("clipfeedDetectBtn").emit("click");
  assert.equal(ui.element("clipfeedBackendUrl").value, "http://localhost:8010");
  assert.equal(ui.element("clipfeedFrontendUrl").value, "http://127.0.0.1:5173");
  assert.equal(ui.element("clipfeedAddress").textContent, "Connected · http://localhost:8010");
  assert.equal(ui.element("clipfeedMessage").textContent, "Found ClipFeed at http://localhost:8010");

  ui.element("clipfeedQuality").value = "720p";
  ui.element("clipfeedEnabled").checked = true;
  await ui.element("clipfeedSaveBtn").emit("click");
  const saved = JSON.parse(JSON.stringify(ui.sent("CLIPFEED_SAVE_SETTINGS")[0].settings));
  assert.deepEqual(saved, {
    backendUrl: "http://localhost:8010",
    frontendUrl: "http://127.0.0.1:5173",
    defaultQuality: "720p",
    enabled: true,
  });
  ui.element("clipfeedBackendUrl").value = "";
  await ui.element("clipfeedSaveBtn").emit("click");
  assert.equal(ui.element("clipfeedBackendUrl").getAttribute("aria-invalid"), "true");
  assert.equal(ui.sent("CLIPFEED_SAVE_SETTINGS").length, 1);
});

test("turning ClipFeed off hides its actions while local downloads keep working", async () => {
  const ui = await popupFixture({
    tab: { id: 7, url: "https://videos.example/watch/1" },
    status: { ...connected, connected: false, settings: { ...connected.settings, enabled: false } },
    media: [finishedMedia],
  });
  assert.equal(ui.element("clipfeedDot").classList.contains("off"), true);
  assert.equal(ui.element("clipfeedAddress").textContent, "Turned off");
  assert.equal(ui.element("clipfeedPageActions").classList.contains("hidden"), true);
  const card = ui.element("mediaList").children[0];
  assert.equal(card.querySelector(".clipfeed-card-actions").classList.contains("hidden"), true);
  assert.equal(card.querySelector(".clipfeed-send-btn").disabled, true);
  assert.equal(card.querySelector(".download-btn").disabled, false);
  await card.querySelector(".download-btn").emit("click");
  assert.equal(ui.sent("START_DOWNLOAD").length, 1);
});

test("DRM media keeps ClipFeed actions disabled with an explanation", async () => {
  const ui = await popupFixture({
    tab: { id: 7, url: "https://drm.example/watch" },
    status: connected,
    media: [{ ...finishedMedia, has_drm: true, downloadable: false, clipfeed: { library: null, stream: null, reason: "DRM-protected playback is not supported by ClipFeed." } }],
  });
  const card = ui.element("mediaList").children[0];
  assert.equal(card.querySelector(".clipfeed-send-btn").disabled, true);
  assert.equal(card.querySelector(".clipfeed-stream-btn").disabled, true);
  assert.match(card.querySelector(".clipfeed-stream-btn").title, /DRM/);
});
