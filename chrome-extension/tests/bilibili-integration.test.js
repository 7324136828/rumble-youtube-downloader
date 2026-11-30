import test from "node:test";
import assert from "node:assert/strict";

const event = () => ({
  listeners: [],
  addListener(fn) {
    this.listeners.push(fn);
  },
});
const pageUrl = "https://www.bilibili.com/video/BV1wTpg6ZERF/?trackid=test";
const video = "https://cdn.bilivideo.com/video.m4s?token=video";
const audio = "https://cdn.bilivideo.com/audio.m4s?token=audio";

test("Bilibili rescan, buffering, SPA navigation and durable single-file download lifecycle", async () => {
  const oldChrome = globalThis.chrome;
  const data = {};
  const session = {
    async get(keys) {
      return Object.fromEntries(
        (Array.isArray(keys) ? keys : [keys]).map((k) => [
          k,
          structuredClone(data[k]),
        ]),
      );
    },
    async set(items) {
      Object.assign(data, structuredClone(items));
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k];
    },
  };
  let currentUrl = pageUrl;
  let info = {
    pageUrl,
    videoId: "BV1wTpg6ZERF:1",
    cid: 123,
    title: "Title",
    duration: 60,
    video: [{ id: 80, codecs: "avc1.64", baseUrl: video, height: 1080 }],
    audio: [{ id: 30280, codecs: "mp4a.40.2", baseUrl: audio }],
    direct: [],
  };
  let messageListener;
  // Popup-originated messages (GET_TAB_MEDIA requires an extension-page sender).
  const message = (body, sender = { id: "testid", url: "chrome-extension://testid/popup/popup.html" }) =>
    new Promise((resolve) => messageListener(body, sender, resolve));
  const jobs = new Set();
  const rules = [];
  const downloads = [];
  let nativeState = "in_progress";
  let contexts = [];
  const mock = {
    runtime: {
      id: "testid",
      onInstalled: event(),
      onMessage: event(),
      getURL: (path) => `chrome-extension://testid/${path}`,
      getContexts: async () => contexts,
      async sendMessage(body) {
        if (body.type === "PROCESS_MEDIA") {
          jobs.add(body.taskId);
          return { success: true };
        }
        if (body.type === "MEDIA_JOB_STATUS")
          return { exists: jobs.has(body.taskId) };
        if (body.type === "CLEANUP_MEDIA") {
          jobs.delete(body.taskId);
          return { success: true };
        }
      },
    },
    offscreen: {
      async createDocument() {
        contexts = [{}];
      },
    },
    storage: { session, local: session },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    tabs: {
      onUpdated: event(),
      onRemoved: event(),
      onActivated: event(),
      get: async (id) => ({ id, url: currentUrl }),
      sendMessage: async (id) =>
        message(
          {
            type: "PAGE_METADATA",
            data: {
              url: currentUrl,
              title: "Title",
              hasPlayer: true,
              domMedia: [{ url: video }],
            },
          },
          { tab: { id }, frameId: 0 },
        ),
    },
    scripting: {
      executeScript: async () => [{ result: structuredClone(info) }],
    },
    webRequest: { onHeadersReceived: event() },
    declarativeNetRequest: {
      getSessionRules: async () => [],
      async updateSessionRules(change) {
        rules.push(change);
      },
    },
    downloads: {
      onChanged: event(),
      download: async (options) => {
        downloads.push(options);
        nativeState = "in_progress";
        return downloads.length;
      },
      search: async ({ id }) => [{ id, state: nativeState }],
      async cancel() {},
    },
  };
  globalThis.chrome = mock;
  const load = async (label) => {
    mock.runtime.onMessage = event();
    await import(
      `../background/service-worker.js?bilibili=${label}-${crypto.randomUUID()}`
    );
    messageListener = mock.runtime.onMessage.listeners[0];
  };
  try {
    await load("initial");
    assert.equal(
      (await message({ type: "RESCAN_TAB", tabId: 7 })).success,
      true,
    );
    let media = await message({ type: "GET_TAB_MEDIA", tabId: 7, pageUrl });
    assert.equal(media.media.length, 1);
    assert.equal(media.media[0].is_bilibili, true);
    assert.equal(media.media[0].variants.length, 1);
    for (let i = 0; i < 4; i++)
      mock.webRequest.onHeadersReceived.listeners.at(-1)({
        tabId: 7,
        url: video + `&range=${i}`,
        initiator: "https://www.bilibili.com",
        statusCode: 206,
        type: "xmlhttprequest",
        responseHeaders: [{ name: "Content-Type", value: "video/mp4" }],
      });
    await new Promise((resolve) => setImmediate(resolve));
    media = await message({ type: "GET_TAB_MEDIA", tabId: 7, pageUrl });
    assert.equal(media.media.length, 1);
    const hash = media.media[0].hash;
    const starts = await Promise.all(
      [1, 2, 3].map(() =>
        message({
          type: "START_DOWNLOAD",
          tabId: 7,
          hash,
          variantKey: "80:avc1.64",
          variantIndex: 99,
        }),
      ),
    );
    assert.ok(
      starts.every((r) => r.success),
      JSON.stringify(starts),
    );
    assert.equal(starts[1].duplicate, true);
    assert.equal(jobs.size, 1);
    assert.equal(downloads.length, 0); // Do not save silent video or separate tracks.
    const taskId = starts[0].task.id;
    assert.ok(
      rules[0].addRules.every(
        (r) =>
          r.action.requestHeaders[0].value ===
          "https://www.bilibili.com/video/BV1wTpg6ZERF/",
      ),
    );
    await load("restart");
    assert.equal(
      (await message({ type: "START_DOWNLOAD", tabId: 7, hash })).duplicate,
      true,
    );
    const sender = { url: mock.runtime.getURL("offscreen/offscreen.html") };
    assert.equal(
      (
        await message(
          {
            type: "MEDIA_PREPARED",
            taskId,
            url: "blob:chrome-extension://testid/ready",
          },
          sender,
        )
      ).success,
      true,
    );
    assert.equal(downloads.length, 1);
    assert.match(downloads[0].filename, /\.mp4$/);
    assert.equal(
      (await message({ type: "START_DOWNLOAD", tabId: 7, hash })).duplicate,
      true,
    );
    // Completion from a newly started worker still frees header rules and blob resources.
    await load("saving-restart");
    nativeState = "complete";
    await mock.downloads.onChanged.listeners.at(-1)({
      id: 1,
      state: { current: "complete" },
    });
    assert.equal(jobs.size, 0);
    assert.ok(rules.some((r) => r.removeRuleIds?.length === 2));
    const next = await message({ type: "START_DOWNLOAD", tabId: 7, hash });
    assert.equal(next.success, true);
    assert.equal(next.duplicate, undefined); // Intentional later downloads remain available.
    assert.equal(
      (
        await message(
          {
            type: "MEDIA_FAILED",
            taskId: next.task.id,
            error: "CDN unavailable",
          },
          sender,
        )
      ).success,
      false,
    );
    assert.equal(
      (await message({ type: "START_DOWNLOAD", tabId: 7, hash })).success,
      true,
    ); // Failures unlock retry.
    currentUrl = "https://www.bilibili.com/video/BVabcdefghij/";
    await mock.tabs.onUpdated.listeners.at(-1)(
      7,
      { url: currentUrl },
      { url: currentUrl },
    );
    assert.equal(
      (await message({ type: "GET_TAB_MEDIA", tabId: 7, pageUrl: currentUrl }))
        .media.length,
      0,
    );
  } finally {
    globalThis.chrome = oldChrome;
  }
});
