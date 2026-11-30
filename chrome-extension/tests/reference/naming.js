// Exact source excerpts for inspection. Declarations have unresolved bundled dependencies.
// Do not import this file as a standalone runtime module. See ../README.md.


// Source: extension/service/main.js:10144 — bundled name xt
function xt(e) {
  let t = e
    .trim()
    .normalize("NFC")
    .replace(/^\.+/gu, "")
    .replace(/[^\p{L}\p{N}\p{M}\-\s_\.]/gu, "")
    .replace(/-+/gu, "-")
    .replace(/\s+/gu, " ")
    .replace(/^(\s|-)+/gu, "")
    .substring(0, 190)
    .replace(/(\s|-)+$/gu, "");
  return t.length == 0 ? "no-name" : t;
}


// Source: extension/service/main.js:10157 — bundled name Ar
function Ar(e, t) {
  let { template: i, selector: n, max_length: r, replace: o, subdir: a } = t.smartnaming_rule,
    u,
    s;
  if (
    ((u = e.title
      .or(t.title)
      .or(e.filename)
      .map((c) => c.trim())
      .unwrapOr(void 0)),
    t.url.isSome())
  ) {
    let c = t.url.value.host.split(".").slice(-2);
    (c.pop(), (s = c[0]));
  }
  let l = i,
    d = (c, f) => {
      f
        ? (l = l.replace(c, f))
        : ((l = l.replace(` ${c}`, "")),
          (l = l.replace(`-${c}`, "")),
          (l = l.replace(`_${c}`, "")),
          (l = l.replace(`${c}`, "")));
    };
  (d("%title", u),
    d("%hostname", s),
    d("%selector", n),
    (l = l || u || s || ""),
    (l = xt(l).substring(0, r)));
  for (let c of o) l = l.replaceAll(c.from, c.to);
  return ((l = xt(l).substring(0, r)), { basename: l, subdir: a });
}


// Source: extension/service/main.js:12503 — bundled name Of
async function Of(e, t) {
  let i = (a) => {
      let u = [
          { sel: "#vp-preview", attr: "data-thumb" },
          { sel: "video", attr: "poster" },
          { sel: "meta[name*=':image' i], meta[property*=':image' i]", attr: "content" },
          { sel: "link[rel='image_src'], link[rel='thumbnail'], link[as='image']", attr: "href" },
        ],
        s = null;
      for (let d of u) {
        let c = [...document.querySelectorAll(d.sel)];
        for (let f of c) {
          let m = f.getAttribute(d.attr);
          if (typeof m == "string") {
            s = m;
            break;
          }
        }
        if (s) break;
      }
      let l = document.title;
      if (!a || !l) {
        let d = [
          ...document.querySelectorAll("meta[name*=':title' i], meta[property*=':title' i]"),
        ];
        for (let c of d)
          if (c.content) {
            l = c.content;
            break;
          }
      }
      return { thumbnail_res: s, title_res: l };
    },
    n = await $f.default.scripting.executeScript({
      target: { tabId: e },
      injectImmediately: !0,
      args: [t],
      func: i,
    }),
    r = A;
  typeof n?.[0]?.result?.thumbnail_res == "string" &&
    (n[0].result.thumbnail_res.startsWith("//")
      ? (r = de("https:" + n[0].result.thumbnail_res))
      : (r = de(n[0].result.thumbnail_res)));
  let o = A;
  return (
    typeof n?.[0]?.result?.title_res == "string" &&
      n[0].result.title_res &&
      (o = q(n[0].result.title_res)),
    { thumbnail: r, title: o }
  );
}


// Source: extension/service/main.js:10017 — bundled name ip
async function ip(e, t, i, n, r) {
  if (i.isSome()) {
    for (let o of t)
      if (i.value.href.includes(o.url)) {
        let a = null;
        if (o.selector) {
          let s = o.selector;
          try {
            let l = { tabId: r };
            a =
              (
                await Ys.default.scripting.executeScript({
                  target: l,
                  world: Ys.default.scripting.ExecutionWorld.MAIN,
                  args: [s],
                  func: (c) => {
                    let f = document.querySelector(c);
                    return f?.content || f?.textContent;
                  },
                })
              )[0]?.result || null;
          } catch {}
        }
        let u = [];
        if (o.replace)
          for (let s of o.replace) {
            let l = s.to,
              d = s.from;
            try {
              d = new RegExp(d, "gi");
            } catch {}
            u.push({ from: d, to: l });
          }
        return {
          template: o.template,
          selector: a,
          max_length: o.max_length || e.max_length,
          replace: u,
          subdir: rp(n, o.subdir || rr),
          force_doc_title: o.force_doc_title === !0,
        };
      }
  }
  return {
    template: e.template,
    selector: null,
    max_length: e.max_length,
    subdir: n,
    force_doc_title: e.force_doc_title === !0,
    replace: [],
  };
}
