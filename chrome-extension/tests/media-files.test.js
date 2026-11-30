import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import factory from "../vendor/libav/libav-6.5.7.1-h264-aac-mp3.wasm.mjs";
import { inspectMedia, mergeMediaFiles } from "../lib/media-merge.js";

const readLimit = 512 * 1024;
const temporaryRoot = fileURLToPath(new URL("../.test-tmp/", import.meta.url));
let wasm;
async function engine() {
  wasm ??= await fsp.readFile(new URL("../vendor/libav/libav-6.5.7.1-h264-aac-mp3.wasm.wasm", import.meta.url));
  return factory({ wasmBinary: wasm, print() {}, printErr() {} });
}
async function fixture(name) {
  return fs.openAsBlob(fileURLToPath(new URL(`fixtures/${name}`, import.meta.url)));
}

function boundedFile(file, seen = []) {
  return {
    size: file.size,
    arrayBuffer() { throw new Error("A whole file cannot be read into memory"); },
    slice(start, end) {
      seen.push({ start, end });
      assert.ok(end - start <= readLimit, "Each disk read stays bounded");
      return file.slice(start, end);
    },
  };
}

async function outputFile(t, { fallback = false, shortWrite = false } = {}) {
  await fsp.mkdir(temporaryRoot, { recursive: true });
  const directory = await fsp.mkdtemp(path.join(temporaryRoot, "media-"));
  const filename = path.join(directory, "output.mp4");
  await fsp.writeFile(filename, "previous output must be truncated");
  let locked = false;
  const writes = [];
  let closes = 0;
  t.after(async () => {
    const resolved = path.resolve(directory);
    assert.ok(resolved.startsWith(path.resolve(temporaryRoot) + path.sep));
    await fsp.rm(resolved, { recursive: true, force: true });
  });
  const handle = {
    async createSyncAccessHandle() {
      if (fallback) throw new Error("Synchronous access is unavailable");
      assert.equal(locked, false);
      locked = true;
      const fd = fs.openSync(filename, "r+");
      return {
        read(data, { at = 0 } = {}) { return fs.readSync(fd, new Uint8Array(data), 0, data.byteLength, at); },
        write(data, { at = 0 } = {}) {
          writes.push({ at, size: data.byteLength });
          return fs.writeSync(fd, new Uint8Array(data), 0, data.byteLength - Number(shortWrite), at);
        },
        truncate(size) { fs.ftruncateSync(fd, size); },
        getSize() { return fs.fstatSync(fd).size; },
        flush() { fs.fsyncSync(fd); },
        close() { fs.closeSync(fd); locked = false; closes++; },
      };
    },
    async createWritable() {
      assert.equal(locked, false);
      locked = true;
      const fd = fs.openSync(filename, "w+");
      return {
        async write({ position, data }) {
          writes.push({ at: position, size: data.byteLength });
          fs.writeSync(fd, data, 0, data.length, position);
        },
        async close() { fs.closeSync(fd); locked = false; closes++; },
      };
    },
    async getFile() {
      assert.equal(locked, false, "The output writer is closed before taking a snapshot");
      return boundedFile(await fs.openAsBlob(filename));
    },
  };
  return { handle, writes, get closes() { return closes; }, get locked() { return locked; } };
}

async function tracks(libav, file, options) {
  await libav.mkreadaheadfile("verified.mp4", file);
  try { return await inspectMedia(libav, "verified.mp4", options); }
  finally { await libav.unlinkreadaheadfile("verified.mp4"); }
}
function assertUnmounted(libav, names = ["video.mp4", "audio.m4a", "output.mp4"]) {
  for (const name of names) {
    assert.throws(() => libav.readFile(name), (error) => error.errno === 44);
    assert.equal(libav.blockReadBuffers[name], undefined);
  }
}

test("bundled LibAV remuxes disk Files to a seekable disk output without whole-file buffers", async (t) => {
  const libav = await engine(), output = await outputFile(t), reads = [], phases = [];
  const result = await mergeMediaFiles(
    libav, boundedFile(await fixture("video.mp4"), reads),
    boundedFile(await fixture("audio.m4a"), reads), output.handle, false,
    { onProgress: (phase) => phases.push(phase) },
  );
  assert.deepEqual(phases, ["processing", "validating"]);
  assert.equal(output.closes, 1);
  assert.equal(output.locked, false);
  assert.ok(reads.length > 2);
  assert.ok(output.writes.some((write, index) => index && write.at < output.writes[index - 1].at), "MP4 muxing seeks back to update its headers");
  const info = await tracks(libav, result);
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  assertUnmounted(libav);
});

test("disk remux refuses an async writer fallback that could queue the whole output", async (t) => {
  const libav = await engine(), output = await outputFile(t, { fallback: true });
  await assert.rejects(mergeMediaFiles(libav, boundedFile(await fixture("video.mp4")), null, output.handle), /Synchronous temporary file access is unavailable/);
  assert.equal(output.locked, false);
  assert.equal(output.closes, 0);
  assert.deepEqual(output.writes, []);
  assertUnmounted(libav);
});

test("disk remux rejects a partial output write and releases its synchronous handle", async (t) => {
  const libav = await engine(), output = await outputFile(t, { shortWrite: true });
  await assert.rejects(mergeMediaFiles(libav, boundedFile(await fixture("video.mp4")), null, output.handle), /Unable to write temporary media completely/);
  assert.equal(output.closes, 1);
  assert.equal(output.locked, false);
  assertUnmounted(libav);
});

test("disk remux retains playlist duration validation and closes devices on rejection", async (t) => {
  const libav = await engine(), output = await outputFile(t);
  const first = await fixture("streaming/hls/segment-0.ts");
  await assert.rejects(
    mergeMediaFiles(libav, boundedFile(first), null, output.handle, false, { expectedDuration: 2 }),
    /shorter than the playlist/,
  );
  assert.equal(output.closes, 1);
  assert.equal(output.locked, false);
  assertUnmounted(libav);
});

test("disk remux assembles complete MPEG-TS segments into playable video and audio", async (t) => {
  const libav = await engine(), output = await outputFile(t);
  const assembled = new Blob([
    await fixture("streaming/hls/segment-0.ts"),
    await fixture("streaming/hls/segment-1.ts"),
  ]);
  const result = await mergeMediaFiles(libav, boundedFile(assembled), null, output.handle, false, { expectedDuration: 2 });
  const info = await tracks(libav, result, { expectedDuration: 2 });
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  assert.ok(info.duration >= 1.75);
  assertUnmounted(libav);
});

test("disk remux supports audio extraction and rejects unsupported or encrypted input", async (t) => {
  const libav = await engine(), output = await outputFile(t);
  const result = await mergeMediaFiles(libav, boundedFile(await fixture("video.mp4")), boundedFile(await fixture("audio.m4a")), output.handle, true);
  const info = await tracks(libav, result, { audioOnly: true });
  assert.equal(info.hasAudio, true);
  assert.equal(info.hasVideo, false);
  assertUnmounted(libav, ["video.mp4", "audio.m4a", "output.m4a"]);
  await assert.rejects(mergeMediaFiles(libav, new Blob(["<html>Denied</html>"]), null, output.handle), /supported media stream/);
  const encrypted = new Uint8Array(await (await fixture("video.mp4")).arrayBuffer());
  const type = new TextEncoder().encode("encv");
  const at = 100;
  new DataView(encrypted.buffer).setUint32(at - 4, 32);
  encrypted.set(type, at);
  encrypted.fill(0, at + 4, at + 10);
  await assert.rejects(mergeMediaFiles(libav, new Blob([encrypted]), null, output.handle), /Encrypted media tracks/);
});

test("disk remux releases the writer and input devices when FFmpeg fails", async (t) => {
  const libav = await engine(), output = await outputFile(t);
  libav.ffmpeg = async () => 17;
  await assert.rejects(mergeMediaFiles(libav, boundedFile(await fixture("video.mp4")), null, output.handle), /code 17/);
  assert.equal(output.closes, 1);
  assert.equal(output.locked, false);
  assertUnmounted(libav);
});

test("bundled demuxer seeks past 8 GiB in a virtual MP4 with bounded reads", async (t) => {
  const original = new Uint8Array(await (await fixture("video.mp4")).arrayBuffer());
  const moovOffset = 893;
  const freeSize = 2 ** 33 + 31;
  const farMoov = moovOffset + freeSize;
  const free = new Uint8Array(16);
  const view = new DataView(free.buffer);
  view.setUint32(0, 1);
  free.set(new TextEncoder().encode("free"), 4);
  view.setBigUint64(8, BigInt(freeSize));
  const regions = [[0, original.subarray(0, moovOffset)], [moovOffset, free], [farMoov, original.subarray(moovOffset)]];
  const reads = [];
  const virtualFile = {
    size: original.length + freeSize,
    arrayBuffer() { throw new Error("A whole virtual file cannot be read into memory"); },
    slice(start, end) {
      assert.ok(end - start <= readLimit);
      reads.push({ start, end });
      const stop = Math.min(end, this.size);
      const bytes = new Uint8Array(Math.max(0, stop - start));
      for (const [offset, data] of regions) {
        const left = Math.max(start, offset), right = Math.min(stop, offset + data.length);
        if (left < right) bytes.set(data.subarray(left - offset, right - offset), left - start);
      }
      return new Blob([bytes]);
    },
  };
  const libav = await engine(), output = await outputFile(t);
  const result = await mergeMediaFiles(libav, virtualFile, null, output.handle);
  assert.ok(reads.some((read) => read.start >= 2 ** 33), "FFmpeg reads MP4 metadata above 8 GiB");
  assert.equal((await tracks(libav, result)).hasVideo, true);
  assertUnmounted(libav);
});

test("bundled file-handle writer preserves offsets above 4 GiB", async () => {
  const libav = await engine(), writes = [];
  let closed = false, size = 0;
  await libav.mkfsfhfile("large.mp4", {
    async createSyncAccessHandle() {
      return {
        write(data, { at }) { writes.push({ at, bytes: new Uint8Array(data) }); size = Math.max(size, at + data.byteLength); return data.byteLength; },
        close() { closed = true; },
      };
    },
  });
  const offset = 2 ** 32 + 19;
  await libav.onwrite("large.mp4", offset, Uint8Array.of(1, 2, 3));
  await libav.onwrite("large.mp4", 8, Uint8Array.of(4, 5));
  await libav.unlinkfsfhfile("large.mp4");
  assert.equal(writes[0].at, offset);
  assert.equal(size, offset + 3);
  assert.deepEqual([...writes[0].bytes], [1, 2, 3]);
  assert.equal(writes[1].at, 8);
  assert.equal(closed, true);
});
