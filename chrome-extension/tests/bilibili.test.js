import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs/promises";
import {
  bilibiliVideoId,
  readBilibiliPlayer,
  makeBilibiliCandidate,
  bilibiliDownloadError,
} from "../lib/bilibili.js";
import { mergeMedia } from "../lib/media-merge.js";
import factory from "../vendor/libav/libav-6.5.7.1-h264-aac-mp3.wasm.mjs";

const pageUrl =
  "https://www.bilibili.com/video/BV1wTpg6ZERF/?trackid=test&spm_id_from=test";
const stream = (name) =>
  `https://upos.example.bilivideo.com/${name}.m4s?deadline=123&token=abc`;
const info = () => ({
  pageUrl,
  videoId: "BV1wTpg6ZERF:1",
  cid: 123,
  title: "Bilibili video",
  duration: 2903,
  video: [
    {
      id: 80,
      codecs: "avc1.640028",
      baseUrl: stream("video"),
      height: 1080,
      width: 1920,
    },
    {
      id: 80,
      codecs: "avc1.640028",
      baseUrl: stream("backup"),
      height: 1080,
      width: 1920,
    },
    {
      id: 64,
      codecs: "avc1.64001f",
      baseUrl: stream("720"),
      height: 720,
      width: 1280,
    },
  ],
  audio: [
    {
      id: 30280,
      codecs: "mp4a.40.2",
      baseUrl: stream("audio"),
      bandwidth: 128000,
    },
  ],
  direct: [],
});

test("Bilibili identity ignores tracking but keeps video parts and rejects lookalikes", () => {
  assert.equal(bilibiliVideoId(pageUrl), "BV1wTpg6ZERF:1");
  assert.equal(bilibiliVideoId(pageUrl + "&p=2"), "BV1wTpg6ZERF:2");
  assert.equal(
    bilibiliVideoId("https://bilibili.com.evil.test/video/BV1wTpg6ZERF/"),
    null,
  );
  assert.equal(bilibiliVideoId("https://www.bilibili.com/"), null);
});

test("Bilibili reader resolves blob players with authenticated API metadata and the selected cid", async () => {
  let requested;
  const context = vm.createContext({
    URL,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    location: { href: pageUrl + "&p=2" },
    window: {
      __INITIAL_STATE__: {
        cid: 123,
        p: 1,
        videoData: {
          bvid: "BV1wTpg6ZERF",
          title: "Title",
          pages: [
            { page: 1, cid: 123 },
            { page: 2, cid: 456 },
          ],
        },
      },
    },
    document: {
      querySelector: () => ({ currentSrc: "blob:example", duration: 70 }),
      title: "Fallback",
    },
    fetch: async (url, options) => {
      requested = { url, options };
      return {
        ok: true,
        json: async () => ({
          code: 0,
          data: {
            timelength: 70000,
            dash: { video: info().video, audio: info().audio },
          },
        }),
      };
    },
  });
  const result = await vm.runInContext(`(${readBilibiliPlayer})()`, context);
  assert.equal(result.videoId, "BV1wTpg6ZERF:2");
  assert.equal(result.cid, 456);
  assert.equal(result.duration, 70);
  assert.equal(new URL(requested.url).searchParams.get("cid"), "456");
  assert.equal(requested.options.credentials, "include");
});

test("stale Bilibili player state cannot produce a new video's card", async () => {
  const context = vm.createContext({
    URL,
    URLSearchParams,
    location: { href: pageUrl },
    window: { __INITIAL_STATE__: { videoData: { bvid: "BVabcdefghij" } } },
  });
  assert.equal(
    await vm.runInContext(`(${readBilibiliPlayer})()`, context),
    null,
  );
});

test("Bilibili backups and repeated scans produce one card with paired quality variants", () => {
  const first = makeBilibiliCandidate(info());
  assert.equal(first.playlist.length, 2);
  assert.equal(first.playlist[0].av.audio.href, stream("audio"));
  assert.equal(
    first.sent_headers.get("Referer"),
    "https://www.bilibili.com/video/BV1wTpg6ZERF/",
  );
  const refreshed = makeBilibiliCandidate(
    { ...info(), pageUrl: pageUrl + "&trackid=changed" },
    first,
  );
  assert.equal(refreshed.hash, first.hash);
  assert.equal(refreshed.playlist.length, 2);
  const failed = makeBilibiliCandidate(
    { ...info(), video: [], audio: [] },
    first,
  );
  assert.equal(failed.playlist.length, 2);
  assert.equal(bilibiliDownloadError(failed), null);
  const unavailable = makeBilibiliCandidate(
    { ...info(), cid: 456, video: [], audio: [] },
    first,
  );
  assert.match(bilibiliDownloadError(unavailable), /rescan/);
});

test("Bilibili rejects unsafe media hosts and incomplete multipart direct responses", () => {
  const bad = info();
  bad.video[0].baseUrl = "https://evil.test/video.mp4";
  bad.video = [bad.video[0]];
  bad.direct = [
    { url: "https://a.bilivideo.com/one.mp4" },
    { url: "https://a.bilivideo.com/two.mp4" },
  ];
  assert.equal(makeBilibiliCandidate(bad).playlist.length, 0);
});

test("the bundled original LibAV engine produces one MP4 with H264 video and AAC audio", async () => {
  const libav = await factory({
    wasmBinary: await fs.readFile(
      new URL(
        "../vendor/libav/libav-6.5.7.1-h264-aac-mp3.wasm.wasm",
        import.meta.url,
      ),
    ),
    print() {},
    printErr() {},
  });
  const video = await fs.readFile(
    new URL("fixtures/video.mp4", import.meta.url),
  );
  const audio = await fs.readFile(
    new URL("fixtures/audio.m4a", import.meta.url),
  );
  const result = await mergeMedia(libav, video, audio);
  assert.ok(result.length > video.length);
  await libav.writeFile("probe.mp4", result);
  const [ctx, streams] = await libav.ff_init_demuxer_file("probe.mp4");
  assert.deepEqual(
    streams.map((s) => s.codec_type),
    [0, 1],
  );
  assert.deepEqual(
    streams.map((s) => s.codec_id),
    [27, 86018],
  );
  await libav.avformat_close_input_js(ctx);
  // Production uses a fresh dedicated worker/engine for each job.
  const audioLibav = await factory({
    wasmBinary: await fs.readFile(
      new URL(
        "../vendor/libav/libav-6.5.7.1-h264-aac-mp3.wasm.wasm",
        import.meta.url,
      ),
    ),
    print() {},
    printErr() {},
  });
  const extracted = await mergeMedia(audioLibav, audio, null, true);
  await audioLibav.writeFile("probe.m4a", extracted);
  const [audioCtx, audioStreams] =
    await audioLibav.ff_init_demuxer_file("probe.m4a");
  assert.deepEqual(
    audioStreams.map((s) => s.codec_type),
    [1],
  );
  await audioLibav.avformat_close_input_js(audioCtx);
});
