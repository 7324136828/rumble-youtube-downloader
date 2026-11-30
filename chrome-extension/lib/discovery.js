/**
 * Network discovery and per-tab candidate storage, expressed with plain values.
 * Sources: service/main.js NS:12402, OS:12338, Vy:23919, Vx:23943, rm:23983.
 * HLS/DASH parsing and website extractor outputs are supplied by the caller.
 */
import {asUrl, optionalValue, hashString, mediaExtensionFromMime} from "./model.js";
import {detectMediaFilename} from "./naming.js";

export const SITE_EXTRACTOR_DOMAINS = new Set([
  "youtube.com", "instagram.com", "ok.ru", "vk.com", "vk.ru", "vkvideo.ru", "canva.com", "iq.com",
  "vimeo.com", "kick.com", "javrank.com",
]);

export function responseHeaders(response) {
  if (response.responseHeaders) {
    const headers = new Headers();
    for (const {name, value} of response.responseHeaders)
      if (value) { try { headers.append(name, value); } catch { /* Source ignores malformed headers. */ } }
    return headers;
  }
  return new Headers(response.headers ?? {});
}

/** Ordered attempts. The original falls through when a playlist parser rejects. */
export function responseDetectionPlan(response, {
  isBlocked = () => false,
  convertMpdToHls = () => false,
  siteExtractorDomains = SITE_EXTRACTOR_DOMAINS,
} = {}) {
  if (response.statusCode < 200 || response.statusCode > 299) return [];
  const initiator = asUrl(response.initiator || response.originUrl);
  if (initiator && (isBlocked(initiator) || /^(moz|chrome)-extension/.test(initiator.href) || !initiator.href.startsWith("http"))) return [];
  const url = asUrl(response.url);
  if (url && /\.ts$|\.m4s$|\.m2ts$/i.test(url.pathname)) return [];
  if (url && url.host === "player.vimeo.com" && url.pathname.endsWith("/config") && response.tabId > 0)
    return [{kind: "site-config", message: "vimeo_on_config", url}];
  if (url && url.host === "intl-api.iq.com" && url.pathname.endsWith("/dash") && response.tabId > 0)
    return [{kind: "site-config", message: "iqyi_on_config", url}];
  if (initiator && siteExtractorDomains.has(initiator.hostname.split(".").slice(-2).join("."))) return [];
  if (response.tabId <= 0 && (!initiator || !initiator.href.startsWith("http"))) return [];
  const contentType = responseHeaders(response).get("content-type");
  const attempts = [];
  if (["xmlhttprequest", "other", "main_frame", "media"].includes(response.type)) {
    if (/mpegurl/i.test(contentType ?? "") || /hls|m3u8/i.test(response.url) || /\/api\/playlist\/master\//.test(response.url))
      attempts.push({kind: "hls", url});
    if (initiator && convertMpdToHls(initiator, response.url))
      attempts.push({kind: "hls", url: asUrl(response.url.replace(".mpd", ".m3u8"))});
    if (/dash/i.test(contentType ?? "") || /\.mpd/i.test(response.url)) attempts.push({kind: "dash", url});
  }
  if (response.type === "media" || mediaExtensionFromMime(contentType)) attempts.push({kind: "http", url});
  return attempts;
}

export function makeDirectCandidate(response, capturedHeaders = new Headers(), {
  allowSmallFiles = false,
  dashSeenByInitiator = new Set(),
  now = Date.now(),
} = {}) {
  const url = asUrl(response.url);
  if (!url) return null;
  const headers = responseHeaders(response);
  let length = headers.get("content-length");
  const range = headers.get("content-range");
  if (typeof range === "string") length = range.split("/")[1] || length;
  const numericLength = length ? Number.parseInt(length) : undefined;
  if (length && !Number.isNaN(numericLength) && numericLength < 500000 && !allowSmallFiles) return null;
  const initiator = asUrl(response.initiator || response.originUrl);
  if (initiator && dashSeenByInitiator.has(initiator.href) && (!numericLength || numericLength < 20000000)) return null;
  const {container, extension, filename} = detectMediaFilename({
    url, contentDisposition: headers.get("content-disposition"), contentType: headers.get("content-type"),
  });
  return {
    is_youtube: false, initiator, duration: "unknown", hash: `media_hash_${hashString(url.href)}`,
    sent_headers: new Headers(capturedHeaders), thumbnail_url: null, title: null, filename,
    type: "http_playlist", libav_demuxer: container, extension, discovery_timestamp_ms: now,
    supports_byte_ranges: headers.get("accept-ranges") === "bytes" || headers.has("content-range"),
    has_drm: false, cache: "default", preferred_entry: null,
    playlist: [{quality: {size: null, bitrate: null}, demuxer: container ?? "mp4",
      size: Number.isNaN(numericLength) || numericLength === undefined ? null : numericLength,
      av: {video: url, audio: false}}],
  };
}

export function acceptsCandidate(media, existing, {
  isBlocked = () => false,
  usesFifo = () => false,
  filterSimpleMedia = () => false,
} = {}) {
  const initiator = asUrl(media.initiator);
  if (initiator && isBlocked(initiator)) return false;
  const rich = media.type !== "http_playlist" && media.type !== "m3u8";
  const fifo = initiator && usesFifo(initiator);
  if (!rich && !fifo && (
    ([...existing.values()].some((m) => ["m3u8_playlist", "mpd_playlist", "youtube_format"].includes(m.type)) && initiator && filterSimpleMedia(initiator)) ||
    [...existing.values()].filter((m) => m.type === media.type).length > 10
  )) return false;
  if (media.type === "m3u8") for (const master of existing.values()) {
    if (master.type !== "m3u8_playlist") continue;
    for (const entry of master.playlist) {
      if ([entry.av.audio, entry.av.video].some((source) => source && asUrl(source)?.href === asUrl(media.url)?.href)) return false;
    }
  }
  return true;
}

export function insertCandidate(media, existing) {
  existing.set(media.hash, media);
  if (media.type === "m3u8_playlist") {
    const streams = new Set(media.playlist.flatMap(({av}) => [av.audio, av.video]).filter(Boolean).map((url) => asUrl(url)?.href));
    for (const [hash, entry] of existing)
      if (entry.type === "m3u8" && streams.has(asUrl(entry.url)?.href)) existing.delete(hash);
  }
  if (media.type === "mpd_playlist") for (const [hash, entry] of existing) {
    if (entry.type !== "http_playlist") continue;
    const first = asUrl(entry.initiator), second = asUrl(media.initiator);
    const length = optionalValue(entry.playlist[0].size);
    if (first && second && first.href === second.href && !(length != null && length > 20000000)) existing.delete(hash);
  }
}

export class CandidateStore {
  constructor(behaviours = {}) { this.tabs = new Map(); this.behaviours = behaviours; this.fifoTabs = new Set(); }
  add(tabId, media) {
    const firstEntry = !this.tabs.has(tabId);
    const existing = this.tabs.get(tabId) ?? new Map();
    if (existing.has(media.hash) || !acceptsCandidate(media, existing, this.behaviours)) return false;
    if (firstEntry && asUrl(media.initiator) && this.behaviours.usesFifo?.(asUrl(media.initiator))) this.fifoTabs.add(tabId);
    insertCandidate(media, existing);
    // Source decides bounded/unbounded Map on its first accepted candidate.
    if (this.fifoTabs.has(tabId))
      while (existing.size > 30) existing.delete(existing.keys().next().value);
    this.tabs.set(tabId, existing);
    return true;
  }
  forTab(tabId) { return this.tabs.get(tabId) ?? new Map(); }
  remove(tabId, hash) { return this.tabs.get(tabId)?.delete(hash) ?? false; }
  clearTab(tabId) { this.fifoTabs.delete(tabId); return this.tabs.delete(tabId); }
}
