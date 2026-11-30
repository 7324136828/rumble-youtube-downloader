"""Offline unit tests for the connector layer."""
import os
import io
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

os.environ.setdefault("JOBS_DB_PATH",
                      str(Path(tempfile.mkdtemp()) / "test_jobs.db"))
os.environ.setdefault("MEDIA_ROOT", str(Path(tempfile.mkdtemp()) / "media"))

import yt_dlp  # noqa: E402

from app import config  # noqa: E402
from app.connectors import registry  # noqa: E402
from app.connectors.base import ConnectorCancelled, ConnectorError
from app.connectors.ytdlp import _ProgressTracker, _SingleVideoYoutubeDL  # noqa: E402


class RegistryTest(unittest.TestCase):
    def test_registry_resolution(self):
        cases = {
            "https://www.youtube.com/watch?v=abc": "youtube",
            "https://youtu.be/abc": "youtube",
            "https://m.youtube.com/shorts/abc": "youtube",
            "https://music.youtube.com/watch?v=abc": "youtube",
            "https://rumble.com/v1abc-x.html": "rumble",
            "https://vimeo.com/123": "generic",
            "https://example.com/a.mp4": "generic",
        }
        for url, expected in cases.items():
            connector = registry.resolve(url)
            self.assertIsNotNone(connector, url)
            self.assertEqual(connector.id, expected, url)
        for url in ("not a url", "ftp://x/y", "", "https://:80/video",
                    "https://example.com:invalid/x", "https://user:pass@example.com/x",
                    "https://example.com/has space"):
            self.assertIsNone(registry.resolve(url), url)

    def test_describe_order(self):
        described = registry.describe()
        self.assertEqual([c["id"] for c in described],
                         ["youtube", "rumble", "generic"])
        for entry in described:
            self.assertIn("name", entry)
            self.assertIn("domains", entry)


class YdlOptsTest(unittest.TestCase):
    def test_ydl_opts(self):
        dest = Path(tempfile.mkdtemp())
        for connector in registry.CONNECTORS:
            opts = connector.ydl_opts(dest, "1080p", lambda d: None)
            self.assertTrue(opts["outtmpl"].startswith(str(dest)))
            self.assertTrue(opts["noplaylist"])
            self.assertIn("height<=1080", opts["format"])
            self.assertEqual(connector.format_for("best"),
                             "bestvideo+bestaudio/best")
        youtube = registry.get("youtube")
        self.assertIn("avc1", youtube.format_for("720p"))

    def test_thumbnail_conversion_cannot_abort_video_download(self):
        opts = registry.get("generic").ydl_opts(
            Path(tempfile.mkdtemp()), "best", lambda d: None)
        self.assertTrue(opts["writethumbnail"])
        self.assertNotIn("postprocessors", opts)

    def test_source_avif_thumbnail_is_returned(self):
        with tempfile.TemporaryDirectory() as folder:
            dest = Path(folder)
            video = dest / "video-id.mp4"
            thumbnail = dest / "video-id.avif"
            video.write_bytes(b"video")
            thumbnail.write_bytes(b"thumbnail")
            info = {"id": "video-id", "title": "Example",
                    "filepath": str(video)}
            ydl = MagicMock()
            ydl.__enter__.return_value = ydl
            ydl.extract_info.return_value = info
            with patch("app.connectors.ytdlp._SingleVideoYoutubeDL",
                       return_value=ydl):
                result = registry.get("generic").download(
                    "https://example.com/video", dest)
            self.assertEqual(result.path, video.resolve())
            self.assertEqual(result.thumbnail, thumbnail)

    def test_download_uses_selected_browser_and_profile_without_storing_cookies(self):
        with tempfile.TemporaryDirectory() as folder:
            dest = Path(folder)
            video = dest / "video-id.mp4"
            video.write_bytes(b"video")
            info = {"id": "video-id", "title": "Example", "filepath": str(video)}
            ydl = MagicMock()
            ydl.__enter__.return_value = ydl
            ydl.extract_info.return_value = info
            with patch("app.connectors.ytdlp._SingleVideoYoutubeDL", return_value=ydl) as constructor, \
                    patch.object(config, "YTDLP_COOKIE_FILE", None):
                registry.get("youtube").download("https://youtu.be/video-id", dest,
                    download_settings={"cookie_browser": "edge", "cookie_browser_profile": "Profile 2"})
            options = constructor.call_args.args[0]
            self.assertEqual(options["cookiesfrombrowser"], ("edge", "Profile 2", None, None))
            self.assertNotIn("cookiefile", options)

    def test_environment_cookie_file_is_validated_and_passed_to_ytdlp(self):
        with tempfile.TemporaryDirectory() as folder:
            dest = Path(folder)
            cookie_file = dest / "cookies.txt"
            cookie_file.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
            video = dest / "video-id.mp4"
            video.write_bytes(b"video")
            ydl = MagicMock()
            ydl.__enter__.return_value = ydl
            ydl.extract_info.return_value = {"id": "video-id", "title": "Example", "filepath": str(video)}
            with patch("app.connectors.ytdlp._SingleVideoYoutubeDL", return_value=ydl) as constructor, \
                    patch.object(config, "YTDLP_COOKIE_FILE", cookie_file):
                registry.get("youtube").download("https://youtu.be/video-id", dest)
            cookie_input = constructor.call_args.args[0]["cookiefile"]
            self.assertIsInstance(cookie_input, io.StringIO)
            self.assertTrue(cookie_input.closed)
            self.assertEqual(cookie_file.read_text(encoding="utf-8"), "# Netscape HTTP Cookie File\n")
            with patch.object(config, "YTDLP_COOKIE_FILE", dest / "missing.txt"):
                with self.assertRaisesRegex(ConnectorError, "does not exist"):
                    registry.get("youtube").download("https://youtu.be/video-id", dest)

    def test_playlists_are_rejected_before_download(self):
        with _SingleVideoYoutubeDL({"quiet": True}) as ydl:
            with self.assertRaisesRegex(ConnectorError, "single video link"):
                ydl.process_ie_result({"_type": "playlist", "entries": []})

    def test_missing_requested_filepath_uses_merged_output(self):
        from unittest.mock import Mock
        with tempfile.TemporaryDirectory() as folder:
            dest = Path(folder)
            merged = dest / "merged.mp4"
            merged.write_bytes(b"fixture")
            ydl = Mock()
            ydl.prepare_filename.return_value = str(dest / "missing.webm")
            path = registry.get("youtube")._final_path(
                ydl, {"requested_downloads": [{}]}, dest)
            self.assertEqual(path, merged.resolve())

    FORBIDDEN = "ERROR: unable to download video data: HTTP Error 403: Forbidden"

    def _job_folder(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        return Path(folder.name)

    def _download_with_outcomes(self, connector_id, outcomes, quality="best", dest=None):
        """Run a download whose successive yt-dlp attempts end as listed (exception or "ok")."""
        dest = dest or self._job_folder()
        video = dest / "video-id.mp4"
        video.write_bytes(b"video")
        ydl = MagicMock()
        ydl.__enter__.return_value = ydl
        ydl.extract_info.side_effect = [
            {"id": "video-id", "title": "Example", "filepath": str(video)} if outcome == "ok" else outcome
            for outcome in outcomes]
        with patch("app.connectors.ytdlp._SingleVideoYoutubeDL", return_value=ydl) as constructor, \
                patch.object(config, "YTDLP_COOKIE_FILE", None):
            try:
                result = registry.get(connector_id).download("https://youtu.be/video-id", dest, quality)
            except ConnectorError as exc:
                result = exc
        return result, [call.args[0] for call in constructor.call_args_list]

    def test_youtube_403_is_retried_after_a_wait_with_the_same_formats(self):
        forbidden = yt_dlp.utils.DownloadError(self.FORBIDDEN)
        result, attempts = self._download_with_outcomes("youtube", [forbidden, "ok"])
        self.assertEqual(result.path.name, "video-id.mp4")
        self.assertEqual(len(attempts), 2)
        self.assertNotIn("sleep_interval", attempts[0])
        self.assertGreaterEqual(attempts[1]["sleep_interval"], 2)
        self.assertEqual(attempts[1]["format"], attempts[0]["format"])
        self.assertNotIn("extractor_args", attempts[1])

    def test_youtube_403_then_tries_another_player_client_and_hls(self):
        forbidden = yt_dlp.utils.DownloadError(self.FORBIDDEN)
        other = yt_dlp.utils.DownloadError("ERROR: Requested format is not available")
        result, attempts = self._download_with_outcomes("youtube", [forbidden, other, other, "ok"], quality="720p")
        self.assertEqual(result.path.name, "video-id.mp4")
        self.assertEqual(len(attempts), 4)
        clients = attempts[2]["extractor_args"]["youtube"]["player_client"]
        self.assertIsInstance(clients, list)
        self.assertTrue(clients and all(isinstance(client, str) for client in clients))
        self.assertEqual(attempts[2]["format"], attempts[0]["format"])
        self.assertNotIn("sleep_interval", attempts[2])
        self.assertNotIn("extractor_args", attempts[3])
        self.assertIn("protocol^=m3u8", attempts[3]["format"])
        self.assertIn("height<=720", attempts[3]["format"])
        # A refused HLS fragment must fail the attempt, not leave a hole in the video.
        self.assertIs(attempts[3]["skip_unavailable_fragments"], False)

    def test_youtube_persistent_403_stops_after_the_fallbacks_and_reports_the_first_error(self):
        first = yt_dlp.utils.DownloadError(self.FORBIDDEN)
        later = yt_dlp.utils.DownloadError("ERROR: fragment 1 not found: HTTP Error 403: Forbidden")
        result, attempts = self._download_with_outcomes("youtube", [first, later, later, later, "ok"])
        self.assertIsInstance(result, ConnectorError)
        self.assertEqual(str(result), "unable to download video data: HTTP Error 403: Forbidden")
        self.assertEqual(len(attempts), 4)

    def test_fallback_attempt_failures_do_not_replace_the_first_error(self):
        forbidden = yt_dlp.utils.DownloadError(self.FORBIDDEN)
        refused = ConnectorError("Download produced no video file")
        result, attempts = self._download_with_outcomes("youtube", [forbidden, refused, "ok"])
        self.assertEqual(result.path.name, "video-id.mp4")
        self.assertEqual(len(attempts), 3)
        result, attempts = self._download_with_outcomes("youtube", [forbidden, refused, refused, refused])
        self.assertIn("HTTP Error 403", str(result))
        # On the first attempt a connector error is still final.
        result, attempts = self._download_with_outcomes("youtube", [refused, "ok"])
        self.assertEqual(str(result), "Download produced no video file")
        self.assertEqual(len(attempts), 1)

    def test_fallback_attempts_each_read_the_cookie_file_again(self):
        dest = self._job_folder()
        cookie_file = dest / "cookies.txt"
        cookie_file.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
        video = dest / "video-id.mp4"
        video.write_bytes(b"video")
        ydl = MagicMock()
        ydl.__enter__.return_value = ydl
        ydl.extract_info.side_effect = [yt_dlp.utils.DownloadError(self.FORBIDDEN),
                                        {"id": "video-id", "title": "Example", "filepath": str(video)}]
        seen = []

        def construct(options):
            seen.append((options["cookiefile"], options["cookiefile"].closed, options["cookiefile"].read()))
            return ydl

        with patch("app.connectors.ytdlp._SingleVideoYoutubeDL", side_effect=construct), \
                patch.object(config, "YTDLP_COOKIE_FILE", cookie_file):
            registry.get("youtube").download("https://youtu.be/video-id", dest)
        self.assertEqual(len(seen), 2)
        self.assertIsNot(seen[0][0], seen[1][0])
        self.assertEqual([closed for _, closed, _ in seen], [False, False])
        self.assertEqual([text for _, _, text in seen], ["# Netscape HTTP Cookie File\n"] * 2)
        self.assertTrue(all(cookie.closed for cookie, _, _ in seen))

    def test_progress_does_not_jump_when_a_fallback_attempt_starts_over(self):
        dest = self._job_folder()
        video = dest / "video-id.mp4"
        video.write_bytes(b"video")
        hooks, reported = [], []
        finished = {"status": "finished", "info_dict": {"requested_formats": [{}, {}]}}

        def first(*_args, **_kwargs):
            hooks[-1](finished)
            raise yt_dlp.utils.DownloadError(self.FORBIDDEN)

        def second(*_args, **_kwargs):
            hooks[-1](finished)
            return {"id": "video-id", "title": "Example", "filepath": str(video)}

        ydl = MagicMock()
        ydl.__enter__.return_value = ydl
        ydl.extract_info.side_effect = lambda *args, **kwargs: (first if len(hooks) == 1 else second)(*args, **kwargs)

        def construct(options):
            hooks.append(options["progress_hooks"][0])
            return ydl

        with patch("app.connectors.ytdlp._SingleVideoYoutubeDL", side_effect=construct), \
                patch.object(config, "YTDLP_COOKIE_FILE", None):
            registry.get("youtube").download("https://youtu.be/video-id", dest,
                                             on_progress=lambda percent, stage: reported.append(percent))
        self.assertEqual(reported, [45, 45])

    def test_files_left_by_a_failed_attempt_are_removed_after_a_fallback_succeeds(self):
        forbidden = yt_dlp.utils.DownloadError(self.FORBIDDEN)
        leftovers = ("video-id.f398.mp4", "video-id.f251-20.webm.part", "video-id.f609.mp4.ytdl")
        for outcomes, removed in (([forbidden, "ok"], True), (["ok"], False)):
            dest = self._job_folder()
            for name in (*leftovers, "video-id.jpg"):
                (dest / name).write_bytes(b"x")
            result, _ = self._download_with_outcomes("youtube", outcomes, dest=dest)
            self.assertEqual(result.path.name, "video-id.mp4")
            self.assertEqual(result.thumbnail, dest / "video-id.jpg")
            expected = {"video-id.mp4", "video-id.jpg"} | (set() if removed else set(leftovers))
            self.assertEqual({item.name for item in dest.iterdir()}, expected)

    def test_only_youtube_403_failures_are_retried(self):
        forbidden = yt_dlp.utils.DownloadError(self.FORBIDDEN)
        unavailable = yt_dlp.utils.DownloadError("ERROR: Video unavailable")
        result, attempts = self._download_with_outcomes("youtube", [unavailable, "ok"])
        self.assertIn("Video unavailable", str(result))
        self.assertEqual(len(attempts), 1)
        result, attempts = self._download_with_outcomes("generic", [forbidden, "ok"])
        self.assertIn("HTTP Error 403", str(result))
        self.assertEqual(len(attempts), 1)

    def test_cancelling_stops_the_fallback_attempts(self):
        forbidden = yt_dlp.utils.DownloadError(self.FORBIDDEN)
        cancel = threading.Event()
        dest = self._job_folder()
        ydl = MagicMock()
        ydl.__enter__.return_value = ydl

        def fail_then_cancel(*_args, **_kwargs):
            cancel.set()
            raise forbidden

        ydl.extract_info.side_effect = fail_then_cancel
        with patch("app.connectors.ytdlp._SingleVideoYoutubeDL", return_value=ydl) as constructor, \
                patch.object(config, "YTDLP_COOKIE_FILE", None):
            with self.assertRaises(ConnectorCancelled):
                registry.get("youtube").download("https://youtu.be/video-id", dest, cancel=cancel)
        self.assertEqual(constructor.call_count, 1)


class ProgressTrackerTest(unittest.TestCase):
    def test_two_files_monotonic(self):
        reported = []
        tracker = _ProgressTracker(
            lambda pct, stage: reported.append((pct, stage)), None)
        info = {"requested_formats": [{"format_id": "v"},
                                      {"format_id": "a"}]}

        tracker({"status": "downloading", "downloaded_bytes": 50,
                 "total_bytes": 100, "info_dict": info})
        tracker({"status": "downloading", "downloaded_bytes": 100,
                 "total_bytes": 100, "info_dict": info})
        tracker({"status": "finished", "info_dict": info})
        after_first_finished = reported[-1][0]
        tracker({"status": "downloading", "downloaded_bytes": 25,
                 "total_bytes": 100, "info_dict": info})
        tracker({"status": "downloading", "downloaded_bytes": 100,
                 "total_bytes": 100, "info_dict": info})
        tracker({"status": "finished", "info_dict": info})
        after_second_finished = reported[-1][0]
        tracker({"status": "started", "postprocessor": "Merger"})

        percents = [p for p, _ in reported]
        self.assertEqual(percents, sorted(percents))
        self.assertAlmostEqual(after_first_finished, 45.0, places=2)
        self.assertAlmostEqual(after_second_finished, 90.0, places=2)
        self.assertEqual(reported[-1], (90, "merging"))

    def test_thumbnail_postprocessing_does_not_finish_download_progress(self):
        reported = []
        tracker = _ProgressTracker(lambda pct, stage: reported.append((pct, stage)), None)
        tracker({"postprocessor": "ThumbnailsConvertor", "status": "started"})
        self.assertEqual(reported, [])

    def test_cancel(self):
        cancel = threading.Event()
        cancel.set()
        tracker = _ProgressTracker(None, cancel)
        with self.assertRaises(yt_dlp.utils.DownloadCancelled):
            tracker({"status": "downloading", "info_dict": {}})


if __name__ == "__main__":
    unittest.main()
