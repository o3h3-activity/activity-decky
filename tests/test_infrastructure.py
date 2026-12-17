"""Behavioral coverage for infrastructure."""

import json
import stat
import unittest
from contextlib import contextmanager
from email.message import Message
from http.client import BadStatusLine, HTTPException, IncompleteRead
from io import BytesIO
from typing import TYPE_CHECKING
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import HTTPHandler, HTTPSHandler
from urllib.response import addinfourl

from backend_support import BackendTestCase, decky

from activity_backend.infrastructure import http_client
from activity_backend.infrastructure.activity_transport import ActivityApiClient
from activity_backend.modules.achievements.adapters.http import RetroAchievementsHttpApi
from activity_backend.modules.authorization.adapters.device_endpoint import (
    ActivityDeviceAuthorizationEndpoint,
)
from activity_backend.modules.authorization.models import (
    DeviceStartSuccess,
    RetroAchievementsCredentials,
)
from activity_backend.shared import HttpJsonResponse

if TYPE_CHECKING:
    from collections.abc import Iterator
    from urllib.request import Request

_PROFILE_URL = "https://example.test/api/v1/me"
_BEARER = "pat_" + "a" * 64
_RA_CREDENTIALS = RetroAchievementsCredentials("stub-account", "stub-api-key")

_RA_PROGRESS_URL = (
    "https://retroachievements.org/API/API_GetGameInfoAndUserProgress.php"
    "?z=stub-account&y=stub-api-key&u=stub-account&g=42"
)

_RESPONSE_REASON = "private-reason-sentinel"

type _Reply = tuple[int, bytes, dict[str, str]]


@contextmanager
def _stub_http(*replies: _Reply | OSError | HTTPException) -> Iterator[list[Request]]:
    """Keep urllib's real request and redirect logic; replace socket dispatch."""
    sent: list[Request] = []
    fixtures = iter(replies)

    def dispatch(_handler: HTTPHandler | HTTPSHandler, request: Request) -> addinfourl:
        sent.append(request)

        reply = next(fixtures)

        if isinstance(reply, (OSError, HTTPException)):
            raise reply

        status, body, fields = reply
        headers = Message()

        for name, value in fields.items():
            headers[name] = value

        response = addinfourl(BytesIO(body), headers, request.full_url, status)
        response.msg = _RESPONSE_REASON

        return response

    with (
        patch("urllib.request.getproxies", return_value={}),
        patch.object(HTTPSHandler, "https_open", dispatch),
        patch.object(HTTPHandler, "http_open", dispatch),
    ):
        yield sent


class SettingsStoreTests(BackendTestCase):
    """Verify typed atomic settings persistence behavior."""

    def test_update_merges_removes_and_enforces_file_mode(self) -> None:
        """Persist merged settings with secure permissions."""
        settings = self.settings()

        settings.update({"a": 1, "b": "x"})

        settings.update({"a": None})

        self.assertIsNone(settings.get("a", int))

        self.assertEqual(settings.get("b", str), "x")

        self.assertIsNone(settings.get("b", bool))

        self.assertEqual(stat.S_IMODE(settings.path.stat().st_mode), 0o600)

    def test_update_replaces_invalid_json_root(self) -> None:
        """Discard a non-object JSON root before persisting a new setting."""
        settings = self.settings()

        settings.path.parent.mkdir(parents=True)

        settings.path.write_text("[1]", encoding="utf-8")

        self.assertIsNone(settings.get("missing", str))

        settings.update({"k": True})

        self.assertEqual(
            json.loads(settings.path.read_text(encoding="utf-8")), {"k": True}
        )


class HttpClientTests(unittest.TestCase):
    """Verify HTTP status responses retain defensive rate-limit metadata."""

    def test_http_error_status_exposes_only_valid_retry_after_seconds(self) -> None:
        """Preserve HTTP errors while defaulting absent or malformed retry metadata."""
        for retry_after, expected_seconds in (
            ("20", 20),
            ("0", 0),
            (None, 0),
            ("-1", 0),
            ("1.5", 0),
            ("later", 0),
            (
                str(http_client.MAX_RETRY_AFTER_SECONDS + 1),
                http_client.MAX_RETRY_AFTER_SECONDS,
            ),
            ("9" * 5000, 0),
        ):
            with self.subTest(retry_after=retry_after):
                headers = (
                    {"Retry-After": retry_after} if retry_after is not None else None
                )

                error = HTTPError(
                    "https://example.test",
                    429,
                    "Too Many Requests",
                    headers,
                    BytesIO(b'{"error":"rate_limited"}'),
                )

                with patch.object(http_client, "urlopen", side_effect=error):
                    result = http_client.request_json_status("https://example.test")

                self.assertTrue(error.fp.closed)

                self.assertEqual(
                    result,
                    HttpJsonResponse(429, {"error": "rate_limited"}, expected_seconds),
                )

    def test_http_error_log_explains_failure_without_query_secrets(self) -> None:
        """Log method, route, status, server request id, and body; never the query."""

        error = HTTPError(
            "https://example.test/api/v1/comments?y=secret-key",
            404,
            "Not Found",
            Message(),
            BytesIO(b'{"code":"NOT_FOUND","message":"route not found"}'),
        )

        error.headers["x-request-id"] = "req-123"

        with (
            patch.object(http_client, "urlopen", side_effect=error),
            self.assertLogs(decky.logger, level="WARNING") as logs,
        ):
            http_client.request_json_status(
                "https://example.test/api/v1/comments?y=secret-key", method="POST"
            )

        [line] = logs.output

        self.assertIn("POST example.test/api/v1/comments -> HTTP 404", line)

        self.assertIn("req-123", line)

        self.assertIn('"message":"route not found"', line)

        self.assertNotIn("secret-key", line)

    def test_bearer_redirects_cannot_change_https_origin(self) -> None:
        """Reject redirects before dispatching with a bearer header elsewhere."""
        for status in (301, 302, 303, 307, 308):
            for target in (
                "https://other.test/next",
                "https://example.test:444/next",
                "http://example.test/next",
                "http://example.test:443/next",
            ):
                with self.subTest(status=status, target=target):
                    self._assert_bearer_redirect_rejected(status, target)

    def test_unfollowed_bearer_redirects_are_not_json_responses(self) -> None:
        """Reject invalid locations, missing locations, and unsupported statuses."""
        for status, target in (
            (302, "https://example.test:invalid/next"),
            (302, "https://example.test:0/next"),
            (301, "https://[invalid/next"),
            (302, "https://stub-user@example.test/next"),
            (302, None),
            (300, "/next"),
        ):
            with self.subTest(status=status, target=target):
                self._assert_bearer_redirect_rejected(status, target)

    def _assert_bearer_redirect_rejected(self, status: int, target: str | None) -> None:
        headers = {"x-request-id": "redirect-123"}

        if target is not None:
            headers["Location"] = target

        with (
            _stub_http(
                (status, b'{"private-redirect-body":true}', headers),
                (200, b'{"ok":true}', {}),
            ) as sent,
            self.assertLogs(decky.logger, level="WARNING") as logs,
        ):
            result = http_client.request_json_status(_PROFILE_URL, bearer_token=_BEARER)

            self.assertEqual([request.full_url for request in sent], [_PROFILE_URL])
            self.assertIsNone(result)

        [line] = logs.output

        self.assertIn(f"GET example.test/api/v1/me -> HTTP {status}", line)
        self.assertIn("request id redirect-123", line)
        self.assertNotIn(_RESPONSE_REASON, line)
        self.assertNotIn("private-redirect-body", line)

        if target is not None:
            self.assertNotIn(target, line)

    def test_bearer_request_rejects_invalid_initial_origins(self) -> None:
        """Require a valid HTTPS host and port without URL userinfo."""
        for url, operation in (
            ("http://example.test/api?y=private-query", "GET example.test/api"),
            ("https:///api", "GET /api"),
            ("https://example.test:invalid/api", "GET example.test/api"),
            ("https://stub-user:stub-pass@example.test/api", "GET example.test/api"),
            ("https://[invalid/api", "GET"),
            ("https://fe80%3A%3A1/api", "GET fe80%3A%3A1/api"),
            ("https://example%2Etest/api", "GET example%2Etest/api"),
        ):
            with (
                self.subTest(url=url),
                _stub_http((200, b"{}", {})) as sent,
                self.assertLogs(decky.logger, level="ERROR") as logs,
            ):
                self.assertIsNone(
                    http_client.request_json_status(url, bearer_token=_BEARER)
                )

                self.assertEqual(sent, [])

                self.assertEqual(
                    [record.getMessage() for record in logs.records],
                    [f"{operation} failed (HTTP -; request id -)"],
                )

    def test_malformed_bearer_token_is_not_dispatched_or_logged(self) -> None:
        """Reject values outside the bearer syntax without exposing them."""
        for token in ("", f"{_BEARER} ", f"{_BEARER}\n", f"{_BEARER}€"):
            with (
                self.subTest(),
                _stub_http((200, b"{}", {})) as sent,
                self.assertLogs(decky.logger, level="DEBUG") as logs,
            ):
                self.assertIsNone(
                    http_client.request_json_status(_PROFILE_URL, bearer_token=token)
                )

                self.assertEqual(sent, [])
                self.assertNotIn(_BEARER, "\n".join(logs.output))

    def test_bearer_transport_failure_does_not_log_exception_details(self) -> None:
        """Keep transport and protocol exception details out of formatted logs."""
        url = f"{_PROFILE_URL}?y=private-query#private-fragment"
        detail = f"Failure involving {_BEARER} and {url}"

        for error in (OSError(detail), BadStatusLine(detail)):
            with (
                self.subTest(error_type=type(error).__name__),
                _stub_http(error),
                self.assertLogs(decky.logger, level="DEBUG") as logs,
            ):
                self.assertIsNone(
                    http_client.request_json_status(url, bearer_token=_BEARER)
                )

            self.assertEqual(
                [record.getMessage() for record in logs.records],
                ["GET example.test/api/v1/me failed (HTTP -; request id -)"],
            )

            logged = "\n".join(logs.output)

            for secret in (_BEARER, "private-query", "private-fragment"):
                self.assertNotIn(secret, logged)

    def test_protected_logs_omit_invalid_request_ids(self) -> None:
        """Keep request IDs bounded and single-line on both diagnostic paths."""
        for status in (200, 403):
            for request_id in ("", "req-123\r\n continued", "a" * 1024):
                with (
                    self.subTest(status=status, request_id_length=len(request_id)),
                    _stub_http((status, b"invalid JSON", {"x-request-id": request_id})),
                    self.assertLogs(decky.logger, level="DEBUG") as logs,
                ):
                    http_client.request_json_status(_PROFILE_URL, bearer_token=_BEARER)

                [line] = logs.output

                self.assertIn("request id -)", line)
                self.assertEqual(line.splitlines(), [line])

    def test_bearer_redirects_follow_the_same_https_origin(self) -> None:
        """Preserve the bearer header on redirects within an equivalent origin."""
        for target, destination in (
            ("/next", "https://example.test/next"),
            ("https://EXAMPLE.test:443/next", "https://EXAMPLE.test:443/next"),
        ):
            with (
                self.subTest(target=target),
                _stub_http(
                    (302, b"", {"Location": target}),
                    (200, b'{"ok":true}', {}),
                ) as sent,
            ):
                result = http_client.request_json(_PROFILE_URL, bearer_token=_BEARER)

                self.assertEqual(result, {"ok": True})

                self.assertEqual(
                    [
                        (request.full_url, request.get_header("Authorization"))
                        for request in sent
                    ],
                    [
                        (_PROFILE_URL, f"Bearer {_BEARER}"),
                        (destination, f"Bearer {_BEARER}"),
                    ],
                )

    def test_bearer_redirects_normalize_ipv6_without_changing_scope(self) -> None:
        """Follow equivalent IPv6 spellings but not a different scope."""
        initial = "https://[fe80:0:0:0:0:0:0:1%25zone]/api/v1/me"
        same_origin = "https://[fe80::1%25zone]/next"
        different_scope = "https://[fe80::1%25ZONE]/next"

        with (
            _stub_http(
                (302, b"", {"Location": same_origin}),
                (302, b"", {"Location": different_scope}),
                (200, b'{"ok":true}', {}),
            ) as sent,
            self.assertLogs(decky.logger, level="WARNING"),
        ):
            result = http_client.request_json(initial, bearer_token=_BEARER)

        self.assertIsNone(result)

        self.assertEqual(
            [
                (request.full_url, request.get_header("Authorization"))
                for request in sent
            ],
            [(initial, f"Bearer {_BEARER}"), (same_origin, f"Bearer {_BEARER}")],
        )

    def test_bearer_redirect_chain_stops_before_leaving_initial_origin(self) -> None:
        """Allow an initial same-origin hop but reject the next off-origin hop."""
        with (
            _stub_http(
                (302, b"", {"Location": "/next"}),
                (308, b'{"ok":true}', {"Location": "https://other.test/next"}),
                (200, b'{"ok":true}', {}),
            ) as sent,
            self.assertLogs(decky.logger, level="WARNING") as logs,
        ):
            result = http_client.request_json_status(_PROFILE_URL, bearer_token=_BEARER)

            self.assertEqual(
                [request.full_url for request in sent],
                [_PROFILE_URL, "https://example.test/next"],
            )

            self.assertIsNone(result)

        self.assertIn("GET example.test/api/v1/me -> HTTP 308", logs.output[0])

    def test_bearer_redirect_loop_is_not_a_success(self) -> None:
        """Let urllib stop a same-origin loop without surfacing its JSON body."""
        loop = (302, b'{"ok":true}', {"Location": _PROFILE_URL})

        with (
            _stub_http(*([loop] * 5)) as sent,
            self.assertLogs(decky.logger, level="WARNING"),
        ):
            self.assertIsNone(
                http_client.request_json(_PROFILE_URL, bearer_token=_BEARER)
            )

        self.assertGreater(len(sent), 1)

    def test_bearer_http_error_preserves_json_and_retry_after(self) -> None:
        """Keep an ordinary protected rate-limit response available to callers."""
        with (
            _stub_http((429, b'{"error":"rate_limited"}', {"Retry-After": "20"})),
            self.assertLogs(decky.logger, level="WARNING"),
        ):
            result = http_client.request_json_status(_PROFILE_URL, bearer_token=_BEARER)

        self.assertEqual(result, HttpJsonResponse(429, {"error": "rate_limited"}, 20))

    def test_incomplete_http_error_body_preserves_retry_metadata(self) -> None:
        """Keep the rate-limit response even if the error body is cut short."""
        headers = Message()
        headers["Retry-After"] = "20"
        headers["x-request-id"] = "req-123"
        error = HTTPError(_PROFILE_URL, 429, _RESPONSE_REASON, headers, BytesIO())

        with (
            patch.object(error, "read", side_effect=IncompleteRead(b"partial", 10)),
            _stub_http(error),
            self.assertLogs(decky.logger, level="DEBUG") as logs,
        ):
            result = http_client.request_json_status(_PROFILE_URL, bearer_token=_BEARER)

        self.assertEqual(result, HttpJsonResponse(429, None, 20))

        [line] = logs.output

        self.assertIn("HTTP 429 (request id req-123)", line)
        self.assertNotIn(_RESPONSE_REASON, line)
        self.assertNotIn("IncompleteRead", line)

    def test_public_game_lookup_can_follow_a_cross_origin_redirect(self) -> None:
        """Keep urllib's redirect behavior for public requests."""
        target = "https://other.test/gameid"

        with _stub_http(
            (302, b"", {"Location": target}),
            (200, b'{"Success":true,"GameID":42}', {}),
        ) as sent:
            result = RetroAchievementsHttpApi().lookup_game_id("a" * 32)

        self.assertEqual(result, 42)

        self.assertEqual(
            [request.full_url for request in sent],
            ["https://retroachievements.org/dorequest.php", target],
        )


class CredentialHttpTests(unittest.IsolatedAsyncioTestCase):
    """Exercise credentialed requests through the production adapters."""

    async def test_device_grant_requests_reject_cross_origin_redirects(self) -> None:
        """Report a blocked grant redirect as unreachable, not a grant outcome."""

        endpoint = ActivityDeviceAuthorizationEndpoint(
            ActivityApiClient("https://example.test/api")
        )

        for path, request in (
            ("/api/v1/auth/device", endpoint.start),
            ("/api/v1/auth/device/token", lambda: endpoint.poll("stub-device-code")),
        ):
            for status, target in ((302, "https://other.test/next"), (307, "/next")):
                with self.subTest(path=path, status=status):
                    with (
                        _stub_http(
                            (
                                status,
                                b'{"status":"pending"}',
                                {"Location": target, "x-request-id": "grant-123"},
                            ),
                            (200, b'{"status":"pending"}', {}),
                        ) as sent,
                        self.assertLogs(decky.logger, level="WARNING") as logs,
                    ):
                        result = await request()

                        self.assertEqual(
                            [item.full_url for item in sent],
                            [f"https://example.test{path}"],
                        )

                        self.assertEqual(result.kind, "unreachable")

                    self.assertIn(
                        f"POST example.test{path} -> HTTP {status}", logs.output[0]
                    )

                    self.assertIn("request id grant-123", logs.output[0])

    def test_progress_rejects_and_does_not_log_cross_origin_redirect(self) -> None:
        """Never dispatch a credentialed progress query to a different origin."""
        target = "https://other.test/next?y=stub-redirect-key"

        with (
            _stub_http(
                (
                    302,
                    b'{"private-redirect-body":true}',
                    {"Location": target, "x-request-id": "progress-123"},
                ),
                (200, b'{"ok":true}', {}),
            ) as sent,
            self.assertLogs(decky.logger, level="WARNING") as logs,
        ):
            result = RetroAchievementsHttpApi().get_progress(_RA_CREDENTIALS, 42)

            self.assertEqual([item.full_url for item in sent], [_RA_PROGRESS_URL])
            self.assertIsNone(result)

        [line] = logs.output

        self.assertIn("request id progress-123", line)

        for text in (
            target,
            "other.test",
            "stub-redirect-key",
            "stub-api-key",
            "?",
            "private-redirect-body",
            _RESPONSE_REASON,
        ):
            self.assertNotIn(text, line)

    async def test_credential_response_logs_contain_only_metadata(self) -> None:
        """Keep credential request values, body and reason out of HTTP logs."""

        endpoint = ActivityDeviceAuthorizationEndpoint(
            ActivityApiClient("https://example.test/api")
        )

        achievements = RetroAchievementsHttpApi()

        async def get_progress() -> object:
            return achievements.get_progress(_RA_CREDENTIALS, 42)

        for operation, request in (
            ("POST example.test/api/v1/auth/device", endpoint.start),
            (
                "POST example.test/api/v1/auth/device/token",
                lambda: endpoint.poll("stub-device-code"),
            ),
            (
                "GET example.test/api/v1/me/retroachievements/credentials",
                lambda: endpoint.sync_retro_achievements_credentials(_BEARER),
            ),
            (
                "GET retroachievements.org/API/API_GetGameInfoAndUserProgress.php",
                get_progress,
            ),
        ):
            for status, level, body in (
                (200, "ERROR", b'{"detail":"malformed-body-sentinel"'),
                (403, "WARNING", b'{"error":"http-error-body-sentinel"}'),
            ):
                headers = {"Set-Cookie": "stub-response-cookie"}

                if status != 403 or request is not get_progress:
                    headers["x-request-id"] = f"credential-{status}"

                with self.subTest(operation=operation, status=status):
                    with (
                        _stub_http((status, body, headers)),
                        self.assertLogs(decky.logger, level="DEBUG") as logs,
                    ):
                        await request()

                    records = [
                        (entry.levelname, entry.getMessage()) for entry in logs.records
                    ]

                    logged = "\n".join(logs.output)

                    for secret in (
                        "malformed-body-sentinel",
                        "http-error-body-sentinel",
                        _RESPONSE_REASON,
                        _BEARER,
                        _RA_CREDENTIALS.api_key,
                        _RA_CREDENTIALS.username,
                        "stub-device-code",
                        "stub-response-cookie",
                        "?",
                    ):
                        self.assertNotIn(secret, logged)

                    request_id = headers.get("x-request-id", "-")
                    fields = (operation, f"HTTP {status}", f"request id {request_id}")

                    self.assertTrue(
                        any(
                            severity == level and all(field in line for field in fields)
                            for severity, line in records
                        ),
                        logged,
                    )

    async def test_successful_device_grant_keeps_codes(self) -> None:
        """Suppress diagnostics, not the credentials returned to the sign-in UI."""

        endpoint = ActivityDeviceAuthorizationEndpoint(
            ActivityApiClient("https://example.test/api")
        )

        grant = (
            b'{"deviceCode":"stub-device-code","userCode":"BCDF-GHJK",'
            b'"verificationUri":"https://example.test/device",'
            b'"verificationUriComplete":"https://example.test/device?code=BCDF-GHJK",'
            b'"expiresIn":600,"interval":5}'
        )

        with (
            _stub_http((201, grant, {})),
            self.assertNoLogs(decky.logger, level="DEBUG"),
        ):
            result = await endpoint.start()

        self.assertIsInstance(result, DeviceStartSuccess)
        self.assertEqual(result.grant.device_code, "stub-device-code")
        self.assertEqual(result.grant.user_code, "BCDF-GHJK")
