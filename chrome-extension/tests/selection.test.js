import test from "node:test";
import assert from "node:assert/strict";
import {
  compareQuality,
  compareSmartMedia,
  orderMedia,
  selectVariant,
  firstStoredCandidate,
} from "../lib/selection.js";

const PAGE = "https://watch.example.test/video";
const some = (value) => ({ isSome: () => true, value });
const none = () => ({ isSome: () => false });

function variant(height = 1080, bitrate = 1000, demuxer = "mp4", size = null) {
  return {
    demuxer,
    size,
    quality: { size: height == null ? null : { height, width: height * 16 / 9 }, bitrate },
  };
}

function media(hash, overrides = {}) {
  return {
    hash,
    type: "http_playlist",
    is_youtube: false,
    initiator: PAGE,
    discovery_timestamp_ms: 1000,
    duration: "unknown",
    preferred_entry: null,
    playlist: [variant()],
    ...overrides,
  };
}

test("quality sorting prefers resolution before bitrate, then bitrate within a resolution", () => {
  const qualities = [
    variant(720, 100000).quality,
    variant(1080, 1000).quality,
    variant(1080, 2000).quality,
    variant(null, null).quality,
  ];
  assert.deepEqual([...qualities].sort(compareQuality), [qualities[2], qualities[1], qualities[0], qualities[3]]);
  assert.equal(compareQuality(qualities[1], variant(1080, 1000).quality), 0);
});

test("quality fields can use the original Option representation", () => {
  const high = { size: some({ height: 1080 }), bitrate: some(2000) };
  const low = { size: some({ height: 720 }), bitrate: some(100000) };
  const absent = { size: none(), bitrate: none() };
  assert.equal(compareQuality(high, low), -1);
  assert.equal(compareQuality(absent, { size: null, bitrate: null }), 0);
});

test("manual playlist selection overrides both preferred resolution and container order", () => {
  const candidate = media("manual", {
    playlist: [variant(1080), variant(720, 500, "webm")],
    preferred_entry: 1,
  });
  assert.equal(selectVariant(candidate, 1080), 1);
  assert.equal(selectVariant(candidate, null), 1);
  candidate.preferred_entry = some(0);
  assert.equal(selectVariant(candidate, 720), 0);
  candidate.preferred_entry = 99;
  assert.equal(selectVariant(candidate, 720), 1);
});

test("an exact resolution match uses mp4, webm, mkv, mp3, m4a, ogg format preference", () => {
  const formats = ["ogg", "m4a", "mp3", "mkv", "webm", "mp4"];
  const candidate = media("formats", { playlist: formats.map((format) => variant(1080, 1000, format)) });
  for (let remaining = formats.length; remaining > 0; remaining--) {
    candidate.playlist = candidate.playlist.slice(0, remaining);
    assert.equal(selectVariant(candidate, 1080), remaining - 1);
  }
});

test("missing exact height falls back to index zero, rather than nearest lower resolution", () => {
  const candidate = media("fallback", { playlist: [variant(2160), variant(720), variant(480)] });
  assert.equal(selectVariant(candidate), 0);
  assert.equal(selectVariant(candidate, 1080), 0);
  assert.equal(selectVariant(candidate, 720), 1);
});

test("highest selects the existing first entry without re-sorting the playlist", () => {
  const candidate = media("unsorted", { playlist: [variant(480), variant(2160)] });
  assert.equal(selectVariant(candidate, null), 0);
  assert.equal(selectVariant(candidate, 2160), 1);
  candidate.playlist[1].quality.size = some({ height: 2160, width: 3840 });
  assert.equal(selectVariant(candidate, 2160), 1);
});

test("YouTube outranks a newer higher quality DASH candidate", () => {
  const youtube = media("youtube", { is_youtube: true, type: "youtube_format", playlist: [variant(480)] });
  const dash = media("dash", { type: "mpd_playlist", discovery_timestamp_ms: 50000, playlist: [variant(2160)] });
  assert.equal(compareSmartMedia(youtube, dash, PAGE), -1);
  assert.equal(compareSmartMedia(dash, youtube, PAGE), 1);
});

test("differing rich YouTube types compare height, preferring youtube_format on a height tie", () => {
  const format = media("format", { is_youtube: true, type: "youtube_format", playlist: [variant(1080)] });
  const hls = media("hls", {
    is_youtube: true, type: "m3u8_playlist", discovery_timestamp_ms: 50000,
    playlist: [variant(720)],
  });
  assert.equal(compareSmartMedia(format, hls, PAGE), -1);
  hls.playlist = [variant(1080, 100000)];
  assert.equal(compareSmartMedia(format, hls, PAGE), -1);
  assert.equal(compareSmartMedia(hls, format, PAGE), 1);
  hls.playlist = [variant(2160)];
  assert.equal(compareSmartMedia(format, hls, PAGE), 1);
});

test("same-type YouTube and a bare m3u8 YouTube candidate use newness, without the four-second threshold", () => {
  const older = media("older", { is_youtube: true, type: "youtube_format", playlist: [variant(2160)] });
  const newer = media("newer", { is_youtube: true, type: "youtube_format", discovery_timestamp_ms: 1001, playlist: [variant(480)] });
  assert.equal(compareSmartMedia(older, newer, PAGE), 1);
  newer.type = "m3u8";
  assert.equal(compareSmartMedia(older, newer, PAGE), 1);
});

test("the source's equal-YouTube-timestamp nonzero comparison is preserved", () => {
  const a = media("a", { is_youtube: true, type: "youtube_format" });
  const b = media("b", { is_youtube: true, type: "youtube_format" });
  assert.equal(compareSmartMedia(a, b, PAGE), 1);
  assert.equal(compareSmartMedia(b, a, PAGE), 1);
  assert.equal(compareSmartMedia(a, a, PAGE), 1);
});

test("DASH and HLS master type priority runs before origin, recency and file size", () => {
  const direct = media("direct", { discovery_timestamp_ms: 90000, playlist: [variant(2160, 100000, "mp4", 900000000)] });
  const hls = media("hls", { type: "m3u8_playlist", initiator: "https://other.test/video", duration: "live" });
  const dash = media("dash", { type: "mpd_playlist", initiator: "https://other.test/video" });
  assert.deepEqual(orderMedia([direct, hls, dash], PAGE).map((candidate) => candidate.hash), ["dash", "hls", "direct"]);
});

test("recorded HLS precedes live HLS even when live is newer and from the page host", () => {
  const recorded = media("recorded", { type: "m3u8_playlist", duration: 20, initiator: "https://other.test/" });
  const live = media("live", { type: "m3u8_playlist", duration: "live", discovery_timestamp_ms: 90000 });
  assert.equal(compareSmartMedia(recorded, live, PAGE), -1);
  assert.equal(compareSmartMedia(live, recorded, PAGE), 1);
});

test("matching page hostname group takes precedence over same-type recency", () => {
  const pageHost = media("page", { initiator: new URL("https://media.example.test/"), discovery_timestamp_ms: 0 });
  const newerOther = media("other", { initiator: "https://cdn.other.test/", discovery_timestamp_ms: 50000 });
  assert.equal(compareSmartMedia(pageHost, newerOther, some(new URL(PAGE))), -1);
  assert.equal(compareSmartMedia(newerOther, pageHost, PAGE), 1);
});

test("hostname grouping retains two-label matching rather than public-suffix logic", () => {
  const unrelated = media("unrelated", { initiator: "https://unrelated.co.uk/video", discovery_timestamp_ms: 0 });
  const other = media("other", { initiator: "https://cdn.example.test/", discovery_timestamp_ms: 50000 });
  assert.equal(compareSmartMedia(unrelated, other, "https://publisher.co.uk/video"), -1);
});

test("different initiator subdomains in the same page group retain the source's asymmetric tie", () => {
  const a = media("a", { initiator: "https://a.example.test/" });
  const b = media("b", { initiator: "https://b.example.test/" });
  assert.equal(compareSmartMedia(a, b, PAGE), -1);
  assert.equal(compareSmartMedia(b, a, PAGE), -1);
});

test("HLS recency takes priority over duration and resolution only beyond four seconds", () => {
  const older = media("older", { type: "m3u8_playlist", duration: 600, discovery_timestamp_ms: 0, playlist: [variant(2160)] });
  const newer = media("newer", { type: "m3u8_playlist", duration: 60, discovery_timestamp_ms: 4000, playlist: [variant(480)] });
  assert.equal(compareSmartMedia(older, newer, PAGE), -1);
  newer.discovery_timestamp_ms = 4001;
  assert.equal(compareSmartMedia(older, newer, PAGE), 1);
});

test("HLS within the recency window uses duration, then height, then bitrate", () => {
  const a = media("a", { type: "m3u8_playlist", duration: 100, playlist: [variant(720, 1000)] });
  const b = media("b", { type: "m3u8_playlist", duration: 90, playlist: [variant(1080, 2000)] });
  assert.equal(compareSmartMedia(a, b, PAGE), -1);
  b.duration = 100;
  assert.equal(compareSmartMedia(a, b, PAGE), 1);
  b.playlist = [variant(720, 2000)];
  assert.equal(compareSmartMedia(a, b, PAGE), 1);
});

test("direct-media size matters only when both sizes are known and recency has not decided", () => {
  const large = media("large", { discovery_timestamp_ms: 0, playlist: [variant(1080, 1000, "mp4", 90000000)] });
  const small = media("small", { discovery_timestamp_ms: 4000, playlist: [variant(1080, 1000, "mp4", 900000)] });
  assert.equal(compareSmartMedia(large, small, PAGE), -1);
  small.discovery_timestamp_ms = 4001;
  assert.equal(compareSmartMedia(large, small, PAGE), 1);
  small.discovery_timestamp_ms = 0;
  small.playlist[0].size = null;
  assert.equal(compareSmartMedia(large, small, PAGE), 0);
  small.playlist[0].size = some(900000);
  assert.equal(compareSmartMedia(large, small, PAGE), -1);
});

test("SMART display sorting does not change the first-stored shortcut candidate", () => {
  const first = media("first");
  const youtube = media("youtube", { is_youtube: true, type: "youtube_format", discovery_timestamp_ms: 2000 });
  const discovered = new Map([[first.hash, first], [youtube.hash, youtube]]);
  assert.deepEqual(orderMedia(discovered, PAGE).map((candidate) => candidate.hash), ["youtube", "first"]);
  assert.equal(firstStoredCandidate(discovered), first);
  assert.deepEqual([...discovered.keys()], ["first", "youtube"]);
  discovered.delete("first");
  assert.equal(firstStoredCandidate(discovered), youtube);
  assert.equal(firstStoredCandidate(new Map()), undefined);
});

test("explicit timestamp modes bypass SMART priority and preserve the supplied array", () => {
  const youtube = media("youtube", { is_youtube: true, type: "youtube_format", discovery_timestamp_ms: 0 });
  const direct = media("direct", { discovery_timestamp_ms: 50000 });
  const candidates = [youtube, direct];
  assert.deepEqual(orderMedia(candidates, PAGE, "NEWEST"), [direct, youtube]);
  assert.deepEqual(orderMedia(candidates, PAGE, "OLDEST"), [youtube, direct]);
  assert.deepEqual(orderMedia(candidates, PAGE, "unknown"), [youtube, direct]);
  assert.deepEqual(candidates, [youtube, direct]);
});
