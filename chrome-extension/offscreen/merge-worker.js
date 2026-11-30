import { mergeMediaFiles } from "../lib/media-merge.js";
import { mergeHlsPackets } from "../lib/hls-packets.js";
import { mergeManifest } from "../lib/manifest-merge.js";

// The bundled engine also supports running as its own RPC worker. Suppress
// that bootstrap so it cannot replace this worker's media message handler.
globalThis.LibAV = {};
const factoryReady = import("../vendor/libav/libav-6.5.7.1-h264-aac-mp3.wasm.mjs")
  .then((module) => module.default);

const pending = new Map();
const fileIds = new WeakMap();
let nextRequest = 0;

function parentRequest(operation, fields = {}, { signal, timeout = 0 } = {}) {
  const id = ++nextRequest;
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (callback, value) => {
      pending.delete(id);
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      callback(value);
    };
    const abort = () => finish(reject, signal.reason || new DOMException("Media preparation was cancelled", "AbortError"));
    if (signal?.aborted) { abort(); return; }
    pending.set(id, {
      resolve: (value) => finish(resolve, value),
      reject: (error) => finish(reject, error),
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (timeout) timer = setTimeout(() => finish(reject, new Error("Media request authorization timed out. Please retry.")), timeout);
    try { self.postMessage({ type: "MEDIA_WORKER_REQUEST", id, operation, ...fields }); }
    catch (error) { finish(reject, error); }
  });
}

function rememberFile(result) {
  fileIds.set(result.file, result.fileId);
  return result.file;
}

const store = {
  async writeBytes(bytes) {
    return rememberFile(await parentRequest("WRITE_BYTES", { bytes }));
  },
  async remove(file) {
    const fileId = fileIds.get(file);
    if (!fileId) return false;
    const result = await parentRequest("REMOVE_FILE", { fileId });
    fileIds.delete(file);
    return result.removed;
  },
  async concatenate(parts) {
    const fileIdsToJoin = parts.map((part) => {
      const id = fileIds.get(part);
      if (!id) throw new Error("Temporary media file is no longer available");
      return id;
    });
    const result = await parentRequest("CONCATENATE_FILES", { fileIds: fileIdsToJoin });
    for (const part of parts) fileIds.delete(part);
    return rememberFile(result);
  },
};

self.onmessage = async ({ data }) => {
  if (data.type === "MEDIA_WORKER_RESPONSE") {
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.error) {
      const error = new Error(data.error);
      error.name = data.errorName || "Error";
      request.reject(error);
    } else request.resolve(data.result);
    return;
  }
  try {
    const factory = await factoryReady;
    const libav = await factory({
      wasmurl: new URL(
        "../vendor/libav/libav-6.5.7.1-h264-aac-mp3.wasm.wasm",
        import.meta.url,
      ).href,
      print() {},
      printErr() {},
    });
    const signal = new AbortController().signal;
    const onProgress = (progress) => self.postMessage({
      type: "MEDIA_PROGRESS",
      progress: typeof progress === "string" ? { phase: progress } : progress,
    });
    const options = { audioOnly: data.audioOnly, signal, onProgress };
    let result;
    if (data.plan?.route === "hls-packets") {
      result = await mergeHlsPackets(libav, data.plan, data.outputHandle, {
        ...options,
        store,
        throttle: data.throttle,
        parallelDownloads: data.parallelDownloads,
        async request({ signal: requestSignal, ...resource }) {
          // AbortSignal cannot cross the browser's structured-clone boundary.
          const response = await parentRequest("FETCH_RESOURCE", { resource }, { signal: requestSignal });
          rememberFile(response);
          return response;
        },
      });
    } else if (data.plan) {
      result = await mergeManifest(libav, data.plan, data.outputHandle, {
        ...options,
        async fetch(url, init = {}) {
          await parentRequest("AUTHORIZE_FETCH", { url: String(url) }, { signal: init.signal, timeout: 60000 });
          return fetch(url, { ...init, credentials: "include" });
        },
      });
    } else {
      result = await mergeMediaFiles(libav, data.video, data.audio,
        data.outputHandle, data.audioOnly, {
        demuxer: data.demuxer,
        expectedDuration: data.expectedDuration,
        onProgress,
      });
    }
    self.postMessage(
      {
        result,
        extension: data.audioOnly
          ? "m4a"
          : data.demuxer === "webm"
            ? "webm"
            : "mp4",
      },
    );
  } catch (err) {
    self.postMessage({ error: err.message, errorName: err.name });
  }
};
