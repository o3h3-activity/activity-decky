"""Small identity validation primitives shared by backend capabilities."""

import json
import re
from pathlib import Path
from typing import Literal, NewType, TypedDict, TypeGuard, cast

_UUID_PATTERN = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)

_MD5_PATTERN = re.compile(r"[0-9a-fA-F]{32}")

Platform = NewType("Platform", str)


class _PlatformMetadata(TypedDict):
    """A platform entry in the shared plugin registry."""

    catalogSlug: str
    media: Literal["disc", "cartridge"]
    name: str


_SUPPORTED_PLATFORMS = cast(
    "dict[str, _PlatformMetadata]",
    json.loads(
        (Path(__file__).parents[1] / "shared" / "supportedPlatforms.json").read_text(
            encoding="utf-8"
        )
    ),
)

CARTRIDGE_PLATFORMS = frozenset(
    Platform(slug)
    for slug, metadata in _SUPPORTED_PLATFORMS.items()
    if metadata["media"] == "cartridge"
)


def catalog_platform_slug(platform: Platform) -> str:
    """Return the Activity catalog slug for a supported platform."""
    return _SUPPORTED_PLATFORMS[platform]["catalogSlug"]


def is_uuid(value: object) -> TypeGuard[str]:
    """Return whether a value is an RFC 4122-shaped UUID string."""
    return isinstance(value, str) and _UUID_PATTERN.fullmatch(value) is not None


def is_md5(value: object) -> TypeGuard[str]:
    """Return whether a value is a 32-digit hexadecimal MD5 string, in any case."""
    return isinstance(value, str) and _MD5_PATTERN.fullmatch(value) is not None


def is_platform(value: object) -> TypeGuard[Platform]:
    """Return whether a value names a platform the plugin can identify."""
    return isinstance(value, str) and value in _SUPPORTED_PLATFORMS


def is_steam_id64(value: object) -> TypeGuard[str]:
    """Return whether a value is a canonical Steam ID with a nonzero account ID."""
    if not (
        isinstance(value, str)
        and 1 <= len(value) <= 20
        and value[0] != "0"
        and value.isascii()
        and value.isdecimal()
    ):
        return False

    steam_id = int(value)

    return steam_id <= 0xFFFFFFFFFFFFFFFF and (steam_id & 0xFFFFFFFF) != 0


__all__ = [
    "CARTRIDGE_PLATFORMS",
    "Platform",
    "catalog_platform_slug",
    "is_md5",
    "is_platform",
    "is_steam_id64",
    "is_uuid",
]
