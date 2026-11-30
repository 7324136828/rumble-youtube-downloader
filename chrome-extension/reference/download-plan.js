// Exact source excerpts for inspection. Declarations have unresolved bundled dependencies.
// Do not import this file as a standalone runtime module. See ../README.md.


// Source: extension/service/main.js:10350 — bundled name Vv
function Vv(e, t, i, n, r, o, a) {
  n = xt(n);
  let u = `download_${crypto.randomUUID()}`,
    s = je(e.sent_headers),
    l = e.playlist[o],
    d = e.playlist[o].index,
    c = Pi(a, e);
  if (t || er(e.playlist[o].demuxer))
    return {
      download_id: u,
      headers: s,
      good_basename: n,
      subdir: r,
      save_as: i,
      will_use_jsfetch: !0,
      muxer: "mp3",
      strategy: "mpd_audio_only",
      url: e.master_url,
      carry_get_params: oe(a, e.master_url),
      entry: d,
      duration: e.duration,
      extension: "mp3",
      is_youtube: e.is_youtube,
      throttle: c,
      cache: e.cache,
      audio_language: l.audio_language,
      audio_track_id: l.audio_id,
    };
  {
    let f = e.subtitles.andThen((m) => vt(m, a.subtitle_languages, (h) => h.language));
    return {
      download_id: u,
      headers: s,
      good_basename: n,
      subdir: r,
      save_as: i,
      will_use_jsfetch: !0,
      muxer: a.preferred_av_muxer,
      strategy: "mpd_audio_video_one_source",
      url: e.master_url,
      carry_get_params: oe(a, e.master_url),
      entry: d,
      duration: e.duration,
      extension: a.preferred_av_muxer,
      is_youtube: e.is_youtube,
      throttle: c,
      cache: e.cache,
      subtitles: f,
      audio_language: l.audio_language,
      audio_track_id: l.audio_id,
    };
  }
}


// Source: extension/service/main.js:10403 — bundled name Bv
function Bv(e, t, i, n, r, o, a) {
  n = xt(n);
  let u = `download_${crypto.randomUUID()}`,
    s = e.playlist[o],
    l = je(e.sent_headers),
    d = Pi(a, e);
  if (s.av.video == !1)
    return {
      download_id: u,
      headers: l,
      good_basename: n,
      subdir: r,
      save_as: i,
      will_use_jsfetch: !1,
      strategy: "youtube_audio_only",
      muxer: "mp3",
      url: s.av.audio.url,
      carry_get_params: oe(a, s.av.audio.url),
      content_length: s.av.audio.content_length,
      extension: "mp3",
      is_youtube: e.is_youtube,
      throttle: d,
      cache: e.cache,
      duration: e.duration,
      audio_language: s.audio_language,
    };
  if (t)
    return s.av.audio
      ? {
          download_id: u,
          headers: l,
          good_basename: n,
          subdir: r,
          save_as: i,
          will_use_jsfetch: !1,
          strategy: "youtube_audio_only",
          muxer: "mp3",
          url: s.av.audio.url,
          carry_get_params: oe(a, s.av.audio.url),
          content_length: s.av.audio.content_length,
          extension: "mp3",
          is_youtube: e.is_youtube,
          throttle: d,
          cache: e.cache,
          duration: e.duration,
          audio_language: s.audio_language,
        }
      : {
          download_id: u,
          headers: l,
          good_basename: n,
          subdir: r,
          save_as: i,
          will_use_jsfetch: !1,
          strategy: "youtube_audio_only",
          muxer: "mp3",
          url: s.av.video.url,
          carry_get_params: oe(a, s.av.video.url),
          content_length: s.av.video.content_length,
          extension: "mp3",
          is_youtube: e.is_youtube,
          throttle: d,
          cache: e.cache,
          duration: e.duration,
          audio_language: s.audio_language,
        };
  {
    let c = s.demuxer,
      f = it(c, a.preferred_av_muxer),
      m = e.subtitles.andThen((h) => vt(h, a.subtitle_languages, (_) => _.language));
    return s.av.audio
      ? {
          download_id: u,
          headers: l,
          good_basename: n,
          subdir: r,
          muxer: f,
          save_as: i,
          will_use_jsfetch: !1,
          strategy: "youtube_audio_video_two_sources",
          url: s.av.video.url,
          carry_get_params: oe(a, s.av.video.url),
          content_length: s.av.video.content_length,
          url_audio: s.av.audio.url,
          audio_content_length: s.av.audio.content_length,
          extension: f,
          is_youtube: e.is_youtube,
          throttle: d,
          cache: e.cache,
          subtitles: m,
          audio_language: s.audio_language,
        }
      : {
          download_id: u,
          headers: l,
          good_basename: n,
          subdir: r,
          muxer: f,
          save_as: i,
          will_use_jsfetch: !1,
          strategy: "youtube_audio_video_one_source",
          url: s.av.video.url,
          carry_get_params: oe(a, s.av.video.url),
          content_length: s.av.video.content_length,
          extension: f,
          is_youtube: e.is_youtube,
          throttle: d,
          cache: e.cache,
          subtitles: m,
          audio_language: s.audio_language,
        };
  }
}


// Source: extension/service/main.js:10516 — bundled name Hv
function Hv(e, t, i, n, r, o, a) {
  n = xt(n);
  let u = `download_${crypto.randomUUID()}`,
    s = e.playlist[o],
    l = je(e.sent_headers),
    d = e.duration,
    c = Pi(a, e);
  if (s.av.video == !1)
    return {
      download_id: u,
      headers: l,
      good_basename: n,
      subdir: r,
      duration: d,
      save_as: i,
      will_use_jsfetch: !1,
      strategy: "m3u8_audio_only",
      muxer: "mp3",
      url: s.av.audio,
      carry_get_params: oe(a, s.av.audio),
      extension: "mp3",
      is_youtube: e.is_youtube,
      throttle: c,
      cache: e.cache,
      audio_language: s.audio_language,
    };
  if (t)
    return s.av.audio
      ? {
          download_id: u,
          headers: l,
          good_basename: n,
          subdir: r,
          duration: d,
          save_as: i,
          will_use_jsfetch: !1,
          strategy: "m3u8_audio_only",
          muxer: "mp3",
          url: s.av.audio,
          carry_get_params: oe(a, s.av.audio),
          extension: "mp3",
          is_youtube: e.is_youtube,
          throttle: c,
          cache: e.cache,
          audio_language: s.audio_language,
        }
      : {
          download_id: u,
          headers: l,
          good_basename: n,
          subdir: r,
          duration: d,
          save_as: i,
          will_use_jsfetch: !1,
          strategy: "m3u8_audio_only",
          muxer: "mp3",
          url: s.av.video,
          carry_get_params: oe(a, s.av.video),
          extension: "mp3",
          is_youtube: e.is_youtube,
          throttle: c,
          cache: e.cache,
          audio_language: s.audio_language,
        };
  {
    let f = s.demuxer,
      m = it(f, a.preferred_av_muxer),
      h = e.subtitles.andThen((_) => vt(_, a.subtitle_languages, (x) => x.language));
    return s.av.audio
      ? {
          download_id: u,
          headers: l,
          good_basename: n,
          subdir: r,
          muxer: m,
          duration: d,
          save_as: i,
          will_use_jsfetch: !1,
          strategy: "m3u8_audio_video_two_sources",
          url: s.av.video,
          url_audio: s.av.audio,
          carry_get_params: oe(a, s.av.video),
          extension: m,
          is_youtube: e.is_youtube,
          throttle: c,
          cache: e.cache,
          subtitles: h,
          audio_language: s.audio_language,
        }
      : {
          download_id: u,
          headers: l,
          good_basename: n,
          subdir: r,
          muxer: m,
          duration: d,
          save_as: i,
          will_use_jsfetch: !1,
          strategy: "m3u8_audio_video_one_source",
          url: s.av.video,
          carry_get_params: oe(a, s.av.video),
          extension: m,
          is_youtube: e.is_youtube,
          throttle: c,
          cache: e.cache,
          subtitles: h,
          audio_language: s.audio_language,
        };
  }
}


// Source: extension/service/main.js:10626 — bundled name Gv
function Gv(e, t, i, n, r, o) {
  n = xt(n);
  let a = `download_${crypto.randomUUID()}`,
    u = je(e.sent_headers),
    s = e.url,
    l = e.duration,
    d = Pi(o, e);
  if (t || er(e.demuxer))
    return {
      save_as: i,
      subdir: r,
      duration: l,
      will_use_jsfetch: !0,
      download_id: a,
      headers: u,
      strategy: "m3u8_audio_only",
      muxer: "mp3",
      url: s,
      carry_get_params: oe(o, s),
      good_basename: n,
      extension: "mp3",
      is_youtube: e.is_youtube,
      throttle: d,
      cache: e.cache,
      audio_language: A,
    };
  {
    let c = it(e.demuxer, o.preferred_av_muxer),
      f = e.subtitles.andThen((m) => vt(m, o.subtitle_languages, (h) => h.language));
    return {
      download_id: a,
      headers: u,
      subdir: r,
      duration: l,
      will_use_jsfetch: !0,
      save_as: i,
      strategy: "m3u8_audio_video_one_source",
      muxer: c,
      url: s,
      carry_get_params: oe(o, s),
      good_basename: n,
      extension: c,
      is_youtube: e.is_youtube,
      throttle: d,
      cache: e.cache,
      subtitles: f,
      audio_language: A,
    };
  }
}


// Source: extension/service/main.js:10676 — bundled name Zv
function Zv(e, t, i, n, r, o, a) {
  n = xt(n);
  let u = `download_${crypto.randomUUID()}`,
    s = e.playlist[o],
    l = e.extension == "flv" && s.size.isNone(),
    d = (e.libav_demuxer.isSome() && xi(e.libav_demuxer.value) && e.supports_byte_ranges) || l,
    c = Pi(a, e);
  if (t)
    return {
      save_as: i,
      download_id: u,
      subdir: r,
      will_use_jsfetch: !0,
      headers: je(e.sent_headers),
      strategy: "http_strip_audio_jsfetch",
      url: s.av.video,
      carry_get_params: oe(a, s.av.video),
      good_basename: n,
      muxer: "mp3",
      extension: "mp3",
      is_youtube: e.is_youtube,
      size: s.size,
      throttle: c,
      cache: e.cache,
    };
  if (d) {
    let f,
      m = "";
    if (
      (e.libav_demuxer.isSome()
        ? ((f = Gn(e.libav_demuxer.value, a.preferred_av_muxer)), (m = f))
        : ((f = a.preferred_av_muxer), (m = a.preferred_av_muxer)),
      s.av.audio)
    ) {
      let h = s.demuxer,
        _ = it(h, a.preferred_av_muxer);
      return {
        save_as: i,
        download_id: u,
        subdir: r,
        will_use_jsfetch: !0,
        headers: je(e.sent_headers),
        strategy: "http_audio_video_two_sources_jsfetch",
        url: s.av.video,
        url_audio: s.av.audio,
        carry_get_params: oe(a, s.av.video),
        good_basename: n,
        muxer: _,
        extension: _,
        size: s.size,
        duration: e.duration,
        is_youtube: e.is_youtube,
        throttle: c,
        cache: e.cache,
      };
    } else
      return {
        save_as: i,
        download_id: u,
        subdir: r,
        will_use_jsfetch: !0,
        headers: je(e.sent_headers),
        strategy: "http_audio_video_one_source_jsfetch",
        url: s.av.video,
        carry_get_params: oe(a, s.av.video),
        good_basename: n,
        muxer: f,
        extension: m,
        size: s.size,
        is_youtube: e.is_youtube,
        throttle: c,
        cache: e.cache,
      };
  } else
    return {
      save_as: i,
      download_id: u,
      subdir: r,
      will_use_jsfetch: !1,
      headers: je(e.sent_headers),
      strategy: "http_audio_video_one_source",
      url: e.playlist[0].av.video,
      carry_get_params: oe(a, e.playlist[0].av.video),
      good_basename: n,
      size: s.size,
      extension: e.extension,
      is_youtube: e.is_youtube,
      throttle: c,
      cache: e.cache,
    };
}


// Source: extension/service/main.js:10770 — bundled name kt
function kt(e, t, i, n, r, o, a) {
  if (e.type == "http_playlist") return Zv(e, t, i, n, r, o, a);
  if (e.type == "m3u8") return Gv(e, t, i, n, r, a);
  if (e.type == "m3u8_playlist") return Hv(e, t, i, n, r, o, a);
  if (e.type == "youtube_format") {
    if (typeof o == "number") return Bv(e, t, i, n, r, o, a);
    throw "Missing playlist_entry";
  } else if (e.type == "mpd_playlist") {
    if (typeof o == "number") return Vv(e, t, i, n, r, o, a);
    throw "Missing playlist_entry";
  } else throw new Error("Unreachable");
}
