"""Local HTTP server for the universe web page."""

from __future__ import annotations

import argparse
import json
import mimetypes
import signal
import sys
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

from . import notes as notes_mod
from . import board, orca, removal, talk
from .config import DEFAULT_HOST, DEFAULT_PORT, VALID_RANGES, get_paths
from .store import UniverseStore

mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")


class UniverseHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True
    request_queue_size = 64

    def __init__(self, server_address: tuple[str, int], store: UniverseStore):
        self.store = store
        self.web_dir = store.paths["web_dir"].resolve()
        self.bound_port = server_address[1]
        super().__init__(server_address, UniverseHandler)
        self.bound_port = self.server_address[1]

    def allowed_hosts(self) -> set[str]:
        return {f"127.0.0.1:{self.bound_port}", f"localhost:{self.bound_port}"}


class UniverseHandler(BaseHTTPRequestHandler):
    server: UniverseHTTPServer

    def log_message(self, format: str, *args: Any) -> None:
        # Keep stdout/stderr quiet unless an unexpected server error happens.
        pass

    def _send_common_headers(self) -> None:
        self.send_header("X-Universe-App", "1")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")  # no other site may put this page in a frame

    def _send_json(self, status: int, data: Any) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._send_common_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_error_json(self, status: int, message: str) -> None:
        self._send_json(status, {"error": message})

    def _check_host(self) -> bool:
        host = (self.headers.get("Host") or "").strip().lower()
        if host not in self.server.allowed_hosts():
            self._send_error_json(HTTPStatus.FORBIDDEN, "Host not allowed.")
            return False
        return True

    def _check_mutation_headers(self) -> bool:
        if self.headers.get("X-Universe") != "1":
            self._send_error_json(HTTPStatus.FORBIDDEN, "The header X-Universe: 1 is missing.")
            return False
        ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
        if ctype != "application/json":
            self._send_error_json(HTTPStatus.FORBIDDEN, "Content-Type must be application/json.")
            return False
        return True

    def _read_json_body(self) -> dict[str, Any] | None:
        raw_len = self.headers.get("Content-Length")
        try:
            length = int(raw_len) if raw_len is not None else 0
        except ValueError:
            self._send_error_json(HTTPStatus.BAD_REQUEST, "Content-Length is not valid.")
            return None
        if length < 0 or length > 5 * 1024 * 1024:
            self._send_error_json(HTTPStatus.BAD_REQUEST, "The request is too large.")
            return None
        raw = self.rfile.read(length) if length > 0 else b""
        if not raw:
            self._send_error_json(HTTPStatus.BAD_REQUEST, "The JSON body is missing.")
            return None
        try:
            obj = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            self._send_error_json(HTTPStatus.BAD_REQUEST, "The JSON is not valid.")
            return None
        if not isinstance(obj, dict):
            self._send_error_json(HTTPStatus.BAD_REQUEST, "The JSON body must be an object.")
            return None
        return obj

    def _serve_static(self, req_path: str) -> None:
        decoded = unquote(req_path)
        if "\x00" in decoded:
            self._send_error_json(HTTPStatus.FORBIDDEN, "The path is not valid.")
            return
        rel = decoded.lstrip("/")
        if not rel or rel.endswith("/"):
            rel = rel + "index.html"
        # Explicit traversal check before and after resolve
        if ".." in Path(rel).parts:
            self._send_error_json(HTTPStatus.FORBIDDEN, "The path is not allowed.")
            return
        target = (self.server.web_dir / rel).resolve()
        if not target.is_relative_to(self.server.web_dir):
            self._send_error_json(HTTPStatus.FORBIDDEN, "The path is not allowed.")
            return
        if not target.exists() or not target.is_file():
            self._send_error_json(HTTPStatus.NOT_FOUND, "File not found.")
            return
        mime, _ = mimetypes.guess_type(str(target))
        if not mime:
            mime = "application/octet-stream"
        if mime.startswith("text/") or mime in ("application/json", "application/javascript"):
            mime = f"{mime}; charset=utf-8"
        try:
            data = target.read_bytes()
        except OSError:
            self._send_error_json(HTTPStatus.INTERNAL_SERVER_ERROR, "The file could not be read.")
            return
        self.send_response(HTTPStatus.OK)
        self._send_common_headers()
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def _parse_range(self, query: dict[str, list[str]]) -> str | None:
        val = (query.get("range", ["7d"])[0] or "7d").strip()
        if val not in VALID_RANGES:
            self._send_error_json(HTTPStatus.BAD_REQUEST, "range must be 7d, 30d or all.")
            return None
        return val

    def do_GET(self) -> None:
        if not self._check_host():
            return
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        if path.startswith("/api/"):
            self.server.store.maybe_trigger_scan()
            if path == "/api/universe":
                rng = self._parse_range(query)
                if rng is None:
                    return
                self.server.store.read_new_name()
                self._send_json(HTTPStatus.OK, self.server.store.get_universe(rng))
                return
            if path == "/api/stats":
                self._send_json(HTTPStatus.OK, self.server.store.get_stats())
                return
            if path == "/api/trash":
                self._send_json(HTTPStatus.OK, self.server.store.get_trash())
                return
            if path.startswith("/api/conversation/") and path.endswith("/live"):
                live = self.server.store.get_session_state(unquote(path[len("/api/conversation/") : -len("/live")]))
                if live is None:
                    self._send_error_json(HTTPStatus.NOT_FOUND, "The log of this session is no longer on this computer.")
                    return
                self._send_json(HTTPStatus.OK, live)
                return
            if path.startswith("/api/conversation/") and path.endswith("/commands"):
                commands = self.server.store.get_commands(unquote(path[len("/api/conversation/") : -len("/commands")]))
                if commands is None:
                    self._send_error_json(HTTPStatus.NOT_FOUND, "The log of this session is no longer on this computer.")
                    return
                self._send_json(HTTPStatus.OK, {"commands": commands})
                return
            if path.startswith("/api/conversation/"):
                before = (query.get("before") or [""])[0]
                detail = self.server.store.get_conversation(
                    unquote(path[len("/api/conversation/") :]), int(before) if before.isdecimal() else None
                )
                if detail is None:
                    self._send_error_json(HTTPStatus.NOT_FOUND, "The log of this session is no longer on this computer.")
                    return
                self._send_json(HTTPStatus.OK, detail)
                return
            if path.startswith("/api/swarm/"):
                swarm_id = unquote(path[len("/api/swarm/") :]).strip()
                if not swarm_id:
                    self._send_error_json(HTTPStatus.BAD_REQUEST, "The swarm id is missing.")
                    return
                detail = self.server.store.get_swarm(swarm_id)
                if detail is None:
                    self._send_error_json(HTTPStatus.NOT_FOUND, "Swarm board not found.")
                    return
                self._send_json(HTTPStatus.OK, detail)
                return
            self._send_error_json(HTTPStatus.NOT_FOUND, "API not found.")
            return

        self._serve_static(path)

    def do_POST(self) -> None:
        if not self._check_host():
            return
        if not self._check_mutation_headers():
            return
        path = urlparse(self.path).path
        payload = self._read_json_body()
        if payload is None:
            return

        if path == "/api/notes":
            try:
                note = notes_mod.create_note(self.server.store.paths["ideas_dir"], payload)
            except notes_mod.NoteError as exc:
                if exc.payload is not None:
                    self._send_json(exc.status, exc.payload)
                else:
                    self._send_error_json(exc.status, str(exc))
                return
            self._send_json(HTTPStatus.CREATED, note)
            return

        if path == "/api/destroy":
            item_id = payload.get("id")
            if not isinstance(item_id, str) or not item_id.strip():
                self._send_error_json(HTTPStatus.BAD_REQUEST, "The id to delete is missing.")
                return
            try:
                in_trash = self.server.store.destroy_item(item_id.strip())
            except removal.RemovalError as exc:
                self._send_error_json(exc.status, str(exc))
                return
            except KeyError as exc:
                self._send_error_json(HTTPStatus.NOT_FOUND, str(exc.args[0]))
                return
            except notes_mod.NoteError as exc:
                if exc.payload is not None:
                    self._send_json(exc.status, exc.payload)
                else:
                    self._send_error_json(exc.status, str(exc))
                return
            except ValueError as exc:
                self._send_error_json(HTTPStatus.BAD_REQUEST, str(exc))
                return
            self._send_json(HTTPStatus.OK, {"ok": True, "in_trash": in_trash})
            return

        writing = path.startswith("/api/conversation/") and path.endswith("/message")
        if path in ("/api/open", "/api/fork", "/api/new") or writing:
            store = self.server.store
            try:
                if writing:
                    session = unquote(path[len("/api/conversation/") : -len("/message")])
                    opened = store.post_to_session(session, str(payload.get("text") or ""))
                elif path == "/api/fork":
                    self._send_json(HTTPStatus.CREATED, store.fork_session(str(payload.get("id") or "")))
                    return
                elif path == "/api/new":
                    self._send_json(HTTPStatus.CREATED, store.new_session(str(payload.get("system") or ""), str(payload.get("tool") or "")))
                    return
                else:
                    opened = store.open_session(str(payload.get("id") or ""))
            except KeyError:
                self._send_error_json(HTTPStatus.NOT_FOUND, "Project not found." if path == "/api/new" else "Session not found.")
                return
            except orca.OrcaError as exc:
                status = HTTPStatus.CONFLICT if isinstance(exc, talk.TalkError) else HTTPStatus.BAD_GATEWAY
                self._send_error_json(status, str(exc))
                return
            self._send_json(HTTPStatus.OK, {"opened": opened})
            return

        if path.startswith("/api/swarm/") and path.endswith("/message"):
            swarm_id = unquote(path[len("/api/swarm/") : -len("/message")])
            try:
                result = self.server.store.post_to_swarm(swarm_id, str(payload.get("text") or ""), payload.get("new_boss") is True)
            except KeyError:
                self._send_error_json(HTTPStatus.NOT_FOUND, "Swarm board not found.")
                return
            except board.BoardError as exc:
                ask = {"confirm": "new_boss"} if isinstance(exc, board.NeedsNewBoss) else {}
                self._send_json(HTTPStatus.CONFLICT, {"error": str(exc)} | ask)
                return
            self._send_json(HTTPStatus.CREATED, result)
            return

        if path == "/api/restore":
            item_id = payload.get("id")
            if not isinstance(item_id, str) or not item_id.strip():
                self._send_error_json(HTTPStatus.BAD_REQUEST, "The id to restore is missing.")
                return
            try:
                self.server.store.restore_item(item_id.strip())
            except removal.RemovalError as exc:
                self._send_error_json(exc.status, str(exc))
                return
            except notes_mod.NoteError as exc:
                if exc.payload is not None:
                    self._send_json(exc.status, exc.payload)
                else:
                    self._send_error_json(exc.status, str(exc))
                return
            except KeyError as exc:
                self._send_error_json(HTTPStatus.NOT_FOUND, str(exc.args[0]))
                return
            except ValueError as exc:
                self._send_error_json(HTTPStatus.BAD_REQUEST, str(exc))
                return
            self._send_json(HTTPStatus.OK, {"ok": True})
            return

        self._send_error_json(HTTPStatus.NOT_FOUND, "API not found.")

    def do_PUT(self) -> None:
        if not self._check_host():
            return
        if not self._check_mutation_headers():
            return
        path = urlparse(self.path).path
        if path.startswith("/api/notes/"):
            stem = unquote(path[len("/api/notes/") :])
            payload = self._read_json_body()
            if payload is None:
                return
            try:
                note = notes_mod.update_note(self.server.store.paths["ideas_dir"], stem, payload)
            except notes_mod.NoteError as exc:
                if exc.payload is not None:
                    self._send_json(exc.status, exc.payload)
                else:
                    self._send_error_json(exc.status, str(exc))
                return
            self._send_json(HTTPStatus.OK, note)
            return
        self._send_error_json(HTTPStatus.NOT_FOUND, "API not found.")

    def do_DELETE(self) -> None:
        if not self._check_host():
            return
        if not self._check_mutation_headers():
            return
        self._send_error_json(HTTPStatus.METHOD_NOT_ALLOWED, "Method not supported.")

    def do_PATCH(self) -> None:
        if not self._check_host():
            return
        if not self._check_mutation_headers():
            return
        self._send_error_json(HTTPStatus.METHOD_NOT_ALLOWED, "Method not supported.")


def create_server(host: str = DEFAULT_HOST, port: int = DEFAULT_PORT, paths: dict[str, Path] | None = None, start_scan: bool = True) -> UniverseHTTPServer:
    if host != DEFAULT_HOST:
        raise ValueError(f"The server may only listen on {DEFAULT_HOST}.")
    store = UniverseStore(paths=paths or get_paths())
    server = UniverseHTTPServer((host, port), store)
    if start_scan:
        store.start_background_scan()
    return server


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Universe local server")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    args = parser.parse_args(argv)

    server = create_server(host=DEFAULT_HOST, port=args.port, start_scan=True)

    def _handle_sigterm(signum: int, frame: Any) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, _handle_sigterm)

    print(f"universe is running at http://{DEFAULT_HOST}:{server.bound_port}/", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.store.stop()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
