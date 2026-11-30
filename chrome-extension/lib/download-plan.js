/**
 * Selected media -> download task, condensed from service/main.js:10350-10780.
 * No bytes are downloaded here. Full parser/LibAV implementations remain in
 * extension/; this module builds the original strategy names using plain data.
 */
import {AUDIO_FORMATS, VIDEO_FORMATS, asUrl, optionalValue} from "./model.js";
import {buildFilename, sanitizeFilename} from "./naming.js";
import {selectVariant} from "./selection.js";

function videoMuxer(demuxer, preferred) {
  if (demuxer === "mp4") return preferred;
  if (demuxer === "webm" || demuxer === "mkv") return "mkv";
  throw new Error(`Unsupported video demuxer: ${demuxer}`);
}

// Source vt:9164. Later entries replace a language/base-language alias in its Map.
export function chooseLanguageItem(items, preferredLanguages) {
  const byLanguage = new Map();
  for (const item of optionalValue(items) ?? []) {
    byLanguage.set(item.language, item);
    const base = item.language.split("-")[0];
    if (base) byLanguage.set(base, item);
  }
  for (const language of preferredLanguages) if (byLanguage.has(language)) return byLanguage.get(language);
  for (const language of preferredLanguages) {
    const base = language.split("-")[0];
    if (!base) continue;
    if (byLanguage.has(base)) return byLanguage.get(base);
    for (const [candidate, item] of byLanguage) if (candidate.split("-")[0] === base) return item;
  }
  return null;
}

export function buildDownloadTask(media, meta, {
  settings = {},
  playlistIndex,
  audioOnly = false,
  saveAs = false,
  basename,
  downloadId = `download_${crypto.randomUUID()}`,
  carryGetParams = () => false,
} = {}) {
  const options = {preferred_quality: 1080, preferred_av_muxer: "mp4", youtube_throttle: true,
    subtitle_languages: new Set(["en"]), ...settings};
  const naming = buildFilename(media, meta);
  const index = playlistIndex ?? selectVariant(media, options.preferred_quality);
  const entry = media.playlist?.[index];
  if (media.type !== "m3u8" && !entry) throw new Error("Missing selected playlist variant");
  const base = {
    download_id: downloadId, headers: new Headers(media.sent_headers ?? {}),
    good_basename: sanitizeFilename(basename ?? naming.basename), subdir: naming.subdir,
    save_as: saveAs, is_youtube: media.is_youtube, cache: media.cache,
    throttle: Boolean(media.is_youtube && options.youtube_throttle),
  };
  const subtitles = chooseLanguageItem(media.subtitles, options.subtitle_languages);
  function finish(task) {
    const url = asUrl(task.url);
    if (!url) throw new Error("Selected task has no valid media URL");
    return {...base, ...task, url, carry_get_params: Boolean(carryGetParams(url))};
  }

  if (media.type === "mpd_playlist") {
    const common = {url: media.master_url, entry: entry.index, duration: media.duration,
      will_use_jsfetch: true, audio_language: optionalValue(entry.audio_language),
      audio_track_id: optionalValue(entry.audio_id)};
    if (audioOnly || AUDIO_FORMATS.includes(entry.demuxer))
      return finish({...common, strategy: "mpd_audio_only", muxer: "mp3", extension: "mp3"});
    return finish({...common, strategy: "mpd_audio_video_one_source", muxer: options.preferred_av_muxer,
      extension: options.preferred_av_muxer, subtitles});
  }

  if (media.type === "youtube_format" || media.type === "m3u8_playlist") {
    const youtube = media.type === "youtube_format";
    const prefix = youtube ? "youtube" : "m3u8";
    const sourceUrl = (stream) => youtube ? stream?.url : stream;
    const audio = entry.av.audio, video = entry.av.video;
    const common = {will_use_jsfetch: false, audio_language: optionalValue(entry.audio_language)};
    if (!youtube) common.duration = media.duration;
    if (video === false || audioOnly) {
      const stream = audio || video;
      return finish({...common, strategy: `${prefix}_audio_only`, muxer: "mp3", extension: "mp3",
        url: sourceUrl(stream), ...(youtube ? {content_length: optionalValue(stream.content_length), duration: media.duration} : {})});
    }
    const muxer = videoMuxer(entry.demuxer, options.preferred_av_muxer);
    return finish({...common, strategy: `${prefix}_audio_video_${audio ? "two_sources" : "one_source"}`,
      muxer, extension: muxer, url: sourceUrl(video), subtitles,
      ...(audio ? {url_audio: asUrl(sourceUrl(audio))} : {}),
      ...(youtube ? {content_length: optionalValue(video.content_length),
        ...(audio ? {audio_content_length: optionalValue(audio.content_length)} : {})} : {})});
  }

  if (media.type === "m3u8") {
    const common = {url: media.url, duration: media.duration, will_use_jsfetch: true, audio_language: null};
    if (audioOnly || AUDIO_FORMATS.includes(media.demuxer))
      return finish({...common, strategy: "m3u8_audio_only", muxer: "mp3", extension: "mp3"});
    const muxer = videoMuxer(media.demuxer, options.preferred_av_muxer);
    return finish({...common, strategy: "m3u8_audio_video_one_source", muxer, extension: muxer, subtitles});
  }

  if (media.type === "http_playlist") {
    const container = optionalValue(media.libav_demuxer);
    const size = optionalValue(entry.size);
    if (audioOnly) return finish({strategy: "http_strip_audio_jsfetch", will_use_jsfetch: true,
      url: entry.av.video, size, muxer: "mp3", extension: "mp3"});
    const remux = (VIDEO_FORMATS.includes(container) && media.supports_byte_ranges) || (media.extension === "flv" && size == null);
    if (remux) {
      let muxer = container == null ? options.preferred_av_muxer
        : VIDEO_FORMATS.includes(container) ? videoMuxer(container, options.preferred_av_muxer) : "mp3";
      if (entry.av.audio) {
        muxer = videoMuxer(entry.demuxer, options.preferred_av_muxer);
        return finish({strategy: "http_audio_video_two_sources_jsfetch", will_use_jsfetch: true,
          url: entry.av.video, url_audio: asUrl(entry.av.audio), size, duration: media.duration,
          muxer, extension: muxer});
      }
      return finish({strategy: "http_audio_video_one_source_jsfetch", will_use_jsfetch: true,
        url: entry.av.video, size, muxer, extension: muxer});
    }
    // The source direct-copy branch takes playlist[0]'s URL even if another index was supplied.
    return finish({strategy: "http_audio_video_one_source", will_use_jsfetch: false,
      url: media.playlist[0].av.video, size, extension: media.extension});
  }
  throw new Error(`Unsupported media type: ${media.type}`);
}
