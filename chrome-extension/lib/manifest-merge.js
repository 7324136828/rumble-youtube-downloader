import {
  inspectMedia,
  mountMediaReader,
  unmountMediaReader,
  openMediaOutput,
} from "./media-merge.js";
import { mediaUrl, sniffMedia } from "./streams.js";

const READ_LIMIT = 512 * 1024;
const PLAYLIST_LIMIT = 4 * 1024 * 1024;
const HOOKS = [
  "FetchWithRetry", "DoAbortableSleep", "FindPngSliceIndex", "MutateUrl",
  "MAX_FETCH_ATTEMPTS", "MAX_READ_ATTEMPTS",
];
let activeMerge = false;

function aborted(signal) {
  if (signal?.aborted)
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("Media preparation was cancelled", "AbortError");
}

function sleep(milliseconds, signal) {
  return new Promise((resolve) => {
    let timer;
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve(signal?.aborted ? { aborted: true } : { timed_out: true });
    };
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted) finish();
    else timer = setTimeout(finish, milliseconds);
  });
}

function requestRange(headers) {
  const value = new Headers(headers).get("range");
  if (!value) return null;
  const match = value.match(/^bytes=(\d+)-(\d*)$/);
  if (!match) throw new Error("Invalid media byte range");
  const start = Number(match[1]), end = match[2] ? Number(match[2]) : null;
  if (!Number.isSafeInteger(start) || start < 0 ||
      (end !== null && (!Number.isSafeInteger(end) || end < start)))
    throw new Error("Invalid media byte range");
  return { start, end };
}

function pngEnd(bytes) {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  const ending = [73, 69, 78, 68, 174, 66, 96, 130];
  if (!signature.every((value, index) => bytes[index] === value)) return -1;
  for (let offset = signature.length; offset <= bytes.length - ending.length; offset++) {
    if (ending.every((value, index) => bytes[offset + index] === value))
      return offset + ending.length;
  }
  return -1;
}

/** Build the reference worker's codec-copy FFmpeg command for selected tracks. */
export function manifestArguments(plan, output, audioOnly = false) {
  if (!["hls", "dash"].includes(plan.kind))
    throw new Error("Unsupported manifest type");
  const args = ["-nostdin", "-y", "-analyzeduration", "10M"];
  if (plan.kind === "dash") {
    args.push("-f", "dash");
    if (Number.isInteger(plan.videoIndex))
      args.push("-mpd_video_idx", String(plan.videoIndex));
    if (Number.isInteger(plan.audioIndex))
      args.push("-mpd_audio_idx", String(plan.audioIndex));
    args.push("-i", `jsfetch:${mediaUrl(plan.url).href}`);
    if (audioOnly) args.push("-map", "0:a:0", "-vn");
    else args.push("-map", "0:v:0", "-map", plan.audio ? "0:a:0" : "0:a:0?");
  } else {
    const videoUrl = plan.video?.url || plan.url;
    const audioUrl = plan.audio?.url;
    const inputUrl = audioOnly && audioUrl ? audioUrl : videoUrl;
    args.push("-f", "hls", "-i", `jsfetch:${mediaUrl(inputUrl).href}`);
    if (!audioOnly && audioUrl && audioUrl !== videoUrl)
      args.push("-f", "hls", "-i", `jsfetch:${mediaUrl(audioUrl).href}`);
    if (audioOnly) args.push("-map", "0:a:0", "-vn");
    else args.push("-map", "0:v:0", "-map",
      audioUrl && audioUrl !== videoUrl ? "1:a:0" : "0:a:0?");
  }
  const format = /\.webm$/.test(output) ? "webm" : "mp4";
  args.push("-c:v", "copy", "-c:a", "copy", "-avoid_negative_ts", "make_zero",
    "-f", format, output);
  return args;
}

/**
 * FFmpeg reads finite HLS/DASH through its bundled jsfetch protocol. Its hooks
 * live only for this job; media requests retain the caller's approved headers
 * and cookies. Input reads and output writes never buffer a complete video.
 */
export async function mergeManifest(libav, plan, outputHandle, {
  fetch: approvedFetch = globalThis.fetch,
  audioOnly = false,
  onProgress,
  signal,
  timeout = 60000,
} = {}) {
  aborted(signal);
  if (activeMerge) throw new Error("A manifest merge is already running in this worker");
  const descriptors = new Map();
  for (const descriptor of plan.resources || []) {
    const url = mediaUrl(typeof descriptor === "string" ? descriptor : descriptor.url).href;
    const entries = descriptors.get(url) || [];
    entries.push(typeof descriptor === "string" ? { url } : descriptor);
    descriptors.set(url, entries);
  }
  if (!descriptors.has(mediaUrl(plan.url).href))
    throw new Error("The manifest has not been approved for processing");
  const extension = audioOnly ? "m4a" : plan.demuxer === "webm" ? "webm" : "mp4";
  const output = `output.${extension}`;
  const args = manifestArguments(plan, output, audioOnly);
  const previous = new Map(HOOKS.map((name) => [name,
    Object.getOwnPropertyDescriptor(globalThis, name)]));
  const readers = new Set();
  const controllers = new Set();
  const completed = new Set();
  let failure, writer, mounted = false, progressTimer, busy = false, processing = false;
  let bytesReceived = 0, processedDuration = 0;
  const resourcesTotal = (plan.resources || []).filter((r) =>
    r.segment || r.type === "segment" || r.type === "init").length;
  const report = (phase = "processing") => onProgress?.({
    phase, bytesReceived, resourcesCompleted: completed.size,
    resourcesTotal: resourcesTotal || null, processedDuration,
  });
  const fail = (error) => {
    failure ||= error instanceof Error ? error : new Error(String(error));
    libav.abortController?.abort(failure);
    try { Promise.resolve(libav.ffmpeg_interrupt?.()).catch(() => {}); } catch {}
    return failure;
  };
  const checkUrl = (value) => {
    const url = mediaUrl(value).href;
    if (!descriptors.has(url))
      throw fail(new Error("The playlist requested an unapproved media resource. Rescan and retry."));
    return url;
  };
  const interrupt = () => {
    libav.abortController?.abort(signal?.reason);
    for (const controller of controllers) controller.abort(signal?.reason);
    for (const reader of readers) reader.cancel().catch(() => {});
    try { Promise.resolve(libav.ffmpeg_interrupt?.()).catch(() => {}); } catch {}
  };

  const wrapResponse = (response, url, range, controller, cached = false) => {
    if (!response.body) throw fail(new Error("Media server returned an empty response"));
    const entries = descriptors.get(url) || [];
    if (entries.every((entry) => entry.range) &&
        (!range || range.end === null || !entries.some((entry) =>
          entry.range.start <= range.start && entry.range.end >= range.end)))
      throw fail(new Error("The playlist requested an unapproved media byte range"));
    const descriptor = entries.find((entry) =>
      !entry.range || (range && entry.range.start <= range.start &&
        (range.end === null || entry.range.end >= range.end))) || entries[0];
    // Encrypted segments carry a key object; only key resources are 16 bytes.
    const isKeyResource = descriptor.key === true || descriptor.type === "key";
    const queryRange = descriptor.segment
      ? new URL(url).searchParams.get("r_range")?.match(/^(\d+)-(\d+)$/) : null;
    const queryStart = queryRange ? Number(queryRange[1]) : 0;
    const queryLength = queryRange ? Number(queryRange[2]) - queryStart + 1 : null;
    if (queryRange && (!Number.isSafeInteger(queryStart) || queryStart < 0 ||
        !Number.isSafeInteger(queryLength) || queryLength < 1))
      throw fail(new Error("Invalid archive media byte range"));
    const headers = new Headers(response.headers);
    const encoded = headers.get("content-encoding") && headers.get("content-encoding") !== "identity";
    const rawLength = headers.get("content-length");
    const length = rawLength === null ? null : Number(rawLength);
    if (length !== null && (!Number.isSafeInteger(length) || length < 0))
      throw fail(new Error("The media server returned an invalid content length"));
    const contentRange = headers.get("content-range");
    const partial = contentRange?.match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/);
    if (range && encoded)
      throw fail(new Error("Compressed media byte ranges cannot be assembled reliably"));
    if (response.status === 206) {
      const start = partial ? Number(partial[1]) : NaN;
      const end = partial ? Number(partial[2]) : NaN;
      // Archive URLs describe a finite subresource using r_range. Some servers
      // report Content-Range against the original archive; expose segment-local
      // offsets to jsfetch while checking the original response boundaries.
      const archiveOffset = queryRange && start === queryStart + (range?.start || 0) ? queryStart : 0;
      const localStart = start - archiveOffset, localEnd = end - archiveOffset;
      if (!partial || end < start || localStart !== (range?.start || 0) ||
          (range?.end !== null && range?.end !== undefined && localEnd !== range.end) ||
          (queryRange && localEnd >= queryLength) ||
          (!range && !queryRange && partial[3] !== "*" && end + 1 !== Number(partial[3])))
        throw fail(new Error("The media server returned a different byte range than requested"));
      if (queryRange)
        headers.set("content-range", `bytes ${localStart}-${localEnd}/${queryLength}`);
    } else if (range && (range.start !== 0 || range.end !== null)) {
      throw fail(new Error("The media server did not honor the requested byte range"));
    }
    const reader = response.body.getReader();
    readers.add(reader);
    let received = 0, remainder, cancelled = false;
    const finish = () => { readers.delete(reader); controllers.delete(controller); };
    return {
      ok: true, status: response.status, headers, url: response.url || url,
      body: { getReader() { return {
        async read() {
          aborted(signal);
          if (remainder?.length) {
            const value = remainder.subarray(0, READ_LIMIT);
            remainder = remainder.subarray(value.length);
            return { done: false, value };
          }
          let timer, abortListener;
          try {
            const pending = reader.read();
            const stopped = new Promise((_, reject) => {
              timer = setTimeout(() => {
                const error = fail(new Error("Media download timed out. Please retry."));
                controller.abort(error);
                reader.cancel().catch(() => {});
                reject(error);
              }, timeout);
              abortListener = () => reject(signal.reason instanceof Error ? signal.reason :
                new DOMException("Media preparation was cancelled", "AbortError"));
              signal?.addEventListener("abort", abortListener, { once: true });
            });
            const result = await Promise.race([pending, stopped]);
            if (result.done) {
              finish();
              if (!cancelled && ((!encoded && length !== null && received !== length) ||
                  (!encoded && partial && received !== Number(partial[2]) - Number(partial[1]) + 1) ||
                  (!encoded && queryRange && received !==
                    ((range?.end ?? queryLength - 1) - (range?.start || 0) + 1))))
                throw fail(new Error("The media response was truncated. Nothing was saved."));
              if (isKeyResource && received !== 16)
                throw fail(new Error("The HLS encryption key has an invalid size"));
              if (descriptor.segment || descriptor.type === "segment" || descriptor.type === "init") {
                completed.add(`${url}:${range?.start ?? ""}-${range?.end ?? ""}`);
                report();
              }
              return result;
            }
            received += result.value.byteLength;
            // Preflight already counted snapshot bytes received from the server.
            if (!cached) bytesReceived += result.value.byteLength;
            if ((descriptor.playlist || descriptor.type === "manifest") && received > PLAYLIST_LIMIT)
              throw fail(new Error("Playlist exceeds the supported size"));
            if (received === result.value.byteLength && !isKeyResource && !descriptor.key &&
                sniffMedia(result.value.subarray(0, 4096)) === "error")
              throw fail(new Error("The media URL returned an error page instead of media. Nothing was saved."));
            report();
            const value = result.value.subarray(0, READ_LIMIT);
            remainder = result.value.subarray(value.length);
            return { done: false, value };
          } catch (error) {
            if (!cancelled && !signal?.aborted) fail(error);
            throw error;
          } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", abortListener);
          }
        },
        async cancel() {
          cancelled = true;
          remainder = null;
          finish();
          controller.abort();
          await reader.cancel().catch(() => {});
        },
      }; } },
    };
  };

  const fetchWithRetry = async (value, headers, attempts, fetchTimeout, retryDelay, bypassCache, engineSignal) => {
    let url, range;
    try { url = checkUrl(value); range = requestRange(headers); }
    catch (error) { return fail(error); }
    const entries = descriptors.get(url);
    const snapshot = entries.find((entry) => entry.playlist && typeof entry.text === "string");
    let last;
    for (let attempt = 0; attempt < Math.min(attempts, 3); attempt++) {
      const controller = new AbortController();
      controllers.add(controller);
      const requestSignal = AbortSignal.any([controller.signal, engineSignal,
        ...(signal ? [signal] : [])]);
      const timer = setTimeout(() => controller.abort(new Error("Media request timed out")),
        Math.min(fetchTimeout || timeout, timeout));
      let response;
      try {
        aborted(requestSignal);
        response = snapshot
          ? new Response(snapshot.text, { headers: {
            "content-length": String(new TextEncoder().encode(snapshot.text).byteLength),
          } })
          : await approvedFetch(url, {
            headers, cache: bypassCache ? "reload" : "default",
            credentials: "include", signal: requestSignal,
          });
        if (response.ok) return wrapResponse(response, url, range, controller, Boolean(snapshot));
        await response.body?.cancel().catch(() => {});
        last = new Error(`Media server returned ${response.status}. Rescan to refresh the download URL.`);
        if ([401, 403, 404, 416].includes(response.status)) break;
      } catch (error) {
        if (response?.body && !response.body.locked)
          await response.body.cancel().catch(() => {});
        controller.abort(error);
        if (signal?.aborted || engineSignal.aborted) return { aborted: true };
        last = error;
        if (failure) break;
      } finally {
        clearTimeout(timer);
        if (!readers.size) controllers.delete(controller);
      }
      if (attempt + 1 < Math.min(attempts, 3)) {
        const retrySignal = AbortSignal.any([engineSignal, ...(signal ? [signal] : [])]);
        const result = await sleep(Math.min(1000, retryDelay * 2 ** attempt), retrySignal);
        if (result.aborted) return { aborted: true };
      }
    }
    // jsfetch first probes range support with one attempt. It retries that
    // request without Range when the probe fails; keep this failure recoverable.
    if (attempts === 1 && !failure) return last || new Error("Unable to fetch media");
    return fail(last || new Error("Unable to fetch media"));
  };

  activeMerge = true;
  try {
    Object.assign(globalThis, {
      FetchWithRetry: fetchWithRetry,
      DoAbortableSleep: sleep,
      FindPngSliceIndex: pngEnd,
      // Asyncify's URL callback cannot reject safely. Enforce the allowlist in
      // FetchWithRetry, which returns a protocol error and interrupts FFmpeg.
      MutateUrl: (url) => url,
      MAX_FETCH_ATTEMPTS: 3,
      MAX_READ_ATTEMPTS: 3,
    });
    signal?.addEventListener("abort", interrupt, { once: true });
    // Our reader fails the whole job first; the bundled retry loop can otherwise
    // repeatedly restart a segment whose first bytes arrive before a stall.
    await libav.jsfetch_set_read_timeout?.(timeout + 1000);
    await libav.jsfetch_set_fetch_timeout?.(timeout);
    await libav.jsfetch_set_initial_retry_delay?.(250);
    await libav.jsfetch_set_bypass_cache?.(false);
    await libav.jsfetch_set_is_http?.(false);
    writer = await openMediaOutput(libav, output, outputHandle);
    report();
    progressTimer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        processedDuration = Number(await libav.ffmpeg_get_out_time_ms?.()) / 1000 || 0;
        if (processing) report();
      } catch {} finally { busy = false; }
    }, 500);
    processing = true;
    const code = await libav.ffmpeg(...args);
    processing = false;
    clearInterval(progressTimer);
    aborted(signal);
    if (failure) throw failure;
    if (code !== 0) throw new Error(`Unable to merge media (code ${code})`);
    await writer.close();
    writer = null;
    const result = await outputHandle.getFile();
    if (!result.size) throw new Error("The assembled media is empty. Nothing was saved.");
    await mountMediaReader(libav, output, result);
    mounted = true;
    report("validating");
    await inspectMedia(libav, output, {
      audioOnly, expectedDuration: plan.duration, expectAudio: Boolean(plan.audio),
    });
    aborted(signal);
    return result;
  } finally {
    processing = false;
    clearInterval(progressTimer);
    signal?.removeEventListener("abort", interrupt);
    for (const controller of controllers) controller.abort();
    await Promise.allSettled([...readers].map((reader) => reader.cancel()));
    try { await writer?.close(); } catch {}
    if (mounted) { try { await unmountMediaReader(libav, output); } catch {} }
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
    activeMerge = false;
  }
}
