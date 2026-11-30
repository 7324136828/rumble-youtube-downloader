import assert from "node:assert/strict";
import test from "node:test";
import {
  createDownloadCoordinator, installHeaderRules, splitRequestHeaders,
} from "../lib/download.js";
import { downloadDirectHttp, startDownloadWorker } from "../lib/download-worker.js";

function channelPair() {
  const wire = [];
  const service = { listeners: new Set() };
  const worker = { listeners: new Set() };
  for (const [self, peer] of [[service, worker], [worker, service]]) {
    self.addEventListener = (_, listener) => self.listeners.add(listener);
    self.removeEventListener = (_, listener) => self.listeners.delete(listener);
    self.postMessage = (message) => {
      const data = structuredClone(message);
      wire.push(data);
      queueMicrotask(() => { for (const listener of peer.listeners) listener({ data }); });
    };
    self.close = () => self.listeners.clear();
  }
  return { service, worker, wire };
}

function memoryOPFS({ onWrite = () => {} } = {}) {
  const files = new Map();
  const removed = [];
  return {
    files, removed,
    async getFileHandle(name, { create } = {}) {
      if (create) files.set(name, []);
      if (!files.has(name)) throw new Error("Missing OPFS file");
      return {
        async createWritable() {
          return {
            async write(bytes) { files.get(name).push(bytes); onWrite(); },
            async close() {}, async abort() {},
          };
        },
        async getFile() { return new Blob(files.get(name)); },
      };
    },
    async removeEntry(name) { removed.push(name); files.delete(name); },
  };
}

const directTask = (id = "example") => ({
  download_id: id, strategy: "http_audio_video_one_source",
  url: "https://media.example/video.mp4", extension: "mp4",
  headers: { Referer: "https://media.example/", Range: "bytes=0-", "X-Test": "retained" },
  good_basename: "example", subdir: "videos/", save_as: false, is_youtube: false,
});

function fixture() {
  const channels = channelPair();
  const storage = memoryOPFS();
  const blobs = new Map();
  const rules = [];
  const fetches = [];
  const queued = [];
  const browserListeners = new Set();
  let browserItem;
  let browserOptions;
  let workerStarts = 0;
  const urlAPI = {
    createObjectURL(blob) { const url = `blob:mock-${blobs.size}`; blobs.set(url, blob); return url; },
    revokeObjectURL(url) { blobs.delete(url); },
  };
  const api = {
    declarativeNetRequest: {
      getSessionRules: async () => [], updateSessionRules: async (change) => { rules.push(change); },
    },
    downloads: {
      onChanged: {
        addListener: (listener) => browserListeners.add(listener),
        removeListener: (listener) => browserListeners.delete(listener),
      },
      async download(options) {
        browserOptions = options;
        browserItem = { id: 17, state: "in_progress", filename: "C:/Downloads/videos/example.mp4" };
        return 17;
      },
      search: async () => browserItem ? [browserItem] : [],
      async cancel() { finishBrowser("interrupted", "USER_CANCELED"); },
    },
  };
  function finishBrowser(state = "complete", error) {
    browserItem = { ...browserItem, state, ...(error ? { error } : {}) };
    for (const listener of browserListeners) listener({ id: 17, state: { current: state } });
  }
  const worker = startDownloadWorker({
    channel: channels.worker, policyGuard: () => true, getDirectory: async () => storage, urlAPI,
    fetchImpl: async (url, options) => {
      fetches.push({ url, options });
      return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-length": "3" } });
    },
  });
  const coordinator = createDownloadCoordinator({
    api, channel: channels.service, policyGuard: () => true, getDirectory: async () => storage,
    ensureWorker: async () => { workerStarts++; },
    queueTask: async (run, id, isYoutube) => { queued.push({ id, isYoutube }); return run(); },
  });
  return {
    api, channels, storage, blobs, rules, fetches, queued, coordinator, worker, finishBrowser,
    browserOptions: () => browserOptions, workerStarts: () => workerStarts,
    dispose() { coordinator.dispose(); worker.dispose(); },
  };
}

async function until(predicate) {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail("Mock lifecycle did not reach the expected stage");
}

test("direct HTTP queue/wire/headers wait for the browser before OPFS/blob cleanup", async (t) => {
  const f = fixture();
  t.after(() => f.dispose());
  const completion = f.coordinator.download(directTask(), { incognito: true });
  await until(() => f.browserOptions());
  assert.equal(f.browserOptions().filename, "videos/example.mp4");
  assert.equal("incognito" in f.browserOptions(), false); // Chromium default.
  assert.equal(f.storage.files.size, 1);
  assert.equal(f.blobs.size, 1);
  assert.equal(f.fetches[0].options.headers.get("referer"), null);
  assert.equal(f.fetches[0].options.headers.get("range"), null);
  assert.equal(f.fetches[0].options.headers.get("x-test"), "retained");
  assert.deepEqual(f.queued, [{ id: "example", isYoutube: false }]);
  assert.equal(f.workerStarts(), 1);
  assert.ok(f.rules[0].addRules[0].action.requestHeaders.some((header) => header.header === "referer"));
  assert.ok(f.rules[1].removeRuleIds.length);
  assert.ok(f.channels.wire.some((message) => message.channel === 2 && message.msg.name === "is_ready"));
  assert.ok(f.channels.wire.some((message) => message.channel === 3 && message.msg.name === "download_result"));
  f.finishBrowser();
  const result = await completion;
  await until(() => f.blobs.size === 0);
  assert.equal(result.browser_download_id, 17);
  assert.equal(result.ending_reason, "end_of_file");
  assert.equal(f.storage.files.size, 0);
});

test("missing policy integration denies coordinator and direct worker before I/O", async (t) => {
  const channels = channelPair();
  const fail = () => { assert.fail("Denied task must not perform I/O"); };
  const coordinator = createDownloadCoordinator({ api: { downloads: {} }, channel: channels.service,
    ensureWorker: fail, getDirectory: fail });
  t.after(() => coordinator.dispose());
  await assert.rejects(() => coordinator.download(directTask()), { name: "DownloadPolicyError" });
  await assert.rejects(() => coordinator.saveBlob(directTask(), { internal_bloburl: "blob:denied" }),
    { name: "DownloadPolicyError" });
  await assert.rejects(() => downloadDirectHttp(directTask(), { fetchImpl: fail, getDirectory: fail }),
    { name: "DownloadPolicyError" });
  assert.equal(channels.wire.length, 0);
});

test("HLS and separate audio/video refuse to fake an absent engine", async (t) => {
  const f = fixture();
  t.after(() => f.dispose());
  for (const strategy of ["m3u8_audio_video_one_source", "http_audio_video_two_sources_jsfetch"]) {
    await assert.rejects(() => f.coordinator.download({ ...directTask(strategy), strategy }),
      /requires an injected media engine/);
  }
  assert.equal(f.fetches.length, 0);
  assert.equal(f.storage.files.size, 0);
  assert.equal(f.rules.filter((change) => change.addRules).length,
    f.rules.filter((change) => change.removeRuleIds).length);
});

test("direct stream abort removes its partial OPFS file and never exposes a blob", async () => {
  const controller = new AbortController();
  const storage = memoryOPFS({ onWrite: () => controller.abort() });
  const result = await downloadDirectHttp(directTask("abort"), {
    policyGuard: () => true, signal: controller.signal, getDirectory: async () => storage,
    fetchImpl: async () => new Response(new Uint8Array([9])),
    urlAPI: { createObjectURL() { assert.fail("Aborted file must not be exposed"); } },
  });
  assert.equal(result.aborted_no_partial, true);
  assert.equal(result.ending_reason.user_abort, true);
  assert.equal(storage.files.size, 0);
  assert.deepEqual(storage.removed, ["abort.mp4"]);
});

test("browser user cancellation still cleans up worker artifacts", async (t) => {
  const f = fixture();
  t.after(() => f.dispose());
  const completion = f.coordinator.download(directTask());
  await until(() => f.browserOptions());
  f.finishBrowser("interrupted", "USER_CANCELED");
  const result = await completion;
  await until(() => f.blobs.size === 0);
  assert.equal(result.aborted_no_partial, true);
  assert.equal(result.ending_reason.user_abort, true);
  assert.equal(f.storage.files.size, 0);
});

test("special header split and bounded rule allocation preserve removable IDs", async () => {
  const { fetchHeaders, ruleHeaders } = splitRequestHeaders({ Cookie: "test", "X-Test": "1", Host: "omit" });
  assert.equal(fetchHeaders.get("cookie"), null);
  assert.equal(fetchHeaders.get("x-test"), "1");
  assert.equal(ruleHeaders.get("cookie"), "test");
  assert.equal(ruleHeaders.get("host"), null);
  const changes = [];
  const candidates = [3, 3, 4];
  const rules = await installHeaderRules({ getSessionRules: async () => [{ id: 3 }],
    updateSessionRules: async (change) => changes.push(change) },
    ["https://media.example/video.mp4"], ruleHeaders, { allocateRuleId: () => candidates.shift() });
  assert.deepEqual(rules.ids, [4]);
  await rules.remove();
  await rules.remove();
  assert.equal(changes.length, 2);
  await assert.rejects(() => installHeaderRules({ getSessionRules: async () => [{ id: 3 }],
    updateSessionRules: async () => {} }, ["https://media.example/video.mp4"], ruleHeaders,
    { allocateRuleId: () => 3 }), /Unable to allocate/);
});
