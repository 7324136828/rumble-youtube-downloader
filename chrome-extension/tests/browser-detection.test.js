import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs/promises";

const pageUrl = "https://www.youtube.com/watch?v=rzNj8BPZpkU";
const stream = (itag) =>
  `https://rr1---sn-test.googlevideo.com/videoplayback?itag=${itag}&clen=10000000`;
const event = () => ({
  listeners: [],
  addListener(fn) {
    this.listeners.push(fn);
  },
});

test("content Rescan publishes new DOM results before replying and reinjection does not add listeners", async () => {
  const code = await fs.readFile(
    new URL("../content/content.js", import.meta.url),
    "utf8",
  );
  const published = [];
  const onMessage = event();
  const media = {
    currentSrc: "blob:https://www.youtube.com/example",
    src: "",
    querySelectorAll: () => [],
    tagName: "VIDEO",
    duration: 60,
    videoHeight: 720,
    videoWidth: 1280,
  };
  const context = vm.createContext({
    URL,
    console,
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: {
        onMessage,
        sendMessage: async (message) => {
          published.push(message);
        },
      },
    },
    window: {
      location: { href: pageUrl, protocol: "https:" },
      addEventListener() {},
    },
    document: {
      title: "Talk",
      body: {},
      addEventListener() {},
      querySelectorAll: (selector) =>
        selector === "video, audio" ? [media] : [],
    },
    MutationObserver: class {
      observe() {}
    },
    Node: { ELEMENT_NODE: 1 },
  });
  vm.runInContext(code, context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(published[0].data.domMedia.length, 0);
  media.currentSrc = "https://cdn.example.test/movie.mp4";
  const response = await new Promise((resolve) => {
    assert.equal(
      onMessage.listeners[0]({ type: "RESCAN_PAGE" }, {}, resolve),
      true,
    );
  });
  assert.equal(response.success, true);
  assert.equal(published.at(-1).data.domMedia[0].url, media.currentSrc);
  vm.runInContext(code, context);
  assert.equal(onMessage.listeners.length, 1);
});

test("service worker detects YouTube, survives restart, rescans and clears stale SPA candidates", async () => {
  const originalChrome = globalThis.chrome;
  const data = {};
  const session = {
    async get(keys) {
      await Promise.resolve();
      return Object.fromEntries(
        (Array.isArray(keys) ? keys : [keys]).map((k) => [
          k,
          structuredClone(data[k]),
        ]),
      );
    },
    async set(items) {
      await Promise.resolve();
      Object.assign(data, structuredClone(items));
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k];
    },
  };
  let currentUrl = pageUrl;
  let currentInfo = {
    pageUrl,
    videoId: "rzNj8BPZpkU",
    title: "CGSI talk",
    duration: 2297,
    formats: [
      {
        itag: 18,
        url: stream(18),
        mimeType: "video/mp4",
        height: 360,
        combined: true,
      },
    ],
  };
  const downloads = [];
  const injected = [];
  const badge = [];
  const processed = [];
  const jobs = new Set();
  let contentAvailable = true;
  let onMessage;
  // Popup-originated messages (GET_TAB_MEDIA requires an extension-page sender).
  function message(body, sender = { id: "testid", url: "chrome-extension://testid/popup/popup.html" }) {
    return new Promise((resolve) =>
      onMessage.listeners[0](body, sender, resolve),
    );
  }
  const chromeMock = {
    storage: { session, local: session },
    runtime: {
      id: "testid",
      onInstalled: event(),
      onMessage: event(),
      getURL: (path) => `chrome-extension://testid/${path}`,
      getContexts: async () => [{}],
      async sendMessage(body) {
        if (body.type === "PROCESS_MEDIA") {
          processed.push(body);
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
    offscreen: { async createDocument() {} },
    declarativeNetRequest: {
      getSessionRules: async () => [],
      async updateSessionRules() {},
    },
    action: {
      async setBadgeText(x) {
        badge.push(x);
      },
      async setBadgeBackgroundColor() {},
    },
    tabs: {
      onUpdated: event(),
      onRemoved: event(),
      onActivated: event(),
      async get(id) {
        return { id, url: currentUrl };
      },
      async sendMessage(id) {
        if (!contentAvailable) throw new Error("No receiving end");
        return message(
          {
            type: "PAGE_METADATA",
            data: {
              url: currentUrl,
              title: currentInfo.title,
              domMedia: [],
              hasPlayer: true,
            },
          },
          { tab: { id }, frameId: 0 },
        );
      },
    },
    scripting: {
      async executeScript(options) {
        injected.push(options);
        if (options.files) {
          contentAvailable = true;
          return [];
        }
        return [{ frameId: 0, result: structuredClone(currentInfo) }];
      },
    },
    webRequest: { onHeadersReceived: event() },
    downloads: {
      onChanged: event(),
      async download(options) {
        downloads.push(options);
        return 99;
      },
    },
  };
  globalThis.chrome = chromeMock;
  onMessage = chromeMock.runtime.onMessage;
  try {
    await import(`../background/service-worker.js?integration=${Date.now()}`);
    assert.equal(
      (await message({ type: "RESCAN_TAB", tabId: 7 })).success,
      true,
    );
    let response = await message({ type: "GET_TAB_MEDIA", tabId: 7, pageUrl });
    assert.equal(response.media.length, 1);
    assert.equal(response.media[0].title, "CGSI talk");
    assert.equal(response.media[0].variants[0].url, stream(18));
    // YouTube's media server refuses these addresses, so the browser download is
    // never offered; the card points at ClipFeed instead.
    assert.equal(response.media[0].downloadable, false);
    assert.match(response.media[0].detection_note, /Send to ClipFeed/);
    assert.match(response.media[0].variants[0].download_reason, /Send to ClipFeed/);
    assert.equal(response.media[0].clipfeed.library, "page");
    assert.ok(injected.some((o) => o.world === "MAIN"));
    assert.equal(badge.at(-1).text, "1");

    // Concurrent buffering responses must preserve both itags, rather than overwriting storage.
    for (const itag of [137, 248, 137])
      chromeMock.webRequest.onHeadersReceived.listeners[0]({
        tabId: 7,
        type: "xmlhttprequest",
        statusCode: 206,
        initiator: "https://www.youtube.com",
        url: `${stream(itag)}&range=0-1023`,
        responseHeaders: [{ name: "Content-Type", value: "video/mp4" }],
      });
    await new Promise((resolve) => setImmediate(resolve));
    response = await message({ type: "GET_TAB_MEDIA", tabId: 7, pageUrl });
    assert.equal(response.media.length, 1);
    assert.equal(response.media[0].variants.length, 3);
    // Rejected partial playback responses must not fall through to generic detection.
    for (const suffix of ["&sq=1", "&range=0-1023&sparams=id,range"])
      chromeMock.webRequest.onHeadersReceived.listeners[0]({
        tabId: 7,
        type: "xmlhttprequest",
        statusCode: 206,
        initiator: "https://www.youtube.com",
        url: stream(137) + suffix,
        responseHeaders: [{ name: "Content-Type", value: "video/mp4" }],
      });
    await new Promise((resolve) => setImmediate(resolve));
    response = await message({ type: "GET_TAB_MEDIA", tabId: 7, pageUrl });
    assert.equal(response.media.length, 1);
    assert.equal(response.media[0].variants.length, 3);
    const hash = response.media[0].hash;
    // A browser download is refused for every quality, combined or adaptive,
    // before any media request is made.
    for (const variantIndex of [0, 1]) {
      const refused = await message({ type: "START_DOWNLOAD", tabId: 7, hash, variantIndex });
      assert.equal(refused.success, false);
      assert.match(refused.error, /cannot be downloaded in the browser.*Send to ClipFeed/);
    }
    assert.equal(processed.length, 0);
    assert.equal(downloads.length, 0);

    // Restore a fresh worker from the same session store.
    chromeMock.runtime.onMessage = event();
    onMessage = chromeMock.runtime.onMessage;
    await import(`../background/service-worker.js?restart=${Date.now()}`);
    response = await message({ type: "GET_TAB_MEDIA", tabId: 7, pageUrl });
    assert.equal(response.media[0].variants.length, 3);
    assert.equal(response.media[0].downloadable, false);
    assert.equal(
      (await message({ type: "START_DOWNLOAD", tabId: 7, hash, variantIndex: 0 })).success,
      false,
    );
    assert.equal(processed.length, 0);
    assert.equal(downloads.length, 0);

    // Reloaded extensions recover tabs whose content script was not injected yet.
    contentAvailable = false;
    assert.equal(
      (await message({ type: "RESCAN_TAB", tabId: 7 })).success,
      true,
    );
    assert.ok(injected.some((o) => o.files?.[0] === "content/content.js"));

    currentUrl = "https://www.youtube.com/watch?v=abcdefghijk";
    await chromeMock.tabs.onUpdated.listeners.at(-1)(
      7,
      { url: currentUrl },
      { url: currentUrl },
    );
    response = await message({
      type: "GET_TAB_MEDIA",
      tabId: 7,
      pageUrl: currentUrl,
    });
    assert.equal(response.media.length, 0); // Scan still returns previous video: reject it.
    currentInfo = {
      pageUrl: currentUrl,
      videoId: "abcdefghijk",
      title: "Next video",
      duration: 60,
      formats: [],
    };
    await message({ type: "RESCAN_TAB", tabId: 7 });
    response = await message({
      type: "GET_TAB_MEDIA",
      tabId: 7,
      pageUrl: currentUrl,
    });
    assert.equal(response.media.length, 1);
    assert.equal(response.media[0].title, "Next video");
    assert.equal(response.media[0].downloadable, false);
  } finally {
    globalThis.chrome = originalChrome;
  }
});
