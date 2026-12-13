"""Agent tools for the DuoTask Everything chat: see every task, read one, tick it off.

They read state.db read-only and change only DuoTask's own done list. After a change they tell
Desktop (``plugin.duotask.changed``) so the Tasks page updates at once; Desktop also polls.
"""

from __future__ import annotations

import json
import logging
import time
from contextlib import closing
from typing import Any

from . import tasks
from .store import PLUGIN_ID, Store, merge

logger = logging.getLogger(__name__)

TOOLSET = "duotask"
store = Store()

LABEL = {"working": "Working", "needs_input": "Needs input", "review": "Ready for review", "stopped": "Stopped", "done": "Done"}


def _notify(action: str) -> None:
    try:
        from hermes_cli.plugin_events import broadcast_plugin_event

        broadcast_plugin_event(PLUGIN_ID, "changed", {"action": action})
    except Exception as exc:
        logger.debug("duotask: push failed (%s); Desktop will poll", type(exc).__name__)


def _ago(seconds: float) -> str:
    s = max(0, time.time() - (seconds or 0))
    if s < 3600:
        return f"{int(s // 60)}m ago"
    if s < 86400:
        return f"{int(s // 3600)}h ago"
    return f"{int(s // 86400)}d ago"


def _first(text: str, cap: int = 240) -> str:
    flat = " ".join(str(text or "").split())
    return flat if len(flat) <= cap else flat[: cap - 1] + "…"


def _fail(exc: Exception) -> str:
    logger.warning("duotask: tool failed (%s: %s)", type(exc).__name__, exc)
    return json.dumps({"ok": False, "error": "Could not read the chats."})


def duotask_list(args: dict, **_: Any) -> str:
    args = args or {}
    days = min(max(float(args.get("days") or 7), 0.1), 90)
    want = args.get("status") or "open"
    try:
        with closing(tasks.connect()) as conn:
            rows = merge(tasks.list_tasks(conn, days=days, limit=80), store.read())
    except Exception as exc:
        return _fail(exc)
    if want == "open":
        rows = [r for r in rows if r["status"] != "done"]
    elif want != "all":
        rows = [r for r in rows if r["status"] == want]
    counts: dict[str, int] = {}
    for r in rows:
        counts[LABEL[r["status"]]] = counts.get(LABEL[r["status"]], 0) + 1
    return json.dumps({
        "ok": True,
        "days": days,
        "counts": counts,
        "note": "Working is a guess from the transcript: a chat counts as working when its last step is fresh and not a final reply.",
        "tasks": [
            {
                "id": r["id"],
                "title": r["title"] or _first(r["first_ask"], 80),
                "status": LABEL[r["status"]],
                "updated": _ago(r["updated_at"]),
                "doing_now": r["activity"] or None,
                "asked": _first(r["last_ask"] or r["first_ask"]),
                "latest_reply": _first(r["last_reply"], 400),
                "files": r["files"] or None,
                "folder": r["cwd"],
            }
            for r in rows
        ],
    }, ensure_ascii=False)


def duotask_read(args: dict, **_: Any) -> str:
    args = args or {}
    sid = str(args.get("id") or "").strip()
    keep = min(max(int(args.get("steps") or 12), 1), 40)
    if not sid:
        return json.dumps({"ok": False, "error": "Give the task id from duotask_list."})
    try:
        with closing(tasks.connect()) as conn:
            found = tasks.task(conn, sid)
    except Exception as exc:
        return _fail(exc)
    if not found:
        return json.dumps({"ok": False, "error": "No chat with that id."})
    row = merge([found], store.read())
    status = row[0]["status"] if row else found["state"]
    return json.dumps({
        "ok": True,
        "id": sid,
        "title": found["title"],
        "status": LABEL.get(status, status),
        "updated": _ago(found["updated_at"]),
        "folder": found["cwd"],
        "files": found["files"],
        "steps": [
            {"who": "user" if s["role"] == "user" else "agent", "text": s["text"][:2500]}
            for s in found["steps"][-keep:]
        ],
    }, ensure_ascii=False)


def duotask_mark_done(args: dict, **_: Any) -> str:
    args = args or {}
    sid = str(args.get("id") or "").strip()
    done = args.get("done", True) is not False
    if not sid:
        return json.dumps({"ok": False, "error": "Give the task id from duotask_list."})
    try:
        with closing(tasks.connect()) as conn:
            found = tasks.task(conn, sid)
    except Exception as exc:
        return _fail(exc)
    if not found:
        return json.dumps({"ok": False, "error": "No chat with that id."})
    store.set_done(sid, done, count=found["message_count"], note=str(args.get("note") or ""), by="duotask")
    _notify("done" if done else "reopened")
    return json.dumps({"ok": True, "id": sid, "title": found["title"], "done": done})


HANDLERS = {"duotask_list": duotask_list, "duotask_read": duotask_read, "duotask_mark_done": duotask_mark_done}

SCHEMAS = {
    "duotask_list": {
        "name": "duotask_list",
        "description": (
            "List the user's recent Hermes chats as tasks, newest first, each with a status: Working, Needs input "
            "(the agent asked the user something), Ready for review (finished, waiting for the user to look), "
            "Stopped (the last turn did not finish) or Done (the user ticked it off). Use it to answer what is "
            "ongoing, what needs the user, or to write a summary of their work."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "days": {"type": "number", "description": "How far back to look, in days. Default 7.", "minimum": 0.1, "maximum": 90},
                "status": {
                    "type": "string",
                    "enum": ["open", "all", "working", "needs_input", "review", "stopped", "done"],
                    "description": "open (default) = everything not done.",
                },
            },
        },
    },
    "duotask_read": {
        "name": "duotask_read",
        "description": "Read one task's conversation (the user's asks and the agent's answers, oldest first) by the id from duotask_list.",
        "parameters": {
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "Task id from duotask_list."},
                "steps": {"type": "integer", "description": "How many recent steps to return. Default 12, max 40.", "minimum": 1, "maximum": 40},
            },
            "required": ["id"],
        },
    },
    "duotask_mark_done": {
        "name": "duotask_mark_done",
        "description": (
            "Tick a task off as done (or reopen it with done=false). Only the user decides a task is done: call this "
            "only when they ask you to, or after they confirm. If the chat continues later it reopens by itself."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "Task id from duotask_list."},
                "done": {"type": "boolean", "description": "true to mark done (default), false to reopen."},
                "note": {"type": "string", "description": "Optional short note on why it is done."},
            },
            "required": ["id"],
        },
    },
}
