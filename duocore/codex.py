"""Codex CLI sessions as tasks, read-only.

Codex writes each session as JSON lines under ``~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl``. This module
only reads those files and never writes, moves or runs anything. Task ids are ``codex:<session id>``.
"""

from __future__ import annotations

import os
import re
import time
from pathlib import Path

from .claude_code import HEAD, TAIL, _lines, _stamp
from .tasks import FRESH_S, asks, clip, files

PREFIX = "codex:"
_cache: dict[str, tuple[float, int, dict]] = {}


def root() -> Path:
    return Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "sessions"


def _turns(entries: list[dict]) -> list[dict]:
    turns = []
    for e in entries:
        p = e.get("payload") or {}
        if e.get("type") != "event_msg":
            continue
        kind = p.get("type")
        if kind == "user_message" and str(p.get("message") or "").strip():
            turns.append({"role": "user", "text": str(p["message"]).strip(), "at": _stamp(e.get("timestamp")), "final": False})
        elif kind == "agent_message" and str(p.get("message") or "").strip():
            turns.append({"role": "assistant", "text": str(p["message"]).strip(), "at": _stamp(e.get("timestamp")),
                          "final": p.get("phase") == "final_answer"})
        elif kind == "task_complete" and turns and turns[-1]["role"] == "assistant":
            turns[-1]["final"] = True
    return turns


def summarize(path: Path, now: float | None = None) -> dict | None:
    now = now or time.time()
    stat = path.stat()
    hit = _cache.get(str(path))
    base: dict
    if hit and hit[0] == stat.st_mtime and hit[1] == stat.st_size:
        base = hit[2]
    else:
        head = _lines(path, 0, HEAD)
        tail = head if stat.st_size <= HEAD else _lines(path, max(0, stat.st_size - TAIL), TAIL)
        meta = next(((e.get("payload") or {}) for e in head if e.get("type") == "session_meta"), {})
        first = next((t for t in _turns(head) if t["role"] == "user"), None)
        turns = _turns(tail)
        if not turns and not first:
            return None
        last = turns[-1] if turns else None
        reply = next((t for t in reversed(turns) if t["role"] == "assistant"), None)
        user = next((t for t in reversed(turns) if t["role"] == "user"), None)
        base = {
            "id": str(meta.get("id") or path.stem),
            "title": clip(first["text"].splitlines()[0], 80) if first else "",
            "cwd": str(meta.get("cwd") or ""),
            "first_ask": clip(first["text"], 600) if first else "",
            "last_ask": clip(user["text"], 600) if user else "",
            "last_reply": clip(reply["text"]) if reply else "",
            "asks": [clip(t["text"], 200) for t in turns if t["role"] == "user"][-10:],
            "final": bool(last and last["final"]),
            "count": len(turns),
        }
        _cache[str(path)] = (stat.st_mtime, stat.st_size, base)
    updated = stat.st_mtime
    state = ("working" if not base["final"] and now - updated < FRESH_S
             else "stopped" if not base["final"]
             else "needs_input" if asks(base["last_reply"])
             else "review")
    return {
        "id": PREFIX + base["id"],
        "title": base["title"] or "Codex session",
        "source": "codex",
        "project": Path(base["cwd"]).name if base["cwd"] else "",
        "resume": f"codex resume {base['id']}",
        "started_at": updated,
        "updated_at": updated,
        "activity": "",
        "end_reason": None,
        "message_count": stat.st_size,
        "revision": f"{stat.st_size}:{int(updated)}",
        "cwd": base["cwd"],
        "model": None,
        "profile": None,
        "state": state,
        "first_ask": base["first_ask"],
        "last_ask": base["last_ask"],
        "last_reply": base["last_reply"],
        "asks": base["asks"],
        "files": files(base["last_reply"]),
    }


def _paths(since: float) -> list[Path]:
    base = root()
    if not base.is_dir():
        return []
    found = []
    for path in base.rglob("rollout-*.jsonl"):
        try:
            if path.stat().st_mtime >= since:
                found.append(path)
        except OSError:
            continue
    return sorted(found, key=lambda p: -p.stat().st_mtime)


def list_tasks(days: float = 7, limit: int = 80, now: float | None = None) -> list[dict]:
    now = now or time.time()
    out = []
    for path in _paths(now - days * 86400)[:limit]:
        try:
            found = summarize(path, now)
        except OSError:
            continue
        if found:
            out.append(found)
    return out


def task(task_id: str, now: float | None = None) -> dict | None:
    sid = task_id[len(PREFIX):]
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", sid) or not root().is_dir():  # no glob or path characters
        return None
    path = next(root().rglob(f"rollout-*{sid}.jsonl"), None)
    if not path:
        return None
    found = summarize(path, now)
    if not found:
        return None
    size = path.stat().st_size
    turns = _turns(_lines(path, max(0, size - TAIL), TAIL))[-40:]
    return {**found, "steps": [{"role": t["role"], "text": clip(t["text"], 4000), "at": t["at"], "steer": False} for t in turns]}
