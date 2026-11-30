import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import factory from "../vendor/libav/libav-6.5.7.1-h264-aac-mp3.wasm.mjs";
import {
  fetchDescription,
  loadStream,
  readResponseBytes,
} from "../lib/stream-loader.js";
import { mergeMedia } from "../lib/media-merge.js";

const encode = (text) => new TextEncoder().encode(text);
const base = "https://fixture.example/";
const playlist = (...lines) => encode(["#EXTM3U", ...lines].join("\n"));
const root = new URL("fixtures/streaming/", import.meta.url);
const fixture = async (path) =>
  new Uint8Array(await fs.readFile(new URL(path, root)));
let wasm;
async function engine() {
  wasm ??= await fs.readFile(
    new URL(
      "../vendor/libav/libav-6.5.7.1-h264-aac-mp3.wasm.wasm",
      import.meta.url,
    ),
  );
  return factory({ wasmBinary: wasm, print() {}, printErr() {} });
}
function requests(resources, seen = []) {
  return async (descriptor) => {
    seen.push(descriptor);
    const value = resources[descriptor.url];
    if (value == null) throw new Error(`Missing fixture ${descriptor.url}`);
    const bytes = typeof value === "string" ? encode(value) : value;
    return {
      bytes: descriptor.range
        ? bytes.subarray(descriptor.range.start, descriptor.range.end + 1)
        : bytes,
      url: descriptor.url,
    };
  };
}
const fileRequest = async ({ url, range }) => {
  assert.ok(url.startsWith(base));
  const bytes = await fixture(url.slice(base.length));
  return {
    bytes: range ? bytes.subarray(range.start, range.end + 1) : bytes,
    url,
  };
};
function concatenate(parts) {
  const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}
function sequenceIv(sequence) {
  const iv = new Uint8Array(16);
  for (let i = 15, value = BigInt(sequence); i >= 0; i--, value >>= 8n)
    iv[i] = Number(value & 255n);
  return iv;
}
async function encrypted(bytes, key, iv) {
  const imported = await crypto.subtle.importKey("raw", key, "AES-CBC", false, [
    "encrypt",
  ]);
  return new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-CBC", iv }, imported, bytes),
  );
}
async function assertTracks(libav, bytes, expected, minVideoPackets = 0) {
  await libav.writeFile("verified.mp4", bytes);
  const [ctx, streams] = await libav.ff_init_demuxer_file("verified.mp4");
  const packet = await libav.av_packet_alloc();
  try {
    assert.deepEqual(
      streams.map((s) => s.codec_type),
      expected,
    );
    const [, packets] = await libav.ff_read_frame_multi(ctx, packet);
    for (const stream of streams)
      assert.ok(
        packets[stream.index]?.length > 0,
        `Track ${stream.index} has playable packets`,
      );
    if (minVideoPackets)
      assert.ok(
        packets[streams.find((s) => s.codec_type === 0).index].length >=
          minVideoPackets,
      );
  } finally {
    await libav.av_packet_free_js(packet);
    await libav.avformat_close_input_js(ctx);
  }
}

test("bounded response reads reject HTTP errors, empty responses and oversized playlists", async () => {
  await assert.rejects(
    readResponseBytes(new Response("Forbidden", { status: 403 })),
    /403/,
  );
  await assert.rejects(
    readResponseBytes(new Response(null, { status: 204 })),
    /empty response/,
  );
  await assert.rejects(
    readResponseBytes(new Response(encode("12345")), 4),
    /supported size/,
  );
  assert.deepEqual(
    await readResponseBytes(new Response(encode("12345")), 4, true),
    encode("1234"),
  );
});

test("description probing refetches opaque manifest endpoints in full and uses redirected base URLs", async () => {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    const response = new Response(
      playlist("#EXTINF:1,", "part.ts?token=actual", "#EXT-X-ENDLIST"),
    );
    Object.defineProperty(response, "url", {
      value: "https://redirect.example/media/index",
    });
    return response;
  };
  const parsed = await fetchDescription(
    "https://origin.example/play?id=42",
    fetcher,
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.headers.Range, "bytes=0-4095");
  assert.deepEqual(calls[1].options.headers, {});
  assert.equal(calls[1].url, "https://redirect.example/media/index");
  assert.equal(calls[0].options.credentials, "include");
  assert.equal(
    parsed.segments[0].url,
    "https://redirect.example/media/part.ts?token=actual",
  );
});

test("description probing separates progressive MP4 from errors and known manifest downloads", async () => {
  const mp4 = await fs.readFile(new URL("fixtures/video.mp4", import.meta.url));
  assert.equal(
    await fetchDescription(
      "https://cdn.test/movie.mp4",
      async () => new Response(mp4),
    ),
    null,
  );
  await assert.rejects(
    fetchDescription(
      "https://cdn.test/movie.mp4",
      async () => new Response("<html>Sign in</html>"),
    ),
    /web page/,
  );
  let headers;
  const parsed = await fetchDescription(
    "https://cdn.test/master.m3u8",
    async (url, options) => {
      headers = options.headers;
      return new Response(playlist("#EXTINF:1,", "part.ts", "#EXT-X-ENDLIST"));
    },
  );
  assert.deepEqual(headers, {});
  assert.equal(parsed.segments.length, 1);
});

test("live and DRM manifests fail before requesting media or protected keys", async () => {
  for (const manifest of [
    playlist("#EXTINF:1,", "part.ts"),
    playlist(
      '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,KEYFORMAT="com.apple.streamingkeydelivery",URI="skd://protected"',
      "#EXT-X-STREAM-INF:BANDWIDTH=1",
      "variant.m3u8",
    ),
    encode('<MPD type="dynamic"><Period/></MPD>'),
    encode(
      '<MPD><Period><AdaptationSet><ContentProtection schemeIdUri="protected"/></AdaptationSet></Period></MPD>',
    ),
  ]) {
    const seen = [];
    await assert.rejects(
      loadStream(
        { kind: "hls", url: base + "index" },
        requests({ [base + "index"]: manifest }, seen),
      ),
      /DRM|Live/,
    );
    assert.equal(seen.length, 1);
  }
});

test("HLS refresh matches the selected quality across CDN signature rotation", async () => {
  const seen = [];
  const part = await fixture("hls/segment-0.ts");
  const master = "https://cdn.bilivideo.com/master.m3u8";
  const request = requests(
    {
      [master]: playlist(
        "#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360",
        "360.m3u8?token=fresh",
        "#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=1280x720",
        "720.m3u8?token=fresh",
      ),
      "https://cdn.bilivideo.com/720.m3u8?token=fresh": playlist(
        "#EXTINF:1,",
        "part.ts?token=fresh",
        "#EXT-X-ENDLIST",
      ),
      "https://cdn.bilivideo.com/part.ts?token=fresh": part,
    },
    seen,
  );
  const loaded = await loadStream(
    {
      kind: "hls",
      url: master,
      variantUrl: "https://cdn.bilivideo.com/720.m3u8?token=old",
    },
    request,
  );
  assert.deepEqual(loaded.video, part);
  assert.equal(seen[1].url, "https://cdn.bilivideo.com/720.m3u8?token=fresh");
  await assert.rejects(
    loadStream(
      {
        kind: "hls",
        url: master,
        variantUrl: "https://cdn.bilivideo.com/missing.m3u8",
      },
      request,
    ),
    /no longer available/,
  );
});

test("recursive playlists and disappeared DASH representations report actionable failures", async () => {
  const url = base + "cycle.m3u8";
  await assert.rejects(
    loadStream(
      { kind: "hls", url },
      requests({ [url]: playlist("#EXT-X-STREAM-INF:BANDWIDTH=1", url) }),
    ),
    /recursion/,
  );
  await assert.rejects(
    loadStream(
      { kind: "dash", url: base + "dash/index.mpd", representationId: "gone" },
      fileRequest,
    ),
    /no longer available/,
  );
});

test("opaque direct URLs are sniffed as playlists and never saved as raw manifest text", async () => {
  const part = await fixture("hls/segment-0.ts");
  const loaded = await loadStream(
    { kind: "direct", url: base + "play.mp4" },
    requests({
      [base + "play.mp4"]: playlist("#EXTINF:1,", "part.ts", "#EXT-X-ENDLIST"),
      [base + "part.ts"]: part,
    }),
  );
  assert.deepEqual(loaded.video, part);
  assert.equal(loaded.duration, 1);
});

test("HLS progress counts video and audio media while the unresolved audio total stays unknown", async () => {
  const progress = [],
    seen = [],
    init = await fixture("dash/init-stream0.m4s"),
    part = await fixture("dash/chunk-stream0-00001.m4s");
  await loadStream(
    { kind: "hls", url: base + "master.m3u8" },
    requests(
      {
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
        [base + "video.m4s"]: part,
        [base + "audio.m4s"]: part,
      },
      seen,
    ),
    { onProgress: (value) => progress.push(value) },
  );
  assert.deepEqual(progress, [
    { resourcesCompleted: 0, resourcesTotal: null },
    { resourcesCompleted: 0, resourcesTotal: null },
    { resourcesCompleted: 1, resourcesTotal: null },
    { resourcesCompleted: 2, resourcesTotal: null },
    { resourcesCompleted: 2, resourcesTotal: 4 },
    { resourcesCompleted: 3, resourcesTotal: 4 },
    { resourcesCompleted: 4, resourcesTotal: 4 },
  ]);
  assert.equal(seen.filter((request) => request.segment).length, 4);
});

test("DASH progress plans both tracks together and audio-only counts only its selected track", async () => {
  for (const audioOnly of [false, true]) {
    const progress = [];
    await loadStream(
      { kind: "dash", url: base + "dash/index.mpd" },
      fileRequest,
      { audioOnly, onProgress: (value) => progress.push(value) },
    );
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

test("direct progress counts the validated initial video and optional audio resource", async () => {
  const bytes = await fs.readFile(new URL("fixtures/video.mp4", import.meta.url));
  for (const withAudio of [false, true]) {
    const progress = [];
    await loadStream(
      {
        kind: "direct",
        url: base + "video.mp4",
        ...(withAudio ? { audioUrl: base + "audio.m4a" } : {}),
      },
      requests({
        [base + "video.mp4"]: bytes,
        [base + "audio.m4a"]: bytes,
      }),
      { onProgress: (value) => progress.push(value) },
    );
    const total = withAudio ? 2 : 1;
    assert.deepEqual(progress, [
      { resourcesCompleted: 0, resourcesTotal: null },
      { resourcesCompleted: 0, resourcesTotal: total },
      ...Array.from({ length: total }, (_, index) => ({
        resourcesCompleted: index + 1,
        resourcesTotal: total,
      })),
    ]);
  }
  const progress = [];
  await assert.rejects(
    loadStream(
      {
        kind: "direct",
        url: base + "video.mp4",
        audioUrl: base + "bad.m4a",
      },
      requests({
        [base + "video.mp4"]: bytes,
        [base + "bad.m4a"]: "<html>Expired</html>",
      }),
      { onProgress: (value) => progress.push(value) },
    ),
    /audio URL/,
  );
  assert.deepEqual(progress.at(-1), {
    resourcesCompleted: 1,
    resourcesTotal: 2,
  });
});

test("bad responses in HLS segments, DASH initialization or direct audio stop the job", async () => {
  const mp4 = await fs.readFile(new URL("fixtures/video.mp4", import.meta.url));
  for (const body of [
    encode("<html>Expired</html>"),
    playlist("#EXTINF:1,", "one.ts"),
    encode("<MPD/>"),
  ]) {
    await assert.rejects(
      loadStream(
        { kind: "hls", url: base + "index.m3u8" },
        requests({
          [base + "index.m3u8"]: playlist(
            "#EXTINF:1,",
            "part.ts",
            "#EXT-X-ENDLIST",
          ),
          [base + "part.ts"]: body,
        }),
      ),
      /segment.*error|segment.*playlist/,
    );
    await assert.rejects(
      loadStream(
        { kind: "dash", url: base + "index.mpd" },
        requests({
          [base + "index.mpd"]:
            '<MPD mediaPresentationDuration="PT1S"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v"><SegmentTemplate duration="1" media="part.m4s" initialization="init.mp4"/></Representation></AdaptationSet></Period></MPD>',
          [base + "init.mp4"]: body,
        }),
      ),
      /DASH media segment is invalid/,
    );
    await assert.rejects(
      loadStream(
        {
          kind: "direct",
          url: base + "video.mp4",
          audioUrl: base + "audio.m4a",
        },
        requests({
          [base + "video.mp4"]: mp4,
          [base + "audio.m4a"]: body,
        }),
      ),
      /audio URL/,
    );
  }
  await assert.rejects(
    loadStream(
      { kind: "direct", url: base + "bad.mp4" },
      requests({ [base + "bad.mp4"]: "random error text" }),
    ),
    /invalid or unsupported media/,
  );
});

test("identity AES-128 HLS decrypts each sequence IV and fetches a shared key only once", async () => {
  const key = Uint8Array.from({ length: 16 }, (_, i) => i);
  const first = await fixture("hls/segment-0.ts"),
    second = await fixture("hls/segment-1.ts");
  const seen = [],
    progress = [];
  const loaded = await loadStream(
    { kind: "hls", url: base + "encrypted.m3u8" },
    requests(
      {
        [base + "encrypted.m3u8"]: playlist(
          "#EXT-X-MEDIA-SEQUENCE:257",
          '#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="identity",URI="key.bin"',
          "#EXTINF:1,",
          "one.ts",
          "#EXTINF:1,",
          "two.ts",
          "#EXT-X-ENDLIST",
        ),
        [base + "one.ts"]: await encrypted(first, key, sequenceIv(257)),
        [base + "two.ts"]: await encrypted(second, key, sequenceIv(258)),
        [base + "key.bin"]: key,
      },
      seen,
    ),
    { onProgress: (value) => progress.push(value) },
  );
  assert.deepEqual(loaded.video, concatenate([first, second]));
  assert.equal(seen.filter((r) => r.key === true).length, 1);
  assert.deepEqual(progress, [
    { resourcesCompleted: 0, resourcesTotal: null },
    { resourcesCompleted: 0, resourcesTotal: 2 },
    { resourcesCompleted: 1, resourcesTotal: 2 },
    { resourcesCompleted: 2, resourcesTotal: 2 },
  ]);
  const libav = await engine();
  await assertTracks(
    libav,
    await mergeMedia(libav, loaded.video, loaded.audio),
    [0, 1],
    20,
  );
});

test("AES-128 initialization maps are decrypted with their explicit IV", async () => {
  const key = Uint8Array.from({ length: 16 }, (_, i) => 15 - i),
    iv = sequenceIv(1);
  const init = await fixture("dash/init-stream0.m4s"),
    part = await fixture("dash/chunk-stream0-00001.m4s");
  const loaded = await loadStream(
    { kind: "hls", url: base + "encrypted.m3u8" },
    requests({
      [base + "encrypted.m3u8"]: playlist(
        '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x1',
        '#EXT-X-MAP:URI="init.mp4"',
        "#EXTINF:1,",
        "one.m4s",
        "#EXT-X-ENDLIST",
      ),
      [base + "init.mp4"]: await encrypted(init, key, iv),
      [base + "one.m4s"]: await encrypted(part, key, iv),
      [base + "key.bin"]: key,
    }),
  );
  assert.deepEqual(loaded.video, concatenate([init, part]));
  const libav = await engine();
  await assertTracks(
    libav,
    await mergeMedia(libav, loaded.video, null),
    [0],
    10,
  );
});

test("invalid AES keys fail instead of creating an encrypted output file", async () => {
  await assert.rejects(
    loadStream(
      { kind: "hls", url: base + "encrypted.m3u8" },
      requests({
        [base + "encrypted.m3u8"]: playlist(
          '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
          "#EXTINF:1,",
          "one.ts",
          "#EXT-X-ENDLIST",
        ),
        [base + "one.ts"]: await fixture("hls/segment-0.ts"),
        [base + "key.bin"]: encode("not a 16 byte key"),
      }),
    ),
    /Invalid HLS encryption key/,
  );
});

test("real finite MPEG-TS HLS segments become a playable MP4 with video and audio", async () => {
  const loaded = await loadStream(
    { kind: "hls", url: base + "hls/index.m3u8" },
    fileRequest,
  );
  assert.equal(loaded.duration, 2);
  const libav = await engine();
  const phases = [];
  const merged = await mergeMedia(libav, loaded.video, loaded.audio, false, {
    demuxer: loaded.demuxer,
    expectedDuration: loaded.duration,
    onProgress: (phase) => phases.push(phase),
  });
  await assertTracks(libav, merged, [0, 1], 20);
  assert.deepEqual(phases, ["processing", "validating"]);
});

test("real separate fMP4 HLS video/audio are combined and audio-only skips video requests", async () => {
  const seen = [];
  const resources = {
    [base + "master.m3u8"]: playlist(
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",DEFAULT=YES,URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=100000,AUDIO="a"',
      "video.m3u8",
    ),
    [base + "video.m3u8"]: playlist(
      '#EXT-X-MAP:URI="dash/init-stream0.m4s"',
      "#EXTINF:1,",
      "dash/chunk-stream0-00001.m4s",
      "#EXTINF:1,",
      "dash/chunk-stream0-00002.m4s",
      "#EXT-X-ENDLIST",
    ),
    [base + "audio.m3u8"]: playlist(
      '#EXT-X-MAP:URI="dash/init-stream1.m4s"',
      "#EXTINF:1,",
      "dash/chunk-stream1-00001.m4s",
      "#EXTINF:1,",
      "dash/chunk-stream1-00002.m4s",
      "#EXT-X-ENDLIST",
    ),
  };
  for (const file of [
    "init-stream0.m4s",
    "init-stream1.m4s",
    "chunk-stream0-00001.m4s",
    "chunk-stream0-00002.m4s",
    "chunk-stream1-00001.m4s",
    "chunk-stream1-00002.m4s",
  ])
    resources[base + "dash/" + file] = await fixture("dash/" + file);
  const loaded = await loadStream(
    { kind: "hls", url: base + "master.m3u8" },
    requests(resources, seen),
  );
  assert.ok(loaded.video.length && loaded.audio.length);
  const libav = await engine();
  await assertTracks(
    libav,
    await mergeMedia(libav, loaded.video, loaded.audio, false, {
      expectedDuration: loaded.duration,
    }),
    [0, 1],
    20,
  );
  seen.length = 0;
  const progress = [];
  const audio = await loadStream(
    { kind: "hls", url: base + "master.m3u8" },
    requests(resources, seen),
    { audioOnly: true, onProgress: (value) => progress.push(value) },
  );
  assert.deepEqual(progress, [
    { resourcesCompleted: 0, resourcesTotal: null },
    { resourcesCompleted: 0, resourcesTotal: 3 },
    { resourcesCompleted: 1, resourcesTotal: 3 },
    { resourcesCompleted: 2, resourcesTotal: 3 },
    { resourcesCompleted: 3, resourcesTotal: 3 },
  ]);
  assert.equal(audio.audio, null);
  assert.ok(
    seen.every(
      (r) => !r.url.includes("video.m3u8") && !r.url.includes("stream0"),
    ),
  );
  const audioLibav = await engine();
  await assertTracks(
    audioLibav,
    await mergeMedia(audioLibav, audio.video, null, true, {
      expectedDuration: audio.duration,
    }),
    [1],
  );
});

test("HLS byte-range playlists assemble real fMP4 initialization and fragments exactly", async () => {
  const init = await fixture("dash/init-stream0.m4s"),
    first = await fixture("dash/chunk-stream0-00001.m4s"),
    second = await fixture("dash/chunk-stream0-00002.m4s");
  const file = concatenate([init, first, second]),
    seen = [];
  const loaded = await loadStream(
    { kind: "hls", url: base + "range.m3u8" },
    requests(
      {
        [base + "range.m3u8"]: playlist(
          `#EXT-X-MAP:URI="one.mp4",BYTERANGE="${init.length}@0"`,
          "#EXTINF:1,",
          `#EXT-X-BYTERANGE:${first.length}@${init.length}`,
          "one.mp4",
          "#EXTINF:1,",
          `#EXT-X-BYTERANGE:${second.length}`,
          "one.mp4",
          "#EXT-X-ENDLIST",
        ),
        [base + "one.mp4"]: file,
      },
      seen,
    ),
  );
  assert.deepEqual(loaded.video, file);
  assert.deepEqual(
    seen.filter((r) => r.segment).map((r) => r.range),
    [
      { start: 0, end: init.length - 1 },
      { start: init.length, end: init.length + first.length - 1 },
      { start: init.length + first.length, end: file.length - 1 },
    ],
  );
  const libav = await engine();
  await assertTracks(
    libav,
    await mergeMedia(libav, loaded.video, null),
    [0],
    20,
  );
});

test("real DASH SegmentTemplate/Timeline produces a playable combined MP4 and M4A", async () => {
  const loaded = await loadStream(
    { kind: "dash", url: base + "dash/index.mpd", representationId: "0" },
    fileRequest,
  );
  assert.equal(loaded.duration, 2);
  const libav = await engine();
  await assertTracks(
    libav,
    await mergeMedia(libav, loaded.video, loaded.audio, false, {
      expectedDuration: loaded.duration,
    }),
    [0, 1],
    20,
  );
  const audio = await loadStream(
    { kind: "dash", url: base + "dash/index.mpd" },
    fileRequest,
    { audioOnly: true },
  );
  assert.equal(audio.audio, null);
  const audioLibav = await engine();
  await assertTracks(
    audioLibav,
    await mergeMedia(audioLibav, audio.video, null, true, {
      expectedDuration: audio.duration,
    }),
    [1],
  );
});

test("real DASH SegmentList ranges and indexed SegmentBase files retain playable packets", async () => {
  const init = await fixture("dash/init-stream0.m4s"),
    first = await fixture("dash/chunk-stream0-00001.m4s"),
    second = await fixture("dash/chunk-stream0-00002.m4s");
  const file = concatenate([init, first, second]);
  for (const address of [
    `<SegmentList><Initialization sourceURL="one.mp4" range="0-${init.length - 1}"/><SegmentURL media="one.mp4" mediaRange="${init.length}-${init.length + first.length - 1}"/><SegmentURL media="one.mp4" mediaRange="${init.length + first.length}-${file.length - 1}"/></SegmentList>`,
    '<BaseURL>one.mp4</BaseURL><SegmentBase indexRange="0-100"><Initialization range="0-99"/></SegmentBase>',
  ]) {
    const loaded = await loadStream(
      { kind: "dash", url: base + "index.mpd" },
      requests({
        [base + "index.mpd"]:
          `<MPD mediaPresentationDuration="PT2S"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v">${address}</Representation></AdaptationSet></Period></MPD>`,
        [base + "one.mp4"]: file,
      }),
    );
    assert.deepEqual(loaded.video, file);
    const libav = await engine();
    await assertTracks(
      libav,
      await mergeMedia(libav, loaded.video, null),
      [0],
      20,
    );
  }
});

test("bundled LibAV rejects web pages, manifests, missing packets and incomplete MP4 files", async () => {
  const exitCode = process.exitCode;
  try {
    for (const bytes of [
      encode("<html>Login required</html>"),
      playlist("#EXTINF:1,", "one.ts"),
      encode("<MPD/>"),
      encode("unknown data"),
      await fixture("dash/init-stream0.m4s"),
      (
        await fs.readFile(new URL("fixtures/video.mp4", import.meta.url))
      ).subarray(0, 32),
    ]) {
      const libav = await engine();
      await assert.rejects(mergeMedia(libav, bytes, null));
    }
  } finally {
    // The bundled Emscripten CLI sets Node's exitCode on expected ffmpeg errors.
    process.exitCode = exitCode;
  }
});

test("a playable but incomplete assembled stream is rejected against the playlist duration", async () => {
  const libav = await engine();
  await assert.rejects(
    mergeMedia(libav, await fixture("hls/segment-0.ts"), null, false, {
      expectedDuration: 2,
    }),
    /shorter than the playlist|incomplete/,
  );
});

test("complete video cannot conceal a truncated separately downloaded audio track", async () => {
  const video = concatenate(
    await Promise.all(
      [
        "init-stream0.m4s",
        "chunk-stream0-00001.m4s",
        "chunk-stream0-00002.m4s",
      ].map((name) => fixture("dash/" + name)),
    ),
  );
  const shortAudio = concatenate(
    await Promise.all(
      ["init-stream1.m4s", "chunk-stream1-00001.m4s"].map((name) =>
        fixture("dash/" + name),
      ),
    ),
  );
  const libav = await engine();
  await assert.rejects(
    mergeMedia(libav, video, shortAudio, false, { expectedDuration: 2 }),
    /shorter than|incomplete|audio/,
  );
});
