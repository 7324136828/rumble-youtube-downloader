"""Loopback relay that FFmpeg reads every remote stream input through.

FFmpeg never receives an upstream URL. Each input becomes
``http://127.0.0.1:<port>/r/<session id>/<origin token>/<upstream path?query>``
where the origin token is ``base64(scheme://host:port)`` plus an HMAC keyed
by a per-session secret, so only origins ClipFeed handed out can be relayed.
The path mirrors the upstream path, so relative URIs (HLS, DASH templates,
mov data references) resolve back to the relay.

For every request the relay:

* re-checks the upstream URL and each redirect hop with the SSRF guard and
  connects to the vetted address (no DNS rebinding), following redirects
  itself so FFmpeg is never redirected anywhere;
* sends only the headers the session allows for that exact URL (credentials
  stay on the source's host);
* rewrites HLS playlists and DASH manifests so every URI FFmpeg could open
  points back at the relay, refusing manifests it cannot make safe.

FFmpeg itself runs with ``-protocol_whitelist http,tcp,crypto,data`` (no
https/tls/file), so it can only talk to this relay over plain HTTP.
"""
import base64
import hashlib
import hmac
import http.server
import logging
import re
import threading
from urllib.parse import urlsplit

from ..connectors.base import http_url_host
from . import hls_rewrite, stream_net

_LOG = logging.getLogger(__name__)

MAX_MANIFEST_BYTES = 8 * 1024 * 1024
CHUNK_SIZE = 64 * 1024
_FORWARDED_HEADERS = ("content-type", "content-length", "content-range", "accept-ranges")
_MPD_MARKER = re.compile(rb"<mpd", re.I)
# FFmpeg's DASH probe looks for "<MPD" with av_stristr, which stops at the first
# NUL byte, in at most PROBE_BUF_MAX (1 MiB) of a body, after one skipped ID3v2
# tag. Only that NUL-free lead can make it read a body as a nested manifest.
MPD_SCAN_LIMIT = 2 * 1024 * 1024
_MPD_MARKER_PREFIXES = (b"<", b"<m", b"<mp")

# Set by the streams service: session id -> session (``relay_secret``, ``kind``,
# ``headers_for(url)``) or None.
LOOKUP = None

_LOCK = threading.Lock()
_SERVER = None
_THREAD = None


# -- tokens ----------------------------------------------------------------------

def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def sign(secret: bytes, purpose: str, value: str) -> str:
    return _b64(hmac.new(secret, f"{purpose}\n{value}".encode("utf-8"), hashlib.sha256).digest()[:18])


def make_token(secret: bytes, purpose: str, value: str) -> str:
    """Stateless token: ``base64(value).mac`` (no per-URL state, so no eviction)."""
    return f"{_b64(value.encode('utf-8'))}.{sign(secret, purpose, value)}"


def read_token(secret: bytes, purpose: str, token: str) -> str | None:
    encoded, separator, rest = token.partition(".")
    mac = rest.split(".", 1)[0]
    if not separator or not encoded or not mac or len(encoded) > 16384:
        return None
    try:
        value = _unb64(encoded).decode("utf-8")
    except (ValueError, UnicodeDecodeError):
        return None
    if not hmac.compare_digest(mac.encode("ascii", "replace"), sign(secret, purpose, value).encode("ascii")):
        return None
    return value


# -- URLs ------------------------------------------------------------------------

def split_origin(url: str) -> tuple[str, str]:
    """(``scheme://host[:port]``, path+query without the leading slash)."""
    parts = urlsplit(url)
    origin = f"{parts.scheme.lower()}://{parts.netloc.lower()}"
    rest = parts.path[1:] if parts.path.startswith("/") else parts.path
    if parts.query:
        rest += "?" + parts.query
    return origin, rest


def prefix(session_id: str) -> str:
    return f"{ensure_started()}/r/{session_id}/"


def relay_url(session, url: str) -> str:
    origin, rest = split_origin(url)
    return f"{prefix(session.id)}{make_token(session.relay_secret, 'origin', origin)}/{rest}"


def upstream_url(session, path: str) -> str | None:
    """Map a relay request path back to the upstream URL (None when not ours)."""
    marker = f"/r/{session.id}/"
    if not path.startswith(marker):
        return None
    token, _, rest = path[len(marker):].partition("/")
    if "?" in token:
        token, query = token.split("?", 1)
        rest = "?" + query
    origin = read_token(session.relay_secret, "origin", token)
    if origin is None:
        return None
    url = f"{origin}/{rest}"
    if http_url_host(url) is None or urlsplit(url).netloc.lower() != urlsplit(origin).netloc:
        return None
    return url


# -- server ----------------------------------------------------------------------

class _Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    # SO_REUSEADDR on Windows would let another process bind the same port.
    allow_reuse_address = False
    allow_reuse_port = False


def ensure_started() -> str:
    """Start the relay on an ephemeral loopback port (once); return its base URL."""
    global _SERVER, _THREAD
    with _LOCK:
        if _SERVER is None:
            server = _Server(("127.0.0.1", 0), _Handler)
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.1},
                                      daemon=True, name="stream-relay")
            thread.start()
            _SERVER, _THREAD = server, thread
        return f"http://127.0.0.1:{_SERVER.server_address[1]}"


def stop() -> None:
    global _SERVER, _THREAD
    with _LOCK:
        server, thread = _SERVER, _THREAD
        _SERVER = _THREAD = None
    if server is not None:
        server.shutdown()
        server.server_close()
        if thread is not None:
            thread.join(timeout=2)


def _id3_length(data: bytes) -> int | None:
    """Total size of an ID3v2 tag at the start of ``data`` (None when absent)."""
    if len(data) < 10 or data[:3] != b"ID3" or data[3] == 0xFF or data[4] == 0xFF:
        return None
    size = data[6:10]
    if any(byte & 0x80 for byte in size):
        return None
    length = 10 + ((size[0] << 21) | (size[1] << 14) | (size[2] << 7) | size[3])
    if data[5] & 0x10:  # footer present
        length += 10
    return length


class _Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    server_version = "ClipFeedRelay"
    sys_version = ""

    def log_message(self, format, *args):  # noqa: A002 - never log tokens or URLs
        pass

    def _empty(self, status: int) -> None:
        try:
            self.send_response(status)
            self.send_header("Content-Length", "0")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
        except OSError:
            pass

    def _send_body(self, body: bytes, content_type: str) -> None:
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        expected_host = f"127.0.0.1:{self.server.server_address[1]}"
        if self.headers.get("Host", expected_host) != expected_host:
            return self._empty(403)
        match = re.match(r"^/r/([0-9a-f]{32})/", self.path)
        session = LOOKUP(match.group(1)) if match and LOOKUP else None
        url = upstream_url(session, self.path) if session is not None else None
        if url is None:
            return self._empty(404)
        client = stream_net.sync_client()
        response = None
        try:
            range_header = self.headers.get("Range")
            try:
                response, final_url = stream_net.open_upstream_sync(
                    client, url, session.headers_for, {"Range": range_header} if range_header else None)
            except stream_net.UnsafeUrl:
                return self._empty(403)
            except stream_net.UpstreamUnavailable:
                return self._empty(502)
            self._relay(session, response, final_url)
        except (OSError, ValueError) as exc:
            _LOG.debug("Stream relay request ended early (%s).", type(exc).__name__)
        except Exception:
            _LOG.exception("Stream relay request failed.")
            self._empty(502)
        finally:
            if response is not None:
                response.close()
            client.close()

    def _relay(self, session, response, final_url: str) -> None:
        status = response.status_code
        if status >= 400 and status != 416:
            return self._empty(status if status < 500 else 502)
        chunks = response.iter_raw(CHUNK_SIZE)
        head = bytearray()
        for chunk in chunks:
            head.extend(chunk)
            if len(head) >= 16:
                break
        # Skip ID3v2 tags (FFmpeg skips them while probing) before sniffing.
        offset = 0
        starts = [0]
        while True:
            length = _id3_length(bytes(head[offset:offset + 10]))
            if length is None:
                break
            while len(head) < offset + length + 16:
                chunk = next(chunks, None)
                if chunk is None:
                    break
                head.extend(chunk)
                if len(head) > MAX_MANIFEST_BYTES:
                    return self._empty(502)
            offset += length
            starts.append(offset)
        lead = bytes(head[offset:offset + 64]).lstrip(b"\xef\xbb\xbf").lstrip()
        content_type = response.headers.get("content-type")
        is_playlist = lead.startswith(b"#EXTM3U") or hls_rewrite.looks_like_playlist(content_type, final_url)
        is_mpd = not is_playlist and hls_rewrite.looks_like_mpd(content_type, final_url, bytes(head))
        if is_playlist or is_mpd:
            body = bytearray(head)
            for chunk in chunks:
                body.extend(chunk)
                if len(body) > MAX_MANIFEST_BYTES:
                    return self._empty(502)
            text = bytes(body[offset:]).decode("utf-8", "replace")
            to_relay = lambda absolute: relay_url(session, absolute)  # noqa: E731
            try:
                if is_playlist:
                    if not text.lstrip("﻿").lstrip().startswith("#EXTM3U"):
                        return self._empty(502)
                    rewritten = hls_rewrite.rewrite_playlist(text, final_url, to_relay,
                                                             strict_prefix=prefix(session.id))
                    return self._send_body(rewritten.encode("utf-8"), "application/vnd.apple.mpegurl")
                rewritten = hls_rewrite.rewrite_mpd(text, final_url, to_relay,
                                                    relay_prefix=prefix(session.id))
                return self._send_body(rewritten.encode("utf-8"), "application/dash+xml")
            except hls_rewrite.UnsafeManifest as exc:
                _LOG.warning("Refused a stream manifest for session %s: %s", session.id, exc)
                return self._empty(502)
        # A DASH session's FFmpeg may probe any body as a nested manifest; never
        # let it see one the relay did not rewrite. Decided before any byte is sent.
        if session.kind == "dash":
            ended = False
            while len(head) < MPD_SCAN_LIMIT and any(head.find(b"\x00", start) < 0 for start in starts):
                chunk = next(chunks, None)
                if chunk is None:
                    ended = True
                    break
                head.extend(chunk)
            if embeds_mpd(bytes(head), starts, ended):
                _LOG.warning("Refused a body that embeds a DASH manifest (session %s).", session.id)
                return self._empty(502)
        self.send_response(status)
        for name in _FORWARDED_HEADERS:
            if name in response.headers:
                self.send_header(name.title(), response.headers[name])
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        for chunk in _chain(bytes(head), chunks):
            if chunk:
                self.wfile.write(chunk)


def embeds_mpd(head: bytes, starts, ended: bool) -> bool:
    """Could FFmpeg's DASH probe read ``head`` (a body's first bytes) as an MPD?

    Checks the NUL-free run from each probe start (the body start and after
    each ID3v2 tag) for "<mpd". A body with no NUL at all could also continue
    a marker into the next body FFmpeg reads, so one ending in "<", "<m" or
    "<mp" is refused too. Ordinary media has a NUL within its first bytes,
    so the rest of the body is never scanned (no false positives in long
    recordings).
    """
    for start in starts:
        if start >= len(head) and not (start == 0 and ended):
            continue
        nul = head.find(b"\x00", start)
        lead = head[start:nul if nul >= 0 else MPD_SCAN_LIMIT]
        if _MPD_MARKER.search(lead):
            return True
        if nul < 0 and ended and lead.lower().endswith(_MPD_MARKER_PREFIXES):
            return True
    return False


def _chain(first: bytes, rest):
    if first:
        yield first
    yield from rest
