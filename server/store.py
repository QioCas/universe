"""Persistent history store, destroyed state, background scanner, and query builders."""

from __future__ import annotations

import json
import os
import re
import sqlite3
import tempfile
import threading
import time
import uuid
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from . import board, limits, orca, removal, talk
from . import notes as notes_mod
from .commands import list_commands
from .config import (
    DEFAULT_TITLE,
    OTHER_SYSTEM,
    RENAME_SECONDS,
    SCAN_INTERVAL_SECONDS,
    TINY_AGY_STEPS_THRESHOLD,
    TINY_TOKEN_THRESHOLD,
    TOOLS,
    VALID_RANGES,
    claude_weight,
    display_cwd,
    format_iso,
    get_paths,
    is_excluded_folder,
    new_command,
    now_local,
    parse_timestamp,
    project_folder,
    project_from_folder,
    range_bounds,
    resume_command,
    system_display_name,
    token_units,
)
from .conversation import claude_log, log_folder, read_conversation, signature
from .readers import read_swarm_detail, scan_agy, scan_claude, scan_opencode, scan_swarms, swarm_id

# In the brief that the swarm skill gives to each member: how to post, with its board and its name.
_MEMBER = re.compile(r"swarm\.py post (/.+?) --as ([\w-]+)")

_UPSERT_MESSAGE_SQL = """
INSERT INTO messages (
    key, tool, session, day, time, model, folder,
    input_tokens, output_tokens, reasoning_tokens,
    cache_read_tokens, cache_creation_tokens,
    cache_5m_tokens, cache_1h_tokens
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(key) DO UPDATE SET
    tool=excluded.tool,
    session=excluded.session,
    day=excluded.day,
    time=excluded.time,
    model=excluded.model,
    folder=excluded.folder,
    input_tokens=excluded.input_tokens,
    output_tokens=excluded.output_tokens,
    reasoning_tokens=excluded.reasoning_tokens,
    cache_read_tokens=excluded.cache_read_tokens,
    cache_creation_tokens=excluded.cache_creation_tokens,
    cache_5m_tokens=excluded.cache_5m_tokens,
    cache_1h_tokens=excluded.cache_1h_tokens
WHERE excluded.output_tokens > messages.output_tokens
   OR (
       excluded.output_tokens = messages.output_tokens
       AND (excluded.input_tokens + excluded.reasoning_tokens + excluded.cache_read_tokens + excluded.cache_creation_tokens)
         > (messages.input_tokens + messages.reasoning_tokens + messages.cache_read_tokens + messages.cache_creation_tokens)
   )
"""


def _message_weight(
    tool: str, model: str, input_tokens: int, output_tokens: int, reasoning_tokens: int,
    cache_read_tokens: int, cache_5m_tokens: int, cache_1h_tokens: int, cache_creation_tokens: int,
) -> float:
    """How much one message counts: list price for Claude, the common unit for the others."""
    if tool == "claude":
        return claude_weight(
            model, input_tokens, output_tokens, cache_read_tokens, cache_5m_tokens, cache_1h_tokens
        )[0]
    return token_units(input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_creation_tokens)


NO_LOG = "no log yet"  # "changed" of a session begun here, until its first message


@dataclass
class Begun:
    """A session that the page started. It is listed from the first moment, for as long as this server runs."""

    id: str  # for the page
    real: str  # in the logs
    folder: str
    title: str
    command: str  # starts it, as long as it has no log
    source: str | None  # the session it is a copy of
    started: str


class UniverseStore:
    def __init__(self, paths: dict[str, Path] | None = None):
        self.paths = paths or get_paths()
        self.paths["data_dir"].mkdir(parents=True, exist_ok=True, mode=0o700)
        self._chmod_safe(self.paths["data_dir"], 0o700)
        self._db_lock = threading.RLock()
        self._state_lock = threading.RLock()
        self._scan_lock = threading.Lock()
        self._stop_event = threading.Event()
        self._scan_thread: threading.Thread | None = None

        self._first_scan_done = False
        self._is_scanning = False
        self._last_scan_started = 0.0
        self._last_scan_duration = 0.0
        self._renamed_at = float("-inf")
        self._begun: dict[str, Begun] = {}  # by the id the page has, and by the one in the logs
        self._swarms: dict[str, dict[str, Any]] = {}
        self._swarms_lock = threading.RLock()
        self._members: dict[str, tuple[str, str] | None] = {}  # session id -> (id of its swarm, name in the team)
        self._agy_seen: dict[str, tuple[int, ...]] = {}  # conversation -> file signature
        self._removal_lock = threading.Lock()
        self._trashed_notes: dict[str, list[str]] = {}  # note id -> names in the desktop trash, for undo

        self._init_db()
        self._state = self._load_state()
        self._tighten_permissions()

    @staticmethod
    def _chmod_safe(path: Path, mode: int) -> None:
        try:
            if path.exists():
                os.chmod(path, mode)
        except OSError:
            pass

    def _tighten_permissions(self) -> None:
        """Ensure data_dir is 0700 and DB/state files (including WAL/SHM) are 0600."""
        data_dir = self.paths["data_dir"]
        self._chmod_safe(data_dir, 0o700)
        db = self.paths["history_db"]
        for p in (
            db,
            Path(f"{db}-wal"),
            Path(f"{db}-shm"),
            self.paths["state_json"],
        ):
            self._chmod_safe(p, 0o600)

    # ------------------------------------------------------------------
    # SQLite schema & helpers
    # ------------------------------------------------------------------
    def _connect(self) -> sqlite3.Connection:
        db_path = self.paths["history_db"]
        existed = db_path.exists()
        conn = sqlite3.connect(str(db_path), timeout=15.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        if not existed:
            self._chmod_safe(db_path, 0o600)
        self._chmod_safe(Path(f"{db_path}-wal"), 0o600)
        self._chmod_safe(Path(f"{db_path}-shm"), 0o600)
        return conn

    def _init_db(self) -> None:
        with self._db_lock:
            conn = self._connect()
            try:
                conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS messages (
                        key TEXT PRIMARY KEY,
                        tool TEXT NOT NULL,
                        session TEXT NOT NULL,
                        day TEXT NOT NULL,
                        time TEXT NOT NULL,
                        model TEXT NOT NULL,
                        folder TEXT NOT NULL,
                        input_tokens INTEGER NOT NULL,
                        output_tokens INTEGER NOT NULL,
                        reasoning_tokens INTEGER NOT NULL,
                        cache_read_tokens INTEGER NOT NULL,
                        cache_creation_tokens INTEGER NOT NULL,
                        cache_5m_tokens INTEGER NOT NULL,
                        cache_1h_tokens INTEGER NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS idx_messages_tool_day ON messages(tool, day);
                    CREATE INDEX IF NOT EXISTS idx_messages_day ON messages(day);
                    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(tool, session);

                    CREATE TABLE IF NOT EXISTS sessions (
                        tool TEXT NOT NULL,
                        session TEXT NOT NULL,
                        title TEXT NOT NULL,
                        folder TEXT NOT NULL,
                        started TEXT,
                        last TEXT,
                        steps INTEGER,
                        model TEXT,
                        PRIMARY KEY (tool, session)
                    );

                    CREATE TABLE IF NOT EXISTS claude_titles (
                        session TEXT PRIMARY KEY,
                        title TEXT NOT NULL,
                        kind TEXT NOT NULL,
                        mtime_ns INTEGER NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS claude_message_sessions (
                        key TEXT NOT NULL,
                        session TEXT NOT NULL,
                        PRIMARY KEY (key, session)
                    );
                    CREATE INDEX IF NOT EXISTS idx_cms_key ON claude_message_sessions(key);

                    CREATE TABLE IF NOT EXISTS claude_session_starts (
                        session TEXT PRIMARY KEY,
                        first_time TEXT NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS claude_derived_from (
                        session TEXT NOT NULL,
                        source_session TEXT NOT NULL,
                        PRIMARY KEY (session, source_session)
                    );

                    CREATE TABLE IF NOT EXISTS excluded_sessions (
                        tool TEXT NOT NULL,
                        session TEXT NOT NULL,
                        PRIMARY KEY (tool, session)
                    );

                    CREATE TABLE IF NOT EXISTS scan_state (
                        path TEXT PRIMARY KEY,
                        size INTEGER NOT NULL,
                        mtime_ns INTEGER NOT NULL,
                        offset INTEGER NOT NULL,
                        inode INTEGER NOT NULL,
                        head_hash TEXT NOT NULL DEFAULT '',
                        tail_hash TEXT NOT NULL DEFAULT ''
                    );
                    """
                )
                conn.executescript(limits.SCHEMA)
                conn.execute("UPDATE sessions SET title = ? WHERE title = '(chưa đặt tên)'", (DEFAULT_TITLE,))
                # Migrate older scan_state tables missing hash columns.
                cols = {r[1] for r in conn.execute("PRAGMA table_info(scan_state)").fetchall()}
                if "head_hash" not in cols:
                    conn.execute("ALTER TABLE scan_state ADD COLUMN head_hash TEXT NOT NULL DEFAULT ''")
                if "tail_hash" not in cols:
                    conn.execute("ALTER TABLE scan_state ADD COLUMN tail_hash TEXT NOT NULL DEFAULT ''")
                conn.commit()
            finally:
                conn.close()

    # ------------------------------------------------------------------
    # state.json (destroyed sessions and swarms)
    # ------------------------------------------------------------------
    def _backup_corrupt_state(self, state_path: Path) -> None:
        stamp = now_local().strftime("%Y%m%dT%H%M%S")
        backup = state_path.with_name(f"{state_path.name}.corrupt.{stamp}")
        counter = 1
        while backup.exists():
            counter += 1
            backup = state_path.with_name(f"{state_path.name}.corrupt.{stamp}.{counter}")
        try:
            os.replace(state_path, backup)
            self._chmod_safe(backup, 0o600)
        except OSError:
            pass

    def _load_state(self) -> dict[str, Any]:
        state_path = self.paths["state_json"]
        if not state_path.exists():
            return {"destroyed": {}}
        try:
            data = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self._backup_corrupt_state(state_path)
            return {"destroyed": {}}
        if not isinstance(data, dict):
            self._backup_corrupt_state(state_path)
            return {"destroyed": {}}
        if not isinstance(data.get("destroyed"), dict):
            data["destroyed"] = {}
        return data

    def _save_state(self) -> None:
        state_path = self.paths["state_json"]
        state_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self._chmod_safe(state_path.parent, 0o700)
        payload = json.dumps(self._state, ensure_ascii=False, indent=2) + "\n"
        fd, tmp_name = tempfile.mkstemp(prefix=".state-", suffix=".json", dir=str(state_path.parent))
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_name, state_path)
            self._chmod_safe(state_path, 0o600)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

    def _destroyed_ids(self) -> set[str]:
        with self._state_lock:
            return set(self._state.get("destroyed", {}).keys())

    # ------------------------------------------------------------------
    # Scan callbacks & runner
    # ------------------------------------------------------------------
    def _get_file_state(self, path_str: str) -> tuple[int, int, int, int, str, str] | None:
        with self._db_lock:
            conn = self._connect()
            try:
                row = conn.execute(
                    "SELECT size, mtime_ns, offset, inode, head_hash, tail_hash FROM scan_state WHERE path = ?",
                    (path_str,),
                ).fetchone()
                if row is None:
                    return None
                return int(row[0]), int(row[1]), int(row[2]), int(row[3]), str(row[4] or ""), str(row[5] or "")
            finally:
                conn.close()

    def _get_excluded_claude_sessions(self) -> set[str]:
        with self._db_lock:
            conn = self._connect()
            try:
                rows = conn.execute("SELECT session FROM excluded_sessions WHERE tool = 'claude'").fetchall()
                return {str(r[0]) for r in rows}
            finally:
                conn.close()

    def _commit_claude_file(
        self,
        messages: list[tuple],
        titles: list[tuple[str, str, str, int]],
        msg_sessions: list[tuple[str, str]],
        session_starts: list[tuple[str, str]],
        derived_from: list[tuple[str, str]],
        newly_excluded: set[str],
        scan_state_row: tuple[str, int, int, int, int, str, str],
    ) -> None:
        """Atomically persist all data extracted from one Claude JSONL file plus its scan_state."""
        with self._db_lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN")
                if newly_excluded:
                    excl_params = [("claude", sid) for sid in newly_excluded]
                    conn.executemany(
                        "INSERT OR IGNORE INTO excluded_sessions (tool, session) VALUES (?, ?)",
                        excl_params,
                    )
                    sid_params = [(sid,) for sid in newly_excluded]
                    conn.executemany("DELETE FROM messages WHERE tool = 'claude' AND session = ?", sid_params)
                    conn.executemany("DELETE FROM claude_titles WHERE session = ?", sid_params)
                    conn.executemany("DELETE FROM claude_message_sessions WHERE session = ?", sid_params)
                    conn.executemany("DELETE FROM claude_session_starts WHERE session = ?", sid_params)
                    conn.executemany(
                        "DELETE FROM claude_derived_from WHERE session = ? OR source_session = ?",
                        [(sid, sid) for sid in newly_excluded],
                    )
                if messages:
                    conn.executemany(_UPSERT_MESSAGE_SQL, messages)
                if msg_sessions:
                    conn.executemany(
                        "INSERT OR IGNORE INTO claude_message_sessions (key, session) VALUES (?, ?)",
                        msg_sessions,
                    )
                if session_starts:
                    conn.executemany(
                        """
                        INSERT INTO claude_session_starts (session, first_time)
                        VALUES (?, ?)
                        ON CONFLICT(session) DO UPDATE SET
                            first_time = CASE
                                WHEN excluded.first_time < claude_session_starts.first_time
                                THEN excluded.first_time
                                ELSE claude_session_starts.first_time
                            END
                        """,
                        session_starts,
                    )
                if derived_from:
                    conn.executemany(
                        "INSERT OR IGNORE INTO claude_derived_from (session, source_session) VALUES (?, ?)",
                        derived_from,
                    )
                if titles:
                    conn.executemany(
                        """
                        INSERT INTO claude_titles (session, title, kind, mtime_ns)
                        VALUES (?, ?, ?, ?)
                        ON CONFLICT(session) DO UPDATE SET
                            title=excluded.title,
                            kind=excluded.kind,
                            mtime_ns=excluded.mtime_ns
                        WHERE excluded.mtime_ns >= claude_titles.mtime_ns
                        """,
                        titles,
                    )
                conn.execute(
                    """
                    INSERT INTO scan_state (path, size, mtime_ns, offset, inode, head_hash, tail_hash)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(path) DO UPDATE SET
                        size=excluded.size,
                        mtime_ns=excluded.mtime_ns,
                        offset=excluded.offset,
                        inode=excluded.inode,
                        head_hash=excluded.head_hash,
                        tail_hash=excluded.tail_hash
                    """,
                    scan_state_row,
                )
                conn.commit()
            except Exception:
                conn.rollback()
                raise
            finally:
                conn.close()

    def _reconcile_claude_message_owners(self) -> None:
        """
        Deterministically assign each shared Claude message to its original session:
        1. Prefer an ancestor in claude_derived_from when both sessions appear in the chain.
        2. Otherwise pick the session with the earliest first_time in claude_session_starts.
        3. Final tie-break: smallest session ID string.
        """
        with self._db_lock:
            conn = self._connect()
            try:
                shared_rows = conn.execute(
                    """
                    SELECT key, session FROM claude_message_sessions
                    WHERE key IN (
                        SELECT key FROM claude_message_sessions
                        GROUP BY key
                        HAVING COUNT(DISTINCT session) > 1
                    )
                    """
                ).fetchall()
                if not shared_rows:
                    return

                candidates: dict[str, set[str]] = defaultdict(set)
                for r in shared_rows:
                    candidates[str(r["key"])].add(str(r["session"]))

                starts = {
                    str(r["session"]): str(r["first_time"])
                    for r in conn.execute("SELECT session, first_time FROM claude_session_starts").fetchall()
                }
                derived_map: dict[str, set[str]] = defaultdict(set)
                for r in conn.execute("SELECT session, source_session FROM claude_derived_from").fetchall():
                    derived_map[str(r["session"])].add(str(r["source_session"]))

                def _is_derived_from(child: str, ancestor: str) -> bool:
                    seen = {child}
                    stack = list(derived_map.get(child, ()))
                    while stack:
                        cur = stack.pop()
                        if cur == ancestor:
                            return True
                        if cur in seen:
                            continue
                        seen.add(cur)
                        stack.extend(derived_map.get(cur, ()))
                    return False

                updates: list[tuple[str, str]] = []
                for key, sset in candidates.items():
                    slist = sorted(sset)
                    # Filter out sessions that are derived from another candidate.
                    roots = [
                        s for s in slist if not any(other != s and _is_derived_from(s, other) for other in slist)
                    ]
                    pool = roots if roots else slist
                    winner = min(pool, key=lambda s: (starts.get(s, "9999-12-31T23:59:59+00:00"), s))
                    updates.append((winner, key))

                conn.execute("BEGIN")
                conn.executemany(
                    "UPDATE messages SET session = ? WHERE key = ? AND tool = 'claude' AND session != ?",
                    [(w, k, w) for w, k in updates],
                )
                conn.commit()
            finally:
                conn.close()

    def _upsert_messages(self, rows: list[tuple]) -> None:
        if not rows:
            return
        with self._db_lock:
            conn = self._connect()
            try:
                conn.executemany(_UPSERT_MESSAGE_SQL, rows)
                conn.commit()
            finally:
                conn.close()

    def _upsert_sessions(self, rows: list[tuple]) -> None:
        if not rows:
            return
        with self._db_lock:
            conn = self._connect()
            try:
                conn.executemany(
                    """
                    INSERT INTO sessions (tool, session, title, folder, started, last, steps, model)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(tool, session) DO UPDATE SET
                        title=excluded.title,
                        folder=excluded.folder,
                        started=excluded.started,
                        last=excluded.last,
                        steps=excluded.steps,
                        model=excluded.model
                    """,
                    rows,
                )
                conn.commit()
            finally:
                conn.close()

    def scan_once(self) -> dict[str, Any]:
        """Run a full incremental scan synchronously (thread-safe)."""
        if not self._scan_lock.acquire(blocking=False):
            return {"skipped": True}
        t0 = time.monotonic()
        self._is_scanning = True
        self._last_scan_started = t0
        try:
            claude_stats = scan_claude(
                self.paths["claude_dir"],
                self._get_file_state,
                self._commit_claude_file,
                self._get_excluded_claude_sessions,
            )
            self._reconcile_claude_message_owners()
            opencode_stats = scan_opencode(
                self.paths["opencode_db"],
                self._upsert_messages,
                self._upsert_sessions,
            )
            agy_stats = scan_agy(
                self.paths["agy_db"],
                self._upsert_messages,
                self._upsert_sessions,
                self._agy_seen,
            )
            self._save_weekly_limits()
            self._drop_returned(take_in=True)
            swarms = scan_swarms(self.paths["repos_dir"], home=self.paths["home"])
            self._link_members()
            with self._swarms_lock:
                self._swarms = swarms
            self._tighten_permissions()
            elapsed = time.monotonic() - t0
            self._last_scan_duration = elapsed
            self._first_scan_done = True
            return {
                "duration_s": round(elapsed, 3),
                "claude": claude_stats,
                "opencode": opencode_stats,
                "agy": agy_stats,
                "swarms": len(swarms),
            }
        finally:
            self._is_scanning = False
            self._scan_lock.release()

    def _link_members(self) -> None:
        """Find the sessions that a swarm started: the first message tells a member its board and its name.

        That message never changes, so each session is read once.
        """
        with self._db_lock:
            conn = self._connect()
            try:
                rows = conn.execute("SELECT tool, session FROM messages UNION SELECT tool, session FROM sessions").fetchall()
            finally:
                conn.close()
        known = self._members.keys() | self._destroyed_ids()
        for tool, session in rows:
            if f"{tool}:{session}" in known:
                continue
            chat = read_conversation(self.paths, tool, session, 1)
            if chat and chat["messages"]:
                told = _MEMBER.search(chat["messages"][0].get("text") or "")
                self._members[f"{tool}:{session}"] = (swarm_id(Path(told[1])), told[2]) if told and told[2] != "boss" else None

    def _save_weekly_limits(self) -> None:
        windows = limits.read_weekly()
        if not windows:
            return
        with self._db_lock:
            conn = self._connect()
            try:
                limits.save_weekly(conn, windows)
                conn.commit()
            finally:
                conn.close()

    def start_background_scan(self) -> None:
        if self._scan_thread and self._scan_thread.is_alive():
            return
        self._last_scan_started = time.monotonic()
        t = threading.Thread(target=self.scan_once, name="universe-scan", daemon=True)
        t.start()
        self._scan_thread = t

    def maybe_trigger_scan(self) -> None:
        if self._stop_event.is_set() or self._is_scanning:
            return
        if time.monotonic() - self._last_scan_started >= SCAN_INTERVAL_SECONDS:
            self.start_background_scan()

    def read_new_name(self) -> None:
        """After /rename: read the logs before the page gets its answer, not some time after it."""
        if time.monotonic() - self._renamed_at < RENAME_SECONDS:
            self.start_background_scan()
            self._scan_thread.join(timeout=5.0)

    def stop(self) -> None:
        self._stop_event.set()
        if self._scan_thread and self._scan_thread.is_alive():
            self._scan_thread.join(timeout=5.0)

    @property
    def first_scan_in_progress(self) -> bool:
        return not self._first_scan_done

    # ------------------------------------------------------------------
    # Aggregation helpers
    # ------------------------------------------------------------------
    def _load_messages(self, start_day: str | None, end_day: str) -> list[sqlite3.Row]:
        with self._db_lock:
            conn = self._connect()
            try:
                if start_day is None:
                    return conn.execute("SELECT * FROM messages WHERE day <= ?", (end_day,)).fetchall()
                return conn.execute(
                    "SELECT * FROM messages WHERE day >= ? AND day <= ?",
                    (start_day, end_day),
                ).fetchall()
            finally:
                conn.close()

    def _load_sessions_meta(
        self,
    ) -> tuple[dict[tuple[str, str], sqlite3.Row], dict[str, str], dict[tuple[str, str], str]]:
        with self._db_lock:
            conn = self._connect()
            try:
                s_rows = conn.execute("SELECT * FROM sessions").fetchall()
                t_rows = conn.execute("SELECT session, title FROM claude_titles").fetchall()
                b_rows = conn.execute(
                    "SELECT tool, session, MIN(time) AS first_time FROM messages GROUP BY tool, session"
                ).fetchall()
            finally:
                conn.close()
        sess_map = {(r["tool"], r["session"]): r for r in s_rows}
        title_map = {r["session"]: r["title"] for r in t_rows}
        first_times = {(r["tool"], r["session"]): str(r["first_time"]) for r in b_rows}
        return sess_map, title_map, first_times

    def _aggregate_token_sessions(
        self,
        messages: list[sqlite3.Row],
        sess_meta: dict[tuple[str, str], sqlite3.Row],
        claude_titles: dict[str, str],
        overall_first_times: dict[tuple[str, str], str],
    ) -> dict[tuple[str, str], dict[str, Any]]:
        home = self.paths["home"]
        per_session: dict[tuple[str, str], dict[str, Any]] = {}
        tool_totals = {tool: 0.0 for tool in TOOLS}

        for m in messages:
            tool = m["tool"]
            if tool not in tool_totals:
                continue
            sid = m["session"]
            t_iso = m["time"]
            model = m["model"]
            folder = m["folder"]
            in_t = int(m["input_tokens"])
            out_t = int(m["output_tokens"])
            reas_t = int(m["reasoning_tokens"])
            c_read = int(m["cache_read_tokens"])
            c_write = int(m["cache_creation_tokens"])
            c5 = int(m["cache_5m_tokens"])
            c1h = int(m["cache_1h_tokens"])

            w = _message_weight(tool, model, in_t, out_t, reas_t, c_read, c5, c1h, c_write)

            tool_totals[tool] += w

            skey = (tool, sid)
            s = per_session.get(skey)
            if s is None:
                s = {
                    "tool": tool,
                    "session": sid,
                    "turns": 0,
                    "weight": 0.0,
                    "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache_read": 0, "cache_write": 0},
                    "started": t_iso,
                    "last": t_iso,
                    "folders": Counter(),
                    "models": Counter(),
                }
                per_session[skey] = s
            s["turns"] += 1
            s["weight"] += w
            s["tokens"]["input"] += in_t
            s["tokens"]["output"] += out_t
            s["tokens"]["reasoning"] += reas_t
            s["tokens"]["cache_read"] += c_read
            s["tokens"]["cache_write"] += c_write
            if t_iso < s["started"]:
                s["started"] = t_iso
            if t_iso > s["last"]:
                s["last"] = t_iso
            s["folders"][folder] += 1
            s["models"][model] += 1

        for (tool, sid), s in per_session.items():
            meta = sess_meta.get((tool, sid))
            # Use true overall session start time, not just the first message in range.
            true_first = overall_first_times.get((tool, sid))
            if true_first and true_first < s["started"]:
                s["started"] = true_first
            if meta is not None and meta["started"] and str(meta["started"]) < s["started"]:
                s["started"] = str(meta["started"])

            if tool == "claude":
                folder = s["folders"].most_common(1)[0][0] if s["folders"] else ""
                title = claude_titles.get(sid) or DEFAULT_TITLE
            else:
                folder = meta["folder"] if meta is not None else (s["folders"].most_common(1)[0][0] if s["folders"] else "")
                title = meta["title"] if meta is not None and meta["title"] else DEFAULT_TITLE
            primary_model = s["models"].most_common(1)[0][0] if s["models"] else (meta["model"] if meta else "unknown")
            s["folder"] = folder
            s["cwd"] = display_cwd(folder, home=home)
            s["system"] = project_from_folder(folder, home=home)
            s["title"] = title
            s["model"] = primary_model
            s["id"] = f"{tool}:{sid}"
            total_w = tool_totals[tool]
            s["share"] = (s["weight"] / total_w) if total_w > 0 else 0.0

        return per_session

    # ------------------------------------------------------------------
    # Public API queries
    # ------------------------------------------------------------------
    def get_universe(self, range_name: str = "7d") -> dict[str, Any]:
        if range_name not in VALID_RANGES:
            range_name = "7d"
        today = now_local().date()
        start_day, end_day = range_bounds(range_name, today=today)
        self._drop_returned()
        destroyed = self._destroyed_ids()
        home = self.paths["home"]

        messages = self._load_messages(start_day, end_day)
        sess_meta, claude_titles, overall_first_times = self._load_sessions_meta()
        per_session = self._aggregate_token_sessions(messages, sess_meta, claude_titles, overall_first_times)

        planets: list[dict[str, Any]] = []

        for s in per_session.values():
            if s["tool"] == "agy":
                continue  # below: agy sessions are chosen by their number of steps
            pid = s["id"]
            if pid in destroyed:
                continue
            out_reas = s["tokens"]["output"] + s["tokens"]["reasoning"]
            # Scripts leave many tiny opencode sessions; a tiny Claude one is a chat that just began.
            if s["tool"] != "claude" and out_reas < TINY_TOKEN_THRESHOLD:
                continue
            planets.append(
                {
                    "id": pid,
                    "kind": "session",
                    "title": s["title"],
                    "system": s["system"],
                    "started": s["started"],
                    "last": s["last"],
                    "moons": [],
                    "tool": s["tool"],
                    "cwd": s["cwd"],
                    "model": s["model"],
                    "turns": s["turns"],
                    "tokens": s["tokens"],
                    "steps": None,
                    "weight": s["weight"],
                    "share": s["share"],
                }
            )

        for (tool, sid), meta in sess_meta.items():
            if tool != "agy":
                continue
            pid = f"agy:{sid}"
            if pid in destroyed:
                continue
            steps = int(meta["steps"] or 0)
            if steps < TINY_AGY_STEPS_THRESHOLD:
                continue
            last_iso = meta["last"] or meta["started"]
            if not last_iso:
                continue
            last_dt = parse_timestamp(last_iso)
            if last_dt is None:
                continue
            last_day = last_dt.date().isoformat()
            if start_day is not None and (last_day < start_day or last_day > end_day):
                continue
            if start_day is None and last_day > end_day:
                continue
            folder = meta["folder"] or ""
            used = per_session.get(("agy", sid))
            planets.append(
                {
                    "id": pid,
                    "kind": "session",
                    "title": meta["title"] or DEFAULT_TITLE,
                    "system": project_from_folder(folder, home=home),
                    "started": meta["started"] or last_iso,
                    "last": last_iso,
                    "moons": [],
                    "tool": "agy",
                    "cwd": display_cwd(folder, home=home),
                    "model": used["model"] if used else None,
                    "turns": used["turns"] if used else 0,
                    "tokens": used["tokens"] if used else None,
                    "steps": steps,
                    "weight": used["weight"] if used else None,
                    "share": used["share"] if used else None,
                }
            )

        with self._swarms_lock:
            swarms_snapshot = list(self._swarms.values())
        for sw in swarms_snapshot:
            if sw["id"] in destroyed:
                continue
            last_dt = parse_timestamp(sw["last"])
            if last_dt is not None:
                last_day = last_dt.date().isoformat()
                if start_day is not None and (last_day < start_day or last_day > end_day):
                    continue
            planets.append(
                {
                    "id": sw["id"],
                    "kind": "swarm",
                    "title": sw["title"],
                    "system": sw["system"],
                    "started": sw["started"],
                    "last": sw["last"],
                    "moons": sw["moons"],
                    "board_path": sw["board_path"],
                    "level": sw["level"],
                    "posts_count": sw["posts_count"],
                }
            )

        # A member of a team stands with its swarm, in the project of the swarm.
        projects = {p["id"]: p["system"] for p in planets if p["kind"] == "swarm"}
        for p in planets:
            if p["kind"] == "session":
                team, name = self._members.get(p["id"]) or (None, None)
                p["swarm"] = {"id": team, "member": name} if team else None
                p["system"] = projects.get(team, p["system"])

        listed = {p["id"]: p for p in planets}
        for page_id, begun in list(self._begun.items()):
            if page_id != begun.id or (real := self._real(page_id)) in destroyed:
                continue
            if real in listed:
                listed[real]["id"] = begun.id  # the page goes on with the id it got first
                continue
            tool, _, session = real.partition(":")
            title = (self._session_folder(tool, session) or ("", DEFAULT_TITLE))[1]
            planets.append(
                {
                    "id": begun.id, "kind": "session", "title": begun.title if title == DEFAULT_TITLE else title,
                    "system": project_from_folder(begun.folder, home=home), "started": begun.started, "last": begun.started,
                    "moons": [], "tool": tool, "cwd": display_cwd(begun.folder, home=home), "model": None, "turns": 0,
                    "tokens": None, "steps": None, "weight": None, "share": None, "swarm": None,
                }
            )

        # Match note systems case-insensitively against existing system ids and display names
        # (plus "khác", the Vietnamese name used before) without modifying the note files on disk.
        canonical_systems: dict[str, str] = {"khác": OTHER_SYSTEM, OTHER_SYSTEM.casefold(): OTHER_SYSTEM}
        for p in planets:
            psys = p.get("system")
            if psys:
                canonical_systems[psys.casefold()] = psys
                canonical_systems[system_display_name(psys).casefold()] = psys

        for note in notes_mod.list_notes(self.paths["ideas_dir"]):
            nsys = note.get("system")
            if isinstance(nsys, str) and nsys:
                key = nsys.casefold()
                if key in canonical_systems:
                    note["system"] = canonical_systems[key]
                else:
                    canonical_systems[key] = nsys
                    canonical_systems[system_display_name(nsys).casefold()] = nsys
            planets.append(note)

        sys_ids = sorted({p["system"] for p in planets if p.get("system")})
        systems = [{"id": sid, "name": system_display_name(sid)} for sid in sys_ids]

        result: dict[str, Any] = {
            "generated_at": format_iso(now_local()),
            "range": range_name,
            "systems": systems,
            "planets": planets,
        }
        if self.first_scan_in_progress:
            result["scanning"] = True
        return result

    def get_stats(self) -> dict[str, Any]:
        """Tokens of every day with use, per tool and model, and how much of a weekly limit they were."""
        with self._db_lock:
            conn = self._connect()
            try:
                week = limits.weekly_limits(conn, format_iso(now_local()))
                rows = conn.execute(
                    """
                    SELECT day, tool, model, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
                           SUM(reasoning_tokens) AS reasoning, SUM(cache_read_tokens) AS cache_read,
                           SUM(cache_creation_tokens) AS cache_write
                    FROM messages GROUP BY day, tool, model ORDER BY day, tool, model
                    """
                ).fetchall()
            finally:
                conn.close()
        today = now_local().date().isoformat()
        days: dict[str, dict[str, Any]] = {}
        unknown_models: set[str] = set()
        for r in rows:
            tool = r["tool"]
            if tool not in TOOLS or r["day"] > today:
                continue
            tokens = {k: int(r[k]) for k in ("input", "output", "reasoning", "cache_read", "cache_write")}
            units = token_units(*tokens.values())
            if tool == "claude" and claude_weight(r["model"], 0, 0, 0, 0, 0)[1]:
                unknown_models.add(r["model"])
            total = sum(tokens.values())
            full = (week.get(tool) or {}).get("week_tokens")
            used = total / full if full else None
            day = days.setdefault(r["day"], {"date": r["day"], "units": 0.0, "tools": {}})
            entry = day["tools"].setdefault(
                tool,
                {
                    "units": 0.0, "used": 0.0 if full else None,
                    "tokens": dict.fromkeys(tokens, 0), "models": [],
                },
            )
            day["units"] += units
            entry["units"] += units
            if used is not None:
                entry["used"] += used
            for key, value in tokens.items():
                entry["tokens"][key] += value
            entry["models"].append({"model": r["model"], "units": units, "used": used, "tokens": total})
        return {
            "today": today, "week": week, "days": list(days.values()), "unknown_models": sorted(unknown_models),
        }

    def _session_folder(self, tool: str, session: str) -> tuple[str, str] | None:
        """(folder, title) of a session this app knows; excluded sessions were never stored."""
        with self._db_lock:
            conn = self._connect()
            try:
                if tool == "claude":
                    row = conn.execute(
                        "SELECT folder FROM messages WHERE tool = 'claude' AND session = ? "
                        "GROUP BY folder ORDER BY COUNT(*) DESC LIMIT 1",
                        (session,),
                    ).fetchone()
                    title = conn.execute("SELECT title FROM claude_titles WHERE session = ?", (session,)).fetchone()
                else:
                    row = title = conn.execute(
                        "SELECT folder, title FROM sessions WHERE tool = ? AND session = ?", (tool, session)
                    ).fetchone()
            finally:
                conn.close()
        if row is None and (begun := self._begun.get(f"{tool}:{session}")):
            return begun.folder, begun.title
        if row is None or is_excluded_folder(row["folder"]):
            return None
        return row["folder"], (title["title"] if title else "") or DEFAULT_TITLE

    def get_conversation(self, item_id: str, before: int | None = None) -> dict[str, Any] | None:
        item_id = self._real(item_id)
        tool, _, session = item_id.partition(":")
        if tool not in TOOLS or self._session_folder(tool, session) is None:
            return None
        changed = signature(self.paths, tool, session)  # first: what is written meanwhile must count as a change
        chat = read_conversation(self.paths, tool, session, before)
        if chat is None and changed is None and (begun := self._begun.get(item_id)):
            source = begun.source and read_conversation(self.paths, tool, begun.source, before)  # what the copy will hold
            return (source or {"messages": [], "start": 0, "total": 0}) | {"changed": NO_LOG}
        return None if chat is None else chat | {"changed": changed}

    def get_commands(self, item_id: str) -> list[dict[str, str]] | None:
        tool, _, session = self._real(item_id).partition(":")
        known = self._session_folder(tool, session) if tool in TOOLS else None
        return None if known is None else list_commands(self.paths, tool, known[0] or str(self.paths["home"]))

    def _resume(self, item_id: str) -> tuple[str, str, str, str, str]:
        """(tool, session, folder, title, command) to continue a session. The command never comes from the page."""
        tool, _, session = item_id.partition(":")
        known = self._session_folder(tool, session) if tool in TOOLS else None
        if known is None or self._trashed(item_id):
            raise KeyError(item_id)
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", session):
            raise orca.OrcaError("The id of this session is not valid.")  # a leading - would be an option
        folder, title = known
        if tool == "claude" and (log := claude_log(self.paths["claude_dir"], session)):
            folder = log_folder(log) or folder  # Claude finds it only from the folder it was started in
        if folder and not Path(folder).is_dir():
            raise orca.OrcaError(f"The folder {display_cwd(folder, home=self.paths['home'])} is no longer on this computer.")
        folder = folder or str(self.paths["home"])
        if not folder.isprintable():
            raise orca.OrcaError("The folder name of this session has characters that cannot be used in a command.")
        # Without a log there is nothing to resume: a tab that was closed starts the same way again.
        command = self._begun[item_id].command if self._is_empty(item_id) else resume_command(tool, folder, session)
        return tool, session, folder, title, command

    def open_session(self, item_id: str) -> str | None:
        """Show a session in Orca; returns the workspace name if a new tab was needed."""
        return talk.show(*self._resume(self._real(item_id)))

    def _begin(self, tool: str, session: str, folder: str, title: str, command: str, source: str | None = None,
               opened: str | None = None) -> dict[str, Any]:
        """List a session that no scan has found yet. Its tab opens behind the others: the user goes on in the page."""
        if opened is None:
            opened, handle = orca.open_terminal(command, folder, title, focus=False)
            talk.remember(tool, session, handle)
        begun = Begun(f"{tool}:{session}", f"{tool}:{session}", folder, title, command, source, format_iso(now_local()))
        self._begun[begun.id] = begun
        return {"id": begun.id, "opened": opened}

    def _real(self, item_id: str) -> str:
        """The id in the logs of what the page calls item_id. They differ only for an agy conversation begun here."""
        begun = self._begun.get(item_id)
        if begun is None:
            return item_id
        tool, _, session = begun.real.partition(":")
        if session.startswith(talk.UNNAMED) and (shown := talk.agy_in_tab(session)):
            talk.rename(tool, session, shown)
            begun.real = f"{tool}:{shown}"
            self._begun[begun.real] = begun
        return begun.real

    def _is_empty(self, item_id: str) -> bool:
        """Begun here, and without a log until its first message."""
        return item_id in self._begun and signature(self.paths, *item_id.split(":", 1)) is None

    def fork_session(self, item_id: str) -> dict[str, Any]:
        """Open a copy of a session, which stays as it is; returns {"id", "opened"}: the copy and the workspace name."""
        item_id = self._real(item_id)
        tool, source, folder, title, command = self._resume(item_id)
        if self._is_empty(item_id):
            raise talk.TalkError("This session has no messages to copy yet.")
        title = f"{title[:50]} (fork)"
        if tool == "claude":
            session = str(uuid.uuid4())
            command += f" --fork-session --session-id {session}"
        elif tool == "opencode":
            session = talk.opencode_session(folder, source)
            command = resume_command(tool, folder, session)
        else:
            session, opened = talk.fork_agy(source, folder, title, command)
            return self._begin(tool, session, folder, title, resume_command(tool, folder, session), opened=opened)
        return self._begin(tool, session, folder, title, command, source)

    def new_session(self, system: str, tool: str) -> dict[str, Any]:
        """Open an empty session in the folder of a project; returns {"id", "opened"}: it and the workspace name."""
        if tool not in TOOLS or system not in {s["id"] for s in self.get_universe("all")["systems"]}:
            raise KeyError(system)
        place = project_folder(system, home=self.paths["home"])
        if place is None or not place.is_dir() or not str(place).isprintable():
            raise orca.OrcaError("The folder of this project was not found.")
        folder = str(place)
        command = new_command(tool, folder)
        if tool == "claude":
            session = str(uuid.uuid4())
            command += f" --session-id {session}"
        elif tool == "opencode":
            session = talk.opencode_session(folder)
            command = resume_command(tool, folder, session)
        else:
            session = talk.UNNAMED + uuid.uuid4().hex
        return self._begin(tool, session, folder, "New chat", command)

    def post_to_session(self, item_id: str, text: str) -> str | None:
        """Write to a session in Orca; returns the workspace name if a new tab was needed."""
        opened = talk.send(*self._resume(self._real(item_id)), text)
        if text.startswith("/rename "):
            self._renamed_at = time.monotonic()
        return opened

    def get_session_state(self, item_id: str) -> dict[str, Any] | None:
        """What changes while a conversation is on the screen: {"changed", "state"}."""
        item_id = self._real(item_id)
        tool, _, session = item_id.partition(":")
        if tool not in TOOLS or self._session_folder(tool, session) is None:
            return None
        changed = signature(self.paths, tool, session) or (NO_LOG if item_id in self._begun else None)
        return None if changed is None else {"changed": changed, "state": talk.state(tool, session)}

    def post_to_swarm(self, swarm_id: str, text: str, new_boss: bool = False) -> dict[str, Any]:
        with self._swarms_lock:
            summary = self._swarms.get(swarm_id)
        if summary is None or not (Path(summary["abs_path"]) / "state.json").is_file():
            raise KeyError(swarm_id)
        return board.post_message(Path(summary["abs_path"]), text, self.paths["claude_dir"], new_boss)

    def get_swarm(self, swarm_id: str) -> dict[str, Any] | None:
        normalized = swarm_id if swarm_id.startswith("swarm:") else f"swarm:{swarm_id}"
        with self._swarms_lock:
            sw = self._swarms.get(normalized)
        if sw is None:
            return None
        try:
            detail = read_swarm_detail(sw)
        except (OSError, ValueError):
            return None
        try:
            detail["live"] = board.live_status(Path(sw["abs_path"]), detail["posts"])
        except (board.BoardError, AttributeError, TypeError, ValueError):  # the last three: a format we do not know
            detail["live"] = None
        return detail

    def destroy_item(self, item_id: str) -> bool | None:
        """Move a note, a session or a swarm run to the desktop trash.

        False if there was no log left to move, None for a session begun here that has no message yet.
        """
        if not isinstance(item_id, str) or ":" not in item_id:
            raise ValueError("The id is not valid.")
        item_id = self._real(item_id)
        kind, _, key = item_id.partition(":")
        if self._is_empty(item_id):
            talk.close(kind, key)
            begun = self._begun[item_id]
            self._begun = {k: b for k, b in self._begun.items() if b is not begun}
            return None
        if kind == "note":
            name = notes_mod.destroy_note(self.paths["ideas_dir"], key, self.paths["trash_dir"])
            self._trashed_notes.setdefault(item_id, []).append(name)
            return True
        if kind != "swarm" and kind not in TOOLS:
            raise ValueError("The id is not valid.")
        with self._removal_lock:
            if self._trashed(item_id):
                return True  # asked twice
            if kind == "swarm":
                with self._swarms_lock:
                    summary = self._swarms.get(item_id)
                if summary is None:
                    raise KeyError("Swarm run not found.")
                title = summary["title"]
                trashed = removal.remove_board(self.paths, Path(summary["abs_path"]))
            else:
                known = self._session_folder(kind, key)
                if known is None:
                    raise KeyError("Session not found.")
                title = known[1]
                trashed = removal.remove_session(self.paths, kind, key)
            with self._state_lock:
                self._state.setdefault("destroyed", {})[item_id] = {
                    "id": item_id,
                    "kind": "swarm" if kind == "swarm" else "session",
                    "title": title,
                    "destroyed_at": format_iso(now_local()),
                    "trashed": trashed,
                }
                self._save_state()
        return bool(trashed)

    def _trashed(self, item_id: str) -> list[dict[str, str]]:
        with self._state_lock:
            return self._state.get("destroyed", {}).get(item_id, {}).get("trashed") or []

    def _drop_returned(self, take_in: bool = False) -> None:
        """What the user got back from the desktop trash is not destroyed any more."""
        for item_id in self._destroyed_ids():
            entries, tool = self._trashed(item_id), item_id.partition(":")[0]
            try:
                if take_in and tool == "opencode" and entries and removal.exported(entries):
                    with self._removal_lock:
                        removal.put_back(self.paths, tool, entries)
                if not removal.is_back(self.paths, tool, entries):
                    continue
            except removal.RemovalError:
                continue
            with self._state_lock:
                if self._state["destroyed"].get(item_id, {}).get("trashed") == entries:
                    del self._state["destroyed"][item_id]
                    self._save_state()

    def restore_item(self, item_id: str) -> None:
        if not isinstance(item_id, str) or ":" not in item_id:
            raise ValueError("The id is not valid.")
        item_id = self._real(item_id)
        if item_id.startswith("note:"):
            stem = item_id[len("note:") :]
            names = self._trashed_notes.get(item_id)
            if not names:
                raise KeyError("Get this note back from the computer's trash.")
            try:
                notes_mod.restore_note(self.paths["ideas_dir"], stem, self.paths["trash_dir"], names[-1])
            except notes_mod.NoteError as exc:
                if exc.status == 404:
                    names.pop()  # gone from the trash: the next undo tries the one before it
                raise
            names.pop()
            return
        with self._removal_lock:
            if item_id not in self._destroyed_ids():
                raise KeyError("This item is not deleted.")
            if entries := self._trashed(item_id):
                removal.put_back(self.paths, item_id.partition(":")[0], entries)
            with self._state_lock:
                self._state["destroyed"].pop(item_id, None)
                self._save_state()
        if item_id.startswith("swarm:"):
            swarms = scan_swarms(self.paths["repos_dir"], home=self.paths["home"])
            with self._swarms_lock:
                self._swarms = swarms

    def get_trash(self) -> dict[str, Any]:
        """Destroyed sessions and swarm runs that can come back. Notes have only the desktop trash."""
        self._drop_returned()
        items: list[dict[str, Any]] = []
        with self._state_lock:
            for item_id, info in self._state.get("destroyed", {}).items():
                trashed = info.get("trashed") or []
                if trashed and not removal.in_trash(self.paths, trashed):
                    continue  # the user emptied the trash
                items.append(
                    {
                        "id": item_id,
                        "kind": info.get("kind", "session"),
                        "title": info.get("title", item_id),
                        "destroyed_at": info.get("destroyed_at", ""),
                        "in_trash": bool(trashed),
                    }
                )
        items.sort(key=lambda x: x.get("destroyed_at") or "", reverse=True)
        return {"items": items}
