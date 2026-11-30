"""Pure HLS/DASH manifest helpers: URI rewriting, variant selection, live and DRM detection."""
import re
from typing import Callable
from urllib.parse import urljoin, urlsplit

_ATTRIBUTE_RE = re.compile(r'([A-Z0-9-]+)=("[^"]*"|[^,]*)')
# Only the attribute literally named URI (not SERVER-URI etc.), quoted or not, after
# ':', ',' or whitespace -- the places FFmpeg's attribute parser starts a key.
_URI_ATTRIBUTE_RE = re.compile(r'(?<=[:,\s])URI=(?:"([^"]*)"|([^",\s]*))')
_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
_SPACE = " \t\n\v\f\r"
_EXTINF_RE = re.compile(r"#EXTINF:\s*([0-9.]+)")
_RESOLUTION_RE = re.compile(r"^(\d+)x(\d+)$")
_ISO_DURATION_RE = re.compile(
    r"^P(?:(?P<days>[0-9.]+)D)?(?:T(?:(?P<hours>[0-9.]+)H)?(?:(?P<minutes>[0-9.]+)M)?"
    r"(?:(?P<seconds>[0-9.]+)S)?)?$")

PLAYLIST_CONTENT_TYPES = ("application/vnd.apple.mpegurl", "application/x-mpegurl",
                          "audio/mpegurl", "audio/x-mpegurl")
# Key methods/formats ffmpeg can decrypt without a DRM licence server.
_CLEAR_KEY_METHODS = {"NONE", "AES-128", "SAMPLE-AES"}
_CLEAR_KEY_FORMATS = {"", "identity"}


class DrmProtected(ValueError):
    """The manifest uses a DRM system (Widevine, FairPlay, PlayReady, ...)."""


class UnsafeManifest(ValueError):
    """A manifest would make FFmpeg fetch something outside the relay (strict mode)."""


def parse_attributes(text: str) -> dict:
    """Parse an HLS attribute list (``A=1,B="x,y"``) into a dict of strings."""
    return {key: value[1:-1] if value.startswith('"') and value.endswith('"') and len(value) >= 2
            else value for key, value in _ATTRIBUTE_RE.findall(text)}


def looks_like_playlist(content_type: str | None, url: str | None = None,
                        head: bytes | str | None = None) -> bool:
    """Detect an HLS playlist by content type, path extension, or its #EXTM3U prefix."""
    kind = (content_type or "").split(";")[0].strip().lower()
    if kind in PLAYLIST_CONTENT_TYPES:
        return True
    if head is not None:
        prefix = head.lstrip(b"\xef\xbb\xbf" if isinstance(head, bytes) else "﻿")
        prefix = prefix.lstrip()
        if (prefix.startswith(b"#EXTM3U") if isinstance(prefix, bytes)
                else prefix.startswith("#EXTM3U")):
            return True
    if url and urlsplit(url).path.lower().endswith((".m3u8", ".m3u")):
        return kind in ("", "text/plain", "application/octet-stream", "binary/octet-stream")
    return False


def is_master_playlist(text: str) -> bool:
    return "#EXT-X-STREAM-INF" in text


def ffmpeg_attributes(text: str) -> list[tuple[str, str]]:
    """Parse an attribute list exactly like FFmpeg's ``ff_parse_key_value``.

    Used to verify strict rewrites: whatever FFmpeg would read as ``URI`` must
    point at the relay.
    """
    pairs, i, n = [], 0, len(text)
    while True:
        while i < n and (text[i] in _SPACE or text[i] == ","):
            i += 1
        if i >= n:
            break
        eq = text.find("=", i)
        if eq < 0:
            break
        key, i, value = text[i:eq], eq + 1, []
        if i < n and text[i] == '"':
            i += 1
            while i < n and text[i] != '"':
                if text[i] == "\\":
                    if i + 1 >= n:
                        break
                    value.append(text[i + 1])
                    i += 2
                else:
                    value.append(text[i])
                    i += 1
            if i < n and text[i] == '"':
                i += 1
        else:
            while i < n and not (text[i] in _SPACE or text[i] == ","):
                value.append(text[i])
                i += 1
        pairs.append((key, "".join(value)))
    return pairs


_LINE_BREAK_RE = re.compile(r"\r\n|[\r\n\0]")
# FFmpeg's HLS demuxer reads lines into a MAX_URL_SIZE (4096) buffer, keeping 4095 bytes.
FFMPEG_MAX_LINE = 4095


def split_lines(text: str) -> list[str]:
    """Split like FFmpeg's ``ff_get_line``: a line ends at LF, CR, CRLF or NUL.

    ``str.splitlines`` differs both ways (it ignores NUL but splits on VT, FF,
    U+2028, ...); since the rewritten playlist is re-joined with LF only, the
    one difference that matters is NUL, where FFmpeg starts a new line.
    """
    lines = _LINE_BREAK_RE.split(text)
    if lines and lines[-1] == "":
        lines.pop()
    return lines


def rewrite_playlist(text: str, base_url: str, to_proxy: Callable[[str], str],
                     strict_prefix: str | None = None) -> str:
    """Route every URI in an HLS playlist through ``to_proxy(absolute_url)``.

    Handles media segment / variant URI lines and ``URI=`` attributes of
    EXT-X-KEY, EXT-X-MAP, EXT-X-MEDIA, EXT-X-I-FRAME-STREAM-INF, EXT-X-SESSION-KEY,
    EXT-X-PART, EXT-X-PRELOAD-HINT, EXT-X-RENDITION-REPORT, ... Relative URIs
    are resolved against ``base_url`` first. Non-http(s) URIs (data:, skd:) are
    left untouched; they are never fetched by the server.

    ``strict_prefix`` (the FFmpeg relay mode) refuses non-http(s) URIs other
    than ``data:`` and then verifies, with FFmpeg's own attribute parser, that
    every URI FFmpeg would open starts with that prefix. Raises
    :class:`UnsafeManifest` otherwise.
    """
    strict = strict_prefix is not None

    def convert(uri: str) -> str:
        uri = uri.strip()
        if not uri or uri.lower().startswith("data:"):
            return uri
        absolute = urljoin(base_url, uri)
        parts = urlsplit(absolute)
        if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
            if strict:
                raise UnsafeManifest("The playlist references a URI ClipFeed cannot relay.")
            return uri
        return to_proxy(absolute)

    def attribute(match: re.Match) -> str:
        value = match.group(1) if match.group(1) is not None else match.group(2)
        converted = convert(value)
        if converted == value.strip() and not strict:
            return match.group(0)
        return f'URI="{converted}"'

    if strict and "\0" in text:
        # FFmpeg ends a line at NUL; no real playlist contains one.
        raise UnsafeManifest("The playlist contains NUL bytes.")
    output = []
    for line in split_lines(text.lstrip("﻿")):
        stripped = line.strip()
        if not stripped:
            output.append("")
        elif stripped.startswith("#"):
            if stripped.startswith("#EXT") and "URI=" in stripped:
                stripped = _URI_ATTRIBUTE_RE.sub(attribute, stripped)
            output.append(stripped)
        else:
            output.append(convert(stripped))
    if strict:
        for line in output:
            if len(line.encode("utf-8")) >= FFMPEG_MAX_LINE:
                # FFmpeg silently truncates longer lines, which could cut a relay URL short.
                raise UnsafeManifest("The playlist has a line longer than FFmpeg can read.")
            if line.startswith("#"):
                values = [value for key, value in ffmpeg_attributes(line.partition(":")[2]) if key == "URI"]
            else:
                values = [line] if line else []
            for value in values:
                if not (value.startswith(strict_prefix) or value.lower().startswith("data:")):
                    raise UnsafeManifest("The playlist references a URI ClipFeed cannot relay.")
    return "\n".join(output) + "\n"


# FFmpeg's dashdec reads URLs from BaseURL text and these attributes (by local
# name: libxml2's xmlGetProp ignores namespaces). Matched case-insensitively,
# a superset of what FFmpeg reads.
_MPD_URL_ELEMENTS = {"baseurl", "location"}
_MPD_URL_ATTRIBUTES = {"media", "initialization", "sourceurl", "index", "href", "base"}
# The relay decodes as UTF-8 and re-serializes as UTF-8, so only ASCII-compatible
# declarations are accepted (UTF-7/16/32 are refused outright).
_MPD_ENCODINGS = {"utf-8", "utf8", "us-ascii", "ascii", "iso-8859-1", "latin1", "latin-1",
                  "windows-1252", "cp1252"}
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")
# URNs (e.g. xlink:href="urn:mpeg:dash:resolve-to-zero:2013") are identifiers, not
# fetchable URLs: FFmpeg's protocol whitelist has no "urn" protocol.
_URN_RE = re.compile(r"^urn:", re.I)


def _local_name(name: str) -> str:
    return name.rsplit(":", 1)[-1].lower()


def _parse_mpd(text: str):
    """Parse an MPD with expat, refusing DTDs, entities and non-UTF-8 declarations.

    The rewritten manifest is re-serialized from this tree, so FFmpeg's libxml2
    only ever parses bytes ClipFeed produced (no encoding or quoting tricks can
    make it see markup this parser did not).
    """
    import pyexpat
    from xml.dom import expatbuilder

    def refuse(*_args):
        raise UnsafeManifest("The DASH manifest declares a DTD or entities, which ClipFeed does not relay.")

    def declaration(_version, encoding, _standalone):
        if encoding and encoding.strip().lower() not in _MPD_ENCODINGS:
            raise UnsafeManifest("The DASH manifest declares a character encoding ClipFeed does not relay.")

    check = pyexpat.ParserCreate()
    check.XmlDeclHandler = declaration
    check.StartDoctypeDeclHandler = refuse
    check.EntityDeclHandler = refuse
    check.UnparsedEntityDeclHandler = refuse
    check.ExternalEntityRefHandler = refuse
    check.SkippedEntityHandler = refuse
    try:
        check.Parse(text, True)
        # Non-namespace parsing keeps qualified names exactly as written.
        return expatbuilder.parseString(text, namespaces=False)
    except (pyexpat.ExpatError, ValueError) as exc:
        if isinstance(exc, UnsafeManifest):
            raise
        raise UnsafeManifest("The DASH manifest is not well-formed XML.") from None


def _mpd_url_values(document):
    """Yield (setter, value) for every URL-bearing node FFmpeg could read."""
    for node in document.getElementsByTagName("*"):
        if _local_name(node.tagName) in _MPD_URL_ELEMENTS:
            children = list(node.childNodes)
            if any(child.nodeType not in (child.TEXT_NODE, child.CDATA_SECTION_NODE) for child in children):
                raise UnsafeManifest("The DASH manifest uses markup inside a URL element.")

            def set_text(value, node=node, children=children):
                for child in children:
                    node.removeChild(child)
                node.appendChild(node.ownerDocument.createTextNode(value))
            yield set_text, "".join(child.data for child in children)
        for name, value in list(node.attributes.items()):
            if _local_name(name) in _MPD_URL_ATTRIBUTES and not name.lower().startswith("xmlns"):
                yield (lambda new, node=node, name=name: node.setAttribute(name, new)), value


def rewrite_mpd(text: str, base_url: str, to_relay: Callable[[str], str],
                relay_prefix: str | None = None) -> str:
    """Make a DASH MPD safe for FFmpeg behind the relay (always strict).

    The MPD is parsed with a real XML parser; absolute, protocol-relative and
    absolute-path URLs in BaseURL/Location text and media/initialization/
    sourceURL/index/href/base attributes are rewritten through ``to_relay``.
    Relative ones stay relative: the relay serves the MPD under a path that
    mirrors the upstream one, so FFmpeg resolves them back to the relay. DTDs,
    entities, non-UTF-8 encodings and markup inside BaseURL are refused. The
    tree is serialized again as UTF-8 and re-parsed to verify that every URL
    FFmpeg could read is one ``to_relay`` produced (and starts with
    ``relay_prefix`` when given) or a scheme-less relative path.
    """
    produced: set[str] = set()

    def convert(value: str) -> str:
        stripped = value.strip()
        if "\\" in value or _CONTROL_RE.search(stripped):
            raise UnsafeManifest("The DASH manifest references a URL ClipFeed cannot relay.")
        if _URN_RE.match(stripped) or not (_SCHEME_RE.match(stripped) or stripped.startswith("/")):
            return value
        absolute = urljoin(base_url, stripped)
        parts = urlsplit(absolute)
        if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
            raise UnsafeManifest("The DASH manifest references a URL ClipFeed cannot relay.")
        relayed = to_relay(absolute)
        produced.add(relayed)
        return relayed

    document = _parse_mpd(text.lstrip("﻿"))
    try:
        for setter, value in list(_mpd_url_values(document)):
            converted = convert(value)
            if converted != value:
                setter(converted)
        output = '<?xml version="1.0" encoding="UTF-8"?>\n' + document.documentElement.toxml() + "\n"
    finally:
        document.unlink()

    check = _parse_mpd(output)
    try:
        for _setter, value in _mpd_url_values(check):
            stripped = value.strip()
            if stripped in produced and (relay_prefix is None or stripped.startswith(relay_prefix)):
                continue
            relative = not (_SCHEME_RE.match(stripped) or stripped.startswith(("/", "\\")))
            if (relative or _URN_RE.match(stripped)) and not _CONTROL_RE.search(stripped):
                continue
            raise UnsafeManifest("The DASH manifest references a URL ClipFeed cannot relay.")
    finally:
        check.unlink()
    return output


def looks_like_mpd(content_type: str | None, url: str | None = None, head: bytes | None = None) -> bool:
    kind = (content_type or "").split(";")[0].strip().lower()
    if kind == "application/dash+xml":
        return True
    if url and urlsplit(url).path.lower().endswith(".mpd"):
        return True
    return bool(head) and re.search(rb"<(?:[\w.-]+:)?MPD\b", head[:4096]) is not None


def check_hls_drm(text: str) -> None:
    for line in text.splitlines():
        line = line.strip()
        if line.startswith(("#EXT-X-KEY:", "#EXT-X-SESSION-KEY:")):
            attributes = parse_attributes(line.split(":", 1)[1])
            method = attributes.get("METHOD", "NONE").upper()
            key_format = attributes.get("KEYFORMAT", "").strip().lower()
            if method not in _CLEAR_KEY_METHODS or key_format not in _CLEAR_KEY_FORMATS:
                raise DrmProtected("This stream is protected by DRM (encrypted with a licence "
                                   "system) and cannot be played or recorded by ClipFeed.")


def parse_master(text: str, base_url: str) -> tuple[list[dict], list[dict]]:
    """Return (variants, audio renditions) with absolute URIs."""
    variants, audio = [], []
    pending = None
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        if line.startswith("#EXT-X-STREAM-INF:"):
            attributes = parse_attributes(line.split(":", 1)[1])
            match = _RESOLUTION_RE.match(attributes.get("RESOLUTION", ""))
            try:
                bandwidth = int(attributes.get("BANDWIDTH") or attributes.get("AVERAGE-BANDWIDTH") or 0)
            except ValueError:
                bandwidth = 0
            pending = {"bandwidth": bandwidth,
                       "height": int(match.group(2)) if match else None,
                       "codecs": attributes.get("CODECS", ""),
                       "audio": attributes.get("AUDIO")}
        elif line.startswith("#EXT-X-MEDIA:"):
            attributes = parse_attributes(line.split(":", 1)[1])
            if attributes.get("TYPE", "").upper() == "AUDIO" and attributes.get("URI"):
                audio.append({"group": attributes.get("GROUP-ID"),
                              "uri": urljoin(base_url, attributes["URI"]),
                              "default": attributes.get("DEFAULT", "").upper() == "YES"})
        elif not line.startswith("#") and pending is not None:
            pending["uri"] = urljoin(base_url, line)
            variants.append(pending)
            pending = None
    return variants, audio


def select_variant(variants: list[dict], max_height: int | None) -> dict | None:
    """Pick the best variant at or below ``max_height`` (or the smallest one)."""
    if not variants:
        return None

    def codec_rank(variant):
        # Prefer H.264/AAC, which the fragmented-MP4 browser path plays everywhere.
        codecs = variant.get("codecs") or ""
        return 1 if (not codecs or "avc1" in codecs) else 0

    eligible = [v for v in variants
                if max_height is None or v["height"] is None or v["height"] <= max_height]
    if eligible:
        return max(eligible, key=lambda v: (codec_rank(v), v["height"] or 0, v["bandwidth"]))
    return min(variants, key=lambda v: (v["height"] or 0, -v["bandwidth"]))


def select_audio(audio: list[dict], group: str | None) -> str | None:
    if not group:
        return None
    candidates = [item for item in audio if item["group"] == group]
    if not candidates:
        return None
    return next((item for item in candidates if item["default"]), candidates[0])["uri"]


def media_playlist_info(text: str) -> dict:
    """Live/VOD state and total duration of an HLS media playlist."""
    ended = "#EXT-X-ENDLIST" in text
    vod = bool(re.search(r"#EXT-X-PLAYLIST-TYPE:\s*VOD", text))
    duration = sum(float(value) for value in _EXTINF_RE.findall(text)) if ended or vod else None
    return {"is_live": not (ended or vod), "duration": duration}


def _iso_duration(value: str | None) -> float | None:
    match = _ISO_DURATION_RE.match((value or "").strip())
    if not match or not any(match.groupdict().values()):
        return None
    parts = {key: float(number) if number else 0.0 for key, number in match.groupdict().items()}
    return parts["days"] * 86400 + parts["hours"] * 3600 + parts["minutes"] * 60 + parts["seconds"]


def mpd_info(text: str) -> dict:
    """Live state, duration and DRM presence of a DASH MPD (no XML entity expansion)."""
    head = text[:200000]
    if re.search(r"<(?:[A-Za-z0-9_]+:)?ContentProtection\b", head):
        raise DrmProtected("This stream is protected by DRM (encrypted with a licence "
                           "system) and cannot be played or recorded by ClipFeed.")
    match = re.search(r"<(?:[A-Za-z0-9_]+:)?MPD\b[^>]*>", head, re.S)
    root = match.group(0) if match else ""
    live = bool(re.search(r'\btype\s*=\s*["\']dynamic["\']', root))
    duration_match = re.search(r'\bmediaPresentationDuration\s*=\s*["\']([^"\']+)["\']', root)
    return {"is_live": live,
            "duration": None if live else _iso_duration(duration_match.group(1) if duration_match else None)}
