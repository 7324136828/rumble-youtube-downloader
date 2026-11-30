/**
 * Readable reconstruction of the shipped candidate and variant selection rules.
 *
 * Evidence in the formatted, unchanged-behavior extension:
 *   extension/content/panel.js:12772-12857  quality/SMART comparators and variants
 *   extension/content/panel.js:14031-14035  selectable display ordering
 *   extension/service/main.js:7730-7732    format preference order
 *   extension/service/main.js:7856-7888    quality comparator/variant selector
 *   extension/service/main.js:22571-22595  default action takes first Map entry
 *
 * This module adapts the bundle's Option<URL/number/size> fields to ordinary
 * nullable fields through model.js. It accepts both representations. Candidate
 * field names and the ordered comparisons are retained. It operates on supplied
 * metadata only; it does not discover media, contact sites, or initiate downloads.
 */

import { asUrl, optionalValue, qualityHeight } from "./model.js";

const FORMAT_PREFERENCE = ["mp4", "webm", "mkv", "mp3", "m4a", "ogg"];

function compareHeight(a, b) {
  const heightA = qualityHeight(a);
  const heightB = qualityHeight(b);
  return heightA > heightB ? -1 : heightA < heightB ? 1 : 0;
}

/** Compare quality objects, placing greater height and then bitrate first. */
export function compareQuality(a, b) {
  const heightComparison = compareHeight(a, b);
  if (heightComparison !== 0) return heightComparison;

  const bitrateA = optionalValue(a?.bitrate) ?? 0;
  const bitrateB = optionalValue(b?.bitrate) ?? 0;
  return bitrateA > bitrateB ? -1 : bitrateA < bitrateB ? 1 : 0;
}

function firstQuality(media) {
  return media.playlist?.[0]?.quality;
}

function hostnameGroup(hostname) {
  // The original uses two labels, rather than a public-suffix/domain lookup.
  return hostname.split(".").slice(-2).join(".");
}

/**
 * Compare two media candidates in the popup's SMART display order.
 *
 * These are successive conditions, not components of a score. Some original
 * branches deliberately have no equality case: equal YouTube timestamps return
 * +1, and two differing initiator hostnames in the page's hostname group can
 * compare as -1 in either direction. Those quirks are preserved for inspection.
 */
export function compareSmartMedia(a, b, pageUrl) {
  if (a.is_youtube && b.is_youtube) {
    if (a.type !== b.type && a.type !== "m3u8" && b.type !== "m3u8") {
      const heightComparison = compareHeight(firstQuality(a), firstQuality(b));
      return heightComparison === 0
        ? a.type === "youtube_format"
          ? -1
          : 1
        : heightComparison;
    }
    return a.discovery_timestamp_ms > b.discovery_timestamp_ms ? -1 : 1;
  }

  if (a.is_youtube && !b.is_youtube) return -1;
  if (!a.is_youtube && b.is_youtube) return 1;

  if (a.type !== b.type) {
    if (a.type === "mpd_playlist") return -1;
    if (b.type === "mpd_playlist") return 1;
    if (a.type === "m3u8_playlist") return -1;
    if (b.type === "m3u8_playlist") return 1;
  }

  if (a.type === "m3u8_playlist" && b.type === "m3u8_playlist") {
    if (typeof a.duration === "number" && b.duration === "live") return -1;
    if (typeof b.duration === "number" && a.duration === "live") return 1;
  }

  const page = asUrl(pageUrl);
  if (page) {
    const pageGroup = hostnameGroup(page.hostname);
    const initiatorA = asUrl(a.initiator)?.hostname ?? "noop";
    const initiatorB = asUrl(b.initiator)?.hostname ?? "noop";
    if (initiatorA !== initiatorB) {
      if (hostnameGroup(initiatorA) === pageGroup) return -1;
      if (hostnameGroup(initiatorB) === pageGroup) return 1;
    }
  }

  if (a.type === b.type) {
    const difference = b.discovery_timestamp_ms - a.discovery_timestamp_ms;
    if (Math.abs(difference) > 4000) {
      return b.discovery_timestamp_ms > a.discovery_timestamp_ms ? 1 : -1;
    }
  }

  if (a.type === "m3u8_playlist" && b.type === "m3u8_playlist") {
    if (
      a.duration !== b.duration &&
      typeof a.duration === "number" &&
      typeof b.duration === "number"
    ) {
      if (a.duration > b.duration) return -1;
      if (a.duration < b.duration) return 1;
    }
    return compareQuality(firstQuality(a), firstQuality(b));
  }

  if (a.type === "http_playlist" && b.type === "http_playlist") {
    const sizeA = optionalValue(a.playlist?.[0]?.size);
    const sizeB = optionalValue(b.playlist?.[0]?.size);
    if (sizeA != null && sizeB != null) {
      if (sizeA > sizeB) return -1;
      if (sizeB > sizeA) return 1;
    }
  }

  return 0;
}

/**
 * Return a sorted copy of an iterable of candidates, or a discovery Map's values.
 * Sorting the copy does not reorder the Map used by the default-action shortcut.
 * Unknown modes follow the original UI's fallback to SMART.
 */
export function orderMedia(candidates, pageUrl, mode = "SMART") {
  const ordered = Array.from(candidates instanceof Map ? candidates.values() : candidates);
  if (mode === "NEWEST") {
    return ordered.sort((a, b) => b.discovery_timestamp_ms - a.discovery_timestamp_ms);
  }
  if (mode === "OLDEST") {
    return ordered.sort((a, b) => a.discovery_timestamp_ms - b.discovery_timestamp_ms);
  }
  return ordered.sort((a, b) => compareSmartMedia(a, b, pageUrl));
}

/**
 * Return the selected playlist index. A manual preferred_entry wins; otherwise
 * match the requested height exactly, using the original format preference.
 * null means "highest", implemented as index 0. Missing height matches also
 * fall back to index 0, rather than choosing the nearest available resolution.
 * Builders normally order playlist variants with compareQuality beforehand.
 */
export function selectVariant(media, preferredHeight = 1080) {
  const playlist = media.playlist ?? [];
  const preferredEntry = optionalValue(media.preferred_entry);
  if (preferredEntry != null && playlist[preferredEntry]) return preferredEntry;

  if (preferredHeight) {
    for (const format of FORMAT_PREFERENCE) {
      for (let index = 0; index < playlist.length; index++) {
        const entry = playlist[index];
        const size = optionalValue(entry.quality?.size);
        if (entry.demuxer === format && size != null && size.height === preferredHeight) {
          return index;
        }
      }
    }
  }
  return 0;
}

/** First remaining Map entry, regardless of the popup's SMART/display ordering. */
export function firstStoredCandidate(discoveryMap) {
  return discoveryMap?.values().next().value;
}
