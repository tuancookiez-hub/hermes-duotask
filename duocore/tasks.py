"""Read Hermes chats from state.db as DuoTask tasks.

Read-only: every connection opens the database with ``mode=ro``. Nothing here imports Hermes, so the
tests run against a throwaway SQLite file.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import time
from pathlib import Path

# Sources that are machinery, not conversations the user is having.
SKIP_SOURCES = {"subagent", "cron", "tool", "kanban", "kanban_worker", "scheduler", "background_review"}
# Message display kinds that are not the user's own words or the agent's answer.
QUIET_KINDS = {"hidden", "internal_notification", "process_complete", "async_delegation_complete"}
# A chat whose last row is this fresh, and not a final reply, is treated as still working.
FRESH_S = 180
TEXT_CAP = 1200


def home() -> Path:
    try:
        from hermes_constants import get_hermes_home  # the gateway process has it

        return Path(get_hermes_home())
    except Exception:  # noqa: BLE001 - outside the gateway hermes_constants may be missing or broken
        env = os.environ.get("HERMES_HOME")
        return Path(env) if env else Path.home() / ".hermes"


def connect(path: Path | None = None) -> sqlite3.Connection:
    db = path or home() / "state.db"
    conn = sqlite3.connect(f"file:{db.as_posix()}?mode=ro", uri=True, timeout=5)
    conn.row_factory = sqlite3.Row
    return conn


def text_of(content) -> str:
    """Message content is a string, or a JSON list of parts; keep only the text."""
    if content is None:
        return ""
    raw = str(content)
    if raw.startswith("[") and raw.endswith("]"):
        try:
            parts = json.loads(raw)
            if isinstance(parts, list):
                return "\n".join(
                    str(p.get("text", "")) for p in parts if isinstance(p, dict) and p.get("type") in ("text", "input_text", None)
                ).strip()
        except ValueError:
            pass
    return raw.strip()


def clip(text: str, cap: int = TEXT_CAP) -> str:
    return text if len(text) <= cap else text[: cap - 1].rstrip() + "…"


def asks(reply: str) -> bool:
    """True when the reply's closing lines put a question to the user."""
    tail = [line.strip() for line in reply.strip().splitlines() if line.strip()][-3:]
    return any(line.rstrip("*_ )").endswith("?") for line in tail)


MEDIA = re.compile(r"^\s*MEDIA:(\S.*?)\s*$", re.MULTILINE)


def files(reply: str) -> list[str]:
    return [m.group(1) for m in MEDIA.finditer(reply)][:6]


def _rows(conn, session_id: str, limit: int):
    return conn.execute(
        "select role, content, tool_name, display_kind, finish_reason, timestamp from messages "
        "where session_id = ? and coalesce(active, 1) = 1 order by id desc limit ?",
        (session_id, limit),
    ).fetchall()


def _spoken(row) -> bool:
    """A row the user would recognise as part of the conversation."""
    return row["role"] in ("user", "assistant") and (row["display_kind"] or None) not in QUIET_KINDS and bool(text_of(row["content"]))


def summarize(conn, s, now: float) -> dict:
    rows = _rows(conn, s["id"], 60)
    last = rows[0] if rows else None
    reply = next((r for r in rows if r["role"] == "assistant" and _spoken(r) and r["display_kind"] != "failed_turn"), None)
    user = next((r for r in rows if r["role"] == "user" and _spoken(r)), None)
    first = conn.execute(
        "select content from messages where session_id = ? and role = 'user' and display_kind is null order by id limit 1",
        (s["id"],),
    ).fetchone()
    updated = max(filter(None, [s["last_activity_at"], last["timestamp"] if last else None, s["started_at"]]))
    final = bool(last) and last["role"] == "assistant" and last["finish_reason"] == "stop" and last["display_kind"] != "failed_turn"
    failed = bool(last) and last["display_kind"] == "failed_turn"
    fresh = now - updated < FRESH_S
    reply_text = text_of(reply["content"]) if reply else ""
    ask_rows = conn.execute(
        "select content from messages where session_id = ? and role = 'user' and display_kind is null "
        "and coalesce(active, 1) = 1 order by id desc limit 10",
        (s["id"],),
    ).fetchall()
    state = (
        "working" if not final and not failed and fresh
        else "stopped" if not final
        else "needs_input" if asks(reply_text)
        else "review"
    )
    return {
        "id": s["id"],
        "title": s["title"] or "",
        "source": s["source"],
        "started_at": s["started_at"],
        "updated_at": updated,
        "activity": s["last_activity_description"] or "",
        "end_reason": s["end_reason"],
        "message_count": s["message_count"] or 0,
        "revision": f"{s['message_count'] or 0}:{int(updated)}",
        "cwd": s["cwd"],
        "model": s["model"],
        "profile": s["profile_name"],
        "state": state,
        "first_ask": clip(text_of(first["content"]) if first else "", 600),
        "last_ask": clip(text_of(user["content"]) if user else "", 600),
        "last_reply": clip(reply_text),
        "asks": [clip(text_of(r["content"]), 200) for r in reversed(ask_rows) if text_of(r["content"])],
        "files": files(reply_text),
    }


def _config(s) -> str:
    return (s["model_config"] or "") if "model_config" in s.keys() else ""  # noqa: SIM118 - sqlite3.Row has no __contains__ for names


def list_tasks(conn, days: float = 7, limit: int = 80, now: float | None = None) -> list[dict]:
    now = now or time.time()
    since = now - days * 86400
    sessions = conn.execute(
        "select * from sessions where coalesce(hidden, 0) = 0 and coalesce(archived, 0) = 0 "
        "and coalesce(message_count, 0) > 0 and coalesce(last_activity_at, started_at) >= ? "
        "order by coalesce(last_activity_at, started_at) desc limit ?",
        (since, limit * 3),
    ).fetchall()
    keep = [s for s in sessions if (s["source"] or "") not in SKIP_SOURCES and BRIEF_JOB not in _config(s)]
    return sorted((summarize(conn, s, now) for s in keep[:limit]), key=lambda t: -t["updated_at"])


def steps(conn, session_id: str, limit: int = 40) -> list[dict]:
    """The conversation as the user saw it, oldest first: their asks and the agent's answers."""
    rows = [r for r in _rows(conn, session_id, 600) if _spoken(r) and r["display_kind"] != "failed_turn"]
    return [
        {"role": r["role"], "text": clip(text_of(r["content"]), 4000), "at": r["timestamp"], "steer": r["display_kind"] == "steer"}
        for r in reversed(rows[:limit])
    ]


def task(conn, session_id: str, now: float | None = None) -> dict | None:
    s = conn.execute("select * from sessions where id = ?", (session_id,)).fetchone()
    if s is None:
        return None
    return {**summarize(conn, s, now or time.time()), "steps": steps(conn, session_id)}


def _skip(s) -> bool:
    return (s["source"] or "") in SKIP_SOURCES or bool(s["hidden"]) or bool(s["archived"])


def feed(conn, everything: set[str], since: float, until: float, limit: int = 120) -> list[dict]:
    """The Everything thread between two times, oldest first: your talk with DuoTask only.

    Items are ``me`` (your messages) and ``duo`` (DuoTask's answers) from the DuoTask chats. Other chats'
    replies stay in their tasks; DuoTask mentions them when it reports, as in a conversation.
    """
    ids = sorted(everything)
    if not ids:
        return briefs(conn, since, until)[-limit:]
    marks = ",".join("?" * len(ids))
    rows = conn.execute(
        f"select id, session_id, role, content, display_kind, finish_reason, timestamp from messages "
        f"where session_id in ({marks}) and timestamp >= ? and timestamp < ? and coalesce(active, 1) = 1 "
        f"and role in ('user', 'assistant') order by timestamp desc limit ?",
        (*ids, since, until, limit * 4),
    ).fetchall()
    items = []
    for r in rows:
        if (r["display_kind"] or None) in QUIET_KINDS or r["display_kind"] == "failed_turn":
            continue
        text = text_of(r["content"])
        if not text:
            continue
        if r["role"] == "user":
            items.append({"kind": "me", "id": f"m{r['id']}", "at": r["timestamp"], "text": clip(text, 4000), "session": r["session_id"]})
        elif r["finish_reason"] == "stop" and text.strip().strip(".!").lower() != "ready":  # the setup turn's echo
            items.append({"kind": "duo", "id": f"m{r['id']}", "at": r["timestamp"], "text": clip(text, 6000),
                          "files": files(text), "session": r["session_id"]})
    items += briefs(conn, since, until)
    items.sort(key=lambda i: i["at"])
    return items[-limit:]


BRIEF_JOB = "DuoTask brief"


def briefs(conn, since: float, until: float) -> list[dict]:
    """Answers from runs of the DuoTask brief routine (filed to the Inbox with the job's name)."""
    out = []
    if "model_config" not in {r[1] for r in conn.execute("pragma table_info(sessions)")}:
        return out  # an older state.db; it has no routine runs filed to the Inbox
    runs = conn.execute(
        "select id from sessions where model_config like '%cron_inbox%' and model_config like ? "
        "and coalesce(last_activity_at, started_at) >= ? and started_at < ? order by started_at desc limit 14",
        (f"%{BRIEF_JOB}%", since, until),
    ).fetchall()
    for run in runs:
        row = conn.execute(
            "select id, content, timestamp from messages where session_id = ? and role = 'assistant' "
            "and finish_reason = 'stop' and coalesce(active, 1) = 1 order by id desc limit 1",
            (run["id"],),
        ).fetchone()
        text = text_of(row["content"]) if row else ""
        if text:
            out.append({"kind": "duo", "id": f"m{row['id']}", "at": row["timestamp"], "text": clip(text, 6000),
                        "files": files(text), "session": run["id"], "brief": True})
    return out


def made_files(conn, since: float, limit: int = 120) -> list[dict]:
    """Every file an agent handed over (a MEDIA: line in a final reply), newest first, one row per path."""
    rows = conn.execute(
        "select m.session_id, m.content, m.timestamp, s.title, s.source, s.hidden, s.archived from messages m "
        "join sessions s on s.id = m.session_id where m.role = 'assistant' and m.timestamp >= ? "
        "and m.content like '%MEDIA:%' order by m.timestamp desc limit 600",
        (since,),
    ).fetchall()
    seen, out = set(), []
    for r in rows:
        if _skip(r):
            continue
        for path in files(text_of(r["content"])):
            if path not in seen:
                seen.add(path)
                out.append({"path": path, "task": r["session_id"], "title": r["title"] or "", "at": r["timestamp"]})
    return out[:limit]
