"""Stream sessions: watch pages/manifests live through ClipFeed and record them.

A session resolves a page URL (via yt-dlp) or a direct HLS/DASH/media URL once,
keeps the resolved media URLs in memory, and then:

* restreams them as fragmented MP4 (one ffmpeg ``-c copy`` process per viewer,
  killed as soon as the viewer disconnects); FFmpeg only ever reads through the
  loopback relay in :mod:`stream_relay`, which applies the SSRF guard and the
  credential scoping to every request FFmpeg makes,
* proxies HLS playlists/segments through an opaque per-session token allowlist,
* records into a library media folder and finalizes the file with the same
  post-processing uploads use.

Sessions are in-memory only; every ffmpeg child is stopped on shutdown.
"""
import json
import queue
import logging
import os
import re
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from .. import config
from ..connectors.base import ConnectorError, http_url_host
from ..connectors.cookies import CookieDiagnostics, read_cookie_file
from ..schemas.streams import filter_stream_headers
from ..utils.runtime import ytdlp_command
from . import db, hls_rewrite, library, media, stream_net, stream_relay

_LOG = logging.getLogger(__name__)

YTDLP_TIMEOUT = 45
RESOLVE_MAX_AGE = 20 * 60
CHUNK_SIZE = 64 * 1024
DISCONNECT_POLL_SECONDS = 1.0
GRACEFUL_STOP_SECONDS = 10
REMUX_TIMEOUT = 30 * 60
PROGRESS_INTERVAL = 2.0
MAX_STORED_SESSIONS = 64
# FFmpeg only ever talks plain HTTP to the loopback relay (see stream_relay).
FFMPEG_PROTOCOLS = "http,tcp,crypto,data"
# Demuxers FFmpeg may pick; no concat/imf/sdp-style formats that open other URLs.
MEDIA_DEMUXERS = ("mov,matroska,mpegts,flv,live_flv,mp3,aac,ac3,eac3,ogg,wav,flac,mpeg,mpegvideo,"
                  "avi,asf,h264,hevc,webvtt")
MEDIA_EXTENSIONS = {".mp4", ".m4v", ".webm", ".mov", ".mkv", ".ts", ".m4a", ".mp3", ".aac",
                    ".flv", ".ogg", ".ogv", ".oga", ".opus", ".wav", ".mpg", ".mpeg", ".3gp"}
TERMINAL = {"ended", "failed", "stopped"}
RECORDING_ACTIVE = {"recording", "finalizing"}
QUALITY_HEIGHT = {"best": None, "1080p": 1080, "720p": 720, "480p": 480}
_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_ANSI_RE = re.compile(r"\x1b\[[0-9;]*m")
_TOKEN_EXT_RE = re.compile(r"\.[a-z0-9]{1,5}$")

# Indirections replaced by unit tests (no real processes there).
_popen = subprocess.Popen
_run = subprocess.run


class StreamError(Exception):
    status_code = 422


class InvalidStream(StreamError):
    status_code = 400


class StreamNotFound(StreamError):
    status_code = 404


class StreamConflict(StreamError):
    status_code = 409


class StreamLimit(StreamError):
    status_code = 429


class UpstreamFailed(StreamError):
    status_code = 502


class StreamUnavailable(StreamError):
    status_code = 503


def _env_int(name: str, default: int) -> int:
    try:
        return max(1, int(os.environ.get(name, "").strip()))
    except ValueError:
        return default


def max_sessions() -> int:
    return _env_int("STREAMS_MAX_SESSIONS", 8)


def max_recordings() -> int:
    return _env_int("STREAMS_MAX_RECORDINGS", 2)


def max_viewers() -> int:
    return _env_int("STREAMS_MAX_VIEWERS", 4)


def credentials_allowed(url: str, reference: str) -> bool:
    """May the user's Cookie/Authorization go to ``url``?

    Only to the host of the URL the user supplied (``reference``) or its
    subdomains -- never to a sibling or another site, even one sharing the
    last two labels (``*.co.uk``, ``*.cloudfront.net``) -- and never
    downgraded from https to http.
    """
    host, ref = http_url_host(url), http_url_host(reference)
    if not host or not ref:
        return False
    if urlsplit(reference).scheme.lower() == "https" and urlsplit(url).scheme.lower() != "https":
        return False
    return host == ref or host.endswith("." + ref)


def scoped_headers(headers: dict, reference: str, cookies=()):
    """Per-URL header chooser: credentials only where :func:`credentials_allowed`."""
    headers, cookies = dict(headers or {}), list(cookies)

    def choose(url: str) -> dict:
        result = {name: value for name, value in headers.items()
                  if name in ("Referer", "Origin", "User-Agent")}
        if credentials_allowed(url, reference):
            for name in ("Authorization", "Cookie"):
                if headers.get(name):
                    result[name] = headers[name]
        jar = [f"{c['name']}={c['value']}" for c in cookies if _cookie_matches(c, url)]
        if jar:
            result["Cookie"] = "; ".join(filter(None, [result.get("Cookie"), *jar]))
        return result
    return choose


def _parse_ytdlp_cookies(value: str | None) -> list[dict]:
    """Parse yt-dlp's per-format ``cookies`` field (name=value; Domain=..; Path=..; Secure).

    yt-dlp writes ``Domain`` as stored in its cookie jar: with a leading dot for
    domain cookies, without one for host-only cookies. ``Secure`` is kept so
    the cookie never goes to a plain-http URL.
    """
    cookies: list[dict] = []
    for part in (value or "").split(";"):
        part = part.strip()
        if not part:
            continue
        name, _, item = part.partition("=")
        key = name.strip().lower()
        if key in ("domain", "path", "expires", "version", "max-age") and cookies:
            if key in ("domain", "path"):
                cookies[-1][key] = item.strip()
            continue
        if key in ("secure", "httponly") and not item:
            if key == "secure" and cookies:
                cookies[-1]["secure"] = True
            continue
        if name.strip() and not any(ch in part for ch in "\r\n\0"):
            cookies.append({"name": name.strip(), "value": item.strip(), "domain": "", "path": "/"})
    return cookies


def _cookie_matches(cookie: dict, url: str) -> bool:
    host = http_url_host(url) or ""
    raw = cookie.get("domain", "").strip().lower()
    domain = raw.lstrip(".")
    if not domain:
        return False
    if raw.startswith("."):
        if not (host == domain or host.endswith("." + domain)):
            return False
    elif host != domain:  # host-only cookie
        return False
    if cookie.get("secure") and urlsplit(url).scheme.lower() != "https":
        return False
    return (urlsplit(url).path or "/").startswith(cookie.get("path") or "/")


@dataclass
class Resolved:
    kind: str
    inputs: list[str]
    headers: dict
    is_live: bool | None  # None only between map_ytdlp_info and resolve_page
    cookies: list = field(default_factory=list)
    title: str | None = None
    thumbnail_url: str | None = None
    duration: float | None = None
    hls_url: str | None = None
    via_ytdlp: bool = False
    # Whether to insert aac_adtstoasc (ADTS AAC from MPEG-TS needs it for empty_moov
    # fMP4, but the filter rejects other audio codecs). None = unknown, try AAC.
    aac_fix: bool | None = None


class Recording:
    def __init__(self, video_id: str, media_dir: Path, process, session_id: str = ""):
        self.video_id = video_id
        self.session_id = session_id
        self.media_dir = media_dir
        self.path = media_dir / "recording.mp4"
        self.process = process
        self.remux_process = None
        self.status = "recording"
        self.bytes = 0
        self.started_at = time.time()
        self.duration_seconds: float | None = None
        self.error: str | None = None
        self.stop_requested = threading.Event()
        self.cancel = threading.Event()  # set by library delete
        self.shutdown = threading.Event()
        self.stderr = deque(maxlen=20)
        self.thread: threading.Thread | None = None

    def payload(self) -> dict:
        return {"video_id": self.video_id, "status": self.status, "bytes": int(self.bytes),
                "started_at": self.started_at, "duration_seconds": self.duration_seconds,
                "error": self.error}


class StreamSession:
    def __init__(self, *, source_url: str, page_url: str | None, title: str | None,
                 thumbnail_url: str | None, source: str, quality: str, user_headers: dict,
                 resolved: Resolved):
        now = time.time()
        self.id = uuid.uuid4().hex
        self.source_url = source_url
        self.page_url = page_url
        self.title = title
        self.thumbnail_url = thumbnail_url
        self.source = source
        self.quality = quality
        self.user_headers = dict(user_headers)
        self.status = "ready"
        self.error: str | None = None
        self.created_at = now
        self.updated_at = now
        self.viewers = 0
        self.viewer_procs: set = set()
        self.recording: Recording | None = None
        self.recording_starting = False
        self.lock = threading.RLock()
        self.refresh_lock = threading.Lock()
        # Keys the stateless proxy/relay tokens of this session (never leaves the server).
        self.relay_secret = secrets.token_bytes(32)
        self.apply(resolved)
        self.title = title or resolved.title or source_url
        self.thumbnail_url = thumbnail_url or resolved.thumbnail_url

    def apply(self, resolved: Resolved) -> None:
        with self.lock:
            self.kind = resolved.kind
            self.inputs = list(resolved.inputs)
            self.headers = dict(resolved.headers)
            self.cookies = list(resolved.cookies)
            self.is_live = bool(resolved.is_live)
            self.duration = resolved.duration
            self.hls_url = resolved.hls_url
            self.via_ytdlp = resolved.via_ytdlp
            self.aac_fix = resolved.aac_fix is not False
            self.resolved_at = time.monotonic()
            self.updated_at = time.time()

    def touch(self, **changes) -> None:
        with self.lock:
            for key, value in changes.items():
                setattr(self, key, value)
            self.updated_at = time.time()

    # -- upstream credentials -------------------------------------------------
    def headers_for(self, url: str) -> dict:
        """Headers for one upstream request.

        Cookie/Authorization given by the user are scoped to the URL the user
        supplied (``source_url``), not to whatever variant/CDN URL resolution
        picked; yt-dlp cookies keep their own Domain scoping.
        """
        with self.lock:
            headers, cookies = self.headers, self.cookies
        return scoped_headers(headers, self.source_url, cookies)(url)

    # -- HLS proxy tokens ---------------------------------------------------------
    def token_for(self, url: str) -> str:
        """Opaque, stateless token for ``url``: only URLs this session issued verify.

        HMAC-signed instead of an LRU map, so long VOD/DVR playlists (thousands
        of segments) never evict their own tokens.
        """
        suffix = _TOKEN_EXT_RE.search(urlsplit(url).path.lower())
        return stream_relay.make_token(self.relay_secret, "proxy", url) + (suffix.group(0) if suffix else "")

    def url_for_token(self, token: str) -> str | None:
        url = stream_relay.read_token(self.relay_secret, "proxy", token)
        return url if url and http_url_host(url) else None

    def proxy_path(self, url: str) -> str:
        return f"/api/streams/{self.id}/proxy/{self.token_for(url)}"

    def payload(self) -> dict:
        with self.lock:
            return {
                "id": self.id, "title": self.title, "page_url": self.page_url,
                "source_url": self.source_url, "thumbnail_url": self.thumbnail_url,
                "kind": self.kind, "is_live": self.is_live, "source": self.source,
                "status": self.status, "error": self.error,
                "created_at": self.created_at, "updated_at": self.updated_at,
                "viewers": self.viewers, "duration": None if self.is_live else self.duration,
                "playback": {"mp4": f"/api/streams/{self.id}/live.mp4",
                             "hls": f"/api/streams/{self.id}/index.m3u8" if self.kind == "hls" else None},
                "recording": self.recording.payload() if self.recording else None,
            }


_SESSIONS: dict[str, StreamSession] = {}
# Every recorder whose monitor thread is still running, including recordings of
# sessions already removed by DELETE, so shutdown() can always reach them.
_RECORDINGS: dict[Recording, StreamSession] = {}
_LOCK = threading.RLock()
_PENDING = 0
_RECORDING_STARTS = 0


def _relay_lookup(session_id: str) -> StreamSession | None:
    """Sessions the FFmpeg relay may serve: registered ones and live recorders."""
    with _LOCK:
        session = _SESSIONS.get(session_id)
        if session is None:
            session = next((s for r, s in _RECORDINGS.items() if r.session_id == session_id), None)
    return session


stream_relay.LOOKUP = _relay_lookup


# -- resolution ------------------------------------------------------------------

def classify(url: str, kind: str = "auto") -> str:
    if kind != "auto":
        return kind
    path = urlsplit(url).path.lower()
    if path.endswith((".m3u8", ".m3u")):
        return "hls"
    if path.endswith(".mpd"):
        return "dash"
    if Path(path).suffix in MEDIA_EXTENSIONS:
        return "progressive"
    return "page"


def format_selector(quality: str, live: bool | None) -> str:
    """yt-dlp format selector preferring H.264/AAC (and single HLS for live)."""
    height = QUALITY_HEIGHT.get(quality)
    h = f"[height<={height}]" if height else ""
    nd = "[protocol!=http_dash_segments]"
    parts = []
    if live:
        parts += [f"b[protocol^=m3u8]{h}[vcodec^=avc1]", f"b[protocol^=m3u8]{h}"]
    parts += [f"bv*[vcodec^=avc1]{h}{nd}+ba[acodec^=mp4a]{nd}", f"b[vcodec^=avc1]{h}{nd}",
              f"bv*{h}{nd}+ba{nd}", f"b{h}{nd}", f"bv*{h}+ba", f"b{h}", "b"]
    return "/".join(parts)


def _guard(url: str, what: str) -> str:
    try:
        return stream_net.check_url(url, what)
    except stream_net.UnsafeUrl as exc:
        raise InvalidStream(str(exc)) from None


def _drm_error() -> StreamError:
    return StreamError("This video is protected by DRM (Widevine/FairPlay/PlayReady). ClipFeed does "
                       "not play, record or circumvent DRM-protected media.")


def _fetch_manifest(url: str, headers) -> tuple[str, str]:
    try:
        text, final, _ = stream_net.fetch_text(url, headers)
    except stream_net.UnsafeUrl as exc:
        raise InvalidStream(str(exc)) from None
    except stream_net.UpstreamUnavailable as exc:
        raise StreamError(f"Could not load the stream manifest: {exc}") from None
    return text, final


def _resolve_hls(url: str, quality: str, headers: dict) -> Resolved:
    # Credentials only go to the user's URL host, also across redirects/variants.
    chooser = scoped_headers(headers, url)
    text, final = _fetch_manifest(url, chooser)
    aac_fix = None
    if "#EXTM3U" not in text[:4096]:
        raise StreamError("The URL did not return an HLS playlist.")
    try:
        hls_rewrite.check_hls_drm(text)
        inputs = [final]
        media_text = text
        if hls_rewrite.is_master_playlist(text):
            variants, audio = hls_rewrite.parse_master(text, final)
            variant = hls_rewrite.select_variant(variants, QUALITY_HEIGHT.get(quality))
            if variant is None:
                raise StreamError("The HLS master playlist does not list any streams.")
            inputs = [variant["uri"]]
            aac_fix = _aac_hint(variant.get("codecs"))
            audio_uri = hls_rewrite.select_audio(audio, variant.get("audio"))
            if audio_uri and audio_uri != variant["uri"]:
                inputs.append(_guard(audio_uri, "audio playlist URL"))
            media_text, _ = _fetch_manifest(variant["uri"], chooser)
            hls_rewrite.check_hls_drm(media_text)
    except hls_rewrite.DrmProtected:
        raise _drm_error() from None
    info = hls_rewrite.media_playlist_info(media_text)
    return Resolved("hls", inputs, headers, info["is_live"], duration=info["duration"], hls_url=url,
                    aac_fix=aac_fix)


def _resolve_dash(url: str, headers: dict) -> Resolved:
    text, _ = _fetch_manifest(url, scoped_headers(headers, url))
    if "<MPD" not in text[:200000] and ":MPD" not in text[:200000]:
        raise StreamError("The URL did not return a DASH manifest.")
    try:
        info = hls_rewrite.mpd_info(text)
    except hls_rewrite.DrmProtected:
        raise _drm_error() from None
    return Resolved("dash", [url], headers, info["is_live"], duration=info["duration"])


def _ytdlp_error(stderr: str, browser: str | None, using_file: bool) -> str:
    text = _ANSI_RE.sub("", stderr or "")
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    errors = [line for line in lines if line.startswith("ERROR:")]
    message = re.sub(r"^(?:ERROR:\s*)+", "", (errors or lines or ["yt-dlp could not resolve this page."])[-1])
    lowered = message.lower()
    if "drm" in lowered:
        return str(_drm_error())
    cookie_message = CookieDiagnostics().error_message(Exception(text), browser, using_file)
    if cookie_message:
        return cookie_message
    if "sign in to confirm" in lowered:
        return ("The site requires browser verification. Choose a signed-in browser or an exported "
                "cookies.txt file in Download settings, then retry.")
    if "unsupported url" in lowered:
        return "This page is not supported. Use a direct stream (.m3u8/.mpd) or media URL instead."
    return message[:500]


def _ytdlp_info(url: str, quality: str, live_hint: bool | None, headers: dict) -> dict:
    settings = dict(db.get_download_settings())
    browser = settings.get("cookie_browser") or None
    profile = settings.get("cookie_browser_profile") or None
    cookie_path = settings.get("cookie_file") or config.YTDLP_COOKIE_FILE
    with tempfile.TemporaryDirectory(prefix="clipfeed-stream-") as folder:
        command = [*ytdlp_command(), "-J", "--no-playlist", "--no-warnings",
                   "--socket-timeout", "20", "-f", format_selector(quality, live_hint)]
        if cookie_path:
            try:
                data = read_cookie_file(Path(cookie_path)).getvalue()
            except ConnectorError as exc:
                raise StreamError(str(exc)) from None
            # A private copy: yt-dlp rewrites its cookie jar on exit.
            jar = Path(folder) / "cookies.txt"
            jar.write_text(data, encoding="utf-8")
            command += ["--cookies", str(jar)]
        elif browser:
            command += ["--cookies-from-browser", browser + (f":{profile}" if profile else "")]
        if headers.get("User-Agent"):
            command += ["--user-agent", headers["User-Agent"]]
        if headers.get("Referer"):
            command += ["--referer", headers["Referer"]]
        command += ["--", url]
        try:
            result = _run(command, capture_output=True, text=True, encoding="utf-8", errors="replace",
                          timeout=YTDLP_TIMEOUT, creationflags=_NO_WINDOW)
        except subprocess.TimeoutExpired:
            raise StreamError(f"Resolving the page took longer than {YTDLP_TIMEOUT} seconds. Try again "
                              "or use a direct stream URL.") from None
        except OSError:
            raise StreamUnavailable("yt-dlp could not be started on the ClipFeed server.") from None
    if result.returncode != 0:
        raise StreamError(_ytdlp_error(result.stderr, browser, bool(cookie_path)))
    try:
        info = json.loads(result.stdout)
    except ValueError:
        raise StreamError("yt-dlp returned data ClipFeed could not read.") from None
    if not isinstance(info, dict):
        raise StreamError("yt-dlp returned data ClipFeed could not read.")
    return info


def _format_headers(fmt: dict) -> dict:
    raw = fmt.get("http_headers") if isinstance(fmt.get("http_headers"), dict) else {}
    try:
        return filter_stream_headers({k: v for k, v in raw.items() if isinstance(v, str)})
    except ValueError:
        return {}


_NOT_LIVE_STATUSES = ("not_live", "was_live", "post_live")


def _ytdlp_live_state(info: dict) -> bool | None:
    """True/False when yt-dlp knows the live state, None when it does not (generic/html5 pages)."""
    live_status = info.get("live_status")
    if live_status == "is_live" or info.get("is_live") is True:
        return True
    if live_status in _NOT_LIVE_STATUSES or info.get("is_live") is False:
        return False
    return None


def _settle_live_state(resolved: Resolved, page_url: str, live_hint: bool | None) -> None:
    """Decide an unknown live state: ask the manifest, else trust the caller's hint.

    A media playlist without EXT-X-ENDLIST (or a dynamic MPD) is live. When the
    manifest cannot tell (progressive/adaptive inputs, fetch failure) the
    extension's ``is_live`` hint decides.
    """
    live = None
    chooser = scoped_headers(resolved.headers, page_url, resolved.cookies)
    try:
        if resolved.kind == "hls":
            text, final = _fetch_manifest(resolved.inputs[0], chooser)
            if hls_rewrite.is_master_playlist(text):
                variants, _ = hls_rewrite.parse_master(text, final)
                text = _fetch_manifest(variants[0]["uri"], chooser)[0] if variants else ""
            if "#EXTM3U" in text[:4096] and not hls_rewrite.is_master_playlist(text):
                info = hls_rewrite.media_playlist_info(text)
                live = info["is_live"]
                if not live and resolved.duration is None:
                    resolved.duration = info["duration"]
        elif resolved.kind == "dash":
            text, _ = _fetch_manifest(resolved.inputs[0], chooser)
            if "<MPD" in text[:200000] or ":MPD" in text[:200000]:
                live = hls_rewrite.mpd_info(text)["is_live"]
    except hls_rewrite.DrmProtected:
        raise _drm_error() from None
    except StreamError as exc:
        _LOG.info("Could not read the resolved manifest to tell live from VOD (%s).", exc)
    resolved.is_live = bool(live_hint) if live is None else live
    if resolved.is_live:
        resolved.duration = None


def map_ytdlp_info(info: dict) -> Resolved:
    """Turn ``yt-dlp -J`` output (after format selection) into stream inputs.

    ``is_live`` is None when yt-dlp does not know; :func:`resolve_page` settles it.
    """
    if info.get("_type") in ("playlist", "multi_video"):
        raise StreamError("Use a single video link instead of a playlist or channel.")
    live_status = info.get("live_status")
    if live_status == "is_upcoming":
        raise StreamError("This live stream has not started yet. Try again when it is live.")
    requested = [f for f in (info.get("requested_formats") or []) if isinstance(f, dict)]
    if info.get("has_drm") or any(f.get("has_drm") for f in requested):
        raise _drm_error()
    is_live = _ytdlp_live_state(info)
    if len(requested) >= 2:
        kind = "adaptive"
        formats = requested[:2]
        inputs = [f.get("url") for f in formats]
    else:
        fmt = requested[0] if requested else info
        formats = [fmt]
        protocol = str(fmt.get("protocol") or "").lower()
        if protocol.startswith("m3u8"):
            kind, inputs = "hls", [fmt.get("url")]
        elif "dash" in protocol:
            kind, inputs = "dash", [fmt.get("manifest_url") or fmt.get("url")]
        else:
            kind, inputs = "progressive", [fmt.get("url")]
    if not all(isinstance(u, str) and u for u in inputs):
        raise StreamError("The page did not provide a playable stream.")
    for url in inputs:
        _guard(url, "resolved media URL")
    headers = _format_headers(formats[0])
    cookies = []
    for fmt in formats:
        for cookie in _parse_ytdlp_cookies(fmt.get("cookies") if isinstance(fmt.get("cookies"), str) else None):
            # A cookie without Domain is host-only: scope it to this format's host.
            cookie["domain"] = cookie["domain"] or http_url_host(fmt.get("url") or "") or ""
            cookies.append(cookie)
    duration = info.get("duration")
    acodec = next((str(f.get("acodec")) for f in reversed(formats)
                   if f.get("acodec") and f.get("acodec") != "none"), None)
    return Resolved(kind, inputs, headers, is_live, cookies=cookies, aac_fix=_aac_hint(acodec),
                    title=info.get("title") if isinstance(info.get("title"), str) else None,
                    thumbnail_url=(info.get("thumbnail") if isinstance(info.get("thumbnail"), str)
                                   and http_url_host(info["thumbnail"]) else None),
                    duration=float(duration) if isinstance(duration, (int, float)) and not is_live else None,
                    hls_url=inputs[0] if kind == "hls" else None, via_ytdlp=True)


def resolve_page(url: str, quality: str, headers: dict, live_hint: bool | None) -> Resolved:
    resolved = map_ytdlp_info(_ytdlp_info(url, quality, live_hint, headers))
    # Request headers given by the extension (Referer/User-Agent) win for playback.
    for name in ("Referer", "User-Agent", "Origin"):
        if headers.get(name) and not resolved.headers.get(name):
            resolved.headers[name] = headers[name]
    if resolved.is_live is None:
        _settle_live_state(resolved, url, live_hint)
    return resolved


def resolve(url: str, kind: str, quality: str, headers: dict, live_hint: bool | None) -> Resolved:
    kind = classify(url, kind)
    _guard(url, "URL")
    if kind == "page":
        return resolve_page(url, quality, headers, live_hint)
    if kind == "hls":
        return _resolve_hls(url, quality, headers)
    if kind == "dash":
        return _resolve_dash(url, headers)
    return Resolved("progressive", [url], headers, bool(live_hint))


# -- registry --------------------------------------------------------------------

def _active_count() -> int:
    return sum(1 for s in _SESSIONS.values() if s.status not in TERMINAL)


def _active_recordings() -> int:
    return sum(1 for r in _RECORDINGS if r.status in RECORDING_ACTIVE)


def _prune() -> None:
    if len(_SESSIONS) <= MAX_STORED_SESSIONS:
        return
    for session in sorted(_SESSIONS.values(), key=lambda s: s.updated_at):
        if len(_SESSIONS) <= MAX_STORED_SESSIONS:
            break
        if session.status in TERMINAL and not session.viewer_procs:
            _SESSIONS.pop(session.id, None)


def get_session(session_id: str) -> StreamSession:
    with _LOCK:
        session = _SESSIONS.get(session_id)
    if session is None:
        raise StreamNotFound("Stream session not found.")
    return session


def list_sessions() -> list[dict]:
    with _LOCK:
        sessions = list(_SESSIONS.values())
    return [s.payload() for s in sorted(sessions, key=lambda s: s.created_at, reverse=True)]


def _http_or_none(value: str | None) -> str | None:
    if isinstance(value, str) and value.strip() and http_url_host(value.strip()):
        return value.strip()
    return None


def create_session(body) -> dict:
    """Validate, resolve (synchronously, bounded by the yt-dlp timeout) and register."""
    global _PENDING
    url = body.url.strip()
    if http_url_host(url) is None:
        raise InvalidStream("The URL must be an http(s) URL without credentials.")
    page_url = None
    if body.page_url and body.page_url.strip():
        page_url = body.page_url.strip()
        if http_url_host(page_url) is None:
            raise InvalidStream("The page URL must be an http(s) URL.")
        _guard(page_url, "page URL")
    headers = dict(body.headers or {})
    with _LOCK:
        if _active_count() + _PENDING >= max_sessions():
            raise StreamLimit(f"At most {max_sessions()} streams can be open at once. Stop one first.")
        if body.record and _active_recordings() + _RECORDING_STARTS >= max_recordings():
            raise StreamLimit(f"At most {max_recordings()} recordings can run at once.")
        _PENDING += 1
    try:
        resolved = resolve(url, body.kind, body.quality, headers, body.is_live)
        if resolved.via_ytdlp and page_url is None:
            page_url = url
        session = StreamSession(source_url=url, page_url=page_url,
                                title=(body.title or "").strip()[:500] or None,
                                thumbnail_url=_http_or_none(body.thumbnail_url),
                                source=body.source, quality=body.quality,
                                user_headers=headers, resolved=resolved)
        with _LOCK:
            _SESSIONS[session.id] = session
            _prune()
    finally:
        with _LOCK:
            _PENDING -= 1
    _LOG.info("Stream session %s created (%s, live=%s, source=%s)",
              session.id, session.kind, session.is_live, session.source)
    if body.record:
        try:
            start_recording(session.id)
        except StreamError as exc:
            session.touch(error=str(exc))
    return session.payload()


def _refresh_if_stale(session: StreamSession) -> None:
    """Re-resolve expiring yt-dlp URLs (e.g. YouTube) older than 20 minutes."""
    if not (session.via_ytdlp and session.page_url):
        return
    if time.monotonic() - session.resolved_at < RESOLVE_MAX_AGE:
        return
    with session.refresh_lock:
        if time.monotonic() - session.resolved_at < RESOLVE_MAX_AGE:
            return
        try:
            resolved = resolve_page(session.page_url, session.quality, session.user_headers,
                                    session.is_live)
        except StreamError as exc:
            _LOG.warning("Could not refresh stream %s; reusing earlier URLs (%s).", session.id, exc)
            session.resolved_at = time.monotonic() - RESOLVE_MAX_AGE + 60
            return
        session.apply(resolved)


def refresh_if_stale(session_id: str) -> StreamSession:
    session = get_session(session_id)
    _refresh_if_stale(session)
    return session


# -- ffmpeg ------------------------------------------------------------------------

def _format_whitelist(kind: str) -> str:
    return ("dash," if kind == "dash" else "hls,") + MEDIA_DEMUXERS


def _input_args(session: StreamSession, start: float | None = None) -> list[str]:
    """FFmpeg input options. Every input is a loopback relay URL, never the upstream.

    The relay applies the SSRF guard (each request and redirect hop, pinned to
    the vetted address) and per-URL credential scoping, and rewrites manifests
    so FFmpeg can only reach the relay. No headers/cookies are given to FFmpeg.
    """
    args = []
    for url in session.inputs:
        args += ["-protocol_whitelist", FFMPEG_PROTOCOLS, "-format_whitelist", _format_whitelist(session.kind)]
        if session.kind == "progressive" or (session.kind == "adaptive" and not session.is_live
                                             and not urlsplit(url).path.lower().endswith(".m3u8")):
            args += ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5"]
        if start and not session.is_live:
            args += ["-ss", f"{float(start):.3f}"]
        args += ["-i", stream_relay.relay_url(session, url)]
    return args


def _ffmpeg_env() -> dict:
    """Environment for FFmpeg children: no proxy may sit between FFmpeg and the relay."""
    env = {key: value for key, value in os.environ.items()
           if key.lower() not in ("http_proxy", "https_proxy", "all_proxy", "no_proxy")}
    return env


def _output_args(session: StreamSession) -> list[str]:
    audio = "1:a:0?" if len(session.inputs) > 1 else "0:a:0?"
    return ["-map", "0:v:0?", "-map", audio, "-c", "copy",
            *(["-bsf:a", "aac_adtstoasc"] if session.aac_fix else []),
            "-f", "mp4", "-movflags", "frag_keyframe+empty_moov+default_base_moof"]


def is_aac_filter_error(lines) -> bool:
    """ffmpeg refused aac_adtstoasc because the audio is not AAC."""
    return any("aac_adtstoasc" in line for line in lines)


def _aac_hint(codecs: str | None) -> bool | None:
    """True for AAC, False for another known audio codec, None when unknown."""
    values = [c.strip().lower() for c in (codecs or "").split(",") if c.strip()]
    audio = [c for c in values if not c.startswith(("avc", "hvc", "hev", "vp0", "vp8", "vp9", "av01", "dvh"))]
    if not audio or audio == ["none"]:
        return None
    return any(c.startswith(("mp4a.40.2", "mp4a.40.5", "mp4a.40.29", "aac")) or c == "mp4a" for c in audio)


def viewer_command(session: StreamSession, start: float | None = None) -> list[str]:
    with session.lock:
        return ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
                *_input_args(session, start), *_output_args(session), "pipe:1"]


def recording_command(session: StreamSession, target: Path) -> list[str]:
    # No -nostdin: a "q" on stdin stops the recorder gracefully. -flush_packets 1
    # writes each fragment as it is muxed (a seekable file otherwise stays at the
    # ftyp box until exit), so the file grows during the recording and a crash
    # or hard kill still leaves a playable fragmented MP4.
    with session.lock:
        return ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostats", "-y",
                *_input_args(session), *_output_args(session), "-flush_packets", "1",
                "-progress", "pipe:1", str(target)]


def _drain(stream, sink: deque) -> None:
    try:
        for raw in iter(stream.readline, b""):
            line = raw.decode("utf-8", "replace").strip() if isinstance(raw, bytes) else str(raw).strip()
            if line:
                sink.append(line[:500])
    except (OSError, ValueError):
        pass


def _start_thread(target, *args, name: str) -> threading.Thread:
    thread = threading.Thread(target=target, args=args, daemon=True, name=name)
    thread.start()
    return thread


def stop_process(process, graceful: bool = False, timeout: float = GRACEFUL_STOP_SECONDS) -> None:
    """Stop ffmpeg: optionally "q" on stdin first, then terminate, then kill."""
    if process is None or process.poll() is not None:
        return
    if graceful and getattr(process, "stdin", None) is not None:
        try:
            process.stdin.write(b"q")
            process.stdin.flush()
        except (OSError, ValueError):
            pass
        try:
            process.wait(timeout=timeout)
            return
        except subprocess.TimeoutExpired:
            pass
    try:
        process.terminate()
        process.wait(timeout=3)
    except subprocess.TimeoutExpired:
        process.kill()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            _LOG.warning("ffmpeg (pid %s) did not exit after kill.", getattr(process, "pid", "?"))
    except OSError:
        pass


class Viewer:
    """One live.mp4 consumer: an ffmpeg process writing fragmented MP4 to stdout."""

    def __init__(self, session: StreamSession, process):
        self.session = session
        self.process = process
        self.stderr = deque(maxlen=20)
        self._closed = False
        self._lock = threading.Lock()
        self._stderr_thread = None
        self._pump_thread = None
        self._chunks: queue.Queue = queue.Queue(maxsize=16)
        if getattr(process, "stderr", None) is not None:
            self._stderr_thread = _start_thread(_drain, process.stderr, self.stderr,
                                                name=f"stream-viewer-err-{session.id[:8]}")

    def collect_errors(self, timeout: float = 5) -> str:
        """After stdout EOF: wait briefly for ffmpeg to exit and its stderr to drain."""
        try:
            self.process.wait(timeout=timeout)
        except Exception:
            pass
        if self._stderr_thread is not None:
            self._stderr_thread.join(timeout=2)
        return self.error_message()

    def _read_pipe(self) -> bytes:
        stdout = self.process.stdout
        try:
            reader = getattr(stdout, "read1", None) or stdout.read
            return reader(CHUNK_SIZE)
        except (OSError, ValueError):
            return b""

    def _pump(self) -> None:
        """Move stdout into a small bounded queue; b"" marks EOF."""
        while True:
            chunk = self._read_pipe() or b""
            while True:
                try:
                    self._chunks.put(chunk, timeout=0.5)
                    break
                except queue.Full:
                    if self._closed:
                        return
            if not chunk:
                return

    def next_chunk(self, timeout: float | None = None) -> bytes | None:
        """Next stdout chunk; b"" at EOF, None when nothing arrived within ``timeout``.

        A pump thread does the blocking pipe reads so callers can keep checking
        for client disconnects even while a live source is stalled.
        """
        with self._lock:
            if self._pump_thread is None:
                self._pump_thread = _start_thread(self._pump, name=f"stream-viewer-out-{self.session.id[:8]}")
        try:
            return self._chunks.get(timeout=timeout)
        except queue.Empty:
            return None

    def read(self, size: int = CHUNK_SIZE) -> bytes:
        """Blocking read of the next chunk (b"" at EOF)."""
        return self.next_chunk(None) or b""

    def error_message(self) -> str:
        if self.stderr:
            return "The stream could not be opened: " + self.stderr[-1]
        return "The stream could not be opened."

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
        process = self.process
        if process.poll() is None:
            try:
                process.kill()
            except OSError:
                pass
        # Reap without blocking the event loop.
        _start_thread(_reap, process, name="stream-viewer-reap")
        with self.session.lock:
            self.session.viewer_procs.discard(process)
            self.session.viewers = max(0, self.session.viewers - 1)
            self.session.updated_at = time.time()

    @property
    def closed(self) -> bool:
        return self._closed


def _reap(process) -> None:
    try:
        process.wait(timeout=10)
    except Exception:
        pass


def open_viewer(session_id: str, start: float | None = None) -> Viewer:
    session = get_session(session_id)
    with session.lock:
        if session.status in TERMINAL:
            raise StreamConflict(f"This stream has {session.status}.")
        if session.viewers >= max_viewers():
            raise StreamLimit(f"At most {max_viewers()} viewers can watch one stream at once.")
        session.viewers += 1
    try:
        _refresh_if_stale(session)
        command = viewer_command(session, start)
        try:
            process = _popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, creationflags=_NO_WINDOW, env=_ffmpeg_env())
        except FileNotFoundError:
            raise StreamUnavailable("FFmpeg is required for streaming. Install FFmpeg and add it to PATH.") from None
    except BaseException:
        with session.lock:
            session.viewers = max(0, session.viewers - 1)
        raise
    with session.lock:
        session.viewer_procs.add(process)
        session.updated_at = time.time()
        stopped = session.status in TERMINAL or _SESSIONS.get(session.id) is not session
    viewer = Viewer(session, process)
    if stopped:  # deleted while we were starting
        viewer.close()
        raise StreamConflict("This stream was stopped.")
    return viewer


def retry_without_aac_fix(viewer: Viewer) -> bool:
    """After a failed start: drop aac_adtstoasc if ffmpeg rejected it (non-AAC audio)."""
    session = viewer.session
    with session.lock:
        if session.aac_fix and is_aac_filter_error(viewer.stderr):
            session.aac_fix = False
            return True
    return False


async def iter_viewer(viewer: Viewer, request=None, first: bytes = b""):
    """Yield fMP4 bytes until EOF or client disconnect; always kills ffmpeg."""
    import anyio
    try:
        if first:
            yield first
        while True:
            if request is not None and await request.is_disconnected():
                break
            # Bounded waits: a stalled live source must not hide a disconnect.
            chunk = await anyio.to_thread.run_sync(viewer.next_chunk, DISCONNECT_POLL_SECONDS,
                                                   abandon_on_cancel=True)
            if chunk is None:
                continue
            if not chunk:
                break
            yield chunk
    finally:
        viewer.close()


# -- recording ---------------------------------------------------------------------

def start_recording(session_id: str) -> dict:
    global _RECORDING_STARTS
    session = get_session(session_id)
    with _LOCK:
        if session.recording_starting or (session.recording is not None
                                          and session.recording.status in RECORDING_ACTIVE):
            raise StreamConflict("This stream is already being recorded.")
        if session.status in TERMINAL:
            raise StreamConflict(f"This stream has {session.status}; start a new session to record.")
        if _active_recordings() + _RECORDING_STARTS >= max_recordings():
            raise StreamLimit(f"At most {max_recordings()} recordings can run at once.")
        _RECORDING_STARTS += 1
        session.recording_starting = True
    try:
        _refresh_if_stale(session)
        row, media_dir = library.create_recording(session.page_url or session.source_url, session.title)
        video_id = row["id"]
        target = media_dir / "recording.mp4"
        try:
            process = _popen(recording_command(session, target), stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=_NO_WINDOW,
                             env=_ffmpeg_env())
        except BaseException as exc:
            library.cancel_and_delete(video_id)
            if isinstance(exc, FileNotFoundError):
                raise StreamUnavailable("FFmpeg is required for recording. Install FFmpeg and add it to PATH.") from None
            raise
        recording = Recording(video_id, media_dir, process, session.id)
        thread = threading.Thread(target=_monitor_recording, args=(session, recording), daemon=True,
                                  name=f"stream-record-{session.id[:8]}")
        recording.thread = thread
        with _LOCK, session.lock:
            # DELETE (or shutdown) may have removed the session while yt-dlp,
            # the library row or Popen were in progress: never publish onto it.
            alive = _SESSIONS.get(session.id) is session and session.status not in TERMINAL
            if alive:
                _RECORDINGS[recording] = session
                session.recording = recording
                session.status = "recording"
                session.error = None
                session.updated_at = time.time()
        if not alive:
            stop_process(process)
            library.cancel_and_delete(video_id)
            raise StreamConflict("This stream was stopped while the recording was starting.")
        library.register_worker(video_id, recording.cancel, thread)
        thread.start()
    finally:
        with _LOCK:
            _RECORDING_STARTS -= 1
            session.recording_starting = False
    _LOG.info("Recording stream %s into library video %s", session.id, video_id)
    return session.payload()


def stop_recording(session_id: str) -> dict:
    session = get_session(session_id)
    recording = session.recording
    if recording is None or recording.status not in RECORDING_ACTIVE:
        raise StreamConflict("This stream is not being recorded.")
    if recording.status == "recording":
        recording.stop_requested.set()
        recording.status = "finalizing"
        session.touch(status="finalizing")
    return session.payload()


def _read_progress(stream, recording: Recording) -> None:
    try:
        for raw in iter(stream.readline, b""):
            line = raw.decode("utf-8", "replace").strip() if isinstance(raw, bytes) else str(raw).strip()
            key, _, value = line.partition("=")
            try:
                if key == "total_size" and value.isdigit():
                    recording.bytes = max(recording.bytes, int(value))
                elif key in ("out_time_us", "out_time_ms") and value.lstrip("-").isdigit():
                    # ffmpeg reports both in microseconds.
                    recording.duration_seconds = max(0.0, int(value) / 1_000_000)
            except ValueError:
                pass
    except (OSError, ValueError):
        pass


def _file_size(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 0


def _watch_process(recording: Recording) -> tuple[threading.Thread | None, threading.Thread | None]:
    process = recording.process
    err = out = None
    if getattr(process, "stderr", None) is not None:
        err = _start_thread(_drain, process.stderr, recording.stderr, name="stream-record-err")
    if getattr(process, "stdout", None) is not None:
        out = _start_thread(_read_progress, process.stdout, recording, name="stream-record-progress")
    return err, out


def _discard_media(recording: Recording) -> None:
    """Remove a deleted recording's folder once its FFmpeg processes have exited.

    Library deletion gives up after a short wait; on Windows the folder cannot be
    removed while FFmpeg still holds the files, so the worker removes it itself.
    """
    for _ in range(10):
        shutil.rmtree(recording.media_dir, ignore_errors=True)
        if not recording.media_dir.exists():
            return
        time.sleep(0.2)


def _mark_shutdown(recording: Recording, while_what: str) -> None:
    recording.status = "failed"
    recording.error = f"ClipFeed was shut down while {while_what}."
    # Report the real size of the file that is kept (the remuxed copy may have
    # replaced the fragmented one while finalizing).
    kept = _file_size(recording.path) or _file_size(recording.media_dir / "recording-final.mp4")
    recording.bytes = max(recording.bytes, kept)
    db.update_video(recording.video_id, status="failed", stage=None, file_size=recording.bytes,
                    error_message=(f"ClipFeed was shut down while this stream was {while_what}. "
                                   "The partial file is kept in the media folder."),
                    completed_at=datetime.now(timezone.utc).isoformat())
    library.unregister_worker(recording.video_id)


def _monitor_recording(session: StreamSession, recording: Recording) -> None:
    try:
        _monitor_recording_inner(session, recording)
    finally:
        with _LOCK:
            _RECORDINGS.pop(recording, None)


def _monitor_recording_inner(session: StreamSession, recording: Recording) -> None:
    process = recording.process
    stderr_thread, progress_thread = _watch_process(recording)
    quit_sent_at = None
    last_update = 0.0
    retried = False
    try:
        while True:
            if recording.cancel.is_set() or recording.shutdown.is_set():
                stop_process(process, graceful=recording.shutdown.is_set(), timeout=3)
                break
            if recording.stop_requested.is_set() and quit_sent_at is None:
                quit_sent_at = time.monotonic()
                try:
                    process.stdin.write(b"q")
                    process.stdin.flush()
                except (OSError, ValueError, AttributeError):
                    pass
            if quit_sent_at is not None and time.monotonic() - quit_sent_at > GRACEFUL_STOP_SECONDS:
                stop_process(process)
            try:
                process.wait(timeout=0.5)
            except subprocess.TimeoutExpired:
                pass
            else:
                if stderr_thread is not None:
                    stderr_thread.join(timeout=2)
                if (not retried and process.returncode != 0 and session.aac_fix
                        and _file_size(recording.path) == 0 and is_aac_filter_error(recording.stderr)
                        and not (recording.cancel.is_set() or recording.shutdown.is_set()
                                 or recording.stop_requested.is_set())):
                    # Non-AAC audio: restart once without the AAC bitstream filter.
                    retried = True
                    with session.lock:
                        session.aac_fix = False
                    recording.stderr.clear()
                    process = recording.process = _popen(
                        recording_command(session, recording.path), stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=_NO_WINDOW,
                        env=_ffmpeg_env())
                    stderr_thread, progress_thread = _watch_process(recording)
                    continue
                break
            now = time.monotonic()
            if now - last_update >= PROGRESS_INTERVAL:
                last_update = now
                recording.bytes = max(recording.bytes, _file_size(recording.path))
                progress = 0
                if session.duration and recording.duration_seconds:
                    progress = int(min(99, recording.duration_seconds / session.duration * 100))
                db.update_video(recording.video_id, file_size=recording.bytes, progress=progress)
                session.touch()
        if progress_thread is not None:
            progress_thread.join(timeout=2)
        recording.bytes = max(recording.bytes, _file_size(recording.path))
        if recording.cancel.is_set():
            recording.status = "stopped"
            recording.error = "The recording was deleted from the library."
            _discard_media(recording)
            library.unregister_worker(recording.video_id)
            _after_recording(session, "ready")
            return
        if recording.shutdown.is_set():
            _mark_shutdown(recording, "recording")
            return
        requested = recording.stop_requested.is_set()
        returncode = process.returncode
        source_error = None if requested or returncode == 0 else (
            recording.stderr[-1] if recording.stderr else f"ffmpeg exited with code {returncode}")
        _finalize(session, recording, source_error)
        if requested:
            _after_recording(session, "ready")
        elif source_error:
            _after_recording(session, "failed", source_error)
        else:
            _after_recording(session, "ended" if session.is_live else "ready")
    except Exception as exc:  # never leave a library row stuck in "downloading"
        _LOG.exception("Recording monitor for stream %s failed.", session.id)
        stop_process(process)
        stop_process(recording.remux_process)
        recording.status = "failed"
        recording.error = str(exc)[:500]
        db.update_video(recording.video_id, status="failed", stage=None, error_message=str(exc)[:2000],
                        completed_at=datetime.now(timezone.utc).isoformat())
        library.unregister_worker(recording.video_id)
        _after_recording(session, "ready")


def _after_recording(session: StreamSession, status: str, error: str | None = None) -> None:
    with session.lock:
        if session.status in ("recording", "finalizing"):
            session.status = status
        if error:
            session.error = error[:500]
        session.updated_at = time.time()
        if status in TERMINAL:
            processes = list(session.viewer_procs)
        else:
            processes = []
    for process in processes:
        stop_process(process)


def _remux(recording: Recording, source: Path, target: Path) -> bool:
    """Rewrite the fragmented recording as a regular faststart MP4.

    Runs as a tracked child that is killed as soon as the recording is deleted
    from the library or ClipFeed shuts down (and after REMUX_TIMEOUT).
    """
    command = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
               *media._local_input(source, "mov"), "-map", "0", "-c", "copy",
               "-movflags", "+faststart", str(target)]
    try:
        process = _popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, creationflags=_NO_WINDOW)
    except OSError:
        return False
    recording.remux_process = process
    deadline = time.monotonic() + REMUX_TIMEOUT
    try:
        while True:
            if (recording.cancel.is_set() or recording.shutdown.is_set()
                    or time.monotonic() > deadline):
                stop_process(process)
                break
            try:
                process.wait(timeout=0.2)
                break
            except subprocess.TimeoutExpired:
                continue
    finally:
        recording.remux_process = None
    if process.returncode != 0 or _file_size(target) == 0:
        try:
            target.unlink(missing_ok=True)
        except OSError:
            pass
        return False
    return True


def _finalize(session: StreamSession, recording: Recording, source_error: str | None) -> None:
    recording.status = "finalizing"
    session.touch(status="finalizing" if session.status == "recording" else session.status)
    video_id = recording.video_id
    db.update_video(video_id, status="processing", stage="finalizing", file_size=recording.bytes)
    if _file_size(recording.path) == 0:
        message = "The recording did not capture any media."
        if source_error:
            message += f" ({source_error[:300]})"
        recording.status = "failed"
        recording.error = message
        db.update_video(video_id, status="failed", stage=None, error_message=message,
                        completed_at=datetime.now(timezone.utc).isoformat())
        library.unregister_worker(video_id)
        return
    final = recording.media_dir / "recording-final.mp4"
    source = recording.path
    if _remux(recording, recording.path, final):
        try:
            recording.path.unlink()
        except OSError:
            pass
        source = final
    # Else keep the fragmented file: it is a valid, playable MP4 on its own.
    if recording.cancel.is_set():
        recording.status = "stopped"
        # Library deletion may have given up while the remux held the files open.
        _discard_media(recording)
        library.unregister_worker(video_id)
        return
    if recording.shutdown.is_set():
        _mark_shutdown(recording, "finalizing")
        return
    row = library.finalize_local_media(video_id, source, recording.media_dir, recording.cancel,
                                       title=session.title)
    if row and row.get("status") == "ready":
        recording.status = "completed"
        recording.error = source_error
        recording.duration_seconds = row.get("duration") or recording.duration_seconds
        recording.bytes = row.get("file_size") or recording.bytes
    elif row is None or recording.cancel.is_set():
        recording.status = "stopped"
    else:
        recording.status = "failed"
        recording.error = (row.get("error_message") or "Finalizing the recording failed.")[:500]
    session.touch()


# -- stop / shutdown -----------------------------------------------------------------

def delete_session(session_id: str) -> dict:
    with _LOCK:
        session = _SESSIONS.pop(session_id, None)
        if session is None:
            raise StreamNotFound("Stream session not found.")
        with session.lock:
            session.status = "stopped"
            session.updated_at = time.time()
            processes = list(session.viewer_procs)
            recording = session.recording
    for process in processes:
        stop_process(process)
    if recording is not None and recording.status == "recording":
        # The monitor thread finalizes into the library in the background; it
        # stays in _RECORDINGS (so shutdown() still reaches it) until it exits.
        recording.stop_requested.set()
        recording.status = "finalizing"
    return {"stopped": True}


def shutdown() -> None:
    """Stop every viewer, recorder and remux FFmpeg child, then the relay."""
    with _LOCK:
        sessions = list(_SESSIONS.values())
        _SESSIONS.clear()
        recordings = list(_RECORDINGS)
    for session in sessions:
        with session.lock:
            session.status = "stopped"
            processes = list(session.viewer_procs)
            recording = session.recording
        for process in processes:
            stop_process(process)
        if recording is not None and recording not in recordings:
            recordings.append(recording)
    for recording in recordings:
        recording.shutdown.set()
    for recording in recordings:
        if recording.thread is not None and recording.thread.is_alive():
            recording.thread.join(timeout=8)
    for recording in recordings:
        # Belt and braces: whatever the monitor did not stop in time.
        stop_process(recording.process, timeout=3)
        stop_process(recording.remux_process)
    stream_relay.stop()


def reset_for_tests() -> None:
    shutdown()
    global _PENDING, _RECORDING_STARTS
    with _LOCK:
        _PENDING = 0
        _RECORDING_STARTS = 0
        _RECORDINGS.clear()
