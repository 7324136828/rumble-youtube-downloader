import { canonicalMediaUrl, mediaUrl, parseDash, parseHls, parseXml, sniffMedia } from "./streams.js";

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_PLAYLIST_DEPTH = 5;

async function manifestText(response) {
  const size = response.file?.size ?? response.bytes?.byteLength ?? 0;
  if (size > MAX_MANIFEST_BYTES)
    throw new Error("Playlist exceeds the supported size");
  const text = response.file
    ? await response.file.text()
    : new TextDecoder().decode(response.bytes);
  if (new TextEncoder().encode(text).length > MAX_MANIFEST_BYTES)
    throw new Error("Playlist exceeds the supported size");
  return text;
}

function requireFinished(parsed) {
  if (parsed.hasDrm)
    throw new Error(`DRM-protected ${parsed.kind.toUpperCase()} cannot be downloaded as a playable file.`);
  if (parsed.live)
    throw new Error("Live recording is not supported. Choose a finished recording.");
}

function resourceIdentity(descriptor) {
  return JSON.stringify([
    descriptor.url,
    descriptor.range?.start ?? null,
    descriptor.range?.end ?? null,
    descriptor.key?.url ?? null,
    descriptor.key?.IV ?? null,
  ]);
}

function selectedHlsUrl(value, base, carry) {
  if (!value) return null;
  const url = mediaUrl(value, base);
  if (carry)
    for (const [name, value] of mediaUrl(base).searchParams)
      if (!/^(?:r_file|r_type|r_range)$/i.test(name) && !url.searchParams.has(name))
        url.searchParams.append(name, value);
  return url.href;
}

function dashContentType(adaptation, representation) {
  const attrs = { ...adaptation.attrs, ...representation.attrs };
  return attrs.contentType || attrs.mimeType?.split("/")[0] ||
    (/^(?:avc|hvc|hev|vp|av0|mp4v)/.test(attrs.codecs || "") || attrs.width || attrs.height
      ? "video"
      : /^(?:mp4a|aac|opus|vorbis|ac-|ec-)/.test(attrs.codecs || "") ? "audio" : null);
}

function xmlSourceSpans(text) {
  const root = { children: [] };
  const stack = [root];
  for (const match of text.matchAll(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?(?:[^?]|\?(?!>))*\?>|<(?:(?:"[^"]*"|'[^']*'|[^'"<>])*)>|[^<]+/g)) {
    const token = match[0];
    if (!token.startsWith("<") || token.startsWith("<!") || token.startsWith("<?")) continue;
    if (token.startsWith("</")) {
      stack.pop().end = match.index + token.length;
    } else {
      const name = token.match(/^<([\w.-]+(?::[\w.-]+)?)/)[1].split(":").at(-1);
      const node = { name, start: match.index, end: match.index + token.length, children: [] };
      stack.at(-1).children.push(node);
      if (!token.endsWith("/>")) stack.push(node);
    }
  }
  return root.children[0];
}

/**
 * Retain selected DASH representations without rebuilding XML. Removing source spans
 * keeps namespace declarations, qualified attributes, inherited addressing and signed
 * URL escaping byte-for-byte intact. This also stops FFmpeg probing unselected tracks
 * before its output mapping is applied (including video during audio-only extraction).
 */
export function selectDashManifest(text, { videoIndex = null, audioIndex = null } = {}) {
  const parsed = parseXml(text);
  if (parsed.name !== "MPD") throw new Error("Not a DASH manifest");
  const source = xmlSourceSpans(text);
  const removals = [];
  const indices = { video: 0, audio: 0 };
  const wanted = { video: videoIndex, audio: audioIndex };
  const found = { video: false, audio: false };
  for (let periodIndex = 0; periodIndex < parsed.children.length; periodIndex++) {
    const period = parsed.children[periodIndex];
    if (period.name !== "Period") continue;
    const periodSource = source.children[periodIndex];
    for (let adaptationIndex = 0; adaptationIndex < period.children.length; adaptationIndex++) {
      const adaptation = period.children[adaptationIndex];
      if (adaptation.name !== "AdaptationSet") continue;
      const adaptationSource = periodSource.children[adaptationIndex];
      const unselected = [];
      let retained = false;
      for (let representationIndex = 0; representationIndex < adaptation.children.length; representationIndex++) {
        const representation = adaptation.children[representationIndex];
        if (representation.name !== "Representation") continue;
        const type = dashContentType(adaptation, representation);
        const index = type === "video" || type === "audio" ? indices[type]++ : null;
        if (index != null && wanted[type] != null && index === wanted[type]) {
          retained = true;
          found[type] = true;
        } else unselected.push(adaptationSource.children[representationIndex]);
      }
      removals.push(...(retained ? unselected : [adaptationSource]));
    }
  }
  if ((videoIndex != null && !found.video) || (audioIndex != null && !found.audio) || (!found.video && !found.audio))
    throw new Error("Selected DASH representation is no longer available. Rescan.");
  for (const span of removals.sort((a, b) => b.start - a.start))
    text = text.slice(0, span.start) + text.slice(span.end);
  return { text, videoIndex: found.video ? 0 : null, audioIndex: found.audio ? 0 : null };
}

/**
 * Preflight finite manifests without fetching any media segments. Manifest responses may
 * be disk-backed with only a bounded sniffing prefix in `bytes`. The resource list is
 * the complete network allowlist for the selected tracks; manifests include snapshots
 * so FFmpeg can read the exact bytes which were checked here.
 */
export async function prepareManifest(
  source,
  request,
  { audioOnly = false, carryGetParams } = {},
) {
  const carry = Boolean(carryGetParams ?? source.carryGetParams ?? source.carry_get_params);
  const resources = [];
  const manifests = new Set();
  const initialUrl = mediaUrl(source.url).href;
  const initial = await request({ url: initialUrl, playlist: source.kind !== "direct" });
  const kind = sniffMedia(initial.bytes);
  if (kind !== "hls" && kind !== "dash") {
    if (source.kind !== "direct")
      throw new Error("The playlist URL no longer returns a playlist. Rescan.");
    if (kind === "error" || kind === "unknown")
      throw new Error("The server returned invalid or unsupported media. Nothing was saved.");
    return { kind: "direct", url: initial.url || initialUrl, initial, resources: [] };
  }

  const recordManifest = (requestedUrl, resolvedUrl, text) => {
    for (const url of new Set([requestedUrl, resolvedUrl])) {
      if (manifests.has(url)) continue;
      manifests.add(url);
      resources.push({ url, type: "manifest", playlist: true, text });
    }
  };
  const recordTrack = (track) => {
    if (!track) return;
    const initKeys = new Set();
    const keyUrls = new Set();
    const addKey = (key) => {
      if (!key?.url || keyUrls.has(key.url)) return;
      keyUrls.add(key.url);
      resources.push({ url: key.url, type: "key", key: true });
    };
    for (const segment of track.segments) {
      const init = segment.init ?? track.init;
      if (init && !initKeys.has(resourceIdentity(init))) {
        initKeys.add(resourceIdentity(init));
        resources.push({ ...init, type: "init", segment: true });
        addKey(init.key);
      }
      resources.push({ ...segment, type: "segment", segment: true });
      addKey(segment.key);
    }
  };

  if (kind === "hls") {
    const loadHls = async (url, { variantUrl, audioUrl } = {}, seen = new Set(), depth = 0, prefetched) => {
      url = mediaUrl(url).href;
      if (depth > MAX_PLAYLIST_DEPTH || seen.has(url))
        throw new Error("Playlist recursion is unsupported");
      const response = prefetched || await request({ url, playlist: true });
      if (sniffMedia(response.bytes) !== "hls")
        throw new Error("The playlist URL no longer returns an HLS playlist. Rescan.");
      const resolvedUrl = mediaUrl(response.url || url).href;
      if (resolvedUrl !== url && seen.has(resolvedUrl))
        throw new Error("Playlist recursion is unsupported");
      const text = await manifestText(response);
      const parsed = parseHls(text, resolvedUrl, { carryGetParams: carry, allowChangingInit: true });
      requireFinished(parsed);
      recordManifest(url, resolvedUrl, text);
      const nextSeen = new Set([...seen, url, resolvedUrl]);
      if (parsed.variants.length) {
        const selectedUrl = selectedHlsUrl(variantUrl, resolvedUrl, carry);
        const variant = selectedUrl
          ? parsed.variants.find((item) => canonicalMediaUrl(item.url) === canonicalMediaUrl(selectedUrl))
          : parsed.variants[0];
        if (!variant)
          throw new Error("Selected HLS quality is no longer available. Rescan.");
        const audio = parsed.audio.find((item) => item["GROUP-ID"] === variant.audioGroup && item.DEFAULT === "YES")
          || parsed.audio.find((item) => item["GROUP-ID"] === variant.audioGroup);
        const separateAudio = selectedHlsUrl(audioUrl, resolvedUrl, carry) || audio?.url;
        if (audioOnly && separateAudio)
          return loadHls(separateAudio, {}, nextSeen, depth + 1);
        return loadHls(variant.url, { audioUrl: separateAudio }, nextSeen, depth + 1);
      }
      if (!parsed.segments.length)
        throw new Error("Playlist contains no media segments");
      const separateAudio = selectedHlsUrl(audioUrl, resolvedUrl, carry);
      if (audioOnly && separateAudio)
        return loadHls(separateAudio, {}, nextSeen, depth + 1);
      return {
        track: {
          kind: "hls",
          url: resolvedUrl,
          segments: parsed.segments,
          init: parsed.segments[0].init,
          duration: parsed.duration,
        },
        audioUrl: audioOnly ? null : separateAudio,
        seen: nextSeen,
        depth,
      };
    };
    const selected = await loadHls(initialUrl, source, new Set(), 0, initial);
    const audio = selected.audioUrl
      ? (await loadHls(selected.audioUrl, {}, selected.seen, selected.depth + 1)).track
      : null;
    recordTrack(selected.track);
    recordTrack(audio);
    return {
      kind: "hls",
      url: selected.track.url,
      video: selected.track,
      audio,
      duration: selected.track.duration,
      demuxer: "mp4",
      resources,
      // Fetch a bounded group of segment files concurrently for every HLS job.
      // Query inheritance remains an explicit parsing option above.
      route: "hls-packets",
    };
  }

  const url = mediaUrl(initial.url || initialUrl).href;
  const text = await manifestText(initial);
  const parsed = parseDash(text, url);
  requireFinished(parsed);
  const variant = source.representationId == null
    ? parsed.variants[0]
    : parsed.variants.find((item) => String(item.key) === String(source.representationId));
  if (!variant)
    throw new Error("Selected DASH representation is no longer available. Rescan.");
  if (audioOnly && !variant.audio)
    throw new Error("No audio track was found");
  const selected = selectDashManifest(text, {
    videoIndex: audioOnly ? null : variant.video.representationIndex,
    audioIndex: variant.audio?.representationIndex ?? null,
  });
  recordManifest(initialUrl, url, selected.text);
  const dashTrack = (track) => track && ({ ...track, kind: "dash", url, duration: parsed.duration });
  const video = dashTrack(audioOnly ? variant.audio : variant.video);
  const audio = audioOnly ? null : dashTrack(variant.audio);
  recordTrack(video);
  recordTrack(audio);
  return {
    kind: "dash",
    url,
    video,
    audio,
    duration: parsed.duration,
    demuxer: video.mimeType?.includes("webm") ? "webm" : "mp4",
    representationId: variant.key,
    videoIndex: selected.videoIndex,
    audioIndex: selected.audioIndex,
    resources,
    route: "manifest-ffmpeg",
  };
}
