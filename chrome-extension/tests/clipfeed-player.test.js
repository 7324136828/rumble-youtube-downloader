import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs/promises";
import * as clipfeed from "../lib/clipfeed.js";

const source = (
  await fs.readFile(new URL("../player/player.js", import.meta.url), "utf8")
).replace(/^import\s*\{[\s\S]*?\}\s*from "\.\.\/lib\/clipfeed\.js";\r?\n/m, "") +
  "\nglobalThis.__ready = playerReady;";
const html = await fs.readFile(new URL("../player/player.html", import.meta.url), "utf8");

class Node {
  constructor(id) {
    this.id = id;
    this.textContent = "";
    this.value = "";
    this.disabled = false;
    this.attributes = new Map();
    this.listeners = new Map();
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
    this.listeners.set(type, [...(this.listeners.get(type) || []), fn]);
  }
  emit(type) {
    return Promise.all((this.listeners.get(type) || []).map((fn) => fn({})));
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === "src") this.src = "";
  }
  play() {
    this.playing = true;
    return Promise.resolve();
  }
  load() {}
}

async function playerFixture({ search, sessions, backendUp = true }) {
  const nodes = new Map();
  for (const match of html.matchAll(/<(\w+)[^>]*\bid="(\w+)"([^>]*)>/g)) {
    const node = new Node(match[2]);
    const classes = match[0].match(/class="([^"]*)"/)?.[1] || "";
    for (const name of classes.split(" ").filter(Boolean)) node.classList.add(name);
    nodes.set(match[2], node);
  }
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (!backendUp) throw new TypeError("fetch failed");
    const parsed = new URL(url);
    const method = init.method || "GET";
    requests.push(`${method} ${parsed.pathname}`);
    if (parsed.pathname === "/api/extension/info")
      return Response.json({ app: "clipfeed", frontend_url: "http://127.0.0.1:5173" });
    const match = parsed.pathname.match(/^\/api\/streams\/(\w+)(\/record(?:\/stop)?)?$/);
    const session = match && sessions[match[1]];
    if (!session) return Response.json({ detail: "Stream session not found." }, { status: 404 });
    if (method === "POST" && match[2] === "/record") {
      session.status = "recording";
      session.recording = { video_id: "rec1", status: "recording", bytes: 2048, started_at: 1, duration_seconds: null, error: null };
    } else if (method === "POST" && match[2] === "/record/stop") {
      session.recording = { ...session.recording, status: "finalizing" };
      session.status = "finalizing";
    } else if (method === "DELETE") {
      delete sessions[match[1]];
      return Response.json({ stopped: true });
    }
    return Response.json(session);
  };
  let poll = null;
  const document = { title: "", getElementById: (id) => nodes.get(id) };
  const context = vm.createContext({
    ...clipfeed,
    document,
    location: { search },
    window: { addEventListener() {} },
    navigator: { clipboard: { writeText: async (text) => { context.copied = text; } } },
    chrome: { storage: { local: { get: async () => ({ clipfeed: { backendUrl: "http://127.0.0.1:9999", frontendUrl: "" } }) } } },
    console,
    URL,
    setInterval: (fn) => {
      poll = fn;
      return 1;
    },
    clearInterval: () => {
      poll = null;
    },
  });
  try {
    vm.runInContext(source, context);
    await context.__ready;
  } catch (err) {
    globalThis.fetch = originalFetch;
    throw err;
  }
  return {
    $: (id) => nodes.get(id),
    document,
    context,
    requests,
    poll: async () => {
      await poll?.();
      await new Promise((resolve) => setImmediate(resolve));
    },
    hasPoll: () => poll != null,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
}

const backend = encodeURIComponent("http://127.0.0.1:8010");

test("the player plays a live session from the backend in the query and records into the library", async () => {
  const sessions = {
    live1: {
      id: "live1", title: "Rumble live show", page_url: "https://rumble.com/v1-live.html", source_url: "https://rumble.com/v1-live.html",
      kind: "hls", is_live: true, status: "ready", viewers: 1, error: null, recording: null,
      playback: { mp4: "/api/streams/live1/live.mp4", hls: "/api/streams/live1/index.m3u8" },
    },
  };
  const ui = await playerFixture({ search: `?session=live1&backend=${backend}`, sessions });
  try {
    assert.equal(ui.$("video").src, "http://127.0.0.1:8010/api/streams/live1/live.mp4", "The query backend wins over saved settings");
    assert.equal(ui.$("video").playing, true);
    assert.equal(ui.$("streamTitle").textContent, "Rumble live show");
    assert.equal(ui.document.title, "Rumble live show · ClipFeed");
    assert.equal(ui.$("liveBadge").classList.contains("hidden"), false);
    assert.equal(ui.$("goLiveBtn").classList.contains("hidden"), false);
    assert.equal(ui.$("seekGroup").classList.contains("hidden"), true, "Live streams have no seek control");
    assert.equal(ui.$("statusLine").textContent, "Live · Streaming through ClipFeed · 1 viewer");
    assert.equal(ui.$("openAppLink").getAttribute("href"), "http://127.0.0.1:5173/#/live/live1");
    assert.equal(ui.$("copyHlsBtn").classList.contains("hidden"), false);
    await ui.$("copyHlsBtn").emit("click");
    assert.equal(ui.context.copied, "http://127.0.0.1:8010/api/streams/live1/index.m3u8");

    await ui.$("recordBtn").emit("click");
    assert.ok(ui.requests.includes("POST /api/streams/live1/record"));
    assert.equal(ui.$("recordBtn").textContent, "Stop recording");
    assert.equal(ui.$("recordingLine").classList.contains("hidden"), false);
    assert.match(ui.$("recordingLine").textContent, /^Recording · 2 KB/);
    assert.doesNotMatch(ui.$("recordingLine").textContent, /Recording recording/);
    await ui.$("recordBtn").emit("click");
    assert.ok(ui.requests.includes("POST /api/streams/live1/record/stop"));
    assert.equal(ui.$("recordBtn").disabled, true, "Recording cannot restart while finalizing");
    assert.match(ui.$("recordingLine").textContent, /^Saving to library · 2 KB/);

    ui.$("video").src = "";
    await ui.$("goLiveBtn").emit("click");
    assert.equal(ui.$("video").src, "http://127.0.0.1:8010/api/streams/live1/live.mp4");

    await ui.$("video").emit("error");
    assert.equal(ui.$("overlay").classList.contains("hidden"), false);
    await ui.$("retryBtn").emit("click");
    assert.equal(ui.$("overlay").classList.contains("hidden"), true);

    await ui.$("stopBtn").emit("click");
    assert.ok(ui.requests.includes("DELETE /api/streams/live1"));
    assert.equal(ui.hasPoll(), false, "Polling stops after the session is stopped");
    assert.match(ui.$("statusLine").textContent, /Stream stopped/);
  } finally {
    ui.restore();
  }
});

test("VOD sessions seek by reloading with a start offset; missing sessions are explained", async () => {
  const sessions = {
    vod1: {
      id: "vod1", title: "Finished", is_live: false, status: "ready", viewers: 0, recording: null, error: null,
      playback: { mp4: "/api/streams/vod1/live.mp4", hls: null },
    },
  };
  const ui = await playerFixture({ search: "?session=vod1", sessions });
  try {
    assert.equal(ui.$("video").src, "http://127.0.0.1:9999/api/streams/vod1/live.mp4", "Saved backend is used without a query backend");
    assert.equal(ui.$("seekGroup").classList.contains("hidden"), false);
    assert.equal(ui.$("goLiveBtn").classList.contains("hidden"), true);
    assert.equal(ui.$("copyHlsBtn").classList.contains("hidden"), true);
    ui.$("seekInput").value = "1:30";
    await ui.$("seekBtn").emit("click");
    assert.equal(ui.$("video").src, "http://127.0.0.1:9999/api/streams/vod1/live.mp4?start=90");
    ui.$("seekInput").value = "soon";
    await ui.$("seekBtn").emit("click");
    assert.match(ui.$("statusLine").textContent, /Enter a start time/);

    delete sessions.vod1;
    await ui.poll();
    assert.equal(ui.$("overlay").classList.contains("hidden"), false);
    assert.match(ui.$("overlayMessage").textContent, /no longer exists in ClipFeed/);
    assert.equal(ui.hasPoll(), false);
  } finally {
    ui.restore();
  }

  const missing = await playerFixture({ search: "", sessions: {} });
  try {
    assert.equal(missing.$("streamTitle").textContent, "No stream selected");
    assert.equal(missing.$("recordBtn").disabled, true);
  } finally {
    missing.restore();
  }
});

test("the player explains an unreachable ClipFeed and keeps polling to recover", async () => {
  const ui = await playerFixture({ search: `?session=abc&backend=${backend}`, sessions: {}, backendUp: false });
  try {
    assert.equal(ui.$("overlayMessage").textContent, "ClipFeed is not reachable at http://127.0.0.1:8010. Start ClipFeed or change its address in Settings.");
    assert.equal(ui.hasPoll(), true);
  } finally {
    ui.restore();
  }
});
