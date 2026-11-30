"""SSRF guard and guarded HTTP fetching for stream sessions."""
import ipaddress
import os
import socket
import threading
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout
from typing import Callable
from urllib.parse import urljoin, urlsplit

import httpx

from ..connectors.base import http_url_host
from .custom_website_search import _public_ip
from .manual_video_urls import public_host

DNS_TIMEOUT = 5
MAX_REDIRECTS = 5
CONNECT_TIMEOUT = 10
READ_TIMEOUT = 30
_DNS_POOL = ThreadPoolExecutor(max_workers=4, thread_name_prefix="stream-dns")
# Tests replace this with httpx.MockTransport; None uses the real network.
TRANSPORT = None


class UnsafeUrl(ValueError):
    """The URL is not http(s) or points at a non-public network address."""


class UpstreamUnavailable(RuntimeError):
    """The upstream server could not be reached or answered with an error."""


def allow_private_hosts() -> bool:
    return os.environ.get("STREAMS_ALLOW_PRIVATE_HOSTS", "").strip().lower() in ("1", "true", "yes", "on")


def _resolve(host: str, port: int) -> list[str]:
    future = _DNS_POOL.submit(socket.getaddrinfo, host, port, 0, socket.SOCK_STREAM)
    try:
        answers = future.result(timeout=DNS_TIMEOUT)
    except FutureTimeout as exc:
        future.cancel()
        raise UnsafeUrl(f"The host {host} could not be resolved in time.") from exc
    except OSError as exc:
        raise UnsafeUrl(f"The host {host} could not be resolved.") from exc
    return [answer[4][0] for answer in answers]


def address_allowed(address: str) -> bool:
    """True when ``address`` (an IP string) is a public unicast address."""
    try:
        return _public_ip(address.split("%", 1)[0]) is not None
    except ValueError:
        return False


def _blocked(what: str) -> UnsafeUrl:
    return UnsafeUrl(f"The {what} points to a local or private network address, which is "
                     "blocked. Set STREAMS_ALLOW_PRIVATE_HOSTS=1 to allow LAN sources.")


def vet_host(host: str, port: int, what: str = "URL") -> list[str] | None:
    """Resolve ``host`` and return its addresses when every one of them is public.

    Returns None when no pinning is needed (``STREAMS_ALLOW_PRIVATE_HOSTS=1``)
    and ``[ip]`` for an IP literal. Raises :class:`UnsafeUrl` otherwise.
    """
    if allow_private_hosts():
        return None
    try:
        host = public_host(host.strip("[]"))
    except (ValueError, UnicodeError):
        raise _blocked(what) from None
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None:
        if not address_allowed(str(literal)):
            raise _blocked(what)
        return [str(literal)]
    addresses = _resolve(host, port)
    if not addresses:
        raise UnsafeUrl(f"The host {host} could not be resolved.")
    if not all(address_allowed(address) for address in addresses):
        raise _blocked(what)
    return addresses


def _default_port(scheme: str) -> int:
    return 443 if scheme.lower() == "https" else 80


def check_url(url: str, what: str = "URL") -> str:
    """Return the URL if it is http(s) and every resolved address is public.

    With ``STREAMS_ALLOW_PRIVATE_HOSTS=1`` only the scheme/shape is checked (LAN
    cameras, local tests). Raises :class:`UnsafeUrl` otherwise. This is the early,
    user-facing check; the connection itself is pinned to vetted addresses by
    :class:`PinnedTransport`, so DNS rebinding between check and use cannot
    reach a private address.
    """
    if not isinstance(url, str) or not url or len(url) > 8000 or any(
            ord(char) < 33 or ord(char) == 127 for char in url):
        raise UnsafeUrl(f"The {what} must be an http(s) URL.")
    host = http_url_host(url)
    if host is None:
        raise UnsafeUrl(f"The {what} must be an http(s) URL without credentials.")
    parsed = urlsplit(url)
    vet_host(host, parsed.port or _default_port(parsed.scheme), what)
    return url


def _pinned_request(request: httpx.Request, addresses: list[str] | None) -> httpx.Request:
    """Point ``request`` at a vetted IP while keeping Host and TLS SNI/verification."""
    if not addresses:
        return request
    host = request.url.host
    address = addresses[0]
    if address == host:
        return request
    extensions = dict(request.extensions)
    if request.url.scheme == "https":
        extensions["sni_hostname"] = host
    headers = request.headers.copy()
    if "host" not in headers:
        headers["Host"] = request.url.netloc.decode("ascii")
    return httpx.Request(request.method, request.url.copy_with(host=address), headers=headers,
                         stream=request.stream, extensions=extensions)


class PinnedTransport(httpx.BaseTransport):
    """Connects only to addresses that passed the SSRF check, resolved once per request.

    Every request (so every redirect hop) resolves the host once, rejects it
    unless all addresses are public, then connects to the vetted IP with the
    original Host header and TLS server name. A second DNS answer can therefore
    never redirect the connection to a private address (DNS rebinding).

    The request URL is rewritten to the IP, and httpcore pools connections by
    (scheme, IP, port) only. Each original host name therefore gets its own
    inner transport (connection pool), so a TLS connection verified for one
    name is never reused for another name on the same IP. ``inner`` (tests)
    is used as given; ``factory`` builds the per-host transports.
    """

    def __init__(self, inner: httpx.BaseTransport | None = None, *,
                 factory: Callable[[], httpx.BaseTransport] | None = None):
        self.inner = inner
        self._factory = factory or (lambda: httpx.HTTPTransport(trust_env=False))
        self._per_host: dict[str, httpx.BaseTransport] = {}
        self._lock = threading.Lock()

    def transport_for(self, host: str) -> httpx.BaseTransport:
        if self.inner is not None:
            return self.inner
        with self._lock:
            transport = self._per_host.get(host)
            if transport is None:
                transport = self._per_host[host] = self._factory()
            return transport

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        port = request.url.port or _default_port(request.url.scheme)
        addresses = vet_host(request.url.host, port, "stream URL")
        transport = self.transport_for(request.url.host.lower())
        return transport.handle_request(_pinned_request(request, addresses))

    def close(self) -> None:
        with self._lock:
            transports = list(self._per_host.values())
            self._per_host.clear()
        for transport in transports + ([self.inner] if self.inner is not None else []):
            transport.close()


class AsyncPinnedTransport(httpx.AsyncBaseTransport):
    """Async twin of :class:`PinnedTransport` (one connection pool per host name)."""

    def __init__(self, inner: httpx.AsyncBaseTransport | None = None, *,
                 factory: Callable[[], httpx.AsyncBaseTransport] | None = None):
        self.inner = inner
        self._factory = factory or (lambda: httpx.AsyncHTTPTransport(trust_env=False))
        self._per_host: dict[str, httpx.AsyncBaseTransport] = {}

    def transport_for(self, host: str) -> httpx.AsyncBaseTransport:
        if self.inner is not None:
            return self.inner
        transport = self._per_host.get(host)  # one event loop: no lock needed
        if transport is None:
            transport = self._per_host[host] = self._factory()
        return transport

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        import anyio
        port = request.url.port or _default_port(request.url.scheme)
        addresses = await anyio.to_thread.run_sync(vet_host, request.url.host, port, "stream URL")
        transport = self.transport_for(request.url.host.lower())
        return await transport.handle_async_request(_pinned_request(request, addresses))

    async def aclose(self) -> None:
        transports = list(self._per_host.values())
        self._per_host.clear()
        for transport in transports + ([self.inner] if self.inner is not None else []):
            await transport.aclose()


def _timeout() -> httpx.Timeout:
    return httpx.Timeout(READ_TIMEOUT, connect=CONNECT_TIMEOUT)


def sync_client() -> httpx.Client:
    transport = TRANSPORT if TRANSPORT is not None else PinnedTransport()
    return httpx.Client(transport=transport, timeout=_timeout(), trust_env=False,
                        follow_redirects=False)


def async_client() -> httpx.AsyncClient:
    transport = TRANSPORT if TRANSPORT is not None else AsyncPinnedTransport()
    return httpx.AsyncClient(transport=transport, timeout=_timeout(), trust_env=False,
                             follow_redirects=False)


def _redirect_target(response: httpx.Response, url: str) -> str | None:
    if response.status_code in (301, 302, 303, 307, 308):
        location = response.headers.get("location")
        if location:
            return urljoin(url, location.strip())
    return None


def _headers(headers, url: str) -> dict:
    """``headers`` may be a dict or a callable choosing headers per target URL."""
    return dict(headers(url) if callable(headers) else (headers or {}))


def fetch_text(url: str, headers, limit: int = 8 * 1024 * 1024) -> tuple[str, str, str]:
    """GET a small text document (manifest) through the guard, following safe redirects.

    Every hop is re-checked by :func:`check_url`. Pass ``headers`` as a callable
    so credentials are chosen per hop (a redirect to another host must not
    receive them). Returns (text, final url, content type).
    """
    with sync_client() as client:
        for _ in range(MAX_REDIRECTS + 1):
            check_url(url, "stream URL")
            try:
                with client.stream("GET", url, headers={**_headers(headers, url),
                                                       "Accept-Encoding": "identity"}) as response:
                    target = _redirect_target(response, url)
                    if target:
                        url = target
                        continue
                    if response.status_code >= 400:
                        raise UpstreamUnavailable(
                            f"The stream server answered HTTP {response.status_code}.")
                    body = bytearray()
                    for chunk in response.iter_bytes():
                        body.extend(chunk)
                        if len(body) > limit:
                            raise UpstreamUnavailable("The stream manifest is too large.")
                    return (bytes(body).decode(response.encoding or "utf-8", errors="replace"),
                            url, response.headers.get("content-type", ""))
            except httpx.HTTPError as exc:
                raise UpstreamUnavailable(f"The stream server could not be reached ({type(exc).__name__}).") from exc
    raise UpstreamUnavailable("The stream server redirected too many times.")


def open_upstream_sync(client: httpx.Client, url: str, headers,
                       extra: dict | None = None) -> tuple[httpx.Response, str]:
    """Blocking twin of :func:`open_upstream`; every redirect hop is re-checked."""
    for _ in range(MAX_REDIRECTS + 1):
        check_url(url, "stream URL")
        request = client.build_request("GET", url, headers={**_headers(headers, url), **(extra or {}),
                                                            "Accept-Encoding": "identity"})
        try:
            response = client.send(request, stream=True)
        except httpx.HTTPError as exc:
            raise UpstreamUnavailable(f"The stream server could not be reached ({type(exc).__name__}).") from exc
        target = _redirect_target(response, url)
        if target:
            response.close()
            url = target
            continue
        return response, url
    raise UpstreamUnavailable("The stream server redirected too many times.")


async def open_upstream(client: httpx.AsyncClient, url: str, headers, check,
                        extra: dict | None = None) -> tuple[httpx.Response, str]:
    """Open a streaming GET through the guard; ``check`` is an async URL validator.

    Returns (open response, final url). The caller must close the response.
    """
    for _ in range(MAX_REDIRECTS + 1):
        await check(url)
        request = client.build_request("GET", url, headers={**_headers(headers, url), **(extra or {}),
                                                            "Accept-Encoding": "identity"})
        try:
            response = await client.send(request, stream=True)
        except httpx.HTTPError as exc:
            raise UpstreamUnavailable(f"The stream server could not be reached ({type(exc).__name__}).") from exc
        target = _redirect_target(response, url)
        if target:
            await response.aclose()
            url = target
            continue
        return response, url
    raise UpstreamUnavailable("The stream server redirected too many times.")
