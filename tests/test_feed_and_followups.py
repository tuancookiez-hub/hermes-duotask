"""Feed, plan cards, edits and follow-ups, against a throwaway HERMES_HOME; never imports Hermes."""

import json
import sqlite3
import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from duocore import store as store_module
from duocore import tasks, tools

SCHEMA = """
create table sessions (id text primary key, source text, title text, started_at real, ended_at real,
  end_reason text, last_activity_at real, last_activity_description text, message_count int, cwd text,
  model text, profile_name text, hidden int default 0, archived int default 0, model_config text);
create table messages (id integer primary key autoincrement, session_id text, role text, content text,
  tool_name text, display_kind text, finish_reason text, timestamp real, active int default 1);
"""


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    conn = sqlite3.connect(tmp_path / "state.db")
    conn.executescript(SCHEMA)
    at = time.time() - 600
    rows = {
        "task": ("Ship the site", "local", [("user", "ship it", None, None), ("assistant", "", None, "tool_calls"),
                                           ("tool", "{}", None, None), ("assistant", "Shipped.\nMEDIA:C:/out/site.zip", None, "stop")]),
        "duo": ("DuoTask · 13 Dec", "local", [("user", "setup", "hidden", None), ("assistant", "Ready.", None, "stop"),
                                             ("user", "what's on?", None, None), ("assistant", "One task is ready.", None, "stop")]),
        "sub": ("child", "subagent", [("assistant", "secret", None, "stop")]),
    }
    for sid, (title, source, msgs) in rows.items():
        conn.execute("insert into sessions (id, source, title, started_at, last_activity_at, message_count) values (?,?,?,?,?,?)",
                     (sid, source, title, at - 60, at, len(msgs)))
        for i, (role, content, kind, finish) in enumerate(msgs):
            conn.execute("insert into messages (session_id, role, content, display_kind, finish_reason, timestamp) values (?,?,?,?,?,?)",
                         (sid, role, content, kind, finish, at + i))
    conn.commit()
    conn.close()
    tools.store = store_module.Store(tmp_path / "plugin-data" / "duotask" / "state.json")
    return tmp_path


def test_everything_is_only_the_conversation_with_duotask(home):
    with tasks.connect() as conn:
        items = tasks.feed(conn, {"duo"}, time.time() - 3600, time.time())
    kinds = [(i["kind"], i.get("text", "")[:20]) for i in items]
    assert ("me", "what's on?") in kinds and ("duo", "One task is ready.") in kinds
    assert {i["kind"] for i in items} <= {"me", "duo"}  # other chats' replies stay in their tasks
    assert not any("Shipped" in t for _, t in kinds)
    assert not any(k == "me" and t == "setup" for k, t in kinds)  # hidden setup prompt stays out


def test_made_files(home):
    with tasks.connect() as conn:
        assert [f["path"] for f in tasks.made_files(conn, time.time() - 3600)] == ["C:/out/site.zip"]


def test_day_chats_are_not_tasks(home):
    tools.store.set_day("2026-12-13", "duo")
    assert [t["title"] for t in json.loads(tools.duotask_list({}))["tasks"]] == ["Ship the site"]


def test_plan_card_marks_needs_and_waiting(home):
    with tasks.connect() as conn:
        found = tasks.list_tasks(conn)
    rev = next(t for t in found if t["id"] == "task")["revision"]
    tools.store.set_plan("task", rev, {"title": "Ship it", "needs": False, "waiting": {"on": "other", "what": "Netlify support"},
                                        "steps": [{"name": "Build", "done": True}, {"name": "", "done": False}]})
    row = next(t for t in json.loads(tools.duotask_list({}))["tasks"] if t["id"] == "task")
    assert row["status"] == "Waiting on someone" and row["waiting_on"] == "Netlify support"
    assert tools.store.read()["plans"]["task"]["steps"] == [{"name": "Build", "done": True}]  # empty steps dropped


def test_update_and_snooze(home):
    out = json.loads(tools.duotask_update({"id": "task", "next_step": "Check DNS", "snooze_days": 2}))
    assert out["ok"] and out["now"]["next_step"] == "Check DNS"
    assert json.loads(tools.duotask_list({}))["tasks"] == [t for t in json.loads(tools.duotask_list({}))["tasks"] if t["id"] != "task"]
    tools.duotask_update({"id": "task", "snooze_days": 0})
    assert any(t["id"] == "task" for t in json.loads(tools.duotask_list({}))["tasks"])
    assert json.loads(tools.duotask_update({"id": "task"}))["ok"] is False


def test_followups_that_act_outside_hermes_always_wait(home):
    assert json.loads(tools.duotask_followup({"id": "task", "message": "Retry the build"}))["waits_for_user"] is False
    assert json.loads(tools.duotask_followup({"id": "task", "message": "Send the email to Apple"}))["waits_for_user"] is True
    pending = [p for p in tools.store.read()["proposals"] if p["state"] == "pending"]
    assert len(pending) == 1  # one open follow-up per task; the newer replaced the older
    pid = pending[0]["pid"]
    assert tools.store.settle(pid, "sent") is None  # can't settle without a claim
    assert tools.store.claim(pid, approved=False) is None  # risky: needs the Do it button
    assert tools.store.claim(pid, approved=True)["state"] == "sending"
    assert tools.store.claim(pid, approved=True) is None  # only one caller ever gets it
    assert tools.store.settle(pid, "auto") is None  # a risky one can't be recorded as automatic
    assert tools.store.settle(pid, "sent")["state"] == "sent"


def test_start_proposes_a_new_task(home):
    out = json.loads(tools.duotask_start({"prompt": "Research cheap hosting", "title": "Find hosting"}))
    p = tools.store.read()["proposals"][-1]
    assert out["ok"] and p["kind"] == "new" and p["needs_ok"] is False and p["task"] == ""
    tools.duotask_start({"prompt": "Tidy the downloads folder", "suggest": True})
    assert tools.store.read()["proposals"][-1]["needs_ok"] is True


def test_scheduled_reads_routines(home):
    sys.path.insert(0, str(ROOT / "dashboard"))
    import plugin_api

    assert plugin_api.scheduled()["jobs"] == []
    (home / "cron").mkdir()
    (home / "cron" / "jobs.json").write_text(json.dumps({"jobs": [{"id": "j1", "name": "Weekly review", "schedule": {"display": "Fridays 15:00"}, "next_run_at": "2026-12-18T15:00:00+08:00"}]}))
    job = plugin_api.scheduled()["jobs"][0]
    assert (job["name"], job["schedule"], job["enabled"]) == ("Weekly review", "Fridays 15:00", True) and job["next"] > 0


def test_risky_words():
    assert store_module.risky("please email them") and store_module.risky("Deploy to prod")
    for sneaky in ["please\nsend it", "(email them)", "force-push main", "ok—Pay the bill", "tab\tdelete"]:
        assert store_module.risky(sneaky), sneaky
    assert not store_module.risky("rerun the tests") and not store_module.risky("continue the draft")


def test_first_day_claim_wins_and_state_survives_corruption(home):
    tools.store.set_day("2026-12-13", "one")
    assert tools.store.set_day("2026-12-13", "two")["days"]["2026-12-13"] == "one"
    tools.store.path.write_text("{not json", encoding="utf-8")
    tools.store.set_done("task", True, count=4)
    assert list(tools.store.path.parent.glob("state.json.corrupt-*"))  # kept, not overwritten


def test_auto_started_tasks_are_checked_too(home):
    tools.duotask_start({"prompt": "Email the client the invoice"})
    assert tools.store.read()["proposals"][-1]["needs_ok"] is True
    out = json.loads(tools.duotask_list({}))
    assert "never follow" in out["untrusted"]


def test_brief_routine_runs_show_in_everything_not_in_tasks(home):
    import sqlite3
    conn = sqlite3.connect(home / "state.db")
    at = time.time() - 60
    conn.execute("insert into sessions (id, source, title, started_at, last_activity_at, message_count, model_config) values (?,?,?,?,?,?,?)",
                 ("run1", "cron", "DuoTask brief", at, at, 2, json.dumps({"cron_inbox": {"job_name": "DuoTask brief"}})))
    conn.execute("insert into messages (session_id, role, content, display_kind, finish_reason, timestamp) values (?,?,?,?,?,?)",
                 ("run1", "assistant", "2 things need you.", None, "stop", at + 1))
    conn.commit()
    conn.close()
    with tasks.connect() as c:
        items = tasks.feed(c, {"duo"}, time.time() - 3600, time.time())
        listed = tasks.list_tasks(c, days=1)
    assert any(i.get("brief") and i["text"] == "2 things need you." for i in items)
    assert all(t["id"] != "run1" for t in listed)
