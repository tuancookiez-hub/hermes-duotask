"""Core task reading against a throwaway state.db; never imports Hermes."""

import sqlite3
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from duocore import tasks  # noqa: E402

NOW = 1_800_000_000.0


@pytest.fixture
def db(tmp_path):
    path = tmp_path / "state.db"
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        create table sessions (id text primary key, source text, title text, started_at real, ended_at real,
          end_reason text, last_activity_at real, last_activity_description text, message_count int, cwd text,
          model text, profile_name text, hidden int default 0, archived int default 0);
        create table messages (id integer primary key autoincrement, session_id text, role text, content text,
          tool_name text, display_kind text, finish_reason text, timestamp real, active int default 1);
        """
    )
    conn.commit()
    conn.close()
    return path


def add(path, sid, msgs, source="local", title="T", at=NOW - 3600, **extra):
    conn = sqlite3.connect(path)
    conn.execute(
        "insert into sessions (id, source, title, started_at, last_activity_at, message_count, hidden, archived) values (?,?,?,?,?,?,?,?)",
        (sid, source, title, at - 60, at, len(msgs), extra.get("hidden", 0), extra.get("archived", 0)),
    )
    for i, (role, content, kind, finish) in enumerate(msgs):
        conn.execute(
            "insert into messages (session_id, role, content, display_kind, finish_reason, timestamp) values (?,?,?,?,?,?)",
            (sid, role, content, kind, finish, at - len(msgs) + i),
        )
    conn.commit()
    conn.close()


def states(path):
    return {t["id"]: t["state"] for t in tasks.list_tasks(tasks.connect(path), now=NOW)}


def test_statuses_follow_the_last_message(db):
    add(db, "done", [("user", "fix it", None, None), ("assistant", "Fixed. All tests pass.", None, "stop")])
    add(db, "asks", [("user", "plan it", None, None), ("assistant", "Here is a plan.\n\nShould I start?", None, "stop")])
    add(db, "cut", [("user", "go", None, None), ("assistant", "", None, "tool_calls"), ("tool", "{}", None, None)])
    add(db, "busy", [("user", "go", None, None), ("assistant", "", None, "tool_calls")], at=NOW - 20)
    add(db, "failed", [("user", "go", None, None), ("assistant", "boom", "failed_turn", None)], at=NOW - 20)
    assert states(db) == {"done": "review", "asks": "needs_input", "cut": "stopped", "busy": "working", "failed": "stopped"}


def test_machinery_hidden_and_old_chats_are_left_out(db):
    add(db, "sub", [("assistant", "x", None, "stop")], source="subagent")
    add(db, "cron", [("assistant", "x", None, "stop")], source="cron")
    add(db, "hid", [("assistant", "x", None, "stop")], hidden=1)
    add(db, "arc", [("assistant", "x", None, "stop")], archived=1)
    add(db, "old", [("assistant", "x", None, "stop")], at=NOW - 30 * 86400)
    add(db, "keep", [("assistant", "x", None, "stop")])
    assert list(states(db)) == ["keep"]


def test_quiet_rows_are_not_steps_and_parts_become_text(db):
    add(
        db,
        "s",
        [
            ("user", '[{"type": "text", "text": "make a deck"}]', None, None),
            ("user", "[ASYNC DELEGATION BATCH COMPLETE]", "async_delegation_complete", None),
            ("assistant", "", None, "tool_calls"),
            ("tool", "{}", None, None),
            ("assistant", "Deck ready.\nMEDIA:C:/out/deck.pptx", None, "stop"),
        ],
    )
    found = tasks.task(tasks.connect(db), "s", now=NOW)
    assert [(s["role"], s["text"]) for s in found["steps"]] == [
        ("user", "make a deck"),
        ("assistant", "Deck ready.\nMEDIA:C:/out/deck.pptx"),
    ]
    assert found["files"] == ["C:/out/deck.pptx"]
    assert found["first_ask"] == "make a deck"


def test_database_is_opened_read_only(db):
    conn = tasks.connect(db)
    with pytest.raises(sqlite3.OperationalError):
        conn.execute("delete from sessions")


def test_asks_reads_only_the_closing_lines():
    assert tasks.asks("Done.\n\nWant me to ship it?")
    assert tasks.asks("Which one?**")
    assert not tasks.asks("Why did it fail? A typo.\nFixed now.\nTests pass.\nAll good.")
