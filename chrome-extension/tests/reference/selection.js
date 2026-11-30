// Exact source excerpts for inspection. Declarations have unresolved bundled dependencies.
// Do not import this file as a standalone runtime module. See ../README.md.


// Source: extension/content/panel.js:12779 — bundled name Sc
function Sc(e, i) {
  let r = e.map((s) => s.height).unwrapOr(0),
    a = i.map((s) => s.height).unwrapOr(0);
  return r > a ? -1 : r < a ? 1 : 0;
}


// Source: extension/content/panel.js:12772 — bundled name vg
function vg(e, i) {
  let r = Sc(e.size, i.size);
  if (r != 0) return r;
  let a = e.bitrate.unwrapOr(0),
    s = i.bitrate.unwrapOr(0);
  return a > s ? -1 : a < s ? 1 : 0;
}


// Source: extension/content/panel.js:12784 — bundled name $c
function $c(e, i, o) {
  if (e.is_youtube && i.is_youtube)
    if (e.type != i.type && e.type != "m3u8" && i.type != "m3u8") {
      let a = e.playlist[0].quality,
        s = i.playlist[0].quality,
        l = Sc(a.size, s.size);
      return l == 0 ? (e.type == "youtube_format" ? -1 : 1) : l;
    } else return e.discovery_timestamp_ms > i.discovery_timestamp_ms ? -1 : 1;
  if (e.is_youtube && !i.is_youtube) return -1;
  if (!e.is_youtube && i.is_youtube) return 1;
  if (e.type != i.type) {
    if (e.type == "mpd_playlist") return -1;
    if (i.type == "mpd_playlist") return 1;
    if (e.type == "m3u8_playlist") return -1;
    if (i.type == "m3u8_playlist") return 1;
  }
  if (e.type == "m3u8_playlist" && i.type == "m3u8_playlist") {
    if (typeof e.duration == "number" && i.duration === "live") return -1;
    if (typeof i.duration == "number" && e.duration === "live") return 1;
  }
  if (o.isSome()) {
    let a = o.value.hostname.split(".").slice(-2).join("."),
      s = e.initiator.map((u) => u.hostname).unwrapOr("noop"),
      l = i.initiator.map((u) => u.hostname).unwrapOr("noop");
    if (s != l) {
      let u = s.split(".").slice(-2).join("."),
        g = l.split(".").slice(-2).join(".");
      if (u == a) return -1;
      if (g == a) return 1;
    }
  }
  if (e.type == i.type) {
    let a = i.discovery_timestamp_ms - e.discovery_timestamp_ms;
    if (Math.abs(a) > 4e3) return i.discovery_timestamp_ms > e.discovery_timestamp_ms ? 1 : -1;
  }
  if (e.type == "m3u8_playlist" && i.type == "m3u8_playlist") {
    if (
      e.duration != i.duration &&
      typeof e.duration == "number" &&
      typeof i.duration == "number"
    ) {
      if (e.duration > i.duration) return -1;
      if (e.duration < i.duration) return 1;
    }
    let a = e.playlist[0].quality,
      s = i.playlist[0].quality;
    return vg(a, s);
  }
  if (e.type == "http_playlist" && i.type == "http_playlist") {
    let a = e.playlist[0].size,
      s = i.playlist[0].size;
    if (a.isSome() && s.isSome()) {
      let l = a.value,
        u = s.value;
      if (l > u) return -1;
      if (u > l) return 1;
    }
  }
  return 0;
}


// Source: extension/content/panel.js:12844 — bundled name Kr
function Kr(e, i) {
  if (e.preferred_entry.isSome() && e.playlist[e.preferred_entry.value])
    return e.preferred_entry.value;
  if (i)
    for (let o of zc) {
      let n = 0;
      for (let { quality: t, demuxer: r } of e.playlist) {
        if (o == r && t.size.isSome() && t.size.value.height == i) return n;
        n++;
      }
    }
  else return 0;
  return 0;
}


// Source: extension/service/main.js:7868 — bundled name Kn
function Kn(e, t) {
  if (e.preferred_entry.isSome() && e.playlist[e.preferred_entry.value])
    return e.preferred_entry.value;
  if (t)
    for (let i of Ms) {
      let n = 0;
      for (let { quality: r, demuxer: o } of e.playlist) {
        if (i == o && r.size.isSome() && r.size.value.height == t) return n;
        n++;
      }
    }
  else return 0;
  return 0;
}


// Source: extension/service/main.js:22571 — bundled name Cb
function Cb(e, t) {
  if (e.current_win_tab.tab_id.isSome()) {
    let i = e.current_win_tab.tab_id.value,
      n = e.discovered.get(i);
    if (n && n.meta.isSome()) {
      let r = n.meta.value,
        o = n.media.values().next()?.value;
      if (o) {
        let a = r.default_action == "download_as",
          u = r.default_action == "download_audio",
          { basename: s, subdir: l } = Ar(o, r),
          d;
        if ("playlist" in o) {
          let c = Kn(o, t.preferred_quality);
          d = kt(o, u, a, s, l, c, t);
        } else d = kt(o, u, a, s, l, void 0, t);
        r.default_action == "copy"
          ? qe
            ? navigator.clipboard.writeText(d.url.href)
            : browser.scripting.executeScript({
                target: { tabId: r.tab_id },
                func: (c) => navigator.clipboard.writeText(c),
                args: [d.url.href],
              })
          : At({ name: "do_download", data: { download_args: ae(d), meta: ae(r), media: ae(o) } });
      }
    }
  }
}
