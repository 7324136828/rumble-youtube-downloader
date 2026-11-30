/**
 * ClipFeed Companion - Background Service Worker (Manifest V3)
 * Media discovery, candidate management, browser downloads, and routing of
 * videos, streams and live streams to a ClipFeed backend.
 */

import { responseDetectionPlan } from "../lib/discovery.js";
import { asUrl, hashString, serialize, deserialize } from "../lib/model.js";
import { orderMedia } from "../lib/selection.js";
import { buildFilename, sanitizeFilename } from "../lib/naming.js";
import { downloadFilename, installHeaderRules } from "../lib/download.js";
import { DEFAULT_PARALLEL_DOWNLOADS, normalizeParallelDownloads } from "../lib/download-settings.js";
import {
  youtubeVideoId,
  readYouTubePlayer,
  makeYouTubeCandidate,
  youtubeFormatFromResponse,
} from "../lib/youtube.js";
import {
  bilibiliVideoId,
  readBilibiliPlayer,
  makeBilibiliCandidate,
  bilibiliMediaUrl,
} from "../lib/bilibili.js";
import { canonicalMediaUrl, isMediaFragment } from "../lib/streams.js";
import { fetchDescription, readResponseBytes } from "../lib/stream-loader.js";
import { hasSiteBehaviour } from "../lib/behaviours.js";
import {
  makeSourceCandidate,
  addSourceCandidate,
  downloadError,
  platformName,
  readPlatformPlayers,
  readRumblePlayer,
} from "../lib/platforms.js";
import {
  ClipFeedError,
  appVideoUrl,
  appWatchUrl,
  clipfeedRoute,
  contextMenuTarget,
  createStream,
  detectBackend,
  filterStreamHeaders,
  frontendUrlFor,
  getBackendInfo,
  isHttpUrl,
  isLiveMedia,
  isLivePageUrl,
  listStreams,
  loadClipFeedSettings,
  playerUrl,
  saveClipFeedSettings,
  sendPageToLibrary,
  startRecording,
  stopRecording,
  stopStream,
  streamRequestForMedia,
  streamRequestForPage,
  streamRequestForTarget,
} from "../lib/clipfeed.js";

// In-flight/failed tasks live in session storage; completed information survives
// browser restarts in local storage when the user chooses to keep it.
const activeTasks = new Map();
const HISTORY_KEY = "download_history";
const TERMINAL_STATUSES = ["complete", "interrupted"];
let savedHistory;
let taskUpdates = Promise.resolve();
function updateTasks(operation) {
  const result = taskUpdates.catch(() => {}).then(operation);
  taskUpdates = result;
  return result;
}
async function loadTasks() {
  const [data, local] = await Promise.all([
    storage.get("download_tasks"),
    chrome.storage.local.get([HISTORY_KEY, "settings"]),
  ]);
  const history = local[HISTORY_KEY];
  savedHistory = Array.isArray(history) ? JSON.stringify(history) : undefined;
  const keepDownloaded = local.settings?.keep_downloaded_videos !== false;
  activeTasks.clear();
  for (const task of data.download_tasks || []) {
    // Once migrated, local history is authoritative. Stale completed session
    // records must never bring back information the user deleted.
    if (task.status === "complete" && (Array.isArray(history) || !keepDownloaded))
      continue;
    activeTasks.set(task.id, task);
  }
  if (keepDownloaded)
    for (const task of Array.isArray(history) ? history : [])
      if (task?.id && task.status === "complete") activeTasks.set(task.id, task);
}
function completedInformation(task) {
  return Object.fromEntries([
    "id", "browserId", "pageUrl", "key", "tabId", "hash", "variantKey",
    "audioOnly", "filename", "status", "progress", "startedAt", "fileMissing",
    "destination", "clipfeedVideoId", "clipfeedBackendUrl",
  ].filter((key) => task[key] !== undefined).map((key) => [key, task[key]]));
}
async function saveTasks({ settings, sessionFirst = false } = {}) {
  const preference = settings || (await chrome.storage.local.get("settings")).settings || {};
  // Bound terminal history in both memory and storage, retaining every active task.
  const tasks = [...activeTasks.values()];
  const terminal = tasks
    .filter((t) => TERMINAL_STATUSES.includes(t.status) &&
      (t.status !== "complete" || preference.keep_downloaded_videos !== false))
    .slice(-50);
  const retained = [
    ...tasks.filter((t) => !TERMINAL_STATUSES.includes(t.status)),
    ...terminal,
  ];
  const history = retained.filter((task) => task.status === "complete")
    .map(completedInformation);
  const session = retained.filter((task) => task.status !== "complete");
  const serializedHistory = JSON.stringify(history);
  const writeSession = () => storage.set({ download_tasks: session });
  const writeLocal = async () => {
    if (settings || savedHistory !== serializedHistory) {
      await chrome.storage.local.set({
        [HISTORY_KEY]: history,
        ...(settings ? { settings } : {}),
      });
      savedHistory = serializedHistory;
    }
  };
  // Save completion locally before removing its session record. Deletion uses
  // the reverse order so a stale in-flight record cannot recreate removed info.
  if (sessionFirst) {
    await writeSession();
    await writeLocal();
  } else {
    await writeLocal();
    await writeSession();
  }
  const retainedIds = new Set(retained.map((task) => task.id));
  for (const id of activeTasks.keys())
    if (!retainedIds.has(id)) activeTasks.delete(id);
}
async function cleanupHeaders(task) {
  if (task.ruleIds?.length) {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: task.ruleIds,
    });
    task.ruleIds = [];
    task.headerScopes = [];
  }
}
async function cleanupTask(task) {
  await cleanupHeaders(task);
  if (task.processed)
    await chrome.runtime
      .sendMessage({
        target: "offscreen",
        type: "CLEANUP_MEDIA",
        taskId: task.id,
      })
      .catch(() => {});
}
async function reconcileTasks() {
  await loadTasks();
  for (const task of activeTasks.values()) {
    if (TERMINAL_STATUSES.includes(task.status)) {
      await cleanupTask(task);
      if (task.status === "complete" && task.destination !== "clipfeed" &&
          chrome.downloads.search) {
        const [item] = task.browserId == null ? [] :
          await chrome.downloads.search({ id: task.browserId });
        task.fileMissing = !item || item.state !== "complete" || item.exists === false;
      }
      continue;
    }
    if (task.browserId != null && chrome.downloads.search) {
      const [item] = await chrome.downloads.search({ id: task.browserId });
      if (!item || item.state !== "in_progress") {
        task.status = item?.state === "complete" ? "complete" : "interrupted";
        task.progress = task.status === "complete" ? 100 : task.progress;
        await cleanupTask(task);
      } else {
        task.progress = item.totalBytes > 0 && Number.isFinite(item.bytesReceived)
          ? Math.min(100, Math.floor(100 * item.bytesReceived / item.totalBytes))
          : null;
      }
    } else if (task.status === "preparing") {
      const status = await chrome.runtime
        .sendMessage({
          target: "offscreen",
          type: "MEDIA_JOB_STATUS",
          taskId: task.id,
        })
        .catch(() => null);
      if (!status?.exists) {
        task.status = "interrupted";
        task.error = "Media processing stopped. Please retry.";
        await cleanupTask(task);
        await reportClipFeedTaskFailure(task);
      }
    } else if (task.status === "starting") {
      // Recover the small window between Chrome creating a download and persisting its ID.
      const items =
        task.sourceUrl && chrome.downloads.search
          ? await chrome.downloads.search({
              url: task.sourceUrl,
              startedAfter: new Date(task.startedAt - 1000).toISOString(),
            })
          : [];
      const item = items.find(
        (item) =>
          item.url === task.sourceUrl &&
          (!item.byExtensionId || item.byExtensionId === chrome.runtime.id),
      );
      if (item) {
        task.browserId = item.id;
        task.status = item.state === "in_progress" ? "downloading" : item.state;
        if (task.status === "complete") task.progress = 100;
      } else {
        task.status = "interrupted";
        task.error = "Download startup stopped. Please retry.";
      }
      if (["complete", "interrupted"].includes(task.status))
        await cleanupTask(task);
    }
  }
  await saveTasks();
}
let offscreenCreating;
async function ensureOffscreen() {
  if (offscreenCreating) return offscreenCreating;
  offscreenCreating = (async () => {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL("offscreen/offscreen.html")],
    });
    if (!contexts.length)
      await chrome.offscreen.createDocument({
        url: "offscreen/offscreen.html",
        reasons: ["BLOBS", "WORKERS"],
        justification: "Merge video and audio into one downloadable file.",
      });
  })();
  try {
    await offscreenCreating;
  } finally {
    offscreenCreating = null;
  }
}
// Serialize each tab's read/modify/write cycle so buffering requests cannot overwrite each other.
const tabUpdates = new Map();
function updateTab(tabId, operation) {
  const pending = (tabUpdates.get(tabId) || Promise.resolve())
    .catch(() => {})
    .then(operation);
  tabUpdates.set(tabId, pending);
  void pending
    .finally(() => {
      if (tabUpdates.get(tabId) === pending) tabUpdates.delete(tabId);
    })
    .catch(() => {});
  return pending;
}

async function scanYouTube(tabId, pageUrl) {
  const videoId = youtubeVideoId(pageUrl);
  if (!videoId) return;
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: readYouTubePlayer,
  });
  const info = results[0]?.result;
  if (!info || info.videoId !== videoId) return;
  await updateTab(tabId, async () => {
    // Reject a scan finishing after the tab has moved to another video.
    if (youtubeVideoId((await chrome.tabs.get(tabId)).url) !== videoId) return;
    const candidates = await getTabCandidates(tabId);
    const previous = [...candidates.values()].find(
      (c) => c.is_youtube && c.video_id === videoId,
    );
    const candidate = makeYouTubeCandidate(info, previous);
    if (!candidate) return;
    const metadata = await getTabMetadata(tabId);
    candidate.frame_id = 0;
    candidate.platform = "YouTube";
    candidate.has_drm ||= metadata?.hasDrm || previous?.has_drm;
    if (candidate.has_drm)
      candidate.detection_note =
        "This playback is DRM protected. A playable download is unavailable.";
    for (const [hash, item] of candidates)
      if (item.placeholder && (item.frame_id || 0) === 0)
        candidates.delete(hash);
    for (const [hash, item] of candidates)
      if (item.is_youtube && item.video_id !== videoId) candidates.delete(hash);
    candidates.set(candidate.hash, candidate);
    await saveTabCandidates(tabId, candidates);
  });
}

const bilibiliScans = new Map();
async function scanBilibili(tabId, pageUrl, force = false) {
  const videoId = bilibiliVideoId(pageUrl);
  if (!videoId) return;
  const previousScan = bilibiliScans.get(tabId);
  if (previousScan?.videoId === videoId) {
    if (previousScan.pending) return previousScan.pending;
    if (!force && Date.now() - previousScan.time < 15000) return;
  }
  const scan = { videoId, time: Date.now() };
  bilibiliScans.set(tabId, scan);
  scan.pending = (async () => {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: readBilibiliPlayer,
    });
    const info = results[0]?.result;
    if (!info || info.videoId !== videoId) return;
    await updateTab(tabId, async () => {
      if (bilibiliVideoId((await chrome.tabs.get(tabId)).url) !== videoId)
        return;
      const candidates = await getTabCandidates(tabId);
      const previous = [...candidates.values()].find(
        (c) => c.is_bilibili && c.video_id === videoId,
      );
      const candidate = makeBilibiliCandidate(info, previous);
      if (!candidate) return;
      const metadata = await getTabMetadata(tabId);
      candidate.frame_id = 0;
      candidate.platform = "Bilibili";
      candidate.has_drm ||= metadata?.hasDrm || previous?.has_drm;
      if (candidate.has_drm)
        candidate.detection_note =
          "This playback is DRM protected. A playable download is unavailable.";
      for (const [hash, item] of candidates) {
        if (
          item.is_bilibili ||
          (item.placeholder && (item.frame_id || 0) === 0) ||
          item.playlist?.some((e) => bilibiliMediaUrl(e.av?.video))
        )
          candidates.delete(hash);
      }
      candidates.set(candidate.hash, candidate);
      await saveTabCandidates(tabId, candidates);
    });
  })();
  try {
    await scan.pending;
  } finally {
    scan.pending = null;
    // A scan before player initialization must not suppress the loadedmetadata retry.
    if (
      ![...(await getTabCandidates(tabId)).values()].some(
        (c) => c.is_bilibili && c.playlist?.length,
      )
    )
      scan.time = 0;
  }
}

async function scanSite(tabId, pageUrl, force = false) {
  await Promise.all([
    scanYouTube(tabId, pageUrl),
    scanBilibili(tabId, pageUrl, force),
    scanPlayers(tabId, pageUrl, force),
  ]);
}

const sourceScans = new Map(),
  playerScans = new Map(),
  requestHeaders = new Map(),
  // User-Agent/Cookie/Authorization are kept apart from the browser-download
  // headers and are only ever forwarded to the user's own ClipFeed backend.
  streamRequestHeaders = new Map(),
  // Cookie/Authorization captured for ClipFeed streaming live only in memory
  // (tabId -> canonical media URL -> headers). They are never written to
  // chrome.storage, so they cannot land on disk through the local-storage
  // fallback; a service-worker restart simply forgets them.
  streamCredentials = new Map();
const CREDENTIAL_HEADERS = new Set(["cookie", "authorization"]);
const MAX_CREDENTIAL_URLS_PER_TAB = 256;

function splitStreamHeaders(headers) {
  const plain = {},
    secret = {};
  for (const [name, value] of Object.entries(filterStreamHeaders(headers || {})))
    (CREDENTIAL_HEADERS.has(name.toLowerCase()) ? secret : plain)[name] = value;
  return { plain, secret };
}

function rememberStreamCredentials(tabId, urls, secret) {
  if (!Object.keys(secret).length) return;
  let byUrl = streamCredentials.get(tabId);
  if (!byUrl) streamCredentials.set(tabId, (byUrl = new Map()));
  for (const value of urls) {
    const key = canonicalMediaUrl(value);
    if (!key) continue;
    byUrl.delete(key);
    byUrl.set(key, { ...secret });
  }
  while (byUrl.size > MAX_CREDENTIAL_URLS_PER_TAB)
    byUrl.delete(byUrl.keys().next().value);
}

function candidateCredentialUrls(candidate) {
  return [
    candidate.master_url,
    ...(candidate.playlist || []).flatMap((entry) => [
      entry.source?.masterUrl,
      entry.source?.url,
      entry.av?.video?.url || entry.av?.video,
    ]),
    ...(candidate.source_urls || []),
  ].filter(Boolean);
}

function streamCredentialsFor(tabId, candidate) {
  const byUrl = streamCredentials.get(tabId);
  if (!byUrl) return {};
  for (const value of candidateCredentialUrls(candidate)) {
    const found = byUrl.get(canonicalMediaUrl(value));
    if (found) return { ...found };
  }
  return {};
}

function pageIdentity(url) {
  return canonicalMediaUrl(url);
}

async function discoverSource(tabId, urlValue, metadata = {}, hint = "http") {
  const url = asUrl(urlValue);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    isMediaFragment(url, metadata.type)
  )
    return null;
  const key = `${tabId}:${metadata.frameId || 0}:${canonicalMediaUrl(url)}`;
  if (sourceScans.has(key)) return sourceScans.get(key);
  const scan = (async () => {
    const current = await chrome.tabs.get(tabId);
    const pageUrl = metadata.topUrl || current.url;
    const frame =
      (await storage.get(`tab_frame_${tabId}_${metadata.frameId || 0}`))[
        `tab_frame_${tabId}_${metadata.frameId || 0}`
      ] || {};
    const meta = {
      ...((await getTabMetadata(tabId)) || {}),
      ...frame,
      ...metadata,
    };
    meta.hasDrm = Boolean(frame.hasDrm || metadata.hasDrm);
    meta.url ||= current.url;
    let description = null;
    if (
      hint !== "http" ||
      /\.m3u8|\.mpd/i.test(url.href) ||
      !/\.(?:mp4|webm|mov|m4a)(?:$)/i.test(url.pathname)
    ) {
      let rules;
      try {
        const captured = new Headers(metadata.sentHeaders || {});
        if (!captured.has("referer") && /^https?:/.test(meta.url || ""))
          captured.set("referer", meta.url);
        rules = await installHeaderRules(
          chrome.declarativeNetRequest,
          [`|${url.href}|`],
          captured,
          { initiatorDomains: [chrome.runtime.id], priority: 3 },
        );
        description = await fetchDescription(url.href, fetch, hint !== "http");
      } catch (err) {
        meta.unsupported = `Media detected, but its playlist could not be read: ${err.message}`;
      } finally {
        await rules?.remove();
      }
    }
    const candidate = makeSourceCandidate(url, meta, description);
    if (!candidate) return null;
    candidate.sent_headers = new Headers(metadata.sentHeaders || {});
    if (
      !candidate.sent_headers.has("referer") &&
      /^https?:/.test(meta.url || "")
    )
      candidate.sent_headers.set("referer", meta.url);
    if (meta.groupId) {
      candidate.group_id = meta.groupId;
      candidate.hash = `group_${hashString(meta.groupId)}`;
    }
    // Only non-secret headers (User-Agent) are persisted with the candidate;
    // Cookie/Authorization stay in memory keyed by the observed media URL.
    const { plain, secret } = splitStreamHeaders(metadata.streamHeaders);
    if (Object.keys(plain).length) candidate.stream_headers = plain;
    candidate.source_urls = candidate.source_urls.slice(0, 512);
    rememberStreamCredentials(tabId, [url.href, ...candidateCredentialUrls(candidate)], secret);
    await updateTab(tabId, async () => {
      if (
        pageIdentity((await chrome.tabs.get(tabId)).url) !==
        pageIdentity(pageUrl)
      )
        return;
      const map = await getTabCandidates(tabId);
      for (const [hash, item] of map)
        if (item.placeholder && item.frame_id === candidate.frame_id)
          map.delete(hash);
      if (addSourceCandidate(map, candidate))
        await saveTabCandidates(tabId, map);
    });
    return candidate;
  })();
  sourceScans.set(key, scan);
  try {
    return await scan;
  } finally {
    if (sourceScans.get(key) === scan) sourceScans.delete(key);
  }
}

async function scanPlayers(tabId, pageUrl, force = false) {
  if (
    youtubeVideoId(pageUrl) ||
    bilibiliVideoId(pageUrl) ||
    !/^https?:/.test(pageUrl || "")
  )
    return;
  const identity = pageIdentity(pageUrl),
    previous = playerScans.get(tabId);
  if (
    previous?.identity === identity &&
    (previous.pending || (!force && Date.now() - previous.time < 5000))
  )
    return previous.pending;
  const scan = { identity, time: Date.now() };
  playerScans.set(tabId, scan);
  scan.pending = (async () => {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: "MAIN",
      func: readPlatformPlayers,
    });
    if (platformName(pageUrl) === "Rumble")
      results.push(
        ...(await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          world: "MAIN",
          func: readRumblePlayer,
        })),
      );
    for (const frame of results) {
      const info = frame.result;
      if (
        !info ||
        pageIdentity((await chrome.tabs.get(tabId)).url) !== identity
      )
        continue;
      if (info.hasPlayer != null)
        await storeFrameMetadata(
          tabId,
          frame.frameId || 0,
          { ...info, url: info.frameUrl || info.pageUrl },
          pageUrl,
        );
      for (const group of info.groups || []) {
        for (const source of group.sources || [])
          await discoverSource(
            tabId,
            source.url,
            {
              url: group.pageUrl,
              topUrl: pageUrl,
              title: group.title,
              thumbnail_url: group.thumbnail,
              duration: group.duration,
              platform: group.platform || platformName(pageUrl),
              frameId: frame.frameId,
              groupId: `${group.platform || platformName(group.pageUrl) || "player"}:${pageIdentity(group.pageUrl)}:${group.id}`,
              ...source,
              url: group.pageUrl,
            },
            /mpegurl|dash/.test(source.type || "") ? "playlist" : "http",
          );
      }
      // Recover media buffered before extension installation/reload, including iframe players.
      for (const url of [...new Set(info.resources || [])].slice(-30)) {
        await discoverSource(
          tabId,
          url,
          {
            url: info.pageUrl,
            topUrl: pageUrl,
            frameId: frame.frameId,
            platform: platformName(pageUrl),
          },
          "http",
        );
      }
    }
  })();
  try {
    await scan.pending;
  } finally {
    scan.pending = null;
  }
}

async function storeFrameMetadata(tabId, frameId, metadata, topUrl) {
  await updateTab(tabId, async () => {
    if (
      pageIdentity((await chrome.tabs.get(tabId)).url) !== pageIdentity(topUrl)
    )
      return;
    const key = `tab_frame_${tabId}_${frameId}`;
    const registryKey = `tab_frames_${tabId}`;
    const registry = (await storage.get(registryKey))[registryKey] || [];
    if (!registry.includes(frameId))
      await storage.set({ [registryKey]: [...registry, frameId] });
    const previous = (await storage.get(key))[key];
    if (previous && pageIdentity(previous.url) === pageIdentity(metadata.url))
      metadata.hasDrm ||= previous.hasDrm;
    const stored = Object.fromEntries(
      [
        "url",
        "title",
        "thumbnail_url",
        "duration",
        "hasPlayer",
        "hasDrm",
        "frameUrl",
        "isTopFrame",
      ].map((name) => [name, metadata[name]]),
    );
    const map = await getTabCandidates(tabId);
    if (previous && pageIdentity(previous.url) !== pageIdentity(metadata.url)) {
      for (const [hash, candidate] of map)
        if ((candidate.frame_id || 0) === frameId) map.delete(hash);
    }
    await storage.set({ [key]: stored });
    if (!frameId) await saveTabMetadata(tabId, stored);
    if (metadata.hasDrm) {
      for (const candidate of map.values())
        if ((candidate.frame_id || 0) === frameId) {
          candidate.has_drm = true;
          candidate.detection_note =
            "This playback is DRM protected. A playable download is unavailable.";
        }
    }
    if (
      metadata.hasPlayer &&
      ![...map.values()].some((c) => (c.frame_id || 0) === frameId)
    ) {
      const platform = platformName(metadata.url) || platformName(topUrl);
      if (platform)
        map.set(`placeholder_${hashString(metadata.url + ":" + frameId)}`, {
          hash: `placeholder_${hashString(metadata.url + ":" + frameId)}`,
          placeholder: true,
          frame_id: frameId,
          initiator: asUrl(metadata.url),
          type: "http_playlist",
          extension: "mp4",
          libav_demuxer: "mp4",
          is_youtube: false,
          title: metadata.title,
          duration: metadata.duration || "unknown",
          thumbnail_url: asUrl(metadata.thumbnail_url),
          playlist: [],
          has_drm: Boolean(metadata.hasDrm),
          discovery_timestamp_ms: Date.now(),
          platform,
          detection_note: metadata.hasDrm
            ? "This playback is DRM protected. A playable download is unavailable."
            : "Player detected. Play the video and rescan to find accessible media. Some videos require signing in or do not expose downloadable streams.",
        });
    }
    await saveTabCandidates(tabId, map);
  });
}

async function scanPlayerConfig(details, captured) {
  const tab = await chrome.tabs.get(details.tabId);
  let rules;
  try {
    rules = await installHeaderRules(
      chrome.declarativeNetRequest,
      [`|${details.url}|`],
      new Headers(captured),
      { initiatorDomains: [chrome.runtime.id], priority: 3 },
    );
    const response = await fetch(details.url, {
      credentials: "include",
      signal: AbortSignal.timeout(15000),
    });
    const data = JSON.parse(
      new TextDecoder().decode(await readResponseBytes(response)),
    );
    const files = data.request?.files;
    if (!files) return;
    const urls = [...(files.progressive || [])];
    const hls = files.hls?.cdns?.[files.hls.default_cdn]?.url;
    const dash = files.dash?.cdns?.[files.dash.default_cdn]?.url;
    if (hls) urls.push({ url: hls, type: "application/vnd.apple.mpegurl" });
    if (dash) urls.push({ url: dash, type: "application/dash+xml" });
    for (const source of urls)
      await discoverSource(
        details.tabId,
        source.url,
        {
          ...source,
          url: details.initiator || tab.url,
          topUrl: tab.url,
          frameId: details.frameId || 0,
          groupId: `Vimeo:${data.video?.id || details.url}`,
          platform: "Vimeo",
          title: data.video?.title,
          thumbnail_url: data.video?.thumbs?.base || data.video?.thumbnail_url,
          duration: data.video?.duration,
          sentHeaders: captured,
        },
        /mpegurl|dash/.test(source.type || "") ? "playlist" : "http",
      );
  } finally {
    await rules?.remove();
  }
}

chrome.webRequest.onBeforeSendHeaders?.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const headers = {};
    const streamHeaders = {};
    for (const header of details.requestHeaders || []) {
      if (/^(Referer|Origin)$/i.test(header.name))
        headers[header.name] = header.value;
      else if (/^(User-Agent|Cookie|Authorization)$/i.test(header.name))
        streamHeaders[header.name] = header.value;
    }
    requestHeaders.set(details.requestId, headers);
    if (requestHeaders.size > 2000)
      requestHeaders.delete(requestHeaders.keys().next().value);
    if (Object.keys(streamHeaders).length) {
      streamRequestHeaders.set(details.requestId, streamHeaders);
      if (streamRequestHeaders.size > 2000)
        streamRequestHeaders.delete(streamRequestHeaders.keys().next().value);
    } else streamRequestHeaders.delete(details.requestId);
  },
  {
    urls: ["http://*/*", "https://*/*"],
    types: ["media", "xmlhttprequest", "other"],
  },
  ["requestHeaders", "extraHeaders"],
);

// Helper to access session storage with fallback to local storage
const storage = {
  async get(keys) {
    if (chrome.storage?.session) {
      let result;
      try {
        result = await chrome.storage.session.get(keys);
      } catch {
        // Fallback to local
      }
      if (result) return result;
    }
    return await chrome.storage.local.get(keys);
  },
  async set(items) {
    if (chrome.storage?.session) {
      try {
        await chrome.storage.session.set(items);
        return;
      } catch {
        // Fallback to local
      }
    }
    await chrome.storage.local.set(items);
  },
  async remove(keys) {
    if (chrome.storage?.session) {
      try {
        await chrome.storage.session.remove(keys);
      } catch {
        // Fallback to local
      }
    }
    // set() may have fallen back to local storage (e.g. session quota
    // exceeded), so always clear that copy too instead of orphaning it.
    await chrome.storage.local.remove(keys);
  },
};

const TAB_STATE_KEY = /^tab_(media|meta|frame|frames)_/;

// Per-tab state normally lives in session storage. Copies written to local
// storage by the set() fallback would otherwise survive browser restarts.
async function clearLocalTabStateFallback() {
  if (!chrome.storage?.session) return;
  const local = await chrome.storage.local.get(null);
  const keys = Object.keys(local || {}).filter((key) => TAB_STATE_KEY.test(key));
  if (keys.length) await chrome.storage.local.remove(keys);
}

// ---------------------------------------------------------
// Tab Candidate Persistence Helpers
// ---------------------------------------------------------

async function getTabCandidates(tabId) {
  const key = `tab_media_${tabId}`;
  const data = await storage.get(key);
  const rawList = data[key];
  if (!Array.isArray(rawList)) return new Map();

  const map = new Map();
  for (const item of rawList) {
    try {
      const candidate = deserialize(item);
      if (candidate?.hash) {
        map.set(candidate.hash, candidate);
      }
    } catch (err) {
      console.debug("Failed to deserialize candidate:", err);
    }
  }
  return map;
}

async function saveTabCandidates(tabId, candidateMap) {
  const key = `tab_media_${tabId}`;
  for (const candidate of candidateMap.values())
    if (candidate.source_urls) {
      candidate.source_urls = [
        ...new Set(
          candidate.source_urls.map(canonicalMediaUrl).filter(Boolean),
        ),
      ].slice(0, 512);
    }
  const running = new Set(
    [...activeTasks.values()]
      .filter((task) =>
        ["starting", "preparing", "downloading"].includes(task.status),
      )
      .map((task) => task.hash),
  );
  for (const candidate of [...candidateMap.values()].sort(
    (a, b) => a.discovery_timestamp_ms - b.discovery_timestamp_ms,
  )) {
    if (candidateMap.size <= 100) break;
    if (!running.has(candidate.hash)) candidateMap.delete(candidate.hash);
  }
  for (const candidate of candidateMap.values())
    if (candidate.stream_headers) {
      // Never persist credentials, even from older stored candidates.
      const { plain } = splitStreamHeaders(candidate.stream_headers);
      if (Object.keys(plain).length) candidate.stream_headers = plain;
      else delete candidate.stream_headers;
    }
  const serialized = Array.from(candidateMap.values()).map(serialize);
  await storage.set({ [key]: serialized });
  await updateBadge(tabId, candidateMap.size);
}

async function getTabMetadata(tabId) {
  const key = `tab_meta_${tabId}`;
  const data = await storage.get(key);
  return data[key] || null;
}

async function saveTabMetadata(tabId, metadata) {
  const key = `tab_meta_${tabId}`;
  await storage.set({ [key]: metadata });
}

async function removeTabState(tabId) {
  const key = `tab_frames_${tabId}`;
  const data = await storage.get(key);
  const frames = Array.isArray(data[key]) ? data[key] : [];
  await storage.remove([
    `tab_media_${tabId}`,
    `tab_meta_${tabId}`,
    key,
    ...frames.map((frame) => `tab_frame_${tabId}_${frame}`),
  ]);
  bilibiliScans.delete(tabId);
  playerScans.delete(tabId);
  streamCredentials.delete(tabId);
}

async function updateBadge(tabId, count) {
  try {
    const text = count > 0 ? String(count) : "";
    await chrome.action.setBadgeText({ text, tabId });
    if (count > 0) {
      await chrome.action.setBadgeBackgroundColor({ color: "#2563EB", tabId });
    }
  } catch {
    // Ignore error if tab no longer exists
  }
}

// ---------------------------------------------------------
// Extension Lifecycle
// ---------------------------------------------------------

chrome.runtime.onInstalled.addListener(async (details) => {
  const defaultSettings = {
    preferred_quality: 1080,
    hls_parallel_downloads: DEFAULT_PARALLEL_DOWNLOADS,
    preferred_av_muxer: "mp4",
    naming_template: "%title",
    download_subdir: "",
    save_as: false,
    keep_downloaded_videos: true,
    filter_small_files: true,
  };

  const existing = await chrome.storage.local.get("settings");
  if (!existing?.settings) {
    await chrome.storage.local.set({ settings: defaultSettings });
  }
  try {
    // Persist normalized ClipFeed defaults so every page sees the same address.
    await saveClipFeedSettings(chrome.storage.local, {});
  } catch (err) {
    console.debug("ClipFeed settings initialization:", err);
  }
  installContextMenus();
  if (details.reason === "update") {
    const cached = await storage.get(null);
    const keys = Object.keys(cached).filter((key) => TAB_STATE_KEY.test(key));
    if (keys.length) await storage.remove(keys);
    await clearLocalTabStateFallback();
  }

  console.log("ClipFeed Companion installed successfully.");
});

// ---------------------------------------------------------
// Network Interception for Media Discovery
// ---------------------------------------------------------

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const url = details.url;
    if (
      !url ||
      url.startsWith("chrome-extension://") ||
      url.startsWith("chrome://")
    )
      return;

    const response = {
      statusCode: details.statusCode,
      tabId: details.tabId,
      type: details.type,
      initiator: details.initiator,
      url: details.url,
      responseHeaders: details.responseHeaders,
    };

    // Bilibili buffering/backup-CDN URLs describe tracks of one video, not separate downloads.
    if (bilibiliMediaUrl(url)) {
      void chrome.tabs
        .get(details.tabId)
        .then((tab) => {
          if (bilibiliVideoId(tab.url))
            return scanBilibili(details.tabId, tab.url);
          return null;
        })
        .catch((err) => console.debug("Bilibili playback detection:", err));
      const host = asUrl(details.initiator)?.hostname || "";
      if (
        /\.m4s$/i.test(asUrl(url)?.pathname || "") ||
        host === "bilibili.com" ||
        host.endsWith(".bilibili.com")
      )
        return;
    }

    const youtubeFormat = youtubeFormatFromResponse(response);
    if (youtubeFormat) {
      void updateTab(details.tabId, async () => {
        const tab = await chrome.tabs.get(details.tabId);
        const videoId = youtubeVideoId(tab.url);
        if (!videoId) return;
        const candidates = await getTabCandidates(details.tabId);
        const previous = [...candidates.values()].find(
          (c) => c.is_youtube && c.video_id === videoId,
        );
        // Require current-page metadata before associating a playback request with a tab.
        const metadata = await getTabMetadata(details.tabId);
        if (youtubeVideoId(metadata?.url) !== videoId) return;
        const candidate = makeYouTubeCandidate(
          {
            videoId,
            pageUrl: tab.url,
            title: previous?.title || metadata?.title,
            thumbnail: previous?.thumbnail_url?.href || metadata?.thumbnail_url,
            duration: "unknown",
            formats: [youtubeFormat],
          },
          previous,
        );
        candidate.frame_id = 0;
        candidate.platform = "YouTube";
        candidate.has_drm ||= metadata?.hasDrm || previous?.has_drm;
        if (candidate.has_drm)
          candidate.detection_note =
            "This playback is DRM protected. A playable download is unavailable.";
        for (const [hash, item] of candidates)
          if (item.placeholder && (item.frame_id || 0) === 0)
            candidates.delete(hash);
        candidates.set(candidate.hash, candidate);
        await saveTabCandidates(details.tabId, candidates);
      }).catch((err) => console.debug("YouTube playback detection:", err));
      return;
    }
    const headers = new Headers(
      (details.responseHeaders || [])
        .filter((h) => h.value)
        .map((h) => [h.name, h.value]),
    );
    const captured = requestHeaders.get(details.requestId) || {};
    requestHeaders.delete(details.requestId);
    const capturedStream = streamRequestHeaders.get(details.requestId) || {};
    streamRequestHeaders.delete(details.requestId);
    if (isMediaFragment(url, headers.get("content-type"))) return;
    // The runtime supplies generic parsing for specialized sites as well as ordinary websites.
    const attempts = responseDetectionPlan(response, {
      siteExtractorDomains: new Set(),
    });
    if (!attempts?.length) return;
    if (attempts.some((attempt) => attempt.kind === "site-config")) {
      void scanPlayerConfig(details, captured).catch((err) =>
        console.debug("Player configuration scan:", err),
      );
      return;
    }
    const hint =
      attempts.find((a) => a.kind === "hls" || a.kind === "dash")?.kind ||
      "http";
    void discoverSource(
      details.tabId,
      url,
      {
        url: details.initiator,
        frameId: details.frameId || 0,
        type: headers.get("content-type"),
        sentHeaders: captured,
        streamHeaders: capturedStream,
      },
      hint,
    ).catch((err) => console.debug("Media discovery:", err));
  },
  {
    urls: ["http://*/*", "https://*/*"],
    types: ["media", "xmlhttprequest", "other", "main_frame"],
  },
  ["responseHeaders"],
);

// ---------------------------------------------------------
// Tab Event Listeners (Lifecycle & Navigation)
// ---------------------------------------------------------

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  // Clear candidate cache when navigating to a new URL
  if (changeInfo.status === "loading" && changeInfo.url) {
    await updateTab(tabId, async () => {
      await removeTabState(tabId);
      await updateBadge(tabId, 0);
    });
    bilibiliScans.delete(tabId);
  }
  if (changeInfo.url && changeInfo.status !== "loading") {
    await updateTab(tabId, async () => {
      const metadata = await getTabMetadata(tabId);
      const previousId = youtubeVideoId(metadata?.url);
      const candidates = await getTabCandidates(tabId);
      const nextId = youtubeVideoId(changeInfo.url);
      const previousBilibiliId = bilibiliVideoId(metadata?.url);
      const nextBilibiliId = bilibiliVideoId(changeInfo.url);
      if (
        (metadata?.url &&
          pageIdentity(metadata.url) !== pageIdentity(changeInfo.url)) ||
        (previousId && previousId !== nextId) ||
        (previousBilibiliId && previousBilibiliId !== nextBilibiliId) ||
        [...candidates.values()].some(
          (c) =>
            (c.is_youtube && c.video_id !== nextId) ||
            (c.is_bilibili && c.video_id !== nextBilibiliId),
        )
      ) {
        await removeTabState(tabId);
        await updateBadge(tabId, 0);
      }
    });
  }
  if (changeInfo.url || changeInfo.status === "complete") {
    try {
      await scanSite(tabId, changeInfo.url || tab?.url);
    } catch (err) {
      console.debug("YouTube navigation scan:", err);
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  bilibiliScans.delete(tabId);
  await updateTab(tabId, () => removeTabState(tabId));
});

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  const candidates = await getTabCandidates(activeInfo.tabId);
  await updateBadge(activeInfo.tabId, candidates.size);
});

// ---------------------------------------------------------
// Browser Downloads Listener (Progress & State)
// ---------------------------------------------------------

chrome.downloads.onChanged.addListener((change) => {
  if (!change.state) return;
  return updateTasks(async () => {
    await loadTasks();
    for (const task of activeTasks.values())
      if (task.browserId === change.id) {
        if (["complete", "interrupted"].includes(change.state.current)) {
          task.status = change.state.current;
          task.progress = task.status === "complete" ? 100 : task.progress;
          task.error =
            change.error?.current ||
            (task.status === "interrupted" ? "Download interrupted" : null);
          await cleanupTask(task);
        }
      }
    await saveTasks();
  }).catch((err) => console.debug("Download state update:", err));
});

// Start in-browser processing of a detected candidate. The finished file is
// saved by Chrome ("browser") or uploaded to the ClipFeed library ("clipfeed").
async function startDownloadTask(message, destination = "browser", clipfeed = {}) {
  return updateTasks(async () => {
    const { tabId, hash, audioOnly, saveAs, customTitle } = message;
    const map = await getTabCandidates(tabId),
      candidate = map.get(hash);
    if (!candidate)
      throw new Error("Selected video candidate was not found");
    let index = message.variantIndex ?? 0;
    if (message.variantKey != null) {
      index = candidate.playlist.findIndex(
        (entry, idx) =>
          String(entry.key || entry.itag || idx) ===
          String(message.variantKey),
      );
      if (index < 0)
        throw new Error(
          "The selected quality is no longer available. Rescan and select a quality again.",
        );
    }
    const reason = downloadError(candidate, index, audioOnly);
    if (reason) return { success: false, error: reason };
    const entry = candidate.playlist[index];
    const toClipFeed = destination === "clipfeed";
    const key = `${hash}:${entry.key || entry.itag || index}:${Boolean(audioOnly)}${toClipFeed ? ":clipfeed" : ""}`;
    await reconcileTasks();
    const existing = [...activeTasks.values()].find(
      (task) =>
        task.key === key &&
        ["starting", "preparing", "downloading"].includes(task.status),
    );
    if (existing)
      return { success: true, task: existing, duplicate: true };
    const metadata = (await getTabMetadata(tabId)) || {};
    const { settings = {} } = await chrome.storage.local.get("settings");
    const naming = buildFilename(candidate, metadata);
    let source = entry.source || {
      kind: "direct",
      url: asUrl(entry.av.video?.url || entry.av.video)?.href,
      audioUrl: entry.av.audio
        ? asUrl(entry.av.audio.url || entry.av.audio)?.href
        : null,
    };
    if (source.kind === "hls" && source.masterUrl)
      source = {
        ...source,
        url: source.masterUrl,
        variantUrl: source.url,
      };
    const remoteBehaviours = deserialize(settings.remote_behaviours);
    const carriesQuery = typeof remoteBehaviours?.websites?.has === "function" &&
      hasSiteBehaviour({ ...settings, remote_behaviours: remoteBehaviours },
        "CARRY_GET_PARAM_WEBSITES", source.url);
    source = {
      ...source,
      carryGetParams: Boolean(source.carryGetParams ?? source.carry_get_params ?? carriesQuery),
    };
    if (!source.url || !/^https?:/.test(source.url))
      throw new Error("No accessible media URL was found");
    const taskId = `download_${crypto.randomUUID()}`;
    const filename = downloadFilename({
      good_basename: sanitizeFilename(customTitle || naming.basename),
      extension: audioOnly
        ? "m4a"
        : entry.demuxer === "webm"
          ? "webm"
          : "mp4",
      subdir: settings.download_subdir || naming.subdir || "",
    });
    const record = {
      id: taskId,
      browserId: null,
      sourceUrl: source.url,
      pageUrl: candidate.initiator?.href || metadata.url || "",
      key,
      tabId,
      hash,
      variantKey: entry.key || entry.itag || index,
      audioOnly: Boolean(audioOnly),
      filename,
      saveAs: Boolean(saveAs ?? settings.save_as),
      parallelDownloads: normalizeParallelDownloads(settings.hls_parallel_downloads),
      status: "starting",
      progress: null,
      startedAt: Date.now(),
      requestHeaders: [...new Headers(candidate.sent_headers || {})],
      ruleIds: [],
      headerScopes: [],
      ...(toClipFeed ? {
        destination: "clipfeed",
        clipfeedBackendUrl: clipfeed.backendUrl,
      } : {}),
    };
    activeTasks.set(taskId, record);
    await saveTasks();
    try {
      await ensureOffscreen();
      const headers = new Headers(record.requestHeaders);
      if (!headers.has("referer"))
        headers.set(
          "referer",
          candidate.initiator?.href || metadata.url || "",
        );
      record.requestHeaders = [...headers];
      // Initial sources are narrow exact rules. Nested segment requests add extension-only scopes.
      const urls = [source.url, source.audioUrl].filter(Boolean);
      const rules = await installHeaderRules(
        chrome.declarativeNetRequest,
        urls.map((url) => `|${url}|`),
        headers,
        { initiatorDomains: [chrome.runtime.id], priority: 4 },
      );
      record.ruleIds = rules.ids;
      record.processed = true;
      record.status = "preparing";
      record.preparation = {
        phase: "fetching",
        bytesReceived: 0,
        bytesTotal: null,
        resourcesCompleted: 0,
        resourcesTotal: null,
      };
      await saveTasks();
      const result = await chrome.runtime.sendMessage({
        target: "offscreen",
        type: "PROCESS_MEDIA",
        taskId,
        source,
        url: source.url,
        urlAudio: source.audioUrl,
        audioOnly: Boolean(audioOnly),
        throttle: Boolean(source.throttle ?? (candidate.is_youtube && settings.youtube_throttle !== false)),
        parallelDownloads: record.parallelDownloads,
        ...(toClipFeed ? {
          destination: "clipfeed",
          upload: {
            backendUrl: clipfeed.backendUrl,
            title: sanitizeFilename(customTitle || naming.basename),
            sourceUrl: isHttpUrl(record.pageUrl) ? record.pageUrl : null,
            maxBytes: clipfeed.maxBytes ?? null,
          },
        } : {}),
      });
      if (!result?.success)
        throw new Error(
          result?.error || "Unable to start media processing",
        );
      await saveTasks();
      return { success: true, task: record };
    } catch (err) {
      record.status = "interrupted";
      record.error = err.message;
      await cleanupTask(record);
      await saveTasks();
      throw err;
    }
  });
}

// ---------------------------------------------------------
// ClipFeed integration
// ---------------------------------------------------------

const CLIPFEED_LAST_ACTION_KEY = "clipfeed_last_action";
let clipfeedInfoCache = null;

async function cachedBackendInfo(settings, { refresh = false } = {}) {
  const now = Date.now();
  if (
    !refresh &&
    clipfeedInfoCache?.backendUrl === settings.backendUrl &&
    now - clipfeedInfoCache.time < 30000
  )
    return clipfeedInfoCache.info;
  try {
    const info = await getBackendInfo(settings.backendUrl);
    clipfeedInfoCache = { backendUrl: settings.backendUrl, info, time: now };
    return info;
  } catch (err) {
    clipfeedInfoCache = null;
    throw err;
  }
}

async function clipfeedSettings() {
  const settings = await loadClipFeedSettings(chrome.storage.local);
  if (!settings.enabled)
    throw new ClipFeedError("ClipFeed is turned off. Turn it on in ClipFeed settings.", { code: "disabled" });
  return settings;
}

async function recordClipFeedAction(ok, message, extra = {}) {
  try {
    await chrome.storage.local.set({
      [CLIPFEED_LAST_ACTION_KEY]: { ok, message, at: Date.now(), ...extra },
    });
  } catch {
    /* Status reporting is best effort. */
  }
}

// The popup said "Preparing... then uploading"; report the real outcome.
async function reportClipFeedTaskFailure(task) {
  if (task?.destination !== "clipfeed") return;
  await recordClipFeedAction(false, `Could not save to ClipFeed: ${task.error || "media processing failed."}`, { taskId: task.id });
}

async function openExtensionTab(url, openerTab) {
  if (!chrome.tabs?.create) return;
  await chrome.tabs.create({
    url,
    ...(openerTab?.index != null ? { index: openerTab.index + 1 } : {}),
    ...(openerTab?.id != null ? { openerTabId: openerTab.id } : {}),
  });
}

async function openPlayer(session, settings, { open = true, openerTab } = {}) {
  const url = playerUrl(session, {
    backendUrl: settings.backendUrl,
    getURL: chrome.runtime.getURL,
  });
  if (open) await openExtensionTab(url, openerTab);
  return url;
}

function streamMessage(session, record) {
  const live = session?.is_live ? "Live stream" : "Stream";
  return record || session?.recording
    ? `${live} started in ClipFeed and is recording to the library.`
    : `${live} started in ClipFeed.`;
}

async function startClipFeedStream(body, settings, options = {}) {
  const session = await createStream(body, { backendUrl: settings.backendUrl });
  const url = await openPlayer(session, settings, options);
  const message = streamMessage(session, body.record);
  await recordClipFeedAction(true, message, { sessionId: session.id });
  return { success: true, session, playerUrl: url, message };
}

function candidateHeaders(tabId, candidate) {
  return {
    ...Object.fromEntries(new Headers(candidate.sent_headers || {})),
    ...splitStreamHeaders(candidate.stream_headers).plain,
    ...streamCredentialsFor(tabId, candidate),
  };
}

async function clipfeedCandidate(message) {
  const map = await getTabCandidates(message.tabId);
  const candidate = map.get(message.hash);
  if (!candidate) throw new Error("Selected video candidate was not found");
  const metadata = (await getTabMetadata(message.tabId)) || {};
  return { candidate, metadata };
}

// Mirrors startDownloadTask's variant selection.
function selectedVariantIndex(candidate, message) {
  if (message.variantKey == null) return message.variantIndex ?? 0;
  return (candidate.playlist || []).findIndex(
    (entry, idx) =>
      String(entry.key || entry.itag || idx) === String(message.variantKey),
  );
}

function browserCanProcessVariant(candidate, message) {
  const index = selectedVariantIndex(candidate, message);
  return index >= 0 && !downloadError(candidate, index);
}

async function sendMediaToClipFeed(message) {
  const settings = await clipfeedSettings();
  const { candidate, metadata } = await clipfeedCandidate(message);
  const live = Boolean(candidate.live || candidate.duration === "live");
  if (live)
    return { success: false, error: "This is a live stream. Use Record live to save it to ClipFeed." };
  // Decide with the variant that will actually be processed, so media the
  // browser cannot download falls back to a server-side page download
  // exactly like the popup card advertised.
  const route = clipfeedRoute(candidate, {
    pageUrl: metadata.url || message.pageUrl,
    variantKey: message.variantKey,
    browserDownloadable: browserCanProcessVariant(candidate, message),
  });
  if (route.library === "page") {
    const videos = await sendPageToLibrary(
      route.pageUrl,
      message.quality || settings.defaultQuality,
      { backendUrl: settings.backendUrl },
    );
    const text = "Sent to ClipFeed. It is downloading into your library.";
    await recordClipFeedAction(true, text);
    return { success: true, mode: "page", videos, message: text };
  }
  if (route.library !== "upload")
    return { success: false, error: route.reason || "ClipFeed cannot save this media." };
  // Fail early with a clear message when ClipFeed is not running.
  const info = await cachedBackendInfo(settings);
  const result = await startDownloadTask(
    { ...message, audioOnly: false, saveAs: false },
    "clipfeed",
    { backendUrl: settings.backendUrl, maxBytes: info?.limits?.max_upload_bytes ?? null },
  );
  if (result?.success)
    return {
      ...result,
      mode: "upload",
      message: result.duplicate
        ? "This video is already being sent to ClipFeed"
        : "Preparing the video in the browser, then uploading it to ClipFeed...",
    };
  return result;
}

async function streamMediaInClipFeed(message, sender) {
  const settings = await clipfeedSettings();
  const { candidate, metadata } = await clipfeedCandidate(message);
  if (candidate.has_drm)
    return { success: false, error: "DRM-protected playback is not supported by ClipFeed." };
  const body = streamRequestForMedia(candidate, {
    pageUrl: metadata.url || message.pageUrl,
    variantKey: message.variantKey,
    headers: candidateHeaders(message.tabId, candidate),
    quality: message.quality || settings.defaultQuality,
    record: Boolean(message.record),
    title: message.customTitle || buildFilename(candidate, metadata).basename,
    userAgent: globalThis.navigator?.userAgent,
  });
  return startClipFeedStream(body, settings, {
    open: message.open !== false,
    openerTab: sender?.tab,
  });
}

// "Save to ClipFeed" on a live page: a well-known live address, or the page
// itself when the tab has a detected live stream.
async function contextTargetIsLive(target, tab) {
  if (isLivePageUrl(target.url)) return true;
  if (target.source !== "page" || tab?.id == null) return false;
  try {
    return [...(await getTabCandidates(tab.id)).values()].some(isLiveMedia);
  } catch {
    return false;
  }
}

async function handleContextMenuClick(info, tab) {
  const action = info.menuItemId;
  if (action !== "clipfeed-save" && action !== "clipfeed-stream") return;
  try {
    const settings = await clipfeedSettings();
    const target = contextMenuTarget(info, tab);
    if (!target) throw new ClipFeedError("Only http(s) pages, links and videos can be sent to ClipFeed.");
    if (action === "clipfeed-save" && await contextTargetIsLive(target, tab)) {
      // A live page cannot be downloaded into the library; record it instead,
      // exactly like the popup's Record live.
      const body = streamRequestForPage(target.url, {
        title: target.source === "page" ? tab?.title : null,
        quality: settings.defaultQuality,
        record: true,
        isLive: true,
      });
      await startClipFeedStream(body, settings, { openerTab: tab });
    } else if (action === "clipfeed-save") {
      await sendPageToLibrary(target.url, settings.defaultQuality, {
        backendUrl: settings.backendUrl,
      });
      await recordClipFeedAction(true, `Sent to ClipFeed: ${target.url}`);
    } else {
      const body = streamRequestForTarget(target, {
        title: target.source === "page" ? tab?.title : null,
        quality: settings.defaultQuality,
      });
      await startClipFeedStream(body, settings, { openerTab: tab });
    }
  } catch (err) {
    console.debug("ClipFeed context menu:", err);
    await recordClipFeedAction(false, err.message || "ClipFeed request failed.");
    if (tab?.id != null) {
      try {
        await chrome.action.setBadgeText({ text: "!", tabId: tab.id });
        await chrome.action.setBadgeBackgroundColor({ color: "#DC2626", tabId: tab.id });
      } catch {
        /* Tab closed. */
      }
    }
  }
}

function installContextMenus() {
  if (!chrome.contextMenus?.create) return;
  const create = () => {
    for (const [id, title] of [
      ["clipfeed-save", "Save to ClipFeed"],
      ["clipfeed-stream", "Stream in ClipFeed"],
    ])
      chrome.contextMenus.create(
        {
          id,
          title,
          contexts: ["page", "link", "video"],
          documentUrlPatterns: ["http://*/*", "https://*/*"],
        },
        () => void chrome.runtime.lastError,
      );
  };
  if (chrome.contextMenus.removeAll) chrome.contextMenus.removeAll(create);
  else create();
}

chrome.contextMenus?.onClicked?.addListener((info, tab) => {
  void handleContextMenuClick(info, tab);
});
chrome.runtime.onStartup?.addListener(() => {
  installContextMenus();
  // Tab ids restart with the browser; drop per-tab copies that storage.set
  // had to write to local storage because session storage rejected them.
  void clearLocalTabStateFallback().catch((err) =>
    console.debug("Tab state cleanup:", err),
  );
});

async function clipfeedStatus(refresh) {
  const settings = await loadClipFeedSettings(chrome.storage.local);
  const { [CLIPFEED_LAST_ACTION_KEY]: lastAction = null } =
    await chrome.storage.local.get(CLIPFEED_LAST_ACTION_KEY);
  const status = { success: true, settings, lastAction, connected: false, info: null, frontendUrl: settings.frontendUrl, error: null };
  if (!settings.enabled) return status;
  try {
    const info = await cachedBackendInfo(settings, { refresh });
    return { ...status, connected: true, info, frontendUrl: frontendUrlFor(settings, info) };
  } catch (err) {
    return { ...status, error: err.message };
  }
}

async function clipfeedMessage(message, sender) {
  switch (message.type) {
    case "CLIPFEED_SAVE_SETTINGS": {
      const settings = await saveClipFeedSettings(chrome.storage.local, message.settings || {});
      clipfeedInfoCache = null;
      return { success: true, settings };
    }
    case "CLIPFEED_STATUS":
      return clipfeedStatus(Boolean(message.refresh));
    case "CLIPFEED_DETECT": {
      const current = await loadClipFeedSettings(chrome.storage.local);
      const { backendUrl, info } = await detectBackend({
        saved: message.backendUrl || current.backendUrl,
      });
      const patch = { backendUrl };
      if (!current.frontendUrl && info.frontend_url) patch.frontendUrl = info.frontend_url;
      const settings = await saveClipFeedSettings(chrome.storage.local, patch);
      clipfeedInfoCache = { backendUrl, info, time: Date.now() };
      return { success: true, settings, info, backendUrl };
    }
    case "CLIPFEED_SEND_PAGE": {
      const settings = await clipfeedSettings();
      if (!isHttpUrl(message.pageUrl))
        return { success: false, error: "Only http(s) pages can be saved to ClipFeed." };
      const videos = await sendPageToLibrary(
        message.pageUrl,
        message.quality || settings.defaultQuality,
        { backendUrl: settings.backendUrl },
      );
      const text = "Sent to ClipFeed. It is downloading into your library.";
      await recordClipFeedAction(true, text);
      return { success: true, videos, message: text };
    }
    case "CLIPFEED_STREAM_PAGE": {
      const settings = await clipfeedSettings();
      const body = streamRequestForPage(message.pageUrl, {
        title: message.title,
        quality: message.quality || settings.defaultQuality,
        record: Boolean(message.record),
        isLive: typeof message.isLive === "boolean" ? message.isLive : null,
      });
      return startClipFeedStream(body, settings, {
        open: message.open !== false,
        openerTab: sender?.tab,
      });
    }
    case "CLIPFEED_SEND_MEDIA":
      return sendMediaToClipFeed(message);
    case "CLIPFEED_STREAM_MEDIA":
      return streamMediaInClipFeed(message, sender);
    case "CLIPFEED_LIST_STREAMS": {
      const settings = await clipfeedSettings();
      const sessions = await listStreams({ backendUrl: settings.backendUrl });
      return { success: true, sessions: Array.isArray(sessions) ? sessions : [] };
    }
    case "CLIPFEED_STOP_STREAM": {
      const settings = await clipfeedSettings();
      await stopStream(message.sessionId, { backendUrl: settings.backendUrl });
      return { success: true, message: "Stream stopped" };
    }
    case "CLIPFEED_START_RECORDING": {
      const settings = await clipfeedSettings();
      const session = await startRecording(message.sessionId, { backendUrl: settings.backendUrl });
      return { success: true, session, message: "Recording to the ClipFeed library" };
    }
    case "CLIPFEED_STOP_RECORDING": {
      const settings = await clipfeedSettings();
      const session = await stopRecording(message.sessionId, { backendUrl: settings.backendUrl });
      return { success: true, session, message: "Recording stopped. ClipFeed is finishing the file." };
    }
    case "CLIPFEED_OPEN_PLAYER": {
      const settings = await clipfeedSettings();
      const url = await openPlayer({ id: message.sessionId }, settings, { openerTab: sender?.tab });
      return { success: true, playerUrl: url };
    }
    case "CLIPFEED_OPEN_APP": {
      const settings = await loadClipFeedSettings(chrome.storage.local);
      const info = await cachedBackendInfo(settings).catch(() => null);
      const frontend = frontendUrlFor(settings, info);
      const url = message.videoId
        ? appVideoUrl(message.videoId, frontend)
        : message.sessionId
          ? appWatchUrl(message.sessionId, frontend)
          : frontend || null;
      if (!url)
        return { success: false, error: "Set the ClipFeed app address in ClipFeed settings to open the app." };
      await chrome.tabs.create({ url });
      return { success: true, url };
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------
// Message Handler (Popup & Content Scripts)
// ---------------------------------------------------------

// Extension pages allowed to drive ClipFeed and read detected media. Content
// scripts run in every web frame, so their messages (sender.url is the web
// page) must never reach handlers that change the backend address or forward
// captured Cookie/Authorization headers.
const TRUSTED_SENDER_PAGES = new Set(["/popup/popup.html", "/player/player.html"]);

function isTrustedExtensionPage(sender) {
  if (!sender || sender.id !== chrome.runtime.id || typeof sender.url !== "string")
    return false;
  try {
    const url = new URL(sender.url);
    const base = new URL(chrome.runtime.getURL(""));
    // chrome-extension: is not a special scheme, so compare protocol and host
    // (URL.origin is "null" for every such URL).
    return (
      url.protocol === base.protocol &&
      url.host === base.host &&
      TRUSTED_SENDER_PAGES.has(url.pathname)
    );
  } catch {
    return false;
  }
}

function requiresTrustedSender(type) {
  return (
    type === "GET_TAB_MEDIA" ||
    (typeof type === "string" && type.startsWith("CLIPFEED_"))
  );
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target === "offscreen") return;
  const handler = async () => {
    if (requiresTrustedSender(message?.type) && !isTrustedExtensionPage(sender))
      return { success: false, error: "Invalid sender" };
    switch (message.type) {
      case "PAGE_METADATA": {
        const tabId = sender.tab?.id;
        if (tabId == null) return { success: false };
        const frameId = sender.frameId || 0;
        const metadata = message.data || {};
        const tab = await chrome.tabs.get(tabId);
        if (!frameId && pageIdentity(metadata.url) !== pageIdentity(tab.url))
          return { success: false };
        await storeFrameMetadata(tabId, frameId, metadata, tab.url);
        if (!youtubeVideoId(tab.url) && !bilibiliVideoId(tab.url)) {
          for (const item of metadata.domMedia || [])
            await discoverSource(tabId, item.url, {
              ...metadata,
              ...item,
              thumbnail_url: item.poster || metadata.thumbnail_url,
              topUrl: tab.url,
              frameId,
              platform: platformName(metadata.url) || platformName(tab.url),
              url: metadata.url,
            });
        }
        try {
          await scanSite(tabId, tab.url);
        } catch (err) {
          console.debug("Player scan:", err);
        }
        return { success: true };
      }

      case "RESCAN_TAB": {
        const tabId = message.tabId;
        if (!bilibiliScans.get(tabId)?.pending) bilibiliScans.delete(tabId);
        if (!playerScans.get(tabId)?.pending) playerScans.delete(tabId);
        try {
          // RESCAN_PAGE now publishes and awaits PAGE_METADATA before replying.
          const result = await chrome.tabs.sendMessage(tabId, {
            type: "RESCAN_PAGE",
          });
          if (result?.success === false)
            throw new Error(result.error || "Page scan failed");
        } catch {
          // Recover tabs opened before an extension reload/install.
          await chrome.scripting.executeScript({
            target: { tabId, allFrames: true },
            files: ["content/content.js"],
          });
          await chrome.tabs.sendMessage(tabId, { type: "RESCAN_PAGE" });
        }
        await scanSite(tabId, (await chrome.tabs.get(tabId)).url);
        return { success: true };
      }

      case "GET_DOWNLOAD_TASKS": {
        // Downloads belong to the extension, even after their source tab changes.
        return updateTasks(async () => {
          await reconcileTasks();
          return {
            success: true,
            activeTasks: Array.from(activeTasks.values()),
          };
        });
      }

      case "GET_TAB_MEDIA": {
        const tabId = message.tabId;
        const pageUrl = asUrl(message.pageUrl);
        const sortMode = message.sortMode || "SMART";

        const candidateMap = await getTabCandidates(tabId);
        const metadata = await getTabMetadata(tabId);
        const sortedList = orderMedia(candidateMap, pageUrl, sortMode);
        // The popup fetches its global queue separately; other callers retain
        // the original response with reconciled tasks for this tab.
        const includeTasks = message.includeTasks !== false;
        if (includeTasks) await updateTasks(reconcileTasks);

        // Map candidates to plain JSON for popup view
        const items = sortedList.map((media) => {
          const naming = buildFilename(media, metadata || { url: pageUrl });
          const live = Boolean(media.live || media.duration === "live");
          const route = clipfeedRoute(media, {
            pageUrl: metadata?.url || pageUrl?.href,
            // Live is routed to ClipFeed recording instead of a browser file.
            browserDownloadable: (media.playlist || []).some(
              (_, idx) => !downloadError({ ...media, live: false, duration: live ? "unknown" : media.duration }, idx),
            ),
          });
          return {
            hash: media.hash,
            type: media.type,
            title: naming.basename,
            thumbnail_url:
              media.thumbnail_url?.href || metadata?.thumbnail_url || null,
            duration: media.duration,
            extension: media.extension || "mp4",
            is_youtube: media.is_youtube,
            is_bilibili: Boolean(media.is_bilibili),
            platform: media.platform || platformName(media.initiator),
            has_drm: Boolean(media.has_drm),
            live,
            page_url: route.pageUrl,
            clipfeed: {
              library: route.library,
              stream: route.stream,
              reason: route.reason,
            },
            detection_note: media.detection_note || null,
            downloadable: (media.playlist || []).some(
              (_, idx) => !downloadError(media, idx),
            ),
            audio_downloadable: (media.playlist || []).some(
              (_, idx) => !downloadError(media, idx, true),
            ),
            variants: (media.playlist || []).map((entry, idx) => ({
              index: idx,
              key: entry.key || entry.itag || idx,
              codecs: entry.codecs || null,
              height: entry.quality?.size?.height || null,
              bitrate: entry.quality?.bitrate || null,
              demuxer: entry.demuxer || "mp4",
              size: entry.size || null,
              url: entry.av?.video
                ? asUrl(entry.av.video.url || entry.av.video)?.href
                : null,
              downloadable: !downloadError(media, idx),
              download_reason: downloadError(media, idx),
              audio_downloadable: !downloadError(media, idx, true),
              audio_download_reason: downloadError(media, idx, true),
            })),
            url: media.playlist?.[0]?.av?.video
              ? asUrl(
                  media.playlist[0].av.video.url || media.playlist[0].av.video,
                )?.href
              : media.master_url?.href || media.initiator?.href || null,
          };
        });

        return {
          success: true,
          media: items,
          metadata,
          ...(includeTasks ? {
            activeTasks: Array.from(activeTasks.values()).filter(
              (t) => t.tabId === tabId || t.tabId == null,
            ),
          } : {}),
        };
      }

      case "CLEAR_TAB_MEDIA": {
        const tabId = message.tabId;
        await updateTab(tabId, async () => {
          await removeTabState(tabId);
          await updateBadge(tabId, 0);
        });
        bilibiliScans.delete(tabId);
        playerScans.delete(tabId);
        return { success: true };
      }

      case "START_DOWNLOAD": {
        return startDownloadTask(message);
      }

      case "MEDIA_FETCH_HEADERS": {
        if (sender.url !== chrome.runtime.getURL("offscreen/offscreen.html"))
          return { success: false, error: "Invalid media sender" };
        return updateTasks(async () => {
          await loadTasks();
          const task = activeTasks.get(message.taskId),
            url = asUrl(message.resourceUrl);
          if (
            !task ||
            task.status !== "preparing" ||
            !url ||
            !["http:", "https:"].includes(url.protocol)
          )
            return { success: false, error: "Media task is no longer active" };
          const scope =
            url.origin +
            url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1);
          task.headerScopes ||= [];
          if (!task.headerScopes.includes(scope)) {
            const existing =
              await chrome.declarativeNetRequest.getSessionRules();
            const used = new Set(existing.map((rule) => rule.id));
            let id;
            do {
              id = Math.ceil(Math.random() * 100000000);
            } while (used.has(id));
            await chrome.declarativeNetRequest.updateSessionRules({
              addRules: [
                {
                  id,
                  priority: 2,
                  action: {
                    type: "modifyHeaders",
                    requestHeaders: (task.requestHeaders || []).map(
                      ([header, value]) => ({
                        operation: "set",
                        header,
                        value,
                      }),
                    ),
                  },
                  condition: {
                    urlFilter: `|${scope}`,
                    resourceTypes: ["xmlhttprequest"],
                    initiatorDomains: [chrome.runtime.id],
                  },
                },
              ],
            });
            task.ruleIds.push(id);
            task.headerScopes.push(scope);
            await saveTasks();
          }
          return { success: true };
        });
      }

      case "MEDIA_PROGRESS": {
        if (sender.url !== chrome.runtime.getURL("offscreen/offscreen.html"))
          return { success: false, error: "Invalid media sender" };
        return updateTasks(async () => {
          await loadTasks();
          const task = activeTasks.get(message.taskId);
          if (!task || task.status !== "preparing")
            return { success: false, error: "Task is no longer processing" };
          const progress = message.preparation;
          const count = (value) => Number.isSafeInteger(value) && value >= 0;
          if (
            !Number.isSafeInteger(message.sequence) || message.sequence <= 0 ||
            !["fetching", "assembling", "processing", "validating", "uploading"].includes(progress?.phase) ||
            !count(progress.bytesReceived) || !count(progress.resourcesCompleted) ||
            !(progress.bytesTotal === null || count(progress.bytesTotal)) ||
            !(progress.resourcesTotal === null || count(progress.resourcesTotal))
          )
            return { success: false, error: "Invalid media progress" };
          if (message.sequence <= (task.preparationSequence || 0))
            return { success: true, ignored: true };
          task.preparationSequence = message.sequence;
          task.preparation = {
            phase: progress.phase,
            bytesReceived: progress.bytesReceived,
            bytesTotal: progress.bytesTotal,
            resourcesCompleted: progress.resourcesCompleted,
            resourcesTotal: progress.resourcesTotal,
          };
          task.progress = ["fetching", "uploading"].includes(progress.phase) && progress.bytesTotal > 0
            ? Math.min(100, Math.floor(100 * progress.bytesReceived / progress.bytesTotal))
            : null;
          await saveTasks();
          return { success: true };
        });
      }

      case "MEDIA_PREPARED":
      case "MEDIA_FAILED": {
        if (sender.url !== chrome.runtime.getURL("offscreen/offscreen.html"))
          return { success: false, error: "Invalid media sender" };
        return updateTasks(async () => {
          await loadTasks();
          const task = activeTasks.get(message.taskId);
          if (!task || task.status !== "preparing")
            return { success: false, error: "Task is no longer processing" };
          try {
            if (message.type === "MEDIA_FAILED")
              throw new Error(message.error || "Media processing failed");
            if (
              !message.url?.startsWith(
                `blob:chrome-extension://${chrome.runtime.id}/`,
              )
            )
              throw new Error("Invalid processed media URL");
            task.status = "starting";
            task.progress = null;
            task.sourceUrl = message.url;
            await cleanupHeaders(task);
            if (message.extension) {
              if (!["mp4", "m4a", "webm"].includes(message.extension))
                throw new Error("Unsupported output format");
              task.filename = task.filename.replace(
                /\.[^.\/]+$/,
                `.${message.extension}`,
              );
            }
            await saveTasks();
            task.browserId = await chrome.downloads.download({
              url: message.url,
              filename: task.filename,
              saveAs: task.saveAs,
              conflictAction: "uniquify",
            });
            task.status = "downloading";
            await saveTasks();
            return { success: true };
          } catch (err) {
            task.status = "interrupted";
            task.error = err.message;
            await cleanupTask(task);
            await saveTasks();
            await reportClipFeedTaskFailure(task);
            return { success: false, error: err.message };
          }
        });
      }

      case "MEDIA_UPLOADED": {
        if (sender.url !== chrome.runtime.getURL("offscreen/offscreen.html"))
          return { success: false, error: "Invalid media sender" };
        return updateTasks(async () => {
          await loadTasks();
          const task = activeTasks.get(message.taskId);
          if (!task || task.status !== "preparing" || task.destination !== "clipfeed")
            return { success: false, error: "Task is no longer processing" };
          task.status = "complete";
          task.progress = 100;
          task.error = null;
          task.fileMissing = false;
          task.clipfeedVideoId = typeof message.video?.id === "string" ? message.video.id : null;
          await cleanupTask(task);
          await saveTasks();
          await recordClipFeedAction(true, "Uploaded to the ClipFeed library.", { taskId: task.id });
          return { success: true };
        });
      }

      case "ABORT_DOWNLOAD": {
        return updateTasks(async () => {
          const { taskId } = message;
          await loadTasks();
          const task = activeTasks.get(taskId);
          if (task) {
            if (task.browserId != null)
              await chrome.downloads.cancel(task.browserId);
            task.status = "interrupted";
            task.error = "Download cancelled";
            await cleanupTask(task);
            await saveTasks();
            return { success: true };
          }
          return { success: false, error: "Task not found" };
        });
      }

      case "DELETE_DOWNLOAD_TASK": {
        return updateTasks(async () => {
          await loadTasks();
          const task = activeTasks.get(message.taskId);
          if (!task) return { success: false, error: "Download information was not found" };
          if (!TERMINAL_STATUSES.includes(task.status))
            return { success: false, error: "Cancel the active download before deleting its information" };
          await cleanupTask(task);
          activeTasks.delete(task.id);
          await saveTasks({ sessionFirst: true });
          return { success: true };
        });
      }

      case "RETRIEVE_DOWNLOAD": {
        return updateTasks(async () => {
          await loadTasks();
          const task = activeTasks.get(message.taskId);
          if (!task) return { success: false, error: "Download information was not found" };
          if (task.status !== "complete")
            return { success: false, error: "This video has not finished downloading" };
          if (task.destination === "clipfeed") {
            const settings = await loadClipFeedSettings(chrome.storage.local);
            const info = await cachedBackendInfo(settings).catch(() => null);
            const url = appVideoUrl(task.clipfeedVideoId, frontendUrlFor(settings, info));
            if (!url)
              return { success: false, error: "Saved to the ClipFeed library. Set the ClipFeed app address in ClipFeed settings to open it from here." };
            await chrome.tabs.create({ url });
            return { success: true, opened: url };
          }
          const [item] = task.browserId == null ? [] :
            await chrome.downloads.search({ id: task.browserId });
          task.fileMissing = !item || item.state !== "complete" || item.exists === false;
          await saveTasks();
          if (task.fileMissing)
            return { success: false, error: "The saved video is no longer available. Download it again from its source page." };
          chrome.downloads.show(task.browserId);
          if (chrome.runtime.lastError)
            throw new Error(chrome.runtime.lastError.message || "Unable to reveal the saved video");
          return { success: true };
        });
      }

      case "GET_SETTINGS": {
        const { settings = {} } = await chrome.storage.local.get("settings");
        return { success: true, settings: {
          ...settings,
          hls_parallel_downloads: normalizeParallelDownloads(settings.hls_parallel_downloads),
          keep_downloaded_videos: settings.keep_downloaded_videos !== false,
        } };
      }

      case "SAVE_SETTINGS": {
        return updateTasks(async () => {
          const { settings: previous = {} } = await chrome.storage.local.get("settings");
          const settings = { ...previous, ...message.settings };
          settings.hls_parallel_downloads = normalizeParallelDownloads(settings.hls_parallel_downloads);
          settings.keep_downloaded_videos = settings.keep_downloaded_videos !== false;
          await loadTasks();
          await saveTasks({ settings, sessionFirst: settings.keep_downloaded_videos === false });
          return { success: true };
        });
      }

      default: {
        if (typeof message.type === "string" && message.type.startsWith("CLIPFEED_")) {
          const result = await clipfeedMessage(message, sender);
          if (result) return result;
        }
        return {
          success: false,
          error: `Unknown message type: ${message.type}`,
        };
      }
    }
  };

  handler()
    .then(sendResponse)
    .catch((err) => {
      // ClipFeed errors are expected user-facing outcomes (offline, invalid input).
      if (err?.name === "ClipFeedError") console.debug("ClipFeed:", err.message);
      else console.error("Message handler error:", err);
      sendResponse({ success: false, error: err.message });
    });

  return true; // Keep message channel open for async response
});
