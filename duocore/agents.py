"""Your other Hermes agents (profiles): their chats join the same list, read-only access to their state.db.

Off until the user turns it on. The main home's chats are always listed; these are ``<home>/profiles/*``.
"""

from __future__ import annotations

import sqlite3
from contextlib import closing
from pathlib import Path

from . import tasks

PREFIX = "\0"  # their ids are ordinary Hermes chat ids, so no id is routed here by prefix


def root() -> Path:
    return tasks.base() / "profiles"


def _dbs() -> list[tuple[str, Path]]:
    if not root().is_dir():
        return []
    return [(p.name, p / "state.db") for p in sorted(root().iterdir()) if (p / "state.db").is_file()]


def _paths(since: float) -> list[Path]:
    """Agents active since ``since`` (file times only), for the count shown before the user opts in."""
    return [db for _, db in _dbs() if db.stat().st_mtime >= since]


def list_tasks(days: float = 7, limit: int = 80) -> list[dict]:
    rows = []
    for name, db in _dbs():
        try:
            with closing(tasks.connect(db)) as conn:
                rows += [{**t, "agent": name} for t in tasks.list_tasks(conn, days=days, limit=limit)]
        except sqlite3.Error:
            continue  # one agent's busy or older database must not empty the whole list
    return rows


def task(task_id: str) -> dict | None:
    for name, db in _dbs():
        try:
            with closing(tasks.connect(db)) as conn:
                found = tasks.task(conn, task_id)
        except sqlite3.Error:
            continue
        if found:
            return {**found, "agent": name}
    return None
