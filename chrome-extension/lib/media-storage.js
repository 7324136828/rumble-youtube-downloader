/** Disk-backed scratch files used while downloading and assembling media. */
export const MEDIA_STORAGE_CHUNK_SIZE = 1024 * 1024;
const ROOT_NAME = "video_downloader";
const liveDirectories = new Set();
const defaultDirectory = () => navigator.storage.getDirectory();
const defaultRetryDelay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function taskPrefix(taskId) {
  const safe = String(taskId ?? "task")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 80) || "task";
  return `job-${safe}-`;
}

function checkAbort(signal) {
  if (signal?.aborted)
    throw signal.reason ?? new DOMException("Media preparation was cancelled", "AbortError");
}

export function formatMediaStorageError(error) {
  if (error?.name === "QuotaExceededError")
    return "Not enough temporary disk space to process this video. Free space and retry.";
  return error?.message || String(error);
}

export function mediaStorageError(error) {
  if (error?.name !== "QuotaExceededError") return error;
  const result = new Error(formatMediaStorageError(error), { cause: error });
  result.name = "QuotaExceededError";
  return result;
}

const storageError = mediaStorageError;

function fileName(name, sequence) {
  if (name == null) return `part-${sequence}.bin`;
  if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name))
    throw new Error("Invalid temporary media filename");
  return name;
}

export async function createMediaStorage(
  taskId,
  { getDirectory = defaultDirectory, signal, retryDelay = defaultRetryDelay } = {},
) {
  checkAbort(signal);
  let root;
  let directory;
  // A random suffix keeps repeated task IDs and concurrent contexts isolated.
  const directoryName = `${taskPrefix(taskId)}${crypto.randomUUID()}`;
  liveDirectories.add(directoryName);
  try {
    root = await (await getDirectory()).getDirectoryHandle(ROOT_NAME, { create: true });
    checkAbort(signal);
    directory = await root.getDirectoryHandle(directoryName, { create: true });
    checkAbort(signal);
  } catch (error) {
    liveDirectories.delete(directoryName);
    if (directory) await root.removeEntry(directoryName, { recursive: true }).catch(() => {});
    throw storageError(error);
  }

  const files = new WeakMap();
  const handles = new Map();
  const writers = new Map();
  const creating = new Set();
  let sequence = 0;
  let closed = false;
  let cleanupPromise;

  function checkOpen() {
    checkAbort(signal);
    if (closed) throw new Error("Temporary media storage has been closed");
  }

  async function createFile(name) {
    checkOpen();
    const filename = fileName(name, ++sequence);
    const operation = (async () => {
      try {
        const handle = await directory.getFileHandle(filename, { create: true });
        checkOpen();
        if ([...writers.values()].some((writer) => writer.filename === filename))
          throw new Error("The temporary media file is already being written");
        const raw = await handle.createWritable({ keepExistingData: false });
        const record = { raw, filename, finish: null };
        writers.set(handle, record);
        handles.set(handle, filename);
        if (closed || signal?.aborted) {
          await raw.abort();
          writers.delete(handle);
          checkOpen();
        }
        const writable = {};
        for (const method of ["write", "seek", "truncate"]) {
          writable[method] = async (...args) => {
            checkOpen();
            if (!writers.has(handle) || record.finish)
              throw new Error("The temporary media file writer has been closed");
            try {
              return await raw[method](...args);
            } catch (error) {
              throw storageError(error);
            }
          };
        }
        writable.close = () => {
          if (record.finish) return record.finish;
          record.finish = (async () => {
            try {
              await raw.close();
              writers.delete(handle);
            } catch (error) {
              // A failed close may still hold a filesystem lock.
              record.finish = null;
              throw storageError(error);
            }
          })();
          return record.finish;
        };
        writable.abort = async (reason) => {
          if (!writers.has(handle)) return;
          if (record.finish) await record.finish.catch(() => {});
          if (!writers.has(handle)) return;
          try {
            await raw.abort(reason);
            writers.delete(handle);
          } catch (error) {
            throw storageError(error);
          }
        };
        return { handle, writable };
      } catch (error) {
        throw storageError(error);
      }
    })();
    creating.add(operation);
    try {
      return await operation;
    } finally {
      creating.delete(operation);
    }
  }

  async function getFile(handle) {
    checkOpen();
    const filename = handles.get(handle);
    if (!filename) throw new Error("The file does not belong to this media task");
    if (writers.has(handle)) throw new Error("Close the temporary media writer before reading it");
    try {
      const file = await handle.getFile();
      checkOpen();
      files.set(file, filename);
      return file;
    } catch (error) {
      throw storageError(error);
    }
  }

  async function remove(file) {
    const filename = files.get(file);
    if (!filename) return false;
    checkOpen();
    if ([...writers.values()].some((writer) => writer.filename === filename))
      throw new Error("Close the temporary media writer before removing it");
    try {
      await directory.removeEntry(filename);
    } catch (error) {
      if (error?.name !== "NotFoundError") throw storageError(error);
    }
    files.delete(file);
    for (const [handle, storedName] of handles)
      if (storedName === filename) handles.delete(handle);
    return true;
  }

  async function writeBytes(bytes) {
    if (!(bytes instanceof Uint8Array)) throw new TypeError("Media bytes must be a Uint8Array");
    const { handle, writable } = await createFile();
    try {
      for (let offset = 0; offset < bytes.byteLength; offset += MEDIA_STORAGE_CHUNK_SIZE) {
        checkOpen();
        await writable.write(bytes.subarray(offset, offset + MEDIA_STORAGE_CHUNK_SIZE));
      }
      checkOpen();
      await writable.close();
      return await getFile(handle);
    } catch (error) {
      await writable.abort(error).catch(() => {});
      throw storageError(error);
    }
  }

  async function concatenate(parts, name) {
    checkOpen();
    // Check before createWritable truncates an explicitly named output file.
    if (name != null && parts.some((part) => files.get(part) === name))
      throw new Error("The assembled media file must differ from its input files");
    const { handle, writable } = await createFile(name);
    const outputName = handles.get(handle);
    try {
      // Do not overwrite an input through an explicit output filename.
      if (parts.some((part) => files.get(part) === outputName))
        throw new Error("The assembled media file must differ from its input files");
      const remaining = new Map();
      for (const part of parts) remaining.set(part, (remaining.get(part) || 0) + 1);
      for (const part of parts) {
        if (!part || typeof part.slice !== "function" || !Number.isSafeInteger(part.size))
          throw new TypeError("Media parts must be files or blobs");
        for (let offset = 0; offset < part.size; offset += MEDIA_STORAGE_CHUNK_SIZE) {
          checkOpen();
          const end = Math.min(offset + MEDIA_STORAGE_CHUNK_SIZE, part.size);
          const bytes = new Uint8Array(await part.slice(offset, end).arrayBuffer());
          checkOpen();
          await writable.write(bytes);
        }
        checkOpen();
        remaining.set(part, remaining.get(part) - 1);
        // Repeated inputs are retained until their final occurrence is copied.
        if (!remaining.get(part)) await remove(part);
      }
      checkOpen();
      await writable.close();
      return await getFile(handle);
    } catch (error) {
      await writable.abort(error).catch(() => {});
      throw storageError(error);
    }
  }

  function cleanup() {
    if (cleanupPromise) return cleanupPromise;
    closed = true;
    cleanupPromise = (async () => {
      try {
        await Promise.allSettled([...creating]);
        const failures = await Promise.allSettled([...writers.entries()].map(async ([handle, writer]) => {
          if (writer.finish) await writer.finish.catch(() => {});
          if (writers.has(handle)) {
            await writer.raw.abort();
            writers.delete(handle);
          }
        }));
        const failure = failures.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
        // A terminated media worker can briefly retain its synchronous OPFS
        // lock. Give that lock time to release before abandoning cleanup.
        for (let attempt = 0; ; attempt++) {
          try {
            await root.removeEntry(directoryName, { recursive: true });
            break;
          } catch (error) {
            if (error?.name === "NotFoundError") break;
            if (!["NoModificationAllowedError", "InvalidStateError"].includes(error?.name) || attempt >= 20)
              throw error;
            await retryDelay(50);
          }
        }
        handles.clear();
        liveDirectories.delete(directoryName);
      } catch (error) {
        // Keep the directory live if a writer still holds a lock; never remove
        // another task's scratch files to recover from a cleanup failure.
        // Clearing the rejected promise permits a later explicit retry while
        // keeping the store closed to new reads and writes.
        cleanupPromise = null;
        throw storageError(error);
      }
    })();
    return cleanupPromise;
  }

  return { directory, directoryName, createFile, getFile, writeBytes, concatenate, remove, cleanup };
}

/** Remove abandoned scratch jobs only; caller supplies tasks from other contexts. */
export async function cleanStaleMediaStorage(
  activeTaskIds = [],
  { getDirectory = defaultDirectory, signal } = {},
) {
  checkAbort(signal);
  let root;
  try {
    root = await (await getDirectory()).getDirectoryHandle(ROOT_NAME);
  } catch (error) {
    if (error?.name === "NotFoundError") return;
    throw storageError(error);
  }
  const activePrefixes = activeTaskIds.map(taskPrefix);
  for await (const [name, handle] of root.entries()) {
    checkAbort(signal);
    if (handle.kind !== "directory" || !/^job-[a-zA-Z0-9_-]+$/.test(name)) continue;
    if (liveDirectories.has(name) || activePrefixes.some((prefix) => name.startsWith(prefix))) continue;
    try {
      await root.removeEntry(name, { recursive: true });
    } catch (error) {
      if (error?.name !== "NotFoundError") throw storageError(error);
    }
  }
}
