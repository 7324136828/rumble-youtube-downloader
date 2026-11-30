// Exact source excerpts for inspection. Declarations have unresolved bundled dependencies.
// Do not import this file as a standalone runtime module. See ../README.md.


// Source: extension/injected/youtube.js:44544 — bundled name QR
async function QR(t, e, i, o, n) {
  let r,
    s = K,
    l = K,
    d = await t();
  try {
    r = await d.getInfo(i, { client: e });
  } catch (S) {
    return ce(`getBasicInfo failed: ${S.toString()}`);
  }
  if (!r) return ce("no info");
  let p = await JR(r),
    m = K;
  if (r.basic_info.thumbnail) {
    let S = r.basic_info.thumbnail.sort((v, I) => v.height - I.height);
    S[0] && (m = Ke(S[0].url));
  }
  let _;
  r.basic_info.title ? (_ = ie(r.basic_info.title)) : (_ = ie(document.title));
  let f = "unknown";
  r.basic_info.duration ? (f = r.basic_info.duration) : r.basic_info.is_live && (f = "live");
  let b = o == "original" ? K : ie(n);
  if (r.streaming_data?.hls_manifest_url) {
    let S = new URL(r.streaming_data?.hls_manifest_url),
      v = await fetch(S);
    if (v.ok) {
      let I = await v.text(),
        P = dS(I, S, b);
      if (P.isOk()) {
        let z = P.value,
          { duration: O } = await pS(z);
        if (O == "live") {
          let q = mS(I, Ke(window.location.href));
          q.isOk() && (p = q.value);
        }
        let H = {
          master_url: S,
          is_youtube: !0,
          preferred_entry: K,
          initiator: Ke(window.location.href),
          hash: `media_hash_${tn(i + "hls")}`,
          sent_headers: new Headers(),
          thumbnail_url: m,
          filename: K,
          title: _,
          type: "m3u8_playlist",
          playlist: z,
          duration: O,
          discovery_timestamp_ms: Date.now(),
          has_drm: !1,
          cache: "default",
          subtitles: K,
        };
        s = ie(H);
      }
    }
  }
  let y = r.streaming_data?.adaptive_formats ?? [],
    g = r.streaming_data?.formats ?? [],
    T = [...y, ...g],
    k = await iz(d, r.cpn, T, b);
  if (k.isOk()) {
    let S = {
      is_youtube: !0,
      preferred_entry: K,
      duration: f,
      initiator: Ke(window.location.href),
      hash: `media_hash_${tn(i + "formats")}`,
      sent_headers: new Headers(),
      thumbnail_url: m,
      filename: K,
      title: _,
      type: "youtube_format",
      playlist: k.value,
      discovery_timestamp_ms: Date.now(),
      has_drm: !1,
      cache: "default",
      subtitles: K,
    };
    l = ie(S);
  } else console.warn(k.error);
  return ze({ hls: s, fmt: l, subs: p });
}


// Source: extension/injected/youtube.js:44462 — bundled name lE
async function lE(t, e) {
  let i = await v1(),
    o = i.preferred_audio_strategy,
    n = i.preferred_audio_languages,
    s = {
      fetch: function (...y) {
        return window.fetch(...y);
      },
      retrieve_player: !0,
      enable_session_cache: !1,
    },
    l = i.remote_behaviours.gyt_scanner.player_id,
    d = {
      cookies: () =>
        wo.create({
          ...s,
          ...(document.cookie ? { cookie: document.cookie } : {}),
          ...(e ? { visitor_data: e } : {}),
          ...(l ? { player_id: l } : {}),
        }),
      no_cookies_vdata: () =>
        wo.create({ ...s, ...(e ? { visitor_data: e } : {}), ...(l ? { player_id: l } : {}) }),
      no_cookies_no_vdata: () => wo.create({ ...s, ...(l ? { player_id: l } : {}) }),
    },
    p = i.remote_behaviours.gyt_scanner.media_scan_configuration,
    m = [];
  for (let y of p) m.push({ client_type: y.client, youtube_client_p: d[y.implementation] });
  let _ = K,
    f = K,
    b = K;
  for (let y of m) {
    let g = await QR(y.youtube_client_p, y.client_type, t, o, n);
    if (g.isErr()) {
      console.warn("VDH", y.client_type, g.error);
      continue;
    }
    let { hls: T, fmt: k, subs: S } = g.value,
      v = k.isSome() && (k.value.duration == "live" || y.client_type == "IOS");
    (((k.isSome() && f.isNone() && !v) ||
      (k.isSome() && f.isSome() && !v && k.value.playlist.length > f.value.playlist.length)) &&
      (f = k),
      ((T.isSome() && _.isNone()) ||
        (T.isSome() && _.isSome() && T.value.playlist.length > _.value.playlist.length)) &&
        (_ = T));
    let I = _.isSome() && _.value.duration == "live";
    if (
      (S.isSome() && !I && (b = S),
      (f.isSome() && f.value.playlist.length > 1) || (f.isNone() && _.isSome()))
    )
      break;
  }
  (_.isSome() && ((_.value.subtitles = _.value.subtitles.or(b)), sE(_.value)),
    f.isSome() && ((f.value.subtitles = f.value.subtitles.or(b)), sE(f.value)));
}


// Source: extension/injected/vimeo.js:12584 — bundled name Q_
async function Q_(e) {
  let i = j,
    r = e.video?.thumbs?.base;
  (r || (r = e.video?.thumbnail_url), r && (i = ee(r)));
  let o = j,
    t = e.video?.title;
  t && (o = N(t));
  let n = j,
    a = e.request?.files?.hls?.cdns,
    s = e.request?.files?.hls?.default_cdn;
  a && s in a && (n = ee(a[s].url));
  let _ = e.request?.text_tracks,
    u = [];
  if (Array.isArray(_) && _.length > 0)
    for (let p of _) {
      let f = ee(p.url);
      qe(p.lang) &&
        f.isSome() &&
        u.push({
          hash: `subtitle_hash_${he(f.value.href)}`,
          initiator: f,
          language: p.lang,
          url: f.value,
          type: "http",
        });
    }
  if (n.isSome()) {
    let p = n.value,
      f = await fetch(p);
    if (f.ok) {
      let b = await f.text(),
        c = await Ls(),
        y = c.preferred_audio_strategy,
        l = c.preferred_audio_languages,
        I = y == "original" ? j : N(l),
        $ = il(b, p, I);
      if ($.isOk()) {
        let w = $.value,
          { duration: g } = await rl(w),
          v = {
            master_url: p,
            is_youtube: !1,
            preferred_entry: j,
            initiator: ee(window.location.href),
            hash: `media_hash_${he(o.unwrapOr(location.href))}`,
            sent_headers: new Headers(),
            thumbnail_url: i,
            filename: j,
            title: o,
            type: "m3u8_playlist",
            playlist: w,
            duration: g,
            discovery_timestamp_ms: Date.now(),
            has_drm: !1,
            cache: "default",
            subtitles: ii(u) ? N(u) : j,
          };
        sl({ name: "on_media", data: { media: te(v) } });
      }
    }
  }
}
