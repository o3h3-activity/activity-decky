"""Insert missing blank lines reported by the repository's Flake8 rules."""

from __future__ import annotations

import ast
import re
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

from flake8_spacing import insertion_lines


def _flake8(paths: list[str], *options: str) -> subprocess.CompletedProcess[str]:
    # Invoke the locked Flake8 with no shell; paths are positional arguments.
    return subprocess.run(  # noqa: S603
        [sys.executable, "-m", "flake8", *options, "--", *paths],
        capture_output=True,
        text=True,
        check=False,
    )


def _locations(output: str) -> dict[Path, set[tuple[int, int]]]:
    locations: dict[Path, set[tuple[int, int]]] = defaultdict(set)

    for diagnostic in output.splitlines():
        code, row, col, path = diagnostic.split(":", 3)

        if not code.startswith(("BAS", "SPC")):
            raise ValueError(diagnostic)

        locations[Path(path)].add((int(row), int(col) - 1))

    return locations


def _fix_file(path: Path, locations: set[tuple[int, int]]) -> int:
    source = path.read_bytes()
    lines = insertion_lines(ast.parse(source, filename=str(path)), locations)

    if not lines:
        return 0

    # Insert the preceding line's newline bytes without re-encoding the file.
    parts: list[bytes] = []
    offset = 0

    for line, newline in enumerate(re.finditer(rb"\r\n?|\n", source), start=1):
        if line in lines:
            parts.extend((source[offset : newline.end()], newline[0]))

            offset = newline.end()

    parts.append(source[offset:])

    _ = path.write_bytes(b"".join(parts))

    return len(lines)


def _show_result(result: subprocess.CompletedProcess[str]) -> int:
    _ = sys.stdout.write(result.stdout)
    _ = sys.stderr.write(result.stderr)

    return result.returncode


def main(paths: list[str]) -> int:
    """Fix spacing in the given paths and report any remaining violations."""
    if not paths:
        _ = sys.stderr.write("Usage: fix_python_spacing.py PATH [PATH ...]\n")

        return 2

    result = _flake8(
        paths, "--extend-select=E999", "--format=%(code)s:%(row)d:%(col)d:%(path)s"
    )

    if result.returncode != 1 or not result.stdout:
        return _show_result(result)

    try:
        locations = _locations(result.stdout)
    except ValueError:
        return _show_result(result)

    fixed = sum(_fix_file(path, rows) for path, rows in locations.items())

    if fixed:
        print(f"Inserted {fixed} blank line(s).")  # noqa: T201

    return _show_result(_flake8(paths, "--extend-select=E999"))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
