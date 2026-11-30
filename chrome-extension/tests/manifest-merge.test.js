import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import { createCipheriv } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import factory from "../vendor/libav/libav-6.5.7.1-h264-aac-mp3.wasm.mjs";
import { manifestArguments, mergeManifest } from "../lib/manifest-merge.js";
import { inspectMedia, mountMediaReader, unmountMediaReader } from "../lib/media-merge.js";
import { parseHls, parseDash } from "../lib/streams.js";
import { prepareManifest } from "../lib/manifest-plan.js";

const scratch = fileURLToPath(new URL("../.test-tmp/", import.meta.url));
const fixtures = fileURLToPath(new URL("fixtures/streaming/", import.meta.url));
let wasm;
async function engine() {
  wasm ??= await fsp.readFile(new URL("../vendor/libav/libav-6.5.7.1-h264-aac-mp3.wasm.wasm", import.meta.url));
  return factory({ wasmBinary: wasm, print() {}, printErr() {} });
}

async function outputFile(t, { shortWrite = false } = {}) {
  await fsp.mkdir(scratch, { recursive: true });
  const directory = await fsp.mkdtemp(path.join(scratch, "manifest-"));
  const filename = path.join(directory, "output.mp4");
  await fsp.writeFile(filename, "old output");
  let locked = false, closes = 0;
  const writes = [];
  t.after(async () => {
    assert.ok(path.resolve(directory).startsWith(path.resolve(scratch) + path.sep));
    await fsp.rm(directory, { recursive: true, force: true });
  });
  return {
    writes,
    get locked() { return locked; },
    get closes() { return closes; },
    handle: {
      async createSyncAccessHandle() {
        assert.equal(locked, false);
        locked = true;
        const fd = fs.openSync(filename, "r+");
        return {
          truncate(size) { fs.ftruncateSync(fd, size); },
          write(data, { at = 0 } = {}) {
            writes.push({ size: data.byteLength, at });
            return fs.writeSync(fd, new Uint8Array(data), 0, data.byteLength - Number(shortWrite), at);
          },
          close() { fs.closeSync(fd); locked = false; closes++; },
        };
      },
      async getFile() {
        assert.equal(locked, false, "A completed File is taken after releasing the output lock");
        const file = await fs.openAsBlob(filename);
        return {
          size: file.size,
          arrayBuffer() { throw new Error("Do not buffer the entire output"); },
          slice(start, end) {
            assert.ok(end - start <= 512 * 1024);
            return file.slice(start, end);
          },
        };
      },
    },
  };
}

async function fixtureServer(t, files = {}) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    requests.push({ url: request.url, headers: request.headers });
    try {
      const relative = new URL(request.url, "http://localhost").pathname.replace(/^\//, "");
      const filename = path.resolve(fixtures, relative);
      if (!filename.startsWith(path.resolve(fixtures) + path.sep)) {
        response.writeHead(403).end(); return;
      }
      const bytes = files[relative] || await fsp.readFile(filename);
      const range = request.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
      if (range) {
        const start = Number(range[1]), end = range[2] ? Number(range[2]) : bytes.length - 1;
        response.writeHead(206, {
          "content-range": `bytes ${start}-${end}/${bytes.length}`,
          "content-length": end - start + 1, "accept-ranges": "bytes",
        });
        response.end(bytes.subarray(start, end + 1));
      } else {
        response.writeHead(200, { "content-length": bytes.length });
        response.end(bytes);
      }
    } catch { response.writeHead(404).end(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { url: `http://127.0.0.1:${server.address().port}/`, requests };
}

async function hlsPlan(base) {
  const url = new URL("hls/index.m3u8", base).href;
  const text = await fsp.readFile(path.join(fixtures, "hls/index.m3u8"), "utf8");
  const parsed = parseHls(text, url);
  return {
    kind: "hls", url, video: { url, segments: parsed.segments }, audio: null,
    duration: 2,
    resources: [{ url, playlist: true, text, type: "manifest" },
      ...parsed.segments.map((segment) => ({ ...segment, segment: true, type: "segment" }))],
  };
}

async function dashPlan(base) {
  const url = new URL("dash/index.mpd", base).href;
  const text = await fsp.readFile(path.join(fixtures, "dash/index.mpd"), "utf8");
  const parsed = parseDash(text, url), variant = parsed.variants[0];
  return {
    kind: "dash", url, video: variant.video, audio: variant.audio,
    duration: 2, videoIndex: 0, audioIndex: 0,
    resources: [{ url, playlist: true, text, type: "manifest" },
      ...[variant.video, variant.audio].flatMap((track) => [
        { ...track.init, type: "init" },
        ...track.segments.map((segment) => ({ ...segment, segment: true, type: "segment" })),
      ])],
  };
}

async function verify(libav, file, options = {}) {
  await mountMediaReader(libav, "verify.mp4", file);
  try { return await inspectMedia(libav, "verify.mp4", options); }
  finally { await unmountMediaReader(libav, "verify.mp4"); }
}

test("manifest FFmpeg arguments preserve chosen playlists and DASH representation indexes", () => {
  const hls = manifestArguments({ kind: "hls", url: "https://example.test/v.m3u8",
    video: { url: "https://example.test/1080.m3u8" }, audio: { url: "https://example.test/a.m3u8" } }, "output.mp4");
  assert.equal(hls.filter((value) => value.startsWith("jsfetch:")).length, 2);
  assert.ok(hls.includes("jsfetch:https://example.test/1080.m3u8"));
  assert.ok(hls.includes("1:a:0"));
  const dash = manifestArguments({ kind: "dash", url: "https://example.test/index.mpd",
    videoIndex: 2, audioIndex: 1, audio: {} }, "output.mp4");
  assert.equal(dash[dash.indexOf("-mpd_video_idx") + 1], "2");
  assert.equal(dash[dash.indexOf("-mpd_audio_idx") + 1], "1");
  assert.equal(dash[dash.indexOf("-c:v") + 1], "copy");
  assert.equal(dash[dash.indexOf("-c:a") + 1], "copy");
  const audio = manifestArguments({ kind: "hls", url: "https://example.test/v.m3u8",
    audio: { url: "https://example.test/a.m3u8" } }, "output.m4a", true);
  assert.ok(audio.includes("jsfetch:https://example.test/a.m3u8"));
  assert.ok(audio.includes("-vn"));
  assert.ok(!audio.includes("0:v:0"));
});

test("bundled FFmpeg reads HLS through approved jsfetch and writes playable media directly to disk", async (t) => {
  const server = await fixtureServer(t), plan = await hlsPlan(server.url);
  const libav = await engine(), output = await outputFile(t), progress = [];
  let firstNetworkBytes;
  const previousFetch = globalThis.fetch;
  const oldHook = globalThis.MutateUrl;
  globalThis.MutateUrl = (value) => value;
  t.after(() => { if (oldHook) globalThis.MutateUrl = oldHook; else delete globalThis.MutateUrl; });
  const result = await mergeManifest(libav, plan, output.handle, {
    async fetch(url, options) {
      firstNetworkBytes ??= progress.at(-1)?.bytesReceived;
      assert.equal(options.credentials, "include");
      return fetch(url, { ...options, headers: { ...options.headers, Authorization: "fixture-auth" } });
    },
    onProgress: (value) => progress.push(value),
  });
  assert.equal(globalThis.fetch, previousFetch);
  assert.equal(typeof globalThis.MutateUrl, "function");
  assert.equal(globalThis.FetchWithRetry, undefined);
  assert.equal(output.closes, 1);
  assert.equal(output.locked, false);
  assert.ok(output.writes.length > 0);
  assert.ok(server.requests.every((request) => request.headers.authorization === "fixture-auth"));
  assert.deepEqual([...new Set(server.requests.map((request) => request.url))].sort(),
    ["/hls/segment-0.ts", "/hls/segment-1.ts"]);
  assert.ok(progress.some((value) => value.bytesReceived > 0));
  assert.equal(firstNetworkBytes, 0, "Cached playlist snapshots do not count as another network transfer");
  assert.equal(progress.at(-1).phase, "validating");
  const info = await verify(libav, result, { expectedDuration: 2, expectAudio: true });
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  assert.equal(libav.blockReadBuffers["output.mp4"], undefined);
});

test("bundled FFmpeg selects and remuxes finite DASH video and audio through jsfetch", async (t) => {
  const server = await fixtureServer(t), plan = await dashPlan(server.url);
  const libav = await engine(), output = await outputFile(t);
  const result = await mergeManifest(libav, plan, output.handle);
  const info = await verify(libav, result, { expectedDuration: 2, expectAudio: true });
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  assert.ok(server.requests.some((request) => /init-stream0/.test(request.url)));
  assert.ok(server.requests.some((request) => /chunk-stream1-00002/.test(request.url)));
  assert.equal(output.locked, false);
});

test("DASH quality selection never requests an unselected representation", async (t) => {
  const server = await fixtureServer(t), plan = await dashPlan(server.url);
  const selected = plan.resources[0].text.match(/<Representation id="0"[\s\S]*?<\/Representation>/)[0];
  const unavailable = selected.replace('id="0"', 'id="unselected"');
  plan.resources[0].text = plan.resources[0].text.replace(selected, unavailable + selected);
  plan.videoIndex = 1;
  const audio = plan.resources[0].text.match(/<Representation id="1"[\s\S]*?<\/Representation>/)[0];
  plan.resources[0].text = plan.resources[0].text.replace(audio,
    audio.replace('id="1"', 'id="unselected-audio"') + audio);
  plan.audioIndex = 1;
  const libav = await engine(), output = await outputFile(t);
  const result = await mergeManifest(libav, plan, output.handle);
  assert.equal((await verify(libav, result, { expectedDuration: 2 })).hasVideo, true);
  assert.ok(!server.requests.some((request) => /unselected/.test(request.url)));
});

test("manifest FFmpeg stops a stalled segment instead of looping over partial retries", async (t) => {
  const plan = await hlsPlan("https://example.test/"), output = await outputFile(t), libav = await engine();
  const bytes = await fsp.readFile(path.join(fixtures, "hls/segment-0.ts"));
  const started = Date.now();
  await assert.rejects(mergeManifest(libav, plan, output.handle, {
    timeout: 25,
    async fetch() {
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(bytes); },
      }), { headers: { "content-length": String(bytes.length + 1) } });
    },
  }), /timed out/);
  assert.ok(Date.now() - started < 2000);
  assert.equal(output.locked, false);
});

test("FFmpeg HLS combines separate selected video and audio playlists", async (t) => {
  const server = await fixtureServer(t), plan = await hlsPlan(server.url);
  const url = new URL("hls/audio.m3u8", server.url).href;
  const text = plan.resources[0].text.replaceAll(".ts", ".ts?track=audio");
  const parsed = parseHls(text, url);
  plan.audio = { url, segments: parsed.segments };
  plan.resources.push({ url, playlist: true, text },
    ...parsed.segments.map((segment) => ({ ...segment, segment: true, type: "segment" })));
  const libav = await engine(), output = await outputFile(t);
  const result = await mergeManifest(libav, plan, output.handle);
  const info = await verify(libav, result, { expectedDuration: 2, expectAudio: true });
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  assert.ok(server.requests.some((request) => request.url.includes("track=audio")));
});

test("FFmpeg jsfetch preserves validated HLS byte ranges", async (t) => {
  const parts = await Promise.all(["segment-0.ts", "segment-1.ts"].map((name) =>
    fsp.readFile(path.join(fixtures, "hls", name))));
  const server = await fixtureServer(t, { "hls/combined.ts": Buffer.concat(parts) });
  const url = new URL("hls/index.m3u8", server.url).href;
  const text = `#EXTM3U\n#EXT-X-VERSION:4\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n#EXT-X-BYTERANGE:${parts[0].length}@0\ncombined.ts\n#EXTINF:1,\n#EXT-X-BYTERANGE:${parts[1].length}@${parts[0].length}\ncombined.ts\n#EXT-X-ENDLIST\n`;
  const parsed = parseHls(text, url);
  const plan = { kind: "hls", url, video: { url, segments: parsed.segments }, audio: null, duration: 2,
    resources: [{ url, playlist: true, text },
      ...parsed.segments.map((segment) => ({ ...segment, segment: true, type: "segment" }))] };
  const libav = await engine(), output = await outputFile(t);
  const result = await mergeManifest(libav, plan, output.handle);
  assert.equal((await verify(libav, result, { expectedDuration: 2 })).hasVideo, true);
  assert.ok(server.requests.every((request) => request.headers.range));
});

test("FFmpeg jsfetch accepts archive segments whose content ranges use original-file offsets", async (t) => {
  const plan = await hlsPlan("https://example.test/");
  const parts = await Promise.all(["segment-0.ts", "segment-1.ts"].map((name) =>
    fsp.readFile(path.join(fixtures, "hls", name))));
  const begin = 2 ** 33;
  for (let index = 0; index < parts.length; index++) {
    const range = `${begin + index * 100000}-${begin + index * 100000 + parts[index].length - 1}`;
    plan.resources[0].text = plan.resources[0].text.replace(`segment-${index}.ts`, `segment-${index}.ts?r_range=${range}`);
    plan.resources[index + 1].url += `?r_range=${range}`;
  }
  const libav = await engine(), output = await outputFile(t);
  const result = await mergeManifest(libav, plan, output.handle, {
    async fetch(url) {
      const index = Number(new URL(url).pathname.match(/segment-(\d+)/)[1]);
      const range = new URL(url).searchParams.get("r_range");
      return new Response(parts[index], { status: 206, headers: {
        "content-range": `bytes ${range}/${begin + 1000000}`,
        "content-length": String(parts[index].length), "accept-ranges": "bytes",
      } });
    },
  });
  assert.equal((await verify(libav, result, { expectedDuration: 2 })).hasVideo, true);
});

test("FFmpeg jsfetch decrypts approved AES-128 HLS segments without changing the encoded tracks", async (t) => {
  const key = Buffer.alloc(16, 3), iv = Buffer.alloc(16, 0);
  key[1] = 0;
  const files = { "hls/key.bin": key };
  for (const name of ["segment-0.ts", "segment-1.ts"]) {
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    const bytes = await fsp.readFile(path.join(fixtures, "hls", name));
    files[`hls/${name}`] = Buffer.concat([cipher.update(bytes), cipher.final()]);
  }
  // Ciphertext can resemble JSON; only decrypted segments can be sniffed as media.
  assert.equal(files["hls/segment-0.ts"][0], "[".charCodeAt(0));
  files["hls/index.m3u8"] = (await fsp.readFile(path.join(fixtures, "hls/index.m3u8"), "utf8"))
    .replace("#EXT-X-MEDIA-SEQUENCE:0",
    '#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000000');
  const server = await fixtureServer(t, files);
  const plan = await prepareManifest({ kind: "hls", url: new URL("hls/index.m3u8", server.url).href },
    async ({ url }) => {
      const response = await fetch(url);
      return { bytes: new Uint8Array(await response.arrayBuffer()), url: response.url };
    });
  const segments = plan.resources.filter((resource) => resource.type === "segment");
  assert.ok(segments.length > 0);
  assert.ok(segments.every((segment) => segment.key.METHOD === "AES-128"));
  assert.equal(plan.resources.filter((resource) => resource.type === "key").length, 1);
  const libav = await engine(), output = await outputFile(t);
  const result = await mergeManifest(libav, plan, output.handle);
  const info = await verify(libav, result, { expectedDuration: 2, expectAudio: true });
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  assert.ok(server.requests.some((request) => request.url === "/hls/key.bin" &&
    request.headers.range === "bytes=0-"));
});

test("manifest FFmpeg rejects an actual AES-128 key resource with an invalid size", async (t) => {
  const plan = await hlsPlan("https://example.test/"), output = await outputFile(t), libav = await engine();
  plan.resources[0].text = plan.resources[0].text.replace("#EXT-X-MEDIA-SEQUENCE:0",
    '#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000000');
  const keyUrl = "https://example.test/hls/key.bin";
  plan.resources.push({ url: keyUrl, type: "key", key: true });
  await assert.rejects(mergeManifest(libav, plan, output.handle, {
    async fetch(url) {
      assert.equal(url, keyUrl);
      return new Response(new Uint8Array(15), { headers: { "content-length": "15" } });
    },
  }), /HLS encryption key has an invalid size/);
  assert.equal(output.locked, false);
  assert.equal(output.closes, 1);
  assert.equal(globalThis.FetchWithRetry, undefined);
});

test("manifest FFmpeg audio extraction copies audio into a video-free output", async (t) => {
  const server = await fixtureServer(t), plan = await hlsPlan(server.url);
  const libav = await engine(), output = await outputFile(t);
  const result = await mergeManifest(libav, plan, output.handle, { audioOnly: true });
  const info = await verify(libav, result, { audioOnly: true, expectedDuration: 2 });
  assert.equal(info.hasAudio, true);
  assert.equal(info.hasVideo, false);
});

test("DASH audio-only preflight omits video before FFmpeg probes and remuxes selected audio", async (t) => {
  const server = await fixtureServer(t), source = await dashPlan(server.url);
  const text = source.resources[0].text;
  const plan = await prepareManifest({ kind: "dash", url: source.url }, async () => ({
    bytes: new TextEncoder().encode(text), file: new Blob([text]), url: source.url,
  }), { audioOnly: true });
  const libav = await engine(), output = await outputFile(t);
  const result = await mergeManifest(libav, plan, output.handle, { audioOnly: true });
  const info = await verify(libav, result, { audioOnly: true, expectedDuration: 2 });
  assert.equal(info.hasAudio, true);
  assert.equal(info.hasVideo, false);
  assert.ok(server.requests.every((request) => /stream1/.test(request.url)));
});

test("manifest FFmpeg refuses truncated segments even when FFmpeg can produce a partial container", async (t) => {
  const plan = await hlsPlan("https://example.test/"), output = await outputFile(t), libav = await engine();
  const bytes = await fsp.readFile(path.join(fixtures, "hls/segment-0.ts"));
  await assert.rejects(mergeManifest(libav, plan, output.handle, {
    async fetch() {
      return new Response(bytes, { headers: { "content-length": String(bytes.length + 1) } });
    },
  }), /truncated/);
  assert.equal(output.locked, false);
  assert.equal(globalThis.FetchWithRetry, undefined);
});

test("manifest FFmpeg refuses a server byte range that differs from the requested range", async (t) => {
  const plan = await hlsPlan("https://example.test/"), output = await outputFile(t), libav = await engine();
  const bytes = await fsp.readFile(path.join(fixtures, "hls/segment-0.ts"));
  await assert.rejects(mergeManifest(libav, plan, output.handle, {
    async fetch() {
      return new Response(bytes, { status: 206, headers: {
        "content-range": `bytes 1-${bytes.length}/${bytes.length + 1}`,
        "content-length": String(bytes.length),
      } });
    },
  }), /different byte range/);
  assert.equal(output.locked, false);
});

test("manifest FFmpeg refuses an error page returned with a successful HTTP status", async (t) => {
  const plan = await hlsPlan("https://example.test/"), output = await outputFile(t), libav = await engine();
  await assert.rejects(mergeManifest(libav, plan, output.handle, {
    async fetch() { return new Response("<html>Access denied</html>"); },
  }), /error page instead of media/);
  assert.equal(output.locked, false);
});

test("manifest FFmpeg rejects resources not approved by the selected manifest plan", async (t) => {
  const plan = await hlsPlan("https://example.test/"), output = await outputFile(t), libav = await engine();
  plan.resources[0].text = plan.resources[0].text.replace("segment-0.ts", "other.ts");
  let fetched = false;
  await assert.rejects(mergeManifest(libav, plan, output.handle, {
    async fetch() { fetched = true; throw new Error("Must not fetch"); },
  }), /unapproved media resource/);
  assert.equal(fetched, false);
  assert.equal(output.locked, false);
});

test("manifest FFmpeg rejects a failed seekable disk write and restores its protocol hooks", async (t) => {
  const server = await fixtureServer(t), plan = await hlsPlan(server.url);
  const libav = await engine(), output = await outputFile(t, { shortWrite: true });
  await assert.rejects(mergeManifest(libav, plan, output.handle), /write temporary media completely/);
  assert.equal(output.closes, 1);
  assert.equal(output.locked, false);
  assert.equal(globalThis.FetchWithRetry, undefined);
});

test("manifest FFmpeg cancellation interrupts an in-flight approved request and closes output", async (t) => {
  const plan = await hlsPlan("https://example.test/"), output = await outputFile(t), libav = await engine();
  const controller = new AbortController();
  await assert.rejects(mergeManifest(libav, plan, output.handle, {
    signal: controller.signal,
    async fetch(url, options) {
      controller.abort(new DOMException("Fixture cancelled", "AbortError"));
      assert.equal(options.signal.aborted, true);
      throw options.signal.reason;
    },
  }), /Fixture cancelled/);
  assert.equal(output.locked, false);
  assert.equal(output.closes, 1);
});

test("manifest FFmpeg recovers a failed range probe and a transient fetch error with a fresh signal", async (t) => {
  const server = await fixtureServer(t), plan = await hlsPlan(server.url);
  const libav = await engine(), output = await outputFile(t);
  let attempts = 0;
  const result = await mergeManifest(libav, plan, output.handle, {
    async fetch(url, options) {
      attempts++;
      assert.equal(options.signal.aborted, false);
      if (attempts <= 2) throw new TypeError("Transient fixture connection error");
      return fetch(url, options);
    },
  });
  assert.ok(attempts >= 4, "Both transient failures are retried before fetching the second segment");
  assert.equal((await verify(libav, result, { expectedDuration: 2 })).hasVideo, true);
  assert.equal(output.locked, false);
});
