/** Readable download coordinator reconstructed from the shipped 10.6.1.2 package.
 * Source: extension/service/main.js:7648-7703, 9336-9529, 10835-10924.
 * This module has no import-time browser effects. Original terms, entitlement,
 * DRM, and factory/build gates remain external: policyGuard must authorize each
 * task, and ensureWorker must integrate the original approved factory boundary.
 */

export const DOWNLOAD_CHANNEL = "worker_service";
export const SERVICE_TO_WORKER = 2;
export const WORKER_TO_SERVICE = 3;

const RULE_HEADERS = [
  /^Sec-/i,
  /^Cookie$/i,
  /^Date$/i,
  /^Origin$/i,
  /^Referer$/i,
];
const OMIT_HEADERS = [
  /Range/i,
  /^Proxy-/i,
  /^User-Agent$/i,
  /^Accept-Charset$/i,
  /^Accept-Encoding$/i,
  /^Access-Control-Request-Headers$/i,
  /^Access-Control-Request-Method$/i,
  /^Connection$/i,
  /^Content-Length$/i,
  /^DNT$/i,
  /^Expect$/i,
  /^Keep-Alive$/i,
  /^Permissions-Policy$/i,
  /^TE$/i,
  /^Trailer$/i,
  /^Transfer-Encoding$/i,
  /^Upgrade$/i,
  /^Via$/i,
  /^Host/i,
];

export class DownloadPolicyError extends Error {
  constructor(
    message = "An integrated policy guard must authorize this download",
  ) {
    super(message);
    this.name = "DownloadPolicyError";
  }
}

export async function authorizeDownload(policyGuard, task, context = {}) {
  if (typeof policyGuard !== "function") throw new DownloadPolicyError();
  const decision = await policyGuard(task, context);
  if (decision !== true && decision?.allowed !== true) {
    throw new DownloadPolicyError(
      decision?.reason || "Download was denied by the integrated policy guard",
    );
  }
}

/** Source Bm/Hm/Zs split: omit forbidden names, move special names to DNR. */
export function splitRequestHeaders(headers, { jsfetch = false } = {}) {
  const fetchHeaders = new Headers();
  const ruleHeaders = new Headers();
  for (const [name, value] of new Headers(headers || [])) {
    if (OMIT_HEADERS.some((pattern) => pattern.test(name))) continue;
    const special = RULE_HEADERS.some((pattern) => pattern.test(name));
    if (special || jsfetch) ruleHeaders.set(name, value);
    if (!special) fetchHeaders.set(name, value);
  }
  return { fetchHeaders, ruleHeaders };
}

/** Session rules are scoped to the caller's URL filters and always removable. */
export async function installHeaderRules(
  dnr,
  urlFilters,
  headers,
  { allocateRuleId, initiatorDomains, priority = 1 } = {},
) {
  const requestHeaders = [...new Headers(headers || [])].map(
    ([header, value]) => ({
      operation: "set",
      header,
      value,
    }),
  );
  const filters = [...new Set(urlFilters)];
  if (!requestHeaders.length || !filters.length)
    return { ids: [], remove: async () => {} };
  if (!dnr?.updateSessionRules)
    throw new Error("declarativeNetRequest.updateSessionRules is required");
  const existing = dnr.getSessionRules ? await dnr.getSessionRules() : [];
  const used = new Set(existing.map((rule) => rule.id));
  const ids = filters.map(() => {
    let id;
    for (let attempt = 0; attempt < 128; attempt++) {
      id = allocateRuleId
        ? allocateRuleId()
        : Math.ceil(Math.random() * 100000000);
      if (!used.has(id)) break;
    }
    if (used.has(id))
      throw new Error("Unable to allocate a unique DNR rule ID");
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647)
      throw new Error("Invalid DNR rule ID");
    used.add(id);
    return id;
  });
  await dnr.updateSessionRules({
    addRules: filters.map((urlFilter, index) => ({
      id: ids[index],
      priority,
      action: { type: "modifyHeaders", requestHeaders },
      condition: {
        urlFilter,
        resourceTypes: ["xmlhttprequest"],
        ...(initiatorDomains ? { initiatorDomains } : {}),
      },
    })),
  });
  let removed = false;
  return {
    ids,
    async remove() {
      if (!removed) {
        await dnr.updateSessionRules({ removeRuleIds: ids });
        removed = true;
      }
    },
  };
}

export function downloadFilename(task) {
  const basename = String(task.good_basename || "");
  const extension = String(task.extension || "");
  const subdir = String(task.subdir || "").replaceAll("\\", "/");
  const directories = subdir.split("/").filter(Boolean);
  if (
    !basename ||
    /[\\/]/.test(basename) ||
    basename === "." ||
    basename === ".." ||
    !/^[A-Za-z0-9]+$/.test(extension) ||
    directories.some((part) => part === "." || part === "..") ||
    subdir.startsWith("/") ||
    /^[A-Za-z]:/.test(subdir)
  ) {
    throw new Error("Task must contain a safe relative download filename");
  }
  return [...directories, `${basename}.${extension}`].join("/");
}

/** Wait for the actual Chrome download terminal state before removing its blob. */
export function waitForBrowserDownload(downloads, id) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      downloads.onChanged.removeListener(onChanged);
      error ? reject(error) : resolve(value);
    };
    const inspect = async () => {
      try {
        const [item] = await downloads.search({ id });
        if (!item)
          return finish(new Error("Browser download ID was not found"));
        if (item.state === "complete") finish(null, item.filename);
        else if (item.error || item.state === "interrupted") {
          const error = new Error(item.error || "Download was interrupted");
          error.interrupt_reason = item.error;
          finish(error);
        }
      } catch (error) {
        finish(error);
      }
    };
    const onChanged = (change) => {
      if (change.id === id && (change.error || change.state)) void inspect();
    };
    downloads.onChanged.addListener(onChanged);
    void inspect(); // Covers completion before the listener was installed.
  });
}

const userAbort = () => ({
  user_abort: true,
  e4XX_5XX_failure: false,
  other_failure: false,
  percentage_incomplete: false,
});

/** Explicitly created service adapter; injected APIs can be mocked in tests.
 * queueTask(run, download_id, is_youtube, context) must return run's plain result.
 * encodeTask/decodeMessage can adapt the source's __serde_tag representation.
 * headerUrlFilters must supply segment/init/key URLs for an injected stream engine;
 * this essence does not fetch manifests to discover those filters.
 */
export function createDownloadCoordinator({
  api,
  channel,
  channelFactory = (name) => new BroadcastChannel(name),
  ensureWorker,
  policyGuard,
  queueTask = (run) => run(),
  getDirectory,
  encodeTask = (task) => task,
  decodeMessage = (message) => message,
  headerUrlFilters = (task) =>
    [task.url, task.url_audio].filter(Boolean).map(String),
  onProgress = () => {},
  onCleanupError = () => {},
  readinessTimeoutMs = 10000,
  supportsIncognito = false,
} = {}) {
  if (!api?.downloads)
    throw new Error("Chromium downloads API must be injected");
  const ownsChannel = !channel;
  channel ||= channelFactory(DOWNLOAD_CHANNEL);
  const pending = new Map();
  const active = new Map();
  let disposed = false;
  let readiness;
  let cancelReadiness;
  const send = (name, data) =>
    channel.postMessage({ channel: SERVICE_TO_WORKER, msg: { name, data } });
  const listener = (event) => {
    if (event.data?.channel !== WORKER_TO_SERVICE) return;
    const message = decodeMessage(event.data.msg);
    if (message?.name === "download_progress") onProgress(message.data);
    const waiter = pending.get(message?.data?.download_id);
    if (
      waiter &&
      (message.name === "download_result" || message.name === "download_error")
    ) {
      pending.delete(message.data.download_id);
      if (message.name === "download_error") {
        const error = new Error(
          message.data.error?.message || String(message.data.error),
        );
        error.details = message.data.error;
        waiter.reject(error);
      } else waiter.resolve(message.data);
    }
  };
  channel.addEventListener("message", listener);

  async function ensureReady() {
    if (disposed) throw new Error("Download coordinator is disposed");
    if (readiness) return readiness;
    readiness = (async () => {
      if (ensureWorker) await ensureWorker();
      else {
        if (!api.offscreen?.createDocument)
          throw new Error("An approved worker/factory adapter is required");
        try {
          await api.offscreen.createDocument({
            url: "/factory/factory.html",
            reasons: [api.offscreen.Reason?.WORKERS || "WORKERS"],
            justification: "Needed to create workers",
          });
        } catch (error) {
          if (
            error.message !== "Only a single offscreen document may be created."
          )
            throw error;
        }
      }
      if (disposed) throw new Error("Download coordinator is disposed");
      await new Promise((resolve, reject) => {
        const finish = (error) => {
          clearTimeout(timer);
          channel.removeEventListener("message", readyListener);
          cancelReadiness = undefined;
          error ? reject(error) : resolve();
        };
        const readyListener = (event) => {
          if (
            event.data?.channel === WORKER_TO_SERVICE &&
            event.data.msg?.name === "is_ready_success"
          )
            finish();
        };
        const timer = setTimeout(
          () => finish(new Error("Timed out waiting for the worker to start")),
          readinessTimeoutMs,
        );
        cancelReadiness = () =>
          finish(new Error("Download coordinator is disposed"));
        channel.addEventListener("message", readyListener);
        send("is_ready", null);
      });
    })().finally(() => {
      readiness = undefined;
    });
    return readiness;
  }

  async function requestWorker(task) {
    if (pending.has(task.download_id))
      throw new Error("Duplicate active download ID");
    return new Promise((resolve, reject) => {
      pending.set(task.download_id, { resolve, reject });
      try {
        send("download", { download_args: encodeTask(task) });
      } catch (error) {
        pending.delete(task.download_id);
        reject(error);
      }
    });
  }

  async function cleanup(result) {
    if (result.internal_bloburl)
      send("revoke_blob_url", { blob_url: result.internal_bloburl });
    if (result.internal_filename) {
      if (!getDirectory)
        throw new Error("An OPFS directory adapter is required for cleanup");
      await (await getDirectory()).removeEntry(result.internal_filename);
    }
  }

  async function saveBlob(task, result, context = {}) {
    await authorizeDownload(policyGuard, task, context);
    if (!result.internal_bloburl)
      throw new Error("Worker did not provide a blob URL");
    const options = {
      url: result.internal_bloburl,
      filename: downloadFilename(task),
      conflictAction: "uniquify",
      saveAs: Boolean(task.save_as),
    };
    if (supportsIncognito && context.incognito) options.incognito = true;
    const started = Date.now();
    const id = await api.downloads.download(options);
    const state = active.get(task.download_id);
    if (state) {
      state.browserId = id;
      if (state.aborted) await api.downloads.cancel(id);
    }
    const path = await waitForBrowserDownload(api.downloads, id);
    return {
      aborted_no_partial: false,
      ending_reason: result.ending_reason,
      browser_download_id: id,
      path,
      browser_downloads_duration_ms: Date.now() - started,
    };
  }

  async function download(task, context = {}) {
    if (disposed) throw new Error("Download coordinator is disposed");
    if (!task?.download_id || active.has(task.download_id))
      throw new Error("A unique download_id is required");
    // Fail closed before starting an offscreen document or mutating header rules.
    await authorizeDownload(policyGuard, task, context);
    if (disposed) throw new Error("Download coordinator is disposed");
    if (active.has(task.download_id))
      throw new Error("Duplicate active download ID");
    if (!getDirectory)
      throw new Error(
        "An OPFS directory adapter is required for download cleanup",
      );
    downloadFilename(task);
    const state = { aborted: false };
    active.set(task.download_id, state);
    let result;
    try {
      result = await queueTask(
        async () => {
          if (state.aborted)
            return {
              download_id: task.download_id,
              aborted_no_partial: true,
              ending_reason: userAbort(),
            };
          await authorizeDownload(policyGuard, task, context); // Policy may change while queued.
          await ensureReady();
          if (state.aborted)
            return {
              download_id: task.download_id,
              aborted_no_partial: true,
              ending_reason: userAbort(),
            };
          const { fetchHeaders, ruleHeaders } = splitRequestHeaders(
            task.headers,
            { jsfetch: Boolean(task.will_use_jsfetch) },
          );
          const rules = await installHeaderRules(
            api.declarativeNetRequest,
            headerUrlFilters(task),
            ruleHeaders,
          );
          try {
            if (state.aborted)
              return {
                download_id: task.download_id,
                aborted_no_partial: true,
                ending_reason: userAbort(),
              };
            result = await requestWorker({
              ...task,
              url: String(task.url),
              url_audio: task.url_audio ? String(task.url_audio) : undefined,
              headers: [...fetchHeaders],
            });
            return result;
          } finally {
            await rules.remove();
          }
        },
        task.download_id,
        Boolean(task.is_youtube),
        context,
      );
      if (result.aborted_no_partial) return result;
      if (state.aborted)
        return { aborted_no_partial: true, ending_reason: userAbort() };
      return await saveBlob(task, result, context);
    } catch (error) {
      if (
        error.interrupt_reason === "USER_CANCELED" ||
        error.message === "Download canceled by the user"
      ) {
        return { aborted_no_partial: true, ending_reason: userAbort() };
      }
      throw error;
    } finally {
      if (result?.internal_filename || result?.internal_bloburl) {
        try {
          await cleanup(result);
        } catch (error) {
          onCleanupError(error, result);
        }
      }
      active.delete(task.download_id);
      if (disposed && ownsChannel && active.size === 0) channel.close();
    }
  }

  function abort(downloadId) {
    const state = active.get(downloadId);
    if (!state) return false;
    state.aborted = true;
    send("abort_download", { download_id: downloadId });
    if (state.browserId !== undefined)
      void Promise.resolve(api.downloads.cancel(state.browserId)).catch(
        onCleanupError,
      );
    return true;
  }

  function dispose() {
    for (const id of active.keys()) abort(id);
    disposed = true;
    cancelReadiness?.();
    for (const waiter of pending.values())
      waiter.reject(new Error("Download coordinator is disposed"));
    pending.clear();
    channel.removeEventListener("message", listener);
    if (ownsChannel && active.size === 0) channel.close();
  }

  return { download, abort, ensureReady, saveBlob, dispose };
}
