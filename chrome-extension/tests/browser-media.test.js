import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

// Opt in to this real-browser integration check; ordinary unit tests stay offline.
const enabled = process.env.VIDEO_DOWNLOADER_BROWSER_TEST === "1";
const workspace = fileURLToPath(new URL("../", import.meta.url));
const scratchRoot = path.join(workspace, ".test-tmp");
const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const fixturePage = `<!doctype html><meta charset="utf-8"><title>Disk media integration</title>
<script type="module">
const messages = [], listeners = [], routes = [], parallelCounts = [];
const NativeWorker = globalThis.Worker;
globalThis.Worker = class extends NativeWorker {
  postMessage(data, options) {
    if (data.outputHandle) {
      routes.push(data.plan?.route || "files");
      parallelCounts.push(data.parallelDownloads ?? 4);
    }
    return super.postMessage(data, options);
  }
};
globalThis.chrome ||= {};
chrome.runtime = {
  onMessage: { addListener(listener) { listeners.push(listener); } },
  async sendMessage(message) { messages.push(message); return { success: true }; },
};
const dispatch = (type, fields = {}) => new Promise(resolve => listeners[0](
  { target: "offscreen", type, ...fields }, {}, resolve,
));
try {
  await import("./offscreen.js");
  const opfs = await navigator.storage.getDirectory();
  const cases = [];
  for (const [name, source, audioOnly, parallelDownloads = 4] of [
    ["ordinary-hls", { kind: "hls", path: "/tests/fixtures/streaming/hls/index.m3u8" }, false, 32],
    ["ordered-hls", { kind: "hls", path: "/tests/fixtures/streaming/hls/index.m3u8?token=test", carryGetParams: true }, false],
    ["archive-hls", { kind: "hls", path: "/tests/fixtures/streaming/hls/archive.m3u8" }, false, 1],
    ["ordinary-dash", { kind: "dash", path: "/tests/fixtures/streaming/dash/index.mpd" }, false],
    ["audio-dash", { kind: "dash", path: "/tests/fixtures/streaming/dash/index.mpd" }, true],
  ]) {
  const taskId = "native-browser-" + name;
  const start = await dispatch("PROCESS_MEDIA", { taskId, audioOnly, parallelDownloads, source: {
    ...source, url: new URL(source.path, location.href).href,
  } });
  if (!start.success) throw new Error(start.error);
  const deadline = Date.now() + 20000;
  let prepared;
  while (!(prepared = messages.find(message => message.taskId === taskId && message.type === "MEDIA_PREPARED"))) {
    const failure = messages.find(message => message.taskId === taskId && message.type === "MEDIA_FAILED");
    if (failure) throw new Error(failure.error);
    if (Date.now() > deadline) throw new Error("Native browser processing timed out");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const video = document.createElement("video");
  document.body.append(video);
  const metadata = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Browser could not read the prepared MP4")), 5000);
    video.onloadedmetadata = () => {
      clearTimeout(timer);
      resolve({ duration: video.duration, width: video.videoWidth, height: video.videoHeight });
    };
    video.onerror = () => { clearTimeout(timer); reject(new Error("Prepared MP4 has no playable browser metadata")); };
    video.src = prepared.url;
    video.load();
  });
  const root = await opfs.getDirectoryHandle("video_downloader");
  const beforeCleanup = [];
  for await (const [name, handle] of root.entries()) {
    if (handle.kind === "directory") {
      const files = [];
      for await (const [fileName] of handle.entries()) files.push(fileName);
      beforeCleanup.push({ name, files });
    }
  }
  video.removeAttribute("src"); video.load(); video.remove();
  const cleanup = await dispatch("CLEANUP_MEDIA", { taskId });
  const afterCleanup = [];
  for await (const [name] of root.entries()) afterCleanup.push(name);
  const progress = messages.filter(message => message.taskId === taskId && message.type === "MEDIA_PROGRESS");
  cases.push({
    name, audioOnly, start, metadata, extension: prepared.extension,
    configuredParallelDownloads: parallelDownloads, workerParallelDownloads: parallelCounts.at(-1),
    route: routes.at(-1), phases: progress.map(message => message.preparation.phase),
    progress: progress.at(-1)?.preparation, beforeCleanup, cleanup, afterCleanup,
  });
  }
  const root = await opfs.getDirectoryHandle("video_downloader");
  const { createMediaStorage } = await import("/lib/media-storage.js");
  const cancellation = [];
  const cancellationWorkerUrl = URL.createObjectURL(new Blob([
    "self.onmessage = async ({data}) => { try { globalThis.outputAccess = await data.handle.createSyncAccessHandle(); outputAccess.write(new Uint8Array([1,2,3]), {at:0}); self.postMessage({locked:true}); } catch(error) { self.postMessage({error:error.message}); } };",
  ], { type: "text/javascript" }));
  try {
    for (let iteration = 0; iteration < 8; iteration++) {
      let retries = 0;
      const store = await createMediaStorage("cancellation-" + iteration, {
        async retryDelay(milliseconds) {
          retries++;
          await new Promise(resolve => setTimeout(resolve, milliseconds));
        },
      });
      const { handle, writable } = await store.createFile("output");
      await writable.close();
      const worker = new Worker(cancellationWorkerUrl);
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Cancellation worker did not acquire its output lock")), 5000);
          worker.onmessage = ({data}) => {
            clearTimeout(timer);
            data.error ? reject(new Error(data.error)) : resolve(data);
          };
          worker.onerror = () => { clearTimeout(timer); reject(new Error("Cancellation worker failed")); };
          worker.postMessage({ handle });
        });
        let lockedDeleteError;
        try { await store.directory.removeEntry("output"); }
        catch(error) { lockedDeleteError = error.name; }
        worker.terminate();
        const startedAt = performance.now();
        await store.cleanup();
        let removed = false;
        try { await root.getDirectoryHandle(store.directoryName); }
        catch(error) { if (error.name === "NotFoundError") removed = true; else throw error; }
        cancellation.push({ iteration, lockedDeleteError, retries, cleanupMilliseconds: performance.now() - startedAt, removed });
      } finally {
        worker.terminate();
        await store.cleanup();
      }
    }
  } finally { URL.revokeObjectURL(cancellationWorkerUrl); }
  globalThis.browserResult = {
    success: true, cases, cancellation,
  };
} catch (error) {
  globalThis.browserResult = { success: false, error: error.message, stack: error.stack, messages };
}
</script>`;

async function serve() {
  const requests = [], completed = [];
  const server = http.createServer(async (request, response) => {
    try {
      const parsedUrl = new URL(request.url, "http://127.0.0.1");
      const pathname = decodeURIComponent(parsedUrl.pathname);
      requests.push(request.url);
      if (pathname === "/offscreen/browser-check.html") {
        response.writeHead(200, { "content-type": "text/html" });
        response.end(fixturePage);
        return;
      }
      if (!/^\/(?:lib\/|vendor\/libav\/|offscreen\/|tests\/fixtures\/)/.test(pathname)) {
        response.writeHead(404); response.end(); return;
      }
      const filename = path.resolve(workspace, `.${pathname}`);
      if (!filename.startsWith(path.resolve(workspace) + path.sep)) {
        response.writeHead(403); response.end(); return;
      }
      let content;
      if (pathname.endsWith("/hls/archive.m3u8")) {
        let text = await fs.readFile(path.join(workspace, "tests/fixtures/streaming/hls/index.m3u8"), "utf8");
        for (let index = 0; index < 2; index++) {
          const size = (await fs.stat(path.join(workspace, `tests/fixtures/streaming/hls/segment-${index}.ts`))).size;
          const start = 2 ** 33 + index * 100000;
          text = text.replace(`segment-${index}.ts`, `segment-${index}.ts?r_range=${start}-${start + size - 1}`);
        }
        content = Buffer.from(text);
      } else content = await fs.readFile(filename);
      const type = { ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".m3u8": "application/vnd.apple.mpegurl", ".ts": "video/mp2t" }[path.extname(filename)] || "application/octet-stream";
      if (pathname.endsWith("segment-0.ts") && (!parsedUrl.search || parsedUrl.searchParams.get("token") === "test"))
        await pause(150);
      const queryRange = parsedUrl.searchParams.get("r_range");
      response.writeHead(queryRange ? 206 : 200, {
        "content-type": type, "content-length": content.length,
        ...(queryRange ? { "content-range": `bytes ${queryRange}/${2 ** 34}` } : {}),
      });
      response.end(content);
      completed.push(request.url);
    } catch {
      response.writeHead(404); response.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, requests, completed, url: `http://127.0.0.1:${server.address().port}/offscreen/browser-check.html` };
}

async function connect(url) {
  const socket = new WebSocket(url), pending = new Map(), events = [];
  let sequence = 0;
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    const callback = pending.get(message.id);
    if (!callback) { events.push(message); return; }
    pending.delete(message.id);
    clearTimeout(callback.timer);
    message.error ? callback.reject(new Error(message.error.message)) : callback.resolve(message.result);
  });
  return {
    events,
    call(method, params = {}, sessionId) {
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP ${method} timed out`)); }, 10000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    },
    close() { socket.close(); },
  };
}

test("real Chrome streams both merging paths into OPFS and cleans scratch files", { skip: !enabled, timeout: 120000 }, async () => {
  const chromePath = process.env.VIDEO_DOWNLOADER_CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  await fs.access(chromePath);
  await fs.mkdir(scratchRoot, { recursive: true });
  const profile = await fs.mkdtemp(path.join(scratchRoot, "chrome-media-"));
  const resolvedProfile = path.resolve(profile);
  assert.ok(resolvedProfile.startsWith(path.resolve(scratchRoot) + path.sep));
  let server, browser, chrome, diagnostics = "";
  try {
    const hosted = await serve(); server = hosted.server;
    chrome = spawn(chromePath, [
      "--headless=new", "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-extensions",
      "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
      `--user-data-dir=${profile}`, "about:blank",
    ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let spawnError;
    chrome.on("error", (error) => { spawnError = error; });
    chrome.stderr.on("data", (data) => { diagnostics = (diagnostics + data).slice(-8000); });
    const deadline = Date.now() + 20000;
    let endpoint;
    while (!endpoint) {
      if (spawnError) throw spawnError;
      if (chrome.exitCode != null) throw new Error(`Isolated Chrome exited: ${diagnostics}`);
      if (Date.now() > deadline) throw new Error(`Isolated Chrome did not start: ${diagnostics}`);
      try {
        const [port, route] = (await fs.readFile(path.join(profile, "DevToolsActivePort"), "utf8")).trim().split(/\r?\n/);
        endpoint = `ws://127.0.0.1:${port}${route}`;
      } catch { await pause(100); }
    }
    browser = await connect(endpoint);
    const { targetId } = await browser.call("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await browser.call("Target.attachToTarget", { targetId, flatten: true });
    await browser.call("Runtime.enable", {}, sessionId);
    await browser.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
    await browser.call("Page.navigate", { url: hosted.url }, sessionId);
    let result;
    const resultDeadline = Date.now() + 90000;
    const enabledWorkers = new Set();
    while (!result) {
      if (Date.now() > resultDeadline) throw new Error("Browser integration result timed out");
      try {
        for (const event of browser.events) {
          if (event.method === "Target.attachedToTarget" && !enabledWorkers.has(event.params.sessionId)) {
            enabledWorkers.add(event.params.sessionId);
            await browser.call("Runtime.enable", {}, event.params.sessionId);
          }
        }
        const evaluated = await browser.call("Runtime.evaluate", { expression: "globalThis.browserResult || null", returnByValue: true }, sessionId);
        result = evaluated.result?.value;
      } catch {}
      if (!result) await pause(100);
    }
    const browserErrors = browser.events.filter((event) => ["Runtime.exceptionThrown", "Runtime.consoleAPICalled"].includes(event.method));
    assert.equal(result.success, true, JSON.stringify({ result, requests: hosted.requests, browserErrors }));
    assert.equal(result.cases.length, 5);
    for (const media of result.cases) {
      assert.equal(media.extension, media.audioOnly ? "m4a" : "mp4");
      assert.equal(media.route, media.name.includes("hls") ? "hls-packets" : "manifest-ffmpeg");
      assert.equal(media.workerParallelDownloads, media.configuredParallelDownloads);
      assert.ok(media.metadata.duration >= 1.75 && media.metadata.duration < 2.5, media.name);
      if (!media.audioOnly) assert.ok(media.metadata.width > 0 && media.metadata.height > 0, media.name);
      else assert.equal(media.metadata.width, 0, "Audio-only output has no video track");
      for (const phase of ["fetching", "processing", "validating"])
        assert.ok(media.phases.includes(phase), media.name + ": missing " + phase + " progress");
      assert.ok(media.progress.resourcesTotal >= 2);
      assert.equal(media.progress.resourcesCompleted, media.progress.resourcesTotal);
      assert.ok(media.progress.bytesReceived > 0);
      assert.equal(media.beforeCleanup.length, 1);
      assert.deepEqual(media.beforeCleanup[0].files, ["output"]);
      assert.equal(media.cleanup.success, true);
      assert.deepEqual(media.afterCleanup, []);
      process.stdout.write(`Chrome ${media.name}: ${media.metadata.width}x${media.metadata.height}, ${media.metadata.duration.toFixed(3)} s; scratch files cleaned.\n`);
    }
    assert.deepEqual(hosted.completed.filter(url => /segment-\d+\.ts$/.test(url)), [
      "/tests/fixtures/streaming/hls/segment-1.ts",
      "/tests/fixtures/streaming/hls/segment-0.ts",
    ], "Ordinary HLS requests overlap while output remains in playlist order");
    const carried = hosted.completed.filter(url => /segment-\d+\.ts\?token=test$/.test(url));
    assert.deepEqual(carried, [
      "/tests/fixtures/streaming/hls/segment-1.ts?token=test",
      "/tests/fixtures/streaming/hls/segment-0.ts?token=test",
    ], "Query-carry segments finish out of order while the muxed output preserves playlist order");
    assert.equal(result.cancellation.length, 8);
    for (const cancelled of result.cancellation) {
      assert.equal(cancelled.lockedDeleteError, "NoModificationAllowedError");
      assert.equal(cancelled.removed, true);
    }
    process.stdout.write(`Chrome worker cancellation: ${result.cancellation.length} held output locks released; ${result.cancellation.reduce((count, item) => count + item.retries, 0)} transient lock retries; maximum cleanup ${Math.max(...result.cancellation.map((item) => item.cleanupMilliseconds)).toFixed(1)} ms.\n`);
  } finally {
    if (browser) {
      await browser.call("Browser.close").catch(() => {});
      browser.close();
    }
    if (chrome && chrome.exitCode == null) {
      for (let attempt = 0; attempt < 30 && chrome.exitCode == null; attempt++) await pause(100);
      if (chrome.exitCode == null) chrome.kill();
    }
    if (server) await new Promise((resolve) => server.close(resolve));
    for (let attempt = 0; ; attempt++) {
      try { await fs.rm(resolvedProfile, { recursive: true, force: true }); break; }
      catch (error) { if (attempt >= 20) throw error; await pause(100); }
    }
  }
});
