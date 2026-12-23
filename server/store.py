"""Persistent history store, destroyed state, background scanner, and query builders."""

from __future__ import annotations

import datetime as dt
import json
import os
import sqlite3
import tempfile
import threading
import time
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

from . import notes as notes_mod
from .config import (
    DEFAULT_TITLE,
    SCAN_INTERVAL_SECONDS,
    TINY_AGY_STEPS_THRESHOLD,
    TINY_TOKEN_THRESHOLD,
    VALID_RANGES,
    claude_weight,
    display_cwd,
    format_iso,
    get_paths,
    now_local,
    opencode_weight,
    parse_timestamp,
    project_from_folder,
    range_bounds,
    resume_command,
    system_display_name,
)
from .readers import read_swarm_detail, scan_agy, scan_claude, scan_opencode, scan_swarms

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
        self._swarms: dict[str, dict[str, Any]] = {}
        self._swarms_lock = threading.RLock()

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
    # state.json (destroyed sessions/swarms + note destroyed_at records)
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
            return {"destroyed": {}, "destroyed_notes": {}}
        try:
            data = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self._backup_corrupt_state(state_path)
            return {"destroyed": {}, "destroyed_notes": {}}
        if not isinstance(data, dict):
            self._backup_corrupt_state(state_path)
            return {"destroyed": {}, "destroyed_notes": {}}
        if not isinstance(data.get("destroyed"), dict):
            data["destroyed"] = {}
        if not isinstance(data.get("destroyed_notes"), dict):
            data["destroyed_notes"] = {}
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
                self._upsert_sessions,
            )
            swarms = scan_swarms(self.paths["repos_dir"], home=self.paths["home"])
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

    def start_background_scan(self) -> None:
        if self._scan_thread and self._scan_thread.is_alive():
            return
        self._last_scan_started = time.monotonic()
        t = threading.Thread(target=self.scan_once, name="universe-scan", daemon=True)
        self._scan_thread = t
        t.start()

    def maybe_trigger_scan(self) -> None:
        if self._stop_event.is_set() or self._is_scanning:
            return
        if time.monotonic() - self._last_scan_started >= SCAN_INTERVAL_SECONDS:
            self.start_background_scan()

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
    ) -> dict[str, Any]:
        home = self.paths["home"]
        per_session: dict[tuple[str, str], dict[str, Any]] = {}
        day_tool: dict[tuple[str, str], dict[str, Any]] = {}
        model_tool: dict[tuple[str, str], dict[str, Any]] = {}
        tool_totals = {"claude": 0.0, "opencode": 0.0}
        unknown_models: set[str] = set()

        for m in messages:
            tool = m["tool"]
            if tool not in ("claude", "opencode"):
                continue
            sid = m["session"]
            day = m["day"]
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

            if tool == "claude":
                w, is_unk = claude_weight(model, in_t, out_t, c_read, c5, c1h)
                if is_unk:
                    unknown_models.add(model)
            else:
                w = opencode_weight(in_t, out_t, reas_t, c_read, c_write)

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

            dkey = (day, tool)
            d = day_tool.get(dkey)
            if d is None:
                d = {
                    "weight": 0.0,
                    "messages": 0,
                    "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache_read": 0, "cache_write": 0},
                }
                day_tool[dkey] = d
            d["weight"] += w
            d["messages"] += 1
            d["tokens"]["input"] += in_t
            d["tokens"]["output"] += out_t
            d["tokens"]["reasoning"] += reas_t
            d["tokens"]["cache_read"] += c_read
            d["tokens"]["cache_write"] += c_write

            mkey = (tool, model)
            mb = model_tool.get(mkey)
            if mb is None:
                mb = {"weight": 0.0, "messages": 0}
                model_tool[mkey] = mb
            mb["weight"] += w
            mb["messages"] += 1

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
            s["resume"] = resume_command(tool, folder, sid)
            total_w = tool_totals[tool]
            s["share"] = (s["weight"] / total_w) if total_w > 0 else 0.0

        return {
            "sessions": per_session,
            "day_tool": day_tool,
            "model_tool": model_tool,
            "tool_totals": tool_totals,
            "unknown_models": sorted(unknown_models),
        }

    # ------------------------------------------------------------------
    # Public API queries
    # ------------------------------------------------------------------
    def get_universe(self, range_name: str = "7d") -> dict[str, Any]:
        if range_name not in VALID_RANGES:
            range_name = "7d"
        today = now_local().date()
        start_day, end_day = range_bounds(range_name, today=today)
        destroyed = self._destroyed_ids()
        home = self.paths["home"]

        messages = self._load_messages(start_day, end_day)
        sess_meta, claude_titles, overall_first_times = self._load_sessions_meta()
        agg = self._aggregate_token_sessions(messages, sess_meta, claude_titles, overall_first_times)

        planets: list[dict[str, Any]] = []

        for s in agg["sessions"].values():
            pid = s["id"]
            if pid in destroyed:
                continue
            out_reas = s["tokens"]["output"] + s["tokens"]["reasoning"]
            if out_reas < TINY_TOKEN_THRESHOLD:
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
                    "resume": s["resume"],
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
                    "model": meta["model"],
                    "turns": steps,
                    "tokens": None,
                    "steps": steps,
                    "weight": None,
                    "share": None,
                    "resume": resume_command("agy", folder, sid),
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

        # Match note systems case-insensitively against existing system ids and display names
        # (plus "khác" -> "Khác") without modifying the note files on disk.
        canonical_systems: dict[str, str] = {"khác": "Khác"}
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

    def get_stats(self, range_name: str = "7d") -> dict[str, Any]:
        if range_name not in VALID_RANGES:
            range_name = "7d"
        today = now_local().date()
        start_day, end_day = range_bounds(range_name, today=today)
        home = self.paths["home"]

        messages = self._load_messages(start_day, end_day)
        sess_meta, claude_titles, overall_first_times = self._load_sessions_meta()
        agg = self._aggregate_token_sessions(messages, sess_meta, claude_titles, overall_first_times)

        agy_by_day: dict[str, dict[str, int]] = defaultdict(lambda: {"sessions": 0, "steps": 0})
        agy_systems: dict[str, int] = defaultdict(int)
        earliest_day: str | None = None

        for m in messages:
            if earliest_day is None or m["day"] < earliest_day:
                earliest_day = m["day"]

        for (tool, sid), meta in sess_meta.items():
            if tool != "agy":
                continue
            last_dt = parse_timestamp(meta["last"] or meta["started"])
            if last_dt is None:
                continue
            d = last_dt.date().isoformat()
            if start_day is not None and (d < start_day or d > end_day):
                continue
            if d > end_day:
                continue
            if earliest_day is None or d < earliest_day:
                earliest_day = d
            steps = int(meta["steps"] or 0)
            agy_by_day[d]["sessions"] += 1
            agy_by_day[d]["steps"] += steps
            sys_id = project_from_folder(meta["folder"] or "", home=home)
            agy_systems[sys_id] += 1

        if start_day is None:
            s_date = dt.date.fromisoformat(earliest_day) if earliest_day else today
        else:
            s_date = dt.date.fromisoformat(start_day)
        days: list[dict[str, Any]] = []
        day_tool = agg["day_tool"]
        tool_totals = agg["tool_totals"]
        cur = s_date
        while cur <= today:
            d_str = cur.isoformat()
            entry: dict[str, Any] = {"date": d_str}
            for tool in ("claude", "opencode"):
                bucket = day_tool.get((d_str, tool))
                if bucket is None:
                    entry[tool] = {
                        "weight": 0.0,
                        "share": 0.0,
                        "messages": 0,
                        "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache_read": 0, "cache_write": 0},
                    }
                else:
                    tw = tool_totals[tool]
                    entry[tool] = {
                        "weight": bucket["weight"],
                        "share": (bucket["weight"] / tw) if tw > 0 else 0.0,
                        "messages": bucket["messages"],
                        "tokens": dict(bucket["tokens"]),
                    }
            agy_d = agy_by_day.get(d_str)
            entry["agy"] = {"sessions": agy_d["sessions"], "steps": agy_d["steps"]} if agy_d else {"sessions": 0, "steps": 0}
            days.append(entry)
            cur += dt.timedelta(days=1)

        sessions_out: list[dict[str, Any]] = []
        for tool in ("claude", "opencode"):
            group = [s for s in agg["sessions"].values() if s["tool"] == tool]
            group.sort(key=lambda x: (-x["share"], -x["weight"], x["id"]))
            for s in group[:50]:
                sessions_out.append(
                    {
                        "id": s["id"],
                        "tool": s["tool"],
                        "title": s["title"],
                        "system": s["system"],
                        "last": s["last"],
                        "turns": s["turns"],
                        "weight": s["weight"],
                        "share": s["share"],
                        "tokens": dict(s["tokens"]),
                    }
                )

        sys_claude: dict[str, float] = defaultdict(float)
        sys_opencode: dict[str, float] = defaultdict(float)
        sys_counts: dict[str, int] = defaultdict(int)
        for s in agg["sessions"].values():
            sys_id = s["system"]
            sys_counts[sys_id] += 1
            if s["tool"] == "claude":
                sys_claude[sys_id] += s["weight"]
            else:
                sys_opencode[sys_id] += s["weight"]
        for sys_id, cnt in agy_systems.items():
            sys_counts[sys_id] += cnt

        all_sys = sorted(sys_counts.keys())
        systems_out = [
            {
                "system": sys_id,
                "claude_share": (sys_claude[sys_id] / tool_totals["claude"]) if tool_totals["claude"] > 0 else 0.0,
                "opencode_share": (sys_opencode[sys_id] / tool_totals["opencode"]) if tool_totals["opencode"] > 0 else 0.0,
                "sessions": sys_counts[sys_id],
            }
            for sys_id in all_sys
        ]

        models_out: list[dict[str, Any]] = []
        for tool in ("claude", "opencode"):
            tw = tool_totals[tool]
            tool_models = [(model, bucket) for (t, model), bucket in agg["model_tool"].items() if t == tool]
            tool_models.sort(key=lambda x: (-x[1]["weight"], x[0]))
            for model, bucket in tool_models:
                models_out.append(
                    {
                        "tool": tool,
                        "model": model,
                        "weight": bucket["weight"],
                        "share": (bucket["weight"] / tw) if tw > 0 else 0.0,
                        "messages": bucket["messages"],
                    }
                )

        return {
            "range": range_name,
            "days": days,
            "sessions": sessions_out,
            "systems": systems_out,
            "models": models_out,
            "unknown_models": agg["unknown_models"],
        }

    def get_swarm(self, swarm_id: str) -> dict[str, Any] | None:
        normalized = swarm_id if swarm_id.startswith("swarm:") else f"swarm:{swarm_id}"
        with self._swarms_lock:
            sw = self._swarms.get(normalized)
        if sw is None:
            return None
        try:
            return read_swarm_detail(sw)
        except (OSError, ValueError):
            return None

    def _lookup_title_and_kind(self, item_id: str) -> tuple[str, str] | None:
        if item_id.startswith("swarm:"):
            with self._swarms_lock:
                sw = self._swarms.get(item_id)
            if sw is not None:
                return "swarm", sw["title"]
            return "swarm", item_id
        if item_id.startswith(("claude:", "opencode:", "agy:")):
            tool, sid = item_id.split(":", 1)
            with self._db_lock:
                conn = self._connect()
                try:
                    excl = conn.execute(
                        "SELECT 1 FROM excluded_sessions WHERE tool = ? AND session = ?",
                        (tool, sid),
                    ).fetchone()
                    if excl is not None:
                        return "session", DEFAULT_TITLE
                    if tool == "claude":
                        row = conn.execute("SELECT title FROM claude_titles WHERE session = ?", (sid,)).fetchone()
                        if row:
                            return "session", row["title"]
                    else:
                        row = conn.execute(
                            "SELECT title FROM sessions WHERE tool = ? AND session = ?",
                            (tool, sid),
                        ).fetchone()
                        if row:
                            return "session", row["title"]
                finally:
                    conn.close()
            return "session", DEFAULT_TITLE
        return None

    def destroy_item(self, item_id: str) -> None:
        if not isinstance(item_id, str) or ":" not in item_id:
            raise ValueError("Mã đối tượng không hợp lệ.")
        if item_id.startswith("note:"):
            stem = item_id[len("note:") :]
            trashed_id, title = notes_mod.destroy_note(self.paths["ideas_dir"], stem)
            with self._state_lock:
                self._state.setdefault("destroyed_notes", {})[trashed_id] = {
                    "id": trashed_id,
                    "kind": "note",
                    "title": title,
                    "destroyed_at": format_iso(now_local()),
                }
                self._save_state()
            return
        info = self._lookup_title_and_kind(item_id)
        if info is None:
            raise ValueError("Mã đối tượng không hợp lệ.")
        kind, title = info
        with self._state_lock:
            self._state.setdefault("destroyed", {})[item_id] = {
                "id": item_id,
                "kind": kind,
                "title": title,
                "destroyed_at": format_iso(now_local()),
            }
            self._save_state()

    def restore_item(self, item_id: str) -> None:
        if not isinstance(item_id, str) or ":" not in item_id:
            raise ValueError("Mã đối tượng không hợp lệ.")
        if item_id.startswith("note:"):
            stem = item_id[len("note:") :]
            notes_mod.restore_note(self.paths["ideas_dir"], stem)
            with self._state_lock:
                dn = self._state.setdefault("destroyed_notes", {})
                if item_id in dn:
                    del dn[item_id]
                    self._save_state()
            return
        with self._state_lock:
            destroyed = self._state.setdefault("destroyed", {})
            if item_id not in destroyed:
                raise KeyError("Không tìm thấy mục trong thùng rác.")
            del destroyed[item_id]
            self._save_state()

    def get_trash(self) -> dict[str, Any]:
        items: list[dict[str, Any]] = []
        recorded_note_times: dict[str, str] = {}
        with self._state_lock:
            for item_id, info in self._state.get("destroyed", {}).items():
                items.append(
                    {
                        "id": item_id,
                        "kind": info.get("kind", "session"),
                        "title": info.get("title", item_id),
                        "destroyed_at": info.get("destroyed_at", ""),
                    }
                )
            for note_id, info in self._state.get("destroyed_notes", {}).items():
                if isinstance(info, dict) and info.get("destroyed_at"):
                    recorded_note_times[note_id] = str(info["destroyed_at"])
        items.extend(notes_mod.list_trashed_notes(self.paths["ideas_dir"], recorded_times=recorded_note_times))
        items.sort(key=lambda x: x.get("destroyed_at") or "", reverse=True)
        return {"items": items}
