"""Talk to the Orca desktop app through its command line."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any


TIMEOUT = "timeout"


class OrcaError(Exception):
    def __init__(self, message: str, code: str = "") -> None:
        super().__init__(message)
        self.code = code  # what Orca called the problem, if it said so


def _binary() -> str:
    shim = Path.home() / ".config" / "orca" / "linux-orca-cli-shim" / "orca"
    # On many Linux systems /usr/bin/orca is the GNOME screen reader, so prefer Orca's own path.
    for candidate in (os.environ.get("ORCA_CLI_COMMAND"), str(shim), shutil.which("orca")):
        if candidate and os.access(candidate, os.X_OK):
            return candidate
    raise OrcaError("The orca command is not on this machine.")


def run(*args: str, timeout: int = 20) -> dict[str, Any]:
    try:
        proc = subprocess.run(
            [_binary(), *args, "--json"], capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL
        )
    except (OSError, ValueError, subprocess.TimeoutExpired) as exc:  # ValueError: a NUL in an argument
        code = TIMEOUT if isinstance(exc, subprocess.TimeoutExpired) else ""
        raise OrcaError("Orca did not answer. Open Orca and try again.", code) from exc
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        data = None
    if proc.returncode != 0 or not isinstance(data, dict) or data.get("ok") is False:
        error = data.get("error") if isinstance(data, dict) else None
        code = str(error.get("code") or "") if isinstance(error, dict) else ""
        raise OrcaError("Orca refused the request. Check that Orca is running, then try again.", code)
    result = data.get("result", data)
    return result if isinstance(result, dict) else {}


def pick_workspace(workspaces: list[dict[str, Any]], folder: str) -> dict[str, Any] | None:
    """The deepest workspace holding the folder; otherwise the first one (the command does its own cd)."""
    usable = [w for w in workspaces if w.get("id") and w.get("path")]
    holding = [w for w in usable if folder == w["path"] or folder.startswith(w["path"].rstrip("/") + "/")]
    if holding:
        return max(holding, key=lambda w: len(w["path"]))
    return usable[0] if usable else None


def open_terminal(command: str, folder: str, title: str, focus: bool = True) -> tuple[str, str]:
    """Start the command in a new tab and return the names of the workspace and the terminal."""
    workspace = pick_workspace(run("worktree", "list").get("worktrees") or [], folder)
    if workspace is None:
        raise OrcaError("Orca has no workspace to open a tab in.")
    title = "".join(c if c.isprintable() else " " for c in title)
    created = run(
        "terminal", "create", "--worktree", f"id:{workspace['id']}",
        f"--title={title[:60] or 'universe'}", "--command", command, *(["--focus"] if focus else []),
    )
    handle = str((created.get("terminal") or {}).get("handle") or "")
    return str(workspace.get("displayName") or workspace["path"]), handle
