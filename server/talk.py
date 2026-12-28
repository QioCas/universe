"""Write to a session from the page: into the Orca tab where it is open, or into a new tab that resumes it."""

from __future__ import annotations

import contextlib
import json
import os
import re
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from . import orca

MAX_LENGTH = 8000
START_SECONDS = 40  # a long session takes a while to come back
UNNAMED = "new-"  # starts our id of an agy conversation until agy gives it one, with its first message
APPEAR_SECONDS = 5  # an agent that is ready shows which session it has open within this time
LOAD_SECONDS = 5  # for Orca to load a tab again
LATE = "The session has not started in its Orca tab yet. Look there: it may be asking you something."
PROC = Path("/proc")


class TalkError(orca.OrcaError):
    """The message was not sent, for a reason that the user can do something about."""


@dataclass
class Tab:
    """A terminal that this app opened for a session."""

    handle: str
    seen: bool = False  # the session was found open in it at least once
    ready: bool = False  # the agent takes messages


@dataclass
class Place:
    kind: str  # "tab" (in Orca), "background" (without a terminal), "elsewhere" (outside Orca), "closed"
    handle: str | None = None  # its terminal in Orca
    pid: int | None = None
    told: str = "idle"  # by Claude: "working", "waiting" or "idle"
    loaded: bool = True  # False: Orca has the tab, but its window has not loaded it, so nothing can be typed there


_tabs: dict[str, Tab] = {}  # "<tool>:<session>" -> the tab opened for it, by this page or for a swarm board
_locks: dict[str, threading.Lock] = {}
_guard = threading.Lock()


def lock(tool: str, session: str) -> threading.Lock:
    """Held while a session is looked up and opened, so that two messages cannot open it twice."""
    with _guard:
        return _locks.setdefault(f"{tool}:{session}", threading.Lock())


def remember(tool: str, session: str, handle: str) -> None:
    _tabs[f"{tool}:{session}"] = Tab(handle)


def _environment(pid: int | str) -> dict[bytes, bytes]:
    items = (PROC / str(pid) / "environ").read_bytes().split(b"\0")
    return {name: value for name, _, value in (item.partition(b"=") for item in items)}


def _processes(name: str) -> list[int]:
    found = []
    for proc in PROC.glob("[0-9]*"):
        try:
            if (proc / "comm").read_text().strip() == name:
                found.append(int(proc.name))
        except (OSError, ValueError):
            continue
    return found


def claude_sessions() -> list[dict[str, Any]] | None:
    """Every Claude session open on this computer; None when Claude does not say.

    Claude lists the sessions of one configuration folder, and Orca gives each account its own.
    """
    homes: set[str | None] = {None, os.environ.get("CLAUDE_CONFIG_DIR") or None}  # None: Claude's default folder
    for pid in _processes("claude"):
        try:
            homes.add(os.fsdecode(_environment(pid).get(b"CLAUDE_CONFIG_DIR", b"")) or None)
        except OSError:
            continue

    def ask(home: str | None) -> list[dict[str, Any]] | None:
        env = {k: v for k, v in os.environ.items() if k != "CLAUDE_CONFIG_DIR"} | ({"CLAUDE_CONFIG_DIR": home} if home else {})
        try:
            done = subprocess.run(["claude", "agents", "--json"], capture_output=True, text=True, timeout=20,
                                  stdin=subprocess.DEVNULL, env=env)
            found = json.loads(done.stdout)
        except (OSError, subprocess.TimeoutExpired, ValueError):
            return None
        return [a for a in found if isinstance(a, dict)] if isinstance(found, list) else None

    with ThreadPoolExecutor(max_workers=4) as pool:
        lists = list(pool.map(ask, homes))
    return None if None in lists else [a for part in lists for a in part or []]


def _agy_shows(pid: int) -> str | None:
    """The conversation in this agy now. (It keeps the files of earlier ones open, but not their lock.)"""
    try:
        for fd in (PROC / str(pid) / "fd").iterdir():
            if found := re.search(r"/presence/([^/]+)\.lock$", os.readlink(fd)):
                return found[1]
    except OSError:
        pass
    return None


def _agy_has_open(pid: int, session: str) -> bool:
    """Has it loaded this conversation? If another agy shows it too, only the first one has the lock."""
    try:
        return any(os.readlink(fd).endswith(f"/conversations/{session}.db") for fd in (PROC / str(pid) / "fd").iterdir())
    except OSError:
        return False


def _agy_process(session: str) -> int | None:
    return next((pid for pid in _processes("agy") if _agy_shows(pid) == session), None)


def _terminal_of(pid: Any) -> str | None:
    """The Orca terminal in which this process is in front (Linux only)."""
    name = b"ORCA_TERMINAL_HANDLE"
    try:
        def stat(process: int | str) -> list[str]:
            # After the name: state, parent, group, session, tty, group in front of the terminal
            return (PROC / str(process) / "stat").read_text().rpartition(")")[2].split()

        fields = stat(int(pid))
        if fields[2] != fields[5]:
            return None  # started by another agent, whose terminal it only inherited
        handle = _environment(int(pid)).get(name)
        # tmux, an editor or another terminal window that was started in an Orca tab hands the name of that tab
        # down to its own terminals. So look at who started this one: Orca itself, which has no such name.
        starter = stat(fields[3])[1]
        by_orca = (PROC / starter / "comm").read_text().startswith("orca-terminal")
        if not handle or not by_orca or _environment(starter).get(name):
            return None
        return handle.decode()
    except (OSError, ValueError, TypeError, IndexError):
        return None


def _is_loaded(handle: str) -> bool:
    """Orca calls a tab connected once its window has loaded it: not yet after a restart, or in a workspace at rest."""
    terminals = orca.run("terminal", "list").get("terminals") or []
    return any(t.get("handle") == handle and t.get("connected") for t in terminals)


def _load(handle: str) -> None:
    late = "Orca has not loaded the tab of this session. Click that tab in Orca, then try again."
    try:
        orca.run("terminal", "switch", "--terminal", handle)
    except orca.OrcaError as exc:
        raise TalkError(late) from exc
    end = time.monotonic() + LOAD_SECONDS
    while not _is_loaded(handle):
        if time.monotonic() > end:
            raise TalkError(late)
        time.sleep(0.3)


def _find(tool: str, session: str) -> Place:
    tab = _tabs.get(f"{tool}:{session}")
    place = Place("closed")
    if tool == "claude":
        known = claude_sessions()
        if known is None:
            raise orca.OrcaError("Claude did not say whether this session is open. Try again.")
        entry = next((a for a in known if a.get("sessionId") == session), None)
        if entry:
            told = "working" if entry.get("status") == "busy" else "waiting" if entry.get("state") == "blocked" else "idle"
            if entry.get("kind") == "background":
                place = Place("background", tab.handle if tab else None, told=told)
            else:
                place = Place("elsewhere", _terminal_of(entry.get("pid")), entry.get("pid"), told)
    elif tool == "agy" and (pid := _agy_process(session)):
        place = Place("elsewhere", _terminal_of(pid), pid)
    # Until the session has shown up in our tab, it is still starting there. If it was there before, the tab shows
    # another session by now. Only opencode does not tell.
    if place.kind == "closed" and tab and (tool == "opencode" or not tab.seen):
        place.handle = tab.handle
    if place.handle:
        loaded = _is_loaded(place.handle)
        if loaded or place.pid:  # the process proves that the session is in this tab, whatever Orca has loaded
            if tab and tab.handle == place.handle and place.kind != "closed":
                tab.seen = True
            return Place("tab", place.handle, place.pid, place.told, loaded)
        if tab and tab.handle == place.handle and _tabs.get(f"{tool}:{session}") is tab:
            del _tabs[f"{tool}:{session}"]
    return Place(place.kind, None, place.pid, place.told)


def is_open(tool: str, session: str) -> bool:
    """Two copies of one session would write to the same log, so unknown counts as open."""
    try:
        return _find(tool, session).kind != "closed"
    except orca.OrcaError:
        return True


def _open(place: Place, tool: str, session: str, folder: str, title: str, command: str, focus: bool) -> tuple[str, str]:
    if place.kind == "elsewhere":
        raise TalkError("This session is open in a terminal outside Orca. Write to it there, or close it first.")
    if place.kind == "background":
        command = f"exec claude attach {session.partition('-')[0]}"  # it goes on running, so join it
    workspace, handle = orca.open_terminal(command, folder, title, focus=focus)
    remember(tool, session, handle)
    return workspace, handle


def _told(handle: str) -> str | None:
    """What Orca knows about the agent in this terminal."""
    places = orca.run("worktree", "ps", timeout=5).get("worktrees") or []
    return next((a.get("state") for w in places for a in w.get("agents") or [] if a.get("address") == handle), None)


def _wait_for_agent(tool: str, handle: str) -> None:
    """Orca also calls a shell idle, but what is typed before it has started the agent can get lost."""
    end = time.monotonic() + START_SECONDS
    while True:
        if any(_terminal_of(pid) == handle for pid in _processes(tool)):
            # opencode fills the whole screen; until then it does not listen.
            if tool != "opencode" or (orca.run("terminal", "read", "--terminal", handle).get("terminal") or {}).get("source") == "screen":
                return
        if time.monotonic() > end:
            raise TalkError(LATE)
        time.sleep(0.3)


def _wait_until_ready(tool: str, session: str, tab: Tab) -> None:
    late = LATE
    tells = tool != "opencode" and not session.startswith(UNNAMED)
    if not tells:
        _wait_for_agent(tool, tab.handle)
    if _told(tab.handle) != "working":  # at work: it takes messages, and may do so for hours
        try:
            answer = orca.run("terminal", "wait", "--terminal", tab.handle, "--for", "tui-idle",
                              "--timeout-ms", str(START_SECONDS * 1000), timeout=START_SECONDS + 10)
        except orca.OrcaError as exc:
            raise TalkError(late) if exc.code == orca.TIMEOUT else exc
        if (answer.get("wait") or {}).get("satisfied") is False:
            raise TalkError("It is asking you something in its Orca tab. Answer there first.")
    end = time.monotonic() + APPEAR_SECONDS
    while tells and not (_find(tool, session).handle == tab.handle and tab.seen):
        if time.monotonic() > end:
            raise TalkError(late)
        time.sleep(0.3)
    tab.ready = True


def show(tool: str, session: str, folder: str, title: str, command: str) -> str | None:
    """Bring the session to the front in Orca; returns the workspace name if a new tab was needed."""
    with lock(tool, session):
        place = _find(tool, session)
        if place.handle:
            orca.run("terminal", "switch", "--terminal", place.handle)
            return None
        return _open(place, tool, session, folder, title, command, focus=True)[0]


def opencode_session(folder: str, source: str | None = None) -> str:
    """Make an empty opencode session, or a copy of one, through opencode's server. Returns its id."""
    path = f"/api/session/{source}/fork" if source else "/api/session"
    try:
        done = subprocess.run(["opencode", "api", "POST", path, "--data", "{}"],
                              capture_output=True, text=True, timeout=40, stdin=subprocess.DEVNULL, cwd=folder)
        made = json.loads(done.stdout)["data"]["id"]
    except (OSError, subprocess.TimeoutExpired, ValueError, KeyError, TypeError) as exc:
        raise orca.OrcaError("opencode did not make the session.") from exc
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", str(made)):
        raise orca.OrcaError("opencode did not make the session.")
    return made


def agy_in_tab(session: str) -> str | None:
    """The conversation that agy shows in the tab opened for this one, which had no id of its own then."""
    tab = _tabs.get(f"agy:{session}")
    pids = _processes("agy") if tab else []
    return next((shown for pid in pids if (shown := _agy_shows(pid)) and _terminal_of(pid) == tab.handle), None)


def rename(tool: str, session: str, new: str) -> None:
    if tab := _tabs.pop(f"{tool}:{session}", None):
        _tabs[f"{tool}:{new}"] = tab


def fork_agy(source: str, folder: str, title: str, command: str) -> tuple[str, str]:
    """agy can only copy the conversation it shows: open the original once more and type /fork there.

    Returns the id of the copy and the workspace name.
    """
    with lock("agy", source):  # meanwhile a message to the original could end up in this tab
        opened, handle = orca.open_terminal(command, folder, title, focus=False)
        key = UNNAMED + handle
        remember("agy", key, handle)

        def wait_for(look: Callable[[], Any]) -> Any:
            end = time.monotonic() + START_SECONDS
            while not (found := look()):
                if time.monotonic() > end:
                    raise TalkError("agy did not make a copy of this session.")
                time.sleep(0.3)
            return found

        def new_one() -> str | None:
            shown = agy_in_tab(key)
            return shown if shown != source else None

        try:
            wait_for(lambda: any(_terminal_of(pid) == handle and _agy_has_open(pid, source) for pid in _processes("agy")))
            orca.run("terminal", "wait", "--terminal", handle, "--for", "tui-idle",
                     "--timeout-ms", str(START_SECONDS * 1000), timeout=START_SECONDS + 10)
            orca.run("terminal", "send", "--terminal", handle, "--text=/fork", "--enter", timeout=30)
            copy = wait_for(new_one)
        except orca.OrcaError:
            close("agy", key)
            raise
        rename("agy", key, copy)
    return copy, opened


def close(tool: str, session: str) -> None:
    """Close the tab that this app opened for a session without messages."""
    if tab := _tabs.pop(f"{tool}:{session}", None):
        with contextlib.suppress(orca.OrcaError):  # closed already
            orca.run("terminal", "close", "--terminal", tab.handle)


def send(tool: str, session: str, folder: str, title: str, command: str, text: str) -> str | None:
    """Type the message into the session, as the user would; returns the workspace name if a new tab was needed."""
    text = text.replace("\0", "").encode("utf-8", "replace").decode("utf-8").strip()
    if not text:
        raise TalkError("The message is empty.")
    if len(text) > MAX_LENGTH:
        raise TalkError(f"The message is longer than {MAX_LENGTH} characters.")
    with lock(tool, session):
        place = _find(tool, session)
        opened = None
        if place.handle is None:
            opened, place.handle = _open(place, tool, session, folder, title, command, focus=False)
        elif not place.loaded:
            _load(place.handle)
        tab = _tabs.get(f"{tool}:{session}")
        if tab and tab.handle == place.handle and not tab.ready:
            _wait_until_ready(tool, session, tab)
        # Once more, right before typing: if the agent has just ended, a shell may be in front of the user's tab.
        if place.pid and _terminal_of(place.pid) != place.handle:
            raise TalkError("The session has just been closed. Try again.")
        try:
            # Orca refuses while the agent asks for a permission, so a message can never answer such a question.
            orca.run("terminal", "send", "--terminal", place.handle, f"--text={text}", "--enter", timeout=30)
        except orca.OrcaError as exc:
            if exc.code == "agent_prompt_blocked":
                raise TalkError("It is asking you something in its Orca tab. Answer there first.") from exc
            if exc.code == orca.TIMEOUT:
                raise TalkError("Orca did not confirm it, so it may have arrived. Look for an answer before you try again.") from exc
            raise
    return opened


def state(tool: str, session: str) -> str | None:
    """"working", "waiting" (for an answer of the user in Orca), "idle", "closed", or None when nobody can tell."""
    try:
        place = _find(tool, session)
        if place.handle:
            return {"working": "working", "blocked": "waiting", "waiting": "waiting"}.get(_told(place.handle), "idle")
    except (orca.OrcaError, AttributeError, TypeError):
        return None
    if place.kind == "closed":
        return "closed" if tool != "opencode" else None
    return place.told
