/** Offline example: supplied metadata -> candidates -> display/shortcut -> task. */
import {CandidateStore, makeDirectCandidate, responseDetectionPlan, orderMedia,
  firstStoredCandidate, selectVariant, buildFilename, buildDownloadTask} from "./lib/index.js";

const page = {title: "Example movie", url: new URL("https://example.test/watch")};
const response = {
  statusCode: 200, tabId: 7, type: "media", initiator: page.url.href,
  url: "https://cdn.example.test/movie.mp4",
  headers: {"content-type": "video/mp4", "content-length": "5000000"},
};
const direct = makeDirectCandidate(response, new Headers(), {now: 1000});
const master = {
  hash: "example-master", type: "m3u8_playlist", is_youtube: false,
  title: "Player-supplied title", filename: null, initiator: page.url,
  master_url: new URL("https://cdn.example.test/master.m3u8"), duration: 120,
  discovery_timestamp_ms: 2000, preferred_entry: null, sent_headers: new Headers(),
  subtitles: null, cache: "default", has_drm: false,
  playlist: [1080, 720].map((height) => ({demuxer: "mp4", size: null, audio_language: "en",
    quality: {size: {height, width: height * 16 / 9}, bitrate: height * 1000},
    av: {video: new URL(`https://cdn.example.test/${height}.m3u8`), audio: false}})),
};
const store = new CandidateStore();
store.add(7, direct);
store.add(7, master);
const displayed = orderMedia(store.forTab(7), page.url);
const selected = displayed[0];
const task = buildDownloadTask(selected, page, {downloadId: "demo_task"});
console.log(JSON.stringify({
  detection_attempts: responseDetectionPlan(response).map((attempt) => attempt.kind),
  smart_display_order: displayed.map((media) => media.type),
  keyboard_shortcut_candidate: firstStoredCandidate(store.forTab(7)).type,
  selected_variant: selectVariant(selected),
  filename: `${buildFilename(selected, page).basename}.${task.extension}`,
  strategy: task.strategy,
  selected_url: task.url.href,
  download_executed: false,
}, null, 2));
