import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";

const root = new URL("../", import.meta.url);
const exists = async (path) => {
  try {
    await fs.access(new URL(path, root));
    return true;
  } catch {
    return false;
  }
};

test("the manifest is valid ClipFeed Companion JSON and every referenced file exists", async () => {
  const manifest = JSON.parse(await fs.readFile(new URL("manifest.json", root), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, "ClipFeed Companion");
  assert.equal(manifest.version, "1.1.0");
  assert.match(manifest.description, /ClipFeed/);
  assert.ok(manifest.permissions.includes("contextMenus"));
  for (const permission of ["downloads", "offscreen", "webRequest", "declarativeNetRequest", "storage", "scripting"])
    assert.ok(manifest.permissions.includes(permission), `${permission} is still required for local downloads`);
  assert.equal(manifest.permissions.includes("cookies"), false, "Cookies come from captured request headers, not the cookies API");
  assert.match(manifest.content_security_policy.extension_pages, /script-src 'self'/);
  assert.doesNotMatch(manifest.content_security_policy.extension_pages, /unsafe-inline/);

  const files = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
    ...manifest.content_scripts.flatMap((script) => [...(script.js || []), ...(script.css || [])]),
    "offscreen/offscreen.html",
    "player/player.html",
  ];
  for (const file of files) assert.ok(await exists(file), `${file} is missing`);
  const pkg = JSON.parse(await fs.readFile(new URL("package.json", root), "utf8"));
  assert.equal(pkg.version, manifest.version);
});

test("extension pages load only packaged scripts and styles (MV3 CSP, no inline script)", async () => {
  for (const page of ["popup/popup.html", "player/player.html", "offscreen/offscreen.html"]) {
    const html = await fs.readFile(new URL(page, root), "utf8");
    const base = new URL(page, root);
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      assert.equal(match[2].trim(), "", `${page} must not contain inline script`);
      const src = match[1].match(/\bsrc="([^"]+)"/)?.[1];
      assert.ok(src, `${page} script must reference a file`);
      assert.ok(await exists(new URL(src, base).href.slice(root.href.length)), `${page} -> ${src} is missing`);
    }
    for (const match of html.matchAll(/<link\b[^>]*href="([^"]+)"/g))
      assert.ok(await exists(new URL(match[1], base).href.slice(root.href.length)), `${page} -> ${match[1]} is missing`);
    assert.doesNotMatch(html, /\son[a-z]+="/i, `${page} must not use inline event handlers`);
  }
  // The build packages the player page.
  const build = await fs.readFile(new URL("build.ps1", root), "utf8");
  assert.match(build, /'player'/);
});
