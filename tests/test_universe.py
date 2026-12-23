"""Comprehensive unit tests for the universe backend."""

from __future__ import annotations

import datetime as dt
import http.client
import json
import os
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from server import config, notes, store
from server.app import create_server

# Independent of the owner's config.local.json.
config.GROUP_DIRS = ("school",)


def _write_jsonl(path: Path, records: list[dict], trailing_newline: bool = True) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = "\n".join(json.dumps(r, ensure_ascii=False) for r in records)
    if trailing_newline and text:
        text += "\n"
    path.write_text(text, encoding="utf-8")


def _append_jsonl(path: Path, records: list[dict], trailing_newline: bool = True) -> None:
    text = "\n".join(json.dumps(r, ensure_ascii=False) for r in records)
    if trailing_newline and text:
        text += "\n"
    with path.open("a", encoding="utf-8") as fh:
        fh.write(text)


def _make_opencode_db(db_path: Path, sessions: list[tuple], messages: list[tuple]) -> None:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE session_v2 (
            id TEXT PRIMARY KEY,
            title TEXT,
            directory TEXT,
            model TEXT,
            parent_id TEXT,
            time_created INTEGER,
            time_updated INTEGER
        );
        CREATE TABLE session_message (
            id TEXT PRIMARY KEY,
            session_id TEXT,
            type TEXT,
            time_created INTEGER,
            data TEXT
        );
        """
    )
    conn.executemany("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?)", sessions)
    conn.executemany("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)", messages)
    conn.commit()
    conn.close()


def _make_agy_db(db_path: Path, rows: list[tuple]) -> None:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,
            title TEXT,
            step_count INTEGER,
            last_modified_time TEXT,
            last_user_input_time TEXT,
            workspace_uris TEXT,
            parent_conversation_id TEXT
        );
        """
    )
    conn.executemany("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)", rows)
    conn.commit()
    conn.close()


class TestWeightsAndMapping(unittest.TestCase):
    def test_opus_56_1h_cache_write(self) -> None:
        # opus-5-6 rates: in=4, 5m=5, 1h=8, read=0.20, out=20 per 1M
        w, unk = config.claude_weight(
            "claude-opus-5-6",
            input_tokens=100_000,
            output_tokens=50_000,
            cache_read_tokens=500_000,
            cache_5m_tokens=200_000,
            cache_1h_tokens=1_000_000,
        )
        expected = (
            100_000 * 4.0
            + 200_000 * 5.0
            + 1_000_000 * 8.0
            + 500_000 * 0.20
            + 50_000 * 20.0
        ) / 1_000_000.0
        self.assertFalse(unk)
        self.assertAlmostEqual(w, expected, places=9)

    def test_haiku_55_cutoff_below_and_above_100k(self) -> None:
        # prompt = input + cache_read + cache_5m + cache_1h
        w_exact, unk1 = config.claude_weight(
            "claude-haiku-5-5",
            input_tokens=20_000,
            output_tokens=10_000,
            cache_read_tokens=50_000,
            cache_5m_tokens=20_000,
            cache_1h_tokens=10_000,
        )
        # prompt == 100_000 -> low tier (0.10, 0.125, 0.20, 0.01, 0.50)
        exp_low = (20_000 * 0.10 + 20_000 * 0.125 + 10_000 * 0.20 + 50_000 * 0.01 + 10_000 * 0.50) / 1e6
        self.assertFalse(unk1)
        self.assertAlmostEqual(w_exact, exp_low, places=9)

        w_above, unk2 = config.claude_weight(
            "claude-haiku-5-5",
            input_tokens=20_001,
            output_tokens=10_000,
            cache_read_tokens=50_000,
            cache_5m_tokens=20_000,
            cache_1h_tokens=10_000,
        )
        # prompt == 100_001 -> high tier (0.50, 0.625, 1.0, 0.05, 2.50)
        exp_high = (20_001 * 0.50 + 20_000 * 0.625 + 10_000 * 1.0 + 50_000 * 0.05 + 10_000 * 2.50) / 1e6
        self.assertFalse(unk2)
        self.assertAlmostEqual(w_above, exp_high, places=9)

    def test_unknown_claude_model_uses_sonnet_56(self) -> None:
        w, unk = config.claude_weight("claude-mystery-9", 1_000_000, 1_000_000, 0, 0, 0)
        self.assertTrue(unk)
        self.assertAlmostEqual(w, 2.0 + 10.0, places=9)

    def test_project_mapping_and_display_name(self) -> None:
        home = Path("/home/tester")
        self.assertEqual(config.project_from_folder("/home/tester/repos/school/MON-A/hw1", home), "MON-A")
        self.assertEqual(config.project_from_folder("/home/tester/repos/universe/server", home), "universe")
        self.assertEqual(config.project_from_folder("/home/tester/repos/lab", home), "lab")
        self.assertEqual(config.system_display_name("lab"), "Lab")
        self.assertEqual(config.project_from_folder("/home/tester/repos", home), "repos")
        self.assertEqual(config.project_from_folder("/home/tester/repos/school", home), "repos")
        self.assertEqual(config.project_from_folder("/home/tester/repos/schoolwork/x", home), "schoolwork")
        self.assertEqual(config.project_from_folder("/home/tester/Downloads", home), "Khác")
        with mock.patch.object(config, "GROUP_DIRS", ()):
            self.assertEqual(config.project_from_folder("/home/tester/repos/school/MON-A", home), "school")
        self.assertEqual(config.project_from_folder("/tmp/something", home), "Khác")

    def test_group_dirs_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "config.local.json"
            self.assertEqual(config.load_group_dirs(path), ())
            path.write_text('{"group_dirs": ["school", "work/"]}', encoding="utf-8")
            self.assertEqual(config.load_group_dirs(path), ("school", "work"))
            path.write_text("not json", encoding="utf-8")
            with mock.patch("sys.stderr"):
                self.assertEqual(config.load_group_dirs(path), ())

    def test_resume_command_shell_quoting(self) -> None:
        cmd = config.resume_command("claude", "/home/tester/repos/my project", "abc-123")
        self.assertEqual(cmd, "cd '/home/tester/repos/my project' && claude --resume abc-123")
        self.assertEqual(
            config.resume_command("opencode", "/tmp/a'b", "oc_1"),
            "cd '/tmp/a'\"'\"'b' && opencode --session oc_1",
        )
        self.assertEqual(
            config.resume_command("agy", "/tmp/ws", "cid-9"),
            "cd /tmp/ws && agy --conversation cid-9",
        )


class TestStoreAndReaders(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.paths = {
            "home": self.home,
            "data_dir": self.root / "data",
            "history_db": self.root / "data" / "history.db",
            "state_json": self.root / "data" / "state.json",
            "ideas_dir": self.root / "ideas",
            "claude_dir": self.root / "claude" / "projects",
            "opencode_db": self.root / "opencode" / "opencode.db",
            "agy_db": self.root / "agy" / "conversation_summaries.db",
            "repos_dir": self.home / "repos",
            "web_dir": self.root / "web",
        }
        self.paths["web_dir"].mkdir()
        (self.paths["web_dir"] / "index.html").write_text("<h1>universe</h1>", encoding="utf-8")
        self.now = config.now_local()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _iso_utc_offset_hours(self, hours_ago: float = 0.0) -> str:
        ts = self.now - dt.timedelta(hours=hours_ago)
        return ts.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")

    def test_dedup_growing_output_resumed_copies_subagents_and_privacy(self) -> None:
        proj_a = str(self.home / "repos" / "school" / "MON-A")
        proj_b = str(self.home / "repos" / "school" / "MON-B")
        cb_dir = str(self.home / ".orca" / "bots" / "counseling-bot")

        ts_recent = self._iso_utc_offset_hours(1)
        main_log = self.paths["claude_dir"] / "proj" / "sess-1.jsonl"
        resumed_log = self.paths["claude_dir"] / "proj" / "sess-1-resumed.jsonl"
        sub_log = self.paths["claude_dir"] / "proj" / "sess-1" / "subagents" / "agent-1.jsonl"
        tiny_log = self.paths["claude_dir"] / "proj" / "sess-tiny.jsonl"
        cb_log = self.paths["claude_dir"] / "proj" / "sess-cb.jsonl"

        _write_jsonl(
            main_log,
            [
                # Streaming duplicate with growing output_tokens
                {
                    "type": "assistant",
                    "sessionId": "sess-1",
                    "timestamp": ts_recent,
                    "cwd": proj_a,
                    "requestId": "req-1",
                    "message": {
                        "id": "msg-1",
                        "model": "claude-opus-5-6",
                        "usage": {
                            "input_tokens": 100,
                            "output_tokens": 200,
                            "cache_read_input_tokens": 1000,
                            "cache_creation_input_tokens": 500,
                        },
                    },
                },
                {
                    "type": "assistant",
                    "sessionId": "sess-1",
                    "timestamp": ts_recent,
                    "cwd": proj_a,
                    "requestId": "req-1",
                    "message": {
                        "id": "msg-1",
                        "model": "claude-opus-5-6",
                        "usage": {
                            "input_tokens": 100,
                            "output_tokens": 900,
                            "cache_read_input_tokens": 1000,
                            "cache_creation_input_tokens": 500,
                        },
                    },
                },
                # Synthetic message must be skipped
                {
                    "type": "assistant",
                    "sessionId": "sess-1",
                    "timestamp": ts_recent,
                    "cwd": proj_a,
                    "requestId": "req-synth",
                    "message": {
                        "id": "msg-synth",
                        "model": "<synthetic>",
                        "usage": {"input_tokens": 999999, "output_tokens": 999999},
                    },
                },
                # Unknown model
                {
                    "type": "assistant",
                    "sessionId": "sess-1",
                    "timestamp": ts_recent,
                    "cwd": proj_b,
                    "requestId": "req-unk",
                    "message": {
                        "id": "msg-unk",
                        "model": "claude-next-99",
                        "usage": {
                            "input_tokens": 50,
                            "output_tokens": 100,
                            "cache_read_input_tokens": 0,
                            "cache_creation_input_tokens": 400,
                            "cache_creation": {"ephemeral_1h_input_tokens": 400, "ephemeral_5m_input_tokens": 0},
                        },
                    },
                },
                {"type": "ai-title", "sessionId": "sess-1", "aiTitle": "Auto title"},
                {"type": "custom-title", "sessionId": "sess-1", "customTitle": "Custom final"},
            ],
        )

        # Resumed file copies req-1 with smaller output -> must NOT overwrite 900
        _write_jsonl(
            resumed_log,
            [
                {
                    "type": "assistant",
                    "sessionId": "sess-1",
                    "timestamp": ts_recent,
                    "cwd": proj_a,
                    "requestId": "req-1",
                    "message": {
                        "id": "msg-1",
                        "model": "claude-opus-5-6",
                        "usage": {
                            "input_tokens": 100,
                            "output_tokens": 300,
                            "cache_read_input_tokens": 1000,
                            "cache_creation_input_tokens": 500,
                        },
                    },
                },
            ],
        )

        # Subagent carries parent's sessionId and adds msg-sub
        _write_jsonl(
            sub_log,
            [
                {
                    "type": "assistant",
                    "sessionId": "sess-1",
                    "timestamp": ts_recent,
                    "cwd": proj_a,
                    "requestId": "req-sub",
                    "message": {
                        "id": "msg-sub",
                        "model": "claude-sonnet-5-6",
                        "usage": {
                            "input_tokens": 10,
                            "output_tokens": 200,
                            "cache_read_input_tokens": 0,
                            "cache_creation_input_tokens": 0,
                        },
                    },
                },
            ],
        )

        # Tiny session (< 500 output+reasoning): hidden in universe, counted in stats
        _write_jsonl(
            tiny_log,
            [
                {
                    "type": "assistant",
                    "sessionId": "sess-tiny",
                    "timestamp": ts_recent,
                    "cwd": proj_a,
                    "requestId": "req-tiny",
                    "message": {
                        "id": "msg-tiny",
                        "model": "claude-opus-5-6",
                        "usage": {"input_tokens": 50, "output_tokens": 100},
                    },
                }
            ],
        )

        # Excluded counseling-bot session: never stored or counted anywhere
        _write_jsonl(
            cb_log,
            [
                {
                    "type": "assistant",
                    "sessionId": "sess-cb",
                    "timestamp": ts_recent,
                    "cwd": cb_dir,
                    "requestId": "req-cb",
                    "message": {
                        "id": "msg-cb",
                        "model": "claude-opus-5-6",
                        "usage": {"input_tokens": 9999, "output_tokens": 9999},
                    },
                }
            ],
        )

        st = store.UniverseStore(paths=self.paths)
        st.scan_once()

        uni = st.get_universe("7d")
        claude_planets = [p for p in uni["planets"] if p.get("tool") == "claude"]
        self.assertEqual([p["id"] for p in claude_planets], ["claude:sess-1"])
        p1 = claude_planets[0]
        self.assertEqual(p1["title"], "Custom final")
        self.assertEqual(p1["system"], "MON-A")  # 2 msgs in MON-A vs 1 in MON-B
        self.assertEqual(p1["turns"], 3)  # msg-1, msg-unk, msg-sub
        self.assertEqual(p1["tokens"]["output"], 900 + 100 + 200)
        self.assertEqual(p1["tokens"]["cache_write"], 500 + 400)

        stats = st.get_stats("7d")
        self.assertEqual(stats["unknown_models"], ["claude-next-99"])
        sids = [s["id"] for s in stats["sessions"]]
        self.assertIn("claude:sess-1", sids)
        self.assertIn("claude:sess-tiny", sids)
        self.assertNotIn("claude:sess-cb", sids)

    def test_incremental_read_and_vanished_log_survives(self) -> None:
        proj = str(self.home / "repos" / "demo")
        log_path = self.paths["claude_dir"] / "d" / "inc.jsonl"
        ts = self._iso_utc_offset_hours(1)
        _write_jsonl(
            log_path,
            [
                {
                    "type": "assistant",
                    "sessionId": "inc-1",
                    "timestamp": ts,
                    "cwd": proj,
                    "requestId": "r1",
                    "message": {
                        "id": "m1",
                        "model": "claude-opus-5-6",
                        "usage": {"input_tokens": 100, "output_tokens": 600},
                    },
                }
            ],
        )
        st = store.UniverseStore(paths=self.paths)
        st.scan_once()
        # Write a partial line without newline
        _append_jsonl(
            log_path,
            [
                {
                    "type": "assistant",
                    "sessionId": "inc-1",
                    "timestamp": ts,
                    "cwd": proj,
                    "requestId": "r2",
                    "message": {
                        "id": "m2",
                        "model": "claude-opus-5-6",
                        "usage": {"input_tokens": 100, "output_tokens": 700},
                    },
                }
            ],
            trailing_newline=False,
        )
        st.scan_once()
        p = [x for x in st.get_universe("7d")["planets"] if x["id"] == "claude:inc-1"][0]
        self.assertEqual(p["turns"], 1)  # partial line not yet counted

        # Finish the line with newline
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write("\n")
        st.scan_once()
        p = [x for x in st.get_universe("7d")["planets"] if x["id"] == "claude:inc-1"][0]
        self.assertEqual(p["turns"], 2)
        self.assertEqual(p["tokens"]["output"], 1300)

        # Delete the source log -> history MUST survive!
        log_path.unlink()
        st.scan_once()
        p = [x for x in st.get_universe("7d")["planets"] if x["id"] == "claude:inc-1"][0]
        self.assertEqual(p["turns"], 2)
        self.assertEqual(p["tokens"]["output"], 1300)

    def test_local_day_boundaries(self) -> None:
        # 23:30 UTC yesterday in UTC+7 is 06:30 local today (or compute explicitly in local tz)
        tz = config.local_tz()
        today_local = self.now.date()
        start_of_today = dt.datetime.combine(today_local, dt.time(0, 5), tzinfo=tz)
        end_of_yesterday = dt.datetime.combine(today_local - dt.timedelta(days=1), dt.time(23, 55), tzinfo=tz)

        log_path = self.paths["claude_dir"] / "d" / "tz.jsonl"
        proj = str(self.home / "repos" / "tztest")
        _write_jsonl(
            log_path,
            [
                {
                    "type": "assistant",
                    "sessionId": "tz-s",
                    "timestamp": end_of_yesterday.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z"),
                    "cwd": proj,
                    "requestId": "r-prev",
                    "message": {
                        "id": "m-prev",
                        "model": "claude-sonnet-5-6",
                        "usage": {"input_tokens": 10, "output_tokens": 300},
                    },
                },
                {
                    "type": "assistant",
                    "sessionId": "tz-s",
                    "timestamp": start_of_today.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z"),
                    "cwd": proj,
                    "requestId": "r-today",
                    "message": {
                        "id": "m-today",
                        "model": "claude-sonnet-5-6",
                        "usage": {"input_tokens": 10, "output_tokens": 400},
                    },
                },
            ],
        )
        st = store.UniverseStore(paths=self.paths)
        st.scan_once()
        days = {d["date"]: d for d in st.get_stats("7d")["days"]}
        y_key = (today_local - dt.timedelta(days=1)).isoformat()
        t_key = today_local.isoformat()
        self.assertEqual(days[y_key]["claude"]["tokens"]["output"], 300)
        self.assertEqual(days[t_key]["claude"]["tokens"]["output"], 400)

    def test_opencode_and_agy_readers(self) -> None:
        now_ms = int(self.now.timestamp() * 1000)
        proj = str(self.home / "repos" / "lab")
        cb = str(self.home / ".orca" / "bots" / "counseling-bot")
        _make_opencode_db(
            self.paths["opencode_db"],
            sessions=[
                ("oc-root", "OC Parent", proj, json.dumps({"providerID": "opencode", "id": "m1"}), None, now_ms - 5000, now_ms),
                ("oc-child", "OC Child", proj, json.dumps({"providerID": "opencode", "id": "m1"}), "oc-root", now_ms - 4000, now_ms),
                ("oc-cb", "Hidden", cb, json.dumps({"providerID": "opencode", "id": "m1"}), None, now_ms - 4000, now_ms),
            ],
            messages=[
                (
                    "om-1",
                    "oc-root",
                    "assistant",
                    now_ms - 3000,
                    json.dumps(
                        {
                            "time": {"created": now_ms - 3000},
                            "model": {"providerID": "opencode", "id": "m1"},
                            "tokens": {"input": 100, "output": 400, "reasoning": 200, "cache": {"read": 50, "write": 20}},
                        }
                    ),
                ),
                (
                    "om-2",
                    "oc-child",
                    "assistant",
                    now_ms - 2000,
                    json.dumps(
                        {
                            "time": {"created": now_ms - 2000},
                            "model": {"providerID": "opencode", "id": "m1"},
                            "tokens": {"input": 10, "output": 100, "reasoning": 50, "cache": {"read": 0, "write": 0}},
                        }
                    ),
                ),
                (
                    "om-cb",
                    "oc-cb",
                    "assistant",
                    now_ms - 1000,
                    json.dumps(
                        {
                            "time": {"created": now_ms - 1000},
                            "model": {"providerID": "opencode", "id": "m1"},
                            "tokens": {"input": 999, "output": 9999, "reasoning": 0, "cache": {"read": 0, "write": 0}},
                        }
                    ),
                ),
            ],
        )

        mod_utc = self.now.astimezone(dt.timezone.utc).strftime("%Y-%m-%d %H:%M:%S.123456789+00:00")
        _make_agy_db(
            self.paths["agy_db"],
            rows=[
                ("agy-1", "AGY Big", 12, mod_utc, "0001-01-01 00:00:00+00:00", json.dumps([f"file://{proj}"]), ""),
                ("agy-tiny", "AGY Tiny", 3, mod_utc, "0001-01-01 00:00:00+00:00", json.dumps([f"file://{proj}"]), ""),
                ("agy-bad", "AGY Bad", 99, "0001-01-01 00:00:00+00:00", "0001-01-01 00:00:00+00:00", json.dumps([f"file://{proj}"]), ""),
                ("agy-cb", "AGY Hidden", 50, mod_utc, "0001-01-01 00:00:00+00:00", json.dumps([f"file://{cb}"]), ""),
            ],
        )

        st = store.UniverseStore(paths=self.paths)
        st.scan_once()
        uni = st.get_universe("7d")
        ids = {p["id"] for p in uni["planets"]}
        self.assertIn("opencode:oc-root", ids)
        self.assertNotIn("opencode:oc-child", ids)
        self.assertNotIn("opencode:oc-cb", ids)
        self.assertIn("agy:agy-1", ids)
        self.assertNotIn("agy:agy-tiny", ids)
        self.assertNotIn("agy:agy-bad", ids)
        self.assertNotIn("agy:agy-cb", ids)

        oc = [p for p in uni["planets"] if p["id"] == "opencode:oc-root"][0]
        self.assertEqual(oc["tokens"]["output"], 500)
        self.assertEqual(oc["tokens"]["reasoning"], 250)
        self.assertEqual(oc["system"], "lab")
        sys_names = {s["id"]: s["name"] for s in uni["systems"]}
        self.assertEqual(sys_names["lab"], "Lab")

        agy = [p for p in uni["planets"] if p["id"] == "agy:agy-1"][0]
        self.assertIsNone(agy["tokens"])
        self.assertIsNone(agy["weight"])
        self.assertIsNone(agy["share"])
        self.assertEqual(agy["steps"], 12)


class TestNotesAndHTTP(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.paths = {
            "home": self.home,
            "data_dir": self.root / "data",
            "history_db": self.root / "data" / "history.db",
            "state_json": self.root / "data" / "state.json",
            "ideas_dir": self.root / "ideas",
            "claude_dir": self.root / "claude",
            "opencode_db": self.root / "opencode.db",
            "agy_db": self.root / "agy.db",
            "repos_dir": self.home / "repos",
            "web_dir": self.root / "web",
        }
        self.paths["web_dir"].mkdir()
        (self.paths["web_dir"] / "index.html").write_text("ok", encoding="utf-8")
        # Create a secret outside web_dir to verify path traversal fails
        (self.root / "secret.txt").write_text("top-secret", encoding="utf-8")

        self.server = create_server(host="127.0.0.1", port=0, paths=self.paths, start_scan=False)
        self.port = self.server.bound_port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.store.stop()
        self.server.server_close()
        self.thread.join(timeout=2.0)
        self.tmp.cleanup()

    def _req(self, method: str, path: str, body: dict | None = None, headers: dict | None = None) -> tuple[int, dict | str]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        hdrs = {"Host": f"127.0.0.1:{self.port}"}
        payload = None
        if body is not None:
            payload = json.dumps(body).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
            hdrs["X-Universe"] = "1"
        if headers:
            hdrs.update(headers)
        conn.request(method, path, body=payload, headers=hdrs)
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8")
        ctype = resp.getheader("Content-Type") or ""
        conn.close()
        if "application/json" in ctype:
            return resp.status, json.loads(raw)
        return resp.status, raw

    def test_note_lifecycle_unknown_keys_and_name_clash(self) -> None:
        ideas = self.paths["ideas_dir"]
        self.assertFalse(ideas.exists())

        # Create first note
        st, n1 = self._req("POST", "/api/notes", {"title": "Ý tưởng mới", "body": "- [ ] Việc 1\n- [x] Việc 2", "color": "cyan", "system": "MON-A"})
        self.assertEqual(st, 201)
        self.assertEqual(n1["id"], "note:y-tuong-moi")
        self.assertEqual(len(n1["moons"]), 2)
        self.assertTrue(ideas.exists())

        # Add an unknown front matter key manually to verify it survives edit
        p1 = ideas / "y-tuong-moi.md"
        raw = p1.read_text(encoding="utf-8")
        raw = raw.replace("color: cyan\n", "color: cyan\ntags:\n  - ai\n  - school\ncustom_flag: keep-me\n")
        p1.write_text(raw, encoding="utf-8")

        st, updated = self._req("PUT", "/api/notes/y-tuong-moi", {"done": True, "body": "Đã cập nhật"})
        self.assertEqual(st, 200)
        self.assertTrue(updated["done"])
        after = p1.read_text(encoding="utf-8")
        self.assertIn("custom_flag: keep-me", after)
        self.assertIn("- ai", after)

        # Handwritten file without front matter
        (ideas / "handwritten.md").write_text("Nội dung tự viết", encoding="utf-8")
        all_notes = notes.list_notes(ideas)
        hw = [x for x in all_notes if x["id"] == "note:handwritten"][0]
        self.assertEqual(hw["title"], "handwritten")
        self.assertEqual(hw["color"], "gold")

        # Destroy -> create same title -> destroy again (trash clash) -> restore both (active clash)
        st, _ = self._req("POST", "/api/destroy", {"id": "note:y-tuong-moi"})
        self.assertEqual(st, 200)
        self.assertTrue((ideas / ".trash" / "y-tuong-moi.md").exists())

        st, n2 = self._req("POST", "/api/notes", {"title": "Ý tưởng mới", "body": "Bản thứ 2", "color": "lime", "system": None})
        self.assertEqual(st, 201)
        self.assertEqual(n2["id"], "note:y-tuong-moi")

        st, _ = self._req("POST", "/api/destroy", {"id": "note:y-tuong-moi"})
        self.assertEqual(st, 200)
        self.assertTrue((ideas / ".trash" / "y-tuong-moi.md").exists())
        self.assertTrue((ideas / ".trash" / "y-tuong-moi-2.md").exists())

        # Create active note again before restoring so restore hits a name clash too
        st, n3 = self._req("POST", "/api/notes", {"title": "Ý tưởng mới", "body": "Bản thứ 3", "color": "pink", "system": None})
        self.assertEqual(st, 201)
        self.assertEqual(n3["id"], "note:y-tuong-moi")

        st, _ = self._req("POST", "/api/restore", {"id": "note:y-tuong-moi"})
        self.assertEqual(st, 200)
        # Neither file overwritten: bản 3 stays, restored copy becomes -2
        self.assertIn("Bản thứ 3", (ideas / "y-tuong-moi.md").read_text(encoding="utf-8"))
        self.assertTrue((ideas / "y-tuong-moi-2.md").exists())
        self.assertIn("Đã cập nhật", (ideas / "y-tuong-moi-2.md").read_text(encoding="utf-8"))

    def test_security_host_header_x_universe_and_traversal(self) -> None:
        # Bad Host -> 403
        st, body = self._req("GET", "/api/universe", headers={"Host": "evil.example:4321"})
        self.assertEqual(st, 403)
        self.assertIn("error", body)

        # Missing X-Universe on POST -> 403
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request(
            "POST",
            "/api/notes",
            body=json.dumps({"title": "x"}).encode("utf-8"),
            headers={"Host": f"127.0.0.1:{self.port}", "Content-Type": "application/json"},
        )
        resp = conn.getresponse()
        resp.read()
        conn.close()
        self.assertEqual(resp.status, 403)

        # Wrong Content-Type on POST -> 403
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        conn.request(
            "POST",
            "/api/notes",
            body=b"title=x",
            headers={"Host": f"127.0.0.1:{self.port}", "X-Universe": "1", "Content-Type": "text/plain"},
        )
        resp = conn.getresponse()
        resp.read()
        conn.close()
        self.assertEqual(resp.status, 403)

        # Static path traversal -> 403
        st, _ = self._req("GET", "/../secret.txt")
        self.assertEqual(st, 403)
        st, _ = self._req("GET", "/%2e%2e/secret.txt")
        self.assertEqual(st, 403)

        # Note path traversal -> 400
        st, _ = self._req("PUT", "/api/notes/..%2fsecret", {"title": "hack"})
        self.assertEqual(st, 400)

        # Scanning flag present while first scan is in progress
        acquired = self.server.store._scan_lock.acquire(blocking=False)
        self.assertTrue(acquired)
        try:
            self.server.store._first_scan_done = False
            self.server.store._is_scanning = True
            st, uni = self._req("GET", "/api/universe?range=7d")
            self.assertEqual(st, 200)
            self.assertTrue(uni.get("scanning"))
        finally:
            self.server.store._is_scanning = False
            self.server.store._scan_lock.release()

    def test_swarm_discovery_and_session_swarm_destroy_restore(self) -> None:
        board_dir = self.paths["repos_dir"] / "myproj" / ".swarm" / "2026-12-23-run"
        board_dir.mkdir(parents=True)
        now_iso = config.format_iso(config.now_local())
        (board_dir / "state.json").write_text(
            json.dumps(
                {
                    "title": "Test swarm",
                    "level": "high",
                    "started": now_iso,
                    "members": {
                        "api": {"role": "staff", "model": "gemini", "state": "active"},
                    },
                }
            ),
            encoding="utf-8",
        )
        (board_dir / "board.jsonl").write_text(
            json.dumps({"seq": 1, "at": now_iso, "from": "boss", "to": ["api"], "text": "hello"}) + "\n",
            encoding="utf-8",
        )
        # Skip node_modules
        ignored = self.paths["repos_dir"] / "node_modules" / "x" / ".swarm" / "skip"
        ignored.mkdir(parents=True)
        (ignored / "state.json").write_text(json.dumps({"title": "skip", "started": now_iso}), encoding="utf-8")

        self.server.store.scan_once()
        st, uni = self._req("GET", "/api/universe?range=7d")
        self.assertEqual(st, 200)
        swarms = [p for p in uni["planets"] if p["kind"] == "swarm"]
        self.assertEqual(len(swarms), 1)
        sw = swarms[0]
        self.assertEqual(sw["system"], "myproj")
        self.assertEqual(sw["posts_count"], 1)
        self.assertEqual(len(sw["moons"]), 1)

        st, detail = self._req("GET", f"/api/swarm/{sw['id']}")
        self.assertEqual(st, 200)
        self.assertEqual(detail["title"], "Test swarm")
        self.assertEqual(len(detail["posts"]), 1)
        self.assertEqual(detail["posts"][0]["to"], ["api"])

        # Destroy swarm -> only recorded in state.json; board directory stays untouched
        st, res = self._req("POST", "/api/destroy", {"id": sw["id"]})
        self.assertEqual(st, 200)
        self.assertTrue(res["ok"])
        self.assertTrue((board_dir / "state.json").exists())
        st, uni2 = self._req("GET", "/api/universe?range=7d")
        self.assertEqual([p for p in uni2["planets"] if p["id"] == sw["id"]], [])

        st, trash = self._req("GET", "/api/trash")
        self.assertEqual(st, 200)
        self.assertTrue(any(it["id"] == sw["id"] for it in trash["items"]))

        # Scan flag check done; run full regression suite below in TestReviewFixes
        st, res = self._req("POST", "/api/restore", {"id": sw["id"]})
        self.assertEqual(st, 200)
        self.assertTrue(res["ok"])
        st, uni3 = self._req("GET", "/api/universe?range=7d")
        self.assertEqual(len([p for p in uni3["planets"] if p["id"] == sw["id"]]), 1)


class TestReviewFixes(unittest.TestCase):
    """Regression tests for every issue from boss #5 and check #7."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.paths = {
            "home": self.home,
            "data_dir": self.root / "data",
            "history_db": self.root / "data" / "history.db",
            "state_json": self.root / "data" / "state.json",
            "ideas_dir": self.root / "ideas",
            "claude_dir": self.root / "claude" / "projects",
            "opencode_db": self.root / "opencode" / "opencode.db",
            "agy_db": self.root / "agy" / "conversation_summaries.db",
            "repos_dir": self.home / "repos",
            "web_dir": self.root / "web",
        }
        self.paths["web_dir"].mkdir()
        (self.paths["web_dir"] / "index.html").write_text("ok", encoding="utf-8")
        self.now = config.now_local()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _iso_utc(self, dt_obj: dt.datetime) -> str:
        return dt_obj.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")

    def test_boss5_unicode_obsidian_note_names_and_real_destroyed_at(self) -> None:
        ideas = self.paths["ideas_dir"]
        ideas.mkdir(parents=True)
        fname = "Ý tưởng mới 1.md"
        note_path = ideas / fname
        note_path.write_text("Nội dung Obsidian\n", encoding="utf-8")
        old_mtime = int((self.now - dt.timedelta(days=10)).timestamp())
        os.utime(note_path, (old_mtime, old_mtime))

        st = store.UniverseStore(paths=self.paths)
        # Lists as planet
        uni = st.get_universe("7d")
        nid = "note:Ý tưởng mới 1"
        self.assertIn(nid, [p["id"] for p in uni["planets"]])

        # Can edit Unicode filename
        updated = notes.update_note(ideas, "Ý tưởng mới 1", {"color": "pink"})
        self.assertEqual(updated["color"], "pink")

        # Set old mtime again before destroy to prove destroyed_at is real time, not mtime
        os.utime(note_path, (old_mtime, old_mtime))
        before_destroy = config.now_local() - dt.timedelta(seconds=2)
        st.destroy_item(nid)
        trashed_path = ideas / ".trash" / fname
        self.assertTrue(trashed_path.exists())
        # mtime on trashed file must NOT be bumped
        self.assertEqual(int(trashed_path.stat().st_mtime), old_mtime)

        trash = st.get_trash()["items"]
        self.assertEqual(len(trash), 1)
        self.assertEqual(trash[0]["id"], nid)
        d_at = config.parse_timestamp(trash[0]["destroyed_at"])
        self.assertIsNotNone(d_at)
        self.assertGreaterEqual(d_at, before_destroy)

        # Create a new note taking the exact same name, then restore -> keep both!
        note_path.write_text("Bản mới trùng tên\n", encoding="utf-8")
        st.restore_item(trash[0]["id"])
        self.assertIn("Bản mới trùng tên", note_path.read_text(encoding="utf-8"))
        restored_copy = ideas / "Ý tưởng mới 1-2.md"
        self.assertTrue(restored_copy.exists())
        self.assertIn("Nội dung Obsidian", restored_copy.read_text(encoding="utf-8"))

        # Destroy clash: destroy the copy while trash already holds another file of same stem
        trashed_path.write_text("Cũ trong thùng rác\n", encoding="utf-8")
        os.utime(trashed_path, (old_mtime, old_mtime))
        st.destroy_item(nid)
        trash2 = st.get_trash()["items"]
        self.assertEqual({it["id"] for it in trash2}, {"note:Ý tưởng mới 1", "note:Ý tưởng mới 1-2"})
        # The trash id for the new clash must be accepted by restore
        st.restore_item("note:Ý tưởng mới 1-2")
        self.assertTrue((ideas / "Ý tưởng mới 1-2.md").exists())

    def test_check1_concurrent_note_creates_lose_no_files(self) -> None:
        server = create_server(host="127.0.0.1", port=0, paths=self.paths, start_scan=False)
        port = server.bound_port
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        try:
            n_threads = 40
            statuses: list[int] = []
            ids: list[str] = []
            lock = threading.Lock()
            barrier = threading.Barrier(n_threads)

            def worker() -> None:
                barrier.wait()
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                body = json.dumps({"title": "Race test", "body": "b", "color": "gold", "system": None}).encode("utf-8")
                conn.request(
                    "POST",
                    "/api/notes",
                    body=body,
                    headers={"Host": f"127.0.0.1:{port}", "Content-Type": "application/json", "X-Universe": "1"},
                )
                resp = conn.getresponse()
                data = json.loads(resp.read().decode("utf-8"))
                conn.close()
                with lock:
                    statuses.append(resp.status)
                    ids.append(data.get("id", ""))

            threads = [threading.Thread(target=worker) for _ in range(n_threads)]
            for th in threads:
                th.start()
            for th in threads:
                th.join()

            self.assertEqual(statuses, [201] * n_threads)
            self.assertEqual(len(set(ids)), n_threads)
            files = list(self.paths["ideas_dir"].glob("*.md"))
            self.assertEqual(len(files), n_threads)
        finally:
            server.shutdown()
            server.store.stop()
            server.server_close()
            t.join(timeout=2.0)

    def test_check2_atomic_file_commit_on_upsert_failure(self) -> None:
        proj = str(self.home / "repos" / "demo")
        log_path = self.paths["claude_dir"] / "d" / "atomic.jsonl"
        ts = self._iso_utc(self.now - dt.timedelta(hours=1))
        _write_jsonl(
            log_path,
            [
                {
                    "type": "assistant",
                    "sessionId": "s-atom",
                    "timestamp": ts,
                    "cwd": proj,
                    "requestId": "r1",
                    "message": {"id": "m1", "model": "claude-opus-5-6", "usage": {"input_tokens": 10, "output_tokens": 600}},
                },
                {"type": "ai-title", "sessionId": "s-atom", "aiTitle": "Atomic Title"},
            ],
        )
        st = store.UniverseStore(paths=self.paths)
        # Simulate failure mid-commit: neither messages nor scan_state may be committed.
        orig_commit = st._commit_claude_file
        def boom(*args, **kwargs):
            raise RuntimeError("simulated crash")
        with mock.patch.object(st, "_commit_claude_file", side_effect=boom):
            with self.assertRaises(RuntimeError):
                st.scan_once()
        # Because scan_lock was released in finally, scan_state must still be empty.
        self.assertIsNone(st._get_file_state(str(log_path)))

        # Next clean scan must recover ALL messages and title.
        with mock.patch.object(st, "_commit_claude_file", side_effect=orig_commit):
            st.scan_once()
        uni = st.get_universe("7d")
        p = [x for x in uni["planets"] if x["id"] == "claude:s-atom"][0]
        self.assertEqual(p["turns"], 1)
        self.assertEqual(p["title"], "Atomic Title")

    def test_check3_shared_messages_credited_to_original_regardless_of_order(self) -> None:
        proj = str(self.home / "repos" / "demo")
        t_orig = self._iso_utc(self.now - dt.timedelta(days=3))
        t_copy = self._iso_utc(self.now - dt.timedelta(hours=2))
        # Deliberately name copy alphabetically BEFORE original ("0-copy" < "z-orig")
        copy_log = self.paths["claude_dir"] / "p" / "0-copy.jsonl"
        orig_log = self.paths["claude_dir"] / "p" / "z-orig.jsonl"

        shared_msg = {
            "type": "assistant",
            "timestamp": t_orig,
            "cwd": proj,
            "requestId": "req-shared",
            "message": {"id": "msg-shared", "model": "claude-opus-5-6", "usage": {"input_tokens": 100, "output_tokens": 800}},
        }
        _write_jsonl(
            copy_log,
            [
                {"type": "derived-from", "sessionId": "aaa-copy", "sessions": [{"id": "zzz-orig", "type": "claude_code_session", "via": "compact"}]},
                {**shared_msg, "sessionId": "aaa-copy"},
                {
                    "type": "assistant",
                    "sessionId": "aaa-copy",
                    "timestamp": t_copy,
                    "cwd": proj,
                    "requestId": "req-copy-own",
                    "message": {"id": "msg-copy-own", "model": "claude-opus-5-6", "usage": {"input_tokens": 100, "output_tokens": 700}},
                },
            ],
        )
        _write_jsonl(
            orig_log,
            [
                {**shared_msg, "sessionId": "zzz-orig"},
                {
                    "type": "assistant",
                    "sessionId": "zzz-orig",
                    "timestamp": t_orig,
                    "cwd": proj,
                    "requestId": "req-orig-own",
                    "message": {"id": "msg-orig-own", "model": "claude-opus-5-6", "usage": {"input_tokens": 100, "output_tokens": 600}},
                },
            ],
        )

        st = store.UniverseStore(paths=self.paths)
        st.scan_once()
        by_id = {p["id"]: p for p in st.get_universe("7d")["planets"]}
        self.assertEqual(by_id["claude:zzz-orig"]["turns"], 2)  # own + shared
        self.assertEqual(by_id["claude:aaa-copy"]["turns"], 1)  # only its own

    def test_check4_counseling_bot_drops_whole_session_titles_and_agy_children(self) -> None:
        cb = str(self.home / ".orca" / "bots" / "counseling-bot")
        ts = self._iso_utc(self.now - dt.timedelta(hours=1))
        log = self.paths["claude_dir"] / "p" / "mixed.jsonl"
        _write_jsonl(
            log,
            [
                {"type": "ai-title", "sessionId": "cb-mixed", "aiTitle": "Secret Bot Title"},
                {
                    "type": "assistant",
                    "sessionId": "cb-mixed",
                    "timestamp": ts,
                    "cwd": str(self.home),
                    "requestId": "r1",
                    "message": {"id": "m1", "model": "claude-opus-5-6", "usage": {"input_tokens": 10, "output_tokens": 900}},
                },
                {
                    "type": "assistant",
                    "sessionId": "cb-mixed",
                    "timestamp": ts,
                    "cwd": cb,
                    "requestId": "r2",
                    "message": {"id": "m2", "model": "claude-opus-5-6", "usage": {"input_tokens": 10, "output_tokens": 900}},
                },
            ],
        )

        # agy child with empty folder whose parent is in counseling-bot
        mod_utc = self.now.astimezone(dt.timezone.utc).strftime("%Y-%m-%d %H:%M:%S+00:00")
        _make_agy_db(
            self.paths["agy_db"],
            rows=[
                ("agy-parent-cb", "Parent", 10, mod_utc, "0001-01-01 00:00:00+00:00", json.dumps([f"file://{cb}"]), ""),
                ("agy-child-empty", "Child", 20, mod_utc, "0001-01-01 00:00:00+00:00", json.dumps([]), "agy-parent-cb"),
            ],
        )

        st = store.UniverseStore(paths=self.paths)
        st.scan_once()

        # Whole mixed Claude session and its title must be gone
        self.assertEqual([p for p in st.get_universe("all")["planets"] if p["id"] == "claude:cb-mixed"], [])
        self.assertEqual([s for s in st.get_stats("all")["sessions"] if s["id"] == "claude:cb-mixed"], [])
        st.destroy_item("claude:cb-mixed")
        trash_titles = [it["title"] for it in st.get_trash()["items"] if it["id"] == "claude:cb-mixed"]
        self.assertNotIn("Secret Bot Title", trash_titles)

        # agy child whose parent is excluded must also be dropped
        self.assertEqual([p for p in st.get_universe("all")["planets"] if "agy" in p["id"]], [])

    def test_check11_counseling_bot_user_line_and_synthetic_reply_titles(self) -> None:
        cb = str(self.home / ".orca" / "bots" / "counseling-bot")
        ts = self._iso_utc(self.now - dt.timedelta(hours=1))
        # Case 1: user line with bot cwd + ai-title, no assistant reply at all
        user_only = self.paths["claude_dir"] / "p" / "cb-user-only.jsonl"
        _write_jsonl(
            user_only,
            [
                {"type": "user", "sessionId": "cb-u1", "timestamp": ts, "cwd": cb, "message": {"role": "user", "content": "hi"}},
                {"type": "ai-title", "sessionId": "cb-u1", "aiTitle": "Hidden User Only"},
            ],
        )
        # Case 2: only a <synthetic> assistant reply with bot cwd + ai-title
        synth_only = self.paths["claude_dir"] / "p" / "cb-synth-only.jsonl"
        _write_jsonl(
            synth_only,
            [
                {"type": "ai-title", "sessionId": "cb-s1", "aiTitle": "Hidden Synth Only"},
                {
                    "type": "assistant",
                    "sessionId": "cb-s1",
                    "timestamp": ts,
                    "cwd": cb,
                    "requestId": "rs1",
                    "message": {"id": "ms1", "model": "<synthetic>", "usage": {"input_tokens": 0, "output_tokens": 0}},
                },
            ],
        )
        # Case 3: normal session whose message TEXT mentions the marker (not cwd) must NOT be excluded
        normal_mention = self.paths["claude_dir"] / "p" / "normal-mention.jsonl"
        _write_jsonl(
            normal_mention,
            [
                {"type": "ai-title", "sessionId": "norm-1", "aiTitle": "Normal Session"},
                {
                    "type": "user",
                    "sessionId": "norm-1",
                    "timestamp": ts,
                    "cwd": str(self.home / "repos" / "demo"),
                    "message": {"role": "user", "content": f"note about {cb}"},
                },
                {
                    "type": "assistant",
                    "sessionId": "norm-1",
                    "timestamp": ts,
                    "cwd": str(self.home / "repos" / "demo"),
                    "requestId": "rn1",
                    "message": {"id": "mn1", "model": "claude-opus-5-6", "usage": {"input_tokens": 10, "output_tokens": 600}},
                },
            ],
        )

        st = store.UniverseStore(paths=self.paths)
        st.scan_once()

        con = sqlite3.connect(str(self.paths["history_db"]))
        titles = {r[0]: r[1] for r in con.execute("SELECT session, title FROM claude_titles").fetchall()}
        excl = {r[0] for r in con.execute("SELECT session FROM excluded_sessions WHERE tool='claude'").fetchall()}
        con.close()

        self.assertNotIn("cb-u1", titles)
        self.assertNotIn("cb-s1", titles)
        self.assertIn("cb-u1", excl)
        self.assertIn("cb-s1", excl)
        self.assertEqual(titles.get("norm-1"), "Normal Session")
        self.assertNotIn("norm-1", excl)

    def test_check5_edit_preserves_multiline_known_key_bom_and_refuses_bad_utf8(self) -> None:
        ideas = self.paths["ideas_dir"]
        ideas.mkdir(parents=True)

        # Multi-line folded title + BOM
        p = ideas / "multiline.md"
        original = "\ufeff---\ntitle: >\n  Line one\n  Line two\ncolor: gold\nsystem: MON-A\ndone: false\ncustom: keep\n---\n\nBody text\n"
        p.write_text(original, encoding="utf-8")

        updated = notes.update_note(ideas, "multiline", {"color": "cyan"})
        self.assertEqual(updated["color"], "cyan")
        self.assertEqual(updated["title"], "Line one Line two")
        raw_after = p.read_text(encoding="utf-8")
        # Must NOT introduce a second front matter block and must preserve title block verbatim
        self.assertEqual(raw_after.count("---"), 2)
        self.assertIn("title: >\n  Line one\n  Line two\n", raw_after)
        self.assertIn("custom: keep", raw_after)
        self.assertTrue(raw_after.startswith("\ufeff---"))

        # Invalid UTF-8 file must be refused on edit and left untouched
        bad = ideas / "badutf8.md"
        bad_bytes = b"title: x\n\xff\xfeinvalid\n"
        bad.write_bytes(bad_bytes)
        with self.assertRaises(notes.NoteError):
            notes.update_note(ideas, "badutf8", {"color": "pink"})
        self.assertEqual(bad.read_bytes(), bad_bytes)

    def test_check6_started_is_true_session_start_across_ranges(self) -> None:
        proj = str(self.home / "repos" / "demo")
        t_old = self.now - dt.timedelta(days=10)
        t_new = self.now - dt.timedelta(hours=2)
        log = self.paths["claude_dir"] / "p" / "span.jsonl"
        _write_jsonl(
            log,
            [
                {
                    "type": "assistant",
                    "sessionId": "span-1",
                    "timestamp": self._iso_utc(t_old),
                    "cwd": proj,
                    "requestId": "r-old",
                    "message": {"id": "m-old", "model": "claude-opus-5-6", "usage": {"input_tokens": 10, "output_tokens": 600}},
                },
                {
                    "type": "assistant",
                    "sessionId": "span-1",
                    "timestamp": self._iso_utc(t_new),
                    "cwd": proj,
                    "requestId": "r-new",
                    "message": {"id": "m-new", "model": "claude-opus-5-6", "usage": {"input_tokens": 10, "output_tokens": 600}},
                },
            ],
        )
        st = store.UniverseStore(paths=self.paths)
        st.scan_once()
        p7 = [p for p in st.get_universe("7d")["planets"] if p["id"] == "claude:span-1"][0]
        pall = [p for p in st.get_universe("all")["planets"] if p["id"] == "claude:span-1"][0]
        self.assertEqual(p7["started"], pall["started"])
        self.assertEqual(p7["started"], config.format_iso(t_old))

    def test_check7_smaller_fixes(self) -> None:
        # 7a: opencode output=0 row updates when non-output tokens grow
        now_ms = int(self.now.timestamp() * 1000)
        proj = str(self.home / "repos" / "lab")
        _make_opencode_db(
            self.paths["opencode_db"],
            sessions=[("oc-0", "Zero out", proj, json.dumps({"providerID": "p", "id": "m"}), None, now_ms - 1000, now_ms)],
            messages=[
                (
                    "om-z",
                    "oc-0",
                    "assistant",
                    now_ms,
                    json.dumps({"time": {"created": now_ms}, "model": {"providerID": "p", "id": "m"}, "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache": {"read": 0, "write": 0}}}),
                )
            ],
        )
        st = store.UniverseStore(paths=self.paths)
        st.scan_once()
        # Update message row in-place to output=0, input=3965, reasoning=656
        conn = sqlite3.connect(str(self.paths["opencode_db"]))
        conn.execute(
            "UPDATE session_message SET data = ? WHERE id = 'om-z'",
            (json.dumps({"time": {"created": now_ms}, "model": {"providerID": "p", "id": "m"}, "tokens": {"input": 3965, "output": 0, "reasoning": 656, "cache": {"read": 0, "write": 0}}}),),
        )
        conn.commit()
        conn.close()
        st.scan_once()
        oc = [p for p in st.get_universe("7d")["planets"] if p["id"] == "opencode:oc-0"][0]
        self.assertEqual(oc["tokens"]["input"], 3965)
        self.assertEqual(oc["tokens"]["reasoning"], 656)

        # 7b: log rewritten in place (same inode, longer size) is re-read from start
        log = self.paths["claude_dir"] / "p" / "rewrite.jsonl"
        ts = self._iso_utc(self.now - dt.timedelta(hours=1))
        _write_jsonl(
            log,
            [
                {"type": "assistant", "sessionId": "rw-1", "timestamp": ts, "cwd": proj, "requestId": "orig-1", "message": {"id": "om-1", "model": "claude-opus-5-6", "usage": {"input_tokens": 10, "output_tokens": 600}}}
            ],
        )
        st.scan_once()
        orig_ino = log.stat().st_ino
        # Overwrite in place (preserve inode) with 2 brand-new longer messages
        new_recs = [
            {"type": "assistant", "sessionId": "rw-2", "timestamp": ts, "cwd": proj, "requestId": f"new-{i}", "message": {"id": f"nm-{i}", "model": "claude-opus-5-6", "usage": {"input_tokens": 10, "output_tokens": 600}}}
            for i in range(4)
        ]
        with log.open("r+b") as fh:
            fh.seek(0)
            fh.write(("\n".join(json.dumps(r) for r in new_recs) + "\n").encode("utf-8"))
            fh.truncate()
        self.assertEqual(log.stat().st_ino, orig_ino)
        st.scan_once()
        rw2 = [p for p in st.get_universe("7d")["planets"] if p["id"] == "claude:rw-2"][0]
        self.assertEqual(rw2["turns"], 4)

        # 7c: corrupt state.json is backed up before starting fresh
        bad_state_dir = self.root / "bad_data"
        bad_state_dir.mkdir()
        bad_state_path = bad_state_dir / "state.json"
        bad_state_path.write_text("{not-valid-json", encoding="utf-8")
        bad_paths = dict(self.paths, data_dir=bad_state_dir, history_db=bad_state_dir / "history.db", state_json=bad_state_path)
        store.UniverseStore(paths=bad_paths)
        backups = list(bad_state_dir.glob("state.json.corrupt.*"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(encoding="utf-8"), "{not-valid-json")

        # 7d: non-127.0.0.1 host is rejected
        with self.assertRaises(ValueError):
            create_server(host="0.0.0.0", port=0, paths=self.paths, start_scan=False)

    def test_boss8_note_rev_conflict_and_new_claude_prices(self) -> None:
        # Price rows added in #8: fable-5 (other), opus-4-5..4-8, sonnet-4
        w_fable5, u1 = config.claude_weight("claude-fable-5-0", 1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000)
        self.assertFalse(u1)
        self.assertAlmostEqual(w_fable5, 10.0 + 12.5 + 20.0 + 1.0 + 50.0, places=9)

        for model in ("claude-opus-4-5", "claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8"):
            w, u = config.claude_weight(model, 1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000)
            self.assertFalse(u, model)
            self.assertAlmostEqual(w, 5.0 + 6.25 + 10.0 + 0.50 + 25.0, places=9)

        w_s4, u3 = config.claude_weight("claude-sonnet-4-20250514", 1_000_000, 1_000_000, 1_000_000, 1_000_000, 1_000_000)
        self.assertFalse(u3)
        self.assertAlmostEqual(w_s4, 3.0 + 3.75 + 6.0 + 0.30 + 15.0, places=9)

        # Note rev & 409 conflict over HTTP
        server = create_server(host="127.0.0.1", port=0, paths=self.paths, start_scan=False)
        port = server.bound_port
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        try:
            def req(method: str, path: str, body: dict) -> tuple[int, dict]:
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn.request(
                    method,
                    path,
                    body=json.dumps(body).encode("utf-8"),
                    headers={"Host": f"127.0.0.1:{port}", "Content-Type": "application/json", "X-Universe": "1"},
                )
                r = conn.getresponse()
                data = json.loads(r.read().decode("utf-8"))
                conn.close()
                return r.status, data

            st, created = req("POST", "/api/notes", {"title": "Rev Test", "body": "v1", "color": "gold", "system": None})
            self.assertEqual(st, 201)
            rev1 = created["rev"]
            self.assertEqual(len(rev1), 12)
            stem = created["id"].split(":", 1)[1]
            note_path = self.paths["ideas_dir"] / f"{stem}.md"

            # Verify rev matches first 12 hex of sha1 of raw file bytes
            import hashlib
            self.assertEqual(rev1, hashlib.sha1(note_path.read_bytes()).hexdigest()[:12])

            # Simulate external Obsidian edit
            external_text = note_path.read_text(encoding="utf-8").replace("v1", "obsidian-edit")
            note_path.write_text(external_text, encoding="utf-8")
            rev2 = hashlib.sha1(note_path.read_bytes()).hexdigest()[:12]
            self.assertNotEqual(rev1, rev2)

            # PUT with stale rev1 -> 409 with current note, NOTHING written
            st, conflict = req("PUT", f"/api/notes/{stem}", {"body": "my-stale-save", "rev": rev1})
            self.assertEqual(st, 409)
            self.assertIn("error", conflict)
            self.assertEqual(conflict["note"]["rev"], rev2)
            self.assertIn("obsidian-edit", conflict["note"]["body"])
            self.assertEqual(note_path.read_text(encoding="utf-8"), external_text)

            # PUT with fresh rev2 -> 200 and saves
            st, saved = req("PUT", f"/api/notes/{stem}", {"body": "force-saved", "rev": rev2})
            self.assertEqual(st, 200)
            self.assertIn("force-saved", saved["body"])
            self.assertNotEqual(saved["rev"], rev2)
        finally:
            server.shutdown()
            server.store.stop()
            server.server_close()
            t.join(timeout=2.0)

    def test_boss14_data_dir_and_files_permissions(self) -> None:
        import stat

        # Case 1: brand-new data dir & files
        d1 = self.root / "perm_new"
        p1 = dict(self.paths, data_dir=d1, history_db=d1 / "history.db", state_json=d1 / "state.json")
        st1 = store.UniverseStore(paths=p1)
        st1.scan_once()
        st1.destroy_item("claude:some-id")
        self.assertEqual(stat.S_IMODE(d1.stat().st_mode), 0o700)
        for fp in (d1 / "history.db", d1 / "history.db-wal", d1 / "history.db-shm", d1 / "state.json"):
            if fp.exists():
                self.assertEqual(stat.S_IMODE(fp.stat().st_mode), 0o600, str(fp))

        # Case 2: pre-existing dir & files with wider permissions (0755 / 0644) must be tightened
        os.chmod(d1, 0o755)
        for fp in (d1 / "history.db", d1 / "history.db-wal", d1 / "history.db-shm", d1 / "state.json"):
            if fp.exists():
                os.chmod(fp, 0o644)
        st2 = store.UniverseStore(paths=p1)
        self.assertEqual(stat.S_IMODE(d1.stat().st_mode), 0o700)
        for fp in (d1 / "history.db", d1 / "history.db-wal", d1 / "history.db-shm", d1 / "state.json"):
            if fp.exists():
                self.assertEqual(stat.S_IMODE(fp.stat().st_mode), 0o600, str(fp))
        st2.stop()

    def test_boss17_note_system_case_insensitive_matching(self) -> None:
        now_ms = int(self.now.timestamp() * 1000)
        lab_dir = str(self.home / "repos" / "lab")
        cs_dir = str(self.home / "repos" / "school" / "MON-A")
        other_dir = "/tmp/other-place"
        _make_opencode_db(
            self.paths["opencode_db"],
            sessions=[
                ("oc-lab", "Lab session", lab_dir, json.dumps({"providerID": "p", "id": "m"}), None, now_ms - 1000, now_ms),
                ("oc-cs", "CS session", cs_dir, json.dumps({"providerID": "p", "id": "m"}), None, now_ms - 1000, now_ms),
                ("oc-other", "Other session", other_dir, json.dumps({"providerID": "p", "id": "m"}), None, now_ms - 1000, now_ms),
            ],
            messages=[
                ("m-lab", "oc-lab", "assistant", now_ms, json.dumps({"time": {"created": now_ms}, "model": {"providerID": "p", "id": "m"}, "tokens": {"input": 10, "output": 700, "reasoning": 0, "cache": {"read": 0, "write": 0}}})),
                ("m-cs", "oc-cs", "assistant", now_ms, json.dumps({"time": {"created": now_ms}, "model": {"providerID": "p", "id": "m"}, "tokens": {"input": 10, "output": 700, "reasoning": 0, "cache": {"read": 0, "write": 0}}})),
                ("m-other", "oc-other", "assistant", now_ms, json.dumps({"time": {"created": now_ms}, "model": {"providerID": "p", "id": "m"}, "tokens": {"input": 10, "output": 700, "reasoning": 0, "cache": {"read": 0, "write": 0}}})),
            ],
        )

        ideas = self.paths["ideas_dir"]
        ideas.mkdir(parents=True, exist_ok=True)
        lab_note = ideas / "lab-idea.md"
        lab_note_raw = "---\ntitle: Lab idea\ncolor: gold\nsystem: Lab\ndone: false\n---\n\nbody\n"
        lab_note.write_text(lab_note_raw, encoding="utf-8")
        khac_note = ideas / "khac-idea.md"
        khac_note.write_text("---\ntitle: Other idea\ncolor: cyan\nsystem: khác\ndone: false\n---\n\nbody\n", encoding="utf-8")
        cs_note = ideas / "cs-idea.md"
        cs_note.write_text("---\ntitle: CS idea\ncolor: lime\nsystem: mon-a\ndone: false\n---\n\nbody\n", encoding="utf-8")
        # Two notes sharing a system with no sessions in different cases
        new_a = ideas / "new-a.md"
        new_a.write_text("---\ntitle: A\ncolor: pink\nsystem: MyStar\ndone: false\n---\n\nbody\n", encoding="utf-8")
        new_b = ideas / "new-b.md"
        new_b.write_text("---\ntitle: B\ncolor: violet\nsystem: mystar\ndone: false\n---\n\nbody\n", encoding="utf-8")

        st = store.UniverseStore(paths=self.paths)
        st.scan_once()
        uni = st.get_universe("7d")
        by_id = {p["id"]: p for p in uni["planets"]}
        self.assertEqual(by_id["note:lab-idea"]["system"], "lab")
        self.assertEqual(by_id["note:khac-idea"]["system"], "Khác")
        self.assertEqual(by_id["note:cs-idea"]["system"], "MON-A")
        self.assertEqual(by_id["note:new-a"]["system"], by_id["note:new-b"]["system"])

        # Only ONE star for Lab, Khác, MON-A, and MyStar
        sys_names = [s["name"] for s in uni["systems"]]
        self.assertEqual(sys_names.count("Lab"), 1)
        self.assertEqual(sys_names.count("Khác"), 1)
        self.assertEqual(sys_names.count("MON-A"), 1)
        self.assertEqual(len([n for n in sys_names if n.lower() == "mystar"]), 1)

        # File on disk must NOT be rewritten
        self.assertEqual(lab_note.read_text(encoding="utf-8"), lab_note_raw)
        st.stop()


if __name__ == "__main__":
    unittest.main()
