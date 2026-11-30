"""YouTube connector."""
from .ytdlp import YtDlpConnector


class YouTubeConnector(YtDlpConnector):
    id = "youtube"
    name = "YouTube"
    domains = ("youtube.com", "youtu.be", "music.youtube.com")

    HEIGHTS = {"1080p": 1080, "720p": 720, "480p": 480}

    def format_for(self, quality: str) -> str:
        if quality in self.HEIGHTS:
            h = self.HEIGHTS[quality]
            return (f"bestvideo[height<={h}][vcodec^=avc1]+bestaudio[ext=m4a]"
                    f"/bestvideo[height<={h}]+bestaudio"
                    f"/best[height<={h}]/best")
        return super().format_for(quality)

    def fallback_opts(self, exc: Exception, quality: str) -> list[dict]:
        # For some videos YouTube refuses (HTTP 403) freshly issued media URLs for
        # the first second or two and serves them afterwards, and yt-dlp does not
        # retry a 403. Other player clients and HLS were served at once.
        if "HTTP Error 403" not in str(exc):
            return []
        height = self.HEIGHTS.get(quality)
        cap = f"[height<={height}]" if height else ""
        return [
            # Same formats and cookies; wait before each media request.
            {"sleep_interval": 3},
            # yt-dlp drops these clients for signed-in sessions; HLS still applies there.
            {"extractor_args": {"youtube": {"player_client": list(_jsless_clients())}}},
            # Fail instead of saving a video with holes when fragments are refused.
            {"format": f"bestvideo[protocol^=m3u8]{cap}+bestaudio[protocol^=m3u8]/best[protocol^=m3u8]{cap}",
             "skip_unavailable_fragments": False},
        ]


def _jsless_clients() -> tuple[str, ...]:
    """The player clients yt-dlp itself falls back to; their URLs need no JavaScript challenge."""
    from yt_dlp.extractor.youtube import YoutubeIE
    return tuple(getattr(YoutubeIE, "_DEFAULT_JSLESS_CLIENTS", None) or ("visionos",))
