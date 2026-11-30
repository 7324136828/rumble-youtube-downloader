import { asUrl, hashString } from "./model.js";
import { canonicalMediaUrl, isMediaFragment, streamHash } from "./streams.js";
import { YOUTUBE_BROWSER_DOWNLOAD_NOTE } from "./youtube.js";

export const PLATFORMS = [
  [
    "Amazon Prime Video",
    [
      "primevideo.com",
      "amazon.com",
      "amazon.co.uk",
      "amazon.de",
      "amazon.co.jp",
    ],
  ],
  ["Brightcove", ["brightcove.com", "brightcove.net"]],
  ["Kaltura", ["kaltura.com", "kaltura.org"]],
  ["Disney+", ["disneyplus.com"]],
  ["Hulu", ["hulu.com"]],
  ["Instagram", ["instagram.com"]],
  ["Facebook", ["facebook.com", "fb.watch"]],
  ["Max", ["max.com", "hbomax.com"]],
  ["Netflix", ["netflix.com"]],
  ["TikTok", ["tiktok.com"]],
  ["Twitch", ["twitch.tv"]],
  ["Vimeo", ["vimeo.com"]],
  ["Wistia", ["wistia.com", "wistia.net", "wi.st"]],
  ["YouTube", ["youtube.com", "youtube-nocookie.com", "youtu.be"]],
  ["Rumble", ["rumble.com"]],
  ["Bilibili", ["bilibili.com"]],
];
export function platformName(value) {
  const host = asUrl(value)?.hostname || "";
  return (
    PLATFORMS.find(([, domains]) =>
      domains.some((domain) => host === domain || host.endsWith(`.${domain}`)),
    )?.[0] || null
  );
}

/** MAIN-world, self-contained reader. Reads exposed player data without executing page scripts. */
export function readPlatformPlayers() {
  const groups = [],
    aliases = new Map();
  const duration = (value) =>
    value === Infinity || value === "live"
      ? "live"
      : Number.isFinite(Number(value)) && Number(value) > 0
        ? Math.round(Number(value))
        : "unknown";
  const absolute = (value) => {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
      const url = new URL(value, location.href);
      return ["http:", "https:"].includes(url.protocol) ? url.href : null;
    } catch {
      return null;
    }
  };
  // Signing and byte-range parameters are transport state; content selectors stay part of identity.
  const identity = (value) => {
    const url = new URL(value);
    const mediaCdn =
      /(?:^|\.)(?:googlevideo\.com|fbcdn\.net|cdninstagram\.com|rumble\.(?:com|video|cloud)|1a-1791\.com|bilivideo\.com|vimeocdn\.com|wistia\.(?:com|net)|tiktokcdn(?:-us|-eu)?\.com|tiktokv\.com|ibytedtos\.com|byteoversea\.com|muscdn\.com|ttvnw\.net|jtvnw\.net|kaltura\.com)$/i.test(
        url.hostname,
      );
    const facebookCdn = /(?:^|\.)(?:fbcdn\.net|cdninstagram\.com)$/i.test(
      url.hostname,
    );
    const awsSignature = [...url.searchParams.keys()].some((key) =>
      /^x-amz-signature$/i.test(key),
    );
    const cloudfrontSignature = [...url.searchParams.keys()].some((key) =>
      /^key-pair-id$/i.test(key),
    );
    for (const key of [...url.searchParams.keys()]) {
      if (
        /^(?:utm_.+|spm_id_from|trackid|e9s)$/i.test(key) ||
        (mediaCdn &&
          /^(?:token|access_token|auth|signature|sig|expires?|expiry|deadline|policy|key-pair-id|hdnts|hmac|md5|range|bytestart|byteend|nauth|nauthsig|x-expires|x-signature|ks)$/i.test(
            key,
          )) ||
        (facebookCdn && /^(?:oh|oe|__gda__)$/i.test(key)) ||
        (awsSignature && /^x-amz-/i.test(key)) ||
        (cloudfrontSignature &&
          /^(?:policy|signature|key-pair-id|expires)$/i.test(key))
      )
        url.searchParams.delete(key);
    }
    url.hash = "";
    url.searchParams.sort();
    return url.href;
  };
  const string = (...values) =>
    values.find((v) => typeof v === "string" && v.trim())?.trim() || null;
  const list = (value) =>
    Array.isArray(value)
      ? value
      : typeof value?.values === "function"
        ? [...value.values()]
        : value && typeof value === "object"
          ? Object.values(value)
          : [];
  const sourcesOf = (value) => {
    if (typeof value === "string" || value?.url || value?.src || value?.file)
      return [value];
    return list(value);
  };
  const add = (id, data = {}, sources = [], platform = null) => {
    const valid = new Map();
    for (const raw of sources.slice(0, 200)) {
      const s = typeof raw === "string" ? { url: raw } : raw;
      if (
        !s ||
        /(?:still_image|thumbnail|storyboard|caption|subtitle)/i.test(
          s.type || "",
        ) ||
        /^(?:image|text)(?:\/|$)/i.test(s.mimeType || s.type || "")
      )
        continue;
      const url = absolute(s.src || s.url || s.file);
      if (
        !url ||
        /\.(?:jpg|jpeg|png|gif|webp|avif|svg|bmp|vtt|srt|ts|m4s|cmfa|cmfv)(?:$|\?)/i.test(
          url,
        )
      )
        continue;
      const audioUrl = absolute(s.audioUrl);
      const key = identity(url);
      const previous = valid.get(key) || {};
      valid.set(key, {
        ...previous,
        url,
        height:
          Number(s.height) ||
          Number.parseInt(s.label || s.display_name) ||
          null,
        width: Number(s.width) || null,
        bitrate: Number(s.bitrate || s.bandwidth) || null,
        type: s.mimeType || s.type || null,
        codecs: s.codecs || null,
        size: Number(s.size || s.contentLength) || null,
        hasDrm: Boolean(
          (s.key_systems && Object.keys(s.key_systems).length) ||
          (s.keySystems && Object.keys(s.keySystems).length) ||
          (s.drm && (typeof s.drm !== "object" || Object.keys(s.drm).length)),
        ),
        audioUrl,
        ...(typeof s.combined === "boolean" ? { combined: s.combined } : {}),
        ...(typeof s.hasAudio === "boolean" ? { hasAudio: s.hasAudio } : {}),
      });
    }
    if (!valid.size) return;
    const keys = [...valid.keys()];
    // Explicit asset IDs are preferred. A reused DOM player ID must never join different media.
    const key = id ? String(id) : "media:" + keys.slice().sort()[0];
    const previous =
      aliases.get("id:" + key) ||
      keys.map((url) => aliases.get("url:" + url)).find(Boolean);
    const group = previous || {
      id: key,
      pageUrl: location.href,
      platform,
      title: null,
      thumbnail: null,
      duration: "unknown",
      sources: [],
    };
    group.title ||= string(
      data.name,
      data.title,
      data.description,
      data.desc,
      data.caption,
      data.edge_media_to_caption?.edges?.[0]?.node?.text,
    );
    const thumb =
      data.poster ||
      data.thumbnail ||
      data.thumbnailUrl ||
      data.thumbnail_url ||
      data.cover ||
      data.image ||
      data.thumbs?.base ||
      data.images?.[0]?.src;
    group.thumbnail ||= absolute(
      typeof thumb === "string"
        ? thumb
        : thumb?.url ||
            thumb?.urlList?.[0] ||
            thumb?.UrlList?.[0] ||
            thumb?.[0],
    );
    if (group.duration === "unknown")
      group.duration = duration(data.duration || data.lengthSeconds);
    group.platform ||= platform;
    const combined = new Map(group.sources.map((s) => [identity(s.url), s]));
    for (const [url, source] of valid)
      combined.set(url, {
        ...combined.get(url),
        ...source,
        hasDrm: Boolean(combined.get(url)?.hasDrm || source.hasDrm),
      });
    group.sources = [...combined.values()];
    if (!previous) groups.push(group);
    aliases.set("id:" + key, group);
    for (const url of keys) aliases.set("url:" + url, group);
  };
  try {
    for (const player of list(
      window.videojs?.getPlayers?.() || window.videojs?.getAllPlayers?.() || {},
    )) {
      try {
        const info = player.mediainfo || {};
        add(
          info.id ? "videojs:" + (info.account_id || "") + ":" + info.id : null,
          { ...info, duration: info.duration || player.duration?.() },
          info.sources || player.currentSources?.() || [],
          info.account_id ? "Brightcove" : null,
        );
      } catch {
        /* One initializing player does not hide other players. */
      }
    }
  } catch {
    /* Player is initializing. */
  }
  for (const node of document.querySelectorAll(".jwplayer")) {
    try {
      const player = window.jwplayer?.(node.id),
        item = player?.getPlaylistItem?.();
      if (item)
        add(
          item.mediaid ? "jw:" + item.mediaid : null,
          { ...item, duration: item.duration || player.getDuration?.() },
          item.sources || [{ file: item.file }],
        );
    } catch {
      /* Player is initializing. */
    }
  }
  try {
    const players = [
      ...(window.Wistia?.all?.() || window.Wistia?.api?.all?.() || []),
    ];
    // Public synchronous api(matcher) supports initialized async embeds by container/hashed ID.
    for (const node of document.querySelectorAll(".wistia_embed")) {
      const matcher =
        node.id || node.className?.match(/(?:^|\s)wistia_async_([\w-]+)/)?.[1];
      if (matcher) {
        const player = window.Wistia?.api?.(matcher);
        if (player && !players.includes(player)) players.push(player);
      }
    }
    for (const player of players) {
      try {
        const media =
          player.data?.media || player._mediaData || player.data || {};
        const id = player.hashedId?.() || media.hashedId;
        add(
          id ? "wistia:" + id : null,
          {
            ...media,
            name: media.name || player.name?.(),
            duration: media.duration || player.duration?.(),
          },
          media.assets || [],
          "Wistia",
        );
      } catch {
        /* Player is initializing. */
      }
    }
    for (const item of window._wq || [])
      if (item?.media)
        add(
          item.media.hashedId ? "wistia:" + item.media.hashedId : null,
          item.media,
          item.media.assets || [],
          "Wistia",
        );
  } catch {
    /* Player is initializing. */
  }
  const readVimeo = (config) => {
    if (!config?.request?.files) return;
    const files = config.request.files;
    const hls = files.hls?.cdns?.[files.hls.default_cdn]?.url;
    const dash = files.dash?.cdns?.[files.dash.default_cdn]?.url;
    add(
      config.video?.id ? "vimeo:" + config.video.id : null,
      config.video,
      [
        ...(files.progressive || []),
        ...(hls ? [{ url: hls, type: "application/vnd.apple.mpegurl" }] : []),
        ...(dash ? [{ url: dash, type: "application/dash+xml" }] : []),
      ],
      "Vimeo",
    );
  };
  try {
    readVimeo(
      window.playerConfig ||
        window.vimeo?.config ||
        window.vimeo?.clip_page_config?.player?.config,
    );
  } catch {
    /* Player is initializing. */
  }
  try {
    for (const player of list(
      window.KalturaPlayer?.getPlayers?.() || window.kalturaPlayers || {},
    )) {
      try {
        const config = player.config || player.getMediaConfig?.() || {};
        const info = config.sources || player.sources || {};
        const metadata = info.metadata || config.metadata || {};
        add(
          info.id
            ? "kaltura:" + (config.provider?.partnerId || "") + ":" + info.id
            : null,
          { ...metadata, ...info, duration: info.duration || player.duration },
          [
            ...sourcesOf(info.progressive),
            ...sourcesOf(info.hls),
            ...sourcesOf(info.dash),
          ],
          "Kaltura",
        );
      } catch {
        /* Player is initializing. */
      }
    }
  } catch {
    /* Player is initializing. */
  }
  // Read accessible embedded YouTube formats. Ciphered URLs require the player to expose them first.
  try {
    const response =
      window.ytInitialPlayerResponse ||
      window.ytplayer?.config?.args?.player_response;
    const info = typeof response === "string" ? JSON.parse(response) : response;
    const formats = [
      ...(info?.streamingData?.formats || []).map((f) => ({
        ...f,
        combined: true,
      })),
      ...(info?.streamingData?.adaptiveFormats || []).map((f) => ({
        ...f,
        combined: false,
      })),
    ];
    const audio = formats
      .filter((f) => /^audio\//.test(f.mimeType || "") && absolute(f.url))
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    const sources = formats
      .filter((f) => /^video\//.test(f.mimeType || "") && absolute(f.url))
      .map((f) => {
        const track = audio.find(
          (a) =>
            /webm/.test(a.mimeType || "") === /webm/.test(f.mimeType || ""),
        );
        return {
          ...f,
          type: f.mimeType,
          audioUrl: !f.combined ? track?.url : null,
          hasAudio: Boolean(f.combined || track),
        };
      });
    if (info?.videoDetails?.videoId)
      add(
        "youtube:" + info.videoDetails.videoId,
        {
          ...info.videoDetails,
          thumbnail: info.videoDetails.thumbnail?.thumbnails?.at(-1)?.url,
        },
        sources,
        "YouTube",
      );
  } catch {
    /* Player response is incomplete. */
  }
  // Structured player state is data only: bounded traversal, no eval or script execution.
  let visited = 0;
  const walk = (value, depth = 0) => {
    if (
      !value ||
      typeof value !== "object" ||
      depth > 18 ||
      ++visited > 15000 ||
      groups.length > 100
    )
      return;
    if (Array.isArray(value)) {
      value.slice(0, 200).forEach((v) => walk(v, depth + 1));
      return;
    }
    const video =
      value.video && typeof value.video === "object" ? value.video : value;
    const sources = [];
    for (const key of [
      "contentUrl",
      "playable_url",
      "playable_url_quality_hd",
      "browser_native_sd_url",
      "browser_native_hd_url",
      "video_url",
    ]) {
      if (typeof video[key] === "string")
        sources.push({
          url: video[key],
          height: /(?:quality_hd|native_hd)/.test(key) ? 720 : null,
        });
    }
    for (const address of [
      video.playAddr,
      video.downloadAddr,
      video.PlayAddr,
      video.DownloadAddr,
    ]) {
      if (typeof address === "string") sources.push(address);
      for (const url of address?.urlList || address?.UrlList || [])
        sources.push({ url, height: video.height, width: video.width });
    }
    for (const version of video.video_versions || []) sources.push(version);
    for (const item of video.bitrateInfo || video.bit_rate || []) {
      const address = item.PlayAddr || item.play_addr;
      for (const url of address?.UrlList || address?.url_list || [])
        sources.push({
          url,
          height: address.Height || item.height,
          width: address.Width || item.width,
          bitrate: item.Bitrate || item.bit_rate,
        });
    }
    if (sources.length) {
      const id =
        value.aweme_id || value.media_id || value.id || value.pk || video.id;
      add(
        id ? "json:" + id : null,
        {
          ...value,
          duration: video.duration || value.duration,
          cover: video.cover || video.Cover || value.thumbnailUrl,
        },
        sources,
      );
    }
    readVimeo(value);
    // Wistia media JSON may be embedded without an initialized player yet.
    if (value.hashedId && Array.isArray(value.assets))
      add("wistia:" + value.hashedId, value, value.assets, "Wistia");
    for (const child of Object.values(value))
      if (child && typeof child === "object") walk(child, depth + 1);
  };
  for (const script of document.querySelectorAll(
    'script[type="application/ld+json"], script[type="application/json"], script#__UNIVERSAL_DATA_FOR_REHYDRATION__, script#SIGI_STATE',
  )) {
    if (!script.textContent || script.textContent.length > 4000000) continue;
    try {
      walk(JSON.parse(script.textContent));
    } catch {
      /* Partial JSON is ignored. */
    }
  }
  const media = [...document.querySelectorAll("video, audio")];
  const hasDrm = media.some((el) =>
    Boolean(el.mediaKeys || el.__smartVideoDownloaderEncrypted),
  );
  const title =
    [
      ...document.querySelectorAll(
        'meta[property="og:title"], meta[name="twitter:title"]',
      ),
    ]
      .map((el) => el.content || el.getAttribute?.("content"))
      .find(Boolean) ||
    document.title ||
    null;
  const thumbnail_url = absolute(
    media.find((el) => el.poster)?.poster ||
      [
        ...document.querySelectorAll(
          'meta[property="og:image"], meta[name="twitter:image"]',
        ),
      ]
        .map((el) => el.content || el.getAttribute?.("content"))
        .find(Boolean),
  );
  let resources = [];
  try {
    resources = performance
      .getEntriesByType("resource")
      .map((r) => r.name)
      .filter(
        (url) =>
          /\.m3u8(?:\?|$)|\.mpd(?:\?|$)|\.mp4(?:\?|$)|\.webm(?:\?|$)|(?:[?&])r_type=(?:mp4|m3u8)/i.test(
            url,
          ) && !/\.(?:ts|m4s)(?:\?|$)/i.test(url),
      )
      .slice(-100);
  } catch {
    /* Resource timing may be disabled. */
  }
  return {
    pageUrl: location.href,
    frameUrl: location.href,
    isTopFrame: !window.top || window === window.top,
    title,
    thumbnail_url,
    hasPlayer: media.length > 0 || groups.length > 0,
    hasDrm,
    duration: duration(media.find((el) => el.duration > 0)?.duration),
    groups,
    resources,
  };
}
/** MAIN-world Rumble adapter. Endpoint and ua format map follow the site's own public player. */
export async function readRumblePlayer() {
  const pageUrl = location.href,
    page = new URL(pageUrl);
  if (!(
    page.hostname === "rumble.com" || page.hostname.endsWith(".rumble.com")
  ))
    return null;
  const groups = [],
    ids = new Set(),
    cached = new Map();
  let activeId = null;
  const absolute = (value) => {
    try {
      const url = new URL(value, pageUrl);
      return typeof value === "string" &&
        ["http:", "https:"].includes(url.protocol)
        ? url.href
        : null;
    } catch {
      return null;
    }
  };
  try {
    const current = window.playerApi?.getCurrentVideo?.();
    if (current?.id && /^v[\w-]+$/.test(current.id)) {
      activeId = current.id;
      ids.add(current.id);
      if (current.ua) cached.set(current.id, current);
    }
  } catch {
    /* Player has not completed initialization. */
  }
  for (const args of activeId ? [] : window.Rumble?._ || []) {
    if (args?.[0] === "play" && /^v[\w-]+$/.test(args[1]?.video || ""))
      ids.add(args[1].video);
  }
  for (const script of activeId
    ? []
    : document.querySelectorAll("script:not([src])")) {
    const text = script.textContent || "";
    if (text.length > 4000000) continue;
    for (const match of text.matchAll(
      /\bRumble\s*\(\s*["']play["']\s*,\s*\{/g,
    )) {
      const id = text
        .slice(match.index, match.index + 16000)
        .match(/["']video["']\s*:\s*["'](v[\w-]+)["']/)?.[1];
      if (id) ids.add(id);
    }
  }
  let base = null;
  try {
    const endpoint = new URL(
      window.Rumble?.s?.rp || "/embedJS/u3/?ifr=0&dref=&request=",
      "https://rumble.com",
    );
    if (
      endpoint.protocol === "https:" &&
      (endpoint.hostname === "rumble.com" ||
        endpoint.hostname.endsWith(".rumble.com")) &&
      endpoint.pathname === "/embedJS/u3/"
    )
      base = endpoint;
  } catch {
    /* Malformed configuration is ignored. */
  }
  const errors = [];
  for (const id of [...ids].slice(0, 10)) {
    let info = cached.get(id);
    if (!info && base) {
      try {
        const endpoint = new URL(base);
        endpoint.searchParams.set("request", "video");
        endpoint.searchParams.set("ver", "2");
        endpoint.searchParams.set("v", id);
        endpoint.searchParams.set("ad_wt", "0");
        const response = await fetch(endpoint.href, {
          credentials: "include",
          signal: AbortSignal.timeout(12000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        info = data?.ua ? data : data?.[id];
      } catch (error) {
        errors.push(
          `The Rumble player information is unavailable: ${error.message}`,
        );
      }
    }
    if (!info) continue;
    const sources = new Map();
    for (const format of ["mp4", "webm", "hls"]) {
      for (const [quality, item] of Object.entries(info.ua?.[format] || {})) {
        const url = absolute(typeof item === "string" ? item : item?.url);
        if (!url) continue;
        const meta = item?.meta || {};
        sources.set(url, {
          url,
          type:
            format === "hls"
              ? "application/vnd.apple.mpegurl"
              : `video/${format}`,
          height: Number(meta.h || item.height || quality) || null,
          width: Number(meta.w || item.width) || null,
          bitrate: Number(meta.bitrate || item.bitrate) || null,
          size: Number(meta.size || item.size) || null,
          hasDrm: Boolean(item.hasDrm || item.drm),
        });
      }
    }
    groups.push({
      id: `rumble:${id}`,
      pageUrl,
      platform: "Rumble",
      title: info.title || info.name || null,
      thumbnail: absolute(info.i || info.thumbnail || info.thumbnail_url),
      duration: info.live === 2 ? "live" : Number(info.duration) || "unknown",
      sources: [...sources.values()],
    });
  }
  const media = [...document.querySelectorAll("video, audio")];
  const hasDrm = media.some((el) => Boolean(el.mediaKeys));
  return {
    pageUrl,
    frameUrl: pageUrl,
    isTopFrame: !window.top || window === window.top,
    groups,
    resources: [],
    hasPlayer: ids.size > 0 || media.length > 0,
    hasDrm,
    title: groups[0]?.title || document.title || null,
    thumbnail_url: groups[0]?.thumbnail || null,
    duration: groups[0]?.duration || "unknown",
    ...(errors.length ? { error: errors[0] } : {}),
  };
}

export function makeSourceCandidate(
  urlValue,
  metadata = {},
  description = null,
) {
  const url = asUrl(urlValue);
  if (!url || isMediaFragment(url)) return null;
  const candidate = {
    hash: streamHash(url),
    initiator: asUrl(metadata.url),
    title: metadata.title || null,
    thumbnail_url: asUrl(metadata.thumbnail_url),
    duration: metadata.duration || "unknown",
    filename: null,
    type: "http_playlist",
    extension: "mp4",
    libav_demuxer: "mp4",
    supports_byte_ranges: true,
    is_youtube: false,
    preferred_entry: null,
    cache: "default",
    has_drm: Boolean(metadata.hasDrm),
    sent_headers: new Headers(),
    discovery_timestamp_ms: Date.now(),
    source_urls: [url.href],
    platform: metadata.platform || platformName(metadata.url),
    frame_id: metadata.frameId || 0,
    playlist: [],
    detection_note: null,
  };
  const variant = (source, attrs = {}) => ({
    key: canonicalMediaUrl(source.url || url),
    demuxer: attrs.demuxer || "mp4",
    quality: {
      size: attrs.height
        ? { height: attrs.height, width: attrs.width || null }
        : null,
      bitrate: attrs.bitrate || null,
    },
    codecs: attrs.codecs || null,
    size: attrs.size || null,
    source,
    ...(typeof attrs.combined === "boolean"
      ? { combined: attrs.combined }
      : {}),
    ...(typeof attrs.hasAudio === "boolean"
      ? { hasAudio: attrs.hasAudio }
      : {}),
    av: {
      video: asUrl(source.url || url),
      audio: source.audioUrl ? asUrl(source.audioUrl) : false,
    },
  });
  if (description?.kind === "hls") {
    candidate.type = "m3u8_playlist";
    candidate.master_url = url;
    candidate.manifest_role = description.variants.length ? "master" : "media";
    candidate.has_drm ||= description.hasDrm;
    candidate.duration = description.duration || "unknown";
    candidate.live = description.live;
    candidate.playlist = description.variants.length
      ? description.variants.map((v) => {
          const audio =
            description.audio.find(
              (a) => a["GROUP-ID"] === v.audioGroup && a.DEFAULT === "YES",
            ) || description.audio.find((a) => a["GROUP-ID"] === v.audioGroup);
          return variant(
            {
              kind: "hls",
              url: v.url,
              audioUrl: audio?.url || null,
              masterUrl: url.href,
            },
            v,
          );
        })
      : [variant({ kind: "hls", url: url.href })];
    candidate.source_urls.push(
      ...description.variants.map((v) => v.url),
      ...description.audio.map((a) => a.url),
      ...[description.init?.url].filter(Boolean),
      ...description.segments
        .map((s) => s.url)
        .filter((value) => !isMediaFragment(value)),
    );
  } else if (description?.kind === "dash") {
    candidate.type = "mpd_playlist";
    candidate.master_url = url;
    candidate.has_drm ||= description.hasDrm;
    candidate.live = description.live;
    candidate.duration = description.duration || "unknown";
    candidate.playlist = description.variants.map((v) => ({
      ...variant({ kind: "dash", url: url.href, representationId: v.key }, v),
      key: v.key,
    }));
    const tracks = description.variants.flatMap((v) =>
      [v.video, v.audio].filter(Boolean),
    );
    candidate.source_urls.push(
      ...tracks.map((track) => track.init?.url).filter(Boolean),
      ...tracks.flatMap((track) =>
        track.segments
          .map((segment) => segment.url)
          .filter((value) => !isMediaFragment(value)),
      ),
    );
  } else {
    const demuxer =
      metadata.type?.includes("webm") || /\.webm$/i.test(url.pathname)
        ? "webm"
        : "mp4";
    candidate.extension = demuxer;
    candidate.libav_demuxer = demuxer;
    candidate.playlist = [
      variant(
        {
          kind: "direct",
          url: url.href,
          audioUrl: metadata.audioUrl || null,
          ...(typeof metadata.combined === "boolean"
            ? { combined: metadata.combined }
            : {}),
          ...(typeof metadata.hasAudio === "boolean"
            ? { hasAudio: metadata.hasAudio }
            : {}),
        },
        { ...metadata, demuxer },
      ),
    ];
  }
  candidate.source_urls = [...new Set(candidate.source_urls)].slice(0, 512);
  // Rumble's quality files and HLS archive playlists share an asset stem, even across its CDNs.
  if (
    candidate.platform === "Rumble" &&
    /(?:^|\.)(?:rumble\.(?:com|video|cloud)|1a-1791\.com)$/.test(url.hostname)
  ) {
    const asset = url.pathname.match(
      /(?:^|\/)([\w-]+)\.[a-z]{3}\.(?:tar|mp4|webm)$/i,
    )?.[1];
    if (asset) {
      candidate.group_id = `rumble:${asset}`;
      candidate.hash = `group_${hashString(candidate.group_id)}`;
    }
  }
  if (candidate.has_drm)
    candidate.detection_note =
      "This video is DRM protected. Downloading it as a playable file is unavailable.";
  else if (candidate.live)
    candidate.detection_note =
      "Live stream detected. A live stream cannot be saved as a browser download; use Watch live or Record live to send it to ClipFeed.";
  else if (metadata.unsupported) {
    candidate.unsupported = metadata.unsupported;
    candidate.detection_note = metadata.unsupported;
  }
  return candidate;
}

export function addSourceCandidate(map, candidate) {
  if (!candidate) return false;
  const normalized = (values) =>
    new Set(values.map(canonicalMediaUrl).filter(Boolean));
  const anchors = (value) =>
    normalized(
      [
        value.master_url,
        ...(value.playlist || []).map(
          (entry) =>
            entry.source?.url || entry.av?.video?.url || entry.av?.video,
        ),
        // Legacy direct candidates do not have a source descriptor yet.
        ...(value.type === "http_playlist" && !(value.playlist || []).length
          ? (value.source_urls || []).slice(0, 1)
          : []),
      ].filter(Boolean),
    );
  const audioAliases = (value) =>
    normalized(
      (value.playlist || [])
        .flatMap((entry) => [
          entry.source?.audioUrl,
          entry.av?.audio?.url || entry.av?.audio,
        ])
        .filter(Boolean),
    );
  const incoming = anchors(candidate);
  const incomingRefs = normalized(candidate.source_urls || []);
  let merged = false;
  for (const [hash, previous] of map) {
    if (previous.is_youtube || previous.is_bilibili) continue;
    const sameGroup =
      candidate.group_id && previous.group_id === candidate.group_id;
    const overlap = [...anchors(previous)].some((url) => incoming.has(url));
    const reverseChild =
      candidate.type !== "http_playlist" &&
      previous.type === "http_playlist" &&
      !previous.group_id &&
      !overlap &&
      [...anchors(previous)].some((url) => incomingRefs.has(url));
    if (reverseChild) {
      // A playlist identifies earlier naked init/audio/fragment responses as owned aliases.
      // Retire those cards without turning their non-video sources into additional qualities.
      candidate.has_drm ||= previous.has_drm;
      candidate.title ||= previous.title;
      candidate.thumbnail_url ||= previous.thumbnail_url;
      if (candidate.duration === "unknown")
        candidate.duration = previous.duration;
      map.delete(hash);
      continue;
    }
    const audio = audioAliases(previous);
    const audioOverlap =
      !overlap && [...incoming].some((url) => audio.has(url));
    if (audioOverlap) {
      // An observed audio rendition refreshes the existing pairing; it is not a video quality.
      for (const entry of previous.playlist || []) {
        const oldAudio = canonicalMediaUrl(
          entry.source?.audioUrl || entry.av?.audio?.url || entry.av?.audio,
        );
        if (!oldAudio || !incoming.has(oldAudio)) continue;
        const refreshed =
          (candidate.playlist || [])
            .map((item) => item.source?.url)
            .find((value) => canonicalMediaUrl(value) === oldAudio) ||
          asUrl(candidate.master_url)?.href;
        if (!refreshed) continue;
        if (entry.source) entry.source.audioUrl = refreshed;
        if (entry.av)
          entry.av.audio = entry.av.audio?.url
            ? { ...entry.av.audio, url: asUrl(refreshed) }
            : asUrl(refreshed);
      }
      previous.has_drm ||= candidate.has_drm;
      if (previous.has_drm)
        previous.detection_note =
          "This video is DRM protected. Downloading it as a playable file is unavailable.";
      if (previous.duration === "unknown" && candidate.duration !== "unknown")
        previous.duration = candidate.duration;
      previous.source_urls = [
        ...new Set([
          ...(previous.source_urls || []),
          ...(candidate.source_urls || []),
        ]),
      ];
      return true;
    }
    // Segments and shared audio can be aliases of a manifest, never identities of another video.
    const child =
      (candidate.type === "http_playlist" ||
        candidate.manifest_role === "media") &&
      [...incoming].some((url) =>
        normalized(previous.source_urls || []).has(url),
      );
    if (!overlap && child && previous.type !== "http_playlist") {
      const protectionChanged = candidate.has_drm && !previous.has_drm;
      previous.has_drm ||= candidate.has_drm;
      if (previous.has_drm)
        previous.detection_note =
          "This video is DRM protected. Downloading it as a playable file is unavailable.";
      return Boolean(protectionChanged);
    }
    if (!sameGroup && !overlap && hash !== candidate.hash) {
      if (child && previous.type !== "http_playlist") return false;
      continue;
    }
    if (!sameGroup && !overlap && previous.frame_id !== candidate.frame_id)
      continue;
    if (
      previous.type !== "http_playlist" &&
      candidate.type === "http_playlist" &&
      !candidate.group_id &&
      !sameGroup
    ) {
      // A observed quality URL cannot replace the manifest's richer variant list.
      // Retain newly observed protection and refreshed source URLs on the existing card.
      previous.has_drm ||= candidate.has_drm;
      if (previous.has_drm)
        previous.detection_note =
          "This video is DRM protected. Downloading it as a playable file is unavailable.";
      previous.source_urls = [
        ...new Set([
          ...(previous.source_urls || []),
          ...(candidate.source_urls || []),
        ]),
      ];
      return Boolean(candidate.has_drm);
    }
    const previousEntries = previous.playlist || [];
    const refreshedMaster =
      candidate.manifest_role === "master" &&
      canonicalMediaUrl(candidate.master_url) ===
        canonicalMediaUrl(previous.master_url);
    const incomingKeys = new Set(
      (candidate.playlist || []).map((entry) => entry.key),
    );
    const playlist = new Map(
      previousEntries
        .filter((entry) => {
          const owner =
            entry.source?.masterUrl ||
            (previous.manifest_role === "master" && entry.source?.kind === "hls"
              ? previous.master_url
              : null);
          return !(
            refreshedMaster &&
            owner &&
            canonicalMediaUrl(owner) ===
              canonicalMediaUrl(candidate.master_url) &&
            !incomingKeys.has(entry.key)
          );
        })
        .map((entry) => [entry.key, entry]),
    );
    for (const entry of candidate.playlist || []) {
      const old = playlist.get(entry.key);
      const bounded = (value) => {
        const url = asUrl(value);
        return (
          url &&
          ["range", "bytestart", "byteend"].some((key) =>
            url.searchParams.has(key),
          )
        );
      };
      const keepFullSource =
        old?.source?.kind === "direct" &&
        entry.source?.kind === "direct" &&
        !bounded(old.source.url) &&
        bounded(entry.source.url);
      const size = entry.quality?.size || old?.quality?.size;
      const quality = {
        ...old?.quality,
        ...entry.quality,
        size: size
          ? {
              height:
                entry.quality?.size?.height ||
                old?.quality?.size?.height ||
                null,
              width:
                entry.quality?.size?.width || old?.quality?.size?.width || null,
            }
          : null,
        bitrate: entry.quality?.bitrate || old?.quality?.bitrate || null,
      };
      const authoritativeAudio = candidate.manifest_role === "master";
      const source = entry.source
        ? {
            ...old?.source,
            ...entry.source,
            audioUrl:
              entry.source.audioUrl ||
              (!authoritativeAudio && old?.source?.audioUrl) ||
              null,
          }
        : old?.source;
      const av = {
        ...old?.av,
        ...entry.av,
        audio:
          entry.av?.audio || (!authoritativeAudio && old?.av?.audio) || false,
      };
      playlist.set(entry.key, {
        ...old,
        ...entry,
        quality,
        source,
        av,
        codecs: entry.codecs || old?.codecs || null,
        size: entry.size || old?.size || null,
        ...(keepFullSource
          ? { source: old.source, av: old.av, size: old.size || entry.size }
          : {}),
      });
    }
    candidate.playlist = [...playlist.values()].sort(
      (a, b) =>
        Number(b.combined || b.source?.combined) -
          Number(a.combined || a.source?.combined) ||
        (b.quality?.size?.height || 0) - (a.quality?.size?.height || 0),
    );
    candidate.source_urls = [
      ...new Set([
        ...(previous.source_urls || []),
        ...(candidate.source_urls || []),
      ]),
    ];
    candidate.has_drm ||= previous.has_drm;
    // Request headers recorded for ClipFeed streaming survive richer rediscovery.
    if (!candidate.stream_headers && previous.stream_headers)
      candidate.stream_headers = previous.stream_headers;
    candidate.title ||= previous.title;
    candidate.thumbnail_url ||= previous.thumbnail_url;
    candidate.duration =
      candidate.duration === "unknown" ? previous.duration : candidate.duration;
    candidate.discovery_timestamp_ms = previous.discovery_timestamp_ms;
    if (
      candidate.type === "http_playlist" &&
      previous.type !== "http_playlist"
    ) {
      candidate.type = previous.type;
      candidate.master_url = previous.master_url;
      candidate.live = previous.live;
    }
    if (
      previous.manifest_role === "master" &&
      candidate.manifest_role !== "master"
    ) {
      candidate.master_url = previous.master_url;
      candidate.manifest_role = "master";
    }
    // The first card owns identity even when richer player data discovers new source aliases.
    if (!merged) {
      candidate.hash = previous.hash || hash;
      candidate.group_id = previous.group_id || candidate.group_id;
      merged = true;
    }
    if (candidate.has_drm)
      candidate.detection_note =
        "This video is DRM protected. Downloading it as a playable file is unavailable.";
    map.delete(hash);
  }
  if (candidate.has_drm)
    candidate.detection_note =
      "This video is DRM protected. Downloading it as a playable file is unavailable.";
  map.set(candidate.hash, candidate);
  return true;
}
export function downloadError(candidate, index = 0, audioOnly = false) {
  if (candidate.has_drm)
    return "DRM-protected playback cannot be downloaded as a playable file.";
  if (candidate.live || candidate.duration === "live")
    return "Live streams cannot be saved as a browser download. Use Watch live or Record live via ClipFeed.";
  if (candidate.unsupported) return candidate.unsupported;
  if (candidate.is_youtube) return YOUTUBE_BROWSER_DOWNLOAD_NOTE;
  const entry = candidate.playlist?.[index];
  if (!entry)
    return "No accessible media was found. Play the video and rescan.";
  if (
    (entry.combined === false || entry.source?.combined === false) &&
    !entry.av?.audio
  )
    return "This quality needs an accessible audio track. Play the video and rescan.";
  if (
    audioOnly &&
    (entry.hasAudio === false || entry.source?.hasAudio === false) &&
    !entry.av?.audio
  )
    return "This source does not include an accessible audio track.";
  if (audioOnly && entry.demuxer === "webm")
    return "Audio export from WebM/Opus requires conversion, which is not supported yet.";
  if (
    !entry.source &&
    !candidate.is_bilibili &&
    candidate.type !== "http_playlist"
  )
    return "Rescan to parse this playlist before downloading.";
  return null;
}
