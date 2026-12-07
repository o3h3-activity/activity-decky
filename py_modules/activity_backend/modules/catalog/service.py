"""Application service for authenticated catalog recognition."""

from __future__ import annotations

import time
from typing import TYPE_CHECKING, cast

from .recognition import (
    CatalogAnswer,
    GameIdentity,
    GameRecognition,
    RecognitionCacheEntry,
    group_identities,
)

if TYPE_CHECKING:
    import logging
    from collections.abc import Callable

    from activity_backend.modules.authorization.api import Session

    from .ports import RecognitionCache, RecognitionEndpoint

MINIMUM_RETRY_SECONDS = 60


class GameRecognitionClient:
    """Resolve shortcut ROMs to Activity catalog release revisions."""

    def __init__(
        self,
        cache: RecognitionCache,
        endpoint: RecognitionEndpoint,
        session: Session,
        logger: logging.Logger,
        *,
        wall_clock: Callable[[], float] = time.time,
    ) -> None:
        """Bind durable cache, endpoint, session, logging, and clock."""
        self._cache: RecognitionCache = cache
        self._endpoint: RecognitionEndpoint = endpoint
        self._session: Session = session
        self._logger: logging.Logger = logger
        self._wall_clock: Callable[[], float] = wall_clock
        self._blocked_until: float = 0.0

    async def recognize(self, identities: object) -> list[GameRecognition]:
        """Resolve each unique valid identity, omitting temporarily unresolved ones."""
        token = self._session.access_token()
        if token is None or not isinstance(identities, list):
            return []

        now = self._wall_clock()
        cache = self._cache.load()
        results: list[GameRecognition] = []
        unresolved: list[tuple[str, GameIdentity, list[int]]] = []
        for key, (identity, app_ids) in group_identities(
            cast("list[object]", identities)
        ).items():
            cached = cache.get(key)
            if cached is not None and cached.is_fresh(now):
                results.extend(cached.for_app(app_id) for app_id in app_ids)
            elif identity.uses_file_hash or identity.serial is not None:
                unresolved.append((key, identity, app_ids))
        if now < self._blocked_until:
            return results

        for key, identity, app_ids in unresolved:
            answer, stop_batch = await self._recognize_one(identity, token)
            if self._session.access_token() != token:
                return []
            if answer is not None:
                entry = self._save_recognition(key, answer)
                results.extend(entry.for_app(app_id) for app_id in app_ids)
            if stop_batch:
                break
        return results

    def _save_recognition(
        self, key: str, answer: CatalogAnswer
    ) -> RecognitionCacheEntry:
        """Persist one answer, dropping entries that can no longer be served."""
        checked_at = self._wall_clock()
        cache = {
            cached_key: cached
            for cached_key, cached in self._cache.load().items()
            if cached.is_fresh(checked_at)
        }
        entry = RecognitionCacheEntry(
            answer.game_id,
            answer.release_id,
            answer.release_revision_id,
            checked_at=checked_at,
        )
        cache[key] = entry
        self._cache.save(cache)
        return entry

    async def _recognize_one(
        self, identity: GameIdentity, token: str
    ) -> tuple[CatalogAnswer | None, bool]:
        response = await self._endpoint.recognize(identity, token)
        if response.kind == "unreachable":
            # Later identities would each wait out the same HTTP timeout.
            self._logger.error("Game recognition failed: unreachable")
            return None, True
        if response.kind == "unauthorized":
            await self._session.end_session(token)
            return None, True
        if response.kind == "invalidResponse":
            self._logger.error("Game recognition failed: invalid response")
            return None, False
        if response.kind == "rateLimited":
            delay = max(response.retry_after_seconds, MINIMUM_RETRY_SECONDS)
            self._blocked_until = self._wall_clock() + delay
            self._logger.warning("Game recognition blocked for %s seconds", delay)
            return None, True
        if response.kind == "unexpected":
            self._logger.error("Game recognition failed: HTTP %s", response.status)
            return None, False
        return response, False


__all__ = ["GameRecognitionClient"]
