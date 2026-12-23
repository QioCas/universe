"""Read agy (Antigravity CLI) conversation databases: tokens per model call and chat text.

agy keeps one SQLite file per conversation. The interesting columns hold protobuf messages
without a published schema; the field numbers below were found by inspection and checked
against every local conversation (output = thinking + response in all rows).
"""

from __future__ import annotations

import re
import sqlite3
from pathlib import Path
from typing import Any, Iterator

_SAFE_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")

STEP_USER = 14
STEP_AGENT = 15


def _varint(buf: bytes, pos: int) -> tuple[int, int]:
    shift = value = 0
    while True:
        byte = buf[pos]
        pos += 1
        value |= (byte & 0x7F) << shift
        if byte < 0x80:
            return value, pos
        shift += 7
        if shift > 63:
            raise ValueError("varint too long")


def fields(buf: bytes) -> Iterator[tuple[int, Any]]:
    """Yield (field number, value) of one protobuf message; ValueError/IndexError if malformed."""
    pos = 0
    while pos < len(buf):
        key, pos = _varint(buf, pos)
        number, wire = key >> 3, key & 7
        if wire == 0:
            value, pos = _varint(buf, pos)
        elif wire in (1, 5):
            size = 8 if wire == 1 else 4
            value, pos = buf[pos : pos + size], pos + size
        elif wire == 2:
            size, pos = _varint(buf, pos)
            if pos + size > len(buf):
                raise ValueError("truncated field")
            value, pos = buf[pos : pos + size], pos + size
        else:
            raise ValueError("unknown wire type")
        yield number, value


def first(buf: Any, *path: int) -> Any:
    """Value of the first field along a path of field numbers, or None."""
    for wanted in path:
        if not isinstance(buf, bytes):
            return None
        for number, value in fields(buf):
            if number == wanted:
                buf = value
                break
        else:
            return None
    return buf


def _text(value: Any) -> str:
    return value.decode("utf-8", errors="replace") if isinstance(value, bytes) else ""


def conversation_path(agy_db: Path, conversation_id: str) -> Path | None:
    if not _SAFE_ID.match(conversation_id):
        return None
    path = agy_db.parent / "conversations" / f"{conversation_id}.db"
    return path if path.is_file() else None


def signature(path: Path) -> tuple[int, ...]:
    """Changes whenever agy writes to the conversation (its WAL file included)."""
    out: list[int] = []
    for p in (path, Path(f"{path}-wal")):
        try:
            st = p.stat()
            out += [st.st_size, st.st_mtime_ns]
        except OSError:
            out += [0, 0]
    return tuple(out)


def _open(path: Path) -> sqlite3.Connection:
    # Without a live WAL, "immutable" keeps SQLite from creating -wal/-shm files next to agy's data.
    try:
        live = Path(f"{path}-wal").stat().st_size > 0
    except OSError:
        live = False
    mode = "mode=ro" if live else "mode=ro&immutable=1"
    return sqlite3.connect(f"{path.as_uri()}?{mode}", uri=True, timeout=2.0)


def _model(call: bytes) -> str:
    name = _text(first(call, 19))
    if name:
        return name
    label = re.sub(r"\s*\(.*\)\s*$", "", _text(first(call, 21)))
    return label.lower().replace(" ", "-") or "unknown"


def read_calls(path: Path) -> list[dict[str, Any]]:
    """One entry per model call: key, epoch seconds, model and token counts."""
    out: list[dict[str, Any]] = []
    conn = _open(path)
    try:
        times: dict[int, int] = {}
        for idx, meta in conn.execute("SELECT idx, metadata FROM steps"):
            seconds = first(meta, 1, 1)
            if isinstance(seconds, int):
                times[idx] = seconds
        for idx, data in conn.execute("SELECT idx, data FROM gen_metadata ORDER BY idx"):
            call = first(data, 1)
            usage = first(call, 4)
            if not isinstance(usage, bytes):
                continue
            tokens = {n: v for n, v in fields(usage) if isinstance(v, int)}
            step = None
            for number, value in fields(call):
                if number == 20 and _text(first(value, 1)) == "last_step_index":
                    step = _text(first(value, 2))
            seconds = times.get(int(step)) if step and step.isdigit() else None
            if seconds is None:
                continue
            out.append(
                {
                    # A forked conversation repeats the calls of its original, with the same id.
                    "key": _text(first(usage, 7)) or f"{path.stem}:{idx}",
                    "time": seconds,
                    "model": _model(call),
                    "input": tokens.get(2, 0),
                    "output": tokens.get(10, 0),
                    "reasoning": tokens.get(9, 0),
                    "cache_write": tokens.get(4, 0),
                    "cache_read": tokens.get(5, 0),
                }
            )
    finally:
        conn.close()
    return out


def read_steps(path: Path) -> Iterator[tuple[str, int | None, str, list[str]]]:
    """Yield (role, epoch seconds, text, tool names) for user and agent steps."""
    conn = _open(path)
    try:
        rows = conn.execute(
            "SELECT step_type, metadata, step_payload FROM steps WHERE step_type IN (?, ?) ORDER BY idx",
            (STEP_USER, STEP_AGENT),
        ).fetchall()
    finally:
        conn.close()
    for step_type, meta, payload in rows:
        try:
            at = first(meta, 1, 1)
            at = at if isinstance(at, int) else None
            if step_type == STEP_USER:
                yield "user", at, _text(first(payload, 19, 2)), []
            else:
                body = first(payload, 20)
                tools = [_text(first(v, 2)) for n, v in fields(body or b"") if n == 7]
                yield "assistant", at, _text(first(body, 1)), tools
        except (ValueError, IndexError):
            continue
