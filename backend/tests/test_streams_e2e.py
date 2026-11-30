"""End-to-end stream checks with a real FFmpeg and a local HLS server (skipped without FFmpeg)."""
import asyncio
import functools
import http.server
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

os.environ.setdefault("JOBS_DB_PATH", str(Path(tempfile.mkdtemp()) / "test_jobs.db"))
os.environ.setdefault("MEDIA_ROOT", str(Path(tempfile.mkdtemp()) / "media"))

from fastapi.testclient import TestClient  # noqa: E402

from app.main import app  # noqa: E402
from app.services import db, stream_net, streams  # noqa: E402

FIXTURES = Path(__file__).resolve().parents[2] / "chrome-extension" / "tests" / "fixtures" / "streaming" / "hls"


class _Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.startswith("/live.m3u8"):
            # No EXT-X-ENDLIST: FFmpeg treats it as live and keeps polling for more
            # segments. Six entries, because FFmpeg starts three segments from the live edge.
            lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:1", "#EXT-X-MEDIA-SEQUENCE:0"]
            for index in range(6):
                lines += ["#EXTINF:1.000000,", f"segment-{index % 2}.ts"]
            body = ("\n".join(lines) + "\n").encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/vnd.apple.mpegurl")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()


def _boxes(data: bytes, limit: int = 4) -> list[str]:
    names, position = [], 0
    while position + 8 <= len(data) and len(names) < limit:
        size = int.from_bytes(data[position:position + 4], "big")
        names.append(data[position + 4:position + 8].decode("latin1"))
        if size < 8:
            break
        position += size
    return names


@unittest.skipIf(shutil.which("ffmpeg") is None, "FFmpeg is required for the stream end-to-end test")
@unittest.skipUnless((FIXTURES / "index.m3u8").is_file(), "HLS fixtures are missing")
class StreamEndToEndTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        handler = functools.partial(_Handler, directory=str(FIXTURES))
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"STREAMS_ALLOW_PRIVATE_HOSTS": "1"}))
        streams.reset_for_tests()
        self.addCleanup(streams.reset_for_tests)
        self.client = TestClient(app)

    def test_vod_hls_restream_proxy_and_recording(self):
        response = self.client.post("/api/streams", json={"url": f"{self.base}/index.m3u8", "title": "Fixture"})
        self.assertEqual(response.status_code, 201, response.text)
        session = response.json()
        self.assertEqual((session["kind"], session["is_live"]), ("hls", False))

        video = self.client.get(session["playback"]["mp4"])
        self.assertEqual(video.status_code, 200, video.text[:200])
        self.assertEqual(_boxes(video.content, 2), ["ftyp", "moov"])
        self.assertIn("moof", _boxes(video.content))
        self.assertGreater(len(video.content), 10000)

        index = self.client.get(session["playback"]["hls"])
        segment_uri = next(line for line in index.text.splitlines() if line and not line.startswith("#"))
        segment = self.client.get(segment_uri)
        self.assertEqual(segment.status_code, 200)
        self.assertEqual(segment.content, (FIXTURES / "segment-0.ts").read_bytes())

        state = self.client.post(f"/api/streams/{session['id']}/record").json()
        video_id = state["recording"]["video_id"]
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            state = self.client.get(f"/api/streams/{session['id']}").json()
            if state["recording"]["status"] not in ("recording", "finalizing"):
                break
            time.sleep(0.2)
        row = db.get_video(video_id)
        media_dir = Path(row["media_dir"])
        if shutil.which("ffprobe"):
            self.assertEqual(state["recording"]["status"], "completed", state)
            self.assertIn(row["status"], ("ready",))
        else:
            # Library post-processing needs ffprobe; everything before it must have worked.
            self.assertEqual(state["recording"]["status"], "failed")
            self.assertIn("ffprobe", row["error_message"])
            final = media_dir / "recording-final.mp4"
            self.assertTrue(final.is_file())
            self.assertEqual(_boxes(final.read_bytes(), 1), ["ftyp"])
        self.assertGreater(state["recording"]["bytes"], 10000)
        self.assertGreater(state["recording"]["duration_seconds"], 1.5)

    def test_live_viewer_disconnect_kills_ffmpeg(self):
        session = self.client.post("/api/streams", json={"url": f"{self.base}/live.m3u8"}).json()
        self.assertTrue(session["is_live"])
        viewer = streams.open_viewer(session["id"])
        process = viewer.process

        class Request:
            calls = 0

            async def is_disconnected(self):
                Request.calls += 1
                return Request.calls > 2

        async def consume():
            received = b""
            first = await asyncio.to_thread(viewer.read)
            async for chunk in streams.iter_viewer(viewer, Request(), first):
                received += chunk
            return received

        data = asyncio.run(consume())
        self.assertEqual(_boxes(data, 2), ["ftyp", "moov"])
        process.wait(timeout=10)
        self.assertIsNotNone(process.poll())
        self.assertEqual(streams.get_session(session["id"]).viewers, 0)

    def test_shutdown_stops_live_recording_and_viewers(self):
        session = self.client.post("/api/streams", json={"url": f"{self.base}/live.m3u8"}).json()
        viewer = streams.open_viewer(session["id"])
        self.assertTrue(viewer.read())
        state = self.client.post(f"/api/streams/{session['id']}/record").json()
        recording = streams.get_session(session["id"]).recording
        recorder = recording.process
        # -flush_packets 1: fragments reach the disk while recording, not only at exit.
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and streams._file_size(recording.path) < 10000:
            time.sleep(0.2)
        self.assertGreater(streams._file_size(recording.path), 10000)
        streams.shutdown()
        self.assertIsNotNone(viewer.process.wait(timeout=10))
        self.assertIsNotNone(recorder.wait(timeout=10))
        row = db.get_video(state["recording"]["video_id"])
        self.assertEqual(row["status"], "failed")
        self.assertIn("shut down", row["error_message"])
        self.assertEqual(row["file_size"], recording.path.stat().st_size)
        self.assertEqual(streams.list_sessions(), [])

    def test_hard_killed_recording_leaves_a_playable_file(self):
        session = self.client.post("/api/streams", json={"url": f"{self.base}/live.m3u8"}).json()
        self.client.post(f"/api/streams/{session['id']}/record")
        recording = streams.get_session(session["id"]).recording
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and streams._file_size(recording.path) < 10000:
            time.sleep(0.2)
        recording.process.kill()  # like a crash or power loss: no trailer, no graceful "q"
        recording.process.wait(timeout=10)
        data = recording.path.read_bytes()
        self.assertEqual(_boxes(data, 2), ["ftyp", "moov"])
        self.assertIn("moof", _boxes(data, 8))
        probe = subprocess.run(["ffmpeg", "-v", "error", "-i", str(recording.path), "-f", "null", "-"],
                               capture_output=True, text=True, timeout=60)
        self.assertEqual(probe.returncode, 0, probe.stderr)

    def test_dash_vod_plays_through_the_parsed_manifest_rewrite(self):
        folder = Path(tempfile.mkdtemp(prefix="clipfeed-dash-"))
        self.addCleanup(shutil.rmtree, folder, True)
        packaged = subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-i", str(FIXTURES / "index.m3u8"), "-map", "0:v:0", "-map", "0:a:0?",
             "-c", "copy", "-tag:v", "avc1", "-tag:a", "mp4a", "-bsf:a", "aac_adtstoasc",
             "-f", "dash", "-seg_duration", "1", "manifest.mpd"], cwd=folder, capture_output=True, text=True,
            timeout=60)
        self.assertEqual(packaged.returncode, 0, packaged.stderr)
        class Files(_LoggingHandler):
            log, routes = [], {}
        server = _serve(Files, str(folder))
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        base = f"http://127.0.0.1:{server.server_address[1]}"
        # An absolute BaseURL must be rewritten through the relay too.
        mpd = (folder / "manifest.mpd").read_text(encoding="utf-8")
        mpd = mpd.replace('<Period id="0" start="PT0.0S">', f'<Period id="0" start="PT0.0S"><BaseURL>{base}/</BaseURL>', 1)
        self.assertIn("<BaseURL>", mpd)
        (folder / "absolute.mpd").write_text(mpd, encoding="utf-8")
        for name in ("manifest.mpd", "absolute.mpd"):
            with self.subTest(name=name):
                session = self.client.post("/api/streams", json={"url": f"{base}/{name}"}).json()
                self.assertEqual((session["kind"], session["is_live"]), ("dash", False))
                video = self.client.get(session["playback"]["mp4"])
                self.assertEqual(video.status_code, 200, video.text[:200])
                self.assertEqual(_boxes(video.content, 2), ["ftyp", "moov"])
                self.assertGreater(len(video.content), 10000)


class _LoggingHandler(http.server.SimpleHTTPRequestHandler):
    """Fixture server that records (path, Host, Authorization) and serves scripted routes."""

    log: list = []
    routes: dict = {}

    def log_message(self, *args):
        pass

    def do_GET(self):
        type(self).log.append((self.path, self.headers.get("Host"), self.headers.get("Authorization")))
        route = type(self).routes.get(self.path.split("?", 1)[0])
        if route is None:
            return super().do_GET()
        status, headers, body = route
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def _serve(handler_class, directory):
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(handler_class, directory=directory))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


@unittest.skipIf(shutil.which("ffmpeg") is None, "FFmpeg is required for the stream end-to-end test")
@unittest.skipUnless((FIXTURES / "index.m3u8").is_file(), "HLS fixtures are missing")
class FfmpegNeverBypassesTheGuardTest(unittest.TestCase):
    """Real FFmpeg: segment/redirect URLs must go through the relay's SSRF guard and credential scoping."""

    @classmethod
    def setUpClass(cls):
        db.init_db()

        class Public(_LoggingHandler):
            log, routes = [], {}

        class Internal(_LoggingHandler):
            log, routes = [], {}
        cls.Public, cls.Internal = Public, Internal
        cls.public = _serve(Public, str(FIXTURES))
        cls.internal = _serve(Internal, str(FIXTURES))
        cls.public_port = cls.public.server_address[1]
        cls.internal_port = cls.internal.server_address[1]

    @classmethod
    def tearDownClass(cls):
        for server in (cls.public, cls.internal):
            server.shutdown()
            server.server_close()

    def setUp(self):
        # Private hosts are NOT allowed; only the "public" fixture port counts as public.
        self.enterContext(patch.dict(os.environ, {"STREAMS_ALLOW_PRIVATE_HOSTS": ""}))
        real_vet = stream_net.vet_host

        def vet_host(host, port, what="URL"):
            if host in ("127.0.0.1", "localhost") and port == self.public_port:
                return ["127.0.0.1"]
            return real_vet(host, port, what)
        self.enterContext(patch.object(stream_net, "vet_host", vet_host))
        self.Public.log.clear()
        self.Internal.log.clear()
        self.Public.routes.clear()
        streams.reset_for_tests()
        self.addCleanup(streams.reset_for_tests)
        self.client = TestClient(app)
        self.base = f"http://127.0.0.1:{self.public_port}"

    def playlist(self, path, entries):
        lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:1", "#EXT-X-MEDIA-SEQUENCE:0"]
        for entry in entries:
            lines += ["#EXTINF:1.000000,", entry]
        body = ("\n".join(lines + ["#EXT-X-ENDLIST"]) + "\n").encode()
        self.Public.routes[path] = (200, {"Content-Type": "application/vnd.apple.mpegurl"}, body)

    def test_internal_segment_in_a_public_playlist_is_never_fetched(self):
        self.playlist("/attack.m3u8", ["segment-0.ts",
                                       f"http://127.0.0.1:{self.internal_port}/internal-admin/delete-everything.ts",
                                       "segment-1.ts"])
        session = self.client.post("/api/streams", json={"url": f"{self.base}/attack.m3u8"}).json()
        video = self.client.get(session["playback"]["mp4"])
        self.assertEqual(video.status_code, 200, video.text[:200])
        self.assertGreater(len(video.content), 10000)  # the public segments still play
        self.assertIn("/segment-1.ts", [path for path, _, _ in self.Public.log])
        self.assertEqual(self.Internal.log, [])

    def test_nul_separated_segment_uri_is_never_fetched(self):
        # FFmpeg ends a line at NUL, so this hides a segment URI inside an #EXTINF line.
        body = ("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:0\n"
                f"#EXTINF:1.0,\x00http://127.0.0.1:{self.internal_port}/internal/seg0.ts\n"
                "segment-1.ts\n#EXT-X-ENDLIST\n").encode()
        self.Public.routes["/nul.m3u8"] = (200, {"Content-Type": "application/vnd.apple.mpegurl"}, body)
        session = self.client.post("/api/streams", json={"url": f"{self.base}/nul.m3u8"}).json()
        self.client.get(session["playback"]["mp4"])
        self.assertEqual(self.Internal.log, [])

    def test_dash_manifest_tricks_never_reach_ffmpeg(self):
        internal = f"http://127.0.0.1:{self.internal_port}/internal"
        head = ('<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT2S" '
                'minBufferTime="PT1S" profiles="urn:mpeg:dash:profile:isoff-live:2011"><Period>')
        rep = ('<AdaptationSet mimeType="video/mp4"><Representation id="v" bandwidth="100000" '
               'codecs="avc1.42c00a" width="64" height="48">{}</Representation></AdaptationSet></Period></MPD>')
        template = '<SegmentTemplate initialization="init.mp4" media="seg-$Number$.m4s" startNumber="1" duration="1" timescale="1"/>'
        variants = {
            # '>' inside a quoted attribute of BaseURL.
            "gt": '<?xml version="1.0"?>' + head + f'<BaseURL serviceLocation="a>b">{internal}/</BaseURL>'
                  + rep.format(template),
            # The real attributes hidden behind fake ones inside other attributes' quoted values.
            "quotes": '<?xml version="1.0"?>' + head + rep.format(
                f"<SegmentTemplate a=' initialization=\"' initialization=\"{internal}/init.mp4\" b='\"' "
                f"c=' media=\"' media=\"{internal}/s-$Number$.m4s\" d='\"' startNumber=\"1\" duration=\"1\" "
                'timescale="1"/>'),
            # A declared UTF-7 encoding libxml2 decodes but a byte/regex scan does not.
            "utf7": '<?xml version="1.0" encoding="UTF-7"?>' + head
                    + f"+ADw-BaseURL+AD4-{internal}/+ADw-/BaseURL+AD4-" + rep.format(template),
        }
        for name, mpd in variants.items():
            with self.subTest(variant=name):
                self.Internal.log.clear()
                self.Public.routes[f"/{name}/manifest.mpd"] = (200, {"Content-Type": "application/dash+xml"},
                                                               mpd.encode())
                response = self.client.post("/api/streams", json={"url": f"{self.base}/{name}/manifest.mpd"})
                self.assertEqual(response.status_code, 201, response.text)
                self.client.get(response.json()["playback"]["mp4"])
                self.assertEqual(self.Internal.log, [])

    def test_redirect_to_an_internal_host_is_never_followed(self):
        self.Public.routes["/video.ts"] = (
            302, {"Location": f"http://127.0.0.1:{self.internal_port}/internal-redirect-target"}, b"")
        session = self.client.post("/api/streams", json={"url": f"{self.base}/video.ts"}).json()
        response = self.client.get(session["playback"]["mp4"])
        self.assertEqual(response.status_code, 502)
        self.assertIn("/video.ts", [path for path, _, _ in self.Public.log])
        self.assertEqual(self.Internal.log, [])

    def test_authorization_only_reaches_the_sources_host(self):
        self.playlist("/auth.m3u8", ["segment-0.ts", f"http://localhost:{self.public_port}/segment-1.ts"])
        session = self.client.post("/api/streams", json={
            "url": f"{self.base}/auth.m3u8", "headers": {"Authorization": "Bearer SECRET-TOKEN"}}).json()
        self.assertEqual(self.client.get(session["playback"]["mp4"]).status_code, 200)
        seen = {(path, host.split(":")[0]): auth for path, host, auth in self.Public.log}
        self.assertEqual(seen[("/segment-0.ts", "127.0.0.1")], "Bearer SECRET-TOKEN")
        self.assertIsNone(seen[("/segment-1.ts", "localhost")])


if __name__ == "__main__":
    unittest.main()
