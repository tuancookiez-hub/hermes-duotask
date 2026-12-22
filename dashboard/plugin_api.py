"""Routes for DuoTask, under /api/plugins/duotask/.

Every answer is HTTP 200 JSON, ``{"ok": true, ...}`` or ``{"ok": false, "error": ...}``. Handlers are plain
``def`` so FastAPI runs them in its threadpool, off the event loop. state.db is opened read-only; the
only writes go to DuoTask's own state file (done marks, plans, edits, day chats, follow-ups).
"""

import importlib
import importlib.util
import json
import logging
import sys
import time
from contextlib import closing
from pathlib import Path

from fastapi import APIRouter

# Load the package under a private name: the agent loader's module name is its own business.
_ROOT = Path(__file__).resolve().parents[1]
_NAME = "_duotask_http"
if _NAME not in sys.modules:
    _spec = importlib.util.spec_from_file_location(_NAME, _ROOT / "__init__.py", submodule_search_locations=[str(_ROOT)])
    _module = importlib.util.module_from_spec(_spec)
    sys.modules[_NAME] = _module
    _spec.loader.exec_module(_module)

def _fresh(name):
    """Import, or re-import when this file is reloaded after an update, so routes never run stale helpers."""
    module = sys.modules.get(f"{_NAME}.duocore.{name}")
    return importlib.reload(module) if module else importlib.import_module(f"{_NAME}.duocore.{name}")


# Dependency order: each module is reloaded after the ones it imports.
core = _fresh("tasks")
store_module = _fresh("store")
_fresh("claude_code")
_fresh("agents")
_fresh("codex")
sources = _fresh("sources")
tools = _fresh("tools")

logger = logging.getLogger(__name__)
router = APIRouter()
store = store_module.Store()


def _answer(work, db=True):
    try:
        if not db:
            return {"ok": True, "now": time.time(), **work(None)}
        with closing(core.connect()) as conn:
            return {"ok": True, "now": time.time(), **work(conn)}
    except Exception as exc:  # noqa: BLE001 - a route answers JSON whatever went wrong
        logger.warning("duotask: route failed (%s: %s)", type(exc).__name__, exc)
        return {"ok": False, "error": "Your chats could not be read."}


def _everything_ids(conn, state) -> set[str]:
    ids = {sid for sid in (state.get("days") or {}).values() if sid}
    if state.get("everything"):
        ids.add(state["everything"])
    for row in conn.execute("select id from sessions where title like ? and coalesce(archived, 0) = 0",
                            (store_module.EVERYTHING_TITLE + "%",)):
        ids.add(row["id"])
    return ids


@router.get("/tasks")
def tasks(days: float = 7, limit: int = 80):
    days = min(max(days, 0.1), 90)
    limit = min(max(limit, 1), 200)

    def work(conn):
        state = store.read()
        found = core.list_tasks(conn, days=days, limit=limit)
        if sources.enabled(state):
            found = sorted(found + sources.list_tasks(state, days, limit), key=lambda t: -t["updated_at"])
        rows = store_module.merge(found, state)
        return {"tasks": rows,
                "days": state["days"], "everything": state.get("everything"),
                "proposals": [p for p in state["proposals"] if p["state"] == "pending"]}

    return _answer(work)


@router.get("/sources")
def list_sources():
    """Other agents found on this computer, which ones are on, and which ones the user was asked about."""
    def work(_):
        state = store.read()
        return {"sources": sources.detect(), "on": sources.enabled(state), "asked": state["asked"]}
    return _answer(work, db=False)


@router.post("/sources")
def set_source(body: dict):
    key = str(body.get("key") or "")
    if key not in sources.SOURCES:
        return {"ok": False, "error": "Unknown agent."}
    def work(_):
        state = store.set_source(key, bool(body.get("on")))
        tools._notify("sources")
        return {"on": sources.enabled(state), "asked": state["asked"]}
    return _answer(work, db=False)


@router.get("/task")
def task(id: str):
    def work(conn):
        found = sources.task(id) if sources.owner(id) else core.task(conn, id) or sources.elsewhere(store.read(), id)
        if not found:
            return {"task": None, "missing": True}
        merged = store_module.merge([found], store.read())
        return {"task": {**found, **(merged[0] if merged else {})}}

    return _answer(work)


@router.get("/feed")
def feed(before: float = 0, days: float = 3, limit: int = 150):
    until = before or time.time() + 60
    since = until - min(max(days, 0.5), 30) * 86400

    def work(conn):
        state = store.read()
        mine = _everything_ids(conn, state)
        items = core.feed(conn, mine, since, until, limit=min(max(limit, 10), 400))
        # What DuoTask did on your behalf shows as small lines in the thread: tasks it started, follow-ups it sent.
        settled = [p for p in state["proposals"] if p["state"] in ("sent", "auto") and since <= p.get("settled_at", 0) < until]
        for p in settled:
            if p.get("kind") == "new":
                if p.get("task"):
                    items.append({"kind": "started", "id": "p" + p["pid"], "at": p["settled_at"], "task": p["task"], "title": p.get("reason") or ""})
            else:
                items.append({"kind": "followup", "id": "p" + p["pid"], "at": p["settled_at"], "task": p["task"],
                              "text": p["message"], "reason": p["reason"], "auto": p["state"] == "auto"})
        items.sort(key=lambda i: i["at"])
        return {"items": items, "since": since, "until": until, "everything": sorted(mine)}

    return _answer(work)


def _when(value) -> float | None:
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str) and value:
        from datetime import datetime

        try:
            return datetime.fromisoformat(value).timestamp()
        except ValueError:
            return None
    return None


@router.get("/who")
def who():
    """Which Hermes home/profile this backend answers for, so the page knows where it runs."""
    h = core.home()
    return {"ok": True, "profile": h.name if h.parent.name == "profiles" else "default", "home": str(h)}


@router.get("/scheduled")
def scheduled():
    """Hermes routines (cron/jobs.json), read-only, in a small shape the Scheduled tab can show."""

    def work(_):
        path = core.base() / "cron" / "jobs.json"
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"jobs": []}
        jobs = raw.get("jobs", raw) if isinstance(raw, dict) else raw
        items = jobs.items() if isinstance(jobs, dict) else ((j.get("id"), j) for j in jobs if isinstance(j, dict))
        out = []
        for key, job in items:
            if not isinstance(job, dict):
                continue
            sched = job.get("schedule")
            when = sched.get("display") or sched.get("expr") or sched.get("cron") if isinstance(sched, dict) else sched
            out.append({
                "id": str(job.get("id") or key),
                "name": str(job.get("name") or job.get("title") or (job.get("prompt") or "")[:60] or "Routine"),
                "schedule": str(when or job.get("schedule_display") or ""),
                "next": _when(job.get("next_run_at") or job.get("next_run")),
                "enabled": job.get("enabled", True) is not False and not job.get("paused"),
            })
        return {"jobs": out}

    return _answer(work, db=False)


@router.post("/done")
def done(body: dict):
    sid = str(body.get("id") or "")
    if not sid:
        return {"ok": False, "error": "No task id."}

    def work(_):
        count = body.get("count")
        if (not isinstance(count, int) or count <= 0) and sources.owner(sid):
            count = (sources.task(sid) or {}).get("message_count", 0)
        elif not isinstance(count, int) or count <= 0:
            with closing(core.connect()) as conn:
                row = conn.execute("select message_count from sessions where id = ?", (sid,)).fetchone()
            count = row["message_count"] if row else 0
        store.set_done(sid, bool(body.get("done", True)), count=count, note=str(body.get("note") or "")[:300])
        tools._notify("done" if body.get("done", True) else "reopened")
        return {"id": sid}

    return _answer(work, db=False)


@router.post("/plan")
def plan(body: dict):
    sid, rev, card = str(body.get("id") or ""), str(body.get("rev") or ""), body.get("plan")
    if not sid or not isinstance(card, dict):
        return {"ok": False, "error": "No task id or plan."}
    return _answer(lambda _: {"plan": store.set_plan(sid, rev, card)["plans"][sid]}, db=False)


@router.post("/edit")
def edit(body: dict):
    sid = str(body.get("id") or "")
    if not sid:
        return {"ok": False, "error": "No task id."}
    return _answer(lambda _: {"edit": store.edit(sid, body.get("change") or {})["edits"].get(sid)}, db=False)


@router.post("/day")
def day(body: dict):
    date, sid = str(body.get("date") or ""), str(body.get("id") or "")
    if not date or not sid:
        return {"ok": False, "error": "No date or chat id."}
    return _answer(lambda _: {"days": store.set_day(date, sid)["days"]}, db=False)


@router.post("/everything")
def everything(body: dict):
    return _answer(lambda _: {"everything": store.set_everything(str(body.get("id") or "") or None)["everything"]}, db=False)


@router.post("/claim")
def claim(body: dict):
    """Take a proposal for sending. Only one caller ever gets it; risky ones need approved=true (the Do it button)."""
    pid = str(body.get("pid") or "")
    return _answer(lambda _: {"proposal": store.claim(pid, bool(body.get("approved")))}, db=False)


@router.post("/proposal")
def proposal(body: dict):
    pid, state = str(body.get("pid") or ""), str(body.get("state") or "")
    if state not in ("sent", "auto", "dismissed", "failed"):
        return {"ok": False, "error": "Unknown state."}
    return _answer(lambda _: {"proposal": store.settle(pid, state, task=str(body.get("task") or ""))}, db=False)

@router.post("/drop")
def drop(body: dict):
    sid = str(body.get("id") or "")
    if not sid:
        return {"ok": False, "error": "No task id."}

    def work(_):
        count = body.get("count")
        if (not isinstance(count, int) or count <= 0) and sources.owner(sid):
            count = (sources.task(sid) or {}).get("message_count", 0)
        elif not isinstance(count, int) or count <= 0:
            with closing(core.connect()) as conn:
                row = conn.execute("select message_count from sessions where id = ?", (sid,)).fetchone()
            count = row["message_count"] if row else 0
        store.set_dropped(sid, bool(body.get("dropped", True)), count=count, note=str(body.get("note") or "")[:300])
        tools._notify("dropped" if body.get("dropped", True) else "reopened")
        return {"id": sid}

    return _answer(work, db=False)
