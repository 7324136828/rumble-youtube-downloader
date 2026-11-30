import test from "node:test";
import assert from "node:assert/strict";
import {
  readPageMetadata,
  chooseTitle,
  sanitizeFilename,
  buildFilename,
  metadataFromYouTube,
  metadataFromVimeo,
  detectMediaFilename,
} from "../lib/naming.js";

function documentFixture({ title = "Page title", nodes = {} } = {}) {
  return { title, querySelectorAll: (selector) => nodes[selector] ?? [] };
}

function attribute(value) {
  return { getAttribute: () => value };
}

const TITLE_SELECTOR = "meta[name*=':title' i], meta[property*=':title' i]";

test("page metadata takes the first nonempty colon-title unless a nonempty document title is forced", () => {
  const doc = documentFixture({ nodes: {
    [TITLE_SELECTOR]: [{ content: "" }, { content: "Open graph title" }, { content: "Later title" }],
    "video": [attribute("//cdn.test/poster.jpg")],
  } });
  assert.equal(readPageMetadata(doc).title, "Open graph title");
  assert.equal(readPageMetadata(doc).thumbnail_url.href, "https://cdn.test/poster.jpg");
  assert.equal(readPageMetadata(doc, { forceDocumentTitle: true }).title, "Page title");
  doc.title = "";
  assert.equal(readPageMetadata(doc, { forceDocumentTitle: true }).title, "Open graph title");
});

test("thumbnail precedence stops on the first string in the first matching selector group", () => {
  const doc = documentFixture({ nodes: {
    "#vp-preview": [attribute("relative.jpg")],
    "video": [attribute("https://cdn.test/valid.jpg")],
  } });
  assert.equal(readPageMetadata(doc).thumbnail_url, null);
});

test("title selection follows media, page, filename and preserves present empty media titles", () => {
  assert.equal(chooseTitle({ title: " Media ", filename: "File" }, { title: "Page" }), "Media");
  assert.equal(chooseTitle({ title: null, filename: "File" }, { title: " Page " }), "Page");
  assert.equal(chooseTitle({ filename: " File " }, {}), "File");
  assert.equal(chooseTitle({ title: "", filename: "File" }, { title: "Page" }), "");
  assert.equal(chooseTitle({}, {}), null);
});

test("filename sanitization keeps Unicode letters/numbers and bounds the source's UTF16 string", () => {
  assert.equal(sanitizeFilename(" ..-- Cafe\u0301 ///  字 😀---"), "Café 字");
  assert.equal(sanitizeFilename("...! 😀"), "no-name");
  assert.equal(sanitizeFilename("a".repeat(250)).length, 190);
});

test("default filename uses title and the 64-character bound", () => {
  assert.deepEqual(buildFilename({ title: "x".repeat(100) }, {}), { basename: "x".repeat(64), subdir: "" });
  assert.equal(buildFilename({}, {}).basename, "no-name");
});

test("smart naming uses single placeholder substitutions and the original simple hostname derivation", () => {
  assert.deepEqual(buildFilename({ title: "Clip" }, { url: "https://video.example.co.uk/watch" }, {
    template: "%title %title-%hostname_%selector", selector: "Selected", max_length: 64, subdir: "Videos/",
  }), { basename: "Clip title-co_Selected", subdir: "Videos/" });
});

test("replacement rules run after the first truncation and are sanitized and bounded again", () => {
  assert.equal(buildFilename({ title: "AAABBB" }, {}, {
    template: "%title", max_length: 3, replace: [{ from: "a+", to: "replacement///" }],
  }).basename, "rep");
});

test("YouTube metadata uses the smallest thumbnail, then page title and live duration fallbacks", () => {
  const info = { basic_info: { title: "", is_live: true, thumbnail: [
    { height: 90, url: "https://cdn.test/small.jpg" }, { height: 720, url: "https://cdn.test/large.jpg" },
  ] } };
  const result = metadataFromYouTube(info, { title: "Fallback page" });
  assert.equal(result.title, "Fallback page");
  assert.equal(result.thumbnail_url.href, "https://cdn.test/small.jpg");
  assert.equal(result.duration, "live");
  assert.equal(info.basic_info.thumbnail[0].height, 90);
  assert.equal(metadataFromYouTube({ basic_info: {} }, { title: "" }).title, "");
});

test("Vimeo metadata prefers thumbs.base and preserves absent titles", () => {
  const result = metadataFromVimeo({ video: {
    title: "Vimeo clip", thumbs: { base: "https://cdn.test/base.jpg" }, thumbnail_url: "https://cdn.test/fallback.jpg",
  } });
  assert.equal(result.title, "Vimeo clip");
  assert.equal(result.thumbnail_url.href, "https://cdn.test/base.jpg");
  assert.deepEqual(metadataFromVimeo({}), { title: null, thumbnail_url: null });
});

test("HTTP naming lets MIME override the extension while retaining the last recognized basename", () => {
  assert.deepEqual(detectMediaFilename({
    url: "https://media.test/url-name.MP4",
    contentDisposition: "attachment; filename*=UTF-8''header%20name.webm",
    contentType: "video/mp4; charset=utf-8",
  }), { container: "mp4", extension: "mp4", filename: "header name" });
  assert.deepEqual(detectMediaFilename({ url: "https://media.test/file.webm" }), {
    container: "webm", extension: "mkv", filename: "file",
  });
});

test("HTTP naming falls back to mp4 without inventing a basename, and preserves nonconvertible extensions", () => {
  assert.deepEqual(detectMediaFilename({ url: "https://media.test/no-extension" }), {
    container: null, extension: "mp4", filename: null,
  });
  assert.deepEqual(detectMediaFilename({ url: "https://media.test/song.flac" }), {
    container: null, extension: "flac", filename: "song",
  });
});

test("Content-Disposition preserves the source's first matching parameter and percent-decoding failure", () => {
  assert.deepEqual(detectMediaFilename({
    contentDisposition: "attachment; filename='fallback.mp4'; filename*=UTF-8''preferred.webm",
  }), { container: "mp4", extension: "mp4", filename: "fallback" });
  assert.throws(() => detectMediaFilename({
    contentDisposition: "attachment; filename*=UTF-8''bad%ZZ.mp4",
  }), URIError);
});
