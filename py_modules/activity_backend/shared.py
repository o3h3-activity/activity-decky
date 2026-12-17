"""Small I/O contracts shared by capability modules; no feature policy."""

from typing import TYPE_CHECKING, NamedTuple, Protocol

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence


class HttpJsonResponse(NamedTuple):
    """HTTP status, decoded JSON body, and bounded retry metadata."""

    status: int
    body: object
    retry_after_seconds: int


class Settings(Protocol):
    """Typed access to persistent values; modules own their keys."""

    def get[T](self, key: str, kind: type[T]) -> T | None:
        """Return the stored value when it matches the requested type."""
        ...

    def update(self, changes: Mapping[str, object]) -> None:
        """Persist the supplied settings without replacing unrelated values."""
        ...


class ActivityTransport(Protocol):
    """Cancellation-safe Activity transport for public and sensitive requests."""

    async def send(
        self,
        method: str,
        route_path: str,
        *,
        query: Sequence[tuple[str, str]] = (),
        body: object = None,
        token: str | None = None,
        sensitive: bool = False,
    ) -> HttpJsonResponse | None:
        """Send a request and return its response, or None on transport failure."""
        ...
