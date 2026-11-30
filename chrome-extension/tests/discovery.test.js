import test from "node:test";
import assert from "node:assert/strict";
import {CandidateStore, makeDirectCandidate, responseDetectionPlan} from "../lib/discovery.js";
import {deserialize, serialize, hashString} from "../lib/model.js";
import {buildDownloadTask} from "../lib/download-plan.js";
import {hasSiteBehaviour, discoveryBehaviours} from "../lib/behaviours.js";

const response = (extra = {}) => ({statusCode: 206, tabId: 7, type: "media",
  url: "https://cdn.example.test/movie.mp4", initiator: "https://example.test/watch",
  headers: {"content-type": "video/mp4", "content-length": "5000000"}, ...extra});

test("successful media responses produce a direct-file attempt; chunks/errors are skipped", () => {
  assert.deepEqual(responseDetectionPlan(response()).map((r) => r.kind), ["http"]);
  assert.deepEqual(responseDetectionPlan(response({statusCode: 403})), []);
  assert.deepEqual(responseDetectionPlan(response({url: "https://cdn.example.test/part.m4s"})), []);
});
test("playlist parsing precedes direct fallback and specialized sites use extractors", () => {
  assert.deepEqual(responseDetectionPlan(response({url: "https://cdn.example.test/hls/movie.mp4"})).map((r) => r.kind), ["hls", "http"]);
  assert.deepEqual(responseDetectionPlan(response({initiator: "https://www.youtube.com/watch?v=123"})), []);
  assert.equal(responseDetectionPlan(response({url: "https://player.vimeo.com/123/config"}))[0].message, "vimeo_on_config");
  assert.deepEqual(responseDetectionPlan(response({url: "https://player.vimeo.com/123/config", tabId: 0,
    initiator: "https://player.vimeo.com/123"})), []);
});
test("bounded FIFO is chosen on first accepted item and applies to later initiators", () => {
  const store = new CandidateStore({usesFifo: (url) => url.hostname === "first.test"});
  store.add(9, {type: "youtube_format", hash: "initial", initiator: "https://first.test"});
  for (let index = 0; index < 31; index++)
    store.add(9, {type: "youtube_format", hash: String(index), initiator: "https://other.test"});
  assert.equal(store.forTab(9).size, 30);
  assert.equal(store.forTab(9).has("initial"), false);
  store.clearTab(9);
  store.add(9, {type: "youtube_format", hash: "unbounded", initiator: "https://other.test"});
  for (let index = 0; index < 31; index++)
    store.add(9, {type: "youtube_format", hash: String(index), initiator: "https://first.test"});
  assert.equal(store.forTab(9).size, 32);
});
test("source identity hash retains the packaged runtime-ID hash", () => {
  assert.equal(hashString("jmkaglaafmhbcpleggkmaliipiilhldn"), 5044528540900328);
});
test("MPD conversion configuration hashes host with port while other behaviors use hostname", () => {
  const settings = {remote_behaviours: {websites: new Map([
    [`behaviour_hash_${hashString("CONVERT_MPD_URL_TO_M3U8")}`, new Set([`domain_hash_${hashString("example.test:8443")}`])],
    [`behaviour_hash_${hashString("BLOCK_MEDIA_DETECTION")}`, new Set([`domain_hash_${hashString("example.test")}`])],
  ])}};
  const url = new URL("https://player.example.test:8443/watch");
  assert.equal(hasSiteBehaviour(settings, "CONVERT_MPD_URL_TO_M3U8", url), true);
  assert.equal(hasSiteBehaviour(settings, "BLOCK_MEDIA_DETECTION", url), true);
  assert.equal(discoveryBehaviours(settings).convertMpdToHls(url, "https://cdn.test/video.mpd"), true);
  assert.equal(discoveryBehaviours(settings).convertMpdToHls(url, "https://cdn.test/video.mp4"), false);
});
test("full Content-Range length controls small-file filtering and supports ranges", () => {
  assert.equal(makeDirectCandidate(response({headers: {"content-length": "499999"}})), null);
  const candidate = makeDirectCandidate(response({headers: {"content-length": "1024", "content-range": "bytes 0-1023/8000000"}}));
  assert.equal(candidate.playlist[0].size, 8000000);
  assert.equal(candidate.supports_byte_ranges, true);
});
test("tab stores deduplicate hashes and HLS master removes only overlapping streams", () => {
  const store = new CandidateStore();
  const bare = {type: "m3u8", hash: "stream", url: new URL("https://cdn.example.test/720.m3u8"), initiator: null};
  assert.equal(store.add(7, bare), true);
  assert.equal(store.add(7, {...bare, title: "updated"}), false);
  store.add(7, {type: "m3u8_playlist", hash: "master", initiator: null,
    playlist: [{av: {video: bare.url, audio: false}}]});
  assert.deepEqual([...store.forTab(7).keys()], ["master"]);
  assert.equal(store.forTab(8).size, 0);
});
test("DASH overlap removes small same-page files and preserves large or unrelated ones", () => {
  const store = new CandidateStore();
  const small = makeDirectCandidate(response());
  const large = makeDirectCandidate(response({url: "https://cdn.example.test/large.mp4", headers: {"content-length": "30000000"}}));
  const other = makeDirectCandidate(response({url: "https://other.test/file.mp4", initiator: "https://other.test/watch"}));
  [small, large, other].forEach((candidate) => store.add(7, candidate));
  store.add(7, {type: "mpd_playlist", hash: "dash", initiator: small.initiator, playlist: []});
  assert.equal(store.forTab(7).has(small.hash), false);
  assert.equal(store.forTab(7).has(large.hash), true);
  assert.equal(store.forTab(7).has(other.hash), true);
});
test("task construction chooses direct copy or remux from detected capabilities", () => {
  const media = makeDirectCandidate(response());
  const meta = {title: "A movie", url: "https://example.test/watch"};
  assert.equal(buildDownloadTask(media, meta).strategy, "http_audio_video_one_source");
  assert.equal(buildDownloadTask({...media, supports_byte_ranges: true}, meta).strategy, "http_audio_video_one_source_jsfetch");
  assert.equal(buildDownloadTask(media, meta, {audioOnly: true}).strategy, "http_strip_audio_jsfetch");
});
test("YouTube separate tracks and DASH representation generate explicit task inputs", () => {
  const common = {is_youtube: true, cache: "default", duration: 60, title: "Movie", subtitles: null,
    playlist: [{demuxer: "mp4", quality: {size: {height: 1080}}, av: {
      video: {url: new URL("https://cdn.test/video"), content_length: 5000},
      audio: {url: new URL("https://cdn.test/audio"), content_length: 1000}}, audio_language: "en"}]};
  const task = buildDownloadTask({...common, type: "youtube_format"}, {url: "https://example.test"});
  assert.equal(task.strategy, "youtube_audio_video_two_sources");
  assert.equal(task.url_audio.href, "https://cdn.test/audio");
  const dash = buildDownloadTask({...common, type: "mpd_playlist", master_url: new URL("https://cdn.test/master.mpd"),
    playlist: [{...common.playlist[0], index: 3, audio_id: "audio-1"}]}, {url: "https://example.test"});
  assert.equal(dash.entry, 3);
  assert.equal(dash.audio_track_id, "audio-1");
});
test("tagged plain task codec restores URLs, Headers and nullable fields", () => {
  const task = {url: new URL("https://cdn.test/file"), headers: new Headers({Referer: "https://example.test"}), audio_language: null};
  const decoded = deserialize(serialize(task));
  assert.equal(decoded.url.href, task.url.href);
  assert.equal(decoded.headers.get("referer"), "https://example.test");
  assert.equal(decoded.audio_language, null);
});
