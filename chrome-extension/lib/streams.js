import { asUrl, hashString } from "./model.js";

export const MAX_SEGMENTS = 10000;
export function mediaUrl(value, base) {
  const url = new URL(value, base);
  if (!["http:", "https:"].includes(url.protocol))
    throw new Error("Unsupported media URL");
  return url;
}

// Identity only: always fetch the untouched signed URL. Keep parameters which select actual content.
export function canonicalMediaUrl(value) {
  const url = asUrl(value);
  if (!url) return null;
  const copy = new URL(url);
  copy.hash = "";
  const mediaCdn =
    /(?:^|\.)(?:googlevideo\.com|fbcdn\.net|cdninstagram\.com|rumble\.com|rumble\.video|rumble\.cloud|1a-1791\.com|bilivideo\.com|vimeocdn\.com|wistia\.(?:com|net)|tiktokcdn(?:-us|-eu)?\.com|tiktokv\.com|ibytedtos\.com|byteoversea\.com|muscdn\.com|ttvnw\.net|jtvnw\.net|kaltura\.com)$/i.test(
      copy.hostname,
    );
  const facebookCdn = /(?:^|\.)(?:fbcdn\.net|cdninstagram\.com)$/i.test(
    copy.hostname,
  );
  const awsSignature =
    copy.searchParams.has("X-Amz-Signature") ||
    copy.searchParams.has("x-amz-signature");
  const cloudfrontSignature = [...copy.searchParams.keys()].some((key) =>
    /^key-pair-id$/i.test(key),
  );
  for (const key of [...copy.searchParams.keys()]) {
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
      copy.searchParams.delete(key);
  }
  copy.searchParams.sort();
  return copy.href;
}

export function isMediaFragment(value, contentType = "") {
  const url = asUrl(value);
  if (!url) return true;
  // YouTube sequence chunks and signed ranges cannot be requested as complete files.
  if (
    /(?:^|\.)googlevideo\.com$/i.test(url.hostname) &&
    url.pathname === "/videoplayback" &&
    (url.searchParams.has("sq") ||
      (url.searchParams.get("sparams") || "").split(",").includes("range"))
  )
    return true;
  return (
    /\.(?:ts|m4s|m2ts|cmfv|cmfa)$/i.test(url.pathname) ||
    /\.(?:ts|m4s|m2ts)$/i.test(url.searchParams.get("r_file") || "") ||
    /(?:mp2t|mpegts)/i.test(
      contentType + " " + (url.searchParams.get("r_type") || ""),
    )
  );
}

export function sniffMedia(bytes) {
  const text = new TextDecoder()
    .decode(bytes.subarray(0, 4096))
    .replace(/^\uFEFF/, "")
    .trimStart();
  if (text.startsWith("#EXTM3U")) return "hls";
  if (
    /^(?:(?:<\?xml[^>]*>|<!--[\s\S]*?-->)\s*)*<(?:(?:[\w.-]+):)?MPD\b/i.test(
      text,
    )
  )
    return "dash";
  if (/^(?:<!doctype\s+html|<html|<head|<body|\{|\[)/i.test(text))
    return "error";
  const box = new TextDecoder().decode(bytes.subarray(4, 8));
  if (
    ["ftyp", "styp", "moov", "moof", "sidx", "free", "skip", "mdat"].includes(
      box,
    )
  )
    return "mp4";
  if (
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  )
    return "webm";
  if (bytes[0] === 0x47 && (bytes[188] === 0x47 || bytes.length < 188))
    return "ts";
  if (
    text.startsWith("ID3") ||
    (bytes[0] === 255 && (bytes[1] & 0xe0) === 0xe0)
  )
    return "audio";
  if (
    text.startsWith("OggS") ||
    text.startsWith("RIFF") ||
    text.startsWith("fLaC")
  )
    return "audio";
  return "unknown";
}

export function hlsAttributes(text) {
  const attributes = {};
  for (const match of text.matchAll(/([\w-]+)=("[^"]*"|[^,]*)/g))
    attributes[match[1]] = match[2].replace(/^"|"$/g, "");
  return attributes;
}

function rangeDescriptor(text, previous, url) {
  if (!/^\d+(?:@\d+)?$/.test(text))
    throw new Error("Invalid playlist byte range");
  const [length, offset] = text.split("@").map(Number);
  const start = offset ?? (previous?.url === url ? previous.end + 1 : NaN);
  if (
    !Number.isSafeInteger(start) ||
    start < 0 ||
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    !Number.isSafeInteger(start + length - 1)
  )
    throw new Error("Invalid playlist byte range");
  return { start, end: start + length - 1 };
}

export function parseHls(
  text,
  base,
  { allowChangingInit = false, carryGetParams = false } = {},
) {
  if (text.length > 4 * 1024 * 1024)
    throw new Error("Playlist exceeds the supported size");
  text = text.replace(/^\uFEFF/, "");
  if (!/^#EXTM3U(?:\s|$)/.test(text.trimStart()))
    throw new Error("Not an HLS playlist");
  const variants = [],
    audio = [],
    segments = [];
  let pending = null,
    pendingRange = null,
    previousRange = null,
    duration = 0,
    segmentDuration = 0;
  let init = null,
    key = null,
    hasDrm = false,
    sequence = 0,
    discontinuity = false,
    discontinuitySequence = 0;
  const resolveUrl = (value) => {
    const url = mediaUrl(value, base);
    if (carryGetParams) {
      // These Rumble archive parameters address the playlist object itself, not its children.
      for (const [name, value] of mediaUrl(base).searchParams)
        if (!/^(?:r_file|r_type|r_range)$/i.test(name) && !url.searchParams.has(name))
          url.searchParams.append(name, value);
    }
    return url.href;
  };
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      if (pending) throw new Error("Incomplete HLS master playlist");
      pending = hlsAttributes(line.slice(18));
    } else if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = hlsAttributes(line.slice(13));
      if (attrs.TYPE === "AUDIO" && attrs.URI)
        audio.push({ ...attrs, url: resolveUrl(attrs.URI) });
    } else if (
      line.startsWith("#EXT-X-KEY:") ||
      line.startsWith("#EXT-X-SESSION-KEY:")
    ) {
      const attrs = hlsAttributes(line.slice(line.indexOf(":") + 1));
      if (!attrs.METHOD) throw new Error("Invalid HLS encryption declaration");
      const protectedKey =
        attrs.METHOD !== "NONE" &&
        (attrs.METHOD !== "AES-128" ||
          (attrs.KEYFORMAT && attrs.KEYFORMAT !== "identity"));
      hasDrm ||= Boolean(protectedKey);
      if (attrs.METHOD === "AES-128" && !protectedKey && !attrs.URI)
        throw new Error("HLS encryption key URL is missing");
      if (attrs.IV && !/^0x[\da-f]{1,32}$/i.test(attrs.IV))
        throw new Error("Invalid HLS IV");
      // A session key advertises encryption; it does not replace a media playlist's active key.
      if (line.startsWith("#EXT-X-KEY:"))
        key =
          attrs.METHOD === "NONE"
            ? null
            : {
                ...attrs,
                url:
                  attrs.URI && !protectedKey
                    ? resolveUrl(attrs.URI)
                    : null,
              };
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = hlsAttributes(line.slice(11));
      if (!attrs.URI) throw new Error("HLS initialization URL is missing");
      const url = resolveUrl(attrs.URI);
      if (key?.METHOD === "AES-128" && !key.IV)
        throw new Error("Encrypted HLS initialization requires an explicit IV");
      const next = {
        url,
        range: attrs.BYTERANGE
          ? rangeDescriptor(attrs.BYTERANGE, null, url)
          : null,
        key,
      };
      if (!allowChangingInit && init && JSON.stringify(init) !== JSON.stringify(next))
        throw new Error("Changing initialization tracks are not supported yet");
      init = next;
    } else if (line === "#EXT-X-DISCONTINUITY") {
      discontinuity = true;
      discontinuitySequence++;
    } else if (line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE:")) {
      const value = line.slice(30);
      discontinuitySequence = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(discontinuitySequence))
        throw new Error("Invalid HLS discontinuity sequence");
    } else if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      const value = line.slice(22);
      sequence = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(sequence))
        throw new Error("Invalid HLS media sequence");
    } else if (line.startsWith("#EXTINF:")) {
      segmentDuration = Number(line.slice(8).split(",")[0]);
      if (!Number.isFinite(segmentDuration) || segmentDuration < 0)
        throw new Error("Invalid HLS segment duration");
    } else if (line.startsWith("#EXT-X-BYTERANGE:"))
      pendingRange = line.slice(17);
    else if (!line.startsWith("#")) {
      const url = resolveUrl(line);
      if (pending) {
        const [width, height] = (pending.RESOLUTION || "")
          .split("x")
          .map(Number);
        variants.push({
          url,
          width: width || null,
          height: height || null,
          bitrate: Number(pending.BANDWIDTH) || null,
          codecs: pending.CODECS || null,
          audioGroup: pending.AUDIO || null,
        });
        pending = null;
      } else {
        const range = pendingRange
          ? rangeDescriptor(pendingRange, previousRange, url)
          : null;
        previousRange = range ? { ...range, url } : null;
        if (!Number.isSafeInteger(sequence) || !Number.isSafeInteger(discontinuitySequence))
          throw new Error("Invalid HLS media sequence");
        segments.push({
          url,
          range,
          key,
          sequence: sequence++,
          duration: segmentDuration || 0,
          init,
          discontinuity,
          discontinuitySequence,
        });
        duration += segmentDuration || 0;
        if (!Number.isFinite(duration))
          throw new Error("Invalid HLS playlist duration");
        pendingRange = null;
        segmentDuration = 0;
        discontinuity = false;
      }
    }
    if (
      segments.length > MAX_SEGMENTS ||
      variants.length > 100 ||
      audio.length > 100
    )
      throw new Error("Playlist exceeds the supported segment count");
  }
  if (pending || pendingRange) throw new Error("Incomplete HLS playlist");
  if (variants.length && segments.length)
    throw new Error("Mixed HLS master and media playlists are unsupported");
  const endList = lines.includes("#EXT-X-ENDLIST");
  return {
    kind: "hls",
    variants,
    audio,
    segments,
    init,
    hasDrm,
    duration,
    live: !variants.length && !endList,
  };
}

// Small non-validating XML reader: no DTD/entities or executable document content.
export function parseXml(text) {
  if (text.length > 4 * 1024 * 1024)
    throw new Error("DASH manifest exceeds the supported size");
  if (/<!DOCTYPE|<!ENTITY/i.test(text))
    throw new Error("Unsupported XML declarations");
  const root = { name: "root", attrs: {}, children: [], text: "" },
    stack = [root];
  const decode = (value) =>
    value.replace(/&(?:amp|quot|apos|lt|gt|#\d+|#x[\da-f]+);/gi, (m) => {
      if (m[1] !== "#")
        return {
          "&amp;": "&",
          "&quot;": '"',
          "&apos;": "'",
          "&lt;": "<",
          "&gt;": ">",
        }[m.toLowerCase()];
      const number =
        m[2].toLowerCase() === "x"
          ? Number.parseInt(m.slice(3, -1), 16)
          : Number(m.slice(2, -1));
      if (
        !Number.isInteger(number) ||
        number < 1 ||
        number > 0x10ffff ||
        (number >= 0xd800 && number <= 0xdfff)
      )
        throw new Error("Invalid XML character reference");
      return String.fromCodePoint(number);
    });
  const tokens =
    text.match(
      /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?(?:[^?]|\?(?!>))*\?>|<(?:(?:"[^"]*"|'[^']*'|[^'"<>])*)>|[^<]+/g,
    ) || [];
  if (tokens.join("") !== text || tokens.length > 100000)
    throw new Error("Malformed or oversized DASH XML");
  let count = 0;
  for (const token of tokens) {
    if (token.startsWith("<!--") || token.startsWith("<?")) continue;
    if (token.startsWith("<![CDATA[")) {
      stack.at(-1).text += token.slice(9, -3);
      continue;
    }
    if (token.startsWith("<!")) throw new Error("Unsupported XML declarations");
    if (token.startsWith("</")) {
      const closing = token.match(/^<\/([\w.-]+(?::[\w.-]+)?)\s*>$/);
      if (!closing) throw new Error("Malformed DASH XML");
      const name = closing[1];
      if (stack.length < 2 || stack.pop().qualifiedName !== name)
        throw new Error("Malformed DASH XML");
    } else if (token.startsWith("<")) {
      const opening = token.match(/^<([\w.-]+(?::[\w.-]+)?)([\s\S]*?)(\/?)>$/);
      if (!opening) throw new Error("Malformed DASH XML");
      const qualifiedName = opening[1],
        name = qualifiedName.split(":").at(-1);
      const attrs = {};
      let rest = opening[2];
      const qualifiedAttrs = new Set();
      while (rest.trim()) {
        const match = rest.match(
          /^\s+([\w.-]+(?::[\w.-]+)?)\s*=\s*(?:"([^"]*)"|'([^']*)')/,
        );
        if (!match || qualifiedAttrs.has(match[1]))
          throw new Error("Malformed DASH XML attributes");
        qualifiedAttrs.add(match[1]);
        attrs[match[1].split(":").at(-1)] = decode(match[2] ?? match[3]);
        rest = rest.slice(match[0].length);
      }
      const node = { name, qualifiedName, attrs, children: [], text: "" };
      stack.at(-1).children.push(node);
      if (!opening[3]) stack.push(node);
      if (stack.length > 50 || ++count > 50000)
        throw new Error("DASH XML is too deeply nested or oversized");
    } else stack.at(-1).text += decode(token);
  }
  if (
    stack.length !== 1 ||
    root.children.length !== 1 ||
    root.text.trim().replace(/^\uFEFF/, "")
  )
    throw new Error("Incomplete or malformed DASH XML");
  return root.children[0];
}
const child = (node, name) => node?.children.find((c) => c.name === name);
const children = (node, name) =>
  node?.children.filter((c) => c.name === name) || [];
function seconds(value) {
  if (!value) return 0;
  const match = String(value || "").match(
    /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/,
  );
  if (!match || !match.slice(1).some((part) => part != null))
    throw new Error("Invalid DASH duration");
  const result =
    (Number(match[1]) || 0) * 86400 +
    (Number(match[2]) || 0) * 3600 +
    (Number(match[3]) || 0) * 60 +
    (Number(match[4]) || 0);
  if (!Number.isFinite(result) || result > Number.MAX_SAFE_INTEGER)
    throw new Error("Invalid DASH duration");
  return result;
}
const integerAttribute = (value, fallback) =>
  value == null ? fallback : /^[+-]?\d+$/.test(value) ? Number(value) : NaN;
function templateUrl(template, id, bandwidth, number, time) {
  return template
    .replace(/\$\$/g, "\u0000")
    .replace(
      /\$(RepresentationID|Bandwidth|Number|Time)(?:%0(\d+)d)?\$/g,
      (_, name, width) => {
        const value = {
          RepresentationID: id,
          Bandwidth: bandwidth,
          Number: number,
          Time: time,
        }[name];
        if (value == null || Number(width || 0) > 20)
          throw new Error("Unsupported DASH segment template substitution");
        return String(value).padStart(Number(width) || 0, "0");
      },
    )
    .replace(/\u0000/g, "$");
}
export function parseDash(text, base) {
  const mpd = parseXml(text);
  if (mpd?.name !== "MPD") throw new Error("Not a DASH manifest");
  const periods = children(mpd, "Period");
  const containsProtection = (node) =>
    node.name === "ContentProtection" || node.children.some(containsProtection);
  const hasDrm = containsProtection(mpd);
  if (hasDrm)
    return {
      kind: "dash",
      hasDrm: true,
      variants: [],
      live: false,
      duration: 0,
    };
  if (mpd.attrs.type === "dynamic")
    return {
      kind: "dash",
      hasDrm: false,
      variants: [],
      live: true,
      duration: 0,
    };
  if (periods.length !== 1)
    throw new Error("Multi-period DASH manifests are not supported yet");
  const period = periods[0],
    duration = period.attrs.duration
      ? seconds(period.attrs.duration)
      : Math.max(
          0,
          seconds(mpd.attrs.mediaPresentationDuration) -
            seconds(period.attrs.start),
        );
  const baseAt = (node, parent) =>
    child(node, "BaseURL")
      ? mediaUrl(child(node, "BaseURL").text.trim(), parent).href
      : parent;
  const periodBase = baseAt(period, baseAt(mpd, base));
  const tracks = [];
  const trackIndices = { video: 0, audio: 0 };
  for (const adaptation of children(period, "AdaptationSet")) {
    const adaptationBase = baseAt(adaptation, periodBase);
    for (const representation of children(adaptation, "Representation")) {
      const attrs = { ...adaptation.attrs, ...representation.attrs };
      const contentType =
        attrs.contentType ||
        attrs.mimeType?.split("/")[0] ||
        (/^(?:avc|hvc|hev|vp|av0|mp4v)/.test(attrs.codecs || "") ||
        attrs.width ||
        attrs.height
          ? "video"
          : /^(?:mp4a|aac|opus|vorbis|ac-|ec-)/.test(attrs.codecs || "")
            ? "audio"
            : null);
      if (!["video", "audio"].includes(contentType)) continue;
      const trackBase = baseAt(representation, adaptationBase);
      const templates = [period, adaptation, representation]
        .map((n) => child(n, "SegmentTemplate"))
        .filter(Boolean);
      const addressing = [period, adaptation, representation]
        .flatMap((n) =>
          n.children.filter((c) =>
            ["SegmentTemplate", "SegmentList", "SegmentBase"].includes(c.name),
          ),
        )
        .at(-1);
      const template =
        addressing?.name === "SegmentTemplate" ? templates.at(-1) : null;
      const lists = [period, adaptation, representation]
        .map((n) => child(n, "SegmentList"))
        .filter(Boolean);
      const list = addressing?.name === "SegmentList" ? lists.at(-1) : null;
      let init = null,
        segments = [];
      const byteRange = (value) => {
        if (!/^\d+-\d+$/.test(value))
          throw new Error("Invalid DASH byte range");
        const [start, end] = value.split("-").map(Number);
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          end < start
        )
          throw new Error("Invalid DASH byte range");
        return { start, end };
      };
      if (template) {
        const t = Object.assign({}, ...templates.map((n) => n.attrs));
        const timescale = integerAttribute(t.timescale, 1),
          start = integerAttribute(t.startNumber, 1);
        const offset = integerAttribute(t.presentationTimeOffset, 0);
        if (
          !t.media ||
          !Number.isSafeInteger(timescale) ||
          timescale <= 0 ||
          !Number.isSafeInteger(start) ||
          start < 0 ||
          !Number.isSafeInteger(offset) ||
          offset < 0
        )
          throw new Error("Unsupported DASH segment template");
        const resolve = (value, number, time) =>
          mediaUrl(
            templateUrl(value, attrs.id, attrs.bandwidth, number, time),
            trackBase,
          ).href;
        if (t.initialization)
          init = { url: resolve(t.initialization, start, 0) };
        const timeline = templates
          .map((n) => child(n, "SegmentTimeline"))
          .filter(Boolean)
          .at(-1);
        let time = 0,
          number = start;
        if (timeline) {
          const entries = children(timeline, "S");
          for (let idx = 0; idx < entries.length; idx++) {
            const s = entries[idx].attrs,
              d = integerAttribute(s.d);
            if (s.t != null) time = integerAttribute(s.t);
            if (
              !Number.isSafeInteger(d) ||
              d <= 0 ||
              !Number.isSafeInteger(time) ||
              time < 0
            )
              throw new Error("Invalid DASH timeline");
            const repeat = integerAttribute(s.r, 0);
            if (!Number.isSafeInteger(repeat) || repeat < -1)
              throw new Error("Invalid DASH timeline repeat");
            const nextTime = entries[idx + 1]?.attrs.t;
            const endTime =
              nextTime == null
                ? duration * timescale + offset
                : integerAttribute(nextTime);
            const count =
              repeat === -1 ? Math.ceil((endTime - time) / d) : repeat + 1;
            if (
              !Number.isSafeInteger(count) ||
              count < 1 ||
              count + segments.length > MAX_SEGMENTS
            )
              throw new Error("Unsupported DASH timeline length");
            for (let i = 0; i < count; i++, time += d, number++) {
              if (!Number.isSafeInteger(number) || !Number.isSafeInteger(time))
                throw new Error("Invalid DASH timeline");
              segments.push({ url: resolve(t.media, number, time) });
            }
          }
        } else {
          const d = integerAttribute(t.duration),
            count = Math.ceil((duration * timescale) / d);
          if (
            !Number.isSafeInteger(d) ||
            d <= 0 ||
            !Number.isSafeInteger(count) ||
            count < 1 ||
            count > MAX_SEGMENTS ||
            !Number.isSafeInteger(start + count - 1)
          )
            throw new Error("DASH segment duration is unavailable");
          for (let i = 0; i < count; i++)
            segments.push({ url: resolve(t.media, start + i, i * d) });
        }
      } else if (list) {
        const initialization = lists
          .map((n) => child(n, "Initialization"))
          .filter(Boolean)
          .at(-1);
        if (initialization)
          init = {
            url: mediaUrl(
              initialization.attrs.sourceURL || trackBase,
              trackBase,
            ).href,
            range: initialization.attrs.range
              ? byteRange(initialization.attrs.range)
              : null,
          };
        const urls =
          lists
            .map((n) => children(n, "SegmentURL"))
            .filter((v) => v.length)
            .at(-1) || [];
        if (urls.length > MAX_SEGMENTS)
          throw new Error(
            "DASH representation exceeds the supported segment count",
          );
        segments = urls.map((s) => ({
          url: mediaUrl(s.attrs.media || trackBase, trackBase).href,
          range: s.attrs.mediaRange ? byteRange(s.attrs.mediaRange) : null,
        }));
      } else if (
        trackBase !== base &&
        !/\.mpd(?:\?|$)/i.test(trackBase) &&
        !new URL(trackBase).pathname.endsWith("/")
      ) {
        // SegmentBase's indexed single file can be demuxed in full, including its initialization boxes.
        segments = [{ url: trackBase }];
      } else
        throw new Error("DASH representation has no supported segment source");
      if (!segments.length || segments.length > MAX_SEGMENTS)
        throw new Error("DASH representation has no media segments");
      tracks.push({
        id: attrs.id,
        contentType,
        representationIndex: trackIndices[contentType]++,
        mimeType: attrs.mimeType,
        codecs: attrs.codecs,
        width: Number(attrs.width) || null,
        height: Number(attrs.height) || null,
        bitrate: Number(attrs.bandwidth) || null,
        init,
        segments,
      });
    }
  }
  const audio = tracks
    .filter((t) => t.contentType === "audio")
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
  const variants = tracks
    .filter((t) => t.contentType === "video")
    .map((video) => ({
      video,
      audio: audio || null,
      key: String(video.id),
      height: video.height,
      width: video.width,
      bitrate: video.bitrate,
      codecs: video.codecs,
    }));
  return { kind: "dash", hasDrm, live: false, duration, variants };
}

export function streamHash(value) {
  return `stream_${hashString(canonicalMediaUrl(value))}`;
}
