"""Claude Code sessions as tasks, read-only.

Claude Code writes each session as JSON lines under ``~/.claude/projects/<project>/<session>.jsonl``. This
module only reads those files (the head for the title and first ask, the tail for the latest turn) and never
writes, moves or runs anything. Task ids are ``cc:<session uuid>`` so they can't collide with Hermes chats.
"""

from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path

from .tasks import FRESH_S, asks, clip, files

PREFIX = "cc:"
HEAD = 64 * 1024
TAIL = 512 * 1024
_cache: dict[str, tuple[float, int, dict]] = {}


def root() -> Path:
    return Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude") / "projects"


def _text(message) -> str:
    """Spoken text of a message: plain strings and text blocks; tool calls and results are left out."""
    content = (message or {}).get("content")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        return "\n".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text").strip()
    return ""


def _lines(path: Path, start: int, size: int) -> list[dict]:
    with path.open("rb") as fh:
        fh.seek(start)
        chunk = fh.read(size)
    rows = chunk.split(b"\n")
    if start:
        rows = rows[1:]  # the first line of a tail read is usually cut in half
    out = []
    for raw in rows:
        try:
            out.append(json.loads(raw))
        except ValueError:
            continue
    return out


def _turns(entries: list[dict]) -> list[dict]:
    """User and assistant turns a person would recognise, oldest first."""
    turns = []
    for e in entries:
        kind = e.get("type")
        if kind not in ("user", "assistant") or e.get("isSidechain") or e.get("isMeta"):
            continue
        text = _text(e.get("message"))
        if not text or text.startswith("<") and kind == "user":  # command wrappers and system notes
            continue
        turns.append({"role": kind, "text": text, "at": _stamp(e.get("timestamp")),
                      "final": kind == "assistant" and (e.get("message") or {}).get("stop_reason") == "end_turn"})
    return turns


def _stamp(value) -> float:
    try:
        from datetime import datetime
        return datetime.fromisoformat(str(value)).timestamp()
    except ValueError:
        return 0.0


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
        title = ""
        cwd = ""
        for e in head + tail:
            if e.get("type") == "custom-title" and e.get("customTitle"):
                title = e["customTitle"]
            cwd = cwd or e.get("cwd") or ""
        first = next((t for t in _turns(head) if t["role"] == "user"), None)
        turns = _turns(tail)
        if not turns and not first:
            return None
        last = turns[-1] if turns else None
        reply = next((t for t in reversed(turns) if t["role"] == "assistant"), None)
        user = next((t for t in reversed(turns) if t["role"] == "user"), None)
        base = {
            "title": title or clip(first["text"], 80) if first else title,
            "cwd": cwd,
            "first_ask": clip(first["text"], 600) if first else "",
            "last_ask": clip(user["text"], 600) if user else "",
            "last_reply": clip(reply["text"]) if reply else "",
            "asks": [clip(t["text"], 200) for t in turns if t["role"] == "user"][-10:],
            "final": bool(last and last["final"]),
            "count": len(turns),
        }
        _cache[str(path)] = (stat.st_mtime, stat.st_size, base)
    updated = stat.st_mtime
    fresh = now - updated < FRESH_S
    state = ("working" if not base["final"] and fresh
             else "stopped" if not base["final"]
             else "needs_input" if asks(base["last_reply"])
             else "review")
    sid = path.stem
    return {
        "id": PREFIX + sid,
        "title": base["title"] or "Claude Code session",
        "source": "claude-code",
        "project": Path(base["cwd"]).name if base["cwd"] else path.parent.name,
        "resume": f"claude --resume {sid}",
        "started_at": updated,
        "updated_at": updated,
        "activity": "",
        "end_reason": None,
        "message_count": stat.st_size,  # grows with any activity; a done mark reopens when it does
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
    for project in base.iterdir():
        if not project.is_dir():
            continue
        for path in project.glob("*.jsonl"):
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


def _find(task_id: str) -> Path | None:
    sid = task_id[len(PREFIX):]
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", sid) or not root().is_dir():  # no glob or path characters
        return None
    return next(root().glob(f"*/{sid}.jsonl"), None)


def task(task_id: str, now: float | None = None) -> dict | None:
    path = _find(task_id)
    if not path:
        return None
    found = summarize(path, now)
    if not found:
        return None
    size = path.stat().st_size
    turns = _turns(_lines(path, max(0, size - TAIL), TAIL))[-40:]
    return {**found, "steps": [{"role": t["role"], "text": clip(t["text"], 4000), "at": t["at"], "steer": False} for t in turns]}
