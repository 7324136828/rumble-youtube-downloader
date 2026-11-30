/** Readable worker essence; source extension/download_worker/main.js:2079-2196,
 * 4949-4997 and 8708-8763. Importing this module starts nothing. HLS, DASH,
 * YouTube, separate audio/video, preview and transcoding require an injected
 * engine; direct copying never pretends to merge streams or decode DRM.
 */
import { DOWNLOAD_CHANNEL, SERVICE_TO_WORKER, WORKER_TO_SERVICE, authorizeDownload } from "./download.js";

const DIRECT_HTTP = "http_audio_video_one_source";
export const ENGINE_STRATEGIES = new Set([
  "m3u8_audio_only", "m3u8_audio_video_one_source", "m3u8_audio_video_two_sources", "m3u8_video_preview",
  "youtube_audio_only", "youtube_audio_video_one_source", "youtube_audio_video_two_sources", "youtube_video_preview",
  "http_audio_video_two_sources_jsfetch", "http_audio_video_one_source_jsfetch",
  "http_strip_audio_jsfetch", "http_video_preview_jsfetch",
  "mpd_audio_only", "mpd_audio_video_one_source", "mpd_video_preview",
]);

export class StrategyNotImplementedError extends Error {
  constructor(strategy) {
    super(`Strategy ${strategy} requires an injected media engine`);
    this.name = "StrategyNotImplementedError";
    this.strategy = strategy;
  }
}

const userAbort = () => ({ user_abort: true, e4XX_5XX_failure: false,
  other_failure: false, percentage_incomplete: false });
const failed = (message) => ({ user_abort: false, e4XX_5XX_failure: false,
  other_failure: true, percentage_incomplete: false, message });

function internalFilename(task) {
  const id = String(task.download_id);
  const extension = String(task.extension);
  if (!/^[A-Za-z0-9_-]+$/.test(id) || !/^[A-Za-z0-9]+$/.test(extension)) {
    throw new Error("Invalid OPFS download ID or extension");
  }
  return `${id}.${extension}`;
}

/** Fetch direct bytes to an OPFS file, then expose the completed file as a blob.
 * Original code uses createSyncAccessHandle; this readable variant uses the
 * standard writable stream API with awaited writes and explicit failure cleanup.
 */
export async function downloadDirectHttp(task, {
  policyGuard, context = {}, signal, fetchImpl = globalThis.fetch,
  getDirectory = () => navigator.storage.getDirectory(), urlAPI = URL,
  onProgress = () => {},
} = {}) {
  await authorizeDownload(policyGuard, task, context);
  if (task.strategy !== DIRECT_HTTP || task.url_audio) throw new StrategyNotImplementedError(task.strategy);
  const url = new URL(task.url);
  if (!/^https?:$/.test(url.protocol)) throw new Error("Direct HTTP strategy requires an HTTP(S) URL");
  const filename = internalFilename(task);
  const directory = await getDirectory();
  let writer;
  let reader;
  let created = false;
  const progress = (bytes, total) => onProgress({ download_id: task.download_id, progress: {
    status: "downloading", fetched_bytes_count: bytes, output_duration_s: 0,
    percent: total > 0 ? { is_known: true, value: Math.min(100, 100 * bytes / total) } : { is_known: false },
  } });
  onProgress({ download_id: task.download_id, progress: { status: "queuing" } });
  try {
    signal?.throwIfAborted();
    const response = await fetchImpl(url.href, { headers: new Headers(task.headers || []), signal,
      ...(task.cache ? { cache: task.cache } : {}) });
    if (!response.ok) {
      return { download_id: task.download_id, aborted_no_partial: true, ending_reason: {
        user_abort: false, e4XX_5XX_failure: true, other_failure: false,
        percentage_incomplete: false, status: response.status,
      } };
    }
    if (!response.body) throw new Error("HTTP response has no readable body");
    const handle = await directory.getFileHandle(filename, { create: true });
    created = true;
    writer = await handle.createWritable();
    reader = response.body.getReader();
    const length = Number(response.headers.get("content-length"));
    const total = Number.isFinite(length) && length > 0 && !response.headers.get("content-encoding") ? length : undefined;
    let bytes = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      signal?.throwIfAborted();
      await writer.write(value);
      bytes += value.byteLength;
      progress(bytes, total);
    }
    signal?.throwIfAborted();
    await writer.close();
    writer = undefined;
    const file = await handle.getFile();
    const mimeType = { mkv: "video/x-matroska", flv: "video/x-flv" }[task.extension];
    const blobUrl = urlAPI.createObjectURL(mimeType ? new Blob([file], { type: mimeType }) : file);
    return { download_id: task.download_id, aborted_no_partial: false,
      ending_reason: "end_of_file", internal_filename: filename, internal_bloburl: blobUrl };
  } catch (error) {
    if (writer) { try { await writer.abort(error); } catch {} }
    if (created) { try { await directory.removeEntry(filename); } catch {} }
    if (signal?.aborted || error.name === "AbortError") {
      return { download_id: task.download_id, aborted_no_partial: true, ending_reason: userAbort() };
    }
    throw error;
  } finally {
    if (reader) { try { await reader.cancel(); } catch {} reader.releaseLock(); }
  }
}

/** Explicit worker startup; engines[strategy](task, {signal,onProgress,...})
 * must return the source-compatible download result, including an OPFS filename
 * and live blob URL when aborted_no_partial is false. policyGuard must integrate
 * the original policy boundaries; absent/denied authorization fails before I/O.
 */
export function startDownloadWorker({
  channel, channelFactory = (name) => new BroadcastChannel(name), policyGuard,
  decodeTask = (task) => task, encodeMessage = (message) => message,
  engines = {}, fetchImpl = globalThis.fetch, getDirectory = () => navigator.storage.getDirectory(),
  urlAPI = URL, context = {}, onError = () => {},
} = {}) {
  const ownsChannel = !channel;
  channel ||= channelFactory(DOWNLOAD_CHANNEL);
  const tasks = new Map();
  const exposedBlobs = new Set();
  let disposed = false;
  const send = (name, data) => {
    if (!disposed) channel.postMessage({ channel: WORKER_TO_SERVICE, msg: encodeMessage({ name, data }) });
  };
  const onProgress = (data) => send("download_progress", data);

  async function runTask(task) {
    if (tasks.has(task.download_id)) throw new Error("Duplicate active download ID");
    const controller = new AbortController();
    tasks.set(task.download_id, controller);
    let result;
    try {
      const options = { signal: controller.signal, onProgress, fetchImpl, getDirectory, urlAPI, context };
      if (task.strategy === DIRECT_HTTP) result = await downloadDirectHttp(task, { ...options, policyGuard });
      else {
        await authorizeDownload(policyGuard, task, context);
        const engine = engines[task.strategy];
        if (!ENGINE_STRATEGIES.has(task.strategy) || typeof engine !== "function") {
          throw new StrategyNotImplementedError(task.strategy);
        }
        result = await engine(task, options);
      }
      if (!result || result.download_id !== task.download_id || typeof result.aborted_no_partial !== "boolean") {
        throw new Error("Media engine returned an invalid download result");
      }
      if (!result.aborted_no_partial && (!result.internal_filename || !result.internal_bloburl)) {
        throw new Error("Media engine must provide its actual output file and blob URL");
      }
      if (disposed) {
        if (result.internal_bloburl) urlAPI.revokeObjectURL(result.internal_bloburl);
        if (result.internal_filename) await (await getDirectory()).removeEntry(result.internal_filename);
        return;
      }
      if (result.internal_bloburl) exposedBlobs.add(result.internal_bloburl);
      send("download_result", result);
    } catch (error) {
      if (result?.internal_bloburl) urlAPI.revokeObjectURL(result.internal_bloburl);
      if (result?.internal_filename) {
        try { await (await getDirectory()).removeEntry(result.internal_filename); } catch {}
      }
      send("download_error", { download_id: task.download_id, error: failed(error.message || String(error)) });
      onError(error, task);
    } finally {
      tasks.delete(task.download_id);
      controller.abort();
      onProgress({ download_id: task.download_id, progress: { status: "finalizing" } });
    }
  }

  const listener = (event) => {
    if (event.data?.channel !== SERVICE_TO_WORKER || disposed) return;
    const message = event.data.msg;
    if (message?.name === "is_ready") send("is_ready_success", null);
    else if (message?.name === "abort_download") tasks.get(message.data.download_id)?.abort();
    else if (message?.name === "revoke_blob_url") {
      const blob = message.data.blob_url;
      if (exposedBlobs.delete(blob)) urlAPI.revokeObjectURL(blob);
    } else if (message?.name === "download") {
      try {
        const task = decodeTask(message.data.download_args);
        if (!task?.download_id) throw new Error("A download_id is required");
        void runTask(task).catch((error) => {
          send("download_error", { download_id: task.download_id, error: failed(error.message) });
          onError(error, task);
        });
      } catch (error) { onError(error); }
    }
  };
  channel.addEventListener("message", listener);
  send("is_ready_success", null);
  return {
    abort(downloadId) { tasks.get(downloadId)?.abort(); },
    dispose() {
      disposed = true;
      for (const controller of tasks.values()) controller.abort();
      for (const blob of exposedBlobs) urlAPI.revokeObjectURL(blob);
      exposedBlobs.clear();
      channel.removeEventListener("message", listener);
      if (ownsChannel) channel.close();
    },
  };
}
