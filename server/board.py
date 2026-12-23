"""Post a message from the user on a swarm board and wake the agents it names.

When the team has finished, the message goes to its boss, the Claude session that led it. If that session is
closed, it is resumed in a new Orca tab; if it cannot be found, a new boss continues the board.
"""

from __future__ import annotations

import fcntl
import json
import os
import re
import shlex
import stat
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from . import orca, talk
from .config import format_iso, now_local, parse_timestamp
from .conversation import log_folder

AUTHOR = "user"
MAX_LENGTH = 8000
LIVE = ("active", "starting")
_MENTION = re.compile(r"(?<![\w@./])@([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?![\w{])")
_CODE = re.compile(r"```.*?(?:```|\Z)|`[^`\n]*`", re.S)
_PLAIN_PATH = re.compile(r"/[\w./+-]+")
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]*")
_HINT = "\n\n(From the user, written on the board page. Answer on the board.)"
_SCRIPT = "~/.claude/skills/swarm/scripts/swarm.py"
_LEVELS = ("low", "mid", "high")
INBOX = 100  # newest messages of Orca that are searched
SENDING_SECONDS = 20
QUIET_SECONDS = 30 * 60  # after this the boss of a finished team is not watched any more

_new_bosses: dict[str, tuple[str, int]] = {}  # board folder -> terminal opened for the boss, and for which post
_boss_lock = threading.Lock()  # two quick messages must not start two bosses


class BoardError(Exception):
    pass


class NeedsNewBoss(BoardError):
    """The session that led the team is not on this computer; the user decides whether a new one may start."""


def _address(state: dict[str, Any], name: str) -> list[str] | None:
    if name == "boss":
        run = str(state.get("run") or "")
        return ["--to", f"run:{run}", "--type", "question"] if _ID.fullmatch(run) else None
    member = state["members"].get(name) or {}
    dispatch = str(member.get("dispatch") or "")
    if member.get("state") != "active" or not _ID.fullmatch(dispatch):
        return None
    return ["--to", f"dispatch:{dispatch}"]


def recipients(state: dict[str, Any], text: str) -> list[str]:
    """Same rules as the swarm script: @name, @all is everyone at work, @fix is fix-1, fix-2...

    Names inside code do not count. Nobody named means the boss.
    """
    members = state["members"]
    live = [n for n, m in members.items() if m.get("state") in LIVE]
    names: list[str] = []
    for word in _MENTION.findall(_CODE.sub(" ", text)):
        if word == "all":
            names += [n for n in live if members[n].get("role") != "secretary"]
        elif word == "boss" or word in members:
            names.append(word)
        else:
            names += [n for n in live if re.fullmatch(re.escape(word) + r"-\d+", n)]
    return list(dict.fromkeys(names)) or ["boss"]


def _open(path: Path, flags: int) -> int:
    """Open a file of the board for writing; a link could lead to any file of the user."""
    try:
        fd = os.open(path, flags | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o644)
    except OSError as exc:
        raise BoardError(f"The board file {path.name} cannot be written.") from exc
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise BoardError(f"The board file {path.name} is not a normal file.")
    return fd


def _read_state(board_dir: Path) -> dict[str, Any]:
    try:
        state = json.loads((board_dir / "state.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise BoardError("The board could not be read.") from exc
    members = state.get("members") if isinstance(state, dict) else None
    if not isinstance(members, dict):
        raise BoardError("The board could not be read.")
    return state | {"members": {n: m for n, m in members.items() if isinstance(m, dict)}}


def _send(address: list[str], seq: int, text: str) -> bool:
    try:
        # One argument each: a text that starts with -- would be read as another option.
        orca.run("orchestration", "send", *address, f"--subject=[swarm] #{seq} from {AUTHOR}",
                 f"--body={text}{_HINT}", timeout=60)
    except orca.OrcaError:
        return False
    return True


def _wake(state: dict[str, Any], name: str, seq: int, text: str) -> bool:
    address = _address(state, name)
    return address is not None and _send(address, seq, text)


def _is_live(state: dict[str, Any]) -> bool:
    return any(m.get("state") in LIVE for m in state["members"].values())


def at_work(board_dir: Path) -> bool:
    """Whether a member still has its tab. A team that was closed without a release keeps its "active" members."""
    state = _read_state(board_dir)
    members = {str(m.get("dispatch")) for m in state["members"].values() if m.get("state") in LIVE}
    if not members:
        return False
    try:
        workers = orca.run("orchestration", "worker-list", "--run", str(state.get("run") or "")).get("workers") or []
    except orca.OrcaError as exc:
        if exc.code != "run_not_found":
            raise
        return False
    handles = {w.get("terminal") for w in workers if str(w.get("dispatchId")) in members}
    terminals = orca.run("terminal", "list").get("terminals") or []
    return any(t.get("handle") in handles and t.get("connected") for t in terminals)


def _append(board_dir: Path, text: str) -> tuple[int, list[str], dict[str, Any]]:
    """Write the post; returns its number, who is named, and the state of the team at that moment."""
    # Same lock and format as the swarm skill's own script, which redraws board.md on its next post.
    with open(_open(board_dir / ".lock", os.O_WRONLY), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = _read_state(board_dir)
        to = recipients(state, text) if _is_live(state) else ["boss"]
        with open(_open(board_dir / "board.jsonl", os.O_RDWR | os.O_APPEND), "r+b") as f:
            lines = f.read().split(b"\n")
            seq = sum(1 for line in lines if line.strip()) + 1
            post = {"seq": seq, "at": format_iso(now_local()), "from": AUTHOR, "to": to, "text": text}
            # ASCII only: the script splits lines at U+2028 and the like too.
            f.write((b"\n" if lines[-1] else b"") + json.dumps(post).encode("ascii") + b"\n")
            f.flush()
            os.fsync(f.fileno())
    return seq, to, state


def _find_boss(board_dir: Path, state: dict[str, Any]) -> list[str] | None:
    """Where the boss of a finished team can be reached, or None when its session is closed."""
    address = _address(state, "boss")
    if address:
        try:
            run = orca.run("orchestration", "run-show", "--id", str(state["run"]), "--full").get("run") or {}
        except orca.OrcaError as exc:
            if exc.code != "run_not_found":
                raise  # no answer does not mean that the boss is gone: a second one would take its run away
            run = {}
        if run.get("coordinator_handle"):
            return address
    # A boss started a moment ago has not taken over the run yet.
    handle, _ = _new_bosses.get(str(board_dir), ("", 0))
    terminals = orca.run("terminal", "list").get("terminals") or []
    if handle and any(t.get("handle") == handle and t.get("connected") for t in terminals):
        return ["--to", handle, "--type", "question"]
    return None


# A command of the shell that starts with the call itself: a search for these words does not count.
_CALL = r"(?:^|[;&|\n(])\s*(?:\w+=\S*\s+)*"
_INIT = re.compile(_CALL + r"(?:python3?\s+)?[\"']?(?:[^\s\"']*swarm\.py|\$\{?\w+\}?)[\"']?\s+init\b")


def _led_at(log: Path, board_dir: Path, run: str) -> float | None:
    """When this Claude session last made the board or took over its run (seconds), or None if it never did."""
    folders = {str(board_dir), str(board_dir.resolve())}
    needles = [board_dir.name.encode(), *([run.encode()] if run else [])]
    takes_over = re.compile(_CALL + rf"\S+\s+orchestration\s+run-use\b[^\n;&|]*\b{re.escape(run)}\b") if run else None
    inits, takeovers = set(), set()
    led = None
    with log.open("rb") as f:
        for line in f:
            if b"init" not in line and not any(n in line for n in needles):
                continue
            try:
                entry = json.loads(line)
                content = entry["message"]["content"]
            except (ValueError, KeyError, TypeError):
                continue
            for part in content if isinstance(content, list) else []:
                if not isinstance(part, dict):
                    continue
                if part.get("type") == "tool_use" and isinstance(part.get("input"), dict):
                    command = str(part["input"].get("command") or "")
                    if takes_over and takes_over.search(command):
                        takeovers.add(part.get("id"))
                    if _INIT.search(command):
                        inits.add(part.get("id"))
                elif part.get("type") == "tool_result" and part.get("tool_use_id") in inits | takeovers:
                    output = part.get("content")
                    if isinstance(output, list):
                        output = "\n".join(str(p.get("text") or "") for p in output if isinstance(p, dict))
                    output = str(output)
                    # Both calls answer with what they did: the new folder, or the run.
                    if (part["tool_use_id"] in inits and folders & {text.strip() for text in output.splitlines()}) or (
                        part["tool_use_id"] in takeovers and run in output
                    ):
                        at = parse_timestamp(entry.get("timestamp"))
                        led = max(led or 0.0, at.timestamp() if at else log.stat().st_mtime)
    return led


def find_session(claude_dir: Path, board_dir: Path, state: dict[str, Any]) -> tuple[str, str] | None:
    """(session id, folder) of the Claude session that led this board last, from the logs of Claude."""
    run = str(state.get("run") or "")
    started = parse_timestamp(state.get("started"))
    logs = []
    for log in claude_dir.glob("*/*.jsonl"):
        try:
            changed = log.stat().st_mtime
        except OSError:
            continue
        if _ID.fullmatch(log.stem) and (started is None or changed >= started.timestamp()):
            logs.append((changed, log))
    best, found = 0.0, None
    for changed, log in sorted(logs, reverse=True):
        if changed < best:
            break  # nothing in the older logs can be later
        try:
            led = _led_at(log, board_dir, run if _ID.fullmatch(run) else "")
            if led is not None and led > best and (folder := log_folder(log)) and folder.isprintable():
                best, found = led, (log.stem, folder)
        except (OSError, ValueError):
            continue
    return found


def boss_command(board_dir: Path, state: dict[str, Any], seq: int, session: tuple[str, str] | None, copy: bool) -> str:
    """Shell command that brings the boss back. The message itself stays on the board, out of the command line."""
    board = str(board_dir)
    run = str(state.get("run") or "")
    level = state.get("level") if state.get("level") in _LEVELS else "mid"
    bind = (
        f"First run `orca orchestration run-use --id {run}` ($ORCA_CLI_COMMAND holds the path of orca), "
        "so that members and later messages reach you. " if _ID.fullmatch(run) else ""
    )
    if session:
        who = f"The user has written to your finished swarm team on the board {board} . {bind}Then read "
    else:
        who = (
            f"/swarm {level} {'free ' if state.get('free') is True else ''}You are the new boss of the finished team "
            f"on the board {board} . {bind}Then read its record.md if there is one, and "
        )
    prompt = (
        f"{who}`{_SCRIPT} read {board} --since {seq - 1}`: "
        f"post #{seq} from `user` is your request, and so is every later post from `user`. "
        "Continue on this board: do not run init, and give new members names that were not used on it. "
        f"The user reads only the board page, so write your answers, questions and the final report there with "
        f"`{_SCRIPT} post {board} --as boss ...`, in the language of the request. "
        "Small work you do yourself, without a team. Afterwards end your turn; the next message wakes you."
    )
    options = f"--resume {session[0]} {'--fork-session ' if copy else ''}" if session else ""
    folder = session[1] if session else str(board_dir.parent.parent)
    # exec: the tab closes together with the session, so a tab that is there means a boss that is there.
    return f"cd {shlex.quote(folder)} && exec claude {options}{shlex.quote(prompt)}"


def _open_boss(board_dir: Path, state: dict[str, Any], seq: int, session: tuple[str, str] | None) -> str | None:
    """Bring the boss back in a new tab; returns the workspace name, or None when Orca refused."""
    def start(copy: bool) -> tuple[str, str]:
        return orca.open_terminal(
            boss_command(board_dir, state, seq, session, copy), str(board_dir.parent.parent),
            f"swarm: {state.get('title') or 'boss'}",
        )

    try:
        if session is None:
            opened, handle = start(False)
        else:
            with talk.lock("claude", session[0]):  # the page may be opening the same session as a chat
                copy = talk.is_open("claude", session[0])
                opened, handle = start(copy)
                if not copy:
                    talk.remember("claude", session[0], handle)
    except orca.OrcaError:
        return None
    _new_bosses[str(board_dir)] = handle, seq
    return opened


def post_message(board_dir: Path, text: str, claude_dir: Path, new_boss: bool = False) -> dict[str, Any]:
    """Add the post to board.jsonl, then notify.

    Returns {"seq", "to", "failed", "opened", "resumed"}: `opened` is the workspace where the boss was opened,
    `resumed` tells its old session from a new one. A new one is only started if `new_boss` allows it.
    """
    text = text.replace("\0", "").encode("utf-8", "replace").decode("utf-8").strip()
    if not text:
        raise BoardError("The message is empty.")
    if len(text) > MAX_LENGTH:
        raise BoardError(f"The message is longer than {MAX_LENGTH} characters.")
    state = _read_state(board_dir)
    if _is_live(state) and "boss" not in recipients(state, text):
        seq, to, state = _append(board_dir, text)
        return _wake_all(state, to, seq, text) | {"opened": None, "resumed": False}

    with _boss_lock:
        try:
            address = _find_boss(board_dir, state)
        except orca.OrcaError as exc:
            raise BoardError(f"The boss can only be reached through Orca. {exc}") from exc
        session = None
        if address is None:
            # The path becomes part of the boss's instructions, and a cloned repo may bring any name.
            if not _PLAIN_PATH.fullmatch(str(board_dir)):
                raise BoardError("The boss of this team is closed, and the folder of the board has spaces or other "
                                 "characters that are not safe to hand to it. Rename the folder, then try again.")
            session = find_session(claude_dir, board_dir, state)
            if session is None and not new_boss:
                raise NeedsNewBoss("The session that led this team is not on this computer. A new Claude session can take "
                                   "over: it reads everything on this board and works in this project's folder.")
        seq, to, state = _append(board_dir, text)
        result = _wake_all(state, [n for n in to if n != "boss"], seq, text)
        opened = None
        if address is not None:
            ok = _send(address, seq, text)
        else:
            opened = _open_boss(board_dir, state, seq, session)
            ok = opened is not None
        return {"seq": seq, "to": to, "failed": [*([] if ok else ["boss"]), *result["failed"]],
                "opened": opened, "resumed": bool(opened and session)}


def _wake_all(state: dict[str, Any], names: list[str], seq: int, text: str) -> dict[str, Any]:
    with ThreadPoolExecutor(max_workers=8) as pool:
        woken = list(pool.map(lambda name: _wake(state, name, seq, text), names))
    return {"seq": seq, "to": names, "failed": [name for name, ok in zip(names, woken) if not ok]}


def _ask(*args: str) -> dict[str, Any]:
    try:
        return orca.run(*args, timeout=5)
    except orca.OrcaError:
        return {}


def live_status(board_dir: Path, posts: list[dict[str, Any]]) -> dict[str, Any]:
    """What became of the last message of the user, and who is at work right now.

    {"seq", "status", "seen_by", "working"}: status is "seen" (everyone named has read it or written since),
    "delivered" (Orca holds it for them), "failed" (somebody was not reached), or None when Orca does not say.
    """
    state = _read_state(board_dir)
    index = next((i for i in reversed(range(len(posts))) if posts[i]["from"] == AUTHOR), None)
    mine = None if index is None else posts[index]
    seq, to = (mine["seq"], mine["to"]) if mine else (None, [])
    seen = {p["from"] for p in posts[index + 1:]} if mine else set()
    result = {"seq": seq, "status": "seen" if mine and seen.issuperset(to) else None,
              "seen_by": [n for n in to if n in seen], "working": []}
    now = now_local()
    last = parse_timestamp(posts[-1]["at"]) if posts else None
    quiet = last is None or (now - last).total_seconds() > QUIET_SECONDS
    if quiet and not _is_live(state) and (mine is None or result["status"]):
        return result  # nobody is there any more, so Orca need not be asked

    run = str(state.get("run") or "")
    known = bool(_ID.fullmatch(run))
    questions = [
        ("worktree", "ps"),
        ("orchestration", "inbox", "--limit", str(INBOX), "--full"),
        *([("orchestration", "run-show", "--id", run, "--full"), ("orchestration", "worker-list", "--run", run)] if known else []),
    ]
    with ThreadPoolExecutor(max_workers=4) as pool:
        places, inbox, shown, workers = [*pool.map(lambda q: _ask(*q), questions), {}, {}][:4]

    coordinator = str((shown.get("run") or {}).get("coordinator_handle") or "")
    opened, opened_for = _new_bosses.get(str(board_dir), ("", 0))
    terminals = {str(w.get("dispatchId")): str(w.get("terminal") or "") for w in workers.get("workers") or []}
    agents = {str(a.get("address")): a.get("state") for w in places.get("worktrees") or [] for a in w.get("agents") or []}
    handles = {"boss": coordinator or opened} | {
        n: terminals.get(str(m.get("dispatch")), "") for n, m in state["members"].items() if m.get("state") == "active"
    }
    result["working"] = [n for n, handle in handles.items() if handle and agents.get(handle) == "working"]
    if mine is None or result["status"] or "messages" not in inbox:
        return result

    subject = f"[swarm] #{seq} from {AUTHOR}"
    read = {str(m.get("to_handle")): bool(m.get("read")) for m in inbox["messages"] if m.get("subject") == subject}
    reached = set(seen)
    for name in to:
        if name == "boss":
            boxes = [f"run:{run}", opened]
            if opened_for == seq and opened:  # opened with this message as its task; it reads once it has taken over
                reached.add(name)
                if coordinator == opened:
                    seen.add(name)
        else:
            boxes = [f"dispatch:{state['members'].get(name, {}).get('dispatch')}"]
        for box in boxes:
            if box in read:
                reached.add(name)
                if read[box]:
                    seen.add(name)
    result["seen_by"] = [n for n in to if n in seen]
    if seen.issuperset(to):
        result["status"] = "seen"
    elif reached.issuperset(to):
        result["status"] = "delivered"
    else:
        # A message still on its way, or one that newer mail pushed out of the list, has not failed.
        sent = parse_timestamp(mine["at"])
        oldest = min((str(m.get("created_at") or "") for m in inbox["messages"]), default="")
        listed = len(inbox["messages"]) < INBOX or (sent and (parse_timestamp(oldest) or now) < sent)
        if sent and listed and (now - sent).total_seconds() > SENDING_SECONDS:
            result["status"] = "failed"
    return result
