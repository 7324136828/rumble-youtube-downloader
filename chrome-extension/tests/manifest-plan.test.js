import test from "node:test";
import assert from "node:assert/strict";
import { prepareManifest, selectDashManifest } from "../lib/manifest-plan.js";
import { parseHls, parseXml } from "../lib/streams.js";

const base = "https://media.example/video/";
const hls = (...lines) => ["#EXTM3U", ...lines].join("\n");
const finished = (name = "part.ts") => hls("#EXTINF:2,", name, "#EXT-X-ENDLIST");
function requester(entries) {
  const requests = [];
  const request = async (descriptor) => {
    requests.push(descriptor);
    const entry = entries[descriptor.url];
    assert.ok(entry != null, `Unexpected request: ${descriptor.url}`);
    const text = typeof entry === "string" ? entry : entry.text;
    const file = new Blob([text]);
    return { file, bytes: new Uint8Array(await file.slice(0, 4096).arrayBuffer()), url: entry.url || descriptor.url };
  };
  return { request, requests };
}

test("ordinary HLS preflight plans bounded parallel segments without inheriting playlist parameters", async () => {
  const url = `${base}index.m3u8?token=playlist`;
  const text = finished("part.ts?token=segment");
  const { request, requests } = requester({ [url]: text });
  const plan = await prepareManifest({ kind: "hls", url }, request);
  assert.equal(plan.route, "hls-packets");
  assert.equal(plan.kind, "hls");
  assert.equal(plan.video.url, url);
  assert.equal(plan.duration, 2);
  assert.equal(plan.demuxer, "mp4");
  assert.equal(plan.audio, null);
  assert.equal(plan.resources.find((item) => item.type === "manifest").text, text);
  assert.equal(plan.video.segments[0].url, `${base}part.ts?token=segment`);
  assert.deepEqual(requests, [{ url, playlist: true }]);
});

test("selected signed HLS quality uses the current signature and its selected audio group", async () => {
  const master = "https://cdn.rumble.com/video/master.m3u8?token=current";
  const low = "https://cdn.rumble.com/video/360.m3u8?token=fresh";
  const high = "https://cdn.rumble.com/video/1080.m3u8?token=fresh";
  const audio = "https://cdn.rumble.com/video/audio.m3u8?token=fresh";
  const { request, requests } = requester({
    [master]: hls(
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="main",DEFAULT=YES,URI="audio.m3u8?token=fresh"',
      '#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=640x360',
      "360.m3u8?token=fresh",
      '#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1920x1080,AUDIO="main"',
      "1080.m3u8?token=fresh",
    ),
    [high]: finished("video.ts"),
    [audio]: finished("audio.aac"),
  });
  const plan = await prepareManifest({ kind: "hls", url: master, variantUrl: high.replace("fresh", "expired") }, request);
  assert.equal(plan.url, high);
  assert.equal(plan.audio.url, audio);
  assert.deepEqual(requests.map((item) => item.url), [master, high, audio]);
  assert.ok(!requests.some((item) => item.url === low));
  assert.deepEqual(plan.resources.filter((item) => item.type === "segment").map((item) => item.url), [
    "https://cdn.rumble.com/video/video.ts",
    "https://cdn.rumble.com/video/audio.aac",
  ]);
});

test("opted-in query carry applies to variants, media, maps and keys without overwriting child signatures", async () => {
  const master = `${base}master.m3u8?token=parent&expires=42`;
  const selected = `${base}video.m3u8?token=child&expires=42`;
  const { request } = requester({
    [master]: hls("#EXT-X-STREAM-INF:BANDWIDTH=100", "video.m3u8?token=child"),
    [selected]: hls(
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x01',
      '#EXT-X-MAP:URI="init.mp4?token=init",BYTERANGE="10@0"',
      "#EXTINF:2,",
      "part.m4s",
      "#EXT-X-ENDLIST",
    ),
  });
  const plan = await prepareManifest({ kind: "hls", url: master, carry_get_params: true }, request);
  assert.equal(plan.route, "hls-packets");
  assert.equal(plan.video.segments[0].url, `${base}part.m4s?token=child&expires=42`);
  assert.equal(plan.video.segments[0].key.url, `${base}key.bin?token=child&expires=42`);
  assert.equal(plan.video.segments[0].key.IV, "0x01");
  assert.equal(plan.video.segments[0].init.url, `${base}init.mp4?token=init&expires=42`);
  assert.deepEqual(plan.video.segments[0].init.range, { start: 0, end: 9 });
  assert.equal(plan.resources.filter((item) => item.type === "key").length, 1);
});

test("Rumble archive selectors are never copied onto other archive objects", async () => {
  const url = "https://1a-1791.com/archive/master?r_file=master.m3u8&r_type=application%2Fx-mpegURL&r_range=0-300";
  const part = "https://1a-1791.com/archive/segment?r_file=chunk.ts&r_type=video%2Fmp2t&r_range=301-700";
  const { request } = requester({ [url]: finished(part) });
  const ordinary = await prepareManifest({ kind: "hls", url }, request);
  assert.equal(ordinary.video.segments[0].url, part);
  assert.equal(ordinary.route, "hls-packets");
  const carried = await prepareManifest({ kind: "hls", url }, request, { carryGetParams: true });
  assert.equal(carried.video.segments[0].url, part);
  const parsed = parseHls(finished("chunk.ts"), url, { carryGetParams: true });
  assert.equal(parsed.segments[0].url, "https://1a-1791.com/archive/chunk.ts");
});

test("query carry resolves previously selected bare quality and audio URLs against the signed master", async () => {
  const master = `${base}master.m3u8?token=parent`;
  const selected = `${base}video.m3u8?token=parent`;
  const audio = `${base}audio.m3u8?token=parent`;
  const { request } = requester({
    [master]: hls('#EXT-X-STREAM-INF:BANDWIDTH=100', "video.m3u8"),
    [selected]: finished("part.ts"),
    [audio]: finished("audio.aac"),
  });
  const plan = await prepareManifest({
    kind: "hls", url: master, variantUrl: `${base}video.m3u8`, audioUrl: "audio.m3u8", carryGetParams: true,
  }, request);
  assert.equal(plan.url, selected);
  assert.equal(plan.audio.url, audio);
});

test("HLS plans preserve per-segment maps, byte ranges, sequence and discontinuities", async () => {
  const url = `${base}index.m3u8`;
  const text = hls(
    "#EXT-X-MEDIA-SEQUENCE:257",
    "#EXT-X-DISCONTINUITY-SEQUENCE:12",
    '#EXT-X-MAP:URI="old.mp4",BYTERANGE="10@0"',
    "#EXTINF:1.5,",
    "#EXT-X-BYTERANGE:20@10",
    "old.mp4",
    "#EXT-X-DISCONTINUITY",
    '#EXT-X-MAP:URI="new.mp4",BYTERANGE="12@0"',
    "#EXTINF:2.5,",
    "#EXT-X-BYTERANGE:30@12",
    "new.mp4",
    "#EXT-X-ENDLIST",
  );
  assert.throws(() => parseHls(text, url), /Changing initialization/);
  const { request } = requester({ [url]: text });
  const plan = await prepareManifest({ kind: "hls", url }, request);
  assert.deepEqual(plan.video.segments.map((item) => ({
    sequence: item.sequence,
    duration: item.duration,
    init: item.init.url,
    discontinuity: item.discontinuity,
    discontinuitySequence: item.discontinuitySequence,
    range: item.range,
  })), [
    { sequence: 257, duration: 1.5, init: `${base}old.mp4`, discontinuity: false, discontinuitySequence: 12, range: { start: 10, end: 29 } },
    { sequence: 258, duration: 2.5, init: `${base}new.mp4`, discontinuity: true, discontinuitySequence: 13, range: { start: 12, end: 41 } },
  ]);
  assert.equal(plan.video.init.url, `${base}old.mp4`);
  assert.equal(plan.duration, 4);
  assert.equal(plan.resources.filter((item) => item.segment).length, 4);
});

test("audio-only HLS preflight skips video segments and plans the separate audio playlist", async () => {
  const master = `${base}master.m3u8`;
  const audio = `${base}audio.m3u8`;
  const { request, requests } = requester({
    [master]: hls(
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",DEFAULT=YES,URI="audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=100,AUDIO="audio"',
      "video.m3u8",
    ),
    [audio]: finished("audio.aac"),
  });
  const plan = await prepareManifest({ kind: "hls", url: master }, request, { audioOnly: true });
  assert.equal(plan.url, audio);
  assert.equal(plan.video.segments[0].url, `${base}audio.aac`);
  assert.equal(plan.audio, null);
  assert.deepEqual(requests.map((item) => item.url), [master, audio]);
});

test("HLS preflight rejects live media, DRM and a missing selected quality before any segments", async () => {
  const url = `${base}index.m3u8`;
  for (const [text, pattern] of [
    [hls("#EXTINF:2,", "part.ts"), /Live recording/],
    [hls('#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://license"', "#EXT-X-STREAM-INF:BANDWIDTH=1", "video.m3u8"), /DRM-protected HLS/],
    [hls("#EXT-X-STREAM-INF:BANDWIDTH=1", "video.m3u8"), /Selected HLS quality/],
  ]) {
    const { request, requests } = requester({ [url]: text });
    await assert.rejects(prepareManifest({ kind: "hls", url, variantUrl: `${base}missing.m3u8` }, request), pattern);
    assert.equal(requests.length, 1);
  }
});

test("manifest snapshots use redirect bases and reject recursive playlists", async () => {
  const original = `${base}redirect`;
  const final = "https://cdn.example/recording/index.m3u8";
  const { request } = requester({ [original]: { text: finished("part.ts"), url: final } });
  const plan = await prepareManifest({ kind: "hls", url: original }, request);
  assert.equal(plan.url, final);
  assert.equal(plan.video.segments[0].url, "https://cdn.example/recording/part.ts");
  assert.deepEqual(plan.resources.filter((item) => item.playlist).map((item) => item.url), [original, final]);
  const recursive = requester({ [original]: hls("#EXT-X-STREAM-INF:BANDWIDTH=1", original) });
  await assert.rejects(prepareManifest({ kind: "hls", url: original }, recursive.request), /recursion/);
});

const dash = `<MPD mediaPresentationDuration="PT4S"><Period>
  <AdaptationSet mimeType="video/mp4"><SegmentTemplate media="$RepresentationID$-$Number$.m4s" initialization="$RepresentationID$-init.mp4" duration="2"/>
    <Representation id="low" height="360" bandwidth="100"/><Representation id="high" height="1080" bandwidth="1000"/>
  </AdaptationSet>
  <AdaptationSet mimeType="audio/mp4"><SegmentTemplate media="$RepresentationID$-$Number$.m4s" initialization="$RepresentationID$-init.mp4" duration="2"/>
    <Representation id="audio-low" bandwidth="32"/><Representation id="audio-high" bandwidth="128"/>
  </AdaptationSet>
</Period></MPD>`;

test("DASH preflight snapshots only selected representations and resets FFmpeg indices", async () => {
  const url = `${base}index.mpd?signature=current`;
  const { request, requests } = requester({ [url]: dash });
  const plan = await prepareManifest({ kind: "dash", url, representationId: "high" }, request);
  assert.equal(plan.route, "manifest-ffmpeg");
  assert.equal(plan.url, url);
  assert.equal(plan.representationId, "high");
  assert.equal(plan.videoIndex, 0);
  assert.equal(plan.audioIndex, 0);
  assert.equal(plan.video.id, "high");
  assert.equal(plan.audio.id, "audio-high");
  assert.equal(plan.video.representationIndex, 1);
  assert.equal(plan.audio.representationIndex, 1);
  const snapshot = plan.resources.find((item) => item.playlist).text;
  assert.ok(snapshot.includes('id="high"'));
  assert.ok(snapshot.includes('id="audio-high"'));
  assert.ok(!snapshot.includes('id="low"'));
  assert.ok(!snapshot.includes('id="audio-low"'));
  assert.equal(plan.duration, 4);
  assert.equal(plan.resources.filter((item) => item.segment).length, 6);
  assert.ok(plan.resources.every((item) => !item.url.includes("low-")));
  assert.equal(requests.length, 1);
});

test("audio-only DASH plans only the chosen audio resources", async () => {
  const url = `${base}index.mpd`;
  const { request } = requester({ [url]: dash });
  const plan = await prepareManifest({ kind: "dash", url, representationId: "high" }, request, { audioOnly: true });
  assert.equal(plan.video.id, "audio-high");
  assert.equal(plan.audio, null);
  assert.equal(plan.videoIndex, null);
  assert.equal(plan.audioIndex, 0);
  const snapshot = plan.resources.find((item) => item.playlist).text;
  assert.ok(!snapshot.includes('mimeType="video/mp4"'));
  assert.ok(snapshot.includes('id="audio-high"'));
  assert.equal(plan.resources.filter((item) => item.segment).length, 3);
  assert.ok(plan.resources.filter((item) => item.segment).every((item) => item.url.includes("audio-high")));
});

test("DASH selection preserves raw namespaces, inherited addressing, comments and escaped signatures", () => {
  const text = `<?xml version="1.0"?>
    <dash:MPD xmlns:dash="urn:mpeg:dash:schema:mpd:2011" xmlns:x="urn:custom" mediaPresentationDuration="PT4S">
      <dash:BaseURL>https://cdn.example/?id=1&amp;signature=a%2Bb</dash:BaseURL>
      <dash:Period x:flag="keep"><!-- keep the inherited template -->
        <dash:SegmentTemplate duration="2" media="$RepresentationID$-$Number$.m4s?token=a&amp;q=2"/>
        <dash:AdaptationSet mimeType="video/mp4"><dash:Representation id="low"/><dash:Representation id="high"><dash:BaseURL>high/</dash:BaseURL></dash:Representation></dash:AdaptationSet>
        <dash:AdaptationSet mimeType="audio/mp4"><dash:SegmentTemplate initialization="audio-init.m4s"/><dash:Representation id="audio-low"/><dash:Representation id="audio-high" x:codec="keep"/></dash:AdaptationSet>
        <dash:AdaptationSet mimeType="text/vtt"><dash:Representation id="captions"><dash:BaseURL>captions.vtt</dash:BaseURL></dash:Representation></dash:AdaptationSet>
      </dash:Period>
    </dash:MPD>`;
  const selected = selectDashManifest(text, { videoIndex: 1, audioIndex: 1 });
  assert.deepEqual([selected.videoIndex, selected.audioIndex], [0, 0]);
  for (const retained of [
    'xmlns:dash="urn:mpeg:dash:schema:mpd:2011"',
    'xmlns:x="urn:custom"', 'x:flag="keep"', 'x:codec="keep"',
    '<!-- keep the inherited template -->',
    'https://cdn.example/?id=1&amp;signature=a%2Bb',
    'media="$RepresentationID$-$Number$.m4s?token=a&amp;q=2"',
  ]) assert.ok(selected.text.includes(retained), retained);
  assert.ok(!selected.text.includes('id="low"'));
  assert.ok(!selected.text.includes('id="audio-low"'));
  assert.ok(!selected.text.includes('mimeType="text/vtt"'));
  assert.equal(parseXml(selected.text).name, "MPD");
  const audio = selectDashManifest(text, { audioIndex: 1 });
  assert.ok(!audio.text.includes('mimeType="video/mp4"'));
  assert.ok(audio.text.includes('initialization="audio-init.m4s"'));
  assert.deepEqual([audio.videoIndex, audio.audioIndex], [null, 0]);
});

test("DASH preflight rejects DRM, dynamic and multi-period manifests and unavailable representations", async () => {
  const url = `${base}index.mpd`;
  for (const [text, pattern] of [
    ['<MPD><Period><ContentProtection/></Period></MPD>', /DRM-protected DASH/],
    ['<MPD type="dynamic"><Period/></MPD>', /Live recording/],
    ['<MPD><Period/><Period/></MPD>', /Multi-period/],
    [dash, /Selected DASH representation/],
  ]) {
    const { request } = requester({ [url]: text });
    await assert.rejects(prepareManifest({ kind: "dash", url, representationId: "gone" }, request), pattern);
  }
});

test("disk-backed manifest preflight enforces the complete byte size despite a small prefix", async () => {
  const url = `${base}index.m3u8`;
  const { request } = requester({ [url]: finished() + "\n#" + "x".repeat(4 * 1024 * 1024) });
  await assert.rejects(prepareManifest({ kind: "hls", url }, request), /supported size/);
});

test("opaque direct URLs are sniffed as playlists while stale explicit playlist URLs fail", async () => {
  const url = `${base}play?id=42`;
  const { request } = requester({ [url]: finished() });
  const plan = await prepareManifest({ kind: "direct", url }, request);
  assert.equal(plan.kind, "hls");
  const media = { bytes: new Uint8Array([0, 0, 0, 12, 102, 116, 121, 112]), file: new Blob(["media"]), url };
  const direct = await prepareManifest({ kind: "direct", url }, async () => media);
  assert.equal(direct.kind, "direct");
  assert.equal(direct.initial, media);
  await assert.rejects(prepareManifest({ kind: "hls", url }, async () => media), /no longer returns a playlist/);
});
