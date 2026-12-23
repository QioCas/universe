"""Read one session's chat from its original log, on request. Nothing here is stored."""

from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path
from typing import Any

from . import agy
from .config import format_iso, is_excluded_folder, parse_timestamp

MAX_TEXT = 20_000
PAGE_SIZE = 200

_SAFE_ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
# Text that Claude Code adds to the owner's messages.
_INJECTED = re.compile(
    r"<(system-reminder|local-command-caveat|local-command-stdout|local-command-stderr|task-notification|"
    r"command-message|bash-stdout|bash-stderr)>.*?</\1>",
    re.DOTALL,
)
_COMMAND = re.compile(
    r"<command-name>(.*?)</command-name>\s*(?:<command-args>(.*?)</command-args>)?", re.DOTALL
)
_PASTED = re.compile(r"</?pasted_content[^>]*>")
_BASH_INPUT = re.compile(r"<bash-input>(.*?)</bash-input>", re.DOTALL)


class _Chat:
    """Collects messages; runs of tool calls become one entry."""

    def __init__(self) -> None:
        self.items: list[dict[str, Any]] = []

    def say(self, role: str, at: str | None, text: str) -> None:
        text = text.strip()
        if not text:
            return
        item: dict[str, Any] = {"role": role, "at": at, "text": text[:MAX_TEXT]}
        if len(text) > MAX_TEXT:
            item["truncated"] = True
        self.items.append(item)

    def tool(self, at: str | None, name: str) -> None:
        if not self.items or self.items[-1]["role"] != "tools":
            self.items.append({"role": "tools", "at": at, "tools": {}})
        counts = self.items[-1]["tools"]
        counts[name or "?"] = counts.get(name or "?", 0) + 1


def _iso(raw: Any) -> str | None:
    parsed = parse_timestamp(raw)
    return format_iso(parsed) if parsed else None


def clean_user_text(text: str) -> str:
    text = _INJECTED.sub("", text)
    text = _COMMAND.sub(lambda m: f"{m.group(1).strip()} {(m.group(2) or '').strip()}".strip(), text)
    text = _BASH_INPUT.sub(lambda m: f"! {m.group(1).strip()}", text)
    return _PASTED.sub("", text).strip()


def log_folder(log: Path) -> str | None:
    """The folder a Claude session was started in; it can only be resumed from there."""
    with log.open("rb") as f:
        for line in f:
            found = re.search(rb'"cwd":\s*("(?:[^"\\\\]|\\\\.)*")', line)
            if not found:
                continue
            folder = str(json.loads(found[1]))
            if re.sub(r"[^A-Za-z0-9]", "-", folder) == log.parent.name:
                return folder if Path(folder).is_dir() else None
    return None


def claude_log(claude_dir: Path, session: str) -> Path | None:
    found = [p for p in claude_dir.glob(f"*/{session}.jsonl") if p.is_file()]
    return max(found, key=lambda p: p.stat().st_mtime) if found else None


def _read_claude(claude_dir: Path, session: str) -> _Chat | None:
    path = claude_log(claude_dir, session)
    if path is None:
        return None
    chat = _Chat()
    seen: set[str] = set()
    with path.open("rb") as fh:
        for raw in fh:
            if not (b'"user"' in raw or b'"assistant"' in raw or b'"queued_command"' in raw):
                continue
            try:
                obj = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(obj, dict):
                continue
            if is_excluded_folder(obj.get("cwd")):
                return None
            uuid = obj.get("uuid")
            if obj.get("isSidechain") or obj.get("isMeta") or obj.get("isCompactSummary") or (uuid and uuid in seen):
                continue
            if uuid:
                seen.add(uuid)
            at = _iso(obj.get("timestamp"))
            kind = obj.get("type")
            if kind == "attachment":
                # A message typed while Claude was still working.
                att = obj.get("attachment")
                if isinstance(att, dict) and att.get("type") == "queued_command" and isinstance(att.get("prompt"), str):
                    chat.say("user", at, clean_user_text(att["prompt"]))
                continue
            if kind not in ("user", "assistant"):
                continue
            message = obj.get("message")
            content = message.get("content") if isinstance(message, dict) else None
            blocks = [{"type": "text", "text": content}] if isinstance(content, str) else content
            for block in blocks if isinstance(blocks, list) else []:
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text":
                    text = str(block.get("text") or "")
                    chat.say(kind, at, clean_user_text(text) if kind == "user" else text)
                elif block.get("type") == "image" and kind == "user":
                    chat.say("user", at, "[image]")
                elif block.get("type") == "tool_use":
                    chat.tool(at, str(block.get("name") or ""))
    return chat


def _read_opencode(db_path: Path, session: str) -> _Chat | None:
    if not db_path.exists():
        return None
    conn = sqlite3.connect(f"{db_path.as_uri()}?mode=ro", uri=True, timeout=5.0)
    try:
        if not conn.execute("SELECT 1 FROM session_v2 WHERE id = ?", (session,)).fetchone():
            return None
        messages = conn.execute(
            "SELECT id, type, time_created, data FROM session_message "
            "WHERE session_id = ? AND type IN ('user', 'assistant') ORDER BY time_created, seq",
            (session,),
        ).fetchall()
        parts: dict[str, list[dict[str, Any]]] = {}
        for message_id, data in conn.execute(
            "SELECT message_id, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal", (session,)
        ):
            try:
                part = json.loads(data)
            except (TypeError, ValueError):
                continue
            if isinstance(part, dict):
                parts.setdefault(message_id, []).append(part)
    except sqlite3.Error:
        return None
    finally:
        conn.close()
    chat = _Chat()
    for message_id, kind, created, data in messages:
        at = _iso(created)
        if kind == "user":
            try:
                chat.say("user", at, str(json.loads(data).get("text") or ""))
            except (AttributeError, TypeError, ValueError):
                pass
            continue
        said = parts.get(message_id)
        if said is None:  # an imported session keeps the parts in the message itself
            try:
                said = [p for p in json.loads(data).get("content") or [] if isinstance(p, dict)]
            except (AttributeError, TypeError, ValueError):
                said = []
        for part in said:
            if part.get("type") == "text":
                chat.say("assistant", at, str(part.get("text") or ""))
            elif part.get("type") == "tool":
                chat.tool(at, str(part.get("name") or ""))
    return chat


def _read_agy(agy_db: Path, session: str) -> _Chat | None:
    path = agy.conversation_path(agy_db, session)
    if path is None:
        return None
    chat = _Chat()
    try:
        for role, seconds, text, tools in agy.read_steps(path):
            at = _iso(seconds)
            chat.say(role, at, text)
            for name in tools:
                chat.tool(at, name)
    except sqlite3.Error:
        return None
    return chat


def read_conversation(
    paths: dict[str, Path], tool: str, session: str, before: int | None = None
) -> dict[str, Any] | None:
    """The last PAGE_SIZE messages before an index, oldest first; None when the log is gone."""
    if not _SAFE_ID.match(session):
        return None
    if tool == "claude":
        chat = _read_claude(paths["claude_dir"], session)
    elif tool == "opencode":
        chat = _read_opencode(paths["opencode_db"], session)
    elif tool == "agy":
        chat = _read_agy(paths["agy_db"], session)
    else:
        chat = None
    if chat is None:
        return None
    total = len(chat.items)
    end = total if before is None else max(0, min(before, total))
    start = max(0, end - PAGE_SIZE)
    return {"messages": chat.items[start:end], "start": start, "total": total}


def signature(paths: dict[str, Path], tool: str, session: str) -> str | None:
    """Changes whenever the session writes to its log; None when the log is gone. Much cheaper than reading it."""
    if not _SAFE_ID.match(session):
        return None
    if tool == "claude":
        log = claude_log(paths["claude_dir"], session)
        return str(log.stat().st_size) if log else None
    if tool == "agy":
        path = agy.conversation_path(paths["agy_db"], session)
        return repr(agy.signature(path)) if path else None
    if not paths["opencode_db"].exists():
        return None
    conn = sqlite3.connect(f"{paths['opencode_db'].as_uri()}?mode=ro", uri=True, timeout=5.0)
    try:
        return repr(conn.execute(
            "SELECT (SELECT COUNT(*) FROM session_message WHERE session_id = :s), "
            "(SELECT COUNT(*) FROM session_part WHERE session_id = :s), "
            "(SELECT SUM(LENGTH(data)) FROM session_part WHERE session_id = :s)", {"s": session}).fetchone())
    except sqlite3.Error:
        return None
    finally:
        conn.close()
