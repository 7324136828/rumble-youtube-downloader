"""Pydantic schemas for live/stream sessions."""
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .media import Quality

StreamKind = Literal["auto", "page", "hls", "dash", "progressive"]

# Request header names a client may forward to the upstream media server.
ALLOWED_STREAM_HEADERS = {
    "referer": "Referer",
    "origin": "Origin",
    "user-agent": "User-Agent",
    "cookie": "Cookie",
    "authorization": "Authorization",
}
MAX_HEADER_VALUE = 8192


def filter_stream_headers(headers: dict | None) -> dict[str, str]:
    """Keep only allowlisted header names (case-insensitive); reject unsafe values.

    Unknown names are silently dropped. Values must be strings of at most 8192
    characters without CR, LF or NUL (header injection into ffmpeg/httpx).
    """
    result: dict[str, str] = {}
    for name, value in (headers or {}).items():
        canonical = ALLOWED_STREAM_HEADERS.get(str(name).strip().lower())
        if canonical is None:
            continue
        if not isinstance(value, str):
            raise ValueError(f"Header {canonical} must be a string.")
        if any(char in value for char in "\r\n\0"):
            raise ValueError(f"Header {canonical} must not contain line breaks.")
        if len(value) > MAX_HEADER_VALUE:
            raise ValueError(f"Header {canonical} is longer than {MAX_HEADER_VALUE} characters.")
        value = value.strip()
        if value:
            result[canonical] = value
    return result


class StreamCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str = Field(..., min_length=1, max_length=4000)
    page_url: str | None = Field(None, max_length=4000)
    title: str | None = Field(None, max_length=500)
    thumbnail_url: str | None = Field(None, max_length=4000)
    kind: StreamKind = "auto"
    headers: dict[str, object] | None = None
    is_live: bool | None = None
    quality: Quality = "best"
    record: bool = False
    source: Literal["extension", "app"] = "app"

    @field_validator("headers")
    @classmethod
    def _filter_headers(cls, value):
        return filter_stream_headers(value)
