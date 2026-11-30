import { sniffMedia } from "./streams.js";

const MEDIA_READ_LIMIT = 512 * 1024;

function validateMediaInput(bytes, size = bytes.length) {
  const kind = sniffMedia(bytes);
  if (["hls", "dash", "error", "unknown"].includes(kind))
    throw new Error("Input is not a complete supported media stream");
  if (kind === "mp4") {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (
      let offset = 4;
      offset < Math.min(bytes.length - 10, MEDIA_READ_LIMIT);
      offset++
    ) {
      if (
        bytes[offset] === 101 &&
        bytes[offset + 1] === 110 &&
        bytes[offset + 2] === 99 &&
        [97, 118].includes(bytes[offset + 3])
      ) {
        const boxSize = view.getUint32(offset - 4);
        if (
          boxSize >= 16 &&
          boxSize <= size - offset + 4 &&
          bytes
            .subarray(offset + 4, offset + 10)
            .every((value) => value === 0)
        )
          throw new Error(
            "Encrypted media tracks cannot be saved as a playable file",
          );
      }
    }
  }
  return kind;
}

// LibAV keeps the current block and one block of read-ahead. Bounding slices
// also bounds those caches when FFmpeg probes or seeks inside a large file.
function boundedReader(file) {
  return {
    size: file.size,
    slice(start, end) {
      return file.slice(start, Math.min(end, start + MEDIA_READ_LIMIT));
    },
  };
}

/** Mount a disk snapshot while limiting LibAV's read-ahead allocation. */
export async function mountMediaReader(libav, name, file) {
  await libav.mkreadaheadfile(name, boundedReader(file));
}

export async function unmountMediaReader(libav, name) {
  try {
    await libav.unlinkreadaheadfile(name);
  } finally {
    if (libav.blockReadBuffers) delete libav.blockReadBuffers[name];
  }
}

/** Give the muxer a seekable disk writer with synchronous backpressure. */
export async function openMediaOutput(libav, name, outputHandle) {
  let handle;
  try {
    handle = await outputHandle.createSyncAccessHandle();
  } catch (error) {
    if (error?.name === "QuotaExceededError") throw error;
    throw new Error(
      "Synchronous temporary file access is unavailable. Update Chrome and retry.",
      { cause: error },
    );
  }
  let closed = false;
  let mounted = false;
  const closeHandle = () => {
    if (closed) return;
    closed = true;
    handle.close();
  };
  try {
    handle.truncate(0);
    await libav.mkfsfhfile(name, {
      async createSyncAccessHandle() {
        return {
          write(data, options) {
            const written = handle.write(data, options);
            if (written !== data.byteLength)
              throw new Error(
                "Unable to write temporary media completely. Check available disk space.",
              );
            return written;
          },
          close: closeHandle,
        };
      },
      createWritable() {
        throw new Error("Synchronous temporary file access is required");
      },
    });
    mounted = true;
  } catch (error) {
    closeHandle();
    throw error;
  }
  return {
    async close() {
      try {
        if (mounted) {
          mounted = false;
          await libav.unlinkfsfhfile(name);
        }
      } finally {
        closeHandle();
      }
    },
  };
}

export async function inspectMedia(
  libav,
  name,
  { audioOnly = false, expectedDuration = null, expectAudio = false } = {},
) {
  const [ctx, streams] = await libav.ff_init_demuxer_file(name);
  const packet = await libav.av_packet_alloc();
  try {
    const types = streams.map((s) => s.codec_type);
    if (expectAudio && !types.includes(1))
      throw new Error("The assembled media is missing its audio track");
    if (!types.includes(audioOnly ? 1 : 0))
      throw new Error(
        audioOnly ? "No audio track was found" : "No video track was found",
      );
    const [, packets] = await libav.ff_read_frame_multi(ctx, packet, {
      limit: 1024 * 1024,
    });
    const wanted = streams.filter((s) => s.codec_type === (audioOnly ? 1 : 0));
    if (!wanted.some((s) => packets[s.index]?.length))
      throw new Error("The media contains no playable packets");
    if (expectAudio && !streams.some((s) => s.codec_type === 1 && packets[s.index]?.length))
      throw new Error("The assembled audio contains no playable packets");
    const duration = Math.max(...wanted.map((s) => Number(s.duration) || 0));
    if (
      Number.isFinite(expectedDuration) &&
      expectedDuration > 0 &&
      (!duration ||
        duration < expectedDuration - Math.max(0.25, expectedDuration * 0.001))
    ) {
      throw new Error(
        "The assembled media is shorter than the playlist. The download is incomplete; nothing was saved.",
      );
    }
    if (
      !audioOnly &&
      types.includes(1) &&
      Number.isFinite(expectedDuration) &&
      expectedDuration > 0
    ) {
      const audioDuration = Math.max(
        ...streams
          .filter((s) => s.codec_type === 1)
          .map((s) => Number(s.duration) || 0),
      );
      if (
        !audioDuration ||
        audioDuration <
          expectedDuration - Math.max(0.25, expectedDuration * 0.001)
      )
        throw new Error(
          "The assembled audio is shorter than the playlist. The download is incomplete; nothing was saved.",
        );
    }
    return {
      hasVideo: types.includes(0),
      hasAudio: types.includes(1),
      duration,
    };
  } finally {
    await libav.av_packet_free_js(packet);
    await libav.avformat_close_input_js(ctx);
  }
}

/** Remux with the original project's bundled LibAV engine and validate actual media packets. */
export async function mergeMedia(
  libav,
  video,
  audio,
  audioOnly = false,
  options = {},
) {
  for (const bytes of [video, audio].filter(Boolean)) validateMediaInput(bytes);
  // The worker owns these inputs; let LibAV reuse them without another full copy.
  await libav.writeFile("video.mp4", video, { canOwn: true });
  if (audio) await libav.writeFile("audio.m4a", audio, { canOwn: true });
  const inputInfo = await inspectMedia(
    libav,
    audioOnly && audio ? "audio.m4a" : "video.mp4",
    { audioOnly },
  );
  const extension = audioOnly
    ? "m4a"
    : options.demuxer === "webm"
      ? "webm"
      : "mp4";
  const output = `output.${extension}`;
  const args = ["-nostdin", "-y", "-i", "video.mp4"];
  if (audio) args.push("-i", "audio.m4a");
  if (audioOnly) args.push("-map", audio ? "1:a:0" : "0:a:0", "-vn");
  else args.push("-map", "0:v:0", "-map", audio ? "1:a:0" : "0:a:0?");
  args.push(
    "-c",
    "copy",
    "-f",
    extension === "m4a" ? "mp4" : extension,
    output,
  );
  options.onProgress?.("processing");
  const code = await libav.ffmpeg(...args);
  if (code !== 0) throw new Error(`Unable to merge media (code ${code})`);
  const expectedDuration =
    options.expectedDuration ||
    (sniffMedia(video) === "mp4" ? inputInfo.duration : null);
  options.onProgress?.("validating");
  await inspectMedia(libav, output, { audioOnly, expectedDuration });
  return libav.readFile(output);
}

/** Remux disk-backed Files without loading a complete input or output into RAM. */
export async function mergeMediaFiles(
  libav,
  videoFile,
  audioFile,
  outputHandle,
  audioOnly = false,
  options = {},
) {
  let videoKind;
  for (const file of [videoFile, audioFile].filter(Boolean)) {
    if (!Number.isSafeInteger(file.size) || file.size <= 0)
      throw new Error("Input is not a complete supported media stream");
    const prefix = new Uint8Array(
      await file.slice(0, MEDIA_READ_LIMIT).arrayBuffer(),
    );
    const kind = validateMediaInput(prefix, file.size);
    if (file === videoFile) videoKind = kind;
  }
  const extension = audioOnly
    ? "m4a"
    : options.demuxer === "webm"
      ? "webm"
      : "mp4";
  const output = `output.${extension}`;
  const readers = new Set();
  let writer = false;
  let syncHandle;
  let syncClosed = false;
  const closeSyncHandle = () => {
    if (syncHandle && !syncClosed) {
      syncHandle.close();
      syncClosed = true;
    }
  };
  const mountReader = async (name, file) => {
    readers.add(name);
    await libav.mkreadaheadfile(name, boundedReader(file));
  };
  try {
    await mountReader("video.mp4", videoFile);
    if (audioFile) await mountReader("audio.m4a", audioFile);
    const inputInfo = await inspectMedia(
      libav,
      audioOnly && audioFile ? "audio.m4a" : "video.mp4",
      { audioOnly },
    );
    try {
      syncHandle = await outputHandle.createSyncAccessHandle();
    } catch (error) {
      if (error?.name === "QuotaExceededError") throw error;
      throw new Error(
        "Synchronous temporary file access is unavailable. Update Chrome and retry.",
        { cause: error },
      );
    }
    syncHandle.truncate(0);
    // The bundled async writer does not backpressure FFmpeg and would retain
    // queued chunks. A synchronous OPFS writer keeps output buffering bounded.
    writer = true;
    await libav.mkfsfhfile(output, {
      async createSyncAccessHandle() {
        return {
          write(data, options) {
            const written = syncHandle.write(data, options);
            if (written !== data.byteLength)
              throw new Error(
                "Unable to write temporary media completely. Check available disk space.",
              );
            return written;
          },
          close: closeSyncHandle,
        };
      },
      createWritable() {
        throw new Error("Synchronous temporary file access is required");
      },
    });
    const args = ["-nostdin", "-y", "-i", "video.mp4"];
    if (audioFile) args.push("-i", "audio.m4a");
    if (audioOnly) args.push("-map", audioFile ? "1:a:0" : "0:a:0", "-vn");
    else args.push("-map", "0:v:0", "-map", audioFile ? "1:a:0" : "0:a:0?");
    args.push(
      "-c",
      "copy",
      "-f",
      extension === "m4a" ? "mp4" : extension,
      output,
    );
    options.onProgress?.("processing");
    const code = await libav.ffmpeg(...args);
    if (code !== 0) throw new Error(`Unable to merge media (code ${code})`);
    // A File snapshot must be acquired after closing the OPFS writer's lock.
    await libav.unlinkfsfhfile(output);
    writer = false;
    const result = await outputHandle.getFile();
    await mountReader(output, result);
    options.onProgress?.("validating");
    await inspectMedia(libav, output, {
      audioOnly,
      expectedDuration:
        options.expectedDuration ||
        (videoKind === "mp4" ? inputInfo.duration : null),
    });
    return result;
  } finally {
    if (writer) {
      try {
        await libav.unlinkfsfhfile(output);
      } catch {}
    }
    try {
      closeSyncHandle();
    } catch {}
    for (const name of readers) {
      try {
        await libav.unlinkreadaheadfile(name);
      } catch {}
      // The bundled device helper unregisters its cache, but leaves this small
      // block-reader entry; remove it as well when using the direct engine.
      if (libav.blockReadBuffers) delete libav.blockReadBuffers[name];
    }
  }
}
