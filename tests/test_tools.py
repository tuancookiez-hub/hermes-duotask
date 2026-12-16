"""Agent tools and the done list, against a throwaway HERMES_HOME; never imports Hermes."""

import json
import sqlite3
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from duocore import store as store_module
from duocore import tools

NOW_OFFSET = 3600


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    import time

    conn = sqlite3.connect(tmp_path / "state.db")
    conn.executescript(
        """
        create table sessions (id text primary key, source text, title text, started_at real, ended_at real,
          end_reason text, last_activity_at real, last_activity_description text, message_count int, cwd text,
          model text, profile_name text, hidden int default 0, archived int default 0);
        create table messages (id integer primary key autoincrement, session_id text, role text, content text,
          tool_name text, display_kind text, finish_reason text, timestamp real, active int default 1);
        """
    )
    at = time.time() - NOW_OFFSET
    for sid, title, reply in [("a", "Ship the site", "Shipped. It is live."), ("b", "Plan launch", "Plan ready.\nShould I start?"),
                              ("e", "DuoTask", "Here is your brief.")]:
        conn.execute("insert into sessions (id, source, title, started_at, last_activity_at, message_count) values (?,?,?,?,?,2)",
                     (sid, "local", title, at - 60, at))
        conn.execute("insert into messages (session_id, role, content, timestamp) values (?, 'user', 'go', ?)", (sid, at - 2))
        conn.execute("insert into messages (session_id, role, content, finish_reason, timestamp) values (?, 'assistant', ?, 'stop', ?)",
                     (sid, reply, at - 1))
    conn.commit()
    conn.close()
    tools.store = store_module.Store(tmp_path / "plugin-data" / "duotask" / "state.json")
    return tmp_path


def call(name, **args):
    return json.loads(tools.HANDLERS[name](args))


def test_list_shows_open_tasks_and_hides_the_everything_chat(home):
    out = call("duotask_list")
    assert {t["title"]: t["status"] for t in out["tasks"]} == {"Ship the site": "Ready for review", "Plan launch": "Needs input"}
    assert out["counts"] == {"Ready for review": 1, "Needs input": 1}


def test_mark_done_then_reopen(home):
    assert call("duotask_mark_done", id="a", note="looks good")["done"] is True
    assert [t["title"] for t in call("duotask_list")["tasks"]] == ["Plan launch"]
    assert [t["title"] for t in call("duotask_list", status="done")["tasks"]] == ["Ship the site"]
    saved = json.loads((home / "plugin-data" / "duotask" / "state.json").read_text())
    assert saved["done"]["a"]["note"] == "looks good" and saved["done"]["a"]["count"] == 2
    call("duotask_mark_done", id="a", done=False)
    assert len(call("duotask_list")["tasks"]) == 2


def test_a_chat_that_moves_on_reopens(home):
    call("duotask_mark_done", id="a")
    conn = sqlite3.connect(home / "state.db")
    conn.execute("update sessions set message_count = 3 where id = 'a'")
    conn.commit()
    conn.close()
    assert any(t["title"] == "Ship the site" for t in call("duotask_list")["tasks"])


def test_read_and_bad_ids(home):
    out = call("duotask_read", id="b")
    assert [s["who"] for s in out["steps"]] == ["user", "agent"]
    assert call("duotask_read", id="nope")["ok"] is False
    assert call("duotask_mark_done", id="")["ok"] is False


def test_schemas_match_handlers():
    assert set(tools.SCHEMAS) == set(tools.HANDLERS)
    for name, schema in tools.SCHEMAS.items():
        assert schema["name"] == name and schema["parameters"]["type"] == "object"


def test_scan_order_leads_the_list_and_expires(home):
    out = json.loads(tools.duotask_rank({"order": [{"id": "b", "why": "Apple waits on you"}, {"id": "a"}]}))
    assert out["ok"] and out["ranked"] == 2
    rank = tools.store.read()["rank"]
    assert rank["ids"] == ["b", "a"] and rank["why"]["b"] == "Apple waits on you"
    assert not json.loads(tools.duotask_rank({"order": []}))["ok"]


def test_drop_a_task_the_user_moved_on_from(home):
    out = call("duotask_update", id="a", dropped=True, note="Moved on to the new app")
    assert out["ok"] and out["dropped"] is True
    assert [t["title"] for t in call("duotask_list")["tasks"]] == ["Plan launch"]
    assert [t["title"] for t in call("duotask_list", status="dropped")["tasks"]] == ["Ship the site"]
    saved = json.loads((home / "plugin-data" / "duotask" / "state.json").read_text())
    assert saved["dropped"]["a"]["note"] == "Moved on to the new app"
    # A dropped task is never in the scan's rank order, and the chat moving on brings it back.
    call("duotask_rank", order=["a"])
    row = next(t for t in call("duotask_list", status="all")["tasks"] if t["id"] == "a")
    assert row["status"] == "Dropped" and row.get("rank") is None
    conn = sqlite3.connect(home / "state.db")
    conn.execute("update sessions set message_count = 9 where id = 'a'")
    conn.commit()
    conn.close()
    assert "Ship the site" in [t["title"] for t in call("duotask_list")["tasks"]]
