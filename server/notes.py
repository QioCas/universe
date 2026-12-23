"""Obsidian-compatible markdown notes stored in ~/repos/ideas."""

from __future__ import annotations

import datetime as dt
import hashlib
import os
import re
import tempfile
import threading
import unicodedata
from pathlib import Path
from typing import Any

from .config import VALID_COLORS, format_iso, now_local, parse_timestamp

CHECKBOX_RE = re.compile(r"^\s*-\s*\[([ xX])\]\s*(.*)$")
KNOWN_KEYS = ("title", "color", "system", "done", "created", "updated")
_FRONT_MATTER_KEY_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_-]*):(.*)$")
_NOTES_LOCK = threading.RLock()


class NoteError(Exception):
    def __init__(self, message: str, status: int = 400, payload: dict[str, Any] | None = None):
        super().__init__(message)
        self.status = status
        self.payload = payload


def _content_rev(raw_bytes: bytes) -> str:
    return hashlib.sha1(raw_bytes).hexdigest()[:12]


def slugify(title: str) -> str:
    """Convert any Unicode title (including Vietnamese) to an ASCII filename stem."""
    text = title.replace("đ", "d").replace("Đ", "D")
    text = unicodedata.normalize("NFKD", text)
    text = text.encode("ascii", "ignore").decode("ascii").lower()
    text = re.sub(r"[^a-z0-9]+", "-", text).strip("-")
    text = re.sub(r"-{2,}", "-", text)
    return text[:80].rstrip("-") or "ghi-chu"


def _atomic_replace(path: Path, content: str) -> None:
    """Atomically overwrite an existing file with UTF-8 content."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", suffix=".md", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _atomic_create_unique(base_dir: Path, desired: str, content: str) -> Path:
    """Atomically create a new note file without ever overwriting an existing file."""
    base_dir.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", suffix=".md", dir=str(base_dir))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        counter = 1
        while True:
            stem = desired if counter == 1 else f"{desired}-{counter}"
            candidate = _safe_note_path(base_dir, stem)
            try:
                os.link(tmp_name, candidate)
                return candidate
            except FileExistsError:
                counter += 1
    finally:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass


def _atomic_move_unique(src: Path, dst_dir: Path, desired_stem: str) -> Path:
    """
    Atomically move src into dst_dir using hardlink+unlink so an existing destination
    is never overwritten even under concurrent requests or external Obsidian edits.
    Preserves src's mtime.
    """
    dst_dir.mkdir(parents=True, exist_ok=True)
    counter = 1
    while True:
        stem = desired_stem if counter == 1 else f"{desired_stem}-{counter}"
        candidate = _safe_note_path(dst_dir, stem)
        try:
            os.link(src, candidate)
        except FileExistsError:
            counter += 1
            continue
        os.unlink(src)
        return candidate


def _yaml_quote(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\r", "")
    return f'"{escaped}"'


def _format_yaml_value(key: str, value: Any) -> str:
    if value is None:
        return "null"
    if key == "done" or isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    text = str(value)
    if not text:
        return '""'
    if key in ("created", "updated"):
        return text
    if (
        any(ch in text for ch in (":", "#", '"', "'", "\n", "\r", "[", "]", "{", "}", ",", "&", "*", "!", "|", ">", "%", "@", "`"))
        or text.strip() != text
        or text.lower() in ("true", "false", "null", "~", "yes", "no")
    ):
        return _yaml_quote(text)
    return text


def _parse_scalar(raw: str) -> Any:
    text = raw.strip()
    if text == "" or text.lower() in ("null", "~"):
        return None
    if text.lower() == "true":
        return True
    if text.lower() == "false":
        return False
    if len(text) >= 2 and text[0] == '"' and text[-1] == '"':
        inner = text[1:-1]
        out: list[str] = []
        i = 0
        while i < len(inner):
            ch = inner[i]
            if ch == "\\" and i + 1 < len(inner):
                nxt = inner[i + 1]
                if nxt == "n":
                    out.append("\n")
                elif nxt == "t":
                    out.append("\t")
                elif nxt == "r":
                    out.append("\r")
                else:
                    out.append(nxt)
                i += 2
            else:
                out.append(ch)
                i += 1
        return "".join(out)
    if len(text) >= 2 and text[0] == "'" and text[-1] == "'":
        return text[1:-1].replace("''", "'")
    return text


def _parse_block_value(raw_block: str) -> Any:
    lines = raw_block.splitlines()
    if not lines:
        return None
    _, _, rest = lines[0].partition(":")
    header = rest.strip()
    if header in (">", ">-", ">+", "|", "|-", "|+") and len(lines) > 1:
        body_lines = [ln.lstrip(" ") for ln in lines[1:]]
        while body_lines and body_lines[-1] == "":
            body_lines.pop()
        if header.startswith(">"):
            # Folded scalar: single newlines become spaces, blank lines become newlines.
            parts: list[str] = []
            buf: list[str] = []
            for ln in body_lines:
                if ln == "":
                    if buf:
                        parts.append(" ".join(buf))
                        buf.clear()
                    parts.append("")
                else:
                    buf.append(ln)
            if buf:
                parts.append(" ".join(buf))
            return "\n".join(parts)
        return "\n".join(body_lines)
    return _parse_scalar(rest)


def _split_front_matter(content: str) -> tuple[bool, bool, list[tuple[str | None, str]], str]:
    """
    Parse YAML front matter while keeping raw blocks of EVERY key (known and unknown).
    Handles an optional UTF-8 BOM at the start of the file.
    Returns (has_bom, has_front_matter, entries[(key_or_none, raw_block)], body).
    """
    has_bom = content.startswith("\ufeff")
    if has_bom:
        content = content[1:]

    lines = content.splitlines(keepends=True)
    if not lines:
        return has_bom, False, [], ""
    first = lines[0].rstrip("\r\n")
    if first != "---":
        return has_bom, False, [], content

    end_idx = None
    for idx in range(1, len(lines)):
        if lines[idx].rstrip("\r\n") in ("---", "..."):
            end_idx = idx
            break
    if end_idx is None:
        return has_bom, False, [], content

    fm_lines = lines[1:end_idx]
    body = "".join(lines[end_idx + 1 :])
    if body.startswith("\r\n"):
        body = body[2:]
    elif body.startswith("\n"):
        body = body[1:]

    entries: list[tuple[str | None, str]] = []
    i = 0
    while i < len(fm_lines):
        line = fm_lines[i]
        stripped = line.rstrip("\r\n")
        m = _FRONT_MATTER_KEY_RE.match(stripped)
        if m and not stripped.startswith((" ", "\t")):
            key = m.group(1)
            block = [line if line.endswith("\n") else line + "\n"]
            j = i + 1
            while j < len(fm_lines):
                nxt = fm_lines[j]
                nxt_stripped = nxt.rstrip("\r\n")
                if nxt_stripped == "" or nxt.startswith((" ", "\t")) or nxt_stripped.startswith("- "):
                    if nxt_stripped == "":
                        k = j + 1
                        if k < len(fm_lines) and (
                            fm_lines[k].startswith((" ", "\t")) or fm_lines[k].rstrip("\r\n").startswith("- ")
                        ):
                            block.append(nxt if nxt.endswith("\n") else nxt + "\n")
                            j += 1
                            continue
                        break
                    block.append(nxt if nxt.endswith("\n") else nxt + "\n")
                    j += 1
                else:
                    break
            entries.append((key, "".join(block)))
            i = j
        else:
            entries.append((None, line if line.endswith("\n") else line + "\n"))
            i += 1
    return has_bom, True, entries, body


def _extract_meta(entries: list[tuple[str | None, str]]) -> dict[str, Any]:
    meta: dict[str, Any] = {}
    for key, raw_block in entries:
        if key not in KNOWN_KEYS:
            continue
        meta[key] = _parse_block_value(raw_block)
    return meta


def _serialize_entries(
    has_bom: bool,
    entries: list[tuple[str | None, str]],
    body: str,
) -> str:
    lines = ["---"]
    for _, raw_block in entries:
        lines.append(raw_block.rstrip("\r\n"))
    lines.append("---")
    text = "\n".join(lines) + (f"\n\n{body.rstrip(chr(10))}\n" if body else "\n")
    return ("\ufeff" + text) if has_bom else text


def _serialize_new_note(meta: dict[str, Any], body: str) -> str:
    entries = [(key, f"{key}: {_format_yaml_value(key, meta[key])}\n") for key in KNOWN_KEYS if key in meta]
    return _serialize_entries(False, entries, body)


def _parse_moons(body: str) -> list[dict[str, Any]]:
    moons: list[dict[str, Any]] = []
    for line in body.splitlines():
        m = CHECKBOX_RE.match(line)
        if m:
            moons.append({"text": m.group(2).strip(), "done": m.group(1).lower() == "x"})
    return moons


def _safe_note_path(base_dir: Path, stem: str) -> Path:
    """
    Validate a note stem (allowing Unicode Obsidian filenames) and ensure
    the resolved file lies directly inside base_dir.
    """
    if not stem or "/" in stem or "\\" in stem or stem.startswith("."):
        raise NoteError("Tên ghi chú không hợp lệ.", 400)
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in stem):
        raise NoteError("Tên ghi chú không hợp lệ.", 400)
    resolved_base = base_dir.resolve()
    candidate = (resolved_base / f"{stem}.md").resolve()
    if not candidate.is_relative_to(resolved_base) or candidate.parent != resolved_base:
        raise NoteError("Đường dẫn ghi chú không hợp lệ.", 400)
    return candidate


def _file_mtime_iso(path: Path) -> str:
    try:
        return format_iso(dt.datetime.fromtimestamp(path.stat().st_mtime, tz=dt.timezone.utc))
    except OSError:
        return format_iso(now_local())


def _read_note_file(path: Path, *, strict_utf8: bool = False) -> dict[str, Any]:
    raw_bytes = path.read_bytes()
    if strict_utf8:
        try:
            raw = raw_bytes.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise NoteError("Tệp ghi chú không phải UTF-8 hợp lệ.", 400) from exc
    else:
        raw = raw_bytes.decode("utf-8", errors="replace")

    rev = _content_rev(raw_bytes)
    _, has_fm, entries, body = _split_front_matter(raw)
    meta = _extract_meta(entries) if has_fm else {}

    title = meta.get("title")
    if not isinstance(title, str) or not title.strip():
        title = path.stem

    color = meta.get("color")
    if not isinstance(color, str) or color not in VALID_COLORS:
        color = "gold"

    system = meta.get("system")
    if isinstance(system, str):
        system = system.strip() or None
    else:
        system = None

    done = bool(meta.get("done", False))

    fallback_time = _file_mtime_iso(path)
    created_dt = parse_timestamp(meta.get("created"))
    updated_dt = parse_timestamp(meta.get("updated"))
    started = format_iso(created_dt) if created_dt else fallback_time
    last = format_iso(updated_dt) if updated_dt else fallback_time

    return {
        "id": f"note:{path.stem}",
        "kind": "note",
        "title": title,
        "system": system,
        "started": started,
        "last": last,
        "moons": _parse_moons(body),
        "color": color,
        "done": done,
        "body": body.rstrip("\n") if has_fm else body,
        "rev": rev,
    }


def list_notes(ideas_dir: Path) -> list[dict[str, Any]]:
    """Read all active notes in ideas_dir without creating the directory."""
    with _NOTES_LOCK:
        if not ideas_dir.exists() or not ideas_dir.is_dir():
            return []
        notes: list[dict[str, Any]] = []
        for entry in sorted(ideas_dir.iterdir()):
            if not entry.is_file() or entry.suffix != ".md" or entry.name.startswith("."):
                continue
            try:
                notes.append(_read_note_file(entry, strict_utf8=False))
            except OSError:
                continue
        return notes


def list_trashed_notes(ideas_dir: Path, recorded_times: dict[str, str] | None = None) -> list[dict[str, Any]]:
    with _NOTES_LOCK:
        trash_dir = ideas_dir / ".trash"
        if not trash_dir.exists() or not trash_dir.is_dir():
            return []
        items: list[dict[str, Any]] = []
        for entry in sorted(trash_dir.iterdir()):
            if not entry.is_file() or entry.suffix != ".md" or entry.name.startswith("."):
                continue
            try:
                note = _read_note_file(entry, strict_utf8=False)
                note_id = f"note:{entry.stem}"
                destroyed_at = (recorded_times or {}).get(note_id) or _file_mtime_iso(entry)
                items.append(
                    {
                        "id": note_id,
                        "kind": "note",
                        "title": note["title"],
                        "destroyed_at": destroyed_at,
                    }
                )
            except OSError:
                continue
        return items


def create_note(ideas_dir: Path, payload: dict[str, Any]) -> dict[str, Any]:
    title = payload.get("title")
    if not isinstance(title, str) or not title.strip():
        raise NoteError("Thiếu tiêu đề ghi chú.", 400)
    title = title.strip()

    color = payload.get("color", "gold")
    if color is None:
        color = "gold"
    if not isinstance(color, str) or color not in VALID_COLORS:
        raise NoteError("Màu ghi chú không hợp lệ.", 400)

    system = payload.get("system", None)
    if system is not None:
        if not isinstance(system, str):
            raise NoteError("Hệ sao không hợp lệ.", 400)
        system = system.strip() or None

    body = payload.get("body", "")
    if body is None:
        body = ""
    if not isinstance(body, str):
        raise NoteError("Nội dung ghi chú không hợp lệ.", 400)

    done = bool(payload.get("done", False))
    now = format_iso(now_local())
    meta = {
        "title": title,
        "color": color,
        "system": system,
        "done": done,
        "created": now,
        "updated": now,
    }
    content = _serialize_new_note(meta, body)

    with _NOTES_LOCK:
        path = _atomic_create_unique(ideas_dir, slugify(title), content)
        return _read_note_file(path, strict_utf8=True)


def update_note(ideas_dir: Path, stem: str, payload: dict[str, Any]) -> dict[str, Any]:
    with _NOTES_LOCK:
        path = _safe_note_path(ideas_dir, stem)
        if not path.exists() or not path.is_file():
            raise NoteError("Không tìm thấy ghi chú.", 404)

        raw_bytes = path.read_bytes()
        try:
            raw = raw_bytes.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise NoteError("Tệp ghi chú không phải UTF-8 hợp lệ, từ chối ghi đè.", 400) from exc

        current_rev = _content_rev(raw_bytes)
        if "rev" in payload and payload["rev"] is not None:
            expected_rev = payload["rev"]
            if not isinstance(expected_rev, str) or expected_rev != current_rev:
                current_note = _read_note_file(path, strict_utf8=False)
                raise NoteError(
                    "Ghi chú vừa được sửa ở nơi khác.",
                    409,
                    payload={"error": "Ghi chú vừa được sửa ở nơi khác.", "note": current_note},
                )

        has_bom, has_fm, entries, body = _split_front_matter(raw)
        existing_meta = _extract_meta(entries) if has_fm else {}

        # Validate incoming edits before mutating anything.
        updates: dict[str, Any] = {}
        if "title" in payload:
            t = payload["title"]
            if not isinstance(t, str) or not t.strip():
                raise NoteError("Tiêu đề ghi chú không hợp lệ.", 400)
            updates["title"] = t.strip()
        if "color" in payload:
            c = payload["color"]
            if not isinstance(c, str) or c not in VALID_COLORS:
                raise NoteError("Màu ghi chú không hợp lệ.", 400)
            updates["color"] = c
        if "system" in payload:
            s = payload["system"]
            if s is not None and not isinstance(s, str):
                raise NoteError("Hệ sao không hợp lệ.", 400)
            updates["system"] = s.strip() or None if isinstance(s, str) else None
        if "done" in payload:
            if not isinstance(payload["done"], bool):
                raise NoteError("Trạng thái hoàn thành không hợp lệ.", 400)
            updates["done"] = payload["done"]
        if "body" in payload:
            b = payload["body"]
            if b is None:
                b = ""
            if not isinstance(b, str):
                raise NoteError("Nội dung ghi chú không hợp lệ.", 400)
            body = b

        updates["updated"] = format_iso(now_local())

        if not has_fm:
            defaults = {
                "title": stem,
                "color": "gold",
                "system": None,
                "done": False,
                "created": _file_mtime_iso(path),
                "updated": updates["updated"],
            }
            defaults.update(updates)
            new_entries = [(k, f"{k}: {_format_yaml_value(k, defaults[k])}\n") for k in KNOWN_KEYS]
        else:
            # Keep every untouched entry's raw block verbatim (including multi-line known keys & unknown keys).
            new_entries = []
            present_keys: set[str] = set()
            for key, raw_block in entries:
                if key in updates:
                    new_entries.append((key, f"{key}: {_format_yaml_value(key, updates[key])}\n"))
                    present_keys.add(key)
                else:
                    new_entries.append((key, raw_block))
                    if key is not None:
                        present_keys.add(key)
            # Ensure missing known keys are added without disturbing existing raw blocks.
            missing_defaults = {
                "title": stem,
                "color": "gold",
                "system": None,
                "done": False,
                "created": _file_mtime_iso(path),
                "updated": updates["updated"],
            }
            for k in KNOWN_KEYS:
                if k not in present_keys:
                    val = updates[k] if k in updates else existing_meta.get(k, missing_defaults[k])
                    new_entries.append((k, f"{k}: {_format_yaml_value(k, val)}\n"))

        _atomic_replace(path, _serialize_entries(has_bom, new_entries, body))
        return _read_note_file(path, strict_utf8=True)


def destroy_note(ideas_dir: Path, stem: str) -> tuple[str, str]:
    """
    Move ideas/<stem>.md into ideas/.trash/ without overwriting any file.
    Returns (trashed_note_id, title).
    """
    with _NOTES_LOCK:
        src = _safe_note_path(ideas_dir, stem)
        if not src.exists() or not src.is_file():
            raise NoteError("Không tìm thấy ghi chú.", 404)
        try:
            title = _read_note_file(src, strict_utf8=False)["title"]
        except OSError:
            title = stem
        trash_dir = ideas_dir / ".trash"
        dst = _atomic_move_unique(src, trash_dir, stem)
        return f"note:{dst.stem}", title


def restore_note(ideas_dir: Path, stem: str) -> str:
    """
    Move ideas/.trash/<stem>.md back into ideas/ without overwriting any file.
    Returns the restored note id.
    """
    with _NOTES_LOCK:
        trash_dir = ideas_dir / ".trash"
        if not trash_dir.exists():
            raise NoteError("Không tìm thấy ghi chú trong thùng rác.", 404)
        src = _safe_note_path(trash_dir, stem)
        if not src.exists() or not src.is_file():
            raise NoteError("Không tìm thấy ghi chú trong thùng rác.", 404)
        dst = _atomic_move_unique(src, ideas_dir, stem)
        return f"note:{dst.stem}"
