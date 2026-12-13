
import json
import os
import time

import pytest

from duocore import claude_code, codex, sources
from duocore.store import Store


def _write(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")


@pytest.fixture
def agents(tmp_path, monkeypatch):
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path / "claude"))
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex"))
    claude_code._cache.clear()
    codex._cache.clear()
    _write(tmp_path / "claude" / "projects" / "E--site" / "abc.jsonl", [
        {"type": "custom-title", "customTitle": "Fix the site", "sessionId": "abc"},
        {"type": "user", "cwd": "E:\\site", "message": {"role": "user", "content": "Fix the sitemap please"}, "timestamp": "2026-12-13T10:00:00Z"},
        {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "content": "noise"}]}},
        {"type": "assistant", "message": {"role": "assistant", "stop_reason": "end_turn", "content": [{"type": "text", "text": "Done. Should I deploy it?"}]}},
    ])
    _write(tmp_path / "codex" / "sessions" / "2026" / "12" / "13" / "rollout-2026-12-13T10-00-00-xyz.jsonl", [
        {"type": "session_meta", "payload": {"id": "xyz", "cwd": "D:\\app"}},
        {"type": "event_msg", "payload": {"type": "user_message", "message": "Make an icon"}},
        {"type": "event_msg", "payload": {"type": "agent_message", "message": "Saved the icon.", "phase": "final_answer"}},
        {"type": "event_msg", "payload": {"type": "task_complete"}},
    ])
    return tmp_path


def test_nothing_is_read_until_the_user_turns_a_source_on(agents):
    assert sources.list_tasks({"sources": []}, 7, 80) == []
    found = {s["key"]: s["recent"] for s in sources.detect()}
    assert found == {"claude-code": 1, "codex": 1}


def test_claude_code_and_codex_sessions_become_tasks(agents):
    rows = {r["source"]: r for r in sources.list_tasks({"sources": ["claude-code", "codex"]}, 7, 80)}
    cc = rows["claude-code"]
    assert cc["id"] == "cc:abc" and cc["title"] == "Fix the site" and cc["project"] == "site"
    assert cc["state"] == "needs_input" and cc["resume"] == "claude --resume abc"
    assert [s["text"] for s in sources.task("cc:abc")["steps"]] == ["Fix the sitemap please", "Done. Should I deploy it?"]
    cx = rows["codex"]
    assert cx["id"] == "codex:xyz" and cx["title"] == "Make an icon" and cx["state"] == "review"
    assert sources.owner("cc:abc") is claude_code and sources.owner("local-1") is None
    assert sources.task("cc:../../etc") is None


def test_asking_once_and_turning_off(tmp_path):
    store = Store(tmp_path / "state.json")
    store.set_source("claude-code", False)
    state = store.read()
    assert state["asked"] == ["claude-code"] and state["sources"] == []
    store.set_source("codex", True)
    assert store.read()["sources"] == ["codex"]
