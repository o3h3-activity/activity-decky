"""Pure expiry validation for persisted Activity credentials."""

from datetime import UTC, datetime
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable
    from typing import TypeGuard


def _parse_expiry(value: object) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None

    try:
        expiry = datetime.fromisoformat(value)
    except ValueError:
        return None

    return expiry if expiry.tzinfo is not None else None


def is_valid_expiry(value: object) -> TypeGuard[str]:
    """Return whether a value is a timezone-aware ISO-8601 timestamp."""
    return _parse_expiry(value) is not None


def is_expired(
    value: object,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> bool:
    """Return whether an expiry is invalid or no longer in the future."""
    expiry = _parse_expiry(value)

    return expiry is None or expiry <= now()
