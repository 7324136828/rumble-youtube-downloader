import {
  parseHls,
  parseDash,
  sniffMedia,
  mediaUrl,
  canonicalMediaUrl,
} from "./streams.js";

export async function readResponseBytes(
  response,
  limit = 4 * 1024 * 1024,
  prefixOnly = false,
) {
  if (!response.ok)
    throw new Error(
      `Media server returned ${response.status}. Rescan or sign in on the video page.`,
    );
  if (!response.body)
    throw new Error("Media server returned an empty response");
  const reader = response.body.getReader(),
    chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit && !prefixOnly)
        throw new Error("Playlist exceeds the supported size");
      chunks.push(
        prefixOnly
          ? value.subarray(0, Math.max(0, limit - (size - value.length)))
          : value,
      );
      if (prefixOnly && size >= limit) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const data = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  return data;
}

export async function fetchDescription(url, fetcher = fetch, force = false) {
  const obvious = /\.m3u8|\.mpd|(?:mpegurl|dash\+xml)/i.test(url);
  const response = await fetcher(url, {
    headers: obvious || force ? {} : { Range: "bytes=0-4095" },
    credentials: "include",
    signal: AbortSignal.timeout(15000),
  });
  const bytes = await readResponseBytes(
    response,
    obvious || force ? 4 * 1024 * 1024 : 4096,
    !(obvious || force),
  );
  const kind = sniffMedia(bytes);
  if (kind === "error")
    throw new Error(
      "The media URL returned a web page or error response, not a video.",
    );
  if (["hls", "dash"].includes(kind)) {
    if (!obvious && !force)
      return fetchDescription(response.url || url, fetcher, true);
    const text = new TextDecoder().decode(bytes);
    return kind === "hls"
      ? parseHls(text, response.url || url)
      : parseDash(text, response.url || url);
  }
  return null;
}

function concatenate(parts) {
  const result = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

const FILE_PREFIX_LIMIT = 512 * 1024;
const PLAYLIST_LIMIT = 4 * 1024 * 1024;

async function playlistText(resource, store) {
  if (!store) return new TextDecoder().decode(resource.bytes);
  if (resource.file.size > PLAYLIST_LIMIT)
    throw new Error("Playlist exceeds the supported size");
  const bytes = await resource.file.slice(0, PLAYLIST_LIMIT).arrayBuffer();
  await store.remove?.(resource.file);
  return new TextDecoder().decode(bytes);
}

async function concatenateResources(parts, store) {
  if (!store) return concatenate(parts);
  const file = await store.concatenate(parts);
  // concatenate completes its disk copy before the source files are removed.
  for (const part of parts)
    if (part !== file) await store.remove?.(part);
  return file;
}

export async function loadStream(source, request, options = {}) {
  return loadStreamResources(source, request, options);
}

/**
 * Stage finite streams on disk. request returns a complete File and a bounded
 * sniffing prefix; store concatenates Files without loading them into memory.
 */
export async function loadStreamFiles(source, request, options = {}) {
  const { store } = options;
  if (!store?.concatenate || !store?.writeBytes)
    throw new Error("A temporary media file store is required");
  return loadStreamResources(source, request, {
    ...options,
    fileStore: store,
  });
}

/**
 * Load finite playlists only. request returns complete resources with validated response lengths.
 * onProgress counts validated media resources (including initialization data), excluding
 * playlists and encryption keys. Its total is null until every selected track is planned.
 */
async function loadStreamResources(
  source,
  request,
  {
    audioOnly = false,
    keyCache = new Map(),
    depth = 0,
    seen = new Set(),
    onProgress,
    progressState,
    fileStore,
  } = {},
) {
  if (depth > 5 || seen.has(source.url))
    throw new Error("Playlist recursion is unsupported");
  const progress = progressState || {
    resourcesCompleted: 0,
    resourcesTotal: 0,
    pendingPlans: 1,
  };
  const reportProgress = () =>
    onProgress?.({
      resourcesCompleted: progress.resourcesCompleted,
      resourcesTotal: progress.pendingPlans ? null : progress.resourcesTotal,
    });
  const resolvePlan = (resourceCount, additionalPlans = 0) => {
    progress.pendingPlans += additionalPlans - 1;
    progress.resourcesTotal += resourceCount;
    reportProgress();
  };
  const completeResource = () => {
    progress.resourcesCompleted++;
    reportProgress();
  };
  if (!progressState) reportProgress();
  const nextSeen = new Set(seen);
  nextSeen.add(source.url);
  const resource = async (descriptor) => {
    const result = await request(descriptor);
    if (fileStore && !result.file)
      throw new Error("The media response was not staged in a temporary file");
    return result;
  };
  const recurse = (next) =>
    loadStreamResources(next, request, {
      audioOnly,
      keyCache,
      depth: depth + 1,
      seen: nextSeen,
      onProgress,
      progressState: progress,
      fileStore,
    });
  const initial = await resource({
    url: source.url,
    playlist: source.kind !== "direct",
  });
  const kind = sniffMedia(initial.bytes);
  if (kind === "error" || kind === "unknown")
    throw new Error(
      "The server returned invalid or unsupported media. Nothing was saved.",
    );
  if (kind === "hls") {
    const parsed = parseHls(
      await playlistText(initial, fileStore),
      initial.url || source.url,
    );
    if (parsed.hasDrm)
      throw new Error(
        "DRM-protected HLS cannot be downloaded as a playable file.",
      );
    if (parsed.live)
      throw new Error(
        "Live recording is not supported. Choose a finished recording.",
      );
    if (parsed.variants.length) {
      const variant = source.variantUrl
        ? parsed.variants.find(
            (v) =>
              canonicalMediaUrl(v.url) === canonicalMediaUrl(source.variantUrl),
          )
        : parsed.variants[0];
      if (!variant)
        throw new Error("Selected HLS quality is no longer available. Rescan.");
      const track =
        parsed.audio.find(
          (a) => a["GROUP-ID"] === variant.audioGroup && a.DEFAULT === "YES",
        ) || parsed.audio.find((a) => a["GROUP-ID"] === variant.audioGroup);
      if (audioOnly && (track?.url || source.audioUrl))
        return recurse({ kind: "hls", url: track?.url || source.audioUrl });
      return recurse({
        kind: "hls",
        url: variant.url,
        audioUrl: track?.url || source.audioUrl,
      });
    }
    if (!parsed.segments.length)
      throw new Error("Playlist contains no media segments");
    if (audioOnly && source.audioUrl)
      return recurse({ kind: "hls", url: source.audioUrl });
    resolvePlan(
      parsed.segments.length + (parsed.init ? 1 : 0),
      source.audioUrl ? 1 : 0,
    );
    const parts = [];
    const getPart = async (part) => {
      let { bytes, file } = await resource({ ...part, segment: true });
      if (part.key) {
        if (part.key.METHOD !== "AES-128" || !part.key.url)
          throw new Error("Unsupported stream encryption");
        let key = keyCache.get(part.key.url);
        if (!key) {
          const keyResource = await resource({ url: part.key.url, key: true });
          if (fileStore && keyResource.file.size !== 16)
            throw new Error("Invalid HLS encryption key");
          const raw = fileStore
            ? new Uint8Array(await keyResource.file.slice(0, 16).arrayBuffer())
            : keyResource.bytes;
          if (raw.length !== 16) throw new Error("Invalid HLS encryption key");
          key = await crypto.subtle.importKey("raw", raw, "AES-CBC", false, [
            "decrypt",
          ]);
          keyCache.set(part.key.url, key);
          if (fileStore) await fileStore.remove?.(keyResource.file);
        }
        const iv = new Uint8Array(16);
        if (part.key.IV) {
          const hex = part.key.IV.replace(/^0x/i, "").padStart(32, "0");
          if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error("Invalid HLS IV");
          for (let i = 0; i < 16; i++)
            iv[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        } else {
          let value = BigInt(part.sequence || 0);
          for (let i = 15; i >= 0; i--) {
            iv[i] = Number(value & 255n);
            value >>= 8n;
          }
        }
        bytes = new Uint8Array(
          await crypto.subtle.decrypt(
            { name: "AES-CBC", iv },
            key,
            fileStore ? await file.arrayBuffer() : bytes,
          ),
        );
        if (fileStore) {
          const encryptedFile = file;
          file = await fileStore.writeBytes(bytes);
          bytes = bytes.subarray(0, FILE_PREFIX_LIMIT);
          await fileStore.remove?.(encryptedFile);
        }
      }
      if (["error", "hls", "dash"].includes(sniffMedia(bytes)))
        throw new Error(
          "A media segment returned an error or playlist instead of media",
        );
      completeResource();
      return fileStore ? file : bytes;
    };
    if (parsed.init) parts.push(await getPart(parsed.init));
    for (const segment of parsed.segments) parts.push(await getPart(segment));
    const video = await concatenateResources(parts, fileStore);
    // Release the individual video segments before fetching a separate audio track.
    parts.length = 0;
    const audio = source.audioUrl
      ? await recurse({ kind: "hls", url: source.audioUrl })
      : null;
    return {
      video,
      audio: audio?.video || null,
      duration: parsed.duration,
      demuxer:
        sniffMedia(
          fileStore
            ? new Uint8Array(
                await video.slice(0, FILE_PREFIX_LIMIT).arrayBuffer(),
              )
            : video,
        ) === "webm"
          ? "webm"
          : "mp4",
    };
  }
  if (kind === "dash") {
    const parsed = parseDash(
      await playlistText(initial, fileStore),
      initial.url || source.url,
    );
    if (parsed.hasDrm)
      throw new Error(
        "DRM-protected DASH cannot be downloaded as a playable file.",
      );
    if (parsed.live)
      throw new Error(
        "Live recording is not supported. Choose a finished recording.",
      );
    const variant =
      source.representationId == null
        ? parsed.variants[0]
        : parsed.variants.find(
            (v) => String(v.key) === String(source.representationId),
          );
    if (!variant)
      throw new Error(
        "Selected DASH representation is no longer available. Rescan.",
      );
    if (audioOnly && !variant.audio) throw new Error("No audio track was found");
    const tracks = audioOnly
      ? [variant.audio]
      : [variant.video, variant.audio].filter(Boolean);
    resolvePlan(
      tracks.reduce(
        (count, track) => count + track.segments.length + (track.init ? 1 : 0),
        0,
      ),
    );
    const getTrack = async (track) => {
      const parts = [];
      for (const part of [track.init, ...track.segments].filter(Boolean)) {
        const { bytes, file } = await resource({ ...part, segment: true });
        if (["error", "hls", "dash"].includes(sniffMedia(bytes)))
          throw new Error("DASH media segment is invalid");
        parts.push(fileStore ? file : bytes);
        completeResource();
      }
      return concatenateResources(parts, fileStore);
    };
    if (audioOnly) {
      return {
        video: await getTrack(variant.audio),
        audio: null,
        duration: parsed.duration,
        demuxer: variant.audio.mimeType?.includes("webm") ? "webm" : "mp4",
      };
    }
    return {
      video: await getTrack(variant.video),
      audio: variant.audio ? await getTrack(variant.audio) : null,
      duration: parsed.duration,
      demuxer: variant.video.mimeType?.includes("webm") ? "webm" : "mp4",
    };
  }
  if (source.kind !== "direct")
    throw new Error("The playlist URL no longer returns a playlist. Rescan.");
  resolvePlan(source.audioUrl ? 2 : 1);
  completeResource();
  const audioResource = source.audioUrl
    ? await resource({ url: mediaUrl(source.audioUrl).href })
    : null;
  if (
    audioResource &&
    ["error", "unknown", "hls", "dash"].includes(sniffMedia(audioResource.bytes))
  )
    throw new Error("The audio URL returned invalid or unsupported media");
  if (audioResource) completeResource();
  return {
    video: fileStore ? initial.file : initial.bytes,
    audio: audioResource
      ? fileStore
        ? audioResource.file
        : audioResource.bytes
      : null,
    duration: null,
    demuxer: kind === "webm" ? "webm" : "mp4",
  };
}
