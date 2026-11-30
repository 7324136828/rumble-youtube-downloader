import test from "node:test";
import assert from "node:assert/strict";
import { canonicalMediaUrl } from "../lib/streams.js";
import { deserialize, hashString, serialize } from "../lib/model.js";

const event = () => ({
  listeners: [],
  addListener(fn) {
    this.listeners.push(fn);
  },
});
const immediate = () => new Promise((resolve) => setImmediate(resolve));
const finite = "#EXTM3U\n#EXTINF:1,\npart.ts\n#EXT-X-ENDLIST";

async function harness(run) {
  const originalChrome = globalThis.chrome,
    originalFetch = globalThis.fetch;
  const data = {},
    tabs = new Map(),
    players = new Map(),
    resources = new Map();
  const rules = new Map(),
    jobs = new Set(),
    processed = [],
    downloads = [],
    native = new Map(),
    cleanups = [];
  let listener,
    requestId = 0;
  const storage = {
    async get(keys) {
      if (keys == null) return structuredClone(data);
      return Object.fromEntries(
        (Array.isArray(keys) ? keys : [keys]).map((key) => [
          key,
          structuredClone(data[key]),
        ]),
      );
    },
    async set(items) {
      Object.assign(data, structuredClone(items));
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
    },
  };
  const mock = {
    runtime: {
      id: "generaltest",
      onInstalled: event(),
      onMessage: event(),
      getURL: (path) => `chrome-extension://generaltest/${path}`,
      getContexts: async () => [{}],
      async sendMessage(body) {
        if (body.type === "PROCESS_MEDIA") {
          processed.push(structuredClone(body));
          jobs.add(body.taskId);
          return { success: true };
        }
        if (body.type === "MEDIA_JOB_STATUS")
          return { exists: jobs.has(body.taskId) };
        if (body.type === "CLEANUP_MEDIA") {
          jobs.delete(body.taskId);
          cleanups.push(body.taskId);
          return { success: true };
        }
        throw new Error(`Unexpected runtime message ${body.type}`);
      },
    },
    storage: { session: storage, local: storage },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    offscreen: { async createDocument() {} },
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
    },
    scripting: {
      async executeScript({ target }) {
        return structuredClone(players.get(target.tabId) || []);
      },
    },
    webRequest: { onBeforeSendHeaders: event(), onHeadersReceived: event() },
    declarativeNetRequest: {
      async getSessionRules() {
        return structuredClone([...rules.values()]);
      },
      async updateSessionRules(change) {
        for (const id of change.removeRuleIds || []) rules.delete(id);
        for (const rule of change.addRules || []) {
          assert.equal(
            rules.has(rule.id),
            false,
            "New rules cannot overwrite another task's rule ID",
          );
          rules.set(rule.id, structuredClone(rule));
        }
      },
    },
    downloads: {
      onChanged: event(),
      async download(options) {
        downloads.push(structuredClone(options));
        const id = downloads.length;
        native.set(id, {
          id,
          url: options.url,
          state: "in_progress",
          byExtensionId: mock.runtime.id,
        });
        return id;
      },
      async search(query) {
        return structuredClone(
          [...native.values()].filter((item) =>
            query.id != null ? item.id === query.id : item.url === query.url,
          ),
        );
      },
      async cancel(id) {
        native.get(id).state = "interrupted";
      },
    },
  };
  // Popup-originated messages (GET_TAB_MEDIA requires an extension-page sender).
  const call = (body, sender = { id: mock.runtime.id, url: mock.runtime.getURL("popup/popup.html") }) =>
    new Promise((resolve) => listener(body, sender, resolve));
  const sender = { url: mock.runtime.getURL("offscreen/offscreen.html") };
  const api = {
    data,
    tabs,
    players,
    resources,
    rules,
    jobs,
    processed,
    downloads,
    native,
    cleanups,
    mock,
    sender,
    call,
    async restart() {
      mock.runtime.onMessage = event();
      mock.runtime.onInstalled = event();
      for (const name of ["onUpdated", "onRemoved", "onActivated"])
        mock.tabs[name] = event();
      mock.webRequest.onBeforeSendHeaders = event();
      mock.webRequest.onHeadersReceived = event();
      mock.downloads.onChanged = event();
      await import(
        `../background/service-worker.js?general=${crypto.randomUUID()}`
      );
      listener = mock.runtime.onMessage.listeners[0];
    },
    async publish(tabId, frameId = 0, extra = {}) {
      const url = extra.url || tabs.get(tabId);
      return call(
        {
          type: "PAGE_METADATA",
          data: {
            url,
            title: "Example video",
            hasPlayer: false,
            hasDrm: false,
            domMedia: [],
            ...extra,
          },
        },
        { tab: { id: tabId }, frameId },
      );
    },
    async media(tabId) {
      return call({ type: "GET_TAB_MEDIA", tabId, pageUrl: tabs.get(tabId) });
    },
    async observe(
      tabId,
      url,
      {
        type = "application/vnd.apple.mpegurl",
        frameId = 0,
        referer = tabs.get(tabId),
      } = {},
    ) {
      const id = `request-${++requestId}`;
      mock.webRequest.onBeforeSendHeaders.listeners[0]({
        tabId,
        requestId: id,
        requestHeaders: [{ name: "Referer", value: referer }],
      });
      mock.webRequest.onHeadersReceived.listeners[0]({
        tabId,
        frameId,
        requestId: id,
        url,
        initiator: referer,
        statusCode: 200,
        type: "xmlhttprequest",
        responseHeaders: [{ name: "Content-Type", value: type }],
      });
      // Discovery is deliberately detached from Chrome's webRequest listener.
      for (let i = 0; i < 3; i++) await immediate();
    },
    async prepare(
      taskId,
      url = `blob:chrome-extension://generaltest/${taskId}`,
    ) {
      return call(
        { type: "MEDIA_PREPARED", taskId, url, extension: "mp4" },
        sender,
      );
    },
    async complete(browserId) {
      native.get(browserId).state = "complete";
      await mock.downloads.onChanged.listeners[0]({
        id: browserId,
        state: { current: "complete" },
      });
    },
  };
  globalThis.chrome = mock;
  globalThis.fetch = async (url) => {
    const text = resources.get(canonicalMediaUrl(url));
    if (text == null) throw new Error(`No mocked response for ${url}`);
    const response = new Response(text, { status: 200 });
    Object.defineProperty(response, "url", { value: String(url) });
    return response;
  };
  try {
    await api.restart();
    await run(api);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.fetch = originalFetch;
  }
}

test("Rumble master, child playlists and repeated signed requests stay one card without phantom qualities", async () => {
  await harness(async (api) => {
    const page = "https://rumble.com/v7e17kq-example.html?e9s=src_v1_pl";
    const master =
      "https://1a-1791.com/video/asset.caa.tar?r_type=m3u8&r_file=master.m3u8&token=one";
    const quality = (height) =>
      `https://1a-1791.com/video/asset.caa.tar?r_type=m3u8&r_file=${height}.m3u8&token=one`;
    const audio =
      "https://1a-1791.com/video/asset.caa.tar?r_type=m3u8&r_file=audio.m3u8&token=one";
    const direct = "https://1a-1791.com/video/asset.faa.mp4?token=one";
    api.tabs.set(7, page);
    await api.publish(7, 0, {
      title: "Chris Pavlovski discusses Record Q2 2026 results with Bloomberg",
    });
    api.resources.set(
      canonicalMediaUrl(master),
      `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",DEFAULT=YES,URI="${audio}"\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,AUDIO="audio"\n${quality(720)}\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,AUDIO="audio"\n${quality(1080)}`,
    );
    for (const url of [quality(720), quality(1080), audio])
      api.resources.set(canonicalMediaUrl(url), finite);
    await api.observe(7, master);
    let media = (await api.media(7)).media;
    assert.equal(media.length, 1);
    const originalHash = media[0].hash;
    assert.deepEqual(
      media[0].variants.map((v) => v.height).sort((a, b) => a - b),
      [720, 1080],
    );
    for (const url of [
      master.replace("token=one", "token=two"),
      quality(720),
      quality(720).replace("token=one", "token=three"),
      audio,
    ])
      await api.observe(7, url);
    await api.observe(
      7,
      "https://1a-1791.com/video/asset.caa.tar?r_type=mp4&r_file=720.ts",
      { type: "video/mp2t" },
    );
    media = (await api.media(7)).media;
    assert.equal(media.length, 1);
    assert.equal(media[0].hash, originalHash);
    assert.equal(
      media[0].variants.length,
      2,
      "Audio playlists and fragments cannot become video qualities",
    );
    assert.deepEqual(
      media[0].variants.map((v) => v.height).sort((a, b) => a - b),
      [720, 1080],
      "A media playlist cannot erase resolution learned from its master",
    );
    await api.publish(7, 0, {
      title: "Chris Pavlovski discusses Record Q2 2026 results with Bloomberg",
      domMedia: [{ url: direct, height: 480 }],
    });
    for (const token of ["two", "three", "four"])
      await api.observe(7, direct.replace("token=one", `token=${token}`), {
        type: "video/mp4",
      });
    media = (await api.media(7)).media;
    assert.equal(media.length, 1);
    assert.equal(media[0].hash, originalHash);
    assert.equal(media[0].variants.length, 3);
    assert.deepEqual(
      media[0].variants.map((v) => v.height).sort((a, b) => a - b),
      [480, 720, 1080],
      "Repeated network observations preserve known direct-file resolution too",
    );
    assert.equal(api.downloads.length, 0);
  });
});

test("explicit player groups keep their first card and selected quality key after source reorder", async () => {
  await harness(async (api) => {
    const page = "https://vimeo.com/12345",
      source = (height, token) => ({
        url: `https://cdn.vimeocdn.com/assets/${height}.mp4?token=${token}`,
        height,
        combined: true,
      });
    api.tabs.set(7, page);
    const player = (sources) => [
      {
        frameId: 0,
        result: {
          pageUrl: page,
          frameUrl: page,
          title: "A grouped video",
          hasPlayer: true,
          hasDrm: false,
          groups: [
            {
              id: "asset-12345",
              pageUrl: page,
              platform: "Vimeo",
              title: "A grouped video",
              sources,
            },
          ],
          resources: [],
        },
      },
    ];
    api.players.set(7, player([source(360, "first"), source(720, "first")]));
    assert.equal(
      (await api.call({ type: "RESCAN_TAB", tabId: 7 })).success,
      true,
    );
    const first = (await api.media(7)).media[0],
      selected = first.variants.find((v) => v.height === 360).key;
    api.players.set(
      7,
      player([
        source(1080, "fresh"),
        source(720, "fresh"),
        source(360, "fresh"),
      ]),
    );
    await api.call({ type: "RESCAN_TAB", tabId: 7 });
    const refreshed = (await api.media(7)).media;
    assert.equal(refreshed.length, 1);
    assert.equal(refreshed[0].hash, first.hash);
    assert.deepEqual(
      refreshed[0].variants.map((v) => v.height),
      [1080, 720, 360],
    );
    const started = await api.call({
      type: "START_DOWNLOAD",
      tabId: 7,
      hash: first.hash,
      variantKey: selected,
      variantIndex: 0,
    });
    assert.equal(started.success, true);
    assert.equal(api.processed.length, 1);
    assert.equal(api.processed[0].source.url, source(360, "fresh").url);
    assert.equal(
      api.downloads.length,
      0,
      "Native saving waits for a validated processed blob",
    );
  });
});

test("serialized query-carry site settings route the selected HLS master and exclude lookalike hosts", async () => {
  for (const [host, expectedCarry] of [
    ["stream.media.example", true],
    ["stream.media.example.evil.test", false],
  ]) {
    await harness(async (api) => {
      const page = "https://publisher.test/watch/42";
      const master = `https://${host}/master.m3u8?token=playlist`;
      const selected = "https://child.unconfigured.test/video.m3u8";
      api.data.settings = {
        remote_behaviours: serialize({ websites: new Map([
          [`behaviour_hash_${hashString("CARRY_GET_PARAM_WEBSITES")}`,
            new Set([`domain_hash_${hashString("media.example")}`])],
        ]) }),
      };
      api.tabs.set(7, page);
      await api.publish(7);
      api.resources.set(canonicalMediaUrl(master), `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1280x720\n${selected}`);
      await api.observe(7, master);
      const candidate = (await api.media(7)).media[0];
      assert.ok(candidate, "The detected master must be stored before download starts");
      await api.restart();
      const started = await api.call({ type: "START_DOWNLOAD", tabId: 7, hash: candidate.hash });
      assert.equal(started.success, true);
      assert.equal(api.processed.length, 1);
      assert.equal(api.processed[0].source.url, master);
      assert.equal(api.processed[0].source.variantUrl, selected);
      assert.equal(api.processed[0].source.carryGetParams, expectedCarry, host);
      assert.equal(api.downloads.length, 0);
    });
  }
});

test("explicit source query-carry choices override serialized site defaults", async () => {
  for (const [field, value, configuredDomain] of [
    ["carryGetParams", false, "media.example"],
    ["carry_get_params", false, "media.example"],
    ["carryGetParams", true, "other.example"],
  ]) {
    await harness(async (api) => {
      const page = "https://publisher.test/watch/42";
      const url = "https://stream.media.example/index.m3u8?token=signed";
      api.data.settings = {
        remote_behaviours: serialize({ websites: new Map([
          [`behaviour_hash_${hashString("CARRY_GET_PARAM_WEBSITES")}`,
            new Set([`domain_hash_${hashString(configuredDomain)}`])],
        ]) }),
      };
      api.tabs.set(7, page);
      await api.publish(7);
      api.resources.set(canonicalMediaUrl(url), finite);
      await api.observe(7, url);
      const stored = api.data.tab_media_7.map(deserialize);
      assert.equal(stored.length, 1);
      stored[0].playlist[0].source[field] = value;
      api.data.tab_media_7 = stored.map(serialize);
      const started = await api.call({ type: "START_DOWNLOAD", tabId: 7, hash: stored[0].hash });
      assert.equal(started.success, true);
      assert.equal(api.processed.length, 1);
      assert.equal(api.processed[0].source.carryGetParams, value, `${field}=${value}`);
    });
  }
});

test("saving the parallel download preference preserves existing site and YouTube settings", async () => {
  await harness(async (api) => {
    const remoteBehaviours = serialize({ websites: new Map([
      ["query-carry", new Set(["example.test"])],
    ]) });
    api.data.settings = {
      remote_behaviours: remoteBehaviours,
      youtube_throttle: false,
      download_subdir: "Saved videos",
      save_as: true,
    };
    const initial = await api.call({ type: "GET_SETTINGS" });
    assert.equal(initial.success, true);
    assert.equal(initial.settings.hls_parallel_downloads, 4);
    assert.deepEqual(initial.settings.remote_behaviours, remoteBehaviours);
    assert.equal((await api.call({
      type: "SAVE_SETTINGS", settings: { hls_parallel_downloads: "8" },
    })).success, true);
    await api.restart();
    assert.deepEqual((await api.call({ type: "GET_SETTINGS" })).settings, {
      remote_behaviours: remoteBehaviours,
      youtube_throttle: false,
      download_subdir: "Saved videos",
      save_as: true,
      hls_parallel_downloads: 8,
      keep_downloaded_videos: true,
    });
    assert.equal((await api.call({
      type: "SAVE_SETTINGS", settings: { save_as: false },
    })).success, true);
    assert.equal(api.data.settings.hls_parallel_downloads, 8,
      "An unrelated preference update preserves the selected worker count");
    assert.deepEqual(api.data.settings.remote_behaviours, remoteBehaviours);
    assert.equal(api.data.settings.youtube_throttle, false);
    assert.equal(api.data.settings.save_as, false);
  });
});

test("stored parallel preferences are normalized consistently for settings, task persistence and offscreen requests", async () => {
  for (const scenario of [
    { name: "no saved preference", saved: undefined, expected: 4 },
    { name: "custom worker count", saved: 8, expected: 8 },
    { name: "numeric string", saved: "6", expected: 6 },
    { name: "nonpositive count", saved: 0, expected: 4 },
    { name: "negative count", saved: -2, expected: 4 },
    { name: "count above sixteen", saved: 32, expected: 32 },
    { name: "large worker count", saved: 100, expected: 100 },
    { name: "very large positive count", saved: 1e20, expected: 1e20 },
    { name: "fractional count", saved: 2.5, expected: 4 },
    { name: "malformed count", saved: "many", expected: 4 },
    { name: "null count", saved: null, expected: 4 },
    { name: "nonfinite count", saved: Infinity, expected: 4 },
  ]) {
    await harness(async (api) => {
      if (scenario.saved !== undefined)
        api.data.settings = { hls_parallel_downloads: scenario.saved };
      const fetched = await api.call({ type: "GET_SETTINGS" });
      assert.equal(fetched.success, true, scenario.name);
      assert.equal(fetched.settings.hls_parallel_downloads, scenario.expected, scenario.name);
      api.tabs.set(7, "https://publisher.test/watch/42");
      await api.publish(7);
      const url = "https://stream.media.example/index.m3u8";
      api.resources.set(canonicalMediaUrl(url), finite);
      await api.observe(7, url);
      const hash = (await api.media(7)).media[0].hash;
      const started = await api.call({ type: "START_DOWNLOAD", tabId: 7, hash });
      assert.equal(started.success, true, scenario.name);
      assert.equal(started.task.parallelDownloads, scenario.expected, scenario.name);
      assert.equal(api.data.download_tasks[0].parallelDownloads, scenario.expected, scenario.name);
      assert.equal(api.processed[0].parallelDownloads, scenario.expected, scenario.name);
      assert.equal((await api.call({
        type: "SAVE_SETTINGS", settings: { hls_parallel_downloads: scenario.saved },
      })).success, true, scenario.name);
      assert.equal(api.data.settings.hls_parallel_downloads, scenario.expected, scenario.name);
    });
  }
});

test("parallel preference changes apply to new jobs while active jobs retain their snapshot across worker restarts", async () => {
  await harness(async (api) => {
    for (const [tabId, suffix] of [[7, "a"], [8, "b"]]) {
      api.tabs.set(tabId, `https://publisher.test/watch/${suffix}`);
      await api.publish(tabId);
      const url = `https://stream.media.example/${suffix}.m3u8`;
      api.resources.set(canonicalMediaUrl(url), finite);
      await api.observe(tabId, url);
    }
    const hashA = (await api.media(7)).media[0].hash;
    const hashB = (await api.media(8)).media[0].hash;
    await api.call({ type: "SAVE_SETTINGS", settings: { hls_parallel_downloads: 8 } });
    const first = await api.call({ type: "START_DOWNLOAD", tabId: 7, hash: hashA });
    assert.equal(first.success, true);
    assert.equal(first.task.parallelDownloads, 8);
    await api.call({ type: "SAVE_SETTINGS", settings: { hls_parallel_downloads: 2 } });
    await api.restart();
    const duplicate = await api.call({ type: "START_DOWNLOAD", tabId: 7, hash: hashA });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.task.id, first.task.id);
    assert.equal(duplicate.task.parallelDownloads, 8);
    assert.equal(api.processed.length, 1, "Changing configuration does not restart an active job");
    const next = await api.call({ type: "START_DOWNLOAD", tabId: 8, hash: hashB });
    assert.equal(next.success, true);
    assert.equal(next.task.parallelDownloads, 2);
    assert.deepEqual(api.processed.map(message => message.parallelDownloads), [8, 2]);
    assert.equal(api.data.download_tasks.find(task => task.id === first.task.id).parallelDownloads, 8);
    assert.equal(api.data.download_tasks.find(task => task.id === next.task.id).parallelDownloads, 2);
    assert.equal((await api.call({ type: "GET_SETTINGS" })).settings.hls_parallel_downloads, 2);
  });
});

test("processing throttle follows explicit source choices; YouTube is refused before processing", async () => {
  for (const scenario of [
    { name: "ordinary source", youtube: false, expected: false },
    { name: "explicit ordinary source throttle", youtube: false, throttle: true, youtubeThrottle: false, expected: true },
    { name: "YouTube default", youtube: true },
    { name: "YouTube with an explicit source throttle", youtube: true, throttle: true, youtubeThrottle: false },
  ]) {
    await harness(async (api) => {
      const page = scenario.youtube
        ? "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
        : "https://publisher.test/watch/42";
      const url = scenario.youtube
        ? "https://rr1.googlevideo.com/videoplayback?itag=18&mime=video%2Fmp4&token=signed"
        : "https://stream.media.example/video.mp4";
      api.data.settings = scenario.youtubeThrottle == null ? {} : { youtube_throttle: scenario.youtubeThrottle };
      api.tabs.set(7, page);
      await api.publish(7, 0, scenario.youtube ? {} : { domMedia: [{ url, combined: true }] });
      if (scenario.youtube) await api.observe(7, url, { type: "video/mp4" });
      const stored = api.data.tab_media_7.map(deserialize);
      assert.equal(stored.length, 1, scenario.name);
      assert.equal(stored[0].is_youtube, scenario.youtube, scenario.name);
      if (scenario.throttle != null) {
        const entry = stored[0].playlist[0];
        entry.source = { ...entry.source, kind: "direct", url, throttle: scenario.throttle };
        api.data.tab_media_7 = stored.map(serialize);
      }
      const started = await api.call({ type: "START_DOWNLOAD", tabId: 7, hash: stored[0].hash });
      if (scenario.youtube) {
        // YouTube's media server refuses these addresses; nothing is fetched.
        assert.equal(started.success, false, scenario.name);
        assert.match(started.error, /cannot be downloaded in the browser.*Send to ClipFeed/, scenario.name);
        assert.equal(api.processed.length, 0, scenario.name);
        return;
      }
      assert.equal(started.success, true, scenario.name);
      assert.equal(api.processed.length, 1, scenario.name);
      assert.equal(api.processed[0].throttle, scenario.expected, scenario.name);
      assert.equal(api.processed[0].source.url, url);
    });
  }
});

test("general downloads survive preparing/native worker restarts, save validated blobs and permit failed retries", async () => {
  await harness(async (api) => {
    api.tabs.set(7, "https://vimeo.com/12345");
    await api.publish(7, 0, {
      title: "Validated video",
      domMedia: [
        { url: "https://cdn.vimeocdn.com/assets/video.mp4", combined: true },
      ],
    });
    const hash = (await api.media(7)).media[0].hash,
      start = () => api.call({ type: "START_DOWNLOAD", tabId: 7, hash });
    const starts = await Promise.all([start(), start(), start()]);
    assert.ok(starts.every((value) => value.success));
    assert.equal(starts[1].duplicate, true);
    assert.equal(api.processed.length, 1);
    assert.equal(api.downloads.length, 0);
    await api.restart();
    assert.equal((await start()).duplicate, true);
    const firstTask = starts[0].task.id;
    assert.equal(
      (
        await api.call(
          {
            type: "MEDIA_PREPARED",
            taskId: firstTask,
            url: "blob:chrome-extension://generaltest/untrusted",
          },
          { url: "https://video.example/" },
        )
      ).success,
      false,
    );
    assert.equal(api.downloads.length, 0);
    assert.equal(
      api.jobs.has(firstTask),
      true,
      "An invalid sender cannot change the active processing task",
    );
    assert.equal(
      (
        await api.prepare(
          firstTask,
          "https://cdn.vimeocdn.com/assets/video.mp4",
        )
      ).success,
      false,
    );
    assert.equal(
      api.downloads.length,
      0,
      "An unvalidated source URL cannot reach Chrome downloads",
    );
    assert.equal(api.jobs.has(firstTask), false);
    const retry = await start();
    assert.equal(retry.success, true);
    assert.notEqual(retry.task.id, firstTask);
    assert.equal(
      (
        await api.call(
          {
            type: "MEDIA_FAILED",
            taskId: retry.task.id,
            error: "The media response was truncated",
          },
          api.sender,
        )
      ).success,
      false,
    );
    assert.equal(
      api.downloads.length,
      0,
      "Validation failure must not leave a native file",
    );
    const ready = await start();
    assert.equal(ready.success, true);
    assert.equal(api.processed.length, 3);
    assert.equal((await api.prepare(ready.task.id)).success, true);
    assert.equal(api.downloads.length, 1);
    assert.match(
      api.downloads[0].url,
      /^blob:chrome-extension:\/\/generaltest\//,
    );
    assert.match(api.downloads[0].filename, /Validated video\.mp4$/);
    await api.restart();
    assert.equal((await start()).duplicate, true);
    assert.equal(api.downloads.length, 1);
    assert.equal(api.processed.length, 3);
    await api.complete(1);
    assert.equal(api.jobs.has(ready.task.id), false);
    const intentional = await start();
    assert.equal(intentional.success, true);
    assert.equal(intentional.duplicate, undefined);
    assert.equal(api.processed.length, 4);
    api.jobs.delete(intentional.task.id); // A lost offscreen document cannot leave a permanent lock.
    await api.restart();
    const recovered = await start();
    assert.equal(recovered.success, true);
    assert.equal(recovered.duplicate, undefined);
    assert.notEqual(recovered.task.id, intentional.task.id);
    assert.equal(api.processed.length, 5);
    assert.equal(api.downloads.length, 1);
  });
});

test("preparation progress persists, ignores stale updates and switches to browser byte progress", async () => {
  await harness(async (api) => {
    api.tabs.set(7, "https://vimeo.com/12345");
    await api.publish(7, 0, { domMedia: [
      { url: "https://cdn.vimeocdn.com/assets/video.mp4", combined: true },
    ] });
    const hash = (await api.media(7)).media[0].hash;
    const started = await api.call({ type: "START_DOWNLOAD", tabId: 7, hash });
    const taskId = started.task.id;
    const body = {
      type: "MEDIA_PROGRESS", taskId, sequence: 1,
      preparation: {
        phase: "fetching", bytesReceived: 250, bytesTotal: 1000,
        resourcesCompleted: 0, resourcesTotal: 1,
      },
    };
    assert.equal((await api.call(body, { url: "https://untrusted.test/" })).success, false);
    assert.equal((await api.call({ ...body, preparation: { ...body.preparation, bytesReceived: -1 } }, api.sender)).success, false);
    assert.equal((await api.call(body, api.sender)).success, true);
    let task = (await api.media(7)).activeTasks.find((task) => task.id === taskId);
    assert.equal(task.progress, 25);
    assert.equal(task.preparation.bytesReceived, 250);
    await api.restart();
    task = (await api.media(7)).activeTasks.find((task) => task.id === taskId);
    assert.equal(task.progress, 25);
    assert.equal(task.preparation.bytesReceived, 250);
    assert.equal((await api.call({ ...body, preparation: { ...body.preparation, bytesReceived: 0 } }, api.sender)).ignored, true);
    const unknown = {
      ...body, sequence: 2,
      preparation: { ...body.preparation, bytesReceived: 500, bytesTotal: null },
    };
    assert.equal((await api.call(unknown, api.sender)).success, true);
    task = (await api.media(7)).activeTasks.find((task) => task.id === taskId);
    assert.equal(task.progress, null);
    assert.equal(task.preparation.bytesReceived, 500);
    assert.equal((await api.call({ ...body, sequence: 3, preparation: { ...body.preparation, phase: "validating" } }, api.sender)).success, true);
    task = (await api.media(7)).activeTasks.find((task) => task.id === taskId);
    assert.equal(task.progress, null);
    assert.equal(task.preparation.phase, "validating");
    assert.equal((await api.prepare(taskId)).success, true);
    Object.assign(api.native.get(1), { bytesReceived: 750, totalBytes: 1000 });
    task = (await api.media(7)).activeTasks.find((task) => task.id === taskId);
    assert.equal(task.status, "downloading");
    assert.equal(task.progress, 75);
    assert.equal((await api.call({ ...body, sequence: 4 }, api.sender)).success, false);
    await api.complete(1);
    task = (await api.media(7)).activeTasks.find((task) => task.id === taskId);
    assert.equal(task.progress, 100);
  });
});

test("same-CDN tasks own isolated header rules while an earlier blob finishes saving", async () => {
  await harness(async (api) => {
    const pageA = "https://vimeo.com/111",
      pageB = "https://vimeo.com/222";
    api.tabs.set(7, pageA);
    api.tabs.set(8, pageB);
    await api.publish(7, 0, {
      domMedia: [
        { url: "https://cdn.vimeocdn.com/assets/a.mp4", combined: true },
      ],
    });
    await api.publish(8, 0, {
      domMedia: [
        { url: "https://cdn.vimeocdn.com/assets/b.mp4", combined: true },
      ],
    });
    const a = await api.call({
      type: "START_DOWNLOAD",
      tabId: 7,
      hash: (await api.media(7)).media[0].hash,
    });
    assert.equal(
      (
        await api.call(
          {
            type: "MEDIA_FETCH_HEADERS",
            taskId: a.task.id,
            resourceUrl: "https://cdn.vimeocdn.com/assets/a-part.m4s",
          },
          api.sender,
        )
      ).success,
      true,
    );
    const aRuleIds = [...api.rules.keys()];
    assert.ok(aRuleIds.length >= 2);
    assert.equal((await api.prepare(a.task.id)).success, true);
    assert.equal(
      api.rules.size,
      0,
      "Prepared blobs no longer need HTTP header rules",
    );
    const b = await api.call({
      type: "START_DOWNLOAD",
      tabId: 8,
      hash: (await api.media(8)).media[0].hash,
    });
    assert.equal(
      (
        await api.call(
          {
            type: "MEDIA_FETCH_HEADERS",
            taskId: b.task.id,
            resourceUrl: "https://cdn.vimeocdn.com/assets/b-part.m4s",
          },
          api.sender,
        )
      ).success,
      true,
    );
    const bRuleIds = [...api.rules.keys()];
    assert.ok(bRuleIds.length >= 2);
    for (const rule of api.rules.values()) {
      assert.deepEqual(rule.condition.initiatorDomains, [api.mock.runtime.id]);
      assert.equal(
        rule.action.requestHeaders.find(
          (header) => header.header.toLowerCase() === "referer",
        ).value,
        pageB,
      );
    }
    await api.complete(1);
    assert.deepEqual(
      [...api.rules.keys()],
      bRuleIds,
      "Completion of A cannot delete B's rules on the same CDN",
    );
    assert.equal(api.jobs.has(b.task.id), true);
    assert.equal(api.jobs.has(a.task.id), false);
    assert.equal(
      (
        await api.call(
          {
            type: "MEDIA_FETCH_HEADERS",
            taskId: a.task.id,
            resourceUrl: "https://cdn.vimeocdn.com/assets/a-part.m4s",
          },
          api.sender,
        )
      ).success,
      false,
    );
    assert.deepEqual([...api.rules.keys()], bRuleIds);
  });
});

test("downloads retain progress and original request headers across navigation, tab switching, source closure and worker restart", async () => {
  await harness(async (api) => {
    const sourcePage = "https://vimeo.com/12345",
      nextPage = "https://example.test/another-website",
      mediaUrl = "https://cdn.vimeocdn.com/assets/video.mp4";
    api.tabs.set(7, sourcePage);
    api.tabs.set(8, "chrome://newtab/");
    await api.publish(7, 0, {
      title: "Video that keeps downloading",
      domMedia: [{ url: mediaUrl, combined: true }],
    });
    const hash = (await api.media(7)).media[0].hash;
    const started = await api.call({ type: "START_DOWNLOAD", tabId: 7, hash });
    assert.equal(started.success, true);
    const taskId = started.task.id,
      initialRuleIds = [...api.rules.keys()];
    assert.ok(initialRuleIds.length > 0);

    const progress = (sequence, bytesReceived) => api.call({
      type: "MEDIA_PROGRESS", taskId, sequence,
      preparation: {
        phase: "fetching", bytesReceived, bytesTotal: 1000,
        resourcesCompleted: 0, resourcesTotal: 1,
      },
    }, api.sender);
    const readTask = async () => {
      // The queue is available without a source tab or current-page URL.
      const response = await api.call({ type: "GET_DOWNLOAD_TASKS" });
      assert.equal(response.success, true);
      const task = response.activeTasks.find((task) => task.id === taskId);
      assert.ok(task, "The task remains visible from every website");
      assert.equal(task.pageUrl, sourcePage);
      return task;
    };
    const assertOriginalHeaders = () => {
      assert.ok(api.rules.size > 0);
      for (const rule of api.rules.values()) {
        assert.deepEqual(rule.condition.initiatorDomains, [api.mock.runtime.id]);
        assert.equal(rule.action.requestHeaders.find(
          (header) => header.header.toLowerCase() === "referer",
        ).value, sourcePage);
      }
    };

    assert.equal((await progress(1, 250)).success, true);
    assert.equal((await readTask()).progress, 25);
    api.tabs.set(7, nextPage);
    await api.mock.tabs.onUpdated.listeners[0](
      7, { status: "loading", url: nextPage }, { url: nextPage },
    );
    assert.deepEqual((await api.media(7)).media, []);
    assert.deepEqual([...api.rules.keys()], initialRuleIds);
    assert.equal(api.jobs.has(taskId), true);
    assert.deepEqual(api.cleanups, []);
    assert.equal((await progress(2, 500)).success, true);
    assert.equal((await readTask()).progress, 50);

    await api.mock.tabs.onActivated.listeners[0]({ tabId: 8 });
    assert.deepEqual((await api.media(8)).media, []);
    assert.equal((await readTask()).status, "preparing");
    assertOriginalHeaders();

    api.tabs.delete(7);
    await api.mock.tabs.onRemoved.listeners[0](7);
    await api.restart();
    assert.equal((await readTask()).progress, 50);
    assert.equal(api.jobs.has(taskId), true);
    assert.deepEqual([...api.rules.keys()], initialRuleIds);
    assert.equal((await api.call({
      type: "MEDIA_FETCH_HEADERS", taskId,
      resourceUrl: "https://cdn.vimeocdn.com/next-segments/part.m4s",
    }, api.sender)).success, true);
    assert.ok(api.rules.size > initialRuleIds.length);
    assertOriginalHeaders();
    assert.equal((await progress(3, 750)).success, true);
    assert.equal((await readTask()).progress, 75);
    assert.deepEqual(api.cleanups, []);

    assert.equal((await api.prepare(taskId)).success, true);
    assert.equal(api.downloads.length, 1);
    assert.equal(api.rules.size, 0, "Headers are released only after fetching finishes");
    Object.assign(api.native.get(1), { bytesReceived: 900, totalBytes: 1000 });
    const saving = await readTask();
    assert.equal(saving.status, "downloading");
    assert.equal(saving.progress, 90);
    await api.complete(1);
    const completed = await readTask();
    assert.equal(completed.status, "complete");
    assert.equal(completed.progress, 100);
    assert.equal(api.jobs.has(taskId), false);
    assert.ok(api.cleanups.length > 0);
    assert.ok(api.cleanups.every((id) => id === taskId));
  });
});

test("navigation during download startup preserves the selected source and its headers", async () => {
  await harness(async (api) => {
    const sourcePage = "https://vimeo.com/67890",
      nextPage = "https://example.test/new-page",
      mediaUrl = "https://cdn.vimeocdn.com/assets/startup.mp4";
    api.tabs.set(7, sourcePage);
    await api.publish(7, 0, {
      domMedia: [{ url: mediaUrl, combined: true }],
    });
    const hash = (await api.media(7)).media[0].hash;
    let enteredStartup, releaseStartup;
    const entered = new Promise((resolve) => { enteredStartup = resolve; });
    const released = new Promise((resolve) => { releaseStartup = resolve; });
    api.mock.runtime.getContexts = async () => {
      enteredStartup();
      await released;
      return [{}];
    };
    const starting = api.call({ type: "START_DOWNLOAD", tabId: 7, hash });
    await entered;
    try {
      api.tabs.set(7, nextPage);
      await api.mock.tabs.onUpdated.listeners[0](
        7, { status: "loading", url: nextPage }, { url: nextPage },
      );
    } finally {
      releaseStartup();
    }
    const started = await starting;
    assert.equal(started.success, true);
    assert.equal(started.task.pageUrl, sourcePage);
    assert.equal(started.task.sourceUrl, mediaUrl);
    assert.deepEqual(api.processed.map((message) => message.source.url), [mediaUrl]);
    for (const rule of api.rules.values())
      assert.equal(rule.action.requestHeaders.find(
        (header) => header.header.toLowerCase() === "referer",
      ).value, sourcePage);
    const queue = await api.call({ type: "GET_DOWNLOAD_TASKS" });
    assert.equal(queue.success, true);
    assert.equal(queue.activeTasks[0].id, started.task.id);
    assert.equal(queue.activeTasks[0].status, "preparing");
    assert.deepEqual((await api.media(7)).media, []);
    assert.equal((await api.prepare(started.task.id)).success, true);
    await api.complete(1);
    assert.equal(api.jobs.size, 0);
    assert.equal(api.rules.size, 0);
  });
});

test("DRM frame evidence stays disabled through rediscovery and frame registries clear on navigation, clear and removal", async () => {
  await harness(async (api) => {
    const page = "https://www.primevideo.com/detail/example",
      frame = "https://www.netflix.com/watch/42";
    const url = "https://cdn.vimeocdn.com/assets/protected.mp4?token=one";
    api.tabs.set(7, page);
    await api.publish(7, 0, { hasPlayer: true, title: "Prime player" });
    await api.publish(7, 11, {
      url: frame,
      hasPlayer: true,
      hasDrm: true,
      title: "Protected movie",
    });
    let media = (await api.media(7)).media;
    assert.equal(media.length, 2);
    assert.ok(
      media.every((card) => !card.downloadable && !card.variants.length),
    );
    assert.equal(
      media.find((card) => card.platform === "Netflix").has_drm,
      true,
    );
    await api.publish(7, 11, {
      url: frame,
      hasPlayer: true,
      hasDrm: false,
      title: "Protected movie",
      domMedia: [{ url }],
    });
    await api.observe(7, url.replace("token=one", "token=fresh"), {
      type: "video/mp4",
      frameId: 11,
      referer: frame,
    });
    media = (await api.media(7)).media;
    const protectedCard = media.find(
      (card) => card.title === "Protected movie",
    );
    assert.ok(protectedCard);
    assert.equal(
      protectedCard.has_drm,
      true,
      "A fresh DOM snapshot cannot erase encryption already observed in the same frame",
    );
    assert.equal(protectedCard.downloadable, false);
    assert.ok(
      protectedCard.variants.every(
        (variant) =>
          !variant.downloadable && /DRM/.test(variant.download_reason),
      ),
    );
    assert.equal(
      (
        await api.call({
          type: "START_DOWNLOAD",
          tabId: 7,
          hash: protectedCard.hash,
        })
      ).success,
      false,
    );
    assert.equal(api.processed.length, 0);
    assert.equal(api.downloads.length, 0);
    assert.deepEqual(api.data.tab_frames_7, [0, 11]);
    await api.publish(7, 11, {
      url: "https://www.netflix.com/watch/43",
      title: "Next player",
      hasPlayer: true,
      hasDrm: false,
    });
    assert.equal(
      (await api.media(7)).media.find((card) => card.title === "Next player")
        .has_drm,
      false,
      "Actual frame navigation resets the old player's DRM state",
    );
    assert.equal(
      (await api.call({ type: "CLEAR_TAB_MEDIA", tabId: 7 })).success,
      true,
    );
    assert.ok(
      !Object.keys(api.data).some((key) =>
        /^tab_(?:media|meta|frame|frames)_7(?:_|$)/.test(key),
      ),
    );
    await api.publish(7, 3, { url: frame, hasPlayer: true, hasDrm: true });
    const nextPage = "https://www.primevideo.com/detail/next";
    api.tabs.set(7, nextPage);
    await api.mock.tabs.onUpdated.listeners[0](
      7,
      { status: "loading", url: nextPage },
      { url: nextPage },
    );
    assert.ok(
      !Object.keys(api.data).some((key) =>
        /^tab_(?:media|meta|frame|frames)_7(?:_|$)/.test(key),
      ),
    );
    await api.publish(7, 17, { url: frame, hasPlayer: true, hasDrm: true });
    await api.mock.tabs.onRemoved.listeners[0](7);
    assert.ok(
      !Object.keys(api.data).some((key) =>
        /^tab_(?:media|meta|frame|frames)_7(?:_|$)/.test(key),
      ),
    );
  });
});
