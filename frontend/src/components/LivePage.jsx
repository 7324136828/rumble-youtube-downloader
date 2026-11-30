import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createStream, deleteStream, listStreams, startStreamRecording, stopStreamRecording, streamHlsUrl } from '../services/api';
import { formatDuration, formatSize } from '../mediaUtils';
import LivePlayer from './LivePlayer';
import Icon from './Icon';
import './LivePage.css';

const POLL_MS = 3000;
const STATUS_LABELS = { ready: 'Ready', recording: 'Recording', finalizing: 'Saving recording', ended: 'Ended', failed: 'Failed', stopped: 'Stopped' };
const RECORDING_LABELS = { recording: 'Recording', finalizing: 'Saving to library', completed: 'Saved to library', failed: 'Recording failed', stopped: 'Recording stopped' };
const ACTIVE_STATUSES = new Set(['ready', 'recording', 'finalizing']);

function validUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
  } catch { return ''; }
}

function hostLabel(session) {
  try { return new URL(session.page_url || session.source_url).hostname.replace(/^www\./, ''); } catch { return 'Stream'; }
}

function recordingSummary(recording) {
  if (!recording) return '';
  const now = Date.now() / 1000;
  const seconds = recording.duration_seconds ?? (recording.status === 'recording' && recording.started_at ? Math.max(0, now - recording.started_at) : null);
  return [RECORDING_LABELS[recording.status] || recording.status, formatSize(recording.bytes), formatDuration(seconds)].filter(Boolean).join(' · ');
}

function StreamRow({ session, selected, busy, onWatch, onRecord, onStopRecording, onOpenLibrary, onStop, onCopyHls }) {
  const recording = session.recording;
  const isRecording = recording && ['recording', 'finalizing'].includes(recording.status);
  const canRecord = ACTIVE_STATUSES.has(session.status) && !isRecording;
  const title = session.title || hostLabel(session);
  return <article className={`live-row${selected ? ' is-selected' : ''}`} aria-label={`Stream: ${title}`}>
    <button type="button" className="live-row-thumb" onClick={onWatch} aria-label={`Watch ${title}`}>
      {session.thumbnail_url ? <img src={session.thumbnail_url} alt="" loading="lazy" /> : <Icon name={session.is_live ? 'live' : 'watch'} size={24} />}
      {session.is_live && <span className="live-badge">LIVE</span>}
    </button>
    <div className="live-row-info">
      <strong title={title}>{title}</strong>
      <span className="live-row-meta">
        <span className={`live-status live-status-${session.status}`}>{STATUS_LABELS[session.status] || session.status}</span>
        <span>{hostLabel(session)}</span>
        <span>{session.viewers === 1 ? '1 viewer' : `${session.viewers || 0} viewers`}</span>
        {session.source === 'extension' && <span>From extension</span>}
      </span>
      {recording && <span className={`live-recording live-recording-${recording.status}`}>{recording.status === 'recording' && <span className="live-dot" aria-hidden="true" />}{recordingSummary(recording)}</span>}
      {(session.error || recording?.error) && <span className="live-row-error" role="alert">{session.error || recording.error}</span>}
    </div>
    <div className="live-row-actions">
      <button type="button" className="btn-secondary" onClick={onWatch}><Icon name="play" size={14} /> Watch</button>
      {isRecording
        ? <button type="button" className="btn-secondary" onClick={onStopRecording} disabled={busy || recording.status === 'finalizing'}><Icon name="stop" size={14} /> Stop recording</button>
        : <button type="button" className="btn-secondary" onClick={onRecord} disabled={busy || !canRecord}><Icon name="record" size={14} /> Record</button>}
      {recording?.video_id && recording.status === 'completed' && <button type="button" className="btn-secondary" onClick={onOpenLibrary}><Icon name="library" size={14} /> Open in library</button>}
      {session.playback?.hls && <button type="button" className="icon-btn" onClick={onCopyHls} aria-label={`Copy HLS link for ${title}`} title="Copy HLS link for VLC or other players"><Icon name="copy" size={16} /></button>}
      <button type="button" className="icon-btn danger-hover" onClick={onStop} disabled={busy} aria-label={`Stop session ${title}`} title="Stop session"><Icon name="close" size={16} /></button>
    </div>
  </article>;
}

export default function LivePage({ sessionId, navigate }) {
  const [sessions, setSessions] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [url, setUrl] = useState('');
  const [quality, setQuality] = useState('best');
  const [submitting, setSubmitting] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(() => new Set());
  const timer = useRef(null);
  const mounted = useRef(true);
  const inFlight = useRef(null);

  const refresh = useCallback(async () => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    try {
      const list = await listStreams(controller.signal);
      if (!mounted.current || controller.signal.aborted) return;
      setSessions(Array.isArray(list) ? list : []);
      setLoadError('');
    } catch (err) {
      if (!mounted.current || controller.signal.aborted || err?.name === 'AbortError') return;
      setLoadError(err.message || 'Stream sessions could not be loaded.');
    } finally {
      if (inFlight.current === controller) inFlight.current = null;
    }
  }, []);

  // Poll every few seconds while the page is visible; pause in background tabs.
  useEffect(() => {
    mounted.current = true;
    let stopped = false;
    const schedule = () => {
      clearTimeout(timer.current);
      if (stopped || document.visibilityState === 'hidden') return;
      timer.current = setTimeout(async () => { await refresh(); schedule(); }, POLL_MS);
    };
    const visibility = () => {
      if (document.visibilityState === 'hidden') clearTimeout(timer.current);
      else refresh().then(schedule);
    };
    refresh().then(schedule);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      stopped = true;
      mounted.current = false;
      clearTimeout(timer.current);
      inFlight.current?.abort();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [refresh]);

  const upsert = (session) => {
    if (!session?.id) return;
    setSessions((previous) => {
      const list = previous || [];
      return list.some((item) => item.id === session.id) ? list.map((item) => item.id === session.id ? session : item) : [session, ...list];
    });
  };
  const withBusy = async (id, action) => {
    setBusy((previous) => new Set(previous).add(id));
    setError('');
    try { return await action(); }
    catch (err) { setError(err.message || 'The stream action failed.'); return null; }
    finally { if (mounted.current) setBusy((previous) => { const next = new Set(previous); next.delete(id); return next; }); }
  };

  const submit = async (record) => {
    const target = validUrl(url.trim());
    if (!target) { setError('Enter a full http:// or https:// link to a video page, live stream, or .m3u8/.mpd manifest.'); return; }
    setSubmitting(record ? 'record' : 'watch');
    setError(''); setNotice('');
    try {
      const session = await createStream({ url: target, quality, record });
      if (!mounted.current) return;
      upsert(session);
      setUrl('');
      if (record) setNotice('Recording started. It will appear in your library when you stop recording.');
      navigate(`live/${session.id}`);
    } catch (err) {
      if (mounted.current) setError(err.message || 'The stream could not be started.');
    } finally {
      if (mounted.current) setSubmitting('');
    }
  };

  const record = (session) => withBusy(session.id, async () => { upsert(await startStreamRecording(session.id)); setNotice('Recording started.'); });
  const stopRecording = (session) => withBusy(session.id, async () => { upsert(await stopStreamRecording(session.id)); setNotice('Recording stopped. Saving it to your library…'); });
  const stopSession = (session) => withBusy(session.id, async () => {
    await deleteStream(session.id);
    setSessions((previous) => (previous || []).filter((item) => item.id !== session.id));
    setNotice(session.recording && ['recording', 'finalizing'].includes(session.recording.status) ? 'Session stopped. The recording is being saved to your library.' : 'Session stopped.');
    if (sessionId === session.id) navigate('live');
  });
  const copyHls = async (session) => {
    const link = streamHlsUrl(session);
    if (!link) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('unavailable');
      await navigator.clipboard.writeText(link);
      setNotice('HLS link copied. Paste it into VLC or another player.');
    } catch { setNotice(`Copy this HLS link into your player: ${link}`); }
  };

  const selected = sessionId && sessions ? sessions.find((item) => item.id === sessionId) || null : undefined;
  const active = sessions?.filter((item) => ACTIVE_STATUSES.has(item.status)) || [];
  const disabled = Boolean(submitting);

  return <div className="page-wrap live-page">
    <div className="page-heading"><div><p className="eyebrow">WATCH AS IT HAPPENS</p><h1>Live &amp; streams<span className="accent">.</span></h1><p className="page-description">Start watching any video or live stream right away, and record it to your library while you watch.</p></div><div className="library-total"><Icon name="live" size={18} /><strong>{active.length}</strong><span>{active.length === 1 ? 'active session' : 'active sessions'}</span></div></div>

    <section className="live-form-panel" aria-labelledby="live-form-heading">
      <h2 id="live-form-heading">Stream a link</h2>
      <p>Paste a YouTube, Rumble, or other video page, a live stream, or a direct .m3u8 / .mpd / video link. Playback starts while ClipFeed pulls the source, so you don’t wait for a full download.</p>
      <form onSubmit={(event) => { event.preventDefault(); submit(false); }}>
        <div className="import-input-wrap"><Icon name="link" size={20} /><label className="sr-only" htmlFor="live-url">Stream or video link</label><input id="live-url" type="url" inputMode="url" placeholder="https://…" value={url} onChange={(event) => setUrl(event.target.value)} disabled={disabled} autoComplete="off" /></div>
        <div className="live-form-actions">
          <label className="quality-label">Quality<select aria-label="Stream quality" value={quality} onChange={(event) => setQuality(event.target.value)} disabled={disabled}><option value="best">Best available</option><option value="1080p">1080p</option><option value="720p">720p</option><option value="480p">480p</option></select></label>
          <span className="action-spacer" />
          <button type="submit" className="btn-primary" disabled={disabled || !url.trim()}><Icon name="play" size={15} />{submitting === 'watch' ? 'Starting…' : 'Watch now'}</button>
          <button type="button" className="btn-secondary" onClick={() => submit(true)} disabled={disabled || !url.trim()}><Icon name="record" size={15} />{submitting === 'record' ? 'Starting…' : 'Watch & record'}</button>
        </div>
      </form>
    </section>

    {notice && <div className="success-banner" role="status"><Icon name="check" size={18} />{notice}<button className="icon-btn" onClick={() => setNotice('')} aria-label="Dismiss notification"><Icon name="close" size={15} /></button></div>}
    {error && <div className="error-banner" role="alert"><span>{error}</span><button className="link-btn" onClick={() => setError('')}>Dismiss</button></div>}

    {sessionId && <section className="live-stage" aria-label="Stream player">
      {selected === undefined && !loadError && <div className="live-stage-state" role="status"><span className="cf-loading-ring" /><p>Connecting to stream…</p></div>}
      {selected === undefined && loadError && <div className="live-stage-state" role="alert"><p>{loadError}</p></div>}
      {selected === null && <div className="live-stage-state"><Icon name="live" size={30} /><h2>This stream session is no longer available</h2><p>It may have been stopped, or ClipFeed restarted. Start it again from the link above.</p><button className="btn-secondary" onClick={() => navigate('live')}>Back to all streams</button></div>}
      {selected && <>
        {ACTIVE_STATUSES.has(selected.status)
          ? <LivePlayer key={selected.id} session={selected} />
          : <div className="live-stage-state" role={selected.status === 'failed' ? 'alert' : 'status'}><Icon name="live" size={30} /><h2>{selected.status === 'failed' ? 'This stream failed' : 'This stream has ended'}</h2>{selected.error && <p>{selected.error}</p>}{selected.recording?.video_id && selected.recording.status === 'completed' && <button className="btn-secondary" onClick={() => navigate(`watch/${selected.recording.video_id}`)}><Icon name="library" size={15} /> Open recording in library</button>}</div>}
        <div className="live-stage-title"><h2>{selected.title || hostLabel(selected)}</h2>{selected.is_live && <span className="live-badge">LIVE</span>}{(selected.page_url || selected.source_url) && <a href={selected.page_url || selected.source_url} target="_blank" rel="noopener noreferrer">View original <Icon name="external" size={13} /></a>}</div>
      </>}
    </section>}

    <section className="download-section live-list" aria-labelledby="live-list-heading">
      <div className="section-title"><h2 id="live-list-heading">Sessions<span className="count-pill">{sessions?.length || 0}</span></h2>{sessions && <span className="muted small-text">Updates automatically</span>}</div>
      {loadError && <div className="error-banner" role="alert"><span>{`Cannot reach ClipFeed streams. ${loadError}`}</span><button className="link-btn" onClick={refresh}>Try again</button></div>}
      {sessions === null && !loadError && <p className="muted small-text" role="status">Loading sessions…</p>}
      {sessions?.length === 0 && <div className="queue-empty"><span className="empty-symbol"><Icon name="live" size={25} /></span><div><h3>No streams yet</h3><p>Paste a link above, or use the ClipFeed Companion browser extension to send a live stream here.</p></div></div>}
      {sessions?.map((session) => <StreamRow key={session.id} session={session} selected={session.id === sessionId} busy={busy.has(session.id)}
        onWatch={() => navigate(`live/${session.id}`)}
        onRecord={() => record(session)}
        onStopRecording={() => stopRecording(session)}
        onOpenLibrary={() => navigate(`watch/${session.recording.video_id}`)}
        onStop={() => stopSession(session)}
        onCopyHls={() => copyHls(session)} />)}
    </section>
  </div>;
}
