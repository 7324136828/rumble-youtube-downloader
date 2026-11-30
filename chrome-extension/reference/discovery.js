// Exact source excerpts for inspection. Declarations have unresolved bundled dependencies.
// Do not import this file as a standalone runtime module. See ../README.md.


// Source: extension/service/main.js:12295 — bundled name Pf
function Pf(e) {
  if (!e) return A;
  let t = e.split(";");
  if ((t[0] && (e = t[0].trim().toLowerCase()), (t = e.split("/")), !t[0] || !t[1])) return A;
  let i = t[0] == "audio" ? "audio" : "video";
  for (let n of jm) {
    let { regex: r } = n;
    if (r.test(t[1])) return q(n[i]);
  }
  return A;
}


// Source: extension/service/main.js:12313 — bundled name $S
function $S(e, t, i) {
  let n, r;
  if ((i.isSome() && (n = i.value.pathname.split("/").pop()), e)) {
    let f = e.match(/filename\*=(?:UTF-8'')?['"]?([^'";]*)['"]?|filename=['"]?([^'";]*)['"]?/i);
    f && (f[1] ? (r = decodeURIComponent(f[1])) : f[2] && (r = f[2]));
  }
  let o = [],
    a = Tf(n),
    u = Tf(r);
  (a.isSome() && o.push(a.value), u.isSome() && o.push(u.value));
  let s = Pf(t);
  s.isSome() && o.push({ basename: void 0, extension_lowercase: s.value });
  let l = A,
    d,
    c = A;
  for (let f of o) {
    let { basename: m, extension_lowercase: h } = f;
    Um(h) && ((d = h), m && (c = q(m)));
  }
  return (
    d && Cm(d) && ((l = q(d)), xi(l.value) && (d = Gn(l.value, "mp4"))),
    d || ((d = "mp4"), (l = A)),
    [l, d, c]
  );
}


// Source: extension/service/main.js:12338 — bundled name OS
function OS(e, t, i, n, r) {
  let o = de(n.url);
  if (o.isNone()) return !1;
  let a,
    u = i.get("content-length"),
    s = i.get("content-range");
  if (
    (typeof s == "string" && (u = s.split("/")?.[1] || u),
    u && ((a = parseInt(u)), !isNaN(a) && a < 5e5 && !lp(r, o.value)))
  )
    return !1;
  let l = de(n.initiator || n.originUrl);
  if (l.isSome() && e.has(l.value.href) && (!a || a < 2e7)) return !1;
  let d = Eu(t, n.requestId),
    c = A;
  if (u) {
    let x = parseInt(u);
    isNaN(x) || (c = q(x));
  }
  let f = i.get("accept-ranges") == "bytes" || i.has("content-range"),
    [m, h, _] = $S(i.get("content-disposition"), i.get("content-type"), o);
  return (
    At({
      name: "on_media",
      data: {
        tab_id: Oe(n.tabId),
        media: {
          is_youtube: !1,
          initiator: l,
          duration: "unknown",
          hash: `media_hash_${be(o.value.href)}`,
          sent_headers: d,
          thumbnail_url: A,
          title: A,
          filename: _,
          type: "http_playlist",
          libav_demuxer: m,
          extension: h,
          discovery_timestamp_ms: Date.now(),
          supports_byte_ranges: f,
          has_drm: !1,
          cache: "default",
          preferred_entry: A,
          playlist: [
            {
              quality: { size: A, bitrate: A },
              demuxer: m.unwrapOr("mp4"),
              size: c,
              av: { video: o.value, audio: !1 },
            },
          ],
        },
      },
    }),
    !0
  );
}


// Source: extension/service/main.js:12162 — bundled name Ef
async function Ef(e, t, i, n) {
  let r = Eu(t, n.requestId),
    o = de(i);
  if (o.isNone()) return !1;
  let a = o.value;
  Xs(e, a) && (a.search = "");
  let u = await wt([a.href], r),
    s = await fetch(a, { headers: r });
  if ((St(u), !s.ok)) return !1;
  let l = await s.text(),
    d = e.preferred_audio_strategy,
    c = e.preferred_audio_languages,
    f = d == "original" ? A : q(c),
    m = Lm(l, a, f, oe(e, a), Xs(e, a)),
    h = Oe(n.tabId),
    _ = de(n.initiator || n.originUrl),
    x = A,
    E = Vm(l, _);
  if ((E.isOk() && (x = E.value), m.isOk())) {
    let w = m.value,
      { duration: y, has_drm: v } = await Af(w, r);
    return (
      At({
        name: "on_media",
        data: {
          tab_id: h,
          media: {
            master_url: a,
            is_youtube: !1,
            preferred_entry: A,
            duration: y,
            initiator: _,
            hash: `media_hash_${be(l + a.href)}`,
            sent_headers: r,
            thumbnail_url: A,
            title: A,
            filename: A,
            type: "m3u8_playlist",
            playlist: w,
            discovery_timestamp_ms: Date.now(),
            has_drm: v,
            cache: "default",
            subtitles: x,
          },
        },
      }),
      !0
    );
  } else {
    let w = Dr(l);
    if (w.isOk() && ro(w.value).isOk()) {
      let y = io(w.value),
        v = !1;
      return (
        _.isSome() && (v = op(e, _.value)),
        At({
          name: "on_media",
          data: {
            tab_id: h,
            media: {
              is_youtube: !1,
              has_drm: no(w.value),
              duration: y,
              initiator: _,
              hash: `media_hash_${be(l + a.href)}`,
              sent_headers: r,
              thumbnail_url: A,
              title: A,
              filename: A,
              type: "m3u8",
              url: a,
              demuxer: v ? "mp3" : "mp4",
              discovery_timestamp_ms: Date.now(),
              cache: "default",
              subtitles: x,
            },
          },
        }),
        !0
      );
    }
  }
  return !1;
}


// Source: extension/service/main.js:12246 — bundled name IS
async function IS(e, t, i, n, r) {
  let o = Eu(i, r.requestId),
    a = de(n);
  if (a.isNone()) return !1;
  let u = a.value,
    s = await wt([u.href], o),
    l = await fetch(u, { headers: o });
  if ((St(s), !l.ok)) return !1;
  let d = await l.text(),
    c = e.preferred_audio_strategy,
    f = e.preferred_audio_languages,
    m = c == "original" ? A : q(f),
    h = Df(d, m);
  if (h.isErr()) return (console.log(h.error), !1);
  let _ = Oe(r.tabId),
    x = de(r.initiator || r.originUrl);
  x.isSome() && t.set(x.value.href, Date.now());
  let [E, w, y, v] = h.value,
    T = A,
    $ = kf(v, x);
  return (
    $.isOk() && (T = $.value),
    At({
      name: "on_media",
      data: {
        tab_id: _,
        media: {
          master_url: u,
          has_drm: y,
          is_youtube: !1,
          preferred_entry: A,
          duration: w,
          initiator: x,
          hash: `media_hash_${be(d)}`,
          sent_headers: o,
          thumbnail_url: A,
          title: A,
          filename: A,
          type: "mpd_playlist",
          playlist: E,
          discovery_timestamp_ms: Date.now(),
          cache: "default",
          subtitles: T,
        },
      },
    }),
    !0
  );
}


// Source: extension/service/main.js:12402 — bundled name NS
async function NS(e, t, i, n) {
  if (n.statusCode < 200 || n.statusCode > 299) return;
  let r = de(n.initiator || n.originUrl);
  if (
    r.isSome() &&
    (_o(e(), r.value) ||
      /^(moz|chrome)-extension/.test(r.value.href) ||
      !r.value.href.startsWith("http"))
  )
    return;
  let o = new Headers();
  if (n.responseHeaders) {
    for (let { name: d, value: c } of n.responseHeaders)
      if (c)
        try {
          o.append(d, c);
        } catch {
          console.warn("Failed to add header. Invalid header?", d, c);
        }
  }
  let a = de(n.url);
  if (a.isSome()) {
    let d = a.value;
    if (d.pathname.match(/\.ts$|\.m4s$|\.m2ts$/i)) return;
    if (d.host == "player.vimeo.com" && d.pathname.endsWith("/config")) {
      let c = Oe(n.tabId);
      if (c.isSome()) {
        zf(c.value, "vimeo_on_config", n.url, o);
        return;
      }
    } else if (d.host == "intl-api.iq.com" && d.pathname.endsWith("/dash")) {
      let c = Oe(n.tabId);
      if (c.isSome()) {
        zf(c.value, "iqyi_on_config", n.url, o);
        return;
      }
    }
  }
  if (r.isSome()) {
    let d = r.value.hostname.split(".").slice(-2).join(".");
    if (PS.has(d)) return;
  }
  if (n.tabId <= 0 && (r.isNone() || !r.value.href.startsWith("http"))) return;
  let u = o.get("content-type"),
    s = e();
  if (
    n.type == "xmlhttprequest" ||
    n.type == "other" ||
    n.type == "main_frame" ||
    n.type == "media"
  ) {
    let d = u?.match(/mpegurl/i),
      c = n.url.match(/hls|m3u8/i),
      f = n.url.match(/\/api\/playlist\/master\//);
    if ((d || c || f) && (await Ef(s, i, n.url, n))) return;
    if (sp(s, r, n.url)) {
      let _ = n.url.replace(".mpd", ".m3u8");
      if (await Ef(s, i, _, n)) return;
    }
    let m = u?.match(/dash/i),
      h = n.url.match(/\.mpd/i);
    if ((m || h) && (await IS(s, t, i, n.url, n))) return;
  }
  let l = Pf(u);
  (n.type == "media" || l.isSome()) && OS(t, i, o, n, s);
}


// Source: extension/service/main.js:12468 — bundled name If
function If(e) {
  let t = new Map(),
    i = new Map(),
    n = ["xmlhttprequest", "media", "main_frame", "sub_frame", "other"],
    r = ["<all_urls>"];
  {
    let l = function (d) {
      for (let [c, [f]] of t.entries()) d - f > s && t.delete(c);
      for (let [c, f] of i.entries()) d - f > s && i.delete(c);
    };
    var o = l;
    let a = Ue ? ["requestHeaders", "extraHeaders"] : ["requestHeaders"],
      u = 0;
    Au.default.webRequest.onSendHeaders.addListener(
      (d) => {
        (d.timeStamp - u > s && ((u = d.timeStamp), l(d.timeStamp)),
          d.requestHeaders && t.set(d.requestId, [d.timeStamp, d.requestHeaders]));
      },
      { urls: r, types: n },
      a,
    );
    let s = 600 * 1e3;
  }
  {
    let a = Ue ? ["responseHeaders", "extraHeaders"] : ["responseHeaders"];
    Au.default.webRequest.onResponseStarted.addListener(
      (u) => {
        NS(e, i, t, u);
      },
      { urls: r, types: n },
      a,
    );
  }
}


// Source: extension/service/main.js:23919 — bundled name Vy
function Vy(e, t) {
  if (e.initiator.isSome() && _o(U(), e.initiator.value)) return !1;
  let i = e.type != "http_playlist" && e.type != "m3u8",
    n = e.initiator.isSome() && eu(U(), e.initiator.value);
  if (
    !i &&
    !n &&
    (([...t.values()].some(
      (o) => o.type === "m3u8_playlist" || o.type === "mpd_playlist" || o.type === "youtube_format",
    ) &&
      e.initiator.isSome() &&
      ap(U(), e.initiator.value)) ||
      [...t.values()].filter((o) => o.type == e.type).length > 10)
  )
    return !1;
  if (e.type == "m3u8")
    for (let r of [...t.values()].filter((o) => o.type == "m3u8_playlist"))
      for (let o of r.playlist) {
        let a = o.av;
        if ((a.audio && e.url.href == a.audio.href) || (a.video && e.url.href == a.video.href))
          return !1;
      }
  return !0;
}


// Source: extension/service/main.js:23943 — bundled name Vx
function Vx(e, t) {
  if ((t.set(e.hash, e), e.type == "m3u8_playlist")) {
    let i = new Set();
    for (let { av: n } of e.playlist)
      (n.audio && i.add(n.audio.href), n.video && i.add(n.video.href));
    for (let [n, r] of t.entries()) r.type == "m3u8" && i.has(r.url.href) && t.delete(n);
  }
  if (e.type == "mpd_playlist")
    for (let [i, n] of t.entries()) {
      if (n.type != "http_playlist") continue;
      let r =
          n.initiator.isSome() &&
          e.initiator.isSome() &&
          n.initiator.value.href == e.initiator.value.href,
        o = n.playlist[0].size,
        a = o.isSome() && o.value > 2e7;
      r && !a && t.delete(i);
    }
}


// Source: extension/service/main.js:23983 — bundled name rm
async function rm(e, t) {
  let i = fe().discovered.get(t),
    n = await Gy;
  (!(!!U().jwt || Si || n) && "subtitles" in e && !e.is_youtube && (e.subtitles = A),
    i
      ? i.media.has(e.hash) ||
        (Vy(e, i.media) &&
          ke((o) => {
            let a = o.discovered.get(t);
            Vx(e, a.media);
          }))
      : Vy(e, new Map()) &&
        ke((o) =>
          o.discovered.set(t, {
            meta: A,
            media:
              e.initiator.isSome() && eu(U(), e.initiator.value)
                ? new bs(30, [[e.hash, e]])
                : new Map([[e.hash, e]]),
          }),
        ),
    jn(t));
}
