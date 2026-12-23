"""Exact single-occurrence string replacement for existing files."""

from __future__ import annotations

from dataclasses import dataclass, field
from hashlib import sha256
from pathlib import Path


@dataclass(frozen=True)
class LineSelection:
    """Exact text and file version captured by select_lines()."""

    path: Path
    start: int
    text: str
    _offset: int = field(repr=False)
    _digest: bytes = field(repr=False)

    async def replace(self, new_str: str) -> str:
        """Replace the selected text if the complete file is still unchanged."""
        replacement = new_str.encode("utf-8")
        with self.path.open("r+b") as stream:
            current = stream.read()
            if sha256(current).digest() != self._digest:
                raise ValueError("File changed since selection. Inspect the file and select again.")
            original = self.text.encode("utf-8")
            stop = self._offset + len(original)
            if current[self._offset:stop] != original:
                raise ValueError("Selected text does not match the file")
            stream.seek(self._offset)
            stream.write(replacement + current[stop:])
            stream.truncate()
        _emit_diff(str(self.path), self.text, new_str, self.start)
        return f"Edited {self.path}"


def select_lines(path: str, start: int, end: int) -> LineSelection:
    """Read a 1-based inclusive range of UTF-8 lines including their exact endings."""
    if type(start) is not int or type(end) is not int or not 1 <= start <= end:
        raise ValueError("Select a positive, nonempty line range")
    source = Path(path).expanduser().resolve(strict=True)
    raw = source.read_bytes()
    lines = raw.splitlines(keepends=True)
    if end > len(lines):
        raise ValueError(f"Requested line {end} exceeds file length ({len(lines)} lines)")
    offset = sum(map(len, lines[:start - 1]))
    if start == 1 and raw.startswith(b"\xef\xbb\xbf"):
        offset += 3
    stop = sum(map(len, lines[:end]))
    return LineSelection(source, start, raw[offset:stop].decode("utf-8"), offset, sha256(raw).digest())


async def run(path: str, old_str: str, new_str: str) -> str:
    """Replace a unique string in a file.

    ``old_str`` must appear exactly once in the file at ``path``; that match is
    replaced with ``new_str`` and the file is written back in place. Prefer this
    over rewriting a whole file for targeted edits.

    Args:
        path: File to edit, relative to the working directory, absolute, or
            `~`-prefixed (the leading `~`/`~user` is expanded to the home dir).
        old_str: Exact text to find. Must occur exactly once in the file.
        new_str: Replacement text.

    Returns:
        A short confirmation message.

    Raises:
        FileNotFoundError: If ``path`` does not exist.
        ValueError: If ``old_str`` is absent or matches more than once.
    """
    filepath = Path(path).expanduser()
    if not filepath.exists():
        raise FileNotFoundError(f"{path} not found")
    # Default text-mode I/O converts every newline, even outside the match.
    content = filepath.read_bytes().decode("utf-8")
    if "\r\n" in content and "\n" not in content.replace("\r\n", ""):
        # Keep LF snippets from ordinary read_text() usable in CRLF files.
        old_str = old_str.replace("\r\n", "\n").replace("\n", "\r\n")
        new_str = new_str.replace("\r\n", "\n").replace("\n", "\r\n")
    if not old_str:
        raise ValueError("Select nonempty text to replace")
    match_index = content.find(old_str)
    if match_index < 0:
        raise ValueError(
            f"string not found in {path}. Inspect the current lines with "
            "selection = edit.select_lines(path, first, last) and check repr(selection.text) "
            "before retrying."
        )
    if content.find(old_str, match_index + 1) >= 0:
        raise ValueError(
            f"found multiple occurrences in {path}, need exactly 1 — "
            "widen the snippet to make it unique"
        )
    start_line = content.count("\n", 0, match_index) + 1
    filepath.write_bytes(content.replace(old_str, new_str, 1).encode("utf-8"))
    resolved_path = str(filepath.resolve())
    _emit_diff(resolved_path, old_str, new_str, start_line)
    return f"Edited {resolved_path}"


# Keep in sync with DIFF_DISPLAY_MIME in crates/kernel/src/session.rs.
_DIFF_DISPLAY_MIME = "application/vnd.diff+json"


def _emit_diff(path: str, old_str: str, new_str: str, start_line: int) -> None:
    """Stream a diff to the host as a display event; best-effort outside the kernel."""
    try:
        from rlm import emit

        emit(
            {
                _DIFF_DISPLAY_MIME: {
                    "path": path,
                    "old_str": old_str,
                    "new_str": new_str,
                    "start_line": start_line,
                },
                "text/plain": f"Edited {path}",
            }
        )
    except Exception:
        pass
