import { asUrl, hashString } from "./model.js";

export function youtubeVideoId(value) {
  const url = asUrl(value);
  if (
    !url ||
    !(url.hostname === "youtube.com" || url.hostname.endsWith(".youtube.com"))
  )
    return null;
  const id =
    url.pathname === "/watch"
      ? url.searchParams.get("v")
      : url.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1];
  return /^[\w-]{11}$/.test(id || "") ? id : null;
}

/** Executed in Chrome's MAIN world. Keep this function self-contained. */
export function readYouTubePlayer() {
  const url = new URL(location.href);
  const id =
    url.pathname === "/watch"
      ? url.searchParams.get("v")
      : url.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1];
  if (!/^[\w-]{11}$/.test(id || "")) return null;
  const player = document.getElementById("movie_player");
  const watch = document.querySelector("ytd-watch-flexy");
  const responses = [];
  try {
    responses.push(player?.getPlayerResponse?.());
  } catch {
    /* Player is still initializing. */
  }
  responses.push(watch?.playerData, window.ytInitialPlayerResponse);
  try {
    const raw = window.ytplayer?.config?.args?.player_response;
    if (raw) responses.push(typeof raw === "string" ? JSON.parse(raw) : raw);
  } catch {
    /* Ignore incomplete player configuration. */
  }
  const response = responses.find((r) => r?.videoDetails?.videoId === id);
  if (!response && responses.some((r) => r?.videoDetails?.videoId)) return null;
  const details = response?.videoDetails;
  // On SPA navigation, initial response and OpenGraph metadata may still describe the previous video.
  const heading = document.querySelector(
    "ytd-watch-metadata h1, h1.ytd-watch-metadata",
  );
  const video = document.querySelector("video");
  const title =
    details?.title ||
    heading?.textContent?.trim() ||
    document.title.replace(/ - YouTube$/, "");
  const formats = [
    ...(response?.streamingData?.formats || []).map((f) => ({
      ...f,
      combined: true,
    })),
    ...(response?.streamingData?.adaptiveFormats || []).map((f) => ({
      ...f,
      combined: false,
    })),
  ]
    .slice(0, 100)
    .map((f) => ({
      itag: f.itag,
      url: f.url || null,
      mimeType: f.mimeType,
      width: f.width,
      height: f.height,
      bitrate: f.bitrate,
      contentLength: f.contentLength,
      combined: f.combined,
      ciphered: Boolean(f.signatureCipher || f.cipher),
    }));
  return {
    videoId: id,
    pageUrl: url.href,
    title,
    thumbnail:
      details?.thumbnail?.thumbnails?.at(-1)?.url ||
      `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    duration: response?.microformat?.playerMicroformatRenderer
      ?.liveBroadcastDetails?.isLiveNow
      ? "live"
      : Number(details?.lengthSeconds) ||
        (response && Number.isFinite(video?.duration)
          ? Math.round(video.duration)
          : "unknown"),
    formats,
  };
}

function mediaUrl(value) {
  const url = asUrl(value);
  return url?.protocol === "https:" &&
    (url.hostname === "googlevideo.com" ||
      url.hostname.endsWith(".googlevideo.com"))
    ? url
    : null;
}

export function makeYouTubeCandidate(info, previous = null, now = Date.now()) {
  if (!info || youtubeVideoId(info.pageUrl) !== info.videoId) return null;
  const formats = new Map(
    (previous?.youtube_formats || []).map((f) => [String(f.itag), f]),
  );
  for (const format of info.formats || []) {
    if (!Number.isInteger(Number(format.itag))) continue;
    const old = formats.get(String(format.itag));
    // Observed playback URLs can resolve formats that the response only exposes as ciphers.
    formats.set(String(format.itag), {
      ...old,
      ...format,
      url: mediaUrl(format.url)?.href || old?.url || null,
    });
  }
  const available = [...formats.values()].filter((f) => mediaUrl(f.url));
  const audio = available
    .filter((f) => /^audio\//.test(f.mimeType || ""))
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  const playlist = available
    .filter((f) => /^video\//.test(f.mimeType || ""))
    .map((f) => {
      const demuxer = /webm/.test(f.mimeType) ? "webm" : "mp4";
      const track = f.combined
        ? null
        : audio.find((a) => /webm/.test(a.mimeType) === (demuxer === "webm"));
      return {
        itag: f.itag,
        combined: Boolean(f.combined),
        demuxer,
        quality: {
          size: f.height ? { height: f.height, width: f.width || null } : null,
          bitrate: f.bitrate || null,
        },
        size: Number(f.contentLength) || null,
        av: {
          video: {
            url: mediaUrl(f.url),
            content_length: Number(f.contentLength) || null,
          },
          audio: track
            ? {
                url: mediaUrl(track.url),
                content_length: Number(track.contentLength) || null,
              }
            : false,
        },
      };
    })
    .sort(
      (a, b) =>
        Number(b.combined) - Number(a.combined) ||
        (b.quality.size?.height || 0) - (a.quality.size?.height || 0),
    );
  return {
    is_youtube: true,
    video_id: info.videoId,
    hash: `youtube_${hashString(info.videoId)}`,
    initiator: asUrl(info.pageUrl),
    title: info.title || previous?.title || null,
    thumbnail_url: asUrl(info.thumbnail) || previous?.thumbnail_url || null,
    duration:
      info.duration === "unknown"
        ? previous?.duration || "unknown"
        : info.duration,
    type: "youtube_format",
    libav_demuxer: playlist[0]?.demuxer || "mp4",
    extension: playlist[0]?.demuxer || "mp4",
    sent_headers: new Headers(),
    cache: "default",
    preferred_entry: null,
    has_drm: false,
    discovery_timestamp_ms: previous?.discovery_timestamp_ms || now,
    playlist,
    youtube_formats: [...formats.values()],
    detection_note: YOUTUBE_BROWSER_DOWNLOAD_NOTE,
  };
}

// YouTube's media server answers 403 to the addresses found in the page: they
// carry a challenge value only YouTube's own player solves, and ordinary videos
// expose no address at all. ClipFeed downloads these with yt-dlp instead.
export const YOUTUBE_BROWSER_DOWNLOAD_NOTE =
  "YouTube videos cannot be downloaded in the browser. Use Send to ClipFeed to download this video.";

/** Playback fallback; identify by itag, not by each buffering request's URL. */
export function youtubeFormatFromResponse(response) {
  const url = mediaUrl(response.url);
  if (
    !url ||
    url.pathname !== "/videoplayback" ||
    response.statusCode < 200 ||
    response.statusCode > 299
  )
    return null;
  const itag = Number(url.searchParams.get("itag"));
  if (!itag) return null;
  const headers = new Headers();
  for (const h of response.responseHeaders || [])
    if (h.value) headers.set(h.name, h.value);
  const mimeType =
    headers.get("content-type") || url.searchParams.get("mime") || "";
  if (!/^(video|audio)\/(mp4|webm)/.test(mimeType)) return null;
  // Do not convert a signed byte range into a purported full-file URL.
  const signed = (url.searchParams.get("sparams") || "").split(",");
  if (signed.includes("range") || url.searchParams.has("sq")) return null;
  url.searchParams.delete("range");
  const combined = [18, 22, 37, 38, 43, 44, 45, 46, 59, 78].includes(itag);
  return {
    itag,
    url: url.href,
    mimeType,
    combined,
    contentLength:
      url.searchParams.get("clen") ||
      headers.get("content-range")?.split("/")[1] ||
      null,
  };
}

export function youtubeDownloadError(candidate, index = 0, audioOnly = false) {
  if (!candidate.is_youtube) return null;
  const entry = candidate.playlist?.[index];
  if (!entry)
    return "No accessible YouTube media URL was found. Play the video and rescan.";
  if (audioOnly)
    return "YouTube audio extraction requires conversion, which is not supported yet.";
  if (!entry.combined)
    return "This YouTube stream requires audio/video merging, which is not supported yet.";
  return null;
}
