"""The slash commands that the writing box of a session suggests: names and descriptions only, nothing is run."""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from pathlib import Path
from typing import Any

# Built into the tools: name, arguments, description. Only those that work from the page: a command that opens a menu or a
# view in the terminal, prints only there, or leaves the session, would do so where nobody sees it.
# <x> must be given, [x] may be.
BUILT_IN = {
    "claude": [
        ("compact", "[what to keep]", "Summarize the conversation to free up context"),
        ("rename", "<name>", "Rename this session"),
        ("model", "<model>", "Switch the model, also for new sessions"),
        ("effort", "<level>", "Set how hard the model thinks: low to max, or auto"),
        ("goal", "<condition>", "Keep working until the condition is met"),
        ("init", "", "Write a CLAUDE.md for this project"),
        ("code-review", "[level] [target]", "Review the current changes for bugs"),
        ("simplify", "[target]", "Clean up the changed code"),
        ("security-review", "", "Look for security problems in the changes of this branch"),
        ("deep-research", "<question>", "Search the web and write a report with sources"),
        ("batch", "<instruction>", "Make a large change in many parallel pieces"),
        ("loop", "[interval] [prompt]", "Run a prompt again and again"),
        ("debug", "[description]", "Look into a problem with this session"),
        ("doctor", "", "Check the setup of Claude Code"),
    ],
    "opencode": [
        ("compact", "", "Summarize the conversation to free up context"),
        ("rename", "<name>", "Rename this session"),
        ("init", "", "Write an AGENTS.md for this project"),
        ("review", "[commit|branch|pr]", "Review changes, by default those not committed"),
        ("goal", "<objective>", "Keep working until the objective is met"),
        ("automation", "[request]", "Create or manage the automations of this project"),
    ],
    "agy": [
        ("compact", "[message]", "Summarize the conversation to free up context"),
        ("rename", "<name>", "Rename this session"),
        ("effort", "<level>", "Set how hard the model thinks: low to max"),
        ("goal", "<objective>", "Keep working until the goal is met"),
        ("grill-me", "[task]", "Be asked about the task, one question at a time, before the work starts"),
        ("boost", "<task>", "Think a task through with several agents"),
        ("browser", "<task>", "Do a task in the browser"),
        ("swarm", "<task>", "Run several agents on one task"),
        ("teamwork", "<task>", "Start a team of agents for a long project"),
        ("schedule", "<when> <task>", "Do a task later or regularly"),
        ("learn", "[instruction]", "Keep a correction as a rule or a skill"),
        ("antigravity-guide", "[question]", "Ask how to use Antigravity"),
    ],
}
_NAME = re.compile(r"[\w.-]+(?::[\w.-]+)*")
_FIELD = re.compile(r"^([\w-]+):[ \t]*(.*(?:\n(?:[ \t]+.*|[ \t]*(?=\n)))*)", re.MULTILINE)


def _fields(path: Path) -> dict[str, str]:
    """The settings at the top of a Markdown file. shortcut: single texts only, no lists, which nothing here needs."""
    try:
        with path.open(encoding="utf-8", errors="replace") as f:
            head = f.read(16_000)
    except OSError:
        return {}
    found = re.match(r"\ufeff?---[ \t]*\n(.*?)\n---", head, re.DOTALL)
    fields = {}
    for key, value in _FIELD.findall(found[1] + "\n") if found else []:
        value = " ".join(re.sub(r"^[>|][+-]?\d*[ \t]*\n", "", value).split())
        if len(value) > 1 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        fields[key] = value
    return fields


def _entry(path: Path, name: str, prefix: str) -> tuple[str, str, str] | None:
    fields = _fields(path)
    if fields.get("user-invocable") == "false" or fields.get("disable-slash-command") == "true":
        return None
    name = fields.get("name") or name
    if prefix and not name.startswith(prefix):
        name = prefix + name
    return (name, fields.get("argument-hint", ""), fields.get("description", "")) if _NAME.fullmatch(name) else None


def _skills(folder: Path, prefix: str = "") -> Iterator[tuple[str, str, str] | None]:
    for path in sorted(folder.glob("*/SKILL.md")):
        yield _entry(path, path.parent.name, prefix)


def _files(folder: Path, prefix: str = "") -> Iterator[tuple[str, str, str] | None]:
    for path in sorted(folder.rglob("*.md")):
        yield _entry(path, ":".join(path.relative_to(folder).with_suffix("").parts), prefix)


def _read_json(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _plugins(root: Path, projects: list[Path]) -> Iterator[tuple[str, str, str] | None]:
    installed = _read_json(root / "plugins" / "installed_plugins.json").get("plugins")
    enabled = _read_json(root / "settings.json").get("enabledPlugins")
    for key, copies in installed.items() if isinstance(installed, dict) else ():
        if isinstance(enabled, dict) and enabled.get(key) is False:
            continue
        for copy in copies if isinstance(copies, list) else ():
            if not isinstance(copy, dict) or not isinstance(copy.get("installPath"), str):
                continue
            if copy.get("projectPath") and Path(copy["projectPath"]) not in projects:
                continue
            folder = Path(copy["installPath"])
            prefix = key.partition("@")[0] + ":"
            extra = _read_json(folder / ".claude-plugin" / "plugin.json").get("skills") or []
            yield from _files(folder / "commands", prefix)
            yield from _skills(folder / "skills", prefix)
            for path in [extra] if isinstance(extra, str) else extra:
                skill = folder / str(path)
                yield _entry(skill / "SKILL.md", skill.name, prefix) if (skill / "SKILL.md").is_file() else None


def _project_folders(folder: Path, home: Path) -> list[Path]:
    """The folder of the session and those above it, up to the root of its repository."""
    found = []
    for path in (folder, *folder.parents):
        if path == home:
            break
        found.append(path)
        if (path / ".git").exists():
            return found
    return found[:1]


def list_commands(paths: dict[str, Path], tool: str, folder: str) -> list[dict[str, str]]:
    projects = _project_folders(Path(folder), paths["home"])
    found: list[Any] = list(BUILT_IN[tool])
    if tool == "claude":
        root = paths["claude_dir"].parent
        for base in [root, *(p / ".claude" for p in projects)]:
            found += [*_skills(base / "skills"), *_files(base / "commands")]
        found += _plugins(root, projects)
        for account in sorted((root / "skills" / "synced").glob("*")):
            found += _skills(account, "anthropic-skills:")
    elif tool == "opencode":
        for base in [paths["home"] / ".config" / "opencode", *(p / ".opencode" for p in projects)]:
            found += [*_files(base / "commands"), *_files(base / "command")]
    else:
        root = paths["agy_db"].parent
        for base in [root.parent / "config", *(p / ".agents" for p in projects), root / "builtin"]:
            found += _skills(base / "skills")
    names: dict[str, dict[str, str]] = {}
    for name, hint, about in filter(None, found):
        names.setdefault(name, {"name": name, "hint": hint[:80], "about": about[:300]})
    return list(names.values())
