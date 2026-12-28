"""Configuration, pricing weights, project mapping, and time helpers."""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import shlex
import sys
from pathlib import Path
from typing import Any

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 4321
SCAN_INTERVAL_SECONDS = 30.0
RENAME_SECONDS = 60.0  # for this long after /rename, /api/universe reads the logs before it answers
TINY_TOKEN_THRESHOLD = 500
TINY_AGY_STEPS_THRESHOLD = 5
DEFAULT_TITLE = "(untitled)"
OTHER_SYSTEM = "Other"
EXCLUDED_MARKER = "/.orca/bots/counseling-bot"
VALID_COLORS = ("gold", "pink", "cyan", "lime", "orange", "violet")
VALID_RANGES = ("7d", "30d", "all")
TOOLS = ("claude", "opencode", "agy")

SKIP_SWARM_DIRS = {"node_modules", ".venv", ".git", ".trash"}
MAX_SWARM_DEPTH = 6

# Claude pricing: (input, cache_5m, cache_1h, cache_read, output) USD per 1M tokens.
# Source: https://platform.claude.com/docs/en/about-claude/pricing (2026-12-23)
SONNET_56_RATES = (2.0, 2.5, 4.0, 0.10, 10.0)
CLAUDE_PREFIX_RATES: tuple[tuple[str, tuple[float, float, float, float, float]], ...] = (
    ("claude-fable-5-2", (8.0, 10.0, 16.0, 0.20, 40.0)),
    ("claude-fable-5-1", (10.0, 12.5, 20.0, 0.25, 50.0)),
    ("claude-fable-5", (10.0, 12.5, 20.0, 1.0, 50.0)),
    ("claude-opus-5-6", (4.0, 5.0, 8.0, 0.20, 20.0)),
    ("claude-opus-5-5", (4.0, 5.0, 8.0, 0.20, 20.0)),
    ("claude-opus-5", (5.0, 6.25, 10.0, 0.50, 25.0)),
    ("claude-opus-4-5", (5.0, 6.25, 10.0, 0.50, 25.0)),
    ("claude-opus-4-6", (5.0, 6.25, 10.0, 0.50, 25.0)),
    ("claude-opus-4-7", (5.0, 6.25, 10.0, 0.50, 25.0)),
    ("claude-opus-4-8", (5.0, 6.25, 10.0, 0.50, 25.0)),
    ("claude-sonnet-5-6", SONNET_56_RATES),
    ("claude-sonnet-5-5", SONNET_56_RATES),
    ("claude-sonnet-5", (2.0, 2.5, 4.0, 0.20, 10.0)),
    ("claude-sonnet-4", (3.0, 3.75, 6.0, 0.30, 15.0)),
    ("claude-haiku-4-5", (1.0, 1.25, 2.0, 0.10, 5.0)),
)
HAIKU_55_LOW_RATES = (0.10, 0.125, 0.20, 0.01, 0.50)
HAIKU_55_HIGH_RATES = (0.50, 0.625, 1.0, 0.05, 2.50)
HAIKU_PROMPT_CUTOFF = 100_000

# One unit system for every tool: how much token work a message was, whatever the model costs.
TOKEN_UNITS = {
    "input": 1.0,
    "output": 5.0,
    "reasoning": 5.0,
    "cache_read": 0.1,
    "cache_write": 1.25,
}

LOCAL_CONFIG = Path(__file__).resolve().parent.parent / "config.local.json"


def load_group_dirs(path: Path = LOCAL_CONFIG) -> tuple[str, ...]:
    """Folders directly under ~/repos that only group projects (git-ignored config.local.json)."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        names = data.get("group_dirs", [])
        if not isinstance(names, list) or not all(isinstance(n, str) for n in names):
            raise ValueError("group_dirs must be a list of names")
    except FileNotFoundError:
        return ()
    except (OSError, ValueError, AttributeError) as exc:
        print(f"Ignoring {path.name}: {exc}", file=sys.stderr)
        return ()
    return tuple(n.strip("/ ") for n in names if n.strip("/ "))


GROUP_DIRS = load_group_dirs()

_FRAC_RE = re.compile(r"(\.\d{6})\d+")


def get_paths() -> dict[str, Path]:
    """Resolve runtime paths from environment with defaults."""
    home = Path.home()
    data_dir = Path(os.environ.get("UNIVERSE_DATA_DIR") or (home / ".local" / "share" / "universe")).expanduser()
    ideas_dir = Path(os.environ.get("UNIVERSE_IDEAS_DIR") or (home / "repos" / "ideas")).expanduser()
    claude_dir = Path(os.environ.get("UNIVERSE_CLAUDE_DIR") or (home / ".claude" / "projects")).expanduser()
    opencode_db = Path(
        os.environ.get("UNIVERSE_OPENCODE_DB") or (home / ".local" / "share" / "opencode" / "opencode.db")
    ).expanduser()
    agy_db = Path(
        os.environ.get("UNIVERSE_AGY_DB") or (home / ".gemini" / "antigravity-cli" / "conversation_summaries.db")
    ).expanduser()
    repos_dir = Path(os.environ.get("UNIVERSE_REPOS_DIR") or (home / "repos")).expanduser()
    trash_dir = Path(os.environ.get("XDG_DATA_HOME") or (home / ".local" / "share")).expanduser() / "Trash"
    web_dir = Path(__file__).resolve().parent.parent / "web"
    return {
        "home": home,
        "data_dir": data_dir,
        "history_db": data_dir / "history.db",
        "state_json": data_dir / "state.json",
        "ideas_dir": ideas_dir,
        "claude_dir": claude_dir,
        "opencode_db": opencode_db,
        "agy_db": agy_db,
        "repos_dir": repos_dir,
        "trash_dir": trash_dir,
        "web_dir": web_dir,
    }


def local_tz() -> dt.tzinfo:
    return dt.datetime.now().astimezone().tzinfo or dt.timezone.utc


def now_local() -> dt.datetime:
    return dt.datetime.now(local_tz())


def format_iso(value: dt.datetime) -> str:
    return value.astimezone(local_tz()).isoformat(timespec="seconds")


def parse_timestamp(raw: Any) -> dt.datetime | None:
    """Parse ISO strings (including 9-digit fractional seconds) or epoch seconds/ms."""
    if raw is None or raw == "":
        return None
    if isinstance(raw, (int, float)):
        # Treat large values as milliseconds since epoch.
        ts = float(raw) / 1000.0 if abs(float(raw)) >= 1e11 else float(raw)
        try:
            return dt.datetime.fromtimestamp(ts, tz=dt.timezone.utc).astimezone(local_tz())
        except (OSError, OverflowError, ValueError):
            return None
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text or text.startswith("0001-01-01"):
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    text = text.replace(" ", "T", 1) if len(text) > 10 and text[10] == " " else text
    text = _FRAC_RE.sub(r"\1", text)
    try:
        parsed = dt.datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=local_tz())
    else:
        parsed = parsed.astimezone(local_tz())
    if parsed.year <= 1:
        return None
    return parsed


def day_of(value: dt.datetime) -> str:
    return value.astimezone(local_tz()).date().isoformat()


def range_bounds(range_name: str, today: dt.date | None = None) -> tuple[str | None, str]:
    """Return (start_day_inclusive or None for all, end_day_inclusive)."""
    end = today or now_local().date()
    if range_name == "7d":
        start = end - dt.timedelta(days=6)
        return start.isoformat(), end.isoformat()
    if range_name == "30d":
        start = end - dt.timedelta(days=29)
        return start.isoformat(), end.isoformat()
    return None, end.isoformat()


def is_excluded_folder(folder: str | None) -> bool:
    if not folder:
        return False
    norm = folder.replace("\\", "/").rstrip("/")
    return EXCLUDED_MARKER in norm or norm.endswith(EXCLUDED_MARKER)


def display_cwd(folder: str | None, home: Path | None = None) -> str:
    if not folder:
        return "~"
    home_str = str(home or Path.home()).rstrip("/")
    norm = folder.rstrip("/")
    if norm == home_str:
        return "~"
    if norm.startswith(home_str + "/"):
        return "~" + norm[len(home_str):]
    return folder


def _worktree_source(folder: str) -> str | None:
    """The main folder of the repository that `folder` is a git worktree of."""
    # shortcut: a removed worktree goes back to "Other", store the project at scan time if that matters
    for place in (Path(folder), *Path(folder).parents):
        link = place / ".git"
        if link.is_dir():
            return None
        if link.is_file():
            try:
                target = link.read_text(encoding="utf-8").removeprefix("gitdir:").strip()
            except (OSError, ValueError):
                return None
            source, found, _ = os.path.normpath(place / target).partition("/.git/worktrees/")
            return source if found else None
    return None


def project_from_folder(folder: str | None, home: Path | None = None) -> str:
    """Map a session/board folder to its project system ID."""
    if not folder:
        return OTHER_SYSTEM
    home_path = home or Path.home()
    norm = folder.strip().rstrip("/")
    if norm.startswith("~/"):
        norm = str(home_path / norm[2:])
    elif norm == "~":
        norm = str(home_path)
    repos_str = str(home_path / "repos").rstrip("/")
    if norm == repos_str:
        return "repos"
    if os.path.isabs(norm) and not norm.startswith(repos_str + "/"):
        norm = _worktree_source(norm) or norm
    if not norm.startswith(repos_str + "/"):
        return OTHER_SYSTEM
    parts = [p.strip() for p in norm[len(repos_str) + 1 :].split("/")]
    if parts[0] in GROUP_DIRS:
        parts = parts[1:]
    return (parts[0] if parts else "") or "repos"


def system_display_name(system_id: str) -> str:
    return "Lab" if system_id == "lab" else system_id


def project_folder(system: str, home: Path | None = None) -> Path | None:
    """Where a new session of this project starts: the opposite of project_from_folder."""
    home_path = home or Path.home()
    repos = home_path / "repos"
    if system in (OTHER_SYSTEM, "repos"):
        return repos if system == "repos" else home_path
    places = (repos / system, *(repos / group / system for group in GROUP_DIRS))
    return next((p for p in places if p.is_dir()), None)


def new_command(tool: str, folder: str) -> str:
    return f"cd {shlex.quote(folder)} && exec {tool}"


def resume_command(tool: str, cwd: str | None, session_id: str) -> str:
    # exec: the tab closes together with the session, so a tab that is there is a session that is open.
    target = cwd if cwd else str(Path.home())
    if target == "~":
        target = str(Path.home())
    elif target.startswith("~/"):
        target = str(Path.home() / target[2:])
    quoted_cwd = shlex.quote(target)
    quoted_id = shlex.quote(session_id)
    if tool == "claude":
        return f"cd {quoted_cwd} && exec claude --resume {quoted_id}"
    if tool == "opencode":
        return f"cd {quoted_cwd} && exec opencode --session {quoted_id}"
    if tool == "agy":
        return f"cd {quoted_cwd} && exec agy --conversation {quoted_id}"
    return f"cd {quoted_cwd}"


def claude_weight(
    model: str | None,
    input_tokens: int,
    output_tokens: int,
    cache_read_tokens: int,
    cache_5m_tokens: int,
    cache_1h_tokens: int,
) -> tuple[float, bool]:
    """Return (weight, is_unknown_model) for one Claude message."""
    model_id = (model or "").strip()
    is_unknown = False
    rates: tuple[float, float, float, float, float] | None = None

    if model_id.startswith("claude-haiku-5-5"):
        prompt = input_tokens + cache_read_tokens + cache_5m_tokens + cache_1h_tokens
        rates = HAIKU_55_HIGH_RATES if prompt > HAIKU_PROMPT_CUTOFF else HAIKU_55_LOW_RATES
    else:
        for prefix, r in CLAUDE_PREFIX_RATES:
            if model_id.startswith(prefix):
                rates = r
                break

    if rates is None:
        rates = SONNET_56_RATES
        is_unknown = True

    in_r, c5_r, c1h_r, read_r, out_r = rates
    weight = (
        input_tokens * in_r
        + cache_5m_tokens * c5_r
        + cache_1h_tokens * c1h_r
        + cache_read_tokens * read_r
        + output_tokens * out_r
    ) / 1_000_000.0
    return weight, is_unknown


def token_units(
    input_tokens: int,
    output_tokens: int,
    reasoning_tokens: int,
    cache_read_tokens: int,
    cache_write_tokens: int,
) -> float:
    """Comparable across tools and models; this is what the statistics page adds up."""
    return (
        input_tokens * TOKEN_UNITS["input"]
        + output_tokens * TOKEN_UNITS["output"]
        + reasoning_tokens * TOKEN_UNITS["reasoning"]
        + cache_read_tokens * TOKEN_UNITS["cache_read"]
        + cache_write_tokens * TOKEN_UNITS["cache_write"]
    ) / 1_000_000.0
