"""DuoTask: do your task, together. A task companion for Hermes Desktop.

The page is desktop/plugin.js. This package adds the agent side: three tools (duotask_list,
duotask_read, duotask_mark_done) and the duotask skill, so the DuoTask Everything chat (or any chat)
can see the user's tasks, summarise them and tick them off when asked. The read-only data routes
for the page are dashboard/plugin_api.py. Everything reads state.db read-only.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

__version__ = "0.6.0"


def register(ctx: Any) -> None:
    # Imported here so that loading this package from a test runner never needs relative imports.
    from .duocore.tools import HANDLERS, SCHEMAS, TOOLSET

    for name, handler in HANDLERS.items():
        ctx.register_tool(name=name, toolset=TOOLSET, schema=SCHEMAS[name], handler=handler, emoji="✅")

    skill = Path(__file__).parent / "skills" / "duotask" / "SKILL.md"
    if hasattr(ctx, "register_skill") and skill.exists():
        ctx.register_skill(
            "duotask",
            skill,
            description="Use when the user asks what's ongoing, what needs them, for a task summary, or to mark a task done.",
        )
