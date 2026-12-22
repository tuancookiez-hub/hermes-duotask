"""Other agents whose sessions DuoTask can show as tasks, read-only and only after the user opts in.

Each source reads its own session files on this computer. None is read until the user turns it on in
DuoTask (the state file's ``sources`` list); ``detect`` only checks whether the folder exists and counts
recent files so DuoTask can ask.
"""

from __future__ import annotations

import time
from typing import Any

from . import agents, claude_code, codex

SOURCES: dict[str, dict[str, Any]] = {
    "agents": {"label": "Other Hermes agents", "module": agents, "where": "~/.hermes/profiles"},
    "claude-code": {"label": "Claude Code", "module": claude_code, "where": "~/.claude/projects"},
    "codex": {"label": "Codex", "module": codex, "where": "~/.codex/sessions"},
}


def detect(days: float = 7) -> list[dict]:
    """Which agents have sessions here, with a count from the last ``days``. Reads file times only."""
    now = time.time()
    out = []
    for key, src in SOURCES.items():
        try:
            recent = len(src["module"]._paths(now - days * 86400))
        except OSError:
            recent = 0
        if src["module"].root().is_dir():
            out.append({"key": key, "label": src["label"], "where": src["where"], "recent": recent})
    return out


def enabled(state: dict) -> list[str]:
    return [k for k in state.get("sources") or [] if k in SOURCES]


def list_tasks(state: dict, days: float, limit: int) -> list[dict]:
    rows = []
    for key in enabled(state):
        try:
            rows += SOURCES[key]["module"].list_tasks(days=days, limit=limit)
        except OSError:
            continue
    return rows


def owner(task_id: str):
    """The source module for an id like ``cc:...`` or ``codex:...``, else None (a Hermes chat)."""
    return next((s["module"] for s in SOURCES.values() if task_id.startswith(s["module"].PREFIX)), None)


def task(task_id: str) -> dict | None:
    mod = owner(task_id)
    return mod.task(task_id) if mod else None


def elsewhere(state: dict, task_id: str) -> dict | None:
    """A chat that lives in another Hermes agent, when the user has turned those on."""
    return agents.task(task_id) if "agents" in enabled(state) else None
