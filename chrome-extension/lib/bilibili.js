import { asUrl, hashString } from "./model.js";

export function bilibiliVideoId(value) {
  const url = asUrl(value);
  if (
    !url ||
    !(url.hostname === "bilibili.com" || url.hostname.endsWith(".bilibili.com"))
  )
    return null;
  const id = url.pathname.match(/^\/video\/(BV[\w]{10}|av\d+)(?:\/|$)/)?.[1];
  if (!id) return null;
  return `${id}:${Math.max(1, Number.parseInt(url.searchParams.get("p"), 10) || 1)}`;
}

// Executed in the page's MAIN world; no extension bindings or module dependencies.
export async function readBilibiliPlayer() {
  const url = new URL(location.href);
  const id = url.pathname.match(/^\/video\/(BV[\w]{10}|av\d+)(?:\/|$)/)?.[1];
  if (!id) return null;
  const part = Math.max(1, Number.parseInt(url.searchParams.get("p"), 10) || 1);
  const state = window.__INITIAL_STATE__;
  const data = state?.videoData;
  if (
    data &&
    (id.startsWith("BV") ? data.bvid !== id : String(data.aid) !== id.slice(2))
  )
    return null;
  const page = data?.pages?.find((p) => Number(p.page) === part);
  const cid =
    page?.cid ||
    (part === Number(state?.p || 1) ? state?.cid || data?.cid : null);
  let play = null;
  let error = null;
  if (cid) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const query = new URLSearchParams({
        cid: String(cid),
        qn: "80",
        fnval: "4048",
        fourk: "1",
      });
      query.set(
        id.startsWith("BV") ? "bvid" : "avid",
        id.startsWith("BV") ? id : id.slice(2),
      );
      const response = await fetch(
        `https://api.bilibili.com/x/player/playurl?${query}`,
        {
          credentials: "include",
          signal: controller.signal,
        },
      );
      if (!response.ok)
        throw new Error(`Player API returned ${response.status}`);
      const json = await response.json();
      if (json.code !== 0)
        throw new Error(json.message || "Player streams unavailable");
      play = json.data;
    } catch (err) {
      error = err.message;
    } finally {
      clearTimeout(timeout);
    }
  }
  // The initial response can belong to a previous SPA video/part. Only use a matching response.
  const initial = window.__playinfo__?.data;
  const initialCid = initial?.cid;
  if (
    !play &&
    initial &&
    (initialCid
      ? Number(initialCid) === Number(cid)
      : performance.getEntriesByType("navigation")[0]?.name === url.href &&
        part === Number(state?.p || 1))
  ) {
    play = initial;
  }
  const video = document.querySelector("video");
  const track = (t) => ({
    id: t.id,
    codecs: t.codecs,
    baseUrl: t.baseUrl || t.base_url || t.url,
    backupUrl: t.backupUrl || t.backup_url || [],
    width: t.width,
    height: t.height,
    bandwidth: t.bandwidth,
    size: t.size,
  });
  return {
    videoId: `${id}:${part}`,
    pageUrl: url.href,
    cid: cid || null,
    title:
      data?.title ||
      document.querySelector("h1")?.textContent?.trim() ||
      document.title,
    thumbnail: data?.pic || video?.poster || null,
    duration: play?.timelength
      ? play.timelength / 1000
      : page?.duration ||
        data?.duration ||
        (Number.isFinite(video?.duration)
          ? Math.round(video.duration)
          : "unknown"),
    video: (play?.dash?.video || []).slice(0, 100).map(track),
    audio: (play?.dash?.audio || []).slice(0, 20).map(track),
    direct: (play?.durl || [])
      .slice(0, 100)
      .map((t) => ({ url: t.url, size: t.size, length: t.length })),
    error,
  };
}

export function bilibiliMediaUrl(value) {
  const url = asUrl(value);
  if (!url || !["https:", "http:"].includes(url.protocol)) return null;
  return [
    "bilivideo.com",
    "bilivideo.cn",
    "bilivideo.net",
    "bilibili.com",
    "akamaized.net",
  ].some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`))
    ? url
    : null;
}

export function makeBilibiliCandidate(info, previous = null) {
  if (!info || bilibiliVideoId(info.pageUrl) !== info.videoId) return null;
  const audio = (info.audio || [])
    .filter(
      (t) => bilibiliMediaUrl(t.baseUrl) && /^(mp4a|aac)/i.test(t.codecs || ""),
    )
    .sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
  const variants = new Map();
  for (const track of info.video || []) {
    const video = bilibiliMediaUrl(track.baseUrl);
    if (!video || !audio) continue;
    const key = `${track.id}:${track.codecs}`;
    variants.set(key, {
      key,
      codecs: track.codecs,
      demuxer: "mp4",
      combined: false,
      quality: {
        size: { height: track.height || null, width: track.width || null },
        bitrate: track.bandwidth || null,
      },
      size: track.size && audio.size ? track.size + audio.size : null,
      av: { video, audio: bilibiliMediaUrl(audio.baseUrl) },
    });
  }
  // Multipart legacy durl responses require concatenation; never save one fragment as the whole video.
  if (!variants.size && info.direct?.length === 1) {
    const t = info.direct[0];
    const url = bilibiliMediaUrl(t.url);
    if (url && /\.mp4$/i.test(url.pathname))
      variants.set("direct", {
        key: "direct",
        combined: true,
        codecs: null,
        demuxer: "mp4",
        quality: { size: null, bitrate: null },
        size: t.size || null,
        av: { video: url, audio: false },
      });
  }
  const playlist = [...variants.values()].sort(
    (a, b) =>
      (b.quality.size?.height || 0) - (a.quality.size?.height || 0) ||
      Number(/^avc/.test(b.codecs || "")) - Number(/^avc/.test(a.codecs || "")),
  );
  // Keep a successful scan through temporary player/API failures, but never across video/part changes.
  const same =
    previous?.video_id === info.videoId && previous?.cid === info.cid;
  if (!playlist.length && same && previous.playlist?.length)
    return {
      ...previous,
      title: info.title || previous.title,
      thumbnail_url: asUrl(info.thumbnail) || previous.thumbnail_url,
    };
  const pageUrl = asUrl(info.pageUrl);
  pageUrl.search = "";
  pageUrl.hash = "";
  return {
    is_youtube: false,
    is_bilibili: true,
    video_id: info.videoId,
    cid: info.cid,
    hash: `bilibili_${hashString(info.videoId)}`,
    initiator: asUrl(info.pageUrl),
    title: info.title || null,
    thumbnail_url: asUrl(info.thumbnail),
    duration: info.duration || "unknown",
    type: "http_playlist",
    libav_demuxer: "mp4",
    extension: "mp4",
    filename: null,
    sent_headers: new Headers({ Referer: pageUrl.href }),
    supports_byte_ranges: true,
    discovery_timestamp_ms: same ? previous.discovery_timestamp_ms : Date.now(),
    cache: "default",
    preferred_entry: null,
    has_drm: false,
    playlist,
    detection_note: playlist.length
      ? null
      : "Video detected. Play it and rescan if streams are unavailable. Some videos require signing in to Bilibili.",
  };
}

export function bilibiliDownloadError(candidate, index = 0) {
  if (!candidate.is_bilibili) return null;
  return candidate.playlist?.[index]
    ? null
    : "No accessible Bilibili streams were found. Play the video and rescan.";
}
