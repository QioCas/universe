"""Destroy a session or a swarm run for real: its files go to the desktop trash and can come back from there.

Claude and the swarm script keep plain files, which are moved. opencode and Antigravity keep more in databases of their
own (opencode everything, Antigravity its list and search index), so a copy goes to the trash first, and then their own
command deletes the session.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
from pathlib import Path
from typing import IO, Any

from . import board, orca, talk, trash

COMMAND_SECONDS = 60
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]*")  # a leading - would be an option

Entry = dict[str, str]  # {"name": in the trash, "path": where it was}; opencode also "session" and "folder"
Paths = dict[str, Path]


class RemovalError(Exception):
    def __init__(self, message: str, status: int = 409) -> None:
        super().__init__(message)
        self.status = status


def remove_session(paths: Paths, tool: str, session: str) -> list[Entry]:
    """Returns what is in the trash now, the log first; an empty list when the log was gone already."""
    if not _ID.fullmatch(session):
        raise RemovalError("The id of this session is not valid.", 400)
    with talk.lock(tool, session):  # no message from the page opens it meanwhile
        if talk.is_open(tool, session):
            raise RemovalError("This session is still open, or it cannot be checked right now. Close it, then destroy it.")
        return {"claude": _remove_claude, "opencode": _remove_opencode, "agy": _remove_agy}[tool](paths, session)


def remove_board(paths: Paths, board_dir: Path) -> list[Entry]:
    try:
        busy = board.at_work(board_dir)
    except (board.BoardError, orca.OrcaError) as exc:
        raise RemovalError(str(exc)) from exc
    if busy:
        raise RemovalError("This team is still at work. Let it finish, then destroy it.")
    return _to_trash(paths, [(board_dir, board_dir)])


def is_back(paths: Paths, tool: str, entries: list[Entry]) -> bool:
    """Whether the user brought it back without this page, from the desktop trash."""
    if not entries:
        return False
    if tool == "opencode":
        return bool(_opencode_folders(paths, [entries[0]["session"]]))
    return os.path.lexists(entries[0]["path"])


def in_trash(paths: Paths, entries: list[Entry]) -> bool:
    return bool(entries) and _find(paths, entries[0]) is not None


def exported(entries: list[Entry]) -> bool:
    """opencode only: the user took the exported files out of the trash, so they wait to be imported."""
    return all(Path(e["path"]).is_file() for e in entries)


def put_back(paths: Paths, tool: str, entries: list[Entry]) -> None:
    if not in_trash(paths, entries) and not (tool == "opencode" and exported(entries)):
        raise RemovalError("It is no longer in the computer's trash.", 404)
    if tool == "opencode":
        for entry in entries:  # a parent before its children
            _import(paths, entry)
    else:
        _move_back(paths, entries)


# ----------------------------------------------------------------------
# The trash
# ----------------------------------------------------------------------
def _find(paths: Paths, entry: Entry) -> Path | None:
    return trash.trashed_path(entry["name"], paths["trash_dir"], Path(entry["path"]))


def _to_trash(paths: Paths, files: list[tuple[Path, Path]]) -> list[Entry]:
    """Move (file, where it belongs) pairs to the trash: all of them or none."""
    done: list[Entry] = []
    try:
        for src, original in files:
            done.append({"name": trash.move_to_trash(src, paths["trash_dir"], original), "path": str(original)})
    except OSError as exc:
        for (src, original), entry in zip(files, done):
            if src == original:
                _move_back(paths, [entry])
            else:
                _discard(paths, [entry])
        raise RemovalError("It could not be moved to the computer's trash.", 500) from exc
    return done


def _move_back(paths: Paths, entries: list[Entry]) -> None:
    found = [(entry, src) for entry in entries if (src := _find(paths, entry))]
    if any(os.path.lexists(entry["path"]) for entry, _ in found):
        raise RemovalError("There is a file in its old place, so it stays in the computer's trash.")
    try:
        for entry, src in reversed(found):  # the log last: once it is there, everything is
            Path(entry["path"]).parent.mkdir(parents=True, exist_ok=True)
            shutil.move(src, entry["path"])
            trash.forget(entry["name"], paths["trash_dir"])
    except OSError as exc:
        raise RemovalError("It could not be restored. Get it back from the computer's trash.", 500) from exc


def _discard(paths: Paths, entries: list[Entry]) -> None:
    """Delete copies that this module made."""
    for entry in entries:
        if src := _find(paths, entry):
            src.unlink()
            trash.forget(entry["name"], paths["trash_dir"])


# ----------------------------------------------------------------------
# The tools
# ----------------------------------------------------------------------
def _run(*args: str, stdout: IO[bytes] | int = subprocess.DEVNULL) -> bool:
    try:
        done = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=stdout, stderr=subprocess.DEVNULL,
                              timeout=COMMAND_SECONDS, cwd=Path.home())
    except (OSError, subprocess.TimeoutExpired):
        return False
    return done.returncode == 0


def _query(db: Path, sql: str, *values: Any) -> list[tuple]:
    conn = sqlite3.connect(f"{db.as_uri()}?mode=ro", uri=True, timeout=5.0)
    try:
        return conn.execute(sql, values).fetchall()
    finally:
        conn.close()


def _with_children(db: Path, table: str, key: str, parent: str, session: str) -> list[str]:
    """The session and the sessions of its subagents, parents first."""
    rows = _query(db, f"WITH RECURSIVE tree(id, depth) AS (SELECT ?, 0 UNION SELECT {table}.{key}, depth + 1 FROM {table} "
                      f"JOIN tree ON {table}.{parent} = tree.id WHERE depth < 50) SELECT id FROM tree ORDER BY depth", session)
    ids = list(dict.fromkeys(str(r[0]) for r in rows))
    if not all(_ID.fullmatch(i) for i in ids):
        raise RemovalError("The id of this session is not valid.", 400)
    return ids


def _remove_claude(paths: Paths, session: str) -> list[Entry]:
    projects = paths["claude_dir"]
    files = [*projects.glob(f"*/{session}.jsonl"), *projects.glob(f"*/{session}")]
    if projects.name == "projects":  # the other folders in which Claude keeps something for each session
        files += [projects.parent / folder / session for folder in ("file-history", "session-env")]
    return _to_trash(paths, [(p, p) for p in files if os.path.lexists(p)])


def _remove_agy(paths: Paths, session: str) -> list[Entry]:
    base = paths["agy_db"].parent
    try:
        ids = _with_children(paths["agy_db"], "conversation_summaries", "conversation_id", "parent_conversation_id", session)
        logs = {i: log for i in ids if (log := base / "conversations" / f"{i}.db").is_file()}
        if not logs:
            return []
        with tempfile.TemporaryDirectory(prefix=".removal-", dir=paths["data_dir"]) as tmp:
            files = []
            for log in logs.values():
                _copy_db(log, Path(tmp) / log.name)
                files.append((Path(tmp) / log.name, log))
            for i in logs:
                note = base / "annotations" / f"{i}.pbtxt"
                if note.is_file():
                    files.append((Path(shutil.copy2(note, tmp)), note))
            copies = _to_trash(paths, files)
    except (OSError, sqlite3.Error) as exc:
        raise RemovalError("The conversation could not be copied to the computer's trash.", 500) from exc
    try:
        folders = _to_trash(paths, [(p, p) for i in logs if (p := base / "brain" / i).is_dir()])
    except RemovalError:
        _discard(paths, copies)
        raise
    _run("agy", "conversations", "clean", "--yes", *logs)
    left = [log for log in logs.values() if log.is_file()]
    if len(left) == len(logs):
        _discard(paths, copies)
        _move_back(paths, folders)
    if left:
        raise RemovalError("Antigravity did not delete this conversation.", 502)
    return copies + folders


def _copy_db(src: Path, dst: Path) -> None:
    """One file with everything in it, also what is still in the -wal file."""
    source = sqlite3.connect(f"{src.as_uri()}?mode=ro", uri=True, timeout=5.0)
    target = sqlite3.connect(dst)
    try:
        source.backup(target)
    finally:
        target.close()
        source.close()
    shutil.copystat(src, dst)


def _opencode_folders(paths: Paths, ids: list[str]) -> dict[str, str]:
    """{id: folder} of the sessions that opencode has."""
    if not paths["opencode_db"].exists():
        return {}
    marks = ",".join("?" * len(ids))
    try:
        return dict(_query(paths["opencode_db"], f"SELECT id, directory FROM session_v2 WHERE id IN ({marks})", *ids))
    except sqlite3.Error as exc:
        raise RemovalError("opencode's database cannot be read right now. Try again.", 502) from exc


def _remove_opencode(paths: Paths, session: str) -> list[Entry]:
    if not _opencode_folders(paths, [session]):
        return []
    db = paths["opencode_db"]
    try:
        ids = _with_children(db, "session_v2", "id", "parent_id", session)
        folders = _opencode_folders(paths, ids)
        with tempfile.TemporaryDirectory(prefix=".removal-", dir=paths["data_dir"]) as tmp:
            files = []
            for i in ids:
                file = Path(tmp) / f"{i}.json"
                with file.open("wb") as out:
                    os.fchmod(out.fileno(), 0o600)
                    _run("opencode", "session", "export", i, stdout=out)
                if not _is_whole(db, i, file):
                    raise RemovalError("opencode did not export the whole session, so nothing was deleted.", 502)
                files.append((file, paths["data_dir"] / "opencode" / file.name))
            entries = _to_trash(paths, files)
    except (OSError, sqlite3.Error) as exc:
        raise RemovalError("The session could not be copied to the computer's trash.", 500) from exc
    for i, entry in zip(ids, entries):
        entry |= {"session": i, "folder": folders[i]}
    _run("opencode", "session", "delete", session)
    left = _opencode_folders(paths, ids)
    if len(left) == len(ids):
        _discard(paths, entries)
    if left:
        raise RemovalError("opencode did not delete this session.", 502)
    return entries


def _is_whole(db: Path, session: str, file: Path) -> bool:
    try:
        data = json.loads(file.read_bytes())
        messages = data["messages"]
        parts = sum(len(m["content"]) for m in messages if isinstance(m.get("content"), list))
        same = data["info"]["id"] == session
    except (ValueError, KeyError, TypeError, AttributeError):
        return False
    count = "SELECT (SELECT COUNT(*) FROM session_message WHERE session_id = ?1), (SELECT COUNT(*) FROM session_part WHERE session_id = ?1)"
    expected, expected_parts = _query(db, count, session)[0]
    return same and len(messages) == expected and parts >= expected_parts


def _import(paths: Paths, entry: Entry) -> None:
    src = _find(paths, entry)
    file = src or Path(entry["path"])
    if not _opencode_folders(paths, [entry["session"]]):
        _run("opencode", "session", "import", "--directory", entry["folder"], str(file))
        if not _opencode_folders(paths, [entry["session"]]):
            raise RemovalError("opencode did not take the session back. It is still in the computer's trash.", 502)
    if src:
        _discard(paths, [entry])
    else:
        file.unlink(missing_ok=True)
