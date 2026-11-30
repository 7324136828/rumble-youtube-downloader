"""Pure HLS/DASH manifest helper tests (no network, no processes)."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.services import hls_rewrite  # noqa: E402

BASE = "https://cdn.streamhost.com/live/stream/index.m3u8?token=abc"


def proxy(url):
    return f"/p/{url}"


class RewritePlaylistTest(unittest.TestCase):
    def test_master_playlist_rewrites_variants_media_and_iframe_uris(self):
        master = "\n".join([
            "#EXTM3U",
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="audio/en.m3u8"',
            '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub",NAME="English",URI="https://subs.other.net/en.m3u8"',
            '#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="CC",INSTREAM-ID="CC1"',
            '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"',
            "360p/index.m3u8",
            '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"',
            "/abs/720p.m3u8?sig=1",
            '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=90000,URI="iframes.m3u8"',
            '#EXT-X-SESSION-KEY:METHOD=AES-128,URI="../keys/session.key"',
        ])
        result = hls_rewrite.rewrite_playlist(master, BASE, proxy)
        self.assertIn('URI="/p/https://cdn.streamhost.com/live/stream/audio/en.m3u8"', result)
        self.assertIn('URI="/p/https://subs.other.net/en.m3u8"', result)
        self.assertIn('INSTREAM-ID="CC1"', result)  # no URI, untouched
        self.assertIn("\n/p/https://cdn.streamhost.com/live/stream/360p/index.m3u8\n", result)
        self.assertIn("\n/p/https://cdn.streamhost.com/abs/720p.m3u8?sig=1\n", result)
        self.assertIn('#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=90000,URI="/p/https://cdn.streamhost.com/live/stream/iframes.m3u8"', result)
        self.assertIn('URI="/p/https://cdn.streamhost.com/live/keys/session.key"', result)
        # Attributes other than URI keep their values (CODECS contains a comma).
        self.assertIn('CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"', result)
        for line in result.splitlines():
            if line and not line.startswith("#"):
                self.assertTrue(line.startswith("/p/"), line)

    def test_media_playlist_rewrites_segments_keys_maps_parts_and_hints(self):
        media = "\r\n".join([
            "﻿#EXTM3U",
            "#EXT-X-VERSION:7",
            "#EXT-X-TARGETDURATION:4",
            '#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"',
            '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.streamhost.com/k1",IV=0x1234',
            "#EXTINF:4.0,",
            "seg1.m4s",
            "#EXT-X-BYTERANGE:1000@720",
            "#EXTINF:4.0,",
            "https://cdn2.other.net/seg2.m4s?x=1&y=2",
            '#EXT-X-PART:DURATION=1.0,URI="part1.m4s"',
            '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part2.m4s"',
            '#EXT-X-RENDITION-REPORT:URI="../other/index.m3u8",LAST-MSN=10',
            '#EXT-X-KEY:METHOD=NONE',
            "#EXTINF:4.0,",
            "//protocol-relative.net/seg3.ts",
            "",
        ])
        result = hls_rewrite.rewrite_playlist(media, BASE, proxy)
        self.assertTrue(result.startswith("#EXTM3U\n"))
        self.assertNotIn("\r", result)
        self.assertIn('#EXT-X-MAP:URI="/p/https://cdn.streamhost.com/live/stream/init.mp4",BYTERANGE="720@0"', result)
        self.assertIn('URI="/p/https://keys.streamhost.com/k1",IV=0x1234', result)
        self.assertIn("\n/p/https://cdn.streamhost.com/live/stream/seg1.m4s\n", result)
        self.assertIn("\n/p/https://cdn2.other.net/seg2.m4s?x=1&y=2\n", result)
        self.assertIn('URI="/p/https://cdn.streamhost.com/live/stream/part1.m4s"', result)
        self.assertIn('URI="/p/https://cdn.streamhost.com/live/stream/part2.m4s"', result)
        self.assertIn('URI="/p/https://cdn.streamhost.com/live/other/index.m3u8",LAST-MSN=10', result)
        self.assertIn("#EXT-X-KEY:METHOD=NONE", result)
        self.assertIn("\n/p/https://protocol-relative.net/seg3.ts\n", result)
        self.assertIn("#EXT-X-BYTERANGE:1000@720", result)

    def test_non_http_uris_are_left_alone_and_never_proxied(self):
        text = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AAAA"\n#EXTINF:1,\nfile:///etc/passwd\n'
        seen = []
        result = hls_rewrite.rewrite_playlist(text, BASE, lambda url: seen.append(url) or "/x")
        self.assertEqual(seen, [])
        self.assertIn('URI="data:text/plain;base64,AAAA"', result)
        self.assertIn("file:///etc/passwd", result)

    def test_server_uri_attribute_is_not_mistaken_for_uri(self):
        text = '#EXTM3U\n#EXT-X-CONTENT-STEERING:SERVER-URI="steer.json",PATHWAY-ID="A"\n'
        result = hls_rewrite.rewrite_playlist(text, BASE, proxy)
        self.assertIn('SERVER-URI="steer.json"', result)


RELAY = "http://127.0.0.1:9/r/s/"


def relay(url):
    return RELAY + url.replace("://", "/")


class StrictRewriteTest(unittest.TestCase):
    def test_unquoted_and_space_separated_uri_attributes_are_rewritten(self):
        text = ("#EXTM3U\n#EXT-X-KEY:METHOD=AES-128, URI=https://keys.other.net/k\n"
                "#EXT-X-MAP:URI=init.mp4,BYTERANGE=10@0\n#EXTINF:1,\nseg.ts\n")
        result = hls_rewrite.rewrite_playlist(text, BASE, relay, strict_prefix=RELAY)
        self.assertIn('URI="http://127.0.0.1:9/r/s/https/keys.other.net/k"', result)
        self.assertIn('#EXT-X-MAP:URI="http://127.0.0.1:9/r/s/https/cdn.streamhost.com/live/stream/init.mp4"', result)

    def test_strict_mode_refuses_what_ffmpeg_could_open_directly(self):
        for line in ("crypto+http://127.0.0.1/x.ts", "file:///etc/passwd", "tcp://10.0.0.1:22",
                     "httpproxy://10.0.0.1:80/", '#EXT-X-KEY:METHOD=AES-128,URI="crypto:http://10.0.0.1/k"'):
            with self.subTest(line=line), self.assertRaises(hls_rewrite.UnsafeManifest):
                hls_rewrite.rewrite_playlist(f"#EXTM3U\n#EXTINF:1,\n{line}\n", BASE, relay, strict_prefix=RELAY)
        # data: stays (FFmpeg's whitelist only adds the inert data protocol).
        ok = hls_rewrite.rewrite_playlist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="data:;base64,AAAA"\n',
                                          BASE, relay, strict_prefix=RELAY)
        self.assertIn("data:;base64,AAAA", ok)

    def test_strict_verification_uses_ffmpegs_attribute_parser(self):
        self.assertEqual(hls_rewrite.ffmpeg_attributes('METHOD=AES-128, URI="a\\"b",IV=0x1 X=y'),
                         [("METHOD", "AES-128"), ("URI", 'a"b'), ("IV", "0x1"), ("X", "y")])
        # Whatever the rewrite produced, a URI FFmpeg would read outside the relay is refused.
        with self.assertRaises(hls_rewrite.UnsafeManifest):
            hls_rewrite.rewrite_playlist("#EXTM3U\n#EXTINF:1,\nseg.ts\n", BASE, lambda url: url,
                                         strict_prefix=RELAY)

    def test_mpd_rewrite(self):
        mpd = ('<MPD><BaseURL>https://cdn.other.net/a/</BaseURL><Period><AdaptationSet>'
               '<SegmentTemplate media="$Number$.m4s" initialization="//cdn.other.net/init.mp4?a=1&amp;b=2"/>'
               '<SegmentURL x:media="/abs/1.m4s"/></AdaptationSet></Period></MPD>')
        result = hls_rewrite.rewrite_mpd(mpd, "https://h.com/d/manifest.mpd", relay)
        self.assertIn("<BaseURL>http://127.0.0.1:9/r/s/https/cdn.other.net/a/</BaseURL>", result)
        self.assertIn('media="$Number$.m4s"', result)
        self.assertIn('initialization="http://127.0.0.1:9/r/s/https/cdn.other.net/init.mp4?a=1&amp;b=2"', result)
        self.assertIn('x:media="http://127.0.0.1:9/r/s/https/h.com/abs/1.m4s"', result)
        for bad in ('<!DOCTYPE x><MPD/>', "<MPD><BaseURL><!-- -->http://10.0.0.1/</BaseURL></MPD>",
                    '<MPD><S media="file:///x"/></MPD>', '<MPD><S media="a\\b"/></MPD>'):
            with self.subTest(bad=bad), self.assertRaises(hls_rewrite.UnsafeManifest):
                hls_rewrite.rewrite_mpd(bad, "https://h.com/d/manifest.mpd", relay)
        self.assertTrue(result.startswith('<?xml version="1.0" encoding="UTF-8"?>'))
        self.assertTrue(hls_rewrite.looks_like_mpd("application/dash+xml"))
        self.assertTrue(hls_rewrite.looks_like_mpd(None, "https://h.com/a.mpd?x"))
        self.assertTrue(hls_rewrite.looks_like_mpd("video/mp4", "https://h.com/a", b"<?xml?><MPD a='1'>"))
        self.assertFalse(hls_rewrite.looks_like_mpd("video/mp4", "https://h.com/a.m4s", b"\x00\x00"))


    def test_nul_line_breaks_match_ffmpeg(self):
        # FFmpeg's ff_get_line ends a line at NUL: this would be a hidden segment URI.
        text = "#EXTM3U\n#EXTINF:2.0,\x00http://10.0.0.5/seg0.ts\nseg1.ts\n"
        with self.assertRaises(hls_rewrite.UnsafeManifest):
            hls_rewrite.rewrite_playlist(text, BASE, relay, strict_prefix=RELAY)
        self.assertEqual(hls_rewrite.split_lines("a\r\nb\rc\x00d\ne\x0bf\n"), ["a", "b", "c", "d", "e\x0bf"])
        # Non-strict (browser) rewriting splits the same way, so the URI is still proxied.
        result = hls_rewrite.rewrite_playlist(text, BASE, proxy)
        self.assertIn("\n/p/http://10.0.0.5/seg0.ts\n", result)
        self.assertNotIn("\x00", result)

    def test_lines_ffmpeg_would_truncate_are_refused(self):
        long_uri = "seg.ts?" + "a" * 4100
        with self.assertRaises(hls_rewrite.UnsafeManifest):
            hls_rewrite.rewrite_playlist(f"#EXTM3U\n#EXTINF:1,\n{long_uri}\n", BASE, relay, strict_prefix=RELAY)

    def test_mpd_parser_sees_what_libxml2_sees(self):
        base = "https://h.com/d/manifest.mpd"
        # '>' inside a quoted attribute value does not end the BaseURL start tag.
        gt = '<MPD><Period><BaseURL serviceLocation="a>b">http://10.0.0.5/</BaseURL></Period></MPD>'
        # Real attributes behind fake ones hidden in other attributes' quoted values.
        quotes = ("<MPD><Period><SegmentTemplate x=' media=\"' media=\"http://10.0.0.5/s-$Number$.m4s\" "
                  "initialization=\"init.mp4\" y='\"'/></Period></MPD>")
        for text in (gt, quotes):
            with self.subTest(text=text[:40]):
                result = hls_rewrite.rewrite_mpd(text, base, relay, relay_prefix=RELAY)
                self.assertNotIn("http://10.0.0.5", result)
                self.assertIn(RELAY + "http/10.0.0.5/", result)
        # Namespaced and differently cased URL attributes/elements are rewritten too.
        namespaced = ('<mpd:MPD xmlns:mpd="urn:mpeg:dash:schema:mpd:2011" xmlns:xlink="http://www.w3.org/1999/xlink">'
                      '<mpd:baseurl>http://10.0.0.5/a/</mpd:baseurl><mpd:Period xlink:href="http://10.0.0.5/p.xml"/>'
                      '<SegmentURL Media="http://10.0.0.5/1.m4s" xml:base="http://10.0.0.5/"/></mpd:MPD>')
        result = hls_rewrite.rewrite_mpd(namespaced, base, relay, relay_prefix=RELAY)
        self.assertNotIn("http://10.0.0.5", result)
        # URNs are identifiers FFmpeg cannot open: kept as they are (common in real MPDs).
        urn = ('<?xml version="1.0" encoding="ISO-8859-1"?><MPD xmlns:xlink="http://www.w3.org/1999/xlink">'
               '<Period xlink:href="urn:mpeg:dash:resolve-to-zero:2013" xlink:actuate="onLoad"/></MPD>')
        self.assertIn('xlink:href="urn:mpeg:dash:resolve-to-zero:2013"',
                      hls_rewrite.rewrite_mpd(urn, base, relay, relay_prefix=RELAY))
        # Entities are decoded by the parser before the URL check.
        entity = '<MPD><S media="&#104;ttp://10.0.0.5/x"/></MPD>'
        self.assertIn(f'media="{RELAY}http/10.0.0.5/x"', hls_rewrite.rewrite_mpd(entity, base, relay, relay_prefix=RELAY))
        for bad in ('<?xml version="1.0" encoding="UTF-7"?><MPD>+ADw-BaseURL+AD4-http://10.0.0.5/+ADw-/BaseURL+AD4-</MPD>',
                    '<?xml version="1.0" encoding="UTF-16"?><MPD/>',
                    '<!DOCTYPE MPD [<!ENTITY u "http://10.0.0.5/">]><MPD><BaseURL>&u;</BaseURL></MPD>',
                    "<MPD><BaseURL>http://10.0.0.5/<x/></BaseURL></MPD>",
                    "<MPD><BaseURL>http://10.0.0.5/</BaseURL>",  # not well-formed
                    '<MPD><S media="data:text/plain,x"/></MPD>',
                    '<MPD><S media="seg&#10;.m4s"/></MPD>'):
            with self.subTest(bad=bad[:40]), self.assertRaises(hls_rewrite.UnsafeManifest):
                hls_rewrite.rewrite_mpd(bad, base, relay, relay_prefix=RELAY)
        # The output is verified: a to_relay that does not point at the relay is refused.
        with self.assertRaises(hls_rewrite.UnsafeManifest):
            hls_rewrite.rewrite_mpd("<MPD><BaseURL>http://10.0.0.5/</BaseURL></MPD>", base, lambda url: url,
                                    relay_prefix=RELAY)

    def test_embedded_mpd_detection_follows_ffmpegs_probe(self):
        from app.services.stream_relay import embeds_mpd
        self.assertTrue(embeds_mpd(b"<MPD a='1'>\x00", [0], False))
        self.assertTrue(embeds_mpd(b"\x00ID3....<mpd>", [0, 1], True))
        self.assertFalse(embeds_mpd(b"\x00<MPD>", [0], True))  # av_stristr stops at the NUL
        self.assertTrue(embeds_mpd(b"plain text <mP", [0], True))  # could continue in the next body
        self.assertFalse(embeds_mpd(b"plain text <mP", [0], False))  # body continues (scan limit)
        self.assertFalse(embeds_mpd(b"", [0], True))


class ManifestInfoTest(unittest.TestCase):
    def test_parse_attributes_handles_quoted_commas(self):
        self.assertEqual(hls_rewrite.parse_attributes('A=1,B="x,y",C=0x10'),
                         {"A": "1", "B": "x,y", "C": "0x10"})

    def test_detects_playlists_by_type_prefix_or_extension(self):
        self.assertTrue(hls_rewrite.looks_like_playlist("application/vnd.apple.mpegURL; charset=utf-8"))
        self.assertTrue(hls_rewrite.looks_like_playlist("application/octet-stream", head=b"#EXTM3U\n"))
        self.assertTrue(hls_rewrite.looks_like_playlist("text/plain", "https://h.com/a/b.m3u8?x"))
        self.assertFalse(hls_rewrite.looks_like_playlist("video/mp2t", "https://h.com/a.ts", b"\x47\x40"))
        self.assertFalse(hls_rewrite.looks_like_playlist("video/mp2t", "https://h.com/a.m3u8", b"\x47"))

    def test_master_parsing_and_variant_selection_by_height(self):
        text = "\n".join([
            "#EXTM3U",
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",NAME="x",URI="a1-alt.m3u8"',
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",NAME="y",DEFAULT=YES,URI="a1.m3u8"',
            '#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=426x240',
            "240.m3u8",
            '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,AUDIO="a1"',
            "720.m3u8",
            '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
            "1080.m3u8",
            '#EXT-X-STREAM-INF:BANDWIDTH=9000000,RESOLUTION=1920x1080,CODECS="hvc1.2.4.L123,mp4a.40.2"',
            "1080-hevc.m3u8",
        ])
        variants, audio = hls_rewrite.parse_master(text, "https://h.com/m/master.m3u8")
        self.assertEqual([v["height"] for v in variants], [240, 720, 1080, 1080])
        self.assertEqual(hls_rewrite.select_variant(variants, None)["uri"], "https://h.com/m/1080.m3u8")
        chosen = hls_rewrite.select_variant(variants, 720)
        self.assertEqual(chosen["uri"], "https://h.com/m/720.m3u8")
        self.assertEqual(hls_rewrite.select_audio(audio, chosen["audio"]), "https://h.com/m/a1.m3u8")
        self.assertIsNone(hls_rewrite.select_audio(audio, None))
        self.assertEqual(hls_rewrite.select_variant(variants, 144)["uri"], "https://h.com/m/240.m3u8")
        self.assertIsNone(hls_rewrite.select_variant([], 720))

    def test_media_playlist_live_and_vod_state(self):
        live = "#EXTM3U\n#EXTINF:2.0,\na.ts\n#EXTINF:2.0,\nb.ts\n"
        vod = live + "#EXT-X-ENDLIST\n"
        event_vod = "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:1.5,\na.ts\n"
        self.assertEqual(hls_rewrite.media_playlist_info(live), {"is_live": True, "duration": None})
        self.assertEqual(hls_rewrite.media_playlist_info(vod), {"is_live": False, "duration": 4.0})
        self.assertEqual(hls_rewrite.media_playlist_info(event_vod)["duration"], 1.5)

    def test_hls_drm_detection(self):
        hls_rewrite.check_hls_drm('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n')
        hls_rewrite.check_hls_drm('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k",KEYFORMAT="identity"\n')
        for line in ('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"',
                     '#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI="data:x",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"',
                     '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"'):
            with self.subTest(line=line), self.assertRaises(hls_rewrite.DrmProtected):
                hls_rewrite.check_hls_drm("#EXTM3U\n" + line + "\n")

    def test_mpd_info(self):
        static = '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT1M2.5S"><Period/></MPD>'
        self.assertEqual(hls_rewrite.mpd_info(static), {"is_live": False, "duration": 62.5})
        dynamic = '<MPD type="dynamic" availabilityStartTime="2026-01-01T00:00:00Z"><Period/></MPD>'
        self.assertEqual(hls_rewrite.mpd_info(dynamic), {"is_live": True, "duration": None})
        drm = ('<MPD type="static"><Period><AdaptationSet><ContentProtection '
               'schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/></AdaptationSet></Period></MPD>')
        with self.assertRaises(hls_rewrite.DrmProtected):
            hls_rewrite.mpd_info(drm)


if __name__ == "__main__":
    unittest.main()
