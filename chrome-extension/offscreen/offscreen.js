import { loadStreamFiles } from "../lib/stream-loader.js";
import { sniffMedia } from "../lib/streams.js";
import { createMediaStorage, cleanStaleMediaStorage } from "../lib/media-storage.js";
import { prepareManifest } from "../lib/manifest-plan.js";
import { uploadFileToLibrary } from "../lib/clipfeed.js";

const jobs = new Map();
// Retain failed cleanup work so a later terminal-task reconciliation can retry it.
const jobStores = new Map();
let storageStartup;

function processingError(err) {
  if (err.name === "QuotaExceededError")
    return "Not enough temporary disk space to process this video. Free space and retry.";
  return err.message || "Media processing failed";
}

function reportProgress(job, fields = {}, force = false) {
  Object.assign(job.preparation, fields, { bytesReceived: job.bytes });
  if (job.controller.signal.aborted || jobs.get(job.taskId) !== job) return;
  const publish = () => {
    job.progressTimer = null;
    if (job.controller.signal.aborted || jobs.get(job.taskId) !== job) return;
    job.lastProgressAt = Date.now();
    void chrome.runtime.sendMessage({
      type: "MEDIA_PROGRESS",
      taskId: job.taskId,
      sequence: ++job.progressSequence,
      preparation: { ...job.preparation },
    }).catch(() => {});
  };
  const remaining = 500 - (Date.now() - (job.lastProgressAt || 0));
  if (force || remaining <= 0) {
    clearTimeout(job.progressTimer);
    publish();
  } else if (!job.progressTimer) {
    // Send the last byte count even if the connection subsequently goes idle.
    job.progressTimer = setTimeout(publish, remaining);
  }
}

async function authorizeFetch(url, job) {
  if (job.controller.signal.aborted) throw new Error("Download cancelled");
  if (!["http:", "https:"].includes(new URL(url).protocol))
    throw new Error("Unsupported media URL");
  const authorization = await chrome.runtime.sendMessage({
    type: "MEDIA_FETCH_HEADERS",
    taskId: job.taskId,
    resourceUrl: url,
  });
  if (!authorization?.success)
    throw new Error(
      authorization?.error || "Unable to prepare media request headers",
    );
  if (job.controller.signal.aborted) throw new Error("Download cancelled");
}

function rememberFile(job, file) {
  const fileId = `file-${++job.fileSequence}`;
  job.files.set(fileId, file);
  return { file, fileId };
}

async function removeJobFile(job, file) {
  for (const [id, stored] of job.files)
    if (stored === file) job.files.delete(id);
  return job.store.remove(file);
}

async function workerRequest(data, job) {
  if (job.controller.signal.aborted || jobs.get(job.taskId) !== job)
    throw new Error("Download cancelled");
  const requestedUrl = data.operation === "AUTHORIZE_FETCH" ? data.url : data.resource?.url;
  const allowed = job.plan?.resources?.some((resource) => resource.url === requestedUrl);
  if (data.operation === "AUTHORIZE_FETCH") {
    if (!allowed) throw new Error("The media worker requested an unselected resource");
    await authorizeFetch(data.url, job);
    return {};
  }
  if (data.operation === "FETCH_RESOURCE") {
    if (!allowed) throw new Error("The media worker requested an unselected resource");
    return fetchResource(data.resource, job);
  }
  if (data.operation === "WRITE_BYTES")
    return rememberFile(job, await job.store.writeBytes(data.bytes));
  if (data.operation === "REMOVE_FILE") {
    const file = job.files.get(data.fileId);
    return { removed: file ? await removeJobFile(job, file) : false };
  }
  if (data.operation === "CONCATENATE_FILES") {
    const parts = data.fileIds.map((id) => {
      const file = job.files.get(id);
      if (!file) throw new Error("Temporary media file is no longer available");
      return file;
    });
    const result = await job.store.concatenate(parts);
    for (const part of parts) await removeJobFile(job, part);
    return rememberFile(job, result);
  }
  throw new Error("Unknown media worker request");
}

function retryDelay(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    let timer;
    const finish = (error) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      error ? reject(error) : resolve();
    };
    const abort = () => finish(signal.reason || new Error("Download cancelled"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else timer = setTimeout(() => finish(), milliseconds);
  });
}

async function fetchResource(resource, job) {
  const url = resource.url;
  await authorizeFetch(url, job);
  const headerTimeout = setTimeout(
    () =>
      job.controller.abort(
        new Error("Media download timed out. Please retry."),
      ),
    60000,
  );
  let response;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (job.controller.signal.aborted) throw job.controller.signal.reason;
      try {
        response = await fetch(url, {
          signal: job.controller.signal,
          credentials: "include",
          headers: resource.range
            ? { Range: `bytes=${resource.range.start}-${resource.range.end}` }
            : {},
        });
        if (response.ok || ![408, 429, 500, 502, 503, 504].includes(response.status) || attempt === 2)
          break;
        await response.body?.cancel().catch(() => {});
      } catch (error) {
        if (job.controller.signal.aborted || attempt === 2) throw error;
      }
      await retryDelay(250 * 2 ** attempt, job.controller.signal);
    }
  } finally {
    clearTimeout(headerTimeout);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(
      `Media server returned ${response.status}. Rescan to refresh the download URL.`,
    );
  }
  const length = Number(response.headers.get("content-length")) || 0;
  const encoded =
    response.headers.get("content-encoding") &&
    response.headers.get("content-encoding") !== "identity";
  const queryRange = resource.segment
    ? new URL(url).searchParams.get("r_range")?.match(/^(\d+)-(\d+)$/)
    : null;
  const queryStart = queryRange ? Number(queryRange[1]) : 0;
  const queryLength = queryRange ? Number(queryRange[2]) - queryStart + 1 : null;
  if (queryRange && (!Number.isSafeInteger(queryStart) ||
      !Number.isSafeInteger(queryLength) || queryLength <= 0 ||
      (resource.range && resource.range.end >= queryLength))) {
    await response.body?.cancel();
    throw new Error("Invalid archive media byte range");
  }
  if (resource.range && encoded) {
    await response.body.cancel();
    throw new Error(
      "Compressed media byte ranges cannot be assembled reliably",
    );
  }
  const partial = response.headers
    .get("content-range")
    ?.match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/);
  let localRangeStart = Number(partial?.[1]), localRangeEnd = Number(partial?.[2]);
  if (queryRange && response.status === 206) {
    const wantedStart = resource.range?.start ?? 0;
    const wantedEnd = resource.range?.end ?? queryLength - 1;
    const archiveOffsets = partial && localRangeStart === queryStart + wantedStart && localRangeEnd === queryStart + wantedEnd;
    const segmentOffsets = partial && localRangeStart === wantedStart && localRangeEnd === wantedEnd;
    if (!archiveOffsets && !segmentOffsets) {
      await response.body.cancel();
      throw new Error("The media server returned a different archive byte range than requested");
    }
    if (archiveOffsets) {
      localRangeStart -= queryStart;
      localRangeEnd -= queryStart;
    }
  }
  if (
    response.status === 206 &&
    !queryRange &&
    !resource.range &&
    (!partial ||
      Number(partial[1]) !== 0 ||
      Number(partial[2]) + 1 !== Number(partial[3]))
  ) {
    await response.body.cancel();
    throw new Error(
      "The URL only returned part of the video. Rescan for a complete stream.",
    );
  }
  if (
    resource.range &&
    response.status === 206 &&
    (!partial ||
      localRangeStart !== resource.range.start ||
      localRangeEnd !== resource.range.end)
  ) {
    await response.body.cancel();
    throw new Error(
      "The media server returned a different byte range than requested",
    );
  }
  if (!response.body) throw new Error("Media server returned an empty response");
  const { handle, writable } = await job.store.createFile();
  const reader = response.body.getReader();
  const prefix = new Uint8Array(512 * 1024);
  let prefixSize = 0;
  let received = 0;
  let manifestResponse = Boolean(resource.playlist);
  let idleTimer;
  const resetTimeout = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () =>
        job.controller.abort(
          new Error("Media download timed out. Please retry."),
        ),
      60000,
    );
  };
  try {
    try {
      while (true) {
        resetTimeout();
        const { value, done } = await reader.read();
        if (done) break;
        const start = received;
        received += value.byteLength;
        job.bytes += value.byteLength;
        // A server may ignore Range. Keep only the requested bytes on disk,
        // while still checking the length of its complete response.
        const kept = resource.range && response.status === 200
          ? value.subarray(
              Math.max(0, resource.range.start - start),
              Math.max(0, Math.min(value.length, resource.range.end + 1 - start)),
            )
          : value;
        if (prefixSize < prefix.length) {
          const count = Math.min(kept.length, prefix.length - prefixSize);
          prefix.set(kept.subarray(0, count), prefixSize);
          prefixSize += count;
        }
        manifestResponse ||= ["hls", "dash"].includes(sniffMedia(prefix.subarray(0, prefixSize)));
        if (manifestResponse && received > 4 * 1024 * 1024)
          throw new Error("The playlist is too large to process");
        if (kept.length) await writable.write(kept);
        if (
          job.singleDirect && !encoded && length > 0 &&
          !resource.playlist && !resource.segment && !resource.key
        ) {
          const kind = sniffMedia(prefix.subarray(0, prefixSize));
          if (["mp4", "webm", "ts", "audio"].includes(kind))
            job.preparation.bytesTotal = length;
          else if (["hls", "dash", "error"].includes(kind))
            job.singleDirect = false;
        }
        reportProgress(job);
      }
    } finally {
      clearTimeout(idleTimer);
      await reader.cancel().catch(() => {});
    }
    if (!encoded && length && received !== length)
      throw new Error("The media response was truncated");
    if (
      !encoded &&
      response.status === 206 &&
      partial &&
      received !== Number(partial[2]) - Number(partial[1]) + 1
    )
      throw new Error("The media response byte range was truncated");
    if (
      resource.range &&
      response.status === 206 &&
      received !== resource.range.end - resource.range.start + 1
    )
      throw new Error("The media byte range was truncated");
    if (
      queryRange &&
      !encoded &&
      received !== (resource.range && response.status === 206
        ? resource.range.end - resource.range.start + 1
        : queryLength)
    )
      throw new Error("The archive media segment was truncated");
    if (resource.range && response.status === 200 && received <= resource.range.end)
      throw new Error(
        "The server did not provide the requested media byte range",
      );
    if (job.controller.signal.aborted) throw job.controller.signal.reason;
    await writable.close();
    return {
      bytes: prefix.subarray(0, prefixSize),
      ...rememberFile(job, await job.store.getFile(handle)),
      url: response.url || url,
    };
  } catch (err) {
    await writable.abort().catch(() => {});
    throw err;
  }
}

async function processJob(message, job) {
  try {
    storageStartup ||= cleanStaleMediaStorage().catch((err) =>
      console.debug("Temporary media cleanup:", err),
    );
    await storageStartup;
    job.store = await createMediaStorage(job.taskId, { signal: job.controller.signal });
    jobStores.set(job.taskId, job.store);
    if (job.controller.signal.aborted || jobs.get(job.taskId) !== job) {
      await cleanup(job.taskId);
      throw new Error("Download cancelled");
    }
    let source = message.source || {
      kind: "direct",
      url: message.url,
      audioUrl: message.urlAudio,
    };
    if (message.audioOnly && source.kind === "direct" && source.audioUrl)
      source = { kind: "direct", url: source.audioUrl };
    job.singleDirect = source.kind === "direct" && !source.audioUrl;
    reportProgress(job, {}, true);
    const initial = await fetchResource({ url: source.url, playlist: source.kind !== "direct" }, job);
    let initialUsed = false;
    const request = (resource) => {
      if (!initialUsed && resource.url === source.url && !resource.range) {
        initialUsed = true;
        return Promise.resolve(initial);
      }
      return fetchResource(resource, job);
    };
    const kind = sniffMedia(initial.bytes);
    let media;
    if (["hls", "dash"].includes(kind)) {
      job.singleDirect = false;
      job.plan = await prepareManifest(source, request, { audioOnly: message.audioOnly });
      job.baseBytes = job.bytes;
      reportProgress(job, {
        resourcesCompleted: 0,
        resourcesTotal: job.plan.video.segments.length + (job.plan.audio?.segments.length || 0),
      }, true);
    } else {
      media = await loadStreamFiles(source, request, {
        audioOnly: message.audioOnly,
        store: {
          ...job.store,
          remove: (file) => removeJobFile(job, file),
          async concatenate(parts, name) {
            reportProgress(job, { phase: "assembling" }, true);
            const result = await job.store.concatenate(parts, name);
            reportProgress(job, { phase: "fetching" }, true);
            return result;
          },
        },
        onProgress: (counts) => reportProgress(job, counts),
      });
    }
    const { video, audio } = media || {};
    if (job.controller.signal.aborted) throw new Error("Download cancelled");
    const { handle: outputHandle, writable } = await job.store.createFile("output");
    await writable.close();
    reportProgress(job, { phase: "processing" }, true);
    const worker = (job.worker = new Worker("merge-worker.js", {
      type: "module",
    }));
    let abortWorker;
    const output = await new Promise((resolve, reject) => {
      job.reject = reject;
      abortWorker = () => reject(job.controller.signal.reason || new Error("Download cancelled"));
      job.controller.signal.addEventListener("abort", abortWorker, { once: true });
      if (job.controller.signal.aborted) { abortWorker(); return; }
      worker.onmessage = ({ data }) => {
        if (data.type === "MEDIA_WORKER_REQUEST") {
          void workerRequest(data, job).then(
            (result) => {
              if (!job.controller.signal.aborted)
                worker.postMessage({ type: "MEDIA_WORKER_RESPONSE", id: data.id, result });
            },
            (err) => {
              if (!job.controller.signal.aborted)
                worker.postMessage({ type: "MEDIA_WORKER_RESPONSE", id: data.id, error: err.message, errorName: err.name });
            },
          );
          return;
        }
        if (data.type === "MEDIA_PROGRESS") {
          const progress = data.progress || { phase: data.phase };
          if (["fetching", "assembling", "processing", "validating"].includes(progress.phase)) {
            if (job.plan?.route === "manifest-ffmpeg" && Number.isFinite(progress.bytesReceived))
              job.bytes = job.baseBytes + progress.bytesReceived;
            reportProgress(job, progress, progress.phase !== job.preparation.phase);
          }
          return;
        }
        if (data.error) {
          const error = new Error(data.error);
          error.name = data.errorName || "Error";
          reject(error);
        } else resolve(data);
      };
      worker.onerror = () => reject(new Error("Media processing failed"));
      worker.postMessage(
        {
          video,
          audio,
          plan: job.plan,
          throttle: message.throttle,
          parallelDownloads: message.parallelDownloads,
          audioOnly: message.audioOnly,
          demuxer: job.plan?.demuxer || media?.demuxer,
          expectedDuration: job.plan?.duration ?? media?.duration,
          outputHandle,
        },
      );
    }).finally(() => {
      job.controller.signal.removeEventListener("abort", abortWorker);
      job.reject = null;
    });
    worker.terminate();
    job.worker = null;
    clearTimeout(job.progressTimer);
    // Only the final output needs to remain while Chrome saves it.
    if (video) await removeJobFile(job, video);
    if (audio) await removeJobFile(job, audio);
    for (const file of [...job.files.values()]) await removeJobFile(job, file);
    if (job.controller.signal.aborted || jobs.get(job.taskId) !== job)
      throw new Error("Download cancelled");
    if (message.destination === "clipfeed") {
      await uploadToClipFeed(message, job, output);
      return;
    }
    job.blobUrl = URL.createObjectURL(
      output.result.slice(
        0, output.result.size,
        message.audioOnly
          ? "audio/mp4"
          : output.extension === "webm"
            ? "video/webm"
            : "video/mp4",
      ),
    );
    const response = await chrome.runtime.sendMessage({
      type: "MEDIA_PREPARED",
      taskId: message.taskId,
      url: job.blobUrl,
      extension: output.extension,
    });
    if (!response?.success)
      throw new Error(response?.error || "Unable to save processed media");
  } catch (err) {
    await cleanup(message.taskId).catch((error) => console.debug("Temporary media cleanup:", error));
    await chrome.runtime
      .sendMessage({
        type: "MEDIA_FAILED",
        taskId: message.taskId,
        error: processingError(err),
      })
      .catch(() => {});
  }
}

function outputType(message, output) {
  return message.audioOnly
    ? "audio/mp4"
    : output.extension === "webm"
      ? "video/webm"
      : "video/mp4";
}

// Send the finished OPFS file to the ClipFeed library instead of Chrome's
// downloads, reporting upload progress through the same task channel.
async function uploadToClipFeed(message, job, output) {
  const upload = message.upload || {};
  const extension = ["mp4", "m4a", "webm"].includes(output.extension)
    ? output.extension
    : message.audioOnly ? "m4a" : "mp4";
  const file = output.result.slice(0, output.result.size, outputType(message, output));
  job.bytes = 0;
  reportProgress(job, { phase: "uploading", bytesTotal: file.size }, true);
  const video = await uploadFileToLibrary(
    file,
    {
      filename: `${upload.title || "Video"}.${extension}`,
      title: upload.title || null,
      sourceUrl: upload.sourceUrl || null,
      maxBytes: upload.maxBytes ?? null,
      signal: job.controller.signal,
      onProgress: ({ loaded }) => {
        job.bytes = Math.min(file.size, Math.max(0, Number(loaded) || 0));
        reportProgress(job, { phase: "uploading", bytesTotal: file.size });
      },
    },
    { backendUrl: upload.backendUrl },
  );
  clearTimeout(job.progressTimer);
  if (job.controller.signal.aborted || jobs.get(job.taskId) !== job)
    throw new Error("Download cancelled");
  const uploaded = Array.isArray(video) ? video[0] : video;
  const response = await chrome.runtime.sendMessage({
    type: "MEDIA_UPLOADED",
    taskId: message.taskId,
    video: {
      id: typeof uploaded?.id === "string" ? uploaded.id : null,
      title: typeof uploaded?.title === "string" ? uploaded.title : null,
      status: typeof uploaded?.status === "string" ? uploaded.status : null,
    },
  });
  if (!response?.success)
    throw new Error(response?.error || "ClipFeed accepted the upload, but the task could not be updated");
  // The library owns the file now; release the temporary copy.
  await cleanup(message.taskId).catch((error) => console.debug("Temporary media cleanup:", error));
}

async function cleanup(taskId) {
  const job = jobs.get(taskId);
  if (job) {
    job.controller.abort();
    clearTimeout(job.progressTimer);
    job.worker?.terminate();
    job.reject?.(new Error("Download cancelled"));
    if (job.blobUrl) URL.revokeObjectURL(job.blobUrl);
    jobs.delete(taskId);
  }
  const store = jobStores.get(taskId);
  if (store) {
    await store.cleanup();
    jobStores.delete(taskId);
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.target !== "offscreen") return;
  if (message.type === "PROCESS_MEDIA") {
    if (jobs.has(message.taskId)) {
      reply({ success: true });
      return;
    }
    if ([...jobs.values()].some((job) => !job.blobUrl)) {
      reply({
        success: false,
        error: "Another video is being processed. Wait for it to finish.",
      });
      return;
    }
    const job = {
      controller: new AbortController(),
      bytes: 0,
      taskId: message.taskId,
      progressSequence: 0,
      files: new Map(),
      fileSequence: 0,
      preparation: {
        phase: "fetching",
        bytesReceived: 0,
        bytesTotal: null,
        resourcesCompleted: 0,
        resourcesTotal: null,
      },
    };
    jobs.set(message.taskId, job);
    void processJob(message, job);
    reply({ success: true });
  } else if (message.type === "CLEANUP_MEDIA") {
    void cleanup(message.taskId).then(
      () => reply({ success: true }),
      (err) => reply({ success: false, error: processingError(err) }),
    );
    return true;
  } else if (message.type === "MEDIA_JOB_STATUS") {
    reply({ success: true, exists: jobs.has(message.taskId) });
  }
});
