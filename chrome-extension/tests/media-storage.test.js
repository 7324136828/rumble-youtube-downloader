import test from "node:test";
import assert from "node:assert/strict";
import {
  cleanStaleMediaStorage,
  createMediaStorage,
  MEDIA_STORAGE_CHUNK_SIZE,
  mediaStorageError,
} from "../lib/media-storage.js";

function mockStorage() {
  const events = [];
  const reads = [];
  const writes = [];
  const controls = { failWrite: null, onWrite: null, onSlice: null, onRemove: null };
  const missing = () => new DOMException("Not found", "NotFoundError");
  class MockFileHandle {
    kind = "file";
    data = new Uint8Array();
    open = 0;
    constructor(name) { this.name = name; }
    async getFile() {
      const file = new File([this.data], this.name);
      const slice = file.slice.bind(file);
      file.arrayBuffer = () => { throw new Error("A whole-file allocation is forbidden"); };
      file.slice = (start, end) => {
        reads.push(end - start);
        controls.onSlice?.(start, end);
        return slice(start, end);
      };
      return file;
    }
    async createWritable(options) {
      assert.equal(options.keepExistingData, false);
      this.open++;
      let data = new Uint8Array();
      let offset = 0;
      let closed = false;
      const handle = this;
      return {
        async write(value) {
          if (closed) throw new Error("Writer closed");
          if (controls.failWrite) throw controls.failWrite;
          const payload = value?.type === "write" ? value.data : value;
          const position = value?.type === "write" && value.position != null ? value.position : offset;
          const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
          writes.push(bytes.byteLength);
          const replacement = new Uint8Array(Math.max(data.byteLength, position + bytes.byteLength));
          replacement.set(data);
          replacement.set(bytes, position);
          data = replacement;
          offset = position + bytes.byteLength;
          events.push(`write:${handle.name}`);
          await controls.onWrite?.();
        },
        async seek(position) { offset = position; },
        async truncate(size) {
          const replacement = new Uint8Array(size);
          replacement.set(data.subarray(0, size));
          data = replacement;
        },
        async close() {
          if (closed) return;
          closed = true;
          handle.open--;
          handle.data = data;
          events.push(`close:${handle.name}`);
        },
        async abort() {
          if (closed) return;
          closed = true;
          handle.open--;
          events.push(`abort:${handle.name}`);
        },
      };
    }
  }
  class MockDirectory {
    kind = "directory";
    children = new Map();
    constructor(name) { this.name = name; }
    async getDirectoryHandle(name, { create = false } = {}) {
      let handle = this.children.get(name);
      if (!handle && create) this.children.set(name, handle = new MockDirectory(name));
      if (!handle) throw missing();
      assert.equal(handle.kind, "directory");
      return handle;
    }
    async getFileHandle(name, { create = false } = {}) {
      let handle = this.children.get(name);
      if (!handle && create) this.children.set(name, handle = new MockFileHandle(name));
      if (!handle) throw missing();
      assert.equal(handle.kind, "file");
      return handle;
    }
    async removeEntry(name, { recursive = false } = {}) {
      await controls.onRemove?.(name);
      const handle = this.children.get(name);
      if (!handle) throw missing();
      const assertClosed = (item) => {
        if (item.kind === "file") assert.equal(item.open, 0, "Delete only after the writer releases its lock");
        else for (const child of item.children.values()) assertClosed(child);
      };
      assertClosed(handle);
      if (handle.kind === "directory") assert.ok(recursive || handle.children.size === 0);
      this.children.delete(name);
      events.push(`remove:${name}`);
    }
    async *entries() { yield* [...this.children.entries()]; }
  }
  const root = new MockDirectory("root");
  const getDirectory = async () => root;
  const content = async (file) => new Uint8Array(await Blob.prototype.arrayBuffer.call(file));
  return { root, getDirectory, events, reads, writes, controls, content };
}

test("scratch storage concatenates files in order with bounded reads and writes, releasing copied inputs", async () => {
  const mock = mockStorage();
  const store = await createMediaStorage("large-video", mock);
  const firstBytes = new Uint8Array(MEDIA_STORAGE_CHUNK_SIZE + 7).fill(11);
  const secondBytes = new Uint8Array(MEDIA_STORAGE_CHUNK_SIZE * 2 + 3).fill(27);
  const first = await store.writeBytes(firstBytes);
  const second = await store.writeBytes(secondBytes);
  const joined = await store.concatenate([first, second], "joined.mp4");
  const bytes = await mock.content(joined);
  assert.equal(bytes.length, firstBytes.length + secondBytes.length);
  assert.deepEqual(bytes.subarray(0, firstBytes.length), firstBytes);
  assert.deepEqual(bytes.subarray(firstBytes.length), secondBytes);
  assert.ok(mock.reads.length > 2);
  assert.ok(mock.reads.every((size) => size <= MEDIA_STORAGE_CHUNK_SIZE));
  assert.ok(mock.writes.every((size) => size <= MEDIA_STORAGE_CHUNK_SIZE));
  assert.deepEqual([...store.directory.children.keys()], ["joined.mp4"]);
  assert.equal(await store.remove(first), false);
  await store.cleanup();
  assert.equal((await mock.root.getDirectoryHandle("video_downloader")).children.size, 0);
});

test("scratch storage keeps repeated parts until their final copy and does not delete unowned files", async () => {
  const mock = mockStorage();
  const store = await createMediaStorage("repeat", mock);
  const part = await store.writeBytes(new Uint8Array([1, 2]));
  const outside = new File([new Uint8Array([3])], "outside.bin");
  const joined = await store.concatenate([part, outside, part]);
  assert.deepEqual(await mock.content(joined), new Uint8Array([1, 2, 3, 1, 2]));
  assert.equal(await store.remove(outside), false);
  assert.equal(store.directory.children.size, 1);
  await store.cleanup();
});

test("scratch storage exposes closed output handles for a processing worker and rejects traversal names", async () => {
  const mock = mockStorage();
  const store = await createMediaStorage("../task\\unsafe", mock);
  assert.match(store.directoryName, /^job-[a-zA-Z0-9_-]+$/);
  for (const name of ["../bad", "..", "dir/file", "dir\\file", "", " a"])
    await assert.rejects(store.createFile(name), /Invalid temporary media filename/);
  const { handle, writable } = await store.createFile("output.mp4");
  await writable.write(new Uint8Array([1, 2, 3]));
  await writable.seek(1);
  await writable.write(new Uint8Array([4]));
  await assert.rejects(store.getFile(handle), /Close the temporary media writer/);
  await writable.close();
  assert.deepEqual(await mock.content(await store.getFile(handle)), new Uint8Array([1, 4, 3]));
  await assert.rejects(store.getFile({}), /does not belong/);
  await store.cleanup();
});

test("scratch storage prevents concatenation from truncating an explicitly named input", async () => {
  const mock = mockStorage();
  const store = await createMediaStorage("same-output", mock);
  const { handle, writable } = await store.createFile("input.mp4");
  await writable.write(new Uint8Array([42]));
  await writable.close();
  const input = await store.getFile(handle);
  await assert.rejects(store.concatenate([input], "input.mp4"), /must differ/);
  assert.deepEqual(await mock.content(await store.getFile(handle)), new Uint8Array([42]));
  await store.cleanup();
});

test("cancellation stops bounded concatenation and cleanup aborts writers before deleting only this job", async () => {
  const mock = mockStorage();
  const controller = new AbortController();
  const store = await createMediaStorage("cancelled", { ...mock, signal: controller.signal });
  const other = await createMediaStorage("other-job", mock);
  const part = await store.writeBytes(new Uint8Array(MEDIA_STORAGE_CHUNK_SIZE * 3).fill(9));
  mock.controls.onSlice = () => controller.abort();
  await assert.rejects(store.concatenate([part], "incomplete.mp4"), { name: "AbortError" });
  assert.equal(mock.reads.length, 1);
  assert.equal(store.directory.children.has(part.name), true, "An incompletely copied part is retained");
  assert.ok(mock.events.includes("abort:incomplete.mp4"));
  await store.cleanup();
  const scratch = await mock.root.getDirectoryHandle("video_downloader");
  assert.deepEqual([...scratch.children.keys()], [other.directoryName]);
  await assert.rejects(store.createFile(), { name: "AbortError" });
  await other.cleanup();
});

test("cleanup waits for open writers to abort, is idempotent and cannot remove another task", async () => {
  const mock = mockStorage();
  const store = await createMediaStorage("one", mock);
  const other = await createMediaStorage("one", mock);
  const { writable } = await store.createFile("open.bin");
  await writable.write(new Uint8Array([8]));
  const cleanup = store.cleanup();
  assert.equal(store.cleanup(), cleanup);
  await cleanup;
  assert.ok(mock.events.indexOf("abort:open.bin") < mock.events.indexOf(`remove:${store.directoryName}`));
  assert.ok((await mock.root.getDirectoryHandle("video_downloader")).children.has(other.directoryName));
  await assert.rejects(store.createFile(), /has been closed/);
  await other.cleanup();
});

test("cleanup retries transient worker locks before removing its own job directory", async () => {
  const mock = mockStorage();
  const delays = [];
  const store = await createMediaStorage("worker-lock", {
    ...mock,
    retryDelay: async (milliseconds) => { delays.push(milliseconds); },
  });
  const other = await createMediaStorage("other-worker", mock);
  await store.writeBytes(new Uint8Array([7]));
  const errors = ["NoModificationAllowedError", "InvalidStateError"];
  let attempts = 0;
  mock.controls.onRemove = (name) => {
    if (name !== store.directoryName) return;
    const error = errors[attempts++];
    if (error) throw new DOMException("Worker still holds the output lock", error);
  };
  await store.cleanup();
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [50, 50]);
  const scratch = await mock.root.getDirectoryHandle("video_downloader");
  assert.deepEqual([...scratch.children.keys()], [other.directoryName]);
  await other.cleanup();
});

test("cleanup bounds permanent lock retries and permits explicit recovery without reopening storage", async () => {
  const mock = mockStorage();
  const delays = [];
  const store = await createMediaStorage("persistent-lock", {
    ...mock,
    retryDelay: async (milliseconds) => { delays.push(milliseconds); },
  });
  const other = await createMediaStorage("untouched-job", mock);
  let locked = true;
  let attempts = 0;
  mock.controls.onRemove = (name) => {
    if (name !== store.directoryName) return;
    attempts++;
    if (locked) throw new DOMException("Output remains locked", "NoModificationAllowedError");
  };
  const firstCleanup = store.cleanup();
  await assert.rejects(firstCleanup, { name: "NoModificationAllowedError" });
  assert.equal(attempts, 21);
  assert.equal(delays.reduce((total, milliseconds) => total + milliseconds, 0), 1000);
  await assert.rejects(store.createFile(), /has been closed/);
  // A failed cleanup remains protected from stale-job collection until its
  // writer lock is released and the owning caller explicitly retries.
  await cleanStaleMediaStorage([], mock);
  const scratch = await mock.root.getDirectoryHandle("video_downloader");
  assert.deepEqual([...scratch.children.keys()].sort(), [store.directoryName, other.directoryName].sort());
  locked = false;
  const secondCleanup = store.cleanup();
  assert.notEqual(secondCleanup, firstCleanup);
  assert.equal(store.cleanup(), secondCleanup);
  await secondCleanup;
  assert.equal(attempts, 22);
  assert.deepEqual([...scratch.children.keys()], [other.directoryName]);
  await assert.rejects(store.createFile(), /has been closed/);
  await other.cleanup();
});

test("cleanup succeeds when the owned job directory is already absent", async () => {
  const mock = mockStorage();
  const store = await createMediaStorage("already-removed", mock);
  const other = await createMediaStorage("existing-job", mock);
  const scratch = await mock.root.getDirectoryHandle("video_downloader");
  await scratch.removeEntry(store.directoryName, { recursive: true });
  await store.cleanup();
  assert.deepEqual([...scratch.children.keys()], [other.directoryName]);
  await other.cleanup();
});

test("stale cleanup preserves active jobs and unrelated entries, and removes only scratch job directories", async () => {
  const mock = mockStorage();
  await cleanStaleMediaStorage([], mock);
  const scratch = await mock.root.getDirectoryHandle("video_downloader", { create: true });
  await scratch.getDirectoryHandle("job-abandoned-old", { create: true });
  await scratch.getDirectoryHandle("job-active-elsewhere", { create: true });
  await scratch.getDirectoryHandle("unrelated", { create: true });
  await scratch.getFileHandle("job-file", { create: true });
  await mock.root.getDirectoryHandle("outside", { create: true });
  const live = await createMediaStorage("live", mock);
  await cleanStaleMediaStorage(["active"], mock);
  assert.deepEqual([...scratch.children.keys()].sort(), ["job-active-elsewhere", "unrelated", "job-file", live.directoryName].sort());
  assert.equal(mock.root.children.has("outside"), true);
  await live.cleanup();
});

test("quota errors give a useful disk space message while cancellation errors retain their identity", async () => {
  const mock = mockStorage();
  const store = await createMediaStorage("quota", mock);
  mock.controls.failWrite = new DOMException("Exceeded", "QuotaExceededError");
  await assert.rejects(store.writeBytes(new Uint8Array([1])), (error) => {
    assert.equal(error.name, "QuotaExceededError");
    assert.equal(error.message, "Not enough temporary disk space to process this video. Free space and retry.");
    return true;
  });
  assert.ok(mock.events.includes("abort:part-1.bin"));
  const abort = new DOMException("Cancelled", "AbortError");
  assert.equal(mediaStorageError(abort), abort);
  await store.cleanup();
  await assert.rejects(createMediaStorage("failed-create", {
    getDirectory: async () => { throw new DOMException("Exceeded", "QuotaExceededError"); },
  }), /Free space and retry/);
});
