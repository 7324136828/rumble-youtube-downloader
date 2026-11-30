import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { streamHlsUrl, streamPlaybackUrl } from '../src/services/api.js';

// Every API call is mocked; no backend, FFmpeg, or real media is involved.
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const host = document.getElementById('test-root');
const report = [];
let root, sessions, calls, failList, failCreate, failRecord, copied, nextId, plays;

// Media loading is stubbed so tests never open real connections. `play` resolves
// without fetching because the player uses preload="none".
// Each play() records the source it starts so tests can count backend connections.
HTMLMediaElement.prototype.play = function play() { plays.push(this.getAttribute('src')); this.dispatchEvent(new Event('play')); return Promise.resolve(); };
HTMLMediaElement.prototype.pause = function pause() { this.dispatchEvent(new Event('pause')); };
Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => { copied = text; } } });

const pollTimers = new Map();
const nativeSetTimeout = window.setTimeout.bind(window);
const nativeClearTimeout = window.clearTimeout.bind(window);
let timerId = 0;
window.setTimeout = (callback, delay, ...args) => {
  if (delay !== 3000) return nativeSetTimeout(callback, delay, ...args);
  const id = --timerId; pollTimers.set(id, () => callback(...args)); return id;
};
window.clearTimeout = (id) => { if (!pollTimers.delete(id)) nativeClearTimeout(id); };

const now = Date.now() / 1000;
const makeSession = (id, extra = {}) => ({
  id, title: `Session ${id}`, page_url: `https://www.youtube.com/watch?v=${id}`, source_url: `https://www.youtube.com/watch?v=${id}`, thumbnail_url: null,
  kind: 'adaptive', is_live: false, source: 'app', status: 'ready', error: null, created_at: now, updated_at: now, viewers: 0,
  playback: { mp4: `/api/streams/${id}/live.mp4`, hls: null }, recording: null, ...extra,
});
const settings = { enabled: false, model_id: null, providers: [], watch_later_retention_days: 20, revision: 0 };

window.fetch = async (path, options = {}) => {
  const url = new URL(path, location.origin);
  const method = options.method || 'GET';
  const body = options.body ? JSON.parse(options.body) : null;
  calls.push({ path: url.pathname, method, body });
  let value, status = 200, detail;
  const match = url.pathname.match(/^\/api\/streams\/([a-z0-9]+)(\/record(?:\/stop)?)?$/);
  if (url.pathname === '/api/recommendations/settings') value = settings;
  else if (url.pathname === '/api/recommendations/models') value = { models: [] };
  else if (url.pathname === '/api/streams' && method === 'GET') {
    if (failList) { status = 502; detail = 'Backend is restarting'; } else value = sessions;
  } else if (url.pathname === '/api/streams' && method === 'POST') {
    if (failCreate) { status = 422; detail = failCreate; }
    else {
      const id = `new${++nextId}`;
      value = makeSession(id, { title: 'Fresh stream', source_url: body.url, page_url: body.url, is_live: true, status: body.record ? 'recording' : 'ready',
        recording: body.record ? { video_id: `vid-${id}`, status: 'recording', bytes: 0, started_at: now, duration_seconds: null, error: null } : null });
      sessions = [value, ...sessions];
      status = 201;
    }
  } else if (match && !match[2] && method === 'DELETE') {
    sessions = sessions.filter((item) => item.id !== match[1]);
    value = { stopped: true };
  } else if (match && match[2] === '/record') {
    if (failRecord) { status = 429; detail = failRecord; }
    else {
      sessions = sessions.map((item) => item.id === match[1] ? { ...item, status: 'recording', recording: { video_id: `vid-${item.id}`, status: 'recording', bytes: 1024, started_at: now, duration_seconds: null, error: null } } : item);
      value = sessions.find((item) => item.id === match[1]);
    }
  } else if (match && match[2] === '/record/stop') {
    sessions = sessions.map((item) => item.id === match[1] ? { ...item, status: 'ready', recording: { ...item.recording, status: 'finalizing' } } : item);
    value = sessions.find((item) => item.id === match[1]);
  } else if (url.pathname.startsWith('/api/media')) value = [];
  else { status = 404; detail = `Unexpected request ${method} ${url.pathname}`; }
  return { ok: status < 400, status, json: async () => status < 400 ? value : { detail } };
};

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const equal = (actual, expected, message) => assert(actual === expected, `${message}: expected ${expected}, got ${actual}`);
const find = (selector, scope = host) => { const item = scope.querySelector(selector); assert(item, `Missing ${selector}`); return item; };
const button = (text, scope = host) => { const item = [...scope.querySelectorAll('button')].find((element) => element.textContent.trim() === text); assert(item, `Missing button ${text}`); return item; };
const row = (title) => { const item = [...host.querySelectorAll('.live-row')].find((element) => element.querySelector('strong')?.textContent === title); assert(item, `Missing row ${title}`); return item; };
const click = (item) => act(async () => { item.click(); });
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((done) => nativeSetTimeout(done, 0)); });
const wait = (ms) => act(async () => { await new Promise((done) => nativeSetTimeout(done, ms)); });
// Longer than the player's seek debounce so a pending seek is committed.
const seekSettle = async () => { await wait(500); await settle(); };
const streamCalls = (method, suffix = '') => calls.filter((call) => call.method === method && call.path.startsWith('/api/streams') && call.path.endsWith(suffix));
const video = () => find('.live-player video');
const srcOf = () => video().getAttribute('src');
async function input(item, value) {
  await act(async () => {
    const prototype = item instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(item, value);
    item.dispatchEvent(new Event(item instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}
async function poll() {
  const callbacks = [...pollTimers.values()]; pollTimers.clear();
  assert(callbacks.length, 'A poll is scheduled');
  await act(async () => { callbacks.forEach((callback) => callback()); });
  await settle();
}
async function pointer(item, type) {
  await act(async () => { item.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true })); });
}
async function test(name, body, setup = () => {}, { strict = false } = {}) {
  sessions = []; calls = []; failList = false; failCreate = ''; failRecord = ''; copied = ''; nextId = 0; plays = []; pollTimers.clear();
  history.replaceState(null, '', '#/live'); setup();
  root = createRoot(host);
  try { await act(async () => root.render(strict ? <React.StrictMode><App /></React.StrictMode> : <App />)); await settle(); await body(); report.push({ name, passed: true }); }
  catch (error) { report.push({ name, passed: false, message: error.message }); }
  finally { await act(async () => root.unmount()); host.replaceChildren(); }
  document.getElementById('results').textContent = report.map((item) => `${item.passed ? 'PASS' : 'FAIL'} ${item.name}${item.message ? ': ' + item.message : ''}`).join('\n');
}

await test('Playback URLs use the API origin and only VOD honours start', async () => {
  const vod = makeSession('abc');
  equal(streamPlaybackUrl(vod), '/api/streams/abc/live.mp4', 'Plain VOD URL');
  equal(streamPlaybackUrl(vod, { start: 42.7 }), '/api/streams/abc/live.mp4?start=42', 'VOD start offset');
  equal(streamPlaybackUrl({ ...vod, is_live: true }, { start: 42 }), '/api/streams/abc/live.mp4', 'Live ignores start');
  equal(streamPlaybackUrl({ ...vod, playback: { mp4: 'https://evil.example/x.mp4' } }), '/api/streams/abc/live.mp4', 'Foreign playback path is not trusted');
  equal(streamHlsUrl(vod), null, 'No HLS link unless the session has one');
  equal(streamHlsUrl({ ...vod, playback: { mp4: vod.playback.mp4, hls: '/api/streams/abc/index.m3u8' } }), `${location.origin}/api/streams/abc/index.m3u8`, 'Absolute HLS link');
});

await test('Sidebar item and session list show LIVE badges, status, viewers and recording progress', async () => {
  assert(find('nav [aria-current="page"]').textContent.includes('Live & streams'), 'Sidebar item is selected');
  const navLabels = [...host.querySelectorAll('nav button')].map((item) => item.textContent.trim());
  equal(navLabels.indexOf('Live & streams'), navLabels.indexOf('Watch') + 1, 'Nav item sits right after Watch');
  equal(streamCalls('GET').length, 1, 'List requested on load');
  const live = row('Live news');
  assert(find('.live-badge', live).textContent === 'LIVE', 'Live session shows LIVE badge');
  assert(live.textContent.includes('Recording') && live.textContent.includes('2.0 MB'), 'Recording bytes shown');
  assert(live.textContent.includes('3 viewers'), 'Viewer count shown');
  equal(row('Archived talk').querySelector('.live-badge'), null, 'VOD session has no LIVE badge');
  assert(row('Archived talk').textContent.includes('Ready'), 'Status label shown');
  assert(button('Stop recording', live), 'Recording session offers Stop recording');
  assert(button('Record', row('Archived talk')), 'Idle session offers Record');
}, () => {
  sessions = [
    makeSession('live1', { title: 'Live news', is_live: true, status: 'recording', viewers: 3, recording: { video_id: 'vid-live1', status: 'recording', bytes: 2 * 1024 * 1024, started_at: now - 65, duration_seconds: null, error: null } }),
    makeSession('vod1', { title: 'Archived talk' }),
  ];
});

await test('Watch now and Watch & record send the contract request bodies and open the player', async () => {
  await input(find('#live-url'), 'https://rumble.com/v123-live.html');
  await input(find('[aria-label="Stream quality"]'), '720p');
  await click(button('Watch now'));
  await settle();
  const first = streamCalls('POST')[0];
  equal(first.path, '/api/streams', 'Create endpoint');
  equal(JSON.stringify(first.body), JSON.stringify({ url: 'https://rumble.com/v123-live.html', kind: 'auto', quality: '720p', record: false, source: 'app' }), 'Watch now body');
  equal(location.hash, '#live/new1', 'Navigates to the new session');
  equal(srcOf(), '/api/streams/new1/live.mp4', 'Player plays API origin + playback.mp4');
  equal(find('.live-player video').getAttribute('preload'), 'none', 'Stream connects only when playback starts');
  equal(find('#live-url').value, '', 'Form is cleared');
  await input(find('#live-url'), 'https://example.com/live/master.m3u8');
  await click(button('Watch & record'));
  await settle();
  const second = streamCalls('POST')[1];
  equal(second.body.record, true, 'Watch & record requests recording');
  equal(second.body.quality, '720p', 'Quality preserved');
  equal(location.hash, '#live/new2', 'Opens the recorded session');
  assert(host.textContent.includes('Recording started'), 'Recording notice shown');
});

await test('Invalid links and backend errors are shown without crashing', async () => {
  await input(find('#live-url'), 'ftp://example.com/video');
  await click(button('Watch now'));
  equal(streamCalls('POST').length, 0, 'Invalid URL is not sent');
  assert(find('.error-banner').textContent.includes('http:// or https://'), 'Validation message shown');
  failCreate = 'This video is DRM protected and cannot be streamed.';
  await input(find('#live-url'), 'https://www.youtube.com/watch?v=abc');
  await click(button('Watch now'));
  await settle();
  equal(streamCalls('POST').length, 1, 'Valid URL sent');
  assert(find('.error-banner').textContent.includes('DRM protected'), 'Backend detail shown');
  equal(location.hash, '#/live', 'Failure does not navigate');
  assert(!button('Watch now').disabled, 'Form is usable again');
});

await test('Record, stop recording, open in library and stop session actions', async () => {
  await click(button('Record', row('Archived talk')));
  await settle();
  equal(streamCalls('POST', '/vod1/record').length, 1, 'Record endpoint called');
  assert(row('Archived talk').textContent.includes('Recording'), 'Row shows recording state');
  await click(button('Stop recording', row('Archived talk')));
  await settle();
  equal(streamCalls('POST', '/vod1/record/stop').length, 1, 'Stop recording endpoint called');
  assert(row('Archived talk').textContent.includes('Saving to library'), 'Finalizing state shown');
  await click(button('Open in library', row('Finished show')));
  equal(location.hash, '#watch/vid-done', 'Completed recording opens in Watch');
}, () => {
  sessions = [
    makeSession('vod1', { title: 'Archived talk' }),
    makeSession('done1', { title: 'Finished show', status: 'ended', recording: { video_id: 'vid-done', status: 'completed', bytes: 5000000, started_at: now - 600, duration_seconds: 540, error: null } }),
  ];
});

await test('Record failures surface and stop session removes the row and leaves the player', async () => {
  failRecord = 'Too many recordings are running (limit 2).';
  await click(button('Record', row('Archived talk')));
  await settle();
  assert(find('.error-banner').textContent.includes('Too many recordings'), 'Record error shown');
  await click(find('[aria-label="Stop session Archived talk"]'));
  await settle();
  equal(streamCalls('DELETE').length, 1, 'DELETE sent');
  equal(streamCalls('DELETE')[0].path, '/api/streams/vod1', 'DELETE targets session');
  equal(host.querySelectorAll('.live-row').length, 0, 'Row removed');
  equal(location.hash, '#live', 'Stopping the open session returns to the list');
}, () => { sessions = [makeSession('vod1', { title: 'Archived talk' })]; history.replaceState(null, '', '#/live/vod1'); });

await test('Live player shows LIVE badge, has no seek bar, and Go live reconnects', async () => {
  const player = find('.live-player');
  assert(find('.live-player-badge', player).textContent === 'LIVE', 'Player LIVE badge');
  equal(player.querySelector('.cvp-seek'), null, 'No seek bar for live');
  equal(player.querySelector('[aria-label="Forward 30 seconds"]'), null, 'No skip for live');
  equal(player.querySelector('video').hasAttribute('controls'), false, 'No native controls');
  const before = video();
  await click(button('Go live'));
  await settle();
  assert(video() !== before, 'Go live creates a fresh connection');
  equal(srcOf(), '/api/streams/live1/live.mp4', 'Live reload never seeks');
}, () => { sessions = [makeSession('live1', { title: 'Live news', is_live: true })]; history.replaceState(null, '', '#/live/live1'); });

await test('VOD seeking reloads the stream with ?start=', async () => {
  equal(srcOf(), '/api/streams/vod1/live.mp4', 'Starts at the beginning');
  await click(find('[aria-label="Forward 30 seconds"]'));
  await seekSettle();
  equal(srcOf(), '/api/streams/vod1/live.mp4?start=30', 'Forward seeks by reloading');
  await click(find('[aria-label="Back 10 seconds"]'));
  await seekSettle();
  equal(srcOf(), '/api/streams/vod1/live.mp4?start=20', 'Back seeks by reloading');
  await input(find('.cvp-seek'), '120');
  await seekSettle();
  equal(srcOf(), '/api/streams/vod1/live.mp4?start=120', 'Seek bar uses start offset');
  assert(find('.cvp-time').textContent.includes('10:00'), 'Known duration shown');
}, () => { sessions = [makeSession('vod1', { title: 'Archived talk', duration_seconds: 600 })]; history.replaceState(null, '', '#live/vod1'); });

await test('Dragging the seek bar previews the position and opens one connection when released', async () => {
  const before = video();
  plays.length = 0;
  const seek = find('.cvp-seek');
  await pointer(seek, 'pointerdown');
  for (let value = 10; value <= 120; value += 10) await input(seek, String(value));
  await settle();
  equal(video(), before, 'Dragging does not reconnect');
  equal(srcOf(), '/api/streams/vod1/live.mp4', 'Source unchanged while dragging');
  equal(plays.length, 0, 'No connection opened while dragging');
  assert(find('.cvp-time').textContent.startsWith('2:00'), 'Time label previews the drag position');
  equal(find('.cvp-seek').value, '120', 'Seek bar follows the drag');
  await pointer(find('.cvp-seek'), 'pointerup');
  await settle();
  equal(srcOf(), '/api/streams/vod1/live.mp4?start=120', 'Releasing commits the chosen position');
  equal(JSON.stringify(plays), JSON.stringify(['/api/streams/vod1/live.mp4?start=120']), 'Exactly one connection for the whole drag');
  await seekSettle();
  equal(plays.length, 1, 'The debounce does not reload again after release');
}, () => { sessions = [makeSession('vod1', { title: 'Archived talk', duration_seconds: 600 })]; history.replaceState(null, '', '#live/vod1'); });

await test('Keyboard seeking and rapid skip clicks are debounced into one reload', async () => {
  plays.length = 0;
  const seek = find('.cvp-seek');
  for (const value of ['1', '2', '3', '4', '5', '6']) await input(seek, value);
  await settle();
  equal(plays.length, 0, 'Arrow-key steps do not reconnect individually');
  await seekSettle();
  equal(JSON.stringify(plays), JSON.stringify(['/api/streams/vod1/live.mp4?start=6']), 'One reload after the last step');
  plays.length = 0;
  for (let i = 0; i < 3; i++) await click(find('[aria-label="Forward 30 seconds"]'));
  await settle();
  equal(plays.length, 0, 'Skip clicks wait for the debounce');
  assert(find('.cvp-time').textContent.startsWith('1:36'), 'Skips accumulate in the preview');
  await seekSettle();
  equal(JSON.stringify(plays), JSON.stringify(['/api/streams/vod1/live.mp4?start=96']), 'Three skips cause one reload');
}, () => { sessions = [makeSession('vod1', { title: 'Archived talk', duration_seconds: 600 })]; history.replaceState(null, '', '#live/vod1'); });

await test('Under React.StrictMode the player keeps its source and starts playback', async () => {
  equal(srcOf(), '/api/streams/live1/live.mp4', 'Video has a source after the StrictMode double mount');
  assert(plays.includes('/api/streams/live1/live.mp4'), 'play() ran with the source attached');
  equal(plays.filter((item) => !item).length, 0, 'play() never ran on an empty element');
  await click(button('Go live'));
  await settle();
  equal(srcOf(), '/api/streams/live1/live.mp4', 'Reload keeps the source under StrictMode');
}, () => { sessions = [makeSession('live1', { title: 'Live news', is_live: true })]; history.replaceState(null, '', '#/live/live1'); }, { strict: true });

await test('Player errors show a message and Try again reconnects', async () => {
  await act(async () => { video().dispatchEvent(new Event('error')); });
  assert(find('.live-player [role="alert"]').textContent.includes('stopped unexpectedly'), 'Error message shown');
  const before = video();
  await click(button('Try again', find('.live-player')));
  await settle();
  equal(find('.live-player').querySelector('[role="alert"]'), null, 'Error cleared');
  assert(video() !== before, 'Retry reconnects');
  equal(srcOf(), '/api/streams/vod1/live.mp4', 'Retry keeps the same position');
}, () => { sessions = [makeSession('vod1', { title: 'Archived talk' })]; history.replaceState(null, '', '#live/vod1'); });

await test('Polling refreshes sessions every 3 seconds and reports load errors', async () => {
  equal(streamCalls('GET').length, 1, 'Initial load');
  sessions = [makeSession('later', { title: 'Arrived later', is_live: true })];
  await poll();
  equal(streamCalls('GET').length, 2, 'Poll fetched again');
  assert(row('Arrived later'), 'New session from poll rendered');
  failList = true;
  await poll();
  assert(find('.error-banner').textContent.includes('Backend is restarting'), 'Load error shown');
  failList = false;
  await click(button('Try again'));
  await settle();
  equal(host.querySelector('.error-banner'), null, 'Error clears after retry');
  assert(pollTimers.size > 0, 'Polling keeps going');
});

await test('Ended and unknown sessions show a clear state; HLS links can be copied', async () => {
  assert(host.textContent.includes('This stream session is no longer available'), 'Unknown session explained');
  await click(find('[aria-label="Copy HLS link for HLS camera"]'));
  equal(copied, `${location.origin}/api/streams/cam1/index.m3u8`, 'Absolute HLS link copied');
  await click(button('Watch', row('Ended broadcast')));
  assert(host.textContent.includes('This stream has ended'), 'Ended session shows ended state');
  await click(button('Open recording in library'));
  equal(location.hash, '#watch/vid-end', 'Ended recording opens in library');
}, () => {
  sessions = [
    makeSession('cam1', { title: 'HLS camera', is_live: true, kind: 'hls', playback: { mp4: '/api/streams/cam1/live.mp4', hls: '/api/streams/cam1/index.m3u8' } }),
    makeSession('end1', { title: 'Ended broadcast', is_live: true, status: 'ended', recording: { video_id: 'vid-end', status: 'completed', bytes: 1, started_at: now, duration_seconds: 10, error: null } }),
  ];
  history.replaceState(null, '', '#/live/missing');
});

document.body.dataset.testStatus = report.every((item) => item.passed) ? 'passed' : 'failed';
document.getElementById('results').textContent += `\n${report.filter((item) => item.passed).length}/${report.length} passed`;
