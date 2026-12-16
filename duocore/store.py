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
import math
import os
import re
import threading
import time
import uuid
from pathlib import Path

from . import tasks

PLUGIN_ID = "duotask"
EVERYTHING_TITLE = "DuoTask"
EDIT_KEYS = ("title", "waiting_on", "next_step", "note", "snooze_until")
# Words that mean a message acts outside Hermes or changes things for real; those always wait for the
# user's OK. Matched as word starts after any non-letter, so punctuation, newlines and hyphens can't hide them.
RISKY = ("send", "email", "e-mail", "mail", "reply", "message", "dm", "text", "post", "publish", "tweet", "share",
         "pay", "buy", "purchase", "order", "checkout", "wire", "transfer", "refund", "invoice",
         "delete", "remove", "rm", "drop", "wipe", "erase", "purge", "truncate", "reset", "revert", "overwrite",
         "sign", "submit", "deploy", "ship", "release", "publish", "push", "merge", "upload", "cancel", "unsubscribe",
         "book", "schedule", "invite", "call", "sudo", "install", "uninstall", "format", "kill", "shutdown")
_RISKY = re.compile(r"(?<![a-z])(" + "|".join(sorted({re.escape(w) for w in RISKY}, key=len, reverse=True)) + r")", re.IGNORECASE)
MAX_PROPOSALS = 200
RANK_S = 36 * 3600
KEEP_S = 120 * 86400  # done marks, plans and edits older than this are pruned
_lock = threading.Lock()


def risky(text: str) -> bool:
    return bool(_RISKY.search(str(text or "")))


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
        for key, empty in (("done", {}), ("dropped", {}), ("plans", {}), ("edits", {}), ("days", {}), ("proposals", [])):
            if not isinstance(data.get(key), type(empty)):
                data[key] = empty
        data.setdefault("everything", None)
        for key in ("sources", "asked"):  # other agents the user turned on / was already asked about
            data[key] = [str(k) for k in data.get(key) or [] if isinstance(k, str)]
        return data

    def set_source(self, key: str, on: bool) -> dict:
        """Turn another agent's sessions on or off. Either answer counts as asked, so DuoTask asks once."""
        def fn(data):
            data["sources"] = sorted(set(data["sources"]) | {key}) if on else [k for k in data["sources"] if k != key]
            data["asked"] = sorted(set(data["asked"]) | {key})
        return self._change(fn)

    def _write(self, data: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(f"{self.path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
        tmp.write_text(json.dumps(data, indent=1, ensure_ascii=False), encoding="utf-8")
        for attempt in range(20):  # Windows refuses the replace while another process has the file open
            try:
                os.replace(tmp, self.path)
                return
            except PermissionError:
                time.sleep(0.025 * (attempt + 1))
        tmp.unlink(missing_ok=True)
        raise PermissionError(f"could not replace {self.path}")

    def _filelock(self):
        """A lock file shared by every process (the gateway's routes and the agent's tools may differ)."""
        lock = self.path.with_name(self.path.name + ".lock")
        lock.parent.mkdir(parents=True, exist_ok=True)
        deadline = time.time() + 5
        while True:
            try:
                fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                os.close(fd)
                return lock
            except FileExistsError:
                try:
                    if time.time() - lock.stat().st_mtime > 10:  # left behind by a crashed writer
                        lock.unlink(missing_ok=True)
                        continue
                except OSError:
                    continue
                if time.time() > deadline:
                    raise TimeoutError("DuoTask state is busy")
                time.sleep(0.02)

    def _change(self, fn) -> dict:
        with _lock:
            lock = self._filelock()
            try:
                if self.path.exists():
                    try:
                        json.loads(self.path.read_text(encoding="utf-8"))
                    except ValueError:  # keep a corrupt file instead of overwriting it with an empty state
                        os.replace(self.path, self.path.with_name(f"{self.path.name}.corrupt-{int(time.time())}"))
                data = self.read()
                result = fn(data)
                _prune(data, self._clock())
                self._write(data)
                return data if result is None else result
            finally:
                lock.unlink(missing_ok=True)

    def set_done(self, session_id: str, done: bool, count: int = 0, note: str = "", by: str = "you") -> dict:
        def fn(data):
            if done:
                data["done"][session_id] = {"at": self._clock(), "count": int(count or 0), "note": note[:300], "by": by}
            else:
                data["done"].pop(session_id, None)
        return self._change(fn)

    def set_dropped(self, session_id: str, dropped: bool, count: int = 0, note: str = "", by: str = "you") -> dict:
        """Set aside a task the user has moved away from. Not done: it keeps its own section and reopens if the
        chat moves on again."""
        def fn(data):
            if dropped:
                data["dropped"][session_id] = {"at": self._clock(), "count": int(count or 0), "note": note[:300], "by": by}
            else:
                data["dropped"].pop(session_id, None)
        return self._change(fn)

    def set_everything(self, session_id: str | None) -> dict:
        def fn(data):
            data["everything"] = session_id
        return self._change(fn)

    def set_day(self, day: str, session_id: str) -> dict:
        """Claim ``day`` for a chat. The first claim wins, so two windows never make two day chats."""
        def fn(data):
            data["days"].setdefault(day, session_id)
            data["everything"] = data["days"][day]
        return self._change(fn)

    def claim(self, pid: str, approved: bool) -> dict | None:
        """Move a pending proposal to ``sending`` once; None when it is gone, taken, or needs the user's OK."""
        def fn(data):
            for p in data["proposals"]:
                if p["pid"] == pid and p["state"] == "pending" and (approved or not p["needs_ok"]):
                    p["state"] = "sending"
                    p["claimed_at"] = self._clock()
                    p["approved"] = bool(approved)
                    return dict(p)
            return {}
        return self._change(fn) or None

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
                    until = float(value)
                    if not math.isfinite(until):
                        continue
                    current[key] = min(until, self._clock() + 365 * 86400)
                else:
                    current[key] = str(value)[:300]
            if current:
                data["edits"][session_id] = {**current, "at": self._clock()}
            else:
                data["edits"].pop(session_id, None)
        return self._change(fn)

    def rank(self, order: list[str], why: dict | None = None) -> dict:
        """The order a fresh scan says to do the open tasks in, with a short why for each."""
        ids = [str(i)[:200] for i in order if str(i).strip()][:20]
        notes = {i: str((why or {}).get(i) or "")[:160] for i in ids}
        return self._change(lambda data: data.__setitem__("rank", {"ids": ids, "why": notes, "at": self._clock()}))

    def propose(self, session_id: str, message: str, reason: str = "", needs_ok: bool = True, kind: str = "followup") -> dict:
        proposal = {
            "pid": uuid.uuid4().hex[:12],
            "kind": kind,
            "task": session_id,
            "message": str(message)[:2000],
            "reason": str(reason)[:300],
            "needs_ok": bool(needs_ok) or risky(message),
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

    def settle(self, pid: str, state: str, task: str = "") -> dict | None:
        """Record how a proposal ended. Sending one needs an earlier claim (see ``claim``)."""
        def fn(data):
            for p in data["proposals"]:
                if p["pid"] != pid:
                    continue
                if state in ("sent", "auto", "failed") and p["state"] != "sending":
                    return {}
                if state == "auto" and p.get("needs_ok"):
                    return {}
                if state == "dismissed" and p["state"] not in ("pending", "sending"):
                    return {}
                p["state"] = state
                p["settled_at"] = self._clock()
                if task and p.get("kind") == "new" and not p.get("task"):
                    p["task"] = task[:200]  # the chat a started task became, for its "Started" line
                return p
            return {}
        return self._change(fn) or None


def _prune(data: dict, now: float) -> None:
    for key in ("done", "dropped", "plans", "edits"):
        data[key] = {k: v for k, v in data[key].items() if not isinstance(v, dict) or now - float(v.get("at") or now) < KEEP_S}
    days = sorted(data["days"])
    data["days"] = {d: data["days"][d] for d in days[-60:]}
    # A claim that never settled (the window closed mid-send) goes back to pending after ten minutes.
    for p in data["proposals"]:
        if p["state"] == "sending" and now - float(p.get("claimed_at") or now) > 600:
            p["state"] = "pending"


def _clean_plan(plan: dict) -> dict:
    def text(value, cap):
        return " ".join(str(value or "").split())[:cap]

    steps = []
    for step in (plan.get("steps") or [])[:10]:
        if isinstance(step, dict) and text(step.get("name"), 120):
            steps.append({"name": text(step.get("name"), 120), "done": bool(step.get("done"))})
    waiting = plan.get("waiting") if isinstance(plan.get("waiting"), dict) else {}
    on = waiting.get("on") if waiting.get("on") in ("you", "other", "nothing") else "nothing"
    ask = plan.get("ask") if isinstance(plan.get("ask"), dict) else {}
    return {
        "title": text(plan.get("title"), 90),
        "goal": text(plan.get("goal"), 300),
        "summary": text(plan.get("summary"), 420),
        "line": text(plan.get("line"), 220),
        "needs": bool(plan.get("needs")),
        "waiting": {"on": on, "what": text(waiting.get("what"), 160)},
        "steps": steps,
        "ask": {"question": text(ask.get("question"), 160), "why": text(ask.get("why"), 320),
                "yes": text(ask.get("yes"), 30), "no": text(ask.get("no"), 30)} if text(ask.get("question"), 160) else None,
    }


def merge(task_list: list[dict], state: dict, now: float | None = None) -> list[dict]:
    """Fold done marks, plan cards and edits into the tasks read from state.db.

    A done task whose chat moved on is open again. The Everything chats are left out. ``status`` adds
    ``waiting`` (on someone else) and ``snoozed`` to the transcript's own states.
    """
    now = now or time.time()
    done = state.get("done", {})
    dropped = state.get("dropped", {})
    plans = state.get("plans", {})
    edits = state.get("edits", {})
    skip = set((state.get("days") or {}).values()) | {state.get("everything")}
    ranked = state.get("rank") or {}
    # A scan's order is advice for the day: after RANK_S it no longer sorts the list.
    order = ranked.get("ids", []) if now - float(ranked.get("at") or 0) < RANK_S else []
    out = []
    for t in task_list:
        if t["id"] in skip or t["title"].startswith(EVERYTHING_TITLE):
            continue
        mark = done.get(t["id"])
        is_done = bool(mark) and t["message_count"] <= mark.get("count", 0)
        dmark = dropped.get(t["id"])
        is_dropped = bool(dmark) and t["message_count"] <= dmark.get("count", 0)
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
        if is_dropped:
            status = "dropped"
        if is_done:
            status = "done"
        out.append({
            **t,
            "done": is_done,
            "done_at": mark.get("at") if is_done else None,
            "done_note": mark.get("note", "") if is_done else "",
            "dropped": is_dropped,
            "drop_note": dmark.get("note", "") if is_dropped else "",
            "plan": plan,
            "plan_fresh": fresh,
            "edit": edit or None,
            "waiting_on": waiting,
            "status": status,
            "rank": order.index(t["id"]) + 1 if t["id"] in order and not is_done and not is_dropped else None,
            "rank_why": (ranked.get("why") or {}).get(t["id"], "") if t["id"] in order else "",
        })
    return out
