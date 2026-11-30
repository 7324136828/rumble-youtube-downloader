import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs/promises";
import { loadStreamFiles } from "../lib/stream-loader.js";
import { sniffMedia } from "../lib/streams.js";
import { prepareManifest } from "../lib/manifest-plan.js";

const code =
  (
    await fs.readFile(
      new URL("../offscreen/offscreen.js", import.meta.url),
      "utf8",
    )
  ).replace(/^import[^\n]*\n/gm, "") + "\nglobalThis.__offscreen = {jobs};";
const page = "https://cdn.example.test/video/index.m3u8";
const segment = "https://cdn.example.test/video/segment.ts";
const mp4 = Uint8Array.from([
  0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0,
]);
const ts = new Uint8Array(400);
ts[0] = ts[188] = 0x47;

const playlist = (extra = "", tail = "#EXT-X-ENDLIST") =>
  `#EXTM3U\n#EXT-X-TARGETDURATION:1\n${extra}#EXTINF:1,\nsegment.ts\n${tail}\n`;

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail("Offscreen job did not settle");
}

function harness(routes, { holdWorker = false, diskError = null, failCleanupOnce = false, workerError = null } = {}) {
  const completion = Promise.withResolvers();
  const requests = [],
    messages = [],
    workers = [],
    created = [],
    revoked = [],
    listeners = [];
  const files = new Map(), owners = new WeakMap();
  let cleanupCount = 0;
  let cleanupPromise;
  const store = {
    async createFile() {
      const handle = {};
      const parts = [];
      files.set(handle, parts);
      let closed = false;
      return { handle, writable: {
        async write(bytes) {
          if (diskError) throw diskError;
          assert.equal(closed, false);
          parts.push(bytes.slice());
        },
        async close() { closed = true; },
        async abort() { closed = true; files.delete(handle); },
      } };
    },
    async getFile(handle) {
      const file = new File(files.get(handle), "part.bin");
      owners.set(file, handle);
      return file;
    },
    async writeBytes(bytes) {
      const { handle, writable } = await this.createFile();
      await writable.write(bytes);
      await writable.close();
      return this.getFile(handle);
    },
    async concatenate(parts) {
      const handle = {};
      files.set(handle, parts);
      const result = await this.getFile(handle);
      for (const part of parts) await this.remove(part);
      return result;
    },
    async remove(file) {
      const handle = owners.get(file);
      owners.delete(file);
      return files.delete(handle);
    },
    cleanup() {
      if (cleanupPromise) return cleanupPromise;
      cleanupPromise = (async () => {
        cleanupCount++;
        if (failCleanupOnce && cleanupCount === 1) throw new Error("Temporary file is still busy");
        files.clear();
      })().catch((err) => { cleanupPromise = null; throw err; });
      return cleanupPromise;
    },
  };
  const context = vm.createContext({
    loadStreamFiles,
    prepareManifest,
    createMediaStorage: async () => store,
    cleanStaleMediaStorage: async () => {},
    sniffMedia,
    AbortController,
    Uint8Array,
    Blob,
    console,
    setTimeout,
    clearTimeout,
    URL: class extends URL {
      static createObjectURL(blob) {
        assert.ok(blob.size > 0);
        const url = `blob:chrome-extension://unit-test/${created.length}`;
        created.push(url);
        return url;
      }
      static revokeObjectURL(url) {
        revoked.push(url);
      }
    },
    Worker: class {
      constructor(url, options) {
        assert.equal(url, "merge-worker.js");
        assert.equal(options.type, "module");
        this.terminated = false;
        this.pending = new Map();
        this.nextRequest = 0;
        this.resources = [];
        this.responses = [];
        this.ready = false;
        workers.push(this);
      }
      broker(operation, fields = {}) {
        const id = ++this.nextRequest;
        return new Promise((resolve, reject) => {
          this.pending.set(id, { resolve, reject });
          this.onmessage({ data: { type: "MEDIA_WORKER_REQUEST", id, operation, ...fields } });
        });
      }
      progress(progress) {
        this.onmessage({ data: { type: "MEDIA_PROGRESS", progress } });
      }
      postMessage(data, transfers) {
        if (data.type === "MEDIA_WORKER_RESPONSE") {
          this.responses.push(data);
          const request = this.pending.get(data.id);
          assert.ok(request, "Every worker response corresponds to a pending request");
          this.pending.delete(data.id);
          if (data.error) {
            const error = new Error(data.error);
            error.name = data.errorName || "Error";
            request.reject(error);
          } else request.resolve(data.result);
          return;
        }
        if (data.plan) {
          assert.equal(data.video, undefined, "Manifest processing receives a plan without a whole-video File");
          assert.equal(data.audio, undefined);
          assert.ok(data.plan.resources.length > 0);
        } else assert.ok(data.video instanceof Blob);
        assert.ok(data.outputHandle);
        assert.equal(transfers, undefined, "Disk files do not transfer full array buffers");
        this.data = data;
        queueMicrotask(async () => {
          try {
            if (data.plan) {
              let completed = 0;
              const total = data.plan.video.segments.length + (data.plan.audio?.segments.length || 0);
              for (const resource of data.plan.resources.filter(resource => !resource.playlist)) {
                const response = await this.broker("FETCH_RESOURCE", { resource });
                if (!resource.key && ["error", "hls", "dash"].includes(sniffMedia(response.bytes)))
                  throw new Error("A media segment returned an error or playlist instead of media");
                this.resources.push({ resource, ...response });
                if (resource.type === "segment") completed++;
                this.progress({ phase: "processing", resourcesCompleted: completed, resourcesTotal: total });
              }
            }
            this.ready = true;
            if (workerError) throw new Error(workerError);
            if (!holdWorker && !this.terminated)
              this.onmessage({ data: { result: new File([mp4], "output.mp4"), extension: "mp4" } });
          } catch (error) {
            this.ready = true;
            if (!this.terminated) this.onmessage({ data: { error: error.message, errorName: error.name } });
          }
        });
      }
      terminate() {
        this.terminated = true;
        for (const request of this.pending.values()) request.reject(new Error("Download cancelled"));
        this.pending.clear();
      }
    },
    fetch: async (url, options) => {
      requests.push({ url, options });
      assert.equal(options.credentials, "include");
      assert.ok(
        messages.some(
          (message) =>
            message.type === "MEDIA_FETCH_HEADERS" &&
            message.resourceUrl === url,
        ),
      );
      const route = routes.get(url);
      assert.ok(route, `Unexpected media request: ${url}`);
      return typeof route === "function"
        ? route(options)
        : new Response(route.body, {
            status: route.status || 200,
            headers: route.headers,
          });
    },
    chrome: {
      runtime: {
        onMessage: {
          addListener(listener) {
            listeners.push(listener);
          },
        },
        async sendMessage(message) {
          messages.push(message);
          if (["MEDIA_PREPARED", "MEDIA_FAILED"].includes(message.type))
            completion.resolve(message);
          return { success: true };
        },
      },
    },
  });
  vm.runInContext(code, context);
  const dispatch = (type, fields = {}) =>
    new Promise((resolve) => {
      listeners[0](
        { target: "offscreen", type, taskId: "job", ...fields },
        {},
        resolve,
      );
    });
  const start = (source) => dispatch("PROCESS_MEDIA", { source });
  const prepared = () =>
    messages.find((message) => message.type === "MEDIA_PREPARED");
  const failed = () =>
    messages.find((message) => message.type === "MEDIA_FAILED");
  const dispose = () => dispatch("CLEANUP_MEDIA");
  return {
    requests,
    messages,
    workers,
    created,
    revoked,
    jobs: context.__offscreen.jobs,
    files,
    cleanupCount: () => cleanupCount,
    dispatch,
    start,
    prepared,
    failed,
    dispose,
    settled: completion.promise,
  };
}

test("parallel HLS staging retries transient connection and server failures before saving", { timeout: 5000 }, async (t) => {
  let attempts = 0;
  const app = harness(new Map([
    [page, { body: playlist() }],
    [segment, ({ signal, credentials }) => {
      assert.equal(signal.aborted, false);
      assert.equal(credentials, "include");
      attempts++;
      if (attempts === 1) throw new TypeError("Temporary connection failure");
      if (attempts === 2) return new Response("Temporary server failure", { status: 503 });
      return new Response(ts);
    }],
  ]));
  t.after(app.dispose);
  await app.start({ kind: "hls", url: page });
  await app.settled;
  assert.equal(attempts, 3);
  assert.equal(app.failed(), undefined);
  assert.ok(app.prepared());
  assert.equal(app.workers[0].data.plan.route, "hls-packets");
});

test("parallel HLS staging stops after a permanent authorization failure", async (t) => {
  let attempts = 0;
  const app = harness(new Map([
    [page, { body: playlist() }],
    [segment, () => { attempts++; return new Response("Access denied", { status: 403 }); }],
  ]));
  t.after(app.dispose);
  await app.start({ kind: "hls", url: page });
  await app.settled;
  assert.equal(attempts, 1);
  assert.match(app.failed().error, /403/);
  assert.equal(app.prepared(), undefined);
  assert.equal(app.files.size, 0);
});

test("parallel HLS cancellation interrupts a pending retry without making another request", async (t) => {
  let attempts = 0;
  const app = harness(new Map([
    [page, { body: playlist() }],
    [segment, () => { attempts++; return new Response("Unavailable", { status: 503 }); }],
  ]));
  t.after(app.dispose);
  await app.start({ kind: "hls", url: page });
  await until(() => attempts === 1);
  await app.dispose();
  assert.equal(attempts, 1);
  assert.equal(app.prepared(), undefined);
  assert.equal(app.files.size, 0);
  assert.equal(app.jobs.size, 0);
});

test("offscreen accepts decoded gzip and Brotli playlists and saves only processed media", async (t) => {
  for (const encoding of ["gzip", "br"])
    await t.test(encoding, async (t) => {
      // Fetch supplies decoded bytes; Content-Length still describes the compressed transfer.
      const app = harness(
        new Map([
          [
            page,
            {
              body: playlist(),
              headers: { "content-encoding": encoding, "content-length": "42" },
            },
          ],
          [
            segment,
            { body: ts, headers: { "content-length": String(ts.length) } },
          ],
        ]),
      );
      t.after(app.dispose);
      assert.equal((await app.start({ kind: "hls", url: page })).success, true);
      await until(() => app.prepared() || app.failed());
      assert.equal(app.failed(), undefined);
      assert.equal(app.prepared().url, app.created[0]);
      assert.equal(app.prepared().extension, "mp4");
      assert.equal(app.requests.length, 2);
      assert.equal(app.workers[0].data.plan.route, "hls-packets");
      assert.equal(app.workers[0].data.plan.video.segments[0].url, segment);
      assert.equal(app.workers[0].data.video, undefined);
      assert.deepEqual(Array.from(new Uint8Array(await app.workers[0].resources[0].file.arrayBuffer())), Array.from(ts));
    });
});

test("offscreen reads responses advertised above 384 MiB and still rejects truncated bodies", async (t) => {
  const url = "https://cdn.example.test/video/large.mp4";
  const app = harness(
    new Map([
      [
        url,
        {
          body: mp4,
          headers: { "content-length": String(385 * 1024 * 1024) },
        },
      ],
    ]),
  );
  t.after(app.dispose);
  await app.start({ kind: "direct", url });
  await until(app.failed);
  assert.match(app.failed().error, /response was truncated/);
  assert.equal(app.prepared(), undefined);
  assert.equal(app.workers.length, 0);
  assert.equal(app.jobs.size, 0);
});

test("offscreen processes jobs beyond the former combined input budget", async (t) => {
  const formerLimit = 384 * 1024 * 1024;
  const url = "https://cdn.example.test/video/large.mp4";
  for (const knownLength of [true, false])
    await t.test(knownLength ? "known length" : "streamed length", async (t) => {
      const app = harness(
        new Map([
          [
            url,
            () => {
              // Simulate already fetched segments without allocating a huge fixture.
              app.jobs.get("job").bytes = formerLimit - 1;
              return new Response(mp4, {
                headers: knownLength
                  ? { "content-length": String(mp4.length) }
                  : {},
              });
            },
          ],
        ]),
      );
      t.after(app.dispose);
      await app.start({ kind: "direct", url });
      await until(() => app.prepared() || app.failed());
      assert.equal(app.failed(), undefined);
      assert.equal(app.prepared().url, app.created[0]);
      assert.equal(app.jobs.get("job").bytes, formerLimit - 1 + mp4.length);
      assert.deepEqual(Array.from(new Uint8Array(await app.workers[0].data.video.arrayBuffer())), Array.from(mp4));
    });
});

test("offscreen refuses a partial direct response before preparing a download", async (t) => {
  const url = "https://cdn.example.test/video/movie.mp4";
  const app = harness(
    new Map([
      [
        url,
        {
          body: mp4,
          status: 206,
          headers: { "content-range": "bytes 0-15/100" },
        },
      ],
    ]),
  );
  t.after(app.dispose);
  await app.start({ kind: "direct", url });
  await until(app.failed);
  assert.match(app.failed().error, /only returned part/);
  assert.equal(app.prepared(), undefined);
  assert.equal(app.workers.length, 0);
  assert.equal(app.jobs.size, 0);
});

test("offscreen rejects a short body when an unrequested 206 claims the complete file", async (t) => {
  const url = "https://cdn.example.test/video/movie.mp4";
  const app = harness(
    new Map([
      [
        url,
        {
          body: mp4,
          status: 206,
          headers: { "content-range": "bytes 0-99/100" },
        },
      ],
    ]),
  );
  t.after(app.dispose);
  await app.start({ kind: "direct", url });
  await until(() => app.prepared() || app.failed());
  assert.equal(app.prepared(), undefined);
  assert.match(app.failed()?.error || "", /truncated/);
  assert.equal(app.workers.length, 0);
});

test("offscreen accepts the exact range selected by a Rumble archive URL and rejects short bytes", async (t) => {
  const url =
    "https://hls6.1a-1791.com/video/asset.caa.tar?r_file=segment.ts&r_type=video/mp2t&r_range=512-911";
  for (const complete of [true, false])
    await t.test(
      complete ? "complete archive segment" : "truncated archive segment",
      async (t) => {
        const app = harness(
          new Map([
            [page, { body: playlist().replace("segment.ts", url) }],
            [
              url,
              {
                body: complete ? ts : ts.subarray(0, 200),
                status: 206,
                headers: { "content-range": "bytes 512-911/10000" },
              },
            ],
          ]),
        );
        t.after(app.dispose);
        await app.start({ kind: "hls", url: page });
        await until(() => app.prepared() || app.failed());
        assert.equal(app.requests[1].url, url);
        assert.equal(app.requests[1].options.headers.Range, undefined);
        if (complete) {
          assert.equal(app.failed(), undefined);
          assert.deepEqual(
            Array.from(new Uint8Array(await app.workers[0].resources[0].file.arrayBuffer())),
            Array.from(ts),
          );
        } else {
          assert.match(app.failed()?.error || "", /truncated/);
          assert.equal(app.prepared(), undefined);
          assert.equal(app.workers.length, 1);
          assert.equal(app.workers[0].terminated, true);
        }
      },
    );
});

test("offscreen enforces exact ranged response bytes even without Content-Length", async (t) => {
  for (const complete of [true, false])
    await t.test(complete ? "complete range" : "truncated range", async (t) => {
      const app = harness(
        new Map([
          [page, { body: playlist("#EXT-X-BYTERANGE:400@0\n") }],
          [
            segment,
            {
              body: complete ? ts : ts.subarray(0, 200),
              status: 206,
              headers: { "content-range": "bytes 0-399/800" },
            },
          ],
        ]),
      );
      t.after(app.dispose);
      await app.start({ kind: "hls", url: page });
      await until(() => app.prepared() || app.failed());
      assert.equal(app.requests[1].options.headers.Range, "bytes=0-399");
      if (complete) {
        assert.equal(app.failed(), undefined);
        assert.deepEqual(Array.from(new Uint8Array(await app.workers[0].resources[0].file.arrayBuffer())), Array.from(ts));
      } else {
        assert.match(app.failed().error, /byte range was truncated/);
        assert.equal(app.prepared(), undefined);
        assert.equal(app.workers.length, 1);
        assert.equal(app.workers[0].terminated, true);
      }
    });
});

test("parallel HLS accepts segment-local archive offsets and rejects a different archive slice", async (t) => {
  const url = "https://cdn.example.test/video/archive.tar?r_file=part.ts&r_range=512-911";
  for (const localOffsets of [true, false])
    await t.test(localOffsets ? "segment-local range" : "wrong archive slice", async (t) => {
      const app = harness(new Map([
        [page, { body: playlist().replace("segment.ts", url) }],
        [url, { body: ts, status: 206, headers: {
          "content-range": localOffsets ? "bytes 0-399/400" : "bytes 912-1311/10000",
        } }],
      ]));
      t.after(app.dispose);
      await app.start({ kind: "hls", url: page });
      await app.settled;
      assert.equal(app.workers[0].data.plan.route, "hls-packets");
      if (localOffsets) {
        assert.ok(app.prepared());
        assert.equal(app.failed(), undefined);
      } else {
        assert.equal(app.prepared(), undefined);
        assert.match(app.failed().error, /different archive byte range/);
        assert.equal(app.files.size, 0);
      }
    });
});

test("parallel HLS validates declared subranges inside Rumble archive segments", async (t) => {
  const url = "https://cdn.example.test/video/archive.tar?r_file=part.ts&r_range=512-911";
  for (const rangeHeader of ["bytes 612-811/10000", "bytes 100-299/*", "bytes 612-811/*"])
    await t.test(rangeHeader, async (t) => {
      const selected = ts.subarray(100, 300);
      const app = harness(new Map([
        [page, { body: playlist("#EXT-X-BYTERANGE:200@100\n").replace("segment.ts", url) }],
        [url, { body: selected, status: 206, headers: { "content-range": rangeHeader } }],
      ]));
      t.after(app.dispose);
      await app.start({ kind: "hls", url: page });
      await app.settled;
      assert.equal(app.requests[1].options.headers.Range, "bytes=100-299");
      assert.equal(app.failed(), undefined);
      assert.ok(app.prepared());
      assert.deepEqual(Array.from(new Uint8Array(await app.workers[0].resources[0].file.arrayBuffer())), Array.from(selected));
    });
});

test("offscreen slices an explicit byte range when the server returns the complete file", async (t) => {
  const body = new Uint8Array(416);
  body.set(ts, 16);
  const app = harness(
    new Map([
      [page, { body: playlist("#EXT-X-BYTERANGE:400@16\n") }],
      [segment, { body, headers: { "content-length": String(body.length) } }],
    ]),
  );
  t.after(app.dispose);
  await app.start({ kind: "hls", url: page });
  await until(() => app.prepared() || app.failed());
  assert.equal(app.failed(), undefined);
  assert.equal(app.requests[1].options.headers.Range, "bytes=16-415");
  assert.deepEqual(Array.from(new Uint8Array(await app.workers[0].resources[0].file.arrayBuffer())), Array.from(ts));
});

test("offscreen rejects an HTML child response without exposing a download", async (t) => {
  const app = harness(
    new Map([
      [page, { body: playlist() }],
      [segment, { body: "<html>Access denied</html>" }],
    ]),
  );
  t.after(app.dispose);
  await app.start({ kind: "hls", url: page });
  await until(app.failed);
  assert.match(app.failed().error, /error or playlist instead of media/);
  assert.equal(app.prepared(), undefined);
  assert.equal(app.created.length, 0);
  assert.equal(app.workers.length, 1);
  assert.equal(app.workers[0].terminated, true);
});

test("offscreen refuses protected and live playlists before requesting media segments", async (t) => {
  for (const [name, body, error] of [
    [
      "protected HLS",
      playlist(
        '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="https://license.example.test/key",KEYFORMAT="com.apple.streamingkeydelivery"\n',
      ),
      /DRM-protected/,
    ],
    ["live HLS", playlist("", ""), /Live recording/],
    [
      "protected DASH",
      '<MPD><Period><AdaptationSet><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"/></AdaptationSet></Period></MPD>',
      /DRM-protected/,
    ],
  ])
    await t.test(name, async (t) => {
      const app = harness(new Map([[page, { body }]]));
      t.after(app.dispose);
      await app.start({
        kind: name.endsWith("DASH") ? "dash" : "hls",
        url: page,
      });
      await until(app.failed);
      assert.match(app.failed().error, error);
      assert.equal(app.requests.length, 1);
      assert.equal(app.prepared(), undefined);
      assert.equal(app.workers.length, 0);
    });
});

test("offscreen reports streamed bytes, then processing and validation without completing early", async (t) => {
  const url = "https://cdn.example.test/video/movie.mp4";
  let stream;
  const app = harness(new Map([[url, () => new Response(
    new ReadableStream({ start(controller) { stream = controller; } }),
    { headers: { "content-length": String(mp4.length) } },
  )]]), { holdWorker: true });
  t.after(app.dispose);
  await app.start({ kind: "direct", url });
  await until(() => stream);
  stream.enqueue(mp4);
  await until(() => app.jobs.get("job").bytes === mp4.length);
  // A trailing update must appear even when the next network read is pending.
  await new Promise((resolve) => setTimeout(resolve, 550));
  const fetching = app.messages.filter((m) => m.type === "MEDIA_PROGRESS").at(-1);
  assert.equal(fetching.preparation.phase, "fetching");
  assert.equal(fetching.preparation.bytesReceived, mp4.length);
  assert.equal(fetching.preparation.bytesTotal, mp4.length);
  assert.equal(app.workers.length, 0);
  stream.close();
  await until(() => app.workers[0]?.data);
  const processing = app.messages.filter((m) => m.type === "MEDIA_PROGRESS").at(-1);
  assert.equal(processing.preparation.phase, "processing");
  assert.equal(processing.preparation.resourcesCompleted, 1);
  assert.equal(processing.preparation.resourcesTotal, 1);
  app.workers[0].progress({ phase: "validating" });
  const validating = app.messages.filter((m) => m.type === "MEDIA_PROGRESS").at(-1);
  assert.equal(validating.preparation.phase, "validating");
  assert.ok(validating.sequence > processing.sequence);
  assert.equal(app.prepared(), undefined);
  assert.equal(app.created.length, 0);
  app.workers[0].onmessage({ data: { result: new File([mp4], "output.mp4"), extension: "mp4" } });
  await until(app.prepared);
  assert.equal(app.failed(), undefined);
});

test("offscreen HLS preparation reports media counts and an unknown byte total", async (t) => {
  const app = harness(new Map([
    [page, { body: playlist() }],
    [segment, { body: ts, headers: { "content-length": String(ts.length) } }],
  ]), { holdWorker: true });
  t.after(app.dispose);
  await app.start({ kind: "hls", url: page });
  await until(() => app.workers[0]?.ready || app.failed());
  await new Promise(resolve => setTimeout(resolve, 550));
  const progress = app.messages.filter((m) => m.type === "MEDIA_PROGRESS").at(-1);
  assert.equal(progress.preparation.bytesReceived, new TextEncoder().encode(playlist()).length + ts.length);
  assert.equal(progress.preparation.bytesTotal, null);
  assert.equal(progress.preparation.resourcesCompleted, 1);
  assert.equal(progress.preparation.resourcesTotal, 1);
  assert.equal(progress.preparation.phase, "processing");
  assert.equal(app.workers[0].data.video, undefined);
  assert.equal(app.workers[0].data.plan.video.segments.length, 1);
  assert.equal(app.messages.some((m) => m.type === "MEDIA_PROGRESS" && m.preparation.phase === "assembling"), false);
});

test("offscreen reports temporary disk space failures and removes partial files", async (t) => {
  const url = "https://cdn.example.test/video/movie.mp4";
  const app = harness(new Map([[url, { body: mp4 }]]), {
    diskError: new DOMException("Quota full", "QuotaExceededError"),
  });
  t.after(app.dispose);
  await app.start({ kind: "direct", url });
  await until(app.failed);
  assert.match(app.failed().error, /Not enough temporary disk space/);
  assert.equal(app.prepared(), undefined);
  assert.equal(app.created.length, 0);
  assert.equal(app.files.size, 0);
  assert.equal(app.cleanupCount(), 1);
});

test("offscreen cancellation aborts the worker and removes its job before saving", async (t) => {
  const url = "https://cdn.example.test/video/movie.mp4";
  const app = harness(new Map([[url, { body: mp4 }]]), { holdWorker: true });
  t.after(app.dispose);
  await app.start({ kind: "direct", url });
  await until(() => app.workers[0]?.data);
  const signal = app.requests[0].options.signal;
  assert.equal(signal.aborted, false);
  assert.equal((await app.dispose()).success, true);
  await until(app.failed);
  assert.equal(signal.aborted, true);
  assert.equal(app.workers[0].terminated, true);
  assert.equal(app.jobs.size, 0);
  assert.equal(app.prepared(), undefined);
  assert.equal(app.created.length, 0);
  assert.equal(app.files.size, 0);
  assert.equal(app.cleanupCount(), 1);
});

test("offscreen retains a prepared blob until browser completion or cancellation cleans it", async (t) => {
  const url = "https://cdn.example.test/video/movie.mp4";
  const app = harness(new Map([[url, { body: mp4 }]]));
  t.after(app.dispose);
  await app.start({ kind: "direct", url });
  await until(app.prepared);
  assert.equal(app.jobs.size, 1);
  assert.equal(app.revoked.length, 0);
  assert.equal(app.files.size, 1, "Only the staged output remains during Chrome saving");
  assert.equal((await app.dispatch("MEDIA_JOB_STATUS")).exists, true);
  assert.equal((await app.start({ kind: "direct", url })).success, true);
  assert.equal(app.requests.length, 1);
  await app.dispose();
  assert.deepEqual(app.revoked, app.created);
  assert.equal(app.jobs.size, 0);
  assert.equal(app.files.size, 0);
  assert.equal((await app.dispatch("MEDIA_JOB_STATUS")).exists, false);
  await app.dispose();
  assert.equal(app.revoked.length, 1);
});

test("offscreen retains failed temporary cleanup for a later terminal-task retry", async (t) => {
  const url = "https://cdn.example.test/video/movie.mp4";
  const app = harness(new Map([[url, { body: mp4 }]]), { failCleanupOnce: true });
  t.after(app.dispose);
  await app.start({ kind: "direct", url });
  await until(app.prepared);
  const first = await app.dispose();
  assert.equal(first.success, false);
  assert.equal(app.jobs.size, 0);
  assert.equal(app.files.size, 1);
  assert.equal(app.revoked.length, 1);
  assert.equal((await app.dispose()).success, true);
  assert.equal(app.files.size, 0);
  assert.equal(app.cleanupCount(), 2);
  assert.equal(app.revoked.length, 1);
});

test("offscreen sends the query-carrying HLS packet plan directly to its worker", async (t) => {
  const sourceUrl = `${page}?token=selected`;
  const selectedSegment = `${segment}?token=selected`;
  const app = harness(new Map([
    [sourceUrl, { body: playlist() }],
    [selectedSegment, { body: ts }],
  ]));
  t.after(app.dispose);
  await app.start({ kind: "hls", url: sourceUrl, carryGetParams: true });
  await until(() => app.prepared() || app.failed());
  assert.equal(app.failed(), undefined);
  const worker = app.workers[0];
  assert.equal(worker.data.plan.route, "hls-packets");
  assert.equal(worker.data.plan.video.segments[0].url, selectedSegment);
  assert.equal(worker.data.video, undefined);
  assert.equal(worker.data.audio, undefined);
  assert.equal(worker.resources[0].resource.url, selectedSegment);
  assert.ok(worker.resources[0].file instanceof File);
  assert.ok(worker.resources[0].fileId);
  assert.deepEqual(Array.from(worker.resources[0].bytes), Array.from(ts));
  assert.equal(app.files.size, 1, "Only the staged output remains for browser saving");
});

test("offscreen forwards the configured parallel worker count with its HLS packet plan", async (t) => {
  for (const parallelDownloads of [1, 8, 32, 100, 1e20]) {
    await t.test(`${parallelDownloads} parallel downloads`, async (t) => {
      const app = harness(new Map([
        [page, { body: playlist() }],
        [segment, { body: ts }],
      ]));
      t.after(app.dispose);
      const started = await app.dispatch("PROCESS_MEDIA", {
        source: { kind: "hls", url: page },
        parallelDownloads,
      });
      assert.equal(started.success, true);
      await until(() => app.prepared() || app.failed());
      assert.equal(app.failed(), undefined);
      assert.equal(app.workers[0].data.plan.route, "hls-packets");
      assert.equal(app.workers[0].data.parallelDownloads, parallelDownloads);
      assert.ok(app.prepared());
    });
  }
});

test("offscreen passes only the selected DASH representation and audio plan to FFmpeg", async (t) => {
  const url = "https://cdn.example.test/video/index.mpd";
  const manifest = `<MPD mediaPresentationDuration="PT1S"><Period>
    <AdaptationSet mimeType="video/mp4"><SegmentTemplate media="$RepresentationID$-$Number$.m4s" initialization="$RepresentationID$-init.mp4" duration="1"/>
      <Representation id="low" height="360" bandwidth="100"/><Representation id="high" height="1080" bandwidth="1000"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4"><SegmentTemplate media="$RepresentationID$-$Number$.m4s" initialization="$RepresentationID$-init.mp4" duration="1"/>
      <Representation id="audio" bandwidth="128"/>
    </AdaptationSet>
  </Period></MPD>`;
  const routes = new Map([[url, { body: manifest }]]);
  for (const name of ["high-init.mp4", "high-1.m4s", "audio-init.mp4", "audio-1.m4s"])
    routes.set(new URL(name, url).href, { body: mp4 });
  const app = harness(routes);
  t.after(app.dispose);
  await app.start({ kind: "dash", url, representationId: "high" });
  await until(() => app.prepared() || app.failed());
  assert.equal(app.failed(), undefined);
  const worker = app.workers[0];
  assert.equal(worker.data.video, undefined);
  assert.equal(worker.data.audio, undefined);
  assert.equal(worker.data.plan.kind, "dash");
  assert.equal(worker.data.plan.route, "manifest-ffmpeg");
  assert.equal(worker.data.plan.videoIndex, 0, "The selected representation is first in the pruned snapshot");
  assert.equal(worker.data.plan.video.representationIndex, 1, "The selected source quality retains its original index");
  assert.equal(worker.data.plan.audioIndex, 0);
  assert.equal(worker.data.plan.representationId, "high");
  assert.equal(worker.data.expectedDuration, 1);
  assert.equal(worker.resources.length, 4);
  assert.ok(worker.resources.every(({ resource }) => !resource.url.includes("low")));
  assert.equal(app.requests.length, 5);
  assert.equal(app.files.size, 1);
});

test("offscreen broker refuses unselected fetches and authorizations without making network requests", async (t) => {
  const app = harness(new Map([
    [page, { body: playlist() }],
    [segment, { body: ts }],
  ]), { holdWorker: true });
  t.after(app.dispose);
  await app.start({ kind: "hls", url: page });
  await until(() => app.workers[0]?.ready || app.failed());
  const worker = app.workers[0], requestCount = app.requests.length;
  const headerCount = app.messages.filter(message => message.type === "MEDIA_FETCH_HEADERS").length;
  const unselected = "https://unselected.example.test/private-video.ts";
  await assert.rejects(worker.broker("FETCH_RESOURCE", { resource: { url: unselected, segment: true } }), /unselected resource/);
  await assert.rejects(worker.broker("AUTHORIZE_FETCH", { url: unselected }), /unselected resource/);
  assert.equal(app.requests.length, requestCount);
  assert.equal(app.messages.filter(message => message.type === "MEDIA_FETCH_HEADERS").length, headerCount);
  assert.equal(worker.responses.slice(-2).every(response => response.error), true);
  assert.equal(worker.pending.size, 0);
  assert.equal(app.prepared(), undefined);
  assert.equal(app.created.length, 0);
  await worker.broker("AUTHORIZE_FETCH", { url: segment });
  assert.equal(app.requests.length, requestCount, "Authorization does not fetch or stage the resource");
  assert.equal(app.messages.filter(message => message.type === "MEDIA_FETCH_HEADERS").length, headerCount + 1);
});

test("offscreen broker tracks written files, concatenates by ID, and rejects removed IDs", async (t) => {
  const url = "https://cdn.example.test/video/movie.mp4";
  const app = harness(new Map([[url, { body: mp4 }]]), { holdWorker: true });
  t.after(app.dispose);
  await app.start({ kind: "direct", url });
  await until(() => app.workers[0]?.ready);
  const worker = app.workers[0];
  const first = await worker.broker("WRITE_BYTES", { bytes: Uint8Array.of(1, 2) });
  const second = await worker.broker("WRITE_BYTES", { bytes: Uint8Array.of(3, 4) });
  assert.notEqual(first.fileId, second.fileId);
  const joined = await worker.broker("CONCATENATE_FILES", { fileIds: [first.fileId, second.fileId] });
  assert.deepEqual(Array.from(new Uint8Array(await joined.file.arrayBuffer())), [1, 2, 3, 4]);
  assert.equal((await worker.broker("REMOVE_FILE", { fileId: first.fileId })).removed, false);
  assert.equal((await worker.broker("REMOVE_FILE", { fileId: joined.fileId })).removed, true);
  assert.equal((await worker.broker("REMOVE_FILE", { fileId: joined.fileId })).removed, false);
  await assert.rejects(worker.broker("CONCATENATE_FILES", { fileIds: [joined.fileId] }), /no longer available/);
  assert.equal(worker.pending.size, 0);
  assert.equal(app.prepared(), undefined);
});

test("offscreen adds DASH FFmpeg byte progress to its preflight snapshot without double counting", async (t) => {
  const manifest = `<MPD mediaPresentationDuration="PT1S"><Period>
    <AdaptationSet mimeType="video/mp4"><Representation id="video" bandwidth="1000">
      <SegmentList duration="1"><Initialization sourceURL="init.mp4"/><SegmentURL media="segment.mp4"/></SegmentList>
    </Representation></AdaptationSet></Period></MPD>`;
  const app = harness(new Map([
    [page, { body: manifest }],
    ["https://cdn.example.test/video/init.mp4", { body: mp4 }],
    ["https://cdn.example.test/video/segment.mp4", { body: mp4 }],
  ]), { holdWorker: true });
  t.after(app.dispose);
  await app.start({ kind: "dash", url: page });
  await until(() => app.workers[0]?.ready || app.failed());
  assert.equal(app.failed(), undefined);
  const worker = app.workers[0];
  const base = new TextEncoder().encode(manifest).length;
  assert.equal(worker.data.plan.route, "manifest-ffmpeg");
  assert.equal(app.jobs.get("job").baseBytes, base);
  worker.progress({ phase: "fetching", bytesReceived: 1000, resourcesCompleted: 0, resourcesTotal: 1 });
  const first = app.messages.filter(message => message.type === "MEDIA_PROGRESS").at(-1);
  assert.equal(first.preparation.bytesReceived, base + 1000);
  assert.equal(first.preparation.bytesTotal, null);
  worker.progress({ phase: "processing", bytesReceived: 2000, resourcesCompleted: 1, resourcesTotal: 1 });
  const second = app.messages.filter(message => message.type === "MEDIA_PROGRESS").at(-1);
  assert.equal(second.preparation.bytesReceived, base + 2000);
  assert.ok(second.sequence > first.sequence);
  assert.equal(app.jobs.get("job").bytes, base + 2000);
  assert.equal(app.prepared(), undefined);
});

test("offscreen rejects worker processing errors and removes every staged segment before any download", async (t) => {
  const app = harness(new Map([
    [page, { body: playlist() }],
    [segment, { body: ts }],
  ]), { workerError: "Required media packet failed" });
  t.after(app.dispose);
  await app.start({ kind: "hls", url: page });
  await until(app.failed);
  assert.match(app.failed().error, /Required media packet failed/);
  assert.equal(app.prepared(), undefined);
  assert.equal(app.created.length, 0);
  assert.equal(app.workers[0].terminated, true);
  assert.equal(app.files.size, 0);
  assert.equal(app.jobs.size, 0);
  assert.equal(app.cleanupCount(), 1);
});

test("offscreen cancellation terminates pending worker broker fetches and removes partial disk files", async (t) => {
  let stream, fetchSignal;
  const app = harness(new Map([
    [page, { body: playlist() }],
    [segment, ({ signal }) => {
      fetchSignal = signal;
      return new Response(new ReadableStream({
        start(controller) {
          stream = controller;
          controller.enqueue(ts.subarray(0, 100));
          signal.addEventListener("abort", () => controller.error(new DOMException("Download cancelled", "AbortError")), { once: true });
        },
      }));
    }],
  ]), { holdWorker: true });
  t.after(app.dispose);
  await app.start({ kind: "hls", url: page });
  await until(() => stream && app.workers[0]?.pending.size === 1);
  assert.equal(fetchSignal.aborted, false);
  assert.equal((await app.dispose()).success, true);
  await until(app.failed);
  assert.equal(fetchSignal.aborted, true);
  assert.equal(app.workers[0].terminated, true);
  assert.equal(app.workers[0].pending.size, 0);
  assert.equal(app.jobs.size, 0);
  assert.equal(app.files.size, 0);
  assert.equal(app.prepared(), undefined);
  assert.equal(app.created.length, 0);
  assert.equal(app.cleanupCount(), 1);
});

test("offscreen internal download timeout rejects a pending worker request and removes the partial job", async (t) => {
  let fetchSignal;
  const app = harness(new Map([
    [page, { body: playlist() }],
    [segment, ({ signal }) => {
      fetchSignal = signal;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(ts.subarray(0, 100));
          signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        },
      }));
    }],
  ]), { holdWorker: true });
  t.after(app.dispose);
  await app.start({ kind: "hls", url: page, carryGetParams: true });
  await until(() => fetchSignal && app.workers[0]?.pending.size === 1);
  // The fetch timeout aborts the controller without a user CLEANUP_MEDIA message.
  app.jobs.get("job").controller.abort(new Error("Media download timed out. Please retry."));
  await until(app.failed);
  assert.match(app.failed().error, /timed out/);
  assert.equal(app.workers[0].terminated, true);
  assert.equal(app.workers[0].pending.size, 0);
  assert.equal(app.jobs.size, 0);
  assert.equal(app.files.size, 0);
  assert.equal(app.prepared(), undefined);
  assert.equal(app.created.length, 0);
});

test("offscreen stops oversized manifest streams before worker startup and removes partial metadata", async (t) => {
  let cancelled = false;
  const prefix = new TextEncoder().encode("#EXTM3U\n");
  const app = harness(new Map([
    [page, () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(prefix);
        controller.enqueue(new Uint8Array(4 * 1024 * 1024));
      },
      cancel() { cancelled = true; },
    }))],
  ]));
  t.after(app.dispose);
  await app.start({ kind: "direct", url: page });
  await until(app.failed);
  assert.match(app.failed().error, /playlist is too large/);
  assert.equal(cancelled, true);
  assert.equal(app.workers.length, 0);
  assert.equal(app.files.size, 0);
  assert.equal(app.prepared(), undefined);
});
