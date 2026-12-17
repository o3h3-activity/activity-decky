"""Blocking JSON-over-HTTP helper shared by backend integrations."""

import json
import re
import ssl
from http.client import HTTPException
from ipaddress import IPv6Address
from typing import TYPE_CHECKING, cast, final
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import (
    HTTPRedirectHandler,
    HTTPSHandler,
    Request,
    build_opener,
    urlopen,
)

import decky
from activity_backend.shared import HttpJsonResponse

if TYPE_CHECKING:
    from email.message import Message
    from http.client import HTTPMessage, HTTPResponse
    from typing import IO
    from urllib.parse import SplitResult

REQUEST_TIMEOUT_SECONDS = 10
MAX_RETRY_AFTER_SECONDS = 24 * 60 * 60
MAX_LOGGED_BODY_CHARACTERS = 1000
USER_AGENT = f"ActivityDecky/{decky.DECKY_PLUGIN_VERSION} (Linux)"
SYSTEM_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt"
_MAX_REQUEST_ID_LENGTH = 128
# RFC 6750 b64token grammar.
_BEARER_TOKEN = re.compile(r"[A-Za-z0-9._~+/-]+=*")
_PROTECTED_TRANSPORT_FAILURE = "%s failed (HTTP -; request id -)"


def _default_ssl_context() -> ssl.SSLContext:
    """Build a verifying TLS context from the host CA bundle.

    Decky's bundled Python lacks a usable CA store.
    """
    try:
        return ssl.create_default_context(cafile=SYSTEM_CA_BUNDLE)
    except OSError as error:
        decky.logger.warning(
            "System CA bundle %s unavailable (%s); using Python defaults",
            SYSTEM_CA_BUNDLE,
            error,
        )

        return ssl.create_default_context()


DEFAULT_SSL_CONTEXT = _default_ssl_context()


def _https_origin(parts: SplitResult) -> tuple[str, int] | None:
    """Return the normalized host and effective port of a valid HTTPS origin.

    urllib percent-decodes the authority before splitting host and port, so an
    escaped unbracketed host could compare equal yet connect elsewhere.
    """
    host = parts.hostname

    if parts.scheme != "https" or not host or parts.username is not None:
        return None

    try:
        port = parts.port

        if parts.netloc.startswith("["):
            host = str(IPv6Address(host))
        elif "%" in host:
            return None
    except ValueError:
        return None

    return host, 443 if port is None else port


@final
class _SameOriginHTTPSRedirectHandler(HTTPRedirectHandler):
    """Follow only redirects back to the protected request's starting origin."""

    def __init__(self, origin: tuple[str, int]) -> None:
        self._origin: tuple[str, int] = origin

    def redirect_request(
        self,
        req: Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: HTTPMessage,
        newurl: str,
    ) -> Request | None:
        """Veto off-origin hops before urllib copies headers and opens the URL."""
        if _https_origin(urlsplit(newurl)) != self._origin:
            return None

        return super().redirect_request(req, fp, code, msg, headers, newurl)

    def http_error_302(
        self, req: Request, fp: IO[bytes], code: int, msg: str, headers: HTTPMessage
    ) -> HTTPResponse | None:
        """Keep the redirect status and headers when urllib rejects a malformed URL."""
        try:
            return cast(
                "HTTPResponse | None",
                super().http_error_302(req, fp, code, msg, headers),
            )
        except ValueError:
            raise HTTPError(
                req.full_url, code, "Invalid HTTPS redirect", headers, fp
            ) from None

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


def _open_request(request: Request, *, origin: tuple[str, int] | None) -> HTTPResponse:
    """Keep the default opener for public traffic and isolate protected redirects."""
    if origin is None:
        return cast(
            "HTTPResponse",
            urlopen(  # noqa: S310 -- configured endpoints, verified TLS context
                request, timeout=REQUEST_TIMEOUT_SECONDS, context=DEFAULT_SSL_CONTEXT
            ),
        )

    opener = build_opener(
        HTTPSHandler(context=DEFAULT_SSL_CONTEXT),
        _SameOriginHTTPSRedirectHandler(origin),
    )

    return cast("HTTPResponse", opener.open(request, timeout=REQUEST_TIMEOUT_SECONDS))


def _retry_after_seconds(headers: Message | None) -> int:
    """Return a bounded non-negative Retry-After delay, or the defensive default."""
    value = headers.get("Retry-After") if headers is not None else None

    if not isinstance(value, str):
        return 0

    value = value.strip()

    if not value.isascii() or not value.isdecimal():
        return 0

    try:
        return min(int(value), MAX_RETRY_AFTER_SECONDS)
    except ValueError:
        return 0


def _decode_json(raw: bytes) -> object:
    """Decode a JSON response body, returning None for empty or invalid data."""
    if not raw:
        return None

    try:
        return cast("object", json.loads(raw.decode("utf-8")))
    except ValueError:
        return None


def _request_id(headers: Message | None) -> str:
    """Return a bounded, printable request id or a placeholder."""
    value = headers.get("x-request-id") if headers is not None else None

    if (
        isinstance(value, str)
        and 0 < len(value) <= _MAX_REQUEST_ID_LENGTH
        and value.isascii()
        and value.isprintable()
    ):
        return value

    return "-"


def _body_excerpt(raw: bytes) -> str:
    """Bound public response body diagnostics."""
    text = raw.decode("utf-8", errors="replace").strip()

    if not text:
        return "<empty body>"

    if len(text) > MAX_LOGGED_BODY_CHARACTERS:
        return f"{text[:MAX_LOGGED_BODY_CHARACTERS]}… ({len(text)} chars)"

    return text


def _success_response(
    response: HTTPResponse, operation: str, *, protected: bool
) -> HttpJsonResponse:
    """Decode the body, logging invalid JSON without exposing protected data."""
    raw = response.read()
    payload = _decode_json(raw)

    if raw and payload is None:
        if protected:
            decky.logger.error(
                "Invalid JSON from %s (HTTP %s; request id %s)",
                operation,
                response.status,
                _request_id(response.headers),
            )
        else:
            decky.logger.error(
                "Invalid JSON from %s (HTTP %s): %s",
                operation,
                response.status,
                _body_excerpt(raw),
            )

    return HttpJsonResponse(
        response.status, payload, _retry_after_seconds(response.headers)
    )


def _error_response(
    error: HTTPError, operation: str, *, protected: bool
) -> HttpJsonResponse | None:
    """Retain ordinary HTTP failures, but never surface a refused protected redirect."""
    if protected:
        decky.logger.warning(
            "%s -> HTTP %s (request id %s)",
            operation,
            error.code,
            _request_id(error.headers),
        )

        if 300 <= error.code < 400:
            return None

    try:
        raw = error.read()
    except OSError, HTTPException:
        raw = b""

    if not protected:
        decky.logger.warning(
            "%s -> HTTP %s %s (request id %s): %s",
            operation,
            error.code,
            error.reason,
            _request_id(error.headers),
            _body_excerpt(raw),
        )

    return HttpJsonResponse(
        error.code, _decode_json(raw), _retry_after_seconds(error.headers)
    )


def request_json_status(
    url: str,
    *,
    method: str = "GET",
    body: object = None,
    form: dict[str, str] | None = None,
    bearer_token: str | None = None,
    sensitive: bool = False,
) -> HttpJsonResponse | None:
    """Return JSON and HTTP metadata; pin protected requests to their HTTPS origin."""
    protected = sensitive or bearer_token is not None

    try:
        parts = urlsplit(url)
    except ValueError:
        if not protected:
            raise

        decky.logger.error(_PROTECTED_TRANSPORT_FAILURE, method)

        return None

    host = parts.hostname if protected else parts.netloc
    operation = f"{method} {host or ''}{parts.path}"
    origin = _https_origin(parts) if protected else None

    if (protected and origin is None) or (
        bearer_token is not None and _BEARER_TOKEN.fullmatch(bearer_token) is None
    ):
        decky.logger.error(_PROTECTED_TRANSPORT_FAILURE, operation)

        return None

    headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
    data: bytes | None = None

    if form is not None:
        data = urlencode(form).encode("utf-8")
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    elif body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"

    if bearer_token is not None:
        headers["Authorization"] = f"Bearer {bearer_token}"

    try:
        # Protected origins are validated above; public callers use configured URLs.
        request = Request(url, data=data, headers=headers, method=method)  # noqa: S310

        with _open_request(request, origin=origin) as response:
            return _success_response(response, operation, protected=protected)
    except HTTPError as error:
        with error:
            return _error_response(error, operation, protected=protected)
    except (OSError, HTTPException) as error:
        if protected:
            decky.logger.error(_PROTECTED_TRANSPORT_FAILURE, operation)
        else:
            decky.logger.error("%s failed: %r", operation, error)

        return None


def request_json(
    url: str,
    *,
    method: str = "GET",
    body: object = None,
    form: dict[str, str] | None = None,
    bearer_token: str | None = None,
    sensitive: bool = False,
) -> object:
    """Perform a blocking HTTP request and decode its JSON response; None on failure."""

    result = request_json_status(
        url,
        method=method,
        body=body,
        form=form,
        bearer_token=bearer_token,
        sensitive=sensitive,
    )

    if result is None or result.status >= 400:
        return None

    return result.body
