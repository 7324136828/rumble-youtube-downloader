// Exact source excerpts for inspection. Declarations have unresolved bundled dependencies.
// Do not import this file as a standalone runtime module. See ../README.md.


// Source: extension/service/main.js:7677 — bundled name pv
async function pv() {
  if (!Ue) {
    Om || ((Om = !0), await Promise.resolve().then(() => ($m(), mv)));
    return;
  }
  try {
    await chrome.offscreen.createDocument({
      url: "/factory/factory.html",
      reasons: [chrome.offscreen.Reason.WORKERS],
      justification: "Needed to create workers",
    });
  } catch (e) {
    if ((e instanceof Error ? e.message : e) !== "Only a single offscreen document may be created.")
      throw e;
  }
}


// Source: extension/service/main.js:7693 — bundled name Hn
async function Hn() {
  (await pv(),
    await new Promise((e, t) => {
      let i = setTimeout(() => {
          Bn() && t("Timed out waiting for the worker to start");
        }, 1e4),
        n = Xt((r) => {
          r.name == "is_ready_success" && (clearTimeout(i), e(), n());
        });
      wr({ name: "is_ready", data: null });
    }));
}


// Source: extension/service/main.js:7649 — bundled name wr
function wr(e) {
  let t = bt.FromServiceToWorker;
  Is.postMessage({ msg: e, channel: t });
}


// Source: extension/service/main.js:7653 — bundled name Xt
function Xt(e) {
  let t = (i) => {
    let n = i.data.msg;
    i.data.channel == bt.FromWorkerToService && e(n);
  };
  return (
    Is.addEventListener("message", t),
    () => {
      Is.removeEventListener("message", t);
    }
  );
}


// Source: extension/service/main.js:9455 — bundled name ao
async function ao(e, t) {
  let i = [];
  if (
    (t.forEach((o, a) => {
      i.push({ operation: "set", header: a, value: o });
    }),
    i.length == 0)
  )
    return [];
  let n = [],
    r = [];
  for (let o of e) {
    let a = Math.ceil(Math.random() * 1e8);
    n.push(a);
    let u = {
      id: a,
      priority: 1,
      action: { type: "modifyHeaders", requestHeaders: i },
      condition: { urlFilter: o, resourceTypes: ["xmlhttprequest"] },
    };
    r.push(u);
  }
  try {
    await Hs.default.declarativeNetRequest.updateSessionRules({ addRules: r });
  } catch (o) {
    return (console.error("Error setting headers for urls"), console.error(o.toString()), []);
  }
  return n;
}


// Source: extension/service/main.js:9484 — bundled name St
async function St(e) {
  if (e.length)
    try {
      await Hs.default.declarativeNetRequest.updateSessionRules({ removeRuleIds: e });
    } catch (t) {
      console.error(`Error when removing header rules: ${t.toString()}`);
    }
}


// Source: extension/service/main.js:9492 — bundled name Wm
function Wm(e) {
  let t = new Headers();
  return (
    e.forEach((i, n) => {
      for (let r of Bm) n.match(r) && t.set(n, i);
    }),
    t
  );
}


// Source: extension/service/main.js:9501 — bundled name Km
function Km(e) {
  let t = [];
  for (let i of e.keys())
    for (let n of Hm)
      if (i.match(n)) {
        t.push(i);
        break;
      }
  for (let i of t) e.delete(i);
}


// Source: extension/service/main.js:9511 — bundled name Zs
function Zs(e) {
  let t = [];
  for (let i of e.keys()) {
    for (let n of Hm)
      if (i.match(n)) {
        t.push(i);
        break;
      }
    for (let n of Bm)
      if (i.match(n)) {
        t.push(i);
        break;
      }
  }
  for (let i of t) e.delete(i);
}


// Source: extension/service/main.js:10852 — bundled name ru
async function ru(e) {
  await Hn();
  let t = [];
  if (e.url.protocol != "data:")
    if (dp(e)) {
      e.will_use_jsfetch = !e.carry_get_params;
      let n = await Zm(e);
      if (n.isErr()) return n;
      t = n.value;
    } else if (cp(e)) t = await Gm(e);
    else if (e.will_use_jsfetch) {
      let n = [e.url.href];
      (e.strategy == "http_audio_video_two_sources_jsfetch" && n.push(e.url_audio.href),
        (t = await Gs(n, e.headers)));
    } else t = await wt([e.url.href], e.headers);
  (Zs(e.headers), wr({ name: "download", data: { download_args: ae(e) } }));
  let i = await new Promise((n) => {
    let r = Xt((o) => {
      (o.name == "download_error" &&
        o.data.download_id == e.download_id &&
        (r(), n(I(o.data.error))),
        o.name == "download_result" && o.data.download_id == e.download_id && (r(), n(L(o.data))));
    });
  });
  return (await St(t), i);
}


// Source: extension/service/main.js:10878 — bundled name iu
async function iu(e, t, i) {
  try {
    let n = await t.queueTask(() => ru(e), e.download_id, e.is_youtube);
    if (n.isErr()) return I({ details: n.error });
    if (n.value.aborted_no_partial)
      return L({ aborted_no_partial: !0, ending_reason: n.value.ending_reason });
    let { internal_filename: r, internal_bloburl: o, ending_reason: a } = n.value;
    if (!o) throw new Error("No blob provided");
    let u = e.subdir + e.good_basename + "." + e.extension,
      s = { url: o, conflictAction: "uniquify", filename: u, saveAs: e.save_as };
    (Ue && mo.set(o, u), qe && i && (s.incognito = !0));
    let l = Date.now(),
      d,
      c;
    try {
      (Kv(), (c = await Vt.default.downloads.download(s)), (d = await Jv(c)), Qv());
    } catch (h) {
      if (h?.message === "Download canceled by the user")
        d = I({ interrupt_reason: "USER_CANCELED" });
      else throw h;
    }
    let f = Date.now() - l;
    if (
      (await (await navigator.storage.getDirectory()).removeEntry(r),
      wr({ name: "revoke_blob_url", data: { blob_url: o } }),
      d.isErr())
    ) {
      let h = d.error;
      return h.interrupt_reason == "USER_CANCELED"
        ? L({ aborted_no_partial: !0, ending_reason: kr() })
        : (h.details, d);
    }
    return d.map((h) => ({
      ending_reason: a,
      browser_downloads_duration_ms: f,
      aborted_no_partial: !1,
      browser_download_id: c,
      path: h,
    }));
  } catch (n) {
    return (console.error(n), I({ details: n.toString() }));
  }
}


// Source: extension/service/main.js:24049 — bundled name Hy
async function Hy(e, t, i) {
  let n = ze(e.data.download_args),
    r = ze(e.data.media),
    o = ze(e.data.meta);
  {
    for (let R of fe().downloading.values()) if (R.media.hash == r.hash) return;
    for (let R of fe().transient_history) if (R.media_hash == r.hash) return;
  }
  if (!U().agreed_with_tos) {
    ge((R) => {
      R.notifications.set("notification_tos", { type: "tos" });
    });
    return;
  }
  let a = 7200 * 1e3,
    u = Date.now(),
    s = r.type == "http_playlist",
    l = r.is_youtube,
    d = U().lsd,
    c = u - d,
    f = await sy(),
    m = vb(U(), "ALLOW_BRAVE_YT_DL") && f;
  if (l && ht == "google" && !m) {
    tm("notification_no_youtube", { type: "no_youtube" });
    return;
  }
  let h = await F_(),
    _ = c > a;
  if (!(h || t || _)) {
    if (Ue && !s) {
      (ge((R) => (R.advertize_premium = { advertize: !0, blocked: !0, snooze: !0 })),
        clearTimeout(By),
        (By = setTimeout(() => {
          ge((R) => {
            R.advertize_premium.advertize &&
              R.advertize_premium.blocked &&
              R.advertize_premium.snooze &&
              (R.advertize_premium.snooze = !1);
          });
        }, 2e3)));
      return;
    }
    if (qe && l) {
      tm("notification_limit", { type: "limit_youtube" });
      return;
    }
  }
  if (r.has_drm) {
    let R = {
      media_type: r.type,
      has_drm: r.has_drm,
      type: "download_error",
      timestamp: u,
      url: o.url.unwrapOr(null),
      favicon: o.favicon_url.unwrapOr(null),
      details: "",
    };
    tm(`notification_${crypto.randomUUID()}`, R);
    return;
  }
  let x = Rb(o.tab_id, r);
  ge((R) => {
    R.downloading.set(n.download_id, {
      bitrate: 0,
      status: "queuing",
      download_args: n,
      media: r,
      meta: o,
    });
  });
  let E,
    w = () => clearInterval(E),
    y = () => {
      let R = Date.now(),
        H = 0;
      E = setInterval(() => {
        ke((P) => {
          let G = P.downloading.get(n.download_id);
          if (G.status == "downloading") {
            let X = Date.now(),
              le = G.fetched_bytes_count - H,
              Ae = X - R;
            ((R = X), (G.bitrate = (1e3 * le) / Ae), (H = G.fetched_bytes_count));
          }
        });
      }, 2e3);
    },
    v = !1,
    T = () => {
      if (!v && ((v = !0), !qe || l)) {
        let R = u,
          H = U().lsd;
        R > H && (H < w_ + 2 ? me((P) => P.lsd++) : me((P) => (P.lsd = R)));
      }
    },
    $ = Xt((R) => {
      if (R.name == "download_progress" && R.data.download_id == n.download_id) {
        E || y();
        let H = R.data.progress;
        H.status == "finalizing"
          ? ge((P) => {
              let G = P.downloading.get(n.download_id);
              G.status = H.status;
            })
          : ke((P) => {
              let G = P.downloading.get(n.download_id);
              (G.status != "finalizing" &&
                ((G.status = H.status),
                G.status == "downloading" &&
                  H.status == "downloading" &&
                  ((G.percent = H.percent),
                  (G.fetched_bytes_count = H.fetched_bytes_count),
                  (G.output_duration_s = H.output_duration_s))),
                !s && G.status == "downloading" && G.fetched_bytes_count > 0 && T());
            });
      }
    }),
    j = await iu(n, i, o.incognito);
  ($(), w());
  let W = await x;
  ge((R) => {
    R.downloading.delete(n.download_id);
    let H = {
      max_concurrent_download: U().max_concurrent_downloads,
      strategy: n.strategy,
      download_args_url: n.url.href,
      jsf: n.will_use_jsfetch,
    };
    if (j.isOk() && !j.value.aborted_no_partial) {
      (Ue &&
        !n.save_as &&
        j.value.browser_downloads_duration_ms &&
        j.value.browser_downloads_duration_ms > 5e3 &&
        (R.suspecting_saveas = !0),
        s || T());
      let { path: P, browser_download_id: G, ending_reason: X } = j.value;
      U().show_desktop_notifications &&
        (!o.incognito || U().show_desktop_notifications_private) &&
        B.default.notifications.create(n.download_id, {
          type: "basic",
          title: "Download complete",
          iconUrl: B.default.runtime.getURL("/bitmaps/logo-128-color.png"),
          message: P,
        });
      let le = `ded_${crypto.randomUUID()}`,
        Ae = {
          has_drm: W,
          downloaded_id: le,
          path: P,
          browser_download_id: G,
          media_hash: r.hash,
          download_timestamp: Date.now(),
          origin_url: o.url.isSome() ? o.url.value.href : null,
          origin_favicon_url: o.favicon_url.isSome() ? o.favicon_url.value.href : null,
          subdir: n.save_as ? void 0 : n.subdir,
        };
      U().history_days > 0 &&
        me((Qe) => {
          (im(Qe.downloaded, { media_hash: r.hash }), Qe.downloaded.set(le, Ae));
        });
      let Z = 99;
      if (
        (R.transient_history.push(Ae),
        R.transient_history.length > Z &&
          R.transient_history.splice(0, R.transient_history.length - Z),
        X != "end_of_file" && !X.user_abort)
      )
        if (l && X.e4XX_5XX_failure && X.status == 403)
          R.notifications.set("notification_youtube_403", {
            type: "youtube_403",
            timestamp: u,
            url: o.url.unwrapOr(null),
          });
        else {
          H.ending_reason = Ws(X);
          let Qe = {
            type: "download_interrupted",
            timestamp: u,
            url: o.url.unwrapOr(null),
            favicon: o.favicon_url.unwrapOr(null),
            media_type: r.type,
            details: JSON.stringify(H),
          };
          R.notifications.set(`notification_${crypto.randomUUID()}`, Qe);
        }
      me((Qe) => Qe.successful_downloads_count++);
      let { successful_downloads_count: pe, dont_ask_for_user_review: br } = U();
      pe == 100 &&
        !br &&
        ke((Qe) => {
          Qe.notifications.set("notification_one_hundred_downloads", {
            type: "one_hundred_downloads",
          });
        });
    } else if (j.isOk()) {
      let { ending_reason: P } = j.value;
      if (P != "end_of_file" && !P.user_abort)
        if (l && P.e4XX_5XX_failure && P.status == 403)
          R.notifications.set("notification_youtube_403", {
            type: "youtube_403",
            timestamp: u,
            url: o.url.unwrapOr(null),
          });
        else {
          H.ending_reason = Ws(P);
          let G = {
            has_drm: W,
            type: "download_error",
            timestamp: u,
            url: o.url.unwrapOr(null),
            favicon: o.favicon_url.unwrapOr(null),
            media_type: r.type,
            details: JSON.stringify(H),
          };
          R.notifications.set(`notification_${crypto.randomUUID()}`, G);
        }
    } else {
      j.error.details && (H.error = j.error.details);
      let P = {
        media_type: r.type,
        has_drm: W,
        type: "download_error",
        timestamp: u,
        url: o.url.unwrapOr(null),
        favicon: o.favicon_url.unwrapOr(null),
        details: JSON.stringify(H),
      };
      (j.error.interrupt_reason && (P.interrupt_reason = j.error.interrupt_reason),
        R.notifications.set(`notification_${crypto.randomUUID()}`, P));
    }
  });
}
