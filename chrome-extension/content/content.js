/**
 * Content script for Smart Video Downloader
 * Extracts page metadata, video posters, OpenGraph tags, and DOM video/audio elements.
 */

(() => {
  if (window.__smartVideoDownloaderContent) return;
  window.__smartVideoDownloaderContent = true;
  const encryptedMedia = new WeakSet();
  const mediaDuration = (value) =>
    value === Infinity
      ? "live"
      : Number.isFinite(value) && value > 0
        ? Math.round(value)
        : "unknown";
  const mediaProtected = (el) =>
    Boolean(el.mediaKeys || encryptedMedia.has(el));
  function readPageMetadata() {
    let thumbnail = null;
    const selectors = [
      ["#vp-preview", "data-thumb"],
      ["video[poster]", "poster"],
      [
        "meta[property='og:image' i], meta[name='og:image' i], meta[name='twitter:image' i]",
        "content",
      ],
      ["meta[name*=':image' i], meta[property*=':image' i]", "content"],
      [
        "link[rel='image_src'], link[rel='thumbnail'], link[as='image']",
        "href",
      ],
    ];

    for (const [selector, attribute] of selectors) {
      for (const element of document.querySelectorAll(selector)) {
        const candidate = element.getAttribute(attribute);
        if (typeof candidate === "string" && candidate.trim()) {
          thumbnail = candidate.trim();
          break;
        }
      }
      if (thumbnail) break;
    }

    if (thumbnail && thumbnail.startsWith("//")) {
      thumbnail = window.location.protocol + thumbnail;
    }

    let title = null;
    for (const element of document.querySelectorAll(
      "meta[property='og:title' i], meta[name='twitter:title' i], meta[name*=':title' i], meta[property*=':title' i]",
    )) {
      if (element.content && element.content.trim()) {
        title = element.content.trim();
        break;
      }
    }

    if (!title && document.title) {
      title = document.title.trim();
    }

    const media = [...document.querySelectorAll("video, audio")];
    const iframeMedia = [];
    for (const iframe of document.querySelectorAll("iframe[src]")) {
      try {
        const url = new URL(iframe.getAttribute("src"), window.location.href);
        if (/^https?:$/.test(url.protocol))
          iframeMedia.push({
            url: url.href,
            title: iframe.getAttribute("title") || null,
          });
      } catch {
        /* An invalid iframe URL is not a player source. */
      }
    }
    return {
      title: title || null,
      thumbnail_url: thumbnail || null,
      url: window.location.href,
      frameUrl: window.location.href,
      isTopFrame: !window.top || window === window.top,
      hasPlayer: media.length > 0,
      hasDrm: media.some(mediaProtected),
      duration: mediaDuration(media.find((el) => el.duration > 0)?.duration),
      iframeMedia,
    };
  }

  function discoverDomMedia() {
    const mediaElements = Array.from(document.querySelectorAll("video, audio"));
    const results = [];
    const seenUrls = new Set();

    for (const el of mediaElements) {
      const candidates = [];

      if (el.currentSrc && typeof el.currentSrc === "string") {
        candidates.push(el.currentSrc);
      }
      if (el.src && typeof el.src === "string") {
        candidates.push(el.src);
      }

      for (const source of el.querySelectorAll("source")) {
        const src = source.getAttribute("src");
        if (src) candidates.push(src);
      }

      for (const rawUrl of candidates) {
        try {
          const resolvedUrl = new URL(rawUrl, window.location.href).href;
          if (
            resolvedUrl.startsWith("http://") ||
            resolvedUrl.startsWith("https://")
          ) {
            if (!seenUrls.has(resolvedUrl)) {
              seenUrls.add(resolvedUrl);
              results.push({
                url: resolvedUrl,
                tagName: el.tagName.toLowerCase(),
                duration: mediaDuration(el.duration),
                width: el.videoWidth || null,
                height: el.videoHeight || null,
                poster: el.poster
                  ? new URL(el.poster, window.location.href).href
                  : null,
                hasDrm: mediaProtected(el),
                type: el.getAttribute?.("type") || null,
              });
            }
          }
        } catch {
          // Ignore invalid URLs
        }
      }
    }

    return results;
  }

  async function notifyBackground() {
    try {
      const meta = readPageMetadata();
      const domMedia = discoverDomMedia();
      await chrome.runtime.sendMessage({
        type: "PAGE_METADATA",
        data: {
          ...meta,
          domMedia,
        },
      });
      return { success: true, data: { ...meta, domMedia } };
    } catch (err) {
      console.debug("[Smart Video Downloader] Content scan error:", err);
      return { success: false, error: err.message };
    }
  }

  // Initial scan when page is idle
  notifyBackground();

  // Listen for explicit rescan requests from popup/background
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "RESCAN_PAGE") {
      notifyBackground().then(sendResponse);
      return true;
    }
  });

  // Watch for dynamic video player insertions (SPA, lazy loading, iframe-free video players)
  let debounceTimer = null;
  function scheduleScan() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(notifyBackground, 600);
  }
  // YouTube keeps the same document/player while navigating between watch pages.
  document.addEventListener("yt-navigate-finish", scheduleScan);
  document.addEventListener("yt-player-updated", scheduleScan);
  document.addEventListener("loadedmetadata", scheduleScan, true);
  document.addEventListener("playing", scheduleScan, true);
  document.addEventListener("emptied", scheduleScan, true);
  document.addEventListener("durationchange", scheduleScan, true);
  document.addEventListener("loadeddata", scheduleScan, true);
  document.addEventListener(
    "encrypted",
    (event) => {
      if (event.target && typeof event.target === "object")
        encryptedMedia.add(event.target);
      scheduleScan();
    },
    true,
  );
  window.addEventListener("popstate", scheduleScan);
  let lastUrl = window.location.href;
  const observer = new MutationObserver((mutations) => {
    if (lastUrl !== window.location.href) {
      lastUrl = window.location.href;
      scheduleScan();
    }
    let hasMediaAdded = false;
    for (const mutation of mutations) {
      if (
        mutation.type === "attributes" &&
        mutation.target?.matches?.("video, audio, source")
      ) {
        hasMediaAdded = true;
        break;
      }
      for (const node of mutation.addedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (
            node.matches?.("video, audio") ||
            node.querySelector?.("video, audio")
          ) {
            hasMediaAdded = true;
            break;
          }
        }
      }
      if (hasMediaAdded) break;
    }

    if (hasMediaAdded) {
      scheduleScan();
    }
  });

  if (document.body) {
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "poster"],
    });
  } else {
    document.addEventListener("DOMContentLoaded", () => {
      if (document.body) {
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["src", "poster"],
        });
      }
    });
  }
})();
