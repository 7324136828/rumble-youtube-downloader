import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {youtubeVideoId, readYouTubePlayer, makeYouTubeCandidate, youtubeFormatFromResponse, youtubeDownloadError} from "../lib/youtube.js";
import {serialize, deserialize} from "../lib/model.js";

const pageUrl = "https://www.youtube.com/watch?v=rzNj8BPZpkU";
const streamUrl = "https://rr1---sn-test.googlevideo.com/videoplayback?itag=18&clen=10000000";
const info = (formats = []) => ({pageUrl, videoId: "rzNj8BPZpkU", title: "CGSI talk", duration: 2297, formats});
const format = (extra = {}) => ({itag: 18, url: streamUrl, mimeType: 'video/mp4; codecs="avc1, mp4a"', height: 360, width: 640,
  contentLength: "10000000", combined: true, ...extra});

function playerSnapshot(response, extra = {}) {
  return vm.runInNewContext(`(${readYouTubePlayer.toString()})()`, {
    URL, location: {href: pageUrl}, window: {ytInitialPlayerResponse: response},
    document: {title: "CGSI talk - YouTube", getElementById: () => null, querySelector: () => null}, ...extra,
  });
}

test("YouTube IDs accept watch, shorts and embeds and reject lookalike domains", () => {
  assert.equal(youtubeVideoId(pageUrl), "rzNj8BPZpkU");
  assert.equal(youtubeVideoId("https://m.youtube.com/shorts/rzNj8BPZpkU"), "rzNj8BPZpkU");
  assert.equal(youtubeVideoId("https://www.youtube.com/embed/rzNj8BPZpkU"), "rzNj8BPZpkU");
  assert.equal(youtubeVideoId("https://youtube.com.evil.test/watch?v=rzNj8BPZpkU"), null);
  assert.equal(youtubeVideoId("https://www.youtube.com/"), null);
});

test("MAIN-world reader returns player metadata/formats despite a blob-only video element", () => {
  const response = {videoDetails: {videoId: "rzNj8BPZpkU", title: "Current talk", lengthSeconds: "2297", isLiveContent: true},
    streamingData: {formats: [format()], adaptiveFormats: [format({itag: 137, combined: false})]}};
  const snapshot = playerSnapshot(response);
  assert.equal(snapshot.title, "Current talk");
  assert.equal(snapshot.duration, 2297); // A recording of a livestream is not currently live.
  assert.equal(snapshot.formats[0].combined, true);
  assert.equal(snapshot.formats[1].combined, false);
  assert.equal(makeYouTubeCandidate(snapshot).playlist.length, 2);
});

test("reader prefers current player response and rejects an old SPA response", () => {
  const old = {videoDetails: {videoId: "abcdefghijk", title: "Previous video"}};
  assert.equal(playerSnapshot(old), null);
  const current = {videoDetails: {videoId: "rzNj8BPZpkU", title: "Current video"}};
  const snapshot = playerSnapshot(old, {document: {getElementById: () => ({getPlayerResponse: () => current}), querySelector: () => null}});
  assert.equal(snapshot.title, "Current video");
});

test("ciphered or unavailable formats still detect the video without inventing a download URL", () => {
  const candidate = makeYouTubeCandidate(info([format({url: null, ciphered: true})]));
  assert.equal(candidate.title, "CGSI talk");
  assert.equal(candidate.playlist.length, 0);
  assert.match(candidate.detection_note, /cannot be downloaded in the browser.*Send to ClipFeed/);
  assert.match(youtubeDownloadError(candidate), /No accessible/);
  assert.equal(makeYouTubeCandidate({...info(), videoId: "abcdefghijk"}), null);
});

test("combined formats save directly; adaptive tracks report the merging requirement", () => {
  const candidate = makeYouTubeCandidate(info([
    format({itag: 137, height: 1080, combined: false}),
    format({itag: 140, mimeType: "audio/mp4", combined: false}), format(),
  ]));
  assert.equal(candidate.playlist[0].itag, 18);
  assert.equal(youtubeDownloadError(candidate), null);
  assert.match(youtubeDownloadError(candidate, 1), /merging/);
  assert.match(youtubeDownloadError(candidate, 0, true), /conversion/);
  assert.ok(candidate.playlist[1].av.audio.url instanceof URL);
  const restored = deserialize(serialize(candidate));
  assert.equal(restored.playlist[0].av.video.url.href, streamUrl);
});

test("observed playback range requests deduplicate by itag and preserve signed URL parameters", () => {
  const response = {url: `${streamUrl}&range=0-1023&sig=keep`, statusCode: 206,
    responseHeaders: [{name: "Content-Type", value: "video/mp4"}]};
  const observed = youtubeFormatFromResponse(response);
  assert.equal(new URL(observed.url).searchParams.has("range"), false);
  assert.equal(new URL(observed.url).searchParams.get("sig"), "keep");
  const first = makeYouTubeCandidate(info([format({url: null, ciphered: true})]));
  const second = makeYouTubeCandidate(info([observed]), first);
  const third = makeYouTubeCandidate(info([youtubeFormatFromResponse({...response, url: response.url.replace("0-1023", "1024-2047")})]), second);
  assert.equal(third.hash, first.hash);
  assert.equal(third.playlist.length, 1);
  assert.equal(third.playlist[0].quality.size.height, 360);
  assert.equal(youtubeFormatFromResponse({...response, statusCode: 403}), null);
  assert.equal(youtubeFormatFromResponse({...response, url: `${response.url}&sparams=range`}), null);
  assert.equal(youtubeFormatFromResponse({...response, url: `${response.url}&sq=1`}), null);
  assert.equal(youtubeFormatFromResponse({...response, url: "https://googlevideo.com.evil.test/videoplayback?itag=18"}), null);
});
