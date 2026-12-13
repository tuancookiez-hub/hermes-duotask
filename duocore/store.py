"""DuoTask's own small state: which tasks are done, and which chat is the Everything thread.

Kept in ``$HERMES_HOME/plugin-data/duotask/state.json`` so the Desktop page and the agent tools
(which both run in the gateway process) see the same done list. Writes are atomic (temp file, then
replace) and serialised by a lock.
"""

from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path

from . import tasks

PLUGIN_ID = "duotask"
EVERYTHING_TITLE = "DuoTask"
_lock = threading.Lock()


class Store:
    def __init__(self, path: Path | None = None, clock=time.time):
        self._path = path
        self._clock = clock

    @property
    def path(self) -> Path:
        return self._path or tasks.home() / "plugin-data" / PLUGIN_ID / "state.json"

    def read(self) -> dict:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            data = {}
        data.setdefault("done", {})
        data.setdefault("everything", None)
        return data

    def _write(self, data: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=1), encoding="utf-8")
        os.replace(tmp, self.path)

    def set_done(self, session_id: str, done: bool, count: int = 0, note: str = "", by: str = "you") -> dict:
        with _lock:
            data = self.read()
            if done:
                data["done"][session_id] = {"at": self._clock(), "count": int(count or 0), "note": note[:300], "by": by}
            else:
                data["done"].pop(session_id, None)
            self._write(data)
            return data

    def set_everything(self, session_id: str | None) -> dict:
        with _lock:
            data = self.read()
            data["everything"] = session_id
            self._write(data)
            return data


def merge(task_list: list[dict], state: dict) -> list[dict]:
    """Mark done tasks; a chat that moved on after it was ticked is open again."""
    done = state.get("done", {})
    everything = state.get("everything")
    out = []
    for t in task_list:
        if t["id"] == everything or t["title"] == EVERYTHING_TITLE:
            continue
        mark = done.get(t["id"])
        is_done = bool(mark) and t["message_count"] <= mark.get("count", 0)
        out.append({**t, "done": is_done, "done_at": mark.get("at") if is_done else None,
                    "done_note": mark.get("note", "") if is_done else "",
                    "status": "done" if is_done else t["state"]})
    return out
