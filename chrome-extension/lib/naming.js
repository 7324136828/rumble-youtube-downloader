/**
 * Metadata and smart naming reconstructed from the shipped implementation.
 * Evidence: service/main.js Of:12503, Ar:10157, xt:10144, $S:12313;
 * injected/youtube.js QR:44543 and injected/vimeo.js Q_:12584.
 * DOM and site response objects are supplied by callers; this module performs
 * no browser injection, remote requests, or media execution.
 */
import {
  asUrl,
  optionalValue,
  mediaExtensionFromMime,
  MEDIA_EXTENSIONS,
  VIDEO_FORMATS,
  AUDIO_FORMATS,
} from "./model.js";

const DEFAULT_RULE = Object.freeze({
  template: "%title",
  max_length: 64,
  selector: null,
  replace: [],
  subdir: "",
});

function unpack(value) {
  return optionalValue(value);
}

function membersContain(collection, value) {
  return typeof collection?.has === "function"
    ? collection.has(value)
    : collection?.includes(value) === true;
}

/** Preserve the source's thumbnail selector ordering and metadata-title rule. */
export function readPageMetadata(doc, { forceDocumentTitle = false } = {}) {
  let thumbnail = null;
  const selectors = [
    ["#vp-preview", "data-thumb"],
    ["video", "poster"],
    ["meta[name*=':image' i], meta[property*=':image' i]", "content"],
    ["link[rel='image_src'], link[rel='thumbnail'], link[as='image']", "href"],
  ];
  for (const [selector, attribute] of selectors) {
    for (const element of doc.querySelectorAll(selector)) {
      const candidate = element.getAttribute(attribute);
      if (typeof candidate === "string") {
        thumbnail = candidate;
        break;
      }
    }
    if (thumbnail) break;
  }
  let title = doc.title;
  if (!forceDocumentTitle || !title) {
    for (const element of doc.querySelectorAll("meta[name*=':title' i], meta[property*=':title' i]")) {
      if (element.content) {
        title = element.content;
        break;
      }
    }
  }
  return {
    title: typeof title === "string" && title ? title : null,
    thumbnail_url: asUrl(
      typeof thumbnail === "string" && thumbnail.startsWith("//")
        ? "https:" + thumbnail
        : thumbnail,
    ),
  };
}

/** Some("") still wins over later candidates, matching Option.or in Ar. */
export function chooseTitle(media = {}, pageMetadata = {}) {
  for (const candidate of [media.title, pageMetadata.title, media.filename]) {
    const value = unpack(candidate);
    if (value !== null && value !== undefined) return value.trim();
  }
  return null;
}

/** NFC + the shipped Unicode filename filter; this is not a path validator. */
export function sanitizeFilename(value) {
  const sanitized = String(value ?? "")
    .trim()
    .normalize("NFC")
    .replace(/^\.+/gu, "")
    .replace(/[^\p{L}\p{N}\p{M}\-\s_\.]/gu, "")
    .replace(/-+/gu, "-")
    .replace(/\s+/gu, " ")
    .replace(/^(\s|-)+/gu, "")
    .substring(0, 190)
    .replace(/(\s|-)+$/gu, "");
  return sanitized.length === 0 ? "no-name" : sanitized;
}

function replacementPattern(value) {
  if (value instanceof RegExp) return value;
  // ip compiles TOML `from` strings with gi, retaining invalid patterns as
  // literal strings. Ar then applies replaceAll after its first length bound.
  try {
    return new RegExp(value, "gi");
  } catch {
    return value;
  }
}

/** Return a basename and existing subdirectory, without inventing an extension. */
export function buildFilename(media = {}, metadata = {}, rule = null) {
  const selected = rule ?? metadata.smartnaming_rule ?? DEFAULT_RULE;
  const naming = { ...DEFAULT_RULE, ...selected };
  const title = chooseTitle(media, metadata);
  const pageUrl = asUrl(unpack(metadata.url));
  let hostname;
  if (pageUrl) {
    const parts = pageUrl.host.split(".").slice(-2);
    parts.pop();
    hostname = parts[0];
  }
  let basename = naming.template;
  const replacePlaceholder = (placeholder, value) => {
    if (value) {
      basename = basename.replace(placeholder, value);
    } else {
      basename = basename.replace(` ${placeholder}`, "");
      basename = basename.replace(`-${placeholder}`, "");
      basename = basename.replace(`_${placeholder}`, "");
      basename = basename.replace(placeholder, "");
    }
  };
  replacePlaceholder("%title", title);
  replacePlaceholder("%hostname", hostname);
  replacePlaceholder("%selector", unpack(naming.selector));
  basename = basename || title || hostname || "";
  const maxLength = typeof naming.max_length === "number" && naming.max_length >= 1
    ? naming.max_length
    : DEFAULT_RULE.max_length;
  basename = sanitizeFilename(basename).substring(0, maxLength);
  for (const replacement of naming.replace ?? []) {
    basename = basename.replaceAll(replacementPattern(replacement.from), replacement.to);
  }
  return {
    basename: sanitizeFilename(basename).substring(0, maxLength),
    subdir: naming.subdir,
  };
}

/** YouTube's basic_info title, smallest thumbnail, and original duration fallback. */
export function metadataFromYouTube(info, doc) {
  const basic = info?.basic_info ?? {};
  const thumbnails = Array.isArray(basic.thumbnail)
    ? [...basic.thumbnail].sort((a, b) => a.height - b.height)
    : [];
  let duration = "unknown";
  if (basic.duration) duration = basic.duration;
  else if (basic.is_live) duration = "live";
  return {
    title: basic.title ? basic.title : typeof doc?.title === "string" ? doc.title : null,
    thumbnail_url: asUrl(thumbnails[0]?.url),
    duration,
  };
}

/** Vimeo prefers thumbs.base, then thumbnail_url, without title-page fallback. */
export function metadataFromVimeo(config) {
  const video = config?.video ?? {};
  return {
    title: video.title || null,
    thumbnail_url: asUrl(video.thumbs?.base || video.thumbnail_url),
  };
}

function splitFilename(filename) {
  if (!filename) return null;
  const match = filename.match(/^(.*)\.([^\.]+)$/);
  return match && match[1] && match[2]
    ? { basename: match[1], extension: match[2].toLowerCase() }
    : null;
}

/**
 * $S walks URL -> Content-Disposition -> MIME candidates, so the last recognized
 * extension wins while an earlier basename can remain. Container and normalized
 * output extension intentionally differ for WebM (webm -> mkv).
 * Invalid percent encoding in filename*= raises URIError as in the source.
 */
export function detectMediaFilename({ url, contentDisposition, contentType } = {}) {
  const parsedUrl = asUrl(unpack(url));
  const urlFilename = parsedUrl?.pathname.split("/").pop();
  let headerFilename;
  if (contentDisposition) {
    const match = contentDisposition.match(
      /filename\*=(?:UTF-8'')?['"]?([^'";]*)['"]?|filename=['"]?([^'";]*)['"]?/i,
    );
    if (match?.[1]) headerFilename = decodeURIComponent(match[1]);
    else if (match?.[2]) headerFilename = match[2];
  }
  const candidates = [splitFilename(urlFilename), splitFilename(headerFilename)].filter(Boolean);
  const mimeExtension = unpack(mediaExtensionFromMime(contentType));
  if (mimeExtension) candidates.push({ basename: null, extension: mimeExtension });
  let extension = null;
  let filename = null;
  for (const candidate of candidates) {
    if (membersContain(MEDIA_EXTENSIONS, candidate.extension)) {
      extension = candidate.extension;
      if (candidate.basename) filename = candidate.basename;
    }
  }
  let container = null;
  if (membersContain(VIDEO_FORMATS, extension) || membersContain(AUDIO_FORMATS, extension)) {
    container = extension;
    if (membersContain(VIDEO_FORMATS, container)) extension = container === "mp4" ? "mp4" : "mkv";
  }
  return { container, extension: extension || "mp4", filename };
}
