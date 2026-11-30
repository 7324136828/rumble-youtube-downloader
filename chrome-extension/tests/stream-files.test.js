import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { loadStreamFiles } from "../lib/stream-loader.js";

const encode = (text) => new TextEncoder().encode(text);
const base = "https://fixture.example/";
const prefixLimit = 512 * 1024;
const playlistLimit = 4 * 1024 * 1024;
const playlist = (...lines) => encode(["#EXTM3U", ...lines].join("\n"));
const mp4 = Uint8Array.of(0, 0, 0, 12, 102, 116, 121, 112, 105, 115, 111, 109);
const fixture = async (path) =>
  new Uint8Array(
    await fs.readFile(new URL(`fixtures/streaming/${path}`, import.meta.url)),
  );

function guardedFile(bytes, { size = bytes.length, whole = false } = {}) {
  const blob = new File([bytes], "fixture.bin");
  const reads = [];
  return {
    size,
    name: blob.name,
    reads,
    slice(start = 0, end = size) {
      reads.push({ start, end });
      assert.ok(end - start <= playlistLimit, "Only bounded slices are read");
      return blob.slice(start, end);
    },
    async arrayBuffer() {
      reads.push("whole");
      assert.ok(whole, "Whole media files must never become ArrayBuffers");
      return blob.arrayBuffer();
    },
  };
}

function resources(values, seen = []) {
  return async (descriptor) => {
    seen.push(descriptor);
    const value = values[descriptor.url];
    assert.ok(value != null, `Fixture exists: ${descriptor.url}`);
    if (value.file) return { ...value, url: value.url || descriptor.url };
    let bytes = typeof value === "string" ? encode(value) : value;
    if (descriptor.range)
      bytes = bytes.subarray(descriptor.range.start, descriptor.range.end + 1);
    const file = guardedFile(bytes);
    return { bytes: bytes.subarray(0, 64), file, url: descriptor.url };
  };
}

function temporaryStore() {
  const concatenated = [],
    written = [],
    removed = [];
  return {
    concatenated,
    written,
    removed,
    async concatenate(parts) {
      assert.ok(parts.every((part) => !(part instanceof Uint8Array)));
      const sources = [...parts];
      concatenated.push(sources);
      const size = sources.reduce((sum, part) => sum + part.size, 0);
      return {
        size,
        name: "assembled.bin",
        slice(start = 0, end = size) {
          assert.ok(end - start <= playlistLimit);
          const slices = [];
          let offset = 0;
          for (const part of sources) {
            if (offset < end && offset + part.size > start)
              slices.push(
                part.slice(
                  Math.max(0, start - offset),
                  Math.min(part.size, end - offset),
                ),
              );
            offset += part.size;
          }
          return new Blob(slices);
        },
        arrayBuffer() {
          assert.fail("The assembled file must never become an ArrayBuffer");
        },
      };
    },
    async writeBytes(bytes) {
      const file = guardedFile(bytes);
      written.push(file);
      return file;
    },
    async remove(file) {
      removed.push(file);
    },
  };
}

const outputBytes = async (file) =>
  new Uint8Array(await file.slice(0, file.size).arrayBuffer());
const combine = (...parts) => new Uint8Array(Buffer.concat(parts));

test("file-backed direct downloads keep files larger than 4 GiB without whole-file reads", async () => {
  const video = guardedFile(mp4, { size: 5 * 2 ** 30 }),
    audio = guardedFile(mp4, { size: 2 ** 32 + 1 }),
    store = temporaryStore(),
    progress = [];
  const loaded = await loadStreamFiles(
    {
      kind: "direct",
      url: base + "movie.mp4",
      audioUrl: base + "audio.m4a",
    },
    resources({
      [base + "movie.mp4"]: { bytes: mp4, file: video },
      [base + "audio.m4a"]: { bytes: mp4, file: audio },
    }),
    { store, onProgress: (value) => progress.push(value) },
  );
  assert.equal(loaded.video, video);
  assert.equal(loaded.audio, audio);
  assert.equal(loaded.demuxer, "mp4");
  assert.deepEqual(video.reads, []);
  assert.deepEqual(audio.reads, []);
  assert.deepEqual(store.concatenated, []);
  assert.deepEqual(store.removed, []);
  assert.deepEqual(progress, [
    { resourcesCompleted: 0, resourcesTotal: null },
    { resourcesCompleted: 0, resourcesTotal: 2 },
    { resourcesCompleted: 1, resourcesTotal: 2 },
    { resourcesCompleted: 2, resourcesTotal: 2 },
  ]);
});

test("file-backed HLS assembles multi-gigabyte segments as files and removes stages after copying", async () => {
  const first = guardedFile(mp4, { size: 5 * 2 ** 30 }),
    second = guardedFile(mp4, { size: 2 ** 32 + 1 }),
    store = temporaryStore();
  const loaded = await loadStreamFiles(
    { kind: "hls", url: base + "index.m3u8" },
    resources({
      [base + "index.m3u8"]: playlist(
        "#EXTINF:1,",
        "first.mp4",
        "#EXTINF:1,",
        "second.mp4",
        "#EXT-X-ENDLIST",
      ),
      [base + "first.mp4"]: { bytes: mp4, file: first },
      [base + "second.mp4"]: { bytes: mp4, file: second },
    }),
    { store },
  );
  assert.equal(loaded.video.size, first.size + second.size);
  assert.equal(loaded.duration, 2);
  assert.deepEqual(store.concatenated, [[first, second]]);
  assert.ok(store.removed.includes(first));
  assert.ok(store.removed.includes(second));
  assert.deepEqual(first.reads, [{ start: 0, end: prefixLimit }]);
  assert.deepEqual(second.reads, []);
});

test("file-backed HLS parses complete bounded manifests and preserves separate-track progress", async () => {
  const init = await fixture("dash/init-stream0.m4s"),
    segment = await fixture("dash/chunk-stream0-00001.m4s"),
    store = temporaryStore(),
    progress = [];
  const loaded = await loadStreamFiles(
    { kind: "hls", url: base + "master.m3u8" },
    resources({
      [base + "master.m3u8"]: playlist(
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",DEFAULT=YES,URI="audio.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=100000,AUDIO="a"',
        "video.m3u8",
      ),
      [base + "video.m3u8"]: playlist(
        '#EXT-X-MAP:URI="init.mp4"',
        "#EXTINF:1,",
        "video.m4s",
        "#EXT-X-ENDLIST",
      ),
      [base + "audio.m3u8"]: playlist(
        '#EXT-X-MAP:URI="init.mp4"',
        "#EXTINF:1,",
        "audio.m4s",
        "#EXT-X-ENDLIST",
      ),
      [base + "init.mp4"]: init,
      [base + "video.m4s"]: segment,
      [base + "audio.m4s"]: segment,
    }),
    { store, onProgress: (value) => progress.push(value) },
  );
  assert.deepEqual(await outputBytes(loaded.video), combine(init, segment));
  assert.deepEqual(await outputBytes(loaded.audio), combine(init, segment));
  assert.equal(store.concatenated.length, 2);
  assert.deepEqual(progress, [
    { resourcesCompleted: 0, resourcesTotal: null },
    { resourcesCompleted: 0, resourcesTotal: null },
    { resourcesCompleted: 1, resourcesTotal: null },
    { resourcesCompleted: 2, resourcesTotal: null },
    { resourcesCompleted: 2, resourcesTotal: 4 },
    { resourcesCompleted: 3, resourcesTotal: 4 },
    { resourcesCompleted: 4, resourcesTotal: 4 },
  ]);
});

test("file-backed DASH retains initialization and segment order for both tracks and audio-only", async () => {
  const names = [
    "index.mpd",
    "init-stream0.m4s",
    "init-stream1.m4s",
    "chunk-stream0-00001.m4s",
    "chunk-stream0-00002.m4s",
    "chunk-stream1-00001.m4s",
    "chunk-stream1-00002.m4s",
  ];
  const values = Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [
        base + "dash/" + name,
        await fixture("dash/" + name),
      ]),
    ),
  );
  for (const audioOnly of [false, true]) {
    const store = temporaryStore(),
      seen = [],
      progress = [];
    const loaded = await loadStreamFiles(
      { kind: "dash", url: base + "dash/index.mpd" },
      resources(values, seen),
      { store, audioOnly, onProgress: (value) => progress.push(value) },
    );
    const track = (index) =>
      combine(
        values[base + `dash/init-stream${index}.m4s`],
        values[base + `dash/chunk-stream${index}-00001.m4s`],
        values[base + `dash/chunk-stream${index}-00002.m4s`],
      );
    assert.deepEqual(await outputBytes(loaded.video), track(audioOnly ? 1 : 0));
    if (audioOnly) {
      assert.equal(loaded.audio, null);
      assert.ok(seen.every((item) => !item.url.includes("stream0")));
    } else assert.deepEqual(await outputBytes(loaded.audio), track(1));
    const total = audioOnly ? 3 : 6;
    assert.deepEqual(progress, [
      { resourcesCompleted: 0, resourcesTotal: null },
      { resourcesCompleted: 0, resourcesTotal: total },
      ...Array.from({ length: total }, (_, index) => ({
        resourcesCompleted: index + 1,
        resourcesTotal: total,
      })),
    ]);
  }
});

test("file-backed AES-128 reads only each encrypted segment, stages plaintext, and shares keys", async () => {
  const key = Uint8Array.from({ length: 16 }, (_, i) => i);
  const imported = await crypto.subtle.importKey("raw", key, "AES-CBC", false, [
    "encrypt",
  ]);
  const segment = await fixture("hls/segment-0.ts"),
    values = {},
    encryptedFiles = [];
  for (const sequence of [257, 258]) {
    const iv = new Uint8Array(16);
    iv[14] = sequence >> 8;
    iv[15] = sequence & 255;
    const bytes = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-CBC", iv }, imported, segment),
    );
    const file = guardedFile(bytes, { whole: true });
    encryptedFiles.push(file);
    values[base + `${sequence}.ts`] = { bytes: bytes.subarray(0, 64), file };
  }
  const keyFile = guardedFile(key);
  values[base + "key.bin"] = { bytes: key, file: keyFile };
  values[base + "index.m3u8"] = playlist(
    "#EXT-X-MEDIA-SEQUENCE:257",
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    "#EXTINF:1,",
    "257.ts",
    "#EXTINF:1,",
    "258.ts",
    "#EXT-X-ENDLIST",
  );
  const store = temporaryStore(),
    seen = [],
    progress = [];
  const loaded = await loadStreamFiles(
    { kind: "hls", url: base + "index.m3u8" },
    resources(values, seen),
    { store, onProgress: (value) => progress.push(value) },
  );
  assert.deepEqual(await outputBytes(loaded.video), combine(segment, segment));
  assert.equal(store.written.length, 2);
  assert.ok(encryptedFiles.every((file) => store.removed.includes(file)));
  assert.ok(
    encryptedFiles.every(
      (file) => file.reads.filter((read) => read === "whole").length === 1,
    ),
  );
  assert.deepEqual(keyFile.reads, [{ start: 0, end: 16 }]);
  assert.ok(store.removed.includes(keyFile));
  assert.equal(seen.filter((item) => item.key === true).length, 1);
  assert.deepEqual(progress.at(-1), { resourcesCompleted: 2, resourcesTotal: 2 });
});

test("file-backed oversized manifests and keys fail before attempting large reads", async () => {
  for (const bytes of [playlist("#EXT-X-ENDLIST"), encode("<MPD/>")]) {
    const file = guardedFile(bytes, { size: playlistLimit + 1 });
    await assert.rejects(
      loadStreamFiles(
        { kind: "hls", url: base + "index" },
        resources({ [base + "index"]: { bytes, file } }),
        { store: temporaryStore() },
      ),
      /Playlist exceeds/,
    );
    assert.deepEqual(file.reads, []);
  }
  const key = guardedFile(new Uint8Array(16), { size: 2 ** 32 });
  await assert.rejects(
    loadStreamFiles(
      { kind: "hls", url: base + "index" },
      resources({
        [base + "index"]: playlist(
          '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
          "#EXTINF:1,",
          "segment.ts",
          "#EXT-X-ENDLIST",
        ),
        [base + "segment.ts"]: mp4,
        [base + "key.bin"]: { bytes: new Uint8Array(16), file: key },
      }),
      { store: temporaryStore() },
    ),
    /Invalid HLS encryption key/,
  );
  assert.deepEqual(key.reads, []);
});

test("file-backed media checks reject errors before counting completed resources", async () => {
  const progress = [],
    store = temporaryStore();
  await assert.rejects(
    loadStreamFiles(
      { kind: "hls", url: base + "index" },
      resources({
        [base + "index"]: playlist("#EXTINF:1,", "bad.ts", "#EXT-X-ENDLIST"),
        [base + "bad.ts"]: "<html>Sign in</html>",
      }),
      { store, onProgress: (value) => progress.push(value) },
    ),
    /segment returned an error/,
  );
  assert.deepEqual(progress.at(-1), { resourcesCompleted: 0, resourcesTotal: 1 });
  assert.deepEqual(store.concatenated, []);
  for (const manifest of [
    playlist("#EXTINF:1,", "live.ts"),
    playlist(
      '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://protected"',
      "#EXT-X-STREAM-INF:BANDWIDTH=1",
      "protected.m3u8",
    ),
    encode('<MPD type="dynamic"><Period/></MPD>'),
    encode(
      '<MPD><Period><AdaptationSet><ContentProtection/></AdaptationSet></Period></MPD>',
    ),
  ]) {
    const seen = [];
    await assert.rejects(
      loadStreamFiles(
        { kind: "hls", url: base + "protected" },
        resources({ [base + "protected"]: manifest }, seen),
        { store: temporaryStore() },
      ),
      /Live|DRM/,
    );
    assert.equal(seen.length, 1);
  }
});

test("file-backed requests require a store and complete staged response files", async () => {
  await assert.rejects(
    loadStreamFiles(
      { kind: "direct", url: base + "movie" },
      async () => ({ bytes: mp4 }),
    ),
    /store is required/,
  );
  await assert.rejects(
    loadStreamFiles(
      { kind: "direct", url: base + "movie" },
      async () => ({ bytes: mp4 }),
      { store: temporaryStore() },
    ),
    /not staged/,
  );
});
