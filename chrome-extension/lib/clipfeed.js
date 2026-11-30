/**
 * ClipFeed Companion - pure helpers for talking to a ClipFeed backend.
 *
 * Every network function accepts an options object whose `fetch` (and, for
 * uploads, `XMLHttpRequest`) can be injected, so the module is unit-testable in
 * Node and reusable from the service worker, the offscreen document and the
 * player page. Nothing here touches chrome.* except the small settings helpers,
 * which receive the storage area explicitly.
 */

export const CLIPFEED_SETTINGS_KEY = "clipfeed";
export const DEFAULT_BACKEND_URL = "http://127.0.0.1:8000";
export const QUALITIES = ["best", "1080p", "720p", "480p"];
export const DEFAULT_CLIPFEED_SETTINGS = Object.freeze({
  backendUrl: DEFAULT_BACKEND_URL,
  frontendUrl: "",
  defaultQuality: "best",
  enabled: true,
});
export const STREAM_HEADER_NAMES = Object.freeze({
  referer: "Referer",
  origin: "Origin",
  "user-agent": "User-Agent",
  cookie: "Cookie",
  authorization: "Authorization",
});
const MAX_HEADER_VALUE = 8192;
const MAX_URL_LENGTH = 4000;
const MAX_TITLE_LENGTH = 500;
const INFO_TIMEOUT_MS = 3000;
const REQUEST_TIMEOUT_MS = 60000;

// Sites ClipFeed resolves itself from the page address (dedicated YouTube and
// Rumble connectors, plus well-known yt-dlp extractors). For these, sending the
// page URL is more reliable than short-lived, signed CDN addresses.
const PAGE_RESOLVABLE_DOMAINS = [
  "youtube.com",
  "youtu.be",
  "youtube-nocookie.com",
  "rumble.com",
  "vimeo.com",
  "dailymotion.com",
  "twitch.tv",
  "kick.com",
  "bilibili.com",
  "b23.tv",
  "x.com",
  "twitter.com",
  "tiktok.com",
  "instagram.com",
  "facebook.com",
  "reddit.com",
  "odysee.com",
  "bitchute.com",
  "soundcloud.com",
  "streamable.com",
];

export class ClipFeedError extends Error {
  constructor(message, { status = null, code = "error" } = {}) {
    super(message);
    this.name = "ClipFeedError";
    this.status = status;
    this.code = code;
  }
}

export function isHttpUrl(value) {
  if (typeof value !== "string" || !value) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname);
  } catch {
    return false;
  }
}

/** Normalize a user-entered ClipFeed address to `scheme://host[:port][/base]`. */
export function normalizeBaseUrl(value) {
  if (typeof value !== "string") return null;
  let text = value.trim();
  if (!text) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname) return null;
  if (url.username || url.password) return null;
  let path = url.pathname.replace(/\/+$/, "");
  // Users often paste the API root or an app route; keep only the base path.
  path = path.replace(/\/api$/i, "");
  return `${url.protocol}//${url.host}${path}`;
}

export function normalizeClipFeedSettings(raw = {}) {
  const value = raw && typeof raw === "object" ? raw : {};
  return {
    backendUrl: normalizeBaseUrl(value.backendUrl) || DEFAULT_BACKEND_URL,
    frontendUrl: normalizeBaseUrl(value.frontendUrl) || "",
    defaultQuality: QUALITIES.includes(value.defaultQuality) ? value.defaultQuality : "best",
    enabled: value.enabled !== false,
  };
}

export async function loadClipFeedSettings(storageArea) {
  const data = await storageArea.get(CLIPFEED_SETTINGS_KEY);
  return normalizeClipFeedSettings(data?.[CLIPFEED_SETTINGS_KEY]);
}

/**
 * Merge and validate a settings patch. Invalid explicit addresses are rejected
 * instead of silently replaced, so the user sees what was wrong.
 */
export async function saveClipFeedSettings(storageArea, patch = {}) {
  const current = await loadClipFeedSettings(storageArea);
  if (patch.backendUrl != null && !normalizeBaseUrl(String(patch.backendUrl)))
    throw new ClipFeedError("Enter a valid ClipFeed address, for example http://127.0.0.1:8000.", { code: "invalid_settings" });
  if (patch.frontendUrl && !normalizeBaseUrl(String(patch.frontendUrl)))
    throw new ClipFeedError("Enter a valid ClipFeed app address, for example http://127.0.0.1:5173.", { code: "invalid_settings" });
  const merged = normalizeClipFeedSettings({ ...current, ...patch });
  if (patch.frontendUrl === "") merged.frontendUrl = "";
  await storageArea.set({ [CLIPFEED_SETTINGS_KEY]: merged });
  return merged;
}

export function unreachableMessage(backendUrl) {
  return `ClipFeed is not reachable at ${backendUrl}. Start ClipFeed or change its address in Settings.`;
}

function detailMessage(detail) {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail))
    return detail
      .map((item) => (typeof item === "string" ? item : item?.msg))
      .filter(Boolean)
      .join("; ");
  if (detail && typeof detail === "object" && typeof detail.message === "string") return detail.message;
  return "";
}

/** Convert a failed HTTP response into a human-readable ClipFeedError. */
export async function responseError(response, action = "ClipFeed request") {
  let detail = "";
  try {
    const text = await response.text();
    try {
      detail = detailMessage(JSON.parse(text)?.detail);
    } catch {
      detail = /^\s*</.test(text) ? "" : text.slice(0, 300);
    }
  } catch {
    /* Body unavailable. */
  }
  const status = response.status;
  let message;
  if (status === 413)
    message = detail || "The file is larger than ClipFeed accepts for uploads.";
  else if (status === 429)
    message = detail || "ClipFeed is busy with the maximum number of streams. Stop one and retry.";
  else if (status === 404 && !detail)
    message = `${action} failed: ClipFeed does not support this request. Update ClipFeed.`;
  else message = detail ? detail : `${action} failed (HTTP ${status}).`;
  return new ClipFeedError(message, { status, code: `http_${status}` });
}

function timeoutSignal(ms, signal) {
  const signals = [];
  if (ms && typeof AbortSignal !== "undefined" && AbortSignal.timeout) signals.push(AbortSignal.timeout(ms));
  if (signal) signals.push(signal);
  if (!signals.length) return undefined;
  if (signals.length === 1) return signals[0];
  return AbortSignal.any ? AbortSignal.any(signals) : signals[0];
}

function resolveFetch(options) {
  const impl = options?.fetch || globalThis.fetch;
  if (typeof impl !== "function") throw new ClipFeedError("Network access is unavailable in this context.");
  return impl;
}

/** Perform a JSON request against a ClipFeed backend with uniform error handling. */
export async function requestJson(path, { backendUrl, method = "GET", body, fetch: fetchImpl, timeoutMs = REQUEST_TIMEOUT_MS, signal, action } = {}) {
  const base = normalizeBaseUrl(backendUrl || "") || DEFAULT_BACKEND_URL;
  const doFetch = resolveFetch({ fetch: fetchImpl });
  let response;
  try {
    response = await doFetch(`${base}${path}`, {
      method,
      headers: body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "omit",
      cache: "no-store",
      signal: timeoutSignal(timeoutMs, signal),
    });
  } catch (err) {
    if (signal?.aborted) throw new ClipFeedError("Request cancelled.", { code: "cancelled" });
    throw new ClipFeedError(unreachableMessage(base), { code: "unreachable" });
  }
  if (!response.ok) throw await responseError(response, action);
  if (response.status === 204) return null;
  try {
    return await response.json();
  } catch {
    throw new ClipFeedError(`ClipFeed at ${base} returned an unexpected response.`, { code: "bad_response" });
  }
}

/** Fetch /api/extension/info and verify the server identifies itself as ClipFeed. */
export async function getBackendInfo(backendUrl, options = {}) {
  const base = normalizeBaseUrl(backendUrl || "") || DEFAULT_BACKEND_URL;
  let info;
  try {
    info = await requestJson("/api/extension/info", {
      backendUrl: base,
      fetch: options.fetch,
      timeoutMs: options.timeoutMs ?? INFO_TIMEOUT_MS,
      action: "ClipFeed detection",
    });
  } catch (err) {
    if (err.status === 404)
      throw new ClipFeedError(`The server at ${base} is not ClipFeed, or its version is too old for this extension.`, { status: 404, code: "not_clipfeed" });
    throw err;
  }
  if (!info || info.app !== "clipfeed")
    throw new ClipFeedError(`The server at ${base} is not ClipFeed.`, { code: "not_clipfeed" });
  return info;
}

export function backendCandidates(saved) {
  const list = [saved, "http://127.0.0.1:8000", "http://127.0.0.1:8010", "http://localhost:8000", "http://localhost:8010"]
    .map((value) => normalizeBaseUrl(value || ""))
    .filter(Boolean);
  return [...new Set(list)];
}

/**
 * Probe candidate addresses in parallel and return the first ClipFeed backend in
 * candidate order: `{ backendUrl, info }`.
 */
export async function detectBackend({ candidates, saved, fetch: fetchImpl, timeoutMs } = {}) {
  const list = (candidates?.length ? candidates.map((value) => normalizeBaseUrl(value || "")).filter(Boolean) : backendCandidates(saved));
  const unique = [...new Set(list)];
  const results = await Promise.allSettled(
    unique.map((url) => getBackendInfo(url, { fetch: fetchImpl, timeoutMs })),
  );
  for (let index = 0; index < unique.length; index++)
    if (results[index].status === "fulfilled")
      return { backendUrl: unique[index], info: results[index].value };
  throw new ClipFeedError(
    `ClipFeed was not found at ${unique.join(", ")}. Start ClipFeed or enter its address in Settings.`,
    { code: "not_found" },
  );
}

export function frontendUrlFor(settings = {}, info = null) {
  return normalizeBaseUrl(settings.frontendUrl || "") || normalizeBaseUrl(info?.frontend_url || "") || "";
}

export function sendPageToLibrary(pageUrl, quality = "best", options = {}) {
  if (!isHttpUrl(pageUrl)) throw new ClipFeedError("Only http(s) pages can be saved to ClipFeed.", { code: "invalid_url" });
  return requestJson("/api/media", {
    backendUrl: options.backendUrl,
    fetch: options.fetch,
    method: "POST",
    body: { urls: [pageUrl], quality: QUALITIES.includes(quality) ? quality : "best" },
    action: "Saving to ClipFeed",
  });
}

export function getLibraryVideo(videoId, options = {}) {
  return requestJson(`/api/media/${encodeURIComponent(videoId)}`, { ...options, action: "Reading the ClipFeed video" });
}

function uploadForm(file, { filename, title, sourceUrl } = {}, FormDataImpl = globalThis.FormData) {
  const form = new FormDataImpl();
  form.append("file", file, filename || file?.name || "video.mp4");
  if (title) form.append("title", String(title).slice(0, MAX_TITLE_LENGTH));
  if (isHttpUrl(sourceUrl) && sourceUrl.length <= 2000) form.append("source_url", sourceUrl);
  return form;
}

function xhrUpload(XHR, url, form, { onProgress, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const xhr = new XHR();
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.("abort", abort);
      fn(value);
    };
    const abort = () => {
      try { xhr.abort(); } catch { /* already finished */ }
      finish(reject, new ClipFeedError("Upload cancelled.", { code: "cancelled" }));
    };
    xhr.open("POST", url);
    xhr.responseType = "text";
    if (timeoutMs) xhr.timeout = timeoutMs;
    if (xhr.upload && onProgress)
      xhr.upload.onprogress = (event) =>
        onProgress({ loaded: event.loaded || 0, total: event.lengthComputable ? event.total : null });
    xhr.onload = () => finish(resolve, { status: xhr.status, text: xhr.responseText ?? xhr.response ?? "" });
    xhr.onerror = () => finish(reject, new ClipFeedError("network", { code: "unreachable" }));
    xhr.ontimeout = () => finish(reject, new ClipFeedError("timeout", { code: "unreachable" }));
    xhr.onabort = () => finish(reject, new ClipFeedError("Upload cancelled.", { code: "cancelled" }));
    if (signal) {
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
    }
    xhr.send(form);
  });
}

/**
 * Upload a finished file (Blob/File) to POST /api/media/upload. Uses
 * XMLHttpRequest when available because fetch cannot report upload progress
 * over HTTP/1.1; falls back to fetch otherwise.
 */
export async function uploadFileToLibrary(file, { filename, title, sourceUrl, onProgress, signal, maxBytes } = {}, options = {}) {
  if (!file || typeof file.size !== "number") throw new ClipFeedError("There is no finished file to upload.");
  if (Number.isFinite(maxBytes) && maxBytes > 0 && file.size > maxBytes)
    throw new ClipFeedError(`The file is ${Math.ceil(file.size / 1048576)} MB, larger than ClipFeed's ${Math.floor(maxBytes / 1048576)} MB upload limit.`, { status: 413, code: "too_large" });
  const base = normalizeBaseUrl(options.backendUrl || "") || DEFAULT_BACKEND_URL;
  const url = `${base}/api/media/upload`;
  const form = uploadForm(file, { filename, title, sourceUrl }, options.FormData || globalThis.FormData);
  const XHR = options.XMLHttpRequest === undefined ? globalThis.XMLHttpRequest : options.XMLHttpRequest;
  onProgress?.({ loaded: 0, total: file.size });
  if (typeof XHR === "function") {
    let result;
    try {
      result = await xhrUpload(XHR, url, form, { onProgress, signal, timeoutMs: options.timeoutMs || 0 });
    } catch (err) {
      if (err.code === "cancelled") throw err;
      throw new ClipFeedError(unreachableMessage(base), { code: "unreachable" });
    }
    if (result.status < 200 || result.status >= 300)
      throw await responseError({ status: result.status, text: async () => result.text }, "Uploading to ClipFeed");
    onProgress?.({ loaded: file.size, total: file.size });
    try {
      return JSON.parse(result.text);
    } catch {
      throw new ClipFeedError(`ClipFeed at ${base} returned an unexpected response.`, { code: "bad_response" });
    }
  }
  const doFetch = resolveFetch(options);
  let response;
  try {
    response = await doFetch(url, { method: "POST", body: form, credentials: "omit", signal });
  } catch {
    if (signal?.aborted) throw new ClipFeedError("Upload cancelled.", { code: "cancelled" });
    throw new ClipFeedError(unreachableMessage(base), { code: "unreachable" });
  }
  if (!response.ok) throw await responseError(response, "Uploading to ClipFeed");
  onProgress?.({ loaded: file.size, total: file.size });
  return response.json();
}

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

/** Keep only the five forwardable header names with safe values. */
export function filterStreamHeaders(headers) {
  const result = {};
  if (!headers) return result;
  let entries;
  if (typeof headers.entries === "function" && !Array.isArray(headers)) entries = [...headers.entries()];
  else if (Array.isArray(headers)) entries = headers;
  else entries = Object.entries(headers);
  for (const pair of entries) {
    const [name, value] = Array.isArray(pair) ? pair : [pair?.name, pair?.value];
    const canonical = STREAM_HEADER_NAMES[String(name || "").trim().toLowerCase()];
    if (!canonical || typeof value !== "string") continue;
    if (/[\r\n\0]/.test(value) || value.length > MAX_HEADER_VALUE) continue;
    const trimmed = value.trim();
    if (trimmed) result[canonical] = trimmed;
  }
  return result;
}

export function streamKindFor(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "auto";
  }
  const path = parsed.pathname.toLowerCase();
  if (/\.m3u8$/.test(path)) return "hls";
  if (/\.mpd$/.test(path)) return "dash";
  if (/\.(?:mp4|m4v|webm|mov|mkv|m4a|mp3|ts|flv)$/.test(path)) return "progressive";
  return "auto";
}

function hostMatches(hostname, domain) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

/** True when ClipFeed can resolve this page address itself (yt-dlp connectors). */
export function isPageResolvable(pageUrl) {
  if (!isHttpUrl(pageUrl)) return false;
  const hostname = new URL(pageUrl).hostname.toLowerCase();
  return PAGE_RESOLVABLE_DOMAINS.some((domain) => hostMatches(hostname, domain));
}

/** Well-known live page addresses (YouTube /live/<id>, @handle/live, channel/<id>/live). */
export function isLivePageUrl(pageUrl) {
  if (!isHttpUrl(pageUrl)) return false;
  return /^https?:\/\/(?:www\.|m\.)?youtube\.com\/(?:live\/|@[^/]+\/live\b|channel\/[^/]+\/live\b)/i.test(pageUrl);
}

export function isLiveMedia(media) {
  return Boolean(media && (media.live === true || media.is_live === true || media.duration === "live"));
}

/**
 * Build a POST /api/streams body that satisfies the backend schema
 * (extra="forbid"): only known keys, bounded strings, http(s) URLs.
 */
export function buildStreamRequest({ url, pageUrl, title, thumbnailUrl, kind, headers, isLive, quality, record } = {}) {
  if (!isHttpUrl(url) || url.length > MAX_URL_LENGTH)
    throw new ClipFeedError("This media address cannot be streamed by ClipFeed.", { code: "invalid_url" });
  const body = {
    url,
    page_url: isHttpUrl(pageUrl) && pageUrl.length <= MAX_URL_LENGTH ? pageUrl : null,
    title: typeof title === "string" && title.trim() ? title.trim().slice(0, MAX_TITLE_LENGTH) : null,
    thumbnail_url: isHttpUrl(thumbnailUrl) && thumbnailUrl.length <= MAX_URL_LENGTH ? thumbnailUrl : null,
    kind: ["auto", "page", "hls", "dash", "progressive"].includes(kind) ? kind : "auto",
    headers: filterStreamHeaders(headers),
    is_live: typeof isLive === "boolean" ? isLive : null,
    quality: QUALITIES.includes(quality) ? quality : "best",
    record: Boolean(record),
    source: "extension",
  };
  return body;
}

function selectedEntry(media, variantKey) {
  const playlist = media?.playlist || [];
  if (variantKey == null) return playlist[0] || null;
  return playlist.find((entry, index) => String(entry.key ?? entry.itag ?? index) === String(variantKey)) || playlist[0] || null;
}

function entryUrls(entry, media) {
  const source = entry?.source || null;
  const video = entry?.av?.video;
  const audio = entry?.av?.audio;
  const href = (value) => (value?.href || value?.url?.href || value?.url || (typeof value === "string" ? value : null)) || null;
  const kind = source?.kind || null;
  return {
    kind,
    url: source?.masterUrl || source?.url || href(video) || href(media?.master_url) || null,
    audioUrl: source?.audioUrl || href(audio) || null,
    // An HLS master playlist or a DASH manifest already carries its audio
    // renditions, so ClipFeed can stream it directly as one address.
    manifestHasAudio: kind === "dash" || (kind === "hls" && Boolean(source?.masterUrl)),
  };
}

/** The page a candidate belongs to (embed frame URL when embedded). */
export function candidatePageUrl(media, fallback) {
  const initiator = media?.initiator?.href || media?.initiator || media?.page_url;
  if (typeof initiator === "string" && isHttpUrl(initiator)) return initiator;
  return isHttpUrl(fallback) ? fallback : null;
}

/**
 * Decide how a detected media candidate reaches ClipFeed.
 * library: "page" (server downloads page URL), "upload" (process in the
 * browser, upload the file), or null; stream: "page" | "direct" | null.
 */
export function clipfeedRoute(media, { pageUrl, browserDownloadable = true, variantKey } = {}) {
  const page = candidatePageUrl(media, pageUrl);
  const live = isLiveMedia(media);
  if (media?.has_drm)
    return { live, library: null, stream: null, pageUrl: page, reason: "DRM-protected playback is not supported by ClipFeed." };
  const resolvable = isPageResolvable(page) || Boolean(media?.is_youtube) || Boolean(media?.is_bilibili);
  const urls = entryUrls(selectedEntry(media, variantKey), media);
  // Only plain direct files with a separate audio track need a server-side page resolution.
  const separateAudio = Boolean(urls.audioUrl) && !urls.manifestHasAudio;
  const direct = isHttpUrl(urls.url) && !separateAudio ? urls.url : null;
  let stream = null;
  if (resolvable && page) stream = "page";
  else if (direct) stream = "direct";
  else if (page) stream = "page";
  let library = null;
  if (live) library = null;
  else if (resolvable && page) library = "page";
  else if (browserDownloadable) library = "upload";
  else if (page) library = "page";
  return {
    live,
    library,
    stream,
    pageUrl: page,
    reason: stream || library ? null : "No address ClipFeed can use was found. Play the video and rescan.",
  };
}

const QUALITY_HEIGHTS = { "1080p": 1080, "720p": 720, "480p": 480 };
export function qualityForHeight(height, fallback = "best") {
  if (!Number.isFinite(height) || height <= 0) return fallback;
  const match = Object.entries(QUALITY_HEIGHTS).find(([, value]) => value === height);
  return match ? match[0] : fallback;
}

/**
 * Build the stream request for a detected candidate. `headers` are the
 * request headers recorded when the media was observed.
 */
export function streamRequestForMedia(media, { pageUrl, variantKey, headers, quality = "best", record = false, title, userAgent } = {}) {
  const route = clipfeedRoute(media, { pageUrl, variantKey });
  if (!route.stream) throw new ClipFeedError(route.reason || "This media cannot be streamed by ClipFeed.", { code: "unsupported" });
  const forwarded = filterStreamHeaders(headers);
  if (!forwarded.Referer && route.pageUrl) forwarded.Referer = route.pageUrl;
  if (!forwarded["User-Agent"] && userAgent) forwarded["User-Agent"] = userAgent;
  const thumbnail = media?.thumbnail_url?.href || media?.thumbnail_url || null;
  const common = {
    pageUrl: route.pageUrl,
    title: title || media?.title || null,
    thumbnailUrl: typeof thumbnail === "string" ? thumbnail : null,
    isLive: route.live ? true : null,
    quality,
    record,
  };
  if (route.stream === "page")
    // Platform pages are resolved server-side with ClipFeed's own cookies; page headers stay in the browser.
    return buildStreamRequest({ ...common, url: route.pageUrl, kind: "page", headers: {} });
  const { url, kind } = entryUrls(selectedEntry(media, variantKey), media);
  const streamKind = kind === "hls" ? "hls" : kind === "dash" ? "dash" : media?.type?.includes?.("m3u8") ? "hls" : media?.type?.includes?.("mpd") ? "dash" : streamKindFor(url) === "auto" ? "progressive" : streamKindFor(url);
  return buildStreamRequest({ ...common, url, kind: streamKind, headers: forwarded });
}

/** Stream request for a whole page (popup page actions and context menus). */
export function streamRequestForPage(pageUrl, { title, quality = "best", record = false, isLive = null, thumbnailUrl } = {}) {
  if (!isHttpUrl(pageUrl)) throw new ClipFeedError("Only http(s) pages can be streamed in ClipFeed.", { code: "invalid_url" });
  const kind = streamKindFor(pageUrl);
  return buildStreamRequest({
    url: pageUrl,
    pageUrl: kind === "auto" ? pageUrl : null,
    title,
    thumbnailUrl,
    kind: kind === "auto" ? "auto" : kind,
    headers: {},
    isLive: typeof isLive === "boolean" ? isLive : null,
    quality,
    record,
  });
}

export function createStream(body, options = {}) {
  return requestJson("/api/streams", { ...options, method: "POST", body: { ...body, source: "extension" }, timeoutMs: options.timeoutMs ?? 60000, action: "Starting the ClipFeed stream" });
}
export function listStreams(options = {}) {
  return requestJson("/api/streams", { ...options, timeoutMs: options.timeoutMs ?? 5000, action: "Listing ClipFeed streams" });
}
export function getStream(id, options = {}) {
  return requestJson(`/api/streams/${encodeURIComponent(id)}`, { ...options, timeoutMs: options.timeoutMs ?? 5000, action: "Reading the ClipFeed stream" });
}
export function stopStream(id, options = {}) {
  return requestJson(`/api/streams/${encodeURIComponent(id)}`, { ...options, method: "DELETE", action: "Stopping the ClipFeed stream" });
}
export function startRecording(id, options = {}) {
  return requestJson(`/api/streams/${encodeURIComponent(id)}/record`, { ...options, method: "POST", action: "Starting the recording" });
}
export function stopRecording(id, options = {}) {
  return requestJson(`/api/streams/${encodeURIComponent(id)}/record/stop`, { ...options, method: "POST", action: "Stopping the recording" });
}

export function playbackUrl(session, backendUrl, { start } = {}) {
  const base = normalizeBaseUrl(backendUrl || "") || DEFAULT_BACKEND_URL;
  const given = session?.playback?.mp4;
  const path = typeof given === "string" && given.startsWith("/api/")
    ? given
    : `/api/streams/${encodeURIComponent(session?.id || "")}/live.mp4`;
  const url = new URL(`${base}${path}`);
  if (Number.isFinite(start) && start > 0 && !session?.is_live) url.searchParams.set("start", String(Math.floor(start)));
  return url.href;
}

export function hlsUrl(session, backendUrl) {
  const path = session?.playback?.hls;
  if (typeof path !== "string" || !path.startsWith("/api/")) return null;
  const base = normalizeBaseUrl(backendUrl || "") || DEFAULT_BACKEND_URL;
  return `${base}${path}`;
}

/** Extension player page for a session. `getURL` is chrome.runtime.getURL. */
export function playerUrl(session, { backendUrl, getURL } = {}) {
  const id = typeof session === "string" ? session : session?.id;
  if (!id) throw new ClipFeedError("The stream session is missing.");
  const params = new URLSearchParams({ session: id });
  const base = normalizeBaseUrl(backendUrl || "");
  if (base) params.set("backend", base);
  const page = `player/player.html?${params}`;
  return typeof getURL === "function" ? getURL(page) : page;
}

export function parsePlayerQuery(search) {
  const params = new URLSearchParams(search || "");
  const session = params.get("session");
  return {
    sessionId: session && /^[A-Za-z0-9_-]{1,64}$/.test(session) ? session : null,
    backendUrl: normalizeBaseUrl(params.get("backend") || "") || null,
  };
}

export function appWatchUrl(session, frontendUrl) {
  const base = normalizeBaseUrl(frontendUrl || "");
  const id = typeof session === "string" ? session : session?.id;
  if (!base || !id) return null;
  return `${base}/#/live/${encodeURIComponent(id)}`;
}

export function appVideoUrl(videoId, frontendUrl) {
  const base = normalizeBaseUrl(frontendUrl || "");
  if (!base || !videoId) return null;
  return `${base}/#/watch/${encodeURIComponent(videoId)}`;
}

/** Context menu click -> target address (link URL, http(s) video source, else page). */
export function contextMenuTarget(info = {}, tab = {}) {
  const page = isHttpUrl(info.pageUrl) ? info.pageUrl : isHttpUrl(tab?.url) ? tab.url : null;
  if (info.linkUrl && isHttpUrl(info.linkUrl)) return { url: info.linkUrl, pageUrl: page, source: "link" };
  if (info.mediaType === "video" || info.srcUrl) {
    if (isHttpUrl(info.srcUrl)) return { url: info.srcUrl, pageUrl: page, source: "video" };
    return page ? { url: page, pageUrl: page, source: "page" } : null;
  }
  return page ? { url: page, pageUrl: page, source: "page" } : null;
}

/**
 * Body for a context-menu stream. A direct media file uses its own kind and
 * keeps the page as page_url; a link or page is resolved as a page.
 */
export function streamRequestForTarget(target, { title, quality, record = false } = {}) {
  if (!target?.url) throw new ClipFeedError("Nothing to stream here.", { code: "invalid_url" });
  const kind = streamKindFor(target.url);
  if (kind !== "auto")
    return buildStreamRequest({
      url: target.url,
      pageUrl: target.pageUrl,
      title,
      kind,
      headers: target.pageUrl ? { Referer: target.pageUrl } : {},
      quality,
      record,
    });
  return streamRequestForPage(target.url, { title: target.source === "page" ? title : null, quality, record });
}

// Same wording as the ClipFeed app's live page.
export const RECORDING_LABELS = Object.freeze({
  recording: "Recording",
  finalizing: "Saving to library",
  completed: "Saved to library",
  failed: "Recording failed",
  stopped: "Recording stopped",
});

export function recordingLabel(status) {
  return RECORDING_LABELS[status] || (status ? `Recording ${status}` : "Recording");
}

export function sessionSummary(session) {
  const recording = session?.recording;
  const parts = [];
  // "recording" as a session status repeats the recording label below.
  if (session?.status && !(recording && session.status === "recording")) parts.push(session.status);
  if (Number.isFinite(session?.viewers)) parts.push(`${session.viewers} viewer${session.viewers === 1 ? "" : "s"}`);
  if (recording) {
    const bytes = Number(recording.bytes) || 0;
    const size = bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
    parts.push(`${recordingLabel(recording.status)}${bytes ? ` · ${size}` : ""}`);
  }
  if (session?.error) parts.push(session.error);
  return parts.join(" · ");
}

export function errorMessage(err) {
  if (!err) return "ClipFeed request failed.";
  return err.message || String(err);
}

/** "90", "1:30" or "1:01:30" -> seconds; null when invalid. */
export function parseTimecode(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (!/^\d+(?::[0-5]?\d){0,2}$/.test(text)) return null;
  return text.split(":").reduce((total, part) => total * 60 + Number(part), 0);
}

export function formatTimecode(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}
