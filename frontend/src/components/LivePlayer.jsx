import React, { useCallback, useEffect, useRef, useState } from 'react';
import { streamPlaybackUrl } from '../services/api';
import { formatDuration } from '../mediaUtils';
import Icon from './Icon';
import './CustomVideoPlayer.css';

const MEDIA_ERRORS = {
  2: 'The connection to the stream was interrupted.',
  3: 'The stream could not be decoded by this browser.',
  4: 'ClipFeed could not open this stream. The source may be offline, ended, or no longer reachable.',
};

// Each committed seek opens a new backend FFmpeg viewer, so seek-bar steps,
// arrow keys and skip clicks are coalesced and only the final target reloads.
const SEEK_COMMIT_DELAY_MS = 350;

function sessionDuration(session) {
  const value = Number(session?.duration_seconds ?? session?.duration);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Plays a stream session's fragmented MP4 from the backend.
 * Live sessions have no seek bar; "Go live" reconnects at the live edge.
 * VOD sessions seek by reloading the stream with `?start=<seconds>`.
 */
export default function LivePlayer({ session, title }) {
  const videoRef = useRef(null);
  const rootRef = useRef(null);
  const mounted = useRef(false);
  const live = Boolean(session.is_live);
  const [offset, setOffset] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(true);
  const [muted, setMuted] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [mediaDuration, setMediaDuration] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // Seek target shown while the user is still choosing a position (dragging,
  // stepping with keys, or clicking skip); null when no seek is pending.
  const [pendingSeek, setPendingSeek] = useState(null);
  const pendingSeekRef = useRef(null);
  const seekTimer = useRef(0);
  const dragging = useRef(false);
  const dragEnd = useRef(null);
  const src = streamPlaybackUrl(session, { start: live ? 0 : offset });
  const total = sessionDuration(session) || mediaDuration;
  const position = offset + elapsed;
  const shownPosition = pendingSeek ?? position;

  const play = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;
    setNotice('');
    try {
      await video.play();
    } catch (playError) {
      if (!mounted.current || playError?.name === 'AbortError') return;
      setBuffering(false);
      setNotice(playError?.name === 'NotAllowedError' ? 'Press play to start' : 'Playback could not start. Try again.');
    }
  }, []);

  const stopDragging = useCallback(() => {
    dragging.current = false;
    const listener = dragEnd.current;
    dragEnd.current = null;
    if (listener) {
      window.removeEventListener('pointerup', listener);
      window.removeEventListener('pointercancel', listener);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(seekTimer.current);
      seekTimer.current = 0;
      stopDragging();
    };
  }, [stopDragging]);

  // The effect owns the element's source rather than a `src` prop: React does
  // not re-apply an unchanged prop, so a cleanup that clears the source (as
  // StrictMode's mount/unmount/mount does) would otherwise leave it empty.
  // Every source change opens a new backend connection; the cleanup closes the
  // previous one explicitly so the backend can stop its FFmpeg viewer promptly.
  useEffect(() => {
    const video = videoRef.current;
    setError(''); setElapsed(0); setMediaDuration(0); setBuffering(true); setPlaying(false);
    if (!video) return undefined;
    if (src) video.setAttribute('src', src); else video.removeAttribute('src');
    play();
    return () => {
      try { video.pause(); video.removeAttribute('src'); video.load(); } catch { /* Element is already detached. */ }
    };
  }, [src, attempt, play]);

  const clearPendingSeek = () => {
    clearTimeout(seekTimer.current);
    seekTimer.current = 0;
    pendingSeekRef.current = null;
    setPendingSeek(null);
  };
  const reload = (nextOffset = offset) => {
    clearPendingSeek();
    setOffset(Math.max(0, nextOffset));
    setAttempt((value) => value + 1);
  };
  const commitSeek = () => {
    const target = pendingSeekRef.current;
    if (target === null) { clearPendingSeek(); return; }
    reload(target);
  };
  // Moves the preview immediately; the stream reloads once the user lets go
  // of the seek bar, or after a short pause in key presses and skip clicks.
  const previewSeek = (seconds) => {
    if (live) return;
    const limit = total ? Math.max(0, total - 1) : Infinity;
    const target = Math.floor(Math.min(Math.max(0, seconds), limit));
    pendingSeekRef.current = target;
    setPendingSeek(target);
    clearTimeout(seekTimer.current);
    seekTimer.current = dragging.current ? 0 : setTimeout(commitSeek, SEEK_COMMIT_DELAY_MS);
  };
  const skip = (seconds) => previewSeek((pendingSeekRef.current ?? position) + seconds);
  // Window listeners so releasing the pointer outside the bar still commits.
  const startDragging = () => {
    if (live) return;
    stopDragging();
    clearTimeout(seekTimer.current);
    seekTimer.current = 0;
    dragging.current = true;
    const listener = () => { stopDragging(); commitSeek(); };
    dragEnd.current = listener;
    window.addEventListener('pointerup', listener);
    window.addEventListener('pointercancel', listener);
  };
  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) play(); else video.pause();
  };
  const toggleMuted = () => {
    const next = !muted;
    setMuted(next);
    if (videoRef.current) videoRef.current.muted = next;
  };
  const fullscreen = () => {
    const rootElement = rootRef.current;
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    else rootElement?.requestFullscreen?.().catch(() => {});
  };
  const handleError = () => {
    const code = videoRef.current?.error?.code;
    setPlaying(false); setBuffering(false);
    setError(MEDIA_ERRORS[code] || 'The stream stopped unexpectedly. The source may be offline or the connection was lost.');
  };
  const label = title || session.title || 'Stream';

  return (
    <div ref={rootRef} className="cvp cvp--watch cvp--controls-visible live-player" role="region" aria-label={`${label} ${live ? 'live stream' : 'stream'} player`}>
      <video
        key={`${attempt}|${src}`}
        ref={videoRef}
        className="cvp-video"
        poster={session.thumbnail_url || undefined}
        muted={muted}
        playsInline
        preload="none"
        data-testid="live-video"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onPlaying={() => { setBuffering(false); setPlaying(true); }}
        onWaiting={() => setBuffering(true)}
        onCanPlay={() => setBuffering(false)}
        onTimeUpdate={(event) => setElapsed(event.currentTarget.currentTime || 0)}
        onDurationChange={(event) => { const value = event.currentTarget.duration; setMediaDuration(Number.isFinite(value) ? offset + value : 0); }}
        onEnded={() => { setPlaying(false); setBuffering(false); if (live) setNotice('The live stream ended or paused. Use Go live to reconnect.'); }}
        onError={handleError}
      />
      {!error && <button type="button" className="cvp-surface" tabIndex={-1} aria-label={playing ? 'Pause stream' : 'Play stream'} onClick={togglePlay}>
        {!playing && !buffering && <span className="cvp-big-play"><Icon name="play" size={30} /></span>}
      </button>}
      {live && <span className="live-badge live-player-badge" aria-label="Live">LIVE</span>}
      {buffering && !error && <div className="cvp-buffering" role="status" aria-label="Connecting to stream"><span /></div>}
      {notice && !error && <div className="cvp-notice" role="status">{notice}</div>}
      {error && <div className="cvp-error" role="alert"><Icon name="info" size={30} /><p>{error}</p><button type="button" className="cvp-retry" onClick={() => reload(live ? 0 : (pendingSeekRef.current ?? position))}><Icon name="refresh" size={16} /> Try again</button></div>}
      <div className="cvp-controls" aria-label="Stream controls">
        {!live && <input className="cvp-seek" type="range" min="0" max={total || 1} step="1" value={Math.min(shownPosition, total || 1)} disabled={!total} onPointerDown={startDragging} onChange={(event) => previewSeek(Number(event.target.value))} aria-label="Seek stream" aria-valuetext={`${formatDuration(shownPosition) || '0:00'} of ${formatDuration(total) || 'unknown'}`} style={{ '--cvp-progress': `${total ? Math.min(100, (shownPosition / total) * 100) : 0}%`, '--cvp-buffered': '0%' }} />}
        <div className="cvp-control-row">
          <button type="button" className="cvp-button" aria-label={playing ? 'Pause' : 'Play'} title={playing ? 'Pause' : 'Play'} onClick={togglePlay}><Icon name={playing ? 'pause' : 'play'} size={18} /></button>
          {!live && <button type="button" className="cvp-button" aria-label="Back 10 seconds" title="Back 10 seconds" onClick={() => skip(-10)}><span className="live-skip">-10</span></button>}
          {!live && <button type="button" className="cvp-button" aria-label="Forward 30 seconds" title="Forward 30 seconds" onClick={() => skip(30)}><span className="live-skip">+30</span></button>}
          <button type="button" className="cvp-button" aria-label={muted ? 'Unmute' : 'Mute'} title={muted ? 'Unmute' : 'Mute'} onClick={toggleMuted}><Icon name={muted ? 'muted' : 'volume'} size={18} /></button>
          <span className="cvp-time">{live ? <span className="live-time">Live{elapsed > 0 ? ` · watching ${formatDuration(elapsed)}` : ''}</span> : <><span>{formatDuration(shownPosition) || '0:00'}</span>{total > 0 && <><span className="cvp-time-divider"> / </span><span className="cvp-duration">{formatDuration(total)}</span></>}</>}</span>
          <span className="cvp-spacer" />
          {live && <button type="button" className="live-go-live" onClick={() => reload(0)}><span className="live-dot" aria-hidden="true" /> Go live</button>}
          <button type="button" className="cvp-button" aria-label="Full screen" title="Full screen" onClick={fullscreen}><Icon name="fullscreen" size={17} /></button>
        </div>
      </div>
    </div>
  );
}
