"""DuoTask's own small state, shared by the Desktop page and the agent tools.

Kept in ``$HERMES_HOME/plugin-data/duotask/state.json``:

- ``done``: tasks the user ticked off (with the message count, so a chat that moves on reopens).
- ``plans``: each task's plan card (goal, steps, what it waits on), written by the page's AI pass.
- ``edits``: changes made by talking to the Everything chat (title, waiting on, next step, note, snooze).
- ``days``: date -> the DuoTask chat for that day (the Everything feed is these chats plus task updates).
- ``proposals``: follow-ups the agent wants to send into other chats; safe ones go out automatically,
  the rest wait for the user's Do it.

Writes are atomic (temp file, then replace) and serialised by a lock.
"""

from __future__ import annotations

import json
import os
import threading
import time
import uuid
from pathlib import Path

from . import tasks

PLUGIN_ID = "duotask"
EVERYTHING_TITLE = "DuoTask"
EDIT_KEYS = ("title", "waiting_on", "next_step", "note", "snooze_until")
# Words that mean a follow-up acts outside Hermes; those always wait for the user's OK.
RISKY = ("send", "email", "e-mail", "reply to", "post", "publish", "tweet", "pay", "buy", "purchase", "order",
         "delete", "remove", "drop", "wipe", "sign", "submit", "deploy", "push", "merge", "release", "cancel", "transfer")
MAX_PROPOSALS = 200
_lock = threading.Lock()


def risky(text: str) -> bool:
    low = f" {str(text or '').lower()} "
    return any(f" {word}" in low for word in RISKY)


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
        for key, empty in (("done", {}), ("plans", {}), ("edits", {}), ("days", {}), ("proposals", [])):
            if not isinstance(data.get(key), type(empty)):
                data[key] = empty
        data.setdefault("everything", None)
        return data

    def _write(self, data: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=1, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, self.path)

    def _change(self, fn) -> dict:
        with _lock:
            data = self.read()
            result = fn(data)
            self._write(data)
            return data if result is None else result

    def set_done(self, session_id: str, done: bool, count: int = 0, note: str = "", by: str = "you") -> dict:
        def fn(data):
            if done:
                data["done"][session_id] = {"at": self._clock(), "count": int(count or 0), "note": note[:300], "by": by}
            else:
                data["done"].pop(session_id, None)
        return self._change(fn)

    def set_everything(self, session_id: str | None) -> dict:
        def fn(data):
            data["everything"] = session_id
        return self._change(fn)

    def set_day(self, day: str, session_id: str) -> dict:
        def fn(data):
            data["days"][day] = session_id
            data["everything"] = session_id
        return self._change(fn)

    def set_plan(self, session_id: str, rev: str, plan: dict) -> dict:
        def fn(data):
            data["plans"][session_id] = {**_clean_plan(plan), "rev": str(rev), "at": self._clock()}
        return self._change(fn)

    def edit(self, session_id: str, change: dict) -> dict:
        def fn(data):
            current = dict(data["edits"].get(session_id) or {})
            for key in EDIT_KEYS:
                if key not in change:
                    continue
                value = change[key]
                if value in (None, ""):
                    current.pop(key, None)
                elif key == "snooze_until":
                    current[key] = float(value)
                else:
                    current[key] = str(value)[:300]
            if current:
                data["edits"][session_id] = {**current, "at": self._clock()}
            else:
                data["edits"].pop(session_id, None)
        return self._change(fn)

    def propose(self, session_id: str, message: str, reason: str = "", needs_ok: bool = True, kind: str = "followup") -> dict:
        proposal = {
            "pid": uuid.uuid4().hex[:12],
            "kind": kind,
            "task": session_id,
            "message": str(message)[:2000],
            "reason": str(reason)[:300],
            "needs_ok": bool(needs_ok) or (kind == "followup" and risky(message)),
            "state": "pending",
            "at": self._clock(),
        }

        def fn(data):
            # One open follow-up per task: a newer one replaces the older.
            if session_id:
                data["proposals"] = [p for p in data["proposals"] if not (p["task"] == session_id and p["state"] == "pending")]
            data["proposals"].append(proposal)
            data["proposals"] = data["proposals"][-MAX_PROPOSALS:]
            return proposal
        return self._change(fn)

    def settle(self, pid: str, state: str) -> dict | None:
        def fn(data):
            for p in data["proposals"]:
                if p["pid"] == pid:
                    p["state"] = state
                    p["settled_at"] = self._clock()
                    return p
            return {}
        return self._change(fn) or None


def _clean_plan(plan: dict) -> dict:
    def text(value, cap):
        return " ".join(str(value or "").split())[:cap]

    steps = []
    for step in (plan.get("steps") or [])[:10]:
        if isinstance(step, dict) and text(step.get("name"), 120):
            steps.append({"name": text(step.get("name"), 120), "done": bool(step.get("done"))})
    waiting = plan.get("waiting") if isinstance(plan.get("waiting"), dict) else {}
    on = waiting.get("on") if waiting.get("on") in ("you", "other", "nothing") else "nothing"
    return {
        "title": text(plan.get("title"), 90),
        "goal": text(plan.get("goal"), 300),
        "summary": text(plan.get("summary"), 420),
        "line": text(plan.get("line"), 220),
        "needs": bool(plan.get("needs")),
        "waiting": {"on": on, "what": text(waiting.get("what"), 160)},
        "steps": steps,
    }


def merge(task_list: list[dict], state: dict, now: float | None = None) -> list[dict]:
    """Fold done marks, plan cards and edits into the tasks read from state.db.

    A done task whose chat moved on is open again. The Everything chats are left out. ``status`` adds
    ``waiting`` (on someone else) and ``snoozed`` to the transcript's own states.
    """
    now = now or time.time()
    done = state.get("done", {})
    plans = state.get("plans", {})
    edits = state.get("edits", {})
    skip = set((state.get("days") or {}).values()) | {state.get("everything")}
    out = []
    for t in task_list:
        if t["id"] in skip or t["title"].startswith(EVERYTHING_TITLE):
            continue
        mark = done.get(t["id"])
        is_done = bool(mark) and t["message_count"] <= mark.get("count", 0)
        plan = plans.get(t["id"])
        edit = edits.get(t["id"]) or {}
        fresh = bool(plan) and plan.get("rev") == t["revision"]
        status = t["state"]
        if status == "review" and fresh and plan.get("needs"):
            status = "needs_input"
        waiting = edit.get("waiting_on") or (plan["waiting"]["what"] if fresh and plan["waiting"]["on"] == "other" else "")
        if status in ("review", "needs_input") and waiting and not (fresh and plan.get("needs")):
            status = "waiting"
        if status not in ("working",) and edit.get("snooze_until", 0) > now:
            status = "snoozed"
        if is_done:
            status = "done"
        out.append({
            **t,
            "done": is_done,
            "done_at": mark.get("at") if is_done else None,
            "done_note": mark.get("note", "") if is_done else "",
            "plan": plan,
            "plan_fresh": fresh,
            "edit": edit or None,
            "waiting_on": waiting,
            "status": status,
        })
    return out
