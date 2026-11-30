"""Stream session API/service tests with mocked processes, yt-dlp and HTTP (no network)."""
import asyncio
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from collections import deque
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

os.environ.setdefault("JOBS_DB_PATH", str(Path(tempfile.mkdtemp()) / "test_jobs.db"))
os.environ.setdefault("MEDIA_ROOT", str(Path(tempfile.mkdtemp()) / "media"))

import httpx  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import config  # noqa: E402
from app.main import _upload_source_url, app  # noqa: E402
from app.routers.streams import ClosingStreamingResponse  # noqa: E402
from app.schemas.streams import StreamCreateRequest, filter_stream_headers  # noqa: E402
from app.services import (connector_tools, db, hls_rewrite, library, media, stream_net,  # noqa: E402
                          stream_relay, streams, transcripts)

PUBLIC_IP = "93.184.216.34"
PRIVATE_HOSTS = {"intranet.streamhost.com": "10.0.0.5", "metadata.cloudhost.com": "169.254.169.254"}


def fake_resolve(host, port):
    return [PRIVATE_HOSTS.get(host, PUBLIC_IP)]


class Body(httpx.SyncByteStream, httpx.AsyncByteStream):
    """Unread response body (httpx pre-reads ``content=`` bytes, unlike real responses)."""

    def __init__(self, data: bytes):
        self.data = data

    def __iter__(self):
        if self.data:
            yield self.data

    async def __aiter__(self):
        if self.data:
            yield self.data


def mock_response(status, headers=None, body=b""):
    return httpx.Response(status, headers=headers or {},
                          stream=Body(body.encode() if isinstance(body, str) else body))


def wait_until(predicate, timeout=5.0, interval=0.02):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(interval)
    return predicate()


class FakePipe:
    """stdout/stderr stand-in: queued chunks, then EOF (or block until the process exits)."""

    def __init__(self, process, chunks=(), endless=False, filler=b""):
        self.process = process
        self.chunks = deque(chunks)
        self.endless = endless
        self.filler = filler

    def read1(self, size=-1):
        if self.chunks:
            return self.chunks.popleft()
        if self.endless and self.filler:
            if self.process.exited.wait(0.01):
                return b""
            return self.filler
        if self.endless:
            self.process.exited.wait()
        return b""

    read = read1

    def readline(self):
        return self.read1()


class FakeStdin:
    def __init__(self, process):
        self.process = process
        self.data = b""

    def write(self, data):
        self.data += data
        if b"q" in data and self.process.quits:
            self.process.finish(0)
        return len(data)

    def flush(self):
        pass

    def close(self):
        pass


class FakeProcess:
    def __init__(self, args, stdout=(), stderr=(), endless=False, returncode=0, filler=b"",
                 quits=True, progress=()):
        self.args = list(args)
        self.pid = 4242
        self.exited = threading.Event()
        self.returncode = None
        self.quits = quits
        self.killed = False
        self.terminated = False
        if progress:
            stdout = list(progress)
        self.stdout = FakePipe(self, stdout, endless, filler)
        self.stderr = FakePipe(self, stderr)
        self.stdin = FakeStdin(self)
        if not endless:
            self.finish(returncode)

    def finish(self, code):
        if self.returncode is None:
            self.returncode = code
        self.exited.set()

    def poll(self):
        return self.returncode

    def wait(self, timeout=None):
        if not self.exited.wait(timeout):
            raise subprocess.TimeoutExpired(self.args, timeout)
        return self.returncode

    def kill(self):
        self.killed = True
        self.finish(-9)

    def terminate(self):
        self.terminated = True
        self.finish(-15)


class Popen:
    """Records spawned commands; ``factory(args)`` builds each FakeProcess.

    Remux commands (``+faststart``) are answered by ``remux(args)``, which copies
    the source like FFmpeg would unless ``remux_returncode`` says otherwise.
    """

    def __init__(self, factory=None):
        self.calls = []
        self.kwargs = []
        self.processes = []
        self.remux_returncode = 0
        self.factory = factory or (lambda args: FakeProcess(args, stdout=[b"ftyp-moov", b"moof-mdat"]))

    def remux(self, args):
        if self.remux_returncode == 0:
            source = Path(args[args.index("-i") + 1])
            Path(args[-1]).write_bytes(source.read_bytes())
        return FakeProcess(args, returncode=self.remux_returncode)

    def __call__(self, args, **kwargs):
        self.calls.append(list(args))
        self.kwargs.append(kwargs)
        process = self.remux(list(args)) if "+faststart" in args else self.factory(list(args))
        self.processes.append(process)
        return process

    def media_calls(self):
        return [call for call in self.calls if "+faststart" not in call]


def recorder_factory(media_bytes=b"\x00\x00\x00\x18ftypisom-recorded-bytes", endless=True, returncode=0):
    def factory(args):
        if "-progress" in args:
            target = Path(args[-1])
            target.write_bytes(media_bytes)
            return FakeProcess(args, endless=endless, returncode=returncode,
                               progress=[b"total_size=%d\n" % len(media_bytes), b"out_time_us=5000000\n",
                                         b"progress=continue\n"])
        return FakeProcess(args, endless=True, filler=b"x" * 32)
    return factory


def fake_remux(args, **kwargs):
    raise AssertionError(f"unexpected command {args[:3]}")


def relay_inputs(args):
    """The upstream URLs behind each relayed ``-i`` argument of an FFmpeg command."""
    urls = []
    for index, arg in enumerate(args):
        if arg == "-i":
            relayed = args[index + 1]
            assert relayed.startswith(stream_relay.ensure_started() + "/r/"), relayed
            path = "/" + relayed.split("/", 3)[3]
            session = streams._relay_lookup(path.split("/")[2])
            urls.append(stream_relay.upstream_url(session, path))
    return urls


FAKE_PROBE = {"streams": [{"codec_type": "video", "codec_name": "h264", "width": 64, "height": 48},
                          {"codec_type": "audio", "codec_name": "aac"}],
              "format": {"format_name": "mov,mp4,m4a,3gp,3g2,mj2", "duration": "5.0"}}

VOD_PLAYLIST = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\nseg0.ts\n#EXTINF:2.0,\nseg1.ts\n#EXT-X-ENDLIST\n"
LIVE_PLAYLIST = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:2.0,\nseg7.ts\n"


class StreamTestCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()

    def setUp(self):
        streams.reset_for_tests()
        self.addCleanup(streams.reset_for_tests)
        for name in ("STREAMS_MAX_SESSIONS", "STREAMS_MAX_RECORDINGS", "STREAMS_MAX_VIEWERS",
                     "STREAMS_ALLOW_PRIVATE_HOSTS", "FRONTEND_PUBLIC_URL", "FRONTEND_URL"):
            self.enterContext(patch.dict(os.environ, {name: ""}))
        self.enterContext(patch.object(stream_net, "_resolve", fake_resolve))
        self.popen = Popen()
        self.enterContext(patch.object(streams, "_popen", self.popen))
        self.run_calls = []
        self.enterContext(patch.object(streams, "_run", self._run))
        self.ytdlp_info = {}
        self.ytdlp_result = None
        self.requests = []
        self.routes = {}
        self.enterContext(patch.object(stream_net, "TRANSPORT", httpx.MockTransport(self._handle)))
        self.client = TestClient(app)

    # -- fakes ---------------------------------------------------------------------
    def _run(self, args, **kwargs):
        self.run_calls.append(list(args))
        if "-J" in args:
            if isinstance(self.ytdlp_result, BaseException):
                raise self.ytdlp_result
            if self.ytdlp_result is not None:
                return self.ytdlp_result
            return subprocess.CompletedProcess(args, 0, json.dumps(self.ytdlp_info), "")
        return fake_remux(args, **kwargs)

    def _handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        url = str(request.url)
        route = self.routes.get(url)
        if route is None:
            return httpx.Response(404, text="missing")
        if callable(route):
            return route(request)
        status, headers, body = route
        return mock_response(status, headers, body)

    def serve(self, url, body, content_type="application/vnd.apple.mpegurl", status=200, headers=None):
        self.routes[url] = (status, {"content-type": content_type, **(headers or {})}, body)

    def create(self, expected=201, **body):
        response = self.client.post("/api/streams", json=body)
        self.assertEqual(response.status_code, expected, response.text)
        return response.json()


class ExtensionInfoTest(StreamTestCase):
    def test_info_reports_capabilities_limits_and_frontend_url(self):
        with patch.dict(os.environ, {"FRONTEND_PUBLIC_URL": "http://localhost:5173/",
                                     "STREAMS_MAX_SESSIONS": "3", "STREAMS_MAX_RECORDINGS": "1"}), \
                patch("app.routers.extension.shutil.which", return_value=None):
            info = self.client.get("/api/extension/info").json()
        self.assertEqual(info["app"], "clipfeed")
        self.assertEqual(info["api_version"], 1)
        self.assertIsInstance(info["backend_version"], str)
        self.assertEqual(info["frontend_url"], "http://localhost:5173")
        self.assertEqual(info["capabilities"], {"library_download": True, "upload": True, "streams": True,
                                                "live_record": True, "ffmpeg": False})
        self.assertEqual(info["limits"], {"max_streams": 3, "max_recordings": 1,
                                          "max_upload_bytes": config.MAX_UPLOAD_BYTES})

    def test_frontend_url_falls_back_to_the_launchers_frontend_url(self):
        # run.py and the packaged launcher set FRONTEND_URL, not FRONTEND_PUBLIC_URL.
        with patch.dict(os.environ, {"FRONTEND_URL": "http://127.0.0.1:5173/"}):
            self.assertEqual(self.client.get("/api/extension/info").json()["frontend_url"],
                             "http://127.0.0.1:5173")
            with patch.dict(os.environ, {"FRONTEND_PUBLIC_URL": "https://clipfeed.lan"}):
                self.assertEqual(self.client.get("/api/extension/info").json()["frontend_url"],
                                 "https://clipfeed.lan")

    def test_defaults(self):
        info = self.client.get("/api/extension/info").json()
        self.assertIsNone(info["frontend_url"])
        self.assertEqual(info["limits"]["max_streams"], 8)
        self.assertEqual(info["limits"]["max_recordings"], 2)


class RequestValidationTest(StreamTestCase):
    def test_header_allowlist_is_case_insensitive_and_drops_others(self):
        headers = filter_stream_headers({"referer": "https://a.com/", "USER-AGENT": "UA", "Cookie": "a=1",
                                         "authorization": "Bearer t", "oRiGiN": "https://a.com",
                                         "Host": "evil", "X-Forwarded-For": "1.2.3.4", "Range": "bytes=0-"})
        self.assertEqual(headers, {"Referer": "https://a.com/", "User-Agent": "UA", "Cookie": "a=1",
                                   "Authorization": "Bearer t", "Origin": "https://a.com"})

    def test_crlf_and_oversized_header_values_are_rejected(self):
        for value in ("a\r\nX-Injected: 1", "a\nb", "a\rb", "a\0b", "x" * 8193):
            with self.subTest(value=value[:20]):
                response = self.client.post("/api/streams", json={
                    "url": "https://cdn.streamhost.com/a.mp4", "headers": {"Referer": value}})
                self.assertEqual(response.status_code, 422)
        # Unknown names are dropped before validation, even with line breaks.
        self.assertEqual(filter_stream_headers({"X-Other": "a\r\nb"}), {})
        response = self.client.post("/api/streams", json={
            "url": "https://cdn.streamhost.com/a.mp4", "headers": {"Referer": 5}})
        self.assertEqual(response.status_code, 422)

    def test_unknown_fields_and_long_urls_are_rejected(self):
        self.assertEqual(self.client.post("/api/streams", json={
            "url": "https://cdn.streamhost.com/a.mp4", "extra": 1}).status_code, 422)
        self.assertEqual(self.client.post("/api/streams", json={
            "url": "https://cdn.streamhost.com/" + "a" * 4000}).status_code, 422)
        self.assertEqual(self.client.post("/api/streams", json={
            "url": "https://cdn.streamhost.com/a.mp4", "quality": "4k"}).status_code, 422)

    def test_invalid_urls_are_400(self):
        for url in ("ftp://cdn.streamhost.com/a.mp4", "javascript:alert(1)", "https://user:pw@cdn.streamhost.com/a.mp4",
                    "not a url", "file:///etc/passwd"):
            with self.subTest(url=url):
                self.assertEqual(self.client.post("/api/streams", json={"url": url}).status_code, 400)
        self.assertEqual(self.client.post("/api/streams", json={
            "url": "https://cdn.streamhost.com/a.mp4", "page_url": "ftp://x.com/"}).status_code, 400)

    def test_ssrf_guard_blocks_private_loopback_link_local_and_multicast(self):
        for url in ("http://127.0.0.1/a.mp4", "http://localhost/a.m3u8", "http://10.1.2.3/a.mp4",
                    "http://192.168.1.10/live.m3u8", "http://[::1]/a.mp4", "http://169.254.169.254/latest",
                    "http://224.0.0.1/a.ts", "http://[::ffff:10.0.0.1]/a.mp4", "http://0.0.0.0/a.mp4",
                    "https://intranet.streamhost.com/a.m3u8", "https://metadata.cloudhost.com/a.mp4",
                    "http://printer/a.mp4", "http://cam.local/a.m3u8"):
            with self.subTest(url=url):
                response = self.client.post("/api/streams", json={"url": url})
                self.assertEqual(response.status_code, 400, response.text)
        response = self.client.post("/api/streams", json={"url": "https://cdn.streamhost.com/a.mp4",
                                                          "page_url": "http://192.168.0.1/"})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(streams.list_sessions(), [])

    def test_private_hosts_allowed_with_env_opt_in(self):
        with patch.dict(os.environ, {"STREAMS_ALLOW_PRIVATE_HOSTS": "1"}):
            session = self.create(url="http://192.168.1.10/cam.mp4", is_live=True)
        self.assertEqual(session["kind"], "progressive")
        self.assertTrue(session["is_live"])

    def test_unresolvable_host_is_rejected(self):
        def failing(host, port):
            raise stream_net.UnsafeUrl(f"The host {host} could not be resolved.")
        with patch.object(stream_net, "_resolve", failing):
            response = self.client.post("/api/streams", json={"url": "https://nowhere.streamhost.com/a.mp4"})
        self.assertEqual(response.status_code, 400)


class DirectResolutionTest(StreamTestCase):
    def test_progressive_direct_url(self):
        session = self.create(url="https://cdn.streamhost.com/v/clip.mp4?sig=1", title="Clip",
                              thumbnail_url="https://cdn.streamhost.com/t.jpg", source="extension")
        self.assertEqual(session["kind"], "progressive")
        self.assertFalse(session["is_live"])
        self.assertEqual(session["title"], "Clip")
        self.assertEqual(session["source"], "extension")
        self.assertEqual(session["status"], "ready")
        self.assertEqual(session["thumbnail_url"], "https://cdn.streamhost.com/t.jpg")
        self.assertEqual(session["playback"], {"mp4": f"/api/streams/{session['id']}/live.mp4", "hls": None})
        self.assertIsNone(session["recording"])
        self.assertEqual(session["viewers"], 0)
        self.assertEqual(len(session["id"]), 32)

    def test_invalid_thumbnail_is_ignored(self):
        session = self.create(url="https://cdn.streamhost.com/v/clip.mp4", thumbnail_url="javascript:x")
        self.assertIsNone(session["thumbnail_url"])

    def test_hls_vod_and_live_detection(self):
        self.serve("https://cdn.streamhost.com/vod/index.m3u8", VOD_PLAYLIST)
        self.serve("https://cdn.streamhost.com/live/index.m3u8", LIVE_PLAYLIST)
        vod = self.create(url="https://cdn.streamhost.com/vod/index.m3u8", is_live=True)
        self.assertEqual((vod["kind"], vod["is_live"], vod["duration"]), ("hls", False, 4.0))
        self.assertEqual(vod["playback"]["hls"], f"/api/streams/{vod['id']}/index.m3u8")
        live = self.create(url="https://cdn.streamhost.com/live/index.m3u8", is_live=False)
        self.assertEqual((live["kind"], live["is_live"], live["duration"]), ("hls", True, None))

    def test_master_playlist_selects_variant_and_separate_audio(self):
        master = "\n".join([
            "#EXTM3U",
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="en",DEFAULT=YES,URI="audio.m3u8"',
            '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,AUDIO="aud"',
            "720.m3u8",
            '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="aud"',
            "1080.m3u8",
        ])
        self.serve("https://cdn.streamhost.com/m/master.m3u8", master)
        self.serve("https://cdn.streamhost.com/m/720.m3u8", LIVE_PLAYLIST)
        session = self.create(url="https://cdn.streamhost.com/m/master.m3u8", quality="720p",
                              headers={"Referer": "https://site.streamhost.com/"})
        internal = streams.get_session(session["id"])
        self.assertEqual(internal.inputs, ["https://cdn.streamhost.com/m/720.m3u8",
                                           "https://cdn.streamhost.com/m/audio.m3u8"])
        self.assertTrue(session["is_live"])
        self.assertEqual(internal.hls_url, "https://cdn.streamhost.com/m/master.m3u8")
        # The extension-captured Referer reached the manifest server.
        self.assertTrue(all(r.headers.get("referer") == "https://site.streamhost.com/" for r in self.requests))
        command = streams.viewer_command(internal)
        self.assertEqual(command.count("-i"), 2)
        self.assertIn("1:a:0?", command)

    def test_hls_drm_and_upstream_errors_are_422(self):
        self.serve("https://cdn.streamhost.com/drm.m3u8",
                   '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k",KEYFORMAT="com.apple.streamingkeydelivery"\n'
                   "#EXTINF:2,\na.ts\n")
        response = self.client.post("/api/streams", json={"url": "https://cdn.streamhost.com/drm.m3u8"})
        self.assertEqual(response.status_code, 422)
        self.assertIn("DRM", response.json()["detail"])
        response = self.client.post("/api/streams", json={"url": "https://cdn.streamhost.com/missing.m3u8"})
        self.assertEqual(response.status_code, 422)
        self.assertIn("HTTP 404", response.json()["detail"])
        self.serve("https://cdn.streamhost.com/html.m3u8", "<html>nope</html>", "text/html")
        self.assertEqual(self.client.post("/api/streams", json={
            "url": "https://cdn.streamhost.com/html.m3u8"}).status_code, 422)

    def test_manifest_redirect_to_private_host_is_blocked(self):
        self.routes["https://cdn.streamhost.com/r.m3u8"] = (302, {"location": "http://10.0.0.7/x.m3u8"}, "")
        response = self.client.post("/api/streams", json={"url": "https://cdn.streamhost.com/r.m3u8"})
        self.assertEqual(response.status_code, 400)
        self.assertFalse(any("10.0.0.7" in str(r.url) for r in self.requests))

    def test_dash_live_and_drm(self):
        self.serve("https://cdn.streamhost.com/d/live.mpd", '<MPD type="dynamic"><Period/></MPD>', "application/dash+xml")
        session = self.create(url="https://cdn.streamhost.com/d/live.mpd")
        self.assertEqual((session["kind"], session["is_live"], session["playback"]["hls"]), ("dash", True, None))
        self.serve("https://cdn.streamhost.com/d/drm.mpd",
                   '<MPD type="static"><Period><AdaptationSet><ContentProtection schemeIdUri="urn:uuid:x"/>'
                   "</AdaptationSet></Period></MPD>", "application/dash+xml")
        response = self.client.post("/api/streams", json={"url": "https://cdn.streamhost.com/d/drm.mpd"})
        self.assertEqual(response.status_code, 422)
        self.assertIn("DRM", response.json()["detail"])

    def test_classify(self):
        self.assertEqual(streams.classify("https://h.com/a/b.M3U8?x=1"), "hls")
        self.assertEqual(streams.classify("https://h.com/a.mpd"), "dash")
        self.assertEqual(streams.classify("https://h.com/a.webm"), "progressive")
        self.assertEqual(streams.classify("https://www.youtube.com/watch?v=abc"), "page")
        self.assertEqual(streams.classify("https://h.com/a.mp4", "page"), "page")


class YtDlpResolutionTest(StreamTestCase):
    def adaptive_info(self, **extra):
        return {"id": "abc", "title": "A video", "thumbnail": "https://i.ytimg.com/vi/abc/hq.jpg",
                "duration": 125, "is_live": False, "live_status": "not_live",
                "requested_formats": [
                    {"url": "https://rr1.googlevideo.com/videoplayback?itag=137", "protocol": "https",
                     "vcodec": "avc1.640028", "acodec": "none",
                     "http_headers": {"User-Agent": "Mozilla/5.0 test", "Accept": "*/*",
                                      "Sec-Fetch-Mode": "navigate", "Referer": "https://www.youtube.com/"},
                     "cookies": "VISITOR=v1; Domain=.googlevideo.com; Path=/; Secure; Expires=1999999999"},
                    {"url": "https://rr1.googlevideo.com/videoplayback?itag=140", "protocol": "https",
                     "vcodec": "none", "acodec": "mp4a.40.2"},
                ], **extra}

    def test_page_resolves_adaptive_formats_with_headers_and_cookies(self):
        self.ytdlp_info = self.adaptive_info()
        session = self.create(url="https://www.youtube.com/watch?v=abc", quality="720p")
        self.assertEqual(session["kind"], "adaptive")
        self.assertFalse(session["is_live"])
        self.assertEqual(session["title"], "A video")
        self.assertEqual(session["thumbnail_url"], "https://i.ytimg.com/vi/abc/hq.jpg")
        self.assertEqual(session["page_url"], "https://www.youtube.com/watch?v=abc")
        self.assertEqual(session["duration"], 125)
        command = self.run_calls[0]
        self.assertIn("-J", command)
        self.assertIn("--no-playlist", command)
        self.assertIn("--no-warnings", command)
        self.assertEqual(command[-2:], ["--", "https://www.youtube.com/watch?v=abc"])
        selector = command[command.index("-f") + 1]
        self.assertTrue(selector.startswith("bv*[vcodec^=avc1][height<=720]"), selector)
        self.assertIn("ba[acodec^=mp4a]", selector)
        internal = streams.get_session(session["id"])
        self.assertEqual(internal.headers, {"User-Agent": "Mozilla/5.0 test", "Referer": "https://www.youtube.com/"})
        self.assertEqual(internal.headers_for("https://rr1.googlevideo.com/x")["Cookie"], "VISITOR=v1")
        self.assertNotIn("Cookie", internal.headers_for("https://other.cdn.net/x"))
        args = streams.viewer_command(internal)
        # FFmpeg reads both formats through the relay and never gets the cookies.
        self.assertNotIn("-cookies", args)
        self.assertNotIn("VISITOR", " ".join(args))
        self.assertEqual(relay_inputs(args), ["https://rr1.googlevideo.com/videoplayback?itag=137",
                                              "https://rr1.googlevideo.com/videoplayback?itag=140"])
        self.assertIn("aac_adtstoasc", args)

    def test_live_hint_prefers_single_hls(self):
        self.ytdlp_info = {"title": "Live now", "is_live": True, "live_status": "is_live", "protocol": "m3u8_native",
                           "url": "https://manifest.googlevideo.com/api/manifest/hls_playlist/index.m3u8",
                           "acodec": "mp4a.40.2", "vcodec": "avc1.4d401f"}
        session = self.create(url="https://rumble.com/v123-live.html", is_live=True, quality="1080p")
        selector = self.run_calls[0][self.run_calls[0].index("-f") + 1]
        self.assertTrue(selector.startswith("b[protocol^=m3u8][height<=1080]"), selector)
        self.assertEqual((session["kind"], session["is_live"]), ("hls", True))
        self.assertIsNone(session["duration"])
        self.assertEqual(session["playback"]["hls"], f"/api/streams/{session['id']}/index.m3u8")

    def test_unknown_ytdlp_live_state_is_settled_by_the_manifest_or_the_hint(self):
        # Generic/html5 extractors leave is_live and live_status unset.
        live_url = "https://cdn.streamhost.com/page-live/index.m3u8"
        vod_url = "https://cdn.streamhost.com/page-vod/index.m3u8"
        self.serve(live_url, "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\na.ts\n#EXTINF:2.0,\nb.ts\n")
        self.serve(vod_url, "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\na.ts\n#EXTINF:1.5,\nb.ts\n#EXT-X-ENDLIST\n")
        unknown = {"title": "Page", "is_live": None, "live_status": None, "extractor": "html5",
                   "protocol": "m3u8_native"}
        cases = [
            (live_url, True, None, (True, None)),       # no ENDLIST: live, whatever the hint
            (live_url, None, 30, (True, None)),          # a live stream has no duration
            (vod_url, True, None, (False, 3.5)),        # ENDLIST: the manifest wins over the hint
            ("https://cdn.streamhost.com/missing/index.m3u8", True, None, (True, None)),  # unreadable: hint
            ("https://cdn.streamhost.com/missing/index.m3u8", None, None, (False, None)),
        ]
        for url, hint, duration, expected in cases:
            with self.subTest(url=url, hint=hint):
                streams.reset_for_tests()
                self.ytdlp_info = {**unknown, "url": url, "duration": duration}
                body = {"url": "https://www.streamhost.com/page-live.html"}
                if hint is not None:
                    body["is_live"] = hint
                session = self.create(**body)
                self.assertEqual((session["kind"], session["is_live"], session["duration"]), ("hls", *expected))
        # Progressive formats have no manifest: the hint decides.
        for hint, expected in ((True, True), (None, False)):
            with self.subTest(progressive_hint=hint):
                streams.reset_for_tests()
                self.ytdlp_info = {**unknown, "protocol": "https", "url": "https://cdn.streamhost.com/v.mp4"}
                body = {"url": "https://www.streamhost.com/page.html"}
                if hint is not None:
                    body["is_live"] = hint
                self.assertEqual(self.create(**body)["is_live"], expected)
        # A state yt-dlp knows is never overridden by the hint.
        streams.reset_for_tests()
        self.ytdlp_info = {**unknown, "live_status": "was_live", "url": live_url}
        self.assertFalse(self.create(url="https://www.streamhost.com/page.html", is_live=True)["is_live"])

    def test_dash_protocol_uses_manifest_url(self):
        self.ytdlp_info = {"title": "D", "protocol": "http_dash_segments", "url": "https://c.streamhost.com/frag",
                           "manifest_url": "https://c.streamhost.com/manifest.mpd", "live_status": "was_live"}
        session = self.create(url="https://video.streamhost.com/watch/1")
        self.assertEqual(session["kind"], "dash")
        self.assertEqual(streams.get_session(session["id"]).inputs, ["https://c.streamhost.com/manifest.mpd"])

    def test_resolution_errors(self):
        cases = [
            (self.adaptive_info(has_drm=True), "DRM"),
            ({"title": "Soon", "live_status": "is_upcoming"}, "not started"),
            ({"_type": "playlist", "entries": []}, "playlist"),
        ]
        for info, message in cases:
            with self.subTest(message=message):
                self.ytdlp_info = info
                response = self.client.post("/api/streams", json={"url": "https://www.youtube.com/watch?v=x"})
                self.assertEqual(response.status_code, 422)
                self.assertIn(message, response.json()["detail"])
        self.ytdlp_result = subprocess.CompletedProcess([], 1, "", "WARNING: x\nERROR: [generic] Unsupported URL: https://x\n")
        response = self.client.post("/api/streams", json={"url": "https://www.streamhost.com/page"})
        self.assertEqual(response.status_code, 422)
        self.assertIn("not supported", response.json()["detail"])
        self.ytdlp_result = subprocess.TimeoutExpired(["yt-dlp"], 45)
        response = self.client.post("/api/streams", json={"url": "https://www.streamhost.com/page"})
        self.assertEqual(response.status_code, 422)
        self.assertIn("45 seconds", response.json()["detail"])
        self.ytdlp_result = subprocess.CompletedProcess([], 0, "not json", "")
        self.assertEqual(self.client.post("/api/streams", json={"url": "https://www.streamhost.com/p"}).status_code, 422)
        self.assertEqual(streams.list_sessions(), [])

    def test_resolved_private_media_url_is_blocked(self):
        self.ytdlp_info = {"title": "x", "protocol": "https", "url": "http://10.0.0.9/video.mp4"}
        response = self.client.post("/api/streams", json={"url": "https://www.streamhost.com/page"})
        self.assertEqual(response.status_code, 400)

    def test_cookie_file_setting_is_passed_as_private_copy(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        cookie_file = folder / "cookies.txt"
        cookie_file.write_text("# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tsecret\n")
        seen = {}

        def run(args, **kwargs):
            jar = Path(args[args.index("--cookies") + 1])
            seen["jar"], seen["content"] = jar, jar.read_text()
            return subprocess.CompletedProcess(args, 0, json.dumps(self.adaptive_info()), "")

        settings = {**db.get_download_settings(), "cookie_file": str(cookie_file), "cookie_browser": ""}
        with patch.object(db, "get_download_settings", return_value=settings), patch.object(streams, "_run", run):
            self.create(url="https://www.youtube.com/watch?v=abc")
        self.assertNotEqual(seen["jar"], cookie_file)
        self.assertIn("SID\tsecret", seen["content"])
        self.assertFalse(seen["jar"].exists())

    def test_browser_cookie_setting(self):
        settings = {**db.get_download_settings(), "cookie_file": "", "cookie_browser": "firefox",
                    "cookie_browser_profile": "work"}
        self.ytdlp_info = self.adaptive_info()
        with patch.object(db, "get_download_settings", return_value=settings), \
                patch.object(config, "YTDLP_COOKIE_FILE", None):
            self.create(url="https://www.youtube.com/watch?v=abc")
        command = self.run_calls[0]
        self.assertEqual(command[command.index("--cookies-from-browser") + 1], "firefox:work")

    def test_stale_urls_are_re_resolved_before_spawning(self):
        self.ytdlp_info = self.adaptive_info()
        session = self.create(url="https://www.youtube.com/watch?v=abc")
        internal = streams.get_session(session["id"])
        self.client.get(session["playback"]["mp4"])
        self.assertEqual(len(self.run_calls), 1)
        internal.resolved_at -= streams.RESOLVE_MAX_AGE + 1
        fresh = self.adaptive_info()
        fresh["requested_formats"][0]["url"] = "https://rr9.googlevideo.com/videoplayback?itag=137&fresh=1"
        self.ytdlp_info = fresh
        self.client.get(session["playback"]["mp4"])
        self.assertEqual(len(self.run_calls), 2)
        self.assertIn("https://rr9.googlevideo.com/videoplayback?itag=137&fresh=1", relay_inputs(self.popen.calls[-1]))


class LifecycleTest(StreamTestCase):
    def test_list_get_delete(self):
        first = self.create(url="https://cdn.streamhost.com/1.mp4")
        time.sleep(0.01)
        second = self.create(url="https://cdn.streamhost.com/2.mp4")
        listed = self.client.get("/api/streams").json()
        self.assertEqual([s["id"] for s in listed], [second["id"], first["id"]])
        self.assertEqual(self.client.get(f"/api/streams/{first['id']}").json()["source_url"],
                         "https://cdn.streamhost.com/1.mp4")
        self.assertEqual(self.client.get("/api/streams/nope").status_code, 404)
        self.assertEqual(self.client.delete(f"/api/streams/{first['id']}").json(), {"stopped": True})
        self.assertEqual(self.client.get(f"/api/streams/{first['id']}").status_code, 404)
        self.assertEqual(self.client.delete(f"/api/streams/{first['id']}").status_code, 404)

    def test_session_limit_429(self):
        with patch.dict(os.environ, {"STREAMS_MAX_SESSIONS": "2"}):
            a = self.create(url="https://cdn.streamhost.com/1.mp4")
            self.create(url="https://cdn.streamhost.com/2.mp4")
            response = self.client.post("/api/streams", json={"url": "https://cdn.streamhost.com/3.mp4"})
            self.assertEqual(response.status_code, 429)
            self.client.delete(f"/api/streams/{a['id']}")
            self.create(url="https://cdn.streamhost.com/3.mp4")

    def test_viewer_limit_429(self):
        session = self.create(url="https://cdn.streamhost.com/1.mp4")
        with patch.dict(os.environ, {"STREAMS_MAX_VIEWERS": "1"}):
            viewer = streams.open_viewer(session["id"])
            self.assertEqual(self.client.get(session["playback"]["mp4"]).status_code, 429)
            viewer.close()
            self.assertEqual(self.client.get(session["playback"]["mp4"]).status_code, 200)


class LiveMp4Test(StreamTestCase):
    def test_streams_fragmented_mp4_from_ffmpeg_with_headers(self):
        session = self.create(url="https://cdn.streamhost.com/v/clip.mp4", headers={
            "Referer": "https://site.streamhost.com/", "User-Agent": "UA/1", "Origin": "https://site.streamhost.com",
            "Authorization": "Bearer tok", "Cookie": "a=1; b=2"})
        response = self.client.get(session["playback"]["mp4"])
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.content, b"ftyp-moovmoof-mdat")
        self.assertEqual(response.headers["content-type"], "video/mp4")
        self.assertEqual(response.headers["cache-control"], "no-store")
        args = self.popen.calls[0]
        self.assertEqual(args[:5], ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error"])
        # No credential or header ever reaches FFmpeg: the relay adds them per URL.
        for option in ("-user_agent", "-headers", "-cookies", "-http_proxy"):
            self.assertNotIn(option, args)
        self.assertNotIn("Bearer tok", " ".join(args))
        self.assertEqual(args[args.index("-protocol_whitelist") + 1], "http,tcp,crypto,data")
        whitelist = args[args.index("-format_whitelist") + 1].split(",")
        self.assertIn("mov", whitelist)
        for unsafe in ("concat", "imf", "dash", "sdp", "rtsp"):
            self.assertNotIn(unsafe, whitelist)
        self.assertEqual(relay_inputs(args), ["https://cdn.streamhost.com/v/clip.mp4"])
        self.assertNotIn("streamhost", args[args.index("-i") + 1])
        env = self.popen.kwargs[0]["env"]
        self.assertFalse({"http_proxy", "https_proxy", "all_proxy", "no_proxy"} & {k.lower() for k in env})
        self.assertIn("0:v:0?", args)
        self.assertIn("0:a:0?", args)
        self.assertEqual(args[args.index("-c") + 1], "copy")
        self.assertEqual(args[args.index("-movflags") + 1], "frag_keyframe+empty_moov+default_base_moof")
        self.assertEqual(args[-1], "pipe:1")
        self.assertNotIn("-flush_packets", args)  # recorder only; the pipe flushes anyway
        self.assertNotIn("-ss", args)
        state = self.client.get(f"/api/streams/{session['id']}").json()
        self.assertEqual(state["viewers"], 0)

    def test_start_offset_only_for_vod(self):
        vod = self.create(url="https://cdn.streamhost.com/v/clip.mp4")
        self.client.get(vod["playback"]["mp4"], params={"start": 12.5})
        self.assertEqual(self.popen.calls[-1][self.popen.calls[-1].index("-ss") + 1], "12.500")
        live = self.create(url="https://cdn.streamhost.com/v/cam.mp4", is_live=True)
        self.client.get(live["playback"]["mp4"], params={"start": 12.5})
        self.assertNotIn("-ss", self.popen.calls[-1])
        self.assertEqual(self.client.get(vod["playback"]["mp4"], params={"start": -1}).status_code, 422)

    def test_ffmpeg_failure_is_502_with_message_and_missing_ffmpeg_503(self):
        session = self.create(url="https://cdn.streamhost.com/v/clip.mp4")
        self.popen.factory = lambda args: FakeProcess(args, stdout=[], stderr=[b"Server returned 403 Forbidden\n"],
                                                      returncode=1)
        response = self.client.get(session["playback"]["mp4"])
        self.assertEqual(response.status_code, 502)
        self.assertIn("403 Forbidden", response.json()["detail"])

        def missing(args):
            raise FileNotFoundError("ffmpeg")
        self.popen.factory = missing
        self.assertEqual(self.client.get(session["playback"]["mp4"]).status_code, 503)
        self.assertEqual(streams.get_session(session["id"]).viewers, 0)

    def test_non_aac_audio_retries_without_bitstream_filter(self):
        session = self.create(url="https://cdn.streamhost.com/v/clip.webm")

        def factory(args):
            if "aac_adtstoasc" in args:
                return FakeProcess(args, stderr=[b"Codec 'opus' is not supported by the bitstream filter "
                                                 b"'aac_adtstoasc'\n"], returncode=1)
            return FakeProcess(args, stdout=[b"opus-fmp4"])
        self.popen.factory = factory
        response = self.client.get(session["playback"]["mp4"])
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.content, b"opus-fmp4")
        self.assertEqual(len(self.popen.calls), 2)
        self.assertFalse(streams.get_session(session["id"]).aac_fix)
        self.client.get(session["playback"]["mp4"])
        self.assertNotIn("aac_adtstoasc", self.popen.calls[-1])

    def test_stopped_or_unknown_session(self):
        self.assertEqual(self.client.get("/api/streams/nope/live.mp4").status_code, 404)


class FakeRequest:
    def __init__(self, disconnect_after):
        self.calls = 0
        self.disconnect_after = disconnect_after

    async def is_disconnected(self):
        self.calls += 1
        return self.calls > self.disconnect_after


class DisconnectCleanupTest(StreamTestCase):
    def test_client_disconnect_kills_ffmpeg(self):
        self.popen.factory = lambda args: FakeProcess(args, endless=True, filler=b"\x00" * 1024)
        session = self.create(url="https://cdn.streamhost.com/live.mp4", is_live=True)
        viewer = streams.open_viewer(session["id"])
        process = self.popen.processes[-1]
        self.assertEqual(streams.get_session(session["id"]).viewers, 1)

        async def consume():
            received = []
            async for chunk in streams.iter_viewer(viewer, FakeRequest(disconnect_after=3), b"first"):
                received.append(chunk)
            return received

        received = asyncio.run(consume())
        self.assertEqual(received[0], b"first")
        self.assertEqual(len(received), 4)
        self.assertTrue(process.killed)
        self.assertEqual(streams.get_session(session["id"]).viewers, 0)
        self.assertNotIn(process, streams.get_session(session["id"]).viewer_procs)

    def test_abandoned_generator_still_kills_ffmpeg(self):
        self.popen.factory = lambda args: FakeProcess(args, endless=True, filler=b"\x00" * 1024)
        session = self.create(url="https://cdn.streamhost.com/live.mp4", is_live=True)
        viewer = streams.open_viewer(session["id"])
        process = self.popen.processes[-1]

        async def scenario():
            # The ASGI server's send() fails when the client goes away.
            async def send(message):
                if message["type"] == "http.response.body" and message.get("body"):
                    raise OSError("client disconnected")

            async def receive():
                await asyncio.sleep(10)
                return {"type": "http.disconnect"}

            response = ClosingStreamingResponse(streams.iter_viewer(viewer, None, b"first"), on_close=viewer.close,
                                                media_type="video/mp4")
            scope = {"type": "http", "asgi": {"spec_version": "2.4"}, "http_version": "1.1", "method": "GET",
                     "path": "/", "headers": []}
            with self.assertRaises(Exception):  # starlette ClientDisconnect
                await response(scope, receive, send)

        asyncio.run(scenario())
        self.assertTrue(process.killed)
        self.assertEqual(streams.get_session(session["id"]).viewers, 0)

    def test_disconnect_message_cancels_stream_and_kills_ffmpeg(self):
        self.popen.factory = lambda args: FakeProcess(args, endless=True, filler=b"\x00" * 1024)
        session = self.create(url="https://cdn.streamhost.com/live.mp4", is_live=True)
        viewer = streams.open_viewer(session["id"])
        process = self.popen.processes[-1]
        sent = []

        async def scenario():
            async def send(message):
                sent.append(message)
                await asyncio.sleep(0.01)

            async def receive():
                await asyncio.sleep(0.1)
                return {"type": "http.disconnect"}

            response = ClosingStreamingResponse(streams.iter_viewer(viewer, None, b"first"), on_close=viewer.close,
                                                media_type="video/mp4")
            scope = {"type": "http", "asgi": {"spec_version": "2.3"}, "http_version": "1.1", "method": "GET",
                     "path": "/", "headers": []}
            await response(scope, receive, send)

        asyncio.run(scenario())
        self.assertGreater(len(sent), 1)
        self.assertTrue(process.killed)
        self.assertEqual(streams.get_session(session["id"]).viewers, 0)

    def test_delete_kills_active_viewers(self):
        self.popen.factory = lambda args: FakeProcess(args, endless=True, filler=b"\x00" * 1024)
        session = self.create(url="https://cdn.streamhost.com/live.mp4", is_live=True)
        streams.open_viewer(session["id"])
        process = self.popen.processes[-1]
        self.client.delete(f"/api/streams/{session['id']}")
        self.assertTrue(process.killed or process.terminated)

    def test_shutdown_kills_everything(self):
        self.popen.factory = recorder_factory()
        session = self.create(url="https://cdn.streamhost.com/live.mp4", is_live=True)
        streams.open_viewer(session["id"])
        viewer_process = self.popen.processes[-1]
        state = self.client.post(f"/api/streams/{session['id']}/record").json()
        recorder = self.popen.processes[-1]
        # The file grew after the last progress update; the row must report the kept file's size.
        target = Path(recorder.args[-1])
        target.write_bytes(b"\x00" * 90154)
        streams.shutdown()
        self.assertTrue(viewer_process.killed or viewer_process.terminated)
        self.assertIsNotNone(recorder.returncode)
        self.assertEqual(recorder.stdin.data, b"q")  # graceful first
        row = db.get_video(state["recording"]["video_id"])
        self.assertEqual(row["status"], "failed")
        self.assertIn("shut down", row["error_message"])
        self.assertEqual(row["file_size"], 90154)
        self.assertEqual(streams.list_sessions(), [])


class HlsProxyTest(StreamTestCase):
    MASTER = "\n".join([
        "#EXTM3U",
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",DEFAULT=YES,URI="audio/en.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,AUDIO="a"',
        "v360/index.m3u8",
        '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=90000,URI="iframes.m3u8"',
    ])
    MEDIA = "\n".join([
        "#EXTM3U",
        "#EXT-X-TARGETDURATION:2",
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.streamhost.com/key?id=1"',
        "#EXTINF:2.0,",
        "seg0.m4s",
        "#EXTINF:2.0,",
        "https://cdn2.othercdn.net/seg1.m4s",
    ])

    def setUp(self):
        super().setUp()
        self.serve("https://cdn.streamhost.com/hls/master.m3u8", self.MASTER)
        self.serve("https://cdn.streamhost.com/hls/v360/index.m3u8", self.MEDIA)
        self.session = self.create(url="https://cdn.streamhost.com/hls/master.m3u8", headers={
            "Referer": "https://site.streamhost.com/", "User-Agent": "UA/2", "Cookie": "sess=1",
            "Authorization": "Bearer t"})
        self.requests.clear()

    def proxied_lines(self, text):
        lines = [line for line in text.splitlines() if line and not line.startswith("#")]
        lines += [part.split('URI="', 1)[1].split('"', 1)[0] for part in text.splitlines() if 'URI="' in part]
        return lines

    def test_index_rewrites_every_uri_to_tokens(self):
        response = self.client.get(self.session["playback"]["hls"])
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-type"], "application/vnd.apple.mpegurl")
        self.assertEqual(response.headers["cache-control"], "no-store")
        uris = self.proxied_lines(response.text)
        self.assertEqual(len(uris), 3)
        prefix = f"/api/streams/{self.session['id']}/proxy/"
        for uri in uris:
            self.assertTrue(uri.startswith(prefix), uri)
            self.assertNotIn("streamhost", uri)
        internal = streams.get_session(self.session["id"])
        resolved = sorted(internal.url_for_token(uri[len(prefix):]) for uri in uris)
        self.assertEqual(resolved, ["https://cdn.streamhost.com/hls/audio/en.m3u8",
                                    "https://cdn.streamhost.com/hls/iframes.m3u8",
                                    "https://cdn.streamhost.com/hls/v360/index.m3u8"])
        # Tokens keep a media extension hint for players such as ffmpeg/VLC.
        self.assertTrue(all(uri.endswith(".m3u8") for uri in uris))
        upstream = self.requests[-1]
        self.assertEqual(upstream.headers["referer"], "https://site.streamhost.com/")
        self.assertEqual(upstream.headers["user-agent"], "UA/2")
        self.assertEqual(upstream.headers["cookie"], "sess=1")
        self.assertEqual(upstream.headers["authorization"], "Bearer t")

    def test_nested_playlist_is_rewritten_and_segments_stream_with_range(self):
        index = self.client.get(self.session["playback"]["hls"]).text
        variant = next(line for line in index.splitlines() if line and not line.startswith("#"))
        nested = self.client.get(variant)
        self.assertEqual(nested.status_code, 200)
        self.assertEqual(nested.headers["content-type"], "application/vnd.apple.mpegurl")
        uris = self.proxied_lines(nested.text)
        self.assertEqual(len(uris), 4)  # map, key, two segments
        internal = streams.get_session(self.session["id"])
        prefix = f"/api/streams/{self.session['id']}/proxy/"
        targets = {internal.url_for_token(uri[len(prefix):]): uri for uri in uris}
        self.assertEqual(set(targets), {"https://cdn.streamhost.com/hls/v360/init.mp4",
                                        "https://keys.streamhost.com/key?id=1",
                                        "https://cdn.streamhost.com/hls/v360/seg0.m4s",
                                        "https://cdn2.othercdn.net/seg1.m4s"})

        def segment(request):
            self.assertEqual(request.headers.get("range"), "bytes=0-3")
            return mock_response(206, {"content-type": "video/iso.segment", "content-length": "4",
                                  "content-range": "bytes 0-3/100", "accept-ranges": "bytes",
                                  "set-cookie": "tracking=1", "x-secret": "no"}, b"\x00\x01\x02\x03")
        self.routes["https://cdn.streamhost.com/hls/v360/seg0.m4s"] = segment
        response = self.client.get(targets["https://cdn.streamhost.com/hls/v360/seg0.m4s"],
                                   headers={"Range": "bytes=0-3"})
        self.assertEqual(response.status_code, 206)
        self.assertEqual(response.content, b"\x00\x01\x02\x03")
        self.assertEqual(response.headers["content-range"], "bytes 0-3/100")
        self.assertEqual(response.headers["accept-ranges"], "bytes")
        self.assertEqual(response.headers["content-length"], "4")
        self.assertEqual(response.headers["content-type"], "video/iso.segment")
        self.assertNotIn("set-cookie", response.headers)
        self.assertNotIn("x-secret", response.headers)

        # Credentials are not sent to a different site (other CDN).
        self.routes["https://cdn2.othercdn.net/seg1.m4s"] = (200, {"content-type": "video/iso.segment"}, b"seg1")
        self.requests.clear()
        response = self.client.get(targets["https://cdn2.othercdn.net/seg1.m4s"])
        self.assertEqual(response.content, b"seg1")
        upstream = self.requests[-1]
        self.assertNotIn("cookie", upstream.headers)
        self.assertNotIn("authorization", upstream.headers)
        self.assertEqual(upstream.headers["referer"], "https://site.streamhost.com/")

    def test_playlist_detected_by_content_even_without_extension(self):
        internal = streams.get_session(self.session["id"])
        token = internal.token_for("https://cdn.streamhost.com/hls/variant")
        self.serve("https://cdn.streamhost.com/hls/variant", "#EXTM3U\n#EXTINF:1,\nnext.ts\n", "application/octet-stream")
        text = self.client.get(f"/api/streams/{self.session['id']}/proxy/{token}").text
        line = [l for l in text.splitlines() if l and not l.startswith("#")][0]
        self.assertTrue(line.startswith(f"/api/streams/{self.session['id']}/proxy/"))

    def test_unknown_token_and_session_and_non_hls(self):
        self.assertEqual(self.client.get(f"/api/streams/{self.session['id']}/proxy/abc.ts").status_code, 404)
        self.assertEqual(self.client.get("/api/streams/missing/proxy/abc.ts").status_code, 404)
        self.assertEqual(self.client.get("/api/streams/missing/index.m3u8").status_code, 404)
        other = self.create(url="https://cdn.streamhost.com/v.mp4")
        self.assertEqual(self.client.get(f"/api/streams/{other['id']}/index.m3u8").status_code, 404)
        self.assertEqual(self.requests, [])

    def test_proxy_never_fetches_private_targets(self):
        internal = streams.get_session(self.session["id"])
        token = internal.token_for("http://169.254.169.254/latest/meta-data")
        response = self.client.get(f"/api/streams/{self.session['id']}/proxy/{token}")
        self.assertEqual(response.status_code, 403)
        token = internal.token_for("https://cdn.streamhost.com/redirect.ts")
        self.routes["https://cdn.streamhost.com/redirect.ts"] = (302, {"location": "http://127.0.0.1:8000/api/health"}, "")
        response = self.client.get(f"/api/streams/{self.session['id']}/proxy/{token}")
        self.assertEqual(response.status_code, 403)
        self.assertFalse(any(str(r.url).startswith(("http://169.254", "http://127.0.0.1")) for r in self.requests))

    def test_upstream_errors(self):
        internal = streams.get_session(self.session["id"])
        token = internal.token_for("https://cdn.streamhost.com/gone.ts")
        self.assertEqual(self.client.get(f"/api/streams/{self.session['id']}/proxy/{token}").status_code, 404)
        self.serve("https://cdn.streamhost.com/broken.ts", "oops", "text/plain", status=503)
        token = internal.token_for("https://cdn.streamhost.com/broken.ts")
        self.assertEqual(self.client.get(f"/api/streams/{self.session['id']}/proxy/{token}").status_code, 502)

    def test_tokens_are_stateless_signed_and_survive_long_playlists(self):
        internal = streams.get_session(self.session["id"])
        segments = [f"seg{i}.ts" for i in range(5400)]  # a 3-hour VOD with 2 s segments
        playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n" + "".join(f"#EXTINF:2.0,\n{name}\n" for name in segments) \
            + "#EXT-X-ENDLIST\n"
        self.serve("https://cdn.streamhost.com/hls/long.m3u8", playlist)
        token = internal.token_for("https://cdn.streamhost.com/hls/long.m3u8")
        text = self.client.get(f"/api/streams/{self.session['id']}/proxy/{token}").text
        uris = [line for line in text.splitlines() if line and not line.startswith("#")]
        self.assertEqual(len(uris), 5400)
        prefix = f"/api/streams/{self.session['id']}/proxy/"
        self.assertEqual(internal.url_for_token(uris[0][len(prefix):]), "https://cdn.streamhost.com/hls/seg0.ts")
        self.serve("https://cdn.streamhost.com/hls/seg0.ts", b"first", "video/mp2t")
        self.assertEqual(self.client.get(uris[0]).content, b"first")
        # Tampered tokens and tokens of another session do not verify.
        first = uris[0][len(prefix):]
        encoded, mac = first.split(".")[:2]
        forged = stream_relay._b64(b"http://169.254.169.254/latest") + "." + mac + ".ts"
        self.assertIsNone(internal.url_for_token(forged))
        self.assertEqual(self.client.get(prefix + forged).status_code, 404)
        other = self.create(url="https://cdn.streamhost.com/hls/master.m3u8")
        self.assertIsNone(streams.get_session(other["id"]).url_for_token(first))
        self.assertGreaterEqual(len(mac), 20)


class RecordingTest(StreamTestCase):
    def setUp(self):
        super().setUp()
        self.popen.factory = recorder_factory()
        self.enterContext(patch.object(media, "probe_upload", return_value=FAKE_PROBE))
        self.enterContext(patch.object(media, "is_browser_compatible", return_value=True))
        self.enterContext(patch.object(media, "make_thumbnail", return_value=False))
        self.enterContext(patch.object(streams, "GRACEFUL_STOP_SECONDS", 2))

    def wait_recording(self, session_id, statuses=("completed", "failed", "stopped")):
        def done():
            state = streams.get_session(session_id).payload() if session_id in streams._SESSIONS else None
            return state if state and state["recording"] and state["recording"]["status"] in statuses else None
        return wait_until(done, timeout=10)

    def test_record_stop_finalizes_into_library(self):
        session = self.create(url="https://cdn.streamhost.com/live.mp4", is_live=True, title="My live",
                              page_url="https://site.streamhost.com/watch/1")
        state = self.client.post(f"/api/streams/{session['id']}/record").json()
        self.assertEqual(state["status"], "recording")
        recording = state["recording"]
        self.assertEqual(recording["status"], "recording")
        video_id = recording["video_id"]
        row = db.get_video(video_id)
        self.assertEqual((row["status"], row["stage"], row["connector"]), ("downloading", "recording", "stream"))
        self.assertEqual(row["source_url"], "https://site.streamhost.com/watch/1")
        self.assertEqual(row["title"], "My live")
        command = self.popen.calls[-1]
        self.assertNotIn("-nostdin", command)
        self.assertEqual(command[-3:], ["-progress", "pipe:1", str(Path(row["media_dir"]) / "recording.mp4")])
        self.assertEqual(command[command.index("-movflags") + 1], "frag_keyframe+empty_moov+default_base_moof")
        # Each fragment reaches the disk at once (the file grows; a crash leaves a playable file).
        self.assertEqual(command[command.index("-flush_packets") + 1], "1")
        self.assertEqual(self.client.post(f"/api/streams/{session['id']}/record").status_code, 409)
        wait_until(lambda: streams.get_session(session["id"]).recording.bytes > 0)
        listed = self.client.get(f"/api/streams/{session['id']}").json()["recording"]
        self.assertGreater(listed["bytes"], 0)
        self.assertEqual(listed["duration_seconds"], 5.0)

        stopped = self.client.post(f"/api/streams/{session['id']}/record/stop").json()
        self.assertEqual(stopped["recording"]["status"], "finalizing")
        final = self.wait_recording(session["id"])
        self.assertEqual(final["recording"]["status"], "completed", final)
        self.assertEqual(final["status"], "ready")
        recorder = [p for p, call in zip(self.popen.processes, self.popen.calls) if "-progress" in call][-1]
        self.assertEqual(recorder.stdin.data, b"q")
        self.assertTrue(any("+faststart" in call for call in self.popen.calls))
        row = library.wait_for(video_id, 5)
        self.assertEqual(row["status"], "ready", row)
        self.assertEqual(Path(row["file_path"]).name, "recording-final.mp4")
        self.assertFalse((Path(row["media_dir"]) / "recording.mp4").exists())
        self.assertEqual((row["duration"], row["width"], row["height"]), (5.0, 64, 48))
        self.assertEqual(row["title"], "My live")
        payload = self.client.get(f"/api/media/{video_id}").json()
        self.assertEqual(payload["status"], "ready")
        self.assertEqual(self.client.post(f"/api/streams/{session['id']}/record/stop").status_code, 409)

    def test_source_end_finalizes_and_marks_live_session_ended(self):
        self.popen.factory = recorder_factory(endless=False)
        session = self.create(url="https://cdn.streamhost.com/live.mp4", is_live=True)
        self.client.post(f"/api/streams/{session['id']}/record")
        final = self.wait_recording(session["id"])
        self.assertEqual(final["recording"]["status"], "completed")
        self.assertEqual(final["status"], "ended")
        self.assertEqual(self.client.post(f"/api/streams/{session['id']}/record").status_code, 409)
        self.assertEqual(self.client.get(session["playback"]["mp4"]).status_code, 409)

    def test_empty_recording_fails_with_message(self):
        self.popen.factory = recorder_factory(media_bytes=b"", endless=False, returncode=1)
        session = self.create(url="https://cdn.streamhost.com/vod.mp4")
        state = self.client.post(f"/api/streams/{session['id']}/record").json()
        final = self.wait_recording(session["id"])
        self.assertEqual(final["recording"]["status"], "failed")
        self.assertIn("did not capture", final["recording"]["error"])
        row = db.get_video(state["recording"]["video_id"])
        self.assertEqual(row["status"], "failed")
        self.assertIn("did not capture", row["error_message"])

    def test_missing_ffprobe_fails_library_row_clearly(self):
        session = self.create(url="https://cdn.streamhost.com/vod.mp4")
        with patch.object(media, "probe_upload", side_effect=FileNotFoundError("ffprobe")):
            self.client.post(f"/api/streams/{session['id']}/record")
            self.client.post(f"/api/streams/{session['id']}/record/stop")
            final = self.wait_recording(session["id"])
        self.assertEqual(final["recording"]["status"], "failed")
        self.assertIn("ffprobe", final["recording"]["error"])

    def test_remux_failure_keeps_fragmented_file(self):
        session = self.create(url="https://cdn.streamhost.com/vod.mp4")
        self.popen.remux_returncode = 1
        state = self.client.post(f"/api/streams/{session['id']}/record").json()
        self.client.post(f"/api/streams/{session['id']}/record/stop")
        final = self.wait_recording(session["id"])
        self.assertEqual(final["recording"]["status"], "completed")
        row = library.wait_for(state["recording"]["video_id"], 5)
        self.assertEqual(Path(row["file_path"]).name, "recording.mp4")

    def test_recording_limit_429(self):
        with patch.dict(os.environ, {"STREAMS_MAX_RECORDINGS": "1"}):
            a = self.create(url="https://cdn.streamhost.com/a.mp4", is_live=True)
            b = self.create(url="https://cdn.streamhost.com/b.mp4", is_live=True)
            self.assertEqual(self.client.post(f"/api/streams/{a['id']}/record").status_code, 200)
            self.assertEqual(self.client.post(f"/api/streams/{b['id']}/record").status_code, 429)
            response = self.client.post("/api/streams", json={"url": "https://cdn.streamhost.com/c.mp4", "record": True})
            self.assertEqual(response.status_code, 429)
            self.client.post(f"/api/streams/{a['id']}/record/stop")
            self.wait_recording(a["id"])
            self.assertEqual(self.client.post(f"/api/streams/{b['id']}/record").status_code, 200)

    def test_record_on_create(self):
        session = self.create(url="https://cdn.streamhost.com/a.mp4", is_live=True, record=True)
        self.assertEqual(session["status"], "recording")
        self.assertEqual(session["recording"]["status"], "recording")

    def test_delete_session_finalizes_recording_in_background(self):
        session = self.create(url="https://cdn.streamhost.com/a.mp4", is_live=True)
        video_id = self.client.post(f"/api/streams/{session['id']}/record").json()["recording"]["video_id"]
        recorder = self.popen.processes[-1]
        self.assertEqual(self.client.delete(f"/api/streams/{session['id']}").json(), {"stopped": True})
        self.assertEqual(self.client.get(f"/api/streams/{session['id']}").status_code, 404)
        row = wait_until(lambda: (r := db.get_video(video_id)) and r["status"] in ("ready", "failed") and r)
        self.assertEqual(row["status"], "ready", row)
        self.assertEqual(recorder.stdin.data, b"q")

    def test_deleting_library_video_stops_recorder(self):
        session = self.create(url="https://cdn.streamhost.com/a.mp4", is_live=True)
        video_id = self.client.post(f"/api/streams/{session['id']}/record").json()["recording"]["video_id"]
        media_dir = Path(db.get_video(video_id)["media_dir"])
        recorder = self.popen.processes[-1]
        self.assertEqual(self.client.delete(f"/api/media/{video_id}").status_code, 200)
        final = self.wait_recording(session["id"])
        self.assertEqual(final["recording"]["status"], "stopped")
        self.assertEqual(final["status"], "ready")
        self.assertIsNotNone(recorder.returncode)
        self.assertIsNone(db.get_video(video_id))
        self.assertTrue(wait_until(lambda: not media_dir.exists()))
        self.assertFalse(any("+faststart" in call for call in self.popen.calls))

    def test_unresponsive_recorder_is_terminated_after_grace_period(self):
        def factory(args):
            Path(args[-1]).write_bytes(b"data")
            return FakeProcess(args, endless=True, quits=False)
        self.popen.factory = factory
        with patch.object(streams, "GRACEFUL_STOP_SECONDS", 0.3):
            session = self.create(url="https://cdn.streamhost.com/a.mp4", is_live=True)
            self.client.post(f"/api/streams/{session['id']}/record")
            recorder = self.popen.processes[-1]
            self.client.post(f"/api/streams/{session['id']}/record/stop")
            final = self.wait_recording(session["id"])
        self.assertTrue(recorder.terminated or recorder.killed)
        self.assertEqual(final["recording"]["status"], "completed")

    def test_recording_retries_without_aac_filter_for_non_aac_audio(self):
        attempts = []

        def factory(args):
            attempts.append(args)
            if "aac_adtstoasc" in args:
                return FakeProcess(args, stderr=[b"Codec 'opus' is not supported by the bitstream filter "
                                                 b"'aac_adtstoasc'\n"], returncode=1)
            Path(args[-1]).write_bytes(b"opus-data")
            return FakeProcess(args, endless=True)
        self.popen.factory = factory
        session = self.create(url="https://cdn.streamhost.com/a.webm", is_live=True)
        self.client.post(f"/api/streams/{session['id']}/record")
        wait_until(lambda: len(attempts) == 2)
        self.client.post(f"/api/streams/{session['id']}/record/stop")
        final = self.wait_recording(session["id"])
        self.assertEqual(final["recording"]["status"], "completed")
        self.assertNotIn("aac_adtstoasc", attempts[1])


class UploadSourceUrlTest(StreamTestCase):
    def test_source_url_validation(self):
        self.assertEqual(_upload_source_url(" https://rumble.com/v1-x.html "), "https://rumble.com/v1-x.html")
        for value in (None, "", "ftp://x.com/a", "javascript:alert(1)", "https://x.com/" + "a" * 2000,
                      "https://x.com/a b", "https://u:p@x.com/", "upload:abc"):
            with self.subTest(value=value):
                self.assertIsNone(_upload_source_url(value))

    def test_upload_stores_source_url_or_falls_back(self):
        calls = []

        def fake_start_upload(upload, filename, title=None, thumbnail=None, source_url=None):
            calls.append(source_url)
            return {"id": "v1", "source_url": source_url or "upload:v1", "status": "processing"}
        with patch.object(library, "start_upload", fake_start_upload), \
                patch.object(library, "video_payload", lambda row: row):
            ok = self.client.post("/api/media/upload", files={"file": ("a.mp4", b"x")},
                                  data={"source_url": "https://www.youtube.com/watch?v=abc"})
            bad = self.client.post("/api/media/upload", files={"file": ("a.mp4", b"x")},
                                   data={"source_url": "file:///c:/x"})
            none = self.client.post("/api/media/upload", files={"file": ("a.mp4", b"x")})
        self.assertEqual((ok.status_code, bad.status_code, none.status_code), (200, 200, 200))
        self.assertEqual(calls, ["https://www.youtube.com/watch?v=abc", None, None])

    def test_start_upload_persists_source_url(self):
        with patch.object(media, "probe_upload", return_value=FAKE_PROBE), \
                patch.object(media, "is_browser_compatible", return_value=True), \
                patch.object(media, "make_thumbnail", return_value=False):
            row = library.start_upload(io.BytesIO(b"fake mp4"), "clip.mp4", "Clip",
                                       source_url="https://rumble.com/v1-x.html")
            plain = library.start_upload(io.BytesIO(b"fake mp4"), "clip.mp4", "Clip")
            done = library.wait_for(row["id"], 5)
            library.wait_for(plain["id"], 5)
        self.assertEqual(row["source_url"], "https://rumble.com/v1-x.html")
        self.assertEqual(plain["source_url"], f"upload:{plain['id']}")
        self.assertEqual(done["status"], "ready")
        self.assertEqual(done["connector"], "upload")
        for item in (row, plain):
            library.cancel_and_delete(item["id"])


class CredentialScopingTest(StreamTestCase):
    CREDENTIALS = {"Cookie": "sid=SECRET", "Authorization": "Bearer TOKEN", "Referer": "https://live.streamsite.com/"}

    def test_credentials_follow_the_users_url_not_the_selected_variant(self):
        self.serve("https://live.streamsite.com/master.m3u8",
                   '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360\n'
                   "https://cdn.othercdn.net/v/360.m3u8\n")
        self.serve("https://cdn.othercdn.net/v/360.m3u8", LIVE_PLAYLIST)
        session = self.create(url="https://live.streamsite.com/master.m3u8", headers=self.CREDENTIALS)
        internal = streams.get_session(session["id"])
        self.assertEqual(internal.inputs, ["https://cdn.othercdn.net/v/360.m3u8"])
        master, variant = self.requests
        self.assertEqual((master.headers["cookie"], master.headers["authorization"]), ("sid=SECRET", "Bearer TOKEN"))
        self.assertNotIn("cookie", variant.headers)
        self.assertNotIn("authorization", variant.headers)
        self.assertEqual(variant.headers["referer"], "https://live.streamsite.com/")
        self.assertEqual(internal.headers_for("https://live.streamsite.com/master.m3u8")["Authorization"], "Bearer TOKEN")
        self.assertEqual(internal.headers_for("https://cdn.othercdn.net/v/360.m3u8"),
                         {"Referer": "https://live.streamsite.com/"})
        # The proxied index.m3u8 (the master) still authenticates.
        self.requests.clear()
        self.assertEqual(self.client.get(session["playback"]["hls"]).status_code, 200)
        self.assertEqual(self.requests[-1].headers["authorization"], "Bearer TOKEN")

    def test_redirect_during_resolution_does_not_leak_credentials(self):
        self.routes["https://redir.streamsite.com/master.m3u8"] = (
            302, {"location": "https://evil.attackerhost.org/master.m3u8"}, "")
        self.serve("https://evil.attackerhost.org/master.m3u8", VOD_PLAYLIST)
        self.create(url="https://redir.streamsite.com/master.m3u8", headers=self.CREDENTIALS)
        first, second = self.requests
        self.assertEqual(first.headers["cookie"], "sid=SECRET")
        self.assertEqual(str(second.url), "https://evil.attackerhost.org/master.m3u8")
        self.assertNotIn("cookie", second.headers)
        self.assertNotIn("authorization", second.headers)

    def test_credentials_allowed_compares_hosts_not_last_two_labels(self):
        allowed = streams.credentials_allowed
        self.assertTrue(allowed("https://media.bbc.co.uk/a", "https://media.bbc.co.uk/b"))
        self.assertTrue(allowed("https://edge.media.bbc.co.uk/a", "https://media.bbc.co.uk/b"))
        self.assertFalse(allowed("https://evil.co.uk/x", "https://media.bbc.co.uk/y"))
        self.assertFalse(allowed("https://other.cloudfront.net/x", "https://d1.cloudfront.net/y"))
        self.assertFalse(allowed("https://cdn.site.com/x", "https://live.site.com/y"))
        self.assertFalse(allowed("http://media.bbc.co.uk/a", "https://media.bbc.co.uk/b"))  # no downgrade
        self.assertFalse(allowed("https://media.bbc.co.uk.evil.net/a", "https://media.bbc.co.uk/b"))

    def test_ytdlp_cookie_without_domain_is_host_only(self):
        info = {"title": "x", "protocol": "https", "url": "https://media.streamsite.com/v.mp4",
                "cookies": "TOKEN=1; Path=/"}
        resolved = streams.map_ytdlp_info(info)
        chooser = streams.scoped_headers(resolved.headers, "https://www.streamsite.com/watch", resolved.cookies)
        self.assertEqual(chooser("https://media.streamsite.com/v.mp4").get("Cookie"), "TOKEN=1")
        self.assertNotIn("Cookie", chooser("https://elsewhere.othercdn.net/v.mp4"))


class RelayTest(StreamTestCase):
    """FFmpeg's only network peer: the loopback relay (real socket, mocked upstream)."""

    MEDIA = "\n".join([
        "#EXTM3U",
        "#EXT-X-TARGETDURATION:2",
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.streamhost.com/key?id=1"',
        "#EXTINF:2.0,",
        "seg0.ts",
        "#EXTINF:2.0,",
        "https://cdn2.othercdn.net/seg1.ts",
    ])

    def setUp(self):
        super().setUp()
        self.serve("https://cdn.streamhost.com/hls/index.m3u8", self.MEDIA)
        self.session = self.create(url="https://cdn.streamhost.com/hls/index.m3u8", headers={
            "Referer": "https://site.streamhost.com/", "Cookie": "sess=1", "Authorization": "Bearer t"})
        self.internal = streams.get_session(self.session["id"])
        self.requests.clear()

    def relay(self, url, **kwargs):
        return httpx.get(stream_relay.relay_url(self.internal, url), trust_env=False, timeout=10, **kwargs)

    def uris(self, text):
        lines = [line for line in text.splitlines() if line and not line.startswith("#")]
        return lines + [part.split('URI="', 1)[1].split('"', 1)[0] for part in text.splitlines() if 'URI="' in part]

    def upstream(self, relayed):
        return stream_relay.upstream_url(self.internal, "/" + relayed.split("/", 3)[3])

    def test_ffmpeg_inputs_are_relay_urls(self):
        args = streams.viewer_command(self.internal)
        relayed = args[args.index("-i") + 1]
        self.assertTrue(relayed.startswith(stream_relay.ensure_started() + f"/r/{self.internal.id}/"))
        self.assertTrue(relayed.endswith("/hls/index.m3u8"))  # path mirrors upstream (extension checks)
        self.assertEqual(relay_inputs(args), ["https://cdn.streamhost.com/hls/index.m3u8"])
        self.assertIn("hls", args[args.index("-format_whitelist") + 1].split(","))

    def test_playlist_is_rewritten_to_relay_and_segments_are_scoped(self):
        response = self.relay("https://cdn.streamhost.com/hls/index.m3u8")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-type"], "application/vnd.apple.mpegurl")
        uris = self.uris(response.text)
        self.assertEqual(len(uris), 4)
        prefix = stream_relay.prefix(self.internal.id)
        self.assertTrue(all(uri.startswith(prefix) for uri in uris), uris)
        self.assertEqual({self.upstream(uri) for uri in uris}, {
            "https://cdn.streamhost.com/hls/init.mp4", "https://keys.streamhost.com/key?id=1",
            "https://cdn.streamhost.com/hls/seg0.ts", "https://cdn2.othercdn.net/seg1.ts"})

        def segment(request):
            self.assertEqual(request.headers.get("range"), "bytes=0-3")
            return mock_response(206, {"content-type": "video/mp2t", "content-length": "4",
                                       "content-range": "bytes 0-3/100", "set-cookie": "x=1"}, b"\x47\x00\x01\x02")
        self.routes["https://cdn.streamhost.com/hls/seg0.ts"] = segment
        self.routes["https://cdn2.othercdn.net/seg1.ts"] = (200, {"content-type": "video/mp2t"}, b"\x47seg1")
        by_target = {self.upstream(uri): uri for uri in uris}
        self.requests.clear()
        first = httpx.get(by_target["https://cdn.streamhost.com/hls/seg0.ts"], headers={"Range": "bytes=0-3"},
                          trust_env=False, timeout=10)
        self.assertEqual((first.status_code, first.content), (206, b"\x47\x00\x01\x02"))
        self.assertEqual(first.headers["content-range"], "bytes 0-3/100")
        self.assertNotIn("set-cookie", first.headers)
        self.assertEqual(self.requests[-1].headers["cookie"], "sess=1")
        self.assertEqual(self.requests[-1].headers["authorization"], "Bearer t")
        other = httpx.get(by_target["https://cdn2.othercdn.net/seg1.ts"], trust_env=False, timeout=10)
        self.assertEqual(other.content, b"\x47seg1")
        self.assertNotIn("cookie", self.requests[-1].headers)
        self.assertNotIn("authorization", self.requests[-1].headers)
        self.assertEqual(self.requests[-1].headers["referer"], "https://site.streamhost.com/")

    def test_private_targets_and_redirects_are_blocked(self):
        attack = ("#EXTM3U\n#EXT-X-TARGETDURATION:2\n"
                  "#EXT-X-KEY:METHOD=AES-128, URI=http://169.254.169.254/latest/meta-data\n"
                  "#EXTINF:2.0,\nhttp://127.0.0.1:18002/internal-admin/delete-everything.ts\n")
        self.serve("https://cdn.streamhost.com/hls/attack.m3u8", attack)
        text = self.relay("https://cdn.streamhost.com/hls/attack.m3u8").text
        uris = self.uris(text)
        self.assertEqual(len(uris), 2)  # the unquoted, space-separated key URI is rewritten too
        self.assertNotIn("169.254", text)
        for uri in uris:
            self.assertEqual(httpx.get(uri, trust_env=False, timeout=10).status_code, 403)
        self.routes["https://cdn.streamhost.com/video.mp4"] = (302, {"location": "http://10.0.0.7/internal"}, "")
        self.assertEqual(self.relay("https://cdn.streamhost.com/video.mp4").status_code, 403)
        self.assertFalse(any(str(r.url).startswith(("http://169.254", "http://127.0.0.1", "http://10.0.0.7"))
                             for r in self.requests))

    def test_playlists_the_relay_cannot_make_safe_are_refused(self):
        for line in ("crypto+http://127.0.0.1:18002/seg.ts", "file:///etc/passwd", "httpproxy://10.0.0.1:80/x",
                     '#EXT-X-MAP:URI="tcp://10.0.0.1:22"'):
            with self.subTest(line=line):
                self.serve("https://cdn.streamhost.com/hls/bad.m3u8", f"#EXTM3U\n#EXTINF:2,\n{line}\n")
                self.assertEqual(self.relay("https://cdn.streamhost.com/hls/bad.m3u8").status_code, 502)

    def test_id3_prefixed_playlist_is_still_rewritten(self):
        tag = b"ID3\x04\x00\x00\x00\x00\x00\x05" + b"\x00" * 5
        self.serve("https://cdn.streamhost.com/hls/seg-id3.aac",
                   tag + b"#EXTM3U\n#EXTINF:2,\nhttp://10.0.0.1/x.ts\n", "audio/aac")
        response = self.relay("https://cdn.streamhost.com/hls/seg-id3.aac")
        self.assertTrue(response.text.startswith("#EXTM3U"))
        self.assertNotIn("10.0.0.1", response.text)
        # Ordinary packed audio with an ID3 header passes through untouched.
        audio = tag + b"\xff\xf1" + b"\x00" * 64
        self.serve("https://cdn.streamhost.com/hls/seg-real.aac", audio, "audio/aac")
        self.assertEqual(self.relay("https://cdn.streamhost.com/hls/seg-real.aac").content, audio)

    def test_unknown_session_token_and_foreign_host_header(self):
        base = stream_relay.ensure_started()
        relayed = stream_relay.relay_url(self.internal, "https://cdn.streamhost.com/hls/index.m3u8")
        path = "/" + relayed.split("/", 3)[3]
        self.assertEqual(httpx.get(base + "/r/" + "0" * 32 + "/x/y", trust_env=False).status_code, 404)
        forged = path.replace(path.split("/")[3], stream_relay._b64(b"http://169.254.169.254") + ".AAAA")
        self.assertEqual(httpx.get(base + forged, trust_env=False).status_code, 404)
        self.assertEqual(httpx.get(base + path, headers={"Host": "evil.example:80"}, trust_env=False).status_code, 403)
        other = self.create(url="https://cdn.streamhost.com/x.mp4")
        swapped = path.replace(self.internal.id, other["id"])
        self.assertEqual(httpx.get(base + swapped, trust_env=False).status_code, 404)
        self.assertEqual(self.requests, [])

    def test_dash_manifest_is_rewritten_and_unsafe_ones_refused(self):
        mpd = ('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" '
               'mediaPresentationDuration="PT4S"><BaseURL>https://cdn3.othercdn.net/dash/</BaseURL><Period>'
               '<AdaptationSet><Representation id="v" bandwidth="1">'
               '<SegmentTemplate media="v/$Number$.m4s" initialization="/abs/init.mp4"/>'
               '</Representation></AdaptationSet></Period></MPD>')
        self.serve("https://cdn.streamhost.com/d/manifest.mpd", mpd, "application/dash+xml")
        session = self.create(url="https://cdn.streamhost.com/d/manifest.mpd")
        internal = streams.get_session(session["id"])
        self.assertIn("dash", streams.viewer_command(internal)[streams.viewer_command(internal).index(
            "-format_whitelist") + 1].split(","))
        response = httpx.get(stream_relay.relay_url(internal, "https://cdn.streamhost.com/d/manifest.mpd"),
                             trust_env=False)
        self.assertEqual(response.status_code, 200)
        prefix = stream_relay.prefix(internal.id)
        self.assertIn(f"<BaseURL>{prefix}", response.text)
        self.assertIn('media="v/$Number$.m4s"', response.text)  # relative: resolves to the relay
        self.assertIn(f'initialization="{prefix}', response.text)
        self.assertNotIn("othercdn", response.text)
        for bad in ('<!DOCTYPE MPD [<!ATTLIST SegmentTemplate media CDATA "http://10.0.0.1/x">]><MPD/>',
                    "<MPD><BaseURL><!-- -->http://10.0.0.1/</BaseURL></MPD>",
                    '<MPD><Period><SegmentTemplate x:media="file:///etc/passwd"/></Period></MPD>',
                    '<?xml version="1.0" encoding="UTF-7"?><MPD>+ADw-BaseURL+AD4-http://10.0.0.1/+ADw-/BaseURL+AD4-</MPD>',
                    "<MPD><BaseURL>http://10.0.0.1/"):
            with self.subTest(bad=bad[:30]):
                self.serve("https://cdn.streamhost.com/d/bad.mpd", bad, "application/dash+xml")
                self.assertEqual(httpx.get(stream_relay.relay_url(internal, "https://cdn.streamhost.com/d/bad.mpd"),
                                           trust_env=False).status_code, 502)
        # CDATA is plain text to a parser: rewritten like any BaseURL.
        self.serve("https://cdn.streamhost.com/d/cdata.mpd", "<MPD><BaseURL><![CDATA[http://10.0.0.1/]]></BaseURL></MPD>",
                   "application/dash+xml")
        cdata = httpx.get(stream_relay.relay_url(internal, "https://cdn.streamhost.com/d/cdata.mpd"), trust_env=False)
        self.assertEqual(cdata.status_code, 200)
        self.assertIn(f"<BaseURL>{prefix}", cdata.text)
        self.assertNotIn("10.0.0.1", cdata.text)

        def relay_body(body):
            self.serve("https://cdn.streamhost.com/d/v/1.m4s", body, "video/iso.segment")
            return httpx.get(stream_relay.relay_url(internal, "https://cdn.streamhost.com/d/v/1.m4s"), trust_env=False)
        # FFmpeg's DASH probe (av_stristr) stops at the first NUL: a body whose NUL-free
        # lead embeds a manifest is refused before any byte is sent ...
        id3 = b"ID3\x04\x01\x01\x00\x00\x00\x10" + b"x" * 16
        for body in (b"<MPD><BaseURL>http://10.0.0.1/</BaseURL></MPD>\x00\x00",
                     b"junk text <mPd profiles='urn:mpeg:dash:profile:isoff-live:2011'>" + b"\x00" * 10,
                     id3 + b"<mpd><baseurl>http://10.0.0.1/</baseurl></mpd>",
                     b"a NUL-free body ending in the first half of a marker <m"):
            with self.subTest(body=body[:24]):
                self.assertEqual(relay_body(body).status_code, 502)
        # ... while media (a NUL within its first bytes) is relayed whole, even when
        # compressed data happens to contain the marker (no random mid-body truncation).
        for body in (b"\x00" * 70000 + b"<MPD><BaseURL>http://10.0.0.1/</BaseURL></MPD>",
                     b"\x00\x00\x00\x18ftypiso6" + os.urandom(3_000_000) + b"<mpd" + os.urandom(1000)):
            with self.subTest(length=len(body)):
                response = relay_body(body)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.content, body)


class PinnedTransportTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"STREAMS_ALLOW_PRIVATE_HOSTS": ""}))
        self.seen = []
        self.answers = []

        def resolve(host, port):
            return [self.answers.pop(0) if self.answers else PUBLIC_IP]
        self.enterContext(patch.object(stream_net, "_resolve", resolve))

    def handler(self, request):
        self.seen.append(request)
        return httpx.Response(200, text="ok")

    def test_connects_to_the_vetted_address_with_original_host_and_sni(self):
        client = httpx.Client(transport=stream_net.PinnedTransport(httpx.MockTransport(self.handler)))
        self.assertEqual(client.get("https://cdn.streamhost.com:8443/a?b=1").text, "ok")
        request = self.seen[0]
        self.assertEqual((request.url.host, request.url.port, request.url.path), (PUBLIC_IP, 8443, "/a"))
        self.assertEqual(request.headers["host"], "cdn.streamhost.com:8443")
        self.assertEqual(request.extensions["sni_hostname"], "cdn.streamhost.com")

    def test_dns_rebinding_after_the_check_is_blocked(self):
        # The early check sees a public address, the connection-time lookup a private one.
        self.answers = [PUBLIC_IP, "127.0.0.1"]
        stream_net.check_url("https://rebind.attackerhost.org/x")
        client = httpx.Client(transport=stream_net.PinnedTransport(httpx.MockTransport(self.handler)))
        with self.assertRaises(stream_net.UnsafeUrl):
            client.get("https://rebind.attackerhost.org/x")
        self.assertEqual(self.seen, [])

    def test_async_transport_pins_too(self):
        self.answers = ["10.0.0.8"]

        async def handler(request):
            self.seen.append(request)
            return httpx.Response(200)

        async def scenario():
            async with httpx.AsyncClient(transport=stream_net.AsyncPinnedTransport(
                    httpx.MockTransport(handler))) as client:
                with self.assertRaises(stream_net.UnsafeUrl):
                    await client.get("http://rebind.attackerhost.org/x")
                await client.get("http://cdn.streamhost.com/y")
        asyncio.run(scenario())
        self.assertEqual([(r.url.host, r.headers["host"]) for r in self.seen], [(PUBLIC_IP, "cdn.streamhost.com")])

    def test_each_host_name_gets_its_own_connection_pool(self):
        # Both names pin to the same IP; httpcore pools by (scheme, IP, port), so a
        # shared pool would reuse a TLS connection verified only for the first name.
        created = []

        def factory():
            transport = httpx.MockTransport(lambda request: created_by[id(transport)].append(request)
                                            or httpx.Response(200))
            created.append(transport)
            created_by[id(transport)] = []
            return transport
        created_by = {}
        pinned = stream_net.PinnedTransport(factory=factory)
        with httpx.Client(transport=pinned) as client:
            client.get("https://good.streamhost.com/a")
            client.get("https://victim.othersite.net/b")
            client.get("https://GOOD.streamhost.com/c")
        self.assertEqual(len(created), 2)
        hosts = [[r.headers["host"].lower() for r in created_by[id(t)]] for t in created]
        self.assertEqual(hosts, [["good.streamhost.com", "good.streamhost.com"], ["victim.othersite.net"]])
        self.assertTrue(all(r.url.host == PUBLIC_IP for t in created for r in created_by[id(t)]))

    def test_default_clients_use_pinned_transports(self):
        with patch.object(stream_net, "TRANSPORT", None):
            self.assertIsInstance(stream_net.sync_client()._transport, stream_net.PinnedTransport)
            self.assertIsInstance(stream_net.async_client()._transport, stream_net.AsyncPinnedTransport)


class RecordingRaceAndCleanupTest(StreamTestCase):
    def setUp(self):
        super().setUp()
        self.popen.factory = recorder_factory()
        self.enterContext(patch.object(media, "probe_upload", return_value=FAKE_PROBE))
        self.enterContext(patch.object(media, "is_browser_compatible", return_value=True))
        self.enterContext(patch.object(media, "make_thumbnail", return_value=False))
        self.enterContext(patch.object(streams, "GRACEFUL_STOP_SECONDS", 2))

    def recorders(self):
        return [p for p, call in zip(self.popen.processes, self.popen.calls) if "-progress" in call]

    def test_delete_during_recording_start_leaves_no_orphan(self):
        session = self.create(url="https://cdn.streamhost.com/a.mp4", is_live=True)
        created = []
        real_create = library.create_recording

        def slow_create(*args, **kwargs):
            row, media_dir = real_create(*args, **kwargs)
            created.append((row["id"], media_dir))
            streams.delete_session(session["id"])  # DELETE lands while the recorder starts
            return row, media_dir
        with patch.object(library, "create_recording", slow_create):
            response = self.client.post(f"/api/streams/{session['id']}/record")
        self.assertEqual(response.status_code, 409, response.text)
        recorder = self.recorders()[-1]
        self.assertIsNotNone(recorder.returncode)
        video_id, media_dir = created[0]
        self.assertIsNone(db.get_video(video_id))
        self.assertFalse(media_dir.exists())
        self.assertEqual(streams._RECORDINGS, {})

    def test_shutdown_reaches_recorder_of_a_deleted_session(self):
        def factory(args):
            Path(args[-1]).write_bytes(b"data")
            return FakeProcess(args, endless=True, quits=False)  # ignores "q"
        self.popen.factory = factory
        session = self.create(url="https://cdn.streamhost.com/a.mp4", is_live=True)
        video_id = self.client.post(f"/api/streams/{session['id']}/record").json()["recording"]["video_id"]
        recorder = self.recorders()[-1]
        self.client.delete(f"/api/streams/{session['id']}")
        self.assertEqual(len(streams._RECORDINGS), 1)  # still tracked after DELETE
        streams.shutdown()
        self.assertIsNotNone(recorder.returncode)
        self.assertEqual(streams._RECORDINGS, {})
        self.assertIn("shut down", db.get_video(video_id)["error_message"])

    def test_shutdown_kills_a_running_remux(self):
        remuxes = []

        def endless_remux(args):
            process = FakeProcess(args, endless=True)
            remuxes.append(process)
            return process
        self.popen.remux = endless_remux
        session = self.create(url="https://cdn.streamhost.com/a.mp4", is_live=True)
        video_id = self.client.post(f"/api/streams/{session['id']}/record").json()["recording"]["video_id"]
        self.client.post(f"/api/streams/{session['id']}/record/stop")
        self.assertTrue(wait_until(lambda: remuxes))
        streams.shutdown()
        self.assertTrue(remuxes[0].killed or remuxes[0].terminated)
        row = db.get_video(video_id)
        self.assertEqual(row["status"], "failed")
        self.assertIn("shut down", row["error_message"])

    def test_library_delete_during_remux_kills_it_and_removes_the_folder(self):
        remuxes = []

        def endless_remux(args):
            Path(args[-1]).write_bytes(b"partial")
            process = FakeProcess(args, endless=True)
            remuxes.append(process)
            return process
        self.popen.remux = endless_remux
        session = self.create(url="https://cdn.streamhost.com/a.mp4", is_live=True)
        video_id = self.client.post(f"/api/streams/{session['id']}/record").json()["recording"]["video_id"]
        media_dir = Path(db.get_video(video_id)["media_dir"])
        self.client.post(f"/api/streams/{session['id']}/record/stop")
        self.assertTrue(wait_until(lambda: remuxes))
        # Simulate Windows: library deletion could not remove the folder while FFmpeg held it.
        with patch.object(library, "shutil", SimpleNamespace(rmtree=lambda *args, **kwargs: None)):
            self.assertEqual(self.client.delete(f"/api/media/{video_id}").status_code, 200)
        self.assertTrue(remuxes[0].killed or remuxes[0].terminated)
        self.assertTrue(wait_until(lambda: not media_dir.exists()), "media folder leaked")
        self.assertIsNone(db.get_video(video_id))
        final = wait_until(lambda: streams.get_session(session["id"]).recording.status == "stopped")
        self.assertTrue(final)


class RecordingIsNotADownloadTest(StreamTestCase):
    URL = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"

    def test_connector_tools_never_reuse_or_link_a_stream_recording(self):
        row, media_dir = library.create_recording(self.URL, "Partial live")
        self.addCleanup(library.cancel_and_delete, row["id"])
        final = media_dir / "recording-final.mp4"
        final.write_bytes(b"partial")
        db.update_video(row["id"], status="ready", file_path=str(final))
        started = []
        fake = {"id": "real-download", "source_url": self.URL, "status": "queued"}
        with patch.object(library, "start_download", lambda url, quality: started.append(url) or fake), \
                patch.object(connector_tools, "_with_players", lambda payload, items: payload):
            result = connector_tools._download(SimpleNamespace(urls=[self.URL], quality="best"), "http://h")
        self.assertEqual(started, [self.URL])
        self.assertEqual(result["items"][0]["id"], "real-download")
        self.assertFalse(result["items"][0]["reused"])
        enriched = connector_tools._enrich([{"source_url": self.URL}], "http://h")[0]
        self.assertIsNone(enriched["media_id"])
        self.assertFalse(enriched["playable"])

    def test_transcripts_skip_page_subtitles_for_recordings(self):
        with patch.object(transcripts, "ytdlp_command", side_effect=AssertionError("yt-dlp must not run")):
            self.assertIsNone(transcripts._fetch_subtitles("v", {"connector": "stream", "source_url": self.URL},
                                                           Path(tempfile.gettempdir()), threading.Event()))


class SessionParsingTest(unittest.TestCase):
    def test_ytdlp_cookie_field_parsing(self):
        cookies = streams._parse_ytdlp_cookies(
            "A=1; Domain=.example.com; Path=/; Secure; Expires=123; B=two; Domain=sub.example.com; Path=/x")
        self.assertEqual(cookies, [{"name": "A", "value": "1", "domain": ".example.com", "path": "/",
                                    "secure": True},
                                   {"name": "B", "value": "two", "domain": "sub.example.com", "path": "/x"}])
        self.assertTrue(streams._cookie_matches(cookies[0], "https://cdn.example.com/a"))
        self.assertFalse(streams._cookie_matches(cookies[1], "https://sub.example.com/y"))
        self.assertFalse(streams._cookie_matches(cookies[0], "https://example.org/a"))

    def test_ytdlp_secure_and_host_only_cookies_stay_scoped(self):
        secure, host_only = streams._parse_ytdlp_cookies(
            "SID=s; Domain=.example.com; Path=/; Secure; HOST=h; Domain=www.example.com; Path=/")
        # Secure cookies never go to plain http, even on their own domain.
        self.assertTrue(streams._cookie_matches(secure, "https://seg.example.com/a.ts"))
        self.assertFalse(streams._cookie_matches(secure, "http://seg.example.com/a.ts"))
        # Domain without a leading dot is host-only: no subdomains, no parent.
        self.assertTrue(streams._cookie_matches(host_only, "https://www.example.com/a"))
        self.assertTrue(streams._cookie_matches(host_only, "http://www.example.com/a"))
        self.assertFalse(streams._cookie_matches(host_only, "https://cdn.www.example.com/a"))
        self.assertFalse(streams._cookie_matches(host_only, "https://example.com/a"))
        info = {"title": "t", "protocol": "m3u8_native", "url": "https://manifest.example.com/live/index.m3u8",
                "cookies": "SID=topsecret; Domain=.example.com; Path=/; Secure; Expires=1900000000"}
        with patch.object(streams, "_guard", lambda url, what: url):
            resolved = streams.map_ytdlp_info(info)
        choose = streams.scoped_headers(resolved.headers, "https://www.example.com/watch", resolved.cookies)
        self.assertEqual(choose("https://seg.example.com/a.ts").get("Cookie"), "SID=topsecret")
        self.assertNotIn("Cookie", choose("http://seg.example.com/a.ts"))

    def test_format_selector(self):
        self.assertEqual(streams.format_selector("best", None).split("/")[0], "bv*[vcodec^=avc1][protocol!=http_dash_segments]+ba[acodec^=mp4a][protocol!=http_dash_segments]")
        self.assertTrue(streams.format_selector("480p", True).startswith("b[protocol^=m3u8][height<=480][vcodec^=avc1]/"))
        self.assertTrue(streams.format_selector("480p", False).endswith("/b"))

    def test_create_request_defaults(self):
        body = StreamCreateRequest(url="https://a.com/x.m3u8")
        self.assertEqual((body.kind, body.quality, body.record, body.source, body.is_live, body.headers),
                         ("auto", "best", False, "app", None, None))


if __name__ == "__main__":
    unittest.main()
