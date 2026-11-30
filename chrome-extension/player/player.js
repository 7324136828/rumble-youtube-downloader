/**
 * ClipFeed Companion - stream player page.
 * Plays a ClipFeed stream session's fragmented MP4 (live.mp4) while ClipFeed
 * pulls the source, polls the session, and controls recording.
 * Query: ?session=<id>&backend=<ClipFeed address>
 */

import {
  appVideoUrl,
  appWatchUrl,
  errorMessage,
  formatTimecode,
  frontendUrlFor,
  getBackendInfo,
  getStream,
  hlsUrl,
  loadClipFeedSettings,
  parsePlayerQuery,
  parseTimecode,
  playbackUrl,
  recordingLabel,
  startRecording,
  stopRecording,
  stopStream,
} from "../lib/clipfeed.js";

const POLL_MS = 3000;
const ENDED_STATUSES = ["ended", "failed", "stopped"];

async function startPlayer() {
  const $ = (id) => document.getElementById(id);
  const video = $("video");
  const overlay = $("overlay");
  const overlayMessage = $("overlayMessage");
  const retryBtn = $("retryBtn");
  const liveBadge = $("liveBadge");
  const titleEl = $("streamTitle");
  const sourceEl = $("streamSource");
  const goLiveBtn = $("goLiveBtn");
  const seekGroup = $("seekGroup");
  const seekInput = $("seekInput");
  const seekBtn = $("seekBtn");
  const positionLabel = $("positionLabel");
  const recordBtn = $("recordBtn");
  const openRecordingLink = $("openRecordingLink");
  const openAppLink = $("openAppLink");
  const copyHlsBtn = $("copyHlsBtn");
  const stopBtn = $("stopBtn");
  const statusLine = $("statusLine");
  const recordingLine = $("recordingLine");

  const query = parsePlayerQuery(location.search);
  let settings = null;
  try {
    settings = await loadClipFeedSettings(chrome.storage.local);
  } catch {
    settings = null;
  }
  const backendUrl = query.backendUrl || settings?.backendUrl || "http://127.0.0.1:8000";
  const options = { backendUrl };
  let frontendUrl = frontendUrlFor(settings || {});
  let session = null;
  let gone = false;
  let offset = 0;
  let pollTimer = null;
  let busy = false;

  const setStatus = (text) => {
    statusLine.textContent = text;
  };
  const showOverlay = (text) => {
    overlayMessage.textContent = text;
    overlay.classList.remove("hidden");
  };
  const hideOverlay = () => overlay.classList.add("hidden");

  function describe(current) {
    const parts = [];
    if (current.is_live) parts.push("Live");
    parts.push(
      {
        ready: "Streaming through ClipFeed",
        recording: "Streaming and recording",
        finalizing: "Finishing the recording",
        ended: "The stream has ended",
        failed: "The stream failed",
        stopped: "The stream was stopped",
      }[current.status] || current.status || "Ready",
    );
    if (Number.isFinite(current.viewers))
      parts.push(`${current.viewers} viewer${current.viewers === 1 ? "" : "s"}`);
    if (current.error) parts.push(current.error);
    return parts.join(" · ");
  }

  function render() {
    if (!session) return;
    const ended = ENDED_STATUSES.includes(session.status) || gone;
    const title = session.title || session.page_url || session.source_url || "ClipFeed stream";
    titleEl.textContent = title;
    document.title = `${title} · ClipFeed`;
    sourceEl.textContent = session.page_url || session.source_url || "";
    liveBadge.classList.toggle("hidden", !session.is_live);
    goLiveBtn.classList.toggle("hidden", !session.is_live || ended);
    seekGroup.classList.toggle("hidden", Boolean(session.is_live) || ended);
    setStatus(gone ? "This stream session no longer exists in ClipFeed (it was stopped or ClipFeed restarted)." : describe(session));

    const recording = session.recording;
    const recordingNow = recording?.status === "recording";
    recordBtn.textContent = recordingNow ? "Stop recording" : "Record";
    recordBtn.disabled = busy || ended || recording?.status === "finalizing";
    recordBtn.classList.toggle("hidden", ended && !recording);
    if (recording) {
      const bytes = Number(recording.bytes) || 0;
      const size = bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
      const length = Number.isFinite(recording.duration_seconds) ? ` · ${formatTimecode(recording.duration_seconds)}` : "";
      recordingLine.textContent = `${recordingLabel(recording.status)} · ${size}${length}${recording.error ? ` · ${recording.error}` : ""}`;
      recordingLine.classList.remove("hidden");
    } else recordingLine.classList.add("hidden");

    const recordingUrl = recording?.status === "completed" && recording.video_id
      ? appVideoUrl(recording.video_id, frontendUrl)
      : null;
    openRecordingLink.classList.toggle("hidden", !recordingUrl);
    if (recordingUrl) openRecordingLink.setAttribute("href", recordingUrl);
    const appUrl = gone ? null : appWatchUrl(session, frontendUrl);
    openAppLink.classList.toggle("hidden", !appUrl);
    if (appUrl) openAppLink.setAttribute("href", appUrl);
    copyHlsBtn.classList.toggle("hidden", !hlsUrl(session, backendUrl) || ended);
    stopBtn.disabled = busy || gone || ended;
  }

  function play(start = 0) {
    if (!session || gone) return;
    offset = session.is_live ? 0 : Math.max(0, Math.floor(start));
    hideOverlay();
    video.src = playbackUrl(session, backendUrl, { start: offset });
    const attempt = video.play?.();
    if (attempt?.catch)
      attempt.catch((err) => {
        if (err?.name === "NotAllowedError") setStatus("Press play to start watching.");
      });
  }

  async function refreshSession({ initial = false } = {}) {
    try {
      const next = await getStream(query.sessionId, options);
      const previous = session;
      session = next;
      gone = false;
      if (initial || !previous) {
        // First successful read (also after ClipFeed was briefly unreachable).
        if (ENDED_STATUSES.includes(next.status))
          showOverlay(next.error || "This stream has already ended.");
        else play();
      } else if (
        previous && !ENDED_STATUSES.includes(previous.status) &&
        ENDED_STATUSES.includes(next.status) && next.status === "failed"
      )
        showOverlay(next.error || "The stream failed in ClipFeed.");
    } catch (err) {
      if (err?.status === 404) {
        gone = true;
        stopPolling();
        if (initial || !session)
          session = { id: query.sessionId, status: "stopped", title: "Stream not found" };
        showOverlay("This stream session no longer exists in ClipFeed. Start it again from the extension popup.");
      } else if (initial) {
        showOverlay(errorMessage(err));
        setStatus(errorMessage(err));
      } else
        setStatus(session ? `${describe(session)} · ${errorMessage(err)}` : errorMessage(err));
    }
    render();
  }

  function stopPolling() {
    if (pollTimer != null) clearInterval(pollTimer);
    pollTimer = null;
  }

  async function act(operation, success) {
    if (busy || !session) return;
    busy = true;
    render();
    let message = success;
    try {
      const result = await operation();
      if (result && typeof result === "object" && result.id) session = result;
    } catch (err) {
      message = errorMessage(err);
    } finally {
      busy = false;
      render();
      // The action's outcome stays visible until the next status poll.
      if (message) setStatus(message);
    }
  }

  if (!query.sessionId) {
    titleEl.textContent = "No stream selected";
    showOverlay("Open this player from the ClipFeed Companion popup.");
    setStatus("Missing stream session.");
    retryBtn.classList.add("hidden");
    recordBtn.disabled = true;
    stopBtn.disabled = true;
    return { state: () => ({ session, gone, offset }) };
  }

  video.addEventListener("error", () => {
    if (!session || gone || ENDED_STATUSES.includes(session.status)) return;
    const code = video.error?.code;
    showOverlay(
      code === 4
        ? "ClipFeed could not play this source. It may be protected, unsupported, or no longer available."
        : "Playback was interrupted. ClipFeed may still be connecting to the source.",
    );
  });
  video.addEventListener("ended", () => {
    if (session?.is_live && !gone && !ENDED_STATUSES.includes(session.status))
      showOverlay("The live connection dropped. Retry to rejoin the live stream.");
  });
  video.addEventListener("timeupdate", () => {
    if (session && !session.is_live)
      positionLabel.textContent = formatTimecode(offset + (video.currentTime || 0));
  });

  retryBtn.addEventListener("click", async () => {
    await refreshSession();
    if (!gone) play(session?.is_live ? 0 : offset + (video.currentTime || 0));
  });
  goLiveBtn.addEventListener("click", () => play(0));
  seekBtn.addEventListener("click", () => {
    const seconds = parseTimecode(seekInput.value);
    if (seconds == null) {
      setStatus("Enter a start time such as 90, 1:30 or 1:01:30.");
      return;
    }
    play(seconds);
  });
  recordBtn.addEventListener("click", () => {
    const recordingNow = session?.recording?.status === "recording";
    return act(
      () => (recordingNow ? stopRecording : startRecording)(session.id, options),
      recordingNow
        ? "Recording stopped. ClipFeed is finishing the file in the library."
        : "Recording into the ClipFeed library.",
    );
  });
  stopBtn.addEventListener("click", () =>
    act(async () => {
      await stopStream(session.id, options);
      gone = true;
      stopPolling();
      video.removeAttribute("src");
      video.load?.();
      session = { ...session, status: "stopped" };
      return null;
    }, "Stream stopped. Any recording was saved to the ClipFeed library."),
  );
  copyHlsBtn.addEventListener("click", async () => {
    const url = hlsUrl(session, backendUrl);
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setStatus("HLS link copied. Open it in VLC or another player.");
    } catch {
      setStatus(url);
    }
  });

  try {
    const info = await getBackendInfo(backendUrl, { timeoutMs: 3000 });
    frontendUrl = frontendUrlFor(settings || {}, info);
  } catch {
    /* Reported by the session request below when ClipFeed is unreachable. */
  }
  await refreshSession({ initial: true });
  if (!gone) pollTimer = setInterval(() => void refreshSession(), POLL_MS);
  window.addEventListener("unload", stopPolling, { once: true });
  return { state: () => ({ session, gone, offset }) };
}

const playerReady = startPlayer();
