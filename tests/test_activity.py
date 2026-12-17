"""Behavioral coverage for activity."""

import asyncio
import threading
import unittest
from unittest.mock import call, patch

from backend_support import BackendTestCase, activity_main

from activity_backend.infrastructure import activity_transport as activity_api
from activity_backend.modules.authorization.adapters import token_store
from activity_backend.shared import HttpJsonResponse

_COMMENT_RELEASE_IDS = (
    "11111111-1234-4abc-8def-0123456789ab",
    "0f1e2d3c-1234-4abc-8def-0123456789ab",
    "a0b1c2d3-1234-4abc-8def-0123456789ab",
)

_STEAM_ID = "76561198000000000"
_OTHER_STEAM_ID = "76561198000000001"
_FUTURE_EXPIRY = "2999-10-27T00:00:00+00:00"
_PROFILE_URL = "https://activity.o3h3.com/api/v1/me"


class ActivityProxyTests(BackendTestCase, unittest.IsolatedAsyncioTestCase):
    """Verify production comments and comment-mutation RPCs."""

    def setUp(self) -> None:
        """Build the real plugin with an isolated saved session."""
        super().setUp()

        self.token = "saved-token"

        self.settings().update(
            {
                token_store.ACCESS_TOKEN_SETTING: self.token,
                token_store.ACCESS_TOKEN_EXPIRES_AT_SETTING: _FUTURE_EXPIRY,
            }
        )

        self.plugin = activity_main.Plugin()
        self.authorization = self.plugin.backend.authorization
        self.proxy = self.plugin.backend.activity

    @staticmethod
    def _response(status: int, body: object) -> HttpJsonResponse:
        """Build a status response matching the shared HTTP boundary."""
        return HttpJsonResponse(status, body, 0)

    async def test_get_activity_requests_feed_for_release_version(self) -> None:
        """Request achievements and Steam BBCode comments for the release version."""
        game_id = "a0b1c2d3-1234-4abc-8def-0123456789ab"
        release_id = "b0b1c2d3-1234-4abc-8def-0123456789ab"
        revision_id = "c0b1c2d3-1234-4abc-8def-0123456789ab"

        with patch.object(
            activity_api,
            "request_json_status",
            return_value=self._response(200, {"achievements": [], "comments": []}),
        ) as request:
            result = await self.proxy.get_activity(game_id, release_id, revision_id)

        self.assertEqual(
            result, {"ok": True, "data": {"achievements": [], "comments": []}}
        )

        request.assert_called_once_with(
            "https://activity.o3h3.com/api/v1/activity?gameId=a0b1c2d3-1234-4abc-8def-0123456789ab&releaseId=b0b1c2d3-1234-4abc-8def-0123456789ab&releaseVersionId=c0b1c2d3-1234-4abc-8def-0123456789ab&bodyFormat=steam-bbcode",
            method="GET",
            body=None,
            bearer_token=self.token,
            sensitive=False,
        )

    async def test_get_activity_rejects_invalid_ids(self) -> None:
        """Reject each invalid production comments identity without HTTP."""

        valid_ids = (
            "a0b1c2d3-1234-4abc-8def-0123456789ab",
            "b0b1c2d3-1234-4abc-8def-0123456789ab",
            "c0b1c2d3-1234-4abc-8def-0123456789ab",
        )

        with patch.object(activity_api, "request_json_status") as request:
            for arguments in (
                ("not-a-uuid", valid_ids[1], valid_ids[2]),
                (valid_ids[0], "not-a-uuid", valid_ids[2]),
                (valid_ids[0], valid_ids[1], "not-a-uuid"),
            ):
                self.assertEqual(
                    await self.proxy.get_activity(*arguments),
                    {"ok": False, "error": "invalidRequest", "status": 0},
                )

        request.assert_not_called()

    async def test_get_friends_gameplay_requests_nested_release_version(
        self,
    ) -> None:
        """Request friends' gameplay at the game release version route."""
        game_id = "11111111-1234-4abc-8def-0123456789ab"
        release_id = "22222222-1234-4abc-8def-0123456789ab"
        revision_id = "a0b1c2d3-1234-4abc-8def-0123456789ab"

        body = [
            {
                "hasPlayed": True,
                "user": {
                    "userId": "friend",
                    "steamId": "76561198000000000",
                    "nickname": "Friend",
                    "avatarUrl": None,
                },
                "minutesPlayedLastTwoWeeks": 10,
                "minutesPlayedTotal": 20,
            }
        ]

        with patch.object(
            activity_api,
            "request_json_status",
            return_value=self._response(200, body),
        ) as request:
            result = await self.proxy.get_friends_gameplay(
                game_id, release_id, revision_id
            )

        self.assertEqual(result, {"ok": True, "data": body})

        request.assert_called_once_with(
            f"https://activity.o3h3.com/api/v1/games/{game_id}/releases/{release_id}/versions/{revision_id}/friends",
            method="GET",
            body=None,
            bearer_token=self.token,
            sensitive=False,
        )

    async def test_get_friends_gameplay_rejects_invalid_route_ids_without_http(
        self,
    ) -> None:
        """Every identifier in the friends route must be a UUID."""
        valid_id = "0f1e2d3c-1234-4abc-8def-0123456789ab"
        failure = {"ok": False, "error": "invalidRequest", "status": 0}

        with patch.object(activity_api, "request_json_status") as request:
            for invalid_id in (None, "", "not-a-uuid"):
                for index in range(3):
                    identifiers: list[object] = [valid_id, valid_id, valid_id]
                    identifiers[index] = invalid_id

                    with self.subTest(index=index, value=invalid_id):
                        self.assertEqual(
                            await self.proxy.get_friends_gameplay(*identifiers),
                            failure,
                        )

        request.assert_not_called()

    async def test_post_comment_sends_steam_bbcode_body(self) -> None:
        """Verify the linked account, then send only comment content."""
        game_id, release_id, revision_id = _COMMENT_RELEASE_IDS

        with patch.object(
            activity_api,
            "request_json_status",
            side_effect=[
                self._response(
                    200, {"nickname": "Player", "avatarUrl": None, "steamId": _STEAM_ID}
                ),
                self._response(201, {"id": "comment"}),
            ],
        ) as request:
            result = await self.plugin.post_comment(
                game_id, release_id, revision_id, " hello ", _STEAM_ID
            )

        self.assertEqual(result, {"ok": True, "data": {"id": "comment"}})

        self.assertEqual(
            request.call_args_list,
            [
                call(
                    _PROFILE_URL,
                    method="GET",
                    body=None,
                    bearer_token=self.token,
                    sensitive=False,
                ),
                call(
                    f"https://activity.o3h3.com/api/v1/games/{game_id}/releases/{release_id}/versions/{revision_id}/comments",
                    method="POST",
                    body={"body": " hello ", "bodyFormat": "steam-bbcode"},
                    bearer_token=self.token,
                    sensitive=False,
                ),
            ],
        )

    async def test_post_comment_rejects_unverified_accounts(self) -> None:
        """An unavailable or invalid linked account never authorizes a POST."""
        profile = {"nickname": "Player", "avatarUrl": None}

        for response in (
            None,
            self._response(404, None),
            self._response(200, []),
            self._response(200, profile),
            self._response(200, {**profile, "steamId": None}),
            self._response(200, {**profile, "steamId": ""}),
            self._response(200, {**profile, "steamId": "not-a-steam-id"}),
            self._response(200, {**profile, "steamId": f"0{_STEAM_ID}"}),
            self._response(200, {**profile, "steamId": f"{_STEAM_ID} "}),
        ):
            with (
                self.subTest(response=response),
                patch.object(
                    activity_api, "request_json_status", return_value=response
                ) as request,
            ):
                self.assertEqual(
                    await self.plugin.post_comment(
                        *_COMMENT_RELEASE_IDS, "hi", _STEAM_ID
                    ),
                    {"ok": False, "error": "invalidResponse", "status": 0},
                )

                request.assert_called_once_with(
                    _PROFILE_URL,
                    method="GET",
                    body=None,
                    bearer_token=self.token,
                    sensitive=False,
                )

    async def test_post_comment_stops_when_profile_lookup_rejects_token(self) -> None:
        """A profile 401 clears the rejected session without attempting the POST."""
        with patch.object(
            activity_api, "request_json_status", return_value=self._response(401, None)
        ) as request:
            result = await self.plugin.post_comment(
                *_COMMENT_RELEASE_IDS, "hi", _STEAM_ID
            )

        self.assertEqual(result, {"ok": False, "error": "notSignedIn", "status": 0})

        request.assert_called_once_with(
            _PROFILE_URL,
            method="GET",
            body=None,
            bearer_token=self.token,
            sensitive=False,
        )

        self.assertIsNone(self.authorization.access_token())

    async def test_post_comment_rejects_a_different_linked_account(self) -> None:
        """A valid profile linked to another Steam account cannot post."""
        with patch.object(
            activity_api,
            "request_json_status",
            return_value=self._response(
                200,
                {"nickname": "Player", "avatarUrl": None, "steamId": _OTHER_STEAM_ID},
            ),
        ) as request:
            result = await self.plugin.post_comment(
                *_COMMENT_RELEASE_IDS, "hi", _STEAM_ID
            )

        self.assertEqual(result, {"ok": False, "error": "accountMismatch", "status": 0})

        request.assert_called_once_with(
            _PROFILE_URL,
            method="GET",
            body=None,
            bearer_token=self.token,
            sensitive=False,
        )

    async def test_post_comment_stops_when_session_changes_during_lookup(self) -> None:
        """Do not dispatch if the verified session is no longer usable."""
        settings = self.plugin.backend.settings
        request_started = threading.Event()
        release_request = threading.Event()

        def matching_profile(_: str, **__: object) -> HttpJsonResponse:
            request_started.set()

            if not release_request.wait(timeout=5):
                raise TimeoutError("Profile request was not released")

            return self._response(
                200, {"nickname": "Player", "avatarUrl": None, "steamId": _STEAM_ID}
            )

        for change, expected_error in (
            ("replaced", "sessionChanged"),
            ("signed out", "notSignedIn"),
            ("expired", "notSignedIn"),
        ):
            with self.subTest(change=change):
                request_started.clear()
                release_request.clear()

                settings.update(
                    {
                        token_store.ACCESS_TOKEN_SETTING: self.token,
                        token_store.ACCESS_TOKEN_EXPIRES_AT_SETTING: _FUTURE_EXPIRY,
                    }
                )

                with patch.object(
                    activity_api, "request_json_status", side_effect=matching_profile
                ) as request:
                    posting = asyncio.create_task(
                        self.plugin.post_comment(*_COMMENT_RELEASE_IDS, "hi", _STEAM_ID)
                    )

                    try:
                        self.assertTrue(
                            await asyncio.to_thread(request_started.wait, 5)
                        )

                        if change == "replaced":
                            settings.update(
                                {token_store.ACCESS_TOKEN_SETTING: "replacement-token"}
                            )
                        elif change == "signed out":
                            await self.plugin.sign_out_activity()
                        else:
                            settings.update(
                                {
                                    token_store.ACCESS_TOKEN_EXPIRES_AT_SETTING: (
                                        "2000-01-01T00:00:00+00:00"
                                    ),
                                }
                            )
                    finally:
                        release_request.set()

                        result = await posting

                self.assertEqual(
                    result, {"ok": False, "error": expected_error, "status": 0}
                )

                request.assert_called_once_with(
                    _PROFILE_URL,
                    method="GET",
                    body=None,
                    bearer_token=self.token,
                    sensitive=False,
                )

                if change == "replaced":
                    self.assertEqual(
                        self.authorization.access_token(), "replacement-token"
                    )

    async def test_post_comment_rejects_invalid_steam_id_without_http(self) -> None:
        """Require a canonical unsigned Steam ID with a nonzero account ID."""
        with patch.object(activity_api, "request_json_status") as request:
            for steam_id in (
                None,
                "",
                "not-a-steam-id",
                f"0{_STEAM_ID}",
                f"{_STEAM_ID} ",
                "\uff11\uff12\uff13",
                "18446744073709551616",
                "18446744073709551617",
                "76561197960265728",
            ):
                with self.subTest(steam_id=steam_id):
                    self.assertEqual(
                        await self.plugin.post_comment(
                            *_COMMENT_RELEASE_IDS, "hi", steam_id
                        ),
                        {"ok": False, "error": "invalidRequest", "status": 0},
                    )

        request.assert_not_called()

    async def test_post_comment_while_signed_out_skips_http(self) -> None:
        """Without a session, neither account lookup nor posting is allowed."""
        await self.plugin.sign_out_activity()

        with patch.object(activity_api, "request_json_status") as request:
            result = await self.plugin.post_comment(
                *_COMMENT_RELEASE_IDS, "hi", _STEAM_ID
            )

        self.assertEqual(result, {"ok": False, "error": "notSignedIn", "status": 0})

        request.assert_not_called()

    async def test_comment_mutations_reject_invalid_route_ids_without_http(
        self,
    ) -> None:
        """Every identifier in the version-scoped route must be a UUID."""
        valid_id = "0f1e2d3c-1234-4abc-8def-0123456789ab"
        failure = {"ok": False, "error": "invalidRequest", "status": 0}

        with patch.object(activity_api, "request_json_status") as request:
            for invalid_id in (None, "", "not-a-uuid"):
                for index in range(3):
                    identifiers: list[object] = [valid_id, valid_id, valid_id]
                    identifiers[index] = invalid_id

                    with self.subTest(index=index, value=invalid_id):
                        self.assertEqual(
                            await self.plugin.post_comment(
                                *identifiers, "hi", _STEAM_ID
                            ),
                            failure,
                        )

                        self.assertEqual(
                            await self.proxy.delete_comment(*identifiers, valid_id),
                            failure,
                        )

                self.assertEqual(
                    await self.proxy.delete_comment(
                        valid_id, valid_id, valid_id, invalid_id
                    ),
                    failure,
                )

        request.assert_not_called()

    async def test_delete_comment_maps_empty_success_to_null(self) -> None:
        """Return a successful null payload for a 204 deletion."""
        game_id = "11111111-1234-4abc-8def-0123456789ab"
        release_id = "22222222-1234-4abc-8def-0123456789ab"
        revision_id = "33333333-1234-4abc-8def-0123456789ab"
        comment_id = "0f1e2d3c-1234-4abc-8def-0123456789ab"

        with patch.object(
            activity_api,
            "request_json_status",
            return_value=self._response(204, None),
        ) as request:
            result = await self.proxy.delete_comment(
                game_id, release_id, revision_id, comment_id
            )

        self.assertEqual(result, {"ok": True, "data": None})

        request.assert_called_once_with(
            f"https://activity.o3h3.com/api/v1/games/{game_id}/releases/{release_id}/versions/{revision_id}/comments/{comment_id}",
            method="DELETE",
            body=None,
            bearer_token=self.token,
            sensitive=False,
        )

    async def test_stale_comments_401_preserves_a_replacement_session(self) -> None:
        """Do not sign out a replacement token when an older request is rejected."""
        request_started = threading.Event()
        release_request = threading.Event()

        def rejected_response(_: str, **__: object) -> HttpJsonResponse:
            request_started.set()

            if not release_request.wait(timeout=5):
                raise TimeoutError("Comments request was not released")

            return self._response(401, {"error": "unauthorized"})

        with patch.object(
            activity_api, "request_json_status", side_effect=rejected_response
        ):
            request = asyncio.create_task(
                self.proxy.get_activity(
                    "a0b1c2d3-1234-4abc-8def-0123456789ab",
                    "b0b1c2d3-1234-4abc-8def-0123456789ab",
                    "c0b1c2d3-1234-4abc-8def-0123456789ab",
                )
            )

            try:
                self.assertTrue(await asyncio.to_thread(request_started.wait, 5))

                self.settings().update(
                    {token_store.ACCESS_TOKEN_SETTING: "replacement-token"}
                )
            finally:
                release_request.set()

                result = await request

        self.assertEqual(result, {"ok": False, "error": "unauthorized", "status": 401})

        self.assertEqual(self.authorization.access_token(), "replacement-token")

        self.assertEqual(self.authorization.get_state()["status"], "signedIn")

    async def test_comments_401_removes_the_current_session(self) -> None:
        """A rejected current credential must stop subsequent authenticated calls."""
        with patch.object(
            activity_api,
            "request_json_status",
            return_value=self._response(401, {"error": "unauthorized"}),
        ):
            result = await self.proxy.get_activity(
                "a0b1c2d3-1234-4abc-8def-0123456789ab",
                "b0b1c2d3-1234-4abc-8def-0123456789ab",
                "c0b1c2d3-1234-4abc-8def-0123456789ab",
            )

        self.assertEqual(result, {"ok": False, "error": "unauthorized", "status": 401})

        self.assertIsNone(self.authorization.access_token())

        self.assertEqual(self.authorization.get_state()["status"], "signedOut")

    async def test_comments_failures_preserve_error_classification_and_session(
        self,
    ) -> None:
        """Distinguish failures without signing out."""
        for response, error, status in (
            (None, "unreachable", 0),
            (self._response(503, {"error": "unavailable"}), "httpError", 503),
            (self._response(200, None), "invalidResponse", 200),
        ):
            with self.subTest(error=error):
                with patch.object(
                    activity_api, "request_json_status", return_value=response
                ):
                    result = await self.proxy.get_activity(
                        "a0b1c2d3-1234-4abc-8def-0123456789ab",
                        "b0b1c2d3-1234-4abc-8def-0123456789ab",
                        "c0b1c2d3-1234-4abc-8def-0123456789ab",
                    )

                self.assertEqual(
                    result, {"ok": False, "error": error, "status": status}
                )

                self.assertEqual(self.authorization.access_token(), self.token)

    async def test_profile_games_preserves_response_data_and_cursor(self) -> None:
        """Pass the opaque cursor and profile response through unchanged."""

        body = {
            "items": [{"gameId": "game", "title": "Game"}],
            "nextCursor": "opaque-next",
        }

        with patch.object(
            activity_api, "request_json_status", return_value=self._response(200, body)
        ) as request:
            result = await self.proxy.get_profile_games("opaque-after", 25)

        self.assertEqual(result, {"ok": True, "data": body})

        request.assert_called_once_with(
            "https://activity.o3h3.com/api/v1/me/games?after=opaque-after&limit=25",
            method="GET",
            body=None,
            bearer_token=self.token,
            sensitive=False,
        )

    async def test_recent_playtime_preserves_response_data(self) -> None:
        """Pass the recent playtime response through unchanged."""

        body = {
            "minutesPlayedLastTwoWeeks": 10,
            "versions": [],
            "versionsPlayedLastTwoWeeks": 0,
        }

        with patch.object(
            activity_api, "request_json_status", return_value=self._response(200, body)
        ) as request:
            result = await self.proxy.get_recent_playtime()

        self.assertEqual(result, {"ok": True, "data": body})

        request.assert_called_once_with(
            "https://activity.o3h3.com/api/v1/me/playtime/recent",
            method="GET",
            body=None,
            bearer_token=self.token,
            sensitive=False,
        )

    async def test_profile_games_401_ends_the_current_session(self) -> None:
        """Profile reads use the existing authorization lifecycle."""
        with patch.object(
            activity_api,
            "request_json_status",
            return_value=self._response(401, {"error": "unauthorized"}),
        ):
            result = await self.proxy.get_profile_games()

        self.assertEqual(result, {"ok": False, "error": "unauthorized", "status": 401})

        self.assertIsNone(self.authorization.access_token())
