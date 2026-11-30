/**
 * Plain-data adapters for the bundled Option/Result/serde model.
 * Sources: extension/service/main.js:7727-7892 and factory/factory.js:462-474.
 * This study tree replaces Option<T> with T | null. It retains source field names.
 */
export function optionalValue(value) {
  if (value == null) return null;
  if (typeof value.isSome === "function") return value.isSome() ? value.value : null;
  if (value.__serde_tag === "none") return null;
  if (value.__serde_tag === "some") return deserialize(value.__serde_val);
  return value;
}

export function asUrl(value) {
  value = optionalValue(value);
  if (value == null || value === false) return null;
  if (value instanceof URL) return value;
  try { return new URL(value); } catch { return null; }
}

export function qualityHeight(quality) {
  return optionalValue(quality?.size)?.height ?? 0;
}

export const VIDEO_FORMATS = ["mp4", "webm", "mkv"];
export const AUDIO_FORMATS = ["mp3", "m4a", "ogg"];
export const MEDIA_EXTENSIONS = new Set([
  "3g2", "3gp", "aac", "ac3", "aiff", "amr", "ape", "asf", "au", "avi", "divx", "dts", "dv",
  "f4v", "flac", "flv", "h264", "m2t", "m2ts", "m2v", "m4a", "m4v", "mka", "mkv", "mov",
  "mp2", "mp3", "mp4", "mpe", "mpeg", "mpg", "mpv", "mts", "mxf", "oga", "ogg", "ogm", "ogv",
  "opus", "qt", "ra", "rm", "rmvb", "snd", "ts", "vob", "voc", "wav", "webm", "wma", "wmv", "wv", "y4m",
]);

// Ordered exactly as the source MIME subtype table, including its "mt2s" spelling.
const MIME_FORMATS = [
  [/(?:x-)?(?:pn-)?wave?/i, "wav", "wav"],
  [/(?:x-)?3gpp2?/i, "mp3", "3gpp"],
  [/(?:x-)?flac/i, "flac", "flac"],
  [/(?:x-)?flv/i, "mp3", "flv"],
  [/(?:x-)?m4a/i, "m4a", "m4a"],
  [/(?:x-)?m4v/i, "mp3", "m4v"],
  [/(?:x-)?matroska/i, "mp3", "mkv"],
  [/(?:x-)?mov/i, "mp3", "mov"],
  [/(?:x-)?mp2t/i, "mp3", "mp2t"],
  [/(?:x-)?mp4/i, "mp3", "mp4"],
  [/(?:x-)?mpeg/i, "mp3", "mpeg"],
  [/(?:x-)?mts/i, "mp3", "mt2s"],
  [/(?:x-)?msvideo/i, "avi", "avi"],
  [/(?:x-)?og./i, "oga", "ogv"],
  [/(?:x-)?webm/i, "oga", "webm"],
  [/(?:x-)?mkv/i, "mp3", "mkv"],
  [/(?:x-)?vorbis/i, "oga", "ogv"],
];
export function mediaExtensionFromMime(contentType) {
  if (!contentType) return null;
  const [major, subtype] = contentType.split(";")[0].trim().toLowerCase().split("/");
  if (!major || !subtype) return null;
  for (const [pattern, audio, video] of MIME_FORMATS)
    if (pattern.test(subtype)) return major === "audio" ? audio : video;
  return null;
}

// The source's cyrb53-style identity hash; URL/manifest hash, not video fingerprint.
export function hashString(text, seed = 0) {
  let first = 3735928559 ^ seed;
  let second = 1103547991 ^ seed;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    first = Math.imul(first ^ code, 2654435761);
    second = Math.imul(second ^ code, 1597334677);
  }
  first = Math.imul(first ^ (first >>> 16), 2246822507);
  first ^= Math.imul(second ^ (second >>> 13), 3266489909);
  second = Math.imul(second ^ (second >>> 16), 2246822507);
  second ^= Math.imul(first ^ (first >>> 13), 3266489909);
  return 4294967296 * (2097151 & second) + (first >>> 0);
}

/**
 * Tagged codec for these plain tasks; uses the source's tag names.
 * Null is None. A populated nullable field stays a primitive/object here rather
 * than magically becoming Some<T>; original engine objects need a schema adapter.
 */
export function serialize(value) {
  if (value == null) return {__serde_tag: "none"};
  if (value instanceof URL) return {__serde_tag: "url", __serde_val: value.href};
  if (value instanceof Headers) return {__serde_tag: "headers", __serde_val: [...value]};
  if (value instanceof Map) return {__serde_tag: "map", __serde_val: [...value].map(([k, v]) => [serialize(k), serialize(v)])};
  if (value instanceof Set) return {__serde_tag: "set", __serde_val: [...value].map(serialize)};
  if (value instanceof RegExp) return {__serde_tag: "regex", __serde_val: [value.source, value.flags]};
  if (Array.isArray(value)) return {__serde_tag: "array", __serde_val: value.map(serialize)};
  if (typeof value !== "object") return {__serde_tag: "primitive", __serde_val: value};
  return {__serde_tag: "object", __serde_val: Object.fromEntries(Object.entries(value).map(([k, v]) => [k, serialize(v)]))};
}
export function deserialize(value) {
  if (!value || !value.__serde_tag) return value;
  const data = value.__serde_val;
  switch (value.__serde_tag) {
    case "none": return null;
    case "some": case "ok": return deserialize(data);
    case "err": return {error: deserialize(data)};
    case "primitive": return data;
    case "url": return new URL(data);
    case "headers": return new Headers(data);
    case "regex": return new RegExp(...data);
    case "array": return data.map(deserialize);
    case "map": return new Map(data.map(([k, v]) => [deserialize(k), deserialize(v)]));
    case "set": return new Set(data.map(deserialize));
    case "object": return Object.fromEntries(Object.entries(data).map(([k, v]) => [k, deserialize(v)]));
    default: throw new Error(`Unknown source serde tag: ${value.__serde_tag}`);
  }
}
