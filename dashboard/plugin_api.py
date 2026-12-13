"""Routes for DuoTask, under /api/plugins/duotask/.

Every answer is HTTP 200 JSON, ``{"ok": true, ...}`` or ``{"ok": false, "error": ...}``. Handlers are plain
``def`` so FastAPI runs them in its threadpool, off the event loop. state.db is opened read-only; the
only writes are DuoTask's own done list and Everything-chat id.
"""

import importlib
import importlib.util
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
core = importlib.import_module(_NAME + ".duocore.tasks")
store_module = importlib.import_module(_NAME + ".duocore.store")
tools = importlib.import_module(_NAME + ".duocore.tools")

logger = logging.getLogger(__name__)
router = APIRouter()
store = store_module.Store()


def _answer(work, db=True):
    try:
        if not db:
            return {"ok": True, "now": time.time(), **work(None)}
        with closing(core.connect()) as conn:
            return {"ok": True, "now": time.time(), **work(conn)}
    except Exception as exc:  # the page expects JSON either way
        logger.warning("duotask: route failed (%s: %s)", type(exc).__name__, exc)
        return {"ok": False, "error": "Your chats could not be read."}


def _everything(conn, state):
    """The Everything chat: the saved id, else the newest chat titled DuoTask."""
    sid = state.get("everything")
    if sid and conn.execute("select 1 from sessions where id = ?", (sid,)).fetchone():
        return sid
    row = conn.execute(
        "select id from sessions where title = ? and coalesce(archived, 0) = 0 order by started_at desc limit 1",
        (store_module.EVERYTHING_TITLE,),
    ).fetchone()
    return row["id"] if row else sid


@router.get("/tasks")
def tasks(days: float = 7, limit: int = 80):
    days = min(max(days, 0.1), 90)
    limit = min(max(limit, 1), 200)

    def work(conn):
        state = store.read()
        return {"tasks": store_module.merge(core.list_tasks(conn, days=days, limit=limit), state),
                "everything": _everything(conn, state)}

    return _answer(work)


@router.get("/task")
def task(id: str):
    def work(conn):
        found = core.task(conn, id)
        if not found:
            return {"task": None, "missing": True}
        merged = store_module.merge([found], store.read())
        return {"task": {**found, **(merged[0] if merged else {})}}

    return _answer(work)


@router.post("/done")
def done(body: dict):
    sid = str(body.get("id") or "")
    if not sid:
        return {"ok": False, "error": "No task id."}

    def work(_):
        store.set_done(sid, bool(body.get("done", True)), count=int(body.get("count") or 0), note=str(body.get("note") or ""))
        tools._notify("done" if body.get("done", True) else "reopened")
        return {"id": sid}

    return _answer(work, db=False)


@router.post("/everything")
def everything(body: dict):
    return _answer(lambda _: {"everything": store.set_everything(str(body.get("id") or "") or None)["everything"]}, db=False)
