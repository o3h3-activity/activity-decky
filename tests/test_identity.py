"""Behavioral coverage for identity."""

import asyncio
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from backend_support import BackendTestCase, activity_main, decky

from activity_backend.modules.achievements.adapters import http as ra_http
from activity_backend.modules.identity.adapters.native import (
    GameAnatomyNativeOperations,
)


class GameIdentityBatchTests(BackendTestCase, unittest.IsolatedAsyncioTestCase):
    """Verify Plugin batches native identity lookup without network dependencies."""

    async def test_batch_returns_only_supported_identified_games(self) -> None:
        """Preserve native identity fields while skipping invalid and failed inputs."""
        iso = self.path / "game.iso"
        pbp = self.path / "game.pbp"
        failure = self.path / "failure.cue"

        for path in (iso, pbp, failure):
            path.write_bytes(b"disc")

        blueprint = MagicMock()

        blueprint.game_info.side_effect = [
            {
                "platform": "ps2",
                "identity_md5": "a" * 32,
                "retroachievements_platform_id": 21,
                "serial": None,
            },
            {
                "platform": "psp",
                "identity_md5": "b" * 32,
                "retroachievements_platform_id": 41,
                "serial": "ULUS-12345",
            },
            RuntimeError("unrecognized"),
        ]

        plugin = activity_main.Plugin()

        with patch.object(
            GameAnatomyNativeOperations, "load", return_value=blueprint
        ) as load:
            result = await plugin.get_game_identities(
                [
                    {"appId": 1, "path": "~/game.iso"},
                    {"appId": 2, "path": str(pbp)},
                    {"appId": 6, "path": str(iso)},
                    {"appId": 3, "path": str(self.path / "game.exe")},
                    {"appId": 4, "path": "relative.iso"},
                    {"appId": 5, "path": str(failure)},
                    {"appId": True, "path": str(iso)},
                ]
            )

        self.assertEqual(
            result,
            [
                {
                    "appId": 1,
                    "platform": "ps2",
                    "game_identity_md5": "a" * 32,
                    "rcheevos_id": 21,
                    "serial": None,
                },
                {
                    "appId": 2,
                    "platform": "psp",
                    "game_identity_md5": "b" * 32,
                    "rcheevos_id": 41,
                    "serial": "ULUS-12345",
                },
                {
                    "appId": 6,
                    "platform": "ps2",
                    "game_identity_md5": "a" * 32,
                    "rcheevos_id": 21,
                    "serial": None,
                },
            ],
        )

        load.assert_called_once_with()

        self.assertEqual(
            [call.args[0] for call in blueprint.game_info.call_args_list],
            [str(iso), str(pbp), str(failure)],
        )

    async def test_batch_cache_skips_native_import_for_unchanged_rom(self) -> None:
        """Reuse a successful plugin identity without loading game-anatomy again."""
        rom = self.path / "game.iso"

        rom.write_bytes(b"disc")

        identity = {
            "platform": "ps1",
            "identity_md5": "c" * 32,
            "retroachievements_platform_id": 12,
            "serial": "SLUS-12345",
        }

        plugin = activity_main.Plugin()

        with patch.object(GameAnatomyNativeOperations, "load") as load:
            load.return_value.game_info.return_value = identity

            first_result = await plugin.get_game_identities(
                [{"appId": 1, "path": "~/game.iso"}]
            )

            load.reset_mock()

            second_result = await plugin.get_game_identities(
                [{"appId": 1, "path": "~/game.iso"}]
            )

        self.assertEqual(first_result, second_result)

        load.assert_not_called()

    async def test_batch_identity_is_reused_by_progress_until_rom_changes(self) -> None:
        """Share batch hashes with progress, then re-identify changed ROM contents."""
        rom = self.path / "game.iso"

        rom.write_bytes(b"disc")

        identity = {
            "platform": "ps1",
            "identity_md5": "c" * 32,
            "retroachievements_platform_id": 12,
            "serial": "SLUS-12345",
        }

        plugin = activity_main.Plugin()

        with patch.object(GameAnatomyNativeOperations, "load") as load:
            load.return_value.game_info.return_value = identity

            await plugin.get_game_identities([{"appId": 1, "path": "~/game.iso"}])

        def request_json(url: str, **_: object) -> object:
            """Return deterministic game-id and progress responses."""
            if url == ra_http.RA_CONNECT_URL:
                return {"Success": True, "GameID": 42}

            return {"ok": True}

        changed_blueprint = MagicMock()
        changed_blueprint.game_info.return_value = identity

        with (
            patch.object(
                plugin.backend.authorization,
                "retro_achievements_credentials",
                return_value=SimpleNamespace(username="user", api_key="key"),
                create=True,
            ),
            patch.object(
                GameAnatomyNativeOperations,
                "load",
                return_value=changed_blueprint,
            ) as load,
            patch.object(ra_http, "request_json", side_effect=request_json),
        ):
            self.assertEqual(
                await plugin.get_retro_achievements("~/game.iso"), {"ok": True}
            )

            rom.write_bytes(b"changed")

            self.assertEqual(
                await plugin.get_retro_achievements("~/game.iso"), {"ok": True}
            )

        load.assert_called_once_with()

        changed_blueprint.game_info.assert_called_once_with(str(rom))

    async def test_retried_batch_joins_the_running_hash_of_an_uncached_rom(
        self,
    ) -> None:
        """Reuse an in-flight hash when retrying an uncached ROM."""
        rom = self.path / "game.iso"

        rom.write_bytes(b"disc")

        identity = {
            "platform": "ps1",
            "identity_md5": "c" * 32,
            "retroachievements_platform_id": 12,
            "serial": "SLUS-12345",
        }

        hashing = threading.Event()
        release = threading.Event()

        def game_info(_path: str) -> object:
            """Hold the first hash until the retry has had time to start its own."""
            hashing.set()

            _ = release.wait(timeout=5)

            return identity

        plugin = activity_main.Plugin()
        request: list[object] = [{"appId": 1, "path": "~/game.iso"}]

        with patch.object(GameAnatomyNativeOperations, "load") as load:
            load.return_value.game_info.side_effect = game_info
            abandoned = asyncio.create_task(plugin.get_game_identities(request))

            self.assertTrue(await asyncio.to_thread(hashing.wait, 5))

            retried = asyncio.create_task(plugin.get_game_identities(request))

            # Long enough for an unjoined retry to reach the native hash.
            await asyncio.sleep(0.2)

            release.set()

            first, second = await asyncio.gather(abandoned, retried)

        self.assertEqual(first, second)

        load.return_value.game_info.assert_called_once_with(str(rom))

    async def test_native_checksums_are_validated_and_normalized(self) -> None:
        """Pass exact-file checksums through in lowercase; reject malformed ones."""

        names = (
            "cart.nes",
            "cart.sfc",
            "headerless.nes",
            "bad-file.nes",
            "bad-identity.sfc",
            "null-file.nes",
        )

        for name in names:
            (self.path / name).write_bytes(b"cartridge")

        nes = {
            "platform": "nes",
            "identity_md5": "A" * 32,
            "retroachievements_platform_id": 7,
            "serial": None,
        }

        snes = {**nes, "platform": "snes", "retroachievements_platform_id": 3}
        plugin = activity_main.Plugin()

        with (
            patch.object(GameAnatomyNativeOperations, "load") as load,
            self.assertLogs(decky.logger, "ERROR") as logs,
        ):
            load.return_value.game_info.side_effect = [
                {**nes, "file_md5": "B" * 32},
                {**snes, "file_md5": "c" * 32},
                nes,
                {**nes, "file_md5": "not-an-md5"},
                {**snes, "identity_md5": "abc"},
                {**nes, "file_md5": None},
            ]

            results = await plugin.get_game_identities(
                [
                    {"appId": app_id, "path": str(self.path / name)}
                    for app_id, name in enumerate(names)
                ]
            )

        self.assertEqual(
            [
                (result["appId"], result["game_identity_md5"], result.get("file_md5"))
                for result in results
            ],
            [
                (0, "a" * 32, "b" * 32),
                (1, "a" * 32, "c" * 32),
                (2, "a" * 32, None),
            ],
        )

        self.assertEqual(len(logs.records), 3)

    async def test_rom_changed_while_identified_is_identified_again(self) -> None:
        """Do not return or cache an identity read from a ROM still being written."""
        rom = self.path / "game.iso"

        rom.write_bytes(b"disc")

        identity = {
            "platform": "ps1",
            "identity_md5": "d" * 32,
            "retroachievements_platform_id": 12,
            "serial": None,
        }

        calls: list[str] = []

        def game_info(path: str) -> object:
            """Finish copying the ROM while the first native hash runs."""
            calls.append(path)

            if len(calls) == 1:
                rom.write_bytes(b"disc, fully copied")

            return identity

        plugin = activity_main.Plugin()
        request: list[object] = [{"appId": 1, "path": str(rom)}]

        with patch.object(GameAnatomyNativeOperations, "load") as load:
            load.return_value.game_info.side_effect = game_info
            changed = await plugin.get_game_identities(request)
            settled = await plugin.get_game_identities(request)

        self.assertEqual(changed, [])

        self.assertEqual(
            settled,
            [
                {
                    "appId": 1,
                    "platform": "ps1",
                    "game_identity_md5": "d" * 32,
                    "rcheevos_id": 12,
                    "serial": None,
                }
            ],
        )

        self.assertEqual(calls, [str(rom), str(rom)])

    async def test_empty_batch_skips_native_import(self) -> None:
        """Do not load the extension when no input can reach it."""
        plugin = activity_main.Plugin()

        with patch.object(GameAnatomyNativeOperations, "load") as load:
            self.assertEqual(
                await plugin.get_game_identities(
                    [{"appId": 1, "path": None}, {"appId": 2, "path": "~/game.exe"}]
                ),
                [],
            )

        load.assert_not_called()
