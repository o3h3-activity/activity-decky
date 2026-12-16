"""Identity value types and validation rules."""

from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, NotRequired, TypedDict, cast

from activity_backend.identifiers import Platform, is_md5, is_platform

if TYPE_CHECKING:
    from os import stat_result

SUPPORTED_ROM_SUFFIXES = frozenset(
    {
        ".bin",
        ".bs",
        ".cue",
        ".fig",
        ".iso",
        ".mdf",
        ".nes",
        ".pbp",
        ".sfc",
        ".smc",
        ".swc",
    }
)


type FileMetadataKey = tuple[str, int, int]


class GameIdentity(TypedDict):
    """Validated identity fields used by the plugin and Activity API."""

    platform: Platform
    game_identity_md5: str
    rcheevos_id: int
    serial: str | None
    file_md5: NotRequired[str]


@dataclass(frozen=True, slots=True)
class IdentityLookup:
    """The result of identifying one ROM, including a native no-game outcome."""

    identity: GameIdentity | None
    is_unrecognized: bool = False


def supported_rom_path(value: object, home: Path) -> Path | None:
    """Return a supported absolute ROM path, expanding the user-home shorthand."""
    if not isinstance(value, str) or not value:
        return None

    path = home / value[2:] if value.startswith("~/") else Path(value)

    if not path.is_absolute() or path.suffix.lower() not in SUPPORTED_ROM_SUFFIXES:
        return None

    return path


def identity_cache_key(path: Path, file_stat: stat_result) -> FileMetadataKey:
    """Return the identity cache key for already-read ROM metadata."""
    return (str(path), file_stat.st_size, file_stat.st_mtime_ns)


def validated_identity(info: object) -> GameIdentity | None:
    """Convert an untrusted game-anatomy result into a supported plugin identity.

    A malformed checksum means a broken or mismatched extension build, so the
    whole identity is rejected rather than silently losing catalog evidence.
    """
    if not isinstance(info, dict):
        return None

    fields = cast("dict[object, object]", info)
    platform = fields.get("platform")
    game_identity_md5 = fields.get("identity_md5")
    file_md5 = fields.get("file_md5")
    rcheevos_id = fields.get("retroachievements_platform_id")
    serial = fields.get("serial")

    if (
        not is_platform(platform)
        or not is_md5(game_identity_md5)
        or ("file_md5" in fields and not is_md5(file_md5))
        or type(rcheevos_id) is not int
        or (serial is not None and not isinstance(serial, str))
    ):
        return None

    identity: GameIdentity = {
        "platform": platform,
        "game_identity_md5": game_identity_md5.lower(),
        "rcheevos_id": rcheevos_id,
        "serial": serial,
    }

    if is_md5(file_md5):
        identity["file_md5"] = file_md5.lower()

    return identity
