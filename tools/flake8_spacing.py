"""Check blank lines around multiline assignments and at call boundaries."""

from __future__ import annotations

import ast
from itertools import pairwise
from typing import TYPE_CHECKING, cast

if TYPE_CHECKING:
    from collections.abc import Iterable, Iterator
    from typing import Literal

type _Kind = Literal["assignment", "multiline assignment", "call", "multiline call"]


def _statement_lists(tree: ast.AST) -> Iterator[list[ast.stmt]]:
    for node in ast.walk(tree):
        fields = cast("Iterable[tuple[str, object]]", ast.iter_fields(node))

        for _, children in fields:
            if (
                isinstance(children, list)
                and children
                and isinstance(children[0], ast.stmt)
            ):
                yield cast("list[ast.stmt]", children)


def _kind(statement: ast.stmt, end: int) -> _Kind | None:
    multiline = end > statement.lineno

    if isinstance(statement, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
        return "multiline assignment" if multiline else "assignment"

    if isinstance(statement, ast.Expr):
        expression = statement.value

        if isinstance(expression, ast.Await):
            expression = expression.value

        if isinstance(expression, ast.Call):
            return "multiline call" if multiline else "call"

    return None


def _spacing_error(previous: _Kind | None, current: _Kind | None) -> str | None:
    if "multiline assignment" in (previous, current):
        return "SPC002 Separate multiline assignments from neighboring statements"

    # Adjacent single-line calls or single-line assignments may stay together.
    if (
        previous is not None
        and current is not None
        and (previous != current or previous == "multiline call")
    ):
        return "SPC001 Separate calls from assignments and multiline calls"

    return None


def _start(statement: ast.stmt) -> int:
    if (
        isinstance(statement, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef))
        and statement.decorator_list
    ):
        return statement.decorator_list[0].lineno

    return statement.lineno


def check_statement_spacing(
    tree: ast.AST, lines: list[str]
) -> Iterator[tuple[int, int, str, None]]:
    """Require padding around multiline assignments and at call boundaries."""
    for statements in _statement_lists(tree):
        previous_kind = None
        previous_end = 0

        for statement in statements:
            # Flake8 passes an AST parsed from source, with end positions.
            end = cast("int", statement.end_lineno)
            kind = _kind(statement, end)
            message = _spacing_error(previous_kind, kind) if previous_end else None

            if message is not None:
                start = _start(statement)

                if all(lines[i].strip() for i in range(previous_end, start - 1)):
                    yield start, statement.col_offset, message, None

            previous_kind = kind
            previous_end = end


def insertion_lines(tree: ast.AST, locations: set[tuple[int, int]]) -> set[int]:
    """Map Flake8 positions to the preceding lines of safe statement gaps."""
    lines: set[int] = set()

    for statements in _statement_lists(tree):
        for previous, current in pairwise(statements):
            end = cast("int", previous.end_lineno)
            start = _start(current)

            # Flake8 reports the next statement, which can start with decorators.
            # Insert before any intervening comments rather than splitting them.
            if end < start and (
                (start, current.col_offset) in locations
                or (current.lineno, current.col_offset) in locations
            ):
                lines.add(end)

    return lines
