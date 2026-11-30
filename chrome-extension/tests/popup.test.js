import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs/promises";
import {
  DEFAULT_PARALLEL_DOWNLOADS,
  MIN_PARALLEL_DOWNLOADS,
  normalizeParallelDownloads,
} from "../lib/download-settings.js";

const popupSource = (
  await fs.readFile(new URL("../popup/popup.js", import.meta.url), "utf8")
).replace(
  /^import\s*\{[\s\S]*?\}\s*from "\.\.\/lib\/download-settings\.js";\r?\n/m,
  "",
);
const downloadSettingsHelpers = {
  DEFAULT_PARALLEL_DOWNLOADS,
  MIN_PARALLEL_DOWNLOADS,
  normalizeParallelDownloads,
};

// Small DOM adapter for the popup's controls, node identity, focus and event handling.
class Element {
  constructor(document) {
    this.document = document;
    this.children = [];
    this.nodes = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this.attributes = new Map();
    this.style = {};
    this.value = "";
    const classes = new Set();
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle(name, force) {
        if (force) classes.add(name);
        else classes.delete(name);
      },
    };
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) || [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  emit(type, event = {}) {
    return Promise.all((this.listeners.get(type) || []).map((fn) => fn(event)));
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  set innerHTML(html) {
    this.children = [];
    this.nodes.clear();
    for (const match of html.matchAll(
      /<(input|select|button|p|div|span)\b([^>]*\bclass="([^"]+)"[^>]*)>/g,
    )) {
      const node = new Element(this.document);
      node.parent = this;
      node.value = match[2].match(/\bvalue="([^"]*)"/)?.[1] || "0";
      for (const name of match[3].split(" ")) {
        node.classList.add(name);
        this.nodes.set(`.${name}`, node);
      }
    }
  }
  querySelector(selector) {
    return this.nodes.get(selector);
  }
  contains(node) {
    return node === this || [...this.nodes.values()].includes(node);
  }
  insertBefore(node, sibling) {
    node.remove();
    const index = sibling
      ? this.children.indexOf(sibling)
      : this.children.length;
    this.children.splice(index, 0, node);
    node.parent = this;
  }
  remove() {
    if (this.parent)
      this.parent.children = this.parent.children.filter(
        (node) => node !== this,
      );
    this.parent = null;
  }
  replaceWith(node) {
    const parent = this.parent;
    const index = parent.children.indexOf(this);
    this.remove();
    parent.children.splice(index, 0, node);
    node.parent = parent;
  }
}

test("popup preserves edits and card identity while updating preparation and download progress", async () => {
  const docEvents = new Map();
  const elements = new Map();
  const document = {
    activeElement: null,
    addEventListener: (type, fn) => docEvents.set(type, fn),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element(document));
      return elements.get(id);
    },
    createElement: () => new Element(document),
  };
  let refresh;
  const timers = [];
  let requests = 0;
  let resolveStart;
  let activeTasks = [];
  const media = {
    hash: "bilibili_test",
    title: "Video title",
    type: "http_playlist",
    is_bilibili: true,
    downloadable: true,
    variants: [
      { key: "1080:avc", height: 1080, downloadable: true },
      { key: "720:avc", height: 720, downloadable: true },
    ],
  };
  const context = vm.createContext({
    ...downloadSettingsHelpers,
    document,
    console,
    URL,
    window: { addEventListener() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: (fn, delay) => {
      timers.push({ fn, delay });
      return timers.length;
    },
    clearTimeout() {},
    setInterval: (fn) => {
      refresh = fn;
      return 1;
    },
    clearInterval() {},
    chrome: {
      tabs: {
        query: async () => [
          { id: 7, url: "https://www.bilibili.com/video/BV1wTpg6ZERF/" },
        ],
      },
      runtime: {
        sendMessage: async (message) => {
          if (message.type === "GET_SETTINGS")
            return { success: true, settings: {} };
          if (message.type === "GET_DOWNLOAD_TASKS")
            return { success: true, activeTasks };
          if (message.type === "GET_TAB_MEDIA")
            return {
              success: true,
              media: [structuredClone(media)],
              activeTasks,
            };
          if (message.type === "START_DOWNLOAD") {
            requests++;
            assert.equal(message.variantKey, "720:avc");
            assert.equal(message.customTitle, "My edited filename");
            return new Promise((resolve) => {
              resolveStart = resolve;
            });
          }
          return { success: true };
        },
      },
    },
  });
  vm.runInContext(popupSource, context);
  await docEvents.get("DOMContentLoaded")();
  const list = document.getElementById("mediaList");
  const card = list.children[0];
  const title = card.querySelector(".media-title-input");
  const picker = card.querySelector(".variant-picker");
  title.value = "My edited filename";
  title.emit("input");
  picker.value = "1";
  picker.emit("change");
  document.activeElement = title;
  media.duration = 60;
  await refresh();
  assert.equal(list.children[0], card);
  assert.equal(title.value, "My edited filename");
  media.downloadable = false;
  await refresh();
  assert.equal(list.children[0], card);
  assert.equal(card.querySelector(".download-btn").disabled, true);
  media.downloadable = true;
  await refresh();
  document.activeElement = null;
  docEvents.get("pointerdown")();
  await refresh();
  assert.equal(list.children[0], card);
  docEvents.get("pointerup")();
  for (const timer of timers.splice(0)) if (timer.delay === 0) timer.fn();
  const updated = list.children[0];
  assert.equal(
    updated.querySelector(".media-title-input").value,
    "My edited filename",
  );
  assert.equal(updated.querySelector(".variant-picker").value, "1");
  const button = updated.querySelector(".download-btn");
  const first = button.emit("click");
  const second = button.emit("click");
  await Promise.resolve();
  assert.equal(requests, 1);
  assert.equal(button.disabled, true);
  activeTasks = [
    { id: "task", tabId: 7, hash: media.hash, status: "preparing", startedAt: 1 },
  ];
  resolveStart({ success: true, task: activeTasks[0] });
  await Promise.all([first, second]);
  await refresh();
  assert.equal(list.children[0], updated);
  assert.equal(button.disabled, true);

  // The card was created before starting the task. It must gain visible progress
  // without being replaced, and an unknown total must never become a fake 0%.
  const progress = updated.querySelector(".progress-container");
  const label = updated.querySelector(".progress-label");
  const percent = updated.querySelector(".progress-percent");
  const details = updated.querySelector(".progress-details");
  const fill = updated.querySelector(".progress-bar-fill");
  const bar = updated.querySelector(".progress-bar-bg");
  assert.equal(progress.classList.contains("hidden"), false);
  assert.equal(label.textContent, "Preparing video and audio...");
  assert.equal(percent.textContent, "");
  assert.equal(fill.classList.contains("indeterminate"), true);
  assert.equal(bar.getAttribute("aria-valuenow"), null);
  document.activeElement = updated.querySelector(".media-title-input");
  activeTasks = [{
    ...activeTasks[0],
    progress: 0,
    preparation: {
      phase: "fetching",
      bytesReceived: 1024 * 1024,
      bytesTotal: null,
      resourcesCompleted: 2,
      resourcesTotal: 10,
    },
  }];
  await refresh();
  assert.equal(list.children[0], updated);
  assert.equal(document.activeElement.value, "My edited filename");
  assert.equal(updated.querySelector(".variant-picker").value, "1");
  assert.equal(label.textContent, "Fetching video and audio...");
  assert.equal(details.textContent, "1.0 MB received · 2 / 10 parts");
  assert.equal(percent.textContent, "");

  activeTasks = [{
    ...activeTasks[0],
    progress: 25,
    preparation: { ...activeTasks[0].preparation, bytesTotal: 4 * 1024 * 1024 },
  }];
  await refresh();
  assert.equal(list.children[0], updated);
  assert.equal(percent.textContent, "25%");
  assert.equal(fill.style.width, "25%");
  assert.equal(fill.classList.contains("indeterminate"), false);
  assert.equal(bar.getAttribute("aria-valuenow"), "25");
  assert.equal(details.textContent, "1.0 MB / 4.0 MB received · 2 / 10 parts");

  activeTasks = [{
    ...activeTasks[0],
    progress: 100,
    preparation: { ...activeTasks[0].preparation, phase: "processing" },
  }];
  await refresh();
  assert.equal(list.children[0], updated);
  assert.equal(label.textContent, "Processing video and audio...");
  assert.equal(percent.textContent, "");
  assert.equal(fill.classList.contains("indeterminate"), true);
  assert.equal(bar.getAttribute("aria-valuenow"), null);
  assert.equal(details.textContent, "1.0 MB received · 2 / 10 parts");

  activeTasks = [{
    ...activeTasks[0],
    preparation: { ...activeTasks[0].preparation, phase: "validating" },
  }];
  await refresh();
  assert.equal(label.textContent, "Checking prepared video...");
  assert.equal(percent.textContent, "");
  assert.equal(fill.classList.contains("indeterminate"), true);

  activeTasks = [{ ...activeTasks[0], status: "downloading", progress: 60 }];
  await refresh();
  assert.equal(list.children[0], updated);
  assert.equal(label.textContent, "Downloading to Chrome...");
  assert.equal(percent.textContent, "60%");
  assert.equal(fill.style.width, "60%");
  assert.equal(fill.classList.contains("indeterminate"), false);
  assert.equal(bar.getAttribute("aria-valuenow"), "60");
  assert.equal(details.classList.contains("hidden"), true);

  activeTasks = [{ ...activeTasks[0], status: "complete" }];
  await refresh();
  assert.equal(list.children[0], updated);
  assert.equal(button.disabled, false);
  assert.equal(progress.classList.contains("hidden"), true);
});

async function popupFixture(state) {
  const docEvents = new Map();
  const elements = new Map();
  const messages = [];
  const timers = [];
  let refresh;
  const document = {
    activeElement: null,
    addEventListener: (type, fn) => docEvents.set(type, fn),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element(document));
      return elements.get(id);
    },
    createElement: () => new Element(document),
  };
  document.getElementById("settingsDrawer").classList.add("hidden");
  const context = vm.createContext({
    ...downloadSettingsHelpers,
    document,
    console,
    URL,
    window: { addEventListener() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout: (fn, delay) => {
      timers.push({ fn, delay });
      return timers.length;
    },
    clearTimeout() {},
    setInterval: (fn) => {
      refresh = fn;
      return 1;
    },
    clearInterval() {},
    chrome: {
      tabs: { query: async () => state.activeTab ? [state.activeTab] : [] },
      runtime: {
        sendMessage: async (message) => {
          messages.push(message);
          if (message.type === "GET_SETTINGS")
            return { success: true, settings: structuredClone(state.settings || {}) };
          if (message.type === "SAVE_SETTINGS") {
            if (state.saveError) throw new Error("Settings storage unavailable");
            if (state.saveResult) return state.saveResult;
            state.settings = structuredClone(message.settings);
            if (state.settings.keep_downloaded_videos === false)
              state.tasks = state.tasks.filter((task) => task.status !== "complete");
            return { success: true };
          }
          if (message.type === "GET_DOWNLOAD_TASKS")
            return state.getTasksHandler
              ? await state.getTasksHandler(message)
              : { success: true, activeTasks: structuredClone(state.tasks) };
          if (message.type === "GET_TAB_MEDIA") {
            assert.equal(message.includeTasks, false);
            if (state.mediaError) throw new Error("Cannot access this page");
            return {
              success: !state.mediaUnavailable,
              media: structuredClone(state.media || []),
              // Current-tab responses must not overwrite global tasks.
              activeTasks: [],
            };
          }
          if (message.type === "ABORT_DOWNLOAD") {
            state.tasks = state.tasks.map((task) => task.id === message.taskId
              ? { ...task, status: "interrupted", error: "Download cancelled" }
              : task);
          }
          if (message.type === "DELETE_DOWNLOAD_TASK") {
            const result = state.deleteHandler
              ? await state.deleteHandler(message)
              : state.deleteResult || { success: true };
            if (result.success)
              state.tasks = state.tasks.filter((task) => task.id !== message.taskId);
            return result;
          }
          if (message.type === "RETRIEVE_DOWNLOAD") {
            const result = state.retrieveHandler
              ? await state.retrieveHandler(message)
              : state.retrieveResult || { success: true };
            if (result.fileMissing)
              state.tasks = state.tasks.map((task) => task.id === message.taskId
                ? { ...task, fileMissing: true }
                : task);
            return result;
          }
          return { success: true, settings: {} };
        },
      },
    },
  });
  vm.runInContext(popupSource, context);
  await docEvents.get("DOMContentLoaded")();
  return {
    document,
    messages,
    refresh: () => refresh(),
    element: (id) => document.getElementById(id),
    pointerDown: () => docEvents.get("pointerdown")(),
    pointerUp() {
      docEvents.get("pointerup")();
      for (const timer of timers.splice(0)) if (timer.delay === 0) timer.fn();
    },
  };
}

const globalTask = {
  id: "source-download",
  tabId: 7,
  hash: "source-video",
  filename: "Videos/My source video.mp4",
  pageUrl: "https://video.example/watch/123",
  status: "preparing",
  startedAt: 100,
  preparation: {
    phase: "fetching",
    bytesReceived: 1024 * 1024,
    bytesTotal: 4 * 1024 * 1024,
    resourcesCompleted: 2,
    resourcesTotal: 8,
  },
  progress: 25,
};

test("downloads stay visible and cancellable when navigation clears media, another tab is active, or the source tab closes", async () => {
  const state = {
    activeTab: { id: 7, url: globalTask.pageUrl },
    media: [{
      hash: globalTask.hash,
      title: "Source video",
      type: "m3u8_playlist",
      variants: [{ key: "video", downloadable: true }],
    }],
    tasks: [structuredClone(globalTask)],
  };
  const ui = await popupFixture(state);
  const list = ui.element("downloadList");
  const card = list.children[0];
  assert.equal(ui.element("mediaList").children.length, 1);
  assert.equal(ui.element("downloadsSection").classList.contains("hidden"), false);
  assert.equal(card.querySelector(".download-filename").textContent, globalTask.filename);
  assert.equal(card.querySelector(".download-source").textContent, "video.example");
  assert.equal(card.querySelector(".progress-percent").textContent, "25%");

  // Navigation removes page detections, while the existing task keeps progressing.
  state.activeTab = { id: 7, url: "https://unrelated.example/" };
  state.media = [];
  state.tasks[0].progress = 50;
  state.tasks[0].preparation.bytesReceived = 2 * 1024 * 1024;
  await ui.refresh();
  assert.equal(ui.element("mediaList").children.length, 0);
  assert.equal(ui.element("emptyState").classList.contains("hidden"), false);
  assert.equal(ui.element("tabDomain").textContent, "unrelated.example");
  assert.equal(list.children[0], card);
  assert.equal(card.querySelector(".progress-percent").textContent, "50%");
  assert.equal(card.querySelector(".download-source").textContent, "video.example");

  // The source tab no longer needs to exist or be the current tab.
  state.activeTab = { id: 42, url: "https://other.example/" };
  state.tasks[0].status = "downloading";
  state.tasks[0].progress = 70;
  await ui.refresh();
  assert.equal(list.children[0], card);
  assert.equal(card.querySelector(".progress-label").textContent, "Downloading to Chrome...");
  assert.equal(card.querySelector(".progress-percent").textContent, "70%");
  assert.equal(ui.messages.filter((message) => message.type === "GET_TAB_MEDIA").at(-1).tabId, 42);

  await card.querySelector(".cancel-btn").emit("click");
  assert.equal(ui.messages.filter((message) => message.type === "ABORT_DOWNLOAD").at(-1).taskId, globalTask.id);
  assert.equal(card.querySelector(".task-status").textContent, "Download cancelled");
  assert.equal(card.querySelector(".cancel-btn").classList.contains("hidden"), true);
  assert.equal(card.querySelector(".progress-container").classList.contains("hidden"), true);

  // Closing/reopening the popup reads task state independently from the active page.
  const reopened = await popupFixture(state);
  const reopenedCard = reopened.element("downloadList").children[0];
  assert.equal(reopenedCard.dataset.taskId, globalTask.id);
  assert.equal(reopenedCard.querySelector(".task-status").textContent, "Download cancelled");
});

test("global downloads refresh without an active tab and when the current page is restricted or media retrieval fails", async () => {
  const state = {
    activeTab: { id: 42, url: "chrome://extensions/" },
    mediaUnavailable: true,
    tasks: [structuredClone(globalTask)],
  };
  const ui = await popupFixture(state);
  const list = ui.element("downloadList");
  const card = list.children[0];
  assert.equal(ui.element("mediaList").children.length, 0);
  assert.equal(card.querySelector(".progress-percent").textContent, "25%");
  assert.equal(ui.messages.some((message) => message.type === "RESCAN_TAB"), false);

  state.mediaError = true;
  state.tasks[0].progress = 60;
  await ui.refresh();
  assert.equal(list.children[0], card);
  assert.equal(card.querySelector(".progress-percent").textContent, "60%");

  state.activeTab = null;
  state.tasks[0].status = "complete";
  const mediaRequests = ui.messages.filter((message) => message.type === "GET_TAB_MEDIA").length;
  await ui.refresh();
  assert.equal(ui.messages.filter((message) => message.type === "GET_TAB_MEDIA").length, mediaRequests);
  assert.equal(list.children[0], card);
  assert.equal(card.querySelector(".task-status").textContent, "Download complete");
  assert.equal(ui.element("downloadsSection").classList.contains("hidden"), false);

  const reopened = await popupFixture(state);
  assert.equal(reopened.element("downloadList").children[0].querySelector(".task-status").textContent, "Download complete");
});

test("downloads keep separate task IDs and show every running and retained finished task", async () => {
  const state = {
    activeTab: { id: 42, url: "https://other.example/" },
    tasks: [
      { ...globalTask, id: "first", filename: "<script>first.mp4", startedAt: 10 },
      { ...globalTask, id: "second", startedAt: 20, status: "downloading", progress: 40 },
      ...Array.from({ length: 7 }, (_, index) => ({
        ...globalTask,
        id: `finished-${index}`,
        status: index % 2 ? "interrupted" : "complete",
        error: "Network unavailable",
        startedAt: 30 + index,
      })),
    ],
  };
  const ui = await popupFixture(state);
  const list = ui.element("downloadList");
  assert.equal(list.children.length, 9);
  assert.equal(ui.element("downloadCountBadge").textContent, "2 active");
  const first = list.children.find((card) => card.dataset.taskId === "first");
  const second = list.children.find((card) => card.dataset.taskId === "second");
  assert.equal(first.querySelector(".download-filename").textContent, "<script>first.mp4");
  assert.equal(second.querySelector(".progress-percent").textContent, "40%");
  assert.equal(list.children.some((card) => card.dataset.taskId === "finished-0"), true);
  assert.equal(list.children.some((card) => card.dataset.taskId === "finished-1"), true);
  await first.querySelector(".cancel-btn").emit("click");
  assert.equal(ui.messages.filter((message) => message.type === "ABORT_DOWNLOAD").at(-1).taskId, "first");
  assert.equal(state.tasks.find((task) => task.id === "second").status, "downloading");
  assert.equal(list.children[0], second);
  assert.equal(ui.element("downloadCountBadge").textContent, "1 active");
});

test("downloads continue updating stable nodes during a pointer interaction and clearing detections does not clear tasks", async () => {
  const state = {
    activeTab: { id: 7, url: globalTask.pageUrl },
    tasks: [structuredClone(globalTask)],
  };
  const ui = await popupFixture(state);
  const card = ui.element("downloadList").children[0];
  ui.pointerDown();
  state.tasks[0].progress = 45;
  state.tasks.push({ ...globalTask, id: "new", startedAt: 200 });
  await ui.refresh();
  assert.equal(ui.element("downloadList").children[0], card);
  assert.equal(card.querySelector(".progress-percent").textContent, "45%");
  assert.equal(ui.element("downloadList").children.length, 1);
  ui.pointerUp();
  assert.equal(ui.element("downloadList").children.length, 2);
  await ui.element("clearBtn").emit("click");
  assert.equal(ui.element("downloadList").children.length, 2);
  assert.equal(card.querySelector(".progress-percent").textContent, "45%");
});

test("download history actions reflect completion and saved-file availability", async () => {
  const ui = await popupFixture({
    tasks: [
      { ...globalTask, id: "running", status: "downloading" },
      { ...globalTask, id: "saved", status: "complete", browserId: 0 },
      { ...globalTask, id: "missing", status: "complete", browserId: 11, fileMissing: true },
      { ...globalTask, id: "legacy", status: "complete", browserId: null },
      { ...globalTask, id: "failed", status: "interrupted", error: "Network unavailable" },
    ],
  });
  const cards = new Map(ui.element("downloadList").children.map((card) => [card.dataset.taskId, card]));
  const running = cards.get("running");
  assert.equal(running.querySelector(".cancel-btn").classList.contains("hidden"), false);
  assert.equal(running.querySelector(".delete-task-btn").classList.contains("hidden"), true);
  assert.equal(running.querySelector(".retrieve-btn").classList.contains("hidden"), true);
  for (const id of ["saved", "missing", "legacy", "failed"]) {
    const card = cards.get(id);
    assert.equal(card.querySelector(".cancel-btn").classList.contains("hidden"), true);
    assert.equal(card.querySelector(".delete-task-btn").classList.contains("hidden"), false);
  }
  assert.equal(cards.get("saved").querySelector(".retrieve-btn").classList.contains("hidden"), false);
  assert.equal(cards.get("saved").querySelector(".retrieve-btn").disabled, false);
  assert.equal(cards.get("missing").querySelector(".retrieve-btn").disabled, true);
  assert.equal(cards.get("legacy").querySelector(".retrieve-btn").disabled, true);
  assert.equal(cards.get("failed").querySelector(".retrieve-btn").classList.contains("hidden"), true);
  await running.querySelector(".delete-task-btn").emit("click");
  await running.querySelector(".retrieve-btn").emit("click");
  await cards.get("missing").querySelector(".retrieve-btn").emit("click");
  await cards.get("legacy").querySelector(".retrieve-btn").emit("click");
  assert.equal(ui.messages.some((message) => ["DELETE_DOWNLOAD_TASK", "RETRIEVE_DOWNLOAD"].includes(message.type)), false);
});

test("deleting a history entry persists after reopening and preserves other downloads", async () => {
  const state = {
    tasks: [
      { ...globalTask, id: "remove-me", status: "complete", browserId: 11 },
      { ...globalTask, id: "keep-me", status: "complete", browserId: 12 },
      { ...globalTask, id: "running", status: "downloading" },
      { ...globalTask, id: "failed", status: "interrupted" },
    ],
  };
  const ui = await popupFixture(state);
  const card = ui.element("downloadList").children.find((node) => node.dataset.taskId === "remove-me");
  const beforeRefresh = ui.messages.filter((message) => message.type === "GET_DOWNLOAD_TASKS").length;
  await card.querySelector(".delete-task-btn").emit("click");
  const request = ui.messages.find((message) => message.type === "DELETE_DOWNLOAD_TASK");
  assert.equal(request.taskId, "remove-me");
  assert.equal(ui.messages.some((message) => message.type === "ABORT_DOWNLOAD"), false);
  assert.equal(ui.messages.filter((message) => message.type === "GET_DOWNLOAD_TASKS").length > beforeRefresh, true);
  assert.deepEqual(ui.element("downloadList").children.map((node) => node.dataset.taskId).sort(), ["failed", "keep-me", "running"]);
  assert.equal(state.tasks.find((task) => task.id === "running").status, "downloading");
  const reopened = await popupFixture(state);
  assert.deepEqual(reopened.element("downloadList").children.map((node) => node.dataset.taskId).sort(), ["failed", "keep-me", "running"]);
});

test("history actions block repeated clicks and retain their busy state through refresh", async () => {
  for (const [selector, type, handler] of [
    [".delete-task-btn", "DELETE_DOWNLOAD_TASK", "deleteHandler"],
    [".retrieve-btn", "RETRIEVE_DOWNLOAD", "retrieveHandler"],
  ]) {
    let finish;
    const state = {
      tasks: [{ ...globalTask, id: "saved", status: "complete", browserId: 11 }],
      [handler]: () => new Promise((resolve) => { finish = resolve; }),
    };
    const ui = await popupFixture(state);
    const card = ui.element("downloadList").children[0];
    const button = card.querySelector(selector);
    const first = button.emit("click");
    const duplicate = button.emit("click");
    await Promise.resolve();
    assert.equal(button.disabled, true);
    assert.equal(ui.messages.filter((message) => message.type === type).length, 1);
    await ui.refresh();
    assert.equal(ui.element("downloadList").children[0], card);
    assert.equal(button.disabled, true);
    const afterRefresh = button.emit("click");
    assert.equal(ui.messages.filter((message) => message.type === type).length, 1);
    finish({ success: true });
    await Promise.all([first, duplicate, afterRefresh]);
    if (type === "RETRIEVE_DOWNLOAD") assert.equal(button.disabled, false);
  }
});

test("a stale poll cannot restore deleted history or re-enable retrieval of a missing file", async () => {
  for (const [selector, handler, result] of [
    [".delete-task-btn", "deleteHandler", { success: true }],
    [".retrieve-btn", "retrieveHandler", { success: false, fileMissing: true, error: "Saved file unavailable" }],
  ]) {
    let finishAction;
    let finishPoll;
    const state = {
      tasks: [{ ...globalTask, id: "saved", status: "complete", browserId: 11 }],
      [handler]: () => new Promise((resolve) => { finishAction = resolve; }),
    };
    const ui = await popupFixture(state);
    const card = ui.element("downloadList").children[0];
    const button = card.querySelector(selector);
    const action = button.emit("click");
    const staleTasks = structuredClone(state.tasks);
    state.getTasksHandler = () => new Promise((resolve) => { finishPoll = resolve; });
    const poll = ui.refresh();
    await Promise.resolve();
    await Promise.resolve();
    finishAction(result);
    await action;
    if (selector === ".delete-task-btn")
      assert.equal(ui.element("downloadList").children.length, 0);
    else
      assert.equal(button.disabled, true);
    finishPoll({ success: true, activeTasks: staleTasks });
    await poll;
    if (selector === ".delete-task-btn") {
      assert.equal(ui.element("downloadList").children.length, 0);
    } else {
      assert.equal(ui.element("downloadList").children[0], card);
      assert.equal(button.disabled, true);
      await button.emit("click");
      assert.equal(ui.messages.filter((message) => message.type === "RETRIEVE_DOWNLOAD").length, 1);
    }
  }
});

test("retrieve targets the saved task without starting another download", async () => {
  const state = {
    tasks: [
      { ...globalTask, id: "older", status: "complete", browserId: 11, startedAt: 100 },
      { ...globalTask, id: "newer", status: "complete", browserId: 12, startedAt: 200 },
    ],
  };
  const ui = await popupFixture(state);
  const older = ui.element("downloadList").children.find((card) => card.dataset.taskId === "older");
  await older.querySelector(".retrieve-btn").emit("click");
  assert.equal(ui.messages.find((message) => message.type === "RETRIEVE_DOWNLOAD").taskId, "older");
  assert.equal(ui.messages.some((message) => message.type === "START_DOWNLOAD"), false);
  assert.equal(ui.element("toast").textContent, "Saved video shown in its folder");
  assert.equal(ui.element("downloadList").children.length, 2);
  const reopened = await popupFixture(state);
  assert.equal(reopened.element("downloadList").children.length, 2);
});

test("missing saved files report an error and refresh retrieval availability without deleting history", async () => {
  const state = {
    tasks: [{ ...globalTask, id: "saved", status: "complete", browserId: 11 }],
    retrieveResult: { success: false, error: "The downloaded file is no longer available", fileMissing: true },
  };
  const ui = await popupFixture(state);
  const card = ui.element("downloadList").children[0];
  const button = card.querySelector(".retrieve-btn");
  await button.emit("click");
  assert.equal(ui.element("toast").textContent, state.retrieveResult.error);
  assert.equal(ui.element("downloadList").children[0], card);
  assert.equal(button.disabled, true);
  assert.equal(card.querySelector(".delete-task-btn").disabled, false);
  assert.equal(ui.messages.some((message) => message.type === "DELETE_DOWNLOAD_TASK"), false);
  await button.emit("click");
  assert.equal(ui.messages.filter((message) => message.type === "RETRIEVE_DOWNLOAD").length, 1);
});

test("failed history actions preserve entries and allow retry", async () => {
  const state = {
    tasks: [{ ...globalTask, id: "saved", status: "complete", browserId: 11 }],
    deleteResult: { success: false, error: "Unable to update saved history" },
    retrieveHandler: async () => { throw new Error("Browser unavailable"); },
  };
  const ui = await popupFixture(state);
  const card = ui.element("downloadList").children[0];
  const deleteButton = card.querySelector(".delete-task-btn");
  await deleteButton.emit("click");
  assert.equal(ui.element("toast").textContent, state.deleteResult.error);
  assert.equal(ui.element("downloadList").children[0], card);
  assert.equal(deleteButton.disabled, false);
  const retrieveButton = card.querySelector(".retrieve-btn");
  await retrieveButton.emit("click");
  assert.equal(ui.element("toast").textContent.length > 0, true);
  assert.equal(retrieveButton.disabled, false);
  assert.equal(ui.element("downloadList").children[0], card);
  state.deleteResult = { success: true };
  await deleteButton.emit("click");
  assert.equal(ui.element("downloadList").children.length, 0);
});

test("settings show the default parallel download count and load a saved value", async () => {
  const defaults = await popupFixture({ tasks: [] });
  assert.equal(defaults.element("parallelDownloads").value, "4");
  assert.equal(defaults.element("keepDownloadedVideos").checked, true);
  assert.equal(defaults.element("settingsDrawer").classList.contains("hidden"), true);
  await defaults.element("settingsBtn").emit("click");
  assert.equal(defaults.element("settingsDrawer").classList.contains("hidden"), false);

  const customized = await popupFixture({
    tasks: [],
    settings: { hls_parallel_downloads: 32 },
  });
  assert.equal(customized.element("parallelDownloads").value, "32");
});

test("the history retention setting saves, reopens and removes only completed entries", async () => {
  const state = {
    tasks: [
      { ...globalTask, id: "saved", status: "complete", browserId: 11 },
      { ...globalTask, id: "running", status: "downloading" },
      { ...globalTask, id: "failed", status: "interrupted", error: "Network unavailable" },
    ],
    settings: { save_as: true, hls_parallel_downloads: 8 },
  };
  const ui = await popupFixture(state);
  assert.equal(ui.element("keepDownloadedVideos").checked, true);
  ui.element("keepDownloadedVideos").checked = false;
  await ui.element("saveSettingsBtn").emit("click");
  const saved = ui.messages.find((message) => message.type === "SAVE_SETTINGS");
  assert.equal(saved.settings.keep_downloaded_videos, false);
  assert.equal(saved.settings.save_as, true);
  assert.equal(saved.settings.hls_parallel_downloads, 8);
  // Wait for the refresh triggered by a successful settings save.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ui.element("downloadList").children.map((card) => card.dataset.taskId).sort(), ["failed", "running"]);
  const reopened = await popupFixture(state);
  assert.equal(reopened.element("keepDownloadedVideos").checked, false);
  assert.deepEqual(reopened.element("downloadList").children.map((card) => card.dataset.taskId).sort(), ["failed", "running"]);
  reopened.element("keepDownloadedVideos").checked = true;
  await reopened.element("saveSettingsBtn").emit("click");
  assert.equal(state.settings.keep_downloaded_videos, true);
});

test("disabling history retention immediately hides completed entries and ignores a stale poll", async () => {
  const state = {
    tasks: [
      { ...globalTask, id: "saved", status: "complete", browserId: 11 },
      { ...globalTask, id: "running", status: "downloading" },
      { ...globalTask, id: "failed", status: "interrupted", error: "Network unavailable" },
    ],
  };
  const ui = await popupFixture(state);
  const staleTasks = structuredClone(state.tasks);
  let finishPoll;
  state.getTasksHandler = () => new Promise((resolve) => { finishPoll = resolve; });
  const poll = ui.refresh();
  await Promise.resolve();
  await Promise.resolve();
  ui.element("keepDownloadedVideos").checked = false;
  await ui.element("saveSettingsBtn").emit("click");
  assert.deepEqual(ui.element("downloadList").children.map((card) => card.dataset.taskId).sort(), ["failed", "running"]);
  finishPoll({ success: true, activeTasks: staleTasks });
  await poll;
  assert.deepEqual(ui.element("downloadList").children.map((card) => card.dataset.taskId).sort(), ["failed", "running"]);
});

test("saving parallel downloads preserves other settings and loads them when the popup reopens", async () => {
  const state = {
    tasks: [],
    settings: {
      preferred_quality: 720,
      preferred_av_muxer: "mkv",
      naming_template: "%hostname-%title",
      download_subdir: "Videos",
      save_as: true,
      hls_parallel_downloads: 4,
    },
  };
  const ui = await popupFixture(state);
  await ui.element("settingsBtn").emit("click");
  ui.element("parallelDownloads").value = "100";
  await ui.element("saveSettingsBtn").emit("click");
  const saved = ui.messages.find((message) => message.type === "SAVE_SETTINGS");
  assert.equal(saved.settings.hls_parallel_downloads, 100);
  assert.equal(typeof saved.settings.hls_parallel_downloads, "number");
  assert.equal(saved.settings.preferred_quality, 720);
  assert.equal(saved.settings.preferred_av_muxer, "mkv");
  assert.equal(saved.settings.naming_template, "%hostname-%title");
  assert.equal(saved.settings.download_subdir, "Videos");
  assert.equal(saved.settings.save_as, true);
  assert.equal(saved.settings.keep_downloaded_videos, true);
  assert.equal(ui.element("settingsDrawer").classList.contains("hidden"), true);
  assert.equal(ui.element("toast").textContent, "Settings saved successfully!");

  const reopened = await popupFixture(state);
  assert.equal(reopened.element("parallelDownloads").value, "100");
  assert.equal(reopened.element("prefQuality").value, 720);
  assert.equal(reopened.element("prefMuxer").value, "mkv");
  assert.equal(reopened.element("namingTemplate").value, "%hostname-%title");
  assert.equal(reopened.element("downloadSubdir").value, "Videos");
  assert.equal(reopened.element("saveAsPrompt").checked, true);
});

test("parallel downloads reject empty, fractional and nonpositive values and accept positive whole numbers without an upper limit", async () => {
  const ui = await popupFixture({ tasks: [] });
  await ui.element("settingsBtn").emit("click");
  const input = ui.element("parallelDownloads");
  for (const value of ["", " ", "0", "-1", "1.5", "NaN", "Infinity"]) {
    input.value = value;
    await input.emit("input");
    assert.equal(input.getAttribute("aria-invalid"), null);
    await ui.element("saveSettingsBtn").emit("click");
    assert.equal(input.getAttribute("aria-invalid"), "true");
    assert.equal(ui.element("settingsDrawer").classList.contains("hidden"), false);
    assert.equal(ui.element("toast").textContent, "Enter a positive whole number for parallel segment downloads.");
  }
  assert.equal(ui.messages.some((message) => message.type === "SAVE_SETTINGS"), false);

  for (const value of ["1", "16", "32", "100", "100000000000000000000", "1e20"]) {
    await ui.element("settingsBtn").emit("click");
    input.value = value;
    await input.emit("input");
    await ui.element("saveSettingsBtn").emit("click");
    assert.equal(input.getAttribute("aria-invalid"), null);
    assert.equal(ui.messages.filter((message) => message.type === "SAVE_SETTINGS").at(-1).settings.hls_parallel_downloads, Number(value));
    assert.equal(ui.element("settingsDrawer").classList.contains("hidden"), true);
  }
});

test("settings stay open and show an error when the background rejects or fails to save", async () => {
  const state = {
    tasks: [],
    saveResult: { success: false, error: "Invalid parallel download count" },
  };
  const ui = await popupFixture(state);
  await ui.element("settingsBtn").emit("click");
  ui.element("parallelDownloads").value = "6";
  await ui.element("saveSettingsBtn").emit("click");
  assert.equal(ui.element("settingsDrawer").classList.contains("hidden"), false);
  assert.equal(ui.element("toast").textContent, "Invalid parallel download count");

  state.saveResult = { success: false };
  await ui.element("saveSettingsBtn").emit("click");
  assert.equal(ui.element("settingsDrawer").classList.contains("hidden"), false);
  assert.equal(ui.element("toast").textContent, "Failed to save settings");

  state.saveError = true;
  await ui.element("saveSettingsBtn").emit("click");
  assert.equal(ui.element("settingsDrawer").classList.contains("hidden"), false);
  assert.equal(ui.element("toast").textContent, "Failed to save settings");
});
