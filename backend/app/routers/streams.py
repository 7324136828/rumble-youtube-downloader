"""Live/stream session API: create, watch (fMP4), HLS proxy, and record."""
import inspect

import anyio
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import Response, StreamingResponse
from starlette.concurrency import run_in_threadpool

from ..schemas.streams import StreamCreateRequest
from ..services import hls_rewrite, stream_net, streams

router = APIRouter(prefix="/api/streams", tags=["streams"])

FIRST_BYTE_TIMEOUT = 90
MAX_PLAYLIST_BYTES = 8 * 1024 * 1024
_FORWARDED_HEADERS = ("content-type", "content-length", "content-range", "accept-ranges")


class ClosingStreamingResponse(StreamingResponse):
    """StreamingResponse that always runs ``on_close`` however the response ends.

    Client disconnects surface as cancellation or a failed ``send``; neither
    reliably closes the body iterator immediately, so cleanup lives here.
    """

    def __init__(self, content, *, on_close, **kwargs):
        super().__init__(content, **kwargs)
        self._on_close = on_close

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            with anyio.CancelScope(shield=True):
                result = self._on_close()
                if inspect.isawaitable(result):
                    await result


def _http_error(exc: streams.StreamError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=str(exc))


@router.get("")
def list_streams():
    return streams.list_sessions()


@router.post("", status_code=201)
def create_stream(body: StreamCreateRequest):
    try:
        return streams.create_session(body)
    except streams.StreamError as exc:
        raise _http_error(exc) from None


@router.get("/{session_id}")
def get_stream(session_id: str):
    try:
        return streams.get_session(session_id).payload()
    except streams.StreamError as exc:
        raise _http_error(exc) from None


@router.delete("/{session_id}")
def delete_stream(session_id: str):
    try:
        return streams.delete_session(session_id)
    except streams.StreamError as exc:
        raise _http_error(exc) from None


@router.post("/{session_id}/record")
def start_stream_recording(session_id: str):
    try:
        return streams.start_recording(session_id)
    except streams.StreamError as exc:
        raise _http_error(exc) from None


@router.post("/{session_id}/record/stop")
def stop_stream_recording(session_id: str):
    try:
        return streams.stop_recording(session_id)
    except streams.StreamError as exc:
        raise _http_error(exc) from None


@router.get("/{session_id}/live.mp4")
async def live_mp4(session_id: str, request: Request,
                   start: float | None = Query(None, ge=0, le=7 * 86400)):
    for attempt in range(2):
        try:
            viewer = await run_in_threadpool(streams.open_viewer, session_id, start)
        except streams.StreamError as exc:
            raise _http_error(exc) from None
        try:
            with anyio.fail_after(FIRST_BYTE_TIMEOUT):
                first = await anyio.to_thread.run_sync(viewer.read, streams.CHUNK_SIZE,
                                                       abandon_on_cancel=True)
        except TimeoutError:
            viewer.close()
            raise HTTPException(status_code=504,
                                detail=f"The stream did not start within {FIRST_BYTE_TIMEOUT} seconds.") from None
        except BaseException:
            viewer.close()
            raise
        if first:
            break
        message = await anyio.to_thread.run_sync(viewer.collect_errors)
        viewer.close()
        if attempt == 0 and streams.retry_without_aac_fix(viewer):
            continue
        raise HTTPException(status_code=502, detail=message)
    return ClosingStreamingResponse(
        streams.iter_viewer(viewer, request, first), on_close=viewer.close,
        media_type="video/mp4",
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


async def _check(url: str) -> None:
    await run_in_threadpool(stream_net.check_url, url, "stream URL")


async def _proxy(session: streams.StreamSession, url: str, range_header: str | None,
                 force_playlist: bool = False):
    client = stream_net.async_client()
    extra = {"Range": range_header} if range_header and not force_playlist else None
    try:
        response, final_url = await stream_net.open_upstream(client, url, session.headers_for, _check, extra)
    except stream_net.UnsafeUrl as exc:
        await client.aclose()
        raise HTTPException(status_code=403, detail=str(exc)) from None
    except stream_net.UpstreamUnavailable as exc:
        await client.aclose()
        raise HTTPException(status_code=502, detail=str(exc)) from None
    except BaseException:
        await client.aclose()
        raise

    async def close() -> None:
        await response.aclose()
        await client.aclose()

    try:
        status = response.status_code
        if status >= 400 and status != 416:
            raise HTTPException(status_code=502 if status >= 500 else status,
                                detail=f"The stream server answered HTTP {status}.")
        iterator = response.aiter_raw()
        first = b""
        async for chunk in iterator:
            if chunk:
                first = chunk
                break
        content_type = response.headers.get("content-type")
        if force_playlist or hls_rewrite.looks_like_playlist(content_type, final_url, first[:64]):
            body = bytearray(first)
            async for chunk in iterator:
                body.extend(chunk)
                if len(body) > MAX_PLAYLIST_BYTES:
                    raise HTTPException(status_code=502, detail="The stream playlist is too large.")
            await close()
            text = bytes(body).decode("utf-8", "replace")
            if not text.lstrip("﻿").lstrip().startswith("#EXTM3U"):
                raise HTTPException(status_code=502, detail="The stream server did not return an HLS playlist.")
            rewritten = hls_rewrite.rewrite_playlist(text, final_url, session.proxy_path)
            return Response(content=rewritten, media_type="application/vnd.apple.mpegurl",
                            headers={"Cache-Control": "no-store"})
        headers = {name: response.headers[name] for name in _FORWARDED_HEADERS if name in response.headers}

        async def body_iterator():
            if first:
                yield first
            async for chunk in iterator:
                yield chunk

        return ClosingStreamingResponse(body_iterator(), on_close=close, status_code=status, headers=headers)
    except BaseException:
        await close()
        raise


@router.get("/{session_id}/index.m3u8")
async def hls_index(session_id: str):
    try:
        session = await run_in_threadpool(streams.refresh_if_stale, session_id)
    except streams.StreamError as exc:
        raise _http_error(exc) from None
    if session.kind != "hls" or not session.hls_url:
        raise HTTPException(status_code=404, detail="This stream has no HLS playlist.")
    return await _proxy(session, session.hls_url, None, force_playlist=True)


@router.get("/{session_id}/proxy/{token}")
async def hls_proxy(session_id: str, token: str, request: Request):
    try:
        session = streams.get_session(session_id)
    except streams.StreamError as exc:
        raise _http_error(exc) from None
    url = session.url_for_token(token)
    if url is None:
        raise HTTPException(status_code=404, detail="Unknown stream resource.")
    return await _proxy(session, url, request.headers.get("range"))
