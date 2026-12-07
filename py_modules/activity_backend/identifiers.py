"""Small identity validation primitives shared by backend capabilities."""

from __future__ import annotations

import re
from typing import Literal, TypeAlias, TypeGuard

_UUID_PATTERN = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)
_MD5_PATTERN = re.compile(r"[0-9a-fA-F]{32}")

Platform: TypeAlias = Literal["nes", "ps1", "ps2", "psp", "snes"]
DISC_PLATFORMS: frozenset[Platform] = frozenset({"ps1", "ps2", "psp"})
CARTRIDGE_PLATFORMS: frozenset[Platform] = frozenset({"nes", "snes"})
SUPPORTED_PLATFORMS: frozenset[Platform] = DISC_PLATFORMS | CARTRIDGE_PLATFORMS


def is_uuid(value: object) -> TypeGuard[str]:
    """Return whether a value is an RFC 4122-shaped UUID string."""
    return isinstance(value, str) and _UUID_PATTERN.fullmatch(value) is not None


def is_md5(value: object) -> TypeGuard[str]:
    """Return whether a value is a 32-digit hexadecimal MD5 string, in any case."""
    return isinstance(value, str) and _MD5_PATTERN.fullmatch(value) is not None


def is_platform(value: object) -> TypeGuard[Platform]:
    """Return whether a value names a platform the plugin can identify."""
    return isinstance(value, str) and value in SUPPORTED_PLATFORMS


__all__ = [
    "CARTRIDGE_PLATFORMS",
    "DISC_PLATFORMS",
    "SUPPORTED_PLATFORMS",
    "Platform",
    "is_md5",
    "is_platform",
    "is_uuid",
]
