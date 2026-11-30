import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import factory from "../vendor/libav/libav-6.5.7.1-h264-aac-mp3.wasm.mjs";
import { mergeHlsPackets, PacketTimeline, packetTimestamp } from "../lib/hls-packets.js";
import { inspectMedia, mountMediaReader, unmountMediaReader } from "../lib/media-merge.js";

const temporaryRoot = fileURLToPath(new URL("../.test-tmp/", import.meta.url));
let wasm;
async function engine() {
  wasm ??= await fsp.readFile(new URL("../vendor/libav/libav-6.5.7.1-h264-aac-mp3.wasm.wasm", import.meta.url));
  return factory({ wasmBinary: wasm, print() {}, printErr() {} });
}
async function fixture(name) {
  return fs.openAsBlob(fileURLToPath(new URL(`fixtures/streaming/${name}`, import.meta.url)));
}
function boundedFile(file) {
  return {
    size: file.size,
    arrayBuffer() { throw new Error("Unencrypted segments must stay on disk"); },
    slice(start, end) {
      assert.ok(end - start <= 512 * 1024, "Disk reads are bounded");
      return file.slice(start, end);
    },
  };
}
async function outputFile(t) {
  await fsp.mkdir(temporaryRoot, { recursive: true });
  const directory = await fsp.mkdtemp(path.join(temporaryRoot, "hls-packets-"));
  const filename = path.join(directory, "output.mp4");
  await fsp.writeFile(filename, "stale output");
  let locked = false, closes = 0;
  const writes = [];
  t.after(async () => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(temporaryRoot) + path.sep));
    await fsp.rm(resolved, { recursive: true, force: true });
  });
  return {
    writes,
    get closes() { return closes; },
    get locked() { return locked; },
    handle: {
      async createSyncAccessHandle() {
        assert.equal(locked, false);
        locked = true;
        const fd = fs.openSync(filename, "r+");
        return {
          write(data, { at = 0 } = {}) {
            writes.push({ at, size: data.byteLength });
            return fs.writeSync(fd, new Uint8Array(data), 0, data.byteLength, at);
          },
          truncate(size) { fs.ftruncateSync(fd, size); },
          close() { fs.closeSync(fd); locked = false; closes++; },
        };
      },
      async getFile() {
        assert.equal(locked, false, "The writer must close before creating the final snapshot");
        return boundedFile(await fs.openAsBlob(filename));
      },
    },
  };
}
function storage() {
  const removed = [];
  return {
    removed,
    async remove(file) { removed.push(file); },
    async writeBytes(bytes) { return new Blob([bytes]); },
  };
}
function hlsPlan(segments, audio = null) {
  return {
    kind: "hls", demuxer: "mp4", duration: segments.length,
    video: { url: "https://test.local/video.m3u8", segments, duration: segments.length }, audio,
  };
}
function packet(dts, pts = dts, duration = 100n, base = { num: 1, den: 1000 }) {
  return {
    dts: Number(dts & 0xffffffffn), dtshi: Number(dts >> 32n),
    pts: Number(pts & 0xffffffffn), ptshi: Number(pts >> 32n),
    duration: Number(duration & 0xffffffffn), durationhi: Number(duration >> 32n),
    time_base_num: base.num, time_base_den: base.den,
  };
}
async function verify(libav, file, options = {}) {
  await mountMediaReader(libav, "verify-hls.mp4", file);
  try { return await inspectMedia(libav, "verify-hls.mp4", options); }
  finally { await unmountMediaReader(libav, "verify-hls.mp4"); }
}

test("packet timestamps preserve signed low words and negative 64-bit values", () => {
  assert.equal(packetTimestamp({ pts: -1, ptshi: 1 }, "pts"), 0x1ffffffffn);
  assert.equal(packetTimestamp({ dts: -1, dtshi: -1 }, "dts"), -1n);
  assert.equal(packetTimestamp({ dts: 4294967295, dtshi: 4294967295 }, "dts"), -1n);
  assert.equal(packetTimestamp({ dts: 0, dtshi: -2147483648 }, "dts"), -(1n << 63n));
});

test("HLS timestamp resets repair DTS continuity while preserving B-frame composition offsets", () => {
  const timeline = new PacketTimeline();
  const first = [packet(1000n, 1200n), packet(1100n, 1000n)];
  timeline.beginSegment();
  timeline.repair(first);
  const second = [packet(1000n, 1200n), packet(1100n, 1000n)];
  timeline.beginSegment();
  timeline.repair(second);
  assert.equal(packetTimestamp(second[0], "dts"), 1200n);
  assert.equal(packetTimestamp(second[0], "pts"), 1400n);
  assert.equal(packetTimestamp(second[1], "dts"), 1300n);
  assert.equal(packetTimestamp(second[1], "pts"), 1200n);
  assert.equal(packetTimestamp(second[1], "pts") - packetTimestamp(second[1], "dts"), -100n);
});

test("HLS discontinuities remove forward clock jumps and adapt independently to a changed time base", () => {
  const timeline = new PacketTimeline({ normalize: true });
  timeline.beginSegment();
  const first = [packet(9000n, 9200n)];
  timeline.repair(first);
  assert.equal(packetTimestamp(first[0], "dts"), 0n);
  assert.equal(packetTimestamp(first[0], "pts"), 200n);
  timeline.beginSegment(true);
  const next = [packet(900000n, 918000n, 9000n, { num: 1, den: 90000 })];
  timeline.repair(next);
  assert.equal(packetTimestamp(next[0], "dts"), 9000n);
  assert.equal(packetTimestamp(next[0], "pts"), 27000n);
});

test("normalizing skewed HLS track clocks retains the same origin in every later segment", () => {
  const timeline = new PacketTimeline({ normalize: true });
  timeline.beginSegment();
  timeline.repair([packet(12000n)]);
  timeline.beginSegment();
  const second = [packet(12100n)];
  timeline.repair(second);
  assert.equal(packetTimestamp(second[0], "dts"), 100n);
  timeline.beginSegment();
  const third = [packet(12200n)];
  timeline.repair(third);
  assert.equal(packetTimestamp(third[0], "dts"), 200n);
});

test("bundled LibAV packet pipeline repairs replayed TS segment clocks into a complete two-second movie", async (t) => {
  const libav = await engine(), output = await outputFile(t), store = storage();
  const original = await fixture("hls/segment-0.ts");
  const segments = [0, 1].map(sequence => ({ url: `https://test.local/${sequence}.ts`, sequence, duration: 1 }));
  const calls = [];
  const result = await mergeHlsPackets(libav, hlsPlan(segments), output.handle, {
    store, request: async (resource) => {
      calls.push(resource);
      assert.equal(resource.segment, true, "Media fetches must enable archive-range validation");
      assert.equal(resource.type, "segment");
      return { file: boundedFile(original) };
    },
  });
  const info = await verify(libav, result, { expectedDuration: 2, expectAudio: true });
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  assert.ok(info.duration >= 1.95 && info.duration <= 2.15, `Duration is ${info.duration}`);
  assert.equal(output.closes, 1);
  assert.equal(store.removed.length, 2);
  assert.equal(output.locked, false);
  assert.equal(Object.keys(libav.blockReadBuffers).filter(name => name.startsWith("hls-")).length, 0);
  assert.deepEqual(calls.map(resource => resource.url), segments.map(segment => segment.url));
  assert.ok(segments.every(segment => !Object.hasOwn(segment, "segment") && !Object.hasOwn(segment, "type")),
    "Fetch metadata must not mutate the playlist descriptors");
});

for (const [name, parallelDownloads, expectedLimit, segmentCount = expectedLimit + 5] of [
  ["the default of four workers", undefined, 4],
  ["one worker", 1, 1],
  ["two workers", 2, 2],
  ["six workers from a numeric setting", "6", 6],
  ["thirty-two workers", 32, 32],
  ["one hundred workers with only nine segments", 100, 9, 9],
  ["a very large worker count with only three segments", 1e20, 3, 3],
  ["the default for a zero setting", 0, 4],
  ["the default for a negative setting", -2, 4],
  ["the default for a fractional setting", 2.5, 4],
]) test(`HLS uses ${name}, preserves playlist order, and bounds completed results`, async (t) => {
  const libav = await engine(), output = await outputFile(t), store = storage();
  const original = await fixture("hls/segment-0.ts");
  const segments = Array.from({ length: segmentCount }, (_, sequence) => ({ url: `https://test.local/${sequence}.ts`, sequence, duration: 1 }));
  const starts = [], consumed = [], completion = [];
  const fileSequences = new Map(), remove = store.remove;
  store.remove = async file => {
    consumed.push(fileSequences.get(file));
    await remove(file);
  };
  let active = 0, maxActive = 0, downloaded = 0, maxReady = 0;
  const gates = new Map();
  let initialReleased = false, initialStarts;
  const releaseInitial = () => {
    if (initialReleased) return;
    initialReleased = true;
    initialStarts = starts.slice();
    // Finish the first batch in reverse order. The muxer must still consume
    // the playlist in order, with no more downloaded files than its limit.
    for (const sequence of [...gates.keys()].sort((a, b) => b - a)) gates.get(sequence)();
  };
  // If the pipeline starts too few requests, unblock it so assertions fail
  // promptly instead of leaving the test waiting forever.
  let releaseTimer = setTimeout(releaseInitial, 100);
  t.after(() => { clearTimeout(releaseTimer); releaseInitial(); });
  const request = async ({ sequence }) => {
    starts.push(sequence);
    active++;
    maxActive = Math.max(maxActive, active);
    if (!initialReleased && sequence < expectedLimit) {
      const gate = new Promise(resolve => gates.set(sequence, resolve));
      if (sequence === expectedLimit - 1) {
        clearTimeout(releaseTimer);
        releaseTimer = setTimeout(releaseInitial, 10);
      }
      await gate;
    } else {
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    active--;
    downloaded++;
    maxReady = Math.max(maxReady, downloaded - consumed.length);
    completion.push(sequence);
    const file = boundedFile(original);
    fileSequences.set(file, sequence);
    return { file };
  };
  const result = await mergeHlsPackets(libav, hlsPlan(segments), output.handle, {
    store, request, parallelDownloads,
    onProgress(progress) {
      if (progress.phase === "processing") assert.equal(progress.resourcesCompleted, consumed.length);
    },
  });
  assert.deepEqual(initialStarts, segments.slice(0, expectedLimit).map(segment => segment.sequence));
  assert.deepEqual(starts, segments.map(segment => segment.sequence));
  assert.deepEqual(consumed, starts);
  if (expectedLimit > 1) assert.ok(completion.indexOf(expectedLimit - 1) < completion.indexOf(0));
  assert.equal(maxActive, expectedLimit);
  assert.ok(maxReady <= expectedLimit, `Only ${expectedLimit} segment files may be retained (${maxReady})`);
  assert.ok((await verify(libav, result, { expectedDuration: segments.length })).duration >= segments.length - 0.05);
  assert.equal(store.removed.length, segments.length);
});

test("HLS throttling permits only one segment fetch at a time", async (t) => {
  const libav = await engine(), output = await outputFile(t), store = storage();
  const original = await fixture("hls/segment-0.ts");
  const segments = Array.from({ length: 3 }, (_, sequence) => ({ url: `https://test.local/${sequence}.ts`, sequence, duration: 1 }));
  let active = 0, maxActive = 0;
  await mergeHlsPackets(libav, hlsPlan(segments), output.handle, {
    store, throttle: true, parallelDownloads: 16,
    request: async () => {
      maxActive = Math.max(maxActive, ++active);
      await new Promise(resolve => setTimeout(resolve, 1));
      active--;
      return { file: boundedFile(original) };
    },
  });
  assert.equal(maxActive, 1);
});

test("packet HLS repeatedly demuxes bounded batches and keeps repaired clocks continuous across batch boundaries", async (t) => {
  const libav = await engine(), output = await outputFile(t), store = storage();
  const original = await fixture("hls/segment-0.ts");
  const segments = [0, 1].map(sequence => ({ url: `https://test.local/${sequence}.ts`, sequence, duration: 1 }));
  const read = libav.ff_read_frame_multi.bind(libav);
  let reads = 0;
  libav.ff_read_frame_multi = async (context, packet, options) => {
    if (options.limit === 1024 * 1024) return read(context, packet, options);
    assert.equal(options.limit, 512 * 1024);
    reads++;
    return read(context, packet, { ...options, limit: 512 });
  };
  const result = await mergeHlsPackets(libav, hlsPlan(segments), output.handle, {
    store, request: async () => ({ file: boundedFile(original) }),
  });
  libav.ff_read_frame_multi = read;
  assert.ok(reads > 5);
  const info = await verify(libav, result, { expectedDuration: 2, expectAudio: true });
  assert.ok(info.duration >= 1.95 && info.duration <= 2.15);
});

test("packet HLS normalizes audio/video skew above 250 ms throughout all segments", async (t) => {
  const libav = await engine(), output = await outputFile(t), store = storage();
  const segments = [0, 1].map(sequence => ({ url: `https://test.local/segment-${sequence}.ts`, sequence, duration: 1 }));
  const read = libav.ff_read_frame_multi.bind(libav);
  libav.ff_read_frame_multi = async (context, packet, options) => {
    const [status, packets] = await read(context, packet, options);
    // The committed TS fixture has video stream 0 and audio stream 1.
    for (const value of packets[1] || []) {
      for (const field of ["pts", "dts"]) {
        const adjusted = packetTimestamp(value, field) + 10n * BigInt(value.time_base_den) / BigInt(value.time_base_num);
        value[field] = Number(adjusted & 0xffffffffn);
        value[`${field}hi`] = Number(adjusted >> 32n);
      }
    }
    return [status, packets];
  };
  const result = await mergeHlsPackets(libav, hlsPlan(segments), output.handle, {
    store, request: async ({ url }) => ({ file: boundedFile(await fixture(`hls/${new URL(url).pathname.slice(1)}`)) }),
  });
  libav.ff_read_frame_multi = read;
  const info = await verify(libav, result, { expectedDuration: 2, expectAudio: true });
  assert.ok(info.duration >= 1.95 && info.duration <= 2.15);
});

for (const parallelDownloads of [4, 1]) test(`separate fMP4 audio and video HLS playlists share a muxer with ${parallelDownloads} workers and reuse initialization files`, async (t) => {
  const libav = await engine(), output = await outputFile(t), store = storage();
  const descriptors = type => [1, 2].map(sequence => ({
    url: `https://test.local/chunk-stream${type}-${String(sequence).padStart(5, "0")}.m4s`, sequence,
    duration: 1, init: { url: `https://test.local/init-stream${type}.m4s` },
  }));
  const calls = [];
  let active = 0, maxActive = 0;
  const result = await mergeHlsPackets(libav, hlsPlan(descriptors(0), {
    url: "https://test.local/audio.m3u8", segments: descriptors(1), duration: 2,
  }), output.handle, {
    store, parallelDownloads, request: async ({ url, segment, type }) => {
      calls.push(url);
      maxActive = Math.max(maxActive, ++active);
      assert.equal(segment, true, "Initialization and media fetches both enable archive-range validation");
      assert.equal(type, url.includes("/init-") ? "init" : "segment");
      await new Promise(resolve => setTimeout(resolve, 1));
      const file = boundedFile(await fixture(`dash/${new URL(url).pathname.slice(1)}`));
      active--;
      return { file };
    },
  });
  const info = await verify(libav, result, { expectedDuration: 2, expectAudio: true });
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  assert.equal(calls.filter(url => url.endsWith("init-stream0.m4s")).length, 1);
  assert.equal(calls.filter(url => url.endsWith("init-stream1.m4s")).length, 1);
  assert.ok(maxActive <= parallelDownloads);
  if (parallelDownloads === 1) assert.deepEqual(calls.filter(url => url.includes("/chunk-")), [
    descriptors(0)[0].url, descriptors(1)[0].url, descriptors(0)[1].url, descriptors(1)[1].url,
  ]);
  assert.equal(store.removed.length, 6);
  assert.equal(output.closes, 1);
});

test("HLS packet audio extraction maps the audio playlist without downloading video", async (t) => {
  const libav = await engine(), output = await outputFile(t), store = storage();
  const audio = { url: "https://test.local/audio.m3u8", duration: 2, segments: [1, 2].map(sequence => ({
    url: `https://test.local/chunk-stream1-${String(sequence).padStart(5, "0")}.m4s`, sequence,
    duration: 1, init: { url: "https://test.local/init-stream1.m4s" },
  })) };
  const calls = [];
  const result = await mergeHlsPackets(libav, hlsPlan([{ url: "https://test.local/must-not-fetch.ts" }], audio), output.handle, {
    store, audioOnly: true,
    request: async ({ url }) => {
      calls.push(url);
      return { file: boundedFile(await fixture(`dash/${new URL(url).pathname.slice(1)}`)) };
    },
  });
  const info = await verify(libav, result, { audioOnly: true, expectedDuration: 2 });
  assert.equal(info.hasVideo, false);
  assert.equal(info.hasAudio, true);
  assert.ok(calls.every(url => !url.includes("must-not-fetch")));
});

test("identity AES-128 HLS decrypts each segment with its sequence IV and caches its key", async (t) => {
  const libav = await engine(), output = await outputFile(t), store = storage();
  const clear = new Uint8Array(await (await fixture("hls/segment-0.ts")).arrayBuffer());
  const key = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
  const imported = await crypto.subtle.importKey("raw", key, "AES-CBC", false, ["encrypt"]);
  const encrypted = new Map();
  const segments = [19, 20].map(sequence => ({
    url: `https://test.local/${sequence}.ts`, sequence, duration: 1,
    key: { url: "https://test.local/key", METHOD: "AES-128" },
  }));
  for (const segment of segments) {
    const iv = new Uint8Array(16);
    iv[15] = segment.sequence;
    encrypted.set(segment.url, new Blob([await crypto.subtle.encrypt({ name: "AES-CBC", iv }, imported, clear)]));
  }
  let keyRequests = 0;
  const result = await mergeHlsPackets(libav, hlsPlan(segments), output.handle, {
    store, request: async (resource) => {
      const { url } = resource;
      if (url.endsWith("/key")) {
        keyRequests++;
        assert.equal(resource.key, true, "Actual key resources must be distinguished from encrypted segments");
        assert.equal(resource.type, "key");
        assert.equal(resource.segment, undefined, "Keys must not be validated as media segments");
        return { file: new Blob([key]) };
      }
      assert.equal(resource.segment, true);
      assert.equal(resource.type, "segment");
      assert.deepEqual(resource.key, segments.find(segment => segment.url === url).key);
      return { file: encrypted.get(url) };
    },
  });
  assert.equal(keyRequests, 1);
  assert.ok((await verify(libav, result, { expectedDuration: 2 })).duration >= 1.95);
  assert.equal(store.removed.length, 5, "Ciphertext, decrypted files, and the encryption key are removed");
});

test("a failed later HLS segment rejects the complete download and cleans every prepared file", async (t) => {
  const libav = await engine(), output = await outputFile(t), store = storage();
  const original = await fixture("hls/segment-0.ts");
  const segments = [0, 1, 2, 3].map(sequence => ({ url: `https://test.local/${sequence}.ts`, sequence, duration: 1 }));
  await assert.rejects(mergeHlsPackets(libav, hlsPlan(segments), output.handle, {
    store, request: async ({ sequence }) => {
      if (sequence === 1) throw new Error("Required segment unavailable");
      return { file: boundedFile(original) };
    },
  }), /Required segment unavailable/);
  assert.equal(store.removed.length, 3);
  assert.equal(output.closes, 1);
  assert.equal(output.locked, false);
  assert.equal(Object.keys(libav.blockReadBuffers).filter(name => name.startsWith("hls-")).length, 0);
});

test("packet HLS cancellation releases both mounted readers and the OPFS output lock", async (t) => {
  const libav = await engine(), output = await outputFile(t), store = storage(), controller = new AbortController();
  const original = await fixture("hls/segment-0.ts");
  const segments = [0, 1, 2, 3].map(sequence => ({ url: `https://test.local/${sequence}.ts`, sequence, duration: 1 }));
  await assert.rejects(mergeHlsPackets(libav, hlsPlan(segments), output.handle, {
    store, signal: controller.signal, request: async () => ({ file: boundedFile(original) }),
    onProgress(progress) {
      if (progress.phase === "processing" && progress.resourcesCompleted === 1) controller.abort();
    },
  }), error => error.name === "AbortError");
  assert.equal(store.removed.length, 4);
  assert.equal(output.closes, 1);
  assert.equal(output.locked, false);
  assert.equal(Object.keys(libav.blockReadBuffers).filter(name => name.startsWith("hls-")).length, 0);
});

test("packet HLS propagates a negative FFmpeg packet write after releasing the packet", async (t) => {
  const libav = await engine(), output = await outputFile(t), store = storage();
  const original = await fixture("hls/segment-0.ts");
  const segments = [0, 1].map(sequence => ({ url: `https://test.local/${sequence}.ts`, sequence, duration: 1 }));
  const write = libav.av_interleaved_write_frame.bind(libav);
  const unref = libav.av_packet_unref.bind(libav);
  const events = [];
  let writes = 0, snapshots = 0;
  const getFile = output.handle.getFile;
  output.handle.getFile = async () => { snapshots++; return getFile(); };
  libav.av_interleaved_write_frame = (...args) => {
    events.push("write");
    if (++writes === 2) return -22;
    return write(...args);
  };
  libav.av_packet_unref = (...args) => { events.push("unref"); return unref(...args); };
  await assert.rejects(mergeHlsPackets(libav, hlsPlan(segments), output.handle, {
    store, request: async () => ({ file: boundedFile(original) }),
  }), /Unable to write HLS media packets \(code -22\)/);
  assert.deepEqual(events, ["write", "unref", "write", "unref"]);
  assert.equal(snapshots, 0, "A failed packet cannot publish an output file");
  assert.equal(store.removed.length, 2);
  assert.equal(output.closes, 1);
  assert.equal(output.locked, false);
  assert.equal(Object.keys(libav.blockReadBuffers).filter(name => name.startsWith("hls-")).length, 0);
});

test("packet HLS rejects live streams and protected encryption before saving a partial file", async (t) => {
  const libav = await engine(), output = await outputFile(t), store = storage();
  const original = await fixture("hls/segment-0.ts");
  const segments = [{ url: "https://test.local/0.ts", sequence: 0, duration: 1 }];
  const options = { store, request: async () => ({ file: boundedFile(original) }) };
  await assert.rejects(mergeHlsPackets(libav, { ...hlsPlan(segments), live: true }, output.handle, options), /unprotected HLS/);
  await assert.rejects(mergeHlsPackets(libav, hlsPlan([{ ...segments[0], key: { url: "https://test.local/key", METHOD: "SAMPLE-AES" } }]), output.handle, options), /DRM-protected/);
  assert.equal(output.closes, 0);
  assert.equal(store.removed.length, 1);
});
