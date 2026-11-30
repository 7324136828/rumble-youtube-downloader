/**
 * Manual, offline HLS comparison: node tests/benchmark-hls.mjs [segments] [delayMs]
 * Uses real one-second TS fixtures, disk output, and optional synthetic latency.
 * No site is contacted, and per-segment OPFS staging/extension RPC is excluded.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import factory from "../vendor/libav/libav-6.5.7.1-h264-aac-mp3.wasm.mjs";
import { parseHls } from "../lib/streams.js";
import { mergeManifest } from "../lib/manifest-merge.js";
import { mergeHlsPackets } from "../lib/hls-packets.js";

const runFile = promisify(execFile);
const count = Number(process.argv[2] || 8);
const delay = Number(process.argv[3] || 150);
if (!Number.isInteger(count) || count < 2 || count > 128 || count % 2 ||
    !Number.isFinite(delay) || delay < 0 || delay > 5000)
  throw new Error("Use an even segment count from 2 through 128 and delay from 0 through 5000 ms");

const project = fileURLToPath(new URL("../", import.meta.url));
const temporaryRoot = path.join(project, ".test-tmp");
await fsp.mkdir(temporaryRoot, { recursive: true });
const scratch = await fsp.mkdtemp(path.join(temporaryRoot, "hls-benchmark-"));
const fixturePaths = [0, 1].map((index) => path.join(project,
  "tests", "fixtures", "streaming", "hls", `segment-${index}.ts`));
const inputFiles = await Promise.all(fixturePaths.map((filename) => fs.openAsBlob(filename)));
const wasm = await fsp.readFile(path.join(project,
  "vendor", "libav", "libav-6.5.7.1-h264-aac-mp3.wasm.wasm"));
const base = "https://fixture.invalid/index.m3u8";
const header = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:0\n";
const playlist = (name) => header + Array.from({ length: count }, (_, index) =>
  (index && index % 2 === 0 ? "#EXT-X-DISCONTINUITY\n" : "") +
  `#EXTINF:1,\n${name(index)}\n`).join("") + "#EXT-X-ENDLIST\n";
const text = playlist((index) => `segment-${index}.ts`);
const parsed = parseHls(text, base);
const plan = {
  kind: "hls", url: base, demuxer: "mp4", duration: count,
  video: { url: base, segments: parsed.segments, duration: count }, audio: null,
  resources: [{ url: base, playlist: true, type: "manifest", text },
    ...parsed.segments.map((segment) => ({ ...segment, segment: true, type: "segment" }))],
};

async function outputHandle(filename) {
  await fsp.writeFile(filename, "");
  return {
    async createSyncAccessHandle() {
      const fd = fs.openSync(filename, "r+");
      return {
        truncate(size) { fs.ftruncateSync(fd, size); },
        write(data, { at = 0 } = {}) {
          const bytes = new Uint8Array(data);
          return fs.writeSync(fd, bytes, 0, bytes.byteLength, at);
        },
        close() { fs.closeSync(fd); },
      };
    },
    async getFile() { return fs.openAsBlob(filename); },
  };
}

async function browserEngine(route, responseDelayMs) {
  const initialized = performance.now();
  const libav = await factory({ wasmBinary: wasm, print() {}, printErr() {} });
  const engineInitializationMs = performance.now() - initialized;
  const filename = path.join(scratch, `${route}-${responseDelayMs}.mp4`);
  const output = await outputHandle(filename);
  const starts = [];
  let requests = 0, active = 0, maxConcurrentRequests = 0;
  const started = performance.now();
  const request = async (url) => {
    const sequence = Number(new URL(url).pathname.match(/segment-(\d+)\.ts$/)?.[1]);
    if (!Number.isInteger(sequence)) throw new Error("Unexpected benchmark media request");
    starts.push({ sequence, elapsedMs: Math.round(performance.now() - started) });
    requests++;
    active++;
    maxConcurrentRequests = Math.max(maxConcurrentRequests, active);
    if (responseDelayMs) await new Promise((resolve) => setTimeout(resolve, responseDelayMs));
    active--;
    return inputFiles[sequence % 2];
  };
  let result;
  if (route === "manifest-ffmpeg") {
    result = await mergeManifest(libav, plan, output, {
      async fetch(url) {
        const file = await request(url);
        return new Response(file.stream(), { headers: { "content-length": String(file.size) } });
      },
    });
  } else {
    result = await mergeHlsPackets(libav, plan, output, {
      store: { async writeBytes(bytes) { return new Blob([bytes]); }, async remove() {} },
      async request({ url }) { return { file: await request(url) }; },
    });
  }
  return {
    route, responseDelayMs, elapsedMs: Math.round(performance.now() - started),
    engineInitializationMs: Math.round(engineInitializationMs),
    maxConcurrentRequests, requests, outputBytes: result.size,
    validation: "Bundled LibAV checked duration, video and audio packets",
    requestStarts: starts,
  };
}

async function nativeEngine() {
  try {
    const { stdout: version } = await runFile("ffmpeg", ["-version"]);
    const manifest = path.join(scratch, "native.m3u8");
    const output = path.join(scratch, "native.mp4");
    await fsp.writeFile(manifest,
      playlist((index) => fixturePaths[index % 2].replaceAll("\\", "/")));
    const started = performance.now();
    await runFile("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-y",
      "-analyzeduration", "10M", "-f", "hls", "-i", manifest,
      "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "copy", "-c:a", "copy",
      "-avoid_negative_ts", "make_zero", "-f", "mp4", output]);
    const elapsedMs = Math.round(performance.now() - started);
    const probeStarted = performance.now();
    const { stdout } = await runFile("ffprobe", ["-v", "error", "-show_entries",
      "format=duration,size:stream=codec_type,codec_name", "-of", "json", output]);
    const info = JSON.parse(stdout);
    const duration = Number(info.format.duration);
    if (!info.streams.some((stream) => stream.codec_type === "video") ||
        !info.streams.some((stream) => stream.codec_type === "audio") || duration < count - 0.25)
      throw new Error("Native output is missing required tracks or duration");
    return {
      route: "native-ffmpeg", responseDelayMs: 0, elapsedMs,
      validationMs: Math.round(performance.now() - probeStarted),
      version: version.split(/\r?\n/)[0], outputBytes: Number(info.format.size), duration,
      streams: info.streams, processStartupIncluded: true,
    };
  } catch (error) {
    return { route: "native-ffmpeg", error: error.message };
  }
}

try {
  const results = [];
  results.push(await browserEngine("manifest-ffmpeg", 0));
  results.push(await browserEngine("hls-packets", 0));
  results.push(await nativeEngine());
  if (delay) {
    results.push(await browserEngine("manifest-ffmpeg", delay));
    results.push(await browserEngine("hls-packets", delay));
  }
  process.stdout.write(JSON.stringify({
    node: process.version, platform: process.platform, architecture: process.arch,
    cpu: os.cpus()[0]?.model, segmentCount: count, playlistDurationSeconds: count,
    uniqueFixtureFiles: 2, fixtureBytes: inputFiles.map((file) => file.size),
    scope: "Controlled offline remux benchmark; not a Rumble CDN measurement. Disk output is included; per-segment OPFS staging and extension messages are excluded. Browser timings include output validation and exclude engine initialization. Native remux includes process startup and reports ffprobe validation separately.",
    results,
  }, null, 2) + "\n");
} finally {
  const resolved = path.resolve(scratch);
  if (!resolved.startsWith(path.resolve(temporaryRoot) + path.sep))
    throw new Error("Benchmark scratch directory escaped the project temporary root");
  await fsp.rm(resolved, { recursive: true, force: true });
}
