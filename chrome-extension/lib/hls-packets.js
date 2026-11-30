import { sniffMedia } from "./streams.js";
import { normalizeParallelDownloads } from "./download-settings.js";
import {
  inspectMedia,
  mountMediaReader,
  openMediaOutput,
  unmountMediaReader,
} from "./media-merge.js";

const PACKET_READ_LIMIT = 512 * 1024;
const AVERROR_EOF = -541478725;
const AV_NOPTS_VALUE = -(1n << 63n);
const NANOSECONDS = 1000000000n;
let nextJob = 0;

// LibAV's low word can be signed. Treating it as a signed BigInt before
// combining the words corrupts timestamps above 2^31 (and negative values).
export function packetTimestamp(packet, field) {
  return (BigInt((packet[`${field}hi`] || 0) | 0) << 32n) |
    BigInt((packet[field] || 0) >>> 0);
}

function setTimestamp(packet, field, value) {
  packet[field] = Number(value & 0xffffffffn);
  packet[`${field}hi`] = Number(value >> 32n);
}

function timeBase(packet, stream) {
  const num = packet.time_base_num || stream?.time_base_num;
  const den = packet.time_base_den || stream?.time_base_den;
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(den) || num <= 0 || den <= 0)
    throw new Error("A media packet has an invalid time base");
  packet.time_base_num = num;
  packet.time_base_den = den;
  return { num: BigInt(num), den: BigInt(den) };
}

function rescale(value, from, to) {
  return value * from.num * to.den / (from.den * to.num);
}

function timestampNanoseconds(packet, stream) {
  const base = timeBase(packet, stream);
  let timestamp = packetTimestamp(packet, "pts");
  if (timestamp === AV_NOPTS_VALUE) timestamp = packetTimestamp(packet, "dts");
  return timestamp === AV_NOPTS_VALUE ? null : timestamp * base.num * NANOSECONDS / base.den;
}

/** Repair segment clock resets without erasing B-frame composition offsets. */
export class PacketTimeline {
  constructor({ normalize = false } = {}) {
    this.normalize = normalize;
    this.last = null;
    this.normalizedOffset = null;
    this.shift = null;
    this.discontinuity = false;
  }

  beginSegment(discontinuity = false) {
    this.shift = null;
    this.discontinuity = discontinuity;
  }

  repair(packets, stream) {
    for (const packet of packets) {
      const base = timeBase(packet, stream);
      let dts = packetTimestamp(packet, "dts");
      let pts = packetTimestamp(packet, "pts");
      if (dts === AV_NOPTS_VALUE) dts = pts;
      if (pts === AV_NOPTS_VALUE) pts = dts;
      if (dts === AV_NOPTS_VALUE)
        throw new Error("A media packet has no usable timestamp");
      const duration = packetTimestamp(packet, "duration");
      const lastDts = this.last && rescale(this.last.dts, this.last.base, base);
      const lastDuration = this.last && rescale(this.last.duration, this.last.base, base);
      if (this.shift === null) {
        this.shift = this.normalizedOffset
          ? rescale(this.normalizedOffset.value, this.normalizedOffset.base, base)
          : !this.last && this.normalize ? -dts : 0n;
        if (this.last && (this.discontinuity || dts + this.shift <= lastDts))
          this.shift = lastDts + (lastDuration > 0n ? lastDuration : 1n) - dts;
      }
      dts += this.shift;
      pts += this.shift;
      // A malformed segment can reset its clock internally too. Move its
      // subsequent packets by the same amount, preserving PTS minus DTS.
      if (this.last && dts <= lastDts) {
        const adjustment = lastDts + (lastDuration > 0n ? lastDuration : 1n) - dts;
        this.shift += adjustment;
        dts += adjustment;
        pts += adjustment;
      }
      setTimestamp(packet, "dts", dts);
      setTimestamp(packet, "pts", pts);
      if (this.normalize) this.normalizedOffset = { value: this.shift, base };
      this.last = {
        dts,
        duration: duration > 0n ? duration : lastDuration > 0n ? lastDuration : 0n,
        base,
      };
    }
  }
}

function abortIfNeeded(signal) {
  if (signal?.aborted)
    throw signal.reason instanceof Error ? signal.reason : new DOMException("Download canceled", "AbortError");
}

function encryptionIV(key, sequence) {
  const explicit = key.IV ?? key.iv;
  if (explicit instanceof Uint8Array) {
    if (explicit.length !== 16) throw new Error("Invalid HLS IV");
    return explicit;
  }
  if (typeof explicit === "string") {
    const hex = explicit.replace(/^0x/i, "").padStart(32, "0");
    if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error("Invalid HLS IV");
    return Uint8Array.from({ length: 16 }, (_, index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16));
  }
  if (explicit != null) throw new Error("Invalid HLS IV");
  const iv = new Uint8Array(16);
  let value = BigInt(sequence || 0);
  if (value < 0n || value >= 1n << 128n) throw new Error("Invalid HLS sequence number");
  for (let index = 15; index >= 0; index--) {
    iv[index] = Number(value & 255n);
    value >>= 8n;
  }
  return iv;
}

// A virtual segment keeps its initialization file on disk and exposes only
// bounded slices. No copy of the complete init + media segment is required.
function prependInitialization(init, file) {
  if (!init) return file;
  return {
    size: init.size + file.size,
    slice(start = 0, end = this.size) {
      start = Math.max(0, start);
      end = Math.min(this.size, end);
      const parts = [];
      if (start < init.size) parts.push(init.slice(start, Math.min(end, init.size)));
      if (end > init.size) parts.push(file.slice(Math.max(0, start - init.size), end - init.size));
      return new Blob(parts);
    },
  };
}

function cacheKey(descriptor) {
  return JSON.stringify([descriptor.url, descriptor.range || null, descriptor.key || null]);
}

// The bundled ff_write_multi helper discards FFmpeg's packet-write status.
// Follow its copy/rescale/unref sequence while retaining that status so a
// failed packet can never result in an apparently successful download.
async function writePacketsChecked(libav, context, pointer, packets, streamBases) {
  for (const packet of packets) {
    let result;
    try {
      const writable = await libav.av_packet_make_writable(pointer);
      if (writable < 0) throw new Error(`Unable to allocate an HLS media packet (code ${writable})`);
      await libav.ff_copyin_packet(pointer, packet);
      const index = packet.stream_index || 0;
      if (!streamBases.has(index)) {
        const stream = await libav.AVFormatContext_streams_a(context, index);
        streamBases.set(index, {
          num: await libav.AVStream_time_base_num(stream),
          den: await libav.AVStream_time_base_den(stream),
        });
      }
      const base = streamBases.get(index);
      if (packet.time_base_num && base.num) {
        await libav.av_packet_rescale_ts_js(
          pointer, packet.time_base_num, packet.time_base_den, base.num, base.den,
        );
        await libav.AVPacket_time_base_s(pointer, base.num, base.den);
      }
      result = await libav.av_interleaved_write_frame(context, pointer);
    } finally {
      await libav.av_packet_unref(pointer);
    }
    if (result < 0) throw new Error(`Unable to write HLS media packets (code ${result})`);
  }
}

function segmentTasks(plan, audioOnly) {
  const tracks = audioOnly && plan.audio
    ? [{ track: plan.audio, wanted: "audio" }]
    : [{ track: plan.video, wanted: audioOnly ? "audio" : "video" },
      ...(!audioOnly && plan.audio ? [{ track: plan.audio, wanted: "audio" }] : [])];
  for (const { track } of tracks) {
    if (!track || !Array.isArray(track.segments) || !track.segments.length)
      throw new Error("The HLS playlist contains no media segments");
    if (track.live || track.encrypted || track.drm)
      throw new Error("Live or DRM-protected HLS playlists cannot be processed");
  }
  const tasks = [];
  const length = Math.max(...tracks.map(({ track }) => track.segments.length));
  for (let index = 0; index < length; index++)
    for (const { track, wanted } of tracks)
      if (track.segments[index]) tasks.push({ descriptor: track.segments[index], track, wanted });
  return tasks;
}

/** Fetch a bounded number of disk segments, then demux and mux in playlist order. */
export async function mergeHlsPackets(
  libav,
  plan,
  outputHandle,
  { request, store, audioOnly = false, throttle = false, parallelDownloads, onProgress, signal } = {},
) {
  if (typeof request !== "function" || !store?.writeBytes)
    throw new Error("Disk-backed HLS segment storage is required");
  if (plan?.kind !== "hls" || plan.live || plan.encrypted || plan.drm)
    throw new Error("Only complete, unprotected HLS playlists can be processed");
  const tasks = segmentTasks(plan, audioOnly);
  const parallelLimit = throttle ? 1 : normalizeParallelDownloads(parallelDownloads);
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", forwardAbort, { once: true });
  if (signal?.aborted) forwardAbort();
  const activeSignal = controller.signal;
  const files = new Set(), inits = new Map(), keys = new Map();
  const pending = new Map(), demuxers = new Set();
  const outputStreamBases = new Map();
  const id = `hls-${++nextJob}`;
  const output = `${id}.${audioOnly ? "m4a" : plan.demuxer === "webm" ? "webm" : "mp4"}`;
  let writer, muxer, muxerIO, nextTask = 0, processed = 0;
  const processedDurations = { video: 0, audio: 0 };
  const remove = async (file) => {
    if (files.has(file)) {
      await store.remove?.(file);
      files.delete(file);
    }
  };
  const fetchFile = async (descriptor) => {
    abortIfNeeded(activeSignal);
    const resource = await request({ ...descriptor, signal: activeSignal });
    if (!resource?.file || !Number.isSafeInteger(resource.file.size) || resource.file.size <= 0)
      throw new Error("A required HLS resource returned no media");
    files.add(resource.file);
    abortIfNeeded(activeSignal);
    return resource.file;
  };
  const decrypt = async (file, descriptor) => {
    const key = descriptor.key;
    if (!key) return file;
    if ((key.METHOD || key.method || "AES-128") !== "AES-128" ||
      ((key.KEYFORMAT || key.keyFormat) && (key.KEYFORMAT || key.keyFormat) !== "identity"))
      throw new Error("DRM-protected HLS segments cannot be processed");
    if (!keys.has(key.url)) keys.set(key.url, (async () => {
      const keyFile = await fetchFile({ url: key.url, key: true, type: "key" });
      if (keyFile.size !== 16) throw new Error("Invalid HLS encryption key");
      const raw = await keyFile.slice(0, 16).arrayBuffer();
      const imported = await crypto.subtle.importKey("raw", raw, "AES-CBC", false, ["decrypt"]);
      await remove(keyFile);
      return imported;
    })());
    const imported = await keys.get(key.url);
    const iv = encryptionIV(key, descriptor.sequence);
    let bytes;
    try {
      // WebCrypto requires one AES-CBC ciphertext buffer. Only this encrypted
      // segment is held in memory; unencrypted video and the output stay on disk.
      bytes = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv }, imported, await file.arrayBuffer()));
    } catch (error) {
      throw new Error("Unable to decrypt a required HLS segment", { cause: error });
    }
    abortIfNeeded(activeSignal);
    const decrypted = await store.writeBytes(bytes);
    files.add(decrypted);
    await remove(file);
    return decrypted;
  };
  const prepare = async (task) => {
    const descriptor = task.descriptor;
    if (descriptor.live || descriptor.drm || descriptor.encrypted)
      throw new Error("Live or DRM-protected HLS segments cannot be processed");
    let init;
    const map = descriptor.init || task.track.init;
    if (map) {
      const key = cacheKey(map);
      if (!inits.has(key)) inits.set(key, (async () => decrypt(
        await fetchFile({ ...map, segment: true, type: "init" }), map,
      ))());
      init = await inits.get(key);
    }
    // Parsed track descriptors omit resource flags. Preserve their encryption
    // metadata while identifying media for the offscreen archive-range checks.
    const file = await decrypt(await fetchFile({ ...descriptor, segment: true, type: "segment" }), descriptor);
    const prefix = new Uint8Array(await file.slice(0, Math.min(file.size, PACKET_READ_LIMIT)).arrayBuffer());
    if (["error", "hls", "dash"].includes(sniffMedia(prefix)))
      throw new Error("A required HLS segment returned an error or playlist instead of media");
    return { ...task, file, input: prependInitialization(init, file) };
  };
  const fillQueue = () => {
    while (nextTask < tasks.length && pending.size < parallelLimit) {
      const index = nextTask++;
      // Store failures as values immediately: a later request may fail before
      // an earlier request completes, without producing an unhandled rejection.
      pending.set(index, prepare(tasks[index]).then(value => ({ value }), error => ({ error })));
    }
  };
  const take = async (index) => {
    const outcome = await pending.get(index);
    pending.delete(index);
    if (outcome.error) throw outcome.error;
    abortIfNeeded(activeSignal);
    return outcome.value;
  };
  const closeDemuxer = async (input) => {
    if (!demuxers.delete(input)) return;
    try {
      if (input.packet != null) await libav.av_packet_free_js(input.packet);
    } finally {
      try {
        if (input.context != null) await libav.avformat_close_input_js(input.context);
      } finally {
        await unmountMediaReader(libav, input.name);
        await remove(input.file);
      }
    }
  };
  const openDemuxer = async (prepared, index) => {
    const input = { ...prepared, name: `${id}-segment-${index}`, counts: new Map() };
    demuxers.add(input);
    await mountMediaReader(libav, input.name, input.input);
    [input.context, input.streams] = await libav.ff_init_demuxer_file(input.name);
    input.packet = await libav.av_packet_alloc();
    const wantedType = input.wanted === "audio" ? 1 : 0;
    if (!input.streams.some(stream => stream.codec_type === wantedType))
      throw new Error(`A required HLS segment contains no ${input.wanted} track`);
    [input.status, input.packets] = await libav.ff_read_frame_multi(input.context, input.packet, { limit: PACKET_READ_LIMIT });
    return input;
  };
  const selectedStream = (input, type) => input.streams.find(stream => stream.codec_type === type);
  let mappings;
  const writeBatch = async (input) => {
    for (const mapping of mappings) {
      if (mapping.wanted !== input.wanted && (plan.audio || audioOnly)) continue;
      const stream = selectedStream(input, mapping.type);
      if (!stream || stream.codec_id !== mapping.codecId)
        throw new Error("A required HLS segment changed or lost its media codec");
      const packets = input.packets[stream.index] || [];
      mapping.timeline.repair(packets, stream);
      for (const packet of packets) packet.stream_index = mapping.outputIndex;
      if (packets.length) {
        abortIfNeeded(activeSignal);
        await writePacketsChecked(libav, muxer, input.packet, packets, outputStreamBases);
        input.counts.set(mapping.type, (input.counts.get(mapping.type) || 0) + packets.length);
      }
    }
  };
  const consume = async (input) => {
    for (const mapping of mappings)
      if (!(mapping.wanted !== input.wanted && (plan.audio || audioOnly)))
        mapping.timeline.beginSegment(input.descriptor.discontinuity);
    for (;;) {
      await writeBatch(input);
      if (input.status === (libav.AVERROR_EOF ?? AVERROR_EOF)) break;
      if (input.status !== -6 && input.status !== -11)
        throw new Error(`Unable to read a required HLS segment (code ${input.status})`);
      if (!Object.values(input.packets).some(packets => packets.length))
        throw new Error("A required HLS segment contains no playable packets");
      abortIfNeeded(activeSignal);
      [input.status, input.packets] = await libav.ff_read_frame_multi(input.context, input.packet, { limit: PACKET_READ_LIMIT });
    }
    for (const mapping of mappings)
      if (!(mapping.wanted !== input.wanted && (plan.audio || audioOnly)) && !input.counts.get(mapping.type))
        throw new Error("A required HLS segment contains no playable packets");
    await closeDemuxer(input);
    processed++;
    processedDurations[input.wanted] += Number(input.descriptor.duration) || 0;
    onProgress?.({
      phase: "processing", resourcesCompleted: processed, resourcesTotal: tasks.length,
      processedDuration: Math.max(processedDurations.video, processedDurations.audio),
    });
  };

  try {
    abortIfNeeded(activeSignal);
    onProgress?.({ phase: "processing", resourcesCompleted: 0, resourcesTotal: tasks.length });
    fillQueue();
    const first = await openDemuxer(await take(0), 0);
    // With one worker, allow the first audio segment only after the first
    // video download is complete. Both demuxers remain open for muxer setup.
    if (!audioOnly && plan.audio && parallelLimit === 1) fillQueue();
    const firstAudio = !audioOnly && plan.audio ? await openDemuxer(await take(1), 1) : null;
    const selected = [];
    if (audioOnly) selected.push({ input: first, type: 1, wanted: "audio" });
    else {
      const audioSource = firstAudio || first;
      if (selectedStream(audioSource, 1)) selected.push({ input: audioSource, type: 1, wanted: plan.audio ? "audio" : "video" });
      selected.push({ input: first, type: 0, wanted: "video" });
    }
    const starts = selected.map(({ input, type }) => {
      const stream = selectedStream(input, type);
      const packet = input.packets[stream.index]?.[0];
      return packet ? timestampNanoseconds(packet, stream) : null;
    });
    const normalize = starts.length > 1 && starts.every(value => value != null) &&
      (starts[0] > starts[1] ? starts[0] - starts[1] : starts[1] - starts[0]) > 250000000n;
    mappings = selected.map(({ input, type, wanted }, outputIndex) => ({
      type, wanted, outputIndex,
      codecId: selectedStream(input, type).codec_id,
      timeline: new PacketTimeline({ normalize }),
    }));
    writer = await openMediaOutput(libav, output, outputHandle);
    [muxer, , muxerIO] = await libav.ff_init_muxer({
      filename: output, open: true, codecpars: true,
      format_name: plan.demuxer === "webm" && !audioOnly ? "webm" : "mp4",
    }, selected.map(({ input, type }) => {
      const stream = selectedStream(input, type);
      return [stream.codecpar, stream.time_base_num, stream.time_base_den];
    }));
    const option = await libav.av_opt_set(muxer, "avoid_negative_ts", "make_zero", 0);
    if (option < 0) throw new Error(`Unable to configure HLS timestamps (code ${option})`);
    const header = await libav.avformat_write_header(muxer, 0);
    if (header < 0) throw new Error(`Unable to write HLS media header (code ${header})`);
    await consume(first);
    if (firstAudio) await consume(firstAudio);
    fillQueue();
    for (let index = firstAudio ? 2 : 1; index < tasks.length; index++) {
      const input = await openDemuxer(await take(index), index);
      await consume(input);
      fillQueue();
    }
    abortIfNeeded(activeSignal);
    const trailer = await libav.av_write_trailer(muxer);
    if (trailer < 0) throw new Error(`Unable to finalize HLS media (code ${trailer})`);
    await libav.ff_free_muxer(muxer, muxerIO);
    muxer = null;
    await writer.close();
    writer = null;
    const result = await outputHandle.getFile();
    await mountMediaReader(libav, output, result);
    try {
      onProgress?.({ phase: "validating" });
      await inspectMedia(libav, output, {
        audioOnly, expectedDuration: audioOnly && plan.audio ? plan.audio.duration : plan.duration,
        expectAudio: mappings.some(mapping => mapping.type === 1),
      });
      abortIfNeeded(activeSignal);
      return result;
    } finally {
      await unmountMediaReader(libav, output);
    }
  } finally {
    controller.abort();
    signal?.removeEventListener("abort", forwardAbort);
    // Wait for outstanding fetch/decryption work before removing its files.
    await Promise.allSettled(pending.values());
    await Promise.allSettled([...demuxers].map(closeDemuxer));
    if (muxer != null) {
      try { await libav.ff_free_muxer(muxer, muxerIO); } catch {}
    }
    if (writer) { try { await writer.close(); } catch {} }
    await Promise.allSettled([...files].map(remove));
  }
}
