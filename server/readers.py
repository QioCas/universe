"""Read-only log readers for Claude, opencode, agy, and local swarm boards."""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import sqlite3
from pathlib import Path
from typing import Any, Callable
from urllib.parse import unquote, urlparse

from . import agy
from .config import (
    DEFAULT_TITLE,
    MAX_SWARM_DEPTH,
    SKIP_SWARM_DIRS,
    day_of,
    display_cwd,
    format_iso,
    is_excluded_folder,
    parse_timestamp,
    project_from_folder,
)

FP_BYTES = 256


# SQLite read-only URI helper. Never writes, vacuums, or checkpoints source DBs.
def _open_readonly(db_path: Path) -> sqlite3.Connection:
    uri = f"file:{db_path}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=5.0)
    conn.row_factory = sqlite3.Row
    return conn


def _file_fingerprints(fh: Any, offset: int) -> tuple[str, str]:
    """Compute SHA-1 hashes of the first FP_BYTES and the FP_BYTES ending at offset."""
    if offset <= 0:
        return "", ""
    head_len = min(offset, FP_BYTES)
    fh.seek(0)
    head_hash = hashlib.sha1(fh.read(head_len)).hexdigest()
    tail_start = max(0, offset - FP_BYTES)
    fh.seek(tail_start)
    tail_hash = hashlib.sha1(fh.read(offset - tail_start)).hexdigest()
    return head_hash, tail_hash


def scan_claude(
    claude_dir: Path,
    get_file_state: Callable[[str], tuple[int, int, int, int, str, str] | None],
    commit_claude_file: Callable[
        [
            list[tuple],  # messages
            list[tuple[str, str, str, int]],  # titles
            list[tuple[str, str]],  # msg_sessions (key, session)
            list[tuple[str, str]],  # session_starts (session, first_time)
            list[tuple[str, str]],  # derived_from (session, source_session)
            set[str],  # newly_excluded_sessions
            tuple[str, int, int, int, int, str, str],  # scan_state row
        ],
        None,
    ],
    get_excluded_sessions: Callable[[], set[str]],
) -> dict[str, int]:
    """
    Incrementally read Claude Code JSONL logs line by line.
    Commits each file's messages, titles, membership, derived-from links, exclusions,
    and scan_state atomically in one transaction so a kill mid-scan never drops data.
    """
    stats = {"files_checked": 0, "files_read": 0, "messages_seen": 0, "titles_seen": 0}
    if not claude_dir.exists():
        return stats

    excluded_sessions = set(get_excluded_sessions())

    for root, dirs, files in os.walk(claude_dir, followlinks=True):
        dirs.sort()
        for fname in sorted(files):
            if not fname.endswith(".jsonl"):
                continue
            path = Path(root) / fname
            stats["files_checked"] += 1
            try:
                st = path.stat()
            except OSError:
                continue

            path_str = str(path)
            size = int(st.st_size)
            mtime_ns = int(st.st_mtime_ns)
            inode = int(st.st_ino)

            prev = get_file_state(path_str)
            offset = 0
            if prev is not None:
                prev_size, prev_mtime_ns, prev_offset, prev_inode, prev_head, prev_tail = prev
                if prev_inode == inode and prev_size == size and prev_mtime_ns == mtime_ns:
                    continue
                if prev_inode == inode and size >= prev_offset:
                    offset = prev_offset
                else:
                    offset = 0

            parts = path.parts
            sub_parent_sid: str | None = None
            if "subagents" in parts:
                sub_idx = parts.index("subagents")
                if sub_idx > 0:
                    sub_parent_sid = parts[sub_idx - 1]
            else:
                sub_parent_sid = path.stem

            messages: list[tuple] = []
            msg_sessions: list[tuple[str, str]] = []
            session_starts_map: dict[str, str] = {}
            derived_links: list[tuple[str, str]] = []
            file_titles: dict[str, tuple[str, str, int]] = {}
            file_excluded: set[str] = set()
            new_offset = offset
            head_hash = ""
            tail_hash = ""

            stats["files_read"] += 1
            try:
                with path.open("rb") as fh:
                    # Detect in-place rewrite (same inode and same/longer size)
                    if offset > 0:
                        cur_head, cur_tail = _file_fingerprints(fh, offset)
                        if (prev_head and cur_head != prev_head) or (prev_tail and cur_tail != prev_tail):
                            offset = 0
                            new_offset = 0
                    fh.seek(offset)
                    while True:
                        raw = fh.readline()
                        if not raw:
                            break
                        if not raw.endswith(b"\n"):
                            # Partial line being written; retry next scan.
                            break
                        new_offset += len(raw)

                        has_asst = b'"assistant"' in raw
                        has_custom = b'"custom-title"' in raw
                        has_ai = b'"ai-title"' in raw
                        has_derived = b'"derived-from"' in raw
                        has_marker = b"counseling-bot" in raw
                        if not (has_asst or has_custom or has_ai or has_derived or has_marker):
                            continue

                        try:
                            obj = json.loads(raw)
                        except (ValueError, UnicodeDecodeError):
                            continue
                        if not isinstance(obj, dict):
                            continue

                        # Check cwd on EVERY line type (including user and <synthetic> assistant lines)
                        # before any type/model filtering so bot session titles are never stored.
                        line_cwd = obj.get("cwd")
                        if isinstance(line_cwd, str) and is_excluded_folder(line_cwd):
                            excl_sid = str(obj.get("sessionId") or sub_parent_sid or "")
                            if excl_sid:
                                file_excluded.add(excl_sid)
                            continue

                        typ = obj.get("type")
                        if typ == "assistant":
                            msg = obj.get("message")
                            if not isinstance(msg, dict):
                                continue
                            model = msg.get("model")
                            if not model or model == "<synthetic>":
                                continue
                            session_id = str(obj.get("sessionId") or sub_parent_sid or "")
                            if not session_id:
                                continue
                            cwd = str(line_cwd or "")
                            if session_id in excluded_sessions or session_id in file_excluded:
                                continue

                            msg_id = msg.get("id") or ""
                            req_id = obj.get("requestId") or ""
                            if not msg_id and not req_id:
                                key_suffix = obj.get("uuid") or f"{path_str}:{new_offset}"
                                key = f"claude:{key_suffix}"
                            else:
                                key = f"claude:{msg_id}:{req_id}"

                            ts = parse_timestamp(obj.get("timestamp"))
                            if ts is None:
                                continue
                            time_iso = format_iso(ts)
                            day = day_of(ts)

                            usage = msg.get("usage")
                            if not isinstance(usage, dict):
                                continue
                            in_tok = int(usage.get("input_tokens") or 0)
                            out_tok = int(usage.get("output_tokens") or 0)
                            cache_read = int(usage.get("cache_read_input_tokens") or 0)
                            cc_total = int(usage.get("cache_creation_input_tokens") or 0)
                            cc_obj = usage.get("cache_creation")
                            if isinstance(cc_obj, dict) and (
                                cc_obj.get("ephemeral_5m_input_tokens") is not None
                                or cc_obj.get("ephemeral_1h_input_tokens") is not None
                            ):
                                c5 = int(cc_obj.get("ephemeral_5m_input_tokens") or 0)
                                c1h = int(cc_obj.get("ephemeral_1h_input_tokens") or 0)
                                if c5 + c1h == 0 and cc_total > 0:
                                    c5 = cc_total
                                elif cc_total > c5 + c1h:
                                    c5 += cc_total - (c5 + c1h)
                                cache_write = max(cc_total, c5 + c1h)
                            else:
                                c5 = cc_total
                                c1h = 0
                                cache_write = cc_total

                            messages.append(
                                (
                                    key,
                                    "claude",
                                    session_id,
                                    day,
                                    time_iso,
                                    str(model),
                                    cwd,
                                    in_tok,
                                    out_tok,
                                    0,
                                    cache_read,
                                    cache_write,
                                    c5,
                                    c1h,
                                )
                            )
                            msg_sessions.append((key, session_id))
                            prev_start = session_starts_map.get(session_id)
                            if prev_start is None or time_iso < prev_start:
                                session_starts_map[session_id] = time_iso
                            stats["messages_seen"] += 1

                        elif typ == "custom-title":
                            session_id = str(obj.get("sessionId") or sub_parent_sid or "")
                            title = obj.get("customTitle") or obj.get("title")
                            if session_id and isinstance(title, str) and title.strip():
                                file_titles[session_id] = (title.strip(), "custom", mtime_ns)

                        elif typ == "ai-title":
                            session_id = str(obj.get("sessionId") or sub_parent_sid or "")
                            title = obj.get("aiTitle") or obj.get("title")
                            if session_id and isinstance(title, str) and title.strip():
                                file_titles[session_id] = (title.strip(), "ai", mtime_ns)

                        elif typ == "derived-from":
                            session_id = str(obj.get("sessionId") or sub_parent_sid or "")
                            src_list = obj.get("sessions")
                            if session_id and isinstance(src_list, list):
                                for item in src_list:
                                    if isinstance(item, dict):
                                        src_id = item.get("id")
                                        if src_id and str(src_id) != session_id:
                                            derived_links.append((session_id, str(src_id)))

                    head_hash, tail_hash = _file_fingerprints(fh, new_offset)
            except OSError:
                continue

            # Drop entire session if ANY message in it belonged to an excluded folder
            all_excl = excluded_sessions | file_excluded
            if file_excluded:
                excluded_sessions.update(file_excluded)
            if all_excl:
                messages = [m for m in messages if m[2] not in all_excl]
                msg_sessions = [ms for ms in msg_sessions if ms[1] not in all_excl]
                session_starts_map = {k: v for k, v in session_starts_map.items() if k not in all_excl}
                derived_links = [d for d in derived_links if d[0] not in all_excl and d[1] not in all_excl]
                file_titles = {k: v for k, v in file_titles.items() if k not in all_excl}

            titles_list = [(sid, title, kind, t_mtime) for sid, (title, kind, t_mtime) in file_titles.items()]
            stats["titles_seen"] += len(titles_list)
            starts_list = list(session_starts_map.items())
            scan_state_row = (path_str, size, mtime_ns, new_offset, inode, head_hash, tail_hash)

            commit_claude_file(
                messages,
                titles_list,
                msg_sessions,
                starts_list,
                derived_links,
                file_excluded,
                scan_state_row,
            )

    return stats


def _resolve_root(session_id: str, parent_map: dict[str, str | None]) -> str:
    cur = session_id
    seen = {cur}
    while True:
        parent = parent_map.get(cur)
        if not parent or parent in seen or parent not in parent_map:
            return cur
        seen.add(parent)
        cur = parent


def _format_opencode_model(model_obj: Any, fallback: str = "unknown") -> str:
    if isinstance(model_obj, dict):
        provider = str(model_obj.get("providerID") or "").strip()
        mid = str(model_obj.get("id") or "").strip()
        if provider and mid:
            return f"{provider}/{mid}"
        if mid:
            return mid
        if provider:
            return provider
    elif isinstance(model_obj, str) and model_obj.strip():
        return model_obj.strip()
    return fallback


def scan_opencode(
    db_path: Path,
    upsert_messages: Callable[[list[tuple]], None],
    upsert_sessions: Callable[[list[tuple]], None],
) -> dict[str, int]:
    """Read opencode SQLite DB in read-only mode."""
    stats = {"sessions": 0, "messages": 0}
    if not db_path.exists():
        return stats

    try:
        conn = _open_readonly(db_path)
    except sqlite3.Error:
        return stats

    try:
        rows = conn.execute(
            "SELECT * FROM session_v2"
        ).fetchall()
    except sqlite3.Error:
        conn.close()
        return stats

    sessions_raw: dict[str, dict[str, Any]] = {}
    parent_map: dict[str, str | None] = {}
    for r in rows:
        sid = str(r["id"])
        parent_id = str(r["parent_id"]) if r["parent_id"] else None
        directory = str(r["directory"] or "")
        model_str = "unknown"
        if r["model"]:
            try:
                model_str = _format_opencode_model(json.loads(r["model"]), "unknown")
            except (ValueError, TypeError):
                model_str = str(r["model"])
        sessions_raw[sid] = {
            "id": sid,
            "title": str(r["title"] or "").strip() or DEFAULT_TITLE,
            "directory": directory,
            "model": model_str,
            "parent_id": parent_id,
            "time_created": r["time_created"],
            "time_updated": r["time_updated"],
            "is_fork": "fork_session_id" in r.keys() and bool(r["fork_session_id"]),
        }
        parent_map[sid] = parent_id

    root_of: dict[str, str] = {}
    excluded_roots: set[str] = set()
    for sid, info in sessions_raw.items():
        root_sid = _resolve_root(sid, parent_map)
        root_of[sid] = root_sid
        root_dir = sessions_raw[root_sid]["directory"]
        if is_excluded_folder(info["directory"]) or is_excluded_folder(root_dir):
            excluded_roots.add(root_sid)

    batch_messages: list[tuple] = []
    try:
        msg_rows = conn.execute(
            "SELECT id, session_id, time_created, data FROM session_message WHERE type='assistant'"
        )
        for mr in msg_rows:
            sid = str(mr["session_id"])
            root_sid = root_of.get(sid, sid)
            if root_sid in excluded_roots:
                continue
            root_info = sessions_raw.get(root_sid)
            if root_info is None:
                continue
            raw_data = mr["data"]
            if not raw_data:
                continue
            try:
                data = json.loads(raw_data)
            except (ValueError, TypeError):
                continue
            if not isinstance(data, dict):
                continue

            time_obj = data.get("time")
            created_raw = time_obj.get("created") if isinstance(time_obj, dict) else None
            if created_raw is None:
                created_raw = mr["time_created"]
            ts = parse_timestamp(created_raw)
            if ts is None:
                continue
            # A fork starts with copies of the older messages, under new ids: they are counted in the original.
            own = sessions_raw.get(sid)
            if own and own["is_fork"] and (begun := parse_timestamp(own["time_created"])) and ts < begun:
                continue
            time_iso = format_iso(ts)
            day = day_of(ts)

            model_str = _format_opencode_model(data.get("model"), root_info["model"])

            tok = data.get("tokens")
            if isinstance(tok, dict):
                in_tok = int(tok.get("input") or 0)
                out_tok = int(tok.get("output") or 0)
                reas_tok = int(tok.get("reasoning") or 0)
                cache_obj = tok.get("cache")
                if isinstance(cache_obj, dict):
                    c_read = int(cache_obj.get("read") or 0)
                    c_write = int(cache_obj.get("write") or 0)
                else:
                    c_read = 0
                    c_write = 0
            else:
                in_tok = out_tok = reas_tok = c_read = c_write = 0

            key = f"opencode:{mr['id']}"
            batch_messages.append(
                (
                    key,
                    "opencode",
                    root_sid,
                    day,
                    time_iso,
                    model_str,
                    root_info["directory"],
                    in_tok,
                    out_tok,
                    reas_tok,
                    c_read,
                    c_write,
                    0,
                    0,
                )
            )
            stats["messages"] += 1
            if len(batch_messages) >= 4000:
                upsert_messages(batch_messages)
                batch_messages.clear()
    except sqlite3.Error:
        pass
    finally:
        conn.close()

    if batch_messages:
        upsert_messages(batch_messages)

    session_rows: list[tuple] = []
    for sid, info in sessions_raw.items():
        if info["parent_id"] is not None and info["parent_id"] in sessions_raw:
            continue
        if sid in excluded_roots:
            continue
        started_dt = parse_timestamp(info["time_created"])
        last_dt = parse_timestamp(info["time_updated"]) or started_dt
        started_iso = format_iso(started_dt) if started_dt else None
        last_iso = format_iso(last_dt) if last_dt else started_iso
        session_rows.append(
            ("opencode", sid, info["title"], info["directory"], started_iso, last_iso, None, info["model"])
        )
        stats["sessions"] += 1

    if session_rows:
        upsert_sessions(session_rows)
    return stats


def _first_workspace_path(workspace_uris_raw: Any) -> str:
    if not workspace_uris_raw:
        return ""
    try:
        arr = json.loads(workspace_uris_raw) if isinstance(workspace_uris_raw, str) else workspace_uris_raw
    except (ValueError, TypeError):
        return ""
    if not isinstance(arr, list) or not arr:
        return ""
    uri = arr[0]
    if not isinstance(uri, str) or not uri:
        return ""
    if uri.startswith("file://"):
        parsed = urlparse(uri)
        return unquote(parsed.path)
    return uri


def _scan_agy_calls(
    db_path: Path,
    owners: dict[str, tuple[str, str]],
    upsert_messages: Callable[[list[tuple]], None],
    signatures: dict[str, tuple[int, ...]],
) -> int:
    """Store the token counts of changed conversations; owners maps id -> (root session, folder)."""
    pending: list[tuple[int, str, tuple[int, ...], list[dict[str, Any]]]] = []
    for cid in owners:
        path = agy.conversation_path(db_path, cid)
        if path is None:
            continue
        sig = agy.signature(path)
        if signatures.get(cid) == sig:
            continue
        try:
            calls = agy.read_calls(path)
        except (sqlite3.Error, ValueError, IndexError):
            continue  # agy is writing, or an unknown format: try again on the next scan
        pending.append((min((c["time"] for c in calls), default=0), cid, sig, calls))
    count = 0
    # Oldest conversation first: calls copied into a fork stay with the original.
    for _, cid, sig, calls in sorted(pending, key=lambda p: (p[0], p[1])):
        root_id, folder = owners[cid]
        rows = []
        for c in calls:
            when = parse_timestamp(c["time"])
            if when is None:
                continue
            rows.append(
                (
                    f"agy:{c['key']}", "agy", root_id, day_of(when), format_iso(when), c["model"], folder,
                    c["input"], c["output"], c["reasoning"], c["cache_read"], c["cache_write"], 0, 0,
                )
            )
        upsert_messages(rows)
        signatures[cid] = sig
        count += len(rows)
    return count


def scan_agy(
    db_path: Path,
    upsert_messages: Callable[[list[tuple]], None],
    upsert_sessions: Callable[[list[tuple]], None],
    signatures: dict[str, tuple[int, ...]],
) -> dict[str, int]:
    """Read agy's conversation list and the token counts of each conversation, read-only."""
    stats = {"sessions": 0, "messages": 0, "skipped_bad_date": 0}
    if not db_path.exists():
        return stats

    try:
        conn = _open_readonly(db_path)
    except sqlite3.Error:
        return stats

    try:
        rows = conn.execute(
            "SELECT conversation_id, title, step_count, last_modified_time, "
            "last_user_input_time, workspace_uris, parent_conversation_id "
            "FROM conversation_summaries"
        ).fetchall()
    except sqlite3.Error:
        conn.close()
        return stats
    finally:
        conn.close()

    # Build full parent/folder map first so excluded parents also exclude children
    # even if a child has an empty folder or a parent has a bad date.
    all_parent_map: dict[str, str | None] = {}
    all_folders: dict[str, str] = {}
    for r in rows:
        cid = str(r["conversation_id"])
        parent_id = str(r["parent_conversation_id"]) if r["parent_conversation_id"] else None
        all_parent_map[cid] = parent_id
        all_folders[cid] = _first_workspace_path(r["workspace_uris"])

    excluded_cids: set[str] = set()
    for cid, folder in all_folders.items():
        cur: str | None = cid
        seen: set[str] = set()
        while cur and cur not in seen:
            seen.add(cur)
            if is_excluded_folder(all_folders.get(cur)):
                excluded_cids.add(cid)
                break
            cur = all_parent_map.get(cur)
    # Also mark root excluded if any child is excluded
    for cid in list(excluded_cids):
        root_id = _resolve_root(cid, all_parent_map)
        excluded_cids.add(root_id)

    raw_map: dict[str, dict[str, Any]] = {}
    for r in rows:
        cid = str(r["conversation_id"])
        root_id = _resolve_root(cid, all_parent_map)
        if cid in excluded_cids or root_id in excluded_cids:
            continue
        mod_dt = parse_timestamp(r["last_modified_time"])
        if mod_dt is None:
            stats["skipped_bad_date"] += 1
            continue
        user_dt = parse_timestamp(r["last_user_input_time"])
        raw_map[cid] = {
            "id": cid,
            "title": str(r["title"] or "").strip() or DEFAULT_TITLE,
            "steps": int(r["step_count"] or 0),
            "mod_dt": mod_dt,
            "user_dt": user_dt,
            "folder": all_folders.get(cid, ""),
            "parent_id": all_parent_map.get(cid),
        }

    agg: dict[str, dict[str, Any]] = {}
    for cid, info in raw_map.items():
        root_id = _resolve_root(cid, all_parent_map)
        if root_id not in raw_map:
            root_id = cid
        if root_id not in agg:
            base = raw_map[root_id]
            agg[root_id] = {
                "id": root_id,
                "title": base["title"],
                "steps": 0,
                "started_dt": base["user_dt"] or base["mod_dt"],
                "last_dt": base["mod_dt"],
                "folder": base["folder"],
            }
        target = agg[root_id]
        target["steps"] += info["steps"]
        if info["mod_dt"] > target["last_dt"]:
            target["last_dt"] = info["mod_dt"]
        candidate_start = info["user_dt"] or info["mod_dt"]
        if candidate_start < target["started_dt"]:
            target["started_dt"] = candidate_start

    session_rows: list[tuple] = []
    for info in agg.values():
        if is_excluded_folder(info["folder"]):
            continue
        session_rows.append(
            (
                "agy",
                info["id"],
                info["title"],
                info["folder"],
                format_iso(info["started_dt"]),
                format_iso(info["last_dt"]),
                info["steps"],
                None,
            )
        )
        stats["sessions"] += 1

    if session_rows:
        upsert_sessions(session_rows)
    owners: dict[str, tuple[str, str]] = {}
    for cid in raw_map:
        root_id = _resolve_root(cid, all_parent_map)
        root_id = root_id if root_id in raw_map else cid
        if not is_excluded_folder(agg[root_id]["folder"]):
            owners[cid] = (root_id, agg[root_id]["folder"])
    stats["messages"] = _scan_agy_calls(db_path, owners, upsert_messages, signatures)
    return stats


def swarm_id(board_dir: Path) -> str:
    digest = hashlib.sha1(str(board_dir.resolve()).encode("utf-8")).hexdigest()[:12]
    return f"swarm:{digest}"


def _read_swarm_posts(board_jsonl: Path) -> list[dict[str, Any]]:
    posts: list[dict[str, Any]] = []
    if not board_jsonl.exists():
        return posts
    try:
        with board_jsonl.open("r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(obj, dict):
                    continue
                to_raw = obj.get("to")
                if isinstance(to_raw, list):
                    to_list = [str(x) for x in to_raw if x is not None]
                elif isinstance(to_raw, str) and to_raw.strip():
                    to_list = [to_raw.strip()]
                else:
                    to_list = []
                at_dt = parse_timestamp(obj.get("at"))
                posts.append(
                    {
                        "seq": obj.get("seq", len(posts) + 1),
                        "at": format_iso(at_dt) if at_dt else str(obj.get("at") or ""),
                        "from": str(obj.get("from") or ""),
                        "to": to_list,
                        "text": str(obj.get("text") or ""),
                    }
                )
    except OSError:
        return posts
    return posts


_SWARM_TOOLS = {"claude": "claude", "antigravity": "agy", "opencode": "opencode"}  # names in Orca -> here


def _read_swarm_members(state: dict[str, Any]) -> list[dict[str, str | None]]:
    members_raw = state.get("members")
    members: list[dict[str, str | None]] = []
    if isinstance(members_raw, dict):
        for name, info in members_raw.items():
            if not isinstance(info, dict):
                continue
            members.append(
                {
                    "name": str(name),
                    "role": str(info.get("role") or ""),
                    "model": str(info.get("model") or ""),
                    "state": str(info.get("state") or ""),
                    "tool": _SWARM_TOOLS.get(str(info.get("agent"))),
                }
            )
    return members


def scan_swarms(repos_dir: Path, home: Path | None = None) -> dict[str, dict[str, Any]]:
    """Discover all .swarm/* boards with state.json under repos_dir and in the worktrees that Orca makes."""
    found: dict[str, dict[str, Any]] = {}
    # shortcut: Orca's default folder, read its setting if somebody uses another one
    places = (repos_dir, (home or Path.home()) / "orca" / "workspaces")
    for place, (root, dirs, files) in ((p, step) for p in places for step in os.walk(p)):
        rel = Path(root).relative_to(place)
        depth = len(rel.parts)
        dirs[:] = sorted(d for d in dirs if d not in SKIP_SWARM_DIRS)
        if depth >= MAX_SWARM_DEPTH:
            dirs[:] = []

        if len(rel.parts) >= 2 and rel.parts[-2] == ".swarm" and "state.json" in files:
            board_dir = Path(root)
            if is_excluded_folder(str(board_dir)):
                continue
            state_path = board_dir / "state.json"
            try:
                state = json.loads(state_path.read_text(encoding="utf-8", errors="replace"))
            except (OSError, ValueError):
                continue
            if not isinstance(state, dict):
                continue

            project_dir = board_dir.parent.parent
            sid = swarm_id(board_dir)
            started_dt = parse_timestamp(state.get("started"))
            if started_dt is None:
                try:
                    started_dt = dt.datetime.fromtimestamp(state_path.stat().st_mtime, tz=dt.timezone.utc)
                except OSError:
                    started_dt = dt.datetime.now(dt.timezone.utc)

            posts_count = 0
            last_dt = started_dt
            board_jsonl = board_dir / "board.jsonl"
            if board_jsonl.exists():
                try:
                    with board_jsonl.open("r", encoding="utf-8", errors="replace") as fh:
                        for line in fh:
                            line = line.strip()
                            if not line:
                                continue
                            try:
                                obj = json.loads(line)
                            except ValueError:
                                continue
                            if not isinstance(obj, dict):
                                continue
                            posts_count += 1
                            pdt = parse_timestamp(obj.get("at"))
                            if pdt and pdt > last_dt:
                                last_dt = pdt
                except OSError:
                    pass

            found[sid] = {
                "id": sid,
                "kind": "swarm",
                "title": str(state.get("title") or board_dir.name),
                "system": project_from_folder(str(project_dir), home=home),
                "started": format_iso(started_dt),
                "last": format_iso(last_dt),
                "moons": _read_swarm_members(state),
                "board_path": display_cwd(str(board_dir), home=home),
                "abs_path": str(board_dir),
                "level": str(state.get("level") or ""),
                "posts_count": posts_count,
            }
    return found


def read_swarm_detail(swarm_summary: dict[str, Any]) -> dict[str, Any]:
    """Read full swarm state and board posts on demand."""
    board_dir = Path(swarm_summary["abs_path"])
    state_path = board_dir / "state.json"
    state = json.loads(state_path.read_text(encoding="utf-8", errors="replace"))
    posts = _read_swarm_posts(board_dir / "board.jsonl")
    started_dt = parse_timestamp(state.get("started"))
    return {
        "title": str(state.get("title") or swarm_summary["title"]),
        "level": str(state.get("level") or ""),
        "started": format_iso(started_dt) if started_dt else swarm_summary["started"],
        "board_path": swarm_summary["board_path"],
        "members": _read_swarm_members(state),
        "posts": posts,
    }
