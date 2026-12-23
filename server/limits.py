"""Weekly limits: the real percentages Orca shows, and an estimate of what 100% is."""

from __future__ import annotations

import datetime as dt
import sqlite3
from typing import Any

from . import orca
from .config import format_iso, parse_timestamp

# Our tool name -> the provider name in Orca. Free opencode models have no weekly limit.
PROVIDERS = {"claude": "claude", "agy": "antigravity"}
PERIODS_USED = 4  # recent periods behind the estimate
MIN_PERCENT = 3  # Orca gives whole percents, so an estimate from less is mostly rounding
SAME_WINDOW = dt.timedelta(minutes=10)  # readings of one window differ by seconds

# One row is a period in which the percentage only rose. A reset or another plan in the middle of a
# week starts a new row, whose `base` is the first percentage read in it.
SCHEMA = """
CREATE TABLE IF NOT EXISTS weekly_limits (
    id INTEGER PRIMARY KEY,
    tool TEXT NOT NULL,
    plan TEXT NOT NULL,
    starts TEXT NOT NULL,
    ends TEXT NOT NULL,
    base REAL NOT NULL,
    percent REAL NOT NULL,
    seen TEXT NOT NULL
);
"""


def read_weekly() -> list[dict[str, Any]]:
    """Current weekly window of each tool, as Orca last read it. Account names are left out."""
    try:
        rates = orca.run("account", "list").get("rateLimits")
    except orca.OrcaError:
        return []
    found = []
    for tool, provider in PROVIDERS.items():
        try:
            entry = rates[provider]
            week = entry["weekly"]
            ends = parse_timestamp(week["resetsAt"])
            found.append({
                "tool": tool, "plan": str(entry.get("planType") or ""), "percent": float(week["usedPercent"]),
                "starts": format_iso(ends - dt.timedelta(minutes=week["windowMinutes"])), "ends": format_iso(ends),
                "seen": format_iso(parse_timestamp(entry["updatedAt"])),
            })
        except (AttributeError, KeyError, OverflowError, TypeError, ValueError):
            continue  # not read yet, or a format this version does not know
    return found


def save_weekly(conn: sqlite3.Connection, windows: list[dict[str, Any]]) -> None:
    for new in windows:
        last = conn.execute(
            "SELECT * FROM weekly_limits WHERE tool = ? ORDER BY seen DESC, id DESC LIMIT 1", (new["tool"],)
        ).fetchone()
        base = 0.0
        if last is not None:
            if new["seen"] <= last["seen"]:
                continue
            gap = dt.datetime.fromisoformat(new["ends"]) - dt.datetime.fromisoformat(last["ends"])
            same = abs(gap) <= SAME_WINDOW
            if same and new["plan"] == last["plan"] and new["percent"] >= last["percent"] - 1:  # 1 = rounding
                conn.execute(
                    "UPDATE weekly_limits SET percent = MAX(percent, ?), seen = ? WHERE id = ?",
                    (new["percent"], new["seen"], last["id"]),
                )
                continue
            if same or new["starts"] < last["seen"]:  # it overlaps what was counted before
                base, new = new["percent"], new | {"starts": new["seen"]}
            # A period without use says nothing about the size of a week.
            conn.execute("DELETE FROM weekly_limits WHERE id = ? AND percent <= base", (last["id"],))
        conn.execute(
            """
            INSERT INTO weekly_limits (tool, plan, starts, ends, base, percent, seen)
            VALUES (:tool, :plan, :starts, :ends, :base, :percent, :seen)
            """,
            new | {"base": base},
        )


def weekly_limits(conn: sqlite3.Connection, now: str) -> dict[str, dict[str, Any]]:
    """Per tool: the current window and `week_tokens`, the tokens that would use up a whole week (None if unknown)."""
    result: dict[str, dict[str, Any]] = {}
    for tool in PROVIDERS:
        rows = conn.execute(
            """
            SELECT * FROM weekly_limits
            WHERE tool = :tool AND plan = (SELECT plan FROM weekly_limits WHERE tool = :tool ORDER BY seen DESC, id DESC)
            ORDER BY seen DESC, id DESC LIMIT :n
            """,
            {"tool": tool, "n": PERIODS_USED},
        ).fetchall()
        if not rows:
            continue
        tokens = percent = 0.0
        for row in rows:
            used = conn.execute(
                """
                SELECT COALESCE(SUM(input_tokens + output_tokens + reasoning_tokens
                                    + cache_read_tokens + cache_creation_tokens), 0)
                FROM messages WHERE tool = ? AND time > ? AND time <= ?
                """,
                (tool, row["starts"], row["seen"]),
            ).fetchone()
            tokens, percent = tokens + used[0], percent + row["percent"] - row["base"]
        known = percent >= MIN_PERCENT and tokens > 0
        current = rows[0] if rows[0]["ends"] > now else None
        result[tool] = {
            "percent": current["percent"] if current else None,
            "resets": current["ends"] if current else None,
            "seen": rows[0]["seen"],
            "week_tokens": round(tokens / percent * 100) if known else None,
        }
    return result
