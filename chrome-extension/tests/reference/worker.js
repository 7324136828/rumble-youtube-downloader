// Exact source excerpts for inspection. Declarations have unresolved bundled dependencies.
// Do not import this file as a standalone runtime module. See ../README.md.


// Source: extension/download_worker/main.js:2006 — bundled name Ki
async function Ki(t, e, r, i, n, o, a) {
  let s = o ? "reload" : "default",
    l;
  for (let A = 0; A < r; ++A) {
    let u = new AbortController(),
      d = AbortSignal.any([u.signal, a]),
      f = setTimeout(() => u.abort(`Timed out after ${i}`), i);
    try {
      let c = await fetch(t, { headers: e, cache: s, signal: d });
      if (c.ok) return c;
      if (c.status == 404 || c.status == 416) return { err_status: c.status };
      l = { err_status: c.status };
    } catch (c) {
      if (c instanceof DOMException && c.name == "AbortError")
        return a.aborted ? { aborted: !0 } : { timeout: !0 };
      l = c;
    } finally {
      clearTimeout(f);
    }
    let m = Math.pow(2, A) * n;
    A + 1 < r;
    let h = await or(m, a);
    if ((h.timeout_id && clearTimeout(f), h.aborted)) return { aborted: !0 };
  }
  return l;
}


// Source: extension/download_worker/main.js:2196 — bundled name Q
async function Q(t, e) {
  let n = await (await (await navigator.storage.getDirectory()).getFileHandle(e)).getFile();
  switch (t.extension) {
    case "mkv":
      return URL.createObjectURL(new File([n], e, { type: "video/x-matroska" }));
    case "flv":
      return URL.createObjectURL(new File([n], e, { type: "video/x-flv" }));
    default:
      return URL.createObjectURL(n);
  }
}


// Source: extension/download_worker/main.js:2256 — bundled name U
async function U(t, e, r, i, n) {
  let o = await we.LibAV({ noworker: !0 }),
    a = new L();
  ((o.onwrite = a.onwrite.bind(a)),
    Ar &&
      lr &&
      ur &&
      (await o.jsfetch_set_read_timeout(Ar),
      await o.jsfetch_set_fetch_timeout(lr),
      await o.jsfetch_set_initial_retry_delay(ur)),
    await o.jsfetch_set_bypass_cache(t.cache == "reload"),
    await o.jsfetch_set_is_http(Xi(t)));
  let s = !1;
  (e.addEventListener("abort", async (y) => {
    d && (await o.ffmpeg_interrupt(), (d = !1), (s = !0));
  }),
    i || (i = new q(t.download_id)));
  let l = 0,
    A = () => {
      setTimeout(async () => {
        let y = await o.ffmpeg_get_total_size_bytes(),
          p = y - l;
        ((l = y), i.add_bytes(p));
        let _ = await o.ffmpeg_get_out_time_ms();
        if ((i.set_duration_in_s(_ / 1e3), t.strategy == "http_strip_audio_jsfetch"))
          i.dont_trust_percent();
        else if ("duration" in t && typeof t.duration == "number") {
          let w = t.duration * 1e3,
            S = 100 * (_ / w);
          i.set_percent(S);
        } else if ("size" in t && t.size.isSome()) {
          let w = t.size.value,
            S = 100 * (y / w);
          i.set_percent(S);
        } else i.dont_trust_percent();
        d && A();
      }, 500);
    },
    u,
    d = !1,
    f = 0,
    m;
  await a.open(r);
  try {
    (await o.mkwriterdev(r), (d = !0), A(), (u = await o.ffmpeg(n)));
  } catch (y) {
    m = `${y}`;
  } finally {
    ((f = await a.close(r)), (d = !1));
  }
  let h = f < 1e3,
    c = !1,
    g = 0;
  if ("duration" in t && typeof t.duration == "number") {
    let y = t.duration * 1e3;
    ((g = 100 * ((await o.ffmpeg_get_out_time_ms()) / y)), (c = g < 95));
  } else if ("size" in t && t.size.isSome()) {
    let y = await o.ffmpeg_get_total_size_bytes(),
      p = t.size.value;
    ((g = 100 * (y / p)), (c = g < 90));
  }
  if (m)
    return g <= 5
      ? (await a.remove(r),
        {
          aborted_no_partial: !0,
          download_id: t.download_id,
          ending_reason: F(`Unknown libav error: ${m}`),
        })
      : {
          internal_filename: r,
          aborted_no_partial: !1,
          internal_bloburl: await Q(t, r),
          download_id: t.download_id,
          ending_reason: wt(),
        };
  if (h) {
    if ((await a.remove(r), cr(u) || s))
      return { aborted_no_partial: !0, download_id: t.download_id, ending_reason: de() };
    if (u != 0 && u != null) {
      if (Et(u))
        return { aborted_no_partial: !0, download_id: t.download_id, ending_reason: bt(u) };
      let y = await o.strerror(u);
      return { aborted_no_partial: !0, download_id: t.download_id, ending_reason: F(y) };
    } else
      return {
        aborted_no_partial: !0,
        download_id: t.download_id,
        ending_reason: F(`Expected larger size, but only got ${f} bytes`),
      };
  }
  if (cr(u) || s)
    return {
      internal_filename: r,
      aborted_no_partial: !1,
      internal_bloburl: await Q(t, r),
      download_id: t.download_id,
      ending_reason: de(),
    };
  if (c && g >= 5) {
    let y = Et(u) ? bt(u) : wt();
    return {
      internal_filename: r,
      aborted_no_partial: !1,
      internal_bloburl: await Q(t, r),
      download_id: t.download_id,
      ending_reason: y,
    };
  }
  if (u == 0)
    return {
      internal_filename: r,
      aborted_no_partial: !1,
      internal_bloburl: await Q(t, r),
      download_id: t.download_id,
      ending_reason: "end_of_file",
    };
  if (u && Et(u))
    return { aborted_no_partial: !0, download_id: t.download_id, ending_reason: bt(u) };
  if (u) {
    await a.remove(r);
    let y = await o.strerror(u);
    return { aborted_no_partial: !0, download_id: t.download_id, ending_reason: F(y) };
  }
  return (
    await a.remove(r),
    { aborted_no_partial: !0, download_id: t.download_id, ending_reason: F("Unreachable") }
  );
}


// Source: extension/download_worker/main.js:4949 — bundled name Ce
async function Ce(t, e, r, i, n, { headers: o, download_id: a, cache: s }) {
  let l = await ne(i, { headers: o, signal: n, cache: s });
  if (l.isErr()) return { aborted_no_partial: !0, download_id: a, ending_reason: l.error };
  let A = l.value.body.getReader(),
    u = Nr(l.value),
    d;
  u.isSome() && (d = u.value);
  let f = 0;
  for (;;) {
    let m = await pe(A);
    if (m.isErr()) return { aborted_no_partial: !0, download_id: a, ending_reason: m.error };
    let { done: h, value: c } = m.value;
    if (h) break;
    (t.onwrite(e, f, c),
      (f += c.length),
      d
        ? r.set_progress({
            percent: { is_known: !0, value: 100 * (f / d) },
            fetched_bytes_count: f,
            status: "downloading",
            output_duration_s: 0,
          })
        : r.set_progress({
            percent: { is_known: !1 },
            fetched_bytes_count: f,
            status: "downloading",
            output_duration_s: 0,
          }));
  }
  return {
    aborted_no_partial: !1,
    download_id: a,
    ending_reason: "end_of_file",
    internal_filename: e,
    internal_bloburl: void 0,
  };
}


// Source: extension/download_worker/main.js:4986 — bundled name Ur
async function Ur(t, e) {
  let r = `${t.download_id}.${t.extension}`,
    i = new L();
  await i.open(r);
  let n = new q(t.download_id),
    o = await Ce(i, r, n, t.url, e, t);
  return (
    await i.close(r),
    o.aborted_no_partial ? i.remove(r) : (o.internal_bloburl = await Q(t, r)),
    o
  );
}


// Source: extension/download_worker/main.js:8710 — bundled name Mo
async function Mo(t, e) {
  try {
    let r;
    if (t.strategy == "m3u8_audio_only") r = t.will_use_jsfetch ? await Si(t, e) : await Mr(t, e);
    else if (t.strategy == "m3u8_audio_video_one_source")
      r = t.will_use_jsfetch ? await Ti(t, e) : await Vr(t, e);
    else if (t.strategy == "m3u8_audio_video_two_sources")
      r = t.will_use_jsfetch ? await Di(t, e) : await Rr(t, e);
    else if (t.strategy == "m3u8_video_preview") r = await Br(t, e);
    else if (t.strategy == "youtube_audio_only") r = await Ci(t, e);
    else if (t.strategy == "youtube_audio_video_one_source") r = await bi(t, e);
    else if (t.strategy == "youtube_audio_video_two_sources") r = await Ei(t, e);
    else if (t.strategy == "youtube_video_preview") r = await Ii(t, e);
    else if (t.strategy == "http_audio_video_one_source") r = await Ur(t, e);
    else if (t.strategy == "http_audio_video_two_sources_jsfetch") r = await Or(t, e);
    else if (t.strategy == "http_audio_video_one_source_jsfetch") r = await kr(t, e);
    else if (t.strategy == "http_strip_audio_jsfetch") r = await Lr(t, e);
    else if (t.strategy == "http_video_preview_jsfetch") r = await Pr(t, e);
    else if (t.strategy == "mpd_audio_only") r = await pr(t, e);
    else if (t.strategy == "mpd_audio_video_one_source") r = await fr(t, e);
    else if (t.strategy == "mpd_video_preview") r = await _r(t, e);
    else throw new Error("Unreachable");
    ie({ name: "download_result", data: r });
  } catch (r) {
    let i = nr(r);
    throw (ie({ name: "download_error", data: { download_id: t.download_id, error: i } }), r);
  }
}


// Source: extension/download_worker/main.js:8738 — bundled name No
function No() {
  ar();
  let t = new Map();
  (sr(async (e) => {
    if (e.name == "abort_download") {
      let r = t.get(e.data.download_id);
      r && r.abort();
    } else if (e.name == "download") {
      let r = ee(e.data.download_args),
        i = new AbortController();
      (t.set(r.download_id, i),
        await Mo(r, i.signal),
        t.delete(r.download_id),
        i.abort(),
        ie({
          name: "download_progress",
          data: { download_id: r.download_id, progress: { status: "finalizing" } },
        }));
    } else
      e.name == "revoke_blob_url"
        ? URL.revokeObjectURL(e.data.blob_url)
        : e.name == "is_ready" && ie({ name: "is_ready_success", data: null });
  }),
    ie({ name: "is_ready_success", data: null }));
}
