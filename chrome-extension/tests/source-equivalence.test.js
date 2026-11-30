/** Controlled replay of original pure declarations only; never run bundle startup. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import {compareSmartMedia, selectVariant} from "../lib/selection.js";
import {buildFilename, sanitizeFilename} from "../lib/naming.js";

function option(value) {
  return {value, isSome: () => value != null, isNone: () => value == null,
    map: (fn) => option(value == null ? null : fn(value)),
    or: (next) => value == null ? next : option(value),
    unwrapOr: (fallback) => value == null ? fallback : value};
}
const sourceSelection = vm.createContext({Ms: ["mp4", "webm", "mkv", "mp3", "m4a", "ogg"]});
vm.runInContext(fs.readFileSync(new URL("../reference/selection.js", import.meta.url), "utf8"), sourceSelection);
const sourceNaming = vm.createContext({});
vm.runInContext(fs.readFileSync(new URL("../reference/naming.js", import.meta.url), "utf8"), sourceNaming);
const page = new URL("https://example.test/watch");
const variants = (height, bitrate = 1000) => [{demuxer: "mp4", size: 5000000,
  quality: {size: {height}, bitrate}, av: {video: new URL("https://cdn.test/video"), audio: false}}];
const media = (changes = {}) => ({type: "http_playlist", is_youtube: false, initiator: page,
  discovery_timestamp_ms: 1000, duration: "unknown", preferred_entry: null, playlist: variants(720), ...changes});
function sourceMedia(candidate) {
  return {...candidate, initiator: option(candidate.initiator), preferred_entry: option(candidate.preferred_entry),
    playlist: candidate.playlist.map((entry) => ({...entry, size: option(entry.size),
      quality: {size: option(entry.quality.size), bitrate: option(entry.quality.bitrate)}}))};
}

test("SMART results match original pure comparator across candidate pairs", () => {
  const candidates = [media(), media({discovery_timestamp_ms: 9000}),
    media({initiator: new URL("https://other.test/watch"), playlist: variants(2160)}),
    media({type: "mpd_playlist"}), media({type: "m3u8"}),
    media({type: "m3u8_playlist", duration: 60}),
    media({type: "m3u8_playlist", duration: "live"}),
    media({type: "m3u8_playlist", duration: 180, playlist: variants(1080, 8000)}),
    media({is_youtube: true, type: "youtube_format", playlist: variants(1080)}),
    media({is_youtube: true, type: "m3u8_playlist", playlist: variants(1080)})];
  for (const first of candidates) for (const second of candidates) {
    const original = sourceSelection.$c(sourceMedia(first), sourceMedia(second), option(page));
    assert.equal(compareSmartMedia(first, second, page), original);
  }
});
test("quality selector matches original for manual, exact and absent heights", () => {
  const candidate = media({playlist: [2160, 1080, 720].flatMap((height) => variants(height))});
  for (const height of [null, 1080, 480, 720, 2160]) for (const preferred of [null, 0, 2, 99]) {
    const value = {...candidate, preferred_entry: preferred};
    assert.equal(selectVariant(value, height), sourceSelection.Kn(sourceMedia(value), height));
  }
});
test("filename/title and sanitation match original pure naming functions", () => {
  for (const title of [null, "", "A movie", ".. A / movie 😀", "e\u0301".repeat(80)]) {
    const candidate = {title, filename: "server-name"};
    const rule = {template: "%title-%hostname-%selector", selector: null, max_length: 64, replace: [], subdir: ""};
    const meta = {title: "Page title", url: page, smartnaming_rule: rule};
    const original = sourceNaming.Ar({title: option(title), filename: option(candidate.filename)},
      {...meta, title: option(meta.title), url: option(page)});
    assert.equal(buildFilename(candidate, meta).basename, original.basename);
    if (title != null) assert.equal(sanitizeFilename(title), sourceNaming.xt(title));
  }
});
