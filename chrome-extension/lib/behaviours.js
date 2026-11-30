/** Source service/main.js Dt:10190 and _o/oe/eu/ap/lp:10197-10224. */
import {asUrl, hashString} from "./model.js";

export function hasSiteBehaviour(settings, name, url) {
  const parsed = asUrl(url);
  if (!parsed) return false;
  // sp uniquely passes .host, including a non-default port, into source Dt.
  const hostname = name === "CONVERT_MPD_URL_TO_M3U8" ? parsed.host : parsed.hostname;
  const domain = hostname.split(".").slice(-2).join(".");
  const behaviourKey = `behaviour_hash_${hashString(name)}`;
  const domainKey = `domain_hash_${hashString(domain)}`;
  const behaviours = settings.remote_behaviours?.websites;
  return behaviours?.has(behaviourKey) === true && behaviours.get(behaviourKey).has(domainKey);
}

export function discoveryBehaviours(settings) {
  return {
    isBlocked: (url) => hasSiteBehaviour(settings, "BLOCK_MEDIA_DETECTION", url),
    usesFifo: (url) => hasSiteBehaviour(settings, "FIFO_DISCOVERED_WEBSITES", url),
    filterSimpleMedia: (url) => hasSiteBehaviour(settings, "FILTER_HTTP_M3U8_MEDIA", url),
    convertMpdToHls: (url, mediaUrl) => hasSiteBehaviour(settings, "CONVERT_MPD_URL_TO_M3U8", url) && /\.mpd/i.test(mediaUrl),
  };
}
