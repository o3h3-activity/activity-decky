"""Pure catalog-recognition validation and cache-freshness rules."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal, TypedDict, cast

from activity_backend.identifiers import (
    CARTRIDGE_PLATFORMS,
    Platform,
    is_md5,
    is_platform,
)

RECOGNITION_CACHE_SECONDS = 4 * 60 * 60


class GameRecognition(TypedDict):
    """Catalog identity resolved for one Steam shortcut."""

    appId: int
    gameId: str | None
    releaseId: str | None
    releaseRevisionId: str | None


@dataclass(frozen=True, slots=True)
class GameIdentity:
    """Validated recognition evidence for a Steam shortcut."""

    app_id: int
    platform: Platform
    checksum: str
    serial: str | None

    @property
    def uses_file_hash(self) -> bool:
        """Whether the checksum represents an exact standalone file."""
        return self.platform in CARTRIDGE_PLATFORMS

    @property
    def cache_key(self) -> str:
        """Namespace whole-file matches without invalidating cached disc answers."""
        if self.uses_file_hash:
            return f"file:{self.platform}:{self.checksum}"
        return self.checksum


@dataclass(frozen=True, slots=True)
class RecognitionCacheEntry:
    """An immutable catalog answer retained across recognition requests."""

    game_id: str | None
    release_id: str | None
    release_revision_id: str | None
    checked_at: float | None = None

    @property
    def is_complete(self) -> bool:
        """Whether this entry identifies everything a comment needs."""
        return (
            self.game_id is not None
            and self.release_id is not None
            and self.release_revision_id is not None
        )

    def is_fresh(self, now: float) -> bool:
        """Whether the cached answer can still be used."""
        return (
            self.checked_at is not None
            and now - self.checked_at < RECOGNITION_CACHE_SECONDS
        )

    def for_app(self, app_id: int) -> GameRecognition:
        """Return the catalog answer for one shortcut."""
        return {
            "appId": app_id,
            "gameId": self.game_id,
            "releaseId": self.release_id if self.is_complete else None,
            "releaseRevisionId": self.release_revision_id,
        }


@dataclass(frozen=True, slots=True)
class CatalogAnswer:
    """A successful catalog response, including an explicit negative answer."""

    game_id: str | None
    release_id: str | None
    release_revision_id: str | None
    kind: Literal["catalogAnswer"] = field(default="catalogAnswer", init=False)


@dataclass(frozen=True, slots=True)
class UnreachableRecognitionError:
    """The catalog endpoint could not be reached."""

    kind: Literal["unreachable"] = field(default="unreachable", init=False)


@dataclass(frozen=True, slots=True)
class UnauthorizedRecognitionError:
    """The catalog endpoint rejected the current authorization token."""

    status: int
    kind: Literal["unauthorized"] = field(default="unauthorized", init=False)


@dataclass(frozen=True, slots=True)
class RateLimitedRecognitionError:
    """The catalog endpoint instructed the client to pause requests."""

    status: int
    retry_after_seconds: int
    kind: Literal["rateLimited"] = field(default="rateLimited", init=False)


@dataclass(frozen=True, slots=True)
class UnexpectedRecognitionError:
    """The catalog endpoint returned an unhandled HTTP status."""

    status: int
    kind: Literal["unexpected"] = field(default="unexpected", init=False)


@dataclass(frozen=True, slots=True)
class InvalidRecognitionResponse:
    """The catalog endpoint returned a malformed success payload."""

    kind: Literal["invalidResponse"] = field(default="invalidResponse", init=False)


RecognitionEndpointResult = (
    CatalogAnswer
    | UnreachableRecognitionError
    | UnauthorizedRecognitionError
    | RateLimitedRecognitionError
    | UnexpectedRecognitionError
    | InvalidRecognitionResponse
)


def valid_identity(value: object) -> GameIdentity | None:
    """Select exactly one evidence mode from an untrusted shortcut identity."""
    if not isinstance(value, dict):
        return None
    candidate = cast("dict[object, object]", value)
    app_id = candidate.get("appId")
    platform = candidate.get("platform")
    if type(app_id) is not int or not is_platform(platform):
        return None

    serial: str | None = None
    if platform in CARTRIDGE_PLATFORMS:
        checksum = candidate.get("file_md5")
    else:
        checksum = candidate.get("game_identity_md5")
        raw_serial = candidate.get("serial")
        if isinstance(raw_serial, str) and raw_serial.strip():
            serial = raw_serial
        elif raw_serial is not None and not isinstance(raw_serial, str):
            return None

    if not is_md5(checksum):
        return None
    return GameIdentity(app_id, platform, checksum.lower(), serial)


def group_identities(
    identities: list[object],
) -> dict[str, tuple[GameIdentity, list[int]]]:
    """Look up shared evidence only once and keep every shortcut that uses it."""
    groups: dict[str, tuple[GameIdentity, list[int]]] = {}
    for raw_identity in identities:
        identity = valid_identity(raw_identity)
        if identity is None:
            continue
        key = identity.cache_key
        existing = groups.get(key)
        if existing is None:
            groups[key] = (identity, [identity.app_id])
        else:
            source, app_ids = existing
            app_ids.append(identity.app_id)
            if source.serial is None and identity.serial is not None:
                groups[key] = (identity, app_ids)
    return groups
