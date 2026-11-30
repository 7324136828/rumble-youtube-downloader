/**
 * ClipFeed Companion - Popup Script
 * Coordinates UI display, filtering, smart ranking, download initiation, and
 * ClipFeed library/stream/live actions (all network work runs in the service
 * worker; the popup only exchanges runtime messages).
 */

import {
  DEFAULT_PARALLEL_DOWNLOADS,
  MIN_PARALLEL_DOWNLOADS,
  normalizeParallelDownloads,
} from "../lib/download-settings.js";

document.addEventListener("DOMContentLoaded", async () => {
  // DOM Elements
  const tabDomainEl = document.getElementById("tabDomain");
  const mediaListEl = document.getElementById("mediaList");
  const downloadsSectionEl = document.getElementById("downloadsSection");
  const downloadListEl = document.getElementById("downloadList");
  const downloadCountBadgeEl = document.getElementById("downloadCountBadge");
  const emptyStateEl = document.getElementById("emptyState");
  const searchInputEl = document.getElementById("searchInput");
  const sortSelectEl = document.getElementById("sortSelect");
  const itemCountBadgeEl = document.getElementById("itemCountBadge");
  const rescanBtn = document.getElementById("rescanBtn");
  const rescanEmptyBtn = document.getElementById("rescanEmptyBtn");
  const clearBtn = document.getElementById("clearBtn");
  const settingsBtn = document.getElementById("settingsBtn");
  const settingsDrawer = document.getElementById("settingsDrawer");
  const closeSettingsBtn = document.getElementById("closeSettingsBtn");
  const saveSettingsBtn = document.getElementById("saveSettingsBtn");
  const toastEl = document.getElementById("toast");

  // Settings Fields
  const prefQualityEl = document.getElementById("prefQuality");
  const prefMuxerEl = document.getElementById("prefMuxer");
  const parallelDownloadsEl = document.getElementById("parallelDownloads");
  const namingTemplateEl = document.getElementById("namingTemplate");
  const downloadSubdirEl = document.getElementById("downloadSubdir");
  const saveAsPromptEl = document.getElementById("saveAsPrompt");
  const keepDownloadedVideosEl = document.getElementById("keepDownloadedVideos");

  // ClipFeed elements
  const clipfeedSectionEl = document.getElementById("clipfeedSection");
  const clipfeedDotEl = document.getElementById("clipfeedDot");
  const clipfeedAddressEl = document.getElementById("clipfeedAddress");
  const clipfeedMessageEl = document.getElementById("clipfeedMessage");
  const clipfeedSettingsBtn = document.getElementById("clipfeedSettingsBtn");
  const clipfeedSettingsEl = document.getElementById("clipfeedSettings");
  const clipfeedBackendUrlEl = document.getElementById("clipfeedBackendUrl");
  const clipfeedFrontendUrlEl = document.getElementById("clipfeedFrontendUrl");
  const clipfeedQualityEl = document.getElementById("clipfeedQuality");
  const clipfeedEnabledEl = document.getElementById("clipfeedEnabled");
  const clipfeedDetectBtn = document.getElementById("clipfeedDetectBtn");
  const clipfeedSaveBtn = document.getElementById("clipfeedSaveBtn");
  const clipfeedPageActionsEl = document.getElementById("clipfeedPageActions");
  const clipfeedSavePageBtn = document.getElementById("clipfeedSavePageBtn");
  const clipfeedStreamPageBtn = document.getElementById("clipfeedStreamPageBtn");
  const clipfeedWatchLiveBtn = document.getElementById("clipfeedWatchLiveBtn");
  const clipfeedRecordLiveBtn = document.getElementById("clipfeedRecordLiveBtn");
  const clipfeedStreamsSectionEl = document.getElementById("clipfeedStreamsSection");
  const clipfeedStreamListEl = document.getElementById("clipfeedStreamList");
  const clipfeedStreamCountEl = document.getElementById("clipfeedStreamCount");
  if (keepDownloadedVideosEl) keepDownloadedVideosEl.checked = true;
  if (parallelDownloadsEl)
    parallelDownloadsEl.value = String(DEFAULT_PARALLEL_DOWNLOADS);

  // Local State
  let currentTab = null;
  let allMedia = [];
  let currentSort = "SMART";
  let activeDownloads = new Map();
  let downloadTasks = new Map();
  let mediaSnapshot = null;
  let keepDownloadedVideos = true;
  const edits = new Map();
  const pendingDownloads = new Set();
  const pendingTaskActions = new Set();
  const deletedTaskIds = new Set();
  const knownMissingTaskIds = new Set();
  let refreshPending = false;
  let pointerDown = false;
  const DEFAULT_CLIPFEED_URL = "http://127.0.0.1:8000";
  let clipfeed = {
    settings: { backendUrl: DEFAULT_CLIPFEED_URL, frontendUrl: "", defaultQuality: "best", enabled: true },
    connected: false,
    checked: false,
    error: null,
    frontendUrl: "",
    lastAction: null,
  };
  let clipfeedSessions = [];
  let clipfeedNotice = null;
  let clipfeedStatusPending = false;
  let clipfeedStreamsPending = false;
  const pendingClipFeed = new Set();
  document.addEventListener(
    "pointerdown",
    () => {
      pointerDown = true;
    },
    true,
  );
  const finishPointer = () => {
    pointerDown = false;
    // Let the click finish before changing any cards.
    setTimeout(() => {
      renderDownloads();
      renderMediaList();
    }, 0);
  };
  document.addEventListener("pointerup", finishPointer, true);
  document.addEventListener("pointercancel", finishPointer, true);
  mediaListEl.addEventListener("focusout", () =>
    setTimeout(() => renderMediaList(), 0),
  );

  // Helper: Format bytes to human readable string
  function formatBytes(bytes) {
    if (!bytes || Number.isNaN(bytes) || bytes <= 0) return null;
    const units = ["B", "KB", "MB", "GB"];
    let size = bytes;
    let unitIdx = 0;
    while (size >= 1024 && unitIdx < units.length - 1) {
      size /= 1024;
      unitIdx++;
    }
    return `${size.toFixed(1)} ${units[unitIdx]}`;
  }

  // Helper: Format duration seconds to mm:ss
  function formatDuration(sec) {
    if (!sec || sec === "unknown") return null;
    if (sec === "live") return "LIVE";
    const total = Math.round(Number(sec));
    if (Number.isNaN(total) || total <= 0) return null;
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${s < 10 ? "0" : ""}${s}`;
  }

  function describeProgress(task) {
    const preparing = task?.status === "preparing";
    const preparation = preparing ? task.preparation : null;
    const phase = preparation?.phase;
    const label = preparing
      ? phase === "fetching"
        ? "Fetching video and audio..."
        : phase === "assembling"
          ? "Assembling temporary media files..."
          : phase === "processing"
            ? "Processing video and audio..."
            : phase === "validating"
              ? "Checking prepared video..."
              : phase === "uploading"
                ? "Uploading to ClipFeed..."
                : "Preparing video and audio..."
      : task?.status === "downloading"
        ? "Downloading to Chrome..."
        : "Starting download...";
    // Fetching has a percentage only when the full byte total is known.
    // Media processing and validation do not provide measurable percentages.
    const measurable = preparing
      ? ["fetching", "uploading"].includes(phase) && preparation.bytesTotal > 0
      : task?.status === "downloading";
    const percent = measurable && Number.isFinite(task?.progress)
      ? Math.min(100, Math.max(0, task.progress))
      : null;
    const details = [];
    if (preparation && Number.isFinite(preparation.bytesReceived)) {
      const received = formatBytes(preparation.bytesReceived) || "0 B";
      details.push(
        phase === "uploading"
          ? `${received} / ${formatBytes(preparation.bytesTotal) || "?"} uploaded`
          : phase === "fetching" && preparation.bytesTotal > 0
            ? `${received} / ${formatBytes(preparation.bytesTotal)} received`
            : `${received} received`,
      );
    }
    if (preparation && phase !== "uploading" &&
        Number.isFinite(preparation.resourcesCompleted)) {
      details.push(
        preparation.resourcesTotal > 0
          ? `${preparation.resourcesCompleted} / ${preparation.resourcesTotal} parts`
          : `${preparation.resourcesCompleted} parts fetched`,
      );
    }
    return { label, percent, details: details.join(" · ") };
  }

  // Helper: Show toast notification
  let toastTimer = null;
  function showToast(message) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.add("hidden");
    }, 2500);
  }

  function inFlight(task) {
    return ["starting", "preparing", "downloading"].includes(task?.status);
  }

  // Media belongs to the current page; downloads belong to the extension.
  async function refreshCurrentTab() {
    let tab = null;
    try {
      [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    } catch (err) {
      console.debug("Failed to query active tab:", err);
    }
    if (tab?.id !== currentTab?.id || tab?.url !== currentTab?.url) {
      allMedia = [];
      mediaSnapshot = null;
    }
    currentTab = tab || null;
    let domain = "Current Page";
    try {
      domain = new URL(tab.url).hostname || "Current Page";
    } catch {
      /* No active tab, or a browser page without a hostname. */
    }
    tabDomainEl.textContent = domain;
    updateActiveDownloads();
  }

  function updateActiveDownloads() {
    activeDownloads.clear();
    for (const task of downloadTasks.values()) {
      if (task.tabId != null && task.tabId !== currentTab?.id) continue;
      const previous = activeDownloads.get(task.hash);
      if (
        !previous ||
        (inFlight(task) && !inFlight(previous)) ||
        (inFlight(task) === inFlight(previous) &&
          (task.startedAt || 0) >= (previous.startedAt || 0))
      )
        activeDownloads.set(task.hash, task);
    }
  }

  await refreshCurrentTab();

  // Load user settings
  async function loadSettings() {
    try {
      const res = await chrome.runtime.sendMessage({ type: "GET_SETTINGS" });
      if (res?.success && res.settings) {
        const s = res.settings;
        keepDownloadedVideos = s.keep_downloaded_videos !== false;
        if (prefQualityEl) prefQualityEl.value = s.preferred_quality || "1080";
        if (prefMuxerEl) prefMuxerEl.value = s.preferred_av_muxer || "mp4";
        if (parallelDownloadsEl)
          parallelDownloadsEl.value = String(
            normalizeParallelDownloads(s.hls_parallel_downloads),
          );
        if (namingTemplateEl)
          namingTemplateEl.value = s.naming_template || "%title";
        if (downloadSubdirEl) downloadSubdirEl.value = s.download_subdir || "";
        if (saveAsPromptEl) saveAsPromptEl.checked = Boolean(s.save_as);
        if (keepDownloadedVideosEl)
          keepDownloadedVideosEl.checked = keepDownloadedVideos;
      }
    } catch (err) {
      console.debug("Failed to load settings:", err);
    }
  }

  // Fetch and display media for active tab
  async function refreshMedia() {
    if (refreshPending) return;
    refreshPending = true;

    try {
      await refreshCurrentTab();
      const [downloadsResult, mediaResult] = await Promise.allSettled([
        chrome.runtime.sendMessage({ type: "GET_DOWNLOAD_TASKS" }),
        currentTab?.id != null
          ? chrome.runtime.sendMessage({
              type: "GET_TAB_MEDIA",
              tabId: currentTab.id,
              pageUrl: currentTab.url,
              sortMode: currentSort,
              includeTasks: false,
            })
          : Promise.resolve({ success: true, media: [] }),
      ]);
      if (downloadsResult.status === "fulfilled" && downloadsResult.value?.success) {
        downloadTasks = new Map(
          (downloadsResult.value.activeTasks || [])
            .filter((task) => !deletedTaskIds.has(task.id) &&
              (keepDownloadedVideos || task.status !== "complete"))
            .map((task) => [task.id, knownMissingTaskIds.has(task.id)
              ? { ...task, fileMissing: true }
              : task]),
        );
        updateActiveDownloads();
      }
      if (mediaResult.status === "fulfilled") {
        const response = mediaResult.value;
        const media = response?.success ? response.media || [] : [];
        const snapshot = JSON.stringify(media);
        if (snapshot !== mediaSnapshot) {
          mediaSnapshot = snapshot;
          allMedia = media;
        }
      }
      renderDownloads();
      renderMediaList();
      renderClipFeed();
    } catch (err) {
      console.error("Error fetching media list:", err);
    } finally {
      refreshPending = false;
    }
  }

  function updateProgress(card, task, busy) {
    const status = card.querySelector(".task-status");
    status.textContent =
      task?.status === "interrupted"
        ? task.error || "Download interrupted"
        : task?.status === "complete"
          ? task.destination === "clipfeed"
            ? "Saved to the ClipFeed library"
            : task.fileMissing === true
              ? "Download complete · Saved file unavailable"
              : "Download complete"
          : "";
    status.classList.toggle("hidden", !status.textContent);
    card.querySelector(".progress-container").classList.toggle("hidden", !busy);
    const display = describeProgress(task);
    card.querySelector(".progress-label").textContent = display.label;
    card.querySelector(".progress-percent").textContent =
      display.percent == null ? "" : `${display.percent}%`;
    const bar = card.querySelector(".progress-bar-bg");
    const fill = card.querySelector(".progress-bar-fill");
    bar.setAttribute("aria-label", display.label);
    fill.classList.toggle("indeterminate", display.percent == null);
    fill.style.width = display.percent == null ? "35%" : `${display.percent}%`;
    if (display.percent == null) bar.removeAttribute("aria-valuenow");
    else bar.setAttribute("aria-valuenow", String(display.percent));
    const details = card.querySelector(".progress-details");
    details.textContent = display.details;
    details.classList.toggle("hidden", !display.details);
  }

  function renderDownloads() {
    const sorted = [...downloadTasks.values()].sort(
      (a, b) => (b.startedAt || 0) - (a.startedAt || 0),
    );
    const running = sorted.filter(inFlight);
    const recent = sorted.filter((task) => !inFlight(task));
    const visibleTasks = [...running, ...recent];
    if (!pointerDown)
      downloadsSectionEl.classList.toggle("hidden", visibleTasks.length === 0);
    downloadCountBadgeEl.textContent = running.length
      ? `${running.length} active`
      : `${recent.length} recent`;
    const oldCards = new Map(
      [...downloadListEl.children].map((card) => [card.dataset.taskId, card]),
    );
    const visibleIds = new Set(visibleTasks.map((task) => task.id));
    if (!pointerDown)
      for (const [id, card] of oldCards) if (!visibleIds.has(id)) card.remove();
    visibleTasks.forEach((task, position) => {
      let card = oldCards.get(task.id);
      if (!card && pointerDown) return;
      if (!card) {
        card = document.createElement("div");
        card.className = "download-card";
        card.dataset.taskId = task.id;
        card.innerHTML = `
          <div class="download-card-header">
            <div class="download-info">
              <p class="download-filename"></p>
              <p class="download-source"></p>
            </div>
            <div class="download-actions">
              <button class="btn secondary-btn cancel-btn" title="Cancel this download">Cancel</button>
              <button class="btn secondary-btn retrieve-btn hidden" title="Show the saved video in its folder">Retrieve</button>
              <button class="btn secondary-btn delete-task-btn hidden" title="Delete this download's information. The saved file is kept.">Delete</button>
            </div>
          </div>
          <div class="progress-container hidden">
            <div class="progress-header">
              <span class="progress-label"></span>
              <span class="progress-percent"></span>
            </div>
            <div class="progress-bar-bg" role="progressbar" aria-valuemin="0" aria-valuemax="100">
              <div class="progress-bar-fill"></div>
            </div>
            <p class="progress-details hidden"></p>
          </div>
          <p class="task-status hidden" role="status"></p>
        `;
        card.querySelector(".cancel-btn").addEventListener("click", async () => {
          if (!inFlight(downloadTasks.get(task.id))) return;
          const button = card.querySelector(".cancel-btn");
          if (button.disabled) return;
          button.disabled = true;
          try {
            const result = await chrome.runtime.sendMessage({
              type: "ABORT_DOWNLOAD",
              taskId: task.id,
            });
            if (!result?.success)
              showToast(result?.error || "Unable to cancel download");
            await refreshMedia();
          } catch {
            showToast("Unable to cancel download");
          } finally {
            button.disabled = false;
          }
        });
        card.querySelector(".retrieve-btn").addEventListener("click", () =>
          handleTaskAction(task.id, "RETRIEVE_DOWNLOAD"),
        );
        card.querySelector(".delete-task-btn").addEventListener("click", () =>
          handleTaskAction(task.id, "DELETE_DOWNLOAD_TASK"),
        );
      }
      card.querySelector(".download-filename").textContent =
        task.filename || "Video download";
      let source = "Source page unavailable";
      try {
        source = new URL(task.pageUrl).hostname || source;
      } catch {
        /* Older saved tasks may have no source page URL. */
      }
      card.querySelector(".download-source").textContent =
        task.destination === "clipfeed" ? `${source} → ClipFeed` : source;
      card.querySelector(".cancel-btn").classList.toggle("hidden", !inFlight(task));
      const retrieveButton = card.querySelector(".retrieve-btn");
      const deleteButton = card.querySelector(".delete-task-btn");
      const complete = task.status === "complete";
      const terminal = complete || task.status === "interrupted";
      const toClipFeed = task.destination === "clipfeed";
      const unavailable = toClipFeed
        ? !task.clipfeedVideoId
        : task.fileMissing === true || task.browserId == null;
      retrieveButton.classList.toggle("hidden", !complete);
      retrieveButton.disabled = pendingTaskActions.has(task.id) || unavailable;
      if (toClipFeed) retrieveButton.textContent = "Open in ClipFeed";
      retrieveButton.title = toClipFeed
        ? unavailable
          ? "ClipFeed did not report the saved video."
          : "Open the saved video in the ClipFeed app"
        : unavailable
          ? "The saved file is unavailable. Download the video again from its source page."
          : "Show the saved video in its folder";
      deleteButton.classList.toggle("hidden", !terminal);
      deleteButton.disabled = pendingTaskActions.has(task.id);
      updateProgress(card, task, inFlight(task));
      if (!pointerDown && downloadListEl.children[position] !== card)
        downloadListEl.insertBefore(card, downloadListEl.children[position] || null);
    });
  }

  async function handleTaskAction(taskId, type) {
    const task = downloadTasks.get(taskId);
    if (!task || pendingTaskActions.has(taskId)) return;
    if (type === "RETRIEVE_DOWNLOAD") {
      const unavailable = task.destination === "clipfeed"
        ? !task.clipfeedVideoId
        : task.fileMissing === true || task.browserId == null;
      if (task.status !== "complete" || unavailable) return;
    } else if (!["complete", "interrupted"].includes(task.status)) return;

    pendingTaskActions.add(taskId);
    renderDownloads();
    try {
      const result = await chrome.runtime.sendMessage({ type, taskId });
      if (result?.success) {
        if (type === "DELETE_DOWNLOAD_TASK") {
          // Ignore an older polling response that arrives after this deletion.
          deletedTaskIds.add(taskId);
          downloadTasks.delete(taskId);
          updateActiveDownloads();
          renderDownloads();
          renderMediaList();
          showToast("Download information deleted");
        } else showToast(task.destination === "clipfeed"
          ? "Opened in ClipFeed"
          : "Saved video shown in its folder");
      } else {
        if (result?.fileMissing === true) {
          knownMissingTaskIds.add(taskId);
          const currentTask = downloadTasks.get(taskId);
          if (currentTask) currentTask.fileMissing = true;
        }
        showToast(result?.error || (type === "DELETE_DOWNLOAD_TASK"
          ? "Unable to delete download information"
          : "Unable to retrieve the saved video"));
      }
      await refreshMedia();
    } catch {
      showToast(type === "DELETE_DOWNLOAD_TASK"
        ? "Unable to delete download information"
        : "Unable to retrieve the saved video");
    } finally {
      pendingTaskActions.delete(taskId);
      renderDownloads();
      renderMediaList();
    }
  }

  // Render media card items
  function renderMediaList() {
    if (pointerDown) return;
    const filterText = (searchInputEl?.value || "").trim().toLowerCase();
    const filtered = allMedia.filter((item) => {
      if (!filterText) return true;
      const title = (item.title || "").toLowerCase();
      const type = (item.type || "").toLowerCase();
      const ext = (item.extension || "").toLowerCase();
      return (
        title.includes(filterText) ||
        type.includes(filterText) ||
        ext.includes(filterText)
      );
    });

    itemCountBadgeEl.textContent = String(filtered.length);

    if (filtered.length === 0) {
      mediaListEl.innerHTML = "";
      emptyStateEl.classList.remove("hidden");
      return;
    }

    emptyStateEl.classList.add("hidden");
    const oldCards = new Map(
      [...mediaListEl.children].map((card) => [card.dataset.hash, card]),
    );
    const visible = new Set(filtered.map((media) => media.hash));
    for (const [hash, card] of oldCards) if (!visible.has(hash)) card.remove();

    filtered.forEach((media, position) => {
      const snapshot = JSON.stringify(media);
      const oldCard = oldCards.get(media.hash);
      const activeTask = activeDownloads.get(media.hash);
      const busy =
        pendingDownloads.has(media.hash) ||
        ["starting", "preparing", "downloading"].includes(activeTask?.status);
      if (
        oldCard &&
        (oldCard.dataset.snapshot === snapshot ||
          oldCard.contains(document.activeElement))
      ) {
        oldCard.media = media;
        oldCard.updateStatus(busy, activeTask);
        if (
          !oldCard.contains(document.activeElement) &&
          mediaListEl.children[position] !== oldCard
        )
          mediaListEl.insertBefore(
            oldCard,
            mediaListEl.children[position] || null,
          );
        return;
      }
      const card = document.createElement("div");
      card.className = "media-card";
      card.dataset.hash = media.hash;
      card.dataset.snapshot = snapshot;
      card.media = media;

      const durationStr = formatDuration(media.duration);
      const isM3U8 = media.type.includes("m3u8");
      const isDASH = media.type.includes("mpd");
      const formatLabel =
        media.platform ||
        (media.is_youtube
          ? "YouTube"
          : media.is_bilibili
            ? "Bilibili"
            : isM3U8
              ? "HLS"
              : isDASH
                ? "DASH"
                : (media.extension || "MP4").toUpperCase());

      // Find primary variant
      const variants = media.variants || [];
      const primaryVariant = variants[0] || {};
      const sizeStr = formatBytes(primaryVariant.size);
      const resStr = primaryVariant.height ? `${primaryVariant.height}p` : null;

      // Thumbnail element
      let thumbHtml = "";
      if (media.thumbnail_url) {
        thumbHtml = `<img src="${escapeHtml(media.thumbnail_url)}" alt="Thumbnail" class="thumb-img">`;
      } else {
        thumbHtml = `
          <div class="thumb-fallback">
            <svg viewBox="0 0 24 24" width="28" height="28" stroke="currentColor" stroke-width="1.5" fill="none">
              <polygon points="5 3 19 12 5 21 5 3"/>
            </svg>
          </div>
        `;
      }

      // Variant selector dropdown if multiple qualities
      let variantSelectHtml = "";
      if (variants.length > 1) {
        variantSelectHtml = `
          <select class="variant-picker" title="Select Resolution">
            ${variants
              .map(
                (v, idx) => `
              <option value="${idx}">
                ${v.height ? `${v.height}p` : `Stream ${idx + 1}`} ${escapeHtml(v.codecs?.split(".")[0] || "")} ${v.size ? `(${formatBytes(v.size)})` : ""} ${v.downloadable === false ? "(unavailable)" : ""}
              </option>`,
              )
              .join("")}
          </select>
        `;
      }

      // Check if download is in progress

      card.innerHTML = `
        <div class="media-card-main">
          <div class="thumb-container">
            ${thumbHtml}
            <span class="format-pill">${formatLabel}</span>
            ${durationStr ? `<span class="duration-pill">${durationStr}</span>` : ""}
          </div>
          <div class="media-info">
            <input type="text" class="media-title-input" value="${escapeHtml(media.title)}" title="Click to rename" spellcheck="false">
            <div class="media-meta-row">
              ${resStr ? `<span class="meta-chip">${resStr}</span>` : ""}
              ${sizeStr ? `<span class="meta-chip">${sizeStr}</span>` : ""}
              ${variantSelectHtml}
            </div>
          </div>
        </div>

        ${media.detection_note ? `<p class="detection-note">${escapeHtml(media.detection_note)}</p>` : ""}

          <div class="progress-container hidden">
            <div class="progress-header">
              <span class="progress-label"></span>
              <span class="progress-percent"></span>
            </div>
            <div class="progress-bar-bg" role="progressbar" aria-valuemin="0" aria-valuemax="100">
              <div class="progress-bar-fill"></div>
            </div>
            <p class="progress-details hidden"></p>
          </div>
        <p class="task-status hidden" role="status"></p>

        <div class="card-actions">
          <button class="btn secondary-btn cancel-btn hidden" title="Cancel this download">Cancel</button>
          <button class="btn secondary-btn copy-url-btn" title="Copy stream URL" data-url="${escapeHtml(media.url || "")}">
            <svg viewBox="0 0 24 24" width="12" height="12" stroke="currentColor" stroke-width="2" fill="none">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
            </svg>
            Copy URL
          </button>
          <button class="btn secondary-btn audio-btn" title="Download audio as M4A">
            <svg viewBox="0 0 24 24" width="12" height="12" stroke="currentColor" stroke-width="2" fill="none">
              <path d="M9 18V5l12-2v13"/>
              <circle cx="6" cy="18" r="3"/>
              <circle cx="18" cy="16" r="3"/>
            </svg>
            Audio
          </button>
          <button class="btn primary-btn download-btn" title="Download video file">
            <svg viewBox="0 0 24 24" width="12" height="12" stroke="currentColor" stroke-width="2" fill="none">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
              <polyline points="7 10 12 15 17 10"/>
              <line x1="12" y1="15" x2="12" y2="3"/>
            </svg>
            Download
          </button>
        </div>
        <div class="clipfeed-card-actions">
          <button class="btn secondary-btn clipfeed-send-btn" title="Save this video in the ClipFeed library">Send to ClipFeed</button>
          <button class="btn secondary-btn clipfeed-stream-btn" title="Watch now through ClipFeed while it streams">Stream</button>
          <button class="btn primary-btn clipfeed-live-btn hidden" title="Watch this live stream through ClipFeed">Watch live via ClipFeed</button>
          <button class="btn secondary-btn clipfeed-record-btn hidden" title="Record this live stream into the ClipFeed library">Record live to ClipFeed</button>
        </div>
      `;

      // Attach event listeners to card buttons
      const titleInput = card.querySelector(".media-title-input");
      const variantPicker = card.querySelector(".variant-picker");
      const downloadBtn = card.querySelector(".download-btn");
      const audioBtn = card.querySelector(".audio-btn");
      const copyUrlBtn = card.querySelector(".copy-url-btn");
      const cancelBtn = card.querySelector(".cancel-btn");
      const edit = edits.get(media.hash);
      if (edit?.title != null) titleInput.value = edit.title;
      if (variantPicker && edit?.variantKey != null) {
        const index = variants.findIndex(
          (v) => String(v.key) === String(edit.variantKey),
        );
        if (index >= 0) variantPicker.value = String(index);
      }
      const rememberEdit = () =>
        edits.set(media.hash, {
          title: titleInput.value,
          variantKey: variants[Number(variantPicker?.value || 0)]?.key,
        });
      titleInput.addEventListener("input", rememberEdit);
      variantPicker?.addEventListener("change", rememberEdit);
      let cardBusy = busy;
      const selectedVariant = () => {
        const entry = variants[Number(variantPicker?.value || 0)];
        return (card.media?.variants || []).find(
          (current) => String(current.key) === String(entry?.key),
        );
      };
      const updateDownloadAvailability = () => {
        const index = variantPicker ? Number(variantPicker.value) : 0;
        const current = card.media || media;
        const variant = selectedVariant();
        downloadBtn.disabled =
          cardBusy ||
          current.downloadable === false ||
          !variant ||
          variant.downloadable === false;
        audioBtn.disabled =
          cardBusy ||
          current.audio_downloadable === false ||
          current.downloadable === false ||
          !variant ||
          variant.audio_downloadable === false;
        downloadBtn.title =
          variant?.download_reason ||
          (variant
            ? "Download video file"
            : "This quality is no longer available. Rescan.");
        audioBtn.title =
          variant?.audio_download_reason || "Download audio as M4A";
      };
      const clipfeedButtons = {
        send: card.querySelector(".clipfeed-send-btn"),
        stream: card.querySelector(".clipfeed-stream-btn"),
        live: card.querySelector(".clipfeed-live-btn"),
        record: card.querySelector(".clipfeed-record-btn"),
      };
      const clipfeedRow = card.querySelector(".clipfeed-card-actions");
      card.updateClipFeed = () => {
        const current = card.media || media;
        const state = clipfeedCardState(current, cardBusy);
        clipfeedRow?.classList.toggle("hidden", !state.visible);
        for (const [name, button] of Object.entries(clipfeedButtons)) {
          if (!button) continue;
          const action = state.actions[name];
          button.classList.toggle("hidden", !action.shown);
          button.disabled = !action.enabled;
          button.title = action.title;
        }
      };
      card.updateStatus = (isBusy, task) => {
        cardBusy = isBusy;
        cancelBtn.classList.toggle("hidden", !isBusy || !task?.id);
        card.taskId = isBusy ? task?.id : null;
        updateDownloadAvailability();
        updateProgress(card, task, isBusy);
        card.updateClipFeed();
      };
      const selectedKey = () =>
        variants[Number(variantPicker?.value || 0)]?.key;
      const cardTitle = () => titleInput.value.trim() || media.title;
      clipfeedButtons.send?.addEventListener("click", () =>
        clipfeedMediaAction(card, "CLIPFEED_SEND_MEDIA", {
          variantKey: selectedKey(),
          customTitle: cardTitle(),
        }),
      );
      clipfeedButtons.stream?.addEventListener("click", () =>
        clipfeedMediaAction(card, "CLIPFEED_STREAM_MEDIA", {
          variantKey: selectedKey(),
          customTitle: cardTitle(),
          record: false,
        }),
      );
      clipfeedButtons.live?.addEventListener("click", () =>
        clipfeedMediaAction(card, "CLIPFEED_STREAM_MEDIA", {
          variantKey: selectedKey(),
          customTitle: cardTitle(),
          record: false,
        }),
      );
      clipfeedButtons.record?.addEventListener("click", () =>
        clipfeedMediaAction(card, "CLIPFEED_STREAM_MEDIA", {
          variantKey: selectedKey(),
          customTitle: cardTitle(),
          record: true,
        }),
      );
      card.updateStatus(busy, activeTask);
      updateDownloadAvailability();
      variantPicker?.addEventListener("change", updateDownloadAvailability);
      cancelBtn.addEventListener("click", async () => {
        if (!card.taskId) return;
        try {
          const result = await chrome.runtime.sendMessage({
            type: "ABORT_DOWNLOAD",
            taskId: card.taskId,
          });
          if (!result?.success)
            showToast(result?.error || "Unable to cancel download");
          await refreshMedia();
        } catch {
          showToast("Unable to cancel download");
        }
      });

      downloadBtn.addEventListener("click", async () => {
        const variantIndex = variantPicker ? Number(variantPicker.value) : 0;
        const customTitle = titleInput.value.trim() || media.title;
        await triggerDownload(
          media.hash,
          variantIndex,
          customTitle,
          false,
          variants[variantIndex]?.key,
        );
      });

      audioBtn.addEventListener("click", async () => {
        const variantIndex = variantPicker ? Number(variantPicker.value) : 0;
        const customTitle = titleInput.value.trim() || media.title;
        await triggerDownload(
          media.hash,
          variantIndex,
          customTitle,
          true,
          variants[variantIndex]?.key,
        );
      });

      copyUrlBtn.addEventListener("click", async () => {
        const index = variantPicker ? Number(variantPicker.value) : 0;
        const urlToCopy = selectedVariant()?.url || card.media?.url || "";
        if (urlToCopy) {
          try {
            await navigator.clipboard.writeText(urlToCopy);
            showToast("Video URL copied to clipboard!");
          } catch {
            showToast("Failed to copy URL");
          }
        }
      });

      if (oldCard) oldCard.replaceWith(card);
      if (mediaListEl.children[position] !== card)
        mediaListEl.insertBefore(card, mediaListEl.children[position] || null);
    });
  }

  // Helper to escape HTML attributes/text
  function escapeHtml(str) {
    if (!str) return "";
    return String(str)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  // Trigger download via background coordinator
  async function triggerDownload(
    hash,
    variantIndex,
    customTitle,
    audioOnly,
    variantKey,
  ) {
    if (!currentTab?.id || pendingDownloads.has(hash)) return;
    pendingDownloads.add(hash);
    renderMediaList();

    try {
      showToast(
        audioOnly
          ? "Extracting audio download..."
          : "Starting video download...",
      );
      const res = await chrome.runtime.sendMessage({
        type: "START_DOWNLOAD",
        tabId: currentTab.id,
        hash,
        variantIndex,
        variantKey,
        customTitle,
        audioOnly,
      });

      if (res?.success && res.task) {
        downloadTasks.set(res.task.id, res.task);
        updateActiveDownloads();
        renderDownloads();
        renderMediaList();
        showToast(
          res.duplicate
            ? "This download is already in progress"
            : res.task.status === "preparing"
              ? "Preparing video and audio..."
              : "Download added to Chrome!",
        );
      } else {
        showToast(`Download failed: ${res?.error || "Unknown error"}`);
      }
    } catch (err) {
      console.error("Download trigger error:", err);
      showToast("Download failed to start");
    } finally {
      pendingDownloads.delete(hash);
      renderMediaList();
    }
  }

  // ---------------------------------------------------------------------
  // ClipFeed
  // ---------------------------------------------------------------------

  function clipfeedEnabled() {
    return clipfeed.settings?.enabled !== false;
  }

  function isWebPage(url) {
    return /^https?:\/\//i.test(url || "");
  }

  function isMediaLive(media) {
    return media?.live === true || media?.duration === "live";
  }

  // A page is treated as live when a detected stream is live or the address
  // is a well-known live page.
  function pageLooksLive() {
    if (allMedia.some(isMediaLive)) return true;
    return /^https?:\/\/(?:www\.|m\.)?youtube\.com\/(?:live\/|@[^/]+\/live\b|channel\/[^/]+\/live\b)/i
      .test(currentTab?.url || "");
  }

  // Which ClipFeed buttons a media card shows and enables.
  function clipfeedCardState(media, busy) {
    const visible = clipfeedEnabled();
    const live = isMediaLive(media);
    const route = media?.clipfeed || {};
    const pending = pendingClipFeed.has(media?.hash);
    const drm = Boolean(media?.has_drm);
    const blocked = drm
      ? "DRM-protected playback is not supported by ClipFeed."
      : null;
    const libraryRoute = route.library === undefined ? (drm ? null : "page") : route.library;
    const streamRoute = route.stream === undefined ? (drm ? null : "page") : route.stream;
    const reason = blocked || route.reason ||
      "ClipFeed cannot use this media. Play the video and rescan.";
    return {
      visible,
      actions: {
        send: {
          shown: !live,
          enabled: visible && !live && !pending && !busy && Boolean(libraryRoute),
          title: libraryRoute === "upload"
            ? "Prepare this video in the browser and upload it to the ClipFeed library"
            : libraryRoute
              ? "ClipFeed downloads this video into its library"
              : reason,
        },
        stream: {
          shown: !live,
          enabled: visible && !live && !pending && Boolean(streamRoute),
          title: streamRoute
            ? "Start watching now through ClipFeed while it streams"
            : reason,
        },
        live: {
          shown: live,
          enabled: visible && live && !pending && Boolean(streamRoute),
          title: streamRoute ? "Watch this live stream through ClipFeed" : reason,
        },
        record: {
          shown: live,
          enabled: visible && live && !pending && Boolean(streamRoute),
          title: streamRoute
            ? "Watch and record this live stream into the ClipFeed library"
            : reason,
        },
      },
    };
  }

  function updateClipFeedCards() {
    for (const card of mediaListEl.children) card.updateClipFeed?.();
  }

  function setClipFeedNotice(text, ok = true) {
    clipfeedNotice = text ? { text, ok, at: Date.now() } : null;
    renderClipFeed();
  }

  async function clipfeedRequest(message, { quietSuccess = false } = {}) {
    try {
      const result = await chrome.runtime.sendMessage(message);
      if (result?.success) {
        if (!quietSuccess && result.message) {
          showToast(result.message);
          setClipFeedNotice(result.message, true);
        }
        return result;
      }
      const error = result?.error || "ClipFeed request failed";
      showToast(error);
      setClipFeedNotice(error, false);
      return null;
    } catch (err) {
      const error = err?.message || "ClipFeed request failed";
      showToast(error);
      setClipFeedNotice(error, false);
      return null;
    }
  }

  async function clipfeedMediaAction(card, type, fields) {
    const media = card.media;
    if (!currentTab?.id || !media || pendingClipFeed.has(media.hash)) return;
    pendingClipFeed.add(media.hash);
    card.updateClipFeed?.();
    showToast(type === "CLIPFEED_SEND_MEDIA"
      ? "Sending to ClipFeed..."
      : fields.record ? "Starting recording in ClipFeed..." : "Starting ClipFeed stream...");
    try {
      const result = await clipfeedRequest({
        type,
        tabId: currentTab.id,
        hash: media.hash,
        pageUrl: currentTab.url,
        ...fields,
      });
      if (result?.task) {
        downloadTasks.set(result.task.id, result.task);
        updateActiveDownloads();
        renderDownloads();
      }
      if (result?.session) void refreshClipFeedStreams();
    } finally {
      pendingClipFeed.delete(media.hash);
      renderMediaList();
      card.updateClipFeed?.();
    }
  }

  async function clipfeedPageAction(button, type, fields = {}) {
    if (!currentTab?.id || !isWebPage(currentTab.url) || button?.disabled) return;
    if (button) button.disabled = true;
    try {
      const result = await clipfeedRequest({
        type,
        pageUrl: currentTab.url,
        title: currentTab.title || null,
        ...fields,
      });
      if (result?.session) void refreshClipFeedStreams();
    } finally {
      renderClipFeed();
    }
  }

  function fillClipFeedSettings(settings) {
    if (clipfeedBackendUrlEl) clipfeedBackendUrlEl.value = settings.backendUrl || "";
    if (clipfeedFrontendUrlEl) clipfeedFrontendUrlEl.value = settings.frontendUrl || "";
    if (clipfeedQualityEl) clipfeedQualityEl.value = settings.defaultQuality || "best";
    if (clipfeedEnabledEl) clipfeedEnabledEl.checked = settings.enabled !== false;
  }

  function applyClipFeedStatus(result) {
    if (!result?.success) return;
    const settings = result.settings || {};
    clipfeed = {
      settings: {
        backendUrl: settings.backendUrl || DEFAULT_CLIPFEED_URL,
        frontendUrl: settings.frontendUrl || "",
        defaultQuality: settings.defaultQuality || "best",
        enabled: settings.enabled !== false,
      },
      connected: result.connected === true,
      checked: true,
      error: result.error || null,
      frontendUrl: result.frontendUrl || settings.frontendUrl || "",
      lastAction: result.lastAction || null,
      info: result.info || null,
    };
  }

  function renderClipFeed() {
    if (!clipfeedSectionEl) return;
    const enabled = clipfeedEnabled();
    const state = !enabled
      ? "off"
      : !clipfeed.checked
        ? "checking"
        : clipfeed.connected ? "connected" : "disconnected";
    for (const name of ["connected", "disconnected", "off", "checking"])
      clipfeedDotEl?.classList.toggle(name, state === name);
    clipfeedDotEl?.setAttribute("title", {
      connected: "Connected to ClipFeed",
      disconnected: "ClipFeed is not reachable",
      off: "ClipFeed actions are turned off",
      checking: "Checking ClipFeed...",
    }[state]);
    if (clipfeedAddressEl)
      clipfeedAddressEl.textContent = !enabled
        ? "Turned off"
        : state === "checking"
          ? "Checking connection..."
          : `${clipfeed.connected ? "Connected" : "Not reachable"} · ${clipfeed.settings.backendUrl}`;
    let notice = clipfeedNotice;
    const last = clipfeed.lastAction?.message &&
      Date.now() - (clipfeed.lastAction.at || 0) < 10 * 60 * 1000
      ? clipfeed.lastAction
      : null;
    // A later background outcome (e.g. an upload that failed after the popup
    // said "Preparing... then uploading") replaces the popup's own message.
    if (notice && last && (last.at || 0) > (notice.at || 0)) notice = null;
    if (!notice && enabled && clipfeed.checked && !clipfeed.connected && clipfeed.error)
      notice = { text: clipfeed.error, ok: false };
    if (!notice && last)
      notice = { text: `Last ClipFeed action: ${last.message}`, ok: last.ok !== false };
    if (clipfeedMessageEl) {
      clipfeedMessageEl.textContent = notice?.text || "";
      clipfeedMessageEl.classList.toggle("hidden", !notice?.text);
      clipfeedMessageEl.classList.toggle("error", notice ? !notice.ok : false);
    }
    const web = isWebPage(currentTab?.url);
    const live = web && pageLooksLive();
    clipfeedPageActionsEl?.classList.toggle("hidden", !enabled);
    const pageTitle = web ? "" : "ClipFeed actions work on http(s) pages only";
    for (const button of [clipfeedSavePageBtn, clipfeedStreamPageBtn, clipfeedWatchLiveBtn, clipfeedRecordLiveBtn]) {
      if (!button) continue;
      button.disabled = !enabled || !web;
      if (pageTitle) button.setAttribute("aria-description", pageTitle);
      else button.removeAttribute("aria-description");
    }
    // Live pages offer Watch live / Record live in place of Save / Stream.
    clipfeedSavePageBtn?.classList.toggle("hidden", live);
    clipfeedStreamPageBtn?.classList.toggle("hidden", live);
    clipfeedWatchLiveBtn?.classList.toggle("hidden", !live);
    clipfeedRecordLiveBtn?.classList.toggle("hidden", !live);
    clipfeedStreamsSectionEl?.classList.toggle(
      "hidden",
      !enabled || !clipfeed.connected || clipfeedSessions.length === 0,
    );
    updateClipFeedCards();
  }

  async function refreshClipFeed(refresh = false) {
    if (clipfeedStatusPending) return;
    clipfeedStatusPending = true;
    try {
      const result = await chrome.runtime.sendMessage({ type: "CLIPFEED_STATUS", refresh });
      const wasEnabled = clipfeedEnabled();
      applyClipFeedStatus(result);
      if (refresh || wasEnabled !== clipfeedEnabled()) fillClipFeedSettings(clipfeed.settings);
    } catch (err) {
      console.debug("ClipFeed status:", err);
    } finally {
      clipfeedStatusPending = false;
    }
    renderClipFeed();
    if (clipfeed.connected) await refreshClipFeedStreams();
    else if (clipfeedSessions.length) {
      clipfeedSessions = [];
      renderClipFeedStreams();
    }
  }

  async function refreshClipFeedStreams() {
    if (clipfeedStreamsPending || !clipfeedEnabled() || !clipfeed.connected) return;
    clipfeedStreamsPending = true;
    try {
      const result = await chrome.runtime.sendMessage({ type: "CLIPFEED_LIST_STREAMS" });
      if (result?.success && Array.isArray(result.sessions)) {
        clipfeedSessions = result.sessions;
        renderClipFeedStreams();
      }
    } catch (err) {
      console.debug("ClipFeed streams:", err);
    } finally {
      clipfeedStreamsPending = false;
    }
  }

  // Same wording as RECORDING_LABELS in lib/clipfeed.js and the ClipFeed app.
  const RECORDING_LABELS = {
    recording: "Recording",
    finalizing: "Saving to library",
    completed: "Saved to library",
    failed: "Recording failed",
    stopped: "Recording stopped",
  };

  function formatSessionDetails(session) {
    const recording = session.recording;
    const status = session.status || "ready";
    // A "recording" session status would repeat the recording label below.
    const parts = recording && status === "recording" ? [] : [status];
    if (Number.isFinite(session.viewers))
      parts.push(`${session.viewers} viewer${session.viewers === 1 ? "" : "s"}`);
    if (recording) {
      const size = formatBytes(recording.bytes);
      const length = formatDuration(recording.duration_seconds);
      const label = RECORDING_LABELS[recording.status] || `Recording ${recording.status || ""}`.trim();
      parts.push(`${label}${size ? ` · ${size}` : ""}${length ? ` · ${length}` : ""}`);
    }
    if (session.error) parts.push(session.error);
    return parts.join(" · ");
  }

  function renderClipFeedStreams() {
    if (!clipfeedStreamListEl) return;
    const sessions = [...clipfeedSessions];
    if (clipfeedStreamCountEl)
      clipfeedStreamCountEl.textContent = sessions.length ? String(sessions.length) : "";
    const oldCards = new Map(
      [...clipfeedStreamListEl.children].map((card) => [card.dataset.sessionId, card]),
    );
    const ids = new Set(sessions.map((session) => session.id));
    for (const [id, card] of oldCards) if (!ids.has(id)) card.remove();
    sessions.forEach((session, position) => {
      let card = oldCards.get(session.id);
      if (!card) {
        card = document.createElement("div");
        card.className = "stream-card";
        card.dataset.sessionId = session.id;
        card.innerHTML = `
          <div class="stream-card-header">
            <span class="live-badge hidden">LIVE</span>
            <p class="stream-title"></p>
          </div>
          <p class="stream-details"></p>
          <div class="stream-actions">
            <button class="btn secondary-btn stream-watch-btn" title="Open the ClipFeed player">Watch</button>
            <button class="btn secondary-btn stream-record-btn" title="Record this stream into the ClipFeed library">Record</button>
            <button class="btn secondary-btn stream-open-btn hidden" title="Open the recording in the ClipFeed app">Open in library</button>
            <button class="btn secondary-btn stream-stop-btn" title="Stop this stream. A recording in progress is saved.">Stop</button>
          </div>
        `;
        const run = async (button, type, extra = {}) => {
          if (button.disabled) return;
          button.disabled = true;
          try {
            await clipfeedRequest({ type, sessionId: card.dataset.sessionId, ...extra });
          } finally {
            button.disabled = false;
            await refreshClipFeedStreams();
          }
        };
        const watch = card.querySelector(".stream-watch-btn");
        const record = card.querySelector(".stream-record-btn");
        const open = card.querySelector(".stream-open-btn");
        const stop = card.querySelector(".stream-stop-btn");
        watch.addEventListener("click", () => run(watch, "CLIPFEED_OPEN_PLAYER"));
        record.addEventListener("click", () =>
          run(record, card.recording ? "CLIPFEED_STOP_RECORDING" : "CLIPFEED_START_RECORDING"),
        );
        open.addEventListener("click", () =>
          run(open, "CLIPFEED_OPEN_APP", { videoId: card.videoId }),
        );
        stop.addEventListener("click", () => run(stop, "CLIPFEED_STOP_STREAM"));
      }
      const recording = session.recording;
      const recordingActive = ["recording", "finalizing"].includes(recording?.status);
      card.recording = recording?.status === "recording";
      card.videoId = recording?.video_id || null;
      card.querySelector(".live-badge").classList.toggle("hidden", !session.is_live);
      card.querySelector(".stream-title").textContent = session.title || session.page_url || session.source_url || "ClipFeed stream";
      card.querySelector(".stream-details").textContent = formatSessionDetails(session);
      const ended = ["ended", "failed", "stopped"].includes(session.status);
      const recordButton = card.querySelector(".stream-record-btn");
      recordButton.textContent = card.recording ? "Stop recording" : "Record";
      recordButton.disabled = ended || recording?.status === "finalizing";
      recordButton.classList.toggle("hidden", ended && !recordingActive);
      card.querySelector(".stream-watch-btn").disabled = ended;
      card.querySelector(".stream-open-btn").classList.toggle(
        "hidden",
        !(recording?.video_id && recording.status === "completed"),
      );
      if (clipfeedStreamListEl.children[position] !== card)
        clipfeedStreamListEl.insertBefore(card, clipfeedStreamListEl.children[position] || null);
    });
    clipfeedStreamsSectionEl?.classList.toggle(
      "hidden",
      !clipfeedEnabled() || !clipfeed.connected || sessions.length === 0,
    );
  }

  clipfeedSettingsBtn?.addEventListener("click", () => {
    const open = clipfeedSettingsEl?.classList.contains("hidden");
    clipfeedSettingsEl?.classList.toggle("hidden", !open);
    clipfeedSettingsBtn.setAttribute("aria-expanded", String(Boolean(open)));
    if (open) fillClipFeedSettings(clipfeed.settings);
  });

  clipfeedDetectBtn?.addEventListener("click", async () => {
    if (clipfeedDetectBtn.disabled) return;
    clipfeedDetectBtn.disabled = true;
    showToast("Looking for ClipFeed...");
    try {
      const result = await clipfeedRequest({
        type: "CLIPFEED_DETECT",
        backendUrl: clipfeedBackendUrlEl?.value.trim() || null,
      }, { quietSuccess: true });
      if (result?.success && result.settings) {
        fillClipFeedSettings(result.settings);
        const text = `Found ClipFeed at ${result.backendUrl || result.settings.backendUrl}`;
        showToast(text);
        clipfeedNotice = { text, ok: true, at: Date.now() };
        await refreshClipFeed(true);
      }
    } finally {
      clipfeedDetectBtn.disabled = false;
    }
  });

  clipfeedSaveBtn?.addEventListener("click", async () => {
    const backendUrl = clipfeedBackendUrlEl?.value.trim() || "";
    if (!backendUrl) {
      clipfeedBackendUrlEl?.setAttribute("aria-invalid", "true");
      showToast("Enter the ClipFeed address, or use Detect.");
      return;
    }
    clipfeedBackendUrlEl?.removeAttribute("aria-invalid");
    const result = await clipfeedRequest({
      type: "CLIPFEED_SAVE_SETTINGS",
      settings: {
        backendUrl,
        frontendUrl: clipfeedFrontendUrlEl?.value.trim() || "",
        defaultQuality: clipfeedQualityEl?.value || "best",
        enabled: clipfeedEnabledEl?.checked !== false,
      },
    }, { quietSuccess: true });
    if (result?.success) {
      clipfeedSettingsEl?.classList.add("hidden");
      clipfeedSettingsBtn?.setAttribute("aria-expanded", "false");
      clipfeedNotice = null;
      showToast("ClipFeed settings saved");
      await refreshClipFeed(true);
    }
  });

  clipfeedSavePageBtn?.addEventListener("click", () =>
    clipfeedPageAction(clipfeedSavePageBtn, "CLIPFEED_SEND_PAGE"),
  );
  clipfeedStreamPageBtn?.addEventListener("click", () =>
    clipfeedPageAction(clipfeedStreamPageBtn, "CLIPFEED_STREAM_PAGE", { record: false }),
  );
  clipfeedWatchLiveBtn?.addEventListener("click", () =>
    clipfeedPageAction(clipfeedWatchLiveBtn, "CLIPFEED_STREAM_PAGE", { record: false, isLive: true }),
  );
  clipfeedRecordLiveBtn?.addEventListener("click", () =>
    clipfeedPageAction(clipfeedRecordLiveBtn, "CLIPFEED_STREAM_PAGE", { record: true, isLive: true }),
  );

  // Search filter input listener
  searchInputEl?.addEventListener("input", () => {
    renderMediaList();
  });

  // Sort order selector listener
  sortSelectEl?.addEventListener("change", (e) => {
    currentSort = e.target.value;
    refreshMedia();
  });

  // Rescan buttons
  const handleRescan = async () => {
    if (!currentTab?.id) return;
    showToast("Rescanning page for media...");
    try {
      const result = await chrome.runtime.sendMessage({
        type: "RESCAN_TAB",
        tabId: currentTab.id,
      });
      if (!result?.success)
        showToast(result?.error || "Unable to scan this page");
    } catch {
      showToast("Unable to scan this page");
    }
    await refreshMedia();
  };

  rescanBtn?.addEventListener("click", handleRescan);
  rescanEmptyBtn?.addEventListener("click", handleRescan);

  // Clear detected list button
  clearBtn?.addEventListener("click", async () => {
    if (!currentTab?.id) return;
    await chrome.runtime.sendMessage({
      type: "CLEAR_TAB_MEDIA",
      tabId: currentTab.id,
    });
    allMedia = [];
    mediaSnapshot = null;
    renderMediaList();
    showToast("Cleared detected media list");
  });

  // Settings drawer controls
  settingsBtn?.addEventListener("click", () => {
    settingsDrawer?.classList.remove("hidden");
  });

  closeSettingsBtn?.addEventListener("click", () => {
    settingsDrawer?.classList.add("hidden");
  });

  parallelDownloadsEl?.addEventListener("input", () => {
    parallelDownloadsEl.removeAttribute("aria-invalid");
  });

  saveSettingsBtn?.addEventListener("click", async () => {
    const parallelValue = parallelDownloadsEl?.value.trim() || "";
    const parallelDownloads = Number(parallelValue);
    if (
      !parallelValue ||
      !Number.isInteger(parallelDownloads) ||
      parallelDownloads < MIN_PARALLEL_DOWNLOADS
    ) {
      parallelDownloadsEl?.setAttribute("aria-invalid", "true");
      showToast(
        "Enter a positive whole number for parallel segment downloads.",
      );
      return;
    }

    const updatedSettings = {
      preferred_quality: Number(prefQualityEl?.value) || 1080,
      preferred_av_muxer: prefMuxerEl?.value || "mp4",
      hls_parallel_downloads: parallelDownloads,
      naming_template: namingTemplateEl?.value.trim() || "%title",
      download_subdir: downloadSubdirEl?.value.trim() || "",
      save_as: Boolean(saveAsPromptEl?.checked),
      keep_downloaded_videos: keepDownloadedVideosEl?.checked !== false,
    };

    try {
      const result = await chrome.runtime.sendMessage({
        type: "SAVE_SETTINGS",
        settings: updatedSettings,
      });
      if (!result?.success) {
        showToast(result?.error || "Failed to save settings");
        return;
      }
      keepDownloadedVideos = updatedSettings.keep_downloaded_videos;
      if (!keepDownloadedVideos) {
        for (const [id, task] of downloadTasks)
          if (task.status === "complete") downloadTasks.delete(id);
        updateActiveDownloads();
        renderDownloads();
        renderMediaList();
      }
      settingsDrawer?.classList.add("hidden");
      showToast("Settings saved successfully!");
      await refreshMedia();
    } catch (err) {
      showToast("Failed to save settings");
    }
  });

  // Initialize
  await loadSettings();
  // ClipFeed status involves a network check; never delay media detection on it.
  const clipfeedStartup = refreshClipFeed(true);
  if (currentTab?.id && /^https?:/.test(currentTab.url || "")) {
    try {
      await chrome.runtime.sendMessage({
        type: "RESCAN_TAB",
        tabId: currentTab.id,
      });
    } catch {
      /* Internal/restricted pages. */
    }
  }
  await refreshMedia();
  // Refresh while the popup is open, including media discovered after playback starts.
  let refreshTicks = 0;
  const refreshAll = () => {
    // ClipFeed status/streams are polled every other tick without delaying media.
    if (++refreshTicks % 2 === 0) void refreshClipFeed();
    return refreshMedia();
  };
  const refreshTimer = setInterval(refreshAll, 2000);
  window.addEventListener("unload", () => clearInterval(refreshTimer), {
    once: true,
  });
  await clipfeedStartup;
});
